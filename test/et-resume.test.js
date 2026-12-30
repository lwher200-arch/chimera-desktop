'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resumeAction, setResumeAtLogon } = require('../lib/etResume');

const exe = 'C:\\Users\\测试 & Demo\\Chimera Desktop.exe';
const opts = { packaged: true, platform: 'win32', exe, windows: 'C:\\Windows' };
const root = 'C:\\QA\\test project';
const now = Date.now();
const pending = { time: now - 60000, root, actor: 'Tester' };
const decide = (changes, uptime = 10) => resumeAction({ ...pending, ...changes }, root, 'Tester', now, uptime);

test('one packaged, quoted, per-user launch and scoped cleanup without project or user arguments', async () => {
  const calls = [];
  const run = async (...args) => calls.push(args);
  for (const enabled of [true, false]) assert.equal(await setResumeAtLogon(enabled, { ...opts, run }), true);
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
  const reg = 'C:\\Windows\\System32\\reg.exe';
  const options = { windowsHide: true, timeout: 5000 };
  assert.deepEqual(calls, [
    [reg, ['ADD', key, '/v', 'ChimeraDesktopResumeWsl', '/t', 'REG_SZ', '/d', '"' + exe + '" --resume-wsl', '/f'], options],
    [reg, ['DELETE', key, '/v', 'ChimeraDesktopResumeWsl', '/f'], options],
  ]);
});

test('unsupported paths, unpackaged builds and policy failures retain manual fallback', async () => {
  let count = 0;
  const run = async () => { count++; throw Error('policy'); };
  for (const change of [{ exe: '\\\\host\\x.exe' }, { exe: 'C:\\x".exe' }, { exe: 'C:\\' + 'x'.repeat(250) + '.exe' },
    { platform: 'linux' }, { packaged: false }, { windows: '' }]) {
    assert.equal(await setResumeAtLogon(true, { ...opts, run, ...change }), false);
  }
  assert.equal(count, 0);
  assert.equal(await setResumeAtLogon(true, { ...opts, run }), false);
  assert.equal(count, 1);
});

test('only a new boot prompts for fresh project consent', () => {
  assert.equal(decide({}, 600), 'wait');
  assert.equal(decide({}, 60), 'wait');
  assert.equal(decide({}), 'confirm');
});

test('discard stale requests and requests for another account or project', () => {
  for (const changes of [{ actor: 'Other' }, { actor: null }, { root: 'D:\\other' },
    { time: 0 }, { time: undefined }, { time: now + 100 }, { time: now - 7 * 86400000 - 1 }]) {
    assert.equal(decide(changes), 'discard');
  }
});
