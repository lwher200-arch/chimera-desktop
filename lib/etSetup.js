'use strict';

// Desktop adapter only. The private installer is provisioned separately.
const fs = require('fs');
const os = require('os');
const { join, win32, posix } = require('path');
const { createHash } = require('crypto');
const { locateWsl } = require('./etWsl');

const { installer } = require('./etDownload');
const hash = data => createHash('sha256').update(data).digest('hex');

// Recheck each part inside the selected environment before executing anything.
// Using stdin avoids relying on Windows drive mounts or reopening cached paths.
const bootstrap = `import hashlib,sys,tempfile,subprocess,pathlib
with tempfile.TemporaryDirectory() as d:
 paths=[]
 for i in range(1,len(sys.argv),2):
  size=int(sys.argv[i])
  data=sys.stdin.buffer.read(size)
  if len(data)!=size or hashlib.sha256(data).hexdigest()!=sys.argv[i+1]:sys.exit(14)
  path=pathlib.Path(d)/(str(i)+".zip")
  path.write_bytes(data)
  paths.append(str(path))
 if sys.stdin.buffer.read(1):sys.exit(14)
 sys.exit(subprocess.call([sys.executable,"-I",*paths]))`;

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

async function setupProject(root, options) {
  const { run, dev, locate, getToken, platform = process.platform, exe, progress = () => {},
    prepare = require('./etWindows').prepareWindows } = options;
  if (!['win32', 'linux'].includes(platform)) throw Error('仅支持 Windows WSL 或 Linux。');
  const ready = platform === 'win32' && prepare ? await prepare(root, options) : null;
  if (ready?.restart || ready?.cancelled) return ready;
  const wsl = platform === 'win32' ? await locateWsl(root, run, ready?.exe || exe, ready?.distro) : null;
  if (ready && wsl.home === '/root') throw Error('不能以 root 用户安装项目工具。');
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
  const ok = ready || await dev.confirm({ ...event, title: install ? '安装 et-dev 并授权此项目？' : '授权此项目使用 et-dev？',
    detail: [wsl ? 'WSL · ' + wsl.distro + '\n' + root : 'Linux', project,
      install && '自动下载并校验 et-dev 和 Node.js（约 61 MiB），安装到当前用户目录。需要 Ubuntu x64 和 Python 3.12 或 3.14。不会覆盖已有工具。',
      '允许永汐在本机访问此项目。优先使用已有授权，缺少授权时创建仅限该目录的本地配置。不会上传项目。'
    ].filter(Boolean).join('\n') });
  if (!ok) return { cancelled: true };
  if (install) {
    checkRoot();
    progress('下载并校验 et-dev 和 Node.js');
    const parts = await installer(getToken);
    const meta = parts.flatMap(p => [String(p.data.length), p.digest]);
    const input = parts.length === 1 ? parts[0].data : Buffer.concat(parts.map(p => p.data));
    const res = await call('/usr/bin/python3', ['-I', '-c', bootstrap, ...meta], 120000, input);
    if (res.code === 14) throw Error('安装包传输校验失败，已停止安装。');
    if (res.code === 13) throw Error('已有独立安装，请先检查 et-dev 和配套授权组件。未覆盖原安装。');
    if (res.code || !await test('-x', cli)) throw Error('安装未完成，请检查 Ubuntu x64、Python 3.12 或 3.14 和用户目录权限。');
  }
  const bin = posix.join(home, '.local/share/xm001/devspace-current/bin');
  progress('验证 et-dev 和项目授权');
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
