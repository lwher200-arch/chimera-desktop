'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { AppUpdater, sha256Hex } = require('../lib/appUpdater');
const { BugLog } = require('../lib/bugLog');

const manifest = { version: '0.3.53', asarUrl: 'https://forum.coldhao.win/app.asar', sha256: 'a'.repeat(64) };
const timeout = () => { throw new DOMException('timeout', 'TimeoutError'); };
function setup(fetch, opts = {}) {
  const calls = [], errors = [];
  let base = 'https://forum.coldhao.win';
  const resolver = {
    getBase: () => base,
    async reportFailure() { base = 'http://127.0.0.1:8899'; },
  };
  const updater = new AppUpdater({
    currentVersion: '0.3.52', resolver, ...opts,
    bugLog: { error: (...args) => errors.push(args) },
    fetch(url, { signal }) { calls.push({ url, signal }); return fetch(calls.length); },
  });
  return { updater, calls, errors, resolver };
}

test('首选线路超时后只在已切换的新线路重试，使用独立超时信号', async () => {
  const { updater, calls, errors } = setup(n => n === 1 ? timeout() : Response.json(manifest));
  assert.equal((await updater.checkForUpdates()).available, true);
  assert.deepEqual(calls.map(c => c.url), [
    'https://forum.coldhao.win/desktop-update.json',
    'http://127.0.0.1:8899/desktop-update.json',
  ]);
  assert.notEqual(calls[0].signal, calls[1].signal);
  assert.equal(errors.length, 0);
});

test('两条线路都超时只记一次失败，线路没切换时不重试', async () => {
  const { updater, calls, errors, resolver } = setup(timeout);
  assert.equal((await updater.checkForUpdates()).reason, 'check-failed');
  assert.equal(calls.length, 2);
  assert.equal(errors.length, 1);
  resolver.reportFailure = async () => null;
  assert.equal((await updater.checkForUpdates()).reason, 'check-failed');
  assert.equal(calls.length, 3);
});

test('HTTP 错误、清单损坏和域名拒绝不触发切线', async () => {
  for (const response of [new Response('', { status: 503 }), new Response('{'),
    Response.json({}), Response.json({ ...manifest, asarUrl: 'https://example.invalid/a' })]) {
    const { updater, calls, resolver } = setup(() => response);
    assert.equal((await updater.checkForUpdates()).reason, 'check-failed');
    assert.equal(calls.length, 1);
    assert.equal(resolver.getBase(), 'https://forum.coldhao.win');
  }
});

test('探测途中关闭自动更新停止重试，已关闭时手动检查仍可切线', async () => {
  const { updater, calls, resolver } = setup(timeout);
  const switchBase = resolver.reportFailure;
  resolver.reportFailure = async () => { await switchBase(); updater.setEnabled(false); };
  assert.equal((await updater.checkForUpdates()).reason, 'disabled');
  assert.equal(calls.length, 1);
  const manual = setup(n => n === 1 ? timeout() : Response.json(manifest), { enabled: false });
  assert.equal((await manual.updater.checkForUpdates({ manual: true })).available, true);
});

function temp(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'chimera-updater-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function lockedUpdate(t, code = 'EPERM') {
  const userDataDir = temp(t), jobs = [];
  const appAsarPath = path.join(userDataDir, 'app.asar');
  fs.writeFileSync(appAsarPath, 'old');
  const { updater } = setup(timeout, {
    userDataDir, appAsarPath,
    fsOrig: { ...fs, renameSync() { throw Object.assign(new Error('locked'), { code }); } },
    scheduleSwap(job) { jobs.push(job); return true; },
  });
  fs.mkdirSync(updater.updatesDir, { recursive: true });
  fs.writeFileSync(updater.pendingManifest, JSON.stringify({ ...manifest, sha256: sha256Hex('new') }));
  fs.writeFileSync(updater.pendingAsar, 'new');
  return { updater, jobs, appAsarPath };
}

test('Windows 正常退出只安排一次换版，保留备份并且不重开', async t => {
  const { updater, jobs, appAsarPath } = lockedUpdate(t);
  assert.equal(updater.applyPendingUpdate({ quitting: true }), true);
  assert.equal(updater.applyPendingUpdate({ quitting: true }), true);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].args, null);
  assert.equal(jobs[0].parent, process.pid);
  assert.equal(fs.readFileSync(appAsarPath, 'utf8'), 'old');
  assert.equal(await require('../lib/winAsarSwap').swapAfterExit({ ...jobs[0], parent: 0 }), true);
  assert.equal(fs.readFileSync(appAsarPath, 'utf8'), 'new');
  assert.equal(fs.readFileSync(appAsarPath + '.bak', 'utf8'), 'old');
  assert.equal(fs.existsSync(updater.pendingAsar) || fs.existsSync(updater.pendingManifest), false);
});

test('Windows 手动重启保留启动参数，关闭自动更新时不会在退出时自动换版', t => {
  for (const code of ['EBUSY', 'EACCES', 'EXDEV']) {
    const { updater, jobs } = lockedUpdate(t, code);
    updater.enabled = false;
    assert.equal(updater.applyPendingUpdate({ quitting: true }), false);
    assert.equal(updater.applyPendingUpdate({ manual: true }), true);
    updater.applyPendingUpdate({ quitting: true });
    assert.equal(jobs.length, 1);
    assert.deepEqual(jobs[0].args, process.argv.slice(1));
  }
});

test('Windows 等待退出期间安装包、备份、暂存或清单变动均中止换版', async t => {
  for (const key of ['target', 'backup', 'pending', 'manifest']) {
    const { updater, jobs, appAsarPath } = lockedUpdate(t);
    updater.applyPendingUpdate({ quitting: true });
    const file = key === 'backup' ? appAsarPath + '.bak' : jobs[0][key];
    fs.writeFileSync(file, key === 'manifest' ? JSON.stringify(manifest) : 'changed');
    assert.equal(await require('../lib/winAsarSwap').swapAfterExit({ ...jobs[0], parent: 0 }), false);
    assert.equal(fs.readFileSync(appAsarPath, 'utf8'), key === 'target' ? 'changed' : 'old');
    assert.equal(updater.hasPendingUpdate(), true);
    assert.equal(fs.readdirSync(path.dirname(appAsarPath)).some(x => x.endsWith('.tmp')), false);
  }
});

test('设置页三个接口只显示磁盘上存在的新版，禁止同版覆盖和降级', t => {
  const userDataDir = temp(t);
  const appAsarPath = path.join(userDataDir, 'app.asar');
  fs.writeFileSync(appAsarPath, 'installed');
  const { updater } = setup(timeout, { userDataDir, appAsarPath });
  const handlers = {};
  const code = fs.readFileSync(require.resolve('../main.js'), 'utf8');
  const store = { state: { updater: { stagedVersion: '0.3.40' } }, update(fn) { fn(this.state); } };
  vm.runInNewContext(code.slice(code.indexOf("ipcMain.handle('api:update-staged'"), code.indexOf('// ---- 工作区绑定')), {
    updater, store, app: { getVersion: () => updater.currentVersion },
    ipcMain: { handle(name, handler) { handlers[name] = handler; } },
  });
  t.after(() => updater.stopPeriodicCheck());
  const check = expected => {
    for (const name of ['api:update-staged', 'api:update-auto', 'api:update-set-auto']) {
      assert.equal(handlers[name](null, true).stagedVersion, expected, name);
    }
  };
  check(null);
  fs.mkdirSync(updater.updatesDir, { recursive: true });
  for (const version of ['0.3.40', '0.3.52', '0.3.53']) {
    fs.writeFileSync(updater.pendingManifest, JSON.stringify({ version, sha256: sha256Hex('pending') }));
    fs.writeFileSync(updater.pendingAsar, 'pending');
    const newer = version === '0.3.53';
    check(newer ? version : null);
    assert.equal(updater.applyPendingUpdate({ manual: true }), newer);
    assert.equal(fs.readFileSync(appAsarPath, 'utf8'), newer ? 'pending' : 'installed');
  }
  check(null);
});

test('同一毫秒的日志跨批次和重启均不遗漏，上传期间新增的记录留到下次', t => {
  const file = path.join(temp(t), 'bug.log');
  const log = new BugLog({ file });
  const ts = new Date().toISOString();
  const append = summary => fs.appendFileSync(file, JSON.stringify({ ts, summary }) + '\n');
  append('a'); append('b');
  const first = log.readNewerThanCursor(1);
  append('c');
  assert.ok(log.markUploaded(ts, first));
  const reopened = new BugLog({ file });
  const rest = reopened.readNewerThanCursor();
  assert.deepEqual(rest.map(e => e.summary), ['b', 'c']);
  assert.ok(reopened.markUploaded(ts, rest));
  assert.deepEqual(reopened.readNewerThanCursor(), []);
  append('d');
  assert.deepEqual(reopened.readNewerThanCursor().map(e => e.summary), ['d']);
});
