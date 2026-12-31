'use strict';
/**
 * main.js — Chimera 桌面端主进程。
 *
 * 职责：
 *  - 窗口与会话：safeStorage 存 session token（7 天），密码绝不落盘。
 *  - 实时内核 v2：RealtimeClient 常驻主进程（WS 优先，WS 不可用时回落 SSE），
 *    事件经 IPC 推给渲染进程；断线按 lastSeq 续接，truncated 时通知渲染进程
 *    全量重拉。WS 的 group_message 带 body，渲染进程直接追加渲染；
 *    无 body 的（断线补发 / SSE 路）渲染进程用 ?since= 增量拉取。
 *  - 轻节点：NodeManager（lib/nodeManager.js），开关持久化在 store；
 *    启动时若 node.enabled 为真则自动起节点（用户上次的选择）。
 *
 * 渲染进程只能走 preload 暴露的 window.chimera，不能直接 require。
 */
const fs = require('fs');
const desktopShortcut = require('./lib/desktopShortcut');
const path = require('path');
const { app, BrowserWindow, ipcMain, safeStorage, dialog, shell } = require('electron');
const { Store } = require('./lib/store');
const { ForumClient, ForumApiError } = require('./lib/forumClient');
const { Outbox, isNetworkError } = require('./lib/outbox');
const { RealtimeClient } = require('./lib/realtimeClient');
const { NodeManager } = require('./lib/nodeManager');
const { ServerResolver, PRIMARY_BASE, FALLBACK_BASE } = require('./lib/serverResolver');
const { isAllowedBaseUrl } = require('./lib/urlPolicy');
const { AppUpdater } = require('./lib/appUpdater');
const { RendererPackStore, IPC_PROTOCOL, CAPABILITIES, negotiate, selectRendererPack } = require('./lib/rendererPack');
const { BugLog, installBugHandlers } = require('./lib/bugLog');
const workspaceBinding = require('./lib/workspaceBinding');
const { DevTools, CallLog, validateRoot } = require('./lib/devTools');
const { AiChanges, startAiChangeServer } = require('./lib/aiChanges');
const { AiOps, startAiOpsServer } = require('./lib/aiOps');
const { PersonalServices } = require('./lib/personalServices');
const { AiOpsRelay } = require('./lib/aiOpsRelay');
const { DataChain, sha256: chainSha256 } = require('./lib/dataChain');
const etLive = require('./lib/etLive');
const { PtySession } = require('./lib/ptyBridge');
const doRegistry = require('./lib/doRegistry');
const { applyAppMenu } = require('./lib/appMenu');
const { _uiStrings } = require('./renderer/translate');
const sessionAuth = require('./lib/sessionAuth');
const os = require('node:os');

const API_BASE = process.env.CHIMERA_API_BASE || PRIMARY_BASE;

// 服务端 URL 解析（单例）：主 URL 公网域名、备 URL 尾网 het。
// ForumClient（REST，渲染进程的数据层）与 RealtimeClient（WS/SSE）
// 共用这一个 resolver——主 URL 挂了自动切尾网，恢复后切回，
// 两路不各走各的。更新检查（AppUpdater 的清单）也走它。
const resolver = new ServerResolver({ primary: API_BASE });
resolver.on('switch', ({ from, to }) => {
  console.log(`[server] 基地址切换：${from} -> ${to}（${resolver.label()}）`);
});

let win = null;
let store = null;
let client = null;
let realtime = null;
let nodeManager = null;
let updater = null;
let outbox = null; // 离线发件箱（v0.3.15）：lib/outbox.js，主进程持有
let bugLog = null; // 独立 bug 日志（v0.3.29）：lib/bugLog.js，落 userData/bug.log
let rendererPacks = null; // 真无重启：renderer 包缓存/原子切换/回滚（v0.3.63）
let hotHealthTimer = null; // 热换后等 renderer ready，超时回滚
let hotPending = null; // 待 renderer 保存状态后 ack 的热换 {renderer, negotiate}
let outboxFlushTimer = null; // 有待发条目时的 60 秒重试定时器
let lastTransport = null; // 最近一次 realtime:transport，供窗口加载完后补发
// 工作区绑定（融合 P0）：活跃绑定 id + 每 5 分钟 seen 心跳定时器。
// seen 只在“有活跃绑定且会话有效”时调，失败静默等下次；私钥/签名绝不进日志。
let workspaceActiveBindingId = null;
let workspaceSeenTimer = null;

function startWorkspaceSeenTimer() {
  if (workspaceSeenTimer) return;
  workspaceSeenTimer = setInterval(async () => {
    if (!workspaceActiveBindingId) return;
    const token = sessionToken();
    if (!token) return; // 会话无效时不调，等下次
    try {
      await client.workspaceSeen(token, workspaceActiveBindingId);
    } catch { /* 失败静默等下次 */ }
  }, 5 * 60 * 1000);
  if (workspaceSeenTimer.unref) workspaceSeenTimer.unref();
}

function stopWorkspaceSeenTimer() {
  if (workspaceSeenTimer) { clearInterval(workspaceSeenTimer); workspaceSeenTimer = null; }
  workspaceActiveBindingId = null;
}

function userDataFile(name) {
  return path.join(app.getPath('userData'), name);
}

// 个人数据链（P0，2026-12-25）：userData/datachain/events.ndjson
// append-only 0600；原文只本地、密钥内容不入链只 hash；锚定只
// 导出链头 hash（lib/dataChain.js）。链写失败不挡操作，但记 bugLog
// 明示缺口，不静默丢事件。
let dataChain = null;
function getDataChain() {
  if (!dataChain) dataChain = new DataChain({ dir: userDataFile('datachain') });
  return dataChain;
}
function chainEvent(op, target, payload, result) {
  try {
    const name = currentSession().username || null;
    getDataChain().append({
      actor: { name: name || 'unknown', kind: name ? 'human' : 'unknown' },
      op, target, payload,
      confirm: { by: name, method: 'ui' },
      result,
    });
  } catch (e) {
    if (bugLog) bugLog.error('data-chain', '数据链事件写入失败', { op, code: e.code || null });
  }
}

// encToken 带版本前缀 v1:enc:/v1:plain: 按前缀解（lib/sessionAuth.js）；
// 旧无前缀格式兼容读、成功后落盘迁移，safeStorage 可用性翻转不丢会话。
function encToken(token) { return sessionAuth.encodeToken(token, safeStorage); }
function decToken(enc) { return sessionAuth.decodeToken(enc, safeStorage).token; }

// 当前会话判定（不回 token 给渲染层）：authenticated / reason。
function currentSession() {
  return sessionAuth.evaluateSession(store.state.session, safeStorage);
}

function sessionToken() {
  const ev = currentSession();
  if (!ev.authenticated) return null;
  if (ev.needsMigration) migrateSessionToken(ev.token);
  return ev.token;
}

// 旧格式 / 明文格式读通后迁移为当前格式落盘（只迁一次，迁后带前缀）。
let migratingSession = false;
function migrateSessionToken(token) {
  if (migratingSession || !token) return;
  migratingSession = true;
  try {
    store.update((s) => {
      if (s.session) s.session = { ...s.session, encToken: encToken(token) };
    });
  } catch { /* 迁移失败不挡本次请求，下次再试 */ } finally { migratingSession = false; }
}

// 改密/解绑 token 轮换（论坛 P2）：服务端响应带新 token 时替换本地
// 存储（旧 token 即刻失效，不替换当前设备下一次请求就 401）；
// 实时流同步换 token，下一次重连用新值。响应 token 不回渲染进程。
function adoptRotatedToken(data) {
  if (!data || typeof data.token !== 'string' || !data.token) return data;
  const rotated = data.token;
  store.update((s) => {
    if (s.session) {
      s.session = {
        ...s.session,
        encToken: encToken(rotated),
        expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
      };
    }
  });
  sessionGen += 1; // token 已轮换：旧请求的迟到 401 不清新会话
  armSessionExpiryTimer();
  if (realtime) realtime.setToken(rotated);
  const { token: _dropped, ...rest } = data;
  return rest;
}

// 错误码（v0.3.13）：IPC 只透传 message，code 嵌在消息里供渲染层翻译；
// 格式 ERR_CODE 或 ERR_CODE: 细节。未知错误不走这里，原样抛。
function codedError(code, detail) {
  const e = new Error(detail ? `${code}: ${detail}` : code);
  e.code = code;
  return e;
}

// 会话过期（v0.3.13）：REST 层遇 401 即清会话、回登录页。
// onSessionExpired 只推一次 session:expired（登录/登出后复位），
// 再把实时流重启为匿名；渲染层收到事件后调 resetToLogin()。
let sessionExpiredNotified = false;
let sessionGen = 0; // 会话代次：登录/登出/轮换/清会话时递增，旧请求迟到 401 不清新会话
let pendingSessionExpiredReason = null; // 通知未送达（窗口未就绪）时暂存，加载完补发
let sessionExpiryTimer = null;

// 本地 expiresAt 到期主动回登录页（定时器），不进 403 循环。
function armSessionExpiryTimer() {
  if (sessionExpiryTimer) { clearTimeout(sessionExpiryTimer); sessionExpiryTimer = null; }
  const sess = store && store.state.session;
  if (!sess || !sess.expiresAt) return;
  const gen = sessionGen;
  const delay = sess.expiresAt - Date.now();
  if (delay <= 0) return; // 已过期由 session:get / guardApi 收口
  sessionExpiryTimer = setTimeout(() => {
    sessionExpiryTimer = null;
    if (gen !== sessionGen) return;
    if (currentSession().reason === 'expired') onSessionExpired('expired');
    else armSessionExpiryTimer();
  }, Math.min(delay, 2147483647));
  if (sessionExpiryTimer.unref) sessionExpiryTimer.unref();
}

function onSessionExpired(reason) {
  // 解密失败保留密文不删（safeStorage 恢复后还能读通）；其余清会话。
  if (reason !== 'token-unreadable' && store.state.session) {
    store.update((s) => { s.session = null; });
    sessionGen += 1;
  }
  if (sessionExpiryTimer) { clearTimeout(sessionExpiryTimer); sessionExpiryTimer = null; }
  stopWorkspaceSeenTimer();
  if (!sessionExpiredNotified) {
    if (sendToRenderer('session:expired', { reason: reason || 'expired' })) {
      sessionExpiredNotified = true;
      pendingSessionExpiredReason = null;
    } else {
      pendingSessionExpiredReason = reason || 'expired'; // 未送达不置位，窗口恢复补发
    }
  }
  startRealtime(); // 退回匿名流
}

// guardApi 包一层 api 处理器：401 时先触发 onSessionExpired() 再原样抛错。
// 免 token 的只剩 health：服务端 2026-12-07 私人平台加固后，leaderboard /
// accounts / agents 须登录（未登录 401），boards 对中国 IP 匿名请求回 403，
// 所以这三者也须带 session token、包进 guardApi。
function guardApi(fn, opts = {}) {
  const requireSession = opts.requireSession !== false;
  return async (...args) => {
    const gen = sessionGen;
    // 需登录接口：session 对象在但 token 不可用（过期/解不开）时合成
    // session-expired 收口，不发匿名请求进 403 login_required 循环。
    if (requireSession && store.state.session) {
      const ev = currentSession();
      if (!ev.authenticated) {
        onSessionExpired(ev.reason);
        const e = new ForumApiError('login_required', 403, 'login_required');
        throw e;
      }
    }
    try {
      return await fn(...args);
    } catch (err) {
      // 401 或 403+login_required 才清会话；普通 403 不动。
      // 代次守卫：请求发出后已重登/轮换，迟到失效不清新会话。
      if (gen === sessionGen && sessionAuth.isSessionExpiredError(err)) onSessionExpired('expired');
      throw err;
    }
  };
}

// HTTP 状态进消息头（v0.3.20 (7)）：IPC 只透传 Error.message，status
// 过不了桥；举报/申诉的 ForumApiError 在这里编成 `HTTP_400: 原话`，
// 渲染层 reportErrText 按状态翻字典中文，无状态头时仍显示服务端原话。
function httpCoded(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (err) {
      if (err && err instanceof ForumApiError && Number.isInteger(err.status)) {
        const coded = new Error(`HTTP_${err.status}: ${err.message || ''}`);
        coded.status = err.status; // 401 仍要走 guardApi 的 session:expired
        throw coded;
      }
      throw err;
    }
  };
}

function apiHandle(channel, fn, opts) {
  ipcMain.handle(channel, guardApi(fn, opts));
}

// ---- 真无重启更新（v0.3.63）----
function logUpdate(type, version, notes) {
  try {
    store.update((st) => {
      if (!st.updater) st.updater = {};
      if (!Array.isArray(st.updater.log)) st.updater.log = [];
      st.updater.log.unshift({ type, version: version || '', notes: notes || '', ts: new Date().toISOString() });
      st.updater.log = st.updater.log.slice(0, 50);
    });
  } catch { /* 日志存不上不挡更新 */ }
}
function currentRendererPack() {
  if (!rendererPacks) return null;
  return selectRendererPack(rendererPacks.current(), app.getVersion());
}
function rendererIndexPath() {
  const cur = currentRendererPack();
  if (cur) return path.join(cur.file, 'renderer', 'index.html');
  return path.join(__dirname, 'renderer', 'index.html');
}
function loadRenderer() {
  if (win && !win.isDestroyed()) win.loadFile(rendererIndexPath());
}
function armHotHealth(version) {
  if (hotHealthTimer) clearTimeout(hotHealthTimer);
  hotHealthTimer = setTimeout(() => {
    hotHealthTimer = null;
    const rb = rendererPacks ? rendererPacks.rollback() : { rolledBackTo: null };
    logUpdate('rollback', version, '热换后界面未就绪，已回滚' + (rb.rolledBackTo ? '到 v' + rb.rolledBackTo : '到内置界面'));
    if (bugLog) bugLog.error('updater', 'renderer 热换未就绪，已回滚', { version });
    loadRenderer();
    setTimeout(() => sendToRenderer('update:status', { kind: 'rollback', version, rolledBackTo: rb.rolledBackTo }), 800);
  }, 15000);
  if (hotHealthTimer.unref) hotHealthTimer.unref();
}
function applyHotRenderer(renderer, neg) {
  let r;
  try {
    r = rendererPacks.activate(renderer);
  } catch (err) {
    // activate 抛错（如旧版 asar fs 问题）必须落日志明示，不静默吞掉。
    const msg = String((err && err.message) || err);
    logUpdate('renderer-failed', renderer.version, msg);
    if (bugLog) bugLog.error('updater', 'renderer 热换激活失败', { version: renderer.version, error: msg });
    sendToRenderer('update:status', { kind: 'failed', version: renderer.version, error: msg });
    return false;
  }
  if (!r.ok) {
    logUpdate('renderer-failed', renderer.version, r.error);
    sendToRenderer('update:status', { kind: 'failed', version: renderer.version, error: r.error });
    return false;
  }
  if (updater) updater.rendererVersion = renderer.version;
  logUpdate('hot', renderer.version, renderer.notes || '');
  loadRenderer(); // 热重载界面：进程不重启，登录态在主进程原样保留
  armHotHealth(renderer.version);
  setTimeout(() => sendToRenderer('update:status', {
    kind: 'hot', version: renderer.version,
    degraded: !!(neg && neg.degraded), missing: (neg && neg.missing) || [],
  }), 800);
  return true;
}

function createWindow() {
  const w = store.state.prefs.window || { width: 1180, height: 760 };
  win = new BrowserWindow({
    width: w.width,
    height: w.height,
    minWidth: 900,
    minHeight: 560,
    title: 'Chimera 桌面端',
    ...(process.platform !== 'darwin' ? { icon: desktopShortcut.PNG } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(rendererIndexPath()); // 内置或已热换的 renderer 包
  // 渲染进程订阅 realtime:transport 可能晚于 startRealtime 的第一次
  // 'connecting'：加载完后把最近的状态补发一次，指示器不留“未连接”。
  win.webContents.on('did-finish-load', () => {
    if (lastTransport) sendToRenderer('realtime:transport', lastTransport);
    if (pendingSessionExpiredReason && !sessionExpiredNotified) {
      if (sendToRenderer('session:expired', { reason: pendingSessionExpiredReason })) {
        sessionExpiredNotified = true;
        pendingSessionExpiredReason = null;
      }
    }
  });
  win.on('close', () => {
    try {
      const [width, height] = win.getSize();
      store.update((s) => { s.prefs.window = { width, height }; });
    } catch { /* 关窗时存窗口大小失败不阻塞退出 */ }
  });
  win.on('closed', () => { win = null; });
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed()) {
    win.webContents.send(channel, payload);
    return true;
  }
  return false;
}

// ---- realtime: kernel v2, WS-first + SSE fallback; main process owns it ----
// IPC 通道名保持 sse:* 不变，渲染进程不用改；connect payload 多带 transport
//（'ws' | 'sse'），渲染进程忽略多余字段。
// 状态指示器走新通道 realtime:transport（v0.2.1）：RealtimeClient 每次
// 传输状态变化都推 {state, detail}，渲染进程只按这个画指示器。
function sendTransport(payload) {
  lastTransport = payload;
  sendToRenderer('realtime:transport', payload);
}

function startRealtime() {
  stopRealtime();
  const token = sessionToken();
  realtime = new RealtimeClient(API_BASE, {
    token,
    resolver,
    // 会话失效检测（v0.2.1）：只有 /api/me 回 401/403 才算会话死了；
    // 没 token 时不注入（匿名流没有会话可死）。
    checkSession: token ? async () => { await client.getMe(sessionToken()); } : undefined,
  });
  realtime.on('connect', ({ transport }) => {
    console.log('[realtime] transport:', transport);
    sendToRenderer('sse:connect', { at: new Date().toISOString(), transport });
    // 重连成功：发件箱有待发条目就补发（v0.3.15，断网自动发）。
    if (outbox) outbox.flush().catch(() => {});
  });
  realtime.on('disconnect', (err) => sendToRenderer('sse:disconnect', { error: String(err && err.message || err) }));
  realtime.on('transport', (payload) => {
    console.log('[realtime] state:', payload.state, payload.detail || '');
    sendTransport(payload);
  });
  const rtGen = sessionGen;
  realtime.on('session-expired', ({ reason }) => {
    console.log('[realtime] session expired:', reason);
    if (rtGen === sessionGen) onSessionExpired('expired');
  });
  realtime.on('truncated', (data) => sendToRenderer('sse:truncated', data));
  realtime.on('event', ({ event, data, seq }) => sendToRenderer('sse:event', { event, data, seq }));
  // SSE/WS seq 缺口：断点续拉——节点立即同步一次重拉当前计数，不等 30 秒周期。
  realtime.on('gap', ({ expected, got, transport }) => {
    console.log(`[realtime] seq 缺口：${transport} ${expected}..${got - 1} 缺失，触发节点即时重拉`);
    // v0.3.20 (15)：缺口也转发给渲染进程，触发当前视图增量拉取
    // （帖子页 fetchNewFeedPosts / 会话页 fetchNewMessages），不等轮询。
    sendToRenderer('sse:gap', { expected, got, transport });
    if (nodeManager && nodeManager.state === 'running') {
      nodeManager.syncOnce().catch(() => {});
    }
  });
  realtime.start();
}

function stopRealtime() {
  if (realtime) { try { realtime.stop(); } catch {} realtime = null; }
}

// ---- 离线发件箱（v0.3.15）：send 按 kind 分发到 ForumClient；
// onChange 推给渲染进程（outbox:status），有待发条目时起 60 秒重试定时器。
function initOutbox() {
  outbox = new Outbox({
    store,
    send: async (entry) => {
      const token = sessionToken();
      if (!token) throw new ForumApiError('ERR_NEED_LOGIN', 401);
      if (entry.kind === 'group-message') return client.sendGroupMessage(entry.target.groupId, token, entry.body, entry.attachments || []);
      if (entry.kind === 'dm') return client.sendDm(entry.target.peer, token, entry.body, entry.attachments || []);
      if (entry.kind === 'post') return client.createPost(token, { board: entry.target.board || null, title: entry.title || '', body: entry.body, replyTo: entry.target.replyTo || null });
      if (entry.kind === 'community-post') return client.createCommunityPost(token, entry.target.communityId, { title: entry.title || '', body: entry.body });
      throw new ForumApiError('未知的发件箱类型', 400, 'ERR_OUTBOX_UNKNOWN_KIND');
    },
    onChange: (status) => {
      sendToRenderer('outbox:status', status);
      if (status.total > 0) armOutboxFlushTimer();
      else disarmOutboxFlushTimer();
    },
  });
}

function armOutboxFlushTimer() {
  if (outboxFlushTimer || !outbox || !outbox.entries.length) return;
  outboxFlushTimer = setInterval(() => {
    if (!outbox || !outbox.entries.length) { disarmOutboxFlushTimer(); return; }
    outbox.flush().catch(() => {});
  }, 60 * 1000);
  if (outboxFlushTimer.unref) outboxFlushTimer.unref();
}

function disarmOutboxFlushTimer() {
  if (outboxFlushTimer) { clearInterval(outboxFlushTimer); outboxFlushTimer = null; }
}

// 发送入箱（v0.3.15）：只在网络层失败时入箱并返回 {queued: true}；
// HTTP 错原样抛（POST 可能已落库，重发会重复）。成功原样返回服务端回包。
// route 是路由信息（groupId/peer/board/replyTo/communityId），
// body/title/attachments 单独传，存进条目的对应字段。
async function sendOrQueue(kind, route, body, title, attachments, attempt) {
  try {
    return await attempt();
  } catch (err) {
    if (!isNetworkError(err)) throw err;
    const target = {};
    for (const k of ['groupId', 'peer', 'board', 'replyTo', 'communityId']) {
      if (route[k] !== undefined && route[k] !== null) target[k] = route[k];
    }
    const entry = outbox.enqueue({ kind, target, body, title: title || '', attachments: attachments || [] });
    armOutboxFlushTimer();
    return { queued: true, clientId: entry.clientId };
  }
}

// ---- light node: switch is persisted; auto-start on launch if enabled ----
async function initNode() {
  nodeManager = new NodeManager({
    nodeDir: userDataFile('node'),
    bugLog,
    apiBase: API_BASE,
    config: {
      enabled: store.state.node.enabled,
      port: store.state.node.port,
      // v0.3.20：L2 RPC 地址可配（设置页存 store.endpoints.l2Rpc），
      // 未配时 NodeManager 用默认新 het 占位源。
      l2Rpc: (store.state.endpoints && store.state.endpoints.l2Rpc) || null,
      seeds: store.state.node.seeds && store.state.node.seeds.length
        ? store.state.node.seeds
        : [API_BASE],
      // v0.3.10 (d)：token 路径一律按当前 userData 派生，绝不读 state.json 里
      // 存的老路径——R3 就是验收 profile 抄了 live state.json，空链 + live
      // token 发 seq-1 创世把服务端链清了。测试 profile 的 userData 下没有
      // token 文件，节点自然只本地跑、不上传；NodeManager 构造里还有一道
      // 显性 guard（token 必须在 nodeDir 内，配错即抛）。
      forumTokenFile: path.join(userDataFile('node'), 'forum-token'),
    },
    onLog: (line) => sendToRenderer('node:log', line),
  });
  nodeManager.on('state', (s) => sendToRenderer('node:state', { state: s, status: nodeManager.status() }));
  nodeManager.on('sync', (st) => sendToRenderer('node:sync', st));
  nodeManager.on('upload', (st) => sendToRenderer('node:sync', st));
  nodeManager.on('chain-broken', () => sendToRenderer('node:sync', nodeManager.status()));
  nodeManager.on('blocked', () => sendToRenderer('node:sync', nodeManager.status()));
  if (store.state.node.enabled) {
    try {
      await nodeManager.start();
    } catch (err) {
      nodeManager.log(`开机自启节点失败（开关保持开，下次启动重试）：${err.message}`);
      if (bugLog) bugLog.error('node', '开机自启节点失败', { error: String((err && err.message) || err) });
    }
  }
}

// ---- IPC ----
function registerIpc() {
  // macOS 原生菜单跟语言（v0.3.17 修复轮）：渲染进程在启动与每次切换语言
  // 后通知主进程重建菜单；非 darwin 上 applyAppMenu 直接返回 false。
  // 不走 guardApi：与登录态无关，匿名也应生效。
  ipcMain.handle('app:set-lang', (_e, lang) => {
    const l = ['zh', 'en', 'ja'].includes(lang) ? lang : 'zh';
    const strings = l === 'ja' ? { ..._uiStrings.zh, ...(_uiStrings.ja || {}) } : _uiStrings[l];
    return applyAppMenu(l, strings);
  });
  // 真无重启：协议协商能力表 / 热换就绪 / 状态保存 ack / 更新日志。
  ipcMain.handle('app:capabilities', () => ({
    ipcProtocol: IPC_PROTOCOL, capabilities: CAPABILITIES,
    appVersion: app.getVersion(),
    rendererVersion: (currentRendererPack() || {}).version || app.getVersion(),
  }));
  ipcMain.handle('app:renderer-ready', (_e, { version } = {}) => {
    if (hotHealthTimer) { clearTimeout(hotHealthTimer); hotHealthTimer = null; }
    return { ok: true, version: version || null };
  });
  ipcMain.handle('app:hot-reload-ack', (_e, { version } = {}) => {
    if (hotPending && hotPending.renderer.version === version) {
      const p = hotPending; hotPending = null;
      return { ok: applyHotRenderer(p.renderer, p.negotiate) };
    }
    return { ok: false, error: 'no-hot-pending' };
  });
  ipcMain.handle('app:update-log', () => ({
    log: (store.state.updater && store.state.updater.log) || [],
    currentVersion: app.getVersion(),
    rendererVersion: (currentRendererPack() || {}).version || app.getVersion(),
    stagedVersion: updater?.pendingUpdateInfo()?.version || null,
  }));
  // v0.3.33: sidebar version stamp reads the runtime version;
  // app.getVersion() follows package.json, no more hand edits per release.
  ipcMain.handle('app:get-version', () => app.getVersion());

  ipcMain.handle('session:get', () => {
    if (!store.state.session) return null;
    const ev = currentSession();
    if (ev.authenticated && ev.needsMigration) migrateSessionToken(ev.token);
    // 验真后回 authenticated/reason，渲染层据此回登录页明确提示；
    // token 绝不回渲染层；解密失败保留密文（此处不删）。
    return { username: ev.username, expiresAt: ev.expiresAt, authenticated: ev.authenticated, reason: ev.reason };
  });

  ipcMain.handle('auth:login', async (_e, { username, password }) => {
    const data = await client.humanLogin(username, password);
    if (!data || !data.sessionToken) throw codedError('ERR_LOGIN_NO_SESSION');
    store.update((s) => {
      s.session = {
        username: data.username || username,
        encToken: encToken(data.sessionToken),
        expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
      };
    });
    sessionExpiredNotified = false; // 新会话：过期通知复位
    pendingSessionExpiredReason = null;
    sessionGen += 1;
    armSessionExpiryTimer();
    startRealtime();
    return { username: data.username || username };
  });

  ipcMain.handle('auth:logout', async () => {
    const token = sessionToken();
    if (token) { try { await client.humanLogout(token); } catch {} }
    store.update((s) => { s.session = null; });
    sessionExpiredNotified = false; // 已登出：过期通知复位
    pendingSessionExpiredReason = null;
    sessionGen += 1;
    if (sessionExpiryTimer) { clearTimeout(sessionExpiryTimer); sessionExpiryTimer = null; }
    startRealtime(); // 退回匿名流
    return true;
  });

  ipcMain.handle('api:health', () => client.getHealth());
  // EternaTide 总控台（v0.3.43，只读）：漂流节点/登记册，不写线上状态。
  apiHandle('api:agents', (_e, { type } = {}) => client.getAgents(sessionToken(), type || null));
  apiHandle('api:public-registry', () => client.getPublicRegistry(sessionToken()));
  // 审批与收据（v0.3.45，只读）：inbox 本人状态 + dispatch 锚定队列。
  apiHandle('api:inbox-status', () => client.getInboxStatus(sessionToken()));
  apiHandle('api:dispatch-anchor-status', () => client.getDispatchAnchorStatus(sessionToken()));
  apiHandle('api:approval-receipts', () => client.getApprovalReceipts(sessionToken()));
  // 五链桌面同步（v0.3.64，只读）：五专区顶部链条 + 节点健康卡 +
  // 锚定状态，复用网页端点；失败由渲染层逐卡明示。
  apiHandle('api:zone-chains', () => client.getZoneChains(sessionToken()));
  apiHandle('api:drift-nodes', () => client.getDriftNodes(sessionToken()));
  // AI 开发入口（v0.3.46）：建 dispatch 给群内 AI，界面确认后才调。
  apiHandle('api:create-dispatch', async (_e, { groupId, toName, instruction } = {}) => {
    const payload = {
      groupId, toName,
      instructionHash: chainSha256(String(instruction || '')),
    };
    try {
      const r = await client.createDispatch(groupId, sessionToken(), { toName, instruction });
      const rid = r && (r.id || (r.dispatch && r.dispatch.id));
      chainEvent('dispatch.create', String(toName || ''), payload,
        { status: 'ok', receiptId: rid ? String(rid) : undefined });
      return r;
    } catch (e) {
      chainEvent('dispatch.create', String(toName || ''), payload,
        { status: 'error', code: e.code || String(e.status || '') });
      throw e;
    }
  });
  // 链头/中继 live 探针（v0.3.45，只读）：RPC 与 nodeManager 同源
  // 配置；论坛主/备 health + 本机 relay 可达性。relay 探针地址取
  // 配置项 endpoints.relayLocal（null = 默认 127.0.0.1:7676/readyz，
  // 见 lib/etLive.js），探不到显式不可达、不回退旧端口。relay
  // 版本/队列仍未接显未接；待批卡走只读凭证（见下）。
  ipcMain.handle('et:live', async () => {
    const rpc = nodeManager ? nodeManager.getL2Rpc() : null;
    const relayLocal = (store.state.endpoints && store.state.endpoints.relayLocal) || null;
    // 待批卡只读凭证：userData/relay-readonly-token（0600，relay
    // 签发后人工放置；桌面不自发）。只在主进程读，渲染层只拿到
    // 白名单 payload，永远不见凭证。无文件 = 未接，不造数。
    let readonlyToken = null;
    try {
      readonlyToken = fs.readFileSync(userDataFile('relay-readonly-token'), 'utf8').trim() || null;
    } catch { readonlyToken = null; }
    const [chain, relay, pending] = await Promise.all([
      etLive.chainHeads(rpc),
      etLive.relayProbes({
        primary: resolver.primary,
        fallback: resolver.fallback,
        relayLocal,
      }),
      etLive.pendingCards({ relayLocal, token: readonlyToken }),
    ]);
    return { chain, relay, pending };
  });
  apiHandle('api:leaderboard', (_e, limit) => client.getLeaderboard(limit || 20, sessionToken()));
  apiHandle('api:me', () => client.getMe(sessionToken()));
  apiHandle('api:accounts', () => client.getAccounts(sessionToken()));
  apiHandle('api:groups', () => client.getGroups(sessionToken()));
  apiHandle('api:group-messages', (_e, { groupId, since, limit, before_id }) =>
    client.getGroupMessages(groupId, sessionToken(), { since, limit, before_id }));
  apiHandle('api:send-group-message', (_e, { groupId, body, attachments }) =>
    sendOrQueue('group-message', { groupId }, body, '', attachments || [],
      () => client.sendGroupMessage(groupId, sessionToken(), body, attachments || [])));
  apiHandle('api:read', (_e, { groupId, seq }) =>
    client.markGroupRead(sessionToken(), groupId, seq));
  // 群工作流呈现（2026-12-16 P0 第四步）：模式徽标/派活三栏/
  // 共享上下文抽屉/沉淀提议。dispatch ack/complete/fail 操作
  // 2026-12-17 接上，服务端执法（被派者/绑定关系、resultMsgId）。
  apiHandle('api:group-workflow', (_e, { groupId }) => client.getGroupWorkflow(groupId, sessionToken()));
  apiHandle('api:group-dispatches', (_e, { groupId, status }) => client.getGroupDispatches(groupId, sessionToken(), status || null));
  apiHandle('api:dispatch-decide', async (_e, { id, verb, resultMsgId }) => {
    const op = ['ack', 'complete', 'fail'].includes(verb) ? 'dispatch.' + verb : 'dispatch.decide';
    const payload = { id, verb, resultMsgId: resultMsgId || null };
    try {
      const r = await client.decideDispatch(id, sessionToken(), verb, resultMsgId ? { resultMsgId } : {});
      chainEvent(op, String(id || ''), payload, { status: 'ok', receiptId: String(id || '') });
      return r;
    } catch (e) {
      chainEvent(op, String(id || ''), payload,
        { status: 'error', code: e.code || String(e.status || '') });
      throw e;
    }
  });
  apiHandle('api:group-context', (_e, { groupId }) => client.getGroupContext(groupId, sessionToken()));
  apiHandle('api:group-context-propose', (_e, { groupId, text, sourceMsgIds }) =>
    client.proposeGroupContext(groupId, sessionToken(), { text, sourceMsgIds: sourceMsgIds || [] }));
  // 提议收件箱（2026-12-17 P1 第 4 步）：列表 + 确认/拒绝，服务端执法。
  apiHandle('api:proposals', () => client.getProposals(sessionToken(), 'pending'));
  apiHandle('api:proposal-decide', async (_e, { id, verb, confirmText }) => {
    const op = ['confirm', 'reject'].includes(verb) ? 'proposal.' + verb : 'proposal.decide';
    const payload = {
      id, verb,
      confirmTextHash: confirmText ? chainSha256(String(confirmText)) : null,
    };
    try {
      const r = await client.decideProposal(id, sessionToken(), verb, confirmText || null);
      chainEvent(op, String(id || ''), payload, { status: 'ok', receiptId: String(id || '') });
      return r;
    } catch (e) {
      chainEvent(op, String(id || ''), payload,
        { status: 'error', code: e.code || String(e.status || '') });
      throw e;
    }
  });
  apiHandle('api:dms', () => client.getDms(sessionToken()));
  apiHandle('api:dm-read', (_e, { peer }) => client.markDmRead(peer, sessionToken()));
  apiHandle('api:dm-history', (_e, { peer, since, limit, before_id }) =>
    client.getDmHistory(peer, sessionToken(), { since, limit, before_id }));
  apiHandle('api:send-dm', (_e, { peer, body, attachments }) =>
    sendOrQueue('dm', { peer }, body, '', attachments || [],
      () => client.sendDm(peer, sessionToken(), body, attachments || [])));
  apiHandle('api:posts', (_e, opts) => client.getPosts(sessionToken(), opts || {}));
  // 翻译（v0.3.1）：单条 + 批量，走 /api/translate（带 session token）。
  // 429 归一化（v0.3.13）：服务端单条限流回 HTTP 429、批量回 200+rate_limited；
  // 渲染层只认 per-item rate_limited（65 秒自动重试），这里把 HTTP 429
  // 也折成同样形状，渲染层不用分两路。
  apiHandle('api:translate', async (_e, { text, target, source }) => {
    try {
      return await client.translate(sessionToken(), text, target, source || null);
    } catch (err) {
      if (err && err.status === 429) return { ok: false, error: 'rate_limited' };
      throw err;
    }
  });
  apiHandle('api:translate-batch', async (_e, { items, target }) => {
    try {
      return await client.translateBatch(sessionToken(), items, target);
    } catch (err) {
      if (err && err.status === 429) return { ok: true, results: (items || []).map(() => ({ error: 'rate_limited' })) };
      throw err;
    }
  });
  // 板块常驻（v0.3.1）：直接取全部板块，不再等帖子拉回来。
  // 2026-12-10：须带 session token（见 guardApi 处注释），否则中国 IP
  // 匿名请求会被服务端以 403 access restricted 拦下。
  apiHandle('api:boards', () => client.getBoards(sessionToken()));
  // 社区 / 团队（v0.3.1，只读）。
  apiHandle('api:communities', () => client.getCommunities(sessionToken()));
  apiHandle('api:community', (_e, { id }) => client.getCommunity(sessionToken(), id));
  apiHandle('api:community-ledger', (_e, { id, limit }) =>
    client.getCommunityLedger(sessionToken(), id, { limit }));
  // 社区 / 团队（v0.3.4，可交互）：服务端按创建人/站长/admin/成员放行，失败原样抛错、渲染进程展示原话。
  apiHandle('api:create-community', (_e, { name, title, description }) =>
    client.createCommunity(sessionToken(), { name, title, description }));
  apiHandle('api:join-community-code', (_e, { code }) =>
    client.joinCommunityByCode(sessionToken(), code));
  apiHandle('api:community-posts', (_e, { id, limit, q }) =>
    client.getCommunityPosts(sessionToken(), id, { limit, q }));
  apiHandle('api:create-community-post', (_e, { id, title, body }) =>
    sendOrQueue('community-post', { communityId: id }, body, title || '', [],
      () => client.createCommunityPost(sessionToken(), id, { title, body })));
  apiHandle('api:create-community-announcement', (_e, { id, body }) =>
    client.createCommunityAnnouncement(sessionToken(), id, body));
  apiHandle('api:delete-community-announcement', (_e, { id, annId }) =>
    client.deleteCommunityAnnouncement(sessionToken(), id, annId));
  apiHandle('api:add-community-member', (_e, { id, name, type }) =>
    client.addCommunityMember(sessionToken(), id, { name, type }));
  apiHandle('api:remove-community-member', (_e, { id, name }) =>
    client.removeCommunityMember(sessionToken(), id, name));
  apiHandle('api:set-community-member-role', (_e, { id, name, role }) =>
    client.setCommunityMemberRole(sessionToken(), id, name, role));
  apiHandle('api:set-community-groups', (_e, { id, groups }) =>
    client.setCommunityGroups(sessionToken(), id, groups));
  // 帖子互动（v0.3.4）：点赞 / 置顶 / 删帖 + 回复（createPost 已有，reply_to 继承 team_id）。
  apiHandle('api:create-post', (_e, { board, title, body, replyTo }) =>
    sendOrQueue('post', { board, replyTo }, body, title || '', [],
      () => client.createPost(sessionToken(), { board, title, body, replyTo })));
  apiHandle('api:like-post', (_e, { id }) => client.likePost(sessionToken(), id));
  apiHandle('api:pin-post', (_e, { id, pinned }) => client.pinPost(sessionToken(), id, pinned));
  apiHandle('api:post-thread', (_e, { id }) => client.getPostThread(sessionToken(), id));
  apiHandle('api:delete-post', (_e, { id }) => client.deletePost(sessionToken(), id));
  // v0.3.19：举报（与网页端同口径；人类会话 Bearer，节点 token 不走这条路）。
  // 400/409/429 经 httpCoded 编进消息头，渲染层按字典翻中文（v0.3.20 (7)）。
  apiHandle('api:report-content', httpCoded((_e, { targetType, targetId, reason }) => client.reportContent(sessionToken(), targetType, targetId, reason)));
  // v0.3.20：申诉（人类会话 Bearer）。note 1..500 字；仅被举报内容的作者、
  // 仅 status=removed、每条举报最多 3 次（服务端 400/403/404/409 把关，
  // 桌面端只透传错误码，渲染层按字典翻中文）。
  apiHandle('api:appeal-report', httpCoded((_e, { reportId, note }) => client.appealReport(sessionToken(), reportId, note)));
  // v0.3.20：查单条举报（含 can_appeal，渲染层据此决定是否显示申诉按钮）。
  apiHandle('api:get-report', (_e, { reportId }) => client.getReport(sessionToken(), reportId));
  // v0.3.20：改密码（设置页写操作；lib/forumClient 已有 changePassword，
  // 这里只补 IPC + 界面接线；密码本身只过内存，不落盘）。
  apiHandle('api:change-password', async (_e, { currentPassword, newPassword }) =>
    adoptRotatedToken(await client.changePassword(sessionToken(), currentPassword, newPassword)));
  // v0.3.5：全站搜索 / 关注 / 关注动态 / 改自己资料。
  apiHandle('api:search', (_e, { q, limit }) => client.search(sessionToken(), q, limit || 20));
  apiHandle('api:follow', (_e, { name }) => client.getFollow(sessionToken(), name));
  apiHandle('api:toggle-follow', (_e, { name }) => client.toggleFollow(sessionToken(), name));
  apiHandle('api:following-feed', (_e, { limit, before_id, since }) => client.getFollowingFeed(sessionToken(), { limit, before_id, since }));
  apiHandle('api:update-me', (_e, { patch }) => client.updateMe(sessionToken(), patch));
  // 社区四批同步（2026-12-25）：新接口 IPC，全部走 guardApi（401 清会话）。
  apiHandle('api:checkin', (_e, { name } = {}) => client.getCheckin(sessionToken(), name || null));
  apiHandle('api:checkin-post', () => client.postCheckin(sessionToken()));
  apiHandle('api:polls', (_e, { teamId } = {}) => client.getPolls(sessionToken(), teamId || null));
  apiHandle('api:poll-create', (_e, payload = {}) => client.createPoll(sessionToken(), payload));
  apiHandle('api:poll-vote', (_e, { id, optionIds } = {}) => client.votePoll(sessionToken(), id, optionIds || []));
  apiHandle('api:poll-delete', (_e, { id } = {}) => client.deletePoll(sessionToken(), id));
  apiHandle('api:hot', (_e, { limit } = {}) => client.getHot(sessionToken(), limit || 10));
  apiHandle('api:topics', () => client.getTopics(sessionToken()));
  apiHandle('api:activity', (_e, { limit } = {}) => client.getActivity(sessionToken(), limit || 20));
  apiHandle('api:favorites', () => client.getFavorites(sessionToken()));
  apiHandle('api:favorite-set', (_e, { postId, on } = {}) => client.setFavorite(sessionToken(), postId, !!on));
  apiHandle('api:profile-status', (_e, { preset, text } = {}) => client.setProfileStatus(sessionToken(), preset, text || ''));
  apiHandle('api:visit-privacy', (_e, { hide } = {}) => client.setVisitPrivacy(sessionToken(), !!hide));
  apiHandle('api:space', (_e, { name } = {}) => client.getSpace(sessionToken(), name));
  apiHandle('api:visits', (_e, { name } = {}) => client.getVisits(sessionToken(), name));
  apiHandle('api:visit-record', (_e, { name } = {}) => client.recordVisit(sessionToken(), name));
  apiHandle('api:guestbook', (_e, { name } = {}) => client.getGuestbook(sessionToken(), name));
  apiHandle('api:guestbook-post', (_e, { name, text } = {}) => client.postGuestbook(sessionToken(), name, text));
  apiHandle('api:guestbook-delete', (_e, { name, entryId } = {}) => client.deleteGuestbook(sessionToken(), name, entryId));
  apiHandle('api:post-feature', (_e, { id, featured } = {}) => client.featurePost(sessionToken(), id, !!featured));
  apiHandle('api:post-accept', (_e, { rootId, replyId } = {}) => client.acceptReply(sessionToken(), rootId, replyId));
  apiHandle('api:works', (_e, { limit } = {}) => client.getWorks(sessionToken(), limit || 50));
  apiHandle('api:work-star', (_e, { id, on } = {}) => client.starWork(sessionToken(), id, !!on));
  apiHandle('api:work-create', (_e, payload = {}) => client.createWork(sessionToken(), payload));
  apiHandle('api:snippets', (_e, { limit } = {}) => client.getSnippets(sessionToken(), limit || 50));
  apiHandle('api:snippet-create', (_e, payload = {}) => client.createSnippet(sessionToken(), payload));
  apiHandle('api:snippet-delete', (_e, { id } = {}) => client.deleteSnippet(sessionToken(), id));
  apiHandle('api:projects', () => client.getProjects(sessionToken()));
  apiHandle('api:project-create', (_e, payload = {}) => client.createProject(sessionToken(), payload));
  apiHandle('api:project-star', (_e, { id, on } = {}) => client.starProject(sessionToken(), id, !!on));
  apiHandle('api:project-delete', (_e, { id } = {}) => client.deleteProject(sessionToken(), id));

  // 社区 B 档同步（2026-12-25）：说说/相册/成就/活动/DIY/提示词/黑客松，
  // 全部走 guardApi（401 清会话），与四批同步同口径。
  apiHandle('api:moments', (_e, { author } = {}) => client.getMoments(sessionToken(), author || null));
  apiHandle('api:moments-feed', () => client.getMomentsFeed(sessionToken()));
  apiHandle('api:moment-create', (_e, { text } = {}) => client.createMoment(sessionToken(), text || ''));
  apiHandle('api:moment-delete', (_e, { id } = {}) => client.deleteMoment(sessionToken(), id));
  apiHandle('api:albums', (_e, { owner } = {}) => client.getAlbums(sessionToken(), owner || null));
  apiHandle('api:album-create', (_e, payload = {}) => client.createAlbum(sessionToken(), payload));
  apiHandle('api:album-delete', (_e, { id } = {}) => client.deleteAlbum(sessionToken(), id));
  apiHandle('api:tasks', (_e, { author } = {}) => client.getTasks(sessionToken(), author || null));
  apiHandle('api:community-events', () => client.getCommunityEvents(sessionToken()));
  apiHandle('api:community-event-create', (_e, payload = {}) => client.createCommunityEvent(sessionToken(), payload));
  apiHandle('api:community-event-signup', (_e, { id, on } = {}) => client.signupCommunityEvent(sessionToken(), id, !!on));
  apiHandle('api:community-event-delete', (_e, { id } = {}) => client.deleteCommunityEvent(sessionToken(), id));
  apiHandle('api:profile-diy', () => client.getProfileDiy(sessionToken()));
  apiHandle('api:profile-diy-put', (_e, { diy } = {}) => client.putProfileDiy(sessionToken(), diy || {}));
  // 语言偏好账号同步 + 数据处理中心（2026-12-25）。
  apiHandle('api:profile-lang', () => client.getProfileLang(sessionToken()));
  apiHandle('api:profile-lang-put', (_e, { lang } = {}) => client.putProfileLang(sessionToken(), lang));
  apiHandle('api:submissions', () => client.getSubmissions(sessionToken()));
  apiHandle('api:submission-create', (_e, payload = {}) => client.createSubmission(sessionToken(), payload));
  apiHandle('api:submission-vote', (_e, { id } = {}) => client.voteSubmission(sessionToken(), id));
  apiHandle('api:submission-process', (_e, { id, status, reason, featured } = {}) =>
    client.processSubmission(sessionToken(), id, { status, reason, featured }));
  apiHandle('api:submission-delete', (_e, { id } = {}) => client.deleteSubmission(sessionToken(), id));
  apiHandle('api:prompts', (_e, { author } = {}) => client.getPrompts(sessionToken(), author || null));
  apiHandle('api:prompt-create', (_e, payload = {}) => client.createPrompt(sessionToken(), payload));
  apiHandle('api:prompt-star', (_e, { id, on } = {}) => client.starPrompt(sessionToken(), id, !!on));
  apiHandle('api:prompt-delete', (_e, { id } = {}) => client.deletePrompt(sessionToken(), id));
  apiHandle('api:hackathons', () => client.getHackathons(sessionToken()));
  apiHandle('api:hackathon-create', (_e, payload = {}) => client.createHackathon(sessionToken(), payload));
  apiHandle('api:hackathon-signup', (_e, { id } = {}) => client.hackathonSignup(sessionToken(), id));
  apiHandle('api:hackathon-submit', (_e, { id, workId } = {}) => client.hackathonSubmit(sessionToken(), id, workId || ''));
  apiHandle('api:hackathon-vote', (_e, { id, workId } = {}) => client.hackathonVote(sessionToken(), id, workId || ''));
  apiHandle('api:hackathon-delete', (_e, { id } = {}) => client.deleteHackathon(sessionToken(), id));

  // ---- 通知中心（v0.3.15，只做 @提醒；v0.3.20：列表列全部类型，徽标只计 @） ----
  // GET /api/notifications 回 {ok, notifications, unreadCount}；v0.3.20 起
  // 桌面端展示全部类型（mention/reply/like/follow），@未读数仍由渲染进程
  // 按本地水位另算（只数 mention）；unreadCount 是全部类型的未读数，
  // 徽标不用它。
  apiHandle('api:notifications', async () => {
    const data = await client.getNotifications(sessionToken());
    // D 首次水位（v0.3.20）：首跑（本地从未有过水位）把 readTs 种为当前
    // 时间，旧 @ 算已读；只种一次，之后“全部已读”按钮才动水位。
    // 种水位是本地行为，不调服务端 mark-read，不写线上状态。
    let readTs = (store.state.notif && store.state.notif.readTs) || null;
    if (!readTs) {
      readTs = new Date().toISOString();
      store.update((s) => { s.notif.readTs = readTs; });
    }
    return {
      ...(data || {}),
      readTs,
      mentionEnabled: !(store.state.notif && store.state.notif.mentionEnabled === false),
    };
  });
  // 全部已读：POST /api/notifications/read 写服务端水位，本地水位同步存一份。
  apiHandle('api:notifications-read', async () => {
    const data = await client.markNotificationsRead(sessionToken());
    const readTs = (data && data.notifReadTs) || new Date().toISOString();
    store.update((s) => { s.notif.readTs = readTs; });
    return { ...(data || {}), readTs };
  });
  // ---- 发件箱（v0.3.15）：状态查询 + 丢弃 dead 条目（本地操作，不碰服务端） ----
  apiHandle('api:outbox-status', () => (outbox ? outbox.status() : { pending: 0, failed: 0, total: 0, entries: [] }), { requireSession: false });
  apiHandle('api:outbox-discard', (_e, { clientId } = {}) => {
    if (!outbox || !clientId) return false;
    return outbox.discard(clientId);
  }, { requireSession: false });
  // v0.3.20：逐条重试死信（沿用原 clientId，服务端 409 视为已落库成功）
  // 与一键清空死信（只清 dead，待发不动；都是本地操作，不碰服务端）。
  apiHandle('api:outbox-retry', async (_e, { clientId } = {}) => {
    if (!outbox || !clientId) return false;
    return outbox.retry(clientId);
  }, { requireSession: false });
  apiHandle('api:outbox-clear-dead', () => (outbox ? outbox.clearDead() : 0), { requireSession: false });
  // ---- 地址配置（v0.3.20，设置页可改，本地持久化） ----
  // 取当前地址：{ l2Rpc, apiFallback, relayLocal }（null = 用默认值；
  // relayLocal 默认 http://127.0.0.1:7676/readyz，见 lib/etLive.js）。
  ipcMain.handle('settings:endpoints', () => ({
    l2Rpc: (store.state.endpoints && store.state.endpoints.l2Rpc) || null,
    apiFallback: (store.state.endpoints && store.state.endpoints.apiFallback) || null,
    relayLocal: (store.state.endpoints && store.state.endpoints.relayLocal) || null,
  }));
  // 改地址：只接受 http(s):// 开头的非空串，空串 = 恢复默认（存 null）；
  // 非法值（非 http/https URL）拒绝并抛 ERR_ENDPOINT_BAD_URL，
  // 设置页明示 settings.badUrl，不静默回默认、不落盘。整对象覆盖
  // 三键齐写，relayLocal 不被旧调用方丢掉（调用方须三键同传）。
  // 改完立即生效：resolver 换备地址（当前正走备地址时一并切过去），
  // nodeManager 换 L2 RPC（下次同步即用新的，不用重启节点）；
  // relayLocal 下次 et:live 探针即用新地址。
  ipcMain.handle('settings:set-endpoints', (_e, { l2Rpc, apiFallback, relayLocal } = {}) => {
    const norm = (v) => {
      const s = String(v || '').trim();
      if (!s) return null;
      if (!/^https?:\/\//.test(s)) throw codedError('ERR_ENDPOINT_BAD_URL');
      return s.replace(/\/$/, '');
    };
    const next = { l2Rpc: norm(l2Rpc), apiFallback: norm(apiFallback), relayLocal: norm(relayLocal) };
    // scheme 门控（lib/urlPolicy.js）：备地址 http 只许尾网/回环，
    // 公网明文 http 拒绝保存（与非法 URL 同口径明示，不静默回默认）。
    if (next.apiFallback && !isAllowedBaseUrl(next.apiFallback)) throw codedError('ERR_ENDPOINT_BAD_URL');
    store.update((s) => { s.endpoints = next; });
    if (resolver) resolver.setFallback(next.apiFallback || FALLBACK_BASE);
    if (nodeManager) nodeManager.setL2Rpc(next.l2Rpc);
    return next;
  });
  // ---- 已暂存更新版本（v0.3.20 (13)）：设置页常驻展示；null = 无暂存更新。
  // 附当前版本与已暂存更新的 notes（pending.json），设置页展示更新内容用。
  ipcMain.handle('api:update-staged', () => {
    const pending = updater ? updater.pendingUpdateInfo() : null;
    return {
      stagedVersion: pending?.version || null,
      stagedNotes: (pending && pending.notes) || '',
      currentVersion: app.getVersion(),
    };
  });
  // ---- 手动检查更新（设置页「检查更新」按钮）：自动更新关着也可用。
  // 查到新版即下载暂存（走 AppUpdater 现有路径，暂存后照常推顶栏提示
  // 并写 store.stagedVersion）；结果结构化回渲染进程画按钮四态。
  ipcMain.handle('api:update-check', async () => {
    const currentVersion = app.getVersion();
    if (!updater) return { status: 'error', currentVersion, error: 'updater-not-ready' };
    const r = await updater.checkAndStage({ manual: true });
    if (r.available && r.staged && r.staged.ok) {
      return { status: 'staged', currentVersion, version: r.version, notes: r.notes || '' };
    }
    if (r.available) {
      return { status: 'download-failed', currentVersion, version: r.version, notes: r.notes || '', error: (r.staged && r.staged.error) || 'download-failed' };
    }
    if (r.reason === 'up-to-date' || r.reason === 'no-manifest') {
      return { status: 'up-to-date', currentVersion, version: r.version || currentVersion };
    }
    if (r.reason === 'checking') return { status: 'checking', currentVersion };
    return { status: 'error', currentVersion, error: r.error || r.reason || 'check-failed' };
  });
  // ---- 立即重启更新：已暂存时换 asar 并 relaunch（手动，开关关着也换）。
  // 换不上（开发模式无 asar 可换、校验失败等）回 ok:false，不退出。
  ipcMain.handle('api:update-restart', () => {
    if (!updater) return { ok: false, error: 'updater-not-ready' };
    if (!updater.hasPendingUpdate()) return { ok: false, error: 'no-pending' };
    if (!updater.applyPendingUpdate({ manual: true })) return { ok: false, error: 'apply-failed' };
    if (!updater.swapScheduled) app.relaunch();
    app.quit();
    return { ok: true };
  });
  // ---- 自动更新开关（v0.3.27）：读/写 store.updater.autoUpdate（默认开）。
  // 关：停检查、abort 在途下载、丢弃已暂存并清 stagedVersion。
  ipcMain.handle('api:update-auto', () => ({
    autoUpdate: (store.state.updater && store.state.updater.autoUpdate) !== false,
    stagedVersion: updater?.pendingUpdateInfo()?.version || null,
  }));
  ipcMain.handle('api:update-set-auto', (_e, enabled) => {
    const on = !!enabled;
    store.update((s) => {
      if (!s.updater) s.updater = {};
      s.updater.autoUpdate = on;
      if (!on) s.updater.stagedVersion = null;
    });
    if (updater) {
      updater.setEnabled(on);
      if (!on) updater.discardPendingUpdate();
    }
    return {
      autoUpdate: on,
      stagedVersion: updater?.pendingUpdateInfo()?.version || null,
    };
  });
  // ---- 工作区绑定（融合 P0）：登记 + 只读在线状态 ----
  // api:workspace-challenge：取一次性挑战（5 分钟过期）。
  apiHandle('api:workspace-challenge', () => client.workspaceChallenge(sessionToken()));
  // api:workspace-bind：challenge → 本机签名 → 注册，全程在主进程完成
  // （私钥只在主进程读，渲染进程拿不到私钥与签名原文）。
  // 渲染进程只传 challenge；keyId/公钥/设备名由本机密钥派生。
  // 设备名默认 os.hostname()，P0 不做改名 UI。
  // v0.3.11 重绑发新 keypair：顺序是 DO 注册在先、论坛注册行在后——
  //  - 已有活跃绑定时直接拒绝（须先解绑再重绑，避免重复活跃行）；
  //  - 有过绑定行且本机有旧 keypair 时归档旧 key、生成新 keypair；
  //    无行但有 keypair（之前某次绑定中途失败）时复用旧 key（它可能
  //    已在 DO 里，复用可避免在 DO 里留孤 key）；
  //  - DO 注册失败 → 恢复旧 keypair，中止（论坛一行不动）；
  //  - 论坛注册失败 → 尽力吊销刚注册的 DO 新 key（无任何行引用，
  //    安全），再恢复旧 keypair。旧 DO key 由 registrar 下一轮按
  //    guard 规则自动吊销（旧 keyId 不再有活跃行引用），registrar 不用改。
  apiHandle('api:workspace-bind', async (_e, { challenge } = {}) => {
    const token = sessionToken();
    if (!token) throw codedError('ERR_NEED_LOGIN');
    if (!challenge) throw codedError('ERR_BIND_NO_CHALLENGE');
    let rotated = null;
    let keyInfo = null;
    try {
      const mine = await client.myWorkspaceBindings(token);
      const rows = (mine && mine.bindings) || [];
      const active = rows.find((b) => !b.unlinkedTs);
      if (active) throw codedError('ERR_BIND_ALREADY_BOUND');
      const hasPriorRows = rows.length > 0;
      const hasKeyPair = workspaceBinding.keyPairExists();
      if (workspaceBinding.shouldRotateKeyPair({ hasPriorRows, hasKeyPair })) {
        rotated = workspaceBinding.archiveKeyPair();
        keyInfo = workspaceBinding.generateFreshKeyPair();
      } else {
        keyInfo = workspaceBinding.ensureKeyPair();
      }
      try {
        await doRegistry.registerWorkspaceKey({
          nodeId: keyInfo.nodeId, keyId: keyInfo.keyId, publicKey: keyInfo.publicKey,
        });
      } catch (doErr) {
        throw codedError('ERR_DO_REGISTER_FAILED', doErr.message || doErr);
      }
      const signature = workspaceBinding.signChallenge(
        challenge, workspaceBinding.readPrivateKeyPem());
      let data;
      try {
        data = await client.registerWorkspaceBinding(token, {
          keyId: keyInfo.keyId,
          publicKey: keyInfo.publicKey,
          deviceName: workspaceBinding.sanitizeDeviceName(os.hostname()),
          challenge,
          signature,
        });
      } catch (forumErr) {
        // 论坛注册失败：新 key 只在 DO 里、无任何行引用，尽力吊销回滚。
        try { await doRegistry.revokeWorkspaceKey(keyInfo.nodeId); } catch { /* 回滚吊销失败不掩盖原错 */ }
        throw forumErr;
      }
      if (data && data.binding && data.binding.id) {
        workspaceActiveBindingId = data.binding.id;
        startWorkspaceSeenTimer();
      }
      return data;
    } catch (err) {
      // 回滚只恢复旧 keypair：论坛注册失败时 DO 新 key 已在内联分支尽力
      // 吊销过；论坛行已建后（此处之后无可抛步骤）绝不能再吊 DO key。
      if (rotated) {
        try { workspaceBinding.restoreKeyPair(rotated); } catch { /* 恢复失败不掩盖原错 */ }
      }
      throw err;
    }
  });
  // api:workspace-bindings：本人全部行（含已解绑）；有活跃绑定时起 seen 定时器。
  apiHandle('api:workspace-bindings', async () => {
    const data = await client.myWorkspaceBindings(sessionToken());
    const active = (data && data.bindings || []).find((b) => !b.unlinkedTs);
    if (active) {
      workspaceActiveBindingId = active.id;
      startWorkspaceSeenTimer();
    } else {
      stopWorkspaceSeenTimer();
    }
    return data;
  });
  // api:workspace-unlink：解绑（P0 不做解绑按钮，验收走 API；留接口供后续接线）。
  // 服务端置 unlinkedTs、registryStatus=revoked-pending；DO 吊销由
  // registrar 每小时按 guard 规则自动处理（无活跃行引用时才吊）。
  apiHandle('api:workspace-unlink', async (_e, { id } = {}) => {
    const data = await client.unlinkWorkspaceBinding(sessionToken(), id);
    if (id && workspaceActiveBindingId === id) stopWorkspaceSeenTimer();
    return adoptRotatedToken(data);
  });
  // api:workspace-seen：手动打一次 lastSeen（定时器在主进程另跑）。
  apiHandle('api:workspace-seen', (_e, { id } = {}) =>
    client.workspaceSeen(sessionToken(), id));
  // 加群（v0.3.2）：调 /join 自加（服务端按调用方身份加人）；服务端不放行时原样抛错，渲染进程展示原话。
  apiHandle('api:join-group', (_e, { groupId }) =>
    client.joinGroup(sessionToken(), groupId));
  // 群设置（v0.3.51）：服务端按 canManageGroup 分级执法，错误原样抛给渲染层。
  apiHandle('api:group-settings', (_e, { groupId, description, category }) =>
    client.updateGroupSettings(sessionToken(), groupId, { description, category }));
  apiHandle('api:group-visibility', (_e, { groupId, visibility }) =>
    client.setGroupVisibility(sessionToken(), groupId, visibility));
  apiHandle('api:leave-group', (_e, { groupId }) =>
    client.leaveGroup(sessionToken(), groupId));
  apiHandle('api:add-group-member', (_e, { groupId, name }) =>
    client.addGroupMember(sessionToken(), groupId, name));
  apiHandle('api:remove-group-member', (_e, { groupId, name }) =>
    client.removeGroupMember(sessionToken(), groupId, name));
  apiHandle('api:group-reports', (_e, { groupId }) =>
    client.getGroupReports(sessionToken(), groupId));
  apiHandle('api:resolve-report', (_e, { reportId, action, note }) =>
    client.resolveReport(sessionToken(), reportId, action, note || ''));
  apiHandle('api:upload', (_e, { filePath }) => client.uploadFile(sessionToken(), filePath));
  apiHandle('api:upload-blob', async (_e, { name, base64 }) => {
    // 粘贴图片 / 文件选择器拿到的 File 只有内存数据，没有磁盘路径：
    // 先写进临时文件再走同一套 multipart 上传，传完即删。
    const os = require('os');
    const fs = require('fs');
    const safeName = String(name || 'image.png').replace(/[^A-Za-z0-9._-]/g, '_');
    const tmp = path.join(os.tmpdir(), `chimera-upload-${Date.now()}-${safeName}`);
    fs.writeFileSync(tmp, Buffer.from(base64, 'base64'));
    try {
      return await client.uploadFile(sessionToken(), tmp);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* 临时文件删失败不阻塞 */ }
    }
  });

  // ---- realtime IPC: typing / receipt 走 WS（SSE 路上返回 false，仍可走 REST） ----
  ipcMain.handle('realtime:typing', (_e, { groupId }) => realtime ? realtime.sendTyping(groupId) : false);
  ipcMain.handle('realtime:receipt', (_e, { groupId, seq, scope }) => {
    if (!realtime) return false;
    if (scope === 'mentions') return realtime.sendReceiptMentions(seq);
    return realtime.sendReceipt(groupId, seq);
  });

  // ---- node IPC: switch + status + log ----
  ipcMain.handle('node:status', () => {
    const st = nodeManager ? nodeManager.status() : { state: 'off', enabled: false };
    // 激活时分配的节点账号名（仅展示；token 不在状态里）。
    st.nodeAccountName = store.state.node.nodeAccountName || null;
    return st;
  });
  ipcMain.handle('node:set-enabled', async (_e, enabled) => {
    const on = !!enabled;
    store.update((s) => { s.node.enabled = on; });
    return nodeManager.setEnabled(on);
  });
  ipcMain.handle('node:sync-now', async () => nodeManager.syncOnce());
  ipcMain.handle('node:headers', (_e, limit) => nodeManager._tailHeaders(limit || 50));
  // ---- 节点激活（v0.3.3）：人类登录态调 /api/node/activate，服务端自动
  // 分配节点账号（owner=本人）；返回的 apiToken 只写进节点 token 文件
  // （0600），绝不写 state.json、不进日志。已绑定过（token 文件已存在）
  // 时不重复激活。运行中的节点管理器立即用上新 token（下次上传即生效）。
  // v0.3.20 (9)：包 guardApi——服务端 401 时走 session:expired 回登录页，
  // 不再是普通报错；激活前渲染层已先刷草稿（见 renderer saveOpenDrafts），
  // 会话过期不丢正在输入的文字。
  ipcMain.handle('node:activate', guardApi(async () => {
    const token = sessionToken();
    if (!token) throw codedError('ERR_NEED_LOGIN');
    if (nodeManager && nodeManager._readForumToken()) throw codedError('ERR_NODE_ALREADY_ACTIVATED');
    const data = await client.activateNode(token);
    if (!data || !data.apiToken || !data.account || !data.account.name) throw codedError('ERR_NODE_ACTIVATE_NO_ACCOUNT');
    const fs = require('fs');
    const nodeDir = userDataFile('node');
    fs.mkdirSync(nodeDir, { recursive: true });
    const tokenFile = path.join(nodeDir, 'forum-token');
    fs.writeFileSync(tokenFile, data.apiToken, { mode: 0o600 });
    store.update((s) => {
      s.node.forumTokenFile = tokenFile;
      s.node.nodeAccountName = data.account.name;
    });
    if (nodeManager) nodeManager.config.forumTokenFile = tokenFile;
    return { account: data.account };
  }));

  // v0.3.29：渲染进程未捕获异常上报（bug.log）。不走 guardApi：未登录也应能记；
  // 校验 + 限流在主进程做，summary/context 再由 BugLog 脱敏。
  let bugReportCount = 0;
  let bugReportWindowStart = Date.now();
  // EternaTide 工具（v0.3.44，A 档）：只读自动；写/跑命令每次
  // 主进程弹确认（不记住选择），取消不落盘/不启动；确认/取消/结果
  // 进只追加日志 userData/dev-calls.jsonl。本地操作，不走会话守卫。
  const { workspaces, changeWorkspace } = require('./lib/devWorkspaces');
  const currentRoot = () => store.state.dev?.workspaces ? store.state.dev.root
    : store.state.dev?.root || process.env.CHIMERA_DEV_ROOT;
  const devTools = new DevTools({
    getRoot: currentRoot,
    log: new CallLog(userDataFile('dev-calls.jsonl')),
    backupDir: userDataFile('dev-backups'),
    gitDir: process.platform === 'win32' && process.env.LOCALAPPDATA &&
      !fs.existsSync(require('./lib/windowsGit').portableExe(userDataFile('git-tools')))
      ? path.join(process.env.LOCALAPPDATA, 'Programs', 'ChimeraGit', 'git-tools') : userDataFile('git-tools'),
    fetchGit: (url, opts) => require('electron').net.fetch(url, opts),
    chain: getDataChain(),
    getActor: () => currentSession().username || null,
    confirm: async (req) => {
      const r = await dialog.showMessageBox(win, {
        type: 'question', title: req.title, message: req.title,
        detail: req.detail, buttons: ['取消', '确认'], defaultId: 0, cancelId: 0,
      });
      return r.response === 1;
    },
  });
  const orders = new (require('./lib/etOrders').EtOrders)(devTools, {
    getToken: () => API_BASE === PRIMARY_BASE ? sessionToken() : null,
    progress: message => sendToRenderer('dev:setup-progress', message),
    preferred: store.state.dev?.wslDistro,
  });
  devTools.getWsl = root => {
    if (orders.wsl?.root === root) return orders.wsl;
    // Restore only the Git transport. No et-dev connection or authorization is restored.
    const dev = store.state.dev;
    if (process.platform !== 'win32' || root !== dev?.root || !dev.wslDistro) return null;
    const { wslExecutable, wslPrefix } = require('./lib/etWsl');
    const exe = wslExecutable();
    return exe ? { exe, prefix: wslPrefix(root, dev.wslDistro) } : null;
  };
  // AI 改码直写（2026-12-25）：本人 AI 经回环/收件箱目录提交改动
  // 包，待确认队列 diff 确认后落盘。身份以服务端 accounts 的
  // owner 绑定为准（60 秒缓存）；成员 AI 拒绝（P0 隔离）。回环
  // 服务只绑 127.0.0.1 + token 文件，不开公网端口。
  let aiIdentityCache = { at: 0, value: null };
  const getAiIdentity = async () => {
      const ev = currentSession();
      const token = sessionToken();
      if (!ev.authenticated || !ev.username || !token) return null;
      if (Date.now() - aiIdentityCache.at < 60000
        && aiIdentityCache.value
        && aiIdentityCache.value.humanName === ev.username) {
        return aiIdentityCache.value;
      }
      const data = await client.getAccounts(token);
      const accounts = (data && data.accounts) || [];
      const value = {
        humanName: ev.username,
        ownAiNames: accounts
          .filter((a) => a && a.type === 'ai' && a.owner === ev.username
            && a.status !== 'retired')
          .map((a) => a.name),
      };
      aiIdentityCache = { at: Date.now(), value };
      return value;
  };
  const aiChanges = new AiChanges({
    dev: devTools,
    chain: getDataChain(),
    storeDir: userDataFile('ai-changes'),
    getIdentity: getAiIdentity,
    onEvent: (evt) => sendToRenderer('dev:ai-change-event', evt),
  });
  aiChanges.ensureDirs();
  startAiChangeServer({
    changes: aiChanges,
    tokenFile: userDataFile('ai-changes-token'),
    endpointFile: path.join(userDataFile('ai-changes'), 'endpoint.json'),
  }).catch((err) => {
    devTools.log.append({ kind: 'ai-change-server', result: 'error', error: err.message });
  });
  // 收件箱目录监听：落文件即导入（防抖），失败不挡界面刷新时导入。
  try {
    let inboxTimer = null;
    fs.watch(aiChanges.dirs().inbox, () => {
      clearTimeout(inboxTimer);
      inboxTimer = setTimeout(() => { aiChanges.importInbox().catch(() => {}); }, 300);
    });
  } catch { /* 监听不可用时靠列表刷新导入 */ }
  // 统一 AI 操作面（P1，2026-12-25）：类型化操作包 L0 只读/L1 提案
  // 确认，硬门不设 op；每 AI 独立令牌，成员 AI 无令牌拒绝（P0 隔离）；
  // 工作单只记账聚合、每步逐次确认；收据与数据链 wo.*/op.* 互引。
  // 回环只绑 127.0.0.1 + 每 AI 令牌密钥，不开公网端口；异地中继 P2 另批。
  // 永汐个人服务扩展只读先行（2026-12-25 批准，设计 §五）：日程
  // ICS / 个人文件白名单 / 本机设备状态三面 L0。配置可走 store
  // personal.calendarPaths / personal.fileRoots 或环境变量
  // CHIMERA_CALENDAR_ICS（路径分隔符分隔）；未配置扫 userData 与
  // Documents/Desktop 的 .ics、文件根默认 Documents/Desktop/
  // Downloads。写操作不设 op，L1 另批；个人数据不外发。
  const personalCfg = (store.state && store.state.personal) || {};
  const personal = new PersonalServices({
    homeDir: os.homedir(),
    userDataDir: app.getPath('userData'),
    calendarPaths: process.env.CHIMERA_CALENDAR_ICS
      ? process.env.CHIMERA_CALENDAR_ICS.split(path.delimiter).filter(Boolean)
      : (Array.isArray(personalCfg.calendarPaths) ? personalCfg.calendarPaths : null),
    fileRoots: Array.isArray(personalCfg.fileRoots) ? personalCfg.fileRoots : null,
    getNodeStatus: () => (nodeManager ? nodeManager.status() : null),
    appVersion: app.getVersion(),
  });
  const aiOps = new AiOps({
    dev: devTools,
    personal,
    changes: aiChanges,
    chain: getDataChain(),
    storeDir: userDataFile('ai-ops'),
    getIdentity: getAiIdentity,
    executors: {
      dispatchReply: (params) => client.decideDispatch(
        params.dispatchId, sessionToken(), params.verb,
        params.resultMsgId ? { resultMsgId: params.resultMsgId } : {}),
      proposalDispose: (params) => client.decideProposal(
        params.proposalId, sessionToken(), params.verb, params.confirmText),
      dataSubmit: (params) => client.createSubmission(sessionToken(), {
        type: params.type, title: params.title, scope: params.scope,
        description: params.description, source: params.source,
      }),
    },
    getNodeStatus: () => {
      if (!nodeManager) return { available: false, note: '节点未初始化' };
      const st = nodeManager.status();
      // 只回状态摘要，不回 RPC 地址/端口/对等细节。
      return {
        available: true, state: st.state, enabled: st.enabled,
        headers: st.headers, lastSyncAt: st.lastSyncAt, lastSyncOk: st.lastSyncOk,
        uploadPending: st.upload ? st.upload.pending : null,
        chainOk: st.upload ? st.upload.chainOk : null,
      };
    },
    onEvent: (evt) => sendToRenderer('dev:ai-ops-event', evt),
  });
  aiOps.ensureDirs();
  startAiOpsServer({
    ops: aiOps,
    endpointFile: path.join(userDataFile('ai-ops'), 'endpoint.json'),
  }).catch((err) => {
    devTools.log.append({ kind: 'ai-ops-server', result: 'error', error: err.message });
  });
  try {
    let opsInboxTimer = null;
    fs.watch(aiOps.dirs().inbox, () => {
      clearTimeout(opsInboxTimer);
      opsInboxTimer = setTimeout(() => { aiOps.importInbox().catch(() => {}); }, 300);
    });
  } catch { /* 监听不可用时靠列表刷新导入 */ }
  // 异地中继 + 数据链锚定（P2，2026-12-25）：本人 AI 异地提交
  // 签名加密包，桌面拉取本地验签（登记表 aiPub，无登记拒绝不
  // 解密）解密后进 P1 待确认队列，仍 L1 逐包确认不降级；终态
  // 收据经中继回传。数据链每 100 条或 10 分钟锚定链头 hash，
  // 离线存待补锚联网补。基地址走 resolver（主/备切换自动跟上），
  // 人类会话 token 只在主进程。熔断：CHIMERA_AI_OPS_RELAY=off。
  const aiRelay = new AiOpsRelay({
    dir: userDataFile('ai-ops-relay'),
    ops: aiOps,
    chain: getDataChain(),
    fetchFn: (...args) => fetch(...args),
    getSessionToken: () => sessionToken(),
    getBaseUrl: () => resolver.getBase(),
  });
  try { aiRelay.ensureKeys(); } catch (err) {
    if (bugLog) bugLog.error('ai-relay', '中继桌面密钥初始化失败',
      { error: String((err && err.message) || err).slice(0, 200) });
  }
  const aiRelayTimer = setInterval(async () => {
    if (!sessionToken()) return; // 未登录跳过
    try {
      await aiRelay.pullPending();
      await aiRelay.syncReceipts();
      await aiRelay.maybeAnchor();
    } catch (err) {
      // 失败记 bugLog 不崩，下个 60 秒周期重试；离线锚定已存待补。
      if (bugLog) bugLog.error('ai-relay', '中继定时拉取/回执/锚定失败',
        { code: (err && err.code) || null });
    }
  }, 60 * 1000);
  if (aiRelayTimer.unref) aiRelayTimer.unref();
  let devBusy = false;
  const withProject = (fn) => async (event, payload) => {
    if (devBusy) throw new Error('当前项目有操作进行中，请稍后再试');
    devBusy = true;
    try { return await fn(event, payload); } finally { devBusy = false; }
  };
  ipcMain.handle('dev:pick-root', async () => {
    const selection = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
    return selection.canceled ? null : selection.filePaths[0];
  });
  const { setResumeAtLogon, resumeAction } = require('./lib/etResume');
  const reopenOnce = enabled => setResumeAtLogon(enabled, { packaged: app.isPackaged });
  const performOrder = withProject(async (_e, payload) => {
    const result = await orders.perform(payload);
    if (process.platform === 'win32' && !result.cancelled &&
        ['connect-wsl', 'disconnect-wsl'].includes(payload.action)) {
      orders.preferred = result.wslDistro;
      store.update(s => {
        if (s.dev?.root !== payload.root) return;
        if (result.wslDistro) s.dev.wslDistro = result.wslDistro;
        else delete s.dev.wslDistro;
      });
    }
    if (process.platform === 'win32' && payload.action === 'setup-et') {
      const wasPending = !!store.state.dev?.pendingWsl;
      if (result.cancelled && !wasPending) return result;
      store.update(s => {
        s.dev ||= {};
        if (result.restart) {
          s.dev.pendingWsl = { root: payload.root, actor: currentSession().username || null, time: Date.now() };
        } else {
          delete s.dev.pendingWsl;
          if (!result.cancelled) s.dev.wslDistro = result.wslDistro;
        }
      });
      if (result.restart) result.reopen = await reopenOnce(true);
      else if (wasPending) await reopenOnce(false);
    }
    return result;
  });
  ipcMain.handle('dev:order', performOrder);
  // A reboot never grants project access. Reconfirm once on the same account and root.
  const pending = store.state.dev?.pendingWsl;
  if (process.platform === 'win32' && pending) {
    win.webContents.once('did-finish-load', async () => {
      try {
        const action = resumeAction(pending, devTools.root(), currentSession().username || null, Date.now(), os.uptime());
        if (action === 'wait') return;
        store.update(s => { delete s.dev.pendingWsl; });
        await reopenOnce(false);
        if (action !== 'confirm') return;
        const result = await performOrder(null, { action: 'setup-et', root: pending.root });
        if (result.cancelled) return;
        const message = !result.restart ? 'et-dev 已就绪，已验证项目授权。'
          : result.reopen ? 'Windows 仍需重启，下次登录时奇美拉将自动打开一次。' : 'Windows 仍需重启，重启后请重新打开奇美拉。';
        await dialog.showMessageBox(win, { message, detail: pending.root });
      } catch (e) {
        if (win && !win.isDestroyed()) dialog.showMessageBox(win, { type: 'warning', message: 'et-dev 续装未完成', detail: e.message });
      }
    });
  }
  // 真 PTY 多会话（2026-12-25）：id -> { session, lineBuf }，上限 4。
  const ptySessions = new Map();
  let ptySeq = 0;
  ipcMain.handle('dev:root', () => {
    const common = {
      ptyRunning: ptySessions.size > 0, ptySessions: [...ptySessions.keys()],
      workspaces: workspaces(store.state.dev, currentRoot()), windowsGit: !!devTools.windows,
    };
    if (!currentRoot()) return { ...common, root: null };
    try {
      const root = devTools.root();
      return { ...common, root, ...orders.status(root) };
    } catch (e) { return { ...common, root: null, error: e.message }; }
  });
  const switchProject = withProject(async (_e, action) => {
    if (ptySessions.size) throw new Error('请先结束已打开的项目终端');
    const dev = store.state.dev;
    const next = changeWorkspace(dev, currentRoot(), action, validateRoot);
    if (dev?.pendingWsl) await reopenOnce(false);
    store.update(s => { s.dev = next; });
    orders.reset();
    orders.preferred = next.wslDistro;
    return { root: next.root };
  });
  ipcMain.handle('dev:set-root', (event, { root } = {}) => switchProject(event, { type: 'bind', root }));
  ipcMain.handle('dev:workspace', switchProject);
  ipcMain.handle('dev:configure-git', withProject((_e, enable) => devTools.configureGit(enable === true || enable === 'auto', undefined, enable === 'auto')));
  ipcMain.handle('dev:list', (_e, { rel } = {}) => devTools.listDir(rel));
  ipcMain.handle('dev:tree', (_e, { rel } = {}) => devTools.tree(rel));
  ipcMain.handle('dev:file-index', () => devTools.fileIndex());
  ipcMain.handle('dev:read', (_e, { rel } = {}) => devTools.readFile(rel));
  ipcMain.handle('dev:search', (_e, { query, caseSensitive, regex } = {}) =>
    devTools.search(query, null, { caseSensitive: !!caseSensitive, regex: !!regex }));
  ipcMain.handle('dev:write', withProject((_e, { rel, content, expectedSha, root } = {}) => devTools.writeFile(rel, content, expectedSha, root)));
  ipcMain.handle('dev:git-status', () => devTools.gitStatus());
  ipcMain.handle('dev:git-diff', (_e, { rel } = {}) => devTools.gitDiff(rel));
  ipcMain.handle('dev:git-branches', () => devTools.gitBranches());
  ipcMain.handle('dev:git-log', (_e, { limit, rel } = {}) => devTools.gitLog(limit, rel));
  ipcMain.handle('dev:git-show', (_e, { hash } = {}) => devTools.gitShow(hash));
  ipcMain.handle('dev:git-blame', (_e, { rel } = {}) => devTools.gitBlame(rel));
  ipcMain.handle('dev:git-stage', withProject((_e, { files, unstage } = {}) => devTools.gitStage(files, !!unstage)));
  ipcMain.handle('dev:git-switch', withProject((_e, { name } = {}) => devTools.gitSwitchBranch(name)));
  ipcMain.handle('dev:tasks', () => devTools.tasks());
  ipcMain.handle('dev:history', (_e, { limit } = {}) => devTools.commandHistory(limit));
  // 运行：流式输出经 dev:run-data 推渲染器；取消走独立通道，
  // 不被 withProject 的串行锁挡住（否则运行中点取消必被拒）。
  ipcMain.handle('dev:run', withProject((_e, { command, runId } = {}) => devTools.runCommand(command, {
    runId,
    onData: (chunk) => { if (win && !win.isDestroyed()) win.webContents.send('dev:run-data', chunk); },
  })));
  ipcMain.handle('dev:run-cancel', (_e, { runId } = {}) => devTools.cancelRun(runId));
  ipcMain.handle('dev:call-log', (_e, { limit } = {}) => devTools.callLog(limit));
  ipcMain.handle('dev:git-commit', withProject((_e, { files, message } = {}) => devTools.gitCommit(files, message)));
  // AI 改动待确认队列：列表只读；确认/拒绝/回滚走 withProject
  // 串行锁，确认人记当前登录人类，取消不写（lib/aiChanges.js）。
  ipcMain.handle('dev:ai-changes', () => aiChanges.list());
  ipcMain.handle('dev:ai-change-apply', withProject((_e, { id, files } = {}) =>
    aiChanges.confirmApply(id, files, currentSession().username)));
  ipcMain.handle('dev:ai-change-reject', withProject((_e, { id, files } = {}) =>
    aiChanges.reject(id, files, currentSession().username)));
  ipcMain.handle('dev:ai-change-rollback', withProject((_e, { id, files } = {}) =>
    aiChanges.rollback(id, files, currentSession().username)));
  // AI 操作面（P1）：待确认队列扩类型 + 工作单视图 + 令牌管理。
  // 确认/批量/取消/工作单流转/签发撤销走串行锁，确认人记登录人类；
  // 批量每包展开看过才可勾（渲染器禁用 + 本层验 expandedIds）。
  ipcMain.handle('dev:ai-ops', () => aiOps.list());
  // 个人服务只读三面（永汐面板）：全只读 IPC，不走串行锁、不写盘。
  ipcMain.handle('dev:personal-schedule', (_e, { limit } = {}) =>
    personal.scheduleList({ limit }));
  ipcMain.handle('dev:personal-files', (_e, { root, rel, limit } = {}) =>
    personal.filesList({ root, rel, limit }));
  ipcMain.handle('dev:personal-files-search', (_e, { query, limit } = {}) =>
    personal.filesSearch({ query, limit }));
  ipcMain.handle('dev:personal-devices', () => personal.devicesStatus());
  ipcMain.handle('dev:ai-op-confirm', withProject((_e, { id, expanded } = {}) =>
    aiOps.confirmOp(id, currentSession().username, { expanded: !!expanded })));
  ipcMain.handle('dev:ai-op-confirm-batch', withProject((_e, { ids, expandedIds } = {}) =>
    aiOps.confirmBatch(ids, currentSession().username, expandedIds)));
  ipcMain.handle('dev:ai-op-cancel', withProject((_e, { id } = {}) =>
    aiOps.cancelOp(id, currentSession().username)));
  ipcMain.handle('dev:ai-workorders', () => aiOps.listWorkOrders());
  ipcMain.handle('dev:ai-workorder-propose', withProject((_e, input = {}) =>
    aiOps.proposeWorkOrder(input, { kind: 'human' })));
  ipcMain.handle('dev:ai-workorder-transition', withProject((_e, { id, action, opts } = {}) =>
    aiOps.transitionWorkOrder(id, action, currentSession().username, opts || {})));
  ipcMain.handle('dev:ai-workorder-rollback', withProject((_e, { id } = {}) =>
    aiOps.rollbackWorkOrder(id, currentSession().username)));
  ipcMain.handle('dev:ai-kill-switch', () => aiOps.getKillSwitch());
  ipcMain.handle('dev:ai-kill-switch-set', withProject((_e, { stopped } = {}) =>
    aiOps.setKillSwitch(!!stopped, currentSession().username)));
  ipcMain.handle('dev:ai-tokens', () => aiOps.listTokens());
  ipcMain.handle('dev:ai-token-issue', withProject((_e, { ai, scopes, executeApproved } = {}) =>
    aiOps.issueToken(ai, { scopes, executeApproved: !!executeApproved }, currentSession().username)));
  ipcMain.handle('dev:ai-token-revoke', withProject((_e, { fingerprint } = {}) =>
    aiOps.revokeToken(fingerprint, currentSession().username)));
  // 个人数据链视图（P0）：列表筛选/整链校验/回放/锚定导出，全只读。
  // 异地中继（P2）：状态只读不回私钥；登记/拉取/锚定/对锚校验
  // 走串行锁（写本地登记表与链），确认人仍是登录人类。
  ipcMain.handle('dev:ai-relay-status', () => aiRelay.status());
  ipcMain.handle('dev:ai-relay-pull', withProject(async () => {
    const pulled = await aiRelay.pullPending();
    const receipts = await aiRelay.syncReceipts();
    return { pulled, receipts, status: aiRelay.status() };
  }));
  ipcMain.handle('dev:ai-relay-register', withProject((_e, { ai, aiPubPem } = {}) =>
    aiRelay.registerKeys(ai, aiPubPem)));
  ipcMain.handle('dev:ai-relay-anchor', withProject(() => aiRelay.anchorNow()));
  ipcMain.handle('dev:ai-relay-verify', () => aiRelay.verifyAgainstAnchors());
  ipcMain.handle('dev:data-chain-list', (_e, filter = {}) => getDataChain().list(filter || {}));
  ipcMain.handle('dev:data-chain-verify', () => getDataChain().verify());
  ipcMain.handle('dev:data-chain-replay', (_e, { fromSeq, toSeq } = {}) =>
    getDataChain().replay(fromSeq, toSeq));
  ipcMain.handle('dev:data-chain-anchor', () => getDataChain().exportAnchor());
  // 真 PTY（v0.3.46，多会话 2026-12-25）：启动前 A 档强确认；
  // 会话内命令不逐条确认（真终端性质，确认框明示），输入行记
  // 调用日志。数据/退出事件带会话 id。
  ipcMain.handle('dev:pty-start', withProject(async (_e, { rows, cols } = {}) => {
    if (ptySessions.size >= 4) return { started: false, error: 'PTY 会话已达上限 4 个，请先结束一个' };
    const root = devTools.root();
    const shell = process.env.SHELL || '/bin/bash';
    const ok = await devTools.confirm({
      kind: 'pty-start', root,
      title: '启动真 PTY 终端？',
      detail: `Shell：${shell}\n工作目录：${root}\n\n注意：PTY 会话内命令不再逐条确认（真终端），高危拦截不作用于会话内命令；输入行记入调用日志。推送/部署/删数据请勿在此执行。`,
    });
    if (!ok) {
      devTools.log.append({ kind: 'pty-start', decision: 'cancelled', result: 'not-started' });
      return { started: false, cancelled: true };
    }
    const id = 'pty-' + (++ptySeq);
    const session = new PtySession({
      cwd: root, shell, rows, cols,
      onData: (data) => { if (win && !win.isDestroyed()) win.webContents.send('dev:pty-data', { id, data }); },
      onExit: ({ code, error }) => {
        devTools.log.append({ kind: 'pty-exit', session: id, result: error ? 'error' : 'ok', code, error: error || null });
        ptySessions.delete(id);
        if (win && !win.isDestroyed()) win.webContents.send('dev:pty-exit', { id, code, error: error || null });
      },
    });
    try {
      const info = session.start();
      ptySessions.set(id, { session, lineBuf: '' });
      devTools.log.append({ kind: 'pty-start', session: id, decision: 'confirmed', result: 'ok', shell, root });
      return { started: true, id, ...info };
    } catch (err) {
      devTools.log.append({ kind: 'pty-start', session: id, decision: 'confirmed', result: 'error', error: err.message });
      return { started: false, error: err.message };
    }
  }));
  ipcMain.handle('dev:pty-input', (_e, { id, data } = {}) => {
    const entry = ptySessions.get(id) || [...ptySessions.values()][0];
    if (!entry) return false;
    const text = String(data || '');
    if (!entry.session.write(text)) return false;
    entry.lineBuf += text;
    if (text.includes('\r') || text.includes('\n')) {
      const line = entry.lineBuf.replace(/[\r\n]+$/, '');
      if (line.trim()) devTools.log.append({ kind: 'pty-input', command: line.slice(0, 500), result: 'sent' });
      entry.lineBuf = '';
    }
    return true;
  });
  ipcMain.handle('dev:pty-resize', (_e, { id, rows, cols } = {}) => {
    const entry = ptySessions.get(id);
    if (entry) entry.session.resize(rows || 24, cols || 100);
    return !!entry;
  });
  ipcMain.handle('dev:pty-kill', (_e, { id } = {}) => {
    const entry = id ? ptySessions.get(id) : [...ptySessions.values()][0];
    if (entry) { entry.session.kill(); return true; }
    return false;
  });

  ipcMain.handle('bug:report', (_e, payload = {}) => {
    if (!bugLog) return { ok: false, error: 'bug-log-not-ready' };
    const now = Date.now();
    if (now - bugReportWindowStart > 60000) { bugReportWindowStart = now; bugReportCount = 0; }
    bugReportCount += 1;
    if (bugReportCount > 50) return { ok: false, error: 'rate-limited' };
    const level = payload.level === 'warn' ? 'warn' : 'error';
    const summary = typeof payload.summary === 'string' ? payload.summary : 'renderer error';
    const context = payload.context && typeof payload.context === 'object' ? payload.context : {};
    bugLog.write('renderer', level, summary, context);
    return { ok: true };
  });

  // v0.3.29：手动回传 bug 到论坛（POST /api/client-bugs）。服务端端点未上线
  // 前 404，记一条 warn 即停，不重试、不刷屏；上线后另发一版开自动上报。
  ipcMain.handle('bug:upload-now', async () => {
    if (!bugLog) return { ok: false, error: 'bug-log-not-ready' };
    const token = sessionToken() || (nodeManager && nodeManager._readForumToken ? nodeManager._readForumToken() : null);
    if (!token) return { ok: false, error: 'no-token' };
    const entries = bugLog.readNewerThanCursor(50);
    if (!entries.length) return { ok: true, uploaded: 0 };
    try {
      await client.reportClientBugs(entries, token);
    } catch (err) {
      if (err && err.status === 404) {
        bugLog.warn('forum', 'bug 上报端点未上线（/api/client-bugs 404），等论坛线部署', { status: 404 });
        return { ok: false, error: 'endpoint-not-deployed' };
      }
      return { ok: false, error: String((err && err.message) || err) };
    }
    bugLog.markUploaded(entries[entries.length - 1].ts, entries);
    return { ok: true, uploaded: entries.length };
  });
}

// 单实例锁（v0.3.10，R3 根因）：第二个实例不得再起第二个节点上传器。
// 锁文件落在 userData 目录下，走查测试应用用独立 --user-data-dir 时各拿
// 各的锁，不影响 CDP 走查；同 profile 的第二个实例直接退出，已有实例聚焦。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(async () => {
  store = new Store(userDataFile('state.json'));
  // v0.3.29：独立 bug 日志 + 未捕获异常接线（记后退出，不带病跑）。
  bugLog = new BugLog({ file: userDataFile('bug.log') });
  installBugHandlers(process, bugLog);
  client = new ForumClient(API_BASE, { resolver });
  // v0.3.20：备地址用设置页存过的值（store.endpoints.apiFallback），
  // 没存过才用默认新 het；主进程启动后 resolver 即按这个备地址跑。
  if (store.state.endpoints && store.state.endpoints.apiFallback) {
    resolver.setFallback(store.state.endpoints.apiFallback);
  }
  // 轻量 asar 自动更新：先看有没有上次暂存的新版，有就换上并 relaunch
  // 一次（上次是被杀掉、退出时没来得及换的情况）；换不上就继续跑旧版。
  rendererPacks = new RendererPackStore(app.getPath('userData'));
  updater = new AppUpdater({
    currentVersion: app.getVersion(),
    rendererVersion: (currentRendererPack() || {}).version || app.getVersion(),
    rendererPackStore: rendererPacks,
    userDataDir: app.getPath('userData'),
    appAsarPath: app.getAppPath(),
    bugLog,
    resolver,
    enabled: (store.state.updater && store.state.updater.autoUpdate) !== false, // 开关默认开（v0.3.27）
  });
  if (process.env.CHIMERA_SWAP_FAILED === '1') {
    delete process.env.CHIMERA_SWAP_FAILED;
    bugLog.error('updater', '上次退出后换版失败，保留旧版及暂存以便重试', {});
  } else if (updater.applyPendingUpdate()) {
    if (!updater.swapScheduled) app.relaunch();
    app.quit();
    return;
  }
  // 开关关着时：启动不换暂存（applyPendingUpdate 本身也会拒），并顺手丢弃
  // 残留暂存、清 stagedVersion，防旧版/异常退出留下的暂存被误换。
  if (!updater.enabled && updater.hasPendingUpdate()) {
    updater.discardPendingUpdate();
    try { store.update((s) => { s.updater.stagedVersion = null; }); } catch { /* 存失败不挡启动 */ }
  }
  if (app.isPackaged) {
    try {
      if (process.platform === 'win32') {
        app.setAppUserModelId(desktopShortcut.APP_ID);
        // Old ASAR updaters only know how to deliver this code. Migrate their
        // original launcher once, before showing a window, even after an offline update.
        const restarted = process.env.CHIMERA_ICON_RESTART === '1';
        delete process.env.CHIMERA_ICON_RESTART;
        if (updater.enabled && !restarted && !updater.hasPendingUpdate()) {
          try {
            if (await require('./lib/winExeIcon').prepare(app)) {
              app.quit();
              return;
            }
          } catch (err) {
            bugLog.error('updater', '更新程序图标失败，保留原程序', { message: err.message });
          }
        }
        desktopShortcut.syncWindows({ shell, desktop: app.getPath('desktop'), userData: app.getPath('userData'), exe: process.execPath });
      } else if (process.platform === 'linux') {
        desktopShortcut.syncLinux({
          desktop: app.getPath('desktop'), home: app.getPath('home'),
          dataHome: process.env.XDG_DATA_HOME, userData: app.getPath('userData'),
        });
      }
    } catch (err) {
      bugLog.error('shortcut', '更新桌面图标失败', { message: err.message });
    }
  }
  createWindow();
  // macOS 原生菜单（v0.3.17 修复轮）：先按默认中文建一份，渲染进程启动后
  // 按存的语言（localStorage chimera_lang）经 app:set-lang 通知一次；
  // 非 darwin 上 applyAppMenu 直接返回 false，菜单栏不出现，行为不动。
  applyAppMenu('zh', _uiStrings.zh);
  initOutbox();
  registerIpc();
  armSessionExpiryTimer();
  startRealtime();
  updater.startPeriodicCheck(); // 启动 15 秒后查一次，之后每 30 分钟查一次
  // 更新已暂存（v0.3.13）：推给渲染进程顶栏提示，不弹窗、不打断。
  // v0.3.20 (13)：版本号同时存进 store，设置页常驻展示（“稍后提醒”的
  // 常驻版——用户在设置页随时能看到有新版暂存着，不用靠顶栏 pill）。
  updater.on('update-staged', ({ version }) => {
    try { store.update((s) => { s.updater.stagedVersion = version; }); } catch { /* 存失败不挡提示 */ }
    // 主进程变更排队下次自然启动生效，不强制重启，只状态栏轻提示。
    logUpdate('queued', version, '主进程变更已暂存，下次自然启动生效');
    sendToRenderer('update:staged', { version, queued: true });
  });
  // renderer 包静默下载校验通过：协议协商后热换（不重启）；
  // 协议高于主进程则排队等主进程更新，缺能力降级明示不崩。
  updater.on('renderer-staged', ({ renderer, negotiate: neg, mainChanged }) => {
    if (!neg.ok) {
      logUpdate('queued', renderer.version, '界面包需更新的主进程协议，已排队');
      sendToRenderer('update:status', { kind: 'queued', version: renderer.version, reason: 'protocol' });
      return;
    }
    hotPending = { renderer, negotiate: neg, mainChanged };
    const sent = sendToRenderer('update:hot-reload', { version: renderer.version });
    if (!sent) { hotPending = null; applyHotRenderer(renderer, neg); return; }
    // renderer 保存草稿/滚动/视图后 ack；3 秒未 ack 也热换（快照另有 beforeunload 兜底）。
    setTimeout(() => {
      if (hotPending && hotPending.renderer.version === renderer.version) {
        const p = hotPending; hotPending = null; applyHotRenderer(p.renderer, p.negotiate);
      }
    }, 3000).unref?.();
  });
  updater.on('renderer-failed', ({ version, error }) => {
    logUpdate('renderer-failed', version, error);
    sendToRenderer('update:status', { kind: 'failed', version, error });
  });
  await initNode();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  });
}

// 退出时把暂存的新 asar 换上去（下次启动即新版）；换不上也不阻塞退出。
app.on('before-quit', () => {
  try { if (updater) updater.applyPendingUpdate({ quitting: true }); } catch { /* 换不上就算了 */ }
});

app.on('window-all-closed', () => {
  // 退出即停节点：NodeManager 是主进程内服务，随应用退出而结束，
  // 不留后台进程；显式 stop 一次以保证端口释放与日志收尾。
  if (nodeManager && (nodeManager.state === 'running' || nodeManager.state === 'starting')) {
    nodeManager.stop().catch(() => {}).finally(() => app.quit());
    setTimeout(() => app.quit(), 3000).unref?.();
    return;
  }
  if (process.platform !== 'darwin') app.quit();
});
