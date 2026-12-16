'use strict';
/* 超长消息翻译分块回归（v0.3.30）：可译段 >20 不再整段直送，改为按段切块
 * 逐批送、按原文顺序拼回一次渲染。只读，不登录、不发消息。
 * 用真实 renderer/translate.js + 桩 batchFn。桩译文用 T<n> 序号（不含 CJK），
 * 以便断言渲染结果无中文残留。 */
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
const WORDS25 = ['甲', '乙', '丙', '丁', '戊', '己', '庚', '辛', '壬', '癸', '子', '丑', '寅', '卯', '辰', '巳', '午', '未', '申', '酉', '戌', '亥', '甲', '乙', '丙'];
// 序号桩：按送出顺序把每段译成 T0、T1、…；failText 指定的段返回失败。
function seqStub(failText) {
  let n = 0;
  return (items) => items.map((it) => (
    it.text === failText ? { error: 'translation failed' } : { translated: 'T' + (n++) }
  ));
}
const seqJoined = (count) => Array.from({ length: count }, (_, i) => 'T' + i).join(' ');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

// 单条消息走占位 + 入队 + flush，返回各批送出的段文本与渲染结果。
async function runMessage(text, batchFn) {
  tr._resetForTest();
  tr.setViewerLang('en');
  const calls = [];
  tr.setBatchFn(async (items, target) => {
    calls.push(items.map((it) => it.text));
    return batchFn(items, target, calls.length);
  });
  const html = tr.placeholder(text);
  assert.ok(html !== '', '超长消息应建框');
  const id = html.match(/data-trid="(at\d+)"/)[1];
  const bodyEl = makeBodyEl(text, 'msg-body');
  const box = makeBox(id, bodyEl);
  tr.observeTranslations({ querySelectorAll: () => [box] });
  tr.flushNow();
  await sleep(200);
  return { calls, box, bodyEl };
}

(async () => {
  // 1. 25 段分 2 批（20+5）：顺序不变、一段不少、目标语言侧无遗漏。
  {
    const longMixed = WORDS25.join(' ');
    const expectSegs = tr.splitMixedSegments(longMixed, 'en').filter((s) => s.translate).map((s) => s.text);
    assert.strictEqual(expectSegs.length, 25, '构造消息应有 25 段可译');
    const { calls, bodyEl } = await runMessage(longMixed, seqStub());
    assert.strictEqual(calls.length, 2, '25 段应分 2 批送出');
    assert.deepStrictEqual(calls.map((c) => c.length), [20, 5], '首批 20 段、次批 5 段');
    assert.ok(calls.every((c) => c.length <= 20), '每批都不超 20 段');
    assert.deepStrictEqual(calls.flat(), expectSegs, '分批后段顺序不变、一段不少');
    assert.ok(!calls.flat().includes(longMixed), '不应再整段直送全文');
    assert.strictEqual(bodyEl.textContent, seqJoined(25), '渲染结果应含 25 段译文且顺序不变');
    assert.strictEqual(countCjk(bodyEl.textContent), 0, '渲染结果不应残留中文');
    ok(true, '25 段分 2 批（20+5）送出、拼回一次渲染、无遗漏');
  }
  // 2. 边界 20 段：不分批，一批送完。
  {
    const text20 = WORDS25.slice(0, 20).join(' ');
    const { calls, bodyEl } = await runMessage(text20, seqStub());
    assert.strictEqual(calls.length, 1, '20 段应只发 1 批');
    assert.strictEqual(calls[0].length, 20, '一批 20 段');
    assert.strictEqual(bodyEl.textContent, seqJoined(20), '20 段应全译出');
    ok(true, '边界 20 段不分批');
  }
  // 3. 边界 21 段：分两批（20+1）。
  {
    const text21 = WORDS25.slice(0, 21).join(' ');
    const { calls, bodyEl } = await runMessage(text21, seqStub());
    assert.strictEqual(calls.length, 2, '21 段应分 2 批');
    assert.deepStrictEqual(calls.map((c) => c.length), [20, 1], '首批 20 段、次批 1 段');
    assert.strictEqual(bodyEl.textContent, seqJoined(21), '21 段应全译出');
    ok(true, '边界 21 段分两批（20+1）');
  }
  // 4. 单段超长不切段：一段 300 字中文只作 1 项送出。
  {
    const single = '长'.repeat(300);
    const segs = tr.splitMixedSegments(single, 'en');
    assert.strictEqual(segs.filter((s) => s.translate).length, 1, '单段超长应只有 1 段可译');
    const { calls, bodyEl } = await runMessage(single, (items) => items.map((it) => ({ translated: 'EN:' + it.text })));
    assert.strictEqual(calls.length, 1, '单段超长只发 1 批');
    assert.strictEqual(calls[0].length, 1, '一批 1 项');
    assert.strictEqual(calls[0][0], single, '单段整段送出、不切段内');
    assert.strictEqual(bodyEl.textContent, 'EN:' + single, '单段超长应整段译出');
    ok(true, '单段超长不切段内');
  }
  // 5. 块内节流：首块 rate_limited，整 job 延迟重试后成功，全译出。
  {
    tr._resetForTest();
    tr._setRetryDelayMs(50);
    try {
      const longMixed = WORDS25.join(' ');
      const calls = [];
      let n = 0;
      tr.setBatchFn(async (items) => {
        calls.push(items.map((it) => it.text));
        if (calls.length === 1) return items.map(() => ({ error: 'rate_limited' }));
        return items.map((it) => ({ translated: 'T' + (n++) }));
      });
      const html = tr.placeholder(longMixed);
      const id = html.match(/data-trid="(at\d+)"/)[1];
      const bodyEl = makeBodyEl(longMixed, 'msg-body');
      const box = makeBox(id, bodyEl);
      tr.observeTranslations({ querySelectorAll: () => [box] });
      tr.flushNow();
      await sleep(900); // 50ms 重试 + 两块逐批往返
      assert.strictEqual(calls.length, 3, '节流重试应重发整 job（首块失败 1 次 + 重试 2 块）');
      assert.deepStrictEqual(calls.slice(1).map((c) => c.length), [20, 5], '重试仍按 20+5 分块');
      assert.strictEqual(bodyEl.textContent, seqJoined(25), '重试成功后 25 段应全译出');
      assert.strictEqual(countCjk(bodyEl.textContent), 0, '重试成功后不应残留中文');
      ok(true, '块内节流整 job 重试后成功');
    } finally {
      tr._setRetryDelayMs(65000);
    }
  }
  // 6. 块整批抛错：留重试按钮，不崩、不复活、不多发。
  {
    const longMixed = WORDS25.join(' ');
    const calls = [];
    tr._resetForTest();
    tr.setViewerLang('en');
    tr.setBatchFn(async (items) => { calls.push(items.map((it) => it.text)); throw new Error('boom'); });
    const html = tr.placeholder(longMixed);
    const id = html.match(/data-trid="(at\d+)"/)[1];
    const box = makeBox(id, null);
    tr.observeTranslations({ querySelectorAll: () => [box] });
    tr.flushNow();
    await sleep(200);
    assert.strictEqual(calls.length, 2, '两块都应试发一次');
    assert.ok(box.innerHTML.includes('data-tr-retry'), '整批抛错后应留重试按钮');
    tr.flushNow();
    await sleep(200);
    assert.strictEqual(calls.length, 2, '终判后不应再发（组已清理）');
    ok(true, '块整批抛错留重试按钮');
  }
  // 7. 尾块与其它 job 拼一批：21 段 job 的尾块（1 段）+ 短消息（1 段）同批送。
  {
    tr._resetForTest();
    tr.setViewerLang('en');
    const calls = [];
    tr.setBatchFn(async (items) => {
      calls.push(items.map((it) => it.text));
      return items.map((it) => ({ translated: 'EN:' + it.text }));
    });
    const textA = WORDS25.slice(0, 21).join(' ');
    const textB = '这是一条简短的中文消息，用于拼包测试。';
    const htmlA = tr.placeholder(textA);
    const idA = htmlA.match(/data-trid="(at\d+)"/)[1];
    const bodyA = makeBodyEl(textA, 'msg-body');
    const boxA = makeBox(idA, bodyA);
    const htmlB = tr.placeholder(textB);
    const idB = htmlB.match(/data-trid="(at\d+)"/)[1];
    const bodyB = makeBodyEl(textB, 'msg-body');
    const boxB = makeBox(idB, bodyB);
    tr.observeTranslations({ querySelectorAll: () => [boxA, boxB] });
    tr.flushNow();
    await sleep(200);
    assert.strictEqual(calls.length, 2, '应发 2 批');
    assert.strictEqual(calls[0].length, 20, '首批是 A 的首块 20 段');
    assert.strictEqual(calls[1].length, 2, '次批是 A 尾块 1 段 + B 的 1 段');
    assert.ok(calls[1].includes('戌'), '次批应含 A 的尾段');
    assert.ok(calls[1].includes(textB), '次批应含 B 的整段');
    assert.strictEqual(bodyA.textContent, WORDS25.slice(0, 21).map((w) => 'EN:' + w).join(' '), 'A 的 21 段应全译出');
    assert.strictEqual(bodyB.textContent, 'EN:' + textB, 'B 应译出');
    ok(true, '尾块与其它 job 拼一批');
  }
  // 8. 块内一段失败：该段留原文，不拖垮整段。
  {
    const longMixed = WORDS25.join(' ');
    const { calls, bodyEl } = await runMessage(longMixed, seqStub('亥'));
    assert.strictEqual(calls.length, 2, '仍应分 2 批');
    assert.ok(bodyEl.textContent.includes('亥'), '失败的段应留原文');
    assert.strictEqual((bodyEl.textContent.match(/T\d+/g) || []).length, 24, '其余 24 段应译出');
    assert.strictEqual(countCjk(bodyEl.textContent), 1, '只应残留失败的那一段中文');
    ok(true, '块内一段失败留原文、不拖垮整段');
  }
  console.log('translate-long-fallback: ' + passed + ' passed');
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });
