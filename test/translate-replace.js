'use strict';
/* 翻译替换式（v0.3.42）：正文直接显示译文、原文收进切换按钮；
 * 代码块/链接/@账号名受保护不翻译；失败回退原文保留重试。
 * 只读，不登录、不发消息。 */
const assert = require('node:assert');
const tr = require('../renderer/translate.js');

globalThis.localStorage = {
  _s: { chimera_lang: 'en' },
  getItem(k) { return this._s[k] === undefined ? null : this._s[k]; },
  setItem(k, v) { this._s[k] = String(v); },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

const RAW = '@xilan 请看这段代码 https://example.com/a?b=1\n```js\nconst 重点 = 1;\n```\n改动汇报已经上线，请确认。';

function fakeBox(html, bodyEl) {
  const id = /data-trid="([^"]+)"/.exec(html)[1];
  return {
    _html: html, _attrs: { 'data-trid': id }, _removed: false,
    previousElementSibling: bodyEl, dataset: {},
    set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
    getAttribute(k) { return this._attrs[k] || null; },
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector() { return null; },
    remove() { this._removed = true; },
  };
}
function fakeBody(raw) {
  return {
    _text: raw, _html: raw, dataset: {},
    classList: { contains: (c) => c === 'msg-body' },
    get textContent() { return this._text; },
    set textContent(v) { this._text = v; this._html = v; },
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = v; this._text = v.replace(/<[^>]+>/g, ''); },
  };
}

(async () => {
  // 受保护段纯逻辑
  const segs = tr.splitProtectedSegments(RAW, 'en');
  const sent = segs.filter((s) => s.translate).map((s) => s.text).join('|');
  ok(!sent.includes('const'), '代码块不送译');
  ok(!sent.includes('example.com'), '链接不送译');
  ok(!sent.includes('@xilan'), '@账号名不送译');
  ok(segs.some((s) => s.protected && s.text.includes('```')), '代码块成受保护段');

  // 替换式渲染：英文界面，中文正文换显译文，代码/链接/@名逐字保留
  tr._resetForTest();
  const sentItems = [];
  tr.setBatchFn(async (items) => {
    sentItems.push(...items.map((i) => i.text));
    return items.map((it) => ({ translated: '[EN]' + it.text, same: false }));
  });
  const bodyEl = fakeBody(RAW);
  const html = tr.placeholder(RAW);
  ok(html.includes('data-trid='), '含代码消息建翻译框');
  const box = fakeBox(html, bodyEl);
  tr.observeTranslations({ querySelectorAll: () => [box] });
  tr.flushNow();
  await sleep(50);
  ok(box.dataset.trSwap === '1', '带代码正文也走替换式');
  ok(bodyEl.textContent.includes('[EN]'), '正文直接显示译文');
  ok(bodyEl.textContent.includes('const 重点 = 1;'), '代码块逐字保留');
  ok(bodyEl.textContent.includes('https://example.com/a?b=1'), '链接逐字保留');
  ok(bodyEl.textContent.includes('@xilan'), '@账号名逐字保留');
  ok(!sentItems.join('|').includes('const'), '送译内容无代码');
  const origAttr = /data-tr-orig="([^"]*)"/.exec(box.innerHTML)[1];
  ok(decodeURIComponent(origAttr) === RAW, '原文收进切换按钮');

  // 失败回退：原文不动，留重试按钮
  tr._resetForTest();
  tr.setBatchFn(async () => { throw new Error('HTTP 500'); });
  const body2 = fakeBody('这条消息翻译会失败，请保留原文。');
  const html2 = tr.placeholder('这条消息翻译会失败，请保留原文。');
  const box2 = fakeBox(html2, body2);
  tr.observeTranslations({ querySelectorAll: () => [box2] });
  tr.flushNow();
  await sleep(50);
  ok(body2.textContent === '这条消息翻译会失败，请保留原文。', '翻译失败回退原文');
  ok(box2.innerHTML.includes('data-tr-retry='), '失败留重试按钮');

  // 同语言状态提示保留（v0.3.39 兼容）：英文界面 + 英文消息
  const statusHtml = tr.placeholder('This message is already in English.', { status: true });
  ok(statusHtml.includes('no translation needed'), '已是目标语言提示保留');

  console.log('translate-replace: ' + passed + ' passed');
})().catch((e) => { console.error(e); process.exit(1); });
