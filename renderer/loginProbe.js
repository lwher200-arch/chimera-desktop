'use strict';
/* loginProbe.js — 登录态探针（v0.3.70，用户批准的诊断版）。
 * 背景：Pixel 5 同源版与 Kelly 桌面端疑登录态不保留，服务端已证
 * 该时段手机请求没到服务端，嫌疑在客户端本地存储/会话判定。
 * 本探针只读诊断：启动时在 validate（session:get）之前先读三键
 * 存在与长度（绝不报值），再写哨兵键并读回验证，validate 之后
 * 再读一次；结果显示在登录页与设置-账号与安全，截图回传即可。
 * 不上传、不联网上报、不改登录逻辑。
 * 判读：启动前哨兵不在（且非探针首启）= 存储没落盘/被清；
 * 哨兵在但 forum_session 不在且 session:get 无会话 = 应用本地
 * 清理/会话存储不在；三键都在却落登录页 = 本地过期/validate 路径。
 * 注：桌面/手机同源版的会话本体不在 localStorage（桌面主进程
 * safeStorage、手机原生 Keystore），forum_session/forum_user 是
 * 网页端键，同报是为了与网页口径对齐；session:get 一行才是
 * 本客户端会话是否还在的直接证据。 */
(function (root) {
  var SENTINEL_KEY = 'forum_probe_sentinel';
  var SENTINEL_VALUE = 'chimera-login-probe-v1';
  var KEYS = [
    ['sentinel', SENTINEL_KEY],
    ['forum_session', 'forum_session'],
    ['forum_user', 'forum_user'],
  ];

  function readKey(storage, key) {
    try {
      if (!storage) return { present: false, len: 0, error: 'no-storage' };
      var v = storage.getItem(key);
      return { present: v != null, len: v == null ? 0 : String(v).length };
    } catch (e) {
      return { present: false, len: 0, error: String((e && e.name) || 'error') };
    }
  }

  function snapshot(storage) {
    var out = {};
    KEYS.forEach(function (pair) { out[pair[0]] = readKey(storage, pair[1]); });
    return out;
  }

  /* validate 之前调用：先读启动前状态（哨兵是上一次启动写的，
   * 在 = 存储跨进程活下来了），再写哨兵并读回验证本次能落盘。 */
  function begin(storage) {
    var before = snapshot(storage);
    var writeOk = false;
    var writeError = null;
    try {
      if (!storage) throw new Error('no-storage');
      storage.setItem(SENTINEL_KEY, SENTINEL_VALUE);
      writeOk = storage.getItem(SENTINEL_KEY) === SENTINEL_VALUE;
    } catch (e) {
      writeError = String((e && e.name) || 'error');
    }
    return { before: before, writeOk: writeOk, writeError: writeError, afterWrite: snapshot(storage) };
  }

  function describeSession(sess) {
    if (!sess) return { present: false };
    return {
      present: true,
      authenticated: sess.authenticated !== false,
      reason: sess.reason || null,
      usernameLen: sess.username ? String(sess.username).length : 0,
      hasExpiry: !!sess.expiresAt,
    };
  }

  /* validate 之后调用：再读三键，与 session:get 结果并排。 */
  function finish(storage, probe, sess) {
    var p = probe || begin(storage);
    return {
      before: p.before,
      writeOk: p.writeOk,
      writeError: p.writeError,
      afterWrite: p.afterWrite,
      afterValidate: snapshot(storage),
      session: describeSession(sess),
    };
  }

  function fmtKey(k) {
    if (!k) return '未读';
    return (k.present ? '有/len' + k.len : '无') + (k.error ? '(' + k.error + ')' : '');
  }
  function fmtSnap(s) {
    return '哨兵=' + fmtKey(s.sentinel)
      + ' forum_session=' + fmtKey(s.forum_session)
      + ' forum_user=' + fmtKey(s.forum_user);
  }

  function verdict(r) {
    var b = r.before;
    var s = r.session;
    if (!r.writeOk) return '哨兵写入/读回失败：本次存储写不进或读不回（存储层问题）';
    if (!b.sentinel.present) return '启动前哨兵不在：探针首启属正常；非首启 = 存储没落盘/被清。请杀进程重开再看这一行';
    if (s.present && s.authenticated) return '哨兵跨启动在、session:get 有会话：本地存储与会话判定本轮正常';
    if (b.forum_session.present && s.present && !s.authenticated) return '三键在但会话判失效：本地过期/validate 路径（reason 见上）';
    if (!s.present) return '哨兵跨启动在但 session:get 无会话：应用本地清理或会话存储（Keystore/safeStorage）不在';
    return '见上原始行，按三分支分链';
  }

  function format(r) {
    if (!r) return '登录态探针：未运行';
    var s = r.session;
    var sessLine = !s.present
      ? 'session:get=无会话'
      : 'session:get=有会话 authenticated=' + (s.authenticated ? 'true' : 'false')
        + (s.reason ? ' reason=' + s.reason : '')
        + ' usernameLen=' + s.usernameLen + ' hasExpiry=' + (s.hasExpiry ? 'true' : 'false');
    return [
      '登录态探针（只报存在/长度，不报值）',
      'validate前: ' + fmtSnap(r.before),
      '哨兵写入读回: ' + (r.writeOk ? 'ok' : '失败' + (r.writeError ? '(' + r.writeError + ')' : '')),
      'validate后: ' + fmtSnap(r.afterValidate),
      sessLine,
      '判读: ' + verdict(r),
    ].join('\n');
  }

  var api = {
    SENTINEL_KEY: SENTINEL_KEY,
    begin: begin,
    finish: finish,
    format: format,
    describeSession: describeSession,
    _readKey: readKey,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.ChimeraLoginProbe = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
