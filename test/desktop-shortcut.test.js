'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { APP_ID, PNG, syncLinux, syncWindows } = require('../lib/desktopShortcut');

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-link-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const desktop = path.join(home, '桌面');
  fs.mkdirSync(desktop);
  const links = new Map(), writes = [];
  const shell = {
    readShortcutLink(file) {
      if (!links.has(file)) throw new Error('unreadable');
      return links.get(file);
    },
    writeShortcutLink(file, action, changes) {
      assert.equal(fs.existsSync(file), action === 'update');
      writes.push(action);
      add(path.basename(file), { ...links.get(file), ...changes });
      return true;
    },
  };
  function add(name, value) {
    const file = path.join(desktop, name);
    fs.writeFileSync(file, 'shortcut');
    links.set(file, value);
    return file;
  }
  const userData = path.join(home, 'data'), exe = path.join(home, 'Chimera 桌面端.exe');
  return { home, desktop, userData, exe, links, writes, add, run: () => syncWindows({ shell, desktop, userData, exe }) };
}

test('Windows 图标含 10 档资源，和 Linux 共用社区徽标', () => {
  const pkg = require('../package.json');
  assert.equal(pkg.build.appId, APP_ID);
  assert.equal(pkg.build.nsis.createDesktopShortcut, true);
  const ico = fs.readFileSync(path.join(__dirname, '..', pkg.build.win.icon));
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 10);
  for (const [i, size] of [16, 20, 24, 32, 40, 48, 64, 96, 128, 256].entries()) {
    const p = i * 16 + 6, start = ico.readUInt32LE(p + 12);
    const png = ico.subarray(start, start + ico.readUInt32LE(p + 8));
    assert.equal(ico[p] || 256, size);
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
    if (size === 256) assert.deepEqual(png, fs.readFileSync(PNG));
  }
});

test('Windows 便携版首次启动建一个快捷方式，重复启动不重写', t => {
  const s = setup(t);
  s.run();
  s.run();
  assert.deepEqual(s.writes, ['create']);
  const lnk = s.links.get(path.join(s.desktop, '奇美拉社区.lnk'));
  assert.equal(lnk.target, s.exe);
  assert.equal(lnk.appUserModelId, APP_ID);
  assert.deepEqual(fs.readFileSync(lnk.icon), fs.readFileSync(path.join(__dirname, '../lib/chimera.ico')));
});

test('Windows 更新改名后的快捷方式，保留启动参数、工作目录和其他应用', t => {
  const s = setup(t);
  const old = { target: s.exe.toUpperCase(), args: '--test', cwd: s.home, icon: s.exe, hotkey: 'CTRL+ALT+K' };
  const file = s.add('已改名.LNK', old);
  const other = s.add('奇美拉社区.lnk', { target: 'other.exe' });
  s.run();
  s.run();
  const after = s.links.get(file);
  assert.deepEqual(after, { ...old, icon: after.icon, iconIndex: 0 });
  assert.match(after.icon, /chimera-community-[a-f0-9]{16}\.ico$/);
  assert.deepEqual(s.writes, ['update']);
  assert.deepEqual(s.links.get(other), { target: 'other.exe' });
});

test('Windows 升级旧版图标路径，不替换自选图标、损坏文件或同名应用', t => {
  const s = setup(t);
  const custom = s.add('私人.lnk', { target: s.exe, icon: 'custom.ico' });
  s.add('旧版.lnk', { target: s.exe, icon: path.join(s.userData, 'icons', 'chimera-community-0123456789abcdef.ico') });
  s.run();
  assert.deepEqual(s.writes, ['update']);
  assert.equal(s.links.get(custom).icon, 'custom.ico');
  const b = setup(t);
  fs.writeFileSync(path.join(b.desktop, '坏.lnk'), 'unreadable');
  b.add('奇美拉社区.lnk', { target: 'other.exe' });
  b.run();
  assert.deepEqual(b.writes, []);
});

test('Ubuntu 修复缺失的社区图标，保留启动器和自选图片', t => {
  const s = setup(t);
  const file = path.join(s.desktop, 'chimera-desktop.desktop');
  const icon = path.join(s.home, '.local/share/icons/hicolor/256x256/apps/chimera-community.png');
  fs.writeFileSync(file, 'StartupWMClass=chimera-desktop\nIcon=' + icon + '\n', { mode: 0o755 });
  const stat = fs.statSync(file);
  syncLinux(s);
  assert.deepEqual(fs.readFileSync(icon), fs.readFileSync(PNG));
  fs.writeFileSync(icon, 'custom');
  syncLinux(s);
  assert.equal(fs.readFileSync(icon, 'utf8'), 'custom');
  assert.equal(fs.statSync(file).ino, stat.ino);
  assert.equal(fs.statSync(file).mode, stat.mode);
});
