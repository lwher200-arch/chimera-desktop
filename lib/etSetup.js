'use strict';

// Desktop adapter only. The private installer is provisioned separately.
const fs = require('fs');
const os = require('os');
const { join, win32, posix } = require('path');
const { createHash } = require('crypto');
const { locateWsl } = require('./etWsl');

const filename = 'et-dev-linux-x64.pyz';
const digest = '1741926d5c9fabd7aab61b670081b01fee56a1b286bf8cc6a75170a02bef3ee4';
const hash = data => createHash('sha256').update(data).digest('hex');

// Pass the exact verified bytes via stdin. Never execute a renderer-supplied path,
// reopen a user-selected file after validation, or require a WSL drive mount.
const bootstrap = [
  'import hashlib,sys,tempfile,subprocess',
  'data=sys.stdin.buffer.read()',
  'if hashlib.sha256(data).hexdigest()!=sys.argv[1]: sys.exit(14)',
  'with tempfile.NamedTemporaryFile(suffix=".pyz") as f:',
  ' f.write(data)',
  ' f.flush()',
  ' sys.exit(subprocess.call([sys.executable,"-I",f.name]))',
].join('\n');

async function installer(pick) {
  const parent = process.platform === 'win32' ? process.env.LOCALAPPDATA : join(os.homedir(), '.cache');
  const cached = parent && join(parent, 'EternaTide', filename);
  const file = cached && fs.existsSync(cached) ? cached : await pick?.(filename);
  if (!file) return null;
  let data;
  try {
    const stat = await fs.promises.stat(file);
    if (stat.isFile() && stat.size <= 96 * 1024 * 1024) data = await fs.promises.readFile(file);
  } catch { /* don't disclose local paths */ }
  if (!data || hash(data) !== digest) throw Error('独立安装包校验失败，请检查 ' + filename + ' 的版本和完整性。');
  return data;
}

// Keep isolated CLI configurations outside the repo. Derive the same directory
// on reconnect, without reading any credential or starting WSL during discovery.
function configFor(root, wsl) {
  const home = wsl ? wsl.home : os.homedir();
  const remote = posix.join(home, '.config/chimera-desktop/et-projects', hash(root));
  const local = wsl ? win32.join('\\\\wsl.localhost', wsl.distro, remote) : remote;
  return { remote, local };
}

function orderCommand(root, wsl, cli, args) {
  const cmd = [cli, ...args];
  if (wsl || process.platform === 'linux') {
    const config = configFor(root, wsl);
    if (fs.existsSync(config.local)) cmd.unshift('/usr/bin/env', 'DEVSPACE_CONFIG_DIR=' + config.remote);
  }
  return wsl ? [wsl.exe, [...wsl.prefix, ...cmd]] : [cmd[0], cmd.slice(1)];
}

async function gitRoot(call, home) {
  const cwd = await call('/usr/bin/pwd', ['-P']);
  const git = await call('/usr/bin/git', ['rev-parse', '--show-toplevel']);
  const dir = cwd.stdout ?? cwd.output;
  if (cwd.code || git.code || dir !== (git.stdout ?? git.output) || dir.trim() !== dir || !dir.startsWith('/') || dir === '/' || dir === home
      || /[,\x00-\x1f\x7f]/.test(dir) || posix.normalize(dir) !== dir) {
    throw Error('请绑定单个可信 Git 仓库的根目录，路径不能包含逗号或控制字符。');
  }
  return dir;
}

function resultJson(r) {
  if (!r.code) {
    try { return JSON.parse(r.output); } catch { /* fail closed */ }
  }
  return null;
}

async function setupProject(root, { run, dev, locate, pick, platform = process.platform, exe }) {
  if (!['win32', 'linux'].includes(platform)) throw Error('仅支持 Windows WSL 或 Linux。');
  const wsl = platform === 'win32' ? await locateWsl(root, run, exe) : null;
  const home = wsl ? wsl.home : os.homedir();
  const checkRoot = () => {
    if (dev.root() !== root) throw Error('项目已切换，请刷新。');
  };
  const call = (file, args, timeout = 30000, input) => {
    checkRoot();
    return wsl ? run(wsl.exe, [...wsl.prefix, file, ...args], root, timeout, input)
      : run(file, args, root, timeout, input);
  };
  const test = async (option, path) => (await call('/usr/bin/test', [option, path])).code === 0;
  const project = await gitRoot(call, home);
  const cli = wsl ? wsl.cli : locate() || posix.join(home, '.local/bin/et-dev');
  const install = !await test('-x', cli);
  const event = { kind: 'et-setup', root, wslDistro: wsl?.distro };
  const ok = await dev.confirm({ ...event, title: install ? '安装 et-dev 并授权此项目？' : '授权此项目使用 et-dev？',
    detail: [wsl ? 'WSL · ' + wsl.distro + '\n' + root : 'Linux', project,
      install && '校验独立安装包，安装到当前用户目录。不会覆盖已有工具。',
      '允许永汐在本机访问此项目。优先使用已有授权，缺少授权时创建仅限该目录的本地配置。不会上传项目。'
    ].filter(Boolean).join('\n') });
  if (!ok) return { cancelled: true };
  if (install) {
    const data = await installer(pick);
    if (!data) return { cancelled: true };
    const res = await call('/usr/bin/python3', ['-I', '-c', bootstrap, digest], 120000, data);
    if (res.code === 13) throw Error('已有独立安装，请先检查 et-dev 和配套授权组件。未覆盖原安装。');
    if (res.code || !await test('-x', cli)) throw Error('安装未完成，请检查 Ubuntu x64、Python 3.12 或 3.14 和用户目录权限。');
  }
  const bin = posix.join(home, '.local/share/xm001/devspace-current/bin');
  const auth = posix.join(bin, 'eternatide.js');
  const node = await test('-x', bin + '/node') ? bin + '/node' : '/usr/bin/node';
  if (!await test('-f', auth) || !await test('-x', node) || (await call(cli, ['--help'])).code) {
    throw Error('独立工具不完整，请检查 et-dev、Node 和配套的永汐授权组件。');
  }
  if (await gitRoot(call, home) !== project) throw Error('项目路径已变化，请重新确认。');
  const config = configFor(root, wsl).remote;
  const invoke = async (dir, args) => resultJson(await call('/usr/bin/env',
    ['DEVSPACE_CONFIG_DIR=' + dir, node, auth, ...args], 45000));
  const verify = async dir => {
    const res = await invoke(dir, ['project', 'files', '--limit', '1']);
    return Array.isArray(res?.files) && !!res.snapshot;
  };
  const current = (!wsl && process.env.DEVSPACE_CONFIG_DIR) || posix.join(home, '.config/xm001/eternatide');
  if (await test('-d', config)) {
    if (!await verify(config)) throw Error('此项目原有授权未通过验证，已保留原配置。');
  } else if (!await test('-d', current) || !await verify(current)) {
    const init = await invoke(config, ['init', '--local', '--yes', '--roots', project, '--json']);
    if (init?.status !== 'configured' || init.mode !== 'local' || !Array.isArray(init.allowed_roots)
        || init.allowed_roots.length !== 1 || init.allowed_roots[0] !== project || !await verify(config)) {
      throw Error('本地项目授权未通过验证，请检查永汐组件和项目权限。');
    }
  }
  checkRoot();
  return { wsl, installed: install };
}

module.exports = { setupProject, orderCommand };
