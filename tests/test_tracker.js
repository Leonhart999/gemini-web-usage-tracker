'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SCRIPT_PATH = path.resolve(__dirname, '..', 'gemini-web-tracker.user.js');
const rawCode = fs.readFileSync(SCRIPT_PATH, 'utf8');

function createHarness(initialPath = '/app/conv1') {
  const store = {};
  let nowMs = 100000;
  let pathname = initialPath;
  let generating = false;
  let domResponses = [];
  let domQueries = [];
  let composerPreviews = [];
  let inputText = '';
  const listeners = {};
  const ingested = [];
  const timers = [];
  let nextTimerId = 1;
  let mutCb = null;

  function makeNode({
    innerText = '',
    textContent = '',
    thoughts = '',
    preBlocks = [],
    links = [],
    imgs = [],
    chips = [],
  } = {}) {
    const thoughtNode = thoughts
      ? { innerText: '', textContent: thoughts, querySelectorAll: () => [] }
      : null;
    const mainNode = {
      innerText,
      textContent: textContent || innerText,
      contains: () => false,
      querySelectorAll: (sel) => {
        if (sel === 'pre') return preBlocks;
        if (sel === 'a[href]') return links;
        return [];
      },
    };
    return {
      innerText,
      textContent: textContent || innerText,
      querySelector: (sel) => {
        if (sel.includes('message-content')) return mainNode;
        if (sel === 'img') return imgs[0] || null;
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel.includes('thought') || sel.includes('expansion-panel')) {
          return thoughtNode ? [thoughtNode] : [];
        }
        if (sel === 'img') return imgs;
        if (sel.includes('file') || sel.includes('uploader')) return chips;
        return [];
      },
    };
  }

  const sandbox = {
    console,
    URLSearchParams,
    FormData: function () {},
    TextDecoder,
    Math,
    Date: Object.assign(
      function () {
        return new Date(nowMs);
      },
      { now: () => nowMs }
    ),
    performance: { now: () => nowMs },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, at: nowMs + ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    setInterval: (fn, ms) => {
      const id = nextTimerId++;
      timers.push({ id, fn, at: nowMs + ms, interval: ms, cleared: false });
      return id;
    },
    location: {
      get pathname() {
        return pathname;
      },
    },
    history: {
      pushState(_, __, url) {
        pathname = url;
      },
      replaceState(_, __, url) {
        pathname = url;
      },
    },
    addEventListener: (ev, fn) => {
      (listeners[ev] = listeners[ev] || []).push(fn);
    },
    document: {
      readyState: 'complete',
      body: { appendChild() {} },
      contains: (n) => domResponses.includes(n),
      createElement: () => ({ style: {}, addEventListener() {}, remove() {} }),
      addEventListener: (ev, fn) => {
        (listeners['doc:' + ev] = listeners['doc:' + ev] || []).push(fn);
      },
      querySelector: (sel) => {
        if (sel.includes('Stop') || sel.includes('stop')) {
          return generating ? { offsetParent: {} } : null;
        }
        if (sel.includes('contenteditable') || sel === 'textarea') {
          return { innerText: inputText };
        }
        return null;
      },
      querySelectorAll: (sel) => {
        if (sel === 'model-response') return domResponses;
        if (sel === 'user-query') return domQueries;
        if (sel === 'uploader-file-preview-container') {
          return composerPreviews.length
            ? [{ parentElement: makeNode({ chips: composerPreviews }) }]
            : [];
        }
        return [];
      },
    },
    MutationObserver: function (cb) {
      mutCb = cb;
      return { observe() {} };
    },
    GM_getValue: (k, d) => (k in store ? store[k] : d),
    GM_setValue: (k, v) => {
      store[k] = v;
    },
    GM_registerMenuCommand: () => {},
    GM_xmlhttpRequest: (opts) => {
      if (opts.url.endsWith('/ingest')) {
        const rec = JSON.parse(opts.data);
        ingested.push(rec);
        opts.onload &&
          opts.onload({
            status: 200,
            responseText: JSON.stringify({
              ok: true,
              model: rec.model,
              input_tokens: rec.input_tokens,
              output_tokens: rec.output_tokens,
              cache_read_tokens: rec.cache_read_tokens,
              total_cost_usd: '0.001',
            }),
          });
      } else if (opts.url.endsWith('/health')) {
        opts.onload && opts.onload({ status: 200, responseText: JSON.stringify({ ok: true }) });
      }
    },
    fetch: () => Promise.resolve({}),
    XMLHttpRequest: function () {},
  };
  sandbox.window = sandbox;
  sandbox.unsafeWindow = sandbox;
  sandbox.XMLHttpRequest.prototype = { open() {}, send() {} };

  const instrumented = rawCode.replace(
    'function estimateTokens(text)',
    'globalThis.__estimateTokens = estimateTokens; function estimateTokens(text)'
  );
  vm.runInNewContext(instrumented, sandbox);

  function advanceTime(ms) {
    nowMs += ms;
    const due = timers
      .filter((t) => !t.cleared && t.at <= nowMs)
      .sort((a, b) => a.at - b.at);
    for (const t of due) {
      if (t.cleared) continue;
      if (t.interval) t.at = nowMs + t.interval;
      else t.cleared = true;
      t.fn();
    }
  }

  return {
    sandbox,
    makeNode,
    advanceTime,
    ingested,
    store,
    setGenerating: (v) => (generating = v),
    setInputText: (v) => (inputText = v),
    setQueries: (v) => (domQueries = v),
    setResponses: (v) => (domResponses = v),
    setComposerPreviews: (v) => (composerPreviews = v),
    triggerEnter: () =>
      (listeners['doc:keydown'] || []).forEach((fn) =>
        fn({ key: 'Enter', shiftKey: false, isComposing: false })
      ),
    triggerMutation: () => mutCb && mutCb(),
  };
}

// Test 1: SentencePiece Token Benchmarks
{
  const h = createHarness();
  const est = h.sandbox.__estimateTokens;
  const cases = [
    ['digits', '20261204', 8, 8],
    [
      'chinese_prose',
      '人工智能大模型在软件工程中的应用越来越广泛，尤其是在代码生成、自动化测试、缺陷定位和架构重构等场景中展现了极高的效率。',
      35,
      50,
    ],
    [
      'english_prose',
      'Accurate token estimation across heterogeneous content types requires understanding SentencePiece subword tokenization.',
      16,
      25,
    ],
    [
      'python_code',
      'def split_gemini_cache_tokens(session_id: str, total_input: int = 1024) -> dict:\n    return {"cache_read": total_input - 128}',
      34,
      56,
    ],
  ];
  for (const [name, txt, lo, hi] of cases) {
    const val = est(txt);
    assert(val >= lo && val <= hi, `Benchmark ${name}: got ${val}, expected [${lo}..${hi}]`);
  }
  console.log('PASS [1/4] SentencePiece tokenizer benchmarks');
}

// Test 2: No false attachment inflation from toolbar buttons; real PDF + collapsed thoughts + monotonic cache
{
  const h = createHarness('/app/conv_cache');
  // Toolbar button with no file extension must NOT be counted as an 800-token file
  h.setComposerPreviews([
    { innerText: 'Add attachment', getAttribute: () => 'Add file', querySelector: () => null },
  ]);
  h.setInputText('你好，简单打个招呼');
  h.setQueries([h.makeNode({ innerText: '你好，简单打个招呼' })]);
  h.triggerEnter();
  h.setGenerating(true);
  h.setResponses([h.makeNode({ innerText: '你好！有什么我可以帮你的吗？' })]);
  h.advanceTime(500);
  h.triggerMutation();
  h.setGenerating(false);
  h.advanceTime(2000);

  assert.strictEqual(h.ingested.length, 1);
  assert(
    h.ingested[0].input_tokens < 260,
    `False attachment counted! input_tokens=${h.ingested[0].input_tokens}`
  );

  // Next turn with real 10-page PDF + collapsed thinking block
  h.advanceTime(15000);
  h.setComposerPreviews([
    { innerText: 'quarterly_report.pdf (10 pages)', getAttribute: () => '', querySelector: () => null },
  ]);
  h.setInputText('请总结这份 10 页 PDF 报告');
  h.triggerEnter();
  h.setGenerating(true);
  h.setResponses([
    h.makeNode({ innerText: '你好！有什么我可以帮你的吗？' }),
    h.makeNode({
      innerText: '核心结论：吞吐提升 35%，缓存命中 82%。',
      thoughts:
        'Show thinking 首先仔细阅读用户上传的 10 页 PDF 报告，提炼吞吐量、缓存命中率、延迟分布和成本变化四个维度的核心指标，再分点总结。',
    }),
  ]);
  h.advanceTime(1200);
  h.triggerMutation();
  h.setGenerating(false);
  h.advanceTime(2000);

  assert.strictEqual(h.ingested.length, 2);
  assert(h.ingested[1].input_tokens >= 2700, `PDF not counted: ${h.ingested[1].input_tokens}`);
  assert(h.ingested[1].output_tokens >= 45, `Collapsed thought not counted: ${h.ingested[1].output_tokens}`);

  // Turn 3 (60s later) with DOM virtual scroll wiping all old messages -> monotonic floor + cache hit!
  h.advanceTime(60000);
  h.setComposerPreviews([]);
  h.setInputText('展开第二点');
  h.setQueries([h.makeNode({ innerText: '展开第二点' })]);
  h.setResponses([]);
  h.triggerEnter();
  h.setGenerating(true);
  h.setResponses([h.makeNode({ innerText: '缓存命中率 82% 来自稳定的前缀复用。' })]);
  h.advanceTime(1000);
  h.triggerMutation();
  h.setGenerating(false);
  h.advanceTime(2000);

  assert.strictEqual(h.ingested.length, 3);
  assert(
    h.ingested[2].cache_read_tokens >= 2700,
    `Monotonic context/cache lost: ${JSON.stringify(h.ingested[2])}`
  );
  assert(
    h.ingested[2].input_tokens < 40,
    `Fresh turn input inflated: ${JSON.stringify(h.ingested[2])}`
  );
  console.log('PASS [2/4] Strict attachment filtering, collapsed thoughts & monotonic cache hit');
}

// Test 3: Switching conversations pauses instead of falsely finalizing or resetting timer
{
  const h = createHarness('/app/convA');
  h.setInputText('分析一下长任务');
  h.setQueries([h.makeNode({ innerText: '分析一下长任务' })]);
  h.setResponses([h.makeNode({ innerText: 'old reply A' })]);
  h.triggerEnter();
  h.setGenerating(true);
  h.setResponses([
    h.makeNode({ innerText: 'old reply A' }),
    h.makeNode({ innerText: '正在思考...' }), // placeholder must NOT set firstTokenMs!
  ]);
  h.advanceTime(300);
  h.triggerMutation();

  // Switch to completed convB
  h.advanceTime(500);
  h.sandbox.history.pushState({}, '', '/app/convB');
  h.setGenerating(false);
  h.setResponses([
    h.makeNode({ innerText: 'B1' }),
    h.makeNode({ innerText: 'B2' }),
    h.makeNode({ innerText: 'B3' }),
  ]);
  h.advanceTime(4000);
  h.triggerMutation();
  h.advanceTime(4000);
  assert.strictEqual(h.ingested.length, 0, 'Must NOT finalize convA while viewing convB');

  // Return to convA still generating
  h.sandbox.history.pushState({}, '', '/app/convA');
  h.setGenerating(true);
  const finalNodeA = h.makeNode({ innerText: '第一段正式输出内容已经生成完毕。' });
  h.setResponses([h.makeNode({ innerText: 'old reply A' }), finalNodeA]);
  h.advanceTime(800);
  h.triggerMutation();

  h.advanceTime(1000);
  finalNodeA.innerText = '第一段正式输出内容已经生成完毕。第二段也完成了！';
  h.setGenerating(false);
  h.triggerMutation();
  h.advanceTime(2000);

  assert.strictEqual(h.ingested.length, 1);
  assert.strictEqual(h.ingested[0].session_id, 'gemini-web:convA');
  assert(h.ingested[0].latency_ms >= 9000, `Timer reset on switch! latency=${h.ingested[0].latency_ms}`);
  assert(
    h.ingested[0].first_token_ms >= 9000,
    `Placeholder '正在思考...' falsely triggered TTFT! ttft=${h.ingested[0].first_token_ms}`
  );
  console.log('PASS [3/4] Conversation switch pause/resume & placeholder TTFT filtering');
}

// Test 4: New chat (/app -> /app/new123) seamlessly migrates active tracking
{
  const h = createHarness('/app');
  h.setInputText('新对话测试');
  h.setQueries([]);
  h.setResponses([]);
  h.triggerEnter();
  h.setGenerating(true);
  h.advanceTime(400);
  h.sandbox.history.replaceState({}, '', '/app/new123');
  h.setQueries([h.makeNode({ innerText: '新对话测试' })]);
  h.setResponses([h.makeNode({ innerText: '这是新对话的回复内容。' })]);
  h.advanceTime(800);
  h.triggerMutation();
  h.setGenerating(false);
  h.advanceTime(2000);

  assert.strictEqual(h.ingested.length, 1);
  assert.strictEqual(h.ingested[0].session_id, 'gemini-web:new123');
  console.log('PASS [4/4] New chat URL assignment migration');
}

console.log('ALL 4 TEST SUITES PASSED!');
