'use strict';
/* 显示原文还原正文原样（v0.3.35，2026-12-15 Kelly 复测）：
 * 多行混合消息译文换显正文后，点“显示原文”必须还原含换行的原文，
 * 不能只剩 proseOf 压平空白后的散文。只读，不登录、不发消息。 */
const assert = require('node:assert');
const tr = require('../renderer/translate.js');

globalThis.localStorage = {
  _s: { chimera_lang: 'zh' },
  getItem(k) { return this._s[k] === undefined ? null : this._s[k]; },
  setItem(k, v) { this._s[k] = String(v); },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RAW = '[分叉告警] deriv_widening\n时间 2026-12-02 04:25:17（lenghao）\nderivation gap widening 3 checks in a row\n当前：L2 尖端 563769，active sequencer：sequencer:8547。\n详情见 fork-watch.log（lenghao /home/lenghao/eterna-chain-local/logs/）。';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

(async () => {
  tr._resetForTest();
  tr.setBatchFn(async (items) => items.map((it) => {
    if (it.text.startsWith('derivation gap')) return { translated: '推导差距拉大连续3次检查', same: false };
    if (it.text.startsWith('active sequencer')) return { translated: '主动定序器', same: false };
    return { translated: it.text, same: true };
  }));

  const bodyEl = {
    _text: RAW,
    _html: RAW,
    classList: { contains: (c) => c === 'msg-body' },
    dataset: {},
    get textContent() { return this._text; },
    set textContent(v) { this._text = v; this._html = v; },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; this._text = v.replace(/<[^>]+>/g, ''); },
  };
  const html = tr.placeholder(RAW);
  ok(html.includes('data-trid='), '混合消息建翻译框');
  const id = /data-trid="([^"]+)"/.exec(html)[1];
  const box = {
    _html: html, _attrs: { 'data-trid': id }, _removed: false,
    previousElementSibling: bodyEl,
    dataset: {},
    set innerHTML(v) { this._html = v; },
    get innerHTML() { return this._html; },
    getAttribute(k) { return this._attrs[k] || null; },
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector() { return null; },
    remove() { this._removed = true; },
  };
  tr.observeTranslations({ querySelectorAll: () => [box] });
  tr.flushNow();
  await sleep(50);

  ok(bodyEl.textContent.includes('推导差距拉大'), '译文已换显正文');
  ok(box.dataset.trSwap === '1', '走正文换显路径');
  const origAttr = /data-tr-orig="([^"]*)"/.exec(box.innerHTML)[1];
  const textAttr = /data-tr-text="([^"]*)"/.exec(box.innerHTML)[1];
  const origHtmlAttr = (/data-tr-orig-html="([^"]*)"/.exec(box.innerHTML) || [])[1] || null;
  ok(decodeURIComponent(origAttr) === RAW, 'data-tr-orig 存的是含换行的正文原文');

  const btn = {
    dataset: {},
    textContent: '显示原文',
    getAttribute(k) { return k === 'data-tr-orig' ? origAttr : (k === 'data-tr-text' ? textAttr : (k === 'data-tr-orig-html' ? origHtmlAttr : null)); },
    closest(sel) { return sel === '.tr-toggle' ? btn : (sel === '.trbox' ? box : null); },
  };
  tr._handleClick({ target: btn });
  ok(bodyEl.textContent === RAW, '点显示原文逐字还原多行原文');
  ok(btn.textContent === '显示翻译', '按钮切到显示翻译');
  tr._handleClick({ target: btn });
  ok(bodyEl.textContent.includes('推导差距拉大'), '点显示翻译回到译文');
  ok(btn.textContent === '显示原文', '按钮切回显示原文');

  console.log('translate-original-restore: ' + passed + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
