'use strict';

const { win32 } = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
const name = 'ChimeraDesktopResumeWsl';

// This is only a request to reopen Chimera, never an authorization. The project,
// account and confirmation are checked in the application, not on the command line.
async function setResumeAtLogon(enabled, { packaged, platform = process.platform,
  exe = process.execPath, windows = process.env.SystemRoot, run = exec }) {
  if (!packaged || platform !== 'win32' || !windows) return false;
  const command = '"' + exe + '" --resume-wsl';
  if (enabled && (command.length > 260 || !/^[a-z]:\\[^"\r\n%]+\.exe$/i.test(exe))) return false;
  const args = enabled ? ['ADD', key, '/v', name, '/t', 'REG_SZ', '/d', command, '/f']
    : ['DELETE', key, '/v', name, '/f'];
  try {
    await run(win32.join(windows, 'System32', 'reg.exe'), args, { windowsHide: true, timeout: 5000 });
    return true;
  } catch {
    // Policy can prohibit RunOnce, and Windows normally consumes it before startup.
    return false;
  }
}

function resumeAction(pending, root, actor, now, uptime) {
  if (!Number.isFinite(pending.time) || pending.time > now || now - pending.time > 7 * 86400000
      || !root || pending.root !== root || pending.actor !== actor) return 'discard';
  return now - uptime * 1000 > pending.time ? 'confirm' : 'wait';
}

module.exports = { setResumeAtLogon, resumeAction };
