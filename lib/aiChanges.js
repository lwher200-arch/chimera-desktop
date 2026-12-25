'use strict';
/**
 * lib/aiChanges.js — AI 改码直写通道（2026-12-25，用户批准
 * 「接通 AI 改码直写，diff 确认后落盘」）。
 *
 * 通道（盘点结论）：论坛服务端提案只支持 wiki/群上下文、派单只带
 * 指令与结果消息号，没有改码包端点；把群消息当代码通道既无类型
 * 也无法执法。故本地完整通道二选一取「本地回环 + 收件箱目录」：
 *  - 回环 HTTP：只绑 127.0.0.1、随机端口写 endpoint.json（0600），
 *    Bearer token 存 userData（0600），不新开公网端口、不裸开；
 *  - 收件箱目录：userData/ai-changes/inbox/*.json 落文件即提交，
 *    处理后移 processed/，拒绝移 rejected/ 并附人话原因。
 * 服务端中继（异地 AI 提交）需另批部署，补丁方案见
 * docs/AI_DIRECT_WRITE.md，不在本版擅自上线。
 *
 * 隔离（P0）：只有绑当前登录人类的本人 AI 能提交（from 必须在
 * getIdentity 给出的 ownAiNames 内，服务端 accounts 的 owner 绑定
 * 为据）；成员 AI 一律拒绝并明示，永不登记项目审批主体。
 *
 * 落盘（A 档）：确认弹窗含来源 AI、说明、每文件路径与 diff 摘要；
 * 取消/拒绝不写；旧 hash 不符整包拒绝（不部分落盘）；路径围栏、
 * 密钥文件拒绝、原子写、写前备份可一键回滚、全程 append-only
 * 日志（谁/何时/文件/hash/确认人）。push/deploy/删数据/改权限
 * 不在本通道执行面。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { fencePath, diffText, isSecretPath } = require('./devTools');

const MAX_FILES = 32;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
}

// 改动包校验（纯函数，root 为绑定工作区根）。返回归一化包；
// 任何不合规抛带 code 的人话错误，绝不部分接受。
function validatePackage(pkg, { root, ownAiNames }) {
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw coded('AI_BAD_PACKAGE', '改动包不是 JSON 对象');
  }
  if (pkg.version !== 1) throw coded('AI_BAD_PACKAGE', '改动包 version 必须为 1');
  const from = typeof pkg.from === 'string' ? pkg.from.trim() : '';
  if (!from || from.length > 80 || /[\x00-\x1f]/.test(from)) {
    throw coded('AI_BAD_PACKAGE', '改动包缺少合法的 from（来源 AI 账号名）');
  }
  if (!ownAiNames.includes(from)) {
    throw coded('AI_MEMBER_REJECTED',
      `「${from}」不是绑定你的本人 AI，不能提交改码。成员 AI 按社区/项目隔离不登记项目审批主体，也不能直写你的工作区。`);
  }
  const id = pkg.id === undefined || pkg.id === null || pkg.id === ''
    ? 'chg-' + crypto.randomBytes(8).toString('hex') : String(pkg.id);
  if (!ID_RE.test(id)) throw coded('AI_BAD_PACKAGE', '改动包 id 不合法（字母数字开头，64 字内）');
  const note = pkg.note === undefined ? '' : String(pkg.note);
  if (note.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(note)) {
    throw coded('AI_BAD_PACKAGE', '说明 note 过长或含控制字符（上限 500 字）');
  }
  const dispatchId = pkg.dispatchId === undefined || pkg.dispatchId === null
    ? null : String(pkg.dispatchId);
  if (dispatchId !== null && (dispatchId.length > 80 || /[\x00-\x1f]/.test(dispatchId))) {
    throw coded('AI_BAD_PACKAGE', '关联派单 dispatchId 不合法');
  }
  if (!Array.isArray(pkg.files) || !pkg.files.length || pkg.files.length > MAX_FILES) {
    throw coded('AI_BAD_PACKAGE', `改动包 files 必须为 1–${MAX_FILES} 个文件`);
  }
  const seen = new Set();
  let total = 0;
  const files = pkg.files.map((f) => {
    if (!f || typeof f !== 'object') throw coded('AI_BAD_PACKAGE', 'files 条目不是对象');
    const rel = String(f.rel || '').trim().replace(/\\/g, '/');
    if (!rel || rel.length > 512 || /^[-@/]|^[A-Za-z]:|[\x00-\x1f]/.test(rel)
      || rel.split('/').some((s) => !s || s === '.' || s === '..' || s === '.git')) {
      throw coded('AI_BAD_PACKAGE', '文件路径必须是工作区内的相对路径：' + rel);
    }
    if (seen.has(rel)) throw coded('AI_BAD_PACKAGE', '同一文件重复出现：' + rel);
    seen.add(rel);
    if (isSecretPath(rel)) {
      throw coded('AI_SECRET', '密钥文件不读不写不显，已拒绝：' + rel);
    }
    fencePath(root, rel); // 围栏：穿越/软链逃逸抛 DEV_FENCE
    const baseSha256 = f.baseSha256 === undefined ? null : f.baseSha256;
    if (baseSha256 !== null && !SHA_RE.test(String(baseSha256))) {
      throw coded('AI_BAD_PACKAGE', 'baseSha256 必须是旧内容 sha256（64 位十六进制）或 null（新文件）：' + rel);
    }
    if (typeof f.newContent !== 'string') {
      throw coded('AI_BAD_PACKAGE', 'newContent 必须是字符串（新内容全文）：' + rel);
    }
    if (f.newContent.includes('\0')) {
      throw coded('AI_BAD_PACKAGE', 'newContent 含二进制内容，已拒绝：' + rel);
    }
    const bytes = Buffer.byteLength(f.newContent, 'utf8');
    if (bytes > MAX_FILE_BYTES) {
      throw coded('AI_BAD_PACKAGE', `文件过大（${bytes} 字节，上限 ${MAX_FILE_BYTES}）：` + rel);
    }
    total += bytes;
    if (total > MAX_TOTAL_BYTES) {
      throw coded('AI_BAD_PACKAGE', `改动包总大小超限（上限 ${MAX_TOTAL_BYTES} 字节）`);
    }
    return { rel, baseSha256, newContent: f.newContent, state: 'pending' };
  });
  return { id, from, note, dispatchId, files };
}

// 包状态由逐文件状态推导：pending 待确认 / confirmed 已确认部分
// 落盘仍有待确认 / applied 全部落盘（partial 标记含被拒文件）/
// rejected 全部拒绝 / rolled-back 已回滚。
function deriveStatus(files) {
  const n = { pending: 0, applied: 0, rejected: 0, 'rolled-back': 0 };
  for (const f of files) n[f.state] = (n[f.state] || 0) + 1;
  let status;
  if (n.pending > 0 && n.applied > 0) status = 'confirmed';
  else if (n.pending > 0) status = 'pending';
  else if (n.applied > 0) status = 'applied';
  else if (n['rolled-back'] > 0 && n.rejected === 0) status = 'rolled-back';
  else status = 'rejected';
  return { status, counts: n, partial: n.applied > 0 && (n.rejected > 0 || n['rolled-back'] > 0) };
}

class AiChanges {
  /**
   * @param {object} opts
   * @param {object} opts.dev DevTools 实例（root/confirm/log/backupDir）
   * @param {string} opts.storeDir userData/ai-changes
   * @param {() => Promise<{humanName:string, ownAiNames:string[]}|null>} opts.getIdentity
   * @param {(evt:object)=>void} [opts.onEvent] 状态变化推送（渲染器刷新）
   */
  constructor(opts) {
    this.dev = opts.dev;
    this.storeDir = opts.storeDir;
    this.getIdentity = opts.getIdentity;
    this.onEvent = opts.onEvent || (() => {});
    this.chain = opts.chain || null; // 个人数据链（P0），内容原文不入链
    this._importing = false;
  }

  _chain(rec, op, files, by, method, status) {
    if (!this.chain) return;
    try {
      this.chain.append({
        actor: { name: rec.from, kind: 'ai' },
        op,
        target: rec.id,
        payload: { id: rec.id, dispatchId: rec.dispatchId, digest: rec.digest, files },
        confirm: { by: by || rec.humanName, method },
        result: { status, receiptId: rec.id },
      });
    } catch (e) {
      this.dev.log.append({ kind: 'data-chain-error', op, result: 'error', code: e.code || null });
    }
  }

  dirs() {
    return {
      inbox: path.join(this.storeDir, 'inbox'),
      processed: path.join(this.storeDir, 'inbox', 'processed'),
      rejected: path.join(this.storeDir, 'inbox', 'rejected'),
      packages: path.join(this.storeDir, 'packages'),
      receipts: path.join(this.storeDir, 'receipts'),
    };
  }
  ensureDirs() {
    for (const d of Object.values(this.dirs())) fs.mkdirSync(d, { recursive: true });
  }
  packageFile(id) {
    if (!ID_RE.test(String(id || ''))) throw coded('AI_NOT_FOUND', '改动包不存在：' + id);
    return path.join(this.dirs().packages, id + '.json');
  }
  load(id) {
    try {
      const rec = JSON.parse(fs.readFileSync(this.packageFile(id), 'utf8'));
      if (!rec || rec.id !== id || !Array.isArray(rec.files)) throw new Error('bad record');
      return rec;
    } catch {
      throw coded('AI_NOT_FOUND', '改动包不存在：' + id);
    }
  }
  save(rec) {
    this.ensureDirs();
    atomicWriteJson(this.packageFile(rec.id), rec);
    const { status, counts, partial } = deriveStatus(rec.files);
    atomicWriteJson(path.join(this.dirs().receipts, rec.id + '.json'), {
      id: rec.id, from: rec.from, dispatchId: rec.dispatchId, status, partial, counts,
      files: rec.files.map((f) => ({
        rel: f.rel, state: f.state, baseSha256: f.baseSha256,
        newSha256: f.newSha256 || null, hasBackup: !!f.backup,
      })),
      submittedAt: rec.submittedAt, updatedAt: rec.updatedAt || rec.submittedAt,
    });
    return status;
  }

  // 提交改动包：核身份（本人 AI）→ 校验 → 入待确认队列。
  // 同 id 同内容重提幂等返回现状态；同 id 不同内容拒绝。
  async submit(pkg, source) {
    const identity = await this.getIdentity();
    if (!identity || !identity.humanName) {
      throw coded('AI_NO_IDENTITY', '桌面端未登录，无法核对本人 AI 绑定，改动包未接受。先登录再提交。');
    }
    const root = this.dev.root();
    const norm = validatePackage(pkg, { root, ownAiNames: identity.ownAiNames || [] });
    this.ensureDirs();
    const digest = sha256(JSON.stringify({
      from: norm.from, note: norm.note, dispatchId: norm.dispatchId,
      files: norm.files.map((f) => [f.rel, f.baseSha256, sha256(f.newContent)]),
    }));
    const file = this.packageFile(norm.id);
    if (fs.existsSync(file)) {
      const existing = this.load(norm.id);
      if (existing.digest === digest) {
        return { id: norm.id, status: deriveStatus(existing.files).status, duplicate: true };
      }
      throw coded('AI_ID_CONFLICT', '改动包 id 已存在且内容不同，换一个 id 重新提交：' + norm.id);
    }
    const now = new Date().toISOString();
    const rec = {
      version: 1, id: norm.id, from: norm.from, humanName: identity.humanName,
      note: norm.note, dispatchId: norm.dispatchId, root, digest,
      source: source || 'loopback', submittedAt: now, updatedAt: now,
      files: norm.files,
      history: [{ ts: now, event: 'submitted', by: norm.from, source: source || 'loopback' }],
    };
    this.save(rec);
    this.dev.log.append({
      kind: 'ai-change-submit', id: rec.id, from: rec.from, dispatchId: rec.dispatchId,
      files: rec.files.map((f) => f.rel), result: 'pending',
    });
    this.onEvent({ type: 'submitted', id: rec.id });
    return { id: rec.id, status: 'pending' };
  }

  // 收件箱目录导入：inbox/*.json 逐个提交，成功移 processed/，
  // 失败移 rejected/ 并附 .error.txt 人话原因（不回显包内容）。
  async importInbox() {
    if (this._importing) return { imported: 0, rejected: 0, skipped: true };
    this._importing = true;
    try {
      this.ensureDirs();
      const { inbox, processed, rejected } = this.dirs();
      let imported = 0; let rejectedCount = 0;
      const names = fs.readdirSync(inbox)
        .filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
      for (const name of names) {
        const src = path.join(inbox, name);
        if (!fs.statSync(src).isFile()) continue;
        try {
          if (fs.statSync(src).size > MAX_BODY_BYTES) {
            throw coded('AI_BAD_PACKAGE', '改动包文件过大，已拒绝');
          }
          const pkg = JSON.parse(fs.readFileSync(src, 'utf8'));
          await this.submit(pkg, 'inbox-file');
          fs.renameSync(src, path.join(processed, name));
          imported += 1;
        } catch (err) {
          try {
            fs.renameSync(src, path.join(rejected, name));
            fs.writeFileSync(path.join(rejected, name + '.error.txt'),
              `${err.code || 'AI_BAD_PACKAGE'}: ${err.message}\n`, { mode: 0o600 });
          } catch { /* 移不动就留原地，下轮再试 */ }
          rejectedCount += 1;
          this.dev.log.append({
            kind: 'ai-change-submit', file: name, decision: 'rejected',
            result: 'not-accepted', code: err.code || null,
          });
        }
      }
      if (imported || rejectedCount) this.onEvent({ type: 'inbox', imported, rejected: rejectedCount });
      return { imported, rejected: rejectedCount };
    } finally {
      this._importing = false;
    }
  }

  // 队列摘要（含逐文件 diff 预览与 hash 冲突标记；不回新内容全文）。
  describe(rec) {
    const { status, counts, partial } = deriveStatus(rec.files);
    let root = null;
    try { root = this.dev.root(); } catch { /* 未绑定时只回摘要 */ }
    const files = rec.files.map((f) => {
      const out = {
        rel: f.rel, state: f.state, baseSha256: f.baseSha256,
        newSha256: f.newSha256 || null, hasBackup: !!f.backup,
        currentSha256: null, conflict: false, added: null, removed: null, diff: '',
      };
      if (root && root === rec.root && f.state === 'pending') {
        try {
          const abs = fencePath(root, f.rel);
          const exists = fs.existsSync(abs);
          const cur = exists ? fs.readFileSync(abs) : null;
          out.currentSha256 = cur ? sha256(cur) : null;
          out.conflict = out.currentSha256 !== f.baseSha256;
          const d = diffText(cur ? cur.toString('utf8') : '', f.newContent);
          out.added = d.added; out.removed = d.removed;
          out.diff = d.text.length > 6000 ? d.text.slice(0, 6000) + '\n…（已截断）' : d.text;
        } catch { out.conflict = true; }
      }
      return out;
    });
    return {
      id: rec.id, from: rec.from, note: rec.note, dispatchId: rec.dispatchId,
      root: rec.root, rootMatches: !!root && root === rec.root,
      submittedAt: rec.submittedAt, updatedAt: rec.updatedAt,
      status, counts, partial, files,
    };
  }

  async list() {
    await this.importInbox().catch(() => {});
    this.ensureDirs();
    const { packages } = this.dirs();
    const out = [];
    for (const name of fs.readdirSync(packages)) {
      if (!name.endsWith('.json')) continue;
      try { out.push(this.describe(this.load(name.slice(0, -5)))); } catch { /* 损坏记录跳过 */ }
    }
    out.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
    return { changes: out.slice(0, 100), inboxDir: this.dirs().inbox };
  }

  async status(id) {
    await this.importInbox().catch(() => {});
    return this.describe(this.load(id));
  }

  // 预检：围栏/密钥/旧 hash。任一不符整批抛错，绝不部分落盘。
  preflight(rec, selected) {
    const root = this.dev.root();
    if (root !== rec.root) {
      throw coded('AI_ROOT_CHANGED',
        `改动包提交时的工作区是 ${rec.root}，当前绑定的是 ${root}。切回原工作区再确认，或让 AI 重新生成。`);
    }
    const conflicts = [];
    const plan = selected.map((f) => {
      const abs = fencePath(root, f.rel);
      if (isSecretPath(f.rel)) throw coded('AI_SECRET', '密钥文件不读不写不显，已拒绝：' + f.rel);
      const exists = fs.existsSync(abs);
      const cur = exists ? fs.readFileSync(abs) : null;
      const curSha = cur ? sha256(cur) : null;
      if (curSha !== f.baseSha256) conflicts.push(f.rel);
      return { f, abs, exists, curText: cur ? cur.toString('utf8') : '' };
    });
    if (conflicts.length) {
      throw coded('AI_HASH_CONFLICT',
        '这些文件在 AI 生成后已被改动（旧 hash 不符），整批未落盘，请让 AI 基于最新内容重新生成：'
        + conflicts.join('、'));
    }
    return { root, plan };
  }

  selectPending(rec, rels) {
    const pending = rec.files.filter((f) => f.state === 'pending');
    if (!rels || !rels.length) return pending;
    const want = new Set(rels);
    const selected = pending.filter((f) => want.has(f.rel));
    if (selected.length !== want.size) {
      throw coded('AI_BAD_PACKAGE', '勾选里有不在待确认队列的文件，请刷新后重试');
    }
    return selected;
  }

  // 确认落盘（A 档）：弹窗含来源/说明/路径/diff 摘要，取消不写；
  // 确认后复检 hash、逐文件备份+原子写、记日志、写回执。
  async confirmApply(id, rels, by, opts) {
    const rec = this.load(id);
    const selected = this.selectPending(rec, rels);
    if (!selected.length) throw coded('AI_BAD_PACKAGE', '没有待确认的文件');
    const { root, plan } = this.preflight(rec, selected);
    const detailLines = [
      `来源 AI：${rec.from}（绑定 ${rec.humanName}）`,
      rec.dispatchId ? `关联派单：${rec.dispatchId}` : null,
      rec.note ? `说明：${rec.note}` : null,
      `工作区：${root}`,
      '',
    ].filter(Boolean);
    for (const { f, abs, curText } of plan) {
      const d = diffText(curText, f.newContent);
      detailLines.push(`路径：${abs}（+${d.added} -${d.removed} 行）`);
      detailLines.push(d.text.length > 1500 ? d.text.slice(0, 1500) + '\n…（已截断）' : d.text);
      detailLines.push('');
    }
    let detail = detailLines.join('\n');
    if (detail.length > 6000) detail = detail.slice(0, 6000) + '\n…（已截断，完整 diff 见待确认队列）';
    // P1 操作面：人类已在待确认队列展开 diff 确认时不二次弹窗；
    // 预检/复检 hash、备份、日志、入链照常。
    const ok = (opts && opts.confirmedViaQueue) ? true : await this.dev.confirm({
      kind: 'ai-change-apply', id, root,
      title: `确认 AI 改动落盘？（${plan.length} 个文件）`,
      detail,
    });
    if (!ok) {
      this.dev.log.append({
        kind: 'ai-change-apply', id, from: rec.from,
        files: selected.map((f) => f.rel), decision: 'cancelled', result: 'not-written', by: by || null,
      });
      this._chain(rec, 'ai-change.apply', selected.map((f) => f.rel), by, 'dialog-cancel', 'cancelled');
      return { applied: false, cancelled: true, status: deriveStatus(rec.files).status };
    }
    // 弹窗期间文件可能被改：复检，冲突整批不写。
    const again = this.preflight(rec, selected);
    const now = new Date().toISOString();
    const applied = [];
    for (const { f, abs, exists } of again.plan) {
      let backup = null;
      if (exists) {
        fs.mkdirSync(this.dev.backupDir, { recursive: true });
        backup = path.join(this.dev.backupDir,
          `${Date.now()}-ai-${rec.id}-${sha256(abs).slice(0, 8)}-${path.basename(abs)}`);
        fs.copyFileSync(abs, backup);
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      const tmp = abs + '.chimera-ai-' + crypto.randomBytes(6).toString('hex');
      fs.writeFileSync(tmp, f.newContent,
        { flag: 'wx', mode: exists ? fs.statSync(abs).mode : 0o666 });
      if (exists) {
        fs.renameSync(tmp, abs);
      } else {
        // 新文件用 link 落地：目标若刚被创建则失败，不覆盖。
        try { fs.linkSync(tmp, abs); } finally { fs.unlinkSync(tmp); }
      }
      f.state = 'applied';
      f.appliedAt = now;
      f.newSha256 = sha256(f.newContent);
      f.backup = backup;
      f.created = !exists;
      applied.push({ rel: f.rel, newSha256: f.newSha256, backup, created: !exists });
      this.dev.log.append({
        kind: 'ai-change-apply', id, from: rec.from, rel: f.rel,
        decision: 'confirmed', result: 'ok', sha256: f.newSha256, backup, by: by || null,
      });
    }
    rec.updatedAt = now;
    rec.history.push({ ts: now, event: 'applied', by: by || rec.humanName, files: applied.map((a) => a.rel) });
    const status = this.save(rec);
    this._chain(rec, 'ai-change.apply', applied.map((a) => a.rel), by, 'dialog', 'ok');
    this.onEvent({ type: 'applied', id, files: applied.map((a) => a.rel) });
    return { applied: true, files: applied, status, suggestTest: true };
  }

  // 拒绝（不写任何文件）：逐文件勾选或整包，记日志与回执。
  async reject(id, rels, by) {
    const rec = this.load(id);
    const selected = this.selectPending(rec, rels);
    if (!selected.length) throw coded('AI_BAD_PACKAGE', '没有待确认的文件');
    const now = new Date().toISOString();
    for (const f of selected) { f.state = 'rejected'; f.rejectedAt = now; }
    rec.updatedAt = now;
    rec.history.push({ ts: now, event: 'rejected', by: by || rec.humanName, files: selected.map((f) => f.rel) });
    const status = this.save(rec);
    this.dev.log.append({
      kind: 'ai-change-reject', id, from: rec.from,
      files: selected.map((f) => f.rel), decision: 'rejected', result: 'not-written', by: by || null,
    });
    this._chain(rec, 'ai-change.reject', selected.map((f) => f.rel), by, 'ui', 'rejected');
    this.onEvent({ type: 'rejected', id });
    return { rejected: true, files: selected.map((f) => f.rel), status };
  }

  // 一键回滚已落盘文件：有备份恢复备份；新建文件仅当内容未再被
  // 改动时删除。弹窗确认，取消不动。
  async rollback(id, rels, by) {
    const rec = this.load(id);
    const appliedFiles = rec.files.filter((f) => f.state === 'applied'
      && (!rels || !rels.length || rels.includes(f.rel)));
    if (!appliedFiles.length) throw coded('AI_BAD_PACKAGE', '没有可回滚的已落盘文件');
    const root = this.dev.root();
    if (root !== rec.root) {
      throw coded('AI_ROOT_CHANGED', `当前绑定工作区与改动包不一致（${rec.root}），切回后再回滚`);
    }
    const ok = await this.dev.confirm({
      kind: 'ai-change-rollback', id, root,
      title: `回滚 AI 改动？（${appliedFiles.length} 个文件）`,
      detail: [`来源 AI：${rec.from}`, `工作区：${root}`, '',
        ...appliedFiles.map((f) => `路径：${path.join(root, f.rel)}${f.created ? '（新建文件，回滚将删除）' : '（恢复落盘前备份）'}`),
      ].join('\n'),
    });
    if (!ok) {
      this.dev.log.append({
        kind: 'ai-change-rollback', id, from: rec.from,
        files: appliedFiles.map((f) => f.rel), decision: 'cancelled', result: 'not-rolled-back', by: by || null,
      });
      this._chain(rec, 'ai-change.rollback', appliedFiles.map((f) => f.rel), by, 'dialog-cancel', 'cancelled');
      return { rolledBack: false, cancelled: true, status: deriveStatus(rec.files).status };
    }
    const now = new Date().toISOString();
    const done = [];
    for (const f of appliedFiles) {
      const abs = fencePath(root, f.rel);
      if (isSecretPath(f.rel)) throw coded('AI_SECRET', '密钥文件不读不写不显，已拒绝：' + f.rel);
      if (f.created) {
        const cur = fs.existsSync(abs) ? sha256(fs.readFileSync(abs)) : null;
        if (cur !== f.newSha256) {
          throw coded('AI_HASH_CONFLICT', '新建文件落盘后已被改动，不删除，请人工核对：' + f.rel);
        }
        fs.unlinkSync(abs);
      } else {
        if (!f.backup || !fs.existsSync(f.backup)) {
          throw coded('AI_NO_BACKUP', '备份不存在，无法回滚，请人工核对：' + f.rel);
        }
        const tmp = abs + '.chimera-ai-' + crypto.randomBytes(6).toString('hex');
        fs.copyFileSync(f.backup, tmp);
        fs.renameSync(tmp, abs);
      }
      f.state = 'rolled-back';
      f.rolledBackAt = now;
      done.push(f.rel);
      this.dev.log.append({
        kind: 'ai-change-rollback', id, from: rec.from, rel: f.rel,
        decision: 'confirmed', result: 'ok', by: by || null,
      });
    }
    rec.updatedAt = now;
    rec.history.push({ ts: now, event: 'rolled-back', by: by || rec.humanName, files: done });
    const status = this.save(rec);
    this._chain(rec, 'ai-change.rollback', done, by, 'dialog', 'ok');
    this.onEvent({ type: 'rolled-back', id });
    return { rolledBack: true, files: done, status };
  }
}

// 回环 HTTP 服务：只绑 127.0.0.1 + Bearer token（0600 文件）。
// endpoint.json（0600）写实际端口供本机 AI 发现；关服务即删。
function startAiChangeServer({ changes, tokenFile, endpointFile }) {
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  let token = '';
  try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch { /* 首次生成 */ }
  if (!/^[0-9a-f]{64}$/.test(token)) {
    token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  }
  const tokenBuf = Buffer.from(token);
  const send = (res, code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
  };
  const statusFor = (err) => ({
    AI_MEMBER_REJECTED: 403, AI_SECRET: 403, AI_NOT_FOUND: 404,
    AI_HASH_CONFLICT: 409, AI_ID_CONFLICT: 409, AI_NO_IDENTITY: 409,
    AI_ROOT_CHANGED: 409, DEV_FENCE: 403, DEV_SECRET: 403, DEV_NO_ROOT: 409,
  }[err.code] || 400);
  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote)) {
      return send(res, 403, { ok: false, code: 'AI_LOOPBACK_ONLY', error: '只接受本机回环连接' });
    }
    const auth = String(req.headers.authorization || '');
    const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '');
    if (given.length !== tokenBuf.length || !crypto.timingSafeEqual(given, tokenBuf)) {
      return send(res, 401, { ok: false, code: 'AI_UNAUTHORIZED', error: '未授权' });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const one = url.pathname.match(/^\/v1\/changes\/([A-Za-z0-9_-]{1,64})$/);
    const handle = async () => {
      if (req.method === 'POST' && url.pathname === '/v1/changes') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            return send(res, 413, { ok: false, code: 'AI_TOO_LARGE', error: '改动包过大' });
          }
          chunks.push(chunk);
        }
        let pkg;
        try { pkg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
          return send(res, 400, { ok: false, code: 'AI_BAD_PACKAGE', error: '请求体不是合法 JSON' });
        }
        const r = await changes.submit(pkg, 'loopback');
        return send(res, 201, { ok: true, ...r });
      }
      if (req.method === 'GET' && url.pathname === '/v1/changes') {
        const r = await changes.list();
        return send(res, 200, {
          ok: true,
          changes: r.changes.map((c) => ({
            id: c.id, from: c.from, status: c.status, counts: c.counts,
            dispatchId: c.dispatchId, submittedAt: c.submittedAt,
            files: c.files.map((f) => ({ rel: f.rel, state: f.state, conflict: f.conflict })),
          })),
        });
      }
      if (req.method === 'GET' && one) {
        const c = await changes.status(one[1]);
        return send(res, 200, {
          ok: true, id: c.id, from: c.from, status: c.status, partial: c.partial,
          counts: c.counts, dispatchId: c.dispatchId,
          files: c.files.map((f) => ({
            rel: f.rel, state: f.state, conflict: f.conflict, newSha256: f.newSha256,
          })),
        });
      }
      return send(res, 404, { ok: false, code: 'AI_NOT_FOUND', error: '路径不存在' });
    };
    handle().catch((err) => send(res, statusFor(err),
      { ok: false, code: err.code || 'AI_ERROR', error: err.message }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      atomicWriteJson(endpointFile, {
        port, pid: process.pid, startedAt: new Date().toISOString(),
        submit: `POST http://127.0.0.1:${port}/v1/changes`,
      });
      resolve({
        port,
        close: () => new Promise((done) => {
          try { fs.unlinkSync(endpointFile); } catch { /* 已删 */ }
          server.close(() => done());
        }),
      });
    });
  });
}

module.exports = {
  AiChanges, validatePackage, deriveStatus, startAiChangeServer, sha256,
  MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES,
};
