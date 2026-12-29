'use strict';

// Electron on Windows holds app.asar open until the main process exits.
// Run in the bundled Node runtime, without loading (and locking) app.asar.
// This function is passed as source. All variable data travels as argv.
async function swapAfterExit({ parent, target, pending, manifest, oldHash, newHash, args }) {
  // ELECTRON_RUN_AS_NODE still mounts .asar files as directories.
  if (process.versions.electron) process.noAsar = true;
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const { setTimeout: sleep } = require('node:timers/promises');
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const deadline = Date.now() + 30000;
  while (parent) {
    try { process.kill(parent, 0); } catch (e) {
      if (e.code === 'ESRCH') break;
      throw e;
    }
    if (Date.now() >= deadline) return false; // Never terminate a slow or cancelled quit.
    await sleep(100);
  }

  const tmp = target + '.' + crypto.randomUUID() + '.tmp';
  let copied = false, installed = false;
  try {
    // Same-directory rename keeps the installed file intact even across drives.
    fs.copyFileSync(pending, tmp, fs.constants.COPYFILE_EXCL);
    copied = true;
    if (hash(tmp) !== newHash || hash(target + '.bak') !== oldHash) return false;
    for (let attempt = 0; ; attempt++) {
      if (hash(target) !== oldHash || hash(pending) !== newHash ||
          JSON.parse(fs.readFileSync(manifest, 'utf8')).sha256.toLowerCase() !== newHash) return false;
      try { fs.renameSync(tmp, target); break; }
      catch (e) {
        if (attempt >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        await sleep(150);
      }
    }
    installed = true;
    try { fs.unlinkSync(pending); fs.unlinkSync(manifest); } catch { /* stale version is discarded on launch */ }
    return true;
  } finally {
    if (copied && !installed) { try { fs.unlinkSync(tmp); } catch { /* best effort */ } }
    if (args) {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      if (!installed) env.CHIMERA_SWAP_FAILED = '1'; // Don't relaunch in a loop.
      require('node:child_process').spawn(process.execPath, args, {
        detached: true, stdio: 'ignore', env,
      }).unref();
    }
  }
}

function scheduleSwap(job) {
  const script = '(' + swapAfterExit.toString() + ')(JSON.parse(process.argv[1])).catch(() => { process.exitCode = 1; })';
  const child = require('node:child_process').spawn(process.execPath, ['-e', script, JSON.stringify(job)], {
    detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  child.on('error', err => console.error('[updater] 启动换版进程失败', err.message));
  child.unref();
  return !!child.pid;
}

module.exports = { scheduleSwap, swapAfterExit };
