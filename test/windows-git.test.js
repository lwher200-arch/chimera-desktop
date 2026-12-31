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
  dev.windows = { findGit: () => null, gitArgs, gitEnv };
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
