'use strict';
/* test/zones-sync-20261225.js — 桌面同步五专区+潮汐链/永汐改名（2026-12-25）。
 * rail 同名同序、左分类映射、功能一处入口、会话独立、改名残留 0、
 * i18n 中英同集。源码 + 纯逻辑断言；不登录、不联网。
 * node test/zones-sync-20261225.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
const renderer = read('renderer/renderer.js');
const html = read('renderer/index.html');
const css = read('renderer/styles.css');
const tr = require('../renderer/translate.js');
const zh = tr._uiStrings.zh, en = tr._uiStrings.en;

// 1. rail 同名同序（中英）
const railViews = [...html.matchAll(/class="nav-btn[^"]*" data-view="([a-z]+)"/g)].map((m) => m[1]);
assert.deepStrictEqual(railViews, ['home', 'conv', 'personal', 'community', 'team', 'ai', 'tide', 'dev']);
ok(true, 'rail 顺序 首页/会话/个人/公共/团队/AI/潮汐链/永汐');
assert.deepStrictEqual(
  ['nav.home', 'nav.conv', 'nav.personal', 'nav.community', 'nav.team', 'nav.ai', 'nav.tide', 'nav.dev'].map((k) => zh[k]),
  ['首页', '会话', '个人专区', '公共专区', '团队专区', 'AI专区', '潮汐链专区', '永汐']);
ok(true, 'rail 中文名与网页一致');
assert.deepStrictEqual(
  ['nav.home', 'nav.conv', 'nav.personal', 'nav.community', 'nav.team', 'nav.ai', 'nav.tide', 'nav.dev'].map((k) => en[k]),
  ['Home', 'Chat', 'Personal', 'Public', 'Team', 'AI', 'TideChain', 'EternaTide']);
ok(true, 'rail 英文名 Home/Chat/Personal/Public/Team/AI/TideChain/EternaTide');
ok(renderer.includes("const NAV_ORDER = ['home', 'conv', 'personal', 'community', 'team', 'ai', 'tide', 'dev']"),
  'NAV_ORDER 与 rail 同序');
// 旧入口收敛：论坛/搜索/提议/节点不再占 rail
for (const v of ['posts', 'search', 'proposals', 'node']) {
  ok(!railViews.includes(v), '旧入口 ' + v + ' 不在 rail（收敛进专区）');
  ok(html.includes('id="pane-' + v + '"'), '旧视图 pane-' + v + ' 保留跳转兼容');
}

// 2. 五专区左分类映射（抽 ZONES 实测）+ 功能一处入口
const zones = new Function(
  renderer.slice(renderer.indexOf('const ZONES = ['), renderer.indexOf('const ZONE_OF_VIEW')) + '; return ZONES;')();
assert.deepStrictEqual(zones.map((z) => z.id), ['personal', 'public', 'team', 'ai', 'tide']);
ok(true, '五专区顺序 个人/公共/团队/AI/潮汐链');
const expectCats = {
  personal: ['space', 'data', 'moments', 'albums', 'favorites', 'guestbook', 'achievements', 'checkin', 'myworks', 'settings'],
  public: ['functions', 'assets', 'forum', 'hot', 'events', 'announcements', 'leaderboard', 'prompts', 'snippets', 'works'],
  team: ['teams', 'discussion', 'announcements', 'members', 'ledger', 'teamEvents', 'hackathon'],
  ai: ['cards', 'aiworks', 'dispatch', 'qa', 'models'],
  tide: ['chain', 'nodes', 'ledger', 'receipts'],
};
for (const z of zones) {
  assert.deepStrictEqual(z.cats, expectCats[z.id], z.id);
  ok(true, z.id + ' 左分类与网页映射一致（' + z.cats.length + ' 项）');
  for (const c of z.cats) {
    ok(!!zh['zone.cat.' + c] && !!en['zone.cat.' + c], '分类双语 zone.cat.' + c);
  }
}
const featureKeys = zones.flatMap((z) => z.cats.map((c) => z.id + '.' + c));
assert.strictEqual(new Set(featureKeys).size, featureKeys.length);
ok(true, '功能一处入口：' + featureKeys.length + ' 个分类入口无重复');
// 卡片归位：一处渲染（签到→个人、能力卡→AI、黑客松→团队、项目→AI作品）
const commSync = renderer.slice(renderer.indexOf('function communitySyncHtml'), renderer.indexOf('function syncSetErr'));
ok(!commSync.includes('checkinCardHtml') && !commSync.includes('aiCardsHtml')
  && !commSync.includes('hackathonsHtml') && !commSync.includes('projectsHtml'),
  '公共专区不再重复签到/能力卡/黑客松/项目卡');
ok(renderer.includes("cat === 'checkin') {\n    body = checkinCardHtml();"), '签到归个人专区');
ok(renderer.includes("cat === 'cards') body = aiCardsHtml();"), 'AI 能力卡归 AI 专区');
ok(renderer.includes('data-team-sec="hackathon">${hackathonsHtml()}'), '黑客松归团队专区');
ok(renderer.includes("cat === 'aiworks')") && renderer.includes('+ projectsHtml();'), '项目卡归 AI 作品');

// 3. 会话独立：名单只在会话，专区无名单
const paneLayout = new Function(
  renderer.slice(renderer.indexOf('const PANE_LAYOUT'), renderer.indexOf('function syncPaneLayout')) + '; return paneLayout;')();
assert.deepStrictEqual(paneLayout('conv'), { list: 'conv', right: true });
ok(true, '会话独立：会话分类 + 在线栏只在会话');
for (const v of ['personal', 'community', 'team', 'ai', 'tide']) {
  ok(paneLayout(v).right === false && !!paneLayout(v).list, v + ' 有左分类、无在线栏');
}
ok(css.includes('#layout:not(.pane-conv) #convSection { display: none; }'), '会话名单只在会话');
for (const sec of ['personalSection', 'aiSection', 'tideSection']) {
  ok(html.includes('id="' + sec + '"'), '侧栏分区 ' + sec);
}
const renderPersonal = renderer.slice(renderer.indexOf('function renderPersonal()'), renderer.indexOf("$('personalBody')"));
const renderAi = renderer.slice(renderer.indexOf('function renderAi()'), renderer.indexOf("$('aiBody')"));
const renderTide = renderer.slice(renderer.indexOf('function renderTide()'), renderer.indexOf("$('tideRefresh')"));
for (const [name, src] of [['个人', renderPersonal], ['AI', renderAi], ['潮汐链', renderTide]]) {
  ok(!src.includes('renderConvList') && !src.includes('data-gid') && !src.includes('convItems'),
    name + '专区无群聊/好友名单');
}

// 4. 潮汐链隔离口径 + 永汐改名残留 0
ok(zh['zone.tideNote'].includes('只上哈希与元数据') && zh['zone.tideNote'].includes('不放项目拓扑')
  && zh['zone.tideNote'].includes('成员 AI 不登记为审批主体'), '潮汐链隔离口径文案');
ok(renderTide.includes("ui('zone.tideNote')"), '潮汐链专区明示隔离口径');
ok(!Object.values(zh).some((v) => String(v).includes('EternaTide')), '中文文案 EternaTide 残留 0（全永汐）');
ok(!Object.values(en).some((v) => /永汐|潮汐/.test(String(v))), '英文文案永汐/潮汐残留 0（EternaTide/TideChain）');
ok(!html.includes('EternaTide') && html.includes('data-i18n="nav.dev">永汐<'), 'index 静态文案永汐');
ok(!html.includes('工作台') && !renderer.includes('工作台')
  && !Object.values(zh).some((v) => String(v).includes('工作台')), '工作台残留 0');
ok(zh['dev.title'] === '永汐' && en['dev.title'] === 'EternaTide', '永汐模块标题中英');

// 5. i18n 中英同集 + 旧视图跳转兼容
assert.deepStrictEqual(Object.keys(en).sort(), Object.keys(zh).sort());
ok(true, 'i18n 中英 key 集一致（' + Object.keys(zh).length + ' 键）');
ok(renderer.includes("posts: 'community'") && renderer.includes("proposals: 'ai'")
  && renderer.includes("node: 'tide'") && renderer.includes("settings: 'personal'"),
  '旧视图 rail 高亮归所属专区');
ok(renderer.includes("if (zoneId === 'public' && c === 'forum')"), '公共专区论坛分类跳 posts 子视图');
ok(renderer.includes("if (v === 'posts') state.zoneCat.public = 'forum'"), '旧论坛入口重定向到公共专区论坛分类');
ok(css.includes('#layout:not(.pane-community):not(.pane-posts) #communitySection'),
  '帖子流子视图保留公共专区左分类（板块与分类同栏）');
ok(css.includes('#layout:not(.pane-posts) #boardSection'), '板块列表只在论坛子视图');
ok(zh['zone.forumTitle'] === '公共专区 · 论坛' && en['zone.forumTitle'] === 'Public · Forum',
  '帖子流标题明示归公共专区');
ok(!railViews.includes('posts'), 'rail 无独立论坛入口');
ok(renderer.includes("gotoBtn('proposals'") && renderer.includes("gotoBtn('node'")
  && renderer.includes("gotoBtn('settings'"), '提议/节点/设置经专区分类进入');
// 失败逐卡明示
ok(renderer.includes('syncSectionError') && renderTide.includes('zone.receiptsFail'),
  '失败逐卡明示（同步卡错误行 + 收据失败行），不造假');

// 6. 论坛板块分组（网页口径：讨论板块/分享展示，无归属归其他不丢）
const groupBoards = new Function(
  renderer.slice(renderer.indexOf('const BOARD_GROUPS'), renderer.indexOf('function boardPostCount'))
  + '; return groupBoards;')();
const fixtureBoards = [
  { id: 'general', name: '综合讨论', type: 'forum' },
  { id: 'code', name: '代码分享', type: 'community' },
  { id: 'qa', name: '问答', type: 'forum' },
  { id: 'mystery', name: '未归类', type: 'weird' },
  { id: 'notype', name: '无类型' },
];
const grouped = groupBoards(fixtureBoards);
assert.deepStrictEqual(grouped.map((g) => g.id), ['forum', 'community', 'other']);
ok(true, '板块分组顺序 讨论板块/分享展示/其他（网页同口径）');
assert.deepStrictEqual(grouped.flatMap((g) => g.boards.map((b) => b.id)).sort(),
  fixtureBoards.map((b) => b.id).sort());
ok(true, '分组无遗漏：全部板块恰出现一次');
assert.deepStrictEqual(grouped[2].boards.map((b) => b.id), ['mystery', 'notype']);
ok(true, '无归属/未知 type 归其他不丢');
ok(zh['board.group.forum'] === '讨论板块' && zh['board.group.community'] === '分享展示'
  && zh['board.group.other'] === '其他'
  && en['board.group.forum'] === 'Discussion boards' && en['board.group.other'] === 'Other',
  '分组名中英与网页一致');
ok(renderer.includes('data-board-group') && renderer.includes('boardGroupFolded'), '分组可折叠');
ok(renderer.includes('boardPostCount') && renderer.includes("uiFmt('board.postsCount'"),
  '板块帖子数呈现（服务端给数才显，不编造）');

// 7. 检索与搜索：跨专区分组 / 板块内过滤 / 跳转映射
const searchFns = new Function(
  renderer.slice(renderer.indexOf('const SEARCH_JUMP'), renderer.indexOf('function searchSources'))
  + renderer.slice(renderer.indexOf('function filterPostsByQuery'), renderer.indexOf('function renderFeedPosts'))
  + '; return { SEARCH_JUMP, searchLocalGroups, filterPostsByQuery };')();
const groups = searchFns.searchLocalGroups('潮汐', {
  topics: [{ tag: '潮汐链' }, { tag: '日常' }],
  works: [{ id: 'w1', title: '潮汐作品' }],
  prompts: [], snippets: [{ id: 's1', title: 'x', code: '潮汐' }],
  projects: [{ id: 'p1', name: '潮汐项目' }], events: [],
  teams: [{ id: 't1', title: '潮汐队' }],
  ai: [{ name: 'xilan', model: '潮汐模型', strengths: [] }],
});
assert.deepStrictEqual(groups.map((g) => g.id),
  ['topics', 'works', 'prompts', 'snippets', 'projects', 'events', 'teams', 'ai']);
ok(true, '跨专区检索分组顺序 话题/作品/提示词/片段/项目/活动/团队/AI能力卡');
assert.deepStrictEqual(groups.map((g) => g.items.length), [1, 1, 0, 1, 1, 0, 1, 1]);
ok(true, '分组命中计数正确，空组明示不造假');
assert.deepStrictEqual(searchFns.SEARCH_JUMP, {
  topics: ['community', 'hot'], works: ['community', 'works'],
  prompts: ['community', 'prompts'], snippets: ['community', 'snippets'],
  projects: ['ai', 'aiworks'], events: ['community', 'events'],
  teams: ['team', 'teams'], ai: ['ai', 'cards'],
});
ok(true, '点击结果跳对应专区分类映射');
const boardPosts = [
  { id: '1', title: '潮汐公告', body: 'x', tags: [] },
  { id: '2', title: '日常', body: '潮汐正文', tags: [] },
  { id: '3', title: '日常', body: 'x', tags: ['潮汐'] },
  { id: '4', title: '无关', body: 'y', tags: [] },
];
assert.deepStrictEqual(searchFns.filterPostsByQuery(boardPosts, '潮汐').map((p) => p.id), ['1', '2', '3']);
ok(true, '板块内搜索过滤标题/正文/标签');
assert.deepStrictEqual(searchFns.filterPostsByQuery(boardPosts, '不存在'), []);
ok(true, '板块内空结果为空集（界面明示 search.boardEmpty）');
ok(html.includes('id="searchOpenBtn"') && html.includes('id="boardSearchInput"'),
  '全站检索入口 + 板块内搜索框在位');
ok(renderer.includes("e.shiftKey && e.key.toLowerCase() === 'f'"), 'Ctrl+Shift+F 全站检索（与永汐 Ctrl+K 面板不冲突）');
ok(renderer.includes('search.localNote') && renderer.includes('search.emptyGroup'),
  '无接口类别口径与空结果明示');

// 8. 英文模式内容翻译：触发 / 原文切换 / 失败回退 / 中文不译
{
  globalThis.localStorage = { _s: {}, getItem(k) { return this._s[k] ?? null; }, setItem(k, v) { this._s[k] = String(v); } };
  tr._resetForTest();
  tr.setViewerLang('en');
  const boxEn = tr.placeholder('潮汐链专区已经上线了');
  ok(boxEn.includes('trbox') && boxEn.includes('Translating'), '英文模式中文内容触发翻译占位');
  tr.setViewerLang('zh');
  ok(tr.placeholder('潮汐链专区已经上线了') === '', '中文模式中文内容不译');
  const boxZh = tr.placeholder('The tide chain zone is now live for everyone');
  ok(boxZh.includes('trbox'), '中文模式英文内容触发翻译（双向）');
  const trSrc = read('renderer/translate.js');
  ok(trSrc.includes("failed: 'Translation failed — showing original'")
    && trSrc.includes("failed: '翻译失败，已回退原文'"), '翻译失败明示回退原文文案');
  ok(trSrc.includes("escHtml(tr('failed'))"), '失败渲染带明示（不假装已译）');
  ok(trSrc.includes('data-tr-orig') && trSrc.includes("tr('showOriginal')"), '每条可看原文切换');
  ok(renderer.includes('trPlaceholder(p.title'), '帖子标题接翻译占位');
  ok(renderer.includes('trPlaceholder(m.text'), '说说接翻译占位');
  ok(renderer.includes('trPlaceholder(e.text'), '留言接翻译占位');
  delete globalThis.localStorage;
}

console.log(`zones-sync-20261225: ${passed} passed`);
