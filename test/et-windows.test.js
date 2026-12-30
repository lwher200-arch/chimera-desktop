'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { join } = require('node:path');
const { createHash } = require('node:crypto');
const { prepareWindows } = require('../lib/etWindows');
const { managed, locateWsl } = require('../lib/etWsl');
const { downloadImage } = require('../lib/etUbuntu');
const { setupProject } = require('../lib/etSetup');

const system = 'C:\\Windows\\System32';
const root = 'C:\\项目 & Demo';
const exe = system + '\\wsl.exe';
const out = (output = '', code = 0) => ({ code, output });
function machine(opts = {}) {
  const calls = [], prompts = [];
  let active = root, ready = !opts.stub, user = false, switched = false, deps = !opts.missing;
  const options = {
    dev: {
      root: () => active,
      confirm: async req => {
        prompts.push(req);
        if (opts.change) active = 'D:\\other';
        return !opts.cancel;
      },
    },
    build: 22631, system, exe: opts.absent ? null : exe, platform: 'win32',
    provision: async (host, name) => host(['--import', name, 'location', 'verified.tar.gz', '--version', '2']),
    run: async (file, args, cwd, timeout, input) => {
      calls.push(args);
      assert.equal(cwd, system);
      assert.ok(timeout > 0 && timeout <= 1200000);
      if (!args.includes('/usr/bin/tee')) assert.equal(input.length, 0);
      assert.ok(!args.join(' ').includes(root));
      if (file !== exe) {
        assert.equal(file, system + '\\WindowsPowerShell\\v1.0\\powershell.exe');
        assert.match(args.at(-1), /-Verb RunAs/);
        ready = true;
        if (opts.enableResults) return opts.enableResults.shift();
        return out('', opts.uac || 0);
      }
      switch (args[0]) {
        case '--version': return out('', ready ? 0 : 1);
        case '--list': return opts.listError ? out(opts.listError, 1) : out(opts.list || '', ready ? 0 : 1);
        case '--import': return out('', opts.importCode || 0);
        case '--manage': switched = !opts.legacy; return out('', switched ? 0 : 1);
        case '--terminate': return out();
        case '--distribution': break;
        default: assert.fail(args[0]);
      }
      assert.equal(args[3], '/');
      const [cmd, ...params] = args.slice(args.indexOf('--exec') + 1);
      const admin = args.includes('root');
      switch (cmd) {
        case '/usr/bin/tee':
          assert.ok(admin);
          assert.deepEqual(params, ['-a', '/etc/wsl.conf']);
          assert.equal(input.toString(), '\n[user]\ndefault=chimera\n');
          switched = true;
          return out();
        case '/usr/bin/cat': return out('ID=ubuntu\nVERSION_ID="' + (opts.old && args[1] !== managed ? '22.04' : '24.04') + '"');
        case '/usr/bin/id':
          if (admin) return out('1000', user ? 0 : 1);
          return out(switched || args[1] !== managed ? '1000' : '0');
        case '/usr/sbin/useradd': assert.ok(admin); user = true; return out();
        case '/usr/bin/env':
          assert.ok(admin);
          assert.equal(params[1], '/usr/bin/apt-get');
          if (params.includes('install')) {
            assert.deepEqual(params.slice(-3), ['git', 'python3', 'ca-certificates']);
            deps = !opts.broken;
          }
          return out('', opts.apt || 0);
        case '/usr/bin/python3': case '/usr/bin/git': case '/usr/bin/test':
          assert.ok(!admin);
          return out('', deps ? 0 : 1);
        default: assert.fail(cmd);
      }
    },
  };
  return { calls, prompts, options, start: () => prepareWindows(root, options) };
}

test('no WSL binary: enable both components without automatic reboot or access', async () => {
  const m = machine({ absent: true, uac: 3010 });
  assert.deepEqual(await setupProject(root, m.options), { restart: true });
  assert.equal(m.calls.length, 1);
  assert.match(m.calls[0].at(-1), /Microsoft-Windows-Subsystem-Linux.*norestart/);
  assert.match(m.calls[0].at(-1), /VirtualMachinePlatform.*norestart/);
});

test('disabled Windows optional features are enabled before asking for a restart', async () => {
  const m = machine({ listError: 'Wsl/WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED', uac: 3010 });
  assert.deepEqual(await m.start(), { restart: true });
  assert.match(m.calls.at(-1).at(-1), /Microsoft-Windows-Subsystem-Linux/);
  assert.equal(m.calls.length, 3);
});

test('older WSL can configure a fresh Ubuntu but cannot append to an existing one', async () => {
  const fresh = machine({ listError: 'Wsl/WSL_E_DEFAULT_DISTRO_NOT_FOUND', legacy: true });
  assert.equal((await fresh.start()).distro, managed);
  assert.ok(fresh.calls.some(a => a.includes('/usr/bin/tee')));
  const existing = machine({ list: managed, legacy: true });
  await assert.rejects(existing.start(), /默认用户/);
  assert.ok(!existing.calls.some(a => a.includes('/usr/bin/tee') || a.includes('--terminate')));
});

test('Windows 11 WSL 3 can return success before the platform is usable: postpone import until restart', async () => {
  const m = machine({ stub: true, missing: true });
  assert.deepEqual(await m.start(), { restart: true });
  assert.equal(m.calls.length, 3);
  assert.equal(m.prompts.length, 1);
  assert.match(m.calls[2].at(-1), /--install --no-distribution --web-download/);
  assert.equal((await m.start()).distro, managed);
  assert.equal(m.prompts.length, 2);
  for (const arg of ['--import', '--manage', '--terminate', '/usr/sbin/useradd', 'update', 'install']) {
    assert.equal(m.calls.filter(a => a.includes(arg)).length, 1, arg);
  }
  assert.equal(m.calls.filter(a => a.includes('/usr/bin/python3')).length, 2);
});

test('retry a failed direct WSL download once with the default Windows source', async () => {
  const m = machine({ stub: true, enableResults: [out('', -1), out()] });
  assert.deepEqual(await m.start(), { restart: true });
  assert.equal(m.calls.length, 4);
  assert.match(m.calls[2].at(-1), /--install --no-distribution --web-download/);
  assert.match(m.calls[3].at(-1), /--install --no-distribution"/);
  assert.doesNotMatch(m.calls[3].at(-1), /--web-download/);
  const bad = machine({ stub: true, enableResults: [out('', 1), out('', 0x80072ee2 | 0)] });
  await assert.rejects(bad.start(), /0x80072ee2/);
  assert.equal(bad.calls.length, 4);
});

test('no second elevation on interrupted, denied or cancelled Windows setup', async () => {
  for (const result of [{ ...out('', 1), interrupted: true }, out('', 5), out('', 0x80070005)]) {
    const m = machine({ stub: true, enableResults: [result] });
    await assert.rejects(m.start(), /超时|0x00000005|0x80070005/);
    assert.equal(m.calls.length, 3);
  }
  const cancel = machine({ stub: true, uac: 0x800704c7 | 0 });
  assert.deepEqual(await cancel.start(), { cancelled: true });
  assert.equal(cancel.calls.length, 3);
});

test('denial, changed project and UAC cancellation have no provisioning side effects', async () => {
  const m = machine({ cancel: true });
  assert.deepEqual(await m.start(), { cancelled: true });
  assert.equal(m.calls.length, 0);
  await assert.rejects(machine({ change: true }).start(), /切换/);
  const u = machine({ stub: true, uac: 1223 });
  assert.deepEqual(await u.start(), { cancelled: true });
  assert.equal(u.calls.length, 3);
});

test('keep compatible Ubuntu, skip Docker, avoid root, import and apt on repeat', async () => {
  const m = machine({ list: 'docker-desktop\r\nU\0b\0u\0n\0t\0u\0\r\n' });
  assert.equal((await m.start()).distro, 'Ubuntu');
  assert.ok(m.calls.slice(2).every(a => a[1] === 'Ubuntu' && !a.includes('root')));
  const old = machine({ list: 'Ubuntu', old: true });
  assert.equal((await old.start()).distro, managed);
  assert.ok(!old.calls.some(a => a[1] === 'Ubuntu' && a.includes('root')));
});

test('UNC project never falls back to another distribution or installs there', async () => {
  const m = machine({ list: 'Ubuntu' });
  const unc = '\\\\wsl.localhost\\Ubuntu-24.04\\home\\tester\\repo';
  m.options.dev.root = () => unc;
  await assert.rejects(prepareWindows(unc, m.options), /绑定/);
  assert.equal(m.calls.length, 2);
});

test('import or package failure and missing postconditions stop before project access', async () => {
  await assert.rejects(machine({ importCode: 1 }).start(), /导入/);
  await assert.rejects(machine({ list: 'Ubuntu', missing: true, apt: 1 }).start(), /软件源/);
  await assert.rejects(machine({ list: 'Ubuntu', missing: true, broken: true }).start(), /未能验证/);
});

test('managed WSL always runs the project as the ordinary user, even on reconnect', async () => {
  const t = await locateWsl(root, async (file, args) => {
    assert.deepEqual(args.slice(0, 4), ['--distribution', managed, '--user', 'chimera']);
    return out('/home/chimera\n' + managed);
  }, exe, managed);
  assert.deepEqual(t.prefix.slice(0, 4), ['--distribution', managed, '--user', 'chimera']);
  assert.equal(t.cli, '/home/chimera/.local/bin/et-dev');
});

test('Ubuntu download is streamed, size and digest pinned, never forwards credentials', async t => {
  const dir = await fs.mkdtemp(join(os.tmpdir(), 'chimera-wsl-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const src = { url: 'https://example.invalid/', bytes: 3, digest: createHash('sha256').update('abc').digest('hex') };
  t.mock.method(global, 'fetch', async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.headers, undefined);
    return new Response('abc');
  });
  const phases = [];
  await downloadImage(join(dir, 'ok'), v => phases.push(v), src);
  assert.match(phases.at(-1), /100%/);
  for (const bytes of [2,3,4]) {
    await assert.rejects(downloadImage(join(dir, String(bytes)), () => {}, { ...src, bytes, digest: 'bad' }), /镜像/);
  }
});
