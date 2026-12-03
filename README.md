# Gemini Web -> CC Switch Usage Tracker

Logs Gemini Web (`gemini.google.com`) conversations directly into your local CC Switch SQLite database (`%USERPROFILE%\.cc-switch\cc-switch.db`) so they appear in CC Switch's Usage Statistics dashboard alongside CLI/proxy usage.

## Architecture

1. **`gemini-web-tracker.user.js`** (Tampermonkey / Violentmonkey userscript):
   - Hooks `fetch` and `XMLHttpRequest` for Gemini Web generation requests, with a MutationObserver DOM fallback tracker.
   - Measures TTFT (`first_token_ms`), total `latency_ms`, and HTTP `status_code`.
   - Estimates CJK-aware input/output tokens (deduplicating Gemini's cumulative stream frames).
   - Estimates Gemini API-style implicit prefix caching (`cache_read_tokens` within a 5-minute TTL for prefixes >= 1024 tokens on the same session and model; `cache_creation_tokens` is strictly `0`, matching `input_token_semantics = 2`).
   - Sends telemetry via `GM_xmlhttpRequest` to local bridge port `127.0.0.1:15729` (`/ingest`).
2. **`server.py`** (Zero-dependency Python 3 bridge):
   - Looks up unit prices from CC Switch's `model_pricing` table (input, output, and cache read rates).
   - Inserts WAL-safe rows into `proxy_request_logs` with `app_type='gemini'`, `provider_id='gemini-official'`, `provider_type='gemini_web'`, and `data_source='proxy'`.
   - Serves the userscript directly at `127.0.0.1:15729/gemini-web-tracker.user.js` for 1-click Tampermonkey installation.

## Quick Start

1. Start the local bridge:
   - Interactive console: double-click `start_tracker.bat` (or run `python server.py`).
   - Silent background: double-click `start_tracker_silent.vbs` (you can place a shortcut to it in `shell:startup` for auto-start).
2. Install the userscript:
   - With Tampermonkey or Violentmonkey installed, open `127.0.0.1:15729/gemini-web-tracker.user.js` in your browser and click **Install** (or manually copy `gemini-web-tracker.user.js` into a new script).
3. Open `gemini.google.com` and send a message:
   - The bottom-right pill should turn green and show `CC Switch: connected (...)`.
   - After a response completes, click the sync/refresh button in CC Switch -> Usage Statistics.

## Endpoints (127.0.0.1:15729)

- `GET /health` — Check DB connection, row count, and available Gemini pricing models.
- `GET /recent` — Inspect the latest 15 `gemini_web` rows.
- `GET /gemini-web-tracker.user.js` — Serve the userscript for browser installation.
- `POST /ingest` — Insert a usage record.
