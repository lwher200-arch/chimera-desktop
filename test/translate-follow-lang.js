'use strict';
/* 群聊+帖子翻译跟随客户端语言（2026-12-25 深查修复）：
 * 短异语言消息/标题建框、名字失败明示不卡死、在途切语言按新目标重译、
 * 部分段失败明示不缓存、其他文字系统不静默拦截、renderer 本地重渲染接线。
 * 只读，不登录。 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const tr = require('../renderer/translate.js');
let saved = 'zh';
globalThis.localStorage = {
  getItem() { return saved; },
  setItem(k, v) { saved = String(v); },
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
function boxFrom(html) {
  const id = /data-trid="([^"]+)"/.exec(html)[1];
  return {
    _html: html, _attrs: { 'data-trid': id }, dataset: {}, previousElementSibling: null, removed: false,
    set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html; },
    getAttribute(k) { return this._attrs[k] || null; },
    removeAttribute(k) { delete this._attrs[k]; },
    querySelector() { return null; }, remove() { this.removed = true; },
  };
}
function nameEl(name) {
  const classes = new Set();
  return {
    _text: name, _attrs: { 'data-tr-name': name }, dataset: {}, title: '',
    classList: { add(c) { classes.add(c); }, remove(c) { classes.delete(c); }, contains(c) { return classes.has(c); } },
    get textContent() { return this._text; }, set textContent(v) { this._text = v; },
    getAttribute(k) { return this._attrs[k] || null; },
  };
}

(async () => {
  tr._resetForTest(); tr.setViewerLang('zh');
  for (const s of ['Hello!', 'Announcement', 'Bug fix', 'See you soon']) {
    ok(tr.placeholder(s, { status: true }).includes('data-trid='), `短英文「${s}」中文界面应建翻译框`);
  }
  tr.setViewerLang('ja');
  ok(tr.placeholder('Bug fix', { status: true }).includes('data-trid='), '短英文日文界面应建翻译框');
  tr.setViewerLang('zh');
  assert.strictEqual(tr.placeholder('deriv_widening sequencer:8547'), '');
  ok(true, '纯技术标识仍不建框');
  assert.strictEqual(tr.placeholder('今晚那两条分叉告警是 het geth 取块超时'), '');
  ok(true, '中文句夹短标识仍不建框（混合保护不放松）');
  tr._resetForTest(); tr.setViewerLang('zh');
  let calls = 0;
  tr.setBatchFn(async (items, target) => { calls++; assert.strictEqual(target, 'zh'); return items.map((i) => ({ translated: '译:' + i.text })); });
  const title = nameEl('Announcement');
  tr.observeNameTranslations({ querySelectorAll: () => [title] });
  tr.flushNow(); await sleep(30);
  ok(calls === 1 && title.textContent === '译:Announcement', '短英文帖子标题名字队列应译到中文');

  tr._resetForTest(); tr.setViewerLang('zh');
  ok(tr.detectLang('Привет всем') === 'ru', '西里尔应检出 ru');
  ok(tr.placeholder('Привет всем', { status: true }).includes('data-trid='), '俄文群聊中文界面应建框');

  tr._resetForTest(); tr.setViewerLang('en');
  tr.setBatchFn(async () => { const e = new Error('HTTP_401: login required'); e.status = 401; throw e; });
  const g = nameEl('茶馆群聊');
  tr.observeNameTranslations({ querySelectorAll: () => [g] });
  tr.flushNow(); await sleep(30);
  ok(g.textContent === '茶馆群聊' && g.dataset.trFailed === 'en' && !g.dataset.trJobId, '名字失败保留原文、打失败标记、清 job 不卡死');
  ok(g.title.includes('Translation failed') && g.classList.contains('tr-failed'), '名字失败有 tooltip + 样式明示');
  let retryCalls = 0;
  tr.setBatchFn(async (items, target) => { retryCalls++; return items.map((i) => ({ translated: target + ':' + i.text })); });
  tr.observeNameTranslations({ querySelectorAll: () => [g] });
  tr.flushNow(); await sleep(30);
  ok(retryCalls === 0, '同目标失败标记在时不重复刷接口');
  tr.setViewerLang('ja');
  tr.observeNameTranslations({ querySelectorAll: () => [g] });
  tr.flushNow(); await sleep(30);
  ok(retryCalls === 1 && g.textContent === 'ja:茶馆群聊' && !g.dataset.trFailed, '切语言后名字重试并译到新语言、清失败标记');

  for (const kind of ['name', 'box']) {
    tr._resetForTest(); tr.setViewerLang('en');
    const targets = []; const resolvers = [];
    tr.setBatchFn((items, target) => {
      targets.push(target);
      return new Promise((res) => resolvers.push(() => res(items.map((i) => ({ translated: target + ':' + i.text })))));
    });
    const el = kind === 'name' ? nameEl('技术探讨') : boxFrom(tr.placeholder('你好世界这是一条群聊消息'));
    if (kind === 'name') tr.observeNameTranslations({ querySelectorAll: () => [el] });
    else tr.observeTranslations({ querySelectorAll: () => [el] });
    tr.flushNow(); await sleep(10);
    tr.setViewerLang('ja');
    if (kind === 'name') tr.observeNameTranslations({ querySelectorAll: () => [el] });
    resolvers.shift()(); await sleep(30);
    ok(targets.join(',') === 'en,ja', `${kind} 在途切语言应按 ja 重发（实际 ${targets.join(',')}）`);
    resolvers.shift()(); await sleep(30);
    const shown = kind === 'name' ? el.textContent : el.innerHTML;
    ok(shown.includes('ja:') && !shown.includes('en:'), `${kind} 最终只显示新语言译文`);
    if (kind === 'box') ok(el.innerHTML.includes('data-tr-orig='), '框译文保留看原文入口');
  }

  tr._resetForTest(); tr.setViewerLang('en');
  let pcalls = 0;
  tr.setBatchFn(async (items) => { pcalls++; return items.map((i, idx) => (idx === 0 ? { translated: 'Hello world' } : { error: 'upstream_failed' })); });
  const pb = boxFrom(tr.placeholder('你好世界 这是第二段中文内容'));
  tr.observeTranslations({ querySelectorAll: () => [pb] });
  tr.flushNow(); await sleep(30);
  ok(pb.innerHTML.includes('Hello world') && pb.innerHTML.includes('Translation failed') && pb.innerHTML.includes('data-tr-retry='), '部分失败显示已译部分 + 失败明示 + 重试按钮');
  ok(tr._cacheSize() === 0, '部分失败不缓存残译');
  const pb2 = boxFrom(tr.placeholder('你好世界 这是第二段中文内容'));
  tr.observeTranslations({ querySelectorAll: () => [pb2] });
  tr.flushNow(); await sleep(30);
  ok(pcalls === 2, '部分失败后同文本再译仍调接口（未被残译缓存挡住）');

  const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const setUi = src.slice(src.indexOf('async function setUiLang'), src.indexOf('async function syncLangFromAccount'));
  ok(setUi.includes('renderMessages(state.openMessages)'), '切语言群聊本地重渲染重译');
  ok(setUi.includes('renderFeedPosts()'), '切语言帖子本地重渲染重译');
  ok(!setUi.includes('await loadMessages()') && !setUi.includes('await loadPosts()'), '切语言不依赖网络重拉（auth/断网不整屏丢）');
  ok(src.includes('<span data-tr-name="${esc(quote.excerpt)}">'), '引用摘录挂名字翻译');
  ok((src.match(/data-tr-name="\$\{esc\(p\.title/g) || []).length >= 3, '帖子标题（含收藏两处）挂名字翻译');
  ok(src.includes('observeNameTranslations(node)') && src.includes('observeNameTranslations(el)'), '动态/分页新消息观察名字翻译');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
  ok(css.includes('.tr-failed'), '失败标记样式在位');

  console.log(JSON.stringify({ ok: true, passed }));
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });
