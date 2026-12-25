'use strict';
/**
 * lib/aiOpsRelay.js — 永汐 AI 操作 P2：异地中继客户端 + 数据链锚定
 * （2026-12-25，用户批准 P2 开工知悉风险）。设计 DESIGN_P1P3.md §二。
 *
 * 协议定版（与服务端线同协议，勿改）：
 * - 信封 env = {v:1, id, ai, owner, idempotencyKey, expiresAt,
 *   ciphertext, ciphertextHash, signature}。
 * - 签名串 = utf8 JSON.stringify([1,id,ai,owner,idempotencyKey,
 *   expiresAt,ciphertextHash])，Ed25519 签名 base64。
 * - ciphertext = base64(JSON{v:1, alg:'x25519-hkdf-sha256-aes256gcm',
 *   epk:base64 DER spki, iv, tag, data})（iv/tag/data 均 base64）；
 *   ciphertextHash = sha256(ciphertext 字符串) hex。
 * - 加密：临时 x25519 ECDH(桌面公钥)，HKDF-SHA256
 *   salt=sha256(epkDer 原始字节) info='chimera-ai-ops-relay-v1' 32B，
 *   AES-256-GCM，AAD=utf8(id+'|'+ai+'|'+owner)。明文 = 操作包 JSON。
 * - 端点：POST /api/ai-ops/keys{ai,aiPubPem,desktopPubPem}（人类
 *   Bearer）；POST /api/ai-ops（AI 提交签名包）；GET /api/ai-ops/pending
 *   （人类拉取）；POST /api/ai-ops/:id/receipt{status,receiptHash}；
 *   GET /api/ai-ops/:id（查状态）；POST /api/ai-ops/anchor{headHash,
 *   fromSeq,toSeq,count,deviceIdHash}；GET /api/ai-ops/anchors。
 *
 * 隔离边界：服务端只存密文与哈希，看不到包体；桌面拉取后本地再验签
 * （登记表 aiPub，无登记拒绝不解密），服务端被攻破也不能伪造包执行。
 * 解密后的包进 P1 待确认队列（ops.submit source='relay'），仍 L1
 * 逐包确认，不因异地来源降级。成员 AI 无登记、无令牌，双重拒绝。
 * 锚定只上链头 hash + seq 范围 + deviceIdHash，无路径/内容/actor。
 *
 * 熔断：构造 opts.enabled=false 或环境变量 CHIMERA_AI_OPS_RELAY=off
 * 时 pull/sync/anchor 全部停（回 {disabled:true}），本机通道不受影响；
 * 服务端端点可独立关停（服务端线开关）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonical, sha256 } = require('./dataChain');

const RELAY_ALG = 'x25519-hkdf-sha256-aes256gcm';
const HKDF_INFO = 'chimera-ai-ops-relay-v1';
const ANCHOR_EVERY_EVENTS = 100;
const ANCHOR_EVERY_MS = 10 * 60 * 1000;
// P1 终态 -> 中继回执状态。ok=已执行、cancelled=人类拒绝。
const RECEIPT_STATUS = {
  ok: 'executed', executed: 'executed',
  cancelled: 'rejected', rejected: 'rejected',
  expired: 'expired', conflict: 'conflict', error: 'error',
};

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, max || 256);
}
function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 无 POSIX 权限位 */ }
}
function atomicWriteJson(file, value) {
  atomicWrite(file, JSON.stringify(value, null, 2) + '\n');
}
function readJson(file, fallback) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? v : fallback;
  } catch { return fallback; }
}

// ---- 纯函数：密钥 / 加密 / 签名（AI 侧与桌面侧共用同一实现） ----

// 桌面 x25519 密钥对（包体加密收件方）。私钥只落本机 0600。
function generateDesktopKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    desktopPubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    desktopPrivPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}
// AI Ed25519 密钥对（信封签名方）。私钥由 AI 自己保管，桌面只登记公钥。
function generateAiKeys() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    aiPubPem: publicKey.export({ type: 'spki', format: 'pem' }),
    aiPrivPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

function aadOf(id, ai, owner) {
  return Buffer.from(String(id) + '|' + String(ai) + '|' + String(owner), 'utf8');
}
function deriveKey(shared, epkDer) {
  const salt = crypto.createHash('sha256').update(epkDer).digest();
  return Buffer.from(crypto.hkdfSync('sha256', shared, salt, HKDF_INFO, 32));
}

/**
 * 加密操作包给桌面。返回 ciphertext 字符串（base64 JSON 容器）。
 * id/ai/owner 进 AAD，信封字段被改即解密失败。
 */
function encryptPackage(input) {
  const { pkg, desktopPubPem, id, ai, owner } = input || {};
  if (!pkg || typeof pkg !== 'object') throw coded('AI_RELAY_BAD_PACKAGE', '操作包为空，不能加密');
  if (!id || !ai || !owner) throw coded('AI_RELAY_BAD_PACKAGE', '加密须带 id/ai/owner（AAD 绑定）');
  let desktopPub;
  try { desktopPub = crypto.createPublicKey(desktopPubPem); } catch {
    throw coded('AI_RELAY_BAD_KEY', '桌面公钥不合法');
  }
  if (desktopPub.asymmetricKeyType !== 'x25519') {
    throw coded('AI_RELAY_BAD_KEY', '桌面公钥必须是 x25519');
  }
  const eph = crypto.generateKeyPairSync('x25519');
  const epkDer = eph.publicKey.export({ type: 'spki', format: 'der' });
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: desktopPub });
  const key = deriveKey(shared, epkDer);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadOf(id, ai, owner));
  const data = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(pkg), 'utf8')),
    cipher.final(),
  ]);
  const container = {
    v: 1,
    alg: RELAY_ALG,
    epk: epkDer.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return Buffer.from(JSON.stringify(container), 'utf8').toString('base64');
}

function signingString(env) {
  return Buffer.from(JSON.stringify([
    1, env.id, env.ai, env.owner, env.idempotencyKey, env.expiresAt,
    env.ciphertextHash,
  ]), 'utf8');
}

/** 给信封签名：先算 ciphertextHash，再 Ed25519 签定版签名串。原地补字段并返回。 */
function signEnvelope(env, aiPrivPem) {
  if (!env || !env.ciphertext) throw coded('AI_RELAY_BAD_PACKAGE', '信封缺 ciphertext，不能签名');
  env.v = 1;
  env.ciphertextHash = sha256(String(env.ciphertext));
  let key;
  try { key = crypto.createPrivateKey(aiPrivPem); } catch {
    throw coded('AI_RELAY_BAD_KEY', 'AI 私钥不合法');
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw coded('AI_RELAY_BAD_KEY', 'AI 私钥必须是 Ed25519');
  }
  env.signature = crypto.sign(null, signingString(env), key).toString('base64');
  return env;
}

/** 验签 + ciphertextHash 核对。任一不符回 false，不抛错。 */
function verifyEnvelope(env, aiPubPem) {
  try {
    if (!env || env.v !== 1 || !env.id || !env.ai || !env.owner
      || !env.idempotencyKey || !env.expiresAt || !env.ciphertext
      || !env.ciphertextHash || !env.signature) return false;
    if (sha256(String(env.ciphertext)) !== env.ciphertextHash) return false;
    const key = crypto.createPublicKey(aiPubPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return crypto.verify(
      null, signingString(env), key, Buffer.from(String(env.signature), 'base64'));
  } catch { return false; }
}

/** 解密信封包体。GCM/AAD/容器任一不符抛 coded 错误，不回半成品。 */
function decryptPackage(env, desktopPrivPem) {
  let container;
  try {
    container = JSON.parse(Buffer.from(String(env && env.ciphertext), 'base64').toString('utf8'));
  } catch { throw coded('AI_RELAY_DECRYPT', '密文容器不合法，拒绝解密'); }
  if (!container || container.v !== 1 || container.alg !== RELAY_ALG
    || !container.epk || !container.iv || !container.tag || !container.data) {
    throw coded('AI_RELAY_DECRYPT', '密文容器字段不全或算法不符，拒绝解密');
  }
  let priv;
  try { priv = crypto.createPrivateKey(desktopPrivPem); } catch {
    throw coded('AI_RELAY_BAD_KEY', '桌面私钥不合法');
  }
  if (priv.asymmetricKeyType !== 'x25519') {
    throw coded('AI_RELAY_BAD_KEY', '桌面私钥必须是 x25519');
  }
  try {
    const epkDer = Buffer.from(container.epk, 'base64');
    const epk = crypto.createPublicKey({ key: epkDer, type: 'spki', format: 'der' });
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: epk });
    const key = deriveKey(shared, epkDer);
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm', key, Buffer.from(container.iv, 'base64'));
    decipher.setAAD(aadOf(env.id, env.ai, env.owner));
    decipher.setAuthTag(Buffer.from(container.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(container.data, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8'));
  } catch (e) {
    if (e && e.code && String(e.code).startsWith('AI_RELAY_')) throw e;
    throw coded('AI_RELAY_DECRYPT', '密文解密失败（GCM 校验不符，包体或信封字段被篡改），拒绝');
  }
}

// 服务端列表回包形状：pending 定版 {pkgs, frozenAi}、anchors 定版
// {anchors}；其余键名兼容兜底。
function listOf(data, keys) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const k of keys) if (Array.isArray(data[k])) return data[k];
  }
  return [];
}

class AiOpsRelay {
  /**
   * @param {object} opts
   * @param {string} opts.dir userData/ai-ops-relay（0700，文件 0600）
   * @param {object} opts.ops P1 AiOps 实例（submit/list）
   * @param {object} opts.chain DataChain 实例（exportAnchor/append/list/verify）
   * @param {Function} [opts.fetchFn] 默认全局 fetch，测试注入 mock
   * @param {() => string|null} opts.getSessionToken 人类会话 token
   * @param {() => string} opts.getBaseUrl 基地址（resolver.getBase 口径）
   * @param {() => Date} [opts.now] 测试注入时钟
   * @param {boolean} [opts.enabled] 熔断开关，false 即全停
   */
  constructor(opts) {
    if (!opts || !opts.dir) throw coded('AI_RELAY_BAD_DIR', '中继目录未指定');
    this.dir = opts.dir;
    this.ops = opts.ops || null;
    this.chain = opts.chain || null;
    this.fetchFn = opts.fetchFn || ((...args) => fetch(...args));
    this.getSessionToken = opts.getSessionToken || (() => null);
    this.getBaseUrl = opts.getBaseUrl || (() => '');
    this.now = opts.now || (() => new Date());
    this.enabled = opts.enabled !== false
      && process.env.CHIMERA_AI_OPS_RELAY !== 'off';
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.dir, 0o700); } catch { /* Windows */ }
  }
  _file(name) { return path.join(this.dir, name); }

  /** 桌面 x25519 密钥对：无则生成落盘（私钥 0600），有则读回。只回公钥。 */
  ensureKeys() {
    this.ensureDir();
    const privFile = this._file('desktop-private.pem');
    const pubFile = this._file('desktop-public.pem');
    if (fs.existsSync(privFile) && fs.existsSync(pubFile)) {
      return { desktopPubPem: fs.readFileSync(pubFile, 'utf8') };
    }
    const keys = generateDesktopKeys();
    atomicWrite(privFile, keys.desktopPrivPem);
    atomicWrite(pubFile, keys.desktopPubPem);
    return { desktopPubPem: keys.desktopPubPem };
  }
  _desktopPrivPem() {
    this.ensureKeys();
    return fs.readFileSync(this._file('desktop-private.pem'), 'utf8');
  }

  _registry() {
    const v = readJson(this._file('registry.json'), { ais: {} });
    if (!v.ais || typeof v.ais !== 'object') v.ais = {};
    return v;
  }
  _saveRegistry(reg) {
    this.ensureDir();
    atomicWriteJson(this._file('registry.json'), reg);
  }

  /**
   * 登记本人 AI 的 Ed25519 公钥：本地登记表 registry.json（0600，
   * 拉取验签以它为准）+ POST 服务端 keys（人类 Bearer，带桌面公钥
   * 供 AI 侧加密）。服务端不可达时本地登记保留、回 serverOk:false，
   * 联网后重新登记即可补同步，不丢本地信任根。
   */
  async registerKeys(ai, aiPubPem) {
    const name = cleanText(ai, 80);
    if (!name) throw coded('AI_RELAY_BAD_PACKAGE', '登记须带 AI 名');
    let key;
    try { key = crypto.createPublicKey(String(aiPubPem || '')); } catch {
      throw coded('AI_RELAY_BAD_KEY', 'AI 公钥不合法');
    }
    if (key.asymmetricKeyType !== 'ed25519') {
      throw coded('AI_RELAY_BAD_KEY', 'AI 公钥必须是 Ed25519');
    }
    const { desktopPubPem } = this.ensureKeys();
    const reg = this._registry();
    reg.ais[name] = {
      aiPubPem: String(aiPubPem),
      registeredAt: this.now().toISOString(),
    };
    this._saveRegistry(reg);
    let serverOk = false;
    let serverError = null;
    try {
      await this._request('POST', '/api/ai-ops/keys', { ai: name, aiPubPem: String(aiPubPem), desktopPubPem });
      serverOk = true;
    } catch (e) {
      serverError = (e && e.code) || 'AI_RELAY_NETWORK';
    }
    return { ai: name, registered: true, serverOk, serverError, desktopPubPem };
  }

  _state() {
    const v = readJson(this._file('relay-state.json'),
      { lastPullAt: null, mappings: {} });
    if (!v.mappings || typeof v.mappings !== 'object') v.mappings = {};
    return v;
  }
  _saveState(state) {
    this.ensureDir();
    atomicWriteJson(this._file('relay-state.json'), state);
  }

  async _request(method, pathname, body) {
    const token = this.getSessionToken();
    if (!token) throw coded('AI_RELAY_NO_SESSION', '桌面端未登录，中继未调用');
    const base = String(this.getBaseUrl() || '').replace(/\/$/, '');
    if (!base) throw coded('AI_RELAY_NO_BASE', '服务端基地址未配置');
    let res;
    try {
      res = await this.fetchFn(base + pathname, {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw coded('AI_RELAY_NETWORK', '中继请求失败（离线或服务端不可达）：'
        + cleanText(e && e.message, 200));
    }
    let data = null;
    try {
      const text = await res.text();
      data = text ? JSON.parse(text) : null;
    } catch { data = null; }
    if (!res.ok) {
      const err = coded('AI_RELAY_HTTP_' + res.status,
        '中继端点回 ' + res.status + (data && data.error ? '：' + cleanText(data.error, 200) : ''));
      err.status = res.status;
      throw err;
    }
    return data;
  }

  /**
   * 拉 pending 逐包处理：登记表验签（无登记拒绝不解密）→ 解密 →
   * 包内 actor/idempotencyKey 与信封核对 → ops.submit(source:'relay')
   * 进 P1 待确认队列（仍 L1 确认）。记 relayId→opId 映射供回执。
   * 单包失败不挡其余包；拒绝/错误记本地终态，syncReceipts 回传。
   */
  async pullPending() {
    if (!this.enabled) return { disabled: true, pulled: 0, accepted: 0, rejected: 0, duplicates: 0, errors: [] };
    if (!this.ops) throw coded('AI_RELAY_NO_OPS', 'P1 操作面未接线');
    const data = await this._request('GET', '/api/ai-ops/pending');
    const envelopes = listOf(data, ['pkgs', 'packages', 'items', 'pending', 'ops', 'envelopes']); // 服务端定版 {pkgs:[...], frozenAi:[...]}
    const reg = this._registry();
    const state = this._state();
    const out = { pulled: envelopes.length, accepted: 0, rejected: 0, duplicates: 0, errors: [] };
    for (const env of envelopes) {
      const relayId = env && cleanText(env.id, 128);
      if (!relayId) { out.rejected += 1; out.errors.push({ id: null, code: 'AI_RELAY_BAD_ENVELOPE' }); continue; }
      if (state.mappings[relayId]) { out.duplicates += 1; continue; }
      const reject = (code, status) => {
        state.mappings[relayId] = {
          opId: null, ai: cleanText(env.ai, 80) || null,
          status: status || 'rejected', code,
          receiptSent: false, at: this.now().toISOString(),
        };
        out.rejected += 1;
        out.errors.push({ id: relayId, code });
      };
      const entry = reg.ais[cleanText(env.ai, 80)];
      if (!entry || !entry.aiPubPem) { reject('AI_RELAY_UNREGISTERED'); continue; }
      if (!verifyEnvelope(env, entry.aiPubPem)) { reject('AI_RELAY_BAD_SIGNATURE'); continue; }
      let pkg;
      try {
        pkg = decryptPackage(env, this._desktopPrivPem());
      } catch (e) {
        reject((e && e.code) || 'AI_RELAY_DECRYPT');
        continue;
      }
      if (!pkg || !pkg.actor || pkg.actor.ai !== env.ai
        || pkg.idempotencyKey !== env.idempotencyKey) {
        reject('AI_RELAY_PACKAGE_MISMATCH');
        continue;
      }
      try {
        const r = await this.ops.submit(pkg, { source: 'relay' });
        state.mappings[relayId] = {
          opId: r.id, ai: env.ai, status: r.status || 'pending',
          receiptSent: false, at: this.now().toISOString(),
        };
        out.accepted += 1;
      } catch (e) {
        reject((e && e.code) || 'AI_RELAY_SUBMIT', 'error');
      }
    }
    state.lastPullAt = this.now().toISOString();
    this._saveState(state);
    return out;
  }

  /**
   * 回传终态收据：查 ops.list() 终态（executed/rejected/expired/
   * conflict/error），receiptHash=sha256(收据 JSON)，POST receipt。
   * 本地拒绝（无登记/验签失败等）同样回 rejected 让服务端清队。
   * 已回传不重发；单条失败留待下轮。
   */
  async syncReceipts() {
    if (!this.enabled) return { disabled: true, sent: 0, pending: 0, failed: 0 };
    if (!this.ops) throw coded('AI_RELAY_NO_OPS', 'P1 操作面未接线');
    const state = this._state();
    const todo = Object.entries(state.mappings).filter(([, m]) => !m.receiptSent);
    if (!todo.length) return { sent: 0, pending: 0, failed: 0 };
    let byId = {};
    if (todo.some(([, m]) => m.opId)) {
      const listed = await this.ops.list();
      for (const op of (listed && listed.ops) || []) byId[op.id] = op;
    }
    let sent = 0;
    let failed = 0;
    let pending = 0;
    for (const [relayId, m] of todo) {
      let status = null;
      let receipt = null;
      if (!m.opId) {
        status = RECEIPT_STATUS[m.status] || 'rejected';
        receipt = { relayId, ai: m.ai || null, status, code: m.code || null };
      } else {
        const op = byId[m.opId];
        if (!op || !RECEIPT_STATUS[op.status]) { pending += 1; continue; }
        status = RECEIPT_STATUS[op.status];
        receipt = op.receipt || { relayId, opId: m.opId, ai: m.ai || null, status };
        m.status = op.status;
      }
      const receiptHash = sha256(JSON.stringify(receipt));
      try {
        await this._request('POST',
          '/api/ai-ops/' + encodeURIComponent(relayId) + '/receipt',
          { status, receiptHash });
        m.receiptSent = true;
        m.receiptStatus = status;
        m.receiptHash = receiptHash;
        m.receiptSentAt = this.now().toISOString();
        sent += 1;
      } catch { failed += 1; }
    }
    this._saveState(state);
    return { sent, pending, failed };
  }

  // ---- 数据链锚定 ----

  _deviceIdHash() {
    this.ensureDir();
    const file = this._file('device-id');
    let deviceId = null;
    try { deviceId = fs.readFileSync(file, 'utf8').trim(); } catch { deviceId = null; }
    if (!deviceId) {
      deviceId = crypto.randomBytes(32).toString('hex');
      atomicWrite(file, deviceId + '\n');
    }
    return sha256(deviceId);
  }
  _anchorState() {
    const v = readJson(this._file('anchorState.json'), {});
    return {
      lastAnchoredSeq: Number(v.lastAnchoredSeq) || 0,
      lastAnchorAt: v.lastAnchorAt || null,
      deviceIdHash: v.deviceIdHash || this._deviceIdHash(),
      pendingAnchor: v.pendingAnchor || null,
    };
  }
  _saveAnchorState(state) {
    this.ensureDir();
    atomicWriteJson(this._file('anchorState.json'), state);
  }

  /**
   * 触发判定：head-last≥100，或 head>last 且距上次锚定 ≥10 分钟
   * （从未锚定视为到期）；有离线待补锚直接重试。仅剩 chain.anchor
   * 事件未锚时不因时间触发（避免锚定事件自我触发的空转）。
   */
  async maybeAnchor() {
    if (!this.enabled) return { disabled: true, anchored: false };
    if (!this.chain) throw coded('AI_RELAY_NO_CHAIN', '数据链未接线');
    const state = this._anchorState();
    const head = this.chain.exportAnchor().toSeq;
    if (state.pendingAnchor) return this.anchorNow();
    const gap = head - state.lastAnchoredSeq;
    if (gap <= 0) return { anchored: false, reason: 'nothing', headSeq: head };
    const dueByCount = gap >= ANCHOR_EVERY_EVENTS;
    const dueByTime = !state.lastAnchorAt
      || (this.now().getTime() - Date.parse(state.lastAnchorAt) >= ANCHOR_EVERY_MS);
    if (!dueByCount && !dueByTime) {
      return { anchored: false, reason: 'not-due', headSeq: head, gap };
    }
    if (!dueByCount && state.lastAnchorAt) {
      try {
        const rest = this.chain.list({
          fromSeq: state.lastAnchoredSeq + 1, toSeq: head, limit: 500,
        }).events;
        if (rest.length && rest.every((ev) => ev.op === 'chain.anchor')) {
          return { anchored: false, reason: 'only-anchor-events', headSeq: head, gap };
        }
      } catch { /* 查不到就按到期处理，锚定本身无害 */ }
    }
    return this.anchorNow();
  }

  /**
   * 立即锚定当前链头：exportAnchor 组包 POST，成功后本地链追加
   * chain.anchor 事件（headHash/fromSeq/toSeq/anchorHash/offline）并
   * 更新 anchorState。失败（离线）存 pendingAnchor 标注离线区间，
   * 下次重试补锚；不抛错、不阻塞记链。
   */
  async anchorNow() {
    if (!this.enabled) return { disabled: true, anchored: false };
    if (!this.chain) throw coded('AI_RELAY_NO_CHAIN', '数据链未接线');
    const state = this._anchorState();
    const anchor = this.chain.exportAnchor();
    const toSeq = anchor.toSeq;
    if (!toSeq || toSeq <= state.lastAnchoredSeq) {
      if (state.pendingAnchor && toSeq <= state.lastAnchoredSeq) {
        state.pendingAnchor = null;
        this._saveAnchorState(state);
      }
      return { anchored: false, reason: 'nothing', headSeq: toSeq };
    }
    const fromSeq = state.lastAnchoredSeq + 1;
    const body = {
      headHash: anchor.headHash,
      fromSeq,
      toSeq,
      count: toSeq - fromSeq + 1,
      deviceIdHash: state.deviceIdHash,
    };
    const offline = !!state.pendingAnchor;
    const offlineFrom = offline ? state.pendingAnchor.offlineFrom : null;
    const offlineTo = offline ? state.pendingAnchor.offlineTo : null;
    let resp;
    try {
      resp = await this._request('POST', '/api/ai-ops/anchor', body);
    } catch (e) {
      state.pendingAnchor = {
        ...body,
        offlineFrom: offline ? offlineFrom : fromSeq,
        offlineTo: toSeq,
        failedAt: this.now().toISOString(),
        error: (e && e.code) || 'AI_RELAY_NETWORK',
      };
      this._saveAnchorState(state);
      return {
        anchored: false, offline: true, ...body,
        error: state.pendingAnchor.error,
      };
    }
    const anchorHash = (resp && (resp.anchorHash || resp.hash || resp.id))
      || sha256(canonical(body));
    let chainSeq = null;
    let chainError = null;
    try {
      const ev = this.chain.append({
        actor: { name: 'desktop-relay', kind: 'system' },
        op: 'chain.anchor',
        target: anchorHash,
        payload: {
          headHash: body.headHash, fromSeq, toSeq, anchorHash,
          offline, ...(offline ? { offlineFrom, offlineTo } : {}),
        },
        confirm: null,
        result: { status: 'ok' },
      });
      chainSeq = ev.seq;
    } catch (e) {
      chainError = (e && e.code) || 'AI_RELAY_CHAIN_APPEND';
    }
    state.lastAnchoredSeq = toSeq;
    state.lastAnchorAt = this.now().toISOString();
    state.pendingAnchor = null;
    this._saveAnchorState(state);
    return {
      anchored: true, ...body, anchorHash, offline,
      ...(offline ? { offlineFrom, offlineTo } : {}),
      chainSeq, chainError,
    };
  }

  /**
   * 对锚校验：拉 GET anchors 逐条比对本地事件（重算 hash 与锚定
   * headHash 比，不只看存的 hash 字段——改一字节 payload 时存的
   * hash 不变、重算才露）。整链 verify + 锚点不符双报。
   * 其他 deviceIdHash 的锚点跳过（多设备各一条链不合并）。
   */
  async verifyAgainstAnchors() {
    if (!this.chain) throw coded('AI_RELAY_NO_CHAIN', '数据链未接线');
    const data = await this._request('GET', '/api/ai-ops/anchors');
    const anchors = listOf(data, ['anchors', 'items']);
    const state = this._anchorState();
    const chainVerify = this.chain.verify();
    const mismatches = [];
    let checked = 0;
    let skipped = 0;
    for (const a of anchors) {
      if (!a || !Number.isInteger(a.toSeq) || !a.headHash) { skipped += 1; continue; }
      if (a.deviceIdHash && a.deviceIdHash !== state.deviceIdHash) { skipped += 1; continue; }
      checked += 1;
      // 区间逐条重算：改区间内任一字节，该条重算 hash 与存的 hash
      // 及下一条 prevHash 全对不上；只比链头存的 hash 查不出历史篡改。
      const fromSeq = Number.isInteger(a.fromSeq) && a.fromSeq >= 1 ? a.fromSeq : 1;
      const segment = [];
      for (let offset = 0; ; offset += 500) {
        const page = this.chain.list({
          fromSeq, toSeq: a.toSeq, limit: 500, offset,
        }).events;
        segment.push(...page);
        if (page.length < 500) break;
      }
      segment.sort((x, y) => x.seq - y.seq);
      const head = segment.find((e) => e.seq === a.toSeq) || null;
      if (!head || segment.length !== a.toSeq - fromSeq + 1) {
        mismatches.push({ toSeq: a.toSeq, code: 'missing-event', expected: a.headHash, actual: null });
        continue;
      }
      let prevHash = null;
      if (fromSeq > 1) {
        const before = this.chain.list({
          fromSeq: fromSeq - 1, toSeq: fromSeq - 1, limit: 1,
        }).events.find((e) => e.seq === fromSeq - 1);
        prevHash = before ? before.hash : null;
      } else {
        prevHash = '0'.repeat(64);
      }
      let segmentBad = null;
      for (const ev of segment) {
        const { hash, ...rest } = ev;
        const recomputed = sha256(ev.prevHash + '\n' + canonical(rest));
        if (recomputed !== hash || (prevHash !== null && ev.prevHash !== prevHash)) {
          segmentBad = { seq: ev.seq, recomputed, stored: hash };
          break;
        }
        prevHash = hash;
      }
      if (segmentBad) {
        mismatches.push({
          toSeq: a.toSeq, code: 'head-hash-mismatch',
          badSeq: segmentBad.seq,
          expected: a.headHash, actual: segmentBad.recomputed,
          stored: segmentBad.stored,
        });
      } else if (head.hash !== a.headHash) {
        mismatches.push({
          toSeq: a.toSeq, code: 'head-hash-mismatch',
          expected: a.headHash, actual: head.hash, stored: head.hash,
        });
      }
    }
    return {
      ok: chainVerify.ok && mismatches.length === 0,
      chainVerify,
      anchorsChecked: checked,
      anchorsSkipped: skipped,
      mismatches,
    };
  }

  /** 状态摘要（不回私钥/令牌）：登记 AI、待回执数、上次拉取/锚定、离线待补。 */
  status() {
    const reg = this._registry();
    const state = this._state();
    const anchor = this._anchorState();
    const { desktopPubPem } = this.ensureKeys();
    return {
      enabled: this.enabled,
      registeredAi: Object.keys(reg.ais).sort(),
      pendingRelay: Object.values(state.mappings).filter((m) => !m.receiptSent).length,
      lastPullAt: state.lastPullAt || null,
      lastAnchorSeq: anchor.lastAnchoredSeq,
      lastAnchorAt: anchor.lastAnchorAt,
      offlinePending: !!anchor.pendingAnchor,
      desktopPubPem,
    };
  }
}

module.exports = {
  AiOpsRelay,
  generateDesktopKeys,
  generateAiKeys,
  encryptPackage,
  signEnvelope,
  verifyEnvelope,
  decryptPackage,
  RELAY_ALG,
  ANCHOR_EVERY_EVENTS,
  ANCHOR_EVERY_MS,
};
