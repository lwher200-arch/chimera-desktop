'use strict';

// Optional Windows transport. Git can reuse a previously confirmed project distro without connecting et-dev.
const managed = 'Chimera-Ubuntu-24.04';
const account = 'chimera';
const fs = require('fs');
const { win32, posix } = require('path');

function wslExecutable() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return null;
  const exe = win32.join(process.env.SystemRoot, 'System32', 'wsl.exe');
  return fs.existsSync(exe) ? exe : null;
}

function wslPath(root) {
  const unc = /^\\\\(wsl\.localhost|wsl\$)\\([A-Za-z0-9][A-Za-z0-9_.-]*)(\\.*)?$/i.exec(root);
  if (!unc && !/^[A-Za-z]:\\/.test(root)) throw Error('请选择本机磁盘或 WSL 内的 Git 项目');
  const cwd = unc ? (unc[3] || '/').replace(/\\/g, '/') : root;
  return { distro: unc?.[2], host: unc?.[1], cwd };
}

function wslPrefix(root, preferred) {
  const { distro: requested, cwd } = wslPath(root);
  const target = requested || preferred;
  if (target && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(target)) throw Error('发行版名称无效。');
  return [...(target ? ['--distribution', target] : []),
    ...(target?.toLowerCase() === managed.toLowerCase() ? ['--user', account] : []), '--cd', cwd, '--exec'];
}

async function locateWsl(root, run, exe = wslExecutable(), preferred) {
  if (!exe) throw Error('未找到系统 WSL');
  const { distro: requested, host } = wslPath(root);
  const target = requested || preferred;
  const probe = await run(exe, [...wslPrefix(root, target), '/usr/bin/printenv', 'HOME', 'WSL_DISTRO_NAME'], root, 45000);
  const [home, distro, extra] = probe.output.split(/\r?\n/);
  if (probe.code !== 0 || extra !== undefined || !/^\/(?:[\w.-]+\/)*[\w.-]+$/.test(home)
    || posix.normalize(home) !== home || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(distro || '')
    || (target && target.toLowerCase() !== distro.toLowerCase())) {
    throw Error('无法确认 WSL 环境，请检查发行版和项目路径');
  }
  const prefix = wslPrefix(root, distro);
  const cli = posix.join(home, '.local/bin/et-dev');
  const orders = posix.join(home, '.local/state/et-dev/orders');
  return {
    root, home, distro, cli, exe, prefix,
    ordersDir: { remote: orders, local: win32.join('\\\\' + (host || 'wsl.localhost'), distro, orders) },
  };
}

async function connectWsl(root, run, exe, preferred) {
  const target = await locateWsl(root, run, exe, preferred);
  const check = await run(target.exe, [...target.prefix, '/usr/bin/test', '-x', target.cli], root, 10000);
  if (check.code !== 0) throw Error('WSL 中未找到可执行的 ~/.local/bin/et-dev，请点「安装并授权」。');
  return target;
}

module.exports = { wslExecutable, wslPrefix, locateWsl, connectWsl, wslPath, managed, account };
