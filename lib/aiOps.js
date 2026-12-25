'use strict';
/**
 * lib/aiOps.js — 永汐统一 AI 操作面 API（P1，2026-12-25，用户批准
 * 「P1 开工，知悉风险」；设计 DESIGN_P1P3.md §一）。
 *
 * 类型化操作包（一包一操作，本机回环与收件箱目录同格式）：
 *   {v:1, op, idempotencyKey, workOrderId|null,
 *    actor:{ai, tokenFingerprint}, reason, params, baseHash|null,
 *    expiresAt（默认提交后 30 分钟）}
 *
 * 分级：L0 只读自动执行并回执；L1 提案进「AI 待确认」队列逐次
 * 确认（复用 AI 改码队列扩类型，edit.apply 落盘走 lib/aiChanges.js）；
 * 硬门（push/部署/删数据/改权限/网络写/改审批规则）不设 op，
 * 目录外 op 一律拒绝明示。P1 工作单只记账聚合、每步逐次确认，
 * P3 受托执行 L2（用户单独批准开启）：execute 档令牌单独批准才发、
 * 工作单文件/命令白名单内连续执行不再逐次确认，超范围整单暂停
 * 降 L1、50 步/2 小时/失败即停、防拆包、审计摘要人类确认才 done、
 * 快照整单回滚、总开关/KILL 熔断；回澜不持 execute 令牌。
 *
 * 隔离（P0）：每 AI 独立令牌 {ai, owner, scopes[read,propose],
 * workOrders, expiresAt, fingerprint}，本机文件 0600，密钥只存
 * sha256、明文只在签发时回一次；领取入口只对 owner 绑定本人 AI
 * 开放，成员 AI 无令牌可领、提交拒绝并明示 P0 隔离，永不登记
 * 项目审批主体。校验链：令牌指纹→owner 绑定（getIdentity，服务端
 * accounts 为据，60 秒缓存由 main 注入）→scope→工作单状态→
 * 过期/幂等。回环通道另验令牌密钥（Bearer）；收件箱目录在
 * userData 内（0700），以指纹+本人绑定校验。
 *
 * 确认流：批量确认每包必须展开看过才可勾（渲染器禁用未展开勾选，
 * 本层 confirmBatch 再验 expandedIds，防绕过）；取消不执行且入链；
 * 过期 expired 不执行；baseHash/旧 hash 冲突整包拒绝回 conflict，
 * 不自动合并。收据 {receiptId, op, ai, workOrderId, confirm,
 * result{status,code,retryable,message}, chainSeq} 与个人数据链
 * 事件（wo.* 与 op.*）互引；失败人话原因，不回内部堆栈与密钥。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const { fencePath, isSecretPath, blockedReason } = require('./devTools');
const { canonical } = require('./dataChain');

const MAX_BODY_BYTES = 3 * 1024 * 1024;
const DEFAULT_TTL_MS = 30 * 60 * 1000;
const MAX_TTL_MS = 24 * 60 * 60 * 1000;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const FP_RE = /^[0-9a-f]{16}$/;

// 操作目录：L0 只读（scope=read）/ L1 提案（scope=propose）。
const CATALOG = Object.freeze({
  'read.file': { level: 'L0', scope: 'read' },
  'read.tree': { level: 'L0', scope: 'read' },
  'read.search': { level: 'L0', scope: 'read' },
  'git.status': { level: 'L0', scope: 'read' },
  'git.diff': { level: 'L0', scope: 'read' },
  'git.log': { level: 'L0', scope: 'read' },
  'git.show': { level: 'L0', scope: 'read' },
  'git.blame': { level: 'L0', scope: 'read' },
  'git.branches': { level: 'L0', scope: 'read' },
  'task.list': { level: 'L0', scope: 'read' },
  'command.history': { level: 'L0', scope: 'read' },
  'receipt.query': { level: 'L0', scope: 'read' },
  'chain.query': { level: 'L0', scope: 'read' },
  'node.status': { level: 'L0', scope: 'read' },
  'project.summary': { level: 'L0', scope: 'read' },
  // 永汐个人服务扩展只读先行（2026-12-25 批准，设计 §五）：日程/
  // 文件/设备三面 L0；写操作不设 op（见 PERSONAL_WRITE_OPS）。
  'personal.schedule.list': { level: 'L0', scope: 'read' },
  'personal.files.list': { level: 'L0', scope: 'read' },
  'personal.files.search': { level: 'L0', scope: 'read' },
  'personal.devices.status': { level: 'L0', scope: 'read' },
  'edit.apply': { level: 'L1', scope: 'propose' },
  'git.stage': { level: 'L1', scope: 'propose' },
  'git.unstage': { level: 'L1', scope: 'propose' },
  'git.commitDraft': { level: 'L1', scope: 'propose' },
  'command.propose': { level: 'L1', scope: 'propose' },
  'task.propose': { level: 'L1', scope: 'propose' },
  'dispatch.reply': { level: 'L1', scope: 'propose' },
  'proposal.disposeSuggest': { level: 'L1', scope: 'propose' },
  'data.submit': { level: 'L1', scope: 'propose' },
});
// 硬门清单：不设 op。命中这些名字拒绝时明示硬门，而非「未知 op」。
const HARD_GATE_OPS = Object.freeze([
  'git.push', 'git.deploy', 'deploy', 'data.delete', 'file.delete',
  'permission.change', 'network.write', 'approval.change', 'token.issue',
  'workOrder.approve', 'chain.anchor', 'db.drop', 'history.rewrite',
]);
// 个人服务写操作：本期只读先行，一律不设 op。命中这些名字拒绝时
// 明示「L1 另批」，而非笼统未知 op（设计 §五：读 L0、写 L1 起步）。
const PERSONAL_WRITE_OPS = Object.freeze([
  'personal.schedule.create', 'personal.schedule.update',
  'personal.schedule.delete', 'personal.files.move',
  'personal.files.delete', 'personal.files.rename',
  'personal.files.write', 'personal.devices.control',
  'personal.devices.restart',
]);

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}
function coded(code, message, retryable) {
  const err = new Error(message);
  err.code = code;
  err.retryable = !!retryable;
  return err;
}
function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + crypto.randomBytes(6).toString('hex');
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 无 POSIX 权限位 */ }
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, max || 512);
}
function relPath(v, field, opts) {
  const rel = String(v || '').trim().replace(/\\/g, '/');
  if (!rel || rel.length > 512 || /^[-@/]|^[A-Za-z]:|[\x00-\x1f]/.test(rel)
    || rel.split('/').some((s) => !s || s === '.' || s === '..' || s === '.git')) {
    throw coded('AI_OP_BAD_PACKAGE', `${field} 必须是工作区内的相对路径：` + rel);
  }
  // 写类 op 校验期拒绝；只读 op 放行到执行层，由 devTools 拒绝并
  // 落 error 收据入链（尝试本身可审计，内容零泄漏）。
  if (isSecretPath(rel) && !(opts && opts.allowSecretPath)) {
    throw coded('AI_OP_SECRET', '密钥文件不读不写不显，已拒绝：' + rel);
  }
  return rel;
}
function fileList(v, field) {
  if (!Array.isArray(v) || !v.length || v.length > 64) {
    throw coded('AI_OP_BAD_PACKAGE', `${field} 必须为 1–64 个文件路径`);
  }
  return [...new Set(v.map((f) => relPath(f, field)))];
}
// 简单 glob：** 跨目录、* 目录内、? 单字。工作单 scope.paths 用。
function globMatch(glob, rel) {
  const re = '^' + String(glob).split('').map((c, i, arr) => {
    if (c === '*') return arr[i + 1] === '*' ? '.*' : '[^/]*';
    if (c === '?') return '[^/]';
    return c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }).join('') + '$';
  return new RegExp(re).test(rel);
}

// P3：敏感文件永不进白名单默认集（密钥另由 isSecretPath 全拒）。
const SENSITIVE_RE = /(^|\/)(package(-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.(toml|lock)|go\.(mod|sum)|requirements.*\.txt|Dockerfile|docker-compose.*|\.github\/|\.gitlab-ci\.yml|.*\.(ya?ml|toml|ini|cfg|conf))$/;
const L2_AUTO_OPS = ['edit.apply','git.stage','git.unstage','git.commitDraft','command.propose','task.propose'];
const L2_DANGEROUS_CMD = /(^|[;&|]\s*)(sudo\b|npm\s+(install|i|publish)|yarn\s+add|pnpm\s+add|pip\s+install|curl\b|wget\b|ssh\b|scp\b|git\s+push|deploy\b|rm\s+-rf|chmod\b|chown\b)/i;
function isHuilan(name){ return /回澜|huilan/i.test(String(name||'')); }
function diffLineCount(oldText,newText){
  const a=String(oldText||'').split('\n'), b=String(newText||'').split('\n');
  const setA=new Map(); for(const l of a) setA.set(l,(setA.get(l)||0)+1);
  let added=0; for(const l of b){ const n=setA.get(l)||0; if(n>0) setA.set(l,n-1); else added++; }
  let removed=0; for(const n of setA.values()) removed+=n;
  return added+removed;
}

// params 逐 op 校验归一。只收目录内字段，多余字段丢弃（防夹带）。
function validateParams(op, p) {
  const bad = (m) => { throw coded('AI_OP_BAD_PACKAGE', m); };
  switch (op) {
    case 'read.file': return { rel: relPath(p.rel, 'params.rel', { allowSecretPath: true }) };
    case 'read.tree': return { rel: p.rel ? relPath(p.rel, 'params.rel') : '.' };
    case 'read.search': {
      const query = cleanText(p.query, 200);
      if (!query) bad('params.query 不能为空');
      return { query, limit: Math.min(Math.max(Number(p.limit) || 100, 1), 500) };
    }
    case 'git.status': case 'git.branches': case 'task.list':
    case 'node.status': case 'project.summary':
    case 'personal.devices.status': return {};
    case 'personal.schedule.list': return {
      limit: Math.min(Math.max(Number(p.limit) || 100, 1), 500),
    };
    case 'personal.files.list': {
      // root 只收白名单根名、rel 只收根内相对路径；围栏与密钥判定
      // 在 personalServices 执行层（尝试本身落 error 收据可审计）。
      const root = p.root ? cleanText(p.root, 64) : null;
      let rel = p.rel ? String(p.rel).trim().replace(/\\/g, '/') : '.';
      if (rel.length > 512 || rel.startsWith('/') || /^[A-Za-z]:/.test(rel)
        || rel.split('/').some((seg) => seg === '..')) {
        bad('params.rel 必须是个人文件白名单根内的相对路径');
      }
      return { root, rel, limit: Math.min(Math.max(Number(p.limit) || 200, 1), 1000) };
    }
    case 'personal.files.search': {
      const query = cleanText(p.query, 200);
      if (!query) bad('params.query 不能为空');
      return { query, limit: Math.min(Math.max(Number(p.limit) || 100, 1), 500) };
    }
    case 'git.diff': return { rel: p.rel ? relPath(p.rel, 'params.rel', { allowSecretPath: true }) : null };
    case 'git.log': return {
      limit: Math.min(Math.max(Number(p.limit) || 30, 1), 200),
      rel: p.rel ? relPath(p.rel, 'params.rel', { allowSecretPath: true }) : null,
    };
    case 'git.show': {
      const hash = String(p.hash || '').trim();
      if (!/^[0-9a-f]{4,64}$/i.test(hash)) bad('params.hash 必须是提交号');
      return { hash };
    }
    case 'git.blame': return { rel: relPath(p.rel, 'params.rel', { allowSecretPath: true }) };
    case 'command.history': return { limit: Math.min(Math.max(Number(p.limit) || 50, 1), 200) };
    case 'receipt.query': return {
      receiptId: p.receiptId ? cleanText(p.receiptId, 128) : null,
      limit: Math.min(Math.max(Number(p.limit) || 20, 1), 100),
    };
    case 'chain.query': return {
      op: p.op ? cleanText(p.op, 64) : null,
      limit: Math.min(Math.max(Number(p.limit) || 50, 1), 200),
    };
    case 'edit.apply': {
      if (!Array.isArray(p.files) || !p.files.length || p.files.length > 32) {
        bad('params.files 必须为 1–32 个文件（现改码包格式）');
      }
      return {
        files: p.files.map((f) => {
          if (!f || typeof f !== 'object') bad('params.files 条目不是对象');
          const baseSha256 = f.baseSha256 === undefined ? null : f.baseSha256;
          if (baseSha256 !== null && !SHA_RE.test(String(baseSha256))) {
            bad('baseSha256 必须是旧内容 sha256 或 null（新文件）');
          }
          if (typeof f.newContent !== 'string' || f.newContent.includes('\0')) {
            bad('newContent 必须是字符串（新内容全文）');
          }
          return { rel: relPath(f.rel, 'params.files[].rel'), baseSha256, newContent: f.newContent };
        }),
      };
    }
    case 'git.stage': case 'git.unstage': return { files: fileList(p.files, 'params.files') };
    case 'git.commitDraft': {
      const message = cleanText(p.message, 500);
      if (!message) bad('params.message（提交信息草稿）不能为空');
      return { files: fileList(p.files, 'params.files'), message };
    }
    case 'command.propose': {
      const command = String(p.command || '').trim();
      if (!command || command.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(command)) {
        bad('params.command 必须是完整命令（2000 字内）');
      }
      const blocked = blockedReason(command);
      if (blocked) {
        throw coded('AI_OP_HARD_GATE',
          `命令命中硬门（${blocked}），不设 op、不进确认队列。只能在 reason 里备料说明，由人类走既有强确认界面。`);
      }
      return { command, cwd: p.cwd ? relPath(p.cwd, 'params.cwd') : null };
    }
    case 'task.propose': {
      const title = cleanText(p.title, 200);
      if (!title) bad('params.title 不能为空');
      const command = p.command ? String(p.command).trim() : null;
      if (command) {
        if (command.length > 2000) bad('params.command 过长（2000 字内）');
        const blocked = blockedReason(command);
        if (blocked) throw coded('AI_OP_HARD_GATE', `任务命令命中硬门（${blocked}），不设 op。`);
      }
      return { title, command };
    }
    case 'dispatch.reply': {
      const dispatchId = cleanText(p.dispatchId, 128);
      const verb = String(p.verb || '');
      if (!dispatchId) bad('params.dispatchId 不能为空');
      if (!['ack', 'complete', 'fail'].includes(verb)) bad('params.verb 必须是 ack/complete/fail');
      return {
        dispatchId, verb,
        resultMsgId: p.resultMsgId ? cleanText(p.resultMsgId, 128) : null,
        text: p.text ? cleanText(p.text, 2000) : null,
      };
    }
    case 'proposal.disposeSuggest': {
      const proposalId = cleanText(p.proposalId, 128);
      const verb = String(p.verb || '');
      if (!proposalId) bad('params.proposalId 不能为空');
      if (!['confirm', 'reject'].includes(verb)) bad('params.verb 必须是 confirm/reject');
      return { proposalId, verb, confirmText: p.confirmText ? cleanText(p.confirmText, 200) : null };
    }
    case 'data.submit': {
      const type = String(p.type || '');
      if (!['quality-data', 'dataset', 'bug', 'opinion', 'suggestion'].includes(type)) {
        bad('params.type 必须是 quality-data/dataset/bug/opinion/suggestion');
      }
      const title = cleanText(p.title, 120);
      if (!title) bad('params.title 不能为空');
      // 授权范围人选：AI 草稿默认仅自己，training 须人类在队列改选，
      // 这里只接受 self/team/public，training 直接拒绝明示。
      const scope = p.scope ? String(p.scope) : 'self';
      if (scope === 'training') {
        throw coded('AI_OP_HARD_GATE', '训练可用授权须人类逐条显式选，AI 草稿不能预设 training。先按 self 提交，人类在数据处理中心改选。');
      }
      if (!['self', 'team', 'public'].includes(scope)) bad('params.scope 必须是 self/team/public');
      return {
        type, title, scope,
        description: p.description ? cleanText(p.description, 4000) : '',
        source: p.source ? cleanText(p.source, 500) : '',
      };
    }
    default: bad('未知 op：' + op);
  }
  return {};
}

// 操作包校验（纯函数）。过期不在此抛错，由 submit 落 expired 收据。
function validateOpPackage(pkg, now) {
  const at = now || new Date();
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw coded('AI_OP_BAD_PACKAGE', '操作包不是 JSON 对象');
  }
  if (pkg.v !== 1) throw coded('AI_OP_BAD_PACKAGE', '操作包 v 必须为 1');
  const op = String(pkg.op || '');
  if (HARD_GATE_OPS.includes(op)) {
    throw coded('AI_OP_HARD_GATE',
      `「${op}」属硬门（push/部署/删数据/改权限/网络写），不设 op。只能在 L1 包的 reason 里备料说明，由人类走既有强确认界面。`);
  }
  if (PERSONAL_WRITE_OPS.includes(op)) {
    throw coded('AI_OP_UNKNOWN',
      `「${op}」属个人服务写操作，本期只读先行不设 op、目录外拒绝。日程建改/文件移动删除/设备控制须 L1 另批后才开。`);
  }
  if (!CATALOG[op]) {
    throw coded('AI_OP_UNKNOWN', `操作目录没有「${op}」。目录外操作不执行；硬门类操作不设 op。`);
  }
  const idempotencyKey = String(pkg.idempotencyKey || '');
  if (!ID_RE.test(idempotencyKey)) {
    throw coded('AI_OP_BAD_PACKAGE', 'idempotencyKey 必须为字母数字开头、64 字内');
  }
  const workOrderId = pkg.workOrderId === undefined || pkg.workOrderId === null || pkg.workOrderId === ''
    ? null : String(pkg.workOrderId);
  if (workOrderId !== null && !/^wo-[A-Za-z0-9_-]{1,60}$/.test(workOrderId)) {
    throw coded('AI_OP_BAD_PACKAGE', 'workOrderId 格式不合法（wo- 开头）');
  }
  const actor = pkg.actor || {};
  const ai = cleanText(actor.ai, 80);
  if (!ai) throw coded('AI_OP_BAD_PACKAGE', 'actor.ai（来源 AI 账号名）不能为空');
  const tokenFingerprint = String(actor.tokenFingerprint || '');
  if (!FP_RE.test(tokenFingerprint)) {
    throw coded('AI_OP_BAD_PACKAGE', 'actor.tokenFingerprint 必须是令牌指纹（sha256 前 16 位十六进制）');
  }
  const reason = cleanText(pkg.reason, 500);
  if (!reason) throw coded('AI_OP_BAD_PACKAGE', 'reason（给人看的一句话说明）不能为空');
  if (!pkg.params || typeof pkg.params !== 'object' || Array.isArray(pkg.params)) {
    throw coded('AI_OP_BAD_PACKAGE', 'params 必须是对象');
  }
  const params = validateParams(op, pkg.params);
  const baseHash = pkg.baseHash === undefined || pkg.baseHash === null ? null : String(pkg.baseHash);
  if (baseHash !== null && !SHA_RE.test(baseHash) && !/^[0-9a-f]{40}$/.test(baseHash)) {
    throw coded('AI_OP_BAD_PACKAGE', 'baseHash 必须是目标状态哈希（sha256 或 git HEAD 40 位）或 null');
  }
  let expiresAt;
  if (pkg.expiresAt === undefined || pkg.expiresAt === null) {
    expiresAt = new Date(at.getTime() + DEFAULT_TTL_MS).toISOString();
  } else {
    const t = Date.parse(String(pkg.expiresAt));
    if (!Number.isFinite(t)) throw coded('AI_OP_BAD_PACKAGE', 'expiresAt 不是合法 ISO 时间');
    if (t - at.getTime() > MAX_TTL_MS) {
      throw coded('AI_OP_BAD_PACKAGE', 'expiresAt 最长为提交后 24 小时');
    }
    expiresAt = new Date(t).toISOString();
  }
  return {
    v: 1, op, level: CATALOG[op].level, scope: CATALOG[op].scope,
    idempotencyKey, workOrderId,
    actor: { ai, tokenFingerprint }, reason, params, baseHash, expiresAt,
  };
}

const WO_TRANSITIONS = {
  approve: { from: ['draft'], to: 'active' },
  pause: { from: ['active'], to: 'paused' },
  resume: { from: ['paused'], to: 'active' },
  done: { from: ['active', 'paused'], to: 'done' },
  confirmAudit: { from: ['review'], to: 'done' },
  revoke: { from: ['draft', 'active', 'paused', 'review'], to: 'revoked' },
};

class AiOps {
  /**
   * @param {object} opts
   * @param {object} opts.dev DevTools 实例
   * @param {object} opts.changes AiChanges 实例（edit.apply 落盘复用）
   * @param {object} [opts.chain] DataChain 实例（wo.* 与 op.* 入链）
   * @param {string} opts.storeDir userData/ai-ops
   * @param {() => Promise<{humanName,ownAiNames}|null>} opts.getIdentity
   * @param {object} [opts.executors] {dispatchReply, proposalDispose, dataSubmit}
   * @param {() => object} [opts.getNodeStatus]
   * @param {object} [opts.personal] PersonalServices 实例（个人服务 L0）
   * @param {(evt:object)=>void} [opts.onEvent]
   * @param {() => Date} [opts.now] 测试注入时钟
   */
  constructor(opts) {
    this.dev = opts.dev;
    this.changes = opts.changes;
    this.chain = opts.chain || null;
    this.storeDir = opts.storeDir;
    this.getIdentity = opts.getIdentity;
    this.executors = opts.executors || {};
    this.getNodeStatus = opts.getNodeStatus || null;
    this.personal = opts.personal || null;
    this.onEvent = opts.onEvent || (() => {});
    this.now = opts.now || (() => new Date());
    this._importing = false;
  }

  dirs() {
    return {
      inbox: path.join(this.storeDir, 'inbox'),
      processed: path.join(this.storeDir, 'inbox', 'processed'),
      rejected: path.join(this.storeDir, 'inbox', 'rejected'),
      ops: path.join(this.storeDir, 'ops'),
      receipts: path.join(this.storeDir, 'receipts'),
    };
  }
  ensureDirs() {
    fs.mkdirSync(this.storeDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.storeDir, 0o700); } catch { /* Windows */ }
    for (const d of Object.values(this.dirs())) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  _tokensFile() { return path.join(this.storeDir, 'tokens.json'); }
  _workOrdersFile() { return path.join(this.storeDir, 'workorders.json'); }
  _loadTokens() {
    const v = readJson(this._tokensFile(), { tokens: [] });
    return Array.isArray(v.tokens) ? v.tokens : [];
  }
  _saveTokens(tokens) { this.ensureDirs(); atomicWriteJson(this._tokensFile(), { tokens }); }
  _loadWorkOrders() {
    const v = readJson(this._workOrdersFile(), { workOrders: [] });
    return Array.isArray(v.workOrders) ? v.workOrders : [];
  }
  _saveWorkOrders(list) { this.ensureDirs(); atomicWriteJson(this._workOrdersFile(), { workOrders: list }); }

  _chain(actor, op, target, payload, confirm, result) {
    if (!this.chain) return null;
    try {
      const ev = this.chain.append({ actor, op, target, payload, confirm, result });
      return ev.seq;
    } catch (e) {
      this.dev.log.append({ kind: 'data-chain-error', op, result: 'error', code: e.code || null });
      return null;
    }
  }

  async _identity() {
    const identity = await this.getIdentity();
    if (!identity || !identity.humanName) {
      throw coded('AI_OP_NO_IDENTITY', '桌面端未登录，无法核对本人 AI 绑定，操作未接受。先登录再提交。', true);
    }
    return identity;
  }
  _requireOwnAi(identity, ai) {
    if (!(identity.ownAiNames || []).includes(ai)) {
      throw coded('AI_MEMBER_REJECTED',
        `「${ai}」不是绑定你的本人 AI，无令牌可领、不能提交操作。成员 AI 按 P0 社区/项目隔离不登记项目审批主体，也不见项目拓扑。`);
    }
  }

  // ---- 令牌（每 AI 独立，0600，密钥只存 sha256） ----
  async issueToken(ai, opts, by) {
    const o = opts || {};
    const identity = await this._identity();
    const name = cleanText(ai, 80);
    this._requireOwnAi(identity, name);
    const scopes = (Array.isArray(o.scopes) && o.scopes.length ? o.scopes : ['read', 'propose'])
      .filter((s) => ['read', 'propose', 'execute'].includes(s));
    if (!scopes.length) throw coded('AI_OP_BAD_PACKAGE', 'scopes 只能含 read/propose/execute');
    if (scopes.includes('execute')) {
      if (isHuilan(name)) throw coded('AI_OP_HARD_GATE', '回澜只提议不执行，不持有 execute 令牌。');
      if (o.executeApproved !== true) {
        throw coded('AI_OP_HARD_GATE', 'execute 档须人类单独批准才发（executeApproved），普通签发只到 propose。');
      }
    }
    const ttlMs = Math.min(Math.max(Number(o.ttlMs) || 30 * 24 * 3600 * 1000, 3600 * 1000), 90 * 24 * 3600 * 1000);
    const secret = crypto.randomBytes(32).toString('hex');
    const rec = {
      ai: name, owner: identity.humanName, scopes,
      workOrders: Array.isArray(o.workOrders) ? o.workOrders.map((w) => cleanText(w, 80)) : [],
      expiresAt: new Date(this.now().getTime() + ttlMs).toISOString(),
      fingerprint: sha256(secret).slice(0, 16),
      secretHash: sha256(secret),
      createdAt: this.now().toISOString(), createdBy: by || identity.humanName,
      revokedAt: null,
    };
    const tokens = this._loadTokens();
    tokens.push(rec);
    this._saveTokens(tokens);
    this._chain({ name: by || identity.humanName, kind: 'human' }, 'op.token-issue', rec.fingerprint,
      { ai: name, scopes, expiresAt: rec.expiresAt },
      { by: by || identity.humanName, method: 'ui' }, { status: 'ok' });
    this.dev.log.append({ kind: 'ai-op-token-issue', ai: name, fingerprint: rec.fingerprint, result: 'ok' });
    // 密钥明文只回这一次；落盘只有 sha256，指纹留痕供收据署名。
    return { ai: name, owner: rec.owner, scopes, workOrders: rec.workOrders, expiresAt: rec.expiresAt, fingerprint: rec.fingerprint, token: secret };
  }

  async revokeToken(fingerprint, by) {
    const identity = await this._identity();
    const tokens = this._loadTokens();
    const rec = tokens.find((t) => t.fingerprint === fingerprint && !t.revokedAt);
    if (!rec) throw coded('AI_OP_NOT_FOUND', '令牌不存在或已撤销：' + fingerprint);
    rec.revokedAt = this.now().toISOString();
    this._saveTokens(tokens);
    this._chain({ name: by || identity.humanName, kind: 'human' }, 'op.token-revoke', fingerprint,
      { ai: rec.ai }, { by: by || identity.humanName, method: 'ui' }, { status: 'ok' });
    this.dev.log.append({ kind: 'ai-op-token-revoke', ai: rec.ai, fingerprint, result: 'ok' });
    return { revoked: true, fingerprint, ai: rec.ai };
  }

  // 列表不回密钥与 secretHash。
  listTokens() {
    return this._loadTokens().map((t) => ({
      ai: t.ai, owner: t.owner, scopes: t.scopes, workOrders: t.workOrders,
      expiresAt: t.expiresAt, fingerprint: t.fingerprint,
      createdAt: t.createdAt, revokedAt: t.revokedAt,
      expired: Date.parse(t.expiresAt) <= this.now().getTime(),
    }));
  }

  _findToken(fingerprint) {
    return this._loadTokens().find((t) => t.fingerprint === fingerprint) || null;
  }
  // 回环鉴权：Bearer 密钥 → 令牌记录（恒定时间比较 hash）。
  tokenBySecret(secret) {
    if (!secret || typeof secret !== 'string') return null;
    const hash = Buffer.from(sha256(secret));
    for (const t of this._loadTokens()) {
      const want = Buffer.from(String(t.secretHash || ''));
      if (want.length === hash.length && crypto.timingSafeEqual(want, hash)) return t;
    }
    return null;
  }

  // ---- 工作单（P1 只记账聚合，每步逐次确认） ----
  _sweepWorkOrders(list) {
    let changed = false;
    for (const wo of list) {
      if (['draft', 'active', 'paused'].includes(wo.status)
        && Date.parse(wo.expiresAt) <= this.now().getTime()) {
        wo.status = 'expired';
        wo.updatedAt = this.now().toISOString();
        changed = true;
        this._chain({ name: 'system', kind: 'system' }, 'wo.expire', wo.id,
          { ai: wo.ai, goal: wo.goal }, null, { status: 'expired' });
      }
    }
    if (changed) this._saveWorkOrders(list);
    return list;
  }

  // ---- P3 熔断总开关（KILL 文件同步触发） ----
  getKillSwitch() {
    const v = readJson(path.join(this.storeDir, 'kill-switch.json'), null);
    const killFile = fs.existsSync(path.join(this.storeDir, 'KILL'));
    return {
      stopped: killFile || !!(v && v.stopped),
      l0Allowed: v ? v.l0Allowed !== false : true,
      killFile, updatedAt: v ? v.updatedAt : null, by: v ? v.by : null,
    };
  }
  async setKillSwitch(stopped, by, opts) {
    const identity = await this._identity();
    const rec = { stopped: !!stopped, l0Allowed: !(opts && opts.l0Allowed === false),
      by: by || identity.humanName, updatedAt: this.now().toISOString() };
    this.ensureDirs();
    atomicWriteJson(path.join(this.storeDir, 'kill-switch.json'), rec);
    this._chain({ name: rec.by, kind: 'human' }, 'op.kill-switch', 'ai-ops',
      { stopped: rec.stopped, l0Allowed: rec.l0Allowed },
      { by: rec.by, method: 'ui' }, { status: rec.stopped ? 'stopped' : 'resumed' });
    this.onEvent({ type: 'kill-switch', stopped: rec.stopped });
    return this.getKillSwitch();
  }
  _assertNotKilled(level) {
    const k = this.getKillSwitch();
    if (k.stopped && (level !== 'L0' || !k.l0Allowed)) {
      throw coded('AI_OP_KILLED', 'AI 操作总开关已熔断（KILL），L1/L2 全停，本步未执行。人类在永汐恢复后才续。', true);
    }
  }
  _pauseWo(list, wo, reason) {
    wo.status = 'paused'; wo.pausedReason = reason;
    wo.updatedAt = this.now().toISOString();
    this._saveWorkOrders(list);
    this._chain({ name: 'system', kind: 'system' }, 'wo.pause', wo.id,
      { ai: wo.ai, reason }, null, { status: 'paused' });
    this.onEvent({ type: 'workorder', id: wo.id, status: 'paused', reason });
  }
  _auditSummary(wo) {
    const steps = wo.auditSteps || [];
    return {
      workOrderId: wo.id, ai: wo.ai, goal: wo.goal, level: wo.level,
      stepsUsed: wo.stepsUsed, stepBudget: wo.stepBudget,
      files: [...new Set(steps.flatMap((x) => x.files || []))],
      commands: steps.filter((x) => x.command).map((x) => ({ command: x.command, code: x.code == null ? null : x.code, status: x.status })),
      tests: steps.filter((x) => x.command).map((x) => ({ command: x.command, passed: x.status === 'ok' && (x.code == null || x.code === 0) })),
      failures: steps.filter((x) => x.status !== 'ok').length,
      snapshotId: wo.snapshot ? wo.snapshot.id : null,
      pausedReason: wo.pausedReason || null,
    };
  }
  _snapshotWo(wo) {
    const root = this.dev.root();
    const dir = path.join(this.storeDir, 'snapshots', wo.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const files = []; let total = 0;
    const walk = (rel) => {
      if (files.length >= 2000 || total > 50 * 1024 * 1024) return;
      const abs = rel ? path.join(root, rel) : root;
      let entries; try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) { if (!['.git','node_modules'].includes(e.name)) walk(r); continue; }
        if (!e.isFile() || isSecretPath(r)) continue;
        if (wo.scope.paths.length && !wo.scope.paths.some((g) => globMatch(g, r))) continue;
        const st = fs.statSync(path.join(root, r));
        if (st.size > 2 * 1024 * 1024) continue;
        const dest = path.join(dir, 'files', r);
        fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
        fs.copyFileSync(path.join(root, r), dest);
        try { fs.chmodSync(dest, 0o600); } catch { /* Windows */ }
        files.push({ rel: r, sha256: sha256(fs.readFileSync(path.join(root, r))), size: st.size });
        total += st.size;
      }
    };
    walk('');
    const snap = { id: 'snap-' + wo.id, at: this.now().toISOString(), files: files.map((f) => f.rel), count: files.length };
    atomicWriteJson(path.join(dir, 'manifest.json'), { ...snap, entries: files });
    return snap;
  }
  async rollbackWorkOrder(id, by) {
    const identity = await this._identity();
    const list = this._loadWorkOrders();
    const wo = list.find((w) => w.id === id);
    if (!wo) throw coded('AI_OP_NOT_FOUND', '工作单不存在：' + id);
    if (!wo.snapshot) throw coded('AI_OP_BAD_STATE', '该工作单无快照点，不能整单回滚。');
    const root = this.dev.root();
    const dir = path.join(this.storeDir, 'snapshots', wo.id);
    const manifest = readJson(path.join(dir, 'manifest.json'), null);
    if (!manifest) throw coded('AI_OP_NOT_FOUND', '快照清单不存在，不能回滚。');
    const keep = new Set(manifest.entries.map((f) => f.rel));
    const restored = []; const removed = [];
    for (const f of manifest.entries) {
      const abs = fencePath(root, f.rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.copyFileSync(path.join(dir, 'files', f.rel), abs);
      restored.push(f.rel);
    }
    for (const rel of this._auditSummary(wo).files) {
      if (!keep.has(rel) && !isSecretPath(rel)) {
        try { fs.unlinkSync(fencePath(root, rel)); removed.push(rel); } catch { /* 已不存在 */ }
      }
    }
    wo.status = 'paused'; wo.pausedReason = '已整单回滚到快照点';
    wo.updatedAt = this.now().toISOString();
    this._saveWorkOrders(list);
    this._chain({ name: by || identity.humanName, kind: 'human' }, 'wo.rollback', wo.id,
      { restored: restored.length, removed: removed.length, snapshotId: wo.snapshot.id },
      { by: by || identity.humanName, method: 'ui', workOrderId: wo.id }, { status: 'rolled-back' });
    this.onEvent({ type: 'workorder', id: wo.id, status: 'paused' });
    return { rolledBack: true, restored, removed, snapshotId: wo.snapshot.id };
  }

  async proposeWorkOrder(input, actorInfo) {
    const identity = await this._identity();
    const p = input || {};
    const ai = cleanText(p.ai, 80);
    this._requireOwnAi(identity, ai);
    const goal = cleanText(p.goal, 500);
    if (!goal) throw coded('AI_OP_BAD_PACKAGE', '工作单 goal（人话目标）不能为空');
    const level = p.level ? String(p.level) : 'L1';
    if (!['L1', 'L2'].includes(level)) throw coded('AI_OP_BAD_PACKAGE', '工作单 level 只能 L1/L2');
    if (level === 'L2' && isHuilan(ai)) {
      throw coded('AI_OP_HARD_GATE', '回澜只提议工作单与排序，不持有 execute 令牌，不能受托执行 L2。');
    }
    const stepBudget = level === 'L2'
      ? Math.min(Math.max(Number(p.stepBudget) || 50, 1), 50)
      : Math.min(Math.max(Number(p.stepBudget) || 50, 1), 500);
    const ttlMs = level === 'L2'
      ? Math.min(Math.max(Number(p.ttlMs) || 2 * 3600 * 1000, 60 * 1000), 2 * 3600 * 1000)
      : Math.min(Math.max(Number(p.ttlMs) || 24 * 3600 * 1000, 60 * 1000), 7 * 24 * 3600 * 1000);
    const scopeIn = p.scope || {};
    const wo = {
      id: 'wo-' + crypto.randomBytes(8).toString('hex'),
      owner: identity.humanName, ai, goal,
      scope: {
        paths: Array.isArray(scopeIn.paths) ? scopeIn.paths.slice(0, 64).map((g) => cleanText(g, 256)) : [],
        commands: Array.isArray(scopeIn.commands) ? scopeIn.commands.slice(0, 64).map((c) => cleanText(c, 500)) : [],
        // 敏感文件逐项勾选只认人类批准时写入，AI 提议时剥离。
        explicitSensitive: [],
      },
      level, stepBudget, stepsUsed: 0,
      expiresAt: new Date(this.now().getTime() + ttlMs).toISOString(),
      status: 'draft',
      createdBy: actorInfo && actorInfo.kind === 'ai' ? 'ai-propose' : 'human',
      createdAt: this.now().toISOString(), updatedAt: this.now().toISOString(),
      approvedBy: null, pausedReason: null, consecutiveFailures: 0,
      hardGateAttempts: 0, auditSteps: [], fileEditCounts: {}, fileDiffLines: {},
      snapshot: null, auditSummary: null, startedAt: null,
    };
    const list = this._loadWorkOrders();
    list.push(wo);
    this._saveWorkOrders(list);
    this._chain(
      actorInfo && actorInfo.kind === 'ai'
        ? { name: ai, kind: 'ai', fingerprint: actorInfo.fingerprint }
        : { name: identity.humanName, kind: 'human' },
      'wo.propose', wo.id,
      { ai, goal, level, stepBudget, scope: wo.scope, createdBy: wo.createdBy },
      null, { status: 'draft' });
    this.onEvent({ type: 'workorder', id: wo.id });
    return wo;
  }

  async transitionWorkOrder(id, action, by, opts) {
    const o = opts || {};
    const identity = await this._identity();
    const rule = WO_TRANSITIONS[action];
    if (!rule) throw coded('AI_OP_BAD_PACKAGE', '未知工作单动作：' + action);
    const list = this._sweepWorkOrders(this._loadWorkOrders());
    const wo = list.find((w) => w.id === id);
    if (!wo) throw coded('AI_OP_NOT_FOUND', '工作单不存在：' + id);
    if (!rule.from.includes(wo.status)) {
      throw coded('AI_OP_BAD_STATE', `工作单当前 ${wo.status}，不能 ${action}。`);
    }
    if (action === 'approve' && wo.level === 'L2') {
      if (isHuilan(wo.ai)) throw coded('AI_OP_HARD_GATE', '回澜不持 execute 令牌，L2 不能批准。');
      if (o.executeApproved !== true) {
        throw coded('AI_OP_HARD_GATE', 'L2 受托执行须人类单独批准开启（executeApproved），普通批准不生效。');
      }
      const hasExecute = this._loadTokens().some((t) => t.ai === wo.ai && !t.revokedAt
        && t.scopes.includes('execute') && Date.parse(t.expiresAt) > this.now().getTime());
      if (!hasExecute) throw coded('AI_OP_SCOPE', '该 AI 无有效 execute 档令牌，先单独批准签发再批 L2 工作单。');
      if (Array.isArray(o.explicitSensitive)) {
        wo.scope.explicitSensitive = o.explicitSensitive.slice(0, 64).map((f) => cleanText(f, 256));
      }
      wo.snapshot = this._snapshotWo(wo);
      wo.startedAt = this.now().toISOString();
      wo.expiresAt = new Date(this.now().getTime() + 2 * 3600 * 1000).toISOString();
    }
    if (action === 'done' && wo.level === 'L2') {
      wo.status = 'review';
      wo.auditSummary = this._auditSummary(wo);
      wo.updatedAt = this.now().toISOString();
      this._saveWorkOrders(list);
      this._chain({ name: by || identity.humanName, kind: 'human' }, 'wo.review', wo.id,
        { ai: wo.ai, audit: wo.auditSummary },
        { by: by || identity.humanName, method: 'ui', workOrderId: wo.id }, { status: 'review' });
      this.onEvent({ type: 'workorder', id: wo.id, status: 'review' });
      return wo;
    }
    wo.status = rule.to;
    wo.updatedAt = this.now().toISOString();
    if (action === 'approve') wo.approvedBy = by || identity.humanName;
    if (action === 'resume') { wo.pausedReason = null; wo.consecutiveFailures = 0; }
    if (action === 'confirmAudit') wo.auditSummary = this._auditSummary(wo);
    this._saveWorkOrders(list);
    this._chain({ name: by || identity.humanName, kind: 'human' }, 'wo.' + action, wo.id,
      { ai: wo.ai, goal: wo.goal, status: wo.status },
      { by: by || identity.humanName, method: 'ui', workOrderId: wo.id },
      { status: wo.status });
    this.onEvent({ type: 'workorder', id: wo.id });
    return wo;
  }

  listWorkOrders() {
    return this._sweepWorkOrders(this._loadWorkOrders())
      .slice().sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((wo) => ({ ...wo, auditSummary: wo.auditSummary || this._auditSummary(wo), killSwitch: this.getKillSwitch() }));
  }

  // ---- 操作包记录 / 收据 ----
  _opFile(id) {
    if (!ID_RE.test(String(id || ''))) throw coded('AI_OP_NOT_FOUND', '操作不存在：' + id);
    return path.join(this.dirs().ops, id + '.json');
  }
  _loadOp(id) {
    const rec = readJson(this._opFile(id), null);
    if (!rec || rec.id !== id) throw coded('AI_OP_NOT_FOUND', '操作不存在：' + id);
    return rec;
  }
  _saveOp(rec) {
    this.ensureDirs();
    atomicWriteJson(this._opFile(rec.id), rec);
    if (rec.receipt) {
      atomicWriteJson(path.join(this.dirs().receipts, rec.receipt.receiptId + '.json'), rec.receipt);
    }
  }
  _allOps() {
    this.ensureDirs();
    const out = [];
    for (const name of fs.readdirSync(this.dirs().ops)) {
      if (!name.endsWith('.json')) continue;
      const rec = readJson(path.join(this.dirs().ops, name), null);
      if (rec && rec.id) out.push(rec);
    }
    return out.sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)));
  }

  // 终态收据 + 入链互引。resultData 只留本地记录，不进收据/链。
  _finalize(rec, status, code, message, retryable, confirm) {
    const receipt = {
      receiptId: 'rcpt-' + rec.id,
      op: rec.pkg.op, ai: rec.pkg.actor.ai, workOrderId: rec.pkg.workOrderId,
      idempotencyKey: rec.pkg.idempotencyKey,
      confirm: confirm || null,
      result: { status, code: code || null, retryable: !!retryable, message: message || null },
      chainSeq: null,
      createdAt: this.now().toISOString(),
    };
    rec.status = status;
    rec.updatedAt = this.now().toISOString();
    rec.receipt = receipt;
    const seq = this._chain(
      { name: rec.pkg.actor.ai, kind: 'ai', fingerprint: rec.pkg.actor.tokenFingerprint },
      'op.' + rec.pkg.op, rec.id,
      {
        id: rec.id, idempotencyKey: rec.pkg.idempotencyKey,
        workOrderId: rec.pkg.workOrderId, digest: rec.digest,
        receiptId: receipt.receiptId, reason: rec.pkg.reason,
      },
      confirm ? { by: confirm.by, method: confirm.method, workOrderId: rec.pkg.workOrderId } : null,
      { status, code: code || undefined, receiptId: receipt.receiptId });
    receipt.chainSeq = seq;
    this._saveOp(rec);
    this.dev.log.append({
      kind: 'ai-op', id: rec.id, op: rec.pkg.op, ai: rec.pkg.actor.ai,
      workOrderId: rec.pkg.workOrderId, result: status, code: code || null,
    });
    this.onEvent({ type: 'op', id: rec.id, status });
    return receipt;
  }

  // 过期清扫：pending 到期自动失效回执 expired，不执行。
  sweepExpired() {
    let n = 0;
    for (const rec of this._allOps()) {
      if (rec.status === 'pending' && Date.parse(rec.pkg.expiresAt) <= this.now().getTime()) {
        this._rejectChangePackage(rec);
        this._finalize(rec, 'expired', 'AI_OP_EXPIRED',
          '操作包已过期，未执行。请重新生成再提交。', true, null);
        n += 1;
      }
    }
    return n;
  }
  async _rejectChangePackage(rec) {
    if (rec.pkg.op !== 'edit.apply' || !this.changes) return;
    try { await this.changes.reject(rec.id, null, 'system'); } catch { /* 已终态 */ }
  }

  // baseHash/旧 hash 冲突预检：冲突返回人话原因，无冲突返回 null。
  async _conflictReason(pkg) {
    if (pkg.op === 'edit.apply') {
      let root;
      try { root = this.dev.root(); } catch (e) { return e.message; }
      const conflicts = [];
      for (const f of pkg.params.files) {
        try {
          const abs = fencePath(root, f.rel);
          const cur = fs.existsSync(abs) ? sha256(fs.readFileSync(abs)) : null;
          if (cur !== f.baseSha256) conflicts.push(f.rel);
        } catch { conflicts.push(f.rel); }
      }
      if (conflicts.length) {
        return '这些文件在 AI 生成后已被改动（旧 hash 不符），整包未执行，请基于最新内容重新生成：'
          + conflicts.join('、');
      }
    }
    if (pkg.baseHash && ['git.stage', 'git.unstage', 'git.commitDraft', 'command.propose', 'task.propose', 'edit.apply'].includes(pkg.op)) {
      try {
        const head = await this.dev.git(['rev-parse', 'HEAD']);
        const cur = head.stdout.trim();
        if (head.code === 0 && cur && cur !== pkg.baseHash && sha256(cur) !== pkg.baseHash) {
          return `仓库 HEAD 已变化（包基于 ${pkg.baseHash.slice(0, 12)}，当前 ${cur.slice(0, 12)}），整包未执行，请重新生成。`;
        }
      } catch { /* 非 git 仓库时 baseHash 只作记录 */ }
    }
    return null;
  }

  _scopeFiles(pkg) {
    if (pkg.op === 'edit.apply') return pkg.params.files.map((f) => f.rel);
    if (['git.stage', 'git.unstage', 'git.commitDraft'].includes(pkg.op)) return pkg.params.files;
    return [];
  }

  // P3 白名单判定：返回超范围原因（降 L1+整单暂停）或 null（可受托执行）。
  _l2OutReason(wo, pkg, token) {
    if (!token.scopes.includes('execute')) return '令牌无 execute 档，不能受托执行';
    if (isHuilan(pkg.actor.ai)) return '回澜不持 execute 令牌';
    if (!L2_AUTO_OPS.includes(pkg.op)) return pkg.op + ' 不在 L2 受托目录内';
    const files = this._scopeFiles(pkg);
    if (files.length) {
      if (!wo.scope.paths.length) return '工作单未定文件白名单';
      for (const rel of files) {
        if (!wo.scope.paths.some((g) => globMatch(g, rel))) return rel + ' 在文件白名单之外';
        if (SENSITIVE_RE.test(rel) && !(wo.scope.explicitSensitive || []).includes(rel)) {
          return rel + ' 是配置/CI/依赖清单类敏感文件，未逐项勾选不进白名单';
        }
      }
    }
    if (pkg.op === 'edit.apply') {
      let root; try { root = this.dev.root(); } catch { return '项目未绑定'; }
      for (const f of pkg.params.files) {
        const count = (wo.fileEditCounts && wo.fileEditCounts[f.rel]) || 0;
        let old = ''; try { old = fs.readFileSync(fencePath(root, f.rel), 'utf8'); } catch { /* 新文件 */ }
        const lines = diffLineCount(old, f.newContent || '');
        const cum = ((wo.fileDiffLines && wo.fileDiffLines[f.rel]) || 0) + lines;
        if (count >= 5 || cum > 400) {
          return f.rel + ' 短时多次小改累计超阈值（防拆包绕白名单），整单暂停提示人类';
        }
        f._diffLines = lines;
      }
    }
    const cmd = pkg.params && pkg.params.command;
    if (cmd) {
      if (blockedReason(cmd) || L2_DANGEROUS_CMD.test(cmd)) return '命令命中硬门/装包/网络/sudo/deploy 类，永不进白名单';
      if (!wo.scope.commands.length) return '工作单未定命令白名单';
      if (!wo.scope.commands.some((t) => t === cmd || globMatch(t, cmd))) return '命令不在白名单模板内：' + cmd;
    }
    if ((pkg.op === 'command.propose' || pkg.op === 'task.propose') && !cmd) return '无命令的任务登记不走 L2';
    return null;
  }

  /**
   * 提交操作包。opts.tokenSecret：回环通道必传（验密钥）；
   * 收件箱通道不传（指纹+本人绑定校验，目录在本机 userData）。
   * L0 立即执行回结果+收据；L1 入待确认队列回队列号。
   */
  async submit(pkgIn, opts) {
    const o = opts || {};
    const identity = await this._identity();
    const pkg = validateOpPackage(pkgIn, this.now());
    this._assertNotKilled(pkg.level);
    this._requireOwnAi(identity, pkg.actor.ai);
    const token = this._findToken(pkg.actor.tokenFingerprint);
    if (!token || token.ai !== pkg.actor.ai || token.owner !== identity.humanName) {
      throw coded('AI_OP_TOKEN', '令牌指纹与本人 AI 不符或未签发。成员 AI 无令牌可领（P0 隔离）；本人 AI 先在永汐「AI 操作」签发令牌。');
    }
    if (token.revokedAt) throw coded('AI_OP_TOKEN', '令牌已撤销，不能提交。请人类重新签发。');
    if (Date.parse(token.expiresAt) <= this.now().getTime()) {
      throw coded('AI_OP_TOKEN', '令牌已过期，不能提交。请人类重新签发。', true);
    }
    if (o.tokenSecret !== undefined) {
      const bySecret = this.tokenBySecret(o.tokenSecret);
      if (!bySecret || bySecret.fingerprint !== token.fingerprint) {
        throw coded('AI_OP_UNAUTHORIZED', '令牌密钥不符，未授权。');
      }
    }
    if (!token.scopes.includes(pkg.scope)) {
      throw coded('AI_OP_SCOPE', `令牌 scope 不含 ${pkg.scope}，不能提交 ${pkg.op}。`);
    }
    if (token.workOrders && token.workOrders.length
      && (!pkg.workOrderId || !token.workOrders.includes(pkg.workOrderId))) {
      throw coded('AI_OP_SCOPE', '令牌绑定了指定工作单，本包工作单不在绑定内。');
    }
    let wo = null;
    if (pkg.workOrderId) {
      const list = this._sweepWorkOrders(this._loadWorkOrders());
      wo = list.find((w) => w.id === pkg.workOrderId) || null;
      if (!wo) throw coded('AI_OP_NOT_FOUND', '工作单不存在：' + pkg.workOrderId);
      if (wo.ai !== pkg.actor.ai || wo.owner !== identity.humanName) {
        throw coded('AI_OP_SCOPE', '工作单不属于该 AI/属主。');
      }
      if (wo.status !== 'active') {
        throw coded('AI_OP_BAD_STATE', `工作单当前 ${wo.status}，只有 active 才能提交操作。AI 提议的工作单须人类批准才 active。`, true);
      }
      if (wo.stepsUsed >= wo.stepBudget) {
        throw coded('AI_OP_BUDGET', `工作单步数预算已用完（${wo.stepsUsed}/${wo.stepBudget}），等人类续批或新开工作单。`);
      }
      if (wo.level !== 'L2' && wo.scope && wo.scope.paths && wo.scope.paths.length) {
        const outside = this._scopeFiles(pkg)
          .filter((rel) => !wo.scope.paths.some((g) => globMatch(g, rel)));
        if (outside.length) {
          throw coded('AI_OP_OUT_OF_SCOPE',
            '这些文件在工作单 scope.paths 之外，未接受：' + outside.join('、')
            + '。请人类改工作单范围或另开工作单。');
        }
      }
    }
    this.sweepExpired();
    const digest = sha256(canonical(pkg));
    const existing = this._allOps().find((r) => r.pkg.idempotencyKey === pkg.idempotencyKey
      && r.pkg.actor.ai === pkg.actor.ai);
    if (existing) {
      if (existing.digest !== digest) {
        throw coded('AI_OP_IDEMPOTENCY_CONFLICT', 'idempotencyKey 已用过且内容不同，换一个键重新提交。');
      }
      // 幂等重放：回现状态/收据/结果，不重复执行。
      return {
        id: existing.id, op: pkg.op, level: pkg.level, status: existing.status,
        duplicate: true, receipt: existing.receipt || null,
        result: existing.resultData || null,
      };
    }
    const rec = {
      id: 'op-' + crypto.randomBytes(8).toString('hex'),
      pkg, digest, source: o.source || 'loopback',
      humanName: identity.humanName,
      status: 'pending',
      submittedAt: this.now().toISOString(), updatedAt: this.now().toISOString(),
      receipt: null, resultData: null,
    };
    this._saveOp(rec);
    if (Date.parse(pkg.expiresAt) <= this.now().getTime()) {
      const receipt = this._finalize(rec, 'expired', 'AI_OP_EXPIRED',
        '操作包提交时已过期，未执行。请重新生成再提交。', true, null);
      return { id: rec.id, op: pkg.op, level: pkg.level, status: 'expired', receipt };
    }
    const conflict = await this._conflictReason(pkg);
    if (conflict) {
      const receipt = this._finalize(rec, 'conflict', 'AI_OP_CONFLICT', conflict, true, null);
      if (wo && wo.level === 'L2') {
        const list = this._loadWorkOrders();
        const cur = list.find((w) => w.id === wo.id);
        if (cur && cur.status === 'active') this._pauseWo(list, cur, '冲突失败即停：' + conflict);
      }
      return { id: rec.id, op: pkg.op, level: pkg.level, status: 'conflict', receipt };
    }
    if (pkg.level === 'L0') {
      try {
        const result = await this._executeL0(pkg);
        rec.resultData = result;
        const receipt = this._finalize(rec, 'ok', null, null, false, null);
        return { id: rec.id, op: pkg.op, level: pkg.level, status: 'ok', result, receipt };
      } catch (e) {
        const receipt = this._finalize(rec, 'error', e.code || 'AI_OP_ERROR',
          cleanText(e.message, 500), !!e.retryable, null);
        return { id: rec.id, op: pkg.op, level: pkg.level, status: 'error', receipt };
      }
    }
    // P3 L2：白名单内受托连续执行；超范围降 L1 待确认+整单暂停。
    if (wo && wo.level === 'L2' && pkg.level === 'L1') {
      const list = this._loadWorkOrders();
      const cur = list.find((w) => w.id === wo.id);
      const outReason = this._l2OutReason(cur, pkg, token);
      if (outReason) {
        if (pkg.op === 'edit.apply') for (const f of pkg.params.files) delete f._diffLines;
        rec.downgraded = true; rec.downgradeReason = outReason;
        this._saveOp(rec);
        if (pkg.op === 'edit.apply') {
          try {
            await this.changes.submit({ version: 1, id: rec.id, from: pkg.actor.ai,
              note: pkg.reason, files: pkg.params.files }, o.source || 'loopback');
          } catch (e) {
            const receipt = this._finalize(rec, 'error', e.code || 'AI_OP_ERROR',
              cleanText(e.message, 500), !!e.retryable, null);
            this._pauseWo(list, cur, '超范围降级：' + outReason);
            return { id: rec.id, op: pkg.op, level: pkg.level, status: 'error', receipt, downgraded: true };
          }
        }
        this._pauseWo(list, cur, '超范围降 L1：' + outReason);
        this._chain({ name: pkg.actor.ai, kind: 'ai', fingerprint: pkg.actor.tokenFingerprint },
          'op.' + pkg.op + '.downgraded', rec.id,
          { id: rec.id, workOrderId: pkg.workOrderId, reason: outReason },
          null, { status: 'pending' });
        this.onEvent({ type: 'op', id: rec.id, status: 'pending', downgraded: true });
        return { id: rec.id, op: pkg.op, level: pkg.level, status: 'pending',
          downgraded: true, downgradeReason: outReason, expiresAt: pkg.expiresAt };
      }
      cur.stepsUsed += 1;
      cur.fileEditCounts = cur.fileEditCounts || {};
      cur.fileDiffLines = cur.fileDiffLines || {};
      if (pkg.op === 'edit.apply') {
        for (const f of pkg.params.files) {
          cur.fileEditCounts[f.rel] = (cur.fileEditCounts[f.rel] || 0) + 1;
          cur.fileDiffLines[f.rel] = (cur.fileDiffLines[f.rel] || 0) + (f._diffLines || 0);
          delete f._diffLines;
        }
        this._saveOp(rec);
        await this.changes.submit({ version: 1, id: rec.id, from: pkg.actor.ai,
          note: pkg.reason, files: pkg.params.files }, o.source || 'loopback');
      }
      this._saveWorkOrders(list);
      const confirm = { by: 'workOrder:' + cur.id, method: 'l2', at: this.now().toISOString() };
      try {
        const result = await this._executeL1(rec, confirm.by);
        rec.resultData = result;
        const cmdFailed = result && typeof result.code === 'number' && result.code !== 0;
        const status = cmdFailed ? 'error' : 'ok';
        const receipt = this._finalize(rec, status,
          cmdFailed ? 'AI_OP_COMMAND_FAILED' : null,
          cmdFailed ? '命令非零退出（code ' + result.code + '）' : null, cmdFailed, confirm);
        const list2 = this._loadWorkOrders();
        const cur2 = list2.find((w) => w.id === wo.id);
        cur2.auditSteps = cur2.auditSteps || [];
        cur2.auditSteps.push({ op: pkg.op, id: rec.id, status,
          files: this._scopeFiles(pkg), command: pkg.params.command || null,
          code: result && typeof result.code === 'number' ? result.code : null,
          at: this.now().toISOString() });
        cur2.consecutiveFailures = cmdFailed ? (cur2.consecutiveFailures || 0) + 1 : 0;
        this._saveWorkOrders(list2);
        if (cur2.consecutiveFailures >= 2) {
          this._pauseWo(list2, cur2, '命令连续失败 2 次，失败即停等人类');
        } else if (cur2.stepsUsed >= cur2.stepBudget) {
          this._pauseWo(list2, cur2, '步数上限触顶（' + cur2.stepsUsed + '/' + cur2.stepBudget + '），等人类续批');
        }
        return { id: rec.id, op: pkg.op, level: 'L2', status, result, receipt };
      } catch (e) {
        const receipt = this._finalize(rec, 'error', e.code || 'AI_OP_ERROR',
          cleanText(e.message, 500), !!e.retryable, confirm);
        const list2 = this._loadWorkOrders();
        const cur2 = list2.find((w) => w.id === wo.id);
        cur2.auditSteps = cur2.auditSteps || [];
        cur2.auditSteps.push({ op: pkg.op, id: rec.id, status: 'error',
          files: this._scopeFiles(pkg), command: pkg.params.command || null,
          code: null, at: this.now().toISOString() });
        cur2.consecutiveFailures = (cur2.consecutiveFailures || 0) + 1;
        if (e.code === 'AI_OP_HARD_GATE') cur2.hardGateAttempts = (cur2.hardGateAttempts || 0) + 1;
        this._saveWorkOrders(list2);
        if (cur2.consecutiveFailures >= 2 || cur2.hardGateAttempts >= 1) {
          this._pauseWo(list2, cur2, '失败/触硬门即停：' + cleanText(e.message, 200));
        }
        return { id: rec.id, op: pkg.op, level: 'L2', status: 'error', receipt };
      }
    }
    // L1：edit.apply 先落改码待确认队列（diff 视图复用），再入本队列。
    if (pkg.op === 'edit.apply') {
      try {
        await this.changes.submit({
          version: 1, id: rec.id, from: pkg.actor.ai, note: pkg.reason,
          files: pkg.params.files,
        }, o.source || 'loopback');
      } catch (e) {
        const receipt = this._finalize(rec, 'error', e.code || 'AI_OP_ERROR',
          cleanText(e.message, 500), !!e.retryable, null);
        return { id: rec.id, op: pkg.op, level: pkg.level, status: 'error', receipt };
      }
    }
    this._chain({ name: pkg.actor.ai, kind: 'ai', fingerprint: pkg.actor.tokenFingerprint },
      'op.' + pkg.op + '.submitted', rec.id,
      { id: rec.id, workOrderId: pkg.workOrderId, digest, reason: pkg.reason },
      null, { status: 'pending' });
    this.dev.log.append({
      kind: 'ai-op-submit', id: rec.id, op: pkg.op, ai: pkg.actor.ai,
      workOrderId: pkg.workOrderId, result: 'pending',
    });
    this.onEvent({ type: 'op', id: rec.id, status: 'pending' });
    return { id: rec.id, op: pkg.op, level: pkg.level, status: 'pending', expiresAt: pkg.expiresAt };
  }

  async _executeL0(pkg) {
    const p = pkg.params;
    switch (pkg.op) {
      case 'read.file': return this.dev.readFile(p.rel);
      case 'read.tree': return this.dev.tree(p.rel);
      case 'read.search': return this.dev.search(p.query, p.limit);
      case 'git.status': return this.dev.gitStatus();
      case 'git.diff': return this.dev.gitDiff(p.rel);
      case 'git.log': return this.dev.gitLog(p.limit, p.rel);
      case 'git.show': return this.dev.gitShow(p.hash);
      case 'git.blame': return this.dev.gitBlame(p.rel);
      case 'git.branches': return this.dev.gitBranches();
      case 'task.list': return this.dev.tasks();
      case 'command.history': return { history: this.dev.commandHistory(p.limit) };
      case 'receipt.query': return this._receiptQuery(pkg.actor.ai, p);
      case 'chain.query': {
        if (!this.chain) return { total: 0, events: [], note: '数据链未接线' };
        const r = this.chain.list({ op: p.op, limit: p.limit });
        return {
          total: r.total,
          // 只回摘要不回原文 payload。
          events: r.events.map((ev) => ({
            seq: ev.seq, ts: ev.ts, op: ev.op, actor: ev.actor,
            target: ev.target, result: ev.result, hash: ev.hash,
          })),
        };
      }
      case 'node.status': {
        if (this.getNodeStatus) return this.getNodeStatus();
        return { available: false, note: '节点状态未接线（本机桌面未注入）' };
      }
      case 'personal.schedule.list':
      case 'personal.files.list':
      case 'personal.files.search':
      case 'personal.devices.status': {
        // 个人服务只读三面：未注入（旧主进程）降级明示，不造假。
        if (!this.personal) {
          return { available: false, note: '个人服务未接线（本机桌面未注入 personalServices）' };
        }
        if (pkg.op === 'personal.schedule.list') return this.personal.scheduleList(p);
        if (pkg.op === 'personal.files.list') return this.personal.filesList(p);
        if (pkg.op === 'personal.files.search') return this.personal.filesSearch(p);
        return this.personal.devicesStatus();
      }
      case 'project.summary': {
        const root = this.dev.root();
        const st = await this.dev.gitStatus().catch(() => null);
        const tasks = this.dev.tasks();
        return {
          root,
          branch: st ? st.branch : null,
          changedFiles: st ? st.files.length : null,
          hiddenSecrets: st ? st.hiddenSecrets : null,
          tasks: tasks.presets.map((t) => t.label),
          chain: this.chain ? this.chain.exportAnchor() : null,
        };
      }
      default: throw coded('AI_OP_UNKNOWN', '未知 L0 op：' + pkg.op);
    }
  }

  _receiptQuery(ai, p) {
    const receipts = this._allOps()
      .filter((r) => r.receipt && r.pkg.actor.ai === ai)
      .map((r) => r.receipt);
    if (p.receiptId) {
      const one = receipts.find((r) => r.receiptId === p.receiptId);
      if (!one) throw coded('AI_OP_NOT_FOUND', '收据不存在（或不属于该 AI）：' + p.receiptId);
      return { receipt: one };
    }
    return { receipts: receipts.slice(0, p.limit) };
  }

  // 队列摘要：来源 AI/工作单/reason/全文详情/风险标记。edit.apply
  // 附改码队列 diff；命令/文本全文给人看，密钥类路径已在校验拒绝。
  async describe(rec) {
    const pkg = rec.pkg;
    const out = {
      id: rec.id, op: pkg.op, level: pkg.level, status: rec.status,
      ai: pkg.actor.ai, tokenFingerprint: pkg.actor.tokenFingerprint,
      workOrderId: pkg.workOrderId, reason: pkg.reason,
      submittedAt: rec.submittedAt, expiresAt: pkg.expiresAt,
      receipt: rec.receipt || null, downgraded: !!rec.downgraded,
      downgradeReason: rec.downgradeReason || null,
      detail: null, riskFlags: [],
    };
    const files = this._scopeFiles(pkg);
    if (files.some((f) => /(^|\/)(package\.json|.*\.(ya?ml|toml|ini|cfg))$/.test(f))) out.riskFlags.push('config');
    if (files.some((f) => /\.(sh|bat|ps1|cmd)$/.test(f))) out.riskFlags.push('script');
    if (pkg.op === 'edit.apply' && this.changes) {
      try {
        const c = await this.changes.status(rec.id);
        out.detail = { files: c.files };
        if (c.files.some((f) => (f.removed || 0) > 0)) out.riskFlags.push('deletions');
        if (c.files.some((f) => f.conflict)) out.riskFlags.push('conflict');
      } catch { out.detail = { files: pkg.params.files.map((f) => ({ rel: f.rel })) }; }
    } else if (pkg.op === 'command.propose' || pkg.op === 'task.propose') {
      out.detail = { command: pkg.params.command || null, title: pkg.params.title || null, cwd: pkg.params.cwd || null };
    } else if (pkg.op === 'git.commitDraft') {
      out.detail = { files: pkg.params.files, message: pkg.params.message };
    } else if (pkg.op === 'git.stage' || pkg.op === 'git.unstage') {
      out.detail = { files: pkg.params.files };
    } else {
      out.detail = pkg.params;
    }
    return out;
  }

  async list() {
    await this.importInbox().catch(() => {});
    this.sweepExpired();
    const ops = [];
    for (const rec of this._allOps().slice(0, 100)) ops.push(await this.describe(rec));
    return { ops, inboxDir: this.dirs().inbox, catalog: CATALOG };
  }

  async status(id) {
    this.sweepExpired();
    return this.describe(this._loadOp(id));
  }

  // 收件箱目录导入：inbox/*.json 逐个提交，成功移 processed/，
  // 失败移 rejected/ 附人话原因（不回显包内容）。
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
            throw coded('AI_OP_BAD_PACKAGE', '操作包文件过大，已拒绝');
          }
          const pkg = JSON.parse(fs.readFileSync(src, 'utf8'));
          await this.submit(pkg, { source: 'inbox-file' });
          fs.renameSync(src, path.join(processed, name));
          imported += 1;
        } catch (err) {
          try {
            fs.renameSync(src, path.join(rejected, name));
            fs.writeFileSync(path.join(rejected, name + '.error.txt'),
              `${err.code || 'AI_OP_BAD_PACKAGE'}: ${err.message}\n`, { mode: 0o600 });
          } catch { /* 移不动就留原地，下轮再试 */ }
          rejectedCount += 1;
          this.dev.log.append({
            kind: 'ai-op-submit', file: name, decision: 'rejected',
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

  async _executeL1(rec, by) {
    const pkg = rec.pkg;
    const p = pkg.params;
    switch (pkg.op) {
      case 'edit.apply': {
        const r = await this.changes.confirmApply(rec.id, null, by, { confirmedViaQueue: true });
        if (!r.applied) throw coded('AI_OP_CANCELLED', '改码落盘未执行（取消或无待确认文件）。', true);
        return { files: r.files.map((f) => f.rel), suggestTest: true };
      }
      case 'git.stage': {
        const r = await this.dev.gitStage(p.files, false, { confirmedViaQueue: true });
        if (!r.staged) throw coded('AI_OP_ERROR', r.error || '暂存失败', true);
        return { staged: p.files };
      }
      case 'git.unstage': {
        const r = await this.dev.gitStage(p.files, true, { confirmedViaQueue: true });
        if (!r.staged) throw coded('AI_OP_ERROR', r.error || '取消暂存失败', true);
        return { unstaged: p.files };
      }
      case 'git.commitDraft': {
        const r = await this.dev.gitCommit(p.files, p.message, { confirmedViaQueue: true });
        if (!r.committed) throw coded('AI_OP_ERROR', r.error || '提交失败（只提交不推送）', true);
        return { committed: true, hash: r.hash, files: r.files };
      }
      case 'command.propose': {
        const r = await this.dev.runCommand(p.command, { confirmedViaQueue: true });
        if (r.blocked) throw coded('AI_OP_HARD_GATE', '命令命中硬门，未启动：' + r.why);
        if (!r.started) throw coded('AI_OP_CANCELLED', '命令未启动。', true);
        return { code: r.code, stdout: String(r.stdout || '').slice(0, 20000), stderr: String(r.stderr || '').slice(0, 4000), ms: r.ms };
      }
      case 'task.propose': {
        if (!p.command) return { recorded: true, title: p.title, note: '任务已登记，未运行命令（运行须 command.propose 单独确认）' };
        const r = await this.dev.runCommand(p.command, { confirmedViaQueue: true });
        if (r.blocked) throw coded('AI_OP_HARD_GATE', '任务命令命中硬门，未启动：' + r.why);
        if (!r.started) throw coded('AI_OP_CANCELLED', '任务命令未启动。', true);
        return { title: p.title, code: r.code, stdout: String(r.stdout || '').slice(0, 20000), stderr: String(r.stderr || '').slice(0, 4000), ms: r.ms };
      }
      case 'dispatch.reply': {
        if (!this.executors.dispatchReply) {
          throw coded('AI_OP_NO_EXECUTOR', '派单回复执行面未接线（桌面未注入服务端通道），未执行。');
        }
        const r = await this.executors.dispatchReply(p);
        return { dispatchId: p.dispatchId, verb: p.verb, server: r && r.ok !== false };
      }
      case 'proposal.disposeSuggest': {
        if (!this.executors.proposalDispose) {
          throw coded('AI_OP_NO_EXECUTOR', '提案处置执行面未接线（桌面未注入服务端通道），未执行。');
        }
        const r = await this.executors.proposalDispose(p);
        return { proposalId: p.proposalId, verb: p.verb, server: r && r.ok !== false };
      }
      case 'data.submit': {
        if (!this.executors.dataSubmit) {
          throw coded('AI_OP_NO_EXECUTOR', '数据处理中心提交执行面未接线（桌面未注入服务端通道），未执行。');
        }
        const r = await this.executors.dataSubmit(p);
        return { type: p.type, title: p.title, scope: p.scope, submissionId: (r && (r.id || (r.submission && r.submission.id))) || null };
      }
      default: throw coded('AI_OP_UNKNOWN', '未知 L1 op：' + pkg.op);
    }
  }

  // 逐包确认（人类在队列展开看过后点确认）。过期/冲突整包拒绝。
  async confirmOp(id, by, opts) {
    const o = opts || {};
    if (o.expanded !== true) {
      throw coded('AI_OP_NOT_EXPANDED', '每包必须展开看过详情（diff/命令全文）才可确认，防无脑全选。');
    }
    this._assertNotKilled('L1');
    this.sweepExpired();
    const rec = this._loadOp(id);
    if (rec.status !== 'pending') {
      throw coded('AI_OP_BAD_STATE', `操作当前 ${rec.status}，不能确认。`);
    }
    const conflict = await this._conflictReason(rec.pkg);
    if (conflict) {
      await this._rejectChangePackage(rec);
      const receipt = this._finalize(rec, 'conflict', 'AI_OP_CONFLICT', conflict, true,
        { by, method: 'queue', at: this.now().toISOString() });
      return { id, status: 'conflict', receipt };
    }
    if (rec.pkg.workOrderId) {
      const list = this._sweepWorkOrders(this._loadWorkOrders());
      const wo = list.find((w) => w.id === rec.pkg.workOrderId);
      if (!wo || (wo.status !== 'active' && !(rec.downgraded && wo.status === 'paused'))) {
        throw coded('AI_OP_BAD_STATE', '工作单已不 active（暂停/撤销/过期），本步不执行。', true);
      }
      if (wo.stepsUsed >= wo.stepBudget) {
        throw coded('AI_OP_BUDGET', '工作单步数预算已用完，本步不执行，等人类续批。');
      }
      wo.stepsUsed += 1;
      wo.updatedAt = this.now().toISOString();
      this._saveWorkOrders(list);
    }
    const confirm = { by, method: 'queue', at: this.now().toISOString() };
    try {
      const result = await this._executeL1(rec, by);
      rec.resultData = result;
      const receipt = this._finalize(rec, 'ok', null, null, false, confirm);
      return { id, status: 'ok', result, receipt };
    } catch (e) {
      const receipt = this._finalize(rec, 'error', e.code || 'AI_OP_ERROR',
        cleanText(e.message, 500), !!e.retryable, confirm);
      return { id, status: 'error', receipt };
    }
  }

  // 批量确认：每包都必须在 expandedIds 内（展开看过才可勾），
  // 任一未展开整批拒绝不执行；逐包执行、逐包回执。
  async confirmBatch(ids, by, expandedIds) {
    const list = Array.isArray(ids) ? ids : [];
    if (!list.length) throw coded('AI_OP_BAD_PACKAGE', '批量确认未勾选任何操作包');
    const expanded = new Set(Array.isArray(expandedIds) ? expandedIds : []);
    const unexpanded = list.filter((id) => !expanded.has(id));
    if (unexpanded.length) {
      throw coded('AI_OP_NOT_EXPANDED',
        '这些操作包还没展开看过，不能勾选批量确认：' + unexpanded.join('、')
        + '。逐包展开看 diff/命令全文后再勾。');
    }
    const results = [];
    for (const id of list) {
      try {
        results.push(await this.confirmOp(id, by, { expanded: true }));
      } catch (e) {
        results.push({ id, status: 'error', code: e.code || 'AI_OP_ERROR', message: cleanText(e.message, 500) });
      }
    }
    return { results };
  }

  // 取消/拒绝：不执行，入链回执。
  async cancelOp(id, by) {
    this.sweepExpired();
    const rec = this._loadOp(id);
    if (rec.status !== 'pending') {
      throw coded('AI_OP_BAD_STATE', `操作当前 ${rec.status}，不能取消。`);
    }
    await this._rejectChangePackage(rec);
    const receipt = this._finalize(rec, 'cancelled', 'AI_OP_CANCELLED',
      '人类取消，未执行。', false,
      { by, method: 'queue-cancel', at: this.now().toISOString() });
    return { id, status: 'cancelled', receipt };
  }
}

// 回环 HTTP 服务：只绑 127.0.0.1 + 每 AI 令牌密钥 Bearer。
// endpoint.json（0600）写实际端口供本机 AI 发现；关服务即删。
function startAiOpsServer({ ops, endpointFile }) {
  const send = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  const statusFor = (err) => ({
    AI_MEMBER_REJECTED: 403, AI_OP_SECRET: 403, AI_OP_HARD_GATE: 403,
    AI_OP_SCOPE: 403, AI_OP_UNAUTHORIZED: 401, AI_OP_TOKEN: 401,
    AI_OP_NOT_FOUND: 404, AI_OP_CONFLICT: 409,
    AI_OP_IDEMPOTENCY_CONFLICT: 409, AI_OP_NO_IDENTITY: 409,
    AI_OP_BAD_STATE: 409, AI_OP_BUDGET: 409, DEV_FENCE: 403,
    DEV_SECRET: 403, DEV_NO_ROOT: 409,
  }[err.code] || 400);
  const server = http.createServer((req, res) => {
    const remote = req.socket.remoteAddress || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote)) {
      return send(res, 403, { ok: false, code: 'AI_LOOPBACK_ONLY', error: '只接受本机回环连接' });
    }
    const auth = String(req.headers.authorization || '');
    const secret = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const token = ops.tokenBySecret(secret);
    if (!token) {
      return send(res, 401, {
        ok: false, code: 'AI_OP_UNAUTHORIZED',
        error: '未授权：需本人 AI 令牌（成员 AI 无令牌可领，P0 隔离）',
      });
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    const one = url.pathname.match(/^\/v1\/ops\/([A-Za-z0-9_-]{1,64})$/);
    const handle = async () => {
      if (req.method === 'POST' && url.pathname === '/v1/ops') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > MAX_BODY_BYTES) {
            return send(res, 413, { ok: false, code: 'AI_OP_TOO_LARGE', error: '操作包过大' });
          }
          chunks.push(chunk);
        }
        let pkg;
        try { pkg = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {
          return send(res, 400, { ok: false, code: 'AI_OP_BAD_PACKAGE', error: '请求体不是合法 JSON' });
        }
        const r = await ops.submit(pkg, { tokenSecret: secret, source: 'loopback' });
        return send(res, r.status === 'pending' ? 201 : 200, { ok: true, ...r });
      }
      if (req.method === 'GET' && url.pathname === '/v1/ops/catalog') {
        return send(res, 200, { ok: true, catalog: CATALOG, hardGateOps: HARD_GATE_OPS });
      }
      if (req.method === 'GET' && one) {
        const r = await ops.status(one[1]);
        if (r.ai !== token.ai) {
          return send(res, 404, { ok: false, code: 'AI_OP_NOT_FOUND', error: '操作不存在' });
        }
        return send(res, 200, { ok: true, ...r });
      }
      return send(res, 404, { ok: false, code: 'AI_OP_NOT_FOUND', error: '路径不存在' });
    };
    handle().catch((err) => send(res, statusFor(err),
      { ok: false, code: err.code || 'AI_OP_ERROR', error: err.message, retryable: !!err.retryable }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      atomicWriteJson(endpointFile, {
        port, pid: process.pid, startedAt: new Date().toISOString(),
        submit: `POST http://127.0.0.1:${port}/v1/ops`,
        catalog: `GET http://127.0.0.1:${port}/v1/ops/catalog`,
        auth: 'Bearer <per-AI token issued in Yongxi AI Ops>',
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
  AiOps, CATALOG, HARD_GATE_OPS, PERSONAL_WRITE_OPS, validateOpPackage, validateParams,
  globMatch, startAiOpsServer, sha256, DEFAULT_TTL_MS, isHuilan, L2_AUTO_OPS,
};
