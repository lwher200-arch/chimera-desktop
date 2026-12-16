'use strict';
/* 混合语言翻译分段保护（v0.3.22 Kelly 翻译问题）：只读，不登录、不发消息。
 * 用真实 renderer/translate.js + 桩 batchFn，验分段规则与段拼回。 */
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

const KELLY_RAW = '[分叉告警] deriv_widening\n时间 2026-12-02 04:25:17（lenghao）\nderivation gap widening 3 checks in a row: [[1796156477, 15], [1796156538, 22], [1796156597, 3], [1796156658, 10], [1796156717, 12]]\n当前：L2 尖端 563769，active sequencer：sequencer:8547，L1 尖端 541777，batcher 距上笔 33 秒，推导缺口 12 块。\n详情见 fork-watch.log（lenghao /home/lenghao/eterna-chain-local/logs/）。';
const DERIV_SEG = 'derivation gap widening 3 checks in a row: [[1796156477, 15], [1796156538, 22], [1796156597, 3], [1796156658, 10], [1796156717, 12]]';
const DERIV_ZH = '推导差距拉大连续3次检查：[[1796156477, 15], [1796156538, 22], [1796156597, 3], [1796156658, 10], [1796156717, 12]]';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

(async () => {
  // 1. Kelly 原文分段：中文标签与技术标识不送译，英文散文短语送译，拼回即原文
  {
    const prose = tr.proseOf(KELLY_RAW);
    const segs = tr.splitMixedSegments(prose, 'zh');
    const find = (sub) => segs.find((s) => s.text.includes(sub));
    assert.strictEqual(segs.map((s) => s.text).join(''), prose, '分段拼回应等于原文 prose');
    passed++;
    ok(find('分叉告警').translate === false, '[分叉告警] 不送译');
    ok(find(DERIV_SEG).translate === true, 'derivation gap 短语送译');
    ok(find('active sequencer').translate === true, 'active sequencer 送译');
    ok(find('deriv_widening').translate === false, 'deriv_widening 不送译');
    ok(find('batcher').translate === false, 'batcher 不送译');
    ok(find('sequencer:8547').translate === false, 'sequencer:8547 不送译');
    ok(find('fork-watch.log').translate === false, 'fork-watch.log 不送译');
    ok(segs.filter((s) => s.translate).length === 2, 'Kelly 原文恰好 2 段可译');
  }
  // 2. 纯中文 → 英文：整段可译
  {
    const segs = tr.splitMixedSegments('你好世界这是一个中文帖子正文', 'en');
    ok(segs.length === 1 && segs[0].translate === true, '纯中文对英文用户整段可译');
  }
  // 3. 纯英文 → 中文：整段可译
  {
    const segs = tr.splitMixedSegments('Hello world, this is a test message for translation.', 'zh');
    ok(segs.length === 1 && segs[0].translate === true, '纯英文对中文用户整段可译');
  }
  // 4. 只有技术标识：一段都不可译
  {
    const segs = tr.splitMixedSegments('deriv_widening sequencer:8547', 'zh');
    ok(segs.every((s) => !s.translate), '纯技术标识一段都不可译');
  }
  // 5. 同语言不分段翻译
  {
    const segs = tr.splitMixedSegments('你好世界', 'zh');
    ok(segs.every((s) => !s.translate), '同语言不送译');
  }
  // 6. flush 拼回：只送 2 段，正文换显为拼回译文，[分叉告警] 原样保留
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    const sent = [];
    tr.setBatchFn(async (items) => {
      sent.push(...items.map((it) => it.text));
      return items.map((it) => {
        if (it.text === DERIV_SEG) return { translated: DERIV_ZH };
        if (it.text === 'active sequencer') return { translated: '活动序列器' };
        return { translated: it.text };
      });
    });
    const prose = tr.proseOf(KELLY_RAW);
    const html = tr.placeholder(KELLY_RAW);
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const bodyEl = makeBodyEl(KELLY_RAW, 'msg-body');
    const box = makeBox(id, bodyEl);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(100);
    assert.strictEqual(sent.length, 2, 'flush 只应送 2 段上游');
    ok(sent.includes(DERIV_SEG) && sent.includes('active sequencer'), '送的 2 段正是英文散文短语');
    const expected = KELLY_RAW.replace(DERIV_SEG, DERIV_ZH).replace('active sequencer', '活动序列器'); // v0.3.42 替换式保留原文换行
    assert.strictEqual(bodyEl.textContent, expected, '正文应换显为拼回译文');
    ok(bodyEl.textContent.includes('[分叉告警]'), '拼回译文里 [分叉告警] 原样保留');
    ok(bodyEl.textContent.includes('batcher 距上笔'), '拼回译文里 batcher 原样保留');
    ok(box._html.includes('显示原文'), '换显后框应剩“显示原文”口子');
  }
  // 7. 无可译段：不建框、不调接口（v0.3.26 新门：无可译段 placeholder 即返回 ''，
  // 不再建了又静默删框）
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    let calls = 0;
    tr.setBatchFn(async (items) => { calls++; return items.map((it) => ({ translated: 'X' + it.text })); });
    const orig = 'deriv_widening sequencer:8547';
    const html = tr.placeholder(orig);
    assert.strictEqual(html, '', '无可译段不应建框');
    assert.strictEqual(calls, 0, '无可译段不应调接口');
    ok(true, '无可译段不建框、不调接口');
  }
  // 8. 段撞节流：自动重试一次，重试后换显
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    tr._setRetryDelayMs(10);
    let calls = 0;
    tr.setBatchFn(async (items) => {
      calls++;
      if (calls === 1) return items.map(() => ({ error: 'rate_limited', src: 'en' }));
      return items.map((it) => {
        if (it.text === DERIV_SEG) return { translated: DERIV_ZH };
        if (it.text === 'active sequencer') return { translated: '活动序列器' };
        return { translated: it.text };
      });
    });
    const html = tr.placeholder(KELLY_RAW);
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const bodyEl = makeBodyEl(KELLY_RAW, 'msg-body');
    const box = makeBox(id, bodyEl);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(300);
    assert.strictEqual(calls, 2, '段撞节流应自动重试一次');
    ok(bodyEl.textContent.includes('推导差距拉大连续3次检查'), '重试后正文应换显');
    tr._setRetryDelayMs(65000);
  }
  // 9. 全段回显：留重试按钮，正文留原文
  {
    tr._resetForTest();
    tr.setViewerLang('zh');
    tr.setBatchFn(async (items) => items.map((it) => ({ translated: it.text })));
    const html = tr.placeholder(KELLY_RAW);
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const bodyEl = makeBodyEl(KELLY_RAW, 'msg-body');
    const box = makeBox(id, bodyEl);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(100);
    ok(box._html.includes('data-tr-retry'), '全段回显应留重试按钮');
    ok(bodyEl.textContent === KELLY_RAW, '全段回显正文应留原文');
  }
  // 10. 纯中文 → 英文整段换显不变
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    tr.setBatchFn(async (items) => items.map((it) => ({ translated: 'EN:' + it.text })));
    const orig = '你好世界这是一个中文帖子正文';
    const html = tr.placeholder(orig);
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const bodyEl = makeBodyEl(orig, 'msg-body');
    const box = makeBox(id, bodyEl);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(100);
    assert.strictEqual(bodyEl.textContent, 'EN:' + orig, '纯中文正文应整段换显');
    ok(true, '纯中文 → 英文整段换显不变');
  }
  console.log('translate-mixed: ' + passed + ' passed');
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });
