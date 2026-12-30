'use strict';
/* test/optimize-20261224.js — 桌面优化第一批回归：登录态/滚动意图/性能/QQ。
 * 纯逻辑 + 源码断言；不登录、不联网（fetch 打桩）、不碰真实 token 文件。
 * 单独跑：node test/optimize-20261224.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

// ---- 1 登录态：编解码前缀 + 旧格式兼容 ----
const sa = require('../lib/sessionAuth');
function fakeStorage(avail) {
  return {
    isEncryptionAvailable: () => avail,
    encryptString: (t) => Buffer.from('ENC\x00\x01' + t, 'latin1'),
    decryptString: (b) => {
      const s = b.toString('latin1');
      if (!s.startsWith('ENC\x00\x01')) throw new Error('bad cipher');
      return s.slice(5);
    },
  };
}
{
  const enc = sa.encodeToken('tok-abc', fakeStorage(true));
  ok(enc.startsWith('v1:enc:'), '可用时 encToken 带 v1:enc: 前缀');
  ok(sa.decodeToken(enc, fakeStorage(true)).token === 'tok-abc', 'v1:enc: 按前缀解回');
  ok(sa.decodeToken(enc, fakeStorage(false)).token === null, 'v1:enc: 不可用时不猜明文、解不开回 null');
  const plain = sa.encodeToken('tok-abc', fakeStorage(false));
  ok(plain.startsWith('v1:plain:'), '不可用时 encToken 带 v1:plain: 前缀');
  ok(sa.decodeToken(plain, fakeStorage(true)).token === 'tok-abc', 'v1:plain: 可用性翻转后仍按前缀解');
  ok(sa.decodeToken(plain, fakeStorage(true)).needsMigration === true, '明文格式在加密可用后标记迁移');
  // 旧无前缀：明文旧格式在加密可用时兼容读（先试解密失败再试明文）
  const legacyPlain = Buffer.from('tok-old', 'utf8').toString('base64');
  const d1 = sa.decodeToken(legacyPlain, fakeStorage(true));
  ok(d1.token === 'tok-old' && d1.needsMigration, '旧明文格式兼容读 + 迁移标记，不踢下线');
  // 旧无前缀：密文旧格式在加密不可用时不误读成垃圾 token
  const legacyEnc = fakeStorage(true).encryptString('tok-old').toString('base64');
  ok(sa.decodeToken(legacyEnc, fakeStorage(true)).token === 'tok-old', '旧密文格式兼容读');
  ok(sa.decodeToken(legacyEnc, fakeStorage(false)).token === null, '旧密文在不可用时回 null 不回垃圾');
  ok(sa.decodeToken('!!!not-base64!!!', fakeStorage(true)).token === null, '坏数据回 null');
  ok(sa.decodeToken(null, fakeStorage(true)).token === null, '空 encToken 回 null');
}

// ---- 1b 过期判定 / session:get 口径 ----
{
  const now = 1800000000000;
  const good = { username: 'u', encToken: sa.encodeToken('t', fakeStorage(true)), expiresAt: now + 1000 };
  ok(sa.evaluateSession(good, fakeStorage(true), now).authenticated === true, '未过期可解密 authenticated');
  const exp = sa.evaluateSession({ ...good, expiresAt: now - 1 }, fakeStorage(true), now);
  ok(exp.authenticated === false && exp.reason === 'expired', '本地 expiresAt 过期 reason=expired');
  const unread = sa.evaluateSession(good, fakeStorage(false), now);
  ok(unread.authenticated === false && unread.reason === 'token-unreadable', '解密失败 reason=token-unreadable');
  ok(sa.evaluateSession(null, fakeStorage(true), now).reason === 'no-session', '无会话 reason=no-session');
}

// ---- 1c 失效错误判定：403 login_required 清、普通 403 不清 ----
{
  ok(sa.isSessionExpiredError({ status: 401 }) === true, '401 算会话失效');
  ok(sa.isSessionExpiredError({ status: 403, code: 'login_required' }) === true, '403+login_required 算会话失效');
  ok(sa.isSessionExpiredError({ status: 403, code: 'forbidden' }) === false, '普通 403 不算');
  ok(sa.isSessionExpiredError({ status: 403 }) === false, '无 code 的 403 不算');
  ok(sa.isSessionExpiredError({ status: 500, code: 'login_required' }) === false, '500 不算');
  ok(sa.isSessionExpiredError(null) === false, 'null 不算');
}

// ---- 1d forumClient 保留服务端 code（fetch 打桩）----
(async () => {
  const { ForumClient } = require('../lib/forumClient');
  const origFetch = global.fetch;
  try {
    global.fetch = async () => ({
      ok: false, status: 403,
      text: async () => JSON.stringify({ error: 'login required', code: 'login_required' }),
    });
    const c = new ForumClient('https://example.invalid');
    await c.getGroups('tok').then(
      () => ok(false, '403 应抛错'),
      (e) => ok(e.status === 403 && e.code === 'login_required', 'forumClient 保留服务端 code=login_required'),
    );
    global.fetch = async () => ({
      ok: false, status: 403,
      text: async () => JSON.stringify({ error: 'login_required' }),
    });
    await c.getGroups('tok').then(
      () => ok(false, '403 应抛错'),
      (e) => ok(e.code === 'login_required', 'error 为机器码时也作 code'),
    );
  } finally { global.fetch = origFetch; }

  // ---- 1e store 0600 ----
  if (process.platform !== 'win32') {
    const { Store } = require('../lib/store');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-store-'));
    const file = path.join(dir, 'state.json');
    const st = new Store(file);
    st.update((s) => { s.session = { username: 'u', encToken: 'v1:plain:dA==', expiresAt: 1 }; });
    ok((fs.statSync(file).mode & 0o777) === 0o600, 'state.json 落盘 0600');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- 2 滚动意图纯逻辑 ----
  const sl = require('../renderer/scrollLogic');
  const geomFar = { scrollHeight: 5000, scrollTop: 1000, clientHeight: 600 };
  const geomNear = { scrollHeight: 5000, scrollTop: 4350, clientHeight: 600 };
  ok(sl.nextIntent(true, { kind: 'scroll', geom: geomFar }) === true, '普通 scroll 几何远离不清贴底意图（撑高误清修复）');
  ok(sl.nextIntent(false, { kind: 'scroll', geom: geomNear }) === true, '滚回距底 120 内恢复意图');
  ok(sl.nextIntent(false, { kind: 'scroll', geom: geomFar }) === false, '翻历史中普通 scroll 不恢复');
  ok(sl.isExplicitScrollUp({ type: 'wheel', deltaY: -10 }) === true, 'wheel 上滚是明确上滚');
  ok(sl.isExplicitScrollUp({ type: 'wheel', deltaY: 10 }) === false, 'wheel 下滚不是');
  ok(sl.isExplicitScrollUp({ type: 'key', key: 'PageUp' }) === true, 'PageUp 是明确上滚');
  ok(sl.isExplicitScrollUp({ type: 'key', key: 'PageDown' }) === false, 'PageDown 不是');
  ok(sl.isExplicitScrollUp({ type: 'touch', dy: 30 }) === true, '触摸下滑看历史是明确上滚');
  ok(sl.isExplicitScrollUp({ type: 'scrollbar', fromTop: 900, toTop: 300 }) === true, '拖滚动条上移是明确上滚');
  ok(sl.nextIntent(true, { kind: 'explicit-up' }) === false, '明确上滚退出 bottom');
  ok(sl.shouldStickOnAppend(true, geomFar, false) === true, 'bottom 意图 append 贴底（几何被撑高也贴）');
  ok(sl.shouldStickOnAppend(false, geomFar, false) === false, '翻历史 append 不贴底只累计 pending');
  ok(sl.shouldStickOnAppend(true, geomNear, true) === false, '占位时 append 不贴底');
  const cap = sl.captureGen({ kind: 'group', id: 'g1' }, 3);
  ok(sl.genMatches(cap, { kind: 'group', id: 'g1' }, 3) === true, '代次一致不丢弃');
  ok(sl.genMatches(cap, { kind: 'group', id: 'g2' }, 3) === false, '切群后旧请求代次不一致丢弃');
  ok(sl.genMatches(cap, { kind: 'group', id: 'g1' }, 4) === false, '重开同群旧代次丢弃');

  // ---- 3 annotate 排序缓存等价 ----
  const ann = require('../renderer/annotate');
  const names = ['coldhao', 'Kelly', 'monitor', 'a', 'ab'];
  const sorted = names.slice().sort((x, y) => y.length - x.length);
  for (const body of ['@Kelly 看一下', 'hi @coldhao @monitor', 'mail x@Kelly.com', '@ab @a 好', '@Kellyx 不算']) {
    const a1 = ann.parseMentions(body, names);
    const a2 = ann.parseMentions(body, names, sorted);
    ok(JSON.stringify(a1) === JSON.stringify(a2), 'parseMentions 预排序路径等价: ' + body);
  }

  // ---- 源码断言：mention 不跳 / lazy / ctx / 右栏头像 / CSS ----
  const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  ok(!renderer.includes("querySelector('.msg[data-hl=\"strong\"]')"), 'openConv 不再自动跳首条 strong');
  ok(renderer.includes('loading="lazy" decoding="async"'), '附件图 lazy+async');
  ok(renderer.includes('function buildMessageCtx()'), 'messageHtml 上下文只算一次');
  ok(renderer.includes('class="avatar-btn" data-profile="${esc(a.name)}"'), '右资料栏头像可点开资料卡');
  ok(css.includes('@media (max-width: 960px)'), '列表 240 断点提至 960');
  ok(/#topbar #langToggle\s*\{[^}]*padding-inline:\s*0;[^}]*white-space:\s*nowrap;/.test(css), '语言按钮留足单行宽度');
  ok(main.includes('isSessionExpiredError'), 'guardApi 用统一失效判定（含 403 login_required）');
  ok(main.includes("reason !== 'token-unreadable'"), '解密失败保留密文不删');
  ok(main.includes('armSessionExpiryTimer'), '本地到期定时器收口');

  console.log(`optimize-20261224: ${passed} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
