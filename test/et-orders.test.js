'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { DevTools } = require('../lib/devTools');
const { EtOrders } = require('../lib/etOrders');

const receipt = (id, state = 'checks_passed') =>
  'order=' + id + ' state=' + state + ' passed=4 trials=0 human_review=1\nGoal local tests\nEvidence /tmp/evidence.json';

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-et-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ['demo.test.js'];
  fs.writeFileSync(path.join(root, files[0]), 'initial');
  const log = [], calls = [];
  const dev = new DevTools({ getRoot: () => root, log: { append: row => log.push(row) },
    confirm: async () => true, backupDir: path.join(root, 'backup') });
  const orders = new EtOrders(dev, { locate: () => '/cli', run: async (cli, args, dir) => {
    calls.push({ cli, args, dir });
    return { code: 0, output: receipt(args[1], args.includes('--close') ? 'closed' : 'checks_passed') };
  } });
  const order = { id: 'check-1', action: 'submit', files, goal: 'local tests', root };
  return { root, dev, orders, order, calls, log };
}

test('submit runs in the selected directory, then inspect and confirm the same receipt', async t => {
  const { root, orders, order, calls, log } = fixture(t);
  const close = { ...order, action: 'close' };
  const submit = await orders.perform(order);
  assert.equal(submit.canClose, false);
  assert.deepEqual(calls[0], { cli: '/cli', dir: root,
    args: ['submit', 'check-1', 'demo.test.js', '--goal', 'local tests', '--timeout', '90'] });
  await assert.rejects(orders.perform(close));
  assert.equal((await orders.perform({ ...order, action: 'explain' })).canClose, true);
  assert.equal((await orders.perform(close)).state, 'closed');
  assert.deepEqual(calls.slice(1).map(c => c.args), ['--explain', '--explain', '--close'].map(flag =>
    ['accept', order.id, flag]));
  assert.deepEqual(log.map(r => r.kind), ['et-submit', 'et-explain', 'et-close']);
  await assert.rejects(orders.perform(close));
});

test('reject invalid files, wrong project, declined submissions and missing CLI', async t => {
  const { dev, orders, order, calls } = fixture(t);
  for (const bad of [{ files: [] }, { files: ['../outside'] }, { files: ['--foo'] },
    { goal: '' }, { root: '/elsewhere' }, { id: 'bad id' }, { action: 'apply' }]) {
    await assert.rejects(orders.perform({ ...order, ...bad }));
  }
  dev.confirm = async () => false;
  assert.equal((await orders.perform(order)).cancelled, true);
  orders.locate = () => null;
  await assert.rejects(orders.perform(order));
  assert.equal(calls.length, 0);
});

test('human review, changed, failed, empty and mismatched evidence cannot be closed', async t => {
  const { orders, order, calls } = fixture(t);
  const explain = { ...order, action: 'explain' };
  const close = { ...order, action: 'close' };
  const good = receipt(order.id);
  for (const output of [receipt(order.id, 'review'), good.split('\n')[0], receipt('other'),
    good.replace('passed=4', 'passed=0'), '']) {
    orders.run = async () => ({ code: 0, output });
    assert.equal((await orders.perform(explain)).canClose, false);
    await assert.rejects(orders.perform(close));
  }
  orders.run = async () => ({ code: 1, output: good });
  assert.equal((await orders.perform(explain)).canClose, false);
  orders.run = async () => ({ code: 0, output: good });
  await orders.perform(explain);
  orders.run = async (_, args) => { calls.push(args); return { code: 0, output: good + '.changed' }; };
  await assert.rejects(orders.perform(close));
  assert.deepEqual(calls, [['accept', order.id, '--explain']]);
});

test('isolated Python repair is opt-in and never applies changes', async t => {
  const { orders, order, root, calls } = fixture(t);
  for (const p of ['test_demo.py', 'demo.py']) fs.writeFileSync(path.join(root, p), '');
  await orders.perform({ ...order, files: ['test_demo.py'], repair: 'demo.py' });
  assert.deepEqual(calls[0].args.slice(-4), ['--repair', 'demo.py', '--min-pass', '1']);
  assert.equal(calls[0].args.includes('--apply'), false);
});

test('editor compares the original snapshot before and after confirmation, backs up before writing', async t => {
  const { root, dev, order } = fixture(t);
  const [rel] = order.files, file = path.join(root, rel);
  const { sha256 } = dev.readFile(rel);
  assert.ok(sha256);
  await assert.rejects(dev.writeFile(rel, 'changed', null, root));
  await assert.rejects(dev.writeFile(rel, 'changed', sha256, '/other'));
  dev.confirm = async () => { fs.writeFileSync(file, 'external'); return true; };
  await assert.rejects(dev.writeFile(rel, 'changed', sha256, root));
  assert.equal(fs.readFileSync(file, 'utf8'), 'external');
  dev.confirm = async () => true;
  const r = await dev.writeFile(rel, 'edited', dev.readFile(rel).sha256, root);
  assert.equal(fs.readFileSync(r.backup, 'utf8'), 'external');
  assert.equal(dev.readFile(rel).content, 'edited');
  assert.equal((await dev.writeFile('new.txt', 'ok', null, root)).written, true);
});

const src = fs.readFileSync(path.join(__dirname, '../renderer/renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../renderer/index.html'), 'utf8');

function renderer() {
  const elements = new Map(), state = {}, dev = { callLog: async () => [] };
  const $ = id => {
    assert.ok(html.includes('id="' + id + '"'), 'missing element ' + id);
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', removeAttribute() {},
      querySelectorAll: () => [], classList: { toggle() {}, add() {}, remove() {} } });
    return elements.get(id);
  };
  const api = {}, window = { chimera: { api, dev }, confirm: () => false };
  const ctx = vm.createContext({ $, window, state, esc: String, ui: String, uiFmt: String,
    crypto: { randomUUID: () => 'abc' } });
  const a = src.indexOf('let devPaneEpoch = 0;');
  const b = src.indexOf('// Device probes never');
  assert.ok(a > 0 && b > a);
  vm.runInContext(src.slice(a, src.indexOf('\n}\n', a) + 2) + '\n' +
    src.slice(b, src.indexOf('(function wireDevTools()', b)), ctx);
  return { $, window, dev, api, state, ctx };
}

test('no device bindings or a failed request still starts local development and receipts', async () => {
  const { ctx, api, state, $ } = renderer();
  let tools = 0, sections = 0;
  ctx.refreshDevTools = () => tools++;
  ctx.refreshEternaSections = () => sections++;
  state.devWsId = 'old';
  api.workspaceBindings = async () => ({ bindings: [{ id: 'old', unlinkedTs: 1 }] });
  await ctx.refreshDevPane();
  assert.equal(state.devWsId, null);
  assert.match($('devWsBar').innerHTML, /dev.wsNone/);
  api.workspaceBindings = async () => { throw new Error('offline'); };
  await ctx.refreshDevPane();
  assert.match($('devWsBar').innerHTML, /offline/);
  assert.equal(tools, 2);
  assert.equal(sections, 2);
});

test('project switch drops old results, clears editor, reports Git errors and disables unavailable orders', async () => {
  const { ctx, dev, $ } = renderer();
  let done;
  ctx.resetDevProject('/old');
  ctx.devSetFile('old.js', 'text', 'sha');
  $('devOrderOut').textContent = 'old';
  dev.read = () => new Promise(resolve => { done = resolve; });
  const stale = ctx.devOpen('late.js');
  dev.root = async () => ({ root: '/new', hasCli: false });
  dev.list = async () => ({ root: '/new', rel: '.', entries: [] });
  dev.gitStatus = async () => ({ code: 128, stderr: 'not a repo' });
  dev.gitDiff = async () => ({ code: 0 });
  await ctx.refreshDevTools();
  done({ rel: 'late.js', content: 'late', sha256: 'abc' });
  await stale;
  assert.equal($('devEditor').value, '');
  assert.equal($('devOrderOut').textContent, '');
  assert.equal($('devCurrentRoot').textContent, '/new');
  assert.match($('devGitOut').textContent, /not a repo/);
  assert.equal($('devOrderFields').disabled, true);
});

test('orders use dev IPC and a reviewed receipt controls the close button', async () => {
  const { ctx, dev, $ } = renderer();
  dev.root = async () => ({ root: '/work', hasCli: true });
  ctx.devList = ctx.devGit = () => {};
  await ctx.refreshDevTools();
  $('devTests').value = 'demo.test.js';
  $('devGoal').value = 'local tests';
  const actions = [];
  dev.order = async p => {
    actions.push(p);
    return { id: p.id, output: receipt(p.id), state: 'checks_passed', canClose: p.action === 'explain' };
  };
  await ctx.runDevOrder('submit');
  assert.equal(actions[0].files[0], 'demo.test.js');
  assert.equal(actions[0].root, '/work');
  assert.equal($('devClose').disabled, true);
  await ctx.runDevOrder('explain');
  assert.equal(actions[1].id, actions[0].id);
  assert.equal($('devClose').disabled, false);
  assert.match($('devOrderOut').textContent, /Evidence/);
  ctx.devSetFile('unsaved', '', null);
  await ctx.runDevOrder('submit');
  assert.equal(actions.length, 2);
});
