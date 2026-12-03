# Gemini Web Usage Tracker (for CC Switch)

Logs Gemini Web (`gemini.google.com`) conversations directly into your local CC Switch SQLite database (`%USERPROFILE%\.cc-switch\cc-switch.db`) so they appear in CC Switch's Usage Statistics dashboard alongside CLI/proxy usage.

## Architecture

1. **`gemini-web-tracker.user.js`** (Tampermonkey / Violentmonkey userscript, `v1.4.0`):
   - **Network Hook + Session-Isolated DOM Fallback**: Hooks `fetch` and `XMLHttpRequest` for Gemini Web generation requests, with a MutationObserver DOM fallback tracker isolated per `sessionId`. Switching conversations pauses active DOM tracking instead of falsely finalizing or restarting it.
   - **SentencePiece-Calibrated Token Estimator**: Models Gemini 256k SentencePiece behavior — single-digit splitting (`split_digits=true`), ~0.68 tok/char for running CJK, camelCase/snake_case subword splitting for code, URL/hex density, indentation/newline tokens, and DOM Markdown syntax compensation (code fences, tables, links, headings).
   - **Thinking & Multimodal Coverage**: Captures collapsed/expanded thinking blocks (`model-thoughts`) and estimates multimodal attachments (images, PDFs, audio, video, code files) according to Gemini's tokenization rules. Reads official `usageMetadata` directly when present in stream payloads.
   - **Monotonic Multi-Turn Context & Implicit Prefix Caching**: Persists per-session cumulative context to prevent token under-counting when Gemini Web's virtual scrolling unloads older turns, and estimates Gemini API-style implicit prefix caching (`cache_read_tokens` within a 5-minute TTL for prefixes >= 1024 tokens; `cache_creation_tokens = 0`, matching `input_token_semantics = 2`).
   - Sends telemetry via `GM_xmlhttpRequest` to local bridge port `127.0.0.1:15729` (`/ingest`).
2. **`server.py`** (Zero-dependency Python 3 bridge):
   - Looks up unit prices from CC Switch's `model_pricing` table (input, output, and cache read rates).
   - Inserts WAL-safe rows into `proxy_request_logs` with `app_type='gemini'`, `provider_id='gemini-official'`, `provider_type='gemini_web'`, and `data_source='proxy'`.
   - Serves the userscript directly at `127.0.0.1:15729/gemini-web-tracker.user.js` for 1-click Tampermonkey installation.

## Quick Start

1. Start the local bridge:
   - Interactive console: double-click `start_tracker.bat` (or run `python server.py`).
   - Silent background: double-click `start_tracker_silent.vbs` (you can place a shortcut to it in `shell:startup` for auto-start).
2. Install or update the userscript:
   - With Tampermonkey or Violentmonkey installed, open `http://127.0.0.1:15729/gemini-web-tracker.user.js` in your browser and click **Install / Update**.
3. Open `gemini.google.com` and send a message:
   - The bottom-right pill should turn green and show `CC Switch: connected (...)`.
   - After a response completes, click the sync/refresh button in CC Switch -> Usage Statistics.

## Endpoints (127.0.0.1:15729)

- `GET /health` — Check DB connection, row count, and available Gemini pricing models.
- `GET /recent` — Inspect the latest 15 `gemini_web` rows.
- `GET /gemini-web-tracker.user.js` — Serve the userscript for browser installation/updates.
- `POST /ingest` — Insert a usage record.
