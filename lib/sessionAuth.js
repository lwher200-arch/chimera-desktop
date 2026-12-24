'use strict';
/**
 * lib/sessionAuth.js — 会话 token 编解码与过期判定纯逻辑（主进程用，可单测）。
 * encToken 格式：v1:enc:<base64 safeStorage 密文> / v1:plain:<base64 明文>，
 * 按前缀解，不再按当前 safeStorage 可用性猜。旧无前缀格式兼容读：先按
 * 当前可用性试、失败再试另一路；成功且为旧格式时 needsMigration=true，
 * 调用方下次落盘迁移新格式，绝不把现有用户踢下线。
 * storage 注入：{ isEncryptionAvailable(), encryptString(s)->Buffer,
 * decryptString(Buffer)->string }（Electron safeStorage 同形）。
 */
const ENC_PREFIX = 'v1:enc:';
const PLAIN_PREFIX = 'v1:plain:';

function isPlausibleToken(t) {
  return typeof t === 'string' && t.length > 0 && t.length <= 4096
    && !/[\u0000-\u001f\u007f\ufffd]/.test(t);
}

function encodeToken(token, storage) {
  if (storage && storage.isEncryptionAvailable()) {
    return ENC_PREFIX + storage.encryptString(token).toString('base64');
  }
  return PLAIN_PREFIX + Buffer.from(token, 'utf8').toString('base64');
}

function tryDecrypt(b64, storage) {
  if (!storage || !storage.isEncryptionAvailable()) return null;
  try {
    const t = storage.decryptString(Buffer.from(b64, 'base64'));
    return isPlausibleToken(t) ? t : null;
  } catch { return null; }
}

function tryPlain(b64) {
  try {
    const buf = Buffer.from(b64, 'base64');
    // base64 往返校验：密文当明文解出的二进制垃圾在此被挡下。
    if (!buf.length || buf.toString('base64').replace(/=+$/, '') !== String(b64).replace(/=+$/, '')) return null;
    const t = buf.toString('utf8');
    return isPlausibleToken(t) ? t : null;
  } catch { return null; }
}

/** -> { token|null, format:'enc'|'plain'|'legacy-enc'|'legacy-plain'|null, needsMigration } */
function decodeToken(enc, storage) {
  const fail = { token: null, format: null, needsMigration: false };
  if (!enc || typeof enc !== 'string') return fail;
  if (enc.startsWith(ENC_PREFIX)) {
    const t = storage ? tryDecrypt(enc.slice(ENC_PREFIX.length), storage) : null;
    return t ? { token: t, format: 'enc', needsMigration: false } : fail;
  }
  if (enc.startsWith(PLAIN_PREFIX)) {
    const t = tryPlain(enc.slice(PLAIN_PREFIX.length));
    // 明文格式在 safeStorage 变可用后应迁移为加密格式。
    return t ? { token: t, format: 'plain', needsMigration: !!(storage && storage.isEncryptionAvailable()) } : fail;
  }
  // 旧无前缀：先按当前可用性、失败再试另一路（可用性翻转不丢会话）。
  const avail = !!(storage && storage.isEncryptionAvailable());
  const order = avail ? ['enc', 'plain'] : ['plain', 'enc'];
  for (const kind of order) {
    const t = kind === 'enc' ? (storage && tryDecrypt(enc, storage)) : tryPlain(enc);
    if (t) return { token: t, format: 'legacy-' + kind, needsMigration: true };
  }
  return fail;
}

/**
 * session:get 判定。-> { authenticated, username, expiresAt, reason, token, needsMigration }
 * reason: null | 'no-session' | 'expired' | 'token-unreadable'。
 * token 只供主进程内部用，绝不回渲染进程。解密失败不删密文（调用方保留）。
 */
function evaluateSession(session, storage, now = Date.now()) {
  if (!session || !session.encToken) {
    return { authenticated: false, username: session ? session.username || null : null, expiresAt: session ? session.expiresAt || null : null, reason: 'no-session', token: null, needsMigration: false };
  }
  const base = { username: session.username || null, expiresAt: session.expiresAt || null };
  if (session.expiresAt && now > session.expiresAt) {
    return { ...base, authenticated: false, reason: 'expired', token: null, needsMigration: false };
  }
  const dec = decodeToken(session.encToken, storage);
  if (!dec.token) {
    return { ...base, authenticated: false, reason: 'token-unreadable', token: null, needsMigration: false };
  }
  return { ...base, authenticated: true, reason: null, token: dec.token, needsMigration: dec.needsMigration };
}

/** 服务端会话失效判定：401，或 403 且 code=login_required。普通 403 不算。 */
function isSessionExpiredError(err) {
  if (!err) return false;
  if (err.status === 401) return true;
  return err.status === 403 && err.code === 'login_required';
}

module.exports = { ENC_PREFIX, PLAIN_PREFIX, encodeToken, decodeToken, evaluateSession, isSessionExpiredError, isPlausibleToken };
