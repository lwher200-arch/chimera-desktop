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

function linuxSetup(t) {
  const s = setup(t);
  const dataHome = path.join(s.home, 'xdg-data');
  const theme = path.join(dataHome, 'icons/hicolor');
  const dir = path.join(theme, '256x256/apps');
  const menu = path.join(dataHome, 'applications/chimera-desktop.desktop');
  const desk = path.join(s.desktop, 'chimera-desktop.desktop');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(menu));
  const icon = path.join(dir, 'chimera-community.png');
  const legacy = path.join(dir, 'chimera-desktop.png');
  function add(file, name, wm = 'chimera-desktop') {
    fs.writeFileSync(file, '[Desktop Entry]\nType=Application\nName=奇美拉\nExec=chimera-desktop %U\nStartupWMClass=' + wm + '\nIcon=' + name + '\n', { mode: 0o755 });
    fs.utimesSync(file, 1, 1);
  }
  return { ...s, theme, menu, desk, icon, legacy, add, run: () => syncLinux({ ...s, dataHome }) };
}

test('Ubuntu 桌面已是新版也要同步底栏，保留两个启动器和下次启动的缓存', t => {
  const s = linuxSetup(t);
  s.add(s.menu, 'chimera-desktop', 'Chimera 桌面端');
  s.add(s.desk, s.icon);
  fs.copyFileSync(PNG, s.icon);
  const files = [s.desk, s.menu, s.icon];
  const snapshot = () => files.map(file => {
    const { ino, mode } = fs.statSync(file);
    return [ino, mode, fs.readFileSync(file)];
  });
  const before = snapshot();
  s.run();
  assert.deepEqual(fs.readFileSync(s.legacy), fs.readFileSync(PNG));
  assert.deepEqual(snapshot(), before);
  const watched = [s.menu, s.desk, s.theme, path.dirname(s.theme)];
  for (const file of watched) {
    assert.ok(fs.statSync(file).mtimeMs > 1000);
    fs.utimesSync(file, 1, 1);
  }
  s.run();
  for (const file of watched) assert.equal(fs.statSync(file).mtimeMs, 1000);
  fs.unlinkSync(s.legacy);
  s.run();
  assert.ok(fs.statSync(s.menu).mtimeMs > 1000);
  assert.deepEqual(fs.readFileSync(s.legacy), fs.readFileSync(PNG));
});

test('Ubuntu 仅有固定的应用菜单时修复旧路径，不恢复用户已删除的桌面入口', t => {
  const s = linuxSetup(t);
  s.add(s.menu, s.legacy);
  fs.rmdirSync(s.desktop);
  s.run();
  assert.deepEqual(fs.readFileSync(s.legacy), fs.readFileSync(PNG));
  assert.equal(fs.existsSync(s.desktop), false);
  assert.equal(fs.existsSync(path.join(s.home, '.local/share/icons')), false);
});

test('Ubuntu 图片已更新但缓存仍旧时，首次启动通知桌面与底栏重新读取', t => {
  const s = linuxSetup(t);
  s.add(s.desk, 'chimera-community');
  s.add(s.menu, s.icon);
  fs.copyFileSync(PNG, s.icon);
  fs.copyFileSync(PNG, s.legacy);
  for (const file of [s.theme, path.dirname(s.theme)]) fs.utimesSync(file, 1, 1);
  s.run();
  for (const file of [s.theme, path.dirname(s.theme), s.desk, s.menu]) {
    assert.ok(fs.statSync(file).mtimeMs > 1000);
  }
});

test('Ubuntu 不接管其他应用、个人图片或外部符号链接', { skip: process.platform === 'win32' }, t => {
  const s = linuxSetup(t);
  s.add(s.desk, s.icon, 'another-app');
  s.add(s.menu, 'personal');
  s.run();
  assert.equal(fs.existsSync(s.icon), false);
  assert.equal(fs.existsSync(s.legacy), false);
  s.add(s.menu, 'chimera-community');
  const external = path.join(s.home, 'personal.png');
  fs.writeFileSync(external, 'external');
  fs.symlinkSync(external, s.legacy);
  fs.writeFileSync(s.icon, 'custom');
  s.run();
  assert.equal(fs.readFileSync(s.icon, 'utf8'), 'custom');
  assert.equal(fs.readlinkSync(s.legacy), external);
  assert.equal(fs.readFileSync(external, 'utf8'), 'external');
  assert.equal(fs.statSync(s.menu).mtimeMs, 1000);
});
