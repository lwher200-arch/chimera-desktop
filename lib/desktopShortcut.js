'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const APP_ID = 'win.coldhao.chimera.desktop';
const PNG = path.join(__dirname, '../renderer/assets/brand.png');
const ICO = path.join(__dirname, 'chimera.ico');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const normalize = file => path.win32.normalize(file).toLowerCase();

// An external versioned icon also works for read-only or custom executables.
function syncWindows({ shell, desktop, userData, exe }) {
  const bytes = fs.readFileSync(ICO);
  const icons = path.join(userData, 'icons');
  const icon = path.join(icons, 'chimera-community-' + digest(bytes).slice(0, 16) + '.ico');
  fs.mkdirSync(icons, { recursive: true });
  if (!fs.existsSync(icon)) fs.writeFileSync(icon, bytes, { flag: 'wx' });
  const primary = path.join(desktop, '奇美拉社区.lnk');
  let found = false;
  for (const entry of fs.readdirSync(desktop, { withFileTypes: true })) {
    if (!entry.isFile() || !/\.lnk$/i.test(entry.name)) continue;
    const link = path.join(desktop, entry.name);
    let old;
    try { old = shell.readShortcutLink(link); } catch { continue; }
    if (!old.target || normalize(old.target) !== normalize(exe)) continue;
    found = true;
    if (old.icon && normalize(old.icon) !== normalize(exe)) {
      if (normalize(old.icon) === normalize(icon)) continue;
      if (normalize(path.dirname(old.icon)) !== normalize(icons) ||
          !/^chimera-community-[a-f0-9]{16}\.ico$/i.test(path.basename(old.icon))) continue;
    }
    // Update just the icon. Keep renamed links, launch flags, hotkeys and working directory.
    if (!shell.writeShortcutLink(link, 'update', { icon, iconIndex: 0 })) {
      throw new Error('无法更新奇美拉桌面图标');
    }
  }
  if (!found && !fs.existsSync(primary)) {
    if (!shell.writeShortcutLink(primary, 'create', {
      target: exe, cwd: path.dirname(exe), icon, iconIndex: 0, appUserModelId: APP_ID,
    })) throw new Error('无法创建奇美拉桌面快捷方式');
  }
}

// Digests of the distributed badges only. A matching filename alone is not ownership.
const previousIcons = new Set([
  '5c4d3becf15a9e1574ff38e5732c19d6d25eb0e121fe51a1883253ac1bc0fc3a',
  'aae33536317994c7a18755a0e345ef3375baf7b72b8ac8c08ad19ae8883355d1',
  '384ffb98943ac89cf4a9a4203ff2b7650c15e167fbf75e8cd3d0b89d280b01c8',
  'a365f50dff66d69642b09954bc3764238008ccec01598cae558acdaba61423f6',
]);

function replaceFile(file, bytes) {
  const tmp = file + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, bytes, { flag: 'wx' });
  try { fs.renameSync(tmp, file); } finally { fs.rmSync(tmp, { force: true }); }
}

function linuxLauncher(file, icons) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > 65536) return false;
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  if (!lines.some(line => /^StartupWMClass=(chimera-desktop|Chimera 桌面端)$/.test(line))) return false;
  return icons.some(icon => lines.includes('Icon=' + icon) || lines.includes('Icon=' + path.basename(icon, '.png')));
}

function syncLinux({ home, desktop, userData, dataHome }) {
  const data = dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(home, '.local/share');
  const theme = path.join(data, 'icons/hicolor');
  const dir = path.join(theme, '256x256/apps');
  const icons = ['chimera-community.png', 'chimera-desktop.png'].map(name => path.join(dir, name));
  const launchers = [desktop, path.join(data, 'applications')]
    .map(folder => path.join(folder, 'chimera-desktop.desktop'))
    .filter(file => linuxLauncher(file, icons));
  if (!launchers.length) return;

  // Dock and desktop can resolve different names, even after the desktop is up to date.
  const bytes = fs.readFileSync(PNG);
  const managed = [];
  let changed = false;
  for (const icon of icons) {
    const stat = fs.lstatSync(icon, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size > 1024 * 1024)) continue;
    const current = stat && fs.readFileSync(icon);
    if (!current?.equals(bytes)) {
      if (current && !previousIcons.has(digest(current))) continue;
      fs.mkdirSync(dir, { recursive: true });
      replaceFile(icon, bytes);
      changed = true;
    }
    managed.push(icon);
  }
  if (!managed.length) return;

  // Also invalidate a pre-upgrade GNOME cache once when both PNGs are already current.
  const state = userData || path.join(home, '.cache/chimera-desktop');
  const stamp = path.join(state, 'linux-icon.sha256');
  const key = digest(JSON.stringify([digest(bytes), managed, launchers]));
  if (!changed && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === key) return;

  // GTK checks the theme directory's mtime. Notify Shell and Desktop Icons NG
  // without rewriting launchers, losing trust/position or clearing the user's cache.
  const now = new Date();
  for (const file of [theme, path.dirname(theme), ...launchers]) {
    fs.utimesSync(file, fs.statSync(file).atime, now);
  }
  fs.mkdirSync(state, { recursive: true });
  replaceFile(stamp, key);
}

module.exports = { APP_ID, PNG, syncWindows, syncLinux };
