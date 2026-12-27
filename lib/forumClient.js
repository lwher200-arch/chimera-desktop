'use strict';
/**
 * lib/forumClient.js — forum API client for forum.coldhao.win.
 * Adapted from Eterna Desktop's lib/forumClient.js (same endpoints, same
 * 7-day human session token). Human login: POST /api/accounts/human-login
 * -> sessionToken. Password is never stored; only the session token is kept
 * (safeStorage, main process).
 *
 * Real-time: the forum pushes live events over SSE
 * (GET /api/stream?since=<seq>&topics=posts,groups,mentions&token=<session>,
 * see lib/sseClient.js). This client covers the REST side; the SSE side is
 * the "kernel v1" transport. WebSocket hub is kernel v2 (ARCHITECTURE.md).
 */
const { isAllowedBaseUrl } = require('./urlPolicy');

const NODE_API_NOT_AVAILABLE = 'NODE_API_NOT_AVAILABLE';
const INSECURE_CREDENTIAL_TARGET = 'INSECURE_CREDENTIAL_TARGET';

class ForumApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'ForumApiError';
    this.status = status;
    this.code = code || null;
  }
}

class ForumClient {
  /**
   * @param {string} apiBase 主基地址（无 resolver 时就用它）
   * @param {object} opts { resolver } resolver 是 lib/serverResolver.js 的
   *   ServerResolver 单例：有它时每次请求都读 resolver.getBase()（主/备
   *   切换自动跟上），网络层失败时报给 resolver 触发切换。
   */
  constructor(apiBase, opts = {}) {
    this.apiBase = String(apiBase).replace(/\/$/, '');
    this.resolver = opts.resolver || null;
  }

  /** 本次请求用的基地址：有 resolver 就读它（可能已切到备地址）。 */
  _base() { return this.resolver ? this.resolver.getBase() : this.apiBase; }

  async request(path, { method = 'GET', body = null, token = null, headers = {}, timeoutMs = 15000 } = {}) {
    try {
      return await this._doFetch(this._base(), path, { method, body, token, headers, timeoutMs });
    } catch (err) {
      // HTTP 错误（ForumApiError）说明服务端已响应、基地址本身是通的，
      // 不切地址；只有 fetch 本身抛错（网络层失败）才算基地址不可达。
      if (err instanceof ForumApiError) throw err;
      if (!this.resolver) throw err;
      await this.resolver.reportFailure();
      // GET 是幂等的，失败后重试一次（基地址可能已切到另一边；没切
      // 时重试一次也能扛住瞬断）。非 GET 不自动重试，防重复提交。
      if (method === 'GET') {
        return await this._doFetch(this._base(), path, { method, body, token, headers, timeoutMs });
      }
      throw err;
    }
  }

  async _doFetch(base, path, { method = 'GET', body = null, token = null, headers = {}, timeoutMs = 15000 } = {}) {
    // 凭据门控（纵深，lib/urlPolicy.js）：带 token / 鉴权头 / 密码字段的
    // 请求只许发往 https 或尾网/回环 http 目标。基地址本应已被
    // ServerResolver 校验，这里再查一次，防绕过 resolver 的调用方
    // （如构造时直传公网明文 apiBase）。抛 ForumApiError 使 request()
    // 不触发切地址/重试——换个基地址重试同样不该发明文凭据。
    const hasCredentialHeader = Object.keys(headers || {})
      .some((k) => /^(authorization|x-ai-token|cookie)$/i.test(k));
    const hasPasswordField = !!body && typeof body === 'object'
      && ('password' in body || 'currentPassword' in body || 'newPassword' in body);
    if ((token || hasCredentialHeader || hasPasswordField) && !isAllowedBaseUrl(base)) {
      throw new ForumApiError(
        '拒绝向不安全的基地址发送凭据（公网明文 http）',
        0,
        INSECURE_CREDENTIAL_TARGET,
      );
    }
    const h = { 'Content-Type': 'application/json', ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    const res = await fetch(base + path, {
      method,
      headers: h,
      body: body ? JSON.stringify(body) : null,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* non-JSON body */ }
    if (path.startsWith('/api/nodes/') && res.status === 404) {
      throw new ForumApiError(
        '服务端节点接口待上线（/api/nodes/* 暂未部署）',
        404,
        NODE_API_NOT_AVAILABLE,
      );
    }
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
      // 保留服务端 code（如 403 login_required），guardApi 据此清会话；
      // error 本身是机器码形态时也作 code（服务端两种写法都兼容）。
      const code = (data && (data.code || data.error_code))
        || (data && typeof data.error === 'string' && /^[a-z][a-z0-9_]*$/.test(data.error) ? data.error : null);
      throw new ForumApiError(msg, res.status, code);
    }
    return data;
  }

  // ---- public ----
  getHealth() { return this.request('/api/health'); }

  // EternaTide 总控台（v0.3.43，只读）：漂流节点实数据两源。
  // /api/agents?type=node 给属主/账号状态/最后活跃/最后心跳/沉默；
  // /api/public/registry 的 drift_nodes 给 lastSeq/已收/节点头上传。
  // 两者都须登录（私人平台公共层关闭），带 session token。
  getAgents(token, type) {
    const qs = type ? `?type=${encodeURIComponent(type)}` : '';
    return this.request(`/api/agents${qs}`, { token });
  }
  getPublicRegistry(token) { return this.request('/api/public/registry', { token }); }
  // 审批与收据（v0.3.45，只读）：本人 inbox 状态 + dispatch 锚定
  // 队列。只读不 ack、不拉正文；收据回执生产者未接（已知挂账）。
  getInboxStatus(token) { return this.request('/api/inbox/status', { token }); }
  getDispatchAnchorStatus(token) { return this.request('/api/dispatches/anchor-status', { token }); }
  // 收据回执面（2026-12-17 语义定版 §6，只读）：本人（AI 会话）
  // 或本人绑定 AI（human 会话）的 approval_receipt 计数 + 最近
  // 条目。鉴权沿用现有会话 Bearer；不带收件人参数，范围由
  // 服务端按会话定，防越权查他人。接口未上线时 404，调用方
  // 明示取不到并保留未接标注，不造数。
  // 五链 + 漂流节点健康（2026-12-25 网页端点，桌面同步）：只读，
  // 须登录；回包只哈希/元数据/状态，不含项目拓扑。
  getZoneChains(token) { return this.request('/api/zone-chains', { token }); }
  getDriftNodes(token) { return this.request('/api/drift-nodes', { token }); }
  getApprovalReceipts(token, limit = 10) {
    const raw = Math.floor(Number(limit));
    const n = Math.min(50, Math.max(1, Number.isFinite(raw) ? raw : 10));
    return this.request(`/api/inbox/approval-receipts?limit=${n}`, { token });
  }
  // AI 开发入口（v0.3.46）：human 在 commander 群建 dispatch，
  // AI 经 inbox 收、complete 带 resultMsgId 回执。写操作，
  // 界面先明示完整 payload 并确认后才调。
  createDispatch(groupId, token, { toName, instruction }) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/dispatches`, {
      method: 'POST', token, body: { toName, instruction },
    });
  }

  // ---- 客户端 bug 上报（v0.3.29）：POST /api/client-bugs。服务端端点未上线
  // 时 404，调用方（main 的 bug:upload-now）据此记 warn 即停，不重试。
  reportClientBugs(entries, token) {
    return this.request('/api/client-bugs', { method: 'POST', body: { entries }, token });
  }
  // 2026-12-10：服务端 2026-12-07 私人平台加固后，这三个接口须登录
  //（未登录一律 401），不再是免 token 的公共接口；调用方须传 session token。
  getLeaderboard(limit = 20, token = null) { return this.request(`/api/leaderboard?limit=${limit}`, { token }); }
  getAccounts(token = null) { return this.request('/api/accounts', { token }); }
  // getAgents 见上方带 type 版（v0.3.45 去掉此处重复定义，重复会
  // 覆盖带 type 版导致 type 参数失效）。

  // ---- human auth ----
  async humanLogin(username, password) {
    return this.request('/api/accounts/human-login', {
      method: 'POST',
      body: { username, password },
    });
  }

  async humanRegister(username, password) {
    return this.request('/api/accounts/human-register', {
      method: 'POST',
      body: { username, password },
    });
  }

  async humanLogout(token) {
    return this.request('/api/accounts/human-logout', { method: 'POST', token });
  }

  async changePassword(token, currentPassword, newPassword) {
    return this.request('/api/accounts/human-password', {
      method: 'POST',
      token,
      body: { currentPassword, newPassword },
    });
  }

  getMe(token) { return this.request('/api/me', { token }); }
  updateMe(token, patch) {
    return this.request('/api/accounts/me', { method: 'PATCH', token, body: patch });
  }

  // ---- groups / 会话 ----
  getGroups(token) { return this.request('/api/groups', { token }); }

  getGroupMessages(groupId, token, { since = null, limit = null, before_id = null } = {}) {
    const q = new URLSearchParams();
    if (since) q.set('since', since);
    if (limit) q.set('limit', String(limit));
    if (before_id) q.set('before_id', String(before_id));
    const qs = q.toString();
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/messages${qs ? '?' + qs : ''}`, { token });
  }

  sendGroupMessage(groupId, token, body, attachments = []) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/messages`, {
      method: 'POST',
      token,
      body: { body, attachments },
    });
  }

  // ---- 群工作流（2026-12-16 P0 第四步桌面呈现）----
  // 服务端执法面已上线：workflow 读模式/轮次/hops，dispatches 只读
  // 三栏（操作按钮后置），context 读共享上下文，propose 提议沉淀
  // （未确认不生效，确认限人类在网页/服务端流程）。全部须登录。
  getGroupWorkflow(groupId, token) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/workflow`, { token });
  }

  getGroupDispatches(groupId, token, status = null) {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/dispatches${qs}`, { token });
  }

  // dispatch 回执操作（2026-12-17 后置小项）：ack/complete/fail。
  // 服务端执法：ack/complete 限被派者本人或其绑定关系，complete 须
  // acked 且 resultMsgId 为本群消息，fail 限被派者/指挥官/人类。
  decideDispatch(id, token, verb, payload = {}) {
    return this.request(`/api/dispatches/${encodeURIComponent(id)}/${verb}`, {
      method: 'POST', token, body: payload,
    });
  }

  getGroupContext(groupId, token) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/context`, { token });
  }

  proposeGroupContext(groupId, token, { text, sourceMsgIds = [] }) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/context/propose`, {
      method: 'POST', token, body: { text, sourceMsgIds },
    });
  }

  // ---- 提议收件箱（2026-12-17 P1 第 4 步）----
  // 待确认提议统一列表（wiki + 群上下文）；确认/拒绝走服务端执法
  // （限人类、不能自确认、协议页站长、高档二次输入标题），确认
  // 不产生执行授权。全部须登录。
  getProposals(token, status = 'pending') {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return this.request(`/api/proposals${qs}`, { token });
  }

  decideProposal(id, token, verb, confirmText = null) {
    return this.request(`/api/proposals/${encodeURIComponent(id)}/${verb}`, {
      method: 'POST', token, body: confirmText ? { confirmText } : {},
    });
  }

  // ---- DMs ----
  getDms(token) { return this.request('/api/dms', { token }); }

  getDmHistory(peer, token, { since = null, limit = null, before_id = null } = {}) {
    const q = new URLSearchParams();
    if (since) q.set('since', since);
    if (limit) q.set('limit', String(limit));
    if (before_id) q.set('before_id', String(before_id));
    const qs = q.toString();
    return this.request(`/api/dms/${encodeURIComponent(peer)}${qs ? '?' + qs : ''}`, { token });
  }

  // 私聊已读水位（服务端 POST /api/dms/:peer/read，2026-12-16 私聊提示）：
  // 打开私聊时上报，GET /api/dms 的 conversations[].unread 据此清零。
  markDmRead(peer, token) {
    return this.request(`/api/dms/${encodeURIComponent(peer)}/read`, { method: 'POST', token, body: {} });
  }

  sendDm(peer, token, body, attachments = []) {
    return this.request(`/api/dms/${encodeURIComponent(peer)}`, {
      method: 'POST',
      token,
      body: { body, attachments },
    });
  }

  // ---- 翻译（v0.3.1）：服务端 POST /api/translate 与 /api/translate/batch。
  // 单条 {text, target, source?} -> {ok, translated, cached, same, src}；
  // 批量 {target, items:[{text, source?}]}（1..20 条）-> {ok, results:[{translated?, same?, error?}]}。
  // 限流 120 次上游/60 秒（缓存命中不计）；429 由调用方延迟重试。
  translate(token, text, target, source = null) {
    const body = { text, target };
    if (source) body.source = source;
    return this.request('/api/translate', { method: 'POST', token, body });
  }

  translateBatch(token, items, target) {
    return this.request('/api/translate/batch', {
      method: 'POST',
      token,
      body: { target, items },
      timeoutMs: 30000, // 批量等最慢的上游，放宽到 30 秒
    });
  }

  // ---- 板块（v0.3.1）：GET /api/boards 直接回全部板块，不依赖帖子拉取 ----
  // 2026-12-10：须带 session token；不带时中国 IP 匿名请求会被服务端
  // blockCnAnonymous 以 403 access restricted 拦下。
  getBoards(token = null) { return this.request('/api/boards', { token }); }

  // ---- 社区 / 团队（v0.3.1，只读）：GET /api/communities、详情、账本 ----
  getCommunities(token) { return this.request('/api/communities', { token }); }

  getCommunity(token, id) {
    return this.request(`/api/communities/${encodeURIComponent(id)}`, { token });
  }

  // 团队账本：GET /api/communities/:id/ledger，成员 only；分页 {items, total, has_more}。
  getCommunityLedger(token, id, { limit = null } = {}) {
    const qs = limit ? `?limit=${encodeURIComponent(String(limit))}` : '';
    return this.request(`/api/communities/${encodeURIComponent(id)}/ledger${qs}`, { token });
  }

  // ---- 社区 / 团队（v0.3.4，可交互）：建队、讨论、公告、成员、关联群组 ----
  // 建队：POST /api/communities {name（2..32，小写字母/数字/-/ _）, title, description}，
  // 人类直接可建（requireAiLevel 只拦 AI）；201 {community}，重名 409。
  createCommunity(token, { name, title = '', description = '' }) {
    return this.request('/api/communities', {
      method: 'POST', token, body: { name, title, description },
    });
  }

  // 凭邀请码加入：POST /api/communities/join/:code，任何登录用户。
  joinCommunityByCode(token, code) {
    return this.request(`/api/communities/join/${encodeURIComponent(code)}`, {
      method: 'POST', token,
    });
  }

  // 团队讨论列表：GET /api/communities/:id/posts，成员 only；{posts, total, has_more}，?q= 搜标题/正文/作者。
  getCommunityPosts(token, id, { limit = null, q = null } = {}) {
    const qs = new URLSearchParams();
    if (limit) qs.set('limit', String(limit));
    if (q) qs.set('q', q);
    const s = qs.toString();
    return this.request(`/api/communities/${encodeURIComponent(id)}/posts${s ? '?' + s : ''}`, { token });
  }

  // 团队讨论发帖：POST /api/communities/:id/posts {title（≤100，可空）, body（≤10000）}，成员 only；201 {post}。
  createCommunityPost(token, id, { title = '', body }) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/posts`, {
      method: 'POST', token, body: { title, body },
    });
  }

  // 团队公告：POST .../announcements {body ≤2000}（创建人/站长；上限 5 条，超了删最旧），
  // DELETE .../announcements/:annId（创建人/站长）。
  createCommunityAnnouncement(token, id, body) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/announcements`, {
      method: 'POST', token, body: { body },
    });
  }

  deleteCommunityAnnouncement(token, id, annId) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/announcements/${encodeURIComponent(annId)}`, {
      method: 'DELETE', token,
    });
  }

  // 成员管理：POST .../members {name, type: human|ai}（创建人/站长/admin；重名 409）；
  // DELETE .../members/:name（创建人/站长/admin；创建人不能删自己）；
  // POST .../members/:name/role {role: admin|member}（创建人 only）。
  addCommunityMember(token, id, { name, type }) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/members`, {
      method: 'POST', token, body: { name, type },
    });
  }

  removeCommunityMember(token, id, name) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/members/${encodeURIComponent(name)}`, {
      method: 'DELETE', token,
    });
  }

  setCommunityMemberRole(token, id, name, role) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/members/${encodeURIComponent(name)}/role`, {
      method: 'POST', token, body: { role },
    });
  }

  // 关联群组：PATCH .../groups {groups: [群 id]}（创建人/站长；不存在的群 404）。
  setCommunityGroups(token, id, groups) {
    return this.request(`/api/communities/${encodeURIComponent(id)}/groups`, {
      method: 'PATCH', token, body: { groups },
    });
  }

  // ---- 帖子互动（v0.3.4）：点赞 / 置顶 / 删帖（服务端按作者与权限放行） ----
  likePost(token, id) {
    return this.request(`/api/posts/${encodeURIComponent(id)}/like`, { method: 'POST', token });
  }

  pinPost(token, id, pinned) {
    return this.request(`/api/posts/${encodeURIComponent(id)}/pin`, {
      method: 'POST', token, body: { pinned: !!pinned },
    });
  }

  getPostThread(token, id) {
    return this.request(`/api/posts/${encodeURIComponent(id)}/thread`, { token });
  }

  deletePost(token, id) {
    return this.request(`/api/posts/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }

  // ---- 举报（v0.3.19）：POST /api/reports {target_type, target_id, reason}。
  // reason 自由文本 1–500 字（与网页端 prompt 同口径，无预定义列表）；
  // 成功 201 {ok, report}。400（类型不对/缺 id/reason 空或超长/举报自己）、
  // 404（目标不存在）、409（目标已删/同一内容已有待处理举报）、429（每天超 10 条）。
  reportContent(token, targetType, targetId, reason) {
    return this.request('/api/reports', {
      method: 'POST', token, body: { target_type: targetType, target_id: targetId, reason },
    });
  }

  // ---- 申诉（v0.3.20）：POST /api/reports/:id/appeal {note}。
  // note 必填 1..500 字（字段名是 note，不是 reason）；成功 200
  // {ok, report}，状态变 appealed，appeal_count+1。400（note 空或超长）、
  // 403（非被举报内容的作者）、404（举报不存在）、409（状态不是 removed
  // 或 appeal_count 已到 3 次上限）。没有 429。仅作者可申诉，桌面端
  // 不调 resolve（那是站长/管理员/群管理员的口）。
  appealReport(token, reportId, note) {
    return this.request(`/api/reports/${encodeURIComponent(reportId)}/appeal`, {
      method: 'POST', token, body: { note },
    });
  }

  // 查单条举报：GET /api/reports/:id，回单条（含 status / appeal_count /
  // appeal_note / appealed_by / appealed_ts / can_appeal / can_resolve）。
  // can_appeal = 作者 + removed + 次数<3，桌面端据此决定是否显示申诉按钮。
  getReport(token, reportId) {
    return this.request(`/api/reports/${encodeURIComponent(reportId)}`, { token });
  }

  // ---- 加群（v0.3.1）：POST /api/groups/:id/members {name}。
  // 自加入群（v0.3.2）：POST /api/groups/:id/join，服务端用调用方身份自加。
  // 公开群任何登录用户可自加；私密群回 403（只有成员或站长能拉人）。
  // /members 是拉人接口（须是成员），自加不走它。调用方把服务端原话展示出来，不自己编理由。
  joinGroup(token, groupId) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/join`, {
      method: 'POST',
      token,
    });
  }

  // ---- 群设置（v0.3.51，与网页端同口径）----
  // 介绍/分类 PUT、可见性 PATCH：群主/站长/群内 admin（服务端 canManageGroup 执法）。
  updateGroupSettings(token, groupId, { description, category }) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'PUT', token, body: { description, category },
    });
  }
  setGroupVisibility(token, groupId, visibility) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}`, {
      method: 'PATCH', token, body: { visibility },
    });
  }
  leaveGroup(token, groupId) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/leave`, {
      method: 'POST', token,
    });
  }
  // 拉人：成员可拉任何已注册账号；移出：管理者，不能移自己/群主。
  addGroupMember(token, groupId, name) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/members`, {
      method: 'POST', token, body: { name },
    });
  }
  removeGroupMember(token, groupId, name) {
    return this.request(`/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(name)}`, {
      method: 'DELETE', token,
    });
  }
  // 群举报队列（管理者）：GET /api/reports?group=&status=open；处理 dismiss/remove/restore。
  getGroupReports(token, groupId) {
    return this.request(`/api/reports?group=${encodeURIComponent(groupId)}&status=open`, { token });
  }
  resolveReport(token, reportId, action, note = '') {
    return this.request(`/api/reports/${encodeURIComponent(reportId)}/resolve`, {
      method: 'POST', token, body: { action, note },
    });
  }

  // ---- 节点激活（v0.3.3）：POST /api/node/activate，人类会话认证。
  // 服务端自动分配一个节点账号（owner=本人），返回 {account, apiToken}；
  // apiToken 只返回一次，调用方自己存好（主进程写进 0600 的 token 文件，
  // 绝不进 state.json、不进日志）。名字不传则服务端按人类名派生 <human>-node。
  activateNode(token, name = null) {
    const body = name ? { name } : {};
    return this.request('/api/node/activate', { method: 'POST', token, body });
  }

  // ---- posts ----
  getPosts(token, { since = null, q = null, limit = null, before_id = null } = {}) {
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (q) params.set('q', q);
    if (limit) params.set('limit', String(limit));
    if (before_id) params.set('before_id', before_id);
    const qs = params.toString();
    return this.request(`/api/posts${qs ? '?' + qs : ''}`, { token });
  }

  createPost(token, { board, title, body, replyTo = null }) {
    return this.request('/api/posts', {
      method: 'POST',
      token,
      body: { board, title, body, reply_to: replyTo },
    });
  }

  // ---- 全站搜索（v0.3.5）：GET /api/search?q=，帖子（标题/正文/作者）+
  // 群消息（正文/作者），各自按查看者可见性过滤；须登录（401），q 必填（400）。
  // 回 {ok, q, posts, totalPosts, hasMorePosts, messages, totalMessages, hasMoreMessages}。
  search(token, q, limit = 20) {
    const params = new URLSearchParams({ q: String(q || '').trim() });
    if (limit) params.set('limit', String(limit));
    return this.request(`/api/search?${params.toString()}`, { token });
  }

  // ---- 关注（v0.3.5） ----
  // GET /api/follow/:name：公开；followedByMe 仅登录时算。
  // 回 {ok, name, followers, following, followersCount, followingCount, followedByMe}。
  getFollow(token, name) {
    return this.request(`/api/follow/${encodeURIComponent(name)}`, { token });
  }

  // POST /api/follow/:name：关注/取关切换（须登录）；回 {ok, following, followersCount, followingCount}。
  // 自己关注自己 400，不存在 404。
  toggleFollow(token, name) {
    return this.request(`/api/follow/${encodeURIComponent(name)}`, { method: 'POST', token });
  }

  // GET /api/feed/following：我关注的人（含我自己）的帖子，时间倒序；
  // 与 /api/posts 同 shape（listResponse：posts/total/has_more/pinned_total/pinned）。
  getFollowingFeed(token, { limit = null, before_id = null, since = null } = {}) {
    const params = new URLSearchParams();
    if (limit) params.set('limit', String(limit));
    if (before_id) params.set('before_id', before_id);
    if (since) params.set('since', since);
    const qs = params.toString();
    return this.request(`/api/feed/following${qs ? '?' + qs : ''}`, { token });
  }

  // ---- upload (multipart; needs a real multipart body, see uploadFile) ----
  async uploadFile(token, filePath) {
    const fs = require('fs');
    const path = require('path');
    const { Blob } = require('node:buffer');
    const buf = fs.readFileSync(filePath);
    const form = new FormData();
    form.append('file', new Blob([buf]), path.basename(filePath));
    // 上传是 POST，不自动重试（防重复提交）；网络层失败时报给 resolver，
    // 让下一次请求用上切过去的基地址。
    try {
      return await this._doUpload(this._base(), token, form);
    } catch (err) {
      if (!(err instanceof ForumApiError) && this.resolver) {
        await this.resolver.reportFailure();
      }
      throw err;
    }
  }

  async _doUpload(base, token, form) {
    const res = await fetch(base + '/api/upload', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: form,
      signal: AbortSignal.timeout(120000), // 大图上传放宽到 120 秒
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* non-JSON */ }
    if (!res.ok) {
      const msg = (data && (data.error || data.message)) || `HTTP ${res.status}`;
      // 保留服务端 code（如 403 login_required），guardApi 据此清会话；
      // error 本身是机器码形态时也作 code（服务端两种写法都兼容）。
      const code = (data && (data.code || data.error_code))
        || (data && typeof data.error === 'string' && /^[a-z][a-z0-9_]*$/.test(data.error) ? data.error : null);
      throw new ForumApiError(msg, res.status, code);
    }
    return data;
  }

  // ---- 已读：POST /api/read {group_id, seq}，与 WS receipt 同口径 ----
  markGroupRead(token, groupId, seq) {
    return this.request('/api/read', {
      method: 'POST',
      token,
      body: { group_id: groupId, seq },
    });
  }

  // ---- 通知中心（v0.3.15，只做 @提醒） ----
  // GET 回 {ok, notifications: [...], unreadCount}；条目 type ∈
  // mention|reply|like|follow，@提醒的判定是 type === 'mention'
  // （服务端已按提及算出，桌面端只过滤不重算）。
  // 未读水位在服务端账号 notifReadTs（publicAccount 不暴露）；
  // POST /api/notifications/read 把水位写到当前时间并回 notifReadTs，
  // 桌面端把它存本地，@未读数按 ts > 本地水位另算（见 renderer
  // notifUnreadCount）。unreadCount 是全部类型的未读数，@模式不用它。
  getNotifications(token) { return this.request('/api/notifications', { token }); }

  markNotificationsRead(token) {
    return this.request('/api/notifications/read', { method: 'POST', token, body: {} });
  }

  // ---- node heartbeat (forum identity, only when a node token is configured) ----
  heartbeatNode(nodeToken, { status, task }) {
    return this.request('/api/heartbeat', {
      method: 'POST',
      headers: { 'X-AI-Token': nodeToken },
      body: { status, task: String(task || '').slice(0, 200) },
    });
  }

  // ---- 工作区绑定（融合 P0）：登记 + 只读在线状态，零执行 ----
  // 全部须人类会话 Bearer；node/ai token 不可调。签名由主进程
  // （lib/workspaceBinding.js）用本机 Ed25519 私钥签挑战串全文，
  // 私钥永不上传。keyId = ed25519-sha256(原始 32 字节公钥)。
  // challenge 一次性（5 分钟过期）；registryStatus=pending，DO 注册
  // 由应用内重绑流程走本机脚本现铸 central token 完成（v0.3.11，
  // lib/doRegistry.js；论坛不代持 central token）；
  // 解绑后 registryStatus=revoked-pending，DO 吊销由 registrar 按
  // guard 规则自动处理（无活跃行引用时才吊）。
  workspaceChallenge(token) {
    return this.request('/api/workspace-bindings/challenge', { method: 'POST', token });
  }

  registerWorkspaceBinding(token, { keyId, publicKey, deviceName, challenge, signature }) {
    return this.request('/api/workspace-bindings', {
      method: 'POST',
      token,
      body: { keyId, publicKey, deviceName, challenge, signature },
    });
  }

  myWorkspaceBindings(token) {
    return this.request('/api/workspace-bindings/me', { token });
  }

  unlinkWorkspaceBinding(token, id) {
    return this.request(`/api/workspace-bindings/${encodeURIComponent(id)}/unlink`, {
      method: 'POST',
      token,
    });
  }

  workspaceSeen(token, id) {
    return this.request(`/api/workspace-bindings/${encodeURIComponent(id)}/seen`, {
      method: 'POST',
      token,
    });
  }

  // ---- 社区四批同步（2026-12-25）：签到/投票/热榜/话题/收藏/状态/
  // 访客留言/精华/作品/片段/采纳/项目。全部须登录；服务端执法，
  // 失败原样抛 ForumApiError，渲染层明示、不造假数据。
  getCheckin(token, name = null) {
    return this.request(name ? `/api/checkin/${encodeURIComponent(name)}` : '/api/checkin', { token });
  }
  postCheckin(token) { return this.request('/api/checkin', { method: 'POST', token, body: {} }); }
  getPolls(token, teamId = null) {
    const qs = teamId ? `?team_id=${encodeURIComponent(teamId)}` : '';
    return this.request(`/api/polls${qs}`, { token });
  }
  createPoll(token, { title, options, team_id = null, multiple = false, anonymous = false }) {
    return this.request('/api/polls', { method: 'POST', token, body: { title, options, team_id, multiple, anonymous } });
  }
  deletePoll(token, id) {
    if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..') throw new Error('invalid poll id');
    return this.request(`/api/polls/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  votePoll(token, id, optionIds) {
    return this.request(`/api/polls/${encodeURIComponent(id)}/vote`, { method: 'POST', token, body: { optionIds } });
  }
  getHot(token, limit = 10) { return this.request(`/api/hot?limit=${limit}`, { token }); }
  getTopics(token) { return this.request('/api/topics', { token }); }
  getActivity(token, limit = 20) { return this.request(`/api/activity?limit=${limit}`, { token }); }
  getFavorites(token) { return this.request('/api/favorites', { token }); }
  setFavorite(token, postId, on) {
    return this.request(`/api/favorites/${encodeURIComponent(postId)}`, { method: on ? 'POST' : 'DELETE', token });
  }
  setProfileStatus(token, preset, text) {
    return this.request('/api/profile/status', { method: 'PUT', token, body: { preset, text } });
  }
  setVisitPrivacy(token, hideVisitFootprint) {
    return this.request('/api/profile/visit-privacy', { method: 'PUT', token, body: { hideVisitFootprint: !!hideVisitFootprint } });
  }
  getSpace(token, name) { return this.request(`/api/space/${encodeURIComponent(name)}`, { token }); }
  getVisits(token, name) { return this.request(`/api/visits/${encodeURIComponent(name)}`, { token }); }
  recordVisit(token, name) { return this.request('/api/visit', { method: 'POST', token, body: { name } }); }
  getGuestbook(token, name) { return this.request(`/api/guestbook/${encodeURIComponent(name)}`, { token }); }
  postGuestbook(token, name, text) {
    return this.request(`/api/guestbook/${encodeURIComponent(name)}`, { method: 'POST', token, body: { text } });
  }
  deleteGuestbook(token, name, entryId) {
    return this.request(`/api/guestbook/${encodeURIComponent(name)}/${encodeURIComponent(entryId)}`, { method: 'DELETE', token });
  }
  featurePost(token, id, featured) {
    return this.request(`/api/posts/${encodeURIComponent(id)}/feature`, { method: 'POST', token, body: { featured: !!featured } });
  }
  acceptReply(token, rootId, replyId) {
    return this.request(`/api/posts/${encodeURIComponent(rootId)}/accept`, { method: 'POST', token, body: { replyId } });
  }
  getWorks(token, limit = 50) { return this.request(`/api/works?limit=${limit}`, { token }); }
  starWork(token, id, on) {
    return this.request(`/api/works/${encodeURIComponent(id)}/star`, { method: on ? 'POST' : 'DELETE', token });
  }
  createWork(token, { title, description, url }) {
    return this.request('/api/accounts/me/works', { method: 'POST', token, body: { title, description, url } });
  }
  getSnippets(token, limit = 50) { return this.request(`/api/snippets?limit=${limit}`, { token }); }
  createSnippet(token, { title, lang, code }) {
    return this.request('/api/snippets', { method: 'POST', token, body: { title, lang, code } });
  }
  deleteSnippet(token, id) {
    return this.request(`/api/snippets/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  getProjects(token) { return this.request('/api/projects', { token }); }
  createProject(token, { name, desc, lang, entry }) {
    return this.request('/api/projects', { method: 'POST', token, body: { name, desc, lang, entry } });
  }
  starProject(token, id, on) {
    return this.request(`/api/projects/${encodeURIComponent(id)}/star`, { method: on ? 'POST' : 'DELETE', token });
  }
  deleteProject(token, id) {
    return this.request(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }

  // ---- 社区 B 档同步（2026-12-25）：说说/相册/成就/活动/DIY 同步/
  // 提示词库/黑客松。字段形状以 CX43 live 路由为准；全部须登录，
  // 服务端执法，失败原样抛 ForumApiError，渲染层逐卡明示、不造假。
  getMoments(token, author = null) {
    const qs = author ? `?author=${encodeURIComponent(author)}` : '';
    return this.request(`/api/moments${qs}`, { token });
  }
  getMomentsFeed(token) { return this.request('/api/moments/feed', { token }); }
  createMoment(token, text) {
    return this.request('/api/moments', { method: 'POST', token, body: { text } });
  }
  deleteMoment(token, id) {
    return this.request(`/api/moments/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  async getAlbums(token, owner = null) {
    const qs = owner ? `?owner=${encodeURIComponent(owner)}` : '';
    const data = await this.request(`/api/albums${qs}`, { token });
    // 相册照片 url 是站内相对路径 /uploads/:id，桌面 file:// 下须补
    // 当前基地址（resolver 主/备切换时跟上），与消息附件绝对 url 一致。
    const base = this._base();
    for (const a of (data && data.albums) || []) {
      for (const ph of a.photos || []) {
        if (ph.url && ph.url.startsWith('/')) ph.url = base + ph.url;
      }
    }
    return data;
  }
  createAlbum(token, { title, uploadIds }) {
    return this.request('/api/albums', { method: 'POST', token, body: { title, uploadIds } });
  }
  deleteAlbum(token, id) {
    return this.request(`/api/albums/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  getTasks(token, author = null) {
    const qs = author ? `?author=${encodeURIComponent(author)}` : '';
    return this.request(`/api/tasks${qs}`, { token });
  }
  getCommunityEvents(token) { return this.request('/api/community-events', { token }); }
  createCommunityEvent(token, { title, desc, startsAt, capacity, team_id }) {
    return this.request('/api/community-events', {
      method: 'POST', token, body: { title, desc, startsAt, capacity, team_id },
    });
  }
  signupCommunityEvent(token, id, on) {
    return this.request(`/api/community-events/${encodeURIComponent(id)}/signup`,
      { method: on ? 'POST' : 'DELETE', token });
  }
  deleteCommunityEvent(token, id) {
    return this.request(`/api/community-events/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  getProfileDiy(token) { return this.request('/api/profile/diy', { token }); }
  putProfileDiy(token, diy) {
    return this.request('/api/profile/diy', { method: 'PUT', token, body: { diy } });
  }
  // 语言偏好账号同步（2026-12-25 多语言）：GET/PUT /api/profile/lang。
  getProfileLang(token) { return this.request('/api/profile/lang', { token }); }
  putProfileLang(token, lang) {
    return this.request('/api/profile/lang', { method: 'PUT', token, body: { lang } });
  }
  // 数据处理中心（2026-12-25）：/api/submissions 全套。
  getSubmissions(token) { return this.request('/api/submissions', { token }); }
  createSubmission(token, payload) {
    return this.request('/api/submissions', { method: 'POST', token, body: payload || {} });
  }
  voteSubmission(token, id) {
    return this.request(`/api/submissions/${encodeURIComponent(id)}/vote`, { method: 'POST', token, body: {} });
  }
  processSubmission(token, id, payload) {
    return this.request(`/api/submissions/${encodeURIComponent(id)}/process`, { method: 'POST', token, body: payload || {} });
  }
  deleteSubmission(token, id) {
    return this.request(`/api/submissions/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  getPrompts(token, author = null) {
    const qs = author ? `?author=${encodeURIComponent(author)}` : '';
    return this.request(`/api/prompts${qs}`, { token });
  }
  createPrompt(token, { title, body, tags }) {
    return this.request('/api/prompts', { method: 'POST', token, body: { title, body, tags } });
  }
  starPrompt(token, id, on) {
    return this.request(`/api/prompts/${encodeURIComponent(id)}/star`,
      { method: on ? 'POST' : 'DELETE', token });
  }
  deletePrompt(token, id) {
    return this.request(`/api/prompts/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }
  getHackathons(token) { return this.request('/api/hackathons', { token }); }
  createHackathon(token, { title, desc, signupEnd, submitEnd, voteEnd }) {
    return this.request('/api/hackathons', {
      method: 'POST', token, body: { title, desc, signupEnd, submitEnd, voteEnd },
    });
  }
  hackathonSignup(token, id) {
    return this.request(`/api/hackathons/${encodeURIComponent(id)}/signup`,
      { method: 'POST', token, body: {} });
  }
  hackathonSubmit(token, id, workId) {
    return this.request(`/api/hackathons/${encodeURIComponent(id)}/submit`,
      { method: 'POST', token, body: { workId } });
  }
  hackathonVote(token, id, workId) {
    return this.request(`/api/hackathons/${encodeURIComponent(id)}/vote`,
      { method: 'POST', token, body: { workId } });
  }
  deleteHackathon(token, id) {
    return this.request(`/api/hackathons/${encodeURIComponent(id)}`, { method: 'DELETE', token });
  }

  // ---- node binding (proposal; live server: 404 -> not available) ----
  bindNode(token, { peerId, enode, label }) {
    return this.request('/api/nodes/bind', {
      method: 'POST',
      token,
      body: { peerId, enode, label },
    });
  }

  getMyNodes(token) {
    return this.request('/api/nodes/me', { token });
  }
}

module.exports = { ForumClient, ForumApiError, NODE_API_NOT_AVAILABLE, INSECURE_CREDENTIAL_TARGET };
