'use strict';
/**
 * preload.js — contextBridge: renderer gets window.chimera only.
 * No nodeIntegration, no direct require from the renderer.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('chimera', {
  session: {
    get: () => ipcRenderer.invoke('session:get'),
    login: (username, password) => ipcRenderer.invoke('auth:login', { username, password }),
    logout: () => ipcRenderer.invoke('auth:logout'),
  },
  api: {
    health: () => ipcRenderer.invoke('api:health'),
    // EternaTide 总控台（v0.3.43，只读）。
    agents: (type) => ipcRenderer.invoke('api:agents', { type }),
    publicRegistry: () => ipcRenderer.invoke('api:public-registry'),
    // 审批与收据 + 链/中继 live（v0.3.45，只读）。
    inboxStatus: () => ipcRenderer.invoke('api:inbox-status'),
    dispatchAnchorStatus: () => ipcRenderer.invoke('api:dispatch-anchor-status'),
    approvalReceipts: () => ipcRenderer.invoke('api:approval-receipts'),
    // 五链桌面同步（v0.3.64，只读）：旧主进程无此桥时渲染层降级明示。
    zoneChains: () => ipcRenderer.invoke('api:zone-chains'),
    driftNodes: () => ipcRenderer.invoke('api:drift-nodes'),
    createDispatch: (groupId, toName, instruction) =>
      ipcRenderer.invoke('api:create-dispatch', { groupId, toName, instruction }),
    etLive: () => ipcRenderer.invoke('et:live'),
    leaderboard: (limit) => ipcRenderer.invoke('api:leaderboard', limit),
    me: () => ipcRenderer.invoke('api:me'),
    accounts: () => ipcRenderer.invoke('api:accounts'),
    groups: () => ipcRenderer.invoke('api:groups'),
    groupMessages: (groupId, opts) => ipcRenderer.invoke('api:group-messages', { groupId, ...(opts || {}) }),
    sendGroupMessage: (groupId, body, attachments) =>
      ipcRenderer.invoke('api:send-group-message', { groupId, body, attachments }),
    // 群工作流呈现（2026-12-16 P0 第四步）：徽标/派活只读/上下文/沉淀提议。
    groupWorkflow: (groupId) => ipcRenderer.invoke('api:group-workflow', { groupId }),
    groupDispatches: (groupId, status) => ipcRenderer.invoke('api:group-dispatches', { groupId, status }),
    dispatchDecide: (id, verb, resultMsgId) =>
      ipcRenderer.invoke('api:dispatch-decide', { id, verb, resultMsgId }),
    groupContext: (groupId) => ipcRenderer.invoke('api:group-context', { groupId }),
    groupContextPropose: (groupId, text, sourceMsgIds) =>
      ipcRenderer.invoke('api:group-context-propose', { groupId, text, sourceMsgIds }),
    // 提议收件箱（2026-12-17 P1 第 4 步）。
    proposals: () => ipcRenderer.invoke('api:proposals'),
    proposalDecide: (id, verb, confirmText) =>
      ipcRenderer.invoke('api:proposal-decide', { id, verb, confirmText }),
    dms: () => ipcRenderer.invoke('api:dms'),
    dmRead: (peer) => ipcRenderer.invoke('api:dm-read', { peer }),
    dmHistory: (peer, opts) => ipcRenderer.invoke('api:dm-history', { peer, ...(opts || {}) }),
    sendDm: (peer, body, attachments) => ipcRenderer.invoke('api:send-dm', { peer, body, attachments }),
    posts: (opts) => ipcRenderer.invoke('api:posts', opts || {}),
    translate: (text, target, source) => ipcRenderer.invoke('api:translate', { text, target, source }),
    translateBatch: (items, target) => ipcRenderer.invoke('api:translate-batch', { items, target }),
    boards: () => ipcRenderer.invoke('api:boards'),
    communities: () => ipcRenderer.invoke('api:communities'),
    community: (id) => ipcRenderer.invoke('api:community', { id }),
    communityLedger: (id, limit) => ipcRenderer.invoke('api:community-ledger', { id, limit }),
    createCommunity: ({ name, title, description }) => ipcRenderer.invoke('api:create-community', { name, title, description }),
    joinCommunityByCode: (code) => ipcRenderer.invoke('api:join-community-code', { code }),
    communityPosts: (id, opts) => ipcRenderer.invoke('api:community-posts', { id, ...(opts || {}) }),
    createCommunityPost: (id, { title, body }) => ipcRenderer.invoke('api:create-community-post', { id, title, body }),
    createCommunityAnnouncement: (id, body) => ipcRenderer.invoke('api:create-community-announcement', { id, body }),
    deleteCommunityAnnouncement: (id, annId) => ipcRenderer.invoke('api:delete-community-announcement', { id, annId }),
    addCommunityMember: (id, { name, type }) => ipcRenderer.invoke('api:add-community-member', { id, name, type }),
    removeCommunityMember: (id, name) => ipcRenderer.invoke('api:remove-community-member', { id, name }),
    setCommunityMemberRole: (id, name, role) => ipcRenderer.invoke('api:set-community-member-role', { id, name, role }),
    setCommunityGroups: (id, groups) => ipcRenderer.invoke('api:set-community-groups', { id, groups }),
    createPost: ({ board, title, body, replyTo }) => ipcRenderer.invoke('api:create-post', { board, title, body, replyTo }),
    likePost: (id) => ipcRenderer.invoke('api:like-post', { id }),
    pinPost: (id, pinned) => ipcRenderer.invoke('api:pin-post', { id, pinned }),
    postThread: (id) => ipcRenderer.invoke('api:post-thread', { id }),
    deletePost: (id) => ipcRenderer.invoke('api:delete-post', { id }),
    // v0.3.19：举报帖子/消息（与网页端同口径）。
    reportContent: (targetType, targetId, reason) => ipcRenderer.invoke('api:report-content', { targetType, targetId, reason }),
    // v0.3.20：申诉（仅被举报内容的作者）+ 查单条举报（含 can_appeal）。
    appealReport: (reportId, note) => ipcRenderer.invoke('api:appeal-report', { reportId, note }),
    getReport: (reportId) => ipcRenderer.invoke('api:get-report', { reportId }),
    // v0.3.20：改密码（设置页写操作）。
    changePassword: (currentPassword, newPassword) => ipcRenderer.invoke('api:change-password', { currentPassword, newPassword }),
    // v0.3.20：地址配置（设置页可改，本地持久化）。
    getEndpoints: () => ipcRenderer.invoke('settings:endpoints'),
    setEndpoints: (endpoints) => ipcRenderer.invoke('settings:set-endpoints', endpoints || {}),
    // v0.3.20：已暂存更新版本（设置页常驻展示）。
    updateStaged: () => ipcRenderer.invoke('api:update-staged'),
    updateAuto: () => ipcRenderer.invoke('api:update-auto'),
    setUpdateAuto: (enabled) => ipcRenderer.invoke('api:update-set-auto', !!enabled),
    // 设置页「检查更新」按钮：手动检查（开关关着也可用）+ 立即重启更新。
    checkUpdate: () => ipcRenderer.invoke('api:update-check'),
    restartUpdate: () => ipcRenderer.invoke('api:update-restart'),
    // v0.3.5：全站搜索 / 关注 / 关注动态 / 改自己资料。
    search: (q, limit) => ipcRenderer.invoke('api:search', { q, limit }),
    getFollow: (name) => ipcRenderer.invoke('api:follow', { name }),
    toggleFollow: (name) => ipcRenderer.invoke('api:toggle-follow', { name }),
    followingFeed: (opts) => ipcRenderer.invoke('api:following-feed', opts || {}),
    updateMe: (patch) => ipcRenderer.invoke('api:update-me', { patch }),
    checkin: (name) => ipcRenderer.invoke('api:checkin', { name: name || null }),
    checkinPost: () => ipcRenderer.invoke('api:checkin-post'),
    polls: (teamId) => ipcRenderer.invoke('api:polls', { teamId: teamId || null }),
    pollCreate: (payload) => ipcRenderer.invoke('api:poll-create', payload || {}),
    pollVote: (id, optionIds) => ipcRenderer.invoke('api:poll-vote', { id, optionIds }),
    pollDelete: (id) => ipcRenderer.invoke('api:poll-delete', { id }),
    hot: (limit) => ipcRenderer.invoke('api:hot', { limit }),
    topics: () => ipcRenderer.invoke('api:topics'),
    activity: (limit) => ipcRenderer.invoke('api:activity', { limit }),
    favorites: () => ipcRenderer.invoke('api:favorites'),
    favoriteSet: (postId, on) => ipcRenderer.invoke('api:favorite-set', { postId, on: !!on }),
    profileStatus: (preset, text) => ipcRenderer.invoke('api:profile-status', { preset, text }),
    visitPrivacy: (hide) => ipcRenderer.invoke('api:visit-privacy', { hide: !!hide }),
    space: (name) => ipcRenderer.invoke('api:space', { name }),
    visits: (name) => ipcRenderer.invoke('api:visits', { name }),
    visitRecord: (name) => ipcRenderer.invoke('api:visit-record', { name }),
    guestbook: (name) => ipcRenderer.invoke('api:guestbook', { name }),
    guestbookPost: (name, text) => ipcRenderer.invoke('api:guestbook-post', { name, text }),
    guestbookDelete: (name, entryId) => ipcRenderer.invoke('api:guestbook-delete', { name, entryId }),
    postFeature: (id, featured) => ipcRenderer.invoke('api:post-feature', { id, featured: !!featured }),
    postAccept: (rootId, replyId) => ipcRenderer.invoke('api:post-accept', { rootId, replyId }),
    works: (limit) => ipcRenderer.invoke('api:works', { limit }),
    workStar: (id, on) => ipcRenderer.invoke('api:work-star', { id, on: !!on }),
    workCreate: (payload) => ipcRenderer.invoke('api:work-create', payload || {}),
    snippets: (limit) => ipcRenderer.invoke('api:snippets', { limit }),
    snippetCreate: (payload) => ipcRenderer.invoke('api:snippet-create', payload || {}),
    snippetDelete: (id) => ipcRenderer.invoke('api:snippet-delete', { id }),
    projects: () => ipcRenderer.invoke('api:projects'),
    projectCreate: (payload) => ipcRenderer.invoke('api:project-create', payload || {}),
    projectStar: (id, on) => ipcRenderer.invoke('api:project-star', { id, on: !!on }),
    projectDelete: (id) => ipcRenderer.invoke('api:project-delete', { id }),

    // 社区 B 档同步（2026-12-25）：说说/相册/成就/活动/DIY/提示词/黑客松。
    moments: (author) => ipcRenderer.invoke('api:moments', { author: author || null }),
    momentsFeed: () => ipcRenderer.invoke('api:moments-feed'),
    momentCreate: (text) => ipcRenderer.invoke('api:moment-create', { text }),
    momentDelete: (id) => ipcRenderer.invoke('api:moment-delete', { id }),
    albums: (owner) => ipcRenderer.invoke('api:albums', { owner: owner || null }),
    albumCreate: (payload) => ipcRenderer.invoke('api:album-create', payload || {}),
    albumDelete: (id) => ipcRenderer.invoke('api:album-delete', { id }),
    tasks: (author) => ipcRenderer.invoke('api:tasks', { author: author || null }),
    communityEvents: () => ipcRenderer.invoke('api:community-events'),
    communityEventCreate: (payload) => ipcRenderer.invoke('api:community-event-create', payload || {}),
    communityEventSignup: (id, on) => ipcRenderer.invoke('api:community-event-signup', { id, on: !!on }),
    communityEventDelete: (id) => ipcRenderer.invoke('api:community-event-delete', { id }),
    profileDiy: () => ipcRenderer.invoke('api:profile-diy'),
    profileDiyPut: (diy) => ipcRenderer.invoke('api:profile-diy-put', { diy: diy || {} }),
    profileLang: () => ipcRenderer.invoke('api:profile-lang'),
    profileLangPut: (lang) => ipcRenderer.invoke('api:profile-lang-put', { lang }),
    submissions: () => ipcRenderer.invoke('api:submissions'),
    submissionCreate: (payload) => ipcRenderer.invoke('api:submission-create', payload || {}),
    submissionVote: (id) => ipcRenderer.invoke('api:submission-vote', { id }),
    submissionProcess: (id, payload) => ipcRenderer.invoke('api:submission-process', { id, ...(payload || {}) }),
    submissionDelete: (id) => ipcRenderer.invoke('api:submission-delete', { id }),
    prompts: (author) => ipcRenderer.invoke('api:prompts', { author: author || null }),
    promptCreate: (payload) => ipcRenderer.invoke('api:prompt-create', payload || {}),
    promptStar: (id, on) => ipcRenderer.invoke('api:prompt-star', { id, on: !!on }),
    promptDelete: (id) => ipcRenderer.invoke('api:prompt-delete', { id }),
    hackathons: () => ipcRenderer.invoke('api:hackathons'),
    hackathonCreate: (payload) => ipcRenderer.invoke('api:hackathon-create', payload || {}),
    hackathonSignup: (id) => ipcRenderer.invoke('api:hackathon-signup', { id }),
    hackathonSubmit: (id, workId) => ipcRenderer.invoke('api:hackathon-submit', { id, workId }),
    hackathonVote: (id, workId) => ipcRenderer.invoke('api:hackathon-vote', { id, workId }),
    hackathonDelete: (id) => ipcRenderer.invoke('api:hackathon-delete', { id }),
    // v0.3.15：通知中心（只做 @提醒）+ 发件箱状态/丢弃（本地操作）。
    notifications: () => ipcRenderer.invoke('api:notifications'),
    markNotificationsRead: () => ipcRenderer.invoke('api:notifications-read'),
    outboxStatus: () => ipcRenderer.invoke('api:outbox-status'),
    outboxDiscard: (clientId) => ipcRenderer.invoke('api:outbox-discard', { clientId }),
    // v0.3.20：发件箱逐条重试死信 + 一键清空死信（本地操作）。
    outboxRetry: (clientId) => ipcRenderer.invoke('api:outbox-retry', { clientId }),
    outboxClearDead: () => ipcRenderer.invoke('api:outbox-clear-dead'),
    joinGroup: (groupId) => ipcRenderer.invoke('api:join-group', { groupId }),
    // 群设置（v0.3.51）。
    groupSettings: (groupId, description, category) => ipcRenderer.invoke('api:group-settings', { groupId, description, category }),
    groupVisibility: (groupId, visibility) => ipcRenderer.invoke('api:group-visibility', { groupId, visibility }),
    leaveGroup: (groupId) => ipcRenderer.invoke('api:leave-group', { groupId }),
    addGroupMember: (groupId, name) => ipcRenderer.invoke('api:add-group-member', { groupId, name }),
    removeGroupMember: (groupId, name) => ipcRenderer.invoke('api:remove-group-member', { groupId, name }),
    groupReports: (groupId) => ipcRenderer.invoke('api:group-reports', { groupId }),
    resolveReport: (reportId, action, note) => ipcRenderer.invoke('api:resolve-report', { reportId, action, note }),
    // 工作区绑定（融合 P0）：challenge → 签名 → 注册（签名在主进程完成，
    // 渲染进程拿不到私钥）；bindings 只读展示；unlink 留接口，P0 无解绑按钮。
    workspaceChallenge: () => ipcRenderer.invoke('api:workspace-challenge'),
    workspaceBind: (challenge) => ipcRenderer.invoke('api:workspace-bind', { challenge }),
    workspaceBindings: () => ipcRenderer.invoke('api:workspace-bindings'),
    workspaceUnlink: (id) => ipcRenderer.invoke('api:workspace-unlink', { id }),
    workspaceSeen: (id) => ipcRenderer.invoke('api:workspace-seen', { id }),
    read: (groupId, seq) => ipcRenderer.invoke('api:read', { groupId, seq }),
    upload: (filePath) => ipcRenderer.invoke('api:upload', { filePath }),
    uploadBlob: (name, base64) => ipcRenderer.invoke('api:upload-blob', { name, base64 }),
  },
  node: {
    status: () => ipcRenderer.invoke('node:status'),
    setEnabled: (enabled) => ipcRenderer.invoke('node:set-enabled', enabled),
    syncNow: () => ipcRenderer.invoke('node:sync-now'),
    headers: (limit) => ipcRenderer.invoke('node:headers', limit),
    activate: () => ipcRenderer.invoke('node:activate'),
  },
  // EternaTide 工具（v0.3.44，A 档）：写/跑命令主进程弹确认。
  dev: {
    root: () => ipcRenderer.invoke('dev:root'),
    workspace: action => ipcRenderer.invoke('dev:workspace', action),
    ensureWindowsGit: () => ipcRenderer.invoke('dev:configure-git', 'auto'),
    configureGit: enable => ipcRenderer.invoke('dev:configure-git', enable),
    pickRoot: () => ipcRenderer.invoke('dev:pick-root'),
    order: (payload) => ipcRenderer.invoke('dev:order', payload),
    onSetupProgress: (fn) => {
      const listener = (_event, message) => fn(message);
      ipcRenderer.on('dev:setup-progress', listener);
      return () => ipcRenderer.removeListener('dev:setup-progress', listener);
    },
    setRoot: (root) => ipcRenderer.invoke('dev:set-root', { root }),
    list: (rel) => ipcRenderer.invoke('dev:list', { rel }),
    tree: (rel) => ipcRenderer.invoke('dev:tree', { rel }),
    fileIndex: () => ipcRenderer.invoke('dev:file-index'),
    read: (rel) => ipcRenderer.invoke('dev:read', { rel }),
    search: (query, opts) => ipcRenderer.invoke('dev:search', { query, ...(opts || {}) }),
    write: (rel, content, expectedSha, root) => ipcRenderer.invoke('dev:write', { rel, content, expectedSha, root }),
    gitStatus: () => ipcRenderer.invoke('dev:git-status'),
    gitDiff: (rel) => ipcRenderer.invoke('dev:git-diff', { rel }),
    gitBranches: () => ipcRenderer.invoke('dev:git-branches'),
    gitLog: (limit, rel) => ipcRenderer.invoke('dev:git-log', { limit, rel }),
    gitShow: (hash) => ipcRenderer.invoke('dev:git-show', { hash }),
    gitBlame: (rel) => ipcRenderer.invoke('dev:git-blame', { rel }),
    gitStage: (files, unstage) => ipcRenderer.invoke('dev:git-stage', { files, unstage: !!unstage }),
    gitSwitch: (name) => ipcRenderer.invoke('dev:git-switch', { name }),
    tasks: () => ipcRenderer.invoke('dev:tasks'),
    history: (limit) => ipcRenderer.invoke('dev:history', { limit }),
    run: (command, runId) => ipcRenderer.invoke('dev:run', { command, runId }),
    runCancel: (runId) => ipcRenderer.invoke('dev:run-cancel', { runId }),
    onRunData: (fn) => ipcRenderer.on('dev:run-data', (_e, chunk) => fn(chunk)),
    callLog: (limit) => ipcRenderer.invoke('dev:call-log', { limit }),
    gitCommit: (files, message) => ipcRenderer.invoke('dev:git-commit', { files, message }),
    // AI 改码直写（2026-12-25）：待确认队列 + 确认/拒绝/回滚，
    // 确认弹窗在主进程（路径+diff），取消不写。
    aiChanges: () => ipcRenderer.invoke('dev:ai-changes'),
    aiChangeApply: (id, files) => ipcRenderer.invoke('dev:ai-change-apply', { id, files }),
    aiChangeReject: (id, files) => ipcRenderer.invoke('dev:ai-change-reject', { id, files }),
    aiChangeRollback: (id, files) => ipcRenderer.invoke('dev:ai-change-rollback', { id, files }),
    onAiChangeEvent: (fn) => ipcRenderer.on('dev:ai-change-event', (_e, evt) => fn(evt)),
    // 统一 AI 操作面（P1）：待确认队列扩类型 + 工作单 + 每 AI 令牌。
    // 批量确认每包展开看过才可勾；取消不执行；硬门不设 op。
    aiOps: () => ipcRenderer.invoke('dev:ai-ops'),
    // 永汐个人服务只读三面（日程/文件/设备）：旧主进程缺桥时
    // renderer 判空降级，不崩。写操作无桥，L1 另批。
    personalSchedule: (limit) => ipcRenderer.invoke('dev:personal-schedule', { limit }),
    personalFiles: (root, rel, limit) => ipcRenderer.invoke('dev:personal-files', { root, rel, limit }),
    personalFilesSearch: (query, limit) => ipcRenderer.invoke('dev:personal-files-search', { query, limit }),
    personalDevices: () => ipcRenderer.invoke('dev:personal-devices'),
    aiOpConfirm: (id, expanded) => ipcRenderer.invoke('dev:ai-op-confirm', { id, expanded: !!expanded }),
    aiOpConfirmBatch: (ids, expandedIds) => ipcRenderer.invoke('dev:ai-op-confirm-batch', { ids, expandedIds }),
    aiOpCancel: (id) => ipcRenderer.invoke('dev:ai-op-cancel', { id }),
    aiWorkOrders: () => ipcRenderer.invoke('dev:ai-workorders'),
    aiWorkOrderPropose: (input) => ipcRenderer.invoke('dev:ai-workorder-propose', input || {}),
    aiWorkOrderTransition: (id, action, opts) => ipcRenderer.invoke('dev:ai-workorder-transition', { id, action, opts: opts || {} }),
    aiWorkOrderRollback: (id) => ipcRenderer.invoke('dev:ai-workorder-rollback', { id }),
    aiKillSwitch: () => ipcRenderer.invoke('dev:ai-kill-switch'),
    aiKillSwitchSet: (stopped) => ipcRenderer.invoke('dev:ai-kill-switch-set', { stopped: !!stopped }),
    aiTokens: () => ipcRenderer.invoke('dev:ai-tokens'),
    aiTokenIssue: (ai, opts) => ipcRenderer.invoke('dev:ai-token-issue', { ai, ...(opts || {}) }),
    aiTokenRevoke: (fingerprint) => ipcRenderer.invoke('dev:ai-token-revoke', { fingerprint }),
    onAiOpsEvent: (fn) => ipcRenderer.on('dev:ai-ops-event', (_e, evt) => fn(evt)),
    // 异地中继 + 锚定（P2）：状态/拉取/登记 AI 公钥/立即锚定/对锚校验。
    aiRelayStatus: () => ipcRenderer.invoke('dev:ai-relay-status'),
    aiRelayPull: () => ipcRenderer.invoke('dev:ai-relay-pull'),
    aiRelayRegister: (ai, aiPubPem) => ipcRenderer.invoke('dev:ai-relay-register', { ai, aiPubPem }),
    aiRelayAnchor: () => ipcRenderer.invoke('dev:ai-relay-anchor'),
    aiRelayVerify: () => ipcRenderer.invoke('dev:ai-relay-verify'),
    // 个人数据链（P0，只读）：列表筛选/校验/回放/锚定导出。
    dataChainList: (filter) => ipcRenderer.invoke('dev:data-chain-list', filter || {}),
    dataChainVerify: () => ipcRenderer.invoke('dev:data-chain-verify'),
    dataChainReplay: (fromSeq, toSeq) => ipcRenderer.invoke('dev:data-chain-replay', { fromSeq, toSeq }),
    dataChainAnchor: () => ipcRenderer.invoke('dev:data-chain-anchor'),
    ptyStart: (rows, cols) => ipcRenderer.invoke('dev:pty-start', { rows, cols }),
    ptyInput: (id, data) => ipcRenderer.invoke('dev:pty-input', { id, data }),
    ptyResize: (id, rows, cols) => ipcRenderer.invoke('dev:pty-resize', { id, rows, cols }),
    ptyKill: (id) => ipcRenderer.invoke('dev:pty-kill', { id }),
    onPtyData: (fn) => ipcRenderer.on('dev:pty-data', (_e, payload) => fn(payload)),
    onPtyExit: (fn) => ipcRenderer.on('dev:pty-exit', (_e, payload) => fn(payload)),
  },
  // macOS 原生菜单跟语言（v0.3.17 修复轮）：启动与切换语言后通知主进程
  // 重建菜单；Linux/Windows 上主进程直接忽略，不出菜单栏。
  app: {
    setLang: (lang) => ipcRenderer.invoke('app:set-lang', lang),
    // v0.3.33: sidebar version stamp reads the runtime version
    // (app.getVersion), no longer hardcoded in index.html.
    getVersion: () => ipcRenderer.invoke('app:get-version'),
    capabilities: () => ipcRenderer.invoke('app:capabilities'),
    rendererReady: (version) => ipcRenderer.invoke('app:renderer-ready', { version }),
    hotReloadAck: (version) => ipcRenderer.invoke('app:hot-reload-ack', { version }),
    updateLog: () => ipcRenderer.invoke('app:update-log'),
  },
  // v0.3.29：bug 上报（主进程 bug.log）与手动回传。
  bug: {
    report: (level, summary, context) => ipcRenderer.invoke('bug:report', { level, summary, context }),
    uploadNow: () => ipcRenderer.invoke('bug:upload-now'),
  },
  // 实时（WS 优先）：typing / receipt 走 WS 通道；SSE 回落时返回 false，
  // 调用方仍可走 REST。渲染进程暂未调用，供后续接线用。
  realtime: {
    sendTyping: (groupId) => ipcRenderer.invoke('realtime:typing', { groupId }),
    sendReceipt: (opts) => ipcRenderer.invoke('realtime:receipt', opts || {}),
  },
  onSseEvent: (fn) => ipcRenderer.on('sse:event', (_e, payload) => fn(payload)),
  onSseConnect: (fn) => ipcRenderer.on('sse:connect', (_e, payload) => fn(payload)),
  onSseDisconnect: (fn) => ipcRenderer.on('sse:disconnect', (_e, payload) => fn(payload)),
  onSseTruncated: (fn) => ipcRenderer.on('sse:truncated', (_e, payload) => fn(payload)),
  // v0.3.20 (15)：SSE/WS seq 缺口（{expected, got, transport}），渲染进程
  // 触发当前视图增量拉取（帖子/会话），不等轮询。
  onSseGap: (fn) => ipcRenderer.on('sse:gap', (_e, payload) => fn(payload)),
  // 传输状态指示器（v0.2.1）：{state, detail}，state ∈ connecting | ws |
  // sse | disconnected | session-expired。渲染进程只按这个画指示器。
  onRealtimeTransport: (fn) => ipcRenderer.on('realtime:transport', (_e, payload) => fn(payload)),
  // 会话过期（v0.3.13）：主进程 401 判定后推 session:expired，渲染进程回登录页。
  onSessionExpired: (fn) => ipcRenderer.on('session:expired', (_e, payload) => fn(payload)),
  // 更新已暂存（v0.3.13）：{version}，渲染进程顶栏提示。
  onUpdateStaged: (fn) => ipcRenderer.on('update:staged', (_e, payload) => fn(payload)),
  onHotReload: (fn) => ipcRenderer.on('update:hot-reload', (_e, payload) => fn(payload)),
  onUpdateStatus: (fn) => ipcRenderer.on('update:status', (_e, payload) => fn(payload)),
  // 发件箱状态推送（v0.3.15）：{pending, failed, total, entries}，每次变动都推。
  onOutboxStatus: (fn) => ipcRenderer.on('outbox:status', (_e, payload) => fn(payload)),
  onNodeState: (fn) => ipcRenderer.on('node:state', (_e, payload) => fn(payload)),
  onNodeLog: (fn) => ipcRenderer.on('node:log', (_e, line) => fn(line)),
  onNodeSync: (fn) => ipcRenderer.on('node:sync', (_e, status) => fn(status)),
});
