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

// Keep the trusted .desktop file itself intact, including its position and permissions.
function syncLinux({ home, desktop }) {
  const icon = path.join(home, '.local/share/icons/hicolor/256x256/apps/chimera-community.png');
  const launcher = path.join(desktop, 'chimera-desktop.desktop');
  if (!fs.existsSync(launcher)) return;
  const lines = fs.readFileSync(launcher, 'utf8').split(/\r?\n/);
  if (!lines.includes('StartupWMClass=chimera-desktop') || !lines.includes('Icon=' + icon)) return;
  const bytes = fs.readFileSync(PNG);
  if (fs.existsSync(icon)) {
    const current = fs.readFileSync(icon);
    if (current.equals(bytes)) return;
    // Only migrate the old bundled badge. Leave personal icons alone.
    if (![
      '5c4d3becf15a9e1574ff38e5732c19d6d25eb0e121fe51a1883253ac1bc0fc3a',
      'aae33536317994c7a18755a0e345ef3375baf7b72b8ac8c08ad19ae8883355d1',
      '384ffb98943ac89cf4a9a4203ff2b7650c15e167fbf75e8cd3d0b89d280b01c8',
      'a365f50dff66d69642b09954bc3764238008ccec01598cae558acdaba61423f6',
    ].includes(digest(current))) return;
  }
  fs.mkdirSync(path.dirname(icon), { recursive: true });
  const tmp = icon + '.' + crypto.randomUUID();
  fs.writeFileSync(tmp, bytes, { flag: 'wx' });
  try { fs.renameSync(tmp, icon); } finally { fs.rmSync(tmp, { force: true }); }
}

module.exports = { APP_ID, PNG, syncWindows, syncLinux };
