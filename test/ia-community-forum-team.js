'use strict';
/* test/ia-community-forum-team.js — IA 再分清回归（2026-12-24）。
 * 用户：「社区、论坛、团队区分好，群聊/私聊/好友只能在会话」+
 * 「社区分化公共功能和公共资产」+「社区不放帖子」。
 * 源码断言；不登录、不联网。node test/ia-community-forum-team.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
const tr = require('../renderer/translate.js');
function extractFn(name) {
  const start = renderer.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '应有函数 ' + name);
  const rest = renderer.slice(start);
  const next = rest.indexOf('\nfunction ', 1);
  return next > 0 ? rest.slice(0, next) : rest;
}

// 论坛命名（2026-12-25 五专区：论坛归公共专区分类，不再占 rail）
ok(tr._uiStrings.zh['zone.cat.forum'] === '论坛' && tr._uiStrings.en['zone.cat.forum'] === 'Forum', '论坛归公共专区分类');
ok(!html.includes('data-view="posts"'), 'rail 无论坛旧入口（收敛进公共专区）');
ok(html.includes('id="pane-posts"'), '论坛子视图保留跳转兼容');

// 社区：公共功能/公共资产，无帖子无名单
const comm = extractFn('renderCommunity');
ok(comm.includes('community.publicFunctions') && comm.includes('community.publicAssets'), '社区分公共功能/公共资产');
ok(comm.includes('community.ann') && comm.includes('zoneCat.public'), '公共专区按左分类渲染、含公告分类');
ok(comm.includes('homeHealth') && comm.includes('homeLeaders') && comm.includes('state.boards'),
  '公共资产用真实数据 health/积分榜/板块');
ok(!comm.includes('postCardHtml') && !comm.includes('teamPosts') && !comm.includes('newPostBody'),
  '社区无帖子流/讨论帖/发帖框');
ok(!comm.includes('member-list') && !comm.includes('data-gid') && !comm.includes('renderConvList'),
  '社区无成员/群组/好友名单');
ok(renderer.includes('state.communityHome') && renderer.includes('loadCommunityHome'),
  '社区总览数据与选中团队分离');
const side = extractFn('renderZoneSide');
ok(side.includes("data-zone-cat") && !side.includes('members') && !side.includes('groups'),
  '专区侧栏只有分类导航、无名单');

// 团队：讨论/公告/成员/账本全落点
const team = extractFn('renderTeam');
for (const a of ['toggle-create-team', 'join-code', 'create-team', 'search-posts', 'refresh-posts',
  'new-post', 'publish-ann', 'delete-ann', 'add-member', 'remove-member', 'set-role',
  'toggle-edit-groups', 'save-groups']) {
  ok(renderer.includes(`data-action="${a}"`) || renderer.includes(`action === '${a}'`), '团队动作保留 ' + a);
}
ok(team.includes('teamPostsList') && team.includes('team.membersManage') && team.includes('teamLedgerList'),
  '团队含讨论/成员管理/账本分区');
ok(!team.includes('data-gid'), '团队不做群聊打开入口（群聊只在会话）');
ok(renderer.includes("$('teamBody').addEventListener('click'"), '写操作委托在团队 pane');
ok(renderer.includes("$('communityBody').addEventListener('click'") && renderer.includes('data-sync-action'), '社区 pane 功能卡写操作委托（2026-12-25 签到/投票/Star，仍无帖子流）');
ok(renderer.includes('function renderTeamSide()') && renderer.includes('data-team-id'),
  '团队侧栏我的团队列表');
ok(extractFn('loadTeamWorkspace').includes('loadTeamPosts()') && extractFn('loadTeamWorkspace').includes('loadTeamLedger()'),
  '进团队拉讨论+账本');

// 会话唯一名单地 + 在线栏只会话
const paneLayout = new Function(
  renderer.slice(renderer.indexOf('const PANE_LAYOUT'), renderer.indexOf('function syncPaneLayout'))
  + '; return paneLayout;')();
assert.deepStrictEqual(paneLayout('conv'), { list: 'conv', right: true });
ok(true, '在线栏只在会话');
for (const v of ['posts', 'community', 'team', 'home', 'dev', 'node']) {
  ok(paneLayout(v).right === false, v + ' 无在线栏');
}
ok(css.includes('#layout:not(.pane-conv) #convSection { display: none; }'), '会话名单只在会话模块');
ok(html.includes('id="teamSection"') && html.includes('id="teamSideList"'), '团队侧栏 DOM');

// i18n 新键双语 + key 集一致
for (const k of ['side.myTeams', 'community.publicFunctions', 'community.publicAssets',
  'community.rulesBody', 'community.assetBoards', 'community.leaderboard', 'team.membersManage']) {
  ok(!!tr._uiStrings.zh[k] && !!tr._uiStrings.en[k], '双语文案 ' + k);
}
assert.deepStrictEqual(Object.keys(tr._uiStrings.en).sort(), Object.keys(tr._uiStrings.zh).sort());
ok(true, '中英 key 集一致');
console.log(`ia-community-forum-team: ${passed} passed`);
