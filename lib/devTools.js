'use strict';
/**
 * lib/devTools.js — EternaTide 开发分区具体工具（v0.3.44，A 档）。
 *
 * 规则（coldhao 锁定 A 档）：只读自动；写文件/跑命令每次弹确认，
 * 第一版不记住选择；确认/取消/结果全进只追加本地日志
 * （userData/dev-calls.jsonl）。路径围栏：一切文件操作只在绑定
 * 工作区根内，防穿越与软链逃逸。git 提交/部署/删数据/改权限/
 * 联网写不在本版执行面：命令拦截明示需 coldhao 批准。
 *
 * 纯 Node 实现，主进程注入 confirm 回调（Electron dialog）与日志
 * 路径；测试注入假 confirm 验证「取消不落盘、命令不启动」。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const MAX_READ_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 200 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.venv', '__pycache__']);

// 需 coldhao 批准、本版不执行的命令类：提交/推送/部署/删数据/
// 改权限/联网写。命中即拦截并明示，不启动进程。
const BLOCKED_PATTERNS = [
  { re: /\bgit\s+(commit|push|reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D)\b/, why: 'git 提交/推送/强重置需 coldhao 批准' },
  { re: /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/, why: '递归强删需 coldhao 批准' },
  { re: /\b(chmod|chown|setfacl)\b/, why: '改权限需 coldhao 批准' },
  { re: /\b(systemctl|service)\s+(start|stop|restart|enable|disable)\b/, why: '服务启停/部署需 coldhao 批准' },
  { re: /\b(npm|pnpm|yarn)\s+publish\b/, why: '发布需 coldhao 批准' },
  { re: /\bcurl\b[^|;]*(-X\s*(POST|PUT|DELETE|PATCH)|--data|--upload-file|-T\s)/, why: '联网写操作需 coldhao 批准' },
  { re: /\b(scp|rsync)\b[^|;]*:/, why: '联网传输需 coldhao 批准' },
  { re: /\b(shutdown|reboot|mkfs|dd\s+if=)\b/, why: '系统级操作需 coldhao 批准' },
];

function blockedReason(command) {
  const cmd = String(command || '');
  for (const p of BLOCKED_PATTERNS) if (p.re.test(cmd)) return p.why;
  return null;
}

// 路径围栏：rel 必须落在 root 内。已存在路径按 realpath 判（防软链
// 逃逸）；不存在（新建文件）按父目录 realpath 判。
function fencePath(root, rel) {
  const rootReal = fs.realpathSync(root);
  const target = path.resolve(rootReal, String(rel || '.'));
  let probe = target;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const probeReal = fs.realpathSync(probe);
  const inside = (p) => p === rootReal || p.startsWith(rootReal + path.sep);
  if (!inside(probeReal) || !inside(target)) {
    const err = new Error('路径在绑定工作区之外，已拒绝：' + rel);
    err.code = 'DEV_FENCE';
    throw err;
  }
  return target;
}

function relOf(root, abs) {
  return path.relative(fs.realpathSync(root), abs) || '.';
}

// 只追加调用日志：每条一行 JSON，确认/取消/结果/拦截全记。
class CallLog {
  constructor(filePath) { this.filePath = filePath; }
  append(entry) {
    const row = { ts: new Date().toISOString(), ...entry };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.appendFileSync(this.filePath, JSON.stringify(row) + '\n');
    return row;
  }
  tail(limit) {
    try {
      const lines = fs.readFileSync(this.filePath, 'utf8').trim().split('\n').filter(Boolean);
      return lines.slice(-(limit || 50)).map((l) => { try { return JSON.parse(l); } catch { return { raw: l }; } }).reverse();
    } catch { return []; }
  }
}

// 行级 diff（LCS，超限退化为首尾摘要）。供保存确认预览与界面展示。
function diffText(before, after, maxLines) {
  const a = String(before || '').split('\n');
  const b = String(after || '').split('\n');
  const cap = maxLines || 400;
  if (a.length > 2000 || b.length > 2000) {
    return { added: b.length, removed: a.length, text: `(文件较大，仅计数：-${a.length} +${b.length} 行)` };
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let added = 0; let removed = 0; let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push('  ' + a[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push('- ' + a[i]); removed++; i++; }
    else { out.push('+ ' + b[j]); added++; j++; }
  }
  while (i < a.length) { out.push('- ' + a[i]); removed++; i++; }
  while (j < b.length) { out.push('+ ' + b[j]); added++; j++; }
  // 先收起与改动无关的行，避免长文件开头挤掉末尾的实际编辑。
  const preview = [];
  let previous = -1;
  for (let k = 0; k < out.length; k++) {
    if (out[k][0] === ' ') continue;
    const start = Math.max(0, k - 2, previous + 1);
    if (start > previous + 1) preview.push('…');
    for (let n = start; n <= k + 2 && n < out.length; n++) {
      preview.push(out[n]);
      previous = n;
    }
  }
  const text = preview.slice(0, cap).join('\n') + (preview.length > cap ? '\n…（已截断）' : '');
  return { added, removed, text };
}

// status --porcelain=v1 -z --no-renames 单独列出删除和新增，路径不转义。
function parsePorcelain(statusText) {
  if (!statusText) return [];
  if (!statusText.endsWith('\0')) throw new Error('Git 变更列表不完整，请刷新');
  return statusText.slice(0, -1).split('\0').map((line) => ({
    xy: line.slice(0, 2), file: line.slice(3),
  }));
}

function displayPath(file) {
  return /[\x00-\x1f]|^\s|\s$/.test(file) ? JSON.stringify(file) : file;
}

// 项目根绑定校验（负向项）：不存在/非目录抛错，调用方校验
// 通过后才写 store，原绑定不变。
function validateRoot(root) {
  if (!root || typeof root !== 'string' || !root.trim()) {
    const err = new Error('路径不存在或不是目录：' + root);
    err.code = 'DEV_BAD_ROOT';
    throw err;
  }
  let st;
  try { st = fs.statSync(root); } catch {
    const err = new Error('路径不存在或不是目录：' + root);
    err.code = 'DEV_BAD_ROOT';
    throw err;
  }
  if (!st.isDirectory()) {
    const err = new Error('路径不存在或不是目录：' + root);
    err.code = 'DEV_BAD_ROOT';
    throw err;
  }
  return fs.realpathSync(root);
}

class DevTools {
  /**
   * @param {object} opts
   * @param {() => string} opts.getRoot 绑定工作区根（绝对路径）
   * @param {CallLog} opts.log
   * @param {(req:object)=>Promise<boolean>} opts.confirm A 档确认
   * @param {string} opts.backupDir 写前备份目录（可回滚）
   */
  constructor(opts) {
    this.getRoot = opts.getRoot;
    this.log = opts.log;
    this.confirm = opts.confirm;
    this.backupDir = opts.backupDir;
  }

  root() {
    const r = this.getRoot();
    if (!r || !fs.existsSync(r) || !fs.statSync(r).isDirectory()) {
      const err = new Error('未绑定本地工作区根，或路径不存在：' + (r || '(空)'));
      err.code = 'DEV_NO_ROOT';
      throw err;
    }
    return fs.realpathSync(r);
  }

  // ① 文件树（只读）：一层目录，目录优先；跳过 .git 等重目录标记。
  listDir(rel) {
    const root = this.root();
    const abs = fencePath(root, rel || '.');
    const entries = fs.readdirSync(abs, { withFileTypes: true }).map((e) => {
      const childRel = relOf(root, path.join(abs, e.name));
      let size = null;
      if (e.isFile()) { try { size = fs.statSync(path.join(abs, e.name)).size; } catch { /* ignore */ } }
      return { name: e.name, rel: childRel, dir: e.isDirectory(), symlink: e.isSymbolicLink(), size, skipped: SKIP_DIRS.has(e.name) };
    }).sort((x, y) => (y.dir - x.dir) || x.name.localeCompare(y.name));
    this.log.append({ kind: 'list', rel: rel || '.', result: 'ok', count: entries.length });
    return { root, rel: relOf(root, abs), entries };
  }

  // ① 查看文件（只读）：限大小、二进制明示。
  readFile(rel) {
    const root = this.root();
    const abs = fencePath(root, rel);
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error('不是文件：' + rel);
    if (st.size > MAX_READ_BYTES) throw new Error(`文件过大（${st.size} 字节，上限 ${MAX_READ_BYTES}），不在界面打开`);
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) throw new Error('二进制文件，不在界面打开：' + rel);
    const content = buf.toString('utf8');
    this.log.append({ kind: 'read', rel, result: 'ok', bytes: st.size });
    return { rel, content, bytes: st.size, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  }

  // ① 搜索（只读）：文件名 + 内容（跳重目录，限结果数）。
  search(query, limit) {
    const root = this.root();
    const q = String(query || '').trim();
    if (!q) return { query: q, hits: [] };
    const cap = limit || 100;
    const hits = [];
    const walk = (dir) => {
      if (hits.length >= cap) return;
      let names;
      try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        if (hits.length >= cap) return;
        if (SKIP_DIRS.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        const rel = relOf(root, abs);
        if (e.isDirectory()) { walk(abs); continue; }
        if (!e.isFile()) continue;
        if (e.name.toLowerCase().includes(q.toLowerCase())) hits.push({ rel, match: 'name' });
        try {
          const st = fs.statSync(abs);
          if (st.size > MAX_READ_BYTES) continue;
          const text = fs.readFileSync(abs, 'utf8');
          const idx = text.toLowerCase().indexOf(q.toLowerCase());
          if (idx >= 0) {
            const line = text.slice(0, idx).split('\n').length;
            hits.push({ rel, match: 'content', line });
          }
        } catch { /* unreadable */ }
      }
    };
    walk(root);
    this.log.append({ kind: 'search', query: q, result: 'ok', count: hits.length });
    return { query: q, hits: hits.slice(0, cap) };
  }

  // ② 编辑保存（A 档）：确认框带路径+diff，取消不落盘；确认后
  // 写前备份（可回滚），全程记日志。不记住选择。
  async writeFile(rel, content, expectedSha, expectedRoot) {
    const root = this.root();
    const abs = fencePath(root, rel);
    const check = () => {
      if ((expectedRoot !== undefined && expectedRoot !== root) || this.root() !== root || fencePath(root, rel) !== abs) {
        throw new Error('当前项目或路径已变化，请重新打开');
      }
      const buf = fs.existsSync(abs) ? fs.readFileSync(abs) : null;
      const sha = buf && crypto.createHash('sha256').update(buf).digest('hex');
      if (expectedSha !== undefined && expectedSha !== sha) {
        throw new Error('文件已存在或已被修改，请重新打开后核对');
      }
      return buf ? buf.toString('utf8') : '';
    };
    const before = check();
    const diff = diffText(before, content);
    const ok = await this.confirm({
      kind: 'write', rel, root,
      title: '保存文件？',
      detail: `路径：${abs}\n改动：+${diff.added} -${diff.removed} 行\n\n${diff.text.length > 3000 ? diff.text.slice(0, 3000) + '\n…（已截断）' : diff.text}`,
    });
    if (!ok) {
      this.log.append({ kind: 'write', rel, decision: 'cancelled', result: 'not-written' });
      return { written: false, cancelled: true, rel };
    }
    check();
    let backup = null;
    if (fs.existsSync(abs)) {
      fs.mkdirSync(this.backupDir, { recursive: true });
      backup = path.join(this.backupDir,
        `${Date.now()}-${crypto.createHash('sha256').update(abs).digest('hex').slice(0, 8)}-${path.basename(abs)}`);
      fs.copyFileSync(abs, backup);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (expectedSha === null) {
      fs.writeFileSync(abs, content, { flag: 'wx' });
    } else {
      const tmp = abs + '.chimera-' + crypto.randomBytes(6).toString('hex');
      fs.writeFileSync(tmp, content, { flag: 'wx', mode: fs.existsSync(abs) ? fs.statSync(abs).mode : 0o666 });
      fs.renameSync(tmp, abs);
    }
    const sha256 = crypto.createHash('sha256').update(content).digest('hex');
    this.log.append({ kind: 'write', rel, decision: 'confirmed', result: 'ok', added: diff.added, removed: diff.removed, backup, sha256 });
    return { written: true, rel, added: diff.added, removed: diff.removed, backup, sha256 };
  }

  // ③ git status / 真 diff（只读，execFile 不走 shell）。
  git(args) {
    const root = this.root();
    return new Promise((resolve) => {
      execFile('git', args, { cwd: root, timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        // 机器读取的状态记录不能按显示长度截断，仍受 maxBuffer 限制。
        const out = String(stdout || '');
        resolve({ code: err ? (err.code || 1) : 0, stdout: args.includes('-z') ? out : out.slice(0, MAX_OUTPUT_CHARS), stderr: String(stderr || '').slice(0, 4000) });
      });
    });
  }

  async gitStatus() {
    // -z 下状态路径从仓库根目录算起。面板和后续 Git 操作都相对于所选项目。
    const [r, prefix, branch] = await Promise.all([
      this.git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.']),
      this.git(['rev-parse', '--show-prefix']),
      this.git(['rev-parse', '--abbrev-ref', 'HEAD']),
    ]);
    if (!r.code && prefix.code) throw new Error(prefix.stderr || '无法读取项目相对路径');
    const base = prefix.stdout.replace(/\n$/, '');
    const files = r.code ? [] : parsePorcelain(r.stdout).map(({ xy, file }) => {
      if (!file.startsWith(base)) throw new Error('状态包含当前项目外的文件，请刷新');
      return { xy, file: file.slice(base.length) };
    });
    this.log.append({ kind: 'git-status', result: r.code === 0 ? 'ok' : 'error', code: r.code });
    const status = files.map(({ xy, file }) => xy + ' ' + displayPath(file)).join('\n');
    return { branch: branch.stdout.trim(), files, status, code: r.code, stderr: r.stderr };
  }

  async gitDiff(rel) {
    if (rel) fencePath(this.root(), rel);
    const args = ['--literal-pathspecs', 'diff', '--relative', '--no-renames'];
    const [working, staged] = await Promise.all([
      this.git([...args, '--', rel || '.']),
      this.git([...args, '--cached', '--', rel || '.']),
    ]);
    const r = working.code ? working : staged;
    this.log.append({ kind: 'git-diff', rel: rel || null, result: r.code === 0 ? 'ok' : 'error', code: r.code });
    const diff = staged.stdout ? '--- staged ---\n' + staged.stdout +
      (working.stdout ? '\n--- unstaged ---\n' + working.stdout : '') : working.stdout;
    return { diff, code: r.code, stderr: r.stderr };
  }

  // ④⑤ 终端/测试构建（A 档）：每次确认（完整命令+工作目录），
  // 取消不启动；拦截类命令不进确认、直接明示需批准。等效通道：
  // 非交互 shell 捕获输出（非 PTY，界面明示），超时 120 秒。
  async runCommand(command) {
    const root = this.root();
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('命令为空');
    const blocked = blockedReason(cmd);
    if (blocked) {
      this.log.append({ kind: 'run', command: cmd, decision: 'blocked', result: 'not-started', why: blocked });
      return { started: false, blocked: true, why: blocked, command: cmd };
    }
    const ok = await this.confirm({
      kind: 'run', command: cmd, root,
      title: '运行命令？',
      detail: `命令：${cmd}\n工作目录：${root}\n\n每次运行都需确认（A 档，不记住选择）。`,
    });
    if (!ok) {
      this.log.append({ kind: 'run', command: cmd, decision: 'cancelled', result: 'not-started' });
      return { started: false, cancelled: true, command: cmd };
    }
    const started = Date.now();
    const result = await new Promise((resolve) => {
      const child = spawn(cmd, { cwd: root, shell: true, timeout: 120000 });
      let out = ''; let errText = '';
      child.stdout.on('data', (d) => { if (out.length < MAX_OUTPUT_CHARS) out += d; });
      child.stderr.on('data', (d) => { if (errText.length < MAX_OUTPUT_CHARS) errText += d; });
      child.on('error', (e) => resolve({ code: -1, stdout: out, stderr: errText + String(e.message || e) }));
      child.on('close', (code) => resolve({ code, stdout: out.slice(0, MAX_OUTPUT_CHARS), stderr: errText.slice(0, MAX_OUTPUT_CHARS) }));
    });
    this.log.append({ kind: 'run', command: cmd, decision: 'confirmed', result: result.code === 0 ? 'ok' : 'error', code: result.code, ms: Date.now() - started });
    return { started: true, command: cmd, ...result, ms: Date.now() - started };
  }

  // git 提交入口（v0.3.46）：只提交勾选文件。确认框列全文件+
  // 提交信息，取消不提交；未勾选文件不进提交（add 只加勾选，
  // commit --only 限定路径）。推送不在此入口，仍拦截明示。
  async gitCommit(files, message) {
    const root = this.root();
    const msg = String(message || '').trim();
    const list = [...new Set((files || []).filter((f) => typeof f === 'string' && f.length))];
    if (!list.length) throw new Error('未勾选任何文件，不提交');
    if (!msg) throw new Error('提交信息为空，不提交');
    for (const f of list) fencePath(root, f);
    const st = await this.gitStatus();
    if (st.code) throw new Error(st.stderr || '无法读取 Git 变更列表');
    const changed = new Map(st.files.map(({ file, xy }) => [file, xy]));
    const unknown = list.filter((f) => !changed.has(f));
    if (unknown.length) throw new Error('勾选文件不在变更列表：' + unknown.join(', '));
    const ok = await this.confirm({
      kind: 'git-commit', root,
      title: '提交勾选文件？',
      detail: `工作目录：${root}\n提交信息：${msg}\n文件（${list.length}，未勾选不进提交）：\n${list.map(displayPath).join('\n')}\n\n只提交不推送；推送仍需单独批准。`,
    });
    if (!ok) {
      this.log.append({ kind: 'git-commit', files: list, decision: 'cancelled', result: 'not-committed' });
      return { committed: false, cancelled: true };
    }
    // --only 可直接提交已跟踪的路径。只添加新文件，避免已暂存删除的路径再次 add。
    const fresh = list.filter((f) => changed.get(f) === '??');
    const add = fresh.length ? await this.git(['--literal-pathspecs', 'add', '--', ...fresh]) : { code: 0 };
    if (add.code !== 0) {
      this.log.append({ kind: 'git-commit', files: list, decision: 'confirmed', result: 'error', stage: 'add', stderr: add.stderr });
      return { committed: false, error: add.stderr || 'git add failed' };
    }
    const commit = await this.git(['--literal-pathspecs', 'commit', '--only', '-m', msg, '--', ...list]);
    if (commit.code !== 0) {
      this.log.append({ kind: 'git-commit', files: list, decision: 'confirmed', result: 'error', stage: 'commit', stderr: commit.stderr });
      return { committed: false, error: commit.stderr || commit.stdout || 'git commit failed' };
    }
    const head = await this.git(['rev-parse', '--short', 'HEAD']);
    const hash = head.stdout.trim();
    this.log.append({ kind: 'git-commit', files: list, message: msg, decision: 'confirmed', result: 'ok', hash });
    return { committed: true, hash, files: list, message: msg };
  }

  // ⑥ 调用记录（只读）。
  callLog(limit) {
    return this.log.tail(limit || 50);
  }
}

module.exports = { DevTools, CallLog, fencePath, diffText, blockedReason, parsePorcelain, validateRoot, SKIP_DIRS };
