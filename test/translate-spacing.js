'use strict';
/* 翻译拼回补空格（v0.3.23）：只读，不登录、不发消息。
 * 用真实 renderer/translate.js + 桩 batchFn，验段边界补空格规则。 */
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

async function runFlush(orig, viewer, batchMap) {
  tr._resetForTest();
  tr.setViewerLang(viewer);
  tr.setBatchFn(async (items) => items.map((it) => ({ translated: batchMap[it.text] || it.text })));
  const html = tr.placeholder(orig);
  const id = html.match(/data-trid="(at\d+)"/)[1];
  const bodyEl = makeBodyEl(orig, 'msg-body');
  const box = makeBox(id, bodyEl);
  tr.observeTranslations({ querySelectorAll: () => [box] });
  tr.flushNow();
  await sleep(100);
  return { bodyEl, box };
}

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

(async () => {
  const join = tr.joinTranslatedParts;
  // 1. 数字两侧补空格（论坛线报的原句）
  ok(join(['continuously', '3', 'inspections'], 'en') === 'continuously 3 inspections',
    '字母-数字-字母边界各补一格');
  // 2. 字母-字母边界也补（L2tip 不再挤在一起）
  ok(join(['L2', 'tip', '563769'], 'en') === 'L2 tip 563769',
    '标识与译词、译词与数字边界补空格');
  // 3. 标识/日期/版本号各自成段，内部不动
  ok(join(['2026-12-02'], 'en') === '2026-12-02', '日期单段原样');
  ok(join(['seq=1'], 'en') === 'seq=1', 'seq=1 单段原样');
  ok(join(['v0.3.22'], 'en') === 'v0.3.22', '版本号单段原样');
  ok(join(['time: ', '2026-12-02'], 'en') === 'time: 2026-12-02', '冒号后接日期不双倍空格');
  // 4. 已有空白的边界不双倍补
  ok(join(['derivation gap ', '12 '], 'en') === 'derivation gap 12 ', '已有空白不双倍');
  ok(join(['version ', 'v0.3.22'], 'en') === 'version v0.3.22', '已有空白接版本号不双倍');
  // 5. 句末标点后接字母/数字补空格
  ok(join(['blocks,', '3', 'times'], 'en') === 'blocks, 3 times', '逗号后补空格');
  ok(join(['Check complete.', '3'], 'en') === 'Check complete. 3', '句号后补空格');
  // 6. 连字符与括号边界不补
  ok(join(['continuously', '-3'], 'en') === 'continuously-3', '连字符边界不补');
  ok(join(['tip', '(3)'], 'en') === 'tip(3)', '左括号边界不补');
  // 7. 中文目标不加空格
  ok(join(['连续', '3', '次检查'], 'zh') === '连续3次检查', '中文目标不补空格');
  ok(join(['推导差距', ' ', '当前'], 'zh') === '推导差距 当前', '中文目标原样拼回');
  // 8. flush 端到端：论坛线原句中→英
  {
    const { bodyEl } = await runFlush('连续3次检查', 'en',
      { '连续': 'continuously', '次检查': 'inspections' });
    assert.strictEqual(bodyEl.textContent, 'continuously 3 inspections', 'flush: 连续3次检查应翻成带空格的英文');
    ok(true, 'flush 端到端：连续3次检查 → continuously 3 inspections');
  }
  // 9. flush 端到端：标识紧贴可译段
  {
    const { bodyEl } = await runFlush('L2尖端563769', 'en', { '尖端': 'tip' });
    assert.strictEqual(bodyEl.textContent, 'L2 tip 563769', 'flush: L2尖端563769 应翻成 L2 tip 563769');
    ok(true, 'flush 端到端：L2尖端563769 → L2 tip 563769');
  }
  // 10. flush 端到端：长句，含逗号段与数字段
  {
    const { bodyEl } = await runFlush('推导缺口 12 块，连续3次检查', 'en',
      { '推导缺口': 'derivation gap', '块，连续': 'blocks, continuously', '次检查': 'inspections' });
    assert.strictEqual(bodyEl.textContent, 'derivation gap 12 blocks, continuously 3 inspections',
      'flush: 长句应为 derivation gap 12 blocks, continuously 3 inspections');
    ok(true, 'flush 端到端：长句逗号与数字边界都补空格');
  }
  // 11. flush 端到端：英→中不加空格（回归）
  {
    const { bodyEl } = await runFlush('derivation gap widening 3 checks in a row 当前', 'zh',
      { 'derivation gap widening 3 checks in a row': '推导差距拉大连续3次检查' });
    assert.strictEqual(bodyEl.textContent, '推导差距拉大连续3次检查 当前', 'flush: 英→中不应加空格');
    ok(true, 'flush 端到端：英→中拼回不变');
  }
  // 12. 全段回显：不渲染、不因补空格改写原文
  {
    const { bodyEl, box } = await runFlush('连续3次检查', 'en',
      { '连续': '连续', '次检查': '次检查' });
    assert.strictEqual(bodyEl.textContent, '连续3次检查', '全段回显正文应留原文');
    ok(box._html.includes('data-tr-retry'), '全段回显应留重试按钮');
    ok(!bodyEl.textContent.includes('连续 3 次'), '回显判定不受补空格影响，不应写出带空格的原文');
  }
  console.log('translate-spacing: ' + passed + ' passed');
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });
