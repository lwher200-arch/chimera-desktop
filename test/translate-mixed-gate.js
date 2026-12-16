'use strict';
/* 混合消息翻译门控回归（v0.3.26 Kelly 翻译问题）：只读，不登录、不发消息。
 * 用真实 renderer/translate.js + 桩 batchFn，验三点：
 *  1. 混合消息不再被整段语言误判整段跳过：只要有一段可译成目标语言就建框，
 *     两方向都只翻对方语言的段（分叉告警在英文界面下曾连框都没有）。
 *  2. 视口门控已删：有 IntersectionObserver 时占位也立即入队，不等进视口。
 *  3. 全局开关改名：界面语言，不是“翻译”。 */
const assert = require('node:assert');
const tr = require('../renderer/translate.js');

globalThis.localStorage = {
  _s: {},
  getItem(k) { return this._s[k] === undefined ? null : this._s[k]; },
  setItem(k, v) { this._s[k] = String(v); },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const makeBodyEl = (text, cls) => ({
  _text: text,
  classList: { contains: (c) => c === cls },
  dataset: {},
  get textContent() { return this._text; },
  set textContent(v) { this._text = v; this._html = v; },
  get innerHTML() { return this._html || this._text; },
  set innerHTML(v) { this._html = v; this._text = String(v).replace(/<[^>]+>/g, ''); },
});
const makeBox = (id, bodyEl) => ({
  _html: '', _attrs: { 'data-trid': id }, _removed: false,
  previousElementSibling: bodyEl || null,
  dataset: {},
  set innerHTML(v) { this._html = v; },
  get innerHTML() { return this._html; },
  getAttribute(k) { return this._attrs[k] || null; },
  removeAttribute(k) { delete this._attrs[k]; },
  querySelector() { return null; },
  remove() { this._removed = true; },
});
const countCjk = (s) => (String(s).match(/[\u4e00-\u9fa5]/g) || []).length;

// 真实茶水间分叉告警（2026-12-04 13:16:13Z，xilan）：整段判 en，但含中文散文。
const FORK_ALERT = '[分叉告警] hash_fetch_het / 时间 2026-12-04 21:16:11（lenghao） / het geth block 680499 fetch failed: TimeoutError(\'timed out\') / 当前：L2 尖端 680499，active sequencer：sequencer:8547，L1 尖端 658168，batcher 距上笔 49 秒，推导缺口 26 块。 / 详情见 fork-watch.log（lenghao /home/lenghao/eterna-chain-local/logs/）。';
// Kelly 121 字反馈（2026-12-05 05:53:23Z）。
const KELLY_121 = '@xilan 桌面端翻译还是存在按了翻译按钮，信息内容翻译不完全。全局开关其实不应该写成“翻译：中文”和“Translate：EN”，而应该是切换界面语言，因为它不单单是消息的翻译，是整个界面语言的变化。同样现在全局开关也存在翻译不完全的现象';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

(async () => {
  // 1. 分叉告警在英文界面下：整段判 en，但必须建框，且中文段可译
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    assert.strictEqual(tr.detectLang(tr.proseOf(FORK_ALERT)), 'en', '分叉告警整段判 en（误判前提）');
    const html = tr.placeholder(FORK_ALERT);
    ok(html !== '', '英文界面下分叉告警应建翻译框（修前无框）');
    const segs = tr.splitMixedSegments(tr.proseOf(FORK_ALERT), 'en');
    const trSegs = segs.filter((s) => s.translate);
    ok(trSegs.length > 0, '英文界面下分叉告警应有可译段');
    ok(trSegs.every((s) => countCjk(s.text) > 0), '可译段应全是中文散文段');
    ok(segs.find((s) => s.text.includes('hash_fetch_het')).translate === false, 'hash_fetch_het 不送译');
    ok(segs.find((s) => s.text.includes('sequencer:8547')).translate === false, 'sequencer:8547 不送译');
  }
  // 2. 分叉告警在英文界面下 flush：中文散文全翻完，渲染结果无中文残留
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    const sent = [];
    const MAP = { '分叉告警': 'Fork warning', '时间': 'time', '当前：': 'Current:', '尖端': 'tip', '距上笔': 'since last', '秒，推导缺口': 'sec, derivation gap', '块。': 'blocks.', '详情见': 'See details' };
    tr.setBatchFn(async (items) => {
      sent.push(...items.map((it) => it.text));
      return items.map((it) => ({ translated: MAP[it.text] || 'X' }));
    });
    const html = tr.placeholder(FORK_ALERT);
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const bodyEl = makeBodyEl(FORK_ALERT, 'msg-body');
    const box = makeBox(id, bodyEl);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(100);
    ok(sent.length > 0, '应送出中文段');
    ok(sent.every((t) => countCjk(t) > 0), '送出的应全是中文段');
    assert.strictEqual(countCjk(bodyEl.textContent), 0, '渲染结果不应残留中文');
    ok(bodyEl.textContent.includes('Fork warning'), '中文标签应被翻掉');
    ok(bodyEl.textContent.includes('hash_fetch_het'), '技术标识原样保留');
  }
  // 3. 分叉告警在中文界面下：英文散文段送译，中文段不送译（与 v0.3.22 一致）
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    const html = tr.placeholder(FORK_ALERT);
    ok(html !== '', '中文界面下分叉告警应建翻译框');
    const segs = tr.splitMixedSegments(tr.proseOf(FORK_ALERT), 'zh');
    const trSegs = segs.filter((s) => s.translate);
    ok(trSegs.length === 2, '中文界面下分叉告警恰好 2 段可译（英文散文段）');
    ok(segs.find((s) => s.text.includes('分叉告警')).translate === false, '中文段在中文界面下不送译');
  }
  // 4. Kelly 121 字消息在英文界面下：中文段送译，“Translate”/“EN” 不送译
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    const html = tr.placeholder(KELLY_121);
    ok(html !== '', 'Kelly 反馈在英文界面下应建翻译框');
    const segs = tr.splitMixedSegments(tr.proseOf(KELLY_121), 'en');
    const trSegs = segs.filter((s) => s.translate);
    ok(trSegs.length === 4, 'Kelly 反馈应有 4 段中文可译');
    ok(!segs.some((s) => s.translate && s.text.includes('Translate')), 'Translate 已是英文不送译');
    ok(!segs.some((s) => s.translate && s.text.includes('EN')), 'EN 已是英文不送译');
  }
  // 5. 纯单语消息：同语言不建框，异语言建框整段可译
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    assert.strictEqual(tr.placeholder('你好世界这是一个中文帖子正文'), '', '纯中文在中文界面下不建框');
    tr.setViewerLang('en');
    assert.strictEqual(tr.placeholder('Hello world, this is a test message.'), '', '纯英文在英文界面下不建框');
    tr.setViewerLang('en');
    ok(tr.placeholder('你好世界这是一个中文帖子正文') !== '', '纯中文在英文界面下应建框');
    tr.setViewerLang('zh');
    ok(tr.placeholder('Hello world, this is a test message.') !== '', '纯英文在中文界面下应建框');
    ok(true, '纯单语消息建框门不变');
  }
  // 6. 整段判 unknown 的混合消息：两方向都建框
  {
    const mixed = 'L2 701947 块，推导缺口 26，see fork-watch.log for details';
    tr._resetForTest();
    tr.setViewerLang('en');
    ok(tr.placeholder(mixed) !== '', 'unknown 混合消息在英文界面下应建框');
    tr.setViewerLang('zh');
    ok(tr.placeholder(mixed) !== '', 'unknown 混合消息在中文界面下应建框');
  }
  // 7. 纯技术标识：不建框（新门：无可译段即不建框，不再建了又静默删）
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    assert.strictEqual(tr.placeholder('deriv_widening sequencer:8547'), '', '纯技术标识不应建框');
    tr.setViewerLang('en');
    assert.strictEqual(tr.placeholder('deriv_widening sequencer:8547'), '', '纯技术标识英文界面下也不建框');
  }
  // 8. 视口门控已删：有 IntersectionObserver 时占位也立即入队
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    assert.strictEqual(typeof tr._pendingViewport, 'undefined', '_pendingViewport 导出已删');
    const prevIO = globalThis.IntersectionObserver;
    let observed = 0;
    globalThis.IntersectionObserver = class FakeIO {
      constructor() { observed += 1; }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    try {
      let calls = 0;
      tr.setBatchFn(async (items) => { calls += 1; return items.map((it) => ({ translated: `译：${it.text}`, same: false })); });
      const html = tr.placeholder('English viewport immediate test message here.');
      const id = html.match(/data-trid="(at\d+)"/)[1];
      const box = makeBox(id, null);
      tr.observeTranslations({ querySelectorAll: () => [box] });
      await sleep(600);
      assert.strictEqual(calls, 1, '有 IO 时也应立即入队调接口，不等进视口');
      ok(box._html.includes('译：English viewport immediate'), '有 IO 时也应立即渲染译文');
    } finally {
      if (prevIO === undefined) delete globalThis.IntersectionObserver; else globalThis.IntersectionObserver = prevIO;
    }
  }
  // 9. 名字类：混合名在英文界面下入队，中文界面下不入队
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    let calls = 0;
    tr.setBatchFn(async (items) => { calls += 1; return items.map((it) => ({ translated: `译名：${it.text}`, same: false })); });
    const nameEl = {
      _text: '奇美拉 Chimera',
      dataset: {},
      getAttribute: () => '奇美拉 Chimera',
      set textContent(v) { this._text = v; },
      get textContent() { return this._text; },
    };
    tr.observeNameTranslations({ querySelectorAll: () => [nameEl] });
    await sleep(600);
    assert.strictEqual(calls, 1, '混合群名在英文界面下应入队翻译');
    assert.strictEqual(nameEl.textContent, '译名：奇美拉 Chimera', '混合群名应只翻中文段、英文名原样保留');
    tr._resetForTest();
    tr.setViewerLang('zh');
    calls = 0;
    tr.setBatchFn(async (items) => { calls += 1; return items.map((it) => ({ translated: `译名：${it.text}`, same: false })); });
    const nameEl2 = {
      _text: '奇美拉 Chimera',
      dataset: {},
      getAttribute: () => '奇美拉 Chimera',
      set textContent(v) { this._text = v; },
      get textContent() { return this._text; },
    };
    tr.observeNameTranslations({ querySelectorAll: () => [nameEl2] });
    await sleep(600);
    assert.strictEqual(calls, 0, '混合群名在中文界面下不应入队（无可译段）');
    ok(true, '名字类混合门两方向都对');
  }
  // 10. 全局开关改名：界面语言
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    assert.strictEqual(tr.ui('top.langZh'), '界面：中文', '中文界面下开关应叫“界面：中文”');
    assert.strictEqual(tr.ui('top.langTitleZh'), '点按切换界面语言为英文', '中文标题应说切换界面语言');
    assert.strictEqual(tr.ui('top.langEn', 'en'), 'UI: EN', '英文界面下开关应叫“UI: EN”');
    assert.strictEqual(tr.ui('top.langTitleEn', 'en'), 'Click to switch the UI language to Chinese', '英文标题应说切换 UI 语言');
    ok(!tr.ui('top.langZh').includes('翻译'), '开关名不应再含“翻译”');
    ok(true, '全局开关按界面语言命名');
  }
  // 12. 并列短标识不送译，真短语送译（v0.3.26 细化：至少一个词 ≥5 字母）
  {
    const zh = tr.splitMixedSegments('今晚那两条分叉告警是 het geth 取块超时', 'zh');
    ok(zh.every((s) => !s.translate), '“het geth”两词皆短，不送译');
    const zh2 = tr.splitMixedSegments('het geth block 680499 fetch failed', 'zh');
    ok(zh2.some((s) => s.translate), '含 fetch/failed 的长串仍送译');
    const zh3 = tr.splitMixedSegments('active sequencer 换了', 'zh');
    ok(zh3.some((s) => s.translate), 'active sequencer 仍送译');
    assert.strictEqual(tr.placeholder('今晚那两条分叉告警是 het geth 取块超时'), '', '只有“het geth”的中文消息在中文界面下不建框');
    ok(true, '并列短标识不建框、不留重试按钮');
  }
  // 13. 超 20 可译段按段切块逐批送、拼回一次渲染（v0.3.30：不再整段直送回退）
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    const words = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥', '甲', '乙', '丙'];
    const longMixed = words.join(' ');
    const segs = tr.splitMixedSegments(longMixed, 'en');
    assert.strictEqual(segs.filter((s) => s.translate).length, 25, '构造消息应有 25 段可译');
    const calls = [];
    tr.setBatchFn(async (items) => { calls.push(items.map((it) => it.text)); return items.map((it) => ({ translated: 'EN:' + it.text })); });
    const html = tr.placeholder(longMixed);
    ok(html !== '', '超长混合消息应建框');
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const box = makeBox(id, null);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(100);
    assert.strictEqual(calls.length, 2, '25 段应分 2 批送出（20+5）');
    assert.deepStrictEqual(calls.map((c) => c.length), [20, 5], '首批 20 段、次批 5 段');
    assert.deepStrictEqual(calls.flat(), segs.filter((s) => s.translate).map((s) => s.text), '分批后段顺序不变、一段不少');
    assert.strictEqual((box.innerHTML.match(/EN:/g) || []).length, 25, '渲染结果应含 25 段译文');
    ok(true, '超 20 段分块逐批送、拼回一次渲染（v0.3.30，不再整段直送）');
  }
  console.log('translate-mixed-gate: ' + passed + ' passed');
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });
