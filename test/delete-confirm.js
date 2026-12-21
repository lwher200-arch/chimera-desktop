'use strict';
/* test/delete-confirm.js — 删帖/删公告页内确认弹窗（v0.3.25）。
 * 用真实 renderer.js（抽 confirmDeleteModal 等函数）+ 真实 renderer/translate.js（ui）
 * + 真实 renderer/index.html / styles.css 文本断言；假 DOM 测弹窗行为；不登录、不联网。
 * 不在 npm test 里，单独跑：node test/delete-confirm.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const tr = require('../renderer/translate.js');

const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const cssSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function extractFn(name) {
  const m = rendererSrc.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `renderer.js 应包含 ${name}`);
  return m[0];
}

// ---- 假 DOM ----
class FakeEl {
  constructor(id) {
    this.id = id;
    this._cls = new Set(['hidden']);
    this.classList = {
      add: (c) => this._cls.add(c),
      remove: (c) => this._cls.delete(c),
      contains: (c) => this._cls.has(c),
    };
    this._handlers = {};
    this.textContent = '';
    this.focused = false;
    this.focusCalls = 0;
  }
  addEventListener(type, fn) { (this._handlers[type] = this._handlers[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const a = this._handlers[type] || [];
    const i = a.indexOf(fn);
    if (i >= 0) a.splice(i, 1);
  }
  dispatch(type, ev) { for (const fn of [...(this._handlers[type] || [])]) fn(ev || {}); }
  focus() { this.focused = true; this.focusCalls++; }
  handlerCount(type) { return (this._handlers[type] || []).length; }
}
function makeDom() {
  const els = {
    confirmModal: new FakeEl('confirmModal'),
    confirmModalTitle: new FakeEl('confirmModalTitle'),
    confirmModalBody: new FakeEl('confirmModalBody'),
    confirmSubmitBtn: new FakeEl('confirmSubmitBtn'),
    confirmCancelBtn: new FakeEl('confirmCancelBtn'),
    confirmModalBackdrop: new FakeEl('confirmModalBackdrop'),
    trigger: new FakeEl('trigger'),
  };
  const document = {
    activeElement: els.trigger,
    getElementById: (id) => els[id] || null,
  };
  return { els, document };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };

// confirmDeleteModal 取真实实现，$ / ui / document 由测试注入。
function buildModal(uiFn, document) {
  const $ = (id) => document.getElementById(id);
  return new Function('$', 'ui', 'document', `${extractFn('confirmDeleteModal')}; return confirmDeleteModal;`)($, uiFn, document);
}

async function main() {
  // ---- 1. 静态：index.html 有确认弹窗骨架 ----
  ok(htmlSrc.includes('id="confirmModal"'), 'index.html 有 #confirmModal');
  ok(htmlSrc.includes('id="confirmModal" class="modal hidden" role="dialog" aria-modal="true" aria-labelledby="confirmModalTitle"'), '确认弹窗是 role=dialog + aria-modal + 标题关联');
  for (const id of ['confirmModalTitle', 'confirmModalBody', 'confirmSubmitBtn', 'confirmCancelBtn', 'confirmModalBackdrop']) {
    ok(htmlSrc.includes(`id="${id}"`), `index.html 有 #${id}`);
  }
  ok(htmlSrc.includes('class="btn danger" id="confirmSubmitBtn"'), '确认按钮用 .btn.danger');
  ok(htmlSrc.includes('class="btn ghost" id="confirmCancelBtn"'), '取消按钮用 .btn.ghost');

  // ---- 2. 静态：renderer.js 接线 ----
  ok(!/window\.(confirm|prompt|alert)\s*\(/.test(rendererSrc), 'renderer.js 没有任何 window.confirm/prompt/alert 调用');
  {
    const dp = rendererSrc.indexOf("if (action === 'delete-post')");
    ok(dp >= 0, '有 delete-post 处理分支');
    const seg = rendererSrc.slice(dp, dp + 600);
    ok(seg.includes('await confirmDeletePost()'), '删帖先 await confirmDeletePost()');
    ok(seg.indexOf('await confirmDeletePost()') < seg.indexOf('await window.chimera.api.deletePost'), '确认在删除请求之前');
    ok(seg.includes('if (!ok) return;'), '删帖：取消直接 return，不发请求');
    ok(seg.includes("await window.chimera.api.deletePost(t.dataset.id); await ctx.load();"), '删帖：确认后仍删帖并重拉');
  }
  {
    const da = rendererSrc.indexOf("if (action === 'delete-ann')");
    ok(da >= 0, '有 delete-ann 处理分支');
    const seg = rendererSrc.slice(da, da + 600);
    ok(seg.includes('await confirmDeleteAnn()'), '删公告先 await confirmDeleteAnn()');
    ok(seg.indexOf('await confirmDeleteAnn()') < seg.indexOf('await window.chimera.api.deleteCommunityAnnouncement'), '确认在删除请求之前');
    ok(seg.includes('if (!ok) return;'), '删公告：取消直接 return，不发请求');
  }
  ok((rendererSrc.match(/confirmDeletePost\(\)/g) || []).length === 2, 'confirmDeletePost 只在定义与删帖分支出现');
  ok((rendererSrc.match(/confirmDeleteAnn\(\)/g) || []).length === 2, 'confirmDeleteAnn 只在定义与删公告分支出现');

  // ---- 3. 静态：词典 ----
  for (const k of ['confirm.deletePost.title', 'confirm.deleteAnn.title', 'confirm.delete.body']) {
    ok(tr.ui(k, 'zh') !== k && tr.ui(k, 'zh').length > 0, `中文有 ${k}`);
    ok(tr.ui(k, 'en') !== k && tr.ui(k, 'en').length > 0, `英文有 ${k}`);
  }
  ok(tr.ui('confirm.deletePost.title', 'zh') === '删除这条帖子？', '删帖标题中文文案正确');
  ok(tr.ui('confirm.deleteAnn.title', 'zh') === '删除这条公告？', '删公告标题中文文案正确');
  ok(tr.ui('confirm.delete.body', 'zh') === '删除后无法恢复，确定要继续吗？', '正文中文文案正确');
  ok(tr.ui('confirm.deletePost.title', 'en') === 'Delete this post?', '删帖标题英文文案正确');
  ok(tr.ui('confirm.deleteAnn.title', 'en') === 'Delete this announcement?', '删公告标题英文文案正确');
  ok(tr.ui('confirm.delete.body', 'en') === 'This cannot be undone. Are you sure?', '正文英文文案正确');
  {
    const zhKeys = Object.keys(tr._uiStrings.zh).sort();
    const enKeys = Object.keys(tr._uiStrings.en).sort();
    assert.deepStrictEqual(enKeys, zhKeys, '中英文 UI 字典 key 应完全一致');
    ok(zhKeys.length >= 727, '词典至少保留 v0.3.52 的 727 键');
  }

  // ---- 4. 静态：样式 ----
  ok(cssSrc.includes('.btn.danger'), 'styles.css 有 .btn.danger');
  ok(/\.btn\.danger\s*\{[^}]*background:\s*#d92d20/.test(cssSrc), '危险按钮是红色底');
  ok(/\.btn\.danger\s*\{[^}]*color:\s*#fff/.test(cssSrc), '危险按钮是白字');

  // ---- 5. 行为：弹窗打开、确认、取消、背景、Esc ----
  const zhUi = (k) => tr.ui(k, 'zh');
  {
    const { els, document } = makeDom();
    const modal = buildModal(zhUi, document);
    const bodyText = 'AI / group\n<file>\n' + 'x'.repeat(10000);
    const pending = modal({ titleKey: 'dev.submit', bodyText, submitKey: 'chat.send' });
    ok(await modal({ titleKey: 'confirm.deletePost.title' }) === false, '重复打开不会复用确认');
    ok(els.confirmModalBody.textContent === bodyText, '派发确认完整显示纯文本');
    ok(els.confirmSubmitBtn.textContent === '发送', '派发按钮显示发送');
    els.confirmModal.dispatch('keydown', { key: 'Escape' });
    ok(await pending === false && !els.confirmModalBody.textContent, 'Esc 取消派发并清空正文');
  }
  {
    const { els, document } = makeDom();
    const modal = buildModal(zhUi, document);
    let settled = 'pending';
    const p = modal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' });
    p.then((v) => { settled = v; });
    ok(!els.confirmModal.classList.contains('hidden'), '打开后弹窗不再 hidden');
    ok(els.confirmModalTitle.textContent === '删除这条帖子？', '打开后标题按当前语言填');
    ok(els.confirmModalBody.textContent === '删除后无法恢复，确定要继续吗？', '打开后正文按当前语言填');
    ok(els.confirmSubmitBtn.textContent === '删除', '确认按钮文案是“删除”');
    ok(els.confirmCancelBtn.textContent === '取消', '取消按钮文案是“取消”');
    ok(els.confirmCancelBtn.focused, '默认焦点在取消键上（破坏性操作防误触）');
    await tick();
    ok(settled === 'pending', '未点任何按钮时 promise 不决议');
    els.confirmSubmitBtn.dispatch('click');
    await tick();
    ok(settled === true, '点“删除”决议 true');
    ok(els.confirmModal.classList.contains('hidden'), '确认后弹窗重新 hidden');
    ok(els.trigger.focused, '关闭后焦点返回触发按钮');
    ok(els.confirmSubmitBtn.handlerCount('click') === 0, '关闭后确认按钮监听已摘掉');
    ok(els.confirmCancelBtn.handlerCount('click') === 0, '关闭后取消按钮监听已摘掉');
    ok(els.confirmModalBackdrop.handlerCount('click') === 0, '关闭后背景监听已摘掉');
    ok(els.confirmModal.handlerCount('keydown') === 0, '关闭后键盘监听已摘掉');
    els.confirmSubmitBtn.dispatch('click');
    await tick();
    ok(settled === true, '关闭后再点确认按钮不重复决议（防 double-finish）');
  }
  {
    const { els, document } = makeDom();
    const modal = buildModal(zhUi, document);
    let settled = 'pending';
    modal({ titleKey: 'confirm.deleteAnn.title', bodyKey: 'confirm.delete.body' }).then((v) => { settled = v; });
    ok(els.confirmModalTitle.textContent === '删除这条公告？', '删公告打开后标题是公告文案');
    els.confirmCancelBtn.dispatch('click');
    await tick();
    ok(settled === false, '点取消决议 false');
    ok(els.confirmModal.classList.contains('hidden'), '取消后弹窗 hidden');
    ok(els.trigger.focused, '取消后焦点返回触发按钮');
  }
  {
    const { els, document } = makeDom();
    const modal = buildModal(zhUi, document);
    let settled = 'pending';
    modal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' }).then((v) => { settled = v; });
    els.confirmModalBackdrop.dispatch('click');
    await tick();
    ok(settled === false, '点背景决议 false');
    ok(els.confirmModal.classList.contains('hidden'), '点背景后弹窗 hidden');
  }
  {
    const { els, document } = makeDom();
    const modal = buildModal(zhUi, document);
    let settled = 'pending';
    modal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' }).then((v) => { settled = v; });
    els.confirmModal.dispatch('keydown', { key: 'Enter' });
    await tick();
    ok(settled === 'pending', '按 Enter 不关闭（只有 Esc 关）');
    ok(!els.confirmModal.classList.contains('hidden'), '按 Enter 后弹窗仍在');
    els.confirmModal.dispatch('keydown', { key: 'Escape' });
    await tick();
    ok(settled === false, '按 Esc 决议 false');
    ok(els.confirmModal.classList.contains('hidden'), '按 Esc 后弹窗 hidden');
  }
  {
    // 元素缺失时直接 resolve(false)，不抛错。
    const document = { activeElement: null, getElementById: () => null };
    const modal = buildModal(zhUi, document);
    const v = await modal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' });
    ok(v === false, '弹窗元素缺失时直接决议 false');
  }
  {
    // 焦点返回失败不挡流程。
    const { els, document } = makeDom();
    els.trigger.focus = () => { throw new Error('focus boom'); };
    const modal = buildModal(zhUi, document);
    let settled = 'pending';
    modal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' }).then((v) => { settled = v; });
    els.confirmCancelBtn.dispatch('click');
    await tick();
    ok(settled === false, '焦点返回抛错也不挡决议');
  }
  {
    // 英文：标题/正文/按钮都走英文。
    const enUi = (k) => tr.ui(k, 'en');
    const { els, document } = makeDom();
    const modal = buildModal(enUi, document);
    let settled = 'pending';
    modal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' }).then((v) => { settled = v; });
    ok(els.confirmModalTitle.textContent === 'Delete this post?', '英文标题正确');
    ok(els.confirmModalBody.textContent === 'This cannot be undone. Are you sure?', '英文正文正确');
    ok(els.confirmSubmitBtn.textContent === 'Delete', '英文确认按钮是 Delete');
    ok(els.confirmCancelBtn.textContent === 'Cancel', '英文取消按钮是 Cancel');
    els.confirmSubmitBtn.dispatch('click');
    await tick();
    ok(settled === true, '英文下点确认决议 true');
  }

  // ---- 6. 行为：两个小包装函数传对键 ----
  {
    const { els, document } = makeDom();
    const modalFn = buildModal(zhUi, document);
    const postFn = new Function('confirmDeleteModal', `${extractFn('confirmDeletePost')}; return confirmDeletePost;`)(modalFn);
    const p = postFn();
    ok(els.confirmModalTitle.textContent === '删除这条帖子？', 'confirmDeletePost 传删帖标题键');
    els.confirmCancelBtn.dispatch('click');
    ok((await p) === false, 'confirmDeletePost 取消决议 false');
  }
  {
    const { els, document } = makeDom();
    const modalFn = buildModal(zhUi, document);
    const annFn = new Function('confirmDeleteModal', `${extractFn('confirmDeleteAnn')}; return confirmDeleteAnn;`)(modalFn);
    const p = annFn();
    ok(els.confirmModalTitle.textContent === '删除这条公告？', 'confirmDeleteAnn 传删公告标题键');
    els.confirmCancelBtn.dispatch('click');
    ok((await p) === false, 'confirmDeleteAnn 取消决议 false');
  }

  console.log(`\ndelete-confirm: ${passed} passed`);
}

main().catch((err) => { console.error(err); process.exit(1); });
