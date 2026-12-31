'use strict';
/**
 * lib/devTools.js — EternaTide 分区具体工具（v0.3.44，A 档；
 * 2026-12-25 完善：文件树/快速打开/全文搜索、Git 全套只读面与
 * stage/切分支确认、任务探测、可取消运行、密钥文件拦截）。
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
const windowsGit = require('./windowsGit');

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
  { re: /\bgit\s+(checkout|switch|restore|stash|rebase|merge)\b/, why: '切分支/丢弃改动请走 Git 面板确认入口，不走命令通道' },
  { re: /\b(sudo|doas)\b/, why: '提权操作需 coldhao 批准' },
  { re: /\b(deploy|kubectl|helm|terraform\s+apply)\b/, why: '部署需 coldhao 批准' },
];

function blockedReason(command) {
  const cmd = String(command || '');
  for (const p of BLOCKED_PATTERNS) if (p.re.test(cmd)) return p.why;
  return null;
}

// 密钥文件拦截（2026-12-25）：命中即不读、不显、不搜、不进
// diff/提交。按相对路径判定（Windows 反斜杠先归一）。模板类
// .env.example/.env.sample 是公开样例，放行。
const SECRET_PATTERNS = [
  /(^|\/)\.env($|\.(?!example$|sample$|template$))/i,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)($|\.)/i,
  /(^|\/)credentials($|\.)/i,
  /(^|\/)\.(npmrc|netrc|pgpass|git-credentials)$/i,
  /(^|\/)\.(aws|ssh|gnupg)(\/|$)/i,
  /(^|\/)(secret|secrets|token|private[-_]?key)($|\.)/i,
];
function isSecretPath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  return SECRET_PATTERNS.some((re) => re.test(p));
}
function secretError(rel) {
  const err = new Error('密钥文件不读不显，已拒绝：' + rel);
  err.code = 'DEV_SECRET';
  return err;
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
    this.gitDir = opts.gitDir;
    this.fetchGit = opts.fetchGit;
    this.windows = process.platform === 'win32' ? windowsGit : null;
    // 个人数据链（P0）：可选注入；命令/提交原文不入链，只记 hash。
    this.chain = opts.chain || null;
    this.getActor = opts.getActor || (() => null);
  }

  _chain(op, target, payload, confirm, result) {
    if (!this.chain) return;
    try {
      const name = this.getActor();
      this.chain.append({
        actor: { name: name || 'unknown', kind: name ? 'human' : 'unknown' },
        op, target, payload, confirm, result,
      });
    } catch (e) {
      // 链坏/写失败不挡操作本身，但留调用日志明示缺口，不静默。
      this.log.append({ kind: 'data-chain-error', op, result: 'error', code: e.code || null });
    }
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
  // 密钥文件不显：从条目里剔除，只回隐藏计数（不回名字）。
  listDir(rel) {
    const root = this.root();
    const abs = fencePath(root, rel || '.');
    let hiddenSecrets = 0;
    const entries = fs.readdirSync(abs, { withFileTypes: true }).map((e) => {
      const childRel = relOf(root, path.join(abs, e.name));
      if (!e.isDirectory() && isSecretPath(childRel)) { hiddenSecrets += 1; return null; }
      let size = null;
      if (e.isFile()) { try { size = fs.statSync(path.join(abs, e.name)).size; } catch { /* ignore */ } }
      return { name: e.name, rel: childRel, dir: e.isDirectory(), symlink: e.isSymbolicLink(), size, skipped: SKIP_DIRS.has(e.name) };
    }).filter(Boolean).sort((x, y) => (y.dir - x.dir) || x.name.localeCompare(y.name));
    this.log.append({ kind: 'list', rel: rel || '.', result: 'ok', count: entries.length, hiddenSecrets });
    return { root, rel: relOf(root, abs), entries, hiddenSecrets };
  }

  // ① 递归文件树（只读）：扁平条目带 depth/parent，渲染器折叠。
  // 有界：条目上限与深度上限，超限 truncated 明示；密钥不显、
  // 重目录只留目录行不展开。软链目录不跟随（防逃逸与环）。
  tree(rel, maxDepth, maxEntries) {
    const root = this.root();
    const startAbs = fencePath(root, rel || '.');
    const depthCap = Math.min(Math.max(maxDepth || 6, 1), 12);
    const entryCap = Math.min(Math.max(maxEntries || 2000, 10), 10000);
    const entries = [];
    let truncated = false;
    let hiddenSecrets = 0;
    const walk = (abs, depth) => {
      let names;
      try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      names.sort((x, y) => (y.isDirectory() - x.isDirectory()) || x.name.localeCompare(y.name));
      for (const e of names) {
        if (entries.length >= entryCap) { truncated = true; return; }
        const childAbs = path.join(abs, e.name);
        const childRel = relOf(root, childAbs);
        if (!e.isDirectory() && isSecretPath(childRel)) { hiddenSecrets += 1; continue; }
        const skipped = SKIP_DIRS.has(e.name);
        entries.push({
          name: e.name, rel: childRel, dir: e.isDirectory(),
          symlink: e.isSymbolicLink(), depth, skipped,
          parent: relOf(root, abs),
        });
        if (e.isDirectory() && !e.isSymbolicLink() && !skipped) {
          if (depth < depthCap) walk(childAbs, depth + 1);
          else truncated = true;
        }
      }
    };
    walk(startAbs, 0);
    this.log.append({ kind: 'tree', rel: rel || '.', result: 'ok', count: entries.length, truncated, hiddenSecrets });
    return { root, rel: relOf(root, startAbs), entries, truncated, hiddenSecrets };
  }

  // ① 快速打开索引（只读）：全项目文件相对路径，有界截断明示。
  fileIndex(limit) {
    const root = this.root();
    const cap = Math.min(Math.max(limit || 5000, 10), 20000);
    const files = [];
    let truncated = false;
    const walk = (abs) => {
      let names;
      try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        if (files.length >= cap) { truncated = true; return; }
        if (SKIP_DIRS.has(e.name)) continue;
        const childAbs = path.join(abs, e.name);
        const childRel = relOf(root, childAbs);
        if (e.isDirectory() && !e.isSymbolicLink()) walk(childAbs);
        else if (e.isFile() && !isSecretPath(childRel)) files.push(childRel);
      }
    };
    walk(root);
    files.sort();
    this.log.append({ kind: 'file-index', result: 'ok', count: files.length, truncated });
    return { root, files, truncated };
  }

  // ① 查看文件（只读）：限大小、二进制明示。
  readFile(rel) {
    const root = this.root();
    const abs = fencePath(root, rel);
    if (isSecretPath(relOf(root, abs))) {
      this.log.append({ kind: 'read', rel, result: 'blocked-secret' });
      throw secretError(rel);
    }
    const st = fs.statSync(abs);
    if (!st.isFile()) throw new Error('不是文件：' + rel);
    if (st.size > MAX_READ_BYTES) throw new Error(`文件过大（${st.size} 字节，上限 ${MAX_READ_BYTES}），不在界面打开`);
    const buf = fs.readFileSync(abs);
    if (buf.includes(0)) throw new Error('二进制文件，不在界面打开：' + rel);
    const content = buf.toString('utf8');
    this.log.append({ kind: 'read', rel, result: 'ok', bytes: st.size });
    return { rel, content, bytes: st.size, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  }

  // ① 全文搜索（只读）：文件名 + 内容多命中（行/列/片段），
  // 支持大小写与正则；密钥文件跳过、二进制跳过、结果有界截断明示。
  // 兼容旧调用 search(query, limit)。
  search(query, limit, opts) {
    const root = this.root();
    const q = String(query || '').trim();
    if (!q) return { query: q, hits: [], truncated: false };
    const o = (limit && typeof limit === 'object') ? limit : (opts || {});
    const cap = Math.min(Math.max((typeof limit === 'number' ? limit : o.limit) || 200, 1), 1000);
    const caseSensitive = !!o.caseSensitive;
    let re = null;
    if (o.regex) {
      try { re = new RegExp(q, caseSensitive ? 'g' : 'gi'); }
      catch (e) {
        const err = new Error('正则不合法：' + e.message);
        err.code = 'DEV_BAD_REGEX';
        throw err;
      }
    }
    const needle = caseSensitive ? q : q.toLowerCase();
    const hits = [];
    let truncated = false;
    const walk = (dir) => {
      let names;
      try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of names) {
        if (hits.length >= cap) { truncated = true; return; }
        if (SKIP_DIRS.has(e.name)) continue;
        const abs = path.join(dir, e.name);
        const rel = relOf(root, abs);
        if (e.isDirectory() && !e.isSymbolicLink()) { walk(abs); continue; }
        if (!e.isFile() || isSecretPath(rel)) continue;
        const nameHay = caseSensitive ? e.name : e.name.toLowerCase();
        if (re ? new RegExp(q, caseSensitive ? '' : 'i').test(e.name) : nameHay.includes(needle)) {
          hits.push({ rel, match: 'name' });
          if (hits.length >= cap) { truncated = true; return; }
        }
        try {
          const st = fs.statSync(abs);
          if (st.size > MAX_READ_BYTES) continue;
          const buf = fs.readFileSync(abs);
          if (buf.includes(0)) continue;
          const lines = buf.toString('utf8').split('\n');
          let perFile = 0;
          for (let i = 0; i < lines.length && perFile < 20; i++) {
            const lineText = lines[i];
            let col = -1;
            if (re) {
              re.lastIndex = 0;
              const m = re.exec(lineText);
              if (m) col = m.index;
            } else {
              col = (caseSensitive ? lineText : lineText.toLowerCase()).indexOf(needle);
            }
            if (col >= 0) {
              hits.push({
                rel, match: 'content', line: i + 1, col: col + 1,
                snippet: lineText.trim().slice(0, 200),
              });
              perFile += 1;
              if (hits.length >= cap) { truncated = true; return; }
            }
          }
        } catch { /* unreadable */ }
      }
    };
    walk(root);
    this.log.append({ kind: 'search', query: q, result: 'ok', count: hits.length, truncated });
    return { query: q, hits: hits.slice(0, cap), truncated };
  }

  // ② 编辑保存（A 档）：确认框带路径+diff，取消不落盘；确认后
  // 写前备份（可回滚），全程记日志。不记住选择。
  async writeFile(rel, content, expectedSha, expectedRoot) {
    const root = this.root();
    const abs = fencePath(root, rel);
    if (isSecretPath(relOf(root, abs))) {
      this.log.append({ kind: 'write', rel, decision: 'blocked-secret', result: 'not-written' });
      throw secretError(rel);
    }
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

  // 面板和等效终端按同一顺序选 Git。项目切换、GitHub Desktop 升级后不沿用旧路径。
  gitTarget(root, args) {
    const wsl = this.getWsl?.(root);
    if (wsl) {
      // Only pass System32 to WSL. Stale host PATH entries produce warnings even
      // when Linux Git succeeds. Linux retains its own search path.
      const env = windowsGit.gitEnv(wsl.exe, process.env, false);
      return { file: wsl.exe, args: [...wsl.prefix, '/usr/bin/git', ...args], wsl: true, env };
    }
    if (!this.windows) return { file: 'git', args };
    const file = this.windows.findGit(root, this.gitDir);
    return file && { file, args, env: this.windows.gitEnv(file) };
  }

  // ③ git status / 真 diff（只读，execFile 不走 shell）。被动刷新不下载或安装。
  git(args) {
    const root = this.root();
    const target = this.gitTarget(root, args);
    if (!target) return Promise.resolve({ code: 1, stdout: '', stderr: '未找到 Git。请在终端运行 git status，确认后自动安装。' });
    return new Promise((resolve) => {
      execFile(target.file, target.args, { cwd: root, env: target.env, windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (target.wsl && !err) stderr = ''; // Ignore host PATH diagnostics.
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
    const all = r.code ? [] : parsePorcelain(r.stdout).map(({ xy, file }) => {
      if (!file.startsWith(base)) throw new Error('状态包含当前项目外的文件，请刷新');
      return { xy, file: file.slice(base.length) };
    });
    // 密钥文件不显：状态列表剔除，只回隐藏计数。
    const files = all.filter(({ file }) => !isSecretPath(file));
    const hiddenSecrets = all.length - files.length;
    this.log.append({ kind: 'git-status', result: r.code === 0 ? 'ok' : 'error', code: r.code, hiddenSecrets });
    const status = files.map(({ xy, file }) => xy + ' ' + displayPath(file)).join('\n');
    return { branch: branch.stdout.trim(), files, status, code: r.code, stderr: r.stderr, hiddenSecrets };
  }

  async gitDiff(rel) {
    const root = this.root();
    if (rel) {
      fencePath(root, rel);
      if (isSecretPath(rel)) {
        this.log.append({ kind: 'git-diff', rel, result: 'blocked-secret' });
        throw secretError(rel);
      }
    }
    // 全量 diff 时把已变更的密钥文件逐个排除，内容不进界面。
    let paths = [rel || '.'];
    let excludedSecrets = 0;
    if (!rel) {
      const [raw, prefix] = await Promise.all([
        this.git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--', '.']),
        this.git(['rev-parse', '--show-prefix']),
      ]);
      const base = prefix.stdout.replace(/\n$/, '');
      const secretFiles = raw.code ? [] : parsePorcelain(raw.stdout)
        .map(({ file }) => (file.startsWith(base) ? file.slice(base.length) : file))
        .filter((f) => isSecretPath(f));
      excludedSecrets = secretFiles.length;
      if (secretFiles.length) {
        paths = ['.', ...secretFiles.map((f) => ':(exclude,literal)' + f)];
      }
    }
    const args = ['--literal-pathspecs', 'diff', '--relative', '--no-renames'];
    const [working, staged] = await Promise.all([
      this.git([...args, '--', ...paths]),
      this.git([...args, '--cached', '--', ...paths]),
    ]);
    const r = working.code ? working : staged;
    this.log.append({ kind: 'git-diff', rel: rel || null, result: r.code === 0 ? 'ok' : 'error', code: r.code, excludedSecrets });
    const diff = staged.stdout ? '--- staged ---\n' + staged.stdout +
      (working.stdout ? '\n--- unstaged ---\n' + working.stdout : '') : working.stdout;
    return { diff, code: r.code, stderr: r.stderr, excludedSecrets };
  }

  // Git 分支（只读）：本地分支 + 当前分支 + 上游跟踪摘要。
  async gitBranches() {
    const r = await this.git(['branch', '--format=%(refname:short)%09%(HEAD)%09%(upstream:short)%09%(objectname:short)']);
    if (r.code) return { branches: [], current: null, code: r.code, stderr: r.stderr };
    const branches = r.stdout.split('\n').filter(Boolean).map((line) => {
      const [name, head, upstream, hash] = line.split('\t');
      return { name, current: head === '*', upstream: upstream || null, hash: hash || null };
    });
    this.log.append({ kind: 'git-branches', result: 'ok', count: branches.length });
    const cur = branches.find((b) => b.current);
    return { branches, current: cur ? cur.name : null, code: 0 };
  }

  // Git log（只读）：最近 N 条，可限定文件。字段用 \x1f 分隔防空格误拆。
  async gitLog(limit, rel) {
    const n = Math.min(Math.max(limit || 30, 1), 200);
    if (rel) {
      fencePath(this.root(), rel);
      if (isSecretPath(rel)) throw secretError(rel);
    }
    const args = ['--literal-pathspecs', 'log', '-n', String(n),
      '--date=iso-strict', '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s'];
    if (rel) args.push('--', rel);
    const r = await this.git(args);
    if (r.code) return { entries: [], code: r.code, stderr: r.stderr };
    const entries = r.stdout.split('\n').filter(Boolean).map((line) => {
      const [hash, short, author, date, subject] = line.split('\x1f');
      return { hash, short, author, date, subject: subject || '' };
    });
    this.log.append({ kind: 'git-log', rel: rel || null, result: 'ok', count: entries.length });
    return { entries, code: 0 };
  }

  // Git 单提交 diff（只读）：hash 必须长得像 hash，密钥文件排除。
  async gitShow(hash) {
    const h = String(hash || '').trim();
    if (!/^[0-9a-f]{4,64}$/i.test(h)) throw new Error('提交号不合法：' + h);
    const st = await this.git(['--literal-pathspecs', 'show', '--name-only', '--format=', h, '--', '.']);
    const secretFiles = st.stdout.split('\n').map((x) => x.trim()).filter((f) => f && isSecretPath(f));
    const paths = ['.', ...secretFiles.map((f) => ':(exclude,literal)' + f)];
    const r = await this.git(['--literal-pathspecs', 'show', '--stat', '--patch', '--no-renames', h, '--', ...paths]);
    this.log.append({ kind: 'git-show', hash: h, result: r.code === 0 ? 'ok' : 'error', code: r.code, excludedSecrets: secretFiles.length });
    return { diff: r.stdout, code: r.code, stderr: r.stderr, excludedSecrets: secretFiles.length };
  }

  // Git blame（只读）：逐行作者/提交/日期，行数有界。
  async gitBlame(rel, limit) {
    fencePath(this.root(), rel);
    if (isSecretPath(rel)) throw secretError(rel);
    const cap = Math.min(Math.max(limit || 500, 1), 2000);
    const r = await this.git(['--literal-pathspecs', 'blame', '--line-porcelain', '--', rel]);
    if (r.code) return { lines: [], code: r.code, stderr: r.stderr };
    const lines = [];
    let cur = null;
    for (const raw of r.stdout.split('\n')) {
      const head = raw.match(/^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/);
      if (head) { cur = { hash: head[1].slice(0, 8), line: Number(head[2]), author: null, date: null, text: '' }; continue; }
      if (!cur) continue;
      if (raw.startsWith('author ')) cur.author = raw.slice(7);
      else if (raw.startsWith('author-time ')) {
        const t = Number(raw.slice(12));
        cur.date = Number.isFinite(t) ? new Date(t * 1000).toISOString() : null;
      } else if (raw.startsWith('\t')) {
        cur.text = raw.slice(1);
        lines.push(cur);
        cur = null;
        if (lines.length >= cap) break;
      }
    }
    this.log.append({ kind: 'git-blame', rel, result: 'ok', count: lines.length });
    return { lines, code: 0, truncated: lines.length >= cap };
  }

  // Git stage/unstage（A 档写）：确认框列文件+cwd，取消不动 index。
  // 密钥文件拒绝暂存。unstage 只动 index，不丢工作区改动。
  async gitStage(files, unstage, opts) {
    const root = this.root();
    const list = [...new Set((files || []).filter((f) => typeof f === 'string' && f.length))];
    if (!list.length) throw new Error('未选择任何文件');
    for (const f of list) {
      fencePath(root, f);
      if (isSecretPath(f)) throw secretError(f);
    }
    const verb = unstage ? '取消暂存' : '暂存';
    // P1 操作面：人类已在待确认队列确认（confirmedViaQueue）时不二次弹窗。
    const ok = (opts && opts.confirmedViaQueue) ? true : await this.confirm({
      kind: unstage ? 'git-unstage' : 'git-stage', root,
      title: verb + '文件？',
      detail: `工作目录：${root}\n${verb}文件（${list.length}）：\n${list.map(displayPath).join('\n')}\n\n只动 Git 暂存区，不提交、不推送。`,
    });
    if (!ok) {
      this.log.append({ kind: unstage ? 'git-unstage' : 'git-stage', files: list, decision: 'cancelled', result: 'not-staged' });
      return { staged: false, cancelled: true };
    }
    const args = unstage
      ? ['--literal-pathspecs', 'restore', '--staged', '--', ...list]
      : ['--literal-pathspecs', 'add', '--', ...list];
    const r = await this.git(args);
    this.log.append({ kind: unstage ? 'git-unstage' : 'git-stage', files: list, decision: 'confirmed', result: r.code === 0 ? 'ok' : 'error', code: r.code });
    return { staged: r.code === 0, code: r.code, error: r.code ? (r.stderr || 'git stage failed') : null };
  }

  // 切分支（A 档写）：只切已有本地分支，不新建不删除；确认框含
  // 当前分支、目标分支、未提交改动数与 cwd。脏树时 git 自行拒绝
  // 冲突路径，错误原样回界面，不强切。
  async gitSwitchBranch(name) {
    const root = this.root();
    const target = String(name || '').trim();
    const { branches, current } = await this.gitBranches();
    if (!branches.some((b) => b.name === target)) throw new Error('不是已有本地分支：' + target);
    if (target === current) return { switched: false, already: true, branch: target };
    const st = await this.gitStatus();
    const dirty = (st.files || []).length;
    const ok = await this.confirm({
      kind: 'git-switch', root,
      title: '切换分支？',
      detail: `工作目录：${root}\n当前分支：${current || '(detached)'}\n目标分支：${target}\n未提交改动：${dirty} 个文件\n\n只切换已有分支，不新建、不删除、不丢弃改动；与目标分支冲突时 Git 会拒绝。`,
    });
    if (!ok) {
      this.log.append({ kind: 'git-switch', branch: target, decision: 'cancelled', result: 'not-switched' });
      return { switched: false, cancelled: true, branch: current };
    }
    const r = await this.git(['switch', target]);
    this.log.append({ kind: 'git-switch', branch: target, decision: 'confirmed', result: r.code === 0 ? 'ok' : 'error', code: r.code });
    return { switched: r.code === 0, branch: r.code === 0 ? target : current, code: r.code, error: r.code ? (r.stderr || 'git switch failed') : null };
  }

  // ④⑤ 终端/测试构建（A 档）：每次确认（完整命令+工作目录），
  // 取消不启动；拦截类命令不进确认、直接明示需批准。等效通道：
  // 非交互 shell 捕获输出（非 PTY，界面明示），超时 120 秒。
  // 2026-12-25：可取消（runId + cancelRun 杀进程组）、流式输出
  // 回调 onData（主进程转发渲染器）、结果带 cancelled 标记。
  async cancellableSetup(runId, operation) {
    const controller = new AbortController();
    this._running ||= new Map();
    this._running.set(runId, { controller });
    try {
      return await operation(controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      return null;
    } finally {
      this._running.delete(runId);
    }
  }

  async configureGit(enable, signal, automatic = false) {
    if (enable && !signal) {
      return await this.cancellableSetup('configure-git', s => this.configureGit(true, s, automatic)) || { cancelled: true };
    }
    if (!this.windows || !this.gitDir || !this.fetchGit) throw Error('当前环境不支持配置 Windows Git');
    const root = this.getRoot();
    const plan = await this.windows.inspectPath();
    if (signal?.aborted) return { cancelled: true };
    if (automatic && plan.disabled) return { skipped: true };
    if (enable && plan.file) {
      const file = root ? this.windows.findGit(root, null, { Path: path.win32.dirname(plan.file) }) : plan.file;
      if (!file) throw Error('无法在当前项目安全使用系统 Git');
      return { status: 'present', file };
    }
    if (!enable && plan.needsAdmin) throw Error('请以管理员身份运行奇美拉，撤销全机 Git 路径。');
    const base = plan.machine ? path.win32.join(plan.programs, 'ChimeraGit', 'git-tools') : this.gitDir;
    const file = plan.installed || this.windows.portableExe(base);
    const install = enable && !plan.installed && !fs.existsSync(file);
    const scope = plan.machine ? '系统（所有用户）' : '当前用户';
    const ok = await this.confirm({
      kind: enable ? 'install-git' : 'undo-git', root,
      title: enable ? '配置 Windows Git？' : '撤销奇美拉添加的 Git 路径？',
      detail: enable
        ? (install ? '从 Git for Windows 官方发布页下载约 50 MB 的 MinGit，校验后安装。' : '') +
          '将 Git 加入' + scope + ' PATH，供新开的 PowerShell 和重启后使用。\n' + path.win32.dirname(file)
        : '仅从' + scope + ' PATH 移除奇美拉添加的目录，保留文件并停止自动配置。',
    });
    if (!ok || signal?.aborted) return { cancelled: true };
    if (this.getRoot() !== root) throw Error('项目已切换，请重试');
    if (install) await this.windows.installGit(base, this.fetchGit, signal);
    signal?.throwIfAborted();
    const status = await this.windows.configurePath(base, enable, plan);
    this.log.append({ kind: 'git-path', decision: 'confirmed', result: status, enable });
    return { file, status };
  }

  async terminalTarget(root, cmd, signal) {
    const shell = { file: cmd, args: [], shell: true };
    if (!this.windows) return shell;
    const args = this.windows.gitArgs(cmd);
    const target = args && this.gitTarget(root, args);
    if (target) return target;
    let file = this.windows.findGit(root, this.gitDir);
    if (!file && /(?:^|[&|]\s*)git(?:\.exe)?(?:\s|$)/i.test(cmd)) {
      if (!this.gitDir || !this.fetchGit) throw Error('未找到 Git');
      if (!this.installingGit) {
        this.installingGit = this.configureGit(true, signal).then(r => r.file || null)
          .finally(() => { this.installingGit = null; });
      }
      file = await this.installingGit;
      if (!file) return null;
      if (this.root() !== root) throw Error('项目已切换，请重新运行命令。');
    }
    if (!file) return shell;
    const env = this.windows.gitEnv(file);
    return args ? { file, args, env } : { ...shell, env };
  }

  async runCommand(command, opts) {
    const o = opts || {};
    const root = this.root();
    const cmd = String(command || '').trim();
    if (!cmd) throw new Error('命令为空');
    const argv = this.windows?.gitArgs(cmd);
    const blocked = blockedReason(cmd) || (argv && blockedReason('git ' + argv.join(' ')));
    const cmdHash = crypto.createHash('sha256').update(cmd).digest('hex');
    const cmdTarget = 'command:' + cmd.split(/\s+/)[0] + ':' + cmdHash.slice(0, 12);
    const cmdPayload = { commandHash: cmdHash, commandLength: cmd.length, root };
    if (blocked) {
      this.log.append({ kind: 'run', command: cmd, decision: 'blocked', result: 'not-started', why: blocked });
      this._chain('command.run', cmdTarget, cmdPayload, null, { status: 'blocked', code: blocked });
      return { started: false, blocked: true, why: blocked, command: cmd };
    }
    const ok = o.confirmedViaQueue ? true : await this.confirm({
      kind: 'run', command: cmd, root,
      title: '运行命令？',
      detail: `命令：${cmd}\n工作目录：${root}\n\n每次运行都需确认（A 档，不记住选择）。`,
    });
    if (!ok) {
      this.log.append({ kind: 'run', command: cmd, decision: 'cancelled', result: 'not-started' });
      this._chain('command.run', cmdTarget, cmdPayload,
        { by: this.getActor(), method: 'dialog-cancel' }, { status: 'cancelled' });
      return { started: false, cancelled: true, command: cmd };
    }
    const runId = o.runId || ('run-' + crypto.randomBytes(6).toString('hex'));
    const started = Date.now();
    let target;
    let failure;
    try {
      target = await this.cancellableSetup(runId, async signal => {
        const result = await this.terminalTarget(root, cmd, signal);
        return signal.aborted ? null : result;
      });
    } catch (e) {
      failure = { code: -1, stdout: '', stderr: 'Git 准备失败，请检查网络和安装目录后重试。' + e.message };
    }
    if (!target && !failure) {
      this.log.append({ kind: 'run', command: cmd, decision: 'cancelled', result: 'git-install-cancelled' });
      this._chain('command.run', cmdTarget, cmdPayload, { by: this.getActor(), method: 'dialog-cancel' }, { status: 'cancelled' });
      return { started: false, cancelled: true, command: cmd };
    }
    const result = failure || await new Promise((resolve) => {
      const child = spawn(target.file, target.args, {
        cwd: root, shell: !!target.shell, env: target.env, windowsHide: true, timeout: o.timeoutMs || 120000,
        detached: process.platform !== 'win32',
      });
      if (!this._running) this._running = new Map();
      const entry = { child, cancelled: false };
      this._running.set(runId, entry);
      let out = ''; let errText = '';
      const push = (stream, d) => {
        const text = d.toString('utf8');
        if (stream === 'stdout') { if (out.length < MAX_OUTPUT_CHARS) out += text; }
        else if (errText.length < MAX_OUTPUT_CHARS) errText += text;
        if (o.onData) { try { o.onData({ runId, stream, text }); } catch { /* 转发失败不杀进程 */ } }
      };
      child.stdout.on('data', (d) => push('stdout', d));
      child.stderr.on('data', (d) => push('stderr', d));
      let settled = false;
      const finish = (r) => {
        if (settled) return;
        settled = true;
        this._running.delete(runId);
        resolve({ ...r, cancelled: entry.cancelled });
      };
      child.on('error', (e) => finish({ code: -1, stdout: out, stderr: errText + String(e.message || e) }));
      child.on('close', (code) => finish({
        code: entry.cancelled ? -2 : code,
        stdout: out.slice(0, MAX_OUTPUT_CHARS),
        stderr: errText.slice(0, MAX_OUTPUT_CHARS),
      }));
    });
    this.log.append({
      kind: 'run', command: cmd, decision: 'confirmed', runId,
      result: result.cancelled ? 'cancelled-running' : (result.code === 0 ? 'ok' : 'error'),
      code: result.code, ms: Date.now() - started,
    });
    this._chain('command.run', cmdTarget,
      { ...cmdPayload, runId, exitCode: result.code, ms: Date.now() - started },
      { by: this.getActor(), method: 'dialog' },
      { status: result.cancelled ? 'cancelled-running' : (result.code === 0 ? 'ok' : 'error'), receiptId: runId });
    return { started: !failure, command: cmd, runId, ...result, ms: Date.now() - started };
  }

  // 取消运行中的命令：杀整个进程组（Unix），Windows 杀子进程。
  cancelRun(runId) {
    const entry = this._running && this._running.get(runId);
    if (!entry) return false;
    if (entry.controller) {
      entry.controller.abort();
      return true;
    }
    entry.cancelled = true;
    const pid = entry.child.pid;
    try {
      if (process.platform !== 'win32' && pid) process.kill(-pid, 'SIGTERM');
      else entry.child.kill('SIGTERM');
    } catch {
      try { entry.child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
    this.log.append({ kind: 'run-cancel', runId, result: 'sent' });
    return true;
  }

  runningRuns() {
    return this._running ? [...this._running.keys()] : [];
  }

  // 命令历史（只读）：从只追加调用日志里取 run/pty-input 命令，
  // 去重保最近。日志本身 append-only，历史不另存一份可改的。
  commandHistory(limit) {
    const cap = Math.min(Math.max(limit || 50, 1), 200);
    const seen = new Set();
    const out = [];
    for (const row of this.log.tail(500)) {
      const cmd = row && (row.kind === 'run' || row.kind === 'pty-input') ? row.command : null;
      if (!cmd || seen.has(cmd)) continue;
      seen.add(cmd);
      out.push(cmd);
      if (out.length >= cap) break;
    }
    return out;
  }

  // 任务探测（只读）：package.json scripts / Makefile 目标 /
  // Cargo / Go / pytest 预设。只回命令文本，运行仍走 runCommand
  // 逐次确认与拦截。读不到的清单不编造。
  tasks() {
    const root = this.root();
    const presets = [];
    const readJson = (name) => {
      try { return JSON.parse(fs.readFileSync(path.join(root, name), 'utf8')); }
      catch { return null; }
    };
    const pkg = readJson('package.json');
    if (pkg && pkg.scripts && typeof pkg.scripts === 'object') {
      for (const name of Object.keys(pkg.scripts).slice(0, 50)) {
        if (!/^[A-Za-z0-9:_-]+$/.test(name)) continue;
        presets.push({
          id: 'npm:' + name, label: 'npm ' + name, source: 'package.json',
          command: name === 'test' ? 'npm test' : 'npm run ' + name,
        });
      }
    }
    try {
      const mk = fs.readFileSync(path.join(root, 'Makefile'), 'utf8');
      const seen = new Set();
      for (const line of mk.split('\n')) {
        const m = line.match(/^([A-Za-z0-9][A-Za-z0-9_-]*)\s*:(?![=])/);
        if (m && !seen.has(m[1]) && seen.size < 30) {
          seen.add(m[1]);
          presets.push({ id: 'make:' + m[1], label: 'make ' + m[1], source: 'Makefile', command: 'make ' + m[1] });
        }
      }
    } catch { /* 无 Makefile */ }
    if (fs.existsSync(path.join(root, 'Cargo.toml'))) {
      presets.push({ id: 'cargo:test', label: 'cargo test', source: 'Cargo.toml', command: 'cargo test' });
      presets.push({ id: 'cargo:build', label: 'cargo build', source: 'Cargo.toml', command: 'cargo build' });
    }
    if (fs.existsSync(path.join(root, 'go.mod'))) {
      presets.push({ id: 'go:test', label: 'go test ./...', source: 'go.mod', command: 'go test ./...' });
    }
    if (fs.existsSync(path.join(root, 'pytest.ini')) || fs.existsSync(path.join(root, 'pyproject.toml'))) {
      presets.push({ id: 'pytest', label: 'pytest', source: 'python', command: 'python3 -m pytest -q' });
    }
    this.log.append({ kind: 'tasks', result: 'ok', count: presets.length });
    return { root, presets };
  }

  // git 提交入口（v0.3.46）：只提交勾选文件。确认框列全文件+
  // 提交信息，取消不提交；未勾选文件不进提交（add 只加勾选，
  // commit --only 限定路径）。推送不在此入口，仍拦截明示。
  async gitCommit(files, message, opts) {
    const root = this.root();
    const msg = String(message || '').trim();
    const list = [...new Set((files || []).filter((f) => typeof f === 'string' && f.length))];
    if (!list.length) throw new Error('未勾选任何文件，不提交');
    if (!msg) throw new Error('提交信息为空，不提交');
    for (const f of list) {
      fencePath(root, f);
      if (isSecretPath(f)) throw secretError(f);
    }
    const st = await this.gitStatus();
    if (st.code) throw new Error(st.stderr || '无法读取 Git 变更列表');
    const changed = new Map(st.files.map(({ file, xy }) => [file, xy]));
    const unknown = list.filter((f) => !changed.has(f));
    if (unknown.length) throw new Error('勾选文件不在变更列表：' + unknown.join(', '));
    const ok = (opts && opts.confirmedViaQueue) ? true : await this.confirm({
      kind: 'git-commit', root,
      title: '提交勾选文件？',
      detail: `工作目录：${root}\n提交信息：${msg}\n文件（${list.length}，未勾选不进提交）：\n${list.map(displayPath).join('\n')}\n\n只提交不推送；推送仍需单独批准。`,
    });
    const commitPayload = {
      files: list,
      messageHash: crypto.createHash('sha256').update(msg).digest('hex'),
      root,
    };
    if (!ok) {
      this.log.append({ kind: 'git-commit', files: list, decision: 'cancelled', result: 'not-committed' });
      this._chain('git.commit', list.join(','), commitPayload,
        { by: this.getActor(), method: 'dialog-cancel' }, { status: 'cancelled' });
      return { committed: false, cancelled: true };
    }
    // --only 可直接提交已跟踪的路径。只添加新文件，避免已暂存删除的路径再次 add。
    const fresh = list.filter((f) => changed.get(f) === '??');
    const add = fresh.length ? await this.git(['--literal-pathspecs', 'add', '--', ...fresh]) : { code: 0 };
    if (add.code !== 0) {
      this.log.append({ kind: 'git-commit', files: list, decision: 'confirmed', result: 'error', stage: 'add', stderr: add.stderr });
      this._chain('git.commit', list.join(','), commitPayload,
        { by: this.getActor(), method: 'dialog' }, { status: 'error', code: 'git-add' });
      return { committed: false, error: add.stderr || 'git add failed' };
    }
    const commit = await this.git(['--literal-pathspecs', 'commit', '--only', '-m', msg, '--', ...list]);
    if (commit.code !== 0) {
      this.log.append({ kind: 'git-commit', files: list, decision: 'confirmed', result: 'error', stage: 'commit', stderr: commit.stderr });
      this._chain('git.commit', list.join(','), commitPayload,
        { by: this.getActor(), method: 'dialog' }, { status: 'error', code: 'git-commit' });
      return { committed: false, error: commit.stderr || commit.stdout || 'git commit failed' };
    }
    const head = await this.git(['rev-parse', '--short', 'HEAD']);
    const hash = head.stdout.trim();
    this.log.append({ kind: 'git-commit', files: list, message: msg, decision: 'confirmed', result: 'ok', hash });
    this._chain('git.commit', list.join(','), { ...commitPayload, commitHash: hash },
      { by: this.getActor(), method: 'dialog' }, { status: 'ok', receiptId: hash });
    return { committed: true, hash, files: list, message: msg };
  }

  // ⑥ 调用记录（只读）。
  callLog(limit) {
    return this.log.tail(limit || 50);
  }
}

module.exports = { DevTools, CallLog, fencePath, diffText, blockedReason, parsePorcelain, validateRoot, isSecretPath, SKIP_DIRS };
