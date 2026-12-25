'use strict';
/* test/perf-20261225.js — 桌面流畅度优化回归（2026-12-25）。
 * 纯逻辑 + 源码断言；不登录、不联网。
 * 单独跑：node test/perf-20261225.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
const src = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

// setHtmlIfChanged 行为（抽函数实测）
{
  const m = src.match(/function setHtmlIfChanged\(box, html\) \{[\s\S]*?\n\}/);
  ok(!!m, 'setHtmlIfChanged 存在');
  const fn = eval('(' + m[0].replace('function setHtmlIfChanged', 'function') + ')');
  let sets = 0;
  const box = { _html: '', firstChild: null,
    set innerHTML(v) { sets++; this._html = v; this.firstChild = v ? { v } : null; },
    get innerHTML() { return this._html; } };
  ok(fn(box, '<div>a</div>') === true && sets === 1, '首次写入重建');
  ok(fn(box, '<div>a</div>') === false && sets === 1, '同 html 跳过重建');
  ok(fn(box, '<div>b</div>') === true && sets === 2, 'html 变化重建');
  box.innerHTML = '<div>别处直写</div>'; // firstChild 变了
  ok(fn(box, '<div>b</div>') === true, '别处直写后缓存不误判、重新写入');
  ok(fn(null, 'x') === false, 'box 缺失回 false 不抛');
}
// 列表走缓存 + 委托 + 局部翻译扫描
ok(src.includes('setHtmlIfChanged(box, convHtml)'), '会话列表同内容跳过');
ok(src.includes('setHtmlIfChanged($(\'boardList\'), boardHtml)'), '板块列表同内容跳过');
ok(src.includes('setHtmlIfChanged(box, rightHtml)'), '在线栏同内容跳过');
ok(src.includes('box._perfDelegated'), '会话点击委托只绑一次');
ok(!src.includes("box.querySelectorAll('.item').forEach((el) => {\n    el.addEventListener('click'"), '会话行不再逐行绑监听');
ok(src.includes('observeNameTranslations(box)') && src.includes("observeNameTranslations($('boardList'))"), '名字翻译扫描收窄到容器');
// ResizeObserver 增量
ok(!src.includes('chatContentRo.disconnect()'), '尺寸观察不再 disconnect 全量重挂');
ok(src.includes('observeChatContent(newNodes)'), '追加只挂新节点尺寸观察');
ok(src.includes('chatObserved'), '已观察集合增量维护');
// 校准合并
ok(src.includes('calibrateRaf'), '贴底校准 rAF 合并');
ok(src.includes('Math.abs(box.scrollTop - target) > 1'), '已贴底不写 scrollTop');
// 徽标局部查询
ok(!src.includes("document.querySelectorAll('[data-unread]')"), '未读徽标不再全文档扫');
ok(!src.includes("document.querySelectorAll('[data-mention-badge]')"), '@徽标不再全文档扫');
ok(!src.includes("document.querySelectorAll('[data-dm-unread]')"), '私聊徽标不再全文档扫');
// 轮询隐藏停
ok(src.includes('document.hidden) return;'), '隐藏窗口停通知轮询');
ok(src.includes("addEventListener('visibilitychange'"), '切回可见补刷');
// 图片
ok(src.includes('fetchpriority="low"'), '缩略图低优先级加载');
// CSS
ok((css.match(/content-visibility: auto/g) || []).length >= 5, '长列表 content-visibility');
ok(css.includes('contain-intrinsic-size: auto'), '离屏项记住实测高度');
ok(css.includes('overscroll-behavior: contain'), '滚动链 containment');
ok(css.includes('#topbar { backdrop-filter: none; }'), '顶栏去 backdrop blur');
ok(css.includes('prefers-reduced-motion'), '减少动态偏好尊重');
console.log(`\nperf-20261225: ${passed} passed`);
