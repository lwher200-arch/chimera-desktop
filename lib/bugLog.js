'use strict';
/**
 * lib/bugLog.js — 桌面端独立 bug 日志（v0.3.29）。
 *
 * 与 node/node.log 分开：node.log 是节点运行流水，bug.log 只记值得修的错误。
 * 文件：userData/bug.log（JSONL，一行一条）。
 * 格式定死：{ts, module, level, summary, context}。
 *   ts：ISO8601 UTC；module：main|renderer|node|updater|forum|ipc；
 *   level：error|warn|info；summary：≤200 字；context：结构化元数据对象。
 *
 * 脱敏硬约束（写死在这里，不靠调用方自觉）：
 *  - 不记原始消息全文、不记 token / 密码 / 密钥。context 的 key 命中黑名单
 *    （token|password|secret|apiKey|auth|credential 等）整项丢弃；
 *    body/message/text/content 这类可能装全文的 key 一律丢弃；
 *    summary 里 `token=xxx` / `password: xxx` 形的值替换成 <redacted>；
 *    所有字符串值截断到 200 字；非标量 context 值（对象/数组）丢弃。
 *  - 链/节点数据只含哈希与元数据（调用方只传 seq / 版本号 / 状态码这类）。
 *
 * 轮转：超 512KB 只留末 1000 行；每 50 次写顺带清掉 30 天前的旧行；
 * 写失败、轮转失败永不抛错、不影响主流程。
 */
const fs = require('node:fs');
const path = require('node:path');

const MAX_BYTES = 512 * 1024;
const MAX_LINES = 1000;
const MAX_SUMMARY_LEN = 200;
const MAX_CONTEXT_VALUE_LEN = 200;
const RETENTION_DAYS = 30;
const MAINTAIN_EVERY_WRITES = 50;

// key 黑名单：命中即整项丢弃（大小写不敏感）。
const SENSITIVE_KEY = /(token|password|passwd|secret|apikey|api_key|auth|credential|private|session)/i;
// 可能装原始全文的 key：一律丢弃，不赌内容。
const FORBIDDEN_CONTEXT_KEYS = new Set(['body', 'message', 'text', 'content', 'password', 'token']);
// summary 里的 `token=xxx` / `password: xxx` 形明文值。
const SECRET_VALUE_IN_SUMMARY = /(token|password|passwd|secret|api[_-]?key)\s*[:=]\s*\S+/gi;

const VALID_MODULES = new Set(['main', 'renderer', 'node', 'updater', 'forum', 'ipc']);
const VALID_LEVELS = new Set(['error', 'warn', 'info']);

function scrubSummary(summary) {
  let s = String(summary == null ? '' : summary).trim();
  if (!s) s = 'unspecified';
  s = s.replace(SECRET_VALUE_IN_SUMMARY, '$1=<redacted>');
  if (s.length > MAX_SUMMARY_LEN) s = s.slice(0, MAX_SUMMARY_LEN);
  return s;
}

function sanitizeContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return {};
  const out = {};
  for (const [k, v] of Object.entries(context)) {
    if (typeof k !== 'string') continue;
    if (FORBIDDEN_CONTEXT_KEYS.has(k.toLowerCase())) continue;
    if (SENSITIVE_KEY.test(k)) continue;
    if (typeof v === 'string') {
      out[k] = v.length > MAX_CONTEXT_VALUE_LEN ? v.slice(0, MAX_CONTEXT_VALUE_LEN) : v;
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      out[k] = v;
    }
    // 对象 / 数组 / undefined / 函数：一律丢弃（防嵌套藏 token 与全文）。
  }
  return out;
}

function sanitizeEntry(module, level, summary, context) {
  const m = VALID_MODULES.has(module) ? module : 'unknown';
  const l = VALID_LEVELS.has(level) ? level : 'error';
  return {
    ts: new Date().toISOString(),
    module: m,
    level: l,
    summary: scrubSummary(summary),
    context: sanitizeContext(context),
  };
}

class BugLog {
  /**
   * @param {object} opts { file, maxBytes, maxLines, retentionDays }
   * file 必填：bug.log 完整路径（通常是 userData/bug.log）。
   */
  constructor(opts = {}) {
    if (!opts.file) throw new Error('BugLog: file is required');
    this.file = opts.file;
    this.stateFile = `${opts.file}.state.json`;
    this.maxBytes = opts.maxBytes || MAX_BYTES;
    this.maxLines = opts.maxLines || MAX_LINES;
    this.retentionDays = opts.retentionDays != null ? opts.retentionDays : RETENTION_DAYS;
    this._writesSinceMaintain = 0;
  }

  /** 写一条。成功返回 entry，写失败返回 null（永不抛错）。 */
  write(module, level, summary, context) {
    const entry = sanitizeEntry(module, level, summary, context);
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
      this._writesSinceMaintain += 1;
      if (this._writesSinceMaintain >= MAINTAIN_EVERY_WRITES) {
        this._writesSinceMaintain = 0;
        this._maintain();
      }
      return entry;
    } catch { return null; }
  }

  error(module, summary, context) { return this.write(module, 'error', summary, context); }
  warn(module, summary, context) { return this.write(module, 'warn', summary, context); }
  info(module, summary, context) { return this.write(module, 'info', summary, context); }

  /** 读全部有效条目（坏行跳过）。 */
  readAll() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const out = [];
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        try {
          const e = JSON.parse(line);
          if (e && typeof e.ts === 'string' && typeof e.summary === 'string') out.push(e);
        } catch { /* 坏行跳过 */ }
      }
      return out;
    } catch { return []; }
  }

  /** 已上报游标（ISO 时间戳），没有返回 null。 */
  uploadedThroughTs() {
    return this._uploadCursor()?.uploadedThroughTs || null;
  }

  _uploadCursor() {
    try {
      const s = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      return (s && typeof s.uploadedThroughTs === 'string') ? s : null;
    } catch { return null; }
  }

  /** 读比游标新的条目（最多 limit 条），供手动上报用。 */
  readNewerThanCursor(limit = 50) {
    const cursor = this._uploadCursor();
    const all = this.readAll();
    // 同一毫秒可写入多条。旧版只有时间戳，沿用该毫秒已全部上报的含义。
    let remaining = cursor?.uploadedAtTsCount ?? Infinity;
    const fresh = cursor ? all.filter((e) => {
      if (e.ts !== cursor.uploadedThroughTs) return e.ts > cursor.uploadedThroughTs;
      return remaining-- <= 0;
    }) : all;
    return fresh.slice(0, limit);
  }

  /** 上报成功后记游标（写失败不抛错）。 */
  markUploaded(ts, entries) {
    try {
      // 只计入本次成功发送的记录，上传期间新增的同毫秒记录仍然待发。
      const previous = this._uploadCursor();
      const prior = previous?.uploadedThroughTs === ts ? previous.uploadedAtTsCount || 0 : 0;
      const uploadedAtTsCount = entries
        ? prior + entries.filter(e => e.ts === ts).length
        : this.readAll().filter(e => e.ts === ts).length;
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, `${JSON.stringify({ uploadedThroughTs: ts, uploadedAtTsCount, updatedAt: new Date().toISOString() })}\n`);
      return true;
    } catch { return false; }
  }

  /** 轮转 + 清旧行：先清 30 天前旧行，再把超 512KB 的文件截到末 1000 行
   *  （仍超则从最旧逐行丢，直到达标或只剩 1 行）。失败不抛错。 */
  _maintain() {
    try {
      if (!fs.existsSync(this.file)) return;
      let lines = fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean);
      if (!lines.length) return;
      const cutoff = Date.now() - this.retentionDays * 86400000;
      const pruned = lines.filter((l) => {
        try {
          const t = Date.parse(JSON.parse(l).ts);
          return Number.isNaN(t) || t >= cutoff;
        } catch { return true; } // 坏行不删（不毁证据），只清明确过期的
      });
      let kept = pruned;
      const sizeOf = (arr) => Buffer.byteLength(`${arr.join('\n')}\n`);
      if (sizeOf(kept) > this.maxBytes) {
        kept = kept.slice(-this.maxLines);
        while (kept.length > 1 && sizeOf(kept) > this.maxBytes) kept.shift();
      }
      if (kept.length !== lines.length) {
        const tmp = `${this.file}.tmp`;
        fs.writeFileSync(tmp, kept.length ? `${kept.join('\n')}\n` : '');
        fs.renameSync(tmp, this.file);
      }
    } catch { /* 轮转失败不影响主流程 */ }
  }
}

/**
 * 接 main 进程未捕获异常 / 未处理 rejection 到 bug.log。
 * Node 推荐做法：记完后退出进程（只是多留了一条 bug 记录再走，
 * 不是把致命错吞掉带病继续跑）。proc 供测试注入假对象；正常传 process。
 * 返回卸载函数。
 */
function installBugHandlers(proc, bugLog) {
  if (!proc || typeof proc.on !== 'function' || !bugLog) return () => {};
  const nameOf = (err) => (err && err.name) || 'Error';
  const msgOf = (err) => String((err && err.message) || err || 'unknown');
  const onUncaught = (err) => {
    try { bugLog.error('main', `uncaughtException: ${nameOf(err)}`, { message: msgOf(err) }); } catch { /* 记不上也照常退出 */ }
    try { if (typeof proc.exit === 'function') proc.exit(1); } catch { /* ignore */ }
  };
  const onRejection = (reason) => {
    try { bugLog.error('main', `unhandledRejection: ${nameOf(reason)}`, { message: msgOf(reason) }); } catch { /* ignore */ }
    try { if (typeof proc.exit === 'function') proc.exit(1); } catch { /* ignore */ }
  };
  proc.on('uncaughtException', onUncaught);
  proc.on('unhandledRejection', onRejection);
  return () => {
    try { if (typeof proc.removeListener === 'function') proc.removeListener('uncaughtException', onUncaught); } catch { /* ignore */ }
    try { if (typeof proc.removeListener === 'function') proc.removeListener('unhandledRejection', onRejection); } catch { /* ignore */ }
  };
}

module.exports = {
  BugLog,
  installBugHandlers,
  sanitizeEntry,
  sanitizeContext,
  scrubSummary,
  MAX_BYTES,
  MAX_LINES,
  MAX_SUMMARY_LEN,
  RETENTION_DAYS,
};
