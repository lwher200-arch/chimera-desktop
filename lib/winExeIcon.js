'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

// SHA-256 of the entire unsigned x64 executable in each published portable ZIP.
// Don't rewrite signed builds, other Electron apps, or locally customized copies.
const legacy = new Map([
  [204522496, ['0654291f100fe5cd0d370af24856d8938bd3ee5b70b2e9c13139e05df4a4e301']], // 0.3.72
  [204521984, [
    'dd4a05087b12242774f719ac129a9e27f8465676f15456da2cc51b8efe8cc941', // 0.3.82
    '0b4d9d9baba27fc83b78a7580c213a55935587579a12d47fb375c6cd565c1cd4', // 0.3.83
    'fdeb768b88aace2f136a9ec90ffd10d2ab82bc19a315bbfb7c4eaa6be44cb53c', // 0.3.84
    '6901cfe568d8294b8d59c7312e3a11af9096beec3cd893adca991daaf499c2b0', // 0.3.85
    'a9a9ac5f50c2b563cec009d48d0e21e44d67e44f8f18c852c186488c424e1965', // 0.3.86
    'f697cf4ab569b2a56442f4aa668f66e45fb37098b59869c4c188e4294fc2543a', // 0.3.87
    'cf61f79db6b498525ff79ce687405bebea90ce7438a9bc9f0399ea4c1657a8c7', // 0.3.88
    'cc53556d479238e998e51fcdc38cb5a39b350a62bbb41cd38a8693bad8fb80d5', // 0.3.89
  ]],
  [204647424, ['a680b64e77ac850427483e2f8222c7821bbc3edca8ba9542249364d7030fe44a']], // 0.3.90
  [204570112, ['9bf503491d691d46e9ed82f4c7618bbce0fb890adbe5a317d16343d66431d5fa']], // 0.3.91
  [204591104, ['2566af8748cec48e6de6b379639f7f24187eb819815f16eb0dbe67448dd2f93e']], // 0.3.92 preview
]);

// Verified outputs of the previous Windows icon migration. Preserve the
// user's first backup when updating a second time.
const migrated91 = new Set([
  '1f1d3894a62583eb2ba0e5a717b9235c537175899b094f84e81ab11a73022a53', // from 0.3.89
  'b4862aa3b02ced394e7284bef4c7bc8a6fdece6fba2adb7ceff2217695f8f1a6', // from 0.3.90
]);

const migrated92 = 'fafb7bbea2a85c382ac02527505bc83044f31a4c827597dd524340bc12045e72';

function backupSuffix(hash) {
  if (hash === migrated92) return '.pre-icon-0.3.92.bak';
  return migrated91.has(hash) ? '.pre-icon-0.3.91.bak' : '.pre-icon.bak';
}

async function identify(exe) {
  if (path.basename(exe).toLowerCase() !== 'chimera 桌面端.exe') return;
  const stat = await fs.promises.lstat(exe);
  const known = legacy.get(stat.size);
  if (!stat.isFile() || stat.nlink !== 1) return;
  if (!known && (!fs.existsSync(exe + '.pre-icon.bak') ||
      fs.existsSync(exe + '.pre-icon-0.3.91.bak') || stat.size > 205000000)) return;
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(exe, { highWaterMark: 1024 * 1024 })) hash.update(chunk);
  const digest = hash.digest('hex');
  if (known?.includes(digest) || migrated91.has(digest) || digest === migrated92) return digest;
}

// Quote argv for ProcessStartInfo.Arguments, including trailing slashes before a quote.
function quote(arg) {
  return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, '$&$&') + '"';
}

function encode(job) {
  return Buffer.from(JSON.stringify(job)).toString('base64');
}

// Only static PowerShell code and a Base64 data literal reach -Command.
// Never put raw arguments, paths or icon data into a shell command.
function swapArgs(script, job) {
  if (!/^[a-f0-9]{64}$/i.test(job.next) || job.next.toLowerCase() === job.hash) {
    throw new Error('程序图标副本校验失败');
  }
  const input = "$job = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('" + encode(job) + "')) | ConvertFrom-Json\n";
  if (input.length + script.length > 30000) throw new Error('重启参数过长');
  return ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', input + script];
}

function createCopy(ps, script, job) {
  return new Promise((resolve, reject) => {
    const child = execFile(ps, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 30000 }, (err, stdout) => {
        if (err) reject(new Error('创建图标副本失败 ' + err.code));
        else resolve(stdout.trim());
      });
    child.stdin.on('error', reject);
    child.stdin.end(encode(job) + '\n');
  });
}

async function prepare(app) {
  const exe = process.execPath;
  const hash = await identify(exe);
  if (!hash) return false;
  const suffix = backupSuffix(hash);
  if (fs.existsSync(exe + suffix)) return false;
  const read = name => fs.readFileSync(path.join(__dirname, name));
  const icon = read('chimera.ico').toString('base64');
  const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const tmp = exe + '.' + crypto.randomUUID() + '.tmp';
  try {
    const next = await createCopy(ps, read('winExeIcon.ps1').toString(), { exe, tmp, hash, suffix, parent: process.pid, icon });
    const args = process.argv.slice(1).map(quote).join(' ');
    // A normal child can die with its parent on Windows. The Electron
    // relauncher waits for exit before starting the atomic replacement.
    app.relaunch({ execPath: ps, args: swapArgs(read('winExeSwap.ps1').toString(), { exe, tmp, hash, suffix, next, args }) });
    return true;
  } catch (error) {
    await fs.promises.unlink(tmp).catch(() => {});
    throw error;
  }
}

module.exports = { prepare, identify, swapArgs, quote, backupSuffix };
