'use strict';
/* test/nav-classify-20261224.js — 桌面分类改造回归（2026-12-24）。
 * 用户：「会话、群聊、好友啥的，不能占用其他模块」。
 * 列表栏跟模块走（会话/板块/社区分类）、在线栏只在会话与社区、
 * 会话三分类（全部/群聊/好友，好友分人类/AI）。
 * 纯逻辑（抽函数实测）+ 源码/DOM/CSS 断言；不登录、不联网。
 * 单独跑：node test/nav-classify-20261224.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');

// 抽纯函数（与 smoke 同口径：按函数名截取到下一顶层 function 前）
function extractFn(name) {
  const start = renderer.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '应有函数 ' + name);
  const rest = renderer.slice(start);
  const next = rest.indexOf('\nfunction ', 1);
  return (next > 0 ? rest.slice(0, next) : rest) + '\n'; // 尾注释不能吞掉调用方的 return
}

// ---- 1 模块 -> 列表栏/在线栏映射（实测纯函数）----
{
  const paneLayout = new Function(
    renderer.slice(renderer.indexOf('const PANE_LAYOUT'), renderer.indexOf('function syncPaneLayout'))
    + '; return paneLayout;')();
  assert.deepStrictEqual(paneLayout('conv'), { list: 'conv', right: true });
  ok(true, '会话模块：会话分类列表 + 在线栏');
  assert.deepStrictEqual(paneLayout('posts'), { list: 'boards', right: false });
  ok(true, '论坛模块：板块列表，无在线栏');
  assert.deepStrictEqual(paneLayout('community'), { list: 'community', right: false });
  ok(true, '社区模块：公共功能/公共资产分类，无在线栏');
  assert.deepStrictEqual(paneLayout('team'), { list: 'teams', right: false });
  ok(true, '团队模块：我的团队列表，无在线栏');
  for (const v of ['home', 'dev', 'search', 'proposals', 'node', 'notif', 'settings']) {
    assert.deepStrictEqual(paneLayout(v), { list: null, right: false }, v);
  }
  ok(true, '首页/EternaTide/搜索/提议/节点/通知/设置：无列表栏无在线栏、主区占满');
  ok(renderer.includes('function syncPaneLayout(v)') && extractFn('showPane').includes('syncPaneLayout(v)'),
    'showPane 统一切 layout class 管显隐');
  ok(renderer.includes("layout.className = 'pane-' + v"), 'layout class 带 pane 名供 CSS 选侧栏分区');
}

// ---- 2 CSS 列宽与显隐 ----
{
  ok(/#layout \{[^}]*grid-template-columns: 348px minmax\(0, 1fr\) 264px/.test(css), '会话四栏比例 348/1fr/264 保留');
  ok(css.includes('#layout.layout-list { grid-template-columns: 348px minmax(0, 1fr); }'), '帖子三栏 348/1fr');
  ok(css.includes('#layout.layout-list #rightbar { display: none; }'), '帖子隐藏在线栏');
  ok(css.includes('#layout.layout-full { grid-template-columns: minmax(0, 1fr); }'), '无列表模块主区占满');
  ok(css.includes('#layout.layout-full #sidebar, #layout.layout-full #rightbar { display: none; }'), '无列表模块隐藏列表栏与在线栏');
  ok(css.includes('#layout:not(.pane-conv) #convSection { display: none; }'), '会话分类只在会话模块');
  ok(css.includes('#layout:not(.pane-posts) #boardSection { display: none; }'), '板块只在帖子模块');
  ok(css.includes('#layout:not(.pane-community):not(.pane-posts) #communitySection { display: none; }'),
  '公共专区分类在公共专区与论坛子视图（论坛归公共专区，2026-12-25）');
  ok(css.includes('#layout:not(.pane-team) #teamSection { display: none; }'), '我的团队只在团队模块');
  ok(css.includes('@media (max-width: 1100px)') && css.includes('#layout.layout-list-right, #layout.layout-list { grid-template-columns: 320px minmax(0, 1fr); }'),
    '≤1100 列表 320、在线栏隐藏（既有断点适配新列宽）');
  ok(css.includes('@media (max-width: 960px)') && css.includes('grid-template-columns: 240px minmax(0, 1fr); }'),
    '≤960 列表 240');
  ok((css.match(/#layout\.layout-full \{ grid-template-columns: minmax\(0, 1fr\); \}/g) || []).length >= 3,
    '窄窗断点下 layout-full 仍占满（不被 320/240 规则挤进窄列）');
}

// ---- 3 DOM 结构：三分区 + 三分类 tabs + 全局搜索落点 ----
{
  for (const id of ['convSection', 'boardSection', 'communitySection', 'communitySideList', 'teamSection', 'teamSideList',
    'tabAll', 'tabGroups', 'tabFriends', 'tabAllBadge', 'tabGroupsBadge', 'tabFriendsBadge',
    'convSearch', 'globalSearchInput', 'searchPaneInput', 'convItems', 'boardList', 'rightbarBody']) {
    ok(html.includes('id="' + id + '"'), 'DOM 保留/新增 id=' + id);
  }
  ok(html.indexOf('id="globalSearchInput"') > html.indexOf('id="sidebar"')
    && html.indexOf('id="globalSearchInput"') < html.indexOf('id="convSection"'),
    '全局搜索仍在列表栏品牌行下');
  ok(html.indexOf('id="searchPaneInput"') > html.indexOf('id="pane-search"'),
    '搜索 pane 内有搜索框（无列表栏模块的全局搜索落点）');
  ok(html.indexOf('id="boardSection"') > html.indexOf('id="convSection"')
    && html.indexOf('id="communitySection"') > html.indexOf('id="boardSection"'),
    '侧栏分区顺序：会话/板块/社区');
  ok(renderer.includes("$('searchPaneInput').addEventListener('keydown'"), '搜索 pane 输入框回车走 runSearch');
  ok(renderer.includes('data-i18n="side.tabAll"') || html.includes('data-i18n="side.tabAll"'), '全部会话 tab 走 i18n');
}

// ---- 4 会话三分类纯逻辑：排序 / 未读 / 时间字段 ----
{
  const sortAllConvs = new Function(extractFn('sortAllConvs') + '; return sortAllConvs;')();
  const convTsOf = new Function(extractFn('convTsOf') + '; return convTsOf;')();
  const convTabUnread = new Function(extractFn('convTabUnread') + '; return convTabUnread;')();
  const sorted = sortAllConvs([
    { name: 'b群', unread: 0, ts: 300 },
    { name: 'a友', unread: 2, ts: 100 },
    { name: 'c群', unread: 2, ts: 200 },
    { name: 'd友', unread: 0, ts: 0 },
  ]).map((e) => e.name);
  assert.deepStrictEqual(sorted, ['c群', 'a友', 'b群', 'd友']);
  ok(true, '全部会话排序：未读优先、其次最近、名字兜底');
  ok(convTsOf({ last: { ts: 123 } }) === 123, '私聊 last.ts 作最近时间');
  ok(convTsOf({ last_ts: '2026-12-24T00:00:00Z' }) === Date.parse('2026-12-24T00:00:00Z'), '群 last_ts 字符串可解析');
  ok(convTsOf({}) === 0 && convTsOf(null) === 0, '无时间字段回 0 不编造');
  ok(convTabUnread('groups', { g1: 3 }, { p: 2 }) === 3, '群聊分类未读只计群');
  ok(convTabUnread('friends', { g1: 3 }, { p: 2 }) === 2, '好友分类未读只计私聊');
  ok(convTabUnread('all', { g1: 3 }, { p: 2 }) === 5, '全部会话未读 = 群 + 好友');
  ok(renderer.includes("tab: 'all'"), '默认分类为全部会话');
  ok(renderer.includes("sec(ui('side.human'), humans) + sec('AI', ais)"), '好友分人类/AI 两组');
  ok(renderer.includes("a.type === 'human'") && renderer.includes("a.type === 'ai'"), '人类/AI 按 accounts.type 分');
  ok(renderer.includes('function paintTabBadges()'), '三分类未读徽标统一画');
}

// ---- 5 占位与打开会话不被分类破坏 ----
{
  const state = { tab: 'all', open: { kind: 'group', id: 'g1' } };
  const chatPlaceholderOn = new Function('state', extractFn('chatPlaceholderOn') + '; return chatPlaceholderOn;')(state);
  ok(chatPlaceholderOn() === false, '全部会话打开群聊不占位');
  state.open = { kind: 'dm', id: 'Kelly' };
  ok(chatPlaceholderOn() === false, '全部会话打开私聊不占位');
  state.tab = 'friends';
  ok(chatPlaceholderOn() === false, '好友分类打开私聊不占位');
  state.open = { kind: 'group', id: 'g1' };
  ok(chatPlaceholderOn() === true, '好友分类打开群聊仍占位（不误发）');
  state.tab = 'groups';
  ok(chatPlaceholderOn() === false, '群聊分类打开群聊不占位');
  state.open = null;
  ok(chatPlaceholderOn() === true, '未打开会话占位');
  ok(renderer.includes("if (state.tab !== 'all' && state.tab !== wantTab)"), 'openConv 在全部会话不强制切分类');
}

// ---- 6 社区侧栏与 i18n ----
{
  ok(renderer.includes('function renderCommunitySide()'), '社区侧栏渲染函数');
  ok(renderer.includes('community.publicFunctions') && renderer.includes('community.publicAssets'),
    '社区侧栏只有公共功能/公共资产两类');
  ok(!extractFn('renderCommunitySide').includes('members'), '社区侧栏无成员名单');
  const tr = require('../renderer/translate.js');
  for (const k of ['side.tabAll', 'side.noConvs', 'side.commCats', 'side.commMembers',
    'side.commGroups', 'side.commLoading', 'side.commEmpty', 'chat.pickConvTitle', 'chat.pickConvSub']) {
    ok(typeof tr._uiStrings.zh[k] === 'string' && tr._uiStrings.zh[k].length > 0, '中文文案 ' + k);
    ok(typeof tr._uiStrings.en[k] === 'string' && tr._uiStrings.en[k].length > 0, '英文文案 ' + k);
  }
  assert.deepStrictEqual(Object.keys(tr._uiStrings.en).sort(), Object.keys(tr._uiStrings.zh).sort());
  ok(true, '中英 key 集仍完全一致');
}

console.log(`nav-classify-20261224: ${passed} passed`);
