'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { identify, quote, swapArgs, backupSuffix } = require('../lib/winExeIcon');

test('a second icon migration retains the first executable backup', () => {
  assert.equal(backupSuffix('9bf503491d691d46e9ed82f4c7618bbce0fb890adbe5a317d16343d66431d5fa'), '.pre-icon.bak');
  assert.equal(backupSuffix('fafb7bbea2a85c382ac02527505bc83044f31a4c827597dd524340bc12045e72'), '.pre-icon-0.3.92.bak');
  for (const hash of [
    '1f1d3894a62583eb2ba0e5a717b9235c537175899b094f84e81ab11a73022a53',
    'b4862aa3b02ced394e7284bef4c7bc8a6fdece6fba2adb7ceff2217695f8f1a6',
  ]) assert.equal(backupSuffix(hash), '.pre-icon-0.3.91.bak');
});

test('only an exact official executable is eligible', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'icon-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(await identify(path.join(dir, 'other.exe')), undefined);
  const exe = path.join(dir, 'Chimera 桌面端.exe');
  fs.writeFileSync(exe, 'custom');
  assert.equal(await identify(exe), undefined);
  fs.writeFileSync(exe + '.pre-icon.bak', 'custom backup');
  assert.equal(await identify(exe), undefined);
  fs.truncateSync(exe, 204521984);
  assert.equal(await identify(exe), undefined);
  fs.linkSync(exe, path.join(dir, 'backup'));
  assert.equal(await identify(exe), undefined);
});

test('Windows arguments retain quotes, spaces and trailing backslashes', () => {
  assert.equal(quote(''), '""');
  assert.equal(quote('中文 profile'), '"中文 profile"');
  assert.equal(quote('a"b'), '"a\\"b"');
  assert.equal(quote('x\\"'), '"x' + '\\'.repeat(3) + '""');
  assert.equal(quote('C:\\Program Files\\'), '"C:\\Program Files\\\\"');
});

const data = { hash: 'a'.repeat(64), next: 'B'.repeat(64), exe: "C:\\奇美拉's\\app.exe", args: quote('a$()&"中文') };

test('Windows relaunch treats user paths and arguments strictly as data', () => {
  const args = swapArgs('SCRIPT', data);
  assert.equal(args.at(-2), '-Command');
  const code = args.at(-1);
  assert(!code.includes(data.args) && !code.includes(data.exe));
  const value = code.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
  assert.deepEqual(JSON.parse(Buffer.from(value, 'base64').toString()), data);
  assert(code.endsWith('\nSCRIPT'));
});

test('bad, unchanged or oversized jobs cannot schedule an exit', () => {
  for (const next of ['', data.hash.toUpperCase(), data.next + 'x', 'arbitrary text']) {
    assert.throws(() => swapArgs('SCRIPT', { ...data, next }), /校验失败/);
  }
  assert.throws(() => swapArgs('SCRIPT', { ...data, args: 'x'.repeat(32000) }), /过长/);
});

test('ten ICO frames have matching PNG dimensions and the full-size community logo', () => {
  const ico = fs.readFileSync(path.join(__dirname, '../lib/chimera.ico'));
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  assert.equal(ico.readUInt16LE(4), sizes.length);
  let offset = 6 + 16 * sizes.length;
  for (const [i, size] of sizes.entries()) {
    const p = 6 + 16 * i;
    assert.equal(ico[p] || 256, size);
    assert.equal(ico.readUInt32LE(p + 12), offset);
    const frame = ico.subarray(offset, offset + ico.readUInt32LE(p + 8));
    assert.equal(frame.readUInt32BE(0), 0x89504e47);
    assert.equal(frame.readUInt32BE(16), size);
    assert.equal(frame.readUInt32BE(20), size);
    if (size === 256) assert.deepEqual(frame, fs.readFileSync(path.join(__dirname, '../renderer/assets/brand.png')));
    offset += frame.length;
  }
  assert.equal(offset, ico.length);
});
