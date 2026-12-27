'use strict';
// node --test test/community-window.test.js  不登录、不联网。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
const src = readFileSync(join(__dirname, '../renderer/renderer.js'), 'utf8');
const packs = require('../lib/rendererPack');

test('新版内置社区优先于旧缓存，仍可使用更新且兼容的界面', () => {
  const select = (version, ipcProtocol = 2) =>
    packs.selectRendererPack({ version, ipcProtocol }, '0.3.72');
  assert.equal(select('0.3.71'), null);
  assert.equal(select('0.3.72'), null);
  assert.equal(select('0.3.73', packs.IPC_PROTOCOL).version, '0.3.73');
  assert.equal(select('0.3.73', packs.IPC_PROTOCOL + 1), null);
});

test('社区发帖和删除投票需要的界面包不会向协议 2 声明兼容', () => {
  assert.ok(packs.IPC_PROTOCOL > 2);
  assert.ok(packs.CAPABILITIES.includes('community-thread-poll-delete'));
});

for (const name of ['ia-community-forum-team', 'community-sync-20261225', 'zones-sync-20261225', 'b-sync-20261225']) {
  test(name, () => {
    const run = spawnSync(process.execPath, [join(__dirname, name + '.js')], { encoding: 'utf8', timeout: 15000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /[1-9]\d* passed/);
  });
}

function extract(name) {
  const start = src.indexOf('async function ' + name + '(');
  assert.notEqual(start, -1);
  return src.slice(start, src.indexOf('\n}', start) + 2);
}

function fixture() {
  const state = { me: { username: 'one' }, communitySync: { loaded: true } };
  const handlers = {};
  const document = { addEventListener(name, fn) { handlers[name] = fn; } };
  const api = {};
  const errors = [];
  const drafts = src.slice(src.indexOf('const zoneDrafts ='), src.indexOf('function renderCommunity()'));
  const load = new Function('document', 'state', 'window', 'CSS', 'syncSetErr', 'loadCommunitySync', 'ui', 'confirmDeleteModal', 'uiFmt',
    drafts + extract('handleCommunitySyncAction') + '\nreturn { pendingDraft, restoreZoneDrafts, handleCommunitySyncAction };');
  const app = load(document, state, { chimera: { api } }, { escape: String },
    (...args) => errors.push(args), async () => {}, key => key, opts => api.confirm(opts), (key, n) => key + n);
  function form(team) {
    const box = {
      id: team ? 'teamBody' : 'communityBody', dataset: { draftTeam: team || '' },
      querySelector: (key) => fields.find((field) => '#' + field.id === key),
      querySelectorAll: () => fields,
    };
    const fields = ['Title', 'Cap', 'When'].map((suffix) => ({
      id: (team ? 'syncTeamEvent' : 'syncEvent') + suffix, value: suffix === 'When' ? '2099-12-31T12:00' : '', matches: () => true, closest: () => box,
    }));
    const button = { dataset: {}, closest: () => box };
    const enter = (value) => { fields[0].value = value; handlers.input({ target: fields[0] }); };
    app.restoreZoneDrafts(box);
    return { box, button, enter, title: fields[0] };
  }
  return { ...app, state, api, errors, form };
}

test('切页、切团队和切账号时分别恢复活动草稿', () => {
  const { form, state } = fixture();
  form().enter('public');
  form('A').enter('alpha');
  form('B').enter('beta');
  assert.equal(form().title.value, 'public');
  assert.equal(form('A').title.value, 'alpha');
  state.me.username = 'two';
  assert.equal(form('B').title.value, '');
  state.me.username = 'one';
  assert.equal(form('B').title.value, 'beta');
  form('B').enter('');
  assert.equal(form('B').title.value, '');
});

test('提交目标取自当前表单，成功后只清空已提交的版本', async () => {
  const { form, api, handleCommunitySyncAction } = fixture();
  const sent = [];
  api.communityEventCreate = async (data) => sent.push([data.title, data.team_id]);
  const pub = form();
  pub.enter('public');
  const team = form('A');
  team.enter('team');
  const wait = handleCommunitySyncAction('event-create', team.button);
  team.enter('later');
  await wait;
  assert.equal(form('A').title.value, 'later');
  assert.equal(form().title.value, 'public');
  await handleCommunitySyncAction('event-create', pub.button);
  assert.equal(form().title.value, '');
  assert.deepEqual(sent, [['team', 'A'], ['public', null]]);
});

test('失败后只在当前区域报错，允许继续编辑', async () => {
  const { form, api, errors, handleCommunitySyncAction } = fixture();
  api.communityEventCreate = async () => { throw new Error('offline'); };
  const team = form('A');
  team.enter('draft');
  await handleCommunitySyncAction('event-create', team.button);
  assert.ok(errors.length && errors.every(([, , root]) => root === team.box));
  assert.equal(team.button.disabled, false);
  assert.equal(form('A').title.value, 'draft');
});

test('过期搜索响应不能覆盖新结果，两个输入框同步', async () => {
  const state = {};
  const nodes = { searchPaneInput: {}, globalSearchInput: {}, searchResults: { closest: () => null } };
  const pending = new Map();
  const api = { search: (q) => new Promise((resolve) => pending.set(q, resolve)) };
  const search = new Function('state', '$', 'window', 'ui', 'renderSearchResults', 'loadCommunitySync',
    extract('runSearch') + '\nreturn runSearch;')(state, (id) => nodes[id], { chimera: { api } },
    () => '', () => {}, async () => {});
  const first = search('old');
  const last = search(' new ');
  pending.get('new')({ posts: [2] });
  await last;
  pending.get('old')({ posts: [1] });
  await first;
  assert.deepEqual(state.searchResults.posts, [2]);
  assert.equal(nodes.searchPaneInput.value, 'new');
  assert.equal(nodes.globalSearchInput.value, 'new');
});

test('论坛删空立即生效，迟到的提交只清除原板块的已发版本', async () => {
  const block = src.slice(src.indexOf("$('feedPostBtn').addEventListener"), src.indexOf('// @ 选择器', src.indexOf("$('feedPostBtn').addEventListener")));
  const state = { postsBoard: 'A', postsDraftBoard: 'A' };
  const drafts = new Map([['post:A', 'old'], ['post:B', 'other']]);
  const handlers = {};
  const field = { value: '', addEventListener(name, fn) { handlers[name] = fn; } };
  const api = { createPost: async () => ({}) };
  let timer;
  new Function('state', '$', 'window', 'loadDraft', 'saveDraft', 'clearDraft', 'loadPosts', 'setTimeout', 'clearTimeout', block)(
    state, () => field, { chimera: { api } }, key => drafts.get(key),
    (key, value) => drafts.set(key, value), key => drafts.delete(key), () => {},
    fn => { timer = fn; }, () => { timer = null; });
  handlers.input();
  assert.equal(drafts.has('post:A'), false);
  field.value = 'first';
  handlers.input();
  const pending = handlers.click({ target: {} });
  state.postsDraftBoard = state.postsBoard = 'B';
  field.value = 'other';
  await pending;
  assert.equal(drafts.has('post:A'), false);
  assert.equal(field.value, 'other');
  const second = handlers.click({ target: {} });
  field.value = 'new text';
  handlers.input();
  await second;
  timer();
  assert.equal(field.value, 'new text');
  assert.equal(drafts.get('post:B'), 'new text');
});

test('删除活动需要确认，取消时保留活动，确认后仅删除当前项', async () => {
  const { form, api, handleCommunitySyncAction } = fixture();
  const { button } = form();
  button.dataset = { id: 'target', title: 'Weekend' };
  const sent = [];
  api.communityEventDelete = async id => sent.push(id);
  api.confirm = opts => { assert.match(opts.bodyText, /Weekend/); return false; };
  await handleCommunitySyncAction('event-delete', button);
  assert.deepEqual(sent, []);
  assert.equal(button.disabled, false);
  api.confirm = () => true;
  await handleCommunitySyncAction('event-delete', button);
  assert.deepEqual(sent, ['target']);
});

test('投票仅在服务端明确授权时显示删除按钮', () => {
  const polls = [true, false, undefined, 'true'].map((canDelete, i) => ({ id: 'p' + i, canDelete }));
  const render = Function('state', 'isForumOwner', 'esc', 'ui', 'uiFmt', 'syncSectionError', 'syncEmptyOr',
    src.slice(src.indexOf('function pollsCardHtml('), src.indexOf('function activityCardHtml(')) + ';return pollsCardHtml()');
  const html = render({ communitySync: { data: { polls: { polls } } } }, () => true, String, String, String, () => '', s => s);
  assert.equal((html.match(/data-sync-action="poll-delete"/g) || []).length, 1);
  assert.match(html, /data-sync-action="poll-delete"[^>]+data-id="p0"/);
});

test('删除投票需要确认，取消时保留投票，确认后仅删除当前项', async () => {
  const { form, api, handleCommunitySyncAction } = fixture();
  const { button } = form();
  button.dataset = { id: 'target', title: 'Weekend' };
  const sent = [];
  api.pollDelete = async id => sent.push(id);
  api.confirm = opts => { assert.match(opts.bodyText, /Weekend/); return false; };
  await handleCommunitySyncAction('poll-delete', button);
  assert.deepEqual(sent, []);
  assert.equal(button.disabled, false);
  api.confirm = () => true;
  await handleCommunitySyncAction('poll-delete', button);
  assert.deepEqual(sent, ['target']);
});

test('活动开始时间和人数须有效，已满和已开始仍可取消自己的报名', async () => {
  const { form, api, errors, handleCommunitySyncAction } = fixture();
  const { box, button, enter } = form();
  let requests = 0;
  api.communityEventCreate = async () => requests++;
  enter('Meet');
  box.querySelector('#syncEventCap').value = '1.5';
  await handleCommunitySyncAction('event-create', button);
  box.querySelector('#syncEventWhen').value = '2000-01-01T00:00';
  await handleCommunitySyncAction('event-create', button);
  assert.equal(requests, 0);
  assert.deepEqual(errors.map(x => x[1]), ['sync.eventBadCap', 'sync.eventFuture']);
  const html = new Function('ui', 'esc', src.slice(src.indexOf('function eventSignupHtml('), src.indexOf('function eventsHtml(')) + 'return eventSignupHtml;')(String, String);
  const event = { capacity: 1, signupCount: 1, startsAt: '2099-01-01' };
  assert.match(html(event), /disabled.*sync.eventFull/);
  event.startsAt = '2000-01-01';
  assert.match(html(event), /disabled.*sync.eventStarted/);
  assert.match(html({ ...event, signedUpByMe: true }), /data-on="0" >sync.eventCancel/);
});

test('投票和活动失败提示去除桌面调用前缀，并翻译业务状态', async () => {
  const { form, api, errors, handleCommunitySyncAction } = fixture();
  const { button } = form();
  button.dataset = { poll: 'p1', option: 'a', id: 'e1', on: '1' };
  const fail = reason => async () => {
    throw Error("Error invoking remote method 'api:community': ForumApiError: " + reason);
  };
  api.pollVote = fail('poll closed');
  await handleCommunitySyncAction('poll-vote', button);
  assert.equal(errors.at(-1)[1], 'sync.actionFailsync.pollClosed');
  for (const [reason, key] of [['event full', 'sync.eventFull'], ['event already started', 'sync.eventStarted'], ['offline', 'offline']]) {
    api.communityEventSignup = fail(reason);
    await handleCommunitySyncAction('event-signup', button);
    assert.deepEqual(errors.at(-1).slice(0, 2), ['event-e1', 'sync.actionFail' + key]);
  }
});

test('投票失败就地提示，重试可提交完整多选且不超额', async () => {
  const { form, api, errors, handleCommunitySyncAction } = fixture();
  const { button, box } = form();
  button.dataset = { poll: 'p1', option: 'a' };
  api.pollVote = async () => { throw Error('offline'); };
  await handleCommunitySyncAction('poll-vote', button);
  assert.ok(errors.some(([key, msg, area]) => key === 'poll-p1' && msg.includes('offline') && area === box));
  assert.equal(button.disabled, false);
  button.dataset = { poll: 'p1', limit: '1' };
  box.querySelectorAll = sel => sel === 'input:checked' ? [{ value: 'a' }, { value: 'c' }] : [];
  const calls = [];
  api.pollVote = async (...args) => calls.push(args);
  await handleCommunitySyncAction('poll-vote', button);
  assert.equal(calls.length, 0);
  assert.equal(errors.at(-1)[1], 'sync.pollLimit1');
  button.dataset.limit = '2';
  await handleCommunitySyncAction('poll-vote', button);
  assert.deepEqual(calls, [['p1', ['a', 'c']]]);
});

test('核对直接回复时剔除删除占位，列表发生变化后避免使用旧值', async () => {
  const state = { me: {} };
  const api = { postThread: async () => ({ thread: [{ reply_to: 'p', deleted: true }, { reply_to: 'p' }, { reply_to: 'q' }] }) };
  const code = src.slice(src.indexOf('const replyCounts ='), src.indexOf('function postCardHtml('));
  const { reconcileReplies, visibleReplyCount } = new Function('state', 'window', code + 'return { reconcileReplies, visibleReplyCount };')(state, { chimera: { api } });
  await reconcileReplies('p');
  const count = n => visibleReplyCount({ id: 'p', replyCount: n });
  assert.equal(count(2), 1);
  assert.equal(count(3), 3);
  assert.equal(count(1), 1);
  api.postThread = async () => { throw Error('offline'); };
  await reconcileReplies('p');
  assert.equal(count(2), 2);
});
