'use strict';
/* 最小 DOM 桩 + vm 加载真实 renderer.js，验私聊 @ 按钮修复。
 * 只读：不登录、不发消息、不写线上状态。 */
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert');

const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

function makeClassList() {
  const s = new Set();
  return {
    add: (c) => { s.add(c); },
    remove: (c) => { s.delete(c); },
    toggle: (c, f) => { if (f === undefined) { if (s.has(c)) s.delete(c); else s.add(c); } else if (f) s.add(c); else s.delete(c); },
    contains: (c) => s.has(c),
    _set: s,
  };
}
const els = {};
function makeEl(id) {
  const el = {
    id, value: '', textContent: '', innerHTML: '',
    style: {}, dataset: {}, disabled: false, checked: false,
    selectionStart: 0, selectionEnd: 0,
    classList: makeClassList(),
    addEventListener() {}, removeEventListener() {},
    appendChild() {}, focus() {}, blur() {}, click() {},
    setAttribute() {}, getAttribute() { return null; }, removeAttribute() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
    getBoundingClientRect() { return { top: 0, left: 0, width: 0, height: 0 }; },
    parentNode: null, scrollTop: 0, scrollHeight: 0, clientHeight: 0,
  };
  return el;
}
function getEl(id) {
  if (!els[id]) els[id] = makeEl(id);
  return els[id];
}
const store = new Map();
const localStorageStub = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};
const apiStub = new Proxy({}, {
  get: () => (async () => ({ messages: [], has_more: false, groups: [], ok: true })),
});
const sandbox = {
  console, process,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Promise, URL, URLSearchParams, JSON, Math, Date, RegExp,
  fetch: async () => ({ ok: true, json: async () => ({}), text: async () => '' }),
  alert: () => {}, confirm: () => false,
  requestAnimationFrame: (cb) => setTimeout(cb, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  localStorage: localStorageStub,
  sessionStorage: localStorageStub,
  navigator: { language: 'zh-CN', userAgent: 'node-test' },
  location: { href: 'https://forum.coldhao.win/', search: '', pathname: '/' },
  Event: class Event { constructor(type, opts) { this.type = type; this.bubbles = !!(opts && opts.bubbles); } },
  CustomEvent: class CustomEvent { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } },
  IntersectionObserver: class { constructor() {} observe() {} unobserve() {} disconnect() {} },
  ResizeObserver: class { constructor() {} observe() {} unobserve() {} disconnect() {} },
  MutationObserver: class { constructor() {} observe() {} disconnect() {} },
  Blob: class {}, FileReader: class { constructor() {} },
  document: {
    getElementById: (id) => getEl(id),
    querySelectorAll: (sel) => {
      if (sel === '.mention-picker') return Object.values(els).filter((e) => e.id.endsWith('MentionPicker'));
      return [];
    },
    querySelector: () => null,
    createElement: (tag) => makeEl('created-' + tag),
    addEventListener() {}, removeEventListener() {},
    documentElement: makeEl('documentElement'),
    body: makeEl('body'),
    activeElement: null,
    title: '',
  },
};
sandbox.window = sandbox;
sandbox.window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
sandbox.window.addEventListener = () => {};
sandbox.window.removeEventListener = () => {};
const fnProxy = () => new Proxy({}, { get: () => (() => {}) });
sandbox.window.chimera = new Proxy({
  api: apiStub,
  session: { get: async () => null, login: async () => null, logout: async () => {} },
  app: fnProxy(),
}, {
  get: (t, p) => (p in t ? t[p] : (() => {})),
});
sandbox.globalThis = sandbox;
vm.createContext(sandbox);

vm.runInContext(src, sandbox, { filename: 'renderer.js' });

sandbox.assert = assert;
vm.runInContext(`(async () => {
  const eq = (a, b, msg) => assert.strictEqual(a, b, msg);
  // 1. 打开群聊：＠ 按钮应显示
  await openConv('group', 'g-test');
  eq(state.open.kind, 'group');
  eq(document.getElementById('chatMentionBtn').style.display, '', '群聊时 ＠ 按钮应显示');
  console.log('ok - 群聊打开后 ＠ 按钮显示');

  // 2. 群聊里聊天选择器能打开
  openMentionPicker('chatMentionPicker', 'chatInput', '', false);
  eq(document.getElementById('chatMentionPicker').classList.contains('open'), true, '群聊时聊天选择器应打开');
  console.log('ok - 群聊里打 @ / 点 ＠ 能打开选择器');

  // 3. 切到私聊：＠ 按钮应隐藏，选择器应关掉
  await openConv('dm', 'Kelly');
  eq(state.open.kind, 'dm');
  eq(document.getElementById('chatMentionBtn').style.display, 'none', '私聊时 ＠ 按钮应隐藏');
  eq(document.getElementById('chatMentionPicker').classList.contains('open'), false, '切到私聊时选择器应关掉');
  console.log('ok - 私聊打开后 ＠ 按钮隐藏、选择器关闭');

  // 4. 私聊里打 @ 不应打开聊天选择器
  openMentionPicker('chatMentionPicker', 'chatInput', '', true);
  eq(document.getElementById('chatMentionPicker').classList.contains('open'), false, '私聊里打 @ 不应打开选择器');
  console.log('ok - 私聊里打 @ 不打开选择器');

  // 5. 私聊里发帖/回复选择器不受影响（仍能打开）
  openMentionPicker('postMentionPicker', 'feedPostBody', '', false);
  eq(document.getElementById('postMentionPicker').classList.contains('open'), true, '发帖选择器在私聊会话中应照常打开');
  console.log('ok - 发帖 ＠ 选择器不受私聊限制');

  // 6. 切回群聊：按钮恢复显示
  await openConv('group', 'g-test');
  eq(document.getElementById('chatMentionBtn').style.display, '', '切回群聊后 ＠ 按钮应恢复显示');
  console.log('ok - 切回群聊后 ＠ 按钮恢复显示');

  console.log('ALL PASS');
  process.exit(0);
})().catch((e) => { console.error('FAIL:', e); process.exit(1); });`, sandbox, { filename: 'test-dm-mention-run.js' });
