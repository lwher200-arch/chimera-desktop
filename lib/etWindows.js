'use strict';

const os = require('node:os');
const { win32 } = require('node:path');
const { importUbuntu } = require('./etUbuntu');
const { wslExecutable, wslPath, managed, account } = require('./etWsl');

const supported = /^(?:Ubuntu(?:-(?:24|26)\.04)?|Chimera-Ubuntu-24\.04)$/i;
const rebootCodes = new Set([3010, 1641]);
const needsRestart = r => rebootCodes.has(r.code) || /0x80070bc2/i.test(r.output);
const disabled = r => /WSL_E_WSL_OPTIONAL_COMPONENT_REQUIRED|0x8007019e/i.test(r.output);
const virtualization = /0x80370102|HCS_E_HYPERV_NOT_INSTALLED/i;
const cancelled = r => [1223, 0x800704c7].includes(r.code >>> 0);
const failureCode = r => r.output?.match(/0x[0-9a-f]{8}/i)?.[0] ||
  (Number.isInteger(r.code) && r.code ? '0x' + (r.code >>> 0).toString(16).padStart(8, '0') : '');
const failed = (r, reason) => {
  if (virtualization.test(r.output)) return Error('WSL 2 无法启动。请重启 Windows，如仍失败请检查固件虚拟化支持。');
  const code = failureCode(r);
  return Error(reason + (r.interrupted ? '（超时）' : code ? '（' + code + '）' : ''));
};

// Only elevate Windows components. All arguments are constants, and neither
// projects nor distribution names, downloads or tokens enter PowerShell.
async function enableWsl(run, system, hasStub, web = true) {
  const cmd = [
    '$ErrorActionPreference="Stop"',
    'function Enable-Part($file,$arguments) {',
    'try { $p=Start-Process -FilePath ([IO.Path]::Combine([Environment]::SystemDirectory,$file)) -ArgumentList $arguments -Verb RunAs -Wait -PassThru }',
    'catch { $err=$_.Exception.GetBaseException().NativeErrorCode; if ($err) { exit $err }; exit 1 }',
    'if ($p.ExitCode -notin 0,3010,1641) { exit $p.ExitCode }',
    'if ($p.ExitCode -ne 0) { $script:restart=3010 }',
    '}',
    '$restart=0',
    ...(hasStub ? [web ? 'Enable-Part wsl.exe "--install --no-distribution --web-download"' :
      'Enable-Part wsl.exe "--install --no-distribution"'] : [
      'Enable-Part dism.exe "/online /enable-feature /featurename:Microsoft-Windows-Subsystem-Linux /all /norestart"',
      'Enable-Part dism.exe "/online /enable-feature /featurename:VirtualMachinePlatform /all /norestart"',
      '$restart=3010',
    ]),
    'exit $restart',
  ].join('\n');
  return run(win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', cmd], system, 1200000, Buffer.alloc(0));
}

async function ensureDependencies(exec, progress) {
  const check = async () => {
    const git = await exec(['/usr/bin/git', '--version']);
    const python = await exec(['/usr/bin/python3', '-I', '-c',
      'import sys,ssl,sqlite3,ctypes,zipfile,unittest; sys.exit(sys.version_info[:2] not in [(3,12),(3,14)])']);
    const ca = await exec(['/usr/bin/test', '-s', '/etc/ssl/certs/ca-certificates.crt']);
    return !git.code && !python.code && !ca.code;
  };
  if (await check()) return;
  progress('安装 Git、Python 和系统证书');
  const apt = ['/usr/bin/env', 'DEBIAN_FRONTEND=noninteractive', '/usr/bin/apt-get',
    '-qq', '-o', 'DPkg::Lock::Timeout=90', '-o', 'Acquire::Retries=2'];
  for (const args of [['update'], ['install', '-y', '--no-install-recommends', 'git', 'python3', 'ca-certificates']]) {
    const r = await exec([...apt, ...args], 'root', 600000);
    if (r.code) throw failed(r, 'Ubuntu 软件源不可用或依赖安装失败，请检查网络后重试。');
  }
  if (!await check()) throw Error('未能验证 Git、Python 3.12/3.14 和系统证书。');
}

async function prepareWindows(root, { run, dev, progress = () => {}, exe = wslExecutable(),
  system = win32.join(process.env.SystemRoot, 'System32'), provision = importUbuntu,
  build = Number(os.release().split('.')[2]), preferred }) {
  const { distro: requested } = wslPath(root);
  if (process.arch !== 'x64' || build < 19041) throw Error('一键安装需要支持 WSL 2 的 x64 Windows 10 或 11。');
  const ok = await dev.confirm({ title: '安装 et-dev 并授权此项目？', detail: [
    root, requested ? '使用 WSL · ' + requested : '优先复用 Ubuntu 24.04 或 26.04。缺少时启用 WSL 2 并下载 Ubuntu 24.04（约 371 MiB），可能要求管理员确认和重启。如需重启，奇美拉将在下次登录 Windows 时自动打开一次，再请你确认。',
    '按需在 Ubuntu 中安装 Git、Python 和系统证书，下载并校验 et-dev 和 Node.js（约 61 MiB）。',
    '仅允许永汐在本机访问此 Git 项目。不会上传项目或覆盖已有工具。',
  ].join('\n') });
  if (!ok) return { cancelled: true };
  const host = async (args, timeout = 60000, input = Buffer.alloc(0)) => {
    if (dev.root() !== root) throw Error('项目已切换，请刷新。');
    const r = await run(exe, args, system, timeout, input);
    return { ...r, output: r.output.replace(/[\u0000\ufeff]/g, '').trim() };
  };
  progress('检查 WSL');
  const stub = !!exe;
  exe ||= win32.join(system, 'wsl.exe');
  const version = stub && await host(['--version'], 15000);
  const listDistros = async () => {
    const r = await host(['--list', '--quiet'], 15000);
    // Some releases signal "no distributions installed" via a non-zero exit.
    return r.code && /WSL_E_(?:NO_DISTROS?|DEFAULT_DISTRO_NOT_FOUND)\b/i.test(r.output)
      ? { code: 0, output: '' } : r;
  };
  const list = stub && await listDistros();
  if (stub && needsRestart(list)) return { restart: true };
  const enable = !stub || (version.code && (list.code || !list.output)) || disabled(list);
  if (enable) {
    if (requested) throw Error('当前项目所在的 WSL 发行版不可用。');
    if (dev.root() !== root) throw Error('项目已切换，请刷新。');
    progress('启用 WSL 2，请确认 Windows 管理员提示');
    const useInstaller = stub && !disabled(list);
    let enabled = await enableWsl(run, system, useInstaller);
    if (useInstaller && Number.isInteger(enabled.code) && enabled.code && !enabled.interrupted &&
        !needsRestart(enabled) && !cancelled(enabled) && ![5, 0x80070005].includes(enabled.code >>> 0)) {
      if (dev.root() !== root) throw Error('项目已切换，请刷新。');
      progress('WSL 直接下载失败（' + failureCode(enabled) + '），改用 Windows 默认安装方式，请确认管理员提示');
      enabled = await enableWsl(run, system, true, false);
    }
    if (cancelled(enabled)) return { cancelled: true };
    if (needsRestart(enabled)) return { restart: true };
    if (enabled.code) throw failed(enabled, 'Windows 未能启用 WSL，请检查管理员权限和系统更新。');
    // On clean Windows 11 WSL 3 can exit 0 and list distributions before
    // VirtualMachinePlatform is usable. Defer even the download until reboot.
    return { restart: true };
  }
  if (list.code) throw failed(list, '无法读取 WSL 发行版列表。');
  const names = list.output.split(/\r?\n/).map(x => x.trim()).filter(x => supported.test(x));
  const match = name => names.find(x => x.toLowerCase() === name?.toLowerCase());
  if (requested && !match(requested)) throw Error('请绑定 Ubuntu 24.04 或 26.04 中的项目，或选择 Windows 盘符路径。');
  let distro = match(requested || preferred) || match(managed) || names[0];
  let imported = false;
  const exec = (cmd, user, timeout, input) => host(['--distribution', distro, '--cd', '/',
    ...(user ? ['--user', user] : []), '--exec', ...cmd], timeout, input);
  const compatible = async () => {
    const release = await exec(['/usr/bin/cat', '/etc/os-release']);
    if (release.code) throw failed(release, 'Ubuntu 无法启动，请检查 Windows 更新及虚拟化支持。');
    if (!/^ID="?ubuntu"?\r?$/m.test(release.output) || !/^VERSION_ID="?(?:24|26)\.04"?\r?$/m.test(release.output)) return false;
    if (distro.toLowerCase() === managed.toLowerCase()) return true;
    const uid = await exec(['/usr/bin/id', '-u']);
    return !uid.code && /^[1-9]\d*$/.test(uid.output);
  };
  const candidates = requested ? [distro] : [...new Set([distro, ...names].filter(Boolean))];
  for (const candidate of candidates) {
    distro = candidate;
    if (await compatible()) break;
    if (requested || candidate.toLowerCase() === managed.toLowerCase()) {
      throw Error('此发行版需要 Ubuntu 24.04 或 26.04 和非 root 用户。');
    }
    distro = null;
  }
  if (!distro) {
    distro = managed;
    const result = await provision(host, managed, progress);
    if (needsRestart(result)) return { restart: true };
    if (result.code) throw failed(result, '导入 Ubuntu 失败，请检查磁盘空间与 WSL 2。');
    imported = true;
    if (!await compatible()) throw Error('导入的 Ubuntu 版本不匹配。');
  }
  const managedUser = distro.toLowerCase() === managed.toLowerCase() ? account : undefined;
  if (managedUser) {
    progress('配置 Ubuntu 普通用户');
    const id = () => exec(['/usr/bin/id', '-u', account], 'root');
    let user = await id();
    if (user.code) {
      const created = await exec(['/usr/sbin/useradd', '--create-home', '--shell', '/bin/bash', account], 'root');
      if (created.code) throw failed(created, '无法创建 Ubuntu 普通用户。');
      user = await id();
    }
    if (user.code || !/^[1-9]\d*$/.test(user.output)) throw Error('无法验证 Ubuntu 普通用户。');
    // DrvFS uses the distribution's default UID for Windows-owned files.
    // Without this, Git rejects Windows repositories as owned by root.
    const current = await exec(['/usr/bin/id', '-u']);
    if (current.code || current.output !== user.output) {
      let set = await host(['--manage', distro, '--set-default-user', account], 120000);
      // Older WSL lacks --manage. Append only to the freshly verified image,
      // preserving Canonical's [boot] section and all existing distributions.
      if (set.code && !set.interrupted && imported) {
        set = await exec(['/usr/bin/tee', '-a', '/etc/wsl.conf'], 'root', 30000,
          Buffer.from('\n[user]\ndefault=' + account + '\n'));
      }
      if (set.code) throw failed(set, '无法设置 Ubuntu 默认用户，请更新 WSL。');
      if (!imported) return { restart: true }; // leave existing sessions alone
      const stop = await host(['--terminate', distro]);
      if (stop.code) return { restart: true };
      const verify = await exec(['/usr/bin/id', '-u']);
      if (verify.code || verify.output !== user.output) throw Error('Ubuntu 默认用户验证失败。');
    }
  }
  progress('检查 Git 和 Python');
  await ensureDependencies((args, user, timeout) => exec(args, user || managedUser, timeout), progress);
  return { distro, exe };
}

module.exports = { prepareWindows };
