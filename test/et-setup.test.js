'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setupProject, orderCommand } = require('../lib/etSetup');

const root = 'C:\\项目 Demo';
const project = '/mnt/c/项目 Demo';
const home = '/home/dev';
const exe = 'C:\\Windows\\System32\\wsl.exe';
const scoped = /^DEVSPACE_CONFIG_DIR=\/home\/dev\/\.config\/chimera-desktop\/et-projects\/[0-9a-f]{64}$/;
function fixture(opts = {}) {
  const calls = [], prompts = [];
  let active = root;
  const session = {
    dev: {
      root: () => active,
      confirm: async prompt => {
        prompts.push(prompt);
        if (opts.switch) active = 'D:\\another';
        return opts.approve !== false;
      },
    },
    platform: 'win32', exe, prepare: null,
    run: async (file, args, cwd) => {
      assert.equal(file, exe);
      assert.equal(cwd, root);
      const [cmd, ...params] = args.slice(args.indexOf('--exec') + 1);
      const out = (output = '', code = 0) => ({ code, output });
      const json = obj => out(JSON.stringify(obj));
      calls.push([cmd, ...params]);
      if (cmd === '/usr/bin/printenv') return out(home + '\nUbuntu');
      assert.deepEqual(args.slice(0, 5), ['--distribution', 'Ubuntu', '--cd', root, '--exec']);
      if (cmd === '/usr/bin/pwd') return out(opts.dir ?? project);
      if (cmd === '/usr/bin/git') return out(opts.repo ?? opts.dir ?? project);
      if (cmd === '/usr/bin/test') {
        if (params[0] === '-d') return out('', (params[1].includes('/et-projects/') ? opts.scoped : opts.global) ? 0 : 1);
        return out('', opts.missing && params[1].endsWith('/et-dev') ? 1 : 0);
      }
      if (cmd === home + '/.local/bin/et-dev') return out();
      assert.equal(cmd, '/usr/bin/env');
      const [env, node, cli, action, ...rest] = params;
      assert.equal(node, home + '/.local/share/xm001/devspace-current/bin/node');
      assert.equal(cli, path.posix.dirname(node) + '/eternatide.js');
      if (action === 'init') {
        assert.match(env, scoped);
        assert.deepEqual(rest, ['--local', '--yes', '--roots', project, '--json']);
        return json({ status: 'configured', mode: 'local', allowed_roots: opts.allowed ?? [project] });
      }
      assert.equal(action, 'project');
      assert.deepEqual(rest, ['files', '--limit', '1']);
      return json(opts.bad ? { files: [], detail: 'private' } : { files: [], snapshot: 's1' });
    },
  };
  return { calls, prompts, session, start: () => setupProject(root, session) };
}

test('WSL setup pins distro, uses a single canonical root and verifies with the new configuration', async () => {
  const f = fixture();
  const result = await f.start();
  assert.equal(result.installed, false);
  assert.equal(result.wsl.distro, 'Ubuntu');
  assert.match(f.prompts[0].detail, /Ubuntu/);
  assert.ok(f.prompts[0].detail.includes(project));
  const actions = f.calls.filter(c => c[0] === '/usr/bin/env');
  assert.deepEqual(actions.map(a => a[4]), ['init', 'project']);
  assert.equal(actions[0][1], actions[1][1]);
});

test('rejects broad and non-repository paths before confirmation', async () => {
  for (const opts of [{ dir: '/' }, { dir: home }, { dir: '/tmp/a,b' }, { dir: '/repo\n' }, { repo: '/mnt/c' }]) {
    const f = fixture(opts);
    await assert.rejects(f.start(), /Git/);
    assert.equal(f.prompts.length, 0);
  }
});

test('cancellation and project switches cannot trigger installation or authorization', async () => {
  for (const change of [false, true]) {
    const f = fixture({ missing: true, switch: change, approve: change });
    f.session.getToken = () => assert.fail('unexpected download');
    if (change) await assert.rejects(f.start(), /已切换/);
    else assert.deepEqual(await f.start(), { cancelled: true });
    assert.ok(!f.calls.some(([cmd]) => /python|env$/.test(cmd) && !cmd.endsWith('printenv')));
  }
});

function emptyCache(t) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-setup-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => temp);
  const old = process.env.LOCALAPPDATA;
  if (process.platform === 'win32') {
    process.env.LOCALAPPDATA = temp;
    t.after(() => { if (old) process.env.LOCALAPPDATA = old; else delete process.env.LOCALAPPDATA; });
  }
  const dir = path.join(temp, ...(process.platform === 'win32' ? [] : ['.cache']), 'EternaTide');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('invalid cache triggers automatic download only after confirmation and login', async t => {
  const dir = emptyCache(t);
  fs.writeFileSync(path.join(dir, 'et-dev-linux-x64.pyz'), 'invalid');
  const f = fixture({ missing: true });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push({ url, opts });
    return new Response('expired', { status: 401 });
  });
  await assert.rejects(f.start(), /请登录/);
  assert.equal(requests.length, 0);
  f.session.getToken = () => 'test-only';
  await assert.rejects(f.start(), /请登录/);
  assert.equal(requests.length, 1);
  const [{ url, opts }] = requests;
  assert.match(url, /^https:\/\/forum\.coldhao\.win\/uploads\/[a-f0-9]{32}$/);
  assert.equal(opts.redirect, 'error');
  assert.equal(opts.credentials, 'omit');
  assert.equal(opts.headers.Authorization, 'Bearer test-only');
  assert.match(f.prompts[0].detail, /自动下载/);
  assert.ok(!f.calls.some(([cmd]) => cmd.includes('python')));
});

test('wrong content length, truncated body and network errors leave no partial files', async t => {
  const dir = emptyCache(t);
  const f = fixture({ missing: true });
  f.session.getToken = () => 'test-only';
  const responses = [
    new Response('test', { headers: { 'content-length': '999999999' } }),
    new Response('test'),
    new Response('moved', { status: 302 }),
  ];
  t.mock.method(globalThis, 'fetch', async () => {
    if (!responses.length) throw Error('private details');
    return responses.shift();
  });
  for (const msg of [/校验失败/, /校验失败/, /下载.*失败/, /下载.*失败/]) {
    await assert.rejects(f.start(), msg);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.ok(!f.calls.some(([cmd]) => cmd.includes('python')));
});

test('hash and size checks reject truncated, oversized and modified streams', async () => {
  const { verified } = require('../lib/etDownload');
  const expected = { bytes: 3, digest: require('node:crypto').createHash('sha256').update('abc').digest('hex') };
  const chunks = (...strings) => strings.map(s => Buffer.from(s));
  assert.equal((await verified(chunks('a', 'bc'), expected)).toString(), 'abc');
  for (const parts of [chunks('ab'), chunks('a', 'bcd'), chunks('xyz')]) {
    await assert.rejects(verified(parts, expected), /校验失败/);
  }
});

test('reuses existing authorization and preserves broken per-project config', async () => {
  for (const opts of [{ global: true }, { scoped: true }, { scoped: true, bad: true }]) {
    const f = fixture(opts);
    if (opts.bad) await assert.rejects(f.start(), /已保留原配置/);
    else await f.start();
    assert.deepEqual(f.calls.filter(c => c[0] === '/usr/bin/env').map(a => a[4]), ['project']);
  }
});

test('requires exact grant and successful project snapshot, suppresses raw output', async () => {
  for (const opts of [{ allowed: [project, '/'] }, { bad: true }]) {
    await assert.rejects(fixture(opts).start(), { message: '本地项目授权未通过验证，请检查永汐组件和项目权限。' });
  }
});

test('reconnect uses the project configuration only for its own orders', async t => {
  const f = fixture();
  const { wsl } = await f.start();
  const env = f.calls.find(c => c[4] === 'init')[1];
  const local = path.win32.join('\\\\wsl.localhost', 'Ubuntu', env.slice(env.indexOf('=') + 1));
  t.mock.method(fs, 'existsSync', p => p === local);
  assert.deepEqual(orderCommand(root, wsl, wsl.cli, ['submit']),
    [exe, [...wsl.prefix, '/usr/bin/env', env, wsl.cli, 'submit']]);
  assert.deepEqual(orderCommand(root + '2', wsl, wsl.cli, ['submit']), [exe, [...wsl.prefix, wsl.cli, 'submit']]);
});
