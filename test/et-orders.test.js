'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { DevTools } = require('../lib/devTools');
const { EtOrders } = require('../lib/etOrders');

const receipt = (id, state = 'checks_passed', file = '/tmp/evidence.json') =>
  'order=' + id + ' state=' + state + ' passed=4 trials=0 human_review=1\nGoal local tests\nEvidence ' + file;

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-et-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const files = ['demo.test.js'];
  fs.writeFileSync(path.join(root, files[0]), 'initial');
  const log = [], calls = [];
  const dev = new DevTools({ getRoot: () => root, log: { append: row => log.push(row) },
    confirm: async () => true, backupDir: path.join(root, 'backup') });
  const workspace = '4'.repeat(64), ordersDir = path.join(root, 'orders');
  fs.mkdirSync(path.join(ordersDir, workspace), { recursive: true });
  const evidence = path.join(ordersDir, workspace, 'check-1.json');
  const record = {
    version: 1, workspace, order: 'check-1', phase: 'checks_passed', passed: 4,
    spec: { goal: 'local tests' }, plan: { tests: files, batches: [files], unmapped: [] },
    result: { tests: 1, batches: 1, ran: 1, passed: 4, failed: 0, unresolved: 0,
      partial: false, drift: false, unmapped: [], exit: 0 },
  };
  fs.writeFileSync(evidence, JSON.stringify(record));
  const orders = new EtOrders(dev, { ordersDir, locate: () => '/cli', run: async (cli, args, dir) => {
    calls.push({ cli, args, dir });
    if (args[0] === 'submit') return { code: 0, output: receipt(args[1]).split('\n')[0] };
    const phase = args.includes('--close') ? 'closed' : 'checks_passed';
    if (phase === 'closed') fs.writeFileSync(evidence, JSON.stringify({ ...record, phase }));
    return { code: 0, output: receipt(args[1], phase, evidence) };
  } });
  const order = { id: 'check-1', action: 'submit', files, goal: 'local tests', root };
  return { root, dev, orders, order, calls, log, evidence, record };
}

test('submit runs in the selected directory, then inspect and confirm the same receipt', async t => {
  const { root, orders, order, calls, log } = fixture(t);
  const close = { ...order, action: 'close' };
  const submit = await orders.perform(order);
  assert.equal(submit.state, 'submitted');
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
  orders.run = async () => ({ code: 1, output: 'et-dev: Local orders require a trusted terminal. Keep MCP operations in their existing boundary.' });
  assert.equal((await orders.perform(order)).state, 'terminal_required');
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
  const { orders, order, calls, evidence } = fixture(t);
  const explain = { ...order, action: 'explain' };
  const close = { ...order, action: 'close' };
  const good = receipt(order.id, 'checks_passed', evidence);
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

test('only complete matching evidence enables close and a changed file invalidates confirmation', async t => {
  const { orders, order, calls, evidence, record, dev } = fixture(t);
  const inspect = () => orders.perform({ ...order, action: 'explain' });
  const write = data => fs.writeFileSync(evidence, JSON.stringify(data));
  for (const patch of [{ ran: 0 }, { passed: 3 }, { failed: 1 }, { unresolved: 1 }, { unmapped: ['a'] },
    { partial: true }, { drift: true }, { tests: 2 }, { exit: 1 }]) {
    write({ ...record, result: { ...record.result, ...patch } });
    assert.equal((await inspect()).canClose, false);
  }
  for (const patch of [{ order: 'other' }, { workspace: 'b'.repeat(64) }, { phase: 'closed' },
    { spec: { goal: 'other' } }, { plan: { ...record.plan, batches: [[]] } }]) {
    write({ ...record, ...patch });
    assert.equal((await inspect()).canClose, false);
  }
  fs.writeFileSync(evidence, '{');
  assert.equal((await inspect()).canClose, false);
  const other = evidence + '.copy';
  fs.renameSync(evidence, other);
  assert.equal((await inspect()).canClose, false);
  fs.writeFileSync(other, JSON.stringify(record));
  fs.symlinkSync(other, evidence);
  assert.equal((await inspect()).canClose, false);
  fs.unlinkSync(evidence);
  write(record);
  const check = await inspect();
  assert.equal(check.canClose, true);
  assert.match(check.output, /batches=1\/1/);
  assert.match(check.output, /demo\.test\.js/);
  dev.confirm = async () => { write({ ...record, finished: 5 }); return true; };
  await assert.rejects(orders.perform({ ...order, action: 'close' }), /回执已变化/);
  assert.ok(calls.every(c => c.args.includes('--explain')));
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
  ctx.refreshDevTools = async () => tools++;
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
  assert.match($('devGitOut').innerHTML, /not a repo/);
  assert.equal($('devOrderFields').disabled, true);
});

test('workbench keeps drafts across tab eviction and prioritizes common tasks without duplicates', () => {
  const { ctx, $ } = renderer();
  ctx.resetDevProject('/work');
  ctx.devSetFile('draft.js', 'initial', 'hash');
  $('devEditor').value = 'unsaved';
  for (let i = 1; i <= 12; i++) ctx.devSetFile(i + '.js', '', 'hash');
  ctx.deskOpenFiles();
  assert.match($('deskFiles').innerHTML, /draft.js.*dev.unsaved/);
  assert.doesNotMatch($('deskFiles').innerHTML, /data-desk-file="1.js"/);
  ctx.devActivateTab('draft.js');
  assert.equal($('devEditor').value, 'unsaved');
  const presets = ['a', 'b', 'c', 'd', 'e', 'build', 'lint'].map(n => ({ label: n, command: 'npm run ' + n }));
  presets.push({ label: 'test', command: 'npm test' });
  ctx.deskTasks([{ name: 'custom', command: 'npm test' }], presets);
  const html = $('deskTasks').innerHTML;
  assert.equal(html.match(/data-task-run=/g).length, 5);
  assert.equal(html.match(/data-task-run="npm test"/g).length, 1);
  assert.match(html, /custom.*npm run lint.*npm run build/);
});

test('a late Git refresh keeps newer previews open and respects file states', async () => {
  const { ctx, dev, $ } = renderer();
  ctx.resetDevProject('/work');
  let finish;
  dev.gitStatus = () => new Promise(resolve => { finish = resolve; });
  dev.gitDiff = async rel => ({ code: 0, diff: rel + ' patch' });
  $('deskDiff').focus = () => {};
  const refresh = ctx.devGit();
  await ctx.deskPreview('a.js');
  finish({ branch: 'main', code: 0, files: [
    { xy: ' M', file: 'a.js' }, { xy: ' D', file: 'gone.js' }, { xy: '??', file: 'new.js' },
  ] });
  await refresh;
  assert.equal($('deskDiff').textContent, 'a.js patch');
  assert.match($('deskChanges').innerHTML, /data-desk-file="gone.js" disabled/);
  assert.match($('deskChanges').innerHTML, /data-desk-diff="gone.js"/);
  assert.doesNotMatch($('deskChanges').innerHTML, /data-desk-diff="new.js"/);
});

test('workbench discards delayed previews and tasks when switching projects', async () => {
  const { ctx, dev, $ } = renderer();
  ctx.resetDevProject('/old');
  let finishDiff, finishTasks;
  $('deskDiff').focus = () => {};
  dev.gitDiff = () => new Promise(resolve => { finishDiff = resolve; });
  dev.tasks = () => new Promise(resolve => { finishTasks = resolve; });
  const preview = ctx.deskPreview('a.js');
  const tasks = ctx.devLoadTasks();
  ctx.resetDevProject('/new');
  dev.tasks = async () => ({ root: '/new', presets: [{ command: 'new', label: 'new' }] });
  await ctx.devLoadTasks();
  finishDiff({ code: 0, diff: 'old patch' });
  finishTasks({ root: '/old', presets: [{ command: 'old', label: 'old' }] });
  await Promise.all([preview, tasks]);
  assert.equal($('deskDiff').textContent, '');
  assert.equal($('deskPreviewName').textContent, '');
  assert.match($('deskTasks').innerHTML, /new/);
  assert.doesNotMatch($('deskTasks').innerHTML, /old/);
});

test('PTY controls follow the session and keep input on failed or delayed delivery', async () => {
  const { ctx, dev, $ } = renderer();
  const input = $('devPtyInput');
  input.value = 'pwd';
  ctx.devPtyState(false);
  assert.ok(input.disabled && $('devPtySend').disabled && $('devPtyKill').disabled);
  assert.equal($('devPtyStart').disabled, false);
  await ctx.devSendPty();
  assert.equal(input.value, 'pwd');
  ctx.devPtyAdopt('pty-1');
  ctx.devPtyState(true);
  dev.ptyInput = async () => false;
  await ctx.devSendPty();
  assert.equal(input.disabled, false);
  assert.equal(input.value, 'pwd');
  assert.match($('devPtyMsg').textContent, /ptyNotSent/);
  ctx.devPtyState(true);
  dev.ptyInput = async () => { throw Error('IPC failed'); };
  await ctx.devSendPty();
  assert.equal(input.value, 'pwd');
  assert.match($('devPtyMsg').textContent, /IPC failed/);
  let deliver;
  const sent = [];
  dev.ptyInput = (id, data) => new Promise(resolve => { sent.push(data); deliver = resolve; });
  const pending = ctx.devSendPty();
  await ctx.devSendPty();
  assert.deepEqual(sent, ['pwd\r']);
  input.value = 'next';
  deliver(true);
  await pending;
  assert.equal(input.value, 'next');
  dev.ptyInput = async () => true;
  await ctx.devSendPty();
  assert.equal(input.value, '');
});

test('cancel retains the visible receipt and invalid lookups do not replace the project order', async () => {
  const { ctx, dev, $ } = renderer();
  const storage = new Map();
  ctx.localStorage = { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) };
  dev.root = async () => ({ root: '/work', hasCli: true });
  ctx.devList = ctx.devGit = () => {};
  await ctx.refreshDevTools();
  $('devOrderId').value = 'valid';
  dev.order = async p => ({ id: p.id, output: receipt(p.id), known: true, state: 'checks_passed', canClose: true });
  await ctx.runDevOrder('explain');
  dev.order = async () => ({ cancelled: true });
  await ctx.runDevOrder('close');
  assert.equal($('devOrderOut').textContent, receipt('valid'));
  assert.equal($('devClose').disabled, true);
  $('devOrderId').value = 'typo';
  dev.order = async p => ({ id: p.id, state: 'review', known: false, output: 'invalid order', canClose: false });
  await ctx.runDevOrder('explain');
  assert.equal($('devOrderOut').textContent, 'invalid order');
  ctx.resetDevProject('/elsewhere');
  assert.equal($('devOrderId').value, '');
  ctx.resetDevProject('/work');
  assert.equal($('devOrderId').value, 'valid');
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
    return { id: p.id, output: receipt(p.id), state: p.action === 'submit' ? 'submitted' : 'checks_passed', canClose: p.action === 'explain' };
  };
  await ctx.runDevOrder('submit');
  assert.equal(actions[0].files[0], 'demo.test.js');
  assert.equal(actions[0].root, '/work');
  assert.equal($('devClose').disabled, true);
  assert.equal($('devOrderMsg').textContent, 'dev.submitted');
  await ctx.runDevOrder('explain');
  assert.equal(actions[1].id, actions[0].id);
  assert.equal($('devClose').disabled, false);
  assert.match($('devOrderOut').textContent, /Evidence/);
  dev.order = async p => ({ id: p.id, output: 'et-dev: Local orders require a trusted terminal.', state: 'terminal_required', canClose: false });
  await ctx.runDevOrder('submit');
  assert.equal($('devOrderId').value, actions[0].id);
  assert.equal($('devClose').disabled, true);
  assert.equal($('devOrderMsg').textContent, 'dev.terminalRequired');
  ctx.devSetFile('unsaved', '', null);
  await ctx.runDevOrder('submit');
  assert.equal(actions.length, 2);
});

test('typed submissions use only the selected local checks with a complete confirmation', async t => {
  const { root, orders, order, calls, dev } = fixture(t);
  const prompts = [];
  dev.confirm = async p => { prompts.push(p.detail); return true; };
  await orders.perform({ ...order, files: [], changed: true, minPass: 7, timeout: 300, typecheck: true });
  assert.deepEqual(calls[0].args, ['submit', order.id, '--goal', order.goal, '--timeout', '300',
    '--changed', '--typecheck', '--min-pass', '7']);
  assert.deepEqual(prompts[0].split('\n').slice(0, 4), ['/cli', root, order.id, order.goal]);
  assert.match(prompts[0], /--timeout 300 --changed --typecheck --min-pass 7/);
  for (const p of ['demo.py', 'test_demo.py']) fs.writeFileSync(path.join(root, p), '');
  const repair = { ...order, files: ['test_demo.py'], repair: 'demo.py', steps: true, unittest: true };
  await orders.perform(repair);
  assert.deepEqual(calls[1].args.slice(-7), ['--unittest', '--repair', 'demo.py', '--reason', '--steps', '--min-pass', '1']);
  assert.match(prompts[1], /隔离副本试修：demo.py/);
  fs.writeFileSync(path.join(root, '.env'), 'private');
  for (const invalid of [{ timeout: 0 }, { timeout: '5' }, { timeout: 301 }, { minPass: 1.1 },
    { minPass: 0 }, { changed: true }, { changed: 'yes' }, { unittest: [] }, { files: ['.env'] },
    { files: [123] }, { steps: true }, { goal: '--help' }, { ...repair, typecheck: true }]) {
    await assert.rejects(orders.perform({ ...order, ...invalid }));
  }
  assert.equal(calls.length, 2);
  assert.equal(prompts.length, 2);
});

test('repair targets, read-only helpers and examples stay distinct and project-local', async t => {
  const { root, orders, order, calls } = fixture(t);
  for (const p of ['test_demo.py', 'demo.py', 'other.py', 'dep.py', 'cases.json', 'credentials.json']) {
    fs.writeFileSync(path.join(root, p), '');
  }
  const params = { ...order, files: ['test_demo.py'], repair: 'demo.py', reason: true,
    alsoRepair: 'other.py', context: ['dep.py'], contract: 'cases.json' };
  await orders.perform(params);
  assert.deepEqual(calls[0].args.slice(-8), ['--also-repair', 'other.py', '--context', 'dep.py',
    '--contract', 'cases.json', '--min-pass', '1']);
  for (const invalid of [{ repair: '' }, { context: ['demo.py'] }, { context: ['other.py'] },
    { context: ['test_demo.py'] }, { context: 'dep.py' }, { context: Array(6).fill('dep.py') },
    { contract: 'credentials.json' }, { contract: 'other.py' }, { alsoRepair: '../outside.py' },
    { alsoRepair: 'demo.py' }, { alsoRepair: 'cases.json' }]) {
    await assert.rejects(orders.perform({ ...params, ...invalid }));
  }
  assert.equal(calls.length, 1);
});

test('patch previews, partial batches, interruptions and stale orders always require review', async t => {
  const { orders, order, evidence, record } = fixture(t);
  const inspect = async (result) => {
    orders.run = async () => result;
    const r = await orders.perform({ ...order, action: 'explain' });
    assert.equal(r.canClose, false);
    await assert.rejects(orders.perform({ ...order, action: 'close' }));
    return r;
  };
  const diff = '--- a/demo.py\n+++ b/demo.py\n+pass\nReview before applying this exact patch: ' + 'c'.repeat(64) + '\n';
  const good = receipt(order.id, 'checks_passed', evidence);
  const patch = await inspect({ code: 0, output: diff + receipt(order.id, 'candidate').replace('passed=4', 'passed=-') });
  assert.equal(patch.state, 'candidate');
  assert.match(patch.output, /\+pass/);
  for (const output of [diff + good, good + '\n' + good, good + '\nEvidence ' + evidence]) {
    await inspect({ code: 0, output });
  }
  assert.equal((await inspect({ code: 2, output: 'et-dev: Receipt stale. Check changes' })).state, 'stale');
  assert.equal((await inspect({ code: 1, output: good, interrupted: true })).state, 'interrupted');
  fs.writeFileSync(evidence, JSON.stringify({ ...record, spec: { ...record.spec, min_pass: 5 } }));
  assert.equal((await inspect({ code: 0, output: good })).state, 'unverified');
  fs.writeFileSync(evidence, JSON.stringify({ ...record, phase: 'review',
    result: { ...record.result, failed: 2, unresolved: 1, partial: true, drift: true } }));
  const partial = await inspect({ code: 2, output: receipt(order.id, 'review', evidence) });
  assert.deepEqual(partial.stats, { tests: 1, batches: 1, ran: 1, passed: 4, failed: 2, unresolved: 1,
    unmapped: 0, partial: true, drift: true });
});

test('WSL startup warnings stay out of probe and receipt data, stderr-only failures remain visible', async t => {
  const { root, dev } = fixture(t);
  const orders = new EtOrders(dev);
  const probe = await orders.run(process.execPath, ['-e',
    "console.error('wsl: Failed to translate a path'); console.log('/home/dev\\nUbuntu')"], root);
  assert.equal(probe.output, '/home/dev\nUbuntu');
  const failure = await orders.run(process.execPath, ['-e',
    "console.error('et-dev: Receipt stale'); process.exitCode = 1"], root);
  assert.equal(failure.output, 'et-dev: Receipt stale');
  assert.equal(failure.code, 1);
});

test('Windows uses an explicit WSL distribution, project and fixed executable without a shell', async t => {
  const { connectWsl } = require('../lib/etWsl');
  const { root, orders, order, calls } = fixture(t);
  const exe = 'C:\\Windows\\System32\\wsl.exe', probes = [];
  const probe = async (file, args) => {
    assert.equal(file, exe);
    probes.push(args);
    return { code: 0, output: '/home/dev\nUbuntu' };
  };
  const unc = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\桌面 app';
  const wsl = await connectWsl(unc, probe, exe);
  assert.deepEqual(probes[0], ['--distribution', 'Ubuntu', '--cd', '/home/dev/桌面 app', '--exec',
    '/usr/bin/printenv', 'HOME', 'WSL_DISTRO_NAME']);
  assert.equal(wsl.ordersDir.local, '\\\\wsl.localhost\\Ubuntu\\home\\dev\\.local\\state\\et-dev\\orders');
  assert.equal(wsl.cli, '/home/dev/.local/bin/et-dev');
  assert.equal(probes[1].at(-1), wsl.cli);
  await assert.rejects(connectWsl('\\\\server\\share', probe, exe));
  await assert.rejects(connectWsl('\\\\wsl$\\Other\\project', probe, exe));
  await assert.rejects(connectWsl('C:\\git', async () => ({ code: 0, output: '/home/../../sys\nUbuntu' }), exe));
  await assert.rejects(connectWsl('C:\\git', async () => ({ code: 1, output: '' }), exe));
  const drive = await connectWsl('C:\\git repo', probe, exe);
  assert.deepEqual(drive.prefix, ['--distribution', 'Ubuntu', '--cd', 'C:\\git repo', '--exec']);
  orders.wsl = { ...drive, root };
  await orders.perform(order);
  assert.equal(calls[0].cli, exe);
  assert.deepEqual(calls[0].args.slice(0, 7), [...drive.prefix, wsl.cli, 'submit']);
  assert.equal(orders.status(root).wslDistro, 'Ubuntu');
  orders.reset();
  assert.equal(orders.status(root).wslDistro, undefined);
});

test('picker ignores stale projects and history isolates each project, transport and order', async () => {
  const { ctx, dev, $ } = renderer();
  ctx.resetDevProject('/work');
  let done;
  dev.fileIndex = () => new Promise(resolve => { done = resolve; });
  const pending = ctx.devPickTests();
  ctx.resetDevProject('/next');
  done({ root: '/work', files: ['old.test.js'] });
  await pending;
  assert.ok(!$('devTestChoices').innerHTML);
  const row = { root: '/next', kind: 'et-explain', order: 'latest', result: 'closed' };
  ctx.devOrderHistory([row, { ...row, result: 'submitted' }, { ...row, order: 'old', root: '/work' },
    { ...row, order: 'ignored', decision: 'cancelled' }, { ...row, order: 'other', wslDistro: 'Ubuntu' },
    { ...row, order: 'typo', known: false }]);
  assert.match($('devOrderHistory').innerHTML, /dev.done/);
  assert.match($('deskOrders').innerHTML, /data-desk-order="latest".*dev.done/);
  assert.doesNotMatch($('deskOrders').innerHTML, /dev.pendingReview|old|ignored|other|typo/);
  assert.doesNotMatch($('devOrderHistory').innerHTML, /dev.pendingReview|old|ignored|other|typo/);
  ctx.devChooseTests(Array.from({ length: 33 }, (_, i) => i + '.test.js'));
  assert.equal($('devTests').value, '');
  assert.equal($('devOrderMsg').textContent, 'dev.maxFiles');
});

test('opening the development pane checks Windows Git once, even without a project', async () => {
  const { ctx, api, dev, $ } = renderer();
  let calls = 0;
  ctx.refreshDevTools = async () => {};
  ctx.refreshEternaSections = () => {};
  api.workspaceBindings = async () => ({ bindings: [] });
  dev.ensureWindowsGit = async () => { calls++; return { skipped: true }; };
  $('devGitSetupRow').classList.contains = () => false;
  ctx.configureWindowsGit = async (enable, auto) => {
    assert.ok(enable && auto);
    await dev.ensureWindowsGit();
  };
  await ctx.refreshDevPane();
  await ctx.refreshDevPane();
  assert.equal(calls, 1);
});
