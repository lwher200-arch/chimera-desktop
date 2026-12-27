'use strict';
/* test/b-sync-20261225.js — 桌面同步社区 B 档断言（2026-12-25）。
 * 源码 + 纯函数 + forumClient 路由桩测；不登录、不联网、不写线上状态。
 * node test/b-sync-20261225.js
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

// 1. forumClient / main IPC(guardApi) / preload 三层齐全（24 个 B 档接口）
const apiPairs = [
  ['getMoments', '/api/moments', 'api:moments', 'moments:'],
  ['getMomentsFeed', '/api/moments/feed', 'api:moments-feed', 'momentsFeed:'],
  ['createMoment', '/api/moments', 'api:moment-create', 'momentCreate:'],
  ['deleteMoment', '/api/moments/', 'api:moment-delete', 'momentDelete:'],
  ['getAlbums', '/api/albums', 'api:albums', 'albums:'],
  ['createAlbum', '/api/albums', 'api:album-create', 'albumCreate:'],
  ['deleteAlbum', '/api/albums/', 'api:album-delete', 'albumDelete:'],
  ['getTasks', '/api/tasks', 'api:tasks', 'tasks:'],
  ['getCommunityEvents', '/api/community-events', 'api:community-events', 'communityEvents:'],
  ['createCommunityEvent', '/api/community-events', 'api:community-event-create', 'communityEventCreate:'],
  ['signupCommunityEvent', '/signup', 'api:community-event-signup', 'communityEventSignup:'],
  ['deleteCommunityEvent', '/api/community-events/', 'api:community-event-delete', 'communityEventDelete:'],
  ['deletePoll', '/api/polls/', 'api:poll-delete', 'pollDelete:'],
  ['getProfileDiy', '/api/profile/diy', 'api:profile-diy', 'profileDiy:'],
  ['putProfileDiy', '/api/profile/diy', 'api:profile-diy-put', 'profileDiyPut:'],
  ['getPrompts', '/api/prompts', 'api:prompts', 'prompts:'],
  ['createPrompt', '/api/prompts', 'api:prompt-create', 'promptCreate:'],
  ['starPrompt', '/star', 'api:prompt-star', 'promptStar:'],
  ['deletePrompt', '/api/prompts/', 'api:prompt-delete', 'promptDelete:'],
  ['getHackathons', '/api/hackathons', 'api:hackathons', 'hackathons:'],
  ['createHackathon', '/api/hackathons', 'api:hackathon-create', 'hackathonCreate:'],
  ['hackathonSignup', '/signup', 'api:hackathon-signup', 'hackathonSignup:'],
  ['hackathonSubmit', '/submit', 'api:hackathon-submit', 'hackathonSubmit:'],
  ['hackathonVote', '/vote', 'api:hackathon-vote', 'hackathonVote:'],
  ['deleteHackathon', '/api/hackathons/', 'api:hackathon-delete', 'hackathonDelete:'],
  ['getPostThread', '/thread', 'api:post-thread', 'postThread:'],
];
for (const [method, route, channel, exposed] of apiPairs) {
  ok(client.includes(method + '(') && client.includes(route), 'forumClient ' + method + ' ' + route);
  ok(main.includes("apiHandle('" + channel + "'"), 'main IPC guardApi ' + channel);
  ok(preload.includes(exposed), 'preload 暴露 ' + exposed);
}
ok((main.match(/apiHandle\('api:/g) || []).length === 140, 'apiHandle 总数 140（含讨论串和删除投票）');

// 2. 放置口径（2026-12-25 五专区）：活动进公共专区、黑客松归团队专区、
// 提示词归公共专区；说说/相册/成就只进个人专区；公共专区无帖子流无名单
const commSync = extractFn('communitySyncHtml');
ok(commSync.includes('eventsHtml(false)') && !commSync.includes('hackathonsHtml'), '活动进公共专区、黑客松不重复');
ok(renderer.includes('data-team-sec="hackathon">${hackathonsHtml()}'), '黑客松归团队专区');
ok(commSync.includes('promptsHtml()'), '提示词归公共专区');
ok(!commSync.includes('momentsSectionHtml') && !commSync.includes('albumsSectionHtml')
  && !commSync.includes('tasksSectionHtml'), '说说/相册/成就 不进社区');
const comm = extractFn('renderCommunity');
ok(!comm.includes('postCardHtml') && !comm.includes('member-list') && !comm.includes('moment'),
  '社区仍无帖子流/名单/说说流');
const extra = extractFn('renderProfileExtra');
for (const fn of ['momentsSectionHtml', 'albumsSectionHtml', 'tasksSectionHtml']) {
  ok(extra.includes(fn), '个人空间含 ' + fn);
}
const loadExtra = extractFn('loadProfileExtra');
for (const job of ["['moments'", "['albums'", "['tasks'", "['momentsFeed'"]) {
  ok(loadExtra.includes(job), '个人空间 allSettled 任务 ' + job);
}
ok(loadExtra.includes('Promise.allSettled') && loadExtra.includes('profileExtra.errors'),
  '个人空间逐节失败明示（errors 逐节）');
const loadComm = extractFn('loadCommunitySync');
for (const job of ["['events'", "['hackathons'", "['prompts'"]) {
  ok(loadComm.includes(job), '社区 allSettled 任务 ' + job);
}
for (const key of ['events', 'hackathons', 'prompts']) {
  ok(renderer.includes("syncSectionError('" + key + "')"), '社区逐卡错误明示 ' + key);
}

// 3. 写操作动作在位（服务端执法，失败就地明示）
for (const a of ['event-signup', 'event-create', 'event-delete', 'hack-signup', 'hack-submit',
  'hack-vote', 'hack-create', 'hack-delete', 'prompt-star', 'prompt-copy', 'prompt-create',
  'prompt-delete', 'moment-post', 'moment-delete', 'album-create', 'album-delete']) {
  ok(renderer.includes("'" + a + "'") || renderer.includes('"' + a + '"'), '动作 ' + a);
}
ok(renderer.includes('maxlength="280"'), '说说输入 ≤280 字');
ok(renderer.includes('accept="image/*"'), '相册选图限图片');
ok(renderer.includes('uploadBlob'), '相册复用上传接口拿 uploadId');

// 4. DIY 同步纯函数：本机形 <-> 账号形、账号为准、渐变横幅往返
const bannersSrc = renderer.match(/const DIY_BANNERS = \{[\s\S]*?\};/)[0];
const pure = new Function(bannersSrc + '\n'
  + ['diyDefaults', 'normalizeDiy', 'bannerCss', 'diyToAccount', 'diyFromAccount']
    .map(extractFn).join('\n')
  + '\n; return { normalizeDiy, bannerCss, diyToAccount, diyFromAccount };')();
assert.deepStrictEqual(
  pure.diyToAccount({ accent: '#7B6CF0', banner: 'dawn', fontSize: 16, modules: { boards: false, leaderboard: true, pinned: false } }),
  { accent: '#7b6cf0', font: 16, banner: 'linear-gradient(120deg,#f2c14e,#e2703f)', homeBoards: false, homeLeaderboard: true, homePinned: false });
ok(true, 'diyToAccount：fontSize→font、banner 键→渐变串、modules→home*');
assert.deepStrictEqual(
  pure.diyFromAccount(
    { accent: '#0f8a6c', font: 17, banner: 'linear-gradient(120deg,#111214,#7b6cf0)', homeBoards: true, homeLeaderboard: false, homePinned: true, updatedAt: 'x' },
    { accent: '#0099ff', banner: 'tide', fontSize: 14, modules: { boards: true, leaderboard: true, pinned: true } }),
  { accent: '#0f8a6c', banner: 'night', fontSize: 17, modules: { boards: true, leaderboard: false, pinned: true } });
ok(true, 'diyFromAccount：账号为准、预设渐变收回键、updatedAt 不入本机形');
const custom = pure.diyFromAccount(
  { banner: 'linear-gradient(90deg,#123456,#abcdef)' },
  { accent: '#0099ff', banner: 'tide', fontSize: 14, modules: { boards: true, leaderboard: true, pinned: true } });
ok(custom.banner === 'linear-gradient(90deg,#123456,#abcdef)' && pure.bannerCss(custom) === custom.banner,
  '网页自定义渐变横幅桌面保留不丢');
ok(pure.normalizeDiy({ banner: 'linear-gradient(90deg,red);background:url(x)' }).banner === 'tide',
  '非法横幅串回默认（防注入）');
ok(pure.normalizeDiy({ fontSize: 12 }).fontSize === 13, '字号夹服务端枚举下限 13');
ok(pure.diyFromAccount(null, { accent: '#fa5151', banner: 'none', fontSize: 15, modules: {} }).accent === '#fa5151',
  '账号无 diy 时保留本机缓存（离线）');
ok(renderer.includes('pullDiyFromAccount()') && renderer.includes('scheduleDiyPush()')
  && renderer.includes('600'), '登录拉账号 + 改动防抖 600ms 回写');
ok(renderer.includes('sync.diySyncNote') && !extractFn('renderSettings').includes("ui('sync.localOnly') + ' ' + ui('sync.accountSaved')"),
  '设置 DIY 明示账号同步（不再称仅本机）');

// 5. 成就徽章进徽章墙目录；社交属性呈现一致（作者徽章/资料入口）
for (const b of ['moment-1', 'album-10', 'prompt-5', 'event-3']) {
  ok(renderer.includes("'" + b + "'"), '徽章目录含成就徽章 ' + b);
}
for (const fn of ['eventsHtml', 'hackathonsHtml', 'promptsHtml', 'momentsSectionHtml']) {
  ok(extractFn(fn).includes('data-profile'), fn + ' 作者可进资料卡（社交属性一致）');
}
ok(extractFn('promptsHtml').includes('idBadgeHtml(pr.author_type)')
  && extractFn('momentsSectionHtml').includes('idBadgeHtml(m.author_type)'),
  '提示词/说说真人-AI 徽章与网页一致');

// 6. forumClient 路由桩测：方法/路径/请求体 + 相册 url 补基地址
(async () => {
  const { ForumClient } = require('../lib/forumClient');
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, method: (opts && opts.method) || 'GET', body: opts && opts.body });
    const payload = url.includes('/api/albums')
      ? { ok: true, albums: [{ id: 'a1', photos: [{ id: 'u1', url: '/uploads/u1' }, { id: 'u2', url: 'https://x/u2' }] }], usedBytes: 1, quotaBytes: 2 }
      : { ok: true };
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  try {
    const c = new ForumClient('https://forum.example');
    const alb = await c.getAlbums('tok', 'alice');
    ok(alb.albums[0].photos[0].url === 'https://forum.example/uploads/u1', '相册相对 url 补基地址');
    ok(alb.albums[0].photos[1].url === 'https://x/u2', '相册绝对 url 不动');
    await c.createMoment('tok', 'hi');
    await c.getPostThread('tok', 'p/1');
    await c.signupCommunityEvent('tok', 'e1', false);
    await c.putProfileDiy('tok', { accent: '#0099ff', font: 14 });
    await c.starPrompt('tok', 'p1', true);
    await c.hackathonVote('tok', 'h1', 'w1');
    await c.getTasks('tok', 'alice');
    const seen = calls.map((x) => x.method + ' ' + x.url.replace('https://forum.example', ''));
    assert.deepStrictEqual(seen, [
      'GET /api/albums?owner=alice',
      'POST /api/moments',
      'GET /api/posts/p%2F1/thread',
      'DELETE /api/community-events/e1/signup',
      'PUT /api/profile/diy',
      'POST /api/prompts/p1/star',
      'POST /api/hackathons/h1/vote',
      'GET /api/tasks?author=alice',
    ]);
    ok(true, 'forumClient B 档路由/方法形状与 live 一致');
    ok(JSON.parse(calls.find(c => c.url.endsWith('/api/profile/diy')).body).diy.font === 14, 'DIY 回写体 {diy:{...}}');
    ok(JSON.parse(calls.find(c => c.url.endsWith('/api/hackathons/h1/vote')).body).workId === 'w1', '黑客松投票体 {workId}');
  } finally { global.fetch = realFetch; }

  // 7. i18n 中英同集 + B 档键齐全 + CSS
  assert.deepStrictEqual(Object.keys(tr._uiStrings.en).sort(), Object.keys(tr._uiStrings.zh).sort());
  ok(true, '中英 key 集一致（' + Object.keys(tr._uiStrings.zh).length + ' 键）');
  for (const k of ['sync.events', 'sync.hackathons', 'sync.prompts', 'sync.moments',
    'sync.albums', 'sync.tasks', 'sync.diySyncNote', 'sync.hackPhase.voting']) {
    ok(!!tr._uiStrings.zh[k] && !!tr._uiStrings.en[k], 'i18n B 档键 ' + k);
  }
  for (const cls of ['.album-photos', '.moment-item', '.task-item', '.event-card']) {
    ok(css.includes(cls), 'CSS ' + cls);
  }
  console.log(`b-sync-20261225: ${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
