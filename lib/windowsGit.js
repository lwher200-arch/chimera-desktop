'use strict';

const fs = require('node:fs');
const { win32: path } = require('node:path');
const crypto = require('node:crypto');
const exec = require('node:util').promisify(require('node:child_process').execFile);

// Official Git for Windows x64 release. Never resolve "latest" at runtime.
const version = '2.56.1.2';
const url = 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip';
const digest = 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28';
const size = 52686313;
const localPath = p => /^[A-Za-z]:[\\/]/.test(p || '');
const portableDir = base => path.join(base, 'MinGit-' + version);
const portableExe = base => path.join(portableDir(base), 'cmd', 'git.exe');

function pathValue(env) {
  return Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] || '';
}

// Do not search the current directory, relative PATH entries, or network shares.
function findGit(root, base, env = process.env, disk = fs) {
  const tried = new Set();
  function check(file) {
    if (!localPath(file) || tried.has(file.toLowerCase())) return null;
    tried.add(file.toLowerCase());
    try {
      if (!disk.statSync(file).isFile()) return null;
      const real = disk.realpathSync(file);
      const rel = path.relative(root, real);
      if (localPath(real) && (rel.startsWith('..\\') || path.isAbsolute(rel))) return real;
    } catch { /* missing, inaccessible or removed during an update */ }
    return null;
  }
  for (const dir of pathValue(env).split(';')) {
    const clean = dir.trim().replace(/^"(.*)"$/, '$1');
    const git = localPath(clean) && check(path.join(clean, 'git.exe'));
    if (git) return git;
  }
  const local = env.LOCALAPPDATA;
  for (const dir of [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)'],
    local && path.join(local, 'Programs')]) {
    if (!localPath(dir)) continue;
    const git = check(path.join(dir, 'Git', 'cmd', 'git.exe')) || check(path.join(dir, 'Git', 'bin', 'git.exe'));
    if (git) return git;
  }
  const portable = base && check(portableExe(base));
  if (portable) return portable;
  if (!localPath(local)) return null;
  const desktop = path.join(local, 'GitHubDesktop');
  let dirs;
  try { dirs = disk.readdirSync(desktop); } catch { return null; }
  for (const dir of dirs.filter(d => /^app-\d+(?:\.\d+)+$/.test(d))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))) {
    const git = check(path.join(desktop, dir, 'resources', 'app', 'git', 'cmd', 'git.exe'));
    if (git) return git;
  }
  return null;
}

// Windows treats Path and PATH as the same key. Only affect the child process.
function gitEnv(file, env = process.env, inheritPath = true) {
  const child = { ...env };
  for (const key of Object.keys(child)) if (key.toLowerCase() === 'path') delete child[key];
  child.Path = [path.dirname(file), inheritPath && pathValue(env)].filter(Boolean).join(';');
  child.NoDefaultCurrentDirectoryInExePath = '1';
  return child;
}

// Pass simple commands directly as argv. Keep shell syntax (pipes, &&, %VAR%,
// redirection and escaped quotes) in cmd.exe with native Git on its PATH.
function gitArgs(command) {
  if (!/^git(?:\.exe)?(?:[ \t]|$)/i.test(command) || /[&|<>^%!\r\n]|\\"/.test(command)) return null;
  const tokens = command.match(/"[^"]*"|[^\s"]+/g);
  if (!tokens || tokens.join(' ') !== command.replace(/"[^"]*"|[ \t]+/g, s => s[0] === '"' ? s : ' ')) return null;
  return tokens.slice(1).map(s => s[0] === '"' ? s.slice(1, -1) : s);
}

async function download(fetchFile, signal) {
  const deadline = AbortSignal.timeout(300000);
  const response = await fetchFile(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline, credentials: 'omit' });
  if (!response.ok) throw Error('HTTP ' + response.status);
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > size) throw Error('Git 下载大小异常');
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== size || crypto.createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw Error('Git 下载校验失败');
  }
  return bytes;
}

function configurePath(base, enable, plan) {
  const folder = enable ? path.dirname(plan.installed || portableExe(base)) : plan.owned;
  if (!folder) return Promise.resolve('unchanged');
  return require('./windowsGitPath').updatePath(folder, enable, plan.machine);
}

async function installGit(base, fetchFile, signal) {
  const bytes = await download(fetchFile, signal);
  signal?.throwIfAborted();
  await fs.promises.mkdir(base, { recursive: true });
  const dir = await fs.promises.mkdtemp(path.join(base, 'install-'));
  try {
    await fs.promises.writeFile(path.join(dir, 'git.zip'), bytes, { flag: 'wx' });
    const ps = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await exec(ps, ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; " +
      "[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $PWD 'git.zip'),(Join-Path $PWD 'unpacked'))"],
    { cwd: dir, windowsHide: true, timeout: 120000 });
    const extracted = path.join(dir, 'unpacked');
    const probe = await exec(path.join(extracted, 'cmd', 'git.exe'), ['--version'],
      { cwd: dir, windowsHide: true, timeout: 15000 });
    if (!probe.stdout.startsWith('git version ')) throw Error('无法启动 Git');
    signal?.throwIfAborted();
    await fs.promises.rename(extracted, portableDir(base));
    return portableExe(base);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

const inspectPath = () => require('./windowsGitPath').inspectPath();

module.exports = { version, inspectPath, findGit, gitEnv, gitArgs, installGit, download, configurePath, portableExe };
