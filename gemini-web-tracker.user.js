// ==UserScript==
// @name         Gemini Web -> CC Switch Usage Tracker
// @namespace    local.gemini-web-usage-tracker
// @version      1.3.0
// @description  Captures Gemini Web generation requests (network hook + session-isolated DOM fallback, Gemini implicit cache estimation) and logs them to CC Switch SQLite via local bridge.
// @match        *://gemini.google.com/*
// @run-at       document-start
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

(function () {
  'use strict';

  const BRIDGE_ORIGIN = ['http:', '', '127.0.0.1:15729'].join('/');
  const INGEST_URL = `${BRIDGE_ORIGIN}/ingest`;
  const HEALTH_URL = `${BRIDGE_ORIGIN}/health`;
  const DEFAULT_MODEL = 'gemini-4-neon';
  const MODEL_STORAGE_KEY = 'ccswitch_gemini_model_override';
  const BADGE_VISIBLE_KEY = 'ccswitch_badge_visible';

  // Gemini API implicit prefix caching estimation parameters
  // Strictly follows Gemini API semantics: only cache_read_tokens is populated; cache_creation_tokens is always 0.
  const CACHE_STATE_KEY = 'ccswitch_gemini_session_cache_v1';
  const CACHE_MIN_TOKENS = 1024;
  const CACHE_TTL_SEC = 300; // 5 minutes hot prefix window
  const MAX_CACHED_SESSIONS = 60;

  // Multi-conversation isolation & navigation grace parameters
  const ROUTE_SETTLE_GRACE_MS = 650;
  const DOM_SETTLE_DELAY_MS = 1600;
  const PAUSED_TURN_TTL_MS = 15 * 60 * 1000; // 15 minutes
  const PENDING_SUBMIT_TTL_MS = 120 * 1000;
  const SIDEBAR_CLICK_WINDOW_MS = 1500;

  // Map common Gemini Web UI model labels to CC Switch model_pricing IDs
  const MODEL_LABEL_MAP = [
    [/argon/i, 'gemini-4-argon'],
    [/carbon/i, 'gemini-4-carbon'],
    [/neon/i, 'gemini-4-neon'],
    [/hydrogen/i, 'gemini-4-hydrogen'],
    [/3\.8\s*flash/i, 'gemini-3.8-flash'],
    [/3\.7\s*flash/i, 'gemini-3.7-flash'],
    [/3\.6\s*flash/i, 'gemini-3.6-flash'],
    [/3\.5\s*flash\s*lite/i, 'gemini-3.5-flash-lite'],
    [/3\.5\s*flash/i, 'gemini-3.5-flash'],
    [/3\.1\s*pro/i, 'gemini-3.1-pro-preview'],
    [/3\.1\s*flash\s*lite/i, 'gemini-3.1-flash-lite'],
    [/2\.5\s*pro/i, 'gemini-2.5-pro'],
    [/2\.5\s*flash\s*lite/i, 'gemini-2.5-flash-lite'],
    [/2\.5\s*flash/i, 'gemini-2.5-flash'],
    [/thinking|pro|推理|思考/i, 'gemini-4-neon'],
    [/flash|fast|快速/i, 'gemini-4-hydrogen'],
  ];

  let badgeEl = null;
  let lastKnownPath = location.pathname;
  let routeChangedAt = 0;
  let lastConversationClickAt = 0;

  // Session-isolated state maps
  const pendingSubmits = new Map(); // sessionId -> PendingSubmit
  const activeDomTurns = new Map(); // sessionId -> DomTurnState
  const activeNetRequests = new Set(); // Set<NetRequestCtx>
  const lastNetworkIngestBySession = new Map(); // sessionId -> epoch ms
  const lastDomIngestBySession = new Map(); // sessionId -> epoch ms

  function getConfiguredModel() {
    const override = (GM_getValue(MODEL_STORAGE_KEY, '') || '').trim();
    if (override) return override;
    return detectModelFromDOM() || DEFAULT_MODEL;
  }

  function detectModelFromDOM() {
    try {
      const selectors = [
        'bard-mode-switcher button',
        '[data-test-id="bard-mode-menu-button"]',
        'button[aria-label*="model" i]',
        'button[aria-label*="Gemini" i]',
        '.logo-pill-label-container',
        '.input-area-switch',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el && el.textContent) {
          const text = el.textContent.trim();
          for (const [re, modelId] of MODEL_LABEL_MAP) {
            if (re.test(text)) return modelId;
          }
        }
      }
    } catch (_) {}
    return '';
  }

  function getSessionIdFromPath(pathname = location.pathname) {
    const match = String(pathname || '').match(/\/app\/([a-zA-Z0-9_-]+)/);
    return match ? `gemini-web:${match[1]}` : 'gemini-web:new';
  }

  function getSessionId() {
    return getSessionIdFromPath(location.pathname);
  }

  function loadSessionCacheMap() {
    try {
      const raw = GM_getValue(CACHE_STATE_KEY, '{}');
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  function saveSessionCacheMap(map) {
    try {
      const entries = Object.entries(map);
      if (entries.length > MAX_CACHED_SESSIONS) {
        entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
        map = Object.fromEntries(entries.slice(0, MAX_CACHED_SESSIONS));
      }
      GM_setValue(CACHE_STATE_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  // Split total prompt context into (uncached input_tokens, cache_read_tokens, cache_creation_tokens=0)
  // Matches CC Switch input_token_semantics=2 (input_tokens and cache_read_tokens are mutually exclusive).
  function splitGeminiCacheTokens(sessionId, model, totalInputTokens, promptTokens, nowSec) {
    const total = Math.max(1, Math.round(totalInputTokens || 0));
    const freshPrompt = Math.max(1, Math.round(promptTokens || 0));
    if (!sessionId || sessionId === 'gemini-web:new') {
      return { inputTokens: total, cacheReadTokens: 0, cacheCreationTokens: 0 };
    }

    const map = loadSessionCacheMap();
    const prev = map[sessionId];
    if (
      prev &&
      prev.model === model &&
      typeof prev.updatedAt === 'number' &&
      nowSec - prev.updatedAt >= 0 &&
      nowSec - prev.updatedAt <= CACHE_TTL_SEC &&
      prev.prefixTokens >= CACHE_MIN_TOKENS
    ) {
      const maxCacheable = Math.max(0, total - freshPrompt);
      const cacheRead = Math.min(prev.prefixTokens, maxCacheable);
      if (cacheRead >= CACHE_MIN_TOKENS) {
        return {
          inputTokens: Math.max(1, total - cacheRead),
          cacheReadTokens: cacheRead,
          cacheCreationTokens: 0,
        };
      }
    }

    return { inputTokens: total, cacheReadTokens: 0, cacheCreationTokens: 0 };
  }

  function recordSessionPrefixCache(sessionId, model, totalInputTokens, outputTokens, nowSec) {
    if (!sessionId || sessionId === 'gemini-web:new') return;
    const prefixTokens = Math.max(0, Math.round(totalInputTokens || 0)) + Math.max(0, Math.round(outputTokens || 0));
    if (prefixTokens <= 0) return;

    const map = loadSessionCacheMap();
    map[sessionId] = {
      model,
      prefixTokens,
      updatedAt: nowSec,
    };
    saveSessionCacheMap(map);
  }

  // CJK-aware token estimator (close to SentencePiece/Gemini tokenizer ratios)
  function estimateTokens(text) {
    if (!text) return 0;
    const cleaned = String(text).trim();
    if (!cleaned) return 0;
    const cjkMatches = cleaned.match(/[\u3000-\u9fff\uf900-\ufaff\uac00-\ud7af]/g);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const nonCjkCount = Math.max(0, cleaned.length - cjkCount);
    return Math.max(1, Math.round(cjkCount * 0.9 + nonCjkCount / 3.8));
  }

  function extractUrl(input) {
    if (!input) return '';
    if (typeof input === 'string') return input;
    if (typeof input.url === 'string') return input.url;
    if (typeof input.href === 'string') return input.href;
    try {
      return String(input);
    } catch (_) {
      return '';
    }
  }

  function isGenerationEndpoint(url) {
    if (!url) return false;
    return (
      url.includes('StreamGenerate') ||
      url.includes('BardFrontendService') ||
      url.includes('GenerateContent') ||
      url.includes('streamGenerateContent')
    );
  }

  function extractPromptFromBody(body) {
    try {
      let raw = '';
      if (typeof body === 'string') {
        raw = body;
      } else if (body instanceof URLSearchParams) {
        raw = body.toString();
      } else if (body instanceof FormData) {
        raw = String(body.get('f.req') || '');
      }
      if (!raw) return '';

      const params = new URLSearchParams(raw);
      const freq = params.get('f.req') || raw;
      const decoded = decodeURIComponent(freq);
      const parsed = JSON.parse(decoded);
      if (Array.isArray(parsed) && typeof parsed[1] === 'string') {
        const inner = JSON.parse(parsed[1]);
        if (Array.isArray(inner) && Array.isArray(inner[0]) && typeof inner[0][0] === 'string') {
          return inner[0][0];
        }
      }
      return decoded.slice(0, 4000);
    } catch (_) {
      return '';
    }
  }

  // Extract conversation ID (c_<hex>) directly from Gemini StreamGenerate payload
  function extractSessionIdFromStream(rawStreamText) {
    if (!rawStreamText) return '';
    try {
      const m = rawStreamText.match(/\\?"c_([a-zA-Z0-9_-]{8,})\\?"/);
      if (m && m[1]) {
        return `gemini-web:${m[1]}`;
      }
    } catch (_) {}
    return '';
  }

  function getPromptInputText() {
    try {
      const selectors = [
        '.ql-editor[contenteditable="true"]',
        'rich-textarea [contenteditable="true"]',
        'div[role="textbox"][contenteditable="true"]',
        'textarea',
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          const text = (el.innerText || el.value || '').trim();
          if (text) return text;
        }
      }
    } catch (_) {}
    return '';
  }

  function getLastUserQueryText() {
    try {
      const queries = document.querySelectorAll('user-query, .query-text');
      if (queries.length > 0) {
        return (queries[queries.length - 1].innerText || '').trim();
      }
    } catch (_) {}
    return '';
  }

  function getResponseNodes() {
    const primary = document.querySelectorAll('model-response');
    if (primary.length > 0) return Array.from(primary);
    return Array.from(document.querySelectorAll('message-content, .model-response-text'));
  }

  function getResponseText(node) {
    if (!node) return '';
    try {
      const markdown = node.querySelector('message-content, .markdown, .model-response-text');
      return ((markdown || node).innerText || '').trim();
    } catch (_) {
      return '';
    }
  }

  function isGeneratingInDOM() {
    try {
      const stopSelectors = [
        'button[aria-label*="Stop" i]',
        'button[aria-label*="停止"]',
        'button[mattooltip*="Stop" i]',
        'button[mattooltip*="停止"]',
        '.stop-icon',
        'mat-icon[fonticon="stop"]',
      ];
      for (const sel of stopSelectors) {
        const el = document.querySelector(sel);
        if (el && el.offsetParent !== null) return true;
      }
    } catch (_) {}
    return false;
  }

  // Estimate full conversation context visible in DOM + current prompt
  function estimateTotalInputTokens(promptText, excludeLastResponse = false) {
    let contextText = '';
    try {
      const queryNodes = Array.from(document.querySelectorAll('user-query, .query-text'));
      const respNodes = getResponseNodes();
      const keptRespNodes = excludeLastResponse && respNodes.length > 0
        ? respNodes.slice(0, -1)
        : respNodes;

      const parts = [];
      for (const n of queryNodes) {
        const t = (n.innerText || '').trim();
        if (t) parts.push(t);
      }
      for (const n of keptRespNodes) {
        const t = getResponseText(n);
        if (t) parts.push(t);
      }
      contextText = parts.join('\n');
    } catch (_) {}

    const effectivePrompt = promptText || getLastUserQueryText();
    const promptTokens = estimateTokens(effectivePrompt);
    const contextTokens = estimateTokens(contextText);
    const totalInputTokens = contextTokens > promptTokens
      ? contextTokens
      : Math.max(1, promptTokens + Math.round(contextTokens * 0.8));

    return { totalInputTokens, promptTokens };
  }

  // Gemini StreamGenerate sends cumulative text snapshots across chunks.
  // Extract the longest response text snapshot rather than summing all frames.
  // Only fall back to reading DOM if the user is still viewing the same conversation!
  function extractLongestTextFromStream(rawStreamText, expectedSessionId) {
    let best = '';
    try {
      const lines = rawStreamText.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('[[')) continue;
        let outer;
        try {
          outer = JSON.parse(trimmed);
        } catch (_) {
          continue;
        }
        if (!Array.isArray(outer)) continue;
        for (const frame of outer) {
          if (!Array.isArray(frame) || typeof frame[2] !== 'string') continue;
          try {
            const payload = JSON.parse(frame[2]);
            const candidates = payload?.[4];
            if (Array.isArray(candidates)) {
              for (const cand of candidates) {
                const parts = cand?.[1];
                if (Array.isArray(parts)) {
                  const joined = parts.filter((x) => typeof x === 'string').join('\n');
                  if (joined.length > best.length) best = joined;
                }
              }
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    if (!best && expectedSessionId && getSessionId() === expectedSessionId) {
      const responses = getResponseNodes();
      if (responses.length > 0) {
        best = getResponseText(responses[responses.length - 1]);
      }
    }
    return best;
  }

  function updateBadge(text, ok = true) {
    if (!badgeEl) return;
    badgeEl.textContent = text;
    badgeEl.style.borderColor = ok ? '#22c55e' : '#ef4444';
  }

  function countBackgroundActive(excludeSessionId) {
    const activeSessions = new Set();
    for (const req of activeNetRequests) {
      if (req.sessionId && req.sessionId !== excludeSessionId) {
        activeSessions.add(req.sessionId);
      }
    }
    for (const [sid, turn] of activeDomTurns.entries()) {
      if (sid !== excludeSessionId && turn) {
        activeSessions.add(sid);
      }
    }
    return activeSessions.size;
  }

  function hasActiveNetRequestForSession(sessionId) {
    for (const req of activeNetRequests) {
      if (req.sessionId === sessionId) return true;
    }
    return false;
  }

  function clearDomTurn(sessionId) {
    const turn = activeDomTurns.get(sessionId);
    if (!turn) return;
    if (turn.settleTimer) {
      clearTimeout(turn.settleTimer);
      turn.settleTimer = null;
    }
    activeDomTurns.delete(sessionId);
  }

  function pruneStaleTurns() {
    const now = performance.now();
    for (const [sid, turn] of activeDomTurns.entries()) {
      if (turn.state === 'paused' && now - (turn.pausedAt || turn.lastUpdateAt) > PAUSED_TURN_TTL_MS) {
        clearDomTurn(sid);
      }
    }
  }

  function refreshBadgeForCurrentRoute() {
    const currentSid = getSessionId();
    const bgCount = countBackgroundActive(currentSid);
    const currentTurn = activeDomTurns.get(currentSid);
    const hasNetHere = hasActiveNetRequestForSession(currentSid);

    if (hasNetHere) {
      const suffix = bgCount > 0 ? ` (+${bgCount} bg)` : '';
      updateBadge(`CC Switch: streaming (${getConfiguredModel()})${suffix}...`, true);
    } else if (currentTurn && currentTurn.state === 'active') {
      const suffix = bgCount > 0 ? ` (+${bgCount} bg)` : '';
      updateBadge(`CC Switch: tracking (${currentTurn.model})${suffix}...`, true);
    } else if (bgCount > 0) {
      updateBadge(`CC Switch: ready (${bgCount} bg tracking)`, true);
    } else {
      updateBadge(`CC Switch: connected (${getConfiguredModel()})`, true);
    }
  }

  // Handle SPA route transitions cleanly so switching conversations never corrupts tracking
  function handleRouteChange(newPath) {
    if (newPath === lastKnownPath) return;
    const prevPath = lastKnownPath;
    const prevSid = getSessionIdFromPath(prevPath);
    const nextSid = getSessionIdFromPath(newPath);
    lastKnownPath = newPath;
    routeChangedAt = performance.now();

    if (prevSid === nextSid) return;

    pruneStaleTurns();

    // Case 1: New chat (/app) automatically assigned a conversation ID (/app/<id>) after submit.
    // Guard against the user manually clicking a history item in the sidebar from /app.
    const isLikelyNewChatRedirect =
      prevSid === 'gemini-web:new' &&
      nextSid !== 'gemini-web:new' &&
      Date.now() - lastConversationClickAt > SIDEBAR_CLICK_WINDOW_MS &&
      (pendingSubmits.has('gemini-web:new') ||
        activeDomTurns.has('gemini-web:new') ||
        hasActiveNetRequestForSession('gemini-web:new'));

    if (isLikelyNewChatRedirect) {
      if (pendingSubmits.has('gemini-web:new')) {
        const ps = pendingSubmits.get('gemini-web:new');
        pendingSubmits.delete('gemini-web:new');
        ps.sessionId = nextSid;
        pendingSubmits.set(nextSid, ps);
      }
      if (activeDomTurns.has('gemini-web:new')) {
        const turn = activeDomTurns.get('gemini-web:new');
        activeDomTurns.delete('gemini-web:new');
        turn.sessionId = nextSid;
        activeDomTurns.set(nextSid, turn);
      }
      for (const req of activeNetRequests) {
        if (req.sessionId === 'gemini-web:new') {
          req.sessionId = nextSid;
        }
      }
      return;
    }

    // Case 2: User navigated to a different conversation (A -> B).
    // Pause A's DOM turn (clear its settle timer so it NEVER falsely finalizes on B's page!)
    const prevTurn = activeDomTurns.get(prevSid);
    if (prevTurn) {
      if (prevTurn.settleTimer) {
        clearTimeout(prevTurn.settleTimer);
        prevTurn.settleTimer = null;
      }
      prevTurn.state = 'paused';
      prevTurn.pausedAt = performance.now();
      prevTurn.node = null; // Detached when Angular swaps route views
      prevTurn.baselineLastNode = null; // Old DOM refs become stale across route reloads
    }

    refreshBadgeForCurrentRoute();
  }

  function installNavigationHook() {
    const targetWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const hist = targetWin.history;
    if (hist && !hist.__ccswitchNavHooked) {
      const origPush = hist.pushState;
      const origReplace = hist.replaceState;
      hist.pushState = function () {
        const res = origPush.apply(this, arguments);
        handleRouteChange(location.pathname);
        return res;
      };
      hist.replaceState = function () {
        const res = origReplace.apply(this, arguments);
        handleRouteChange(location.pathname);
        return res;
      };
      hist.__ccswitchNavHooked = true;
    }

    targetWin.addEventListener('popstate', () => {
      handleRouteChange(location.pathname);
    });

    // Detect sidebar / conversation list clicks to distinguish manual switch from new-chat redirect
    document.addEventListener(
      'click',
      (e) => {
        const target = e.target && e.target.closest
          ? e.target.closest('a[href*="/app/"], [data-test-id="conversation"], .conversation, [role="listitem"]')
          : null;
        if (target) {
          lastConversationClickAt = Date.now();
        }
      },
      true
    );
  }

  function sendToBridge(record, source = 'net', cacheMeta = null) {
    const now = Date.now();
    const sid = record.session_id || 'gemini-web:new';

    if (source === 'net') {
      lastNetworkIngestBySession.set(sid, now);
      // Network hook owns this turn; cancel any parallel DOM fallback for the same session
      clearDomTurn(sid);
      pendingSubmits.delete(sid);
    } else if (source === 'dom') {
      const lastNet = lastNetworkIngestBySession.get(sid) || 0;
      const lastDom = lastDomIngestBySession.get(sid) || 0;
      if (now - lastNet < 10000 || now - lastDom < 2500) {
        return;
      }
      lastDomIngestBySession.set(sid, now);
    }

    if (record.status_code === 200 && cacheMeta) {
      const completedAtSec = Math.floor(now / 1000);
      // Strictly use the request's own session_id, never the currently viewed route's session_id
      recordSessionPrefixCache(
        sid,
        record.model,
        cacheMeta.totalInputTokens,
        record.output_tokens,
        completedAtSec
      );
    }

    GM_xmlhttpRequest({
      method: 'POST',
      url: INGEST_URL,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify(record),
      onload(res) {
        try {
          const data = JSON.parse(res.responseText);
          if (data.ok) {
            const genSec = Math.max(0.1, (record.latency_ms - (record.first_token_ms || 0)) / 1000);
            const tps = Math.round(record.output_tokens / genSec);
            const cr = data.cache_read_tokens || 0;
            const bgTag = sid !== getSessionId() ? ' [bg]' : '';
            if (cr > 0) {
              const totalIn = (data.input_tokens || 0) + cr;
              const hitPct = Math.round((cr / Math.max(1, totalIn)) * 100);
              updateBadge(
                `CC Switch${bgTag}: ${data.model} | ${data.input_tokens}+${cr}c/${data.output_tokens} tok (${hitPct}% hit) | ${tps} tok/s | $${data.total_cost_usd}`,
                true
              );
            } else {
              updateBadge(
                `CC Switch${bgTag}: ${data.model} | ${data.input_tokens}/${data.output_tokens} tok | ${tps} tok/s | $${data.total_cost_usd}`,
                true
              );
            }
            return;
          }
        } catch (_) {}
        updateBadge(`CC Switch: bridge HTTP ${res.status}`, false);
      },
      onerror() {
        updateBadge('CC Switch: bridge offline (127.0.0.1:15729)', false);
      },
    });
  }

  function resolveNetFinalSessionId(reqCtx, rawText) {
    // 1. If the request started on an existing conversation, lock to it permanently
    if (reqCtx.initialSessionId && reqCtx.initialSessionId !== 'gemini-web:new') {
      return reqCtx.initialSessionId;
    }
    // 2. If it started on /app (new chat), prefer session ID extracted from the response stream
    const fromStream = extractSessionIdFromStream(rawText);
    if (fromStream) return fromStream;
    // 3. Otherwise use the migrated sessionId (only updated on genuine new-chat redirect)
    if (reqCtx.sessionId && reqCtx.sessionId !== 'gemini-web:new') {
      return reqCtx.sessionId;
    }
    return 'gemini-web:new';
  }

  function installFetchHook() {
    const targetWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const origFetch = targetWin.fetch;
    if (!origFetch || origFetch.__ccswitchHooked) return;

    const hookedFetch = function (input, init) {
      const url = extractUrl(input);
      if (!isGenerationEndpoint(url)) {
        return origFetch.apply(this, arguments);
      }

      const tStart = performance.now();
      const createdAt = Math.floor(Date.now() / 1000);
      const initialSessionId = getSessionId();
      const pending = pendingSubmits.get(initialSessionId);
      const promptText = extractPromptFromBody(init && init.body) || (pending && pending.promptText) || '';
      const { totalInputTokens, promptTokens } = estimateTotalInputTokens(promptText, false);
      const model = getConfiguredModel();
      const split = splitGeminiCacheTokens(initialSessionId, model, totalInputTokens, promptTokens, createdAt);

      const reqCtx = { initialSessionId, sessionId: initialSessionId, model, tStart };
      activeNetRequests.add(reqCtx);
      refreshBadgeForCurrentRoute();

      return origFetch.apply(this, arguments).then(
        (response) => {
          try {
            const clone = response.clone();
            const status = response.status;
            const reader = clone.body && clone.body.getReader ? clone.body.getReader() : null;

            if (!reader) {
              activeNetRequests.delete(reqCtx);
              const latencyMs = Math.round(performance.now() - tStart);
              const finalSessionId = resolveNetFinalSessionId(reqCtx, '');
              sendToBridge(
                {
                  model,
                  request_model: `gemini-web/${model}`,
                  input_tokens: split.inputTokens,
                  output_tokens: 0,
                  cache_read_tokens: split.cacheReadTokens,
                  cache_creation_tokens: 0,
                  latency_ms: latencyMs,
                  first_token_ms: null,
                  status_code: status,
                  session_id: finalSessionId,
                  created_at: createdAt,
                },
                'net',
                { totalInputTokens }
              );
              return response;
            }

            const decoder = new TextDecoder();
            let firstTokenMs = null;
            let rawText = '';

            (async () => {
              try {
                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;
                  const chunk = decoder.decode(value, { stream: true });
                  rawText += chunk;
                  if (firstTokenMs === null && rawText.length > 200) {
                    firstTokenMs = Math.round(performance.now() - tStart);
                  }
                }
                activeNetRequests.delete(reqCtx);
                const latencyMs = Math.round(performance.now() - tStart);
                setTimeout(() => {
                  const finalSessionId = resolveNetFinalSessionId(reqCtx, rawText);
                  const outputText = extractLongestTextFromStream(rawText, finalSessionId);
                  const outputTokens = estimateTokens(outputText);
                  sendToBridge(
                    {
                      model,
                      request_model: `gemini-web/${model}`,
                      input_tokens: split.inputTokens,
                      output_tokens: outputTokens,
                      cache_read_tokens: split.cacheReadTokens,
                      cache_creation_tokens: 0,
                      latency_ms: latencyMs,
                      first_token_ms: firstTokenMs,
                      status_code: status,
                      session_id: finalSessionId,
                      created_at: createdAt,
                    },
                    'net',
                    { totalInputTokens }
                  );
                }, 150);
              } catch (err) {
                activeNetRequests.delete(reqCtx);
                const latencyMs = Math.round(performance.now() - tStart);
                const finalSessionId = resolveNetFinalSessionId(reqCtx, rawText);
                sendToBridge(
                  {
                    model,
                    request_model: `gemini-web/${model}`,
                    input_tokens: split.inputTokens,
                    output_tokens: 0,
                    cache_read_tokens: split.cacheReadTokens,
                    cache_creation_tokens: 0,
                    latency_ms: latencyMs,
                    first_token_ms: firstTokenMs,
                    status_code: status || 500,
                    error_message: String(err),
                    session_id: finalSessionId,
                    created_at: createdAt,
                  },
                  'net'
                );
              }
            })();
          } catch (_) {
            activeNetRequests.delete(reqCtx);
          }
          return response;
        },
        (err) => {
          activeNetRequests.delete(reqCtx);
          const latencyMs = Math.round(performance.now() - tStart);
          const finalSessionId = resolveNetFinalSessionId(reqCtx, '');
          sendToBridge(
            {
              model,
              request_model: `gemini-web/${model}`,
              input_tokens: split.inputTokens,
              output_tokens: 0,
              cache_read_tokens: split.cacheReadTokens,
              cache_creation_tokens: 0,
              latency_ms: latencyMs,
              first_token_ms: null,
              status_code: 0,
              error_message: String(err),
              session_id: finalSessionId,
              created_at: createdAt,
            },
            'net'
          );
          throw err;
        }
      );
    };

    hookedFetch.__ccswitchHooked = true;
    targetWin.fetch = hookedFetch;
  }

  function installXhrHook() {
    const targetWin = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
    const XHR = targetWin.XMLHttpRequest;
    if (!XHR || XHR.prototype.__ccswitchHooked) return;

    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;

    XHR.prototype.open = function (method, url) {
      this.__ccswitchUrl = extractUrl(url);
      return origOpen.apply(this, arguments);
    };

    XHR.prototype.send = function (body) {
      if (isGenerationEndpoint(this.__ccswitchUrl)) {
        const tStart = performance.now();
        const createdAt = Math.floor(Date.now() / 1000);
        const initialSessionId = getSessionId();
        const pending = pendingSubmits.get(initialSessionId);
        const promptText = extractPromptFromBody(body) || (pending && pending.promptText) || '';
        const { totalInputTokens, promptTokens } = estimateTotalInputTokens(promptText, false);
        const model = getConfiguredModel();
        const split = splitGeminiCacheTokens(initialSessionId, model, totalInputTokens, promptTokens, createdAt);
        let firstTokenMs = null;

        const reqCtx = { initialSessionId, sessionId: initialSessionId, model, tStart };
        activeNetRequests.add(reqCtx);
        refreshBadgeForCurrentRoute();

        this.addEventListener('readystatechange', () => {
          if (this.readyState === 3 && firstTokenMs === null) {
            if ((this.responseText || '').length > 200) {
              firstTokenMs = Math.round(performance.now() - tStart);
            }
          } else if (this.readyState === 4) {
            activeNetRequests.delete(reqCtx);
            const latencyMs = Math.round(performance.now() - tStart);
            const rawText = this.responseText || '';
            const status = this.status || 200;
            setTimeout(() => {
              const finalSessionId = resolveNetFinalSessionId(reqCtx, rawText);
              const outputText = extractLongestTextFromStream(rawText, finalSessionId);
              const outputTokens = estimateTokens(outputText);
              sendToBridge(
                {
                  model,
                  request_model: `gemini-web/${model}`,
                  input_tokens: split.inputTokens,
                  output_tokens: outputTokens,
                  cache_read_tokens: split.cacheReadTokens,
                  cache_creation_tokens: 0,
                  latency_ms: latencyMs,
                  first_token_ms: firstTokenMs,
                  status_code: status,
                  session_id: finalSessionId,
                  created_at: createdAt,
                },
                'net',
                { totalInputTokens }
              );
            }, 150);
          }
        });
      }
      return origSend.apply(this, arguments);
    };

    XHR.prototype.__ccswitchHooked = true;
  }

  // Session-isolated DOM-based fallback tracker:
  // Catches replies even if Google changes RPC URLs or MV3 sandbox isolates fetch/XHR,
  // while pausing/resuming cleanly across conversation switches without false completions or duplicate records.
  function installDomFallbackTracker() {
    function markUserSubmit() {
      const promptText = getPromptInputText();
      if (!promptText) return;
      const sessionId = getSessionId();
      const nodes = getResponseNodes();
      const lastNode = nodes.length ? nodes[nodes.length - 1] : null;
      const inputSnapshot = estimateTotalInputTokens(promptText, false);
      const captured = {
        tStart: performance.now(),
        createdAt: Math.floor(Date.now() / 1000),
        promptText,
        sessionId,
        baselineCount: nodes.length,
        baselineLastNode: lastNode,
        baselineLastTextLen: lastNode ? getResponseText(lastNode).length : 0,
        inputSnapshot,
      };
      pendingSubmits.set(sessionId, captured);
      setTimeout(() => {
        if (pendingSubmits.get(captured.sessionId) === captured) {
          pendingSubmits.delete(captured.sessionId);
        }
      }, PENDING_SUBMIT_TTL_MS);
    }

    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          markUserSubmit();
        }
      },
      true
    );

    document.addEventListener(
      'click',
      (e) => {
        const btn = e.target && e.target.closest ? e.target.closest('button') : null;
        if (!btn) return;
        const label = (btn.getAttribute('aria-label') || btn.textContent || '').trim();
        if (/send|submit|发送|提交/i.test(label) || btn.classList.contains('send-button')) {
          markUserSubmit();
        }
      },
      true
    );

    function scheduleSettle(turn) {
      if (!turn || turn.state !== 'active') return;
      if (turn.settleTimer) clearTimeout(turn.settleTimer);
      turn.settleTimer = setTimeout(() => finalizeDomTurn(turn), DOM_SETTLE_DELAY_MS);
    }

    function finalizeDomTurn(turn) {
      if (!turn) return;
      // Strict guard: only finalize if this turn is still active AND the user is currently on its conversation!
      if (activeDomTurns.get(turn.sessionId) !== turn || turn.state !== 'active') return;
      if (getSessionId() !== turn.sessionId) {
        if (turn.settleTimer) {
          clearTimeout(turn.settleTimer);
          turn.settleTimer = null;
        }
        turn.state = 'paused';
        turn.pausedAt = performance.now();
        turn.node = null;
        turn.baselineLastNode = null;
        return;
      }

      if (isGeneratingInDOM()) {
        scheduleSettle(turn);
        return;
      }

      const nodes = getResponseNodes();
      const targetNode = turn.node && document.contains(turn.node)
        ? turn.node
        : (nodes.length > turn.baselineCount ? nodes[nodes.length - 1] : null);
      const outputText = getResponseText(targetNode) || turn.lastText || '';

      clearDomTurn(turn.sessionId);
      pendingSubmits.delete(turn.sessionId);

      // Skip if network hook already reported this session's turn
      const lastNet = lastNetworkIngestBySession.get(turn.sessionId) || 0;
      if (Date.now() - lastNet < 10000) return;
      if (!outputText || outputText.length < 1) return;

      const latencyMs = Math.max(100, Math.round(turn.lastUpdateAt - turn.tStart));
      const firstTokenMs = turn.firstTokenMs !== null ? Math.min(turn.firstTokenMs, latencyMs) : null;
      const { totalInputTokens, promptTokens } = turn.inputSnapshot || estimateTotalInputTokens(turn.promptText, true);
      const outputTokens = estimateTokens(outputText);
      const split = splitGeminiCacheTokens(turn.sessionId, turn.model, totalInputTokens, promptTokens, turn.createdAt);

      sendToBridge(
        {
          model: turn.model,
          request_model: `gemini-web-dom/${turn.model}`,
          input_tokens: split.inputTokens,
          output_tokens: outputTokens,
          cache_read_tokens: split.cacheReadTokens,
          cache_creation_tokens: 0,
          latency_ms: latencyMs,
          first_token_ms: firstTokenMs,
          status_code: 200,
          session_id: turn.sessionId,
          created_at: turn.createdAt,
        },
        'dom',
        { totalInputTokens }
      );
    }

    function checkDomProgress() {
      if (location.pathname !== lastKnownPath) {
        handleRouteChange(location.pathname);
      }

      const nowPerf = performance.now();
      const currentSid = getSessionId();
      const existingTurn = activeDomTurns.get(currentSid);
      const pending = pendingSubmits.get(currentSid);

      // Wait briefly after a route switch for Angular to finish swapping DOM nodes
      // so stale stop-icons or previous conversation nodes don't trigger false starts.
      if (nowPerf - routeChangedAt < ROUTE_SETTLE_GRACE_MS && !pending) {
        return;
      }

      const generating = isGeneratingInDOM();
      const nodes = getResponseNodes();
      const lastNode = nodes.length ? nodes[nodes.length - 1] : null;
      const lastText = getResponseText(lastNode);

      // Case A: Returning to a conversation that was paused when user switched away
      if (existingTurn && existingTurn.state === 'paused') {
        existingTurn.state = 'active';
        existingTurn.pausedAt = null;
        if (lastNode && (nodes.length > existingTurn.baselineCount || existingTurn.baselineCount === 0)) {
          existingTurn.node = lastNode;
          if (lastText.length > existingTurn.lastTextLen) {
            existingTurn.lastText = lastText;
            existingTurn.lastTextLen = lastText.length;
            existingTurn.lastUpdateAt = nowPerf;
            if (existingTurn.firstTokenMs === null && lastText.length >= 4) {
              existingTurn.firstTokenMs = Math.max(50, Math.round(nowPerf - existingTurn.tStart));
            }
          }
        }
        refreshBadgeForCurrentRoute();
        scheduleSettle(existingTurn);
        return;
      }

      // Case B: No active turn for this conversation yet
      if (!existingTurn) {
        // If a network request is already actively tracking this session, no need to start a duplicate DOM turn
        // unless we want DOM as backup; starting it is fine only when generating or new response node appears.
        const hasNewResponseNode = Boolean(
          pending &&
          (nodes.length > pending.baselineCount ||
            (lastNode && lastNode !== pending.baselineLastNode))
        );

        if (generating || hasNewResponseNode) {
          // If this session was just ingested by network hook, do not re-create a DOM turn
          const lastNet = lastNetworkIngestBySession.get(currentSid) || 0;
          if (!pending && Date.now() - lastNet < 10000) return;

          const tStart = pending ? pending.tStart : nowPerf;
          const createdAt = pending ? pending.createdAt : Math.floor(Date.now() / 1000);
          const promptText = pending ? pending.promptText : getLastUserQueryText();
          const baselineCount = pending ? pending.baselineCount : Math.max(0, nodes.length - 1);
          const baselineLastNode = pending ? pending.baselineLastNode : null;
          const model = getConfiguredModel();
          const inputSnapshot = pending && pending.inputSnapshot
            ? pending.inputSnapshot
            : estimateTotalInputTokens(promptText, true);

          const isAlreadyNewNode = Boolean(
            lastNode && (nodes.length > baselineCount || lastNode !== baselineLastNode)
          );

          const newTurn = {
            sessionId: currentSid,
            state: 'active',
            pausedAt: null,
            settleTimer: null,
            tStart,
            createdAt,
            promptText,
            model,
            baselineCount,
            baselineLastNode,
            inputSnapshot,
            node: isAlreadyNewNode ? lastNode : null,
            firstTokenMs:
              isAlreadyNewNode && lastText.length >= 4
                ? Math.max(50, Math.round(nowPerf - tStart))
                : null,
            lastText: isAlreadyNewNode ? lastText : '',
            lastTextLen: isAlreadyNewNode ? lastText.length : 0,
            lastUpdateAt: nowPerf,
          };
          activeDomTurns.set(currentSid, newTurn);
          refreshBadgeForCurrentRoute();
          scheduleSettle(newTurn);
        }
        return;
      }

      // Case C: Active turn on the current conversation — track incremental text updates
      const isNewNode = Boolean(
        lastNode &&
        (lastNode === existingTurn.node ||
          nodes.length > existingTurn.baselineCount ||
          (existingTurn.baselineLastNode !== null && lastNode !== existingTurn.baselineLastNode))
      );
      if (isNewNode) {
        existingTurn.node = lastNode;
        if (lastText.length !== existingTurn.lastTextLen) {
          existingTurn.lastText = lastText;
          existingTurn.lastTextLen = lastText.length;
          existingTurn.lastUpdateAt = nowPerf;
          if (existingTurn.firstTokenMs === null && lastText.length >= 4) {
            existingTurn.firstTokenMs = Math.max(50, Math.round(nowPerf - existingTurn.tStart));
          }
          scheduleSettle(existingTurn);
          return;
        }
      }

      if (generating) {
        scheduleSettle(existingTurn);
      }
    }

    const observer = new MutationObserver(() => {
      checkDomProgress();
    });

    const startObserver = () => {
      if (!document.body) return;
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    };

    if (document.body) {
      startObserver();
    } else {
      document.addEventListener('DOMContentLoaded', startObserver);
    }

    // Periodic safety check in case a resumed conversation finishes without firing a DOM mutation
    setInterval(() => {
      if (location.pathname !== lastKnownPath) {
        handleRouteChange(location.pathname);
      }
      const currentSid = getSessionId();
      const turn = activeDomTurns.get(currentSid);
      if (turn && turn.state === 'paused' && performance.now() - routeChangedAt >= ROUTE_SETTLE_GRACE_MS) {
        checkDomProgress();
      }
    }, 500);
  }

  function mountBadge() {
    if (!GM_getValue(BADGE_VISIBLE_KEY, true)) return;
    if (badgeEl || !document.body) return;

    badgeEl = document.createElement('div');
    badgeEl.style.cssText = [
      'position:fixed',
      'right:14px',
      'bottom:10px',
      'z-index:99999',
      'padding:4px 10px',
      'border-radius:999px',
      'background:rgba(20,20,24,0.86)',
      'color:#e5e7eb',
      'border:1px solid #4b5563',
      'font:11px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace',
      'pointer-events:auto',
      'cursor:pointer',
      'backdrop-filter:blur(6px)',
      'opacity:0.75',
      'transition:opacity 0.2s',
    ].join(';');
    badgeEl.title = 'Click to set Gemini model ID for CC Switch';
    badgeEl.textContent = `CC Switch: ready (${getConfiguredModel()})`;
    badgeEl.addEventListener('mouseenter', () => (badgeEl.style.opacity = '1'));
    badgeEl.addEventListener('mouseleave', () => (badgeEl.style.opacity = '0.75'));
    badgeEl.addEventListener('click', promptModelOverride);
    document.body.appendChild(badgeEl);

    GM_xmlhttpRequest({
      method: 'GET',
      url: HEALTH_URL,
      onload(res) {
        if (res.status === 200) {
          refreshBadgeForCurrentRoute();
        } else {
          updateBadge(`CC Switch: bridge HTTP ${res.status}`, false);
        }
      },
      onerror() {
        updateBadge('CC Switch: bridge offline (127.0.0.1:15729)', false);
      },
    });
  }

  function promptModelOverride() {
    const current = GM_getValue(MODEL_STORAGE_KEY, '');
    const next = prompt(
      'Enter CC Switch model_id (leave empty for auto-detect):\nExamples: gemini-4-neon, gemini-4-hydrogen, gemini-4-argon, gemini-4-carbon, gemini-3.1-pro-preview',
      current
    );
    if (next === null) return;
    GM_setValue(MODEL_STORAGE_KEY, next.trim());
    updateBadge(`CC Switch: model = ${getConfiguredModel()}`, true);
  }

  GM_registerMenuCommand('Set Gemini Model ID', promptModelOverride);
  GM_registerMenuCommand('Reset Session Cache Estimator', () => {
    GM_setValue(CACHE_STATE_KEY, '{}');
    updateBadge('CC Switch: session cache reset', true);
  });
  GM_registerMenuCommand('Toggle Status Badge', () => {
    const next = !GM_getValue(BADGE_VISIBLE_KEY, true);
    GM_setValue(BADGE_VISIBLE_KEY, next);
    if (!next && badgeEl) {
      badgeEl.remove();
      badgeEl = null;
    } else if (next) {
      mountBadge();
    }
  });

  installNavigationHook();
  installFetchHook();
  installXhrHook();
  installDomFallbackTracker();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountBadge);
  } else {
    mountBadge();
  }
})();
