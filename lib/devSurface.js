'use strict';
/**
 * lib/devSurface.js — 开发面（总控面）主进程注册（P3 第 2 期步骤 1 拆出）。
 *
 * 原 main.js 内的开发 require / 实例化 / IPC 注册 / 回环服务启动 /
 * 数据链钩子整段迁入，行为零变化。社区 flavor 构建以
 * lib/devSurface.stub.js 同名替换本文件（步骤 5 接线），社区包
 * 物理不含本文件与下列开发模块。ctx 由 main.js 注入，见 main.js
 * devCtx()。本文件在 flavor-manifest.json devFiles 清单内。
 */
const fs = require('fs');
const path = require('path');
const { DevTools, CallLog, validateRoot } = require('./devTools');
const { AiChanges, startAiChangeServer } = require('./aiChanges');
const { AiOps, startAiOpsServer } = require('./aiOps');
const { AiOpsRelay } = require('./aiOpsRelay');
const { DataChain } = require('./dataChain');
const etLive = require('./etLive');
const { PtySession } = require('./ptyBridge');

let chainCtx = null;
let dataChain = null;
function getDataChain() {
  if (!dataChain) dataChain = new DataChain({ dir: chainCtx.userDataFile('datachain') });
  return dataChain;
}

// 数据链事件钩子：main.js 社区路径（dispatch/proposal 裁决）经此
// 记录；社区桩返回空操作，社区路径不感知数据链存在。
function createChainEvent(ctx) {
  chainCtx = ctx;
  function chainEventImpl(op, target, payload, result) {
  try {
    const name = ctx.currentSession().username || null;
    getDataChain().append({
      actor: { name: name || 'unknown', kind: name ? 'human' : 'unknown' },
      op, target, payload,
      confirm: { by: name, method: 'ui' },
      result,
    });
  } catch (e) {
    if (ctx.getBugLog()) ctx.getBugLog().error('data-chain', '数据链事件写入失败', { op, code: e.code || null });
  }
  }
  return chainEventImpl;
}

// 开发向 API（收据/dispatch 入口/et:live）：与原注册位置同序调用。
function registerApi(ctx) {
  ctx.apiHandle('api:dispatch-anchor-status', () => ctx.client().getDispatchAnchorStatus(ctx.sessionToken()));
  ctx.apiHandle('api:approval-receipts', () => ctx.client().getApprovalReceipts(ctx.sessionToken()));
  // AI 开发入口（v0.3.46）：建 dispatch 给群内 AI，界面确认后才调。
  ctx.apiHandle('api:create-dispatch', async (_e, { groupId, toName, instruction } = {}) => {
    const payload = {
      groupId, toName,
      instructionHash: ctx.sha256Hex(String(instruction || '')),
    };
    try {
      const r = await ctx.client().createDispatch(groupId, ctx.sessionToken(), { toName, instruction });
      const rid = r && (r.id || (r.dispatch && r.dispatch.id));
      ctx.chainEvent('dispatch.create', String(toName || ''), payload,
        { status: 'ok', receiptId: rid ? String(rid) : undefined });
      return r;
    } catch (e) {
      ctx.chainEvent('dispatch.create', String(toName || ''), payload,
        { status: 'error', code: e.code || String(e.status || '') });
      throw e;
    }
  });
  // 链头/中继 live 探针（v0.3.45，只读）：RPC 与 ctx.getNodeManager() 同源
  // 配置；论坛主/备 health + 本机 relay 可达性。relay 探针地址取
  // 配置项 endpoints.relayLocal（null = 默认 127.0.0.1:7676/readyz，
  // 见 lib/etLive.js），探不到显式不可达、不回退旧端口。relay
  // 版本/队列仍未接显未接；待批卡走只读凭证（见下）。
  ctx.ipcMain.handle('et:live', async () => {
    const rpc = ctx.getNodeManager() ? ctx.getNodeManager().getL2Rpc() : null;
    const relayLocal = (ctx.store().state.endpoints && ctx.store().state.endpoints.relayLocal) || null;
    // 待批卡只读凭证：userData/relay-readonly-token（0600，relay
    // 签发后人工放置；桌面不自发）。只在主进程读，渲染层只拿到
    // 白名单 payload，永远不见凭证。无文件 = 未接，不造数。
    let readonlyToken = null;
    try {
      readonlyToken = fs.readFileSync(ctx.userDataFile('relay-readonly-token'), 'utf8').trim() || null;
    } catch { readonlyToken = null; }
    const [chain, relay, pending] = await Promise.all([
      etLive.chainHeads(rpc),
      etLive.relayProbes({
        primary: ctx.resolver.primary,
        fallback: ctx.resolver.fallback,
        relayLocal,
      }),
      etLive.pendingCards({ relayLocal, token: readonlyToken }),
    ]);
    return { chain, relay, pending };
  });
}

// 开发面实例化 + IPC 注册 + 回环服务（原 registerIpc 尾段）。
function register(ctx) {
  // EternaTide 工具（v0.3.44，A 档）：只读自动；写/跑命令每次
  // 主进程弹确认（不记住选择），取消不落盘/不启动；确认/取消/结果
  // 进只追加日志 userData/dev-calls.jsonl。本地操作，不走会话守卫。
  const devTools = new DevTools({
    getRoot: () => (ctx.store().state.dev && ctx.store().state.dev.root)
      || process.env.CHIMERA_DEV_ROOT,
    log: new CallLog(ctx.userDataFile('dev-calls.jsonl')),
    backupDir: ctx.userDataFile('dev-backups'),
    chain: getDataChain(),
    getActor: () => ctx.currentSession().username || null,
    confirm: async (req) => {
      const r = await ctx.dialog.showMessageBox(ctx.getWin(), {
        type: 'question', title: req.title, message: req.title,
        detail: req.detail, buttons: ['取消', '确认'], defaultId: 0, cancelId: 0,
      });
      return r.response === 1;
    },
  });
  const orders = new (require('./lib/etOrders').EtOrders)(devTools);
  // AI 改码直写（2026-12-25）：本人 AI 经回环/收件箱目录提交改动
  // 包，待确认队列 diff 确认后落盘。身份以服务端 accounts 的
  // owner 绑定为准（60 秒缓存）；成员 AI 拒绝（P0 隔离）。回环
  // 服务只绑 127.0.0.1 + token 文件，不开公网端口。
  let aiIdentityCache = { at: 0, value: null };
  const getAiIdentity = async () => {
      const ev = ctx.currentSession();
      const token = ctx.sessionToken();
      if (!ev.authenticated || !ev.username || !token) return null;
      if (Date.now() - aiIdentityCache.at < 60000
        && aiIdentityCache.value
        && aiIdentityCache.value.humanName === ev.username) {
        return aiIdentityCache.value;
      }
      const data = await ctx.client().getAccounts(token);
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
    storeDir: ctx.userDataFile('ai-changes'),
    getIdentity: getAiIdentity,
    onEvent: (evt) => ctx.sendToRenderer('dev:ai-change-event', evt),
  });
  aiChanges.ensureDirs();
  startAiChangeServer({
    changes: aiChanges,
    tokenFile: ctx.userDataFile('ai-changes-token'),
    endpointFile: path.join(ctx.userDataFile('ai-changes'), 'endpoint.json'),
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
  const aiOps = new AiOps({
    dev: devTools,
    changes: aiChanges,
    chain: getDataChain(),
    storeDir: ctx.userDataFile('ai-ops'),
    getIdentity: getAiIdentity,
    executors: {
      dispatchReply: (params) => ctx.client().decideDispatch(
        params.dispatchId, ctx.sessionToken(), params.verb,
        params.resultMsgId ? { resultMsgId: params.resultMsgId } : {}),
      proposalDispose: (params) => ctx.client().decideProposal(
        params.proposalId, ctx.sessionToken(), params.verb, params.confirmText),
      dataSubmit: (params) => ctx.client().createSubmission(ctx.sessionToken(), {
        type: params.type, title: params.title, scope: params.scope,
        description: params.description, source: params.source,
      }),
    },
    getNodeStatus: () => {
      if (!ctx.getNodeManager()) return { available: false, note: '节点未初始化' };
      const st = ctx.getNodeManager().status();
      // 只回状态摘要，不回 RPC 地址/端口/对等细节。
      return {
        available: true, state: st.state, enabled: st.enabled,
        headers: st.headers, lastSyncAt: st.lastSyncAt, lastSyncOk: st.lastSyncOk,
        uploadPending: st.upload ? st.upload.pending : null,
        chainOk: st.upload ? st.upload.chainOk : null,
      };
    },
    onEvent: (evt) => ctx.sendToRenderer('dev:ai-ops-event', evt),
  });
  aiOps.ensureDirs();
  startAiOpsServer({
    ops: aiOps,
    endpointFile: path.join(ctx.userDataFile('ai-ops'), 'endpoint.json'),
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
    dir: ctx.userDataFile('ai-ops-relay'),
    ops: aiOps,
    chain: getDataChain(),
    fetchFn: (...args) => fetch(...args),
    getSessionToken: () => ctx.sessionToken(),
    getBaseUrl: () => ctx.resolver.getBase(),
  });
  try { aiRelay.ensureKeys(); } catch (err) {
    if (ctx.getBugLog()) ctx.getBugLog().error('ai-relay', '中继桌面密钥初始化失败',
      { error: String((err && err.message) || err).slice(0, 200) });
  }
  const aiRelayTimer = setInterval(async () => {
    if (!ctx.sessionToken()) return; // 未登录跳过
    try {
      await aiRelay.pullPending();
      await aiRelay.syncReceipts();
      await aiRelay.maybeAnchor();
    } catch (err) {
      // 失败记 ctx.getBugLog() 不崩，下个 60 秒周期重试；离线锚定已存待补。
      if (ctx.getBugLog()) ctx.getBugLog().error('ai-relay', '中继定时拉取/回执/锚定失败',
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
  ctx.ipcMain.handle('dev:pick-root', async () => {
    const selection = await ctx.dialog.showOpenDialog(ctx.getWin(), { properties: ['openDirectory'] });
    return selection.canceled ? null : selection.filePaths[0];
  });
  ctx.ipcMain.handle('dev:order', withProject((_e, payload) => orders.perform(payload)));
  // 真 PTY 多会话（2026-12-25）：id -> { session, lineBuf }，上限 4。
  const ptySessions = new Map();
  let ptySeq = 0;
  ctx.ipcMain.handle('dev:root', () => {
    try {
      return {
        root: devTools.root(), ptyRunning: ptySessions.size > 0,
        ptySessions: [...ptySessions.keys()], hasCli: !!orders.locate(),
      };
    } catch (e) { return { root: null, error: e.message, ptySessions: [...ptySessions.keys()] }; }
  });
  ctx.ipcMain.handle('dev:set-root', (_e, { root } = {}) => {
    // 校验先行：非法/越界抛错不写 store，原绑定不变（负向项）。
    if (devBusy || ptySessions.size) throw new Error('请先等待当前操作完成，并结束已打开的项目终端');
    const valid = validateRoot(root);
    orders.reviewed = null;
    ctx.store().update((s) => { s.dev = { ...(s.dev || {}), root: valid }; });
    return { root: devTools.root() };
  });
  ctx.ipcMain.handle('dev:list', (_e, { rel } = {}) => devTools.listDir(rel));
  ctx.ipcMain.handle('dev:tree', (_e, { rel } = {}) => devTools.tree(rel));
  ctx.ipcMain.handle('dev:file-index', () => devTools.fileIndex());
  ctx.ipcMain.handle('dev:read', (_e, { rel } = {}) => devTools.readFile(rel));
  ctx.ipcMain.handle('dev:search', (_e, { query, caseSensitive, regex } = {}) =>
    devTools.search(query, null, { caseSensitive: !!caseSensitive, regex: !!regex }));
  ctx.ipcMain.handle('dev:write', withProject((_e, { rel, content, expectedSha, root } = {}) => devTools.writeFile(rel, content, expectedSha, root)));
  ctx.ipcMain.handle('dev:git-status', () => devTools.gitStatus());
  ctx.ipcMain.handle('dev:git-diff', (_e, { rel } = {}) => devTools.gitDiff(rel));
  ctx.ipcMain.handle('dev:git-branches', () => devTools.gitBranches());
  ctx.ipcMain.handle('dev:git-log', (_e, { limit, rel } = {}) => devTools.gitLog(limit, rel));
  ctx.ipcMain.handle('dev:git-show', (_e, { hash } = {}) => devTools.gitShow(hash));
  ctx.ipcMain.handle('dev:git-blame', (_e, { rel } = {}) => devTools.gitBlame(rel));
  ctx.ipcMain.handle('dev:git-stage', withProject((_e, { files, unstage } = {}) => devTools.gitStage(files, !!unstage)));
  ctx.ipcMain.handle('dev:git-switch', withProject((_e, { name } = {}) => devTools.gitSwitchBranch(name)));
  ctx.ipcMain.handle('dev:tasks', () => devTools.tasks());
  ctx.ipcMain.handle('dev:history', (_e, { limit } = {}) => devTools.commandHistory(limit));
  // 运行：流式输出经 dev:run-data 推渲染器；取消走独立通道，
  // 不被 withProject 的串行锁挡住（否则运行中点取消必被拒）。
  ctx.ipcMain.handle('dev:run', withProject((_e, { command, runId } = {}) => devTools.runCommand(command, {
    runId,
    onData: (chunk) => { if (ctx.getWin() && !ctx.getWin().isDestroyed()) ctx.getWin().webContents.send('dev:run-data', chunk); },
  })));
  ctx.ipcMain.handle('dev:run-cancel', (_e, { runId } = {}) => devTools.cancelRun(runId));
  ctx.ipcMain.handle('dev:call-log', (_e, { limit } = {}) => devTools.callLog(limit));
  ctx.ipcMain.handle('dev:git-commit', withProject((_e, { files, message } = {}) => devTools.gitCommit(files, message)));
  // AI 改动待确认队列：列表只读；确认/拒绝/回滚走 withProject
  // 串行锁，确认人记当前登录人类，取消不写（lib/aiChanges.js）。
  ctx.ipcMain.handle('dev:ai-changes', () => aiChanges.list());
  ctx.ipcMain.handle('dev:ai-change-apply', withProject((_e, { id, files } = {}) =>
    aiChanges.confirmApply(id, files, ctx.currentSession().username)));
  ctx.ipcMain.handle('dev:ai-change-reject', withProject((_e, { id, files } = {}) =>
    aiChanges.reject(id, files, ctx.currentSession().username)));
  ctx.ipcMain.handle('dev:ai-change-rollback', withProject((_e, { id, files } = {}) =>
    aiChanges.rollback(id, files, ctx.currentSession().username)));
  // AI 操作面（P1）：待确认队列扩类型 + 工作单视图 + 令牌管理。
  // 确认/批量/取消/工作单流转/签发撤销走串行锁，确认人记登录人类；
  // 批量每包展开看过才可勾（渲染器禁用 + 本层验 expandedIds）。
  ctx.ipcMain.handle('dev:ai-ops', () => aiOps.list());
  ctx.ipcMain.handle('dev:ai-op-confirm', withProject((_e, { id, expanded } = {}) =>
    aiOps.confirmOp(id, ctx.currentSession().username, { expanded: !!expanded })));
  ctx.ipcMain.handle('dev:ai-op-confirm-batch', withProject((_e, { ids, expandedIds } = {}) =>
    aiOps.confirmBatch(ids, ctx.currentSession().username, expandedIds)));
  ctx.ipcMain.handle('dev:ai-op-cancel', withProject((_e, { id } = {}) =>
    aiOps.cancelOp(id, ctx.currentSession().username)));
  ctx.ipcMain.handle('dev:ai-workorders', () => aiOps.listWorkOrders());
  ctx.ipcMain.handle('dev:ai-workorder-propose', withProject((_e, input = {}) =>
    aiOps.proposeWorkOrder(input, { kind: 'human' })));
  ctx.ipcMain.handle('dev:ai-workorder-transition', withProject((_e, { id, action } = {}) =>
    aiOps.transitionWorkOrder(id, action, ctx.currentSession().username)));
  ctx.ipcMain.handle('dev:ai-tokens', () => aiOps.listTokens());
  ctx.ipcMain.handle('dev:ai-token-issue', withProject((_e, { ai, scopes } = {}) =>
    aiOps.issueToken(ai, { scopes }, ctx.currentSession().username)));
  ctx.ipcMain.handle('dev:ai-token-revoke', withProject((_e, { fingerprint } = {}) =>
    aiOps.revokeToken(fingerprint, ctx.currentSession().username)));
  // 个人数据链视图（P0）：列表筛选/整链校验/回放/锚定导出，全只读。
  // 异地中继（P2）：状态只读不回私钥；登记/拉取/锚定/对锚校验
  // 走串行锁（写本地登记表与链），确认人仍是登录人类。
  ctx.ipcMain.handle('dev:ai-relay-status', () => aiRelay.status());
  ctx.ipcMain.handle('dev:ai-relay-pull', withProject(async () => {
    const pulled = await aiRelay.pullPending();
    const receipts = await aiRelay.syncReceipts();
    return { pulled, receipts, status: aiRelay.status() };
  }));
  ctx.ipcMain.handle('dev:ai-relay-register', withProject((_e, { ai, aiPubPem } = {}) =>
    aiRelay.registerKeys(ai, aiPubPem)));
  ctx.ipcMain.handle('dev:ai-relay-anchor', withProject(() => aiRelay.anchorNow()));
  ctx.ipcMain.handle('dev:ai-relay-verify', () => aiRelay.verifyAgainstAnchors());
  ctx.ipcMain.handle('dev:data-chain-list', (_e, filter = {}) => getDataChain().list(filter || {}));
  ctx.ipcMain.handle('dev:data-chain-verify', () => getDataChain().verify());
  ctx.ipcMain.handle('dev:data-chain-replay', (_e, { fromSeq, toSeq } = {}) =>
    getDataChain().replay(fromSeq, toSeq));
  ctx.ipcMain.handle('dev:data-chain-anchor', () => getDataChain().exportAnchor());
  // 真 PTY（v0.3.46，多会话 2026-12-25）：启动前 A 档强确认；
  // 会话内命令不逐条确认（真终端性质，确认框明示），输入行记
  // 调用日志。数据/退出事件带会话 id。
  ctx.ipcMain.handle('dev:pty-start', withProject(async (_e, { rows, cols } = {}) => {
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
      onData: (data) => { if (ctx.getWin() && !ctx.getWin().isDestroyed()) ctx.getWin().webContents.send('dev:pty-data', { id, data }); },
      onExit: ({ code, error }) => {
        devTools.log.append({ kind: 'pty-exit', session: id, result: error ? 'error' : 'ok', code, error: error || null });
        ptySessions.delete(id);
        if (ctx.getWin() && !ctx.getWin().isDestroyed()) ctx.getWin().webContents.send('dev:pty-exit', { id, code, error: error || null });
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
  ctx.ipcMain.handle('dev:pty-input', (_e, { id, data } = {}) => {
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
  ctx.ipcMain.handle('dev:pty-resize', (_e, { id, rows, cols } = {}) => {
    const entry = ptySessions.get(id);
    if (entry) entry.session.resize(rows || 24, cols || 100);
    return !!entry;
  });
  ctx.ipcMain.handle('dev:pty-kill', (_e, { id } = {}) => {
    const entry = id ? ptySessions.get(id) : [...ptySessions.values()][0];
    if (entry) { entry.session.kill(); return true; }
    return false;
  });
}

module.exports = { createChainEvent, registerApi, register };
