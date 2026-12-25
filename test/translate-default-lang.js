'use strict';
/* 翻译跟随默认语言（2026-12-25）：未手动切换时 viewerLang 跟系统语言，
 * 手动/账号同步写入 chimera_lang 后以保存值为准。只读，不登录。 */
const assert = require('node:assert');
const tr = require('../renderer/translate.js');
let saved = null;
globalThis.localStorage = {
  getItem() { return saved; },
  setItem(k, v) { saved = String(v); },
};
function setNav(lang) {
  Object.defineProperty(globalThis, 'navigator', { value: { language: lang }, configurable: true });
}
let n = 0;
saved = null; setNav('ja-JP'); assert.strictEqual(tr.viewerLang(), 'ja'); n++;
saved = null; setNav('en-US'); assert.strictEqual(tr.viewerLang(), 'en'); n++;
saved = null; setNav('zh-CN'); assert.strictEqual(tr.viewerLang(), 'zh'); n++;
saved = 'en'; setNav('ja-JP'); assert.strictEqual(tr.viewerLang(), 'en'); n++;
tr.setViewerLang('ja'); setNav('en-US'); assert.strictEqual(tr.viewerLang(), 'ja'); n++;
console.log(JSON.stringify({ ok: true, passed: n }));
