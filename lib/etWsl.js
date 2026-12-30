'use strict';

// Optional Windows transport. Only start WSL on an explicit connect or setup action.
// No shell, distribution installation or credential exchange.
const fs = require('fs');
const { win32, posix } = require('path');

function wslExecutable() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return null;
  const exe = win32.join(process.env.SystemRoot, 'System32', 'wsl.exe');
  return fs.existsSync(exe) ? exe : null;
}

async function locateWsl(root, run, exe = wslExecutable()) {
  if (!exe) throw Error('未找到系统 WSL');
  const unc = /^\\\\(wsl\.localhost|wsl\$)\\([A-Za-z0-9][A-Za-z0-9_.-]*)(\\.*)?$/i.exec(root);
  if (!unc && !/^[A-Za-z]:\\/.test(root)) throw Error('请选择本机磁盘或 WSL 内的 Git 项目');
  const cwd = unc ? (unc[3] || '/').replace(/\\/g, '/') : root;
  const args = distro => [...(distro ? ['--distribution', distro] : []), '--cd', cwd, '--exec'];
  const probe = await run(exe, [...args(unc?.[2]), '/usr/bin/printenv', 'HOME', 'WSL_DISTRO_NAME'], root, 45000);
  const [home, distro, extra] = probe.output.split(/\r?\n/);
  if (probe.code !== 0 || extra !== undefined || !/^\/(?:[\w.-]+\/)*[\w.-]+$/.test(home)
    || posix.normalize(home) !== home || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(distro || '')
    || (unc && unc[2].toLowerCase() !== distro.toLowerCase())) {
    throw Error('无法确认 WSL 环境，请检查发行版和项目路径');
  }
  const prefix = args(distro);
  const cli = posix.join(home, '.local/bin/et-dev');
  const orders = posix.join(home, '.local/state/et-dev/orders');
  return {
    root, home, distro, cli, exe, prefix,
    ordersDir: { remote: orders, local: win32.join('\\\\' + (unc?.[1] || 'wsl.localhost'), distro, orders) },
  };
}

async function connectWsl(root, run, exe) {
  const target = await locateWsl(root, run, exe);
  const check = await run(target.exe, [...target.prefix, '/usr/bin/test', '-x', target.cli], root, 10000);
  if (check.code !== 0) throw Error('WSL 中未找到可执行的 ~/.local/bin/et-dev，请点「安装并授权」。');
  return target;
}

module.exports = { wslExecutable, locateWsl, connectWsl };
