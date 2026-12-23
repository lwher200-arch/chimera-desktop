'use strict';
/**
 * lib/ptyBridge.js — 真 PTY 终端（v0.3.46）。
 *
 * 无 node-pty 原生依赖：Unix 上用 python3 pty 模块桥接——
 * python 开 pty 对，子进程 setsid + 控制终端，stdin/stdout
 * 双向转发，窗口尺寸经环境变量初值 + SIGWINCH 前的 ioctl
 * 控制行（\x1b]resize;rows;cols\x07 由桥拦截不进终端）。
 * Windows 无 python pty：明示不支持，回退等效 shell 通道，
 * 不假装 PTY。
 *
 * 安全口径（界面明示）：启动前 A 档确认（shell+工作目录+
 * 强警告）；会话内命令不再逐条确认（真终端性质），输入行
 * 记入调用日志；推送/部署等拦截只作用于等效通道与初始
 * 命令，PTY 内靠人自律——这条如实写进确认框。
 */
const { spawn } = require('child_process');

const PY_BRIDGE = `
import os, pty, sys, select, signal, fcntl, termios, struct
cwd = sys.argv[1]; shell = sys.argv[2]
rows = int(os.environ.get('CHIMERA_PTY_ROWS', '24'))
cols = int(os.environ.get('CHIMERA_PTY_COLS', '100'))
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cwd)
    os.environ['TERM'] = 'xterm-256color'
    os.execvp(shell, [shell])
def setwinsz(r, c):
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', r, c, 0, 0))
setwinsz(rows, cols)
buf = b''
while True:
    try:
        rl, _, _ = select.select([fd, 0], [], [], 0.2)
    except (OSError, select.error):
        break
    if fd in rl:
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        os.write(1, data)
    if 0 in rl:
        try:
            data = os.read(0, 65536)
        except OSError:
            break
        if not data:
            break
        buf += data
        while True:
            i = buf.find(b'\\x1b]resize;')
            if i < 0:
                if buf:
                    os.write(fd, buf); buf = b''
                break
            if i > 0:
                os.write(fd, buf[:i]); buf = buf[i:]
            j = buf.find(b'\\x07')
            if j < 0:
                break
            try:
                parts = buf[9:j].decode().split(';')
                setwinsz(int(parts[0]), int(parts[1]))
                os.kill(pid, signal.SIGWINCH)
            except Exception:
                pass
            buf = buf[j+1:]
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        sys.exit(os.waitstatus_to_exitcode(status) if hasattr(os, 'waitstatus_to_exitcode') else 0)
`;

class PtySession {
  constructor({ cwd, shell, rows, cols, onData, onExit }) {
    this.cwd = cwd;
    this.shell = shell || process.env.SHELL || '/bin/bash';
    this.onData = onData || (() => {});
    this.onExit = onExit || (() => {});
    this.child = null;
    this.rows = rows || 24;
    this.cols = cols || 100;
  }

  static supported() {
    return process.platform !== 'win32';
  }

  start() {
    if (!PtySession.supported()) {
      const err = new Error('当前平台无 PTY 桥（Windows），请用等效 shell 通道');
      err.code = 'PTY_UNSUPPORTED';
      throw err;
    }
    this.child = spawn('python3', ['-c', PY_BRIDGE, this.cwd, this.shell], {
      cwd: this.cwd,
      env: { ...process.env, CHIMERA_PTY_ROWS: String(this.rows), CHIMERA_PTY_COLS: String(this.cols) },
    });
    this.child.stdout.on('data', (d) => this.onData(d.toString('utf8')));
    this.child.stderr.on('data', (d) => this.onData(d.toString('utf8')));
    const child = this.child;
    const finish = (result) => {
      if (this.child !== child) return;
      this.child = null;
      this.onExit(result);
    };
    const failed = (err) => finish({ code: -1, error: String(err.message || err) });
    child.on('error', failed);
    child.stdin.on('error', failed);
    child.on('close', (code) => finish({ code }));
    return { pid: this.child.pid, shell: this.shell, cwd: this.cwd };
  }

  write(data) {
    if (!this.child || !this.child.stdin.writable) return false;
    this.child.stdin.write(data);
    return true;
  }

  resize(rows, cols) {
    this.rows = rows; this.cols = cols;
    this.write(`\x1b]resize;${rows};${cols}\x07`);
  }

  kill() {
    if (this.child) { try { this.child.kill('SIGTERM'); } catch { /* gone */ } }
  }
}

module.exports = { PtySession, PY_BRIDGE };
