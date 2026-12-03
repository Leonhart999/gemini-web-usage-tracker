// ==UserScript==
// @name         Gemini Web -> CC Switch Usage Tracker
// @namespace    local.gemini-web-ccswitch-tracker
// @version      1.1.0
// @description  Captures Gemini Web generation requests (network hook + DOM fallback) and logs them to CC Switch SQLite via local bridge.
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
  let lastNetworkIngestAt = 0;
  let lastDomIngestAt = 0;
  let pendingSubmit = null; // { tStart, createdAt, promptText, baselineCount }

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

  function getSessionId() {
    const match = location.pathname.match(/\/app\/([a-zA-Z0-9_-]+)/);
    return match ? `gemini-web:${match[1]}` : 'gemini-web:new';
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

  function getResponseNodes() {
    const primary = document.querySelectorAll('model-response');
    if (primary.length > 0) return Array.from(primary);
    return Array.from(document.querySelectorAll('message-content, .model-response-text'));
  }

  function getResponseText(node) {
    if (!node) return '';
    try {
      const markdown = node.querySelector('message-content, .markdown, .model-response-text');
      const raw = ((markdown || node).innerText || '').trim();
      return raw;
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
  function estimateInputTokens(promptText, excludeLastResponse = false) {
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

    const promptTokens = estimateTokens(promptText);
    const contextTokens = estimateTokens(contextText);
    if (contextTokens > promptTokens) {
      return contextTokens;
    }
    return Math.max(1, promptTokens + Math.round(contextTokens * 0.8));
  }

  // Gemini StreamGenerate sends cumulative text snapshots across chunks.
  // Extract the longest response text snapshot rather than summing all frames.
  function extractLongestTextFromStream(rawStreamText) {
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

    if (!best) {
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

  function sendToBridge(record, source = 'net') {
    const now = Date.now();
    if (source === 'net') {
      lastNetworkIngestAt = now;
    } else if (source === 'dom') {
      if (now - lastNetworkIngestAt < 8000 || now - lastDomIngestAt < 2500) {
        return;
      }
      lastDomIngestAt = now;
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
            updateBadge(
              `CC Switch: ${data.model} | ${data.input_tokens}/${data.output_tokens} tok | ${tps} tok/s | $${data.total_cost_usd}`,
              true
            );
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
      const promptText = extractPromptFromBody(init && init.body) || (pendingSubmit && pendingSubmit.promptText) || '';
      const inputTokens = estimateInputTokens(promptText, false);
      const model = getConfiguredModel();
      const sessionId = getSessionId();
      updateBadge(`CC Switch: streaming (${model})...`, true);

      return origFetch.apply(this, arguments).then(
        (response) => {
          try {
            const clone = response.clone();
            const status = response.status;
            const reader = clone.body && clone.body.getReader ? clone.body.getReader() : null;

            if (!reader) {
              const latencyMs = Math.round(performance.now() - tStart);
              sendToBridge(
                {
                  model,
                  request_model: `gemini-web/${model}`,
                  input_tokens: inputTokens,
                  output_tokens: 0,
                  latency_ms: latencyMs,
                  first_token_ms: null,
                  status_code: status,
                  session_id: sessionId,
                  created_at: createdAt,
                },
                'net'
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
                const latencyMs = Math.round(performance.now() - tStart);
                setTimeout(() => {
                  const outputText = extractLongestTextFromStream(rawText);
                  const outputTokens = estimateTokens(outputText);
                  sendToBridge(
                    {
                      model,
                      request_model: `gemini-web/${model}`,
                      input_tokens: inputTokens,
                      output_tokens: outputTokens,
                      latency_ms: latencyMs,
                      first_token_ms: firstTokenMs,
                      status_code: status,
                      session_id: sessionId,
                      created_at: createdAt,
                    },
                    'net'
                  );
                }, 150);
              } catch (err) {
                const latencyMs = Math.round(performance.now() - tStart);
                sendToBridge(
                  {
                    model,
                    request_model: `gemini-web/${model}`,
                    input_tokens: inputTokens,
                    output_tokens: 0,
                    latency_ms: latencyMs,
                    first_token_ms: firstTokenMs,
                    status_code: status || 500,
                    error_message: String(err),
                    session_id: sessionId,
                    created_at: createdAt,
                  },
                  'net'
                );
              }
            })();
          } catch (_) {}
          return response;
        },
        (err) => {
          const latencyMs = Math.round(performance.now() - tStart);
          sendToBridge(
            {
              model,
              request_model: `gemini-web/${model}`,
              input_tokens: inputTokens,
              output_tokens: 0,
              latency_ms: latencyMs,
              first_token_ms: null,
              status_code: 0,
              error_message: String(err),
              session_id: sessionId,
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
        const promptText = extractPromptFromBody(body) || (pendingSubmit && pendingSubmit.promptText) || '';
        const inputTokens = estimateInputTokens(promptText, false);
        const model = getConfiguredModel();
        const sessionId = getSessionId();
        let firstTokenMs = null;
        updateBadge(`CC Switch: streaming (${model})...`, true);

        this.addEventListener('readystatechange', () => {
          if (this.readyState === 3 && firstTokenMs === null) {
            if ((this.responseText || '').length > 200) {
              firstTokenMs = Math.round(performance.now() - tStart);
            }
          } else if (this.readyState === 4) {
            const latencyMs = Math.round(performance.now() - tStart);
            const rawText = this.responseText || '';
            const status = this.status || 200;
            setTimeout(() => {
              const outputText = extractLongestTextFromStream(rawText);
              const outputTokens = estimateTokens(outputText);
              sendToBridge(
                {
                  model,
                  request_model: `gemini-web/${model}`,
                  input_tokens: inputTokens,
                  output_tokens: outputTokens,
                  latency_ms: latencyMs,
                  first_token_ms: firstTokenMs,
                  status_code: status,
                  session_id: sessionId,
                  created_at: createdAt,
                },
                'net'
              );
            }, 150);
          }
        });
      }
      return origSend.apply(this, arguments);
    };

    XHR.prototype.__ccswitchHooked = true;
  }

  // DOM-based fallback tracker: catches replies even if Google changes RPC URLs or MV3 sandbox isolates fetch/XHR
  function installDomFallbackTracker() {
    let activeTurn = null;
    let settleTimer = null;
    let lastKnownPath = location.pathname;

    function markUserSubmit() {
      const promptText = getPromptInputText();
      if (!promptText) return;
      pendingSubmit = {
        tStart: performance.now(),
        createdAt: Math.floor(Date.now() / 1000),
        promptText,
        baselineCount: getResponseNodes().length,
        baselineLastTextLen: (() => {
          const nodes = getResponseNodes();
          return nodes.length ? getResponseText(nodes[nodes.length - 1]).length : 0;
        })(),
      };
      // Expire stale submit marker after 2 minutes
      const captured = pendingSubmit;
      setTimeout(() => {
        if (pendingSubmit === captured) pendingSubmit = null;
      }, 120000);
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

    function finalizeDomTurn() {
      if (!activeTurn) return;
      const turn = activeTurn;
      const nodes = getResponseNodes();
      const targetNode = turn.node && document.contains(turn.node) ? turn.node : nodes[nodes.length - 1];
      const outputText = getResponseText(targetNode);

      if (isGeneratingInDOM()) {
        // Still generating; reschedule check
        scheduleSettle();
        return;
      }

      activeTurn = null;
      pendingSubmit = null;
      if (settleTimer) {
        clearTimeout(settleTimer);
        settleTimer = null;
      }

      // Skip if network hook already reported this turn
      if (Date.now() - lastNetworkIngestAt < 8000) return;
      if (!outputText || outputText.length < 1) return;

      const latencyMs = Math.max(100, Math.round(turn.lastUpdateAt - turn.tStart));
      const firstTokenMs = turn.firstTokenMs !== null ? Math.min(turn.firstTokenMs, latencyMs) : null;
      const inputTokens = estimateInputTokens(turn.promptText, true);
      const outputTokens = estimateTokens(outputText);

      sendToBridge(
        {
          model: turn.model,
          request_model: `gemini-web-dom/${turn.model}`,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          latency_ms: latencyMs,
          first_token_ms: firstTokenMs,
          status_code: 200,
          session_id: getSessionId(),
          created_at: turn.createdAt,
        },
        'dom'
      );
    }

    function scheduleSettle() {
      if (settleTimer) clearTimeout(settleTimer);
      settleTimer = setTimeout(finalizeDomTurn, 1600);
    }

    function checkDomProgress() {
      if (location.pathname !== lastKnownPath) {
        lastKnownPath = location.pathname;
        // Do not wipe pendingSubmit if user just started a brand new chat (URL changes from /app to /app/<id>)
        if (!pendingSubmit && activeTurn) {
          activeTurn = null;
        }
      }

      const generating = isGeneratingInDOM();
      const nodes = getResponseNodes();
      const lastNode = nodes.length ? nodes[nodes.length - 1] : null;
      const lastText = getResponseText(lastNode);

      // Start tracking when either:
      // 1) Stop button is visible (definitely generating), or
      // 2) User recently submitted and a new response node appeared or grew
      if (!activeTurn) {
        const hasNewResponse =
          pendingSubmit &&
          (nodes.length > pendingSubmit.baselineCount ||
            (lastNode && lastText.length > pendingSubmit.baselineLastTextLen + 4));

        if (generating || hasNewResponse) {
          const tStart = pendingSubmit ? pendingSubmit.tStart : performance.now();
          const createdAt = pendingSubmit ? pendingSubmit.createdAt : Math.floor(Date.now() / 1000);
          const promptText = pendingSubmit ? pendingSubmit.promptText : '';
          const model = getConfiguredModel();
          activeTurn = {
            tStart,
            createdAt,
            promptText,
            model,
            node: lastNode,
            firstTokenMs: lastText.length >= 4 ? Math.max(50, Math.round(performance.now() - tStart)) : null,
            lastTextLen: lastText.length,
            lastUpdateAt: performance.now(),
          };
          updateBadge(`CC Switch: tracking (${model})...`, true);
          scheduleSettle();
        }
        return;
      }

      // Update active DOM turn
      if (lastNode) activeTurn.node = lastNode;
      if (lastText.length !== activeTurn.lastTextLen) {
        activeTurn.lastTextLen = lastText.length;
        activeTurn.lastUpdateAt = performance.now();
        if (activeTurn.firstTokenMs === null && lastText.length >= 4) {
          activeTurn.firstTokenMs = Math.max(50, Math.round(performance.now() - activeTurn.tStart));
        }
        scheduleSettle();
      } else if (generating) {
        scheduleSettle();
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
          updateBadge(`CC Switch: connected (${getConfiguredModel()})`, true);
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

  installFetchHook();
  installXhrHook();
  installDomFallbackTracker();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountBadge);
  } else {
    mountBadge();
  }
})();
