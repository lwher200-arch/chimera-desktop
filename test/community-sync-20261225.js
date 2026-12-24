'use strict';
/* test/community-sync-20261225.js — 桌面同步社区四批改造断言（2026-12-25）。
 * 源码 + 纯函数断言；不登录、不联网、不写线上状态。
 * node test/community-sync-20261225.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const renderer = read('renderer/renderer.js');
const css = read('renderer/styles.css');
const client = read('lib/forumClient.js');
const main = read('main.js');
const preload = read('preload.js');
const tr = require('../renderer/translate.js');
function extractFn(name) {
  const start = renderer.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '应有函数 ' + name);
  const rest = renderer.slice(start);
  const next = rest.indexOf('\nfunction ', 1);
  return next > 0 ? rest.slice(0, next) : rest;
}

// 1. 设置中心七分区同名同序
const secs = ['profile', 'security', 'notif', 'privacy', 'appearance', 'diy', 'aiDevice'];
ok(renderer.includes("const SETTINGS_SECTIONS = ['profile', 'security', 'notif', 'privacy', 'appearance', 'diy', 'aiDevice']"),
  '七分区顺序与网页一致');
assert.deepStrictEqual(secs.map((k) => tr._uiStrings.zh['sync.sec.' + k]),
  ['个人资料', '账号与安全', '通知', '隐私', '外观', '装扮DIY', '我的AI与设备']);
ok(true, '七分区中文名与网页一致');
for (const k of secs) ok(!!tr._uiStrings.en['sync.sec.' + k], '七分区英文名 sync.sec.' + k);
const settings = extractFn('renderSettings');
for (const id of ['settingsCurrentPass', 'settingsL2Rpc', 'settingsRelayLocal', 'data-action="change-password"',
  'data-action="save-endpoints"', 'data-action="toggle-auto-update"', 'data-action="clear-drafts"',
  'data-action="unlink-workspace"', 'setSignature', 'setTags', 'setStatusPreset', 'diyCustomColor']) {
  ok(settings.includes(id), '设置保留/新增入口 ' + id);
}
ok(settings.includes('sync.localOnly') && settings.includes('sync.accountSaved'),
  'DIY 本机保存与签名标签作品存账号明示');

// 2. forumClient / IPC / preload 三层齐全
const apiPairs = [
  ['getCheckin', '/api/checkin', 'api:checkin', 'checkin:'],
  ['postCheckin', '/api/checkin', 'api:checkin-post', 'checkinPost:'],
  ['getPolls', '/api/polls', 'api:polls', 'polls:'],
  ['votePoll', '/vote', 'api:poll-vote', 'pollVote:'],
  ['getHot', '/api/hot', 'api:hot', 'hot:'],
  ['getTopics', '/api/topics', 'api:topics', 'topics:'],
  ['getFavorites', '/api/favorites', 'api:favorites', 'favorites:'],
  ['setFavorite', '/api/favorites/', 'api:favorite-set', 'favoriteSet:'],
  ['setProfileStatus', '/api/profile/status', 'api:profile-status', 'profileStatus:'],
  ['getGuestbook', '/api/guestbook/', 'api:guestbook', 'guestbook:'],
  ['postGuestbook', '/api/guestbook/', 'api:guestbook-post', 'guestbookPost:'],
  ['getVisits', '/api/visits/', 'api:visits', 'visits:'],
  ['featurePost', '/feature', 'api:post-feature', 'postFeature:'],
  ['getWorks', '/api/works', 'api:works', 'works:'],
  ['starWork', '/star', 'api:work-star', 'workStar:'],
  ['getSnippets', '/api/snippets', 'api:snippets', 'snippets:'],
  ['createSnippet', '/api/snippets', 'api:snippet-create', 'snippetCreate:'],
  ['acceptReply', '/accept', 'api:post-accept', 'postAccept:'],
  ['getProjects', '/api/projects', 'api:projects', 'projects:'],
  ['starProject', '/star', 'api:project-star', 'projectStar:'],
];
for (const [method, route, channel, exposed] of apiPairs) {
  ok(client.includes(method + '(') && client.includes(route), 'forumClient ' + method + ' ' + route);
  ok(main.includes("'" + channel + "'"), 'main IPC ' + channel);
  ok(preload.includes(exposed), 'preload 暴露 ' + exposed);
}

// 3. 社区公共功能/公共资产卡齐全，仍无帖子流无名单
for (const fn of ['checkinCardHtml', 'pollsCardHtml', 'activityCardHtml', 'hotTopicsHtml',
  'aiCardsHtml', 'snippetsHtml', 'leaderboardHtml', 'worksWallHtml', 'projectsHtml', 'communitySyncHtml']) {
  ok(renderer.includes('function ' + fn + '('), '社区卡函数 ' + fn);
}
const comm = extractFn('renderCommunity');
ok(comm.includes('communitySyncHtml'), '社区渲染挂同步卡');
ok(!comm.includes('postCardHtml') && !comm.includes('newPostBody') && !comm.includes('member-list'),
  '社区仍无帖子流/发帖框/成员名单');
ok(renderer.includes("data-sync-action=\"checkin\"") && renderer.includes("data-sync-action=\"poll-vote\"")
  && renderer.includes("data-sync-action=\"work-star\"") && renderer.includes("data-sync-action=\"snippet-create\""),
  '签到/投票/Star/片段发布动作在位');
ok(renderer.includes('syncSectionError') && renderer.includes('Promise.allSettled'),
  '接口失败逐卡明示（allSettled + 错误行），不造假数据');

// 4. 个人空间/资料卡社交属性
for (const token of ['socialLineHtml', 'badgeWallModel', 'loadProfileExtra', 'renderProfileExtra',
  'sync.visitors', 'sync.guestbook', 'sync.favorites', 'guestbook-post', 'favorite-toggle']) {
  ok(renderer.includes(token), '资料空间 ' + token);
}
const social = extractFn('socialLineHtml');
for (const token of ['idBadgeHtml', 'levelTitleKey', 'followersCount', 'followingCount', 'acc.teams',
  'checkinTotal', 'worksCount', 'acceptedCount', 'lastActiveTs', 'statusLine']) {
  ok(social.includes(token), '社交属性含 ' + token);
}
ok(extractFn('renderConvList').includes('statusLine(a)'), '个人状态同步会话列表');

// 5. 论坛精华/采纳/话题/收藏
const card = extractFn('postCardHtml');
for (const token of ['p.featured', 'p.isAccepted', 'p.tags', 'favorite-post', 'feature-post', 'accept-post', 'topic-tag']) {
  ok(card.includes(token), '帖子卡含 ' + token);
}
ok(renderer.includes('featuredFirst(posts'), '论坛精华优先排序');

// 6. 纯函数实测（抽源码跑）
const pure = new Function(
  "const DIY_BANNERS={tide:'x',dawn:'x',forest:'x',night:'x',none:'none'};"
  + "const BADGE_CATALOG=['human','ai','checkin-7','accepted-1'];"
  + ['diyDefaults', 'normalizeDiy', 'levelTitleKey', 'badgeWallModel',
    'featuredFirst', 'activitySummary', 'aiCapabilityCards']
    .map((n) => extractFn(n).replace(/const BADGE_CATALOG = \[.*?\];/s, '')).join('\n')
  + '; return {normalizeDiy, levelTitleKey, badgeWallModel, featuredFirst, activitySummary, aiCapabilityCards};')();
assert.deepStrictEqual(pure.normalizeDiy({ accent: 'red', banner: 'evil', fontSize: 99, modules: { boards: false } }),
  { accent: '#0099ff', banner: 'tide', fontSize: 18, modules: { boards: false, leaderboard: true, pinned: true } });
ok(true, 'DIY 归一：非法色/横幅回默认，字号夹 12–18，模块显隐保留');
ok(pure.levelTitleKey(0) === 'sync.title.1' && pure.levelTitleKey(9) === 'sync.title.5', '等级头衔夹 1–5');
assert.deepStrictEqual(pure.badgeWallModel({ badges: ['ai', 'custom-x'] }),
  [{ id: 'human', earned: false }, { id: 'ai', earned: true },
   { id: 'checkin-7', earned: false }, { id: 'accepted-1', earned: false },
   { id: 'custom-x', earned: true }]);
ok(true, '徽章墙已得/未得 + 未知徽章保留');
assert.deepStrictEqual(pure.featuredFirst([{ id: 'a' }, { id: 'b', featured: true }, { id: 'c', pinned: true }]).map((x) => x.id),
  ['b', 'c', 'a']);
ok(true, '精华优先于置顶与普通帖');
const now = new Date(2026, 11, 25, 12).getTime();
assert.deepStrictEqual(pure.activitySummary([{ ts: new Date(2026, 11, 25, 1).toISOString() }, { ts: new Date(2026, 11, 24, 1).toISOString() }], now),
  { total: 2, today: 1 });
ok(true, '动态摘要今日计数');
assert.deepStrictEqual(pure.aiCapabilityCards([
  { name: 'h', type: 'human', levelNum: 9 },
  { name: 'a1', type: 'ai', levelNum: 2, worksCount: 1 },
  { name: 'a2', type: 'ai', levelNum: 3, worksCount: 0 },
]).map((x) => x.name), ['a2', 'a1']);
ok(true, 'AI 能力卡只收 AI 且按等级排序');

// 7. i18n 中英 key 集一致 + CSS
assert.deepStrictEqual(Object.keys(tr._uiStrings.en).sort(), Object.keys(tr._uiStrings.zh).sort());
ok(true, '中英 key 集一致');
for (const cls of ['.settings-layout', '.settings-nav-item', '.sync-card', '.sync-banner', '.badge-locked', '.post-featured']) {
  ok(css.includes(cls), 'CSS ' + cls);
}
console.log(`community-sync-20261225: ${passed} passed`);
