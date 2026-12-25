'use strict';
/**
 * lib/dataChain.js — 永汐个人数据链地基（P0，2026-12-25，用户批准
 * 「同意在独立 worktree 继续实施 P0，知悉风险」）。
 *
 * 事件模型：seq（单调递增，1 起）/ prevHash / ts / actor（人或 AI 名
 * + kind + 可选令牌指纹）/ op / target（摘要）/ payloadHash（原文
 * 规范化 JSON 的 sha256）/ confirm（确认人/方式/工作单号）/ result
 * （成败/收据号）/ hash = sha256(prevHash || 规范化事件)。
 *
 * 存储：<userData>/datachain/events.ndjson，append-only、0600（目录
 * 0700），只追加永不改写。原文只存本地：payload 的脱敏副本随事件
 * 落本地文件；密钥类键（token/password/secret/key/credential/auth
 * 等）的值绝不入链，只留其 sha256。调用方对命令/指令/提交信息等
 * 原文应只传 hash 摘要（见 main.js/devTools.js/aiChanges.js 接线），
 * payloadHash 仍可核对原文。
 *
 * 校验：整链重算（seq 连续、prevHash 链接、hash 重算）；改一字节
 * 历史事件即在该 seq 报断。链已断时 append 拒绝（fail-closed），
 * 不在坏链上续写掩盖篡改。
 *
 * 回放：按 seq 区间只读重演操作清单，不重执行写操作。
 * 锚定预留：exportAnchor() 只导出链头 hash + seq 范围 + 时间 +
 * 校验状态（无路径/内容/actor），供 P2 潮汐链锚定；本版不联网。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const GENESIS_HASH = '0'.repeat(64);
const OP_RE = /^[a-z][a-z0-9._-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const SECRET_KEY_RE = /(token|password|passwd|secret|credential|auth|api[-_]?key|private[-_]?key|session|cookie|bearer)/i;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
// 规范化 JSON：键排序、undefined 丢弃，与写入顺序无关，hash 可复算。
function canonical(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
// 脱敏副本：密钥类键的值换成 {redacted, sha256}，其余深拷贝限长。
function redact(value, depth) {
  const d = depth || 0;
  if (d > 6) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => redact(v, d + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).slice(0, 100)) {
      if (SECRET_KEY_RE.test(k)) {
        out[k] = { redacted: true, sha256: sha256(canonical(value[k])) };
      } else {
        out[k] = redact(value[k], d + 1);
      }
    }
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 2000);
  return value;
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max || 512);
}
function normActor(actor) {
  if (typeof actor === 'string') return { name: cleanText(actor, 128) || 'unknown', kind: 'unknown' };
  const a = actor || {};
  const out = {
    name: cleanText(a.name, 128) || 'unknown',
    kind: ['human', 'ai', 'system'].includes(a.kind) ? a.kind : 'unknown',
  };
  if (a.fingerprint) out.fingerprint = cleanText(a.fingerprint, 64);
  return out;
}
function normConfirm(confirm) {
  if (!confirm) return null;
  if (typeof confirm === 'string') return { by: cleanText(confirm, 128), method: 'ui' };
  const out = {
    by: cleanText(confirm.by, 128) || null,
    method: cleanText(confirm.method, 64) || 'ui',
  };
  if (confirm.workOrderId) out.workOrderId = cleanText(confirm.workOrderId, 128);
  return out;
}
function normResult(result) {
  if (!result) return { status: 'ok' };
  if (typeof result === 'string') return { status: cleanText(result, 64) || 'ok' };
  const out = { status: cleanText(result.status, 64) || 'ok' };
  if (result.receiptId) out.receiptId = cleanText(result.receiptId, 256);
  if (result.code) out.code = cleanText(result.code, 128);
  return out;
}
function eventHash(ev) {
  const { hash, ...rest } = ev;
  return sha256(ev.prevHash + '\n' + canonical(rest));
}

class DataChain {
  /** @param {{dir:string, now?:()=>Date}} opts dir=userData/datachain */
  constructor(opts) {
    if (!opts || !opts.dir) throw coded('DATA_CHAIN_BAD_DIR', '数据链目录未指定');
    this.dir = opts.dir;
    this.file = path.join(this.dir, 'events.ndjson');
    this.now = opts.now || (() => new Date());
    this._head = null; // {seq, hash, size, mtimeMs} 缓存，外部改动即失效重验
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dir, 0o700); } catch { /* Windows 无 POSIX 权限位 */ }
  }

  _readRaw() {
    try {
      const text = fs.readFileSync(this.file, 'utf8');
      return text.split('\n').filter((l) => l.trim().length);
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  }

  // 整链校验：逐行解析、seq 连续、prevHash 链接、hash 重算。
  verify() {
    const lines = this._readRaw();
    const errors = [];
    let prevHash = GENESIS_HASH;
    let headSeq = 0;
    lines.forEach((line, i) => {
      const expectSeq = i + 1;
      let ev;
      try { ev = JSON.parse(line); } catch {
        errors.push({ seq: expectSeq, code: 'parse', message: `第 ${expectSeq} 条不是合法 JSON` });
        return;
      }
      if (ev.seq !== expectSeq) {
        errors.push({ seq: expectSeq, code: 'seq-gap', message: `seq 不连续：期望 ${expectSeq}，实际 ${ev.seq}` });
      }
      if (ev.prevHash !== prevHash) {
        errors.push({ seq: expectSeq, code: 'prev-hash', message: `第 ${expectSeq} 条 prevHash 与上一条 hash 不符（断链）` });
      }
      if (!HASH_RE.test(String(ev.payloadHash || ''))) {
        errors.push({ seq: expectSeq, code: 'payload-hash', message: `第 ${expectSeq} 条 payloadHash 不合法` });
      }
      if (eventHash(ev) !== ev.hash) {
        errors.push({ seq: expectSeq, code: 'hash', message: `第 ${expectSeq} 条 hash 重算不符（内容被篡改）` });
      }
      prevHash = ev.hash;
      headSeq = ev.seq;
    });
    return {
      ok: errors.length === 0,
      count: lines.length,
      headSeq: lines.length ? headSeq : 0,
      headHash: lines.length ? prevHash : GENESIS_HASH,
      errors: errors.slice(0, 20),
    };
  }

  _headState() {
    let st = null;
    try { st = fs.statSync(this.file); } catch { st = null; }
    if (this._head && st && this._head.size === st.size && this._head.mtimeMs === st.mtimeMs) {
      return this._head;
    }
    if (!st && this._head && this._head.seq === 0) return this._head;
    const v = this.verify();
    if (!v.ok) {
      throw coded('DATA_CHAIN_BROKEN',
        '个人数据链校验未通过（' + (v.errors[0] ? v.errors[0].message : '未知') + '），拒绝在坏链上续写，请先核查本地事件文件。');
    }
    this._head = {
      seq: v.headSeq, hash: v.headHash,
      size: st ? st.size : 0, mtimeMs: st ? st.mtimeMs : 0,
    };
    return this._head;
  }

  /**
   * 追加一条事件。payload 原文只用于算 payloadHash 与本地脱敏副本；
   * 密钥类键的值不入链。返回完整事件（含 seq/hash）。
   */
  append(input) {
    const op = cleanText(input && input.op, 64);
    if (!OP_RE.test(op)) throw coded('DATA_CHAIN_BAD_OP', '数据链 op 不合法：' + op);
    this.ensureDir();
    const head = this._headState();
    const payload = input.payload === undefined ? null : input.payload;
    const ev = {
      v: 1,
      seq: head.seq + 1,
      prevHash: head.hash,
      ts: this.now().toISOString(),
      actor: normActor(input.actor),
      op,
      target: cleanText(input.target, 512) || null,
      payloadHash: sha256(canonical(payload)),
      payload: redact(payload),
      confirm: normConfirm(input.confirm),
      result: normResult(input.result),
    };
    ev.hash = eventHash(ev);
    const line = JSON.stringify(ev) + '\n';
    const fd = fs.openSync(this.file, 'a', 0o600);
    try {
      fs.writeSync(fd, line);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    try { fs.chmodSync(this.file, 0o600); } catch { /* Windows */ }
    const st = fs.statSync(this.file);
    this._head = { seq: ev.seq, hash: ev.hash, size: st.size, mtimeMs: st.mtimeMs };
    return ev;
  }

  // 查询（只读）：按 actor 名 / op / 结果状态 / seq 区间筛选，倒序分页。
  list(filter) {
    const f = filter || {};
    const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 500);
    const offset = Math.max(Number(f.offset) || 0, 0);
    const events = this._readRaw().map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean)
      .filter((ev) => (!f.actor || (ev.actor && ev.actor.name === f.actor))
        && (!f.op || ev.op === f.op)
        && (!f.status || (ev.result && ev.result.status === f.status))
        && (!f.fromSeq || ev.seq >= Number(f.fromSeq))
        && (!f.toSeq || ev.seq <= Number(f.toSeq)));
    const total = events.length;
    const page = events.slice().reverse().slice(offset, offset + limit);
    return { total, events: page, verify: this.verify() };
  }

  // 回放查询（只读重演）：seq 区间内按序的操作清单，不重执行。
  replay(fromSeq, toSeq) {
    const from = Math.max(Number(fromSeq) || 1, 1);
    const to = Number(toSeq) || Number.MAX_SAFE_INTEGER;
    const steps = this._readRaw().map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((ev) => ev && ev.seq >= from && ev.seq <= to)
      .map((ev) => ({
        seq: ev.seq, ts: ev.ts, actor: ev.actor, op: ev.op, target: ev.target,
        payloadHash: ev.payloadHash, confirm: ev.confirm, result: ev.result, hash: ev.hash,
      }));
    return { fromSeq: from, toSeq: steps.length ? steps[steps.length - 1].seq : from - 1, steps, verify: this.verify() };
  }

  // 锚定接口预留：只导出链头 hash + seq 范围 + 时间，无内容/路径/actor。
  exportAnchor() {
    const v = this.verify();
    return {
      version: 1,
      kind: 'data-chain-anchor',
      fromSeq: v.count ? 1 : 0,
      toSeq: v.headSeq,
      headHash: v.headHash,
      count: v.count,
      verifyOk: v.ok,
      exportedAt: this.now().toISOString(),
    };
  }
}

module.exports = { DataChain, canonical, redact, sha256, GENESIS_HASH };
