'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path').win32;
const { findGit, gitEnv, gitArgs, download } = require('../lib/windowsGit');
const { DevTools } = require('../lib/devTools');
const { wslPrefix, managed } = require('../lib/etWsl');

const root = 'D:\\工作区\\project one';
const local = 'C:\\Users\\测试\\AppData\\Local';
const desktop = v => path.join(local, 'GitHubDesktop', 'app-' + v, 'resources', 'app', 'git', 'cmd', 'git.exe');
function disk(files, versions = []) {
  return {
    readdirSync: () => versions.map(v => 'app-' + v),
    statSync: file => ({ isFile: () => files.includes(file) }),
    realpathSync: file => file,
  };
}

test('Windows ignores stale, relative and project Git paths and handles Desktop upgrades', () => {
  const env = { Path: '.;D:\\old\\Git\\cmd;' + root + ';' + root + '\\bin', LOCALAPPDATA: local };
  const files = [path.join(root, 'git.exe'), path.join(root, 'bin', 'git.exe'), desktop('3.9'), desktop('3.10')];
  const fs = disk(files, ['3.10', '3.9', '3.12', '3.8-beta']);
  assert.equal(findGit(root, null, env, fs), desktop('3.10'));
  files.push(desktop('3.12'));
  assert.equal(findGit(root, null, env, fs), desktop('3.12'));
  assert.equal(findGit(root, null, env, disk(files.slice(0, 2))), null);
});

test('Windows prefers configured Git, then standard installs, and leaves global Path alone', () => {
  const env = { PATH: '"C:\\Custom Git\\cmd";C:\\Windows', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: local };
  const custom = 'C:\\Custom Git\\cmd\\git.exe';
  const standard = 'C:\\Program Files\\Git\\cmd\\git.exe';
  const user = path.join(local, 'Programs', 'Git', 'cmd', 'git.exe');
  for (const files of [[custom, standard, user], [standard, user], [user]]) {
    assert.equal(findGit(root, null, env, disk(files)), files[0]);
  }
  const child = gitEnv(standard, env);
  assert.equal(child.Path, path.dirname(standard) + ';' + env.PATH);
  assert.equal(child.PATH, undefined);
  assert.equal(env.Path, undefined);
  assert.equal(child.NoDefaultCurrentDirectoryInExePath, '1');
});

test('Git arguments stay separate, shell expressions stay in cmd', () => {
  assert.deepEqual(gitArgs('Git.exe status  --short'), ['status', '--short']);
  assert.deepEqual(gitArgs('git diff -- "中文  filename"'), ['diff', '--', '中文  filename']);
  for (const s of ['git status && dir', 'git log | more', 'git log > log', 'git show %REF%', 'git "broken', 'gitk']) {
    assert.equal(gitArgs(s), null);
  }
  assert.deepEqual(wslPrefix(root, managed), ['--distribution', managed, '--user', 'chimera', '--cd', root, '--exec']);
  assert.deepEqual(wslPrefix('\\\\wsl.localhost\\Ubuntu\\home\\dev', managed),
    ['--distribution', 'Ubuntu', '--cd', '/home/dev', '--exec']);
});

function fixture(confirm) {
  const dev = new DevTools({ getRoot: () => __dirname, confirm, log: { append() {} }, gitDir: local, fetchGit: async () => {} });
  dev.windows = { inspectPath: async () => ({}), findGit: () => null, gitArgs, gitEnv,
    portableExe: base => path.join(base, 'MinGit', 'cmd', 'git.exe'), configurePath: async () => 'changed' };
  return dev;
}

test('WSL Git uses the exact same executable, distro and cwd for terminal and panel', async () => {
  const dev = fixture(assert.fail);
  dev.getWsl = r => ({ exe: 'C:\\Windows\\System32\\wsl.exe', prefix: wslPrefix(r, 'Ubuntu') });
  const result = await dev.terminalTarget(root, 'git status --short');
  assert.deepEqual(result, dev.gitTarget(root, ['status', '--short']));
  assert.deepEqual(result.args, ['--distribution', 'Ubuntu', '--cd', root, '--exec', '/usr/bin/git', 'status', '--short']);
  assert.equal(result.shell, undefined);
  assert.equal(result.env.Path, 'C:\\Windows\\System32');
});

test('no Git download for passive status, non-Git commands, blocked or cancelled commands', async () => {
  const prompts = [];
  const dev = fixture(async r => { prompts.push(r.kind); return false; });
  dev.windows.installGit = assert.fail;
  assert.match((await dev.gitStatus()).stderr, /git status/);
  assert.equal((await dev.terminalTarget(root, 'echo hello')).shell, true);
  assert.ok((await dev.runCommand('git push')).blocked);
  assert.ok((await dev.runCommand('git status')).cancelled);
  assert.ok((await dev.runCommand('git status', { confirmedViaQueue: true })).cancelled);
  assert.deepEqual(prompts, ['run', 'install-git']);
});

test('a confirmed first run provisions Git once and resolves the installed path on later starts', async () => {
  const dev = fixture(async () => true);
  const git = path.join(local, 'MinGit', 'cmd', 'git.exe');
  let installs = 0;
  dev.windows.installGit = async () => { installs++; return git; };
  const targets = await Promise.all(['git status', 'git diff'].map(cmd => dev.terminalTarget(dev.root(), cmd)));
  assert.equal(installs, 1);
  assert.ok(targets.every(t => t.file === git && !t.shell));
  const next = fixture(assert.fail);
  next.windows.findGit = () => git;
  assert.equal((await next.terminalTarget(root, 'git status')).file, git);
  assert.ok((await next.terminalTarget(root, 'git status && git diff')).env.Path.startsWith(path.dirname(git)));
});

test('incomplete or unsuccessful MinGit download fails before extraction', async () => {
  await assert.rejects(download(async () => ({ ok: false, status: 503 })), /503/);
  await assert.rejects(download(async () => ({ ok: true, body: [Buffer.from('bad')] })), /校验失败/);
});

test('cancelling the first Git command during download leaves PATH alone', async () => {
  const dev = fixture(async () => true);
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  dev.windows.installGit = (_base, _fetch, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    ready();
  });
  dev.windows.configurePath = assert.fail;
  const result = dev.runCommand('git --version', { runId: 'first' });
  await started;
  assert.ok(dev.cancelRun('first'));
  assert.ok((await result).cancelled);
  assert.equal(dev.cancelRun('first'), false);
});

test('undo only requests removal after confirmation and never installs Git', async () => {
  let allow = false;
  const dev = fixture(async r => { assert.equal(r.kind, 'undo-git'); return allow; });
  dev.windows.installGit = assert.fail;
  const calls = [];
  dev.windows.configurePath = async (...args) => { calls.push(args); return 'changed'; };
  assert.ok((await dev.configureGit(false)).cancelled);
  assert.deepEqual(calls, []);
  allow = true;
  assert.equal((await dev.configureGit(false)).status, 'changed');
  assert.deepEqual(calls, [[local, false, {}]]);
});

test('rejects non-local paths and PATH separators before invoking Windows', async () => {
  const { updatePath } = require('../lib/windowsGitPath');
  for (const dir of ['relative', '\\\\host\\share', 'C:\\abc;D:\\def', 'C:\\%variable%', 'C:\\a\nb']) {
    await assert.rejects(updatePath(dir, true), /不能加入 PATH/);
  }
});

test('the setup button supports cancellation and releases its run ID', async () => {
  const dev = fixture(async () => true);
  dev.windows.configurePath = assert.fail;
  dev.windows.installGit = async (_base, _fetch, signal) => {
    assert.ok(dev.cancelRun('configure-git'));
    signal.throwIfAborted();
  };
  assert.deepEqual(await dev.configureGit(true), { cancelled: true });
  assert.equal(dev.cancelRun('configure-git'), false);
});

test('the terminal cancel click gets through while project controls are locked', async () => {
  const renderer = require('node:fs').readFileSync(require.resolve('../renderer/renderer.js'), 'utf8');
  const start = renderer.indexOf("pane.addEventListener('click', async", renderer.indexOf("$('devConfigureGit').addEventListener"));
  const end = renderer.indexOf('\n  });', start);
  const calls = [];
  let click;
  require('node:vm').runInNewContext(renderer.slice(start, end + 6), {
    pane: { addEventListener(_type, fn) { click = fn; } },
    devSwitching: true, devActiveRunId: 'configure-git',
    window: { chimera: { dev: { runCancel: async id => calls.push(id) } } },
  });
  await click({ target: { closest() { return { id: 'devRunCancelBtn' }; } } });
  assert.deepEqual(calls, ['configure-git']);
});

test('automatic setup without a project repairs missing login Git despite a workbench fallback', async () => {
  const calls = [];
  const dev = fixture(async r => { assert.match(r.detail, /当前用户 PATH/); return true; });
  dev.getRoot = () => null;
  dev.windows.findGit = () => 'GitHubDesktop';
  dev.windows.installGit = async base => calls.push(base);
  dev.windows.configurePath = async (_, enable) => { calls.push(enable); return 'changed'; };
  assert.equal((await dev.configureGit(true, undefined, true)).status, 'changed');
  assert.deepEqual(calls, [local, true]);
});

test('existing login Git or a previous opt-out suppresses automatic provisioning', async () => {
  const dev = fixture(assert.fail);
  dev.windows.installGit = dev.windows.configurePath = assert.fail;
  const file = path.join(local, 'Git', 'cmd', 'git.exe');
  dev.windows.inspectPath = async () => ({ file });
  dev.windows.findGit = () => file;
  assert.deepEqual(await dev.configureGit(true, undefined, true), { file, status: 'present' });
  dev.windows.inspectPath = async () => ({ disabled: true });
  assert.deepEqual(await dev.configureGit(true, undefined, true), { skipped: true });
});

test('admin installs under Program Files and can relink an existing system Git without a download', async () => {
  const dev = fixture(async r => { assert.match(r.detail, /所有用户/); return true; });
  const plan = { machine: true, programs: 'C:\\Program Files' };
  const base = path.join(plan.programs, 'ChimeraGit', 'git-tools');
  dev.windows.inspectPath = async () => plan;
  dev.windows.installGit = async dir => assert.equal(dir, base);
  dev.windows.configurePath = async (dir, enable, p) => {
    assert.equal(dir, base);
    assert.ok(enable && p.machine);
    return 'changed';
  };
  assert.equal((await dev.configureGit(true)).file, dev.windows.portableExe(base));
  plan.installed = path.join(plan.programs, 'Git', 'cmd', 'git.exe');
  dev.windows.installGit = assert.fail;
  assert.equal((await dev.configureGit(true)).file, plan.installed);
});

test('limited account cannot undo an all-users PATH change', async () => {
  const dev = fixture(assert.fail);
  dev.windows.inspectPath = async () => ({ needsAdmin: true });
  dev.windows.configurePath = assert.fail;
  await assert.rejects(dev.configureGit(false), /管理员/);
});
