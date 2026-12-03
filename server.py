"""Local HTTP ingestion server for logging Gemini Web usage into CC Switch SQLite DB."""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import time
import uuid
from decimal import Decimal, InvalidOperation
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 15729
DEFAULT_DB_PATH = Path.home() / ".cc-switch" / "cc-switch.db"
DEFAULT_PROVIDER_ID = "gemini-official"
DEFAULT_APP_TYPE = "gemini"
DEFAULT_PROVIDER_TYPE = "gemini_web"
DEFAULT_DATA_SOURCE = "proxy"
MILLION = Decimal("1000000")


def format_decimal(value: Decimal) -> str:
    """Format Decimal without scientific notation or trailing zeros."""
    normalized = value.quantize(Decimal("0.00000001")).normalize()
    text = format(normalized, "f")
    if "." in text:
        text = text.rstrip("0").rstrip(".")
    return text or "0"


def parse_decimal(raw: Any, default: Decimal = Decimal("0")) -> Decimal:
    try:
        return Decimal(str(raw))
    except (InvalidOperation, TypeError, ValueError):
        return default


def open_db(db_path: Path, readonly: bool = False) -> sqlite3.Connection:
    if readonly:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=15.0)
    else:
        conn = sqlite3.connect(str(db_path), timeout=15.0)
        conn.execute("PRAGMA busy_timeout = 15000")
    conn.row_factory = sqlite3.Row
    return conn


def lookup_pricing(conn: sqlite3.Connection, model: str) -> tuple[str, Decimal, Decimal, Decimal, Decimal]:
    """Return (pricing_model, input_per_m, output_per_m, cache_read_per_m, cache_create_per_m)."""
    candidates = [model.strip().lower()]
    if candidates[0].startswith("models/"):
        candidates.append(candidates[0].split("/", 1)[1])

    cur = conn.cursor()
    for cand in candidates:
        row = cur.execute(
            """
            SELECT model_id, input_cost_per_million, output_cost_per_million,
                   cache_read_cost_per_million, cache_creation_cost_per_million
            FROM model_pricing
            WHERE LOWER(model_id) = ?
            LIMIT 1
            """,
            (cand,),
        ).fetchone()
        if row:
            return (
                row["model_id"],
                parse_decimal(row["input_cost_per_million"]),
                parse_decimal(row["output_cost_per_million"]),
                parse_decimal(row["cache_read_cost_per_million"]),
                parse_decimal(row["cache_creation_cost_per_million"]),
            )

    # Prefix / fuzzy fallback (e.g. gemini-3.1-pro -> gemini-3.1-pro-preview)
    row = cur.execute(
        """
        SELECT model_id, input_cost_per_million, output_cost_per_million,
               cache_read_cost_per_million, cache_creation_cost_per_million
        FROM model_pricing
        WHERE LOWER(model_id) LIKE ?
        ORDER BY LENGTH(model_id) ASC
        LIMIT 1
        """,
        (f"{candidates[0]}%",),
    ).fetchone()
    if row:
        return (
            row["model_id"],
            parse_decimal(row["input_cost_per_million"]),
            parse_decimal(row["output_cost_per_million"]),
            parse_decimal(row["cache_read_cost_per_million"]),
            parse_decimal(row["cache_creation_cost_per_million"]),
        )

    return ("", Decimal("0"), Decimal("0"), Decimal("0"), Decimal("0"))


def insert_usage_log(db_path: Path, payload: dict[str, Any]) -> dict[str, Any]:
    """Validate payload, calculate cost from CC Switch model_pricing, and insert into proxy_request_logs."""
    model = str(payload.get("model") or "gemini-4-neon").strip()
    request_model = str(payload.get("request_model") or f"gemini-web/{model}").strip()
    request_id = str(payload.get("request_id") or f"gemini-web:{uuid.uuid4()}").strip()

    input_tokens = max(0, int(payload.get("input_tokens") or 0))
    output_tokens = max(0, int(payload.get("output_tokens") or 0))
    cache_read_tokens = max(0, int(payload.get("cache_read_tokens") or 0))
    cache_creation_tokens = max(0, int(payload.get("cache_creation_tokens") or 0))

    latency_ms = max(0, int(payload.get("latency_ms") or 0))
    first_token_raw = payload.get("first_token_ms")
    first_token_ms = max(0, int(first_token_raw)) if first_token_raw is not None else None
    status_code = int(payload.get("status_code") or 200)
    error_message = payload.get("error_message")
    if error_message is not None:
        error_message = str(error_message)[:2000]

    session_id = str(payload.get("session_id") or "gemini-web").strip()
    created_at = int(payload.get("created_at") or time.time())
    if created_at > 10_000_000_000:
        # Convert milliseconds to seconds if caller sent ms
        created_at = created_at // 1000

    provider_id = str(payload.get("provider_id") or DEFAULT_PROVIDER_ID).strip()
    app_type = str(payload.get("app_type") or DEFAULT_APP_TYPE).strip()
    provider_type = str(payload.get("provider_type") or DEFAULT_PROVIDER_TYPE).strip()
    cost_multiplier = parse_decimal(payload.get("cost_multiplier") or "1.0", Decimal("1.0"))

    with open_db(db_path, readonly=False) as conn:
        pricing_model, in_rate, out_rate, cr_rate, cc_rate = lookup_pricing(conn, model)

        input_cost = (Decimal(input_tokens) / MILLION) * in_rate * cost_multiplier
        output_cost = (Decimal(output_tokens) / MILLION) * out_rate * cost_multiplier
        cache_read_cost = (Decimal(cache_read_tokens) / MILLION) * cr_rate * cost_multiplier
        cache_create_cost = (Decimal(cache_creation_tokens) / MILLION) * cc_rate * cost_multiplier
        total_cost = input_cost + output_cost + cache_read_cost + cache_create_cost

        conn.execute(
            """
            INSERT OR IGNORE INTO proxy_request_logs (
                request_id, provider_id, app_type, model, request_model, pricing_model,
                input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
                input_token_semantics,
                input_cost_usd, output_cost_usd, cache_read_cost_usd, cache_creation_cost_usd,
                total_cost_usd,
                latency_ms, first_token_ms, duration_ms,
                status_code, error_message, session_id,
                provider_type, is_streaming, cost_multiplier, created_at, data_source
            ) VALUES (
                ?, ?, ?, ?, ?, ?,
                ?, ?, ?, ?,
                2,
                ?, ?, ?, ?,
                ?,
                ?, ?, NULL,
                ?, ?, ?,
                ?, 1, ?, ?, ?
            )
            """,
            (
                request_id,
                provider_id,
                app_type,
                model,
                request_model,
                pricing_model,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_creation_tokens,
                format_decimal(input_cost),
                format_decimal(output_cost),
                format_decimal(cache_read_cost),
                format_decimal(cache_create_cost),
                format_decimal(total_cost),
                latency_ms,
                first_token_ms,
                status_code,
                error_message,
                session_id,
                provider_type,
                format_decimal(cost_multiplier),
                created_at,
                DEFAULT_DATA_SOURCE,
            ),
        )
        conn.commit()

    return {
        "ok": True,
        "request_id": request_id,
        "model": model,
        "pricing_model": pricing_model,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "cache_read_tokens": cache_read_tokens,
        "cache_creation_tokens": cache_creation_tokens,
        "total_cost_usd": format_decimal(total_cost),
        "latency_ms": latency_ms,
        "first_token_ms": first_token_ms,
        "status_code": status_code,
    }


def make_handler(db_path: Path):
    class TrackerHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _send_cors_headers(self) -> None:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")
            self.send_header("Access-Control-Allow-Private-Network", "true")

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self._send_cors_headers()
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_OPTIONS(self) -> None:
            self.send_response(204)
            self._send_cors_headers()
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/health":
                try:
                    with open_db(db_path, readonly=True) as conn:
                        cnt = conn.execute(
                            "SELECT COUNT(*) FROM proxy_request_logs WHERE provider_type = ?",
                            (DEFAULT_PROVIDER_TYPE,),
                        ).fetchone()[0]
                        models = [
                            r["model_id"]
                            for r in conn.execute(
                                "SELECT model_id FROM model_pricing WHERE model_id LIKE 'gemini%' ORDER BY model_id"
                            ).fetchall()
                        ]
                    self._send_json(
                        200,
                        {
                            "ok": True,
                            "db_path": str(db_path),
                            "gemini_web_rows": cnt,
                            "gemini_models": models,
                        },
                    )
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                return

            if parsed.path == "/recent":
                try:
                    with open_db(db_path, readonly=True) as conn:
                        rows = [
                            dict(r)
                            for r in conn.execute(
                                """
                                SELECT request_id, model, input_tokens, output_tokens,
                                       cache_read_tokens, cache_creation_tokens, total_cost_usd,
                                       latency_ms, first_token_ms, status_code, session_id, created_at
                                FROM proxy_request_logs
                                WHERE provider_type = ?
                                ORDER BY created_at DESC
                                LIMIT 15
                                """,
                                (DEFAULT_PROVIDER_TYPE,),
                            ).fetchall()
                        ]
                    self._send_json(200, {"ok": True, "rows": rows})
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                return

            if parsed.path in ("/gemini-web-tracker.user.js", "/install.user.js"):
                try:
                    script_path = Path(__file__).resolve().with_name("gemini-web-tracker.user.js")
                    raw = script_path.read_bytes()
                    self.send_response(200)
                    self._send_cors_headers()
                    self.send_header("Content-Type", "application/javascript; charset=utf-8")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                except Exception as exc:
                    self._send_json(500, {"ok": False, "error": str(exc)})
                return

            self._send_json(404, {"ok": False, "error": "Not found"})

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path != "/ingest":
                self._send_json(404, {"ok": False, "error": "Not found"})
                return

            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 2_000_000:
                    self._send_json(400, {"ok": False, "error": "Invalid Content-Length"})
                    return
                body = self.rfile.read(length)
                payload = json.loads(body.decode("utf-8"))
                if not isinstance(payload, dict):
                    self._send_json(400, {"ok": False, "error": "JSON object expected"})
                    return

                result = insert_usage_log(db_path, payload)
                print(
                    f"[ingest] {result['model']} | in={result['input_tokens']} cr={result['cache_read_tokens']} "
                    f"out={result['output_tokens']} | ttft={result['first_token_ms']}ms total={result['latency_ms']}ms "
                    f"| ${result['total_cost_usd']} | HTTP {result['status_code']}",
                    flush=True,
                )
                self._send_json(200, result)
            except Exception as exc:
                print(f"[error] {exc}", flush=True)
                self._send_json(500, {"ok": False, "error": str(exc)})

        def log_message(self, format: str, *args: Any) -> None:
            # Suppress noisy default access logs; ingest logs are printed explicitly.
            return

    return TrackerHandler


def main() -> None:
    parser = argparse.ArgumentParser(description="Gemini Web -> CC Switch usage ingestion server")
    parser.add_argument("--host", default=os.environ.get("TRACKER_HOST", DEFAULT_HOST))
    parser.add_argument("--port", type=int, default=int(os.environ.get("TRACKER_PORT", DEFAULT_PORT)))
    parser.add_argument("--db", default=os.environ.get("CC_SWITCH_DB", str(DEFAULT_DB_PATH)))
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        raise SystemExit(f"CC Switch database not found: {db_path}")

    server = ThreadingHTTPServer((args.host, args.port), make_handler(db_path))
    print(f"Gemini Web CC Switch tracker listening on http://{args.host}:{args.port}", flush=True)
    print(f"Target DB: {db_path}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down tracker server.", flush=True)
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
