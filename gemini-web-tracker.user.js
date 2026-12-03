// ==UserScript==
// @name         Gemini Web -> CC Switch Usage Tracker
// @namespace    local.gemini-web-usage-tracker
// @version      1.4.1
// @description  Captures Gemini Web generation requests with SentencePiece-calibrated token estimation (text, code, digits, thoughts, attachments, DOM markdown compensation, and monotonic multi-turn context) and logs them to CC Switch SQLite via local bridge.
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

  // Gemini API implicit prefix caching & session context persistence
  // Strictly follows Gemini API semantics: only cache_read_tokens is populated; cache_creation_tokens is always 0.
  const CACHE_STATE_KEY = 'ccswitch_gemini_session_cache_v2';
  const LEGACY_CACHE_STATE_KEY = 'ccswitch_gemini_session_cache_v1';
  const CACHE_MIN_TOKENS = 1024;
  const CACHE_TTL_SEC = 300; // 5 minutes hot prefix window
  const MAX_CACHED_SESSIONS = 80;
  const SYSTEM_OVERHEAD_TOKENS = 180; // Baseline Gemini Web system instructions + date/locale framing

  // Multi-conversation isolation & navigation grace parameters
  const ROUTE_SETTLE_GRACE_MS = 650;
  const DOM_SETTLE_DELAY_MS = 1600;
  const PAUSED_TURN_TTL_MS = 15 * 60 * 1000; // 15 minutes
  const PENDING_SUBMIT_TTL_MS = 120 * 1000;
  const SIDEBAR_CLICK_WINDOW_MS = 1500;

  // Multimodal token constants (aligned with Gemini official tokenization docs)
  const TOKENS_PER_IMAGE_BASE = 258;
  const TOKENS_PER_PDF_PAGE = 258;
  const DEFAULT_PDF_PAGES_ESTIMATE = 5;
  const DEFAULT_CODE_FILE_TOKENS = 800;
  const DEFAULT_AUDIO_TOKENS = 960; // ~30s @ 32 tok/s
  const DEFAULT_VIDEO_TOKENS = 2630; // ~10s @ 263 tok/s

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

  function isThinkingModel(model) {
    return /neon|argon|carbon|pro|thinking/i.test(String(model || ''));
  }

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
      let raw = GM_getValue(CACHE_STATE_KEY, '');
      if (!raw) {
        raw = GM_getValue(LEGACY_CACHE_STATE_KEY, '{}');
      }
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
  function splitGeminiCacheTokens(sessionId, model, totalInputTokens, freshTurnTokens, nowSec) {
    const total = Math.max(1, Math.round(totalInputTokens || 0));
    const fresh = Math.max(1, Math.round(freshTurnTokens || 0));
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
      const maxCacheable = Math.max(0, total - fresh);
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

  function recordSessionPrefixCache(sessionId, model, totalInputTokens, outputTokens, nowSec, visibleOutputTokens = null) {
    if (!sessionId || sessionId === 'gemini-web:new') return;
    // In Gemini multi-turn conversations, only the visible answer (not internal thought tokens)
    // is carried forward into subsequent turns' context window.
    const carriedOutput = visibleOutputTokens !== null
      ? Math.max(0, Math.round(visibleOutputTokens))
      : Math.max(0, Math.round(outputTokens || 0));
    const prefixTokens = Math.max(0, Math.round(totalInputTokens || 0)) + carriedOutput;
    if (prefixTokens <= 0) return;

    const map = loadSessionCacheMap();
    const prev = map[sessionId];
    map[sessionId] = {
      model,
      prefixTokens,
      cumulativeContextTokens: prefixTokens,
      turnCount: (prev && typeof prev.turnCount === 'number' ? prev.turnCount : 0) + 1,
      updatedAt: nowSec,
    };
    saveSessionCacheMap(map);
  }

  // =========================================================================
  // Gemini SentencePiece (256k vocab) Calibrated Token Estimator
  // =========================================================================
  // Models real Gemma 2 / Gemini 2.5 / 3.x tokenizer behavior:
  // - Digits: strictly 1 token per digit (SentencePiece split_digits=true)
  // - CJK Hanzi: ~0.68 tokens/char in running text (256k vocab includes frequent bigrams/words)
  // - Hiragana/Katakana: ~0.60 tokens/char; Hangul: ~0.85 tokens/char
  // - English/ASCII identifiers: camelCase & snake_case aware subword splitting
  // - URLs / hex / base64 hashes: ~0.42 tokens/char (~2.4 chars/token)
  // - Whitespace: single spaces merge with following word; code indents ~4 spaces/token; newlines ~1 token
  // - Code operators & punctuation: common 2-char combos merge, standalone symbols ~0.85 tokens
  // - Emoji / astral Unicode: ~1.8 tokens each
  const TOKEN_SEGMENT_RE =
    /(https?:\/\/[^\s<>"{}|\\^`[\]]+)|([0-9a-fA-F]{16,})|(\d+)|([\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]+)|([\u3040-\u30ff]+)|([\uac00-\ud7af]+)|([A-Za-z][A-Za-z0-9_']*)|(\r?\n+)|([ \t]{2,})|([\u3000-\u303f\uff00-\uffef]+)|(===|!==|==|!=|<=|>=|=>|->|::|\|\||&&|\*\*|\/\/|\/\*|\*\/|```|": "|", "|\(\)|\{\}|\[\])|([\uD800-\uDBFF][\uDC00-\uDFFF])|([^\s])/g;

  function estimateAsciiWordTokens(word) {
    // Split snake_case and camelCase identifiers into subwords
    const parts = word.split(/_+/).filter(Boolean);
    const underscoreCount = (word.match(/_/g) || []).length;
    let tokens = underscoreCount * 0.55;

    for (const part of parts) {
      const subwords = part.match(/[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|\d|$)|\d+/g) || [part];
      for (const sw of subwords) {
        if (/^\d+$/.test(sw)) {
          tokens += sw.length; // split_digits=true
        } else {
          const len = sw.length;
          if (len <= 5) {
            tokens += 1.0;
          } else if (len <= 9) {
            tokens += 1.25;
          } else if (len <= 14) {
            tokens += len / 4.3;
          } else {
            tokens += len / 3.9;
          }
        }
      }
    }
    return tokens;
  }

  function estimateTokens(text) {
    if (!text) return 0;
    const str = String(text);
    if (!str.trim()) return 0;

    let tokens = 0;
    TOKEN_SEGMENT_RE.lastIndex = 0;
    let m;
    while ((m = TOKEN_SEGMENT_RE.exec(str)) !== null) {
      if (m[1]) {
        // URL
        tokens += Math.max(3, m[1].length * 0.42);
      } else if (m[2]) {
        // Long hex hash / UUID / token
        tokens += m[2].length * 0.45;
      } else if (m[3]) {
        // Digits: Gemini SentencePiece splits every digit into its own token
        tokens += m[3].length;
      } else if (m[4]) {
        // CJK Hanzi run: longer runs benefit from multi-char vocab entries (~0.68 tok/char)
        const len = m[4].length;
        tokens += len <= 2 ? len * 0.85 : len * 0.68;
      } else if (m[5]) {
        // Japanese Hiragana/Katakana
        tokens += m[5].length * 0.6;
      } else if (m[6]) {
        // Korean Hangul
        tokens += m[6].length * 0.85;
      } else if (m[7]) {
        // ASCII word / identifier
        tokens += estimateAsciiWordTokens(m[7]);
      } else if (m[8]) {
        // Newlines: \n or \n\n usually 1 token, longer runs ceil(len/2)
        const nlCount = (m[8].match(/\n/g) || []).length;
        tokens += nlCount <= 2 ? 1.0 : Math.ceil(nlCount / 2);
      } else if (m[9]) {
        // Multi-space indentation or tabs (256k vocab has dedicated 2/4/8 space tokens)
        tokens += Math.max(1, Math.ceil(m[9].length / 4));
      } else if (m[10]) {
        // Full-width CJK punctuation
        tokens += m[10].length * 0.85;
      } else if (m[11]) {
        // Common multi-char code operators / JSON delimiters
        tokens += 1.0;
      } else if (m[12]) {
        // Astral Unicode / Emoji
        tokens += 1.8;
      } else if (m[13]) {
        // Single punctuation / symbol / other BMP char
        tokens += 0.85;
      }
    }

    return Math.max(1, Math.round(tokens));
  }

  // Estimate tokens from a rendered DOM container, compensating for Markdown syntax stripped by innerText
  // (code fences, preserved code indentation, table pipes, hyperlink URLs, headings/lists)
  function estimateDomContainerTokens(container) {
    if (!container) return 0;
    try {
      const baseText = (container.innerText || container.textContent || '').trim();
      if (!baseText) return 0;

      let tokens = estimateTokens(baseText);

      // Compensate code blocks: fence tokens + preserved raw indentation often collapsed in innerText
      const preBlocks = container.querySelectorAll('pre');
      if (preBlocks.length > 0) {
        tokens += preBlocks.length * 5; // ```lang\n ... \n```
        for (const pre of preBlocks) {
          const rawCode = pre.textContent || '';
          const visibleCode = pre.innerText || '';
          if (rawCode.length > visibleCode.length + 10) {
            tokens += Math.round((rawCode.length - visibleCode.length) * 0.25);
          }
        }
      }

      // Compensate Markdown tables (| col | col | and |---|---|)
      const tableCells = container.querySelectorAll('table td, table th');
      if (tableCells.length > 0) {
        tokens += Math.round(tableCells.length * 1.4);
      }

      // Compensate hyperlink URLs hidden behind anchor text in rendered DOM
      const links = container.querySelectorAll('a[href]');
      for (const a of links) {
        const href = a.getAttribute('href') || '';
        const label = (a.innerText || '').trim();
        if (/^https?:\/\//i.test(href) && !label.includes(href.slice(0, 24))) {
          tokens += Math.min(40, estimateTokens(href) + 3);
        }
      }

      // Compensate block-level Markdown markers (### headings, - list items, > quotes)
      const mdBlocks = container.querySelectorAll('h1, h2, h3, h4, li, blockquote');
      if (mdBlocks.length > 0) {
        tokens += Math.round(mdBlocks.length * 1.5);
      }

      return Math.max(1, Math.round(tokens));
    } catch (_) {
      return estimateTokens((container.innerText || container.textContent || '').trim());
    }
  }

  // Estimate multimodal attachment tokens (images, PDFs, code/text files, audio, video) inside a container
  // Strict heuristics prevent UI buttons (e.g. "Add attachment" / avatars / icons) from being miscounted.
  function estimateAttachmentTokensInContainer(container) {
    if (!container) return 0;
    let total = 0;
    const countedEls = new Set();

    try {
      // 1. Uploaded images (strictly exclude UI icons, model logos, and user avatars)
      const imgs = container.querySelectorAll('img');
      for (const img of imgs) {
        if (img.closest && img.closest('button, [role="button"], .avatar, .logo')) continue;
        const w = img.naturalWidth || img.width || img.clientWidth || 0;
        const h = img.naturalHeight || img.height || img.clientHeight || 0;
        const src = img.getAttribute('src') || '';
        const alt = (img.getAttribute('alt') || '').toLowerCase();
        if (w > 0 && w < 80 && h > 0 && h < 80) continue;
        if (/avatar|profile|icon|logo|badge|emoji/i.test(alt)) continue;
        if (/googleusercontent\.com\/a\/|gstatic\.com\/lamda\/images/i.test(src)) continue;
        const isUploadedSrc =
          src.startsWith('blob:') ||
          src.startsWith('data:image/') ||
          /googleusercontent\.com\/gg/i.test(src);
        if (isUploadedSrc || (w >= 120 && h >= 120)) {
          const tiles = w > 1024 || h > 1024 ? Math.min(4, Math.ceil((w * h) / (768 * 768))) : 1;
          total += tiles * TOKENS_PER_IMAGE_BASE;
          countedEls.add(img);
        }
      }

      // 2. Uploaded file preview chips (must look like an actual file with extension or size, never a toolbar button)
      const fileSelectors = [
        'uploader-file-preview',
        'file-preview',
        '.file-preview-container',
        '.uploaded-file-chip',
        '[data-test-id="file-preview"]',
        '[data-test-id="uploaded-file"]',
      ];
      for (const sel of fileSelectors) {
        const chips = container.querySelectorAll(sel);
        for (const chip of chips) {
          if (countedEls.has(chip)) continue;
          countedEls.add(chip);
          if (chip.querySelector('img') && Array.from(chip.querySelectorAll('img')).some((i) => countedEls.has(i))) {
            continue;
          }
          const label = (chip.innerText || chip.textContent || chip.getAttribute('aria-label') || '').trim();
          const lower = label.toLowerCase();
          // Must contain a filename extension, explicit file type, or byte size
          const looksLikeFile =
            /\.[a-z0-9]{2,5}\b/i.test(lower) ||
            /\b\d+(?:\.\d+)?\s*(?:kb|mb|gb|pages?|页)\b/i.test(lower);
          if (!looksLikeFile) continue;

          if (/\.pdf\b/i.test(lower)) {
            const pageMatch = lower.match(/(\d+)\s*(?:pages?|页|p\b)/i);
            const pages = pageMatch ? Math.max(1, Math.min(500, parseInt(pageMatch[1], 10))) : DEFAULT_PDF_PAGES_ESTIMATE;
            total += pages * TOKENS_PER_PDF_PAGE;
          } else if (/\.(mp3|wav|m4a|ogg|flac|aac)\b/i.test(lower)) {
            total += DEFAULT_AUDIO_TOKENS;
          } else if (/\.(mp4|mov|webm|mkv|avi)\b/i.test(lower)) {
            total += DEFAULT_VIDEO_TOKENS;
          } else if (/\.(png|jpe?g|webp|gif|bmp|heic)\b/i.test(lower)) {
            total += TOKENS_PER_IMAGE_BASE;
          } else {
            const sizeMatch = lower.match(/(\d+(?:\.\d+)?)\s*(kb|mb|b)\b/i);
            if (sizeMatch) {
              const num = parseFloat(sizeMatch[1]);
              const unit = sizeMatch[2].toLowerCase();
              const bytes = unit === 'mb' ? num * 1024 * 1024 : unit === 'kb' ? num * 1024 : num;
              total += Math.max(100, Math.min(120000, Math.round(bytes / 3.8)));
            } else {
              total += DEFAULT_CODE_FILE_TOKENS;
            }
          }
        }
      }
    } catch (_) {}

    return total;
  }

  function estimateComposerAttachmentTokens() {
    try {
      // Only inspect dedicated attachment preview trays, never the whole composer/toolbar
      const traySelectors = [
        'uploader-file-preview-container',
        '.file-preview-list',
        '.input-area-file-previews',
        'uploader-file-preview',
      ];
      let total = 0;
      const seen = new Set();
      for (const sel of traySelectors) {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          if (seen.has(el)) continue;
          seen.add(el);
          total += estimateAttachmentTokensInContainer(el.parentElement || el);
        }
      }
      return total;
    } catch (_) {
      return 0;
    }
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

  function getUserQueryNodes() {
    const primary = document.querySelectorAll('user-query');
    if (primary.length > 0) return Array.from(primary);
    return Array.from(document.querySelectorAll('.query-text'));
  }

  function getLastUserQueryText() {
    try {
      const queries = getUserQueryNodes();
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

  function getVisibleResponseContainer(node) {
    if (!node) return null;
    try {
      return node.querySelector('message-content, .markdown, .model-response-text') || node;
    } catch (_) {
      return node;
    }
  }

  function getResponseText(node) {
    if (!node) return '';
    try {
      const container = getVisibleResponseContainer(node);
      return ((container || node).innerText || '').trim();
    } catch (_) {
      return '';
    }
  }

  // Extract hidden/collapsed or expanded thinking process text from a model-response node
  function extractThoughtTextFromNode(node) {
    if (!node) return '';
    try {
      const thoughtSelectors = [
        'model-thoughts',
        '.thoughts-container',
        '.thought-content',
        '.thoughts-content',
        '[data-test-id*="thought" i]',
        'mat-expansion-panel .markdown',
      ];
      const parts = [];
      const seen = new Set();
      const mainContainer = getVisibleResponseContainer(node);

      for (const sel of thoughtSelectors) {
        const els = node.querySelectorAll(sel);
        for (const el of els) {
          if (el === mainContainer || (mainContainer && mainContainer.contains(el))) continue;
          if (seen.has(el)) continue;
          seen.add(el);
          // Use textContent so collapsed/display:none thinking blocks are still captured!
          const raw = (el.textContent || '').replace(/\s+/g, ' ').trim();
          // Strip common toggle header labels like "Show thinking" / "显示思考过程"
          const cleaned = raw.replace(/^(show|hide)\s+thinking|^(显示|隐藏)思考(过程)?/i, '').trim();
          if (cleaned.length >= 12) {
            parts.push(cleaned);
          }
        }
      }
      return parts.join('\n');
    } catch (_) {
      return '';
    }
  }

  // Extract full output breakdown from a model-response DOM node (visible answer + thoughts + tool outputs)
  function estimateFullDomResponseTokens(node, model, firstTokenMs, latencyMs) {
    const mainContainer = getVisibleResponseContainer(node);
    const visibleText = getResponseText(node);
    const visibleTokens = mainContainer ? estimateDomContainerTokens(mainContainer) : estimateTokens(visibleText);

    const thoughtText = extractThoughtTextFromNode(node);
    let thoughtTokens = thoughtText ? estimateTokens(thoughtText) : 0;

    // Fallback when Gemini lazy-loads collapsed thoughts only on click:
    // If this is a thinking model and time-to-first-visible-token was long (> 4.5s),
    // estimate implicit thinking tokens conservatively (~45 tok/s after 1.5s network/prefill overhead).
    if (thoughtTokens === 0 && isThinkingModel(model) && typeof firstTokenMs === 'number' && firstTokenMs >= 4500) {
      const thinkingSec = Math.max(0, (firstTokenMs - 1500) / 1000);
      thoughtTokens = Math.min(16000, Math.round(thinkingSec * 45));
    }

    return {
      visibleText,
      visibleTokens,
      thoughtTokens,
      totalOutputTokens: Math.max(1, visibleTokens + thoughtTokens),
    };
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

  function isPlaceholderStatusText(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return true;
    return /^(thinking|analyzing|searching|loading|generating|正在思考|思考中|正在分析|正在搜索|生成中)[\s.。…]*$/i.test(trimmed);
  }

  // Estimate full conversation context visible in DOM + attachments + monotonic session history floor
  function estimateTotalInputTokens(promptText, excludeLastResponse = false, sessionId = null, extraAttachmentTokens = 0) {
    let domTokens = SYSTEM_OVERHEAD_TOKENS;
    let attachmentTokens = Math.max(0, Math.round(extraAttachmentTokens || 0));
    let lastQueryInDom = '';

    try {
      // Strictly deduplicate: never select both <user-query> and its child .query-text!
      const queryNodes = getUserQueryNodes();
      const respNodes = getResponseNodes();
      const keptRespNodes = excludeLastResponse && respNodes.length > 0
        ? respNodes.slice(0, -1)
        : respNodes;

      for (const n of queryNodes) {
        const t = (n.innerText || '').trim();
        if (t) {
          domTokens += estimateTokens(t) + 4; // +4 role/turn framing
          lastQueryInDom = t;
        }
        attachmentTokens += estimateAttachmentTokensInContainer(n);
      }
      for (const n of keptRespNodes) {
        const container = getVisibleResponseContainer(n);
        const t = container ? estimateDomContainerTokens(container) : estimateTokens(getResponseText(n));
        if (t > 0) domTokens += t + 4;
      }
    } catch (_) {}

    const effectivePrompt = (promptText || lastQueryInDom || '').trim();
    const promptTokens = estimateTokens(effectivePrompt);
    const freshTurnTokens = Math.max(1, promptTokens + Math.max(0, Math.round(extraAttachmentTokens || 0)));

    // Only add effectivePrompt if it has not been appended into DOM <user-query> yet (e.g. right on Enter keydown)
    const promptAlreadyInDom = Boolean(
      effectivePrompt &&
      lastQueryInDom &&
      (lastQueryInDom === effectivePrompt || lastQueryInDom.includes(effectivePrompt.slice(0, 60)))
    );
    let totalInputTokens = domTokens + attachmentTokens + (promptAlreadyInDom ? 0 : promptTokens + 4);

    // Monotonic context floor: protect against Gemini Web virtual scrolling unloading older turns!
    const sid = sessionId || getSessionId();
    if (sid && sid !== 'gemini-web:new') {
      const map = loadSessionCacheMap();
      const prev = map[sid];
      if (prev && typeof prev.cumulativeContextTokens === 'number' && prev.cumulativeContextTokens > 0) {
        const historyFloor = prev.cumulativeContextTokens + freshTurnTokens + 4;
        if (historyFloor > totalInputTokens) {
          totalInputTokens = historyFloor;
        }
      }
    }

    return {
      totalInputTokens: Math.max(1, Math.round(totalInputTokens)),
      promptTokens: freshTurnTokens,
      attachmentTokens,
    };
  }

  // Extract official usageMetadata (if present), answer text, and thought text from Gemini StreamGenerate frames.
  // Only fall back to reading DOM if the user is still viewing the same conversation!
  function extractStreamMetrics(rawStreamText, expectedSessionId) {
    let bestAnswer = '';
    let bestThought = '';
    let exactUsage = null;

    try {
      // 1. Check if payload embeds official Gemini usageMetadata counters
      const promptMatch = rawStreamText.match(/"promptTokenCount"\s*:\s*(\d+)/);
      const candMatch = rawStreamText.match(/"candidatesTokenCount"\s*:\s*(\d+)/);
      if (promptMatch && candMatch) {
        const thoughtMatch = rawStreamText.match(/"thoughtsTokenCount"\s*:\s*(\d+)/);
        const cachedMatch = rawStreamText.match(/"cachedContentTokenCount"\s*:\s*(\d+)/);
        exactUsage = {
          promptTokenCount: parseInt(promptMatch[1], 10),
          candidatesTokenCount: parseInt(candMatch[1], 10),
          thoughtsTokenCount: thoughtMatch ? parseInt(thoughtMatch[1], 10) : 0,
          cachedContentTokenCount: cachedMatch ? parseInt(cachedMatch[1], 10) : 0,
        };
      }

      // 2. Extract cumulative answer & thought snapshots from StreamGenerate JSON frames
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
                  if (joined.length > bestAnswer.length) bestAnswer = joined;
                }
                // Gemini StreamGenerate often stores thought text in cand[37][0][0]
                const thoughtBlock = cand?.[37];
                if (Array.isArray(thoughtBlock)) {
                  const flatThoughts = [];
                  const collectStrings = (arr, depth = 0) => {
                    if (depth > 4 || !arr) return;
                    if (typeof arr === 'string' && arr.length > 8) {
                      flatThoughts.push(arr);
                    } else if (Array.isArray(arr)) {
                      for (const item of arr) collectStrings(item, depth + 1);
                    }
                  };
                  collectStrings(thoughtBlock);
                  const joinedThought = flatThoughts.join('\n');
                  if (joinedThought.length > bestThought.length) bestThought = joinedThought;
                }
              }
            }
          } catch (_) {}
        }
      }
    } catch (_) {}

    let usedDomFallback = false;
    if (!bestAnswer && expectedSessionId && getSessionId() === expectedSessionId) {
      const responses = getResponseNodes();
      if (responses.length > 0) {
        const lastNode = responses[responses.length - 1];
        bestAnswer = getResponseText(lastNode);
        if (!bestThought) {
          bestThought = extractThoughtTextFromNode(lastNode);
        }
        usedDomFallback = true;
      }
    }

    return { bestAnswer, bestThought, exactUsage, usedDomFallback };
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
        completedAtSec,
        typeof cacheMeta.visibleOutputTokens === 'number' ? cacheMeta.visibleOutputTokens : null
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

  function buildNetRecord(reqCtx, rawText, status, latencyMs, firstTokenMs, split, totalInputTokens) {
    const finalSessionId = resolveNetFinalSessionId(reqCtx, rawText);
    const metrics = extractStreamMetrics(rawText, finalSessionId);

    let inputTokens = split.inputTokens;
    let cacheReadTokens = split.cacheReadTokens;
    let outputTokens = 0;
    let visibleOutputTokens = 0;
    let effectiveTotalInput = totalInputTokens;

    if (metrics.exactUsage) {
      // Exact official counters from payload!
      const u = metrics.exactUsage;
      cacheReadTokens = u.cachedContentTokenCount || 0;
      inputTokens = Math.max(1, (u.promptTokenCount || 0) - cacheReadTokens);
      effectiveTotalInput = u.promptTokenCount || totalInputTokens;
      visibleOutputTokens = u.candidatesTokenCount || 0;
      outputTokens = visibleOutputTokens + (u.thoughtsTokenCount || 0);
    } else {
      visibleOutputTokens = estimateTokens(metrics.bestAnswer);
      let thoughtTokens = estimateTokens(metrics.bestThought);
      if (thoughtTokens === 0 && isThinkingModel(reqCtx.model) && typeof firstTokenMs === 'number' && firstTokenMs >= 4500) {
        const thinkingSec = Math.max(0, (firstTokenMs - 1500) / 1000);
        thoughtTokens = Math.min(16000, Math.round(thinkingSec * 45));
      }
      outputTokens = Math.max(0, visibleOutputTokens + thoughtTokens);
    }

    return {
      record: {
        model: reqCtx.model,
        request_model: `gemini-web/${reqCtx.model}`,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        cache_read_tokens: cacheReadTokens,
        cache_creation_tokens: 0,
        latency_ms: latencyMs,
        first_token_ms: firstTokenMs,
        status_code: status,
        session_id: finalSessionId,
        created_at: reqCtx.createdAt,
      },
      cacheMeta: {
        totalInputTokens: effectiveTotalInput,
        visibleOutputTokens,
      },
    };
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
      const composerAttTokens = (pending && pending.composerAttachmentTokens) || estimateComposerAttachmentTokens();
      const { totalInputTokens, promptTokens } = estimateTotalInputTokens(promptText, false, initialSessionId, composerAttTokens);
      const model = getConfiguredModel();
      const split = splitGeminiCacheTokens(initialSessionId, model, totalInputTokens, promptTokens, createdAt);

      const reqCtx = { initialSessionId, sessionId: initialSessionId, model, tStart, createdAt };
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
              const { record, cacheMeta } = buildNetRecord(reqCtx, '', status, latencyMs, null, split, totalInputTokens);
              sendToBridge(record, 'net', cacheMeta);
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
                  const { record, cacheMeta } = buildNetRecord(
                    reqCtx,
                    rawText,
                    status,
                    latencyMs,
                    firstTokenMs,
                    split,
                    totalInputTokens
                  );
                  sendToBridge(record, 'net', cacheMeta);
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
        const composerAttTokens = (pending && pending.composerAttachmentTokens) || estimateComposerAttachmentTokens();
        const { totalInputTokens, promptTokens } = estimateTotalInputTokens(promptText, false, initialSessionId, composerAttTokens);
        const model = getConfiguredModel();
        const split = splitGeminiCacheTokens(initialSessionId, model, totalInputTokens, promptTokens, createdAt);
        let firstTokenMs = null;

        const reqCtx = { initialSessionId, sessionId: initialSessionId, model, tStart, createdAt };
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
              const { record, cacheMeta } = buildNetRecord(
                reqCtx,
                rawText,
                status,
                latencyMs,
                firstTokenMs,
                split,
                totalInputTokens
              );
              sendToBridge(record, 'net', cacheMeta);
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
      const composerAttachmentTokens = estimateComposerAttachmentTokens();
      if (!promptText && composerAttachmentTokens === 0) return;

      const sessionId = getSessionId();
      const nodes = getResponseNodes();
      const lastNode = nodes.length ? nodes[nodes.length - 1] : null;
      const inputSnapshot = estimateTotalInputTokens(promptText, false, sessionId, composerAttachmentTokens);
      const captured = {
        tStart: performance.now(),
        createdAt: Math.floor(Date.now() / 1000),
        promptText,
        sessionId,
        baselineCount: nodes.length,
        baselineLastNode: lastNode,
        baselineLastTextLen: lastNode ? getResponseText(lastNode).length : 0,
        composerAttachmentTokens,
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

      const latencyMs = Math.max(100, Math.round(turn.lastUpdateAt - turn.tStart));
      const firstTokenMs = turn.firstTokenMs !== null ? Math.min(turn.firstTokenMs, latencyMs) : null;

      let outputTokens = 0;
      let visibleOutputTokens = 0;
      let outputText = '';
      if (targetNode) {
        const est = estimateFullDomResponseTokens(targetNode, turn.model, firstTokenMs, latencyMs);
        outputText = est.visibleText || turn.lastText || '';
        visibleOutputTokens = est.visibleTokens;
        outputTokens = est.totalOutputTokens;
      } else if (turn.lastText) {
        outputText = turn.lastText;
        visibleOutputTokens = estimateTokens(outputText);
        outputTokens = visibleOutputTokens;
      }

      clearDomTurn(turn.sessionId);
      pendingSubmits.delete(turn.sessionId);

      // Skip if network hook already reported this session's turn
      const lastNet = lastNetworkIngestBySession.get(turn.sessionId) || 0;
      if (Date.now() - lastNet < 10000) return;
      if (!outputText || outputText.length < 1 || outputTokens < 1) return;

      const { totalInputTokens, promptTokens } = turn.inputSnapshot ||
        estimateTotalInputTokens(turn.promptText, true, turn.sessionId, 0);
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
        { totalInputTokens, visibleOutputTokens }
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
            if (existingTurn.firstTokenMs === null && lastText.length >= 4 && !isPlaceholderStatusText(lastText)) {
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
        const hasNewResponseNode = Boolean(
          pending &&
          (nodes.length > pending.baselineCount ||
            (lastNode && lastNode !== pending.baselineLastNode))
        );

        if (generating || hasNewResponseNode) {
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
            : estimateTotalInputTokens(promptText, true, currentSid, 0);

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
              isAlreadyNewNode && lastText.length >= 4 && !isPlaceholderStatusText(lastText)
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
          if (existingTurn.firstTokenMs === null && lastText.length >= 4 && !isPlaceholderStatusText(lastText)) {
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
    GM_setValue(LEGACY_CACHE_STATE_KEY, '{}');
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

  // Re-check hooks after frameworks (e.g., Angular/Zone.js) finish bootstrapping
  setTimeout(() => {
    installFetchHook();
    installXhrHook();
  }, 1500);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mountBadge);
  } else {
    mountBadge();
  }
})();
