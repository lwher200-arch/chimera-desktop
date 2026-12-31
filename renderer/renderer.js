'use strict';
/* renderer.js — Chimera 桌面端渲染进程。
 * 实时规则（v0.2.1 性能优化后）：
 *  - 新消息增量追加：WS 直播 group_message 自带 body，直接把这一条 append
 *    进当前打开的群聊；无 body 的（断线补发 / SSE 路）用 ?since=lastTs 只拉
 *    新消息追加；不再每条消息全量重拉 100 条 + 全量 innerHTML 重渲染。
 *  - 未读徽章：unread 事件 / receipt ack 带全量计数时校准；其他群的新消息
 *    本地 +1；打开群聊时发 receipt 清掉该群未读。
 *  - loadAll 只在登录 / 启动时跑，实时事件不再触发它（原来每事件约 390ms、
 *    3 个 HTTP 请求；现在事件只改自己那一项）。
 *  - 消息窗口有界（v0.2.1+1）：聊天区 DOM 最多留 300 条。打开会话初拉 100 条；
 *    有更早消息时顶上出现“加载更早的消息”，点一次用 ?before_id= 往前翻一页
 *    （服务端 paginate 支持 before_id + limit，群聊与私聊同口径）；追加新消息
 *    超出上限时从顶上裁掉最老的节点与 id（长会话 DOM 不再无界长大）。
 *    滚动补偿：前翻时按插入高度调 scrollTop，视图不动；新消息只在贴底时才
 *    自动滚到底，正在往上翻旧消息时不抢滚动位置。
 *  - 私聊初拉也带 limit:100：此前 dmHistory 不带 limit，服务端 paginate 无
 *    limit 时全量返回，长私聊会在打开时全量 innerHTML 重渲染。
 *  - 打开群聊即清本地未读徽章（此前要等第一条实时事件 seq 到才清）。
 * 断线重连靠主进程的 RealtimeClient（WS 优先、SSE 回落，lastSeq 续接）。
 * 不轮询（节点面板 5 秒定时器已删，节点状态由 node:state / node:sync 事件推）。 */
const $ = (id) => document.getElementById(id);

// v0.3.29：渲染进程未捕获异常进 bug 日志（主进程 bug.log）；只报摘要与定位，
// 不记消息正文、不记 token。window.chimera.bug 由 preload 暴露；没有时静默。
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('error', (ev) => {
    try {
      if (window.chimera && window.chimera.bug) {
        window.chimera.bug.report('error', 'renderer: ' + String((ev && ev.message) || 'unknown error'), {
          source: String((ev && ev.filename) || ''), lineno: (ev && ev.lineno) || null,
        });
      }
    } catch { /* 上报失败不挡界面 */ }
  });
  window.addEventListener('unhandledrejection', (ev) => {
    try {
      if (window.chimera && window.chimera.bug) {
        const r = ev && ev.reason;
        window.chimera.bug.report('error', 'renderer unhandledrejection: ' + String((r && r.message) || r || 'unknown'), {});
      }
    } catch { /* 上报失败不挡界面 */ }
  });
}

// ---------- 界面文案自适应翻译（v0.3.7） ----------
// chrome 文案走 ChimeraTranslate.ui / uiFmt，与内容翻译共用 chimera_lang；
// 模块缺失时（Node 抽函数测试）回落为 key 本身，不抛错。
function ui(key) {
  if (typeof window !== 'undefined' && window.ChimeraTranslate && window.ChimeraTranslate.ui) return window.ChimeraTranslate.ui(key);
  return key;
}
function uiFmt(key) {
  if (typeof window !== 'undefined' && window.ChimeraTranslate && window.ChimeraTranslate.uiFmt) return window.ChimeraTranslate.uiFmt.apply(window.ChimeraTranslate, arguments);
  return key;
}

// 主进程中文 throw 改错误码（v0.3.13）：IPC 只透传 message，code 嵌在
// 消息里（ERR_CODE 或 ERR_CODE: 细节）。有码且字典有对应 err.* 文案时
// 翻译显示；无码/无对应文案时原样显示服务端原话，不自己编理由。
function errText(err) {
  const m = String((err && err.message) || err || '');
  const mm = m.match(/^(ERR_[A-Z0-9_]+)(?::\s?(.*))?$/s);
  if (!mm) return m;
  const key = {
    ERR_LOGIN_NO_SESSION: 'err.loginNoSession',
    ERR_NEED_LOGIN: 'err.needLogin',
    ERR_BIND_NO_CHALLENGE: 'err.bindNoChallenge',
    ERR_BIND_ALREADY_BOUND: 'err.bindAlreadyBound',
    ERR_DO_REGISTER_FAILED: 'err.doRegisterFailed',
    ERR_NODE_ALREADY_ACTIVATED: 'err.nodeAlreadyActivated',
    ERR_NODE_ACTIVATE_NO_ACCOUNT: 'err.nodeActivateNoAccount',
    ERR_NODE_TOKEN_OUTSIDE_DIR: 'err.nodeTokenOutsideDir',
    ERR_ENDPOINT_BAD_URL: 'err.endpointBadUrl',
  }[mm[1]];
  if (!key) return m;
  if (mm[2] !== undefined && mm[2] !== '') return uiFmt(key, mm[2]);
  return ui(key);
}

// 消息窗口：DOM 里最多留多少条消息；每页向前翻多少条（服务端 paginate
// 的 limit 上限就是 100，再大也会被截到 100）。
const MAX_RENDERED = 300;
const PAGE_SIZE = 100;
// 主帖子页：每页拉多少条（与旧版首屏 30 条一致）；与消息列表同口径：
// before_id 向前翻 + since 增量拉新（服务端 paginate / since 均已核实）。
const FEED_PAGE_SIZE = 30;
const FEED_MAX_AUTO_PAGES = 5; // “加载更多”一次点击最多自动续拉几页（板块过滤整页被滤掉时）
// 贴底判定：离底部不到这么多像素就认为在看最新消息，新消息到时自动滚到底。
const NEAR_BOTTOM_PX = 120;
const NODE_LOG_MAX_LINES = 500; // 节点日志面板 DOM 只留末 500 行（v0.3.20 (14)）
const FEED_MAX_RENDERED = 200; // 帖子列表 DOM 只留最新 200 张卡（v0.3.20 (14)）

const state = {
  me: null,
  groups: [],
  dms: [],
  accounts: [],
  tab: 'all', // 会话分类：all 全部会话 | groups 群聊 | friends 好友（2026-12-24）
  open: null, // { kind: 'group'|'dm', id, name }
  lastTs: null,
  lastSeq: null, // 最近一个实时事件的 seq（发 receipt 清未读用）
  renderedIds: new Set(), // 当前打开会话已渲染的消息 id（增量去重）
  unread: {}, // gid -> 未读数（本地维护，unread 事件 / receipt ack 校准）
  dmUnread: {}, // peer -> 私聊未读数（GET /api/dms conversations[].unread，2026-12-16 Kelly 报私聊无提示）
  mentionUnread: {}, // gid -> 未读 @我 数（本地维护，打开群清零；2026-12-17 标注三项）
  markImportant: false,
  hlFilter: 'all', // 消息筛选：all/important/mention/类型键（v0.3.42，localStorage 记住）
  foldAll: false, // 一键全折叠偏好（强档永不折，v0.3.42） // 发送时标重点开关（正文加重点前缀，发送后复位）
  quoteTarget: null, // 正在引用回复的那条消息 { id, author, excerpt }（2026-12-16 Kelly 要直接回复按钮）
  workflow: { groupId: null, data: null, dispatches: [], context: null, pendingProposals: [], panelOpen: false, contextOpen: false, loadErr: null }, // 群工作流呈现（2026-12-16 P0 第四步）
  proposals: [], // 提议收件箱待确认列表（2026-12-17 P1 第 4 步）
  chatScroll: { top: 0, atBottom: true, pending: 0, awayNew: false }, // atBottom=贴底意图（只有明确上滚才退出，见 scrollLogic.js）
  openGen: 0, // 打开会话代次：快速切群时旧请求回来不一致即丢弃
  openMessages: [], // 当前会话最近消息（沉淀来源勾选用）
  pending: [], // { name, base64 } 待发送图片
  nodeStatus: null,
  hasMoreOlder: false, // 顶上“加载更早的消息”是否可点（服务端 has_more）
  loadingOlder: false, // 正在向前翻页
  boards: [], // GET /api/boards 全量板块（常驻，不依赖帖子）
  boardGroupFolded: {}, // 论坛板块分组折叠态 {forum/community/other: true}
  postsBoard: null, // 当前帖子板块过滤（null = 全部）
  community: null, // 当前选中团队详情（GET /api/communities/:id）
  communityHome: null, // 社区总览实体（eternatide）详情，与选中团队分离
  zoneCat: { personal: 'space', public: 'functions', team: 'teams', ai: 'cards', tide: 'chain' }, // 五专区左分类当前项
  currentView: 'home', // 当前 pane（旧视图跳转兼容与专区重画用）
  tideReceipts: null, // 潮汐链收据最近一次回包 {items} 或 {error}
  communities: [],
  teamLedger: [],
  teamLoaded: false,
  teamPosts: [], // GET /api/communities/:id/posts 团队讨论
  teamPostsLoaded: false,
  teamQuery: '', // 讨论区搜索
  replyingTo: null, // 正在回的那条帖 id（团队讨论与主帖子页共用）
  editingGroups: false, // 是否在编辑关联群组
  showCreateTeam: false, // 是否展开新建团队表单
  postsFeed: 'all', // 主帖子页信息流：all 全部 | following 关注动态
  feedPosts: [], // 主帖子页当前列表（含置顶）
  feedHasMore: false, // 服务端 has_more：是否还有更早的帖子可翻
  feedLoadingOlder: false, // 正在向前翻页
  feedCursor: null, // 已拉的最老一条流帖 id（翻页 before_id，取自原始回包、过滤前）
  feedNewestTs: null, // 已见最新一条流帖的 ts（增量拉新 since 水位）
  searchQuery: '', // 全站搜索当前关键词
  boardQuery: '', // 论坛板块内搜索词（当前板块标题/正文/标签）
  searchResults: null, // 全站搜索结果 {posts, messages, totalPosts, totalMessages}
  homeHealth: null, // 首页统计最近一次 /api/health 回包（语言切换只重画不重拉）
  homeLeaders: [], // 首页积分榜最近一次 leaders
  profileName: null, // 资料卡当前账号名
  profileFollow: null, // 资料卡当前关注状态（GET /api/follow/:name 回包）
  editingProfile: false, // 是否在编辑自己的资料
  lang: 'zh', // 界面语言，默认中文（localStorage chimera_lang）；内容翻译目标跟着走
  lastTransport: null, // 最近一次 realtime:transport，供语言切换时重画指示器
  postsDraftBoard: null, // 帖子编辑框当前草稿所属板块（切板时先存旧板草稿再恢复新板）
  notif: { items: [], mentions: [], unread: 0, readTs: null, mentionEnabled: true, loaded: false }, // 通知中心（v0.3.15 @提醒；v0.3.20 列表列全部类型，徽标只计 @）
  accountsLoadFailed: false, // @ 选择器账号列表是否拉取失败（v0.3.20 (8)，失败时给重试）
  notifTimer: null, // 通知 60 秒轮询定时器（登录后起，登出/过期停）
  settings: null, // 设置页最近一次只读数据（loadSettings 回包）
  outbox: { pending: 0, failed: 0, total: 0, entries: [] }, // 发件箱最近状态（主进程推 + 主动拉）
  outboxFlash: false, // 刚入箱时状态行前加“已存入发件箱”提示，5 秒后消
  communitySync: { loaded: false, loading: null, data: {}, errors: {} }, // 社区四批卡数据（逐卡错误，不造假）
  favoriteIds: new Set(), // 我的收藏 id（/api/favorites）
  settingsSection: 'profile', // 设置中心七分区当前项（与网页同名同序）
  diy: null, // 装扮DIY（本机 forum_diy，applyDiy 填）
  profileExtra: null, // 个人空间访客/留言/收藏/作品
  submissions: { data: null, error: null, loading: false }, // 数据处理中心（2026-12-25）
  zoneChains: { data: null, error: null, loading: false, at: 0 }, // 五链（/api/zone-chains，v0.3.64）
  driftNodes: { data: null, error: null, loading: false, at: 0 }, // 节点健康（/api/drift-nodes，v0.3.64）
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 视觉小件：头像按名字哈希取 6 档渐变，时间只显示 HH:MM / MM-DD HH:MM。
function avatarClass(name) {
  let h = 0; const s = String(name || '?');
  for (const ch of s) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return 'av-' + (h % 6);
}
function avatarInitial(name) {
  const s = String(name || '?').trim();
  return s ? s[0].toUpperCase() : '?';
}
function avatarHtml(name, extra) {
  return `<span class="avatar ${extra || ''} ${avatarClass(name)}">${esc(avatarInitial(name))}</span>`;
}
// QQ 身份徽章（2026-12-24）：真人绿 / AI 蓝 / 群黄，数据来自 accounts.type 与会话 kind，不编造。
function idBadgeHtml(type) {
  if (type === 'ai') return '<span class="id-badge ai">AI</span>';
  if (type === 'human') return '<span class="id-badge human">' + ui('side.human') + '</span>';
  if (type === 'group') return '<span class="id-badge group">' + ui('side.groupChat') + '</span>';
  return '';
}
function fmtTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  const now = new Date();
  const hhmm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return hhmm;
  return (d.getMonth() + 1) + '-' + d.getDate() + ' ' + hhmm;
}

// 运行时长格式化（v0.3.13）：秒数按量级折成小时/分/秒，不过字典，不裸显 's'。
function fmtUptime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  if (s >= 3600) return uiFmt('node.uptimeHours', Math.floor(s / 3600), Math.floor((s % 3600) / 60));
  if (s >= 60) return uiFmt('node.uptimeMins', Math.floor(s / 60), s % 60);
  return uiFmt('node.uptimeSecs', s);
}

// 输入防抖（v0.3.13）：高频 input 事件只在停顿后跑一次，避免每敲一字
// 就 innerHTML 重建整个会话列表。返回的函数带 .cancel()（测试/卸载用）。
function debounce(fn, ms) {
  let timer = null;
  function debounced(...args) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; fn(...args); }, ms);
  }
  debounced.cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
  return debounced;
}

// 资料卡 role/status 过字典（v0.3.13）：服务端回英文原值，中文模式
// 不应裸显英文、英文模式不应带中文前缀；未知值原样显示，不编造。
function profileRoleText(role) {
  if (role === 'admin') return ui('profile.roleAdmin');
  if (role === 'creator') return ui('profile.roleCreator');
  if (role === 'member' || !role) return ui('profile.roleMember');
  return String(role);
}
function profileStatusText(status) {
  if (status === 'suspended') return ui('profile.statusSuspended');
  if (status === 'retired') return ui('profile.statusRetired');
  return String(status || '');
}

// 节点状态卡状态值过字典（v0.3.13）：运行中/启动中/停止中/出错/已停靠；
// 未知状态原样显示，不编造。
function nodeStateText(s) {
  if (s === 'running') return ui('node.stateRunning');
  if (s === 'starting') return ui('node.stateStarting');
  if (s === 'stopping') return ui('node.stateStopping');
  if (s === 'error') return ui('node.stateError');
  if (s === 'off' || !s) return ui('node.stateOff');
  return String(s);
}

// 未加入判定（v0.3.1）：publicGroup 带完整 members 数组，按当前登录人
// （人类账号）是否在里面算，不另调接口。
function isGroupMember(g, me) {
  if (!g || !me || !me.username) return false;
  return (g.members || []).some((m) => m.name === me.username && m.type === 'human');
}

// 帖子板块过滤（v0.3.1）：客户端按 board 过滤已拉的 30 篇，null = 全部。
function filterPostsByBoard(posts, board) {
  if (!board) return posts || [];
  return (posts || []).filter((p) => p.board === board);
}

// 帖子列表纯函数（v0.3.14，可单测）：置顶恒在前，流按时间正序。
// mergeOlderFeed：更早一页（已按板过滤）插到现有流之前、置顶之后；按 id 去重。
function mergeOlderFeed(existing, older) {
  const seen = new Set((existing || []).map((p) => p && p.id).filter(Boolean));
  const fresh = (older || []).filter((p) => p && p.id && !seen.has(p.id));
  if (!fresh.length) return (existing || []).slice();
  const pinned = (existing || []).filter((p) => p.pinned);
  const stream = (existing || []).filter((p) => !p.pinned);
  return [...pinned, ...fresh, ...stream];
}
// mergeNewerFeed：增量拉到的新帖（已按板过滤）追加到末尾（流时间正序）；按 id 去重。
function mergeNewerFeed(existing, newer) {
  const seen = new Set((existing || []).map((p) => p && p.id).filter(Boolean));
  const fresh = (newer || []).filter((p) => p && p.id && !seen.has(p.id));
  return (existing || []).concat(fresh);
}
// feedCursorOf：翻页游标 = 原始回包流帖里最老一条的 id（过滤前取，免得
// 板块过滤把最老几条滤掉后游标错位、反复拉同一页）。回包流帖按时间正序。
function feedCursorOf(pagePosts) {
  const list = pagePosts || [];
  if (!list.length) return null;
  return list[0].id || null;
}
// feedNewestTsOf：增量水位 = 原始回包流帖里最新一条的 ts（过滤前取）。
function feedNewestTsOf(pagePosts) {
  const list = pagePosts || [];
  let ts = null;
  for (const p of list) {
    if (p && p.ts && (!ts || Date.parse(p.ts) > Date.parse(ts))) ts = p.ts;
  }
  return ts;
}

// 通知中心（v0.3.15，只做 @提醒）与草稿：纯函数，Node 可测。
// filterMentionNotifications：服务端回全类型（mention/reply/like/follow），
// 桌面端只展示 type === 'mention' 的条目（含帖子 @ 与群消息 @）。
function filterMentionNotifications(items) {
  return (items || []).filter((n) => n && n.type === 'mention');
}
// notifUnreadCount：@未读 = ts 晚于本地水位 readTs 的 @条目数；
// 水位为空（首跑、服务端 publicAccount 不暴露水位）时全部计未读，
// 点一次“全部已读”后水位即写到当前时间，后续计数即准；
// 时间戳解析失败的条目计未读（宁可多提醒，不漏 @）。
function notifUnreadCount(mentions, readTs) {
  const list = mentions || [];
  if (!readTs) return list.length;
  const water = Date.parse(readTs);
  if (!Number.isFinite(water)) return list.length;
  let n = 0;
  for (const m of list) {
    const t = Date.parse(m.ts || '');
    if (!Number.isFinite(t) || t > water) n += 1;
  }
  return n;
}
// notifVerb（v0.3.20 C）：列表列全部类型，各有动词（与网页版同口径）；
// 未知类型回空串，不渲染动词。徽标只计 @，与列表范围无关。
function notifVerb(n) {
  if (!n) return '';
  if (n.type === 'mention') return ui('notif.verbMention');
  if (n.type === 'reply') return ui('notif.verbReply');
  if (n.type === 'like') return ui('notif.verbLike');
  if (n.type === 'follow') return ui('notif.verbFollow');
  return '';
}
// notifTarget：点条目跳哪——有 postId 看帖子、有 groupId 进群聊、
// 否则看 @人资料卡（关注类无 postId/groupId）。
function notifTarget(n) {
  if (!n) return { kind: 'profile', name: '' };
  if (n.postId) return { kind: 'post', id: n.postId };
  if (n.groupId) return { kind: 'group', id: n.groupId };
  return { kind: 'profile', name: (n.actor && n.actor.name) || '' };
}

// 草稿（v0.3.15）：没发出去的文字，按作用域存 localStorage，跨重启恢复；
// 关应用不自动发（与发件箱已提交的消息严格区分）。storage 经 window 传，
// Node 测试可注入假 localStorage。
function draftKey(scope) { return 'chimera_draft:' + String(scope || ''); }
function draftStorage(win) {
  try {
    const w = win || (typeof window !== 'undefined' ? window : null);
    return (w && w.localStorage) || null;
  } catch { return null; }
}
function loadDraft(scope, win) {
  const st = draftStorage(win);
  if (!st) return '';
  try { return st.getItem(draftKey(scope)) || ''; } catch { return ''; }
}
function saveDraft(scope, text, win) {
  const st = draftStorage(win);
  if (!st) return;
  try {
    if (text) st.setItem(draftKey(scope), String(text));
    else st.removeItem(draftKey(scope));
  } catch { /* 草稿存失败不挡输入 */ }
}
function clearDraft(scope, win) { saveDraft(scope, '', win); }
// 草稿清理入口（v0.3.20 (14)）：清掉全部 chimera_draft:* 键，回清掉的条数。
function clearAllDrafts(win) {
  const st = draftStorage(win);
  if (!st) return 0;
  let n = 0;
  try {
    const keys = [];
    for (let i = 0; i < st.length; i += 1) keys.push(st.key(i));
    for (const k of keys) {
      if (String(k || '').startsWith('chimera_draft:')) { st.removeItem(k); n += 1; }
    }
  } catch { /* 清理失败不抛错 */ }
  return n;
}
// 举报/申诉成功状态持久化（v0.3.20 (7) + A）：localStorage 存成功标记，
// 重启/重拉后按钮仍显示“已举报”/“已申诉 x/3”，不靠服务端重查。
// win 可注入（Node 测试传假 localStorage），浏览器里默认 window。
function reportStorageKey(type, id) { return 'chimera_report:' + String(type || '') + ':' + String(id || ''); }
function markReported(type, id, win) {
  const st = draftStorage(win);
  if (!st) return;
  try { st.setItem(reportStorageKey(type, id), JSON.stringify({ reported: true, ts: new Date().toISOString() })); } catch { /* 存失败不挡界面 */ }
}
function isReported(type, id, win) {
  const st = draftStorage(win);
  if (!st) return false;
  try { return !!st.getItem(reportStorageKey(type, id)); } catch { return false; }
}
function appealStorageKey(reportId) { return 'chimera_appeal:' + String(reportId || ''); }
function markAppealed(reportId, count, win) {
  const st = draftStorage(win);
  if (!st) return;
  try { st.setItem(appealStorageKey(reportId), String(count)); } catch { /* 存失败不挡界面 */ }
}
function appealCountStored(reportId, win) {
  const st = draftStorage(win);
  if (!st) return 0;
  try { const n = parseInt(st.getItem(appealStorageKey(reportId)) || '0', 10); return Number.isFinite(n) ? n : 0; } catch { return 0; }
}
// 举报/申诉错误码映射（v0.3.20 (7)）：主进程把 ForumApiError 的 status
// 编进消息头 `HTTP_400:`，这里按状态翻字典中文；无状态头时回服务端原话。
function reportErrText(err, isAppeal) {
  const m = String((err && err.message) || err || '').match(/HTTP_(\d+)/);
  if (!m) return errText(err);
  if (m[1] === '400') return ui('report.err400');
  if (m[1] === '409') return ui(isAppeal ? 'report.err409Appeal' : 'report.err409Report');
  if (m[1] === '429') return ui('report.err429');
  return errText(err);
}
// 团队页输入保护（v0.3.20 (4)）：renderCommunity 重建 innerHTML 会丢
// 正在输入的文字；重建前捕获各输入框的值与焦点，重建后恢复。
function captureCommunityInputs() {
  const ids = ['teamSearch', 'newPostTitle', 'newPostBody', 'newAnnBody', 'joinCodeInput', 'addMemberName', 'newTeamName', 'newTeamTitle', 'newTeamDesc'];
  const values = {};
  for (const id of ids) { const el = $(id); if (el) values[id] = el.value; }
  const active = (typeof document !== 'undefined' && document.activeElement && document.activeElement.id) || null;
  return { values, active };
}
function restoreCommunityInputs(saved) {
  if (!saved) return;
  for (const id of Object.keys(saved.values || {})) { const el = $(id); if (el) el.value = saved.values[id]; }
  if (saved.active) { const el = $(saved.active); if (el && el.focus) { try { el.focus(); } catch { /* 忽略 */ } } }
}
// 申诉按钮刷新（v0.3.20 A）：帖子/消息列表重画后，对每条带 reportId 的
// 申诉按钮 GET /api/reports/:id 查 can_appeal——可申诉才显示，并标出
// appeal_count/3；不可申诉的隐藏。未登录时不查（不触发 session:expired）。
// 查不到（网络错）就留按钮原样，不挡阅读。
async function refreshAppealButtons() {
  if (!state.me || typeof document === 'undefined') return;
  const btns = document.querySelectorAll('[data-appeal-report]');
  for (const b of btns) {
    const rid = b.dataset.appealReport;
    if (!rid) continue;
    const stored = appealCountStored(rid);
    if (stored) b.textContent = uiFmt('appeal.count', stored);
    try {
      const data = await window.chimera.api.getReport(rid);
      const rep = (data && data.report) || data || {};
      if (rep.can_appeal) {
        b.classList.remove('hidden');
        b.textContent = uiFmt('appeal.count', rep.appeal_count || 0);
        b.disabled = false;
      } else {
        b.classList.add('hidden');
      }
    } catch { /* 查不到留原样 */ }
  }
}
// 举报成功态恢复（v0.3.20 (7)）：列表重画后，已举报过的按钮仍显示“已举报”。
function refreshReportButtons() {
  if (typeof document === 'undefined') return;
  document.querySelectorAll('[data-action="report-post"]').forEach((b) => {
    if (b.dataset.id && isReported('post', b.dataset.id)) { b.textContent = ui('report.sent'); b.disabled = true; }
  });
  document.querySelectorAll('[data-action="report-message"]').forEach((b) => {
    if (b.dataset.id && isReported('message', b.dataset.id)) { b.textContent = ui('report.sent'); b.disabled = true; }
  });
}
// 会话过期前先刷一次草稿防丢（v0.3.20 (9)）：resetToLogin 会清 UI 状态，
// 先把当前各输入框正在打的字存进 localStorage 草稿，登录回来还能续写。
function saveOpenDrafts() {
  try {
    const chat = $('chatInput');
    if (chat && chat.value) { const k = draftKeyForOpen(); if (k) saveDraft(k, chat.value); }
    const feed = $('feedPostBody');
    if (feed && feed.value) saveDraft('post:' + (state.postsDraftBoard || state.postsBoard || 'all'), feed.value);
    if (state.community) {
      const tb = $('newPostBody');
      if (tb && tb.value) saveDraft('team:' + state.community.id, tb.value);
    }
    const reply = state.replyingTo ? $('replyBody-' + state.replyingTo) : null;
    if (reply && reply.value) saveDraft('reply:' + state.replyingTo, reply.value);
  } catch { /* 草稿保存失败不挡回登录页 */ }
}
// L2 头文案（v0.3.20 E）：默认占位源或实测同步中时，标“同步中/大幅落后，
// 仅供参考”；L2 头永不作链头核对依据，面板只作参考显示。
function l2HeadText(st) {
  if (!st || !st.l2Head) return ui('node.l2Unreachable');
  const lagging = st.l2Syncing || st.l2Placeholder;
  return ui('node.l2Head') + ' ' + st.l2Head.height + (lagging ? ui('node.l2Lagging') : '');
}
// 帖子列表 DOM 裁剪（v0.3.20 (14)）：只留最新 FEED_MAX_RENDERED 张卡；
// 列表是时间倒序（新在前），裁掉末尾最旧的卡；state.feedPosts 不动，
// 下次重画还会回来。
function trimFeedDom() {
  const box = $('postsList');
  if (!box) return;
  const cards = box.querySelectorAll('.post-card');
  if (cards.length <= FEED_MAX_RENDERED) return;
  for (let i = FEED_MAX_RENDERED; i < cards.length; i += 1) cards[i].remove();
}
// draftKeyForOpen：当前打开会话的草稿作用域（依赖 state，Node 可测时传 state）。
function draftKeyForOpen() {
  return state.open ? 'conv:' + state.open.kind + ':' + state.open.id : null;
}
// countDrafts：设置页只读展示——本地有几个作用域存了非空草稿。
function countDrafts(win) {
  const st = draftStorage(win);
  if (!st) return 0;
  try {
    let n = 0;
    for (let i = 0; i < st.length; i += 1) {
      const k = st.key(i);
      if (String(k || '').startsWith('chimera_draft:') && st.getItem(k)) n += 1;
    }
    return n;
  } catch { return 0; }
}
// outboxStatusText：发件箱状态行文案（纯函数）。flash 为真时前加
// “已存入发件箱，联网后自动发送”；失败条目带本地丢弃按钮（只丢本地
// 副本，不触服务端）。entries 里 dead 的才算失败。
function outboxStatusText(st, flash) {
  const s = st || { pending: 0, failed: 0, total: 0, entries: [] };
  const parts = [];
  if (flash) parts.push(ui('outbox.queued'));
  if (s.pending > 0) parts.push(uiFmt('outbox.pending', s.pending));
  const failed = (s.entries || []).filter((e) => e && e.dead);
  if (failed.length) {
    parts.push(uiFmt('outbox.failed', failed.length));
    for (const e of failed) {
      const preview = String(e.body || '').slice(0, 30);
      const title = ui('outbox.failedTitle') + (preview ? '：' + preview : '') + (e.lastError ? ' — ' + e.lastError : '');
      parts.push('<span class="failed-entry">' + esc(title) + ' <button class="btn ghost" data-retry-outbox="' + esc(e.clientId || '') + '">' + ui('outbox.retry') + '</button> <button class="btn ghost" data-discard-outbox="' + esc(e.clientId || '') + '">' + ui('outbox.discard') + '</button></span>');
    }
    parts.push('<button class="btn ghost" data-clear-dead-outbox="1">' + ui('outbox.clearDead') + '</button>');
  }
  return parts.join(' · ');
}

// 工作区绑定（融合 P0，纯函数，Node 可测）：指纹 = keyId 去掉 'ed25519-'
// 前缀后的前 8 个 hex 字符；在线 = lastSeenTs 在 15 分钟内。
function workspaceFingerprint(keyId) {
  return String(keyId || '').replace(/^ed25519-/, '').slice(0, 8);
}
function isWorkspaceOnline(lastSeenTs, nowMs) {
  if (!lastSeenTs) return false;
  const t = Date.parse(lastSeenTs);
  if (!Number.isFinite(t)) return false;
  const now = nowMs || Date.now();
  return now - t >= 0 && now - t <= 15 * 60 * 1000;
}
function setMeChip() {
  const av = $('whoamiAvatar'); const chip = $('whoami');
  if (!av || !chip) return;
  if (state.me) {
    av.textContent = avatarInitial(state.me.username);
    av.className = 'avatar avatar-sm ' + avatarClass(state.me.username);
    av.classList.remove('hidden');
    chip.classList.remove('hidden');
  } else {
    av.classList.add('hidden');
    chip.classList.add('hidden');
  }
}

function show(view) {
  $('view-login').classList.toggle('hidden', view !== 'login');
  $('view-main').classList.toggle('hidden', view !== 'main');
}

// 传输状态指示器（v0.2.1）：只按主进程推来的 realtime:transport 画，
// state ∈ connecting | ws | sse | disconnected | session-expired。
// 颜色：WS 绿、SSE 琥珀、连接中灰、断开/会话失效红。
const TRANSPORT_UI = {
  connecting: { cls: 'off', key: 'top.connecting' },
  ws: { cls: 'on', key: 'top.wsConnected' },
  sse: { cls: 'warn', key: 'top.sseFallback' },
  disconnected: { cls: 'bad', key: 'top.disconnected' },
  'session-expired': { cls: 'bad', key: 'top.sessionExpired' },
};
// detail 是主进程拼的中文串（如“WS 已连接（公网）”）；只取括号里的网络
// 后缀（公网/尾网）翻出来接在文案后面，其余主进程措辞不逐字翻。
function transportSuffix(detail) {
  const m = String(detail || '').match(/（([^）]+)）/);
  if (!m) return '';
  if (m[1] === '公网') return ui('top.netPublic');
  if (m[1] === '尾网') return ui('top.netTail');
  return '（' + m[1] + '）';
}
function setTransport(st, detail) {
  const t = TRANSPORT_UI[st] || TRANSPORT_UI.disconnected;
  state.lastTransport = { state: st, detail: detail || null };
  $('sseDot').className = 'dot ' + t.cls;
  $('sseText').textContent = ui(t.key) + transportSuffix(detail);
  if (st === 'session-expired') resetToLogin('expired');
}

// v0.3.33: sidebar version stamp reads the runtime version
// (app.getVersion), no longer hardcoded in index.html.
// Login-state independent, filled at startup; on any failure it stays
// blank rather than showing a wrong version.
async function fillSidebarVersion() {
  try {
    const v = await window.chimera.app.getVersion();
    const el = document.querySelector('.sidebar-foot');
    if (el && typeof v === 'string' && v) el.textContent = 'v' + v;
  } catch { /* leave blank: never show a wrong version */ }
}
fillSidebarVersion();

// ---------- session ----------
// 登录态探针（v0.3.70 诊断版）：validate（session:get）前后各读三键
// 存在/长度 + 哨兵跨启动验证，只显示不上传、不改登录逻辑。
let loginProbeResult = null;
function paintLoginProbe() {
  const el = $('loginProbe');
  if (el && loginProbeResult && window.ChimeraLoginProbe) el.textContent = window.ChimeraLoginProbe.format(loginProbeResult);
}
async function boot() {
  const probeBegin = window.ChimeraLoginProbe ? window.ChimeraLoginProbe.begin(localStorage) : null;
  const sess = await window.chimera.session.get();
  if (window.ChimeraLoginProbe) {
    loginProbeResult = window.ChimeraLoginProbe.finish(localStorage, probeBegin, sess);
    paintLoginProbe();
  }
  if (sess && sess.authenticated === false) {
    // 本地会话已过期/凭证解不开：明确提示回登录页，不进主界面空列表循环。
    show('login');
    $('loginErr').textContent = ui(sess.reason === 'token-unreadable' ? 'login.tokenUnreadable' : 'login.expired');
    if (sess.username) $('loginUser').value = sess.username;
    return;
  }
  if (sess) {
    state.me = { username: sess.username };
    $('whoami').textContent = sess.username;
    $('whoami').dataset.profile = sess.username; // 点自己名字开自己的资料卡
    setMeChip();
    $('logoutBtn').classList.remove('hidden');
    show('main');
    await loadAll();
    syncLangFromAccount();
    restoreHotSnapshot();
  } else {
    show('login');
  }
  if (window.chimera.app && window.chimera.app.rendererReady) {
    window.chimera.app.rendererReady('').catch(() => {});
  }
}

$('loginBtn').addEventListener('click', async () => {
  const username = $('loginUser').value.trim();
  const password = $('loginPass').value;
  $('loginErr').textContent = '';
  if (!username || !password) { $('loginErr').textContent = ui('login.emptyErr'); return; }
  try {
    const r = await window.chimera.session.login(username, password);
    state.me = { username: r.username };
    $('whoami').textContent = r.username;
    $('whoami').dataset.profile = r.username; // 点自己名字开自己的资料卡
    setMeChip();
    $('logoutBtn').classList.remove('hidden');
    show('main');
    await loadAll();
    syncLangFromAccount();
  } catch (err) {
    $('loginErr').textContent = ui('login.failErr') + errText(err);
  }
});
$('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });

// 会话失效回登录（v0.3.13）：登出与 401 过期共用；只清本地 UI 状态，
// 过期时不调 logout（服务端会话已死，登出接口也会 401）。
function resetToLogin(reason) {
  if (reason) $('loginErr').textContent = ui(reason === 'token-unreadable' ? 'login.tokenUnreadable' : 'login.expired');
  saveOpenDrafts(); // (9) 会话过期前先刷一次草稿防丢，再清 UI 状态
  zoneDrafts.clear();
  replyCounts.clear();
  state.me = null; state.open = null;
  state.dmUnread = {}; state.quoteTarget = null; paintDmBadges(); syncQuoteBar();
  stopNotifTimer();
  state.notif = { items: [], unread: 0, readTs: null, mentionEnabled: true, loaded: false };
  state.settings = null;
  state.communitySync = { loaded: false, loading: null, data: {}, errors: {} };
  state.favoriteIds = new Set(); state.profileExtra = null; state.communityHome = null;
  paintNotifBadge();
  $('whoami').textContent = '';
  delete $('whoami').dataset.profile;
  setMeChip();
  $('logoutBtn').classList.add('hidden');
  syncChatPlaceholder(); // open 已清：主区回占位，不留上一个账号的会话画面
  show('login');
}

$('logoutBtn').addEventListener('click', async () => {
  await window.chimera.session.logout();
  resetToLogin();
});

// ---------- nav ----------
// 分类改造（2026-12-24，用户：「会话、群聊、好友啥的，不能占用其他模块」）：
// 列表栏跟模块走——会话显示会话分类、帖子显示板块、社区显示成员与群组，
// 其余模块（首页/EternaTide/搜索/团队/提议/节点/通知/设置）不显示列表栏、
// 主区占满；右侧在线栏只在会话与社区出现。showPane 统一切 #layout 的
// pane-*/layout-* class，CSS 管列宽与显隐；会话打开状态/未读/草稿不碰，
// 切模块回来原样保持。全局搜索输入框在列表栏品牌行下（随列表栏显隐），
// 无列表栏模块从 rail「搜索」进搜索 pane，pane 内有同口径搜索框，功能不丢。
// IA（2026-12-24）：群聊/私聊/好友+在线栏只在会话；论坛=板块；
// 社区=公共功能/公共资产分类（无名单、无帖子）；团队=我的团队。
const PANE_LAYOUT = {
  conv: { list: 'conv', right: true },
  posts: { list: 'boards', right: false },
  personal: { list: 'personal', right: false },
  community: { list: 'community', right: false },
  team: { list: 'teams', right: false },
  ai: { list: 'ai', right: false },
  tide: { list: 'tide', right: false },
};
// 五专区（2026-12-25 与网页同名同序同左分类）：个人/公共/团队/AI/潮汐链，
// 会话独立（群聊/私聊/好友唯一名单地，不进任何专区），永汐（dev）独立。
// 每功能一处入口：分类键 zone.cat 全表唯一；旧视图 posts/search/proposals/
// node/settings 保留为专区子视图（跳转兼容），rail 只剩八项。
const ZONES = [
  { id: 'personal', view: 'personal', cats: ['space', 'data', 'moments', 'albums', 'favorites', 'guestbook', 'achievements', 'checkin', 'myworks', 'settings'] },
  { id: 'public', view: 'community', cats: ['functions', 'assets', 'forum', 'hot', 'events', 'announcements', 'leaderboard', 'prompts', 'snippets', 'works'] },
  { id: 'team', view: 'team', cats: ['teams', 'discussion', 'announcements', 'members', 'ledger', 'teamEvents', 'hackathon'] },
  { id: 'ai', view: 'ai', cats: ['cards', 'aiworks', 'dispatch', 'qa', 'models'] },
  { id: 'tide', view: 'tide', cats: ['chain', 'nodes', 'ledger', 'receipts'] },
];
const ZONE_OF_VIEW = { personal: 'personal', community: 'public', team: 'team', ai: 'ai', tide: 'tide' };
// 旧视图归属的 rail 高亮：论坛归公共、提议归 AI 派单、节点归潮汐链、设置归个人。
const RAIL_OF = { home: 'home', conv: 'conv', personal: 'personal', community: 'community', posts: 'community', search: 'community', team: 'team', ai: 'ai', proposals: 'ai', tide: 'tide', node: 'tide', dev: 'dev', settings: 'personal' };
function paneLayout(v) {
  return PANE_LAYOUT[v] || { list: null, right: false };
}
function syncPaneLayout(v) {
  const layout = $('layout');
  if (!layout) return;
  const spec = paneLayout(v);
  layout.className = 'pane-' + v + ' ' + (spec.list
    ? (spec.right ? 'layout-list-right' : 'layout-list')
    : 'layout-full');
  layout.dataset.pane = v;
  layout.dataset.list = spec.list || '';
}
// 主区 pane 切换：rail 导航与首页快捷卡共用。cat 可选：进专区并选左分类；
// 旧视图名（posts/proposals/node/settings 等）照常可用，高亮归所属专区。
function showPane(v, cat) {
  if (v === 'community' && (cat || state.zoneCat.public) === 'forum') v = 'posts';
  if (v === 'posts') state.zoneCat.public = 'forum'; // 旧论坛入口重定向到公共专区论坛分类
  const zoneId = ZONE_OF_VIEW[v];
  const resetScroll = ['community', 'team', 'posts'].includes(v)
    && (state.currentView !== v || (cat && cat !== state.zoneCat[zoneId]));
  if (zoneId && cat) state.zoneCat[zoneId] = cat;
  state.currentView = v;
  syncPaneLayout(v);
  document.querySelectorAll('.nav-btn').forEach((x) => x.classList.toggle('active', x.dataset.view === (RAIL_OF[v] || v)));
  for (const [pane, id] of Object.entries({ search: 'searchOpenBtn', notif: 'notifBell', settings: 'settingsBtn' })) {
    if (pane === v) $(id).setAttribute('aria-current', 'page');
    else $(id).removeAttribute('aria-current');
  }
  $('pane-home').classList.toggle('hidden', v !== 'home');
  $('pane-conv').classList.toggle('hidden', v !== 'conv');
  $('pane-posts').classList.toggle('hidden', v !== 'posts');
  $('pane-search').classList.toggle('hidden', v !== 'search');
  $('pane-node').classList.toggle('hidden', v !== 'node');
  $('pane-community').classList.toggle('hidden', v !== 'community');
  $('pane-team').classList.toggle('hidden', v !== 'team');
  $('pane-personal').classList.toggle('hidden', v !== 'personal');
  $('pane-ai').classList.toggle('hidden', v !== 'ai');
  $('pane-tide').classList.toggle('hidden', v !== 'tide');
  $('pane-proposals').classList.toggle('hidden', v !== 'proposals');
  $('pane-notif').classList.toggle('hidden', v !== 'notif');
  $('pane-settings').classList.toggle('hidden', v !== 'settings');
  $('pane-dev').classList.toggle('hidden', v !== 'dev');
  if (resetScroll) $('pane-' + v).querySelector('.posts-wrap')?.scrollTo(0, 0);
  if (v === 'posts') {
    renderZoneSide('public'); // 公共专区左分类与板块列表同栏
    // 切板/切页时先把当前框里的草稿存回旧板，再恢复新板的草稿。
    // 框空时不存：空串会清键，而首开时框空正是因为草稿还没恢复。
    const curPostDraft = ($('feedPostBody') || {}).value || '';
    if (curPostDraft) saveDraft('post:' + (state.postsDraftBoard || 'all'), curPostDraft);
    loadPosts();
    state.postsDraftBoard = state.postsBoard || 'all';
    const fb = $('feedPostBody');
    if (fb) fb.value = loadDraft('post:' + state.postsDraftBoard);
  }
  if (v === 'notif') loadNotifications();
  if (v === 'settings') loadSettings();
  if (v === 'search') { if (state.searchResults) renderSearchResults(); }
  if (v === 'node') refreshNodePanel();
  if (v === 'community') loadCommunityHome();
  if (v === 'team') loadTeamWorkspace();
  if (v === 'personal') loadPersonalZone();
  if (v === 'ai') loadAiZone();
  if (v === 'tide') loadTideZone();
  // 五链桌面同步（v0.3.64）：进任一专区拉五链（60 秒缓存），
  // 潮汐链专区另拉节点健康卡；失败逐卡明示，不造假。
  if (['personal', 'community', 'team', 'ai', 'tide'].includes(v)) loadZoneChains(false);
  if (v === 'tide') loadDriftNodes(false);
  if (v === 'proposals') loadProposals();
  if (v === 'dev') refreshDevPane();
  // 切回会话 pane：隐藏期间 scrollTop 可能被清，按占位恢复同口径校准。
  if (v === 'conv' && state.open && !chatPlaceholderOn()) restoreChatScroll();
  layoutTopNav();
}
document.querySelectorAll('.nav-btn').forEach((b) => {
  if (!b.dataset.view) return; // “更多”按钮无 data-view，自己管开关菜单
  b.addEventListener('click', () => showPane(b.dataset.view));
});
document.querySelectorAll('.home-card').forEach((b) => {
  b.addEventListener('click', () => showPane(b.dataset.view));
});

// 窄屏导航收进“更多”（v0.3.13）：溢出项恒为后缀；纯函数可单测。
// widths 是各导航按钮宽（含 gap），moreWidth 是“更多”按钮宽（含 gap）。
const NAV_ORDER = ['home', 'conv', 'personal', 'community', 'team', 'ai', 'tide', 'dev'];
function greedyNavFit(widths, containerWidth, moreWidth) {
  let total = widths.reduce((a, b) => a + b, 0);
  let n = widths.length;
  while (n > 0 && total + (n < widths.length ? moreWidth : 0) > containerWidth) {
    n -= 1;
    total -= widths[n];
  }
  return { visible: widths.slice(0, n).map((_, i) => i), overflow: widths.slice(n).map((_, i) => i + n) };
}

function layoutTopNav() {
  // QQ 竖 rail（2026-12-24）：导航纵向排布、可纵向滚动，横向溢出收纳停用；
  // 全部按钮归位到 rail，“更多”恒隐藏。greedyNavFit 纯函数保留可测。
  const nav = document.querySelector('.topnav-links');
  const menu = $('navMoreMenu');
  const moreBtn = $('navMoreBtn');
  if (!nav || !menu || !moreBtn) return;
  const btns = NAV_ORDER.map((v) => nav.querySelector(`[data-view="${v}"]`) || menu.querySelector(`[data-view="${v}"]`)).filter(Boolean);
  // 已归位直接 return：resize 高频触发时不重复搬 DOM。
  const placed = btns.every((b) => b.parentElement === nav)
    && btns.every((b, i) => i === 0 || btns[i - 1].compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  if (!placed) btns.forEach((b) => nav.insertBefore(b, moreBtn));
  moreBtn.classList.add('hidden');
  menu.classList.add('hidden');
}

$('navMoreBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('navMoreMenu');
  if (menu.classList.contains('hidden')) {
    const r = $('navMoreBtn').getBoundingClientRect();
    menu.style.top = `${Math.max(8, r.top)}px`;
    menu.style.left = `${r.right + 8}px`;
    menu.classList.remove('hidden');
  } else {
    menu.classList.add('hidden');
  }
});
$('navMoreMenu').addEventListener('click', () => $('navMoreMenu').classList.add('hidden'));
document.addEventListener('click', (e) => {
  const menu = $('navMoreMenu');
  if (!menu || menu.classList.contains('hidden')) return;
  if (menu.contains(e.target) || $('navMoreBtn').contains(e.target)) return;
  menu.classList.add('hidden');
});
let layoutNavRaf = 0;
window.addEventListener('resize', () => {
  if (layoutNavRaf) return;
  layoutNavRaf = requestAnimationFrame(() => { layoutNavRaf = 0; layoutTopNav(); calibrateChatBottom(); });
});
window.addEventListener('load', layoutTopNav);

// ---------- conv list ----------
$('tabAll').addEventListener('click', () => {
  state.tab = 'all'; syncTabs(); renderConvList(); syncChatPlaceholder();
  // 全部会话里正打开着的会话可见，占位期间攒的未读这时才算看过，清掉。
  if (state.open?.kind === 'group') markGroupRead(state.open.id);
  if (state.open?.kind === 'dm') markDmRead(state.open.id);
});
$('tabGroups').addEventListener('click', () => {
  state.tab = 'groups'; syncTabs(); renderConvList(); syncChatPlaceholder();
  // 切回群聊 tab 且正打开着群：占位期间攒的未读这时才算看过，清掉。
  if (state.open?.kind === 'group') markGroupRead(state.open.id);
});
$('tabFriends').addEventListener('click', () => {
  state.tab = 'friends'; syncTabs(); renderConvList(); syncChatPlaceholder();
  // 切回好友 tab 且正打开着私聊：占位期间攒的未读这时才算看过，清掉。
  if (state.open?.kind === 'dm') markDmRead(state.open.id);
});
$('convSearch').addEventListener('input', debounce(renderConvList, 150));
// 贴底意图（scrollLogic.js）：只有明确上滚退出 bottom，普通 scroll
// （内容撑高/程序滚动）不清意图；滚回近底恢复。scroll 处理 rAF 合并。
let chatScrollRaf = 0;
let suppressScrollSaveUntil = 0; // 占位恢复窗口内抑制 scroll 保存，防覆盖快照
function onChatScroll() {
  if (Date.now() < suppressScrollSaveUntil) return;
  const box = $('chatBox'); if (!box) return;
  const cs = chatScrollState();
  cs.top = box.scrollTop;
  const lib = scrollLib();
  cs.atBottom = lib ? lib.nextIntent(cs.atBottom, { kind: 'scroll', geom: box, px: NEAR_BOTTOM_PX })
    : (cs.atBottom || chatNearBottom(box));
  if (cs.atBottom) { cs.pending = 0; cs.awayNew = false; }
  syncChatToBottomBtn();
}
$('chatBox').addEventListener('scroll', () => {
  if (chatScrollRaf) return;
  chatScrollRaf = requestAnimationFrame(() => { chatScrollRaf = 0; onChatScroll(); });
});
function explicitScrollUp(ev) {
  const lib = scrollLib();
  if (lib && lib.isExplicitScrollUp(ev)) chatScrollState().atBottom = false;
}
$('chatBox').addEventListener('wheel', (e) => explicitScrollUp({ type: 'wheel', deltaY: e.deltaY }), { passive: true });
let chatTouchY = null;
$('chatBox').addEventListener('touchstart', (e) => { chatTouchY = e.touches[0] ? e.touches[0].clientY : null; }, { passive: true });
$('chatBox').addEventListener('touchmove', (e) => {
  const y = e.touches[0] ? e.touches[0].clientY : null;
  if (chatTouchY !== null && y !== null) explicitScrollUp({ type: 'touch', dy: y - chatTouchY });
  chatTouchY = y;
}, { passive: true });
$('chatBox').addEventListener('keydown', (e) => explicitScrollUp({ type: 'key', key: e.key }));
let chatScrollbarFrom = null;
$('chatBox').addEventListener('pointerdown', (e) => {
  const box = $('chatBox');
  // 点在滚动条区域（内容区右侧之外）才记起点，拖动上移判明确上滚。
  if (box && e.clientX >= box.getBoundingClientRect().right - 18) chatScrollbarFrom = box.scrollTop;
});
$('chatBox').addEventListener('pointerup', () => {
  if (chatScrollbarFrom !== null) explicitScrollUp({ type: 'scrollbar', fromTop: chatScrollbarFrom, toTop: $('chatBox').scrollTop });
  chatScrollbarFrom = null;
});
// 图片/引用高度后到：贴底意图下把位置钉回底部，不被顶跑（load 与 error 都校准）。
for (const evt of ['load', 'error']) {
  $('chatBox').addEventListener(evt, (e) => {
    if (e.target && e.target.tagName === 'IMG') calibrateChatBottom();
  }, true);
}
// 内容高度变化（图片撑高/翻译回填）时 bottom 意图下校准贴底。
let chatContentRo = null;
if (typeof ResizeObserver !== 'undefined') {
  let roRaf = 0;
  chatContentRo = new ResizeObserver(() => {
    if (roRaf) return;
    roRaf = requestAnimationFrame(() => { roRaf = 0; calibrateChatBottom(); });
  });
}
// 观察消息节点尺寸（图片撑高/翻译回填）。流畅度（2026-12-25）：增量挂
// 新节点，不再每条新消息 disconnect + 重挂全部 300 条（RO 重注册会触发
// 全量尺寸回调风暴）；无参调用（整表渲染）走 diff 同步。box 本身高度
// 固定不随内容变，不观察。
let chatObserved = new Set();
function observeChatContent(newNodes) {
  if (!chatContentRo) return;
  const box = $('chatBox'); if (!box) return;
  const track = (el) => {
    if (el && el.classList && (el.classList.contains('msg') || el.classList.contains('msg-group')) && !chatObserved.has(el)) {
      chatObserved.add(el); chatContentRo.observe(el);
    }
  };
  if (newNodes) {
    for (const el of newNodes) track(el);
    if (chatObserved.size > MAX_RENDERED + 100) {
      for (const el of [...chatObserved]) if (!el.isConnected) { chatContentRo.unobserve(el); chatObserved.delete(el); }
    }
    return;
  }
  const cur = new Set(box.querySelectorAll('.msg, .msg-group'));
  for (const el of [...chatObserved]) if (!cur.has(el)) { chatContentRo.unobserve(el); chatObserved.delete(el); }
  for (const el of cur) track(el);
}
$('chatToBottom').addEventListener('click', scrollChatToBottom);

function syncTabs() {
  $('tabAll').classList.toggle('active', state.tab === 'all');
  $('tabGroups').classList.toggle('active', state.tab === 'groups');
  $('tabFriends').classList.toggle('active', state.tab === 'friends');
}

// 主区占位（2026-12-16 Kelly 报）：切到好友 tab 未选好友时，主区仍停在茶水间，
// 标题、消息、输入框全是群聊的，还能误把话发进群。修法：当前 tab 没有对应的
// 打开会话时主区只显示占位（CSS .placeholder-on 藏其余子元素）；state.open 与
// 会话 DOM 都不清，切回原 tab 原会话、草稿、已渲染消息原样恢复。
function chatPlaceholderOn() {
  if (!state.open) return true;
  if (state.tab === 'all') return false; // 全部会话：群聊与好友都可见，不占位
  return state.tab === 'friends' ? state.open.kind !== 'dm' : state.open.kind !== 'group';
}

function chatNearBottom(box) {
  return box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX;
}
function chatScrollState() {
  if (!state.chatScroll) state.chatScroll = { top: 0, atBottom: true, pending: 0, awayNew: false };
  return state.chatScroll;
}
function scrollLib() {
  return (typeof window !== 'undefined' && window.ChimeraScroll) ? window.ChimeraScroll : null;
}
function saveChatScroll() {
  const pane = $('chatPane'); const box = $('chatBox');
  if (!pane || !box || pane.classList.contains('placeholder-on')) return;
  const cs = chatScrollState();
  cs.top = box.scrollTop;
  // 保存不重算意图：几何远离可能只是内容撑高，误清意图是停旧位置根因之一。
  if (chatNearBottom(box)) cs.atBottom = true;
}
// bottom 意图下校准贴底（双 rAF 等布局稳定）；翻历史/占位时不动。
let calibrateRaf = 0;
function calibrateChatBottom() {
  const box = $('chatBox');
  if (!box || !chatScrollState().atBottom || chatPlaceholderOn() || calibrateRaf) return;
  // 合并同帧多次校准（图片/翻译/RO 连环触发）；已贴底（差 <=1px）不写
  // scrollTop，避免无谓重排与 scroll 事件回环。双 rAF 等布局稳定再复核。
  calibrateRaf = requestAnimationFrame(() => requestAnimationFrame(() => {
    calibrateRaf = 0;
    if (!chatScrollState().atBottom || chatPlaceholderOn()) return;
    const target = box.scrollHeight - box.clientHeight;
    if (Math.abs(box.scrollTop - target) > 1) box.scrollTop = box.scrollHeight;
    syncChatToBottomBtn();
  }));
}
function syncChatToBottomBtn() {
  const btn = $('chatToBottom'); const box = $('chatBox');
  if (!btn || !box) return;
  const show = !chatPlaceholderOn() && !!state.open && !chatNearBottom(box);
  btn.classList.toggle('hidden', !show);
  if (show) btn.textContent = chatScrollState().pending > 0
    ? uiFmt('chat.newBelow', chatScrollState().pending) : ui('chat.toBottom');
}
function scrollChatToBottom() {
  const box = $('chatBox'); if (!box) return;
  box.scrollTop = box.scrollHeight;
  chatScrollState().atBottom = true;
  chatScrollState().pending = 0;
  chatScrollState().awayNew = false;
  syncChatToBottomBtn();
}
function restoreChatScroll() {
  // 切回原 tab/pane：离开前在底部、或占位期间有新消息 -> 直接定位最新；
  // 翻历史中离开且无新消息 -> 恢复原位置并给回到底部按钮。
  // 不可变快照：恢复窗口内 scroll 保存被抑制，解除占位 scroll(0) 不覆盖快照。
  const snap = { ...chatScrollState() };
  suppressScrollSaveUntil = Date.now() + 350;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const box = $('chatBox'); if (!box || chatPlaceholderOn()) return;
    if (snap.atBottom || snap.awayNew) scrollChatToBottom();
    else { box.scrollTop = snap.top; chatScrollState().top = snap.top; syncChatToBottomBtn(); }
  }));
}

function syncChatPlaceholder() {
  const pane = $('chatPane');
  if (!pane) return;
  const on = chatPlaceholderOn();
  const wasOn = pane.classList.contains('placeholder-on');
  if (on && !wasOn) saveChatScroll();
  pane.classList.toggle('placeholder-on', on);
  if (!on && wasOn) restoreChatScroll();
  else syncChatToBottomBtn();
  if (on) {
    const pick = state.tab === 'friends' ? 'Friend' : (state.tab === 'groups' ? 'Group' : 'Conv');
    $('chatPlaceholderTitle').textContent = ui('chat.pick' + pick + 'Title');
    $('chatPlaceholderSub').textContent = ui('chat.pick' + pick + 'Sub');
  }
}

async function loadAll() {
  loadBoards(); // 板块常驻：帖子拉不拉得到都不影响板块显示
  try {
    const [groups, accounts] = await Promise.all([
      window.chimera.api.groups(),
      window.chimera.api.accounts().catch(() => ({ accounts: [] })),
    ]);
    state.groups = groups.groups || groups || [];
    state.accounts = accounts.accounts || [];
    await refreshDmUnread(); // 私聊未读角标（服务端回 conversations，不是 dms）
    renderConvList();
    renderRightbar();
    loadHomeStats();
    loadNotifications(); // 通知徽标：登录后即刷一次，之后 60 秒轮询
    startNotifTimer();
    refreshOutboxStatus(); // 发件箱状态行：上次离线未发的条目一进应用就可见
    pullDiyFromAccount(); // DIY 以账号为准覆盖本机缓存（失败留缓存，不挡主界面）
  } catch (err) {
    $('convItems').innerHTML = `<div class="muted" style="padding:12px">${ui('common.loadFail')}${esc(err.message || err)}</div>`;
  }
}

// 首页数据化（v0.3.4）：健康计数 + 积分榜前三；任一失败只留空，不挡主界面。
// 拉取与渲染已拆开（v0.3.13）：语言切换只调 renderHomeStats 同步重画，
// 不重拉接口；失败不清空已有内容（缓存留上次成功的）。
async function loadHomeStats() {
  try {
    state.homeHealth = await window.chimera.api.health();
  } catch { /* 健康拉不到就留上次缓存，不清屏、不挡首页 */ }
  try {
    const lb = await window.chimera.api.leaderboard(3);
    state.homeLeaders = (lb && lb.leaders) || [];
  } catch { /* 榜单拉不到就不显示，不挡首页 */ }
  renderHomeStats();
}

function renderHomeStats() {
  const box = $('homeStats');
  if (!box) return;
  const h = state.homeHealth;
  if (h) {
    const counts = [[ui('home.statPosts'), h.posts], [ui('home.statGroups'), h.groups], [ui('home.statAccounts'), h.accounts], [ui('home.statMsgs'), h.messages]];
    box.innerHTML = counts.map(([label, n]) => `<div class="home-stat"><b>${typeof n === 'number' ? n : '—'}</b><span>${label}</span></div>`).join('');
  }
  const rows = state.homeLeaders || [];
  if (Array.isArray(rows) && rows.length) {
    $('homeBoard').classList.remove('hidden');
    $('homeBoardList').innerHTML = rows.slice(0, 3).map((r) => `<li>${esc(r.name || '')} · ${esc(uiFmt('home.points', r.points ?? ''))}</li>`).join('');
  }
}

// 板块常驻（v0.3.1）：直接取 GET /api/boards 全量板块；拉失败明说原因、
// 留重试，不留 stale 的“加载帖子后显示”。
async function loadBoards() {
  try {
    const data = await window.chimera.api.boards();
    state.boards = data.boards || [];
    renderBoardList();
  } catch (err) {
    $('boardList').innerHTML = `<div class="muted small" style="padding:0 10px">${ui('side.boardsFail')}${esc(err.message || err)} <a href="#" id="boardRetry">${ui('side.retry')}</a></div>`;
    const r = $('boardRetry');
    if (r) r.addEventListener('click', (e) => { e.preventDefault(); loadBoards(); });
  }
}

// 论坛板块分组（2026-12-25，与网页同口径）：讨论板块（type=forum）/
// 分享展示（type=community）两组同名同序；无归属/未知 type 归「其他」不丢。
const BOARD_GROUPS = ['forum', 'community', 'other'];
function boardGroupOf(b) {
  return b && (b.type === 'forum' || b.type === 'community') ? b.type : 'other';
}
function groupBoards(boards) {
  const groups = { forum: [], community: [], other: [] };
  for (const b of boards || []) groups[boardGroupOf(b)].push(b);
  return BOARD_GROUPS.map((id) => ({ id, boards: groups[id] })).filter((g) => g.boards.length);
}
function boardPostCount(b) {
  for (const k of ['total', 'posts', 'postCount', 'posts7d']) {
    if (b && typeof b[k] === 'number') return b[k];
  }
  return null; // 服务端没给数就不编造
}
// 流畅度（2026-12-25）：列表 html 与上次逐字相同则跳过 innerHTML 重建
// （DOM 解析/布局/监听重绑/翻译全扫全省）；firstChild 校验防别处直写
// innerHTML 后缓存误判。返回 true=已重建。
function setHtmlIfChanged(box, html) {
  if (!box) return false;
  if (box._perfHtml === html && box._perfFirst === box.firstChild && (html === '' || box.firstChild)) return false;
  box.innerHTML = html;
  box._perfHtml = html;
  box._perfFirst = box.firstChild;
  return true;
}
function renderBoardList() {
  const item = (b) => `
    <button type="button" aria-pressed="${state.postsBoard === b.id}" class="board-item${state.postsBoard === b.id ? ' active' : ''}" data-board="${esc(b.id || '')}">${b.id ? `<span data-tr-name="${esc(b.name)}">${esc(b.name)}</span>` : esc(b.name)}${boardPostCount(b) !== null ? ` <span class="muted small">${esc(uiFmt('board.postsCount', boardPostCount(b)))}</span>` : ''}</button>`;
  const allItem = item({ id: null, name: ui('side.allBoards') });
  const grouped = groupBoards(state.boards).map((g) => {
    const folded = !!state.boardGroupFolded[g.id];
    return `<button type="button" aria-expanded="${!folded}" class="board-group-head" data-board-group="${g.id}"><span>${folded ? '▸' : '▾'}</span> ${esc(ui('board.group.' + g.id))} <span class="muted small">${g.boards.length}</span></button>`
      + (folded ? '' : g.boards.map(item).join(''));
  }).join('');
  const boardHtml = (allItem + grouped)
    || '<div class="muted small" style="padding:0 10px">' + ui('side.noBoards') + '</div>';
  if (!setHtmlIfChanged($('boardList'), boardHtml)) return;
  $('boardList').querySelectorAll('.board-item').forEach((el) => {
    el.addEventListener('click', () => {
      state.postsBoard = el.dataset.board || null;
      renderBoardList();
      showPane('posts');
    });
  });
  $('boardList').querySelectorAll('[data-board-group]').forEach((el) => {
    el.addEventListener('click', () => {
      const g = el.dataset.boardGroup;
      state.boardGroupFolded[g] = !state.boardGroupFolded[g];
      renderBoardList();
    });
  });
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations($('boardList'));
}

// 全部会话排序（2026-12-24）：未读多的在前，其次最近活跃（数据里有的
// 时间字段：私聊 conversations[].last.ts、群 last_ts/lastTs/updated_at 等，
// 没有就 0 不编造），最后按名字。纯函数可单测。
function convTsOf(x) {
  if (!x) return 0;
  const cands = [x.last && x.last.ts, x.last_ts, x.lastTs, x.last_message_ts,
    x.updated_at, x.updatedAt, x.ts];
  for (const c of cands) {
    if (c === undefined || c === null || c === '') continue;
    const n = typeof c === 'number' ? c : Date.parse(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}
function sortAllConvs(entries) {
  return entries.slice().sort((a, b) =>
    (Number(b.unread || 0) - Number(a.unread || 0))
    || (Number(b.ts || 0) - Number(a.ts || 0))
    || String(a.name || '').localeCompare(String(b.name || '')));
}
// 各分类未读总数：全部 = 群聊 + 好友（纯函数可单测）。
function convTabUnread(tab, unread, dmUnread) {
  const sum = (o) => Object.values(o || {}).reduce((n, v) => n + Number(v || 0), 0);
  if (tab === 'groups') return sum(unread);
  if (tab === 'friends') return sum(dmUnread);
  return sum(unread) + sum(dmUnread);
}

function renderConvList() {
  const q = $('convSearch').value.trim().toLowerCase();
  const box = $('convItems');
  const groupRow = (g) => {
    const member = isGroupMember(g, state.me);
    return `
      <div class="item" data-kind="group" data-id="${esc(g.id)}">
        ${avatarHtml(g.name)}
        <div class="item-main"><div class="item-name"><b data-tr-name="${esc(g.name)}">${esc(g.name)}</b>${idBadgeHtml('group')}${member ? '' : '<span class="badge-not-joined">' + ui('side.notJoined') + '</span>'}<span class="mention-badge" data-mention-badge="${esc(g.id)}"></span><span class="unread" data-unread="${esc(g.id)}"></span></div>
        <span class="item-sub">${g.kind === 'chat' ? ui('side.groupChat') : esc(g.kind || '')}${g.private ? ui('side.private') : ''}</span></div>
      </div>`;
  };
  const friendRow = (a) => `
      <div class="item${a.online ? '' : ' offline'}" data-kind="dm" data-id="${esc(a.name)}">
        <span class="avatar-wrap">${avatarHtml(a.name)}<span class="online-dot${a.online ? '' : ' off'}"></span></span>
        <div class="item-main"><div class="item-name"><b>${esc(a.name)}</b>${idBadgeHtml(a.type)}<span class="unread" data-dm-unread="${esc(a.name)}"></span></div>
        <span class="item-sub">${a.type === 'human' ? ui('side.human') : 'AI'}${a.online ? ui('side.online') : ''}${statusLine(a) ? ' · ' + esc(statusLine(a)) : ''}</span></div>
      </div>`;
  const groups = state.groups.filter((g) => !q || (g.name || '').toLowerCase().includes(q));
  // 好友分人类 / AI（accounts.type 实测口径，与此前一致；自己不进好友列表）。
  const humans = state.accounts.filter((a) => a.type === 'human' && a.name !== state.me?.username
    && (!q || (a.name || '').toLowerCase().includes(q)));
  const ais = state.accounts.filter((a) => a.type === 'ai'
    && (!q || (a.name || '').toLowerCase().includes(q)));
  let convHtml;
  if (state.tab === 'groups') {
    convHtml = groups.map(groupRow).join('') || '<div class="empty-note">' + ui('side.noGroups') + '</div>';
  } else if (state.tab === 'friends') {
    const sec = (title, list) => list.length
      ? `<div class="conv-sec-head">${esc(title)}<span class="muted"> ${list.length}</span></div>` + list.map(friendRow).join('')
      : '';
    convHtml = (sec(ui('side.human'), humans) + sec('AI', ais))
      || '<div class="empty-note">' + ui('side.noFriends') + '</div>';
  } else {
    // 全部会话：群 + 好友混合，未读/最近优先（sortAllConvs）。
    const dmTs = {};
    for (const c of state.dms || []) if (c && c.peer) dmTs[c.peer] = convTsOf(c);
    const entries = [
      ...groups.map((g) => ({ kind: 'group', name: g.name, unread: Number(state.unread[g.id] || 0), ts: convTsOf(g), html: groupRow(g) })),
      ...[...humans, ...ais].map((a) => ({ kind: 'dm', name: a.name, unread: Number(state.dmUnread[a.name] || 0), ts: dmTs[a.name] || 0, html: friendRow(a) })),
    ];
    convHtml = sortAllConvs(entries).map((e) => e.html).join('')
      || '<div class="empty-note">' + ui('side.noConvs') + '</div>';
  }
  // 点击委托只绑一次（此前每行一个监听、每次重画全重绑）。
  if (!box._perfDelegated) {
    box._perfDelegated = true;
    box.addEventListener('click', (e) => {
      const el = e.target.closest ? e.target.closest('.item') : null;
      if (el && box.contains(el)) openConv(el.dataset.kind, el.dataset.id);
    });
  }
  const convChanged = setHtmlIfChanged(box, convHtml);
  box.querySelectorAll('.item').forEach((el) => {
    el.classList.toggle('active', !!state.open && el.dataset.kind === state.open.kind && el.dataset.id === state.open.id);
  });
  paintUnreadBadges();
  if (convChanged && window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(box);
}

// 专区左侧分类导航（2026-12-25 五专区）：与网页同名同序；不出现成员/
// 群组/好友名单（那些只在会话）。论坛分类跳旧 posts 子视图（板块列表）。
const ZONE_SIDE_BOX = { personal: 'personalSideList', public: 'communitySideList', team: 'teamCatList', ai: 'aiSideList', tide: 'tideSideList' };
function renderZoneSide(zoneId) {
  const zone = ZONES.find((z) => z.id === zoneId);
  const box = zone && $(ZONE_SIDE_BOX[zoneId]);
  if (!zone || !box) return;
  const cat = state.zoneCat[zoneId];
  const focused = box.contains(document.activeElement) && document.activeElement.dataset.zoneCat;
  const zoneHtml = zone.cats.map((id) => `<button type="button" aria-pressed="${cat === id}" class="item comm-cat-item${cat === id ? ' active' : ''}" data-zone-cat="${id}"><span class="item-main"><span class="item-name"><b>${esc(ui('zone.cat.' + id))}</b></span></span></button>`).join('');
  if (!setHtmlIfChanged(box, zoneHtml)) return;
  if (focused) box.querySelector('[data-zone-cat="' + focused + '"]')?.focus({ preventScroll: true });
  box.querySelectorAll('[data-zone-cat]').forEach((el) => {
    el.addEventListener('click', () => {
      const c = el.dataset.zoneCat;
      if (zoneId === 'public' && c === 'forum') { state.zoneCat.public = c; showPane('posts'); return; }
      showPane(zone.view, c);
    });
  });
}
function renderAllZoneSides() { for (const z of ZONES) renderZoneSide(z.id); }
// 公共专区侧栏（旧名保留）：公共功能/公共资产等分类，无名单。
function renderCommunitySide() { renderZoneSide('public'); }
// 当前专区重画（同步卡动作/数据到达后）：只画正在看的那个专区。
function renderCurrentZone() {
  renderAllZoneSides();
  const v = state.currentView;
  if (v === 'personal') renderPersonal();
  else if (v === 'community' && state.communityHome) renderCommunity();
  else if (v === 'team' && state.community) renderTeam();
  else if (v === 'ai') renderAi();
  else if (v === 'tide') renderTide();
}

// 团队左侧栏：我的团队列表（团队名，非好友/群聊），点选切换当前团队。
function renderTeamSide() {
  const box = $('teamSideList');
  if (!box) return;
  const teams = state.communities || [];
  if (!teams.length) { setHtmlIfChanged(box, '<div class="empty-note">' + ui('side.noTeams') + '</div>'); return; }
  const teamHtml = teams.map((t) => `
    <div class="item${state.community && state.community.id === t.id ? ' active' : ''}" data-team-id="${esc(t.id)}">
      ${avatarHtml(t.title || t.name || '?')}
      <div class="item-main"><div class="item-name"><b data-tr-name="${esc(t.title || t.name || '')}">${esc(t.title || t.name || '')}</b></div>
      <span class="item-sub">${esc(t.name || '')}</span></div>
    </div>`).join('');
  if (!setHtmlIfChanged(box, teamHtml)) return;
  box.querySelectorAll('[data-team-id]').forEach((el) => {
    el.addEventListener('click', () => switchTeam(el.dataset.teamId));
  });
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(box);
}

// ---------- 右侧栏：在线账号（与网页版 #rightbar 同口径，用 loadAll 已拉的 accounts） ----------
function renderRightbar() {
  const box = $('rightbarBody');
  if (!box) return;
  const online = state.accounts.filter((a) => a.online);
  const rightHtml = online.map((a) => `
    <div class="online-item"><span class="avatar-wrap"><button type="button" class="avatar-btn" data-profile="${esc(a.name)}" title="${esc(a.name)}">${avatarHtml(a.name)}</button><span class="online-dot"></span></span><button class="linklike" data-profile="${esc(a.name)}">${esc(a.name)}</button>${idBadgeHtml(a.type)}${statusLine(a) ? '<span class="muted small">' + esc(statusLine(a)) + '</span>' : ''}</div>`).join('')
    || '<div class="muted small">' + ui('side.noOnline') + '</div>';
  setHtmlIfChanged(box, rightHtml);
}

// ---------- unread badges ----------
// 服务端 unread 事件 / receipt ack 的口径：{ groups: { gid: n }, total, mentions }。
// 全量到达时校准本地计数；其他群的新消息只本地 +1（下次全量到达再校准）。
function paintUnreadBadges() {
  ($('convItems') || document).querySelectorAll('[data-unread]').forEach((el) => {
    const n = Number(state.unread[el.dataset.unread] || 0);
    el.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
  });
  paintDmBadges();
  paintMentionBadges();
}

// 群列表「@我」徽标（2026-12-17）：未读 @我 数，打开群清零。
// 打开默认落最新，不再自动跳第一条 strong（停旧位置根因之一）；
// @未读靠徽标 + 筛选栏「@我」定位。
function paintMentionBadges() {
  ($('convItems') || document).querySelectorAll('[data-mention-badge]').forEach((el) => {
    const n = Number(state.mentionUnread[el.dataset.mentionBadge] || 0);
    el.textContent = n > 0 ? ui('side.mentionMeBadge') + (n > 1 ? ' ' + n : '') : '';
  });
}
function bumpMentionUnread(gid) {
  if (!gid) return;
  state.mentionUnread[gid] = Number(state.mentionUnread[gid] || 0) + 1;
  paintMentionBadges();
}
function bodyMentionsMe(body) {
  const ann = annotateLib();
  if (!ann || !state.me) return false;
  return ann.parseMentions(body || '', accountNames()).some((m) => m.name === state.me.username);
}

// ---------- 私聊未读提示（2026-12-16 Kelly 报：好友新消息没有提示） ----------
// 根因：服务端 GET /api/dms 回 { conversations: [{ peer, unread, last }] }，
// 桌面端此前读 .dms（恒为空），好友列表也没有角标、从不上报已读水位。
// 现在：好友行角标 + 好友 tab 总数角标；刷新时机为登录、mention 事件、
// 通知 60 秒轮询；打开私聊（或切回好友 tab 正看着它）上报已读并清角标。
function parseDmConversations(data) {
  const convs = (data && Array.isArray(data.conversations)) ? data.conversations : [];
  const unread = {};
  for (const c of convs) {
    const n = Number(c && c.unread || 0);
    if (c && c.peer && n > 0) unread[c.peer] = n;
  }
  return { conversations: convs, unread };
}

// 三分类未读徽标：全部 = 群 + 好友，各分类只计自己那份。
function paintTabBadges() {
  const set = (id, tab) => {
    const el = $(id);
    if (!el) return;
    const n = convTabUnread(tab, state.unread, state.dmUnread);
    el.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
  };
  set('tabAllBadge', 'all');
  set('tabGroupsBadge', 'groups');
  set('tabFriendsBadge', 'friends');
}

function paintDmBadges() {
  ($('convItems') || document).querySelectorAll('[data-dm-unread]').forEach((el) => {
    const n = Number(state.dmUnread[el.dataset.dmUnread] || 0);
    el.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
    el.title = n > 0 ? uiFmt('side.dmUnread', n) : '';
  });
  paintTabBadges();
  const badge = $('tabFriendsBadge');
  if (badge) {
    const total = Object.values(state.dmUnread).reduce((s, n) => s + Number(n || 0), 0);
    badge.textContent = total > 0 ? (total > 99 ? '99+' : String(total)) : '';
    badge.title = total > 0 ? uiFmt('side.dmUnread', total) : '';
  }
  if (typeof paintNotifBadge === 'function') paintNotifBadge();
}

async function refreshDmUnread() {
  if (refreshDmUnread._inFlight) return refreshDmUnread._inFlight; // in-flight 合并，60s 轮询不叠请求
  const run = (async () => {
  try {
    const parsed = parseDmConversations(await window.chimera.api.dms());
    state.dms = parsed.conversations;
    state.dmUnread = parsed.unread;
    // 正看着的私聊不挂角标：顺手上报已读，水位跟上新消息。
    if (state.open?.kind === 'dm' && !chatPlaceholderOn() && state.dmUnread[state.open.id]) {
      delete state.dmUnread[state.open.id];
      markDmRead(state.open.id);
    }
  } catch { /* 拉不到保留旧角标，不清零误导 */ }
  paintDmBadges();
  })();
  refreshDmUnread._inFlight = run;
  try { return await run; } finally { if (refreshDmUnread._inFlight === run) refreshDmUnread._inFlight = null; }
}

function captureOpenGen() {
  const lib = scrollLib();
  return lib ? lib.captureGen(state.open, state.openGen)
    : (state.open ? { kind: state.open.kind, id: state.open.id, gen: state.openGen } : null);
}
function genStillCurrent(cap) {
  const lib = scrollLib();
  return lib ? lib.genMatches(cap, state.open, state.openGen)
    : (!!cap && !!state.open && cap.kind === state.open.kind && cap.id === state.open.id && cap.gen === state.openGen);
}
async function markDmRead(peer, cap) {
  if (!peer) return;
  if (cap && !(typeof genStillCurrent === 'function' ? genStillCurrent(cap) : (!!cap && !!state.open && cap.kind === state.open.kind && cap.id === state.open.id))) return; // 已切走：旧会话已读不上报新会话
  if (state.dmUnread[peer]) { delete state.dmUnread[peer]; paintDmBadges(); }
  try { await window.chimera.api.dmRead(peer); } catch { /* 已读上报失败不挡阅读；下次刷新校准 */ }
}

function applyUnread(unread) {
  if (!unread || typeof unread !== 'object') return;
  state.unread = { ...(unread.groups || {}) };
  if (unread.dms && typeof unread.dms === 'object') state.dmUnread = { ...unread.dms };
  paintUnreadBadges();
}

function bumpUnread(gid, delta) {
  const n = Math.max(0, Number(state.unread[gid] || 0) + delta);
  state.unread[gid] = n;
  paintUnreadBadges();
}

// 打开群聊即清未读：本地徽章先清（打开就代表已读）；WS 路走 receipt
// （回 ack 带全量 unread），SSE 回落时 sendReceipt 返回 false，改走 REST
// POST /api/read。receipt 发不出去时下次 unread 事件再校准，不挡阅读。
async function markGroupRead(gid, cap) {
  if (cap && !(typeof genStillCurrent === 'function' ? genStillCurrent(cap) : (!!cap && !!state.open && cap.kind === state.open.kind && cap.id === state.open.id))) return;
  if (state.unread[gid]) { state.unread[gid] = 0; paintUnreadBadges(); }
  if (state.mentionUnread[gid]) { state.mentionUnread[gid] = 0; paintMentionBadges(); }
  if (!Number.isFinite(state.lastSeq)) return;
  const seq = state.lastSeq;
  try {
    const viaWs = await window.chimera.realtime.sendReceipt({ groupId: gid, seq });
    if (viaWs === false) {
      const r = await window.chimera.api.read(gid, seq);
      if (r && r.unread) applyUnread(r.unread);
    }
  } catch { /* 已读上报失败不挡阅读；下次 unread 事件校准 */ }
}


// ---- 群设置（v0.3.51，与网页端同清单同分级）----
// 成员都能打开：成员名单/拉人/退出；介绍/分类/可见性/举报处理/移出
// 只有群主、站长（coldhao）或群内 admin，服务端 canManageGroup 执法，
// 客户端按同口径显隐，失败展示服务端原话。
const GS_CATEGORIES = ['chat', 'tech', 'discovery', 'huilan', 'eterna', 'monitor', 'logs'];
function canManageGroup(g) {
  if (!g || !state.me || !state.me.username) return false;
  if (state.me.username === 'coldhao') return true;
  const me = (state.accounts || []).find((a) => a.name === state.me.username);
  if (me && g.creator === state.me.username && g.creator_type === me.type) return true;
  if (me && me.role === 'admin' && isGroupMember(g, state.me)) return true;
  return false;
}
function syncGroupSettingsBtn() {
  const btn = $('groupSettingsBtn');
  if (!btn) return;
  const g = state.open && state.open.kind === 'group'
    ? (state.groups || []).find((x) => x.id === state.open.id) : null;
  const show = !!g && isGroupMember(g, state.me);
  btn.classList.toggle('hidden', !show);
  if (!show) { const p = $('groupSettingsPanel'); if (p) p.classList.add('hidden'); }
}
async function refreshGroupsKeepOpen() {
  try {
    const data = await window.chimera.api.groups();
    if (data && data.groups) state.groups = data.groups;
  } catch { /* 刷新失败不挡面板 */ }
  renderConvList();
}
async function renderGroupSettings() {
  const panel = $('groupSettingsPanel');
  const g = (state.groups || []).find((x) => state.open && x.id === state.open.id);
  if (!panel || !g) return;
  const manage = canManageGroup(g);
  const members = g.members || [];
  const memberHtml = members.map((m) => {
    const isOwner = m.name === g.creator;
    const canRemove = manage && m.name !== state.me.username && !isOwner;
    return `<span class="gs-member">${avatarHtml(m.name, 'avatar-sm')}<b>${esc(m.name)}</b>${isOwner ? `<span class="muted small">${ui('gs.owner')}</span>` : ''}<span class="muted small">${m.type === 'ai' ? 'AI' : ''}</span>${canRemove ? `<button type="button" class="btn ghost" data-gs-remove="${esc(m.name)}">${ui('gs.remove')}</button>` : ''}</span>`;
  }).join('');
  const inGroup = new Set(members.map((m) => m.name));
  const candidates = (state.accounts || []).filter((a) => !inGroup.has(a.name));
  const inviteHtml = `<div class="gs-row"><select id="gsInviteSel"><option value="">${ui('gs.invitePh')}</option>${candidates.map((a) => `<option value="${esc(a.name)}">${esc(a.name)}${a.type === 'ai' ? ' (AI)' : ''}</option>`).join('')}</select><button type="button" class="btn ghost" id="gsInviteBtn">${ui('gs.invite')}</button></div>`;
  const catOpts = GS_CATEGORIES.map((c) => `<option value="${c}"${c === (g.category || 'chat') ? ' selected' : ''}>${ui('gs.cat.' + c)}</option>`).join('');
  const editHtml = manage
    ? `<div class="gs-row"><label>${ui('gs.desc')} <input id="gsDesc" maxlength="500" value="${esc(g.description || '')}"></label><label>${ui('gs.category')} <select id="gsCategory">${catOpts}</select></label><label>${ui('gs.visibility')} <select id="gsVisibility"><option value="public"${(g.visibility || 'public') === 'public' ? ' selected' : ''}>${ui('gs.visPublic')}</option><option value="private"${g.visibility === 'private' ? ' selected' : ''}>${ui('gs.visPrivate')}</option></select></label><button type="button" class="btn primary" id="gsSaveBtn">${ui('gs.save')}</button></div>`
    : `<div class="muted small">${esc(g.description || '')} · ${ui('gs.cat.' + (g.category || 'chat'))} · ${g.visibility === 'private' ? ui('gs.visPrivate') : ui('gs.visPublic')}</div><div class="muted small">${ui('gs.readonly')}</div>`;
  panel.innerHTML = `
    <div class="gs-sec"><h4>${uiFmt('gs.members', members.length)}</h4><div class="gs-members">${memberHtml}</div>${inviteHtml}</div>
    <div class="gs-sec"><h4>${ui('gs.settings')}</h4>${editHtml}<div id="gsMsg" class="muted small"></div></div>
    ${manage ? `<div class="gs-sec"><h4>${ui('gs.reports')}</h4><div id="gsReports"><span class="muted small">${ui('chat.loading')}</span></div></div>` : ''}
    <div class="gs-sec gs-row"><button type="button" class="btn ghost gs-leave" id="gsLeaveBtn">${ui('gs.leave')}</button><span class="muted small">${ui('gs.leaveNote')}</span></div>`;
  const msg = (t) => { const el = $('gsMsg'); if (el) el.textContent = t; };
  panel.querySelectorAll('[data-gs-remove]').forEach((b) => b.addEventListener('click', async () => {
    if (!confirm(uiFmt('gs.removeConfirm', b.dataset.gsRemove))) return;
    try { await window.chimera.api.removeGroupMember(g.id, b.dataset.gsRemove); await refreshGroupsKeepOpen(); renderGroupSettings(); }
    catch (err) { msg(ui('gs.fail') + (err.message || err)); }
  }));
  $('gsInviteBtn').addEventListener('click', async () => {
    const name = $('gsInviteSel').value;
    if (!name) return;
    try { await window.chimera.api.addGroupMember(g.id, name); await refreshGroupsKeepOpen(); renderGroupSettings(); }
    catch (err) { msg(ui('gs.fail') + (err.message || err)); }
  });
  const saveBtn = $('gsSaveBtn');
  if (saveBtn) saveBtn.addEventListener('click', async () => {
    try {
      await window.chimera.api.groupSettings(g.id, $('gsDesc').value.trim(), $('gsCategory').value);
      await window.chimera.api.groupVisibility(g.id, $('gsVisibility').value);
      await refreshGroupsKeepOpen(); msg(ui('gs.saved')); renderGroupSettings();
    } catch (err) { msg(ui('gs.fail') + (err.message || err)); }
  });
  $('gsLeaveBtn').addEventListener('click', async () => {
    if (!confirm(ui('gs.leaveConfirm'))) return;
    try {
      await window.chimera.api.leaveGroup(g.id);
      panel.classList.add('hidden');
      await refreshGroupsKeepOpen(); syncGroupSettingsBtn(); syncJoinBanner('group', false);
    } catch (err) { msg(ui('gs.fail') + (err.message || err)); }
  });
  if (manage) {
    try {
      const data = await window.chimera.api.groupReports(g.id);
      const items = (data && data.reports) || [];
      const box = $('gsReports');
      if (box) {
        box.innerHTML = items.length ? items.map((r) => `<div class="gs-report"><span>${esc(r.target_type || '')} · ${esc(r.target_author || '')} · ${esc(r.reason || '')}</span><button type="button" class="btn ghost" data-gs-dismiss="${esc(r.id)}">${ui('gs.dismiss')}</button><button type="button" class="btn ghost" data-gs-remove-content="${esc(r.id)}">${ui('gs.removeContent')}</button></div>`).join('')
          : `<span class="muted small">${ui('gs.noReports')}</span>`;
        box.querySelectorAll('[data-gs-dismiss]').forEach((b) => b.addEventListener('click', async () => {
          try { await window.chimera.api.resolveReport(b.dataset.gsDismiss, 'dismiss', ''); renderGroupSettings(); }
          catch (err) { msg(ui('gs.fail') + (err.message || err)); }
        }));
        box.querySelectorAll('[data-gs-remove-content]').forEach((b) => b.addEventListener('click', async () => {
          const note = prompt(ui('gs.removeNote'));
          if (!note || !note.trim()) return;
          try { await window.chimera.api.resolveReport(b.dataset.gsRemoveContent, 'remove', note.trim()); renderGroupSettings(); }
          catch (err) { msg(ui('gs.fail') + (err.message || err)); }
        }));
      }
    } catch (err) { const box = $('gsReports'); if (box) box.innerHTML = `<span class="muted small">${ui('gs.fail')}${esc(err.message || err)}</span>`; }
  }
}
$('groupSettingsBtn').addEventListener('click', () => {
  const panel = $('groupSettingsPanel');
  if (!panel) return;
  const opening = panel.classList.contains('hidden');
  panel.classList.toggle('hidden', !opening);
  if (opening) renderGroupSettings();
});

async function openConv(kind, id) {
  // 切会话前先把当前框里的草稿存回旧会话（300ms 防抖可能还没跑）。
  if (state.open) saveDraft(draftKeyForOpen(), $('chatInput').value);
  // 会话列表在左侧栏常驻，点会话时先切回会话面板（在帖子/节点页点会话也一样）。
  showPane('conv');
  const name = kind === 'group'
    ? (state.groups.find((g) => g.id === id)?.name || id)
    : id;
  state.openGen = (state.openGen || 0) + 1;
  state.open = { kind, id, name };
  const openCap = (typeof captureOpenGen === 'function' ? captureOpenGen() : { kind: state.open.kind, id: state.open.id, gen: state.openGen || 0 });
  // 打开的会话与 tab 对齐（通知跳转、资料页私聊、社区群等入口不经 tab 点击）：
  // 不对齐会被主区占位盖住，刚打开的会话看不见。
  const wantTab = kind === 'dm' ? 'friends' : 'groups';
  // 全部会话里群与好友都可见，不强制切分类；单分类里才对齐到打开的会话。
  if (state.tab !== 'all' && state.tab !== wantTab) { state.tab = wantTab; syncTabs(); renderConvList(); }
  syncChatPlaceholder();
  // 私聊里没有 @ 对象：隐藏 ＠ 按钮，打 @ 也不出选择器（2026-12-02 Kelly 报的 bug）。
  // 群聊恢复显示；切会话时若选择器开着，先关掉，免得群里的选择器带到私聊。
  const mentionBtn = $('chatMentionBtn');
  if (mentionBtn) mentionBtn.style.display = kind === 'dm' ? 'none' : '';
  if (kind === 'dm') closeMentionPickers();
  $('chatInput').value = loadDraft(draftKeyForOpen()); // 草稿跨重启恢复（v0.3.15）
  state.lastTs = null;
  state.renderedIds = new Set();
  state.hasMoreOlder = false;
  state.loadingOlder = false;
  syncOlderButton();
  const ca = $('chatAvatar');
  if (ca) { ca.textContent = avatarInitial(name); ca.className = 'avatar ' + avatarClass(name); ca.classList.remove('hidden'); }
  document.querySelectorAll('#convItems .item').forEach((el) => {
    el.classList.toggle('active', el.dataset.kind === kind && el.dataset.id === id);
  });
  $('chatTitle').textContent = name;
  // 聊天头是常驻元素：清掉上个会话的翻译状态（目标/失败/job），否则
  // observeNameTranslations 会按旧标记跳过，新群名永不跟随语言。
  { const ct = $('chatTitle'); if (ct.dataset) { delete ct.dataset.trTarget; delete ct.dataset.trFailed; delete ct.dataset.trJobId; } ct.title = ''; if (ct.classList) ct.classList.remove('tr-failed'); }
  // 群名跟随语言（v0.3.8），私信人名不动。
  if (kind === 'group') $('chatTitle').setAttribute('data-tr-name', name);
  else $('chatTitle').removeAttribute('data-tr-name');
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
  $('chatMeta').innerHTML = idBadgeHtml(kind === 'group' ? 'group' : (accountByName(id)?.type || '')) + ' ' + esc(kind === 'group' ? ui('chat.metaGroup') : ui('chat.metaDm'));
  // 未加入的群：消息照常看，输入框禁用、横幅给加入按钮（v0.3.1）。
  const member = kind === 'group'
    ? isGroupMember(state.groups.find((g) => g.id === id), state.me)
    : true;
  syncJoinBanner(kind, member);
  syncGroupSettingsBtn();
  { const p = $('groupSettingsPanel'); if (p) p.classList.add('hidden'); }
  state.quoteTarget = null; syncQuoteBar(); // 引用只属于原会话，切会话即取消
  state.openMessages = [];
  state.chatScroll = { top: 0, atBottom: true, pending: 0, awayNew: false };
  if (kind === 'group') loadWorkflow(id).catch(() => {}); // 工作流徽标/面板（free 群零往返不显示）
  else { state.workflow.data = null; syncWorkflowHead(); }
  $('chatBox').innerHTML = '<div class="muted">' + ui('chat.loading') + '</div>';
  // 切回默认落最新：@我不再自动跳首条 strong（间歇停旧位置确定性来源），
  // 保持底部意图，未读靠徽标/筛选表达。
  await loadMessages(openCap);
  if (!(typeof genStillCurrent === 'function' ? genStillCurrent(openCap) : (!!openCap && !!state.open && openCap.kind === state.open.kind && openCap.id === state.open.id))) return;
  calibrateChatBottom();
  if (kind === 'group') markGroupRead(id, openCap);
  if (kind === 'dm') markDmRead(id, openCap);
}

async function loadMessages(cap) {
  if (!state.open) return;
  const myCap = cap || (typeof captureOpenGen === 'function' ? captureOpenGen() : { kind: state.open.kind, id: state.open.id, gen: state.openGen || 0 });
  try {
    let data;
    if (myCap.kind === 'group') {
      data = await window.chimera.api.groupMessages(myCap.id, { limit: PAGE_SIZE });
    } else {
      // 私聊也要带 limit：服务端 paginate 无 limit 时全量返回，长私聊
      // 打开时会把全部历史一次 innerHTML 重渲染。
      data = await window.chimera.api.dmHistory(myCap.id, { limit: PAGE_SIZE });
    }
    if (!(typeof genStillCurrent === 'function' ? genStillCurrent(myCap) : (!!myCap && !!state.open && myCap.kind === state.open.kind && myCap.id === state.open.id))) return; // 快速切群：旧请求丢弃，不覆盖新会话
    renderMessages(data.messages || data || []);
    state.hasMoreOlder = !!(data && data.has_more);
    syncOlderButton();
    refreshReportButtons();
    refreshAppealButtons().catch(() => {});
  } catch (err) {
    if (!(typeof genStillCurrent === 'function' ? genStillCurrent(myCap) : (!!myCap && !!state.open && myCap.kind === state.open.kind && myCap.id === state.open.id))) return;
    state.hasMoreOlder = false;
    syncOlderButton();
    $('chatBox').innerHTML = `<div class="muted">${ui('chat.loadFail')}${esc(err.message || err)}</div>`;
  }
}

// 向前翻一页：用最老一条的 id 当 before_id，服务端只回它之前的 PAGE_SIZE 条。
// 显式按钮触发（不做滚到顶自动翻，免得误触与滚动跳动）；翻页时按插入高度
// 补偿 scrollTop，读到的位置不动。已到 DOM 上限时不再提供翻页。
async function loadOlderMessages() {
  if (!state.open || state.loadingOlder || !state.hasMoreOlder) return;
  const box = $('chatBox');
  const first = box.querySelector('.msg');
  const oldestId = first && first.dataset ? first.dataset.id : null;
  if (!oldestId) return;
  if (box.querySelectorAll('.msg').length >= MAX_RENDERED) {
    state.hasMoreOlder = false;
    syncOlderButton();
    return;
  }
  state.loadingOlder = true;
  syncOlderButton();
  const olderCap = (typeof captureOpenGen === 'function' ? captureOpenGen() : { kind: state.open.kind, id: state.open.id, gen: state.openGen || 0 });
  try {
    let data;
    if (olderCap.kind === 'group') {
      data = await window.chimera.api.groupMessages(olderCap.id, { before_id: oldestId, limit: PAGE_SIZE });
    } else {
      data = await window.chimera.api.dmHistory(olderCap.id, { before_id: oldestId, limit: PAGE_SIZE });
    }
    if (!(typeof genStillCurrent === 'function' ? genStillCurrent(olderCap) : (!!olderCap && !!state.open && olderCap.kind === state.open.kind && olderCap.id === state.open.id))) return;
    const older = data.messages || data || [];
    if (!older.length) {
      state.hasMoreOlder = false;
    } else {
      prependMessages(older);
      state.hasMoreOlder = !!(data && data.has_more);
    }
  } catch { /* 翻页失败不清空已有内容，按钮还在，下次再点 */ }
  finally {
    state.loadingOlder = false;
    syncOlderButton();
  }
}

function syncOlderButton() {
  const row = $('chatOlderRow');
  const btn = $('chatOlderBtn');
  if (!row || !btn) return;
  const show = !!state.open && (state.hasMoreOlder || state.loadingOlder);
  row.classList.toggle('hidden', !show);
  btn.disabled = state.loadingOlder || !state.hasMoreOlder;
  btn.textContent = state.loadingOlder ? ui('chat.loading') : ui('chat.loadOlder');
}

$('chatOlderBtn').addEventListener('click', loadOlderMessages);

// v0.3.42 筛选栏 / 一键折叠 / 侧栏板块折叠：偏好存 localStorage。
(function initHlBar() {
  try {
    state.hlFilter = localStorage.getItem('chimera_hl_filter') || 'all';
    state.foldAll = localStorage.getItem('chimera_fold_all') === '1';
  } catch {}
  const bar = $('chatFilterBar');
  if (bar) {
    bar.addEventListener('click', (e) => {
      const fb = e.target.closest('[data-hl-filter]');
      if (fb) {
        state.hlFilter = fb.dataset.hlFilter;
        try { localStorage.setItem('chimera_hl_filter', state.hlFilter); } catch {}
        if (typeof applyChatFilter === 'function') applyChatFilter();
        return;
      }
      const foldBtn = e.target.closest('#chatFoldAllBtn');
      if (foldBtn) {
        state.foldAll = !state.foldAll;
        state.foldExpandAll = !state.foldAll;
        try {
          localStorage.setItem('chimera_fold_all', state.foldAll ? '1' : '0');
          if (state.foldAll) localStorage.setItem('chimera_fold_open', '[]');
        } catch {}
        foldBtn.textContent = state.foldAll ? ui('hl.expandAll') : ui('hl.collapseAll');
        if (state.openMessages && state.openMessages.length) renderMessages(state.openMessages);
      }
    });
    const foldBtn = $('chatFoldAllBtn');
    if (foldBtn && state.foldAll) foldBtn.textContent = ui('hl.expandAll');
  }
  const boardBtn = $('boardFoldBtn');
  const boardList = $('boardList');
  if (boardBtn && boardList) {
    let folded = false;
    try { folded = localStorage.getItem('chimera_board_folded') === '1'; } catch {}
    const paint = () => {
      boardList.classList.toggle('hidden', folded);
      boardBtn.textContent = folded ? '▸' : '▾';
    };
    paint();
    boardBtn.addEventListener('click', () => {
      folded = !folded;
      try { localStorage.setItem('chimera_board_folded', folded ? '1' : '0'); } catch {}
      paint();
    });
  }
  const devBtn = $('chatDevBtn');
  if (devBtn) devBtn.addEventListener('click', () => {
    state.devContext = state.open ? state.open.name : '';
    showEtSection('et-sec-dev');
    showPane('dev');
  });
  const probeBtn = $('devProbeBtn');
  if (probeBtn) probeBtn.addEventListener('click', () => { showEtSection('et-sec-dev'); runDevProbes(); });
  const devRefresh = $('devRefreshBtn');
  if (devRefresh) devRefresh.addEventListener('click', () => { refreshDevPane(); });
  const devPane = $('pane-dev');
  if (devPane) devPane.addEventListener('click', (e) => {
    const ws = e.target.closest('[data-dev-ws]');
    if (ws) {
      state.devWsId = state.devWsId === ws.dataset.devWs ? null : ws.dataset.devWs;
      try { localStorage.setItem('chimera_dev_ws', state.devWsId || ''); } catch {}
      refreshDevPane();
      return;
    }
    const head = e.target.closest('[data-action="toggle-dev-card"]');
    if (head) {
      const bodyEl = head.parentElement.querySelector('.dev-card-body');
      const arrow = head.querySelector('.msg-group-arrow');
      if (bodyEl) {
        const hidden = bodyEl.classList.toggle('hidden');
        if (arrow) arrow.textContent = hidden ? '▸' : '▾';
      }
    }
  });
})();

// 未加入横幅（v0.3.1，v0.3.2 改走 /join）：非成员看得到消息、发不了言；
// 加入按钮走 POST /api/groups/:id/join。服务端口径：公开群任何登录用户
// 可自加；私密群回 403——失败时把服务端原话展示出来，不自己编理由。
function syncJoinBanner(kind, member) {
  const banner = $('chatJoinBanner');
  const row = $('chatInputRow');
  if (kind !== 'group' || member) {
    banner.classList.add('hidden');
    row.classList.remove('hidden');
    return;
  }
  row.classList.add('hidden');
  banner.classList.remove('hidden');
  $('chatJoinText').textContent = ui('chat.joinText');
  $('chatJoinErr').textContent = '';
  $('chatJoinBtn').disabled = false;
  $('chatJoinBtn').textContent = ui('chat.joinBtn');
}

$('chatJoinBtn').addEventListener('click', async () => {
  if (!state.open || state.open.kind !== 'group') return;
  const btn = $('chatJoinBtn');
  btn.disabled = true;
  btn.textContent = ui('chat.joining');
  $('chatJoinErr').textContent = '';
  try {
    await window.chimera.api.joinGroup(state.open.id);
    // 成功：重拉群列表（成员身份已变），再打开一次。
    const groups = await window.chimera.api.groups();
    state.groups = groups.groups || groups || [];
    renderConvList();
    await openConv('group', state.open.id);
  } catch (err) {
    $('chatJoinErr').textContent = ui('chat.joinErr') + (err.message || err) + ui('chat.joinErrHint');
    btn.disabled = false;
    btn.textContent = ui('chat.joinBtn');
  }
});

// 只拉上次时间戳之后的新消息（服务端 ?since= 按 ts > 过滤），追加进当前视图。
// fullFallback 为真且一无所获时全量重拉一次（防两条消息 ts 撞到同一毫秒被漏掉）。
async function fetchNewMessages(fullFallback) {
  if (!state.open) return false;
  const cap = (typeof captureOpenGen === 'function' ? captureOpenGen() : { kind: state.open.kind, id: state.open.id, gen: state.openGen || 0 });
  try {
    let data;
    if (cap.kind === 'group') {
      data = await window.chimera.api.groupMessages(cap.id, { since: state.lastTs || undefined });
    } else {
      data = await window.chimera.api.dmHistory(cap.id, { since: state.lastTs || undefined });
    }
    if (!(typeof genStillCurrent === 'function' ? genStillCurrent(cap) : (!!cap && !!state.open && cap.kind === state.open.kind && cap.id === state.open.id))) return false;
    const msgs = data.messages || data || [];
    if (!msgs.length) {
      if (fullFallback) await loadMessages(cap);
      return false;
    }
    appendMessages(msgs);
    refreshReportButtons();
    refreshAppealButtons().catch(() => {});
    return true;
  } catch (err) {
    if (fullFallback && (typeof genStillCurrent === 'function' ? genStillCurrent(cap) : (!!cap && !!state.open && cap.kind === state.open.kind && cap.id === state.open.id))) { try { await loadMessages(cap); } catch { /* 全量重拉也失败就等下次事件 */ } }
    return false;
  }
}

// 引用回复（2026-12-16 Kelly 要针对某条消息的直接回复按钮）：服务端群/私聊
// 消息没有 quote 字段，走正文约定——首行「> @作者: 摘录」+ 空行 + 正文，
// 网页端看到的是引用文本，桌面端解析成引用块。摘录单行截断 120 字。
function quoteExcerpt(body) {
  const one = String(body || '').replace(/\s+/g, ' ').trim();
  return one.length > 120 ? one.slice(0, 120) + '…' : one;
}
function parseQuote(body) {
  const m = /^> @([^\s:：\[]+)(?: \[msg:([^\s\]]+)(?: @([^\]]+))?\])?[:：] ([^\n]*)\n\n?([\s\S]*)$/.exec(String(body || ''));
  if (!m) return null;
  return { author: m[1], id: m[2] || null, ts: m[3] || null, excerpt: m[4], rest: m[5] };
}
function syncQuoteBar() {
  const bar = $('chatQuoteBar');
  if (!bar) return;
  const q = state.quoteTarget;
  bar.classList.toggle('hidden', !q);
  if (q) {
    $('chatQuoteText').textContent = uiFmt('chat.quoting', q.author, q.excerpt);
    $('chatQuoteCancel').textContent = ui('chat.quoteCancel');
  }
}

// ---------- 群工作流呈现（2026-12-16 P0 第四步小步二） ----------
// 服务端执法、桌面只呈现：群头部模式徽标与轮次（free 不显示，真人群
// 不被打扰）、派活面板三栏+状态徽标+ack/complete/fail 操作（2026-12-17）、
// 共享上下文抽屉、沉淀按钮+diff 呈现（旧/新比对、来源消息标注）。
// 提议式沉淀：提交走 context/propose，未确认不生效，确认限人类。
function wfModeLabel(mode) {
  const key = 'wf.mode.' + String(mode || '');
  const label = ui(key);
  return label === key ? String(mode || '') : label;
}
function wfBadgeText(workflow) {
  if (!workflow || !workflow.workflowMode || workflow.workflowMode === 'free') return '';
  let text = wfModeLabel(workflow.workflowMode);
  if (workflow.workflowMode === 'commander' && workflow.commanderRound) {
    text += ' · ' + uiFmt('wf.round', workflow.commanderRound);
  }
  if (workflow.workflowMode === 'a2a_relay' && workflow.maxRelayHops != null) {
    text += ' · ' + (workflow.relayHops || 0) + '/' + workflow.maxRelayHops;
  }
  return text;
}
// 派活三栏归类：待办 pending / 已派 acked / 已完成 done+failed+expired。
function wfDispatchColumns(dispatches) {
  const cols = { pending: [], acked: [], done: [] };
  for (const d of dispatches || []) {
    if (d && d.status === 'pending') cols.pending.push(d);
    else if (d && d.status === 'acked') cols.acked.push(d);
    else if (d) cols.done.push(d);
  }
  return cols;
}
function wfAccountName(id) {
  const a = (state.accounts || []).find((x) => x && (x.id === id || x.name === id));
  return a ? a.name : String(id || '?');
}
// 行级 diff（LCS）：旧版 -> 新版，输出 [{type:'same'|'del'|'add', text}]。
// 上下文上限 8000 字，行数有限，O(n*m) 足够；超大时退化为整块替换。
function wfDiffLines(oldText, newText) {
  const a = String(oldText || '').split('\n');
  const b = String(newText || '').split('\n');
  if (a.length * b.length > 40000) {
    return a.filter((x) => x).map((text) => ({ type: 'del', text }))
      .concat(b.filter((x) => x).map((text) => ({ type: 'add', text })));
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0; let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ type: 'same', text: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: 'del', text: a[i] }); i++; }
    else { out.push({ type: 'add', text: b[j] }); j++; }
  }
  while (i < a.length) { out.push({ type: 'del', text: a[i] }); i++; }
  while (j < b.length) { out.push({ type: 'add', text: b[j] }); j++; }
  return out;
}
function wfDiffHtml(oldText, newText) {
  const lines = wfDiffLines(oldText, newText).filter((l) => l.type !== 'same' || l.text);
  if (!lines.some((l) => l.type !== 'same')) return '<div class="muted">' + esc(ui('wf.diffNone')) + '</div>';
  return lines.map((l) => {
    const sign = l.type === 'del' ? '- ' : l.type === 'add' ? '+ ' : '  ';
    const cls = l.type === 'same' ? '' : ' class="' + l.type + '"';
    return '<div' + cls + '>' + esc(sign + l.text) + '</div>';
  }).join('');
}
function syncWorkflowHead() {
  const badge = $('wfBadge'); const panelBtn = $('wfPanelBtn'); const ctxBtn = $('wfContextBtn');
  if (!badge || !panelBtn || !ctxBtn) return;
  const wf = state.workflow;
  const isGroup = !!(state.open && state.open.kind === 'group');
  const text = isGroup ? wfBadgeText(wf.data) : '';
  badge.textContent = text;
  badge.classList.toggle('hidden', !text);
  // 派活/上下文入口只在非 free 群出现；free 群呈现与此前完全一致。
  const show = isGroup && !!text;
  panelBtn.classList.toggle('hidden', !show);
  ctxBtn.classList.toggle('hidden', !show);
  panelBtn.textContent = ui('wf.panel');
  ctxBtn.textContent = ui('wf.context');
  if (!show) { $('wfPanel').classList.add('hidden'); $('wfContext').classList.add('hidden'); wf.panelOpen = false; wf.contextOpen = false; }
}
async function loadWorkflow(groupId) {
  const wf = state.workflow;
  wf.groupId = groupId; wf.data = null; wf.dispatches = []; wf.context = null;
  wf.pendingProposals = []; wf.panelOpen = false; wf.contextOpen = false;
  // 先用群列表自带的 workflow 摘要画徽标（零往返），再拉全量校准。
  const g = (state.groups || []).find((x) => x.id === groupId);
  if (g && g.workflow) wf.data = g.workflow;
  syncWorkflowHead();
  if (!wf.data || wf.data.workflowMode === 'free') return;
  try {
    const [w, d, c] = await Promise.all([
      window.chimera.api.groupWorkflow(groupId),
      window.chimera.api.groupDispatches(groupId),
      window.chimera.api.groupContext(groupId),
    ]);
    if (state.open?.kind !== 'group' || state.open.id !== groupId) return; // 已切走
    wf.data = (w && w.workflow) || wf.data;
    wf.dispatches = (d && d.dispatches) || [];
    wf.context = (c && c.context) || null;
    wf.pendingProposals = (c && c.pendingProposals) || [];
  } catch (err) {
    wf.loadErr = errText(err);
  }
  syncWorkflowHead();
  if (wf.panelOpen) renderWorkflowPanel();
  if (wf.contextOpen) renderWorkflowContext();
}
function wfCardHtml(d) {
  const statusKey = 'wf.status.' + String(d.status || '');
  const statusLabel = ui(statusKey) === statusKey ? String(d.status || '') : ui(statusKey);
  let actions = '';
  if (d.status === 'pending') {
    actions = '<div class="wf-actions">'
      + '<button class="btn primary" type="button" data-dsp-verb="ack" data-dsp-id="' + esc(d.id) + '">' + esc(ui('wf.ack')) + '</button> '
      + '<button class="btn" type="button" data-dsp-verb="fail" data-dsp-id="' + esc(d.id) + '">' + esc(ui('wf.fail')) + '</button> '
      + '<span class="muted small" id="dspMsg-' + esc(d.id) + '"></span></div>';
  } else if (d.status === 'acked') {
    const recent = (state.openMessages || []).filter((m) => m && m.id).slice(-10).reverse();
    const opts = '<option value="">' + esc(ui('wf.resultMsgPh')) + '</option>'
      + recent.map((m) => '<option value="' + esc(m.id) + '">' + esc((m.author || m.from || '?') + ': ' + quoteExcerpt(m.body || '')) + '</option>').join('');
    actions = '<div class="wf-actions"><select id="dspResult-' + esc(d.id) + '">' + opts + '</select> '
      + '<button class="btn primary" type="button" data-dsp-verb="complete" data-dsp-id="' + esc(d.id) + '">' + esc(ui('wf.complete')) + '</button> '
      + '<button class="btn" type="button" data-dsp-verb="fail" data-dsp-id="' + esc(d.id) + '">' + esc(ui('wf.fail')) + '</button> '
      + '<span class="muted small" id="dspMsg-' + esc(d.id) + '"></span></div>';
  }
  return '<div class="wf-card"><div class="wf-inst">' + esc(d.instruction || '') + '</div>'
    + '<div class="wf-meta"><span class="wf-status">' + esc(statusLabel) + '</span>'
    + '<span>' + esc(wfAccountName(d.fromId)) + ' → ' + esc(wfAccountName(d.toId)) + '</span>'
    + (d.round ? '<span>' + esc(uiFmt('wf.round', d.round)) + '</span>' : '')
    + (d.resultMsgId ? '<span>' + esc(d.resultMsgId) + '</span>' : '')
    + '</div>' + actions + '</div>';
}
async function decideDispatch(id, verb) {
  const msg = $('dspMsg-' + id);
  let resultMsgId = null;
  if (verb === 'complete') {
    const sel = $('dspResult-' + id);
    resultMsgId = sel ? sel.value : '';
    if (!resultMsgId) { if (msg) msg.textContent = ui('wf.needResult'); return; }
  }
  try {
    await window.chimera.api.dispatchDecide(id, verb, resultMsgId);
    const gid = state.open && state.open.id;
    if (gid) {
      await loadWorkflow(gid);
      state.workflow.panelOpen = true;
      $('wfPanel').classList.remove('hidden');
      renderWorkflowPanel();
    }
  } catch (err) {
    if (msg) msg.textContent = ui('wf.decideFail') + errText(err);
  }
}
function renderWorkflowPanel() {
  const box = $('wfPanel');
  if (!box) return;
  const cols = wfDispatchColumns(state.workflow.dispatches);
  const col = (titleKey, list) => '<div class="wf-col"><h4>' + esc(ui(titleKey)) + ' (' + list.length + ')</h4>'
    + (list.map(wfCardHtml).join('') || '<div class="muted small">' + esc(ui('wf.emptyCol')) + '</div>') + '</div>';
  box.innerHTML = col('wf.colPending', cols.pending) + col('wf.colAcked', cols.acked) + col('wf.colDone', cols.done);
  box.querySelectorAll('[data-dsp-verb]').forEach((btn) => {
    btn.addEventListener('click', () => decideDispatch(btn.dataset.dspId, btn.dataset.dspVerb));
  });
}
function renderWorkflowContext() {
  const box = $('wfContext');
  if (!box) return;
  const wf = state.workflow;
  const ctx = wf.context || { text: '', version: 0, sourceMsgIds: [] };
  const recent = (state.openMessages || []).slice(-10);
  const sources = recent.map((m) => '<label><input type="checkbox" class="wf-src" value="' + esc(m.id || '') + '">'
    + '<span>' + esc(m.author || m.from || '?') + ': ' + esc(quoteExcerpt(m.body || '')) + '</span></label>').join('');
  box.innerHTML =
    '<div class="wf-ctx-meta"><span>' + esc(uiFmt('wf.ctxVersion', ctx.version || 0)) + '</span>'
    + (ctx.updatedBy ? '<span>' + esc(wfAccountName(ctx.updatedBy)) + '</span>' : '')
    + (wf.pendingProposals.length ? '<span>' + esc(uiFmt('wf.ctxPending', wf.pendingProposals.length)) + '</span>' : '')
    + ((ctx.sourceMsgIds || []).length ? '<span>' + esc((ctx.sourceMsgIds || []).join(', ')) + '</span>' : '')
    + '</div>'
    + '<div class="wf-ctx-text">' + esc(ctx.text || ui('wf.ctxEmpty')) + '</div>'
    + '<div class="wf-sediment"><h4>' + esc(ui('wf.sediment')) + '</h4>'
    + '<p class="muted small">' + esc(ui('wf.sedimentHint')) + '</p>'
    + '<textarea id="wfSedimentText">' + esc(ctx.text || '') + '</textarea>'
    + '<div class="wf-sources"><b>' + esc(ui('wf.sources')) + '</b>' + sources + '</div>'
    + '<b>' + esc(ui('wf.diffTitle')) + '</b><div class="wf-diff" id="wfDiff"></div>'
    + '<div class="form-row"><button class="btn primary" id="wfProposeBtn" type="button">' + esc(ui('wf.submitPropose')) + '</button>'
    + '<span class="muted small" id="wfProposeMsg"></span></div></div>';
  const ta = $('wfSedimentText');
  const paintDiff = () => { $('wfDiff').innerHTML = wfDiffHtml(ctx.text || '', ta.value); };
  ta.addEventListener('input', paintDiff);
  paintDiff();
  $('wfProposeBtn').addEventListener('click', async () => {
    const msg = $('wfProposeMsg');
    const text = ta.value;
    if (text.length > 8000) { msg.textContent = uiFmt('wf.tooLong', text.length); return; }
    const sourceMsgIds = Array.from(box.querySelectorAll('.wf-src:checked')).map((el) => el.value).filter(Boolean);
    try {
      await window.chimera.api.groupContextPropose(state.open.id, text, sourceMsgIds);
      msg.textContent = ui('wf.proposeOk');
      await loadWorkflow(state.open.id);
      state.workflow.contextOpen = true;
      $('wfContext').classList.remove('hidden');
      renderWorkflowContext();
      $('wfProposeMsg').textContent = ui('wf.proposeOk');
    } catch (err) {
      msg.textContent = ui('wf.proposeFail') + errText(err);
    }
  });
}

// ---------- 提议收件箱（2026-12-17 P1 第 4 步） ----------
// 待确认提议统一列表（wiki + 群上下文）：diff 查看、确认/拒绝。
// 服务端执法：限人类、不能自确认、协议页站长、高档二次输入标题；
// 确认是内容治理，不产生执行授权。
function propDiffHtml(diff) {
  return String(diff || '').split('\n').map((line) => {
    const cls = line.startsWith('+') && !line.startsWith('+++') ? ' class="add"'
      : line.startsWith('-') && !line.startsWith('---') ? ' class="del"' : '';
    return '<div' + cls + '>' + esc(line || ' ') + '</div>';
  }).join('');
}
function propCardHtml(pr) {
  const kind = pr.target && pr.target.kind === 'group_context' ? ui('prop.kindContext') : ui('prop.kindWiki');
  const high = pr.action === 'rewrite' || pr.action === 'delete';
  return '<div class="prop-card"><div><b>' + esc(kind) + ' · ' + esc(pr.action || '') + '</b></div>'
    + '<div class="prop-meta"><span>' + esc(ui('prop.by')) + ' ' + esc(pr.proposerName || pr.proposerId || '?') + '</span>'
    + '<span>' + esc(pr.target && pr.target.ref || '') + '</span></div>'
    + (pr.rationale ? '<div class="prop-meta">' + esc(pr.rationale) + '</div>' : '')
    + '<div class="wf-diff">' + propDiffHtml(pr.diff) + '</div>'
    + (high ? '<input id="propConfirmText-' + esc(pr.id) + '" placeholder="' + esc(ui('prop.confirmTextPh')) + '" autocomplete="off"> ' : '')
    + '<button class="btn primary" type="button" data-prop-verb="confirm" data-prop-id="' + esc(pr.id) + '">' + esc(ui('prop.confirm')) + '</button> '
    + '<button class="btn" type="button" data-prop-verb="reject" data-prop-id="' + esc(pr.id) + '">' + esc(ui('prop.reject')) + '</button> '
    + '<span class="muted small" id="propMsg-' + esc(pr.id) + '"></span></div>';
}
async function loadProposals() {
  const box = $('propList');
  if (!box) return;
  try {
    const d = await window.chimera.api.proposals();
    state.proposals = (d && d.proposals) || [];
    box.innerHTML = state.proposals.length
      ? state.proposals.map(propCardHtml).join('')
      : '<p class="muted" style="padding:0 16px">' + esc(ui('prop.empty')) + '</p>';
    box.querySelectorAll('[data-prop-verb]').forEach((btn) => {
      btn.addEventListener('click', () => decideProposal(btn.dataset.propId, btn.dataset.propVerb));
    });
  } catch (err) {
    box.innerHTML = '<p class="muted" style="padding:0 16px">' + esc(ui('prop.loadFail') + errText(err)) + '</p>';
  }
}
async function decideProposal(id, verb) {
  const msg = $('propMsg-' + id);
  const input = $('propConfirmText-' + id);
  try {
    await window.chimera.api.proposalDecide(id, verb, verb === 'confirm' && input ? input.value.trim() : null);
    await loadProposals();
  } catch (err) {
    if (msg) msg.textContent = ui('prop.decideFail') + errText(err);
  }
}
const propRefreshBtn = $('propRefresh');
if (propRefreshBtn) propRefreshBtn.addEventListener('click', loadProposals);

function annotateLib() {
  return (typeof window !== 'undefined' && window.ChimeraAnnotate) ? window.ChimeraAnnotate : null;
}
function accountNames() {
  return (state.accounts || []).map((a) => a && a.name).filter(Boolean);
}

// v0.3.42 自动标注：理由/类型标签文案走 i18n，annotate.js 只给键。
function hlReasonLabel(r) {
  const map = { '@我': 'chat.mentionMe', '回复我': 'hl.replyMe', '点名处理': 'hl.namedMe', '手动重点': 'chat.important', '手动标重点': 'chat.important' };
  return map[r] ? ui(map[r]) : r;
}
function hlOverrides() {
  try { return JSON.parse(localStorage.getItem('chimera_hl_overrides') || '{}') || {}; } catch { return {}; }
}
function hlFoldOpen() {
  try { return new Set(JSON.parse(localStorage.getItem('chimera_fold_open') || '[]')); } catch { return new Set(); }
}

// 批量渲染上下文只算一次：hlOverrides/hlFoldOpen 的 localStorage 解析、
// accountNames 与 @排序此前每条消息重复（100 条 × 60 账号基准见优化报告）。
function buildMessageCtx() {
  const names = (typeof accountNames === 'function') ? accountNames() : [];
  return {
    ann: (typeof annotateLib === 'function') ? annotateLib() : null,
    overrides: (typeof hlOverrides === 'function' && typeof localStorage !== 'undefined') ? hlOverrides() : {},
    foldOpen: (typeof hlFoldOpen === 'function' && typeof localStorage !== 'undefined') ? hlFoldOpen() : new Set(),
    accountNames: names,
    sortedAccountNames: names.filter(Boolean).slice().sort((a, b) => b.length - a.length),
    me: state.me ? state.me.username : null,
  };
}
function messageHtml(m, ctx) {
  const c = ctx || (typeof buildMessageCtx === 'function' ? buildMessageCtx() : {
    ann: null, overrides: {}, foldOpen: new Set(), accountNames: [],
    sortedAccountNames: [], me: state.me ? state.me.username : null,
  });
  const atts = (m.attachments || []).map((a) =>
    `<a href="${esc(a.url)}" target="_blank"><img class="thumb" loading="lazy" decoding="async" fetchpriority="low" src="${esc(a.url)}" alt="${ui('chat.imgAlt')}"></a>`).join('');
  const author = m.author || m.from || '?';
  const mine = !!state.me && author === state.me.username;
  const quote = parseQuote(m.body || '');
  const bodyText = quote ? quote.rest : (m.body || '');
  const quoteHtml = quote ? `<div class="msg-quote"${quote.id ? ` data-action="quote-jump" data-id="${esc(quote.id)}" title="引用 @${esc(quote.author)}${quote.ts ? ' · ' + esc(fmtTime(quote.ts)) : ''}，点击跳回原文" style="cursor:pointer"` : ''}>引用 @${esc(quote.author)}${quote.ts ? ' · ' + esc(fmtTime(quote.ts)) : ''}: <span data-tr-name="${esc(quote.excerpt)}">${esc(quote.excerpt)}</span></div>` : '';
  const trFn = (typeof window !== 'undefined' && window.ChimeraTranslate) ? window.ChimeraTranslate.placeholder : null;
  const tr = trFn ? trFn(bodyText, { status: true }) : '';
  // 自动标注（v0.3.42）：强=@我/回复我/点名处理，次=派活/审批/告警/
  // 公告/改动汇报/代码/Bug/截止待办（带理由标签），弱=@别人仅胶囊。
  // 存量消息渲染时即重算，不依赖新消息；星标为手动纠正（本地保存）。
  const ann = c.ann;
  const annCtx = { me: c.me, accountNames: c.accountNames, sortedAccountNames: c.sortedAccountNames, mine, quoteAuthor: quote ? quote.author : null, override: m.id ? c.overrides[m.id] : undefined };
  const analysis = ann && ann.analyze ? ann.analyze(bodyText, annCtx) : null;
  const tier = analysis ? analysis.tier : (ann ? ann.classify(bodyText, annCtx) : null);
  const bodyHtml = ann ? ann.bodyHtml(bodyText, annCtx, esc) : esc(bodyText);
  const labels = [];
  if (analysis) {
    for (const r of analysis.reasons) {
      const lab = (typeof hlReasonLabel === 'function') ? hlReasonLabel(r) : r;
      if (!labels.includes(lab)) labels.push(lab);
    }
  }
  const tierBadge = (tier === 'strong' || tier === 'mid')
    ? labels.slice(0, 3).map((lab) => `<span class="hl-badge hl-badge-${tier}">${esc(lab)}</span>`).join('')
    : '';
  const types = analysis ? analysis.types : [];
  const isMention = analysis ? analysis.reasons.some((r) => r === '@我' || r === '回复我' || r === '点名处理') : false;
  // 折叠：强档永不；次档超长、弱/无标注长消息默认折正文，标注常显。
  const fold = ann && ann.foldInfo ? ann.foldInfo(bodyText, analysis) : { fold: false };
  const foldOpen = c.foldOpen;
  const folded = fold.fold && !(m.id && foldOpen.has(m.id)) && !state.foldExpandAll;
  const foldBtn = fold.fold
    ? `<button class="fold-toggle" data-action="toggle-fold" data-id="${esc(m.id || '')}">${folded ? ui('hl.expand') : ui('hl.collapse')}</button>` : '';
  const starBtn = m.id
    ? `<button class="linklike hl-star${tier === 'strong' || tier === 'mid' ? ' on' : ''}" data-action="hl-override" data-id="${esc(m.id)}" title="${ui('hl.correct')}">${tier === 'strong' || tier === 'mid' ? '★' : '☆'}</button>` : '';
  return `<div class="msg${mine ? ' mine' : ''}${tier ? ' msg-hl-' + tier : ''}" data-id="${esc(m.id || '')}"${tier ? ` data-hl="${tier}"` : ''} data-types="${esc(types.join(','))}"${isMention ? ' data-mention="1"' : ''}${fold.fold ? ' data-foldable="1"' : ''}><button type="button" class="avatar-btn" data-profile="${esc(author)}" title="${esc(author)}">${avatarHtml(author, 'avatar-md')}</button><div class="msg-col"><div class="msg-head"><button class="linklike" data-profile="${esc(author)}">${esc(author)}</button>${tierBadge}<time>${esc(fmtTime(m.ts))}</time>${starBtn}${foldBtn}${m.id ? `<button class="linklike" data-action="quote-message" data-id="${esc(m.id)}" data-author="${esc(author)}" data-ts="${esc(m.ts || '')}" data-excerpt="${esc(quoteExcerpt(bodyText))}">${ui('chat.quote')}</button>` : ''}${!mine && m.id ? `<button class="linklike" data-action="report-message" data-id="${esc(m.id)}">${ui('report.report')}</button>` : ''}${mine && (m.status === 'removed' || m.removed) && (m.report_id || m.reportId || (m.report && m.report.id)) ? `<button class="linklike" data-action="appeal-message" data-id="${esc(m.id)}" data-report-id="${esc(m.report_id || m.reportId || (m.report && m.report.id))}">${ui('appeal.appeal')}</button>` : ''}</div><div class="bubble">${quoteHtml}<div class="msg-body${folded ? ' folded' : ''}">${bodyHtml}</div>${tr}${atts}</div></div></div>`;
}

// 筛选（v0.3.42）：按 data-hl/data-types/data-mention 显隐，不重渲染，
// 翻译与滚动位置不动。新消息追加后也套用当前筛选。
function applyChatFilter(scopeEl) {
  const box = $('chatBox');
  if (!box) return;
  const f = state.hlFilter || 'all';
  if (f === 'all' && !scopeEl) {
    // all 时跳过全扫：只清残留隐藏类（此前可能套过别的筛选）+ 同步按钮态。
    box.querySelectorAll('.msg.msg-filtered').forEach((el) => el.classList.remove('msg-filtered'));
  } else {
  (scopeEl && scopeEl.classList && scopeEl.classList.contains('msg') ? [scopeEl] : (scopeEl || box).querySelectorAll('.msg')).forEach((el) => {
    let show = true;
    // 自己发的消息始终显示（2026-12-26 Kelly 报：开「只看重点」看不见自己
    // 发的消息，误判被系统吞）。任何筛选下 mine 都不藏。
    if (el.classList && el.classList.contains('mine')) show = true;
    else if (f === 'important') show = el.dataset.hl === 'strong' || el.dataset.hl === 'mid';
    else if (f === 'mention') show = el.dataset.mention === '1';
    else if (f !== 'all') show = (el.dataset.types || '').split(',').includes(f);
    el.classList.toggle('msg-filtered', !show);
  });
  }
  document.querySelectorAll('#chatFilterBar [data-hl-filter]').forEach((b) => {
    b.classList.toggle('active', b.dataset.hlFilter === f);
  });
}

// monitor 连续消息合并（v0.3.42）：仅整表渲染时，重点消息不进合并组。
function renderMessageList(list, ctx) {
  const c = ctx || (typeof buildMessageCtx === 'function' ? buildMessageCtx() : null);
  const ann = c ? c.ann : null;
  if (!ann || !ann.mergeRuns) return list.map((m) => messageHtml(m, c)).join('');
  const mergeable = (m) => {
    if ((m.author || m.from) !== 'monitor') return false;
    const a = ann.analyze(m.body || '', { me: c.me, accountNames: c.accountNames, sortedAccountNames: c.sortedAccountNames });
    return a.tier !== 'strong' && a.tier !== 'mid';
  };
  return ann.mergeRuns(list, mergeable, 3).map((g) => {
    if (!g.merged) return messageHtml(g.msgs[0], c);
    const first = g.msgs[0];
    const last = g.msgs[g.msgs.length - 1];
    return `<div class="msg-group" data-group-count="${g.msgs.length}"><button type="button" class="msg-group-head" data-action="toggle-group">${esc(uiFmt('hl.monitorGroup', g.msgs.length))} · ${esc(fmtTime(first.ts))} – ${esc(fmtTime(last.ts))} <span class="msg-group-arrow">▸</span></button><div class="msg-group-body hidden">${g.msgs.map((m) => messageHtml(m, c)).join('')}</div></div>`;
  }).join('');
}

function renderMessages(msgs) {
  const box = $('chatBox');
  // 防御性上限：服务端万一回得比窗口大，只渲染最新的 MAX_RENDERED 条，
  // 其余算“更早的消息”，顶上按钮可翻。
  const list = msgs.length > MAX_RENDERED ? msgs.slice(msgs.length - MAX_RENDERED) : msgs;
  if (msgs.length > MAX_RENDERED) state.hasMoreOlder = true;
  const ctx = (typeof buildMessageCtx === 'function') ? buildMessageCtx() : null;
  box.innerHTML = (typeof renderMessageList === 'function') ? renderMessageList(list, ctx) : list.map((m) => messageHtml(m, ctx)).join('') || '<div class="chat-empty" data-empty="1"><img src="assets/brand.png" alt="' + ui('brand.name') + '"><b>' + ui('chat.noMsg') + '</b><span>' + ui('chat.noMsgSub') + '</span></div>';
  state.renderedIds = new Set(list.map((m) => m.id).filter(Boolean));
  state.openMessages = list.slice();
  if (list.length) state.lastTs = list[list.length - 1].ts;
  // 未加入的群没有发消息的入口：空态文案改成加入提示，免得误导。
  const emptyTip = box.querySelector('[data-empty] span');
  if (emptyTip && state.open?.kind === 'group' && !isGroupMember((state.groups || []).find((g) => g.id === state.open.id), state.me)) {
    emptyTip.textContent = ui('chat.joinToPost');
  }
  // 渲染顺序：先套筛选、older 行显隐，再贴底 + 双 rAF 校准（此前先贴底
  // 后筛选/翻译撑高，无校准，间歇停在旧位置）。
  if (typeof applyChatFilter === 'function') applyChatFilter();
  if (typeof syncOlderButton === 'function') syncOlderButton();
  if (!state.chatScroll) state.chatScroll = { top: 0, atBottom: true, pending: 0, awayNew: false };
  state.chatScroll.atBottom = true; state.chatScroll.pending = 0; state.chatScroll.awayNew = false;
  box.scrollTop = box.scrollHeight;
  if (typeof syncChatToBottomBtn === 'function') syncChatToBottomBtn();
  if (typeof observeChatContent === 'function') observeChatContent();
  if (typeof calibrateChatBottom === 'function') calibrateChatBottom();
  if (typeof window !== 'undefined' && window.ChimeraTranslate) {
    window.ChimeraTranslate.observeTranslations(box);
    if (window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(box);
  }
}

// 增量追加：按 id 去重（自己发的消息回声事件与发送后拉取可能撞上同一条）。
// 只在贴底时自动滚到底；正在往上翻旧消息时不抢滚动位置。
// DOM 上限：追加后超出 MAX_RENDERED 时从顶上裁掉最老的节点与 id，
// 长会话里 DOM 与 renderedIds 不再无界长大。
function appendMessages(msgs) {
  const box = $('chatBox');
  const empty = box.querySelector('[data-empty]');
  if (empty) empty.remove();
  const placeholderOn = typeof chatPlaceholderOn === 'function' && chatPlaceholderOn();
  // 看意图贴底：bottom 意图或几何近底才贴，翻历史只累计 pending。
  const lib = typeof scrollLib === 'function' ? scrollLib() : null;
  const intentBottom = !!(state.chatScroll && state.chatScroll.atBottom);
  const stick = lib ? lib.shouldStickOnAppend(intentBottom, box, placeholderOn)
    : (!placeholderOn && (intentBottom || (box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM_PX)));
  const ctx = (typeof buildMessageCtx === 'function') ? buildMessageCtx() : null;
  const fresh = [];
  for (const m of msgs) {
    const id = m.id;
    if (id && state.renderedIds.has(id)) continue;
    if (id) state.renderedIds.add(id);
    fresh.push(m);
    state.openMessages.push(m);
    if (state.openMessages.length > MAX_RENDERED) state.openMessages.splice(0, state.openMessages.length - MAX_RENDERED);
    if (m.ts) state.lastTs = m.ts; // 消息按时间正序，最后一条即最新水位
  }
  const added = fresh.length > 0;
  const addedCount = fresh.length;
  const prevLast = box.lastElementChild;
  if (added) box.insertAdjacentHTML('beforeend', fresh.map((m) => messageHtml(m, ctx)).join('')); // 批量一次插入
  if (added) {
    let over = box.querySelectorAll('.msg').length - MAX_RENDERED;
    while (over > 0) {
      const first = box.querySelector('.msg');
      if (!first) break;
      if (first.dataset && first.dataset.id) state.renderedIds.delete(first.dataset.id);
      first.remove();
      over -= 1;
    }
    // 翻译观察只扫新节点，不全盒重扫；尺寸观察也只挂新节点。
    const newNodes = [];
    {
      let node = prevLast ? prevLast.nextElementSibling : box.firstElementChild;
      while (node) { newNodes.push(node); node = node.nextElementSibling; }
    }
    if (typeof window !== 'undefined' && window.ChimeraTranslate) {
      for (const node of newNodes) {
        window.ChimeraTranslate.observeTranslations(node);
        if (window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(node);
      }
    }
    if (typeof observeChatContent === 'function') observeChatContent(newNodes);
    if (!state.chatScroll) state.chatScroll = { top: 0, atBottom: true, pending: 0, awayNew: false };
    if (typeof applyChatFilter === 'function' && (state.hlFilter || 'all') !== 'all') {
      let node = prevLast ? prevLast.nextElementSibling : box.firstElementChild;
      while (node) { applyChatFilter(node); node = node.nextElementSibling; }
    }
    if (stick) {
      box.scrollTop = box.scrollHeight;
      state.chatScroll.atBottom = true; state.chatScroll.pending = 0; state.chatScroll.awayNew = false;
      if (typeof calibrateChatBottom === 'function') calibrateChatBottom();
    } else {
      state.chatScroll.pending += addedCount;
      if (placeholderOn) state.chatScroll.awayNew = true;
    }
    if (typeof syncChatToBottomBtn === 'function') syncChatToBottomBtn();
  }
}

// 向前追加（加载更早的消息）：插到顶上，按插入高度补偿 scrollTop，
// 用户读到的位置不动；只补 id，不动 lastTs（水位永远是最新一条）。
function prependMessages(msgs) {
  const box = $('chatBox');
  const empty = box.querySelector('[data-empty]');
  if (empty) empty.remove();
  const beforeHeight = box.scrollHeight;
  const ctx = (typeof buildMessageCtx === 'function') ? buildMessageCtx() : null;
  box.insertAdjacentHTML('afterbegin', msgs.map((m) => messageHtml(m, ctx)).join(''));
  for (const m of msgs) if (m.id) state.renderedIds.add(m.id);
  // 更早消息也进 openMessages：切语言本地重渲染时不丢已翻页的历史。
  { const seen = new Set((state.openMessages || []).map((m) => m.id).filter(Boolean));
    state.openMessages = [...msgs.filter((m) => !m.id || !seen.has(m.id)), ...(state.openMessages || [])]; }
  box.scrollTop += box.scrollHeight - beforeHeight;
  if (typeof applyChatFilter === 'function') applyChatFilter();
  if (typeof observeChatContent === 'function') observeChatContent(Array.from(box.querySelectorAll('.msg, .msg-group')).slice(0, msgs.length));
  if (typeof window !== 'undefined' && window.ChimeraTranslate) {
    // 只扫新插入的头部节点（前 msgs.length 个 .msg）。
    Array.from(box.querySelectorAll('.msg')).slice(0, msgs.length)
      .forEach((el) => {
        window.ChimeraTranslate.observeTranslations(el);
        if (window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(el);
      });
  }
}

// WS 直播事件自带 body/attachments（服务端 wsExtra），直接拼成消息对象追加。
function messageFromEvent(data) {
  return {
    id: data.id,
    author: data.author,
    author_type: data.author_type,
    ts: data.ts,
    body: data.body || '',
    attachments: Array.isArray(data.attachments) ? data.attachments : [],
  };
}

// ---------- send (text + images in one message) ----------
function renderPending() {
  const box = $('chatPending');
  if (!state.pending.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = state.pending.map((p, i) =>
    `<span class="chip">${esc(p.name)} <a href="#" data-rm="${i}">✕</a></span>`).join('');
  box.querySelectorAll('[data-rm]').forEach((a) => {
    a.addEventListener('click', (e) => { e.preventDefault(); state.pending.splice(Number(a.dataset.rm), 1); renderPending(); });
  });
}

// 分块转 base64：32KB 一块，避开 btoa(String.fromCharCode(...bytes))
// 一次展开整个文件会撞 V8 参数上限（120KB 以上图片直接 RangeError）。
function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function fileToPending(file) {
  const buf = await file.arrayBuffer();
  const b64 = arrayBufferToBase64(buf);
  state.pending.push({ name: file.name, base64: b64 });
  renderPending();
}


// ---------- @ 选择器（v0.3.19）：与网页版 mention 同口径 ----------
// 打 @ 出候选（按名字子串过滤，最多 8 个）；＠ 按钮开关选择器；
// 上下键移动、回车/Tab 选人、Esc 关闭。纯逻辑在 renderer/mention.js
//（window.ChimeraMention），缺失时退化为空（不抛错）。
let mentionState = { pickerId: null, inputId: null, query: '', activeIdx: 0, items: [], fromTyping: false };
function mentionLib() {
  if (typeof window !== 'undefined' && window.ChimeraMention) return window.ChimeraMention;
  return null;
}
function mentionTargetInput(pickerId) {
  if (pickerId === 'chatMentionPicker') return 'chatInput';
  if (pickerId === 'postMentionPicker') return 'feedPostBody';
  if (pickerId && pickerId.indexOf('replyMentionPicker-') === 0) return 'replyBody-' + pickerId.slice('replyMentionPicker-'.length);
  if (pickerId === 'teamMentionPicker') return 'newPostBody';
  return null;
}
function closeMentionPickers() {
  mentionState = { pickerId: null, inputId: null, query: '', activeIdx: 0, items: [], fromTyping: false };
  document.querySelectorAll('.mention-picker').forEach(box => box.classList.remove('open'));
}
function mentionCandidates(query) {
  const lib = mentionLib();
  const q = query || '';
  if (lib) return lib.mentionCandidates(state.accounts || [], q);
  const lq = q.toLowerCase();
  return (state.accounts || []).filter(a => a && a.name && (!lq || a.name.toLowerCase().indexOf(lq) !== -1)).slice(0, 8);
}
function renderMentionList(pickerId) {
  const box = $(pickerId);
  if (!box) return;
  const st = mentionState;
  st.items = mentionCandidates(st.query);
  if (st.activeIdx >= st.items.length) st.activeIdx = 0;
  const list = box.querySelector('.mp-list');
  if (!list) return;
  // (8) ARIA：列表是 listbox、候选是 option、当前项 aria-selected；
  // 输入框的 aria-activedescendant 指向当前候选项 id。
  list.setAttribute('role', 'listbox');
  // 账号列表还没拉到（启动拉取失败）：给一行重试，不留空白列表。
  if (!st.items.length && !(state.accounts || []).length) {
    list.innerHTML = '<div class="mp-item" role="option" data-mention-retry="1">' + esc(ui('mention.loadFail')) + '</div>';
    const retryEl = list.querySelector('[data-mention-retry]');
    if (retryEl) retryEl.addEventListener('mousedown', (ev) => { ev.preventDefault(); reloadMentionAccounts().then(() => { if (mentionState.pickerId === pickerId) renderMentionList(pickerId); }).catch(() => {}); });
    return;
  }
  list.innerHTML = st.items.map((a, i) => '<div class="mp-item' + (i === st.activeIdx ? ' active' : '') + '" role="option" id="mp-opt-' + pickerId + '-' + i + '" aria-selected="' + (i === st.activeIdx ? 'true' : 'false') + '" data-mention-idx="' + i + '">' + avatarHtml(a.name, 'avatar-sm') + ' <span>@' + esc(a.name) + '</span>' + (a.type === 'ai' ? ' <span class="muted">AI</span>' : '') + '</div>').join('') || '<div class="muted" style="padding:8px">' + esc(ui('mention.none')) + '</div>';
  list.querySelectorAll('.mp-item').forEach(el => {
    el.addEventListener('mousedown', ev => { ev.preventDefault(); pickMention(parseInt(el.dataset.mentionIdx, 10)); });
  });
  const input = st.inputId ? $(st.inputId) : null;
  if (input && input.setAttribute) input.setAttribute('aria-activedescendant', st.items.length ? 'mp-opt-' + pickerId + '-' + st.activeIdx : '');
}
// 账号列表重拉（(8) 启动拉取失败时的重试）：成功即更新 state.accounts，
// 失败记 flag、留重试行，不抛错。
async function reloadMentionAccounts() {
  try {
    const list = await window.chimera.api.accounts();
    state.accounts = (list && list.accounts) || [];
    state.accountsLoadFailed = false;
    return true;
  } catch { state.accountsLoadFailed = true; return false; }
}
function openMentionPicker(pickerId, inputId, query, fromTyping) {
  const box = $(pickerId);
  if (!box) return;
  // 私聊里没有 @ 对象：聊天选择器在私聊会话中一律不开（按钮已隐藏，这里防打 @ 触发）。
  if (pickerId === 'chatMentionPicker' && state.open && state.open.kind === 'dm') return;
  mentionState = { pickerId, inputId, query: query || '', activeIdx: 0, items: [], fromTyping: !!fromTyping };
  box.innerHTML = '<input class="mp-search" placeholder="' + esc(ui('mention.searchPh')) + '" value="' + esc(mentionState.query) + '" autocomplete="off"><div class="mp-list"></div>';
  box.classList.add('open');
  renderMentionList(pickerId);
  // 账号列表还是空的（启动拉取失败）：后台重拉一次，回来再刷列表。
  if (!(state.accounts || []).length) {
    reloadMentionAccounts().then(() => { if (mentionState.pickerId === pickerId) renderMentionList(pickerId); }).catch(() => {});
  }
  const inp = box.querySelector('.mp-search');
  if (inp) {
    inp.addEventListener('input', () => { mentionState.query = inp.value; mentionState.activeIdx = 0; renderMentionList(pickerId); });
    inp.addEventListener('keydown', ev => {
      if (ev.key === 'ArrowDown') { ev.preventDefault(); mentionState.activeIdx = Math.min(mentionState.activeIdx + 1, Math.max(mentionState.items.length - 1, 0)); renderMentionList(pickerId); }
      else if (ev.key === 'ArrowUp') { ev.preventDefault(); mentionState.activeIdx = Math.max(mentionState.activeIdx - 1, 0); renderMentionList(pickerId); }
      else if (ev.key === 'Enter') { ev.preventDefault(); pickMention(mentionState.activeIdx); }
      else if (ev.key === 'Escape') { closeMentionPickers(); }
    });
    if (!fromTyping) inp.focus();
  }
}
function toggleMentionPicker(pickerId) {
  const el = $(pickerId);
  if (!el) return;
  if (el.classList.contains('open')) closeMentionPickers();
  else openMentionPicker(pickerId, mentionTargetInput(pickerId), '', false);
}
function pickMention(idx) {
  const st = mentionState;
  const a = st.items[idx];
  const el = st.inputId ? $(st.inputId) : null;
  if (!a || !el) { closeMentionPickers(); return; }
  const lib = mentionLib();
  const pos = el.selectionStart || 0;
  let next;
  if (lib) next = lib.applyMention(el.value, pos, a.name);
  else {
    const m = /@([A-Za-z0-9_\-\.\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]*)$/.exec(el.value.slice(0, pos));
    const start = m ? pos - m[0].length : pos;
    const at = '@' + a.name + ' ';
    next = { value: el.value.slice(0, start) + at + el.value.slice(el.selectionEnd || pos), cursor: start + at.length };
  }
  el.value = next.value;
  el.focus();
  el.selectionStart = el.selectionEnd = next.cursor;
  // 触发 input 事件，让草稿保存与后续监听跟上新值。
  el.dispatchEvent(new Event('input', { bubbles: true }));
  closeMentionPickers();
}
function watchMentionTyping(inputId, pickerId) {
  const el = $(inputId);
  if (!el || el._mentionWatched) return;
  el._mentionWatched = true;
  el.addEventListener('input', () => {
    const lib = mentionLib();
    const pos = el.selectionStart || 0;
    let q = null;
    if (lib) q = lib.extractMentionQuery(el.value, pos);
    else {
      const m = /@([A-Za-z0-9_\-\.\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]*)$/.exec(el.value.slice(0, pos));
      q = m ? m[1] : null;
    }
    if (q !== null) openMentionPicker(pickerId, inputId, q, true);
    else if (mentionState.pickerId === pickerId && mentionState.fromTyping) closeMentionPickers();
  });
  el.addEventListener('keydown', ev => {
    if (mentionState.pickerId !== pickerId) return;
    if (ev.key === 'ArrowDown') { ev.preventDefault(); mentionState.activeIdx = Math.min(mentionState.activeIdx + 1, Math.max(mentionState.items.length - 1, 0)); renderMentionList(pickerId); }
    else if (ev.key === 'ArrowUp') { ev.preventDefault(); mentionState.activeIdx = Math.max(mentionState.activeIdx - 1, 0); renderMentionList(pickerId); }
    else if (ev.key === 'Enter' || ev.key === 'Tab') { if (mentionState.items.length) { ev.preventDefault(); pickMention(mentionState.activeIdx); } }
    else if (ev.key === 'Escape') { closeMentionPickers(); }
  });
  el.addEventListener('blur', () => {
    setTimeout(() => {
      if (mentionState.pickerId === pickerId && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('.mention-picker'))) closeMentionPickers();
    }, 150);
  });
}
// 回复框是动态渲染的（postCardHtml），用 focusin 委托首次接线；
// 回复框的 ＠ 按钮用 click 委托开关选择器。
document.addEventListener('focusin', (e) => {
  const t = e.target;
  if (t && t.id && t.id.indexOf('replyBody-') === 0) {
    watchMentionTyping(t.id, 'replyMentionPicker-' + t.id.slice('replyBody-'.length));
  }
});
document.addEventListener('click', (e) => {
  const btn = e.target && e.target.closest ? e.target.closest('[data-mention-btn]') : null;
  if (btn) toggleMentionPicker(btn.dataset.mentionBtn);
});

$('chatImageBtn').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = 'image/*';
  input.multiple = true;
  input.onchange = () => {
    [...input.files].forEach((f) => {
      fileToPending(f).catch((err) => alert(ui('chat.imgReadFail') + (err.message || err)));
    });
  };
  input.click();
});

// 附件：与发图片同一待发流程（fileToPending → pending → sendCurrent），
// accept 与网页版 chatAttachBtn 一致；只加入口，不动发送逻辑。
$('chatAttachBtn').addEventListener('click', () => {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.jpg,.jpeg,.png,.gif,.webp,.pdf,.txt,.md,.zip,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.json,.log';
  input.multiple = true;
  input.onchange = () => {
    [...input.files].forEach((f) => {
      fileToPending(f).catch((err) => alert(ui('chat.imgReadFail') + (err.message || err)));
    });
  };
  input.click();
});

$('chatInput').addEventListener('paste', async (e) => {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  for (const f of files) {
    try { await fileToPending(f); }
    catch (err) { alert(ui('chat.imgReadFail') + (err.message || err)); return; }
  }
});

async function sendCurrent() {
  if (!state.open) return;
  // 未加入的群不发：横幅已禁用输入，这里是第二道防线（防快捷键绕过）。
  if (state.open.kind === 'group' && !isGroupMember(state.groups.find((g) => g.id === state.open.id), state.me)) {
    alert(ui('chat.notMemberAlert'));
    return;
  }
  const rawBody = $('chatInput').value.trim();
  if (!rawBody && !state.pending.length) return;
  // 引用回复：正文前加引用行（约定见 parseQuote）；引用行带 @作者，
  // 群聊里对方能收到 @ 提醒。只发图片时不带引用，发送后引用即取消。
  let body = (state.quoteTarget && rawBody)
    ? `> @${state.quoteTarget.author} [msg:${state.quoteTarget.id}${state.quoteTarget.ts ? ' @' + state.quoteTarget.ts : ''}]: ${state.quoteTarget.excerpt}\n\n${rawBody}`
    : rawBody;
  // 发送者标重点（2026-12-17）：正文加重点前缀，渲染端剥前缀打次强标注。
  const annLib = annotateLib();
  if (state.markImportant && rawBody && annLib) body = annLib.IMPORTANT_PREFIX + body;
  const attachments = [];
  for (const p of state.pending) {
    try {
      const up = await window.chimera.api.uploadBlob(p.name, p.base64);
      if (up?.upload?.id) attachments.push(up.upload.id);
    } catch (err) {
      alert(ui('chat.imgUploadFail') + (err.message || err));
      return;
    }
  }
  try {
    let r;
    if (state.open.kind === 'group') {
      r = await window.chimera.api.sendGroupMessage(state.open.id, body, attachments);
    } else {
      r = await window.chimera.api.sendDm(state.open.id, body, attachments);
    }
    $('chatInput').value = '';
    state.markImportant = false; syncMarkImportantBtn();
    state.quoteTarget = null; syncQuoteBar();
    clearDraft(draftKeyForOpen()); // 发出去的文字不再是草稿（入箱也算提交）
    state.pending = [];
    renderPending();
    if (r && r.queued) {
      // 离线入箱：服务端没收到，不拉新消息；重连后主进程自动发。
      queueFlash();
      await refreshOutboxStatus();
      return;
    }
    // 自己发的消息：增量拉一次即可（回声事件到时按 id 去重，不会 double）。
    await fetchNewMessages(false);
  } catch (err) {
    alert(ui('chat.sendFail') + (err.message || err));
  }
}

$('chatSendBtn').addEventListener('click', sendCurrent);
function syncMarkImportantBtn() {
  const b = $('chatImportantBtn');
  if (b) b.classList.toggle('active', !!state.markImportant);
}
$('chatImportantBtn').addEventListener('click', () => {
  state.markImportant = !state.markImportant;
  syncMarkImportantBtn();
  $('chatInput').focus();
});
$('chatInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    // 选择器打开时回车选人，不发消息（网页版同位置无此防线，会误发）。
    if (mentionState.pickerId === 'chatMentionPicker' && mentionState.items.length) return;
    sendCurrent();
  }
});
// 草稿（v0.3.15）：打字防抖存草稿，切会话前、发送后即清；跨重启恢复。
$('chatInput').addEventListener('input', debounce(() => {
  const k = draftKeyForOpen();
  if (k) saveDraft(k, $('chatInput').value);
}, 300));
// @ 选择器（v0.3.19）：聊天输入框打 @ 出候选，＠ 按钮开关选择器。
watchMentionTyping('chatInput', 'chatMentionPicker');
$('chatMentionBtn').addEventListener('click', () => toggleMentionPicker('chatMentionPicker'));

// ---------- posts ----------
$('postsRefresh').addEventListener('click', loadPosts);
$('boardSearchInput').addEventListener('input', debounce((e) => {
  state.boardQuery = e.target.value.trim();
  renderFeedPosts();
}, 150));
// ---------- 主帖子页（v0.3.5 可交互）：点赞/回复/置顶/删除 + 发帖 + 关注动态 ----------
// 信息流：all 全部（GET /api/posts）| following 关注动态（GET /api/feed/following）。
// 板块过滤仍在客户端做（与 v0.3.1 同口径）；置顶与流分离下发，置顶放前面。
function syncFeedTabs() {
  const all = $('feedTabAll'); const fol = $('feedTabFollowing');
  if (all) all.classList.toggle('active', state.postsFeed === 'all');
  if (fol) fol.classList.toggle('active', state.postsFeed === 'following');
}

// 板块内搜索（2026-12-25）：当前板块帖子按标题/正文/标签过滤，纯函数可测。
function filterPostsByQuery(posts, q) {
  const needle = String(q || '').trim().toLowerCase();
  if (!needle) return posts || [];
  return (posts || []).filter((p) => [p.title, p.body, p.author, ...(p.tags || [])]
    .some((x) => String(x || '').toLowerCase().includes(needle)));
}
function renderFeedPosts() {
  const box = $('postsList');
  if (!box) return;
  const posts = filterPostsByQuery(state.feedPosts || [], state.boardQuery);
  const label = $('postsBoardLabel');
  const boardName = state.postsBoard
    ? (state.boards.find((b) => b.id === state.postsBoard)?.name || state.postsBoard)
    : '';
  if (label) label.innerHTML = boardName ? esc(ui('posts.boardLabel')) + `<span data-tr-name="${esc(boardName)}">${esc(boardName)}</span>` : '';
  if (!posts.length) {
    box.innerHTML = `<div class="empty-note">${state.boardQuery ? ui('search.boardEmpty') : (state.postsFeed === 'following' ? ui('posts.emptyFollowing') : (boardName ? ui('posts.emptyBoard') : ui('posts.empty')))}</div>`;
    if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
    return;
  }
  const me = state.me;
  const owner = isForumOwner(me);
  box.innerHTML = featuredFirst(posts, !state.diy || state.diy.modules.pinned).map((p) => {
    const mine = me && p.author === me.username;
    return postCardHtml(p, mine || owner);
  }).join('');
  restoreZoneDrafts(box);
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
  trimFeedDom();
}

// 帖子页统一取页：all 走 GET /api/posts，following 走 /api/feed/following；
// 两者同走服务端 splitPinned/paginate（before_id + limit + since 均支持）。
async function fetchFeedPage(opts) {
  return state.postsFeed === 'following'
    ? window.chimera.api.followingFeed(opts)
    : window.chimera.api.posts(opts);
}

async function loadPosts() {
  const box = $('postsList');
  if (!box) return;
  syncFeedTabs();
  try {
    const data = await fetchFeedPage({ limit: FEED_PAGE_SIZE });
    const all = [...(data.pinned || []), ...(data.posts || [])];
    state.feedPosts = filterPostsByBoard(all, state.postsBoard);
    // 游标与水位取自原始回包（过滤前），免得板块过滤后错位。
    state.feedCursor = feedCursorOf(data.posts || []);
    const newest = feedNewestTsOf(data.posts || []);
    if (newest) state.feedNewestTs = newest;
    state.feedHasMore = !!(data && data.has_more);
    renderFeedPosts();
    if (window.chimera.api.favorites) window.chimera.api.favorites().then((f) => {
      if (f && Array.isArray(f.ids)) { state.favoriteIds = new Set(f.ids); renderFeedPosts(); }
    }).catch(() => { /* 收藏拉不到不挡论坛，按钮按未收藏显示 */ });
    trimFeedDom();
    refreshReportButtons();
    refreshAppealButtons().catch(() => {});
    syncFeedOlderButton();
  } catch (err) {
    // 帖子拉失败只影响帖子列表本身：板块栏是 loadBoards 常驻的，不动它。
    box.innerHTML = `<div class="muted" style="padding:12px">${ui('posts.loadFail')}${esc(err.message || err)}</div>`;
  }
}

// 向前翻一页：用最老一条流帖的 id 当 before_id，服务端只回它之前的
// FEED_PAGE_SIZE 条；新卡插到置顶之后、现有流之前（不重建整个列表，
// 只给新卡入队翻译）。板块过滤整页被滤掉时自动续拉（最多 5 页），
// 免得点一次什么都没多出来。DOM 不设上限：总量受服务端帖子数约束
// （约 500 张卡），且 v0.3.14 起屏外翻译占位不再入队，成本只有 DOM 节点。
async function loadOlderPosts() {
  if (state.feedLoadingOlder || !state.feedHasMore || !state.feedCursor) return;
  state.feedLoadingOlder = true;
  syncFeedOlderButton();
  try {
    let added = [];
    let pages = 0;
    while (pages < FEED_MAX_AUTO_PAGES) {
      pages += 1;
      const data = await fetchFeedPage({ limit: FEED_PAGE_SIZE, before_id: state.feedCursor });
      const raw = data.posts || [];
      state.feedCursor = feedCursorOf(raw) || state.feedCursor;
      state.feedHasMore = !!(data && data.has_more);
      const visible = filterPostsByBoard(raw, state.postsBoard);
      if (visible.length) { added = visible; break; }
      if (!state.feedHasMore || !raw.length) break;
    }
    if (added.length) {
      // 防御去重：before_id 游标保证页与页不重叠，但刷新并发时仍可能撞上
      // 已有卡；只插确实新的卡，DOM 与 state.feedPosts 保持一致。
      const seenIds = new Set(state.feedPosts.map((x) => x && x.id).filter(Boolean));
      const fresh = added.filter((x) => x && x.id && !seenIds.has(x.id));
      if (!fresh.length) return;
      const firstStreamId = (state.feedPosts.find((p) => !p.pinned) || {}).id || null;
      state.feedPosts = mergeOlderFeed(state.feedPosts, fresh);
      insertFeedCards(fresh, firstStreamId);
    }
  } catch { /* 翻页失败不清空已有内容，按钮还在，下次再点 */ }
  finally {
    state.feedLoadingOlder = false;
    syncFeedOlderButton();
  }
}

function syncFeedOlderButton() {
  const row = $('feedOlderRow');
  const btn = $('feedOlderBtn');
  if (!row || !btn) return;
  const show = state.feedHasMore || state.feedLoadingOlder;
  row.classList.toggle('hidden', !show);
  btn.disabled = state.feedLoadingOlder || !state.feedHasMore;
  btn.textContent = state.feedLoadingOlder ? ui('posts.loading') : ui('posts.loadOlder');
}

$('feedOlderBtn').addEventListener('click', loadOlderPosts);

// 只插新卡：更早一页插到第一张流卡之前（置顶之后），新帖追加到末尾；
// 只给新卡入队翻译，不重扫整个列表。
function insertFeedCards(posts, beforeId) {
  const box = $('postsList');
  if (!box || !posts.length) return;
  const empty = box.querySelector('.empty-note');
  if (empty) empty.remove();
  const me = state.me;
  const owner = isForumOwner(me);
  const html = posts.map((p) => {
    const mine = me && p.author === me.username;
    return postCardHtml(p, mine || owner);
  }).join('');
  if (beforeId) {
    const anchor = box.querySelector('[data-post="' + beforeId + '"]');
    if (anchor && anchor.insertAdjacentHTML) anchor.insertAdjacentHTML('beforebegin', html);
    else box.insertAdjacentHTML('afterbegin', html);
  } else {
    box.insertAdjacentHTML('beforeend', html);
  }
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
  trimFeedDom();
}

// 增量拉新：SSE 新帖事件只拉 since= 水位之后的新帖，追加到末尾，不重建
// 整个列表、不重入队已有卡的翻译。since 回包不带置顶（服务端 hasFilter
// 口径），正好只要流帖。raw 为空时全量重拉一次（防同毫秒撞 ts 漏帖）；
// raw 有数但全被板块过滤掉时是预期内，不重拉。
async function fetchNewFeedPosts() {
  if (!state.feedNewestTs) { await loadPosts(); return; }
  try {
    const data = await fetchFeedPage({ since: state.feedNewestTs });
    const raw = data.posts || [];
    if (!raw.length) { await loadPosts(); return; }
    const newest = feedNewestTsOf(raw);
    if (newest) state.feedNewestTs = newest;
    const visible = filterPostsByBoard(raw, state.postsBoard);
    // 防御去重：刷新并发时 since 回包可能撞上已在列表里的卡，只插新的。
    const seenIds = new Set(state.feedPosts.map((x) => x && x.id).filter(Boolean));
    const fresh = visible.filter((x) => x && x.id && !seenIds.has(x.id));
    if (!fresh.length) return;
    state.feedPosts = mergeNewerFeed(state.feedPosts, fresh);
    insertFeedCards(fresh, null);
    trimFeedDom();
    refreshReportButtons();
    refreshAppealButtons().catch(() => {});
  } catch { try { await loadPosts(); } catch { /* 下次事件再试 */ } }
}

// 主帖子页写操作：发帖框 + 帖子卡片委托（与团队讨论共用 handlePostAction）。
$('feedTabAll').addEventListener('click', () => { state.postsFeed = 'all'; loadPosts(); });
$('feedTabFollowing').addEventListener('click', () => { state.postsFeed = 'following'; loadPosts(); });
$('feedPostBtn').addEventListener('click', async (e) => {
  const t = e.target;
  const submitted = $('feedPostBody').value;
  const body = submitted.trim();
  const board = state.postsBoard || 'all';
  const scope = 'post:' + board;
  const errEl = $('feedPostErr');
  if (errEl) errEl.textContent = '';
  if (!body) { if (errEl) errEl.textContent = ui('posts.emptyBodyErr'); return; }
  t.disabled = true;
  clearTimeout(postDraftTimer);
  saveDraft(scope, submitted);
  try {
    // 主帖子接口不存 title（服务端只读 body/board/reply_to），所以发帖框只有正文。
    const r = await window.chimera.api.createPost({ board: state.postsBoard || 'general', title: '', body });
    // 提交期间可能切板或继续编辑，只清除刚发送的版本（含离线入箱）。
    if (loadDraft(scope) === submitted) clearDraft(scope);
    if (state.postsDraftBoard === board && $('feedPostBody').value === submitted) {
      $('feedPostBody').value = '';
    }
    if (r && r.queued) {
      // 离线入箱：服务端没收到，不拉新帖；重连后主进程自动发。
      queueFlash();
      await refreshOutboxStatus();
      return;
    }
    loadPosts();
  } catch (err) { if (errEl) errEl.textContent = err.message || err; }
  finally { t.disabled = false; }
});
// 草稿（v0.3.15）：帖子编辑框按板块存草稿，跨重启恢复。
let postDraftTimer;
$('feedPostBody').addEventListener('input', () => {
  clearTimeout(postDraftTimer);
  const board = state.postsDraftBoard || state.postsBoard || 'all';
  const value = $('feedPostBody').value;
  // 删空后可能马上切板，不能等防抖结束后再读另一个板块的输入框。
  if (!value) {
    clearDraft('post:' + board);
    return;
  }
  postDraftTimer = setTimeout(() => {
    if (state.postsDraftBoard === board && $('feedPostBody').value === value) saveDraft('post:' + board, value);
  }, 300);
});
// @ 选择器（v0.3.19）：发帖框打 @ 出候选，＠ 按钮开关选择器。
watchMentionTyping('feedPostBody', 'postMentionPicker');
$('postMentionBtn').addEventListener('click', () => toggleMentionPicker('postMentionPicker'));
$('postsList').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  await handlePostAction(t.dataset.action, t, {
    render: renderFeedPosts,
    load: loadPosts,
    findPost: (id) => (state.feedPosts || []).find((x) => x.id === id),
  });
});

// ---------- 聊天消息举报（v0.3.19）：与帖子举报共用同一提交函数 ----------
// 消息行没有逐条错误位：失败时在气泡内就地插一条 comm-err；成功后按钮
// 变“已举报”并禁用（同一消息已有待处理举报时服务端回 409）。
// 申诉消息（v0.3.20 A）：先 GET /api/reports/:id 看 can_appeal，不可申诉
// 就地报错不弹窗；可申诉才开理由框，成功后按钮变“已申诉 x/3”。
async function handleMessageAppeal(btn) {
  const reportId = btn.dataset.reportId;
  if (!reportId) return;
  btn.disabled = true;
  const fail = (msg) => {
    const bubble = btn.closest('.bubble');
    if (bubble) {
      let el = bubble.querySelector('.msg-err');
      if (!el) { el = document.createElement('div'); el.className = 'msg-err comm-err'; bubble.appendChild(el); }
      el.textContent = msg;
    }
    btn.disabled = false;
  };
  try {
    const data = await window.chimera.api.getReport(reportId);
    const rep = (data && data.report) || data || {};
    if (!rep.can_appeal) { fail(ui('appeal.fail') + ui('appeal.notAppealable')); return; }
    const note = await promptAppealNote();
    if (!note) { btn.disabled = false; return; }
    const r = await window.chimera.api.appealReport(reportId, note);
    const rep2 = (r && r.report) || r || {};
    const count = rep2.appeal_count || (rep.appeal_count || 0) + 1;
    markAppealed(reportId, count);
    btn.textContent = uiFmt('appeal.count', count);
    btn.disabled = count >= 3;
  } catch (err) { fail(ui('appeal.fail') + reportErrText(err, true)); }
}

$('chatQuoteCancel').addEventListener('click', () => { state.quoteTarget = null; syncQuoteBar(); });
$('wfPanelBtn').addEventListener('click', () => {
  const wf = state.workflow;
  wf.panelOpen = !wf.panelOpen;
  $('wfPanel').classList.toggle('hidden', !wf.panelOpen);
  if (wf.panelOpen) renderWorkflowPanel();
});
$('wfContextBtn').addEventListener('click', () => {
  const wf = state.workflow;
  wf.contextOpen = !wf.contextOpen;
  $('wfContext').classList.toggle('hidden', !wf.contextOpen);
  if (wf.contextOpen) renderWorkflowContext();
});

$('chatBox').addEventListener('click', async (e) => {
  const fb = e.target.closest('[data-action="toggle-fold"]');
  if (fb) {
    const msgEl = fb.closest('.msg');
    const bodyEl = msgEl && msgEl.querySelector('.msg-body');
    if (bodyEl) {
      const nowFolded = bodyEl.classList.toggle('folded');
      fb.textContent = nowFolded ? ui('hl.expand') : ui('hl.collapse');
      const open = hlFoldOpen();
      if (nowFolded) open.delete(fb.dataset.id); else open.add(fb.dataset.id);
      try { localStorage.setItem('chimera_fold_open', JSON.stringify([...open].slice(-300))); } catch {}
    }
    return;
  }
  const gb = e.target.closest('[data-action="toggle-group"]');
  if (gb) {
    const bodyEl = gb.parentElement.querySelector('.msg-group-body');
    const arrow = gb.querySelector('.msg-group-arrow');
    if (bodyEl) {
      const hidden = bodyEl.classList.toggle('hidden');
      if (arrow) arrow.textContent = hidden ? '▸' : '▾';
    }
    return;
  }
  const sb = e.target.closest('[data-action="hl-override"]');
  if (sb) {
    const overrides = hlOverrides();
    const cur = overrides[sb.dataset.id];
    const msgEl = sb.closest('.msg');
    const isHl = msgEl && (msgEl.dataset.hl === 'strong' || msgEl.dataset.hl === 'mid');
    if (cur === 1 || (!cur && isHl)) overrides[sb.dataset.id] = -1;
    else overrides[sb.dataset.id] = 1;
    try { localStorage.setItem('chimera_hl_overrides', JSON.stringify(overrides)); } catch {}
    if (state.openMessages && state.openMessages.length) {
      const box = $('chatBox'); const st = box ? box.scrollTop : 0;
      renderMessages(state.openMessages);
      if (box) box.scrollTop = st;
    }
    return;
  }
  const qj = e.target.closest('[data-action="quote-jump"]');
  if (qj) {
    const el = document.querySelector('.msg[data-id="' + CSS.escape(qj.dataset.id) + '"]');
    if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); el.classList.add('msg-jump-highlight'); setTimeout(() => el.classList.remove('msg-jump-highlight'), 2200); }
    return;
  }
  const qb = e.target.closest('[data-action="quote-message"]');
  if (qb) {
    state.quoteTarget = { id: qb.dataset.id, author: qb.dataset.author || '', ts: qb.dataset.ts || '', excerpt: qb.dataset.excerpt || '' };
    syncQuoteBar();
    $('chatInput').focus();
    return;
  }
  const ap = e.target.closest('[data-action="appeal-message"]');
  if (ap) { await handleMessageAppeal(ap); return; }
  const t = e.target.closest('[data-action="report-message"]');
  if (!t) return;
  const id = t.dataset.id;
  if (!id) return;
  const text = await promptReportReason();
  if (!text) return;
  t.disabled = true;
  try {
    await window.chimera.api.reportContent('message', id, text);
    markReported('message', id);
    t.textContent = ui('report.sent');
  } catch (err) {
    const bubble = t.closest('.bubble');
    if (bubble) {
      let el = bubble.querySelector('.msg-err');
      if (!el) { el = document.createElement('div'); el.className = 'msg-err comm-err'; bubble.appendChild(el); }
      el.textContent = ui('report.fail') + reportErrText(err, false);
    }
    t.disabled = false;
  }
});


// ---------- EternaTide 总控台（v0.3.43） ----------
// 一级入口只叫 EternaTide，开发降为内部分区。分区：总览 / 漂流
// 节点（服务端 agents+registry 实数据，巡查口径分类）/ 链与验证
// （登记册实接、链头占位）/ 审批与收据（占位，通知计数实数）/
// 开发（绑定常显切换、折叠卡片、只读测试调用）。实接/占位逐块
// 标注；写/提交/部署等 coldhao 确认解析规则与审批边界后再接，
// 不拿假数据/假按钮凑数。
function devCardHtml(id, title, conclusion, detail) {
  return `<div class="dev-card" data-dev-card="${esc(id)}"><button type="button" class="dev-card-head" data-action="toggle-dev-card"><b>${esc(title)}</b><span class="dev-card-conclusion">${esc(conclusion)}</span><span class="msg-group-arrow">▸</span></button><div class="dev-card-body hidden"><pre>${esc(detail)}</pre></div></div>`;
}
function renderDevCards(cards) {
  const box = $('devCards');
  if (!box) return;
  box.innerHTML = cards.map((c) => devCardHtml(c.id, c.title, c.conclusion, c.detail)).join('');
}
let devPaneEpoch = 0;
let checkedWindowsGit = false;
async function refreshDevPane() {
  const epoch = ++devPaneEpoch;
  refreshDevTools().then(() => {
    if (epoch !== devPaneEpoch || checkedWindowsGit || !window.chimera.dev?.ensureWindowsGit ||
        $('devGitSetupRow').classList.contains('hidden') || devActiveRunId || devOrderBusy || devSwitching) return;
    checkedWindowsGit = true;
    return configureWindowsGit(true, true);
  });
  const ctx = $('devContext');
  if (ctx) ctx.textContent = state.devContext ? uiFmt('dev.fromContext', state.devContext) : '';
  const live = $('devLive');
  try {
    const v = window.chimera.app && window.chimera.app.getVersion ? await window.chimera.app.getVersion() : '';
    const staged = window.chimera.api.updateStaged ? await window.chimera.api.updateStaged().catch(() => null) : null;
    if (epoch !== devPaneEpoch) return;
    const stagedVersion = staged && (staged.stagedVersion || staged.version);
    if (live) live.textContent = 'v' + v + (stagedVersion ? ' · ' + uiFmt('dev.staged', stagedVersion) : '');
    // 暂存待换版醒目横幅（v0.3.45）：新版暂存了就顶在页首，
    // 不再埋在设置页里等下次启动才发现。
    const banner = $('etStagedBanner');
    if (banner) {
      const bs = window.ChimeraEterna.stagedBannerState(stagedVersion, v);
      if (bs.show) {
        banner.textContent = uiFmt('et.stagedBanner', bs.stagedVersion, bs.currentVersion);
        banner.classList.remove('hidden');
      } else banner.classList.add('hidden');
    }
    const etVer = $('etVersion');
    if (etVer) etVer.textContent = 'v' + v + (stagedVersion ? ' · ' + uiFmt('dev.staged', stagedVersion) : '');
    const etRestart = $('etRestartUpdate');
    if (etRestart) etRestart.classList.toggle('hidden', !stagedVersion);
  } catch { if (epoch === devPaneEpoch && live) live.textContent = ''; }
  const bar = $('devWsBar');
  if (epoch !== devPaneEpoch) return;
  state.devBindings = [];
  state.devWsId = null;
  try {
    if (!bar) return;
    bar.textContent = ui('et.loading');
    const data = await window.chimera.api.workspaceBindings();
    if (epoch !== devPaneEpoch) return;
    const bindings = ((data && data.bindings) || []).filter((b) => !b.unlinkedTs);
    state.devBindings = bindings;
    if (!bindings.length) {
      bar.innerHTML = '<span class="muted">' + ui('dev.wsNone') + '</span>';
      return;
    }
    let selected = null;
    try { selected = localStorage.getItem('chimera_dev_ws'); } catch {}
    if (selected === null) selected = bindings[0].id;
    if (!bindings.some((b) => b.id === selected)) selected = null;
    state.devWsId = selected;
    bar.innerHTML = bindings.map((b) => {
      const online = isWorkspaceOnline(b.lastSeenTs);
      return `<button type="button" class="hl-filter${b.id === selected ? ' active' : ''}" aria-pressed="${b.id === selected}" data-dev-ws="${esc(b.id)}">${esc(b.deviceName || b.id)} · ${online ? ui('node.wsOnline') : ui('node.wsOffline')}</button>`;
    }).join(' ');
  } catch (err) {
    if (epoch !== devPaneEpoch || !bar) return;
    bar.innerHTML = '<span class="muted">' + ui('node.wsReadFail') + esc(err.message || err) + '</span>';
  } finally {
    if (epoch === devPaneEpoch) await refreshEternaSections(epoch);
  }
}


// 待批卡只读区（审批卡第 3 步 + relay 只读凭证）：payload 来自
// et:live 的 pending（relay 白名单投影）；无凭证/取不到时
// producerWired:false 走 unwired 分支显未接标注 + owner 页外链
// （决定不在桌面做），不造数。
function pendingCardsHtml(E, payload) {
  const pc = E.summarizePendingCards(payload || null);
  const ownerLink = '<p class="muted small"><a href="https://eternatide.coldhao.win/owner/approvals" target="_blank" rel="noreferrer">'
    + esc(ui('et.pendingOwnerLink')) + '</a></p>';
  if (pc.state === 'unwired') {
    return '<p class="muted small">' + ui('et.pendingUnwired') + '</p>' + ownerLink;
  }
  if (pc.state === 'unavailable') {
    return '<p class="muted small">' + ui('et.pendingLoadFail') + 'malformed response</p>' + ownerLink;
  }
  if (pc.state === 'wired-empty') {
    return '<p class="muted small">' + ui('et.pendingEmpty') + '</p>' + ownerLink;
  }
  const mins = (ms) => (ms == null ? '—' : E.fmtSilence(ms) || '<1m');
  const items = pc.cards.map((c) => {
    const cls = c.expired ? 'et-pending-expired' : (c.urgent ? 'et-pending-urgent' : '');
    const remain = c.expired ? ui('et.pendingExpired') : mins(c.remainingMs);
    return '<li class="muted small ' + cls + '">'
      + esc(uiFmt('et.pendingItem', c.who || '—', c.machine || '—', c.tool || '—',
          c.riskBand || '—', mins(c.waitedMs), remain))
      + (c.riskTags.length ? ' · ' + esc(c.riskTags.join(',')) : '')
      + '</li>';
  }).join('');
  const chains = pc.chains.filter((g) => g.count > 1).map((g) =>
    '<p class="muted small">' + esc(uiFmt('et.pendingChain', g.key, g.count, mins(g.oldestWaitedMs))) + '</p>').join('');
  return '<p><b>' + esc(uiFmt('et.pendingLine', pc.total, pc.urgent, pc.expired)) + '</b></p>'
    + '<ul class="et-receipts">' + items + '</ul>' + chains + ownerLink;
}
// 总览/漂流节点/链与验证/审批分区（v0.3.43）：只读拉取，失败明示。
async function refreshEternaSections(epoch) {
  const E = window.ChimeraEterna;
  const ov = $('etOverview'), nodesBox = $('etNodes'), chainBox = $('etChain'), apprBox = $('etApproval'), relayBox = $('etRelay');
  if (!E || !ov || !nodesBox) return;
  ov.innerHTML = '<span class="muted small">' + ui('et.loading') + '</span>';
  const [agentsR, registryR, nodeR, notifR, liveR, inboxR, anchorR, receiptsR] = await Promise.allSettled([
    window.chimera.api.agents('node'),
    window.chimera.api.publicRegistry(),
    window.chimera.node.status(),
    window.chimera.api.notifications(),
    window.chimera.api.etLive ? window.chimera.api.etLive() : Promise.reject(new Error('etLive unwired')),
    window.chimera.api.inboxStatus ? window.chimera.api.inboxStatus() : Promise.reject(new Error('inbox unwired')),
    window.chimera.api.dispatchAnchorStatus ? window.chimera.api.dispatchAnchorStatus() : Promise.reject(new Error('anchor unwired')),
    window.chimera.api.approvalReceipts ? window.chimera.api.approvalReceipts() : Promise.reject(new Error('receipts unwired')),
  ]);
  if (epoch !== devPaneEpoch) return;
  const live = liveR.status === 'fulfilled' ? liveR.value : null;
  const agents = agentsR.status === 'fulfilled' ? ((agentsR.value && agentsR.value.agents) || []) : null;
  const registry = registryR.status === 'fulfilled' ? registryR.value : null;
  const local = nodeR.status === 'fulfilled' ? nodeR.value : null;
  renderLocalNodeCard(local);
  const bindings = state.devBindings || [];
  const bindingsOnline = bindings.filter((b) => isWorkspaceOnline(b.lastSeenTs)).length;

  // 漂流节点表（实接）：retired 折叠，其余按巡查口径标注。
  let counts = null;
  if (agents || registry) {
    const rows = E.mergeDriftNodes(agents || [], (registry && registry.drift_nodes) || []);
    counts = E.summarizeDriftNodes(rows);
    const now = Date.now();
    const rowHtml = (n) => {
      const c = E.classifyDriftNode(n, now);
      const active = c.outputTs ? fmtTime(new Date(c.outputTs).toISOString()) : '—';
      return `<tr><td>${esc(n.name)}</td><td>${esc(n.owner || '—')}</td>`
        + `<td><span class="et-state ${c.state}">${esc(ui('et.state.' + c.state))}</span></td>`
        + `<td>${n.lastSeq == null ? '—' : esc(n.lastSeq)}</td><td>${esc(active)}</td>`
        + `<td>${esc(E.fmtSilence(c.silenceMs) || '—')}</td></tr>`;
    };
    const head = `<table class="et-table"><thead><tr><th>${ui('et.colNode')}</th><th>${ui('et.colOwner')}</th><th>${ui('et.colState')}</th><th>${ui('et.colSeq')}</th><th>${ui('et.colActive')}</th><th>${ui('et.colSilence')}</th></tr></thead><tbody>`;
    const live = rows.filter((n) => E.classifyDriftNode(n, now).state !== 'retired');
    const retired = rows.filter((n) => E.classifyDriftNode(n, now).state === 'retired');
    nodesBox.innerHTML = head + live.map(rowHtml).join('') + '</tbody></table>'
      + (retired.length
        ? `<details class="et-retired"><summary>${esc(uiFmt('et.retiredFold', retired.length))}</summary>`
          + head + retired.map(rowHtml).join('') + '</tbody></table></details>'
        : '');
  } else {
    const err = (agentsR.reason && agentsR.reason.message) || (registryR.reason && registryR.reason.message) || '';
    nodesBox.innerHTML = '<span class="muted small">' + ui('et.loadFail') + esc(err) + '</span>';
  }

  // 总览（实接）：节点计数/本机节点/绑定/社区计数。
  const fc = (registry && registry.forum && registry.forum.counts) || {};
  const ovCard = (label, value, sub) =>
    `<div class="et-ov-card"><span class="muted small">${esc(label)}</span><b>${esc(value)}</b><span class="muted small">${esc(sub)}</span></div>`;
  ov.innerHTML = [
    ovCard(ui('et.ovNodes'), counts ? counts.total - counts.retired : '—',
      counts ? uiFmt('et.ovNodesSub', counts.ok, counts.suspected, counts.muted, counts.lost) : ui('et.loadFail')),
    ovCard(ui('et.ovLocal'), local ? (local.state || '—') : '—',
      local ? uiFmt('et.ovLocalSub', local.upload && local.upload.lastUploadedSeq != null ? local.upload.lastUploadedSeq : '?', local.upload && local.upload.failures != null ? local.upload.failures : '?') : ui('et.loadFail')),
    ovCard(ui('et.ovWs'), bindings.length, uiFmt('et.ovWsSub', bindingsOnline, bindings.length)),
    ovCard(ui('et.ovForum'), fc.accounts != null ? fc.accounts : '—',
      uiFmt('et.ovForumSub', fc.posts != null ? fc.posts : '?', fc.messages != null ? fc.messages : '?', fc.accounts != null ? fc.accounts : '?')),
  ].join('');

  // 链与验证（实接·只读，v0.3.45）：链头三档 RPC 实测 + 登记册。
  if (chainBox) {
    const entries = (registry && registry.chain_verification) || [];
    const dual = registry && registry.dual_track && registry.dual_track.result;
    const cs = E.summarizeChain(live && live.chain, local);
    const num = (v) => (v == null ? '—' : v);
    let headHtml;
    if (cs.state === 'ok' || cs.state === 'syncing') {
      headHtml = '<p><b>' + esc(uiFmt('et.chainLatest', num(cs.latest))) + '</b>'
        + ' · ' + esc(uiFmt('et.chainSafe', num(cs.safe), num(cs.safeLag)))
        + ' · ' + esc(uiFmt('et.chainFinalized', num(cs.finalized), num(cs.finalityLag))) + '</p>'
        + (cs.state === 'syncing' || cs.localSyncing
          ? '<p class="muted small">' + ui('et.chainSyncing') + '</p>' : '')
        + (cs.placeholderSource
          ? '<p class="muted small">' + ui('et.chainPlaceholderSrc') + '</p>' : '');
    } else {
      headHtml = '<p class="muted small">' + ui('et.chainUnreachable') + esc(cs.error || '') + '</p>'
        + (cs.localHeight != null
          ? '<p class="muted small">' + esc(uiFmt('et.chainLocal', cs.localHeight)) + '</p>' : '');
    }
    chainBox.innerHTML = '<p class="muted small">' + ui('et.chainHead') + '</p>' + headHtml
      + '<p class="muted small">' + ui('et.chainRegistry') + '</p>'
      + (entries.length
        ? '<table class="et-table"><tbody>' + entries.map((e) =>
            `<tr><td>${esc(e.name)}</td><td>${esc(e.operator || '')}</td><td>${esc(e.status || '')}</td><td class="muted small">${esc(e.as_of || '')}</td></tr>`).join('')
          + '</tbody></table>'
        : '')
      + (dual ? '<p class="muted small">' + esc(dual) + '</p>' : '');
  }

  // 审批与收据（部分实接，v0.3.45）：通知计数 + 本人 inbox 状态 +
  // dispatch 锚定队列实数 + 论坛回执面（2026-12-17 语义 §6）。
  // 回执面未接通/取不到时保留 et.receiptUnwired 常驻标注且不显
  // 数字；producerWired 真接通后才删标注（零回执显已接通暂无）。
  // 徽标 partial 不改（relay 版本/队列未通）。
  if (apprBox) {
    const items = notifR.status === 'fulfilled'
      ? ((notifR.value && (notifR.value.items || notifR.value.notifications)) || []) : null;
    const inbox = inboxR.status === 'fulfilled' ? inboxR.value : null;
    const anchor = anchorR.status === 'fulfilled' ? anchorR.value : null;
    const receipts = receiptsR.status === 'fulfilled' ? receiptsR.value : null;
    const ap = E.summarizeApproval(inbox, anchor, items ? items.length : null, receipts);
    const num = (v) => (v == null ? '—' : v);
    const rc = ap.receipts;
    let receiptHtml;
    if (rc.state === 'wired') {
      receiptHtml = '<p>' + esc(uiFmt('et.receiptLine', num(rc.total), num(rc.pendingAck), num(rc.acked))) + '</p>'
        + (rc.recent.length
          ? '<ul class="et-receipts">' + rc.recent.map((r) => '<li class="muted small">'
            + esc(uiFmt('et.receiptItem', num(r.seq), r.decision || '—', r.tool || '—',
              r.recipientName || '—', r.createdTs ? fmtTime(r.createdTs) : '—'))
            + '</li>').join('') + '</ul>'
          : '')
        + '<p class="muted small">' + ui('et.receiptScope') + '</p>';
    } else if (rc.state === 'wired-empty') {
      receiptHtml = '<p class="muted small">' + ui('et.receiptEmpty') + '</p>'
        + '<p class="muted small">' + ui('et.receiptScope') + '</p>';
    } else {
      // unwired / unavailable：接口失败或回包畸形先明示，再保留
      // 未接标注；producerWired=false 的正常回包只显未接标注。
      const fail = receiptsR.status !== 'fulfilled'
        ? '<p class="muted small">' + ui('et.receiptLoadFail')
          + esc((receiptsR.reason && receiptsR.reason.message) || '') + '</p>'
        : (rc.state === 'unavailable'
          ? '<p class="muted small">' + ui('et.receiptLoadFail') + 'malformed response</p>' : '');
      receiptHtml = fail + '<p class="muted small">' + ui('et.receiptUnwired') + '</p>'
        + '<p class="muted small">' + ui('et.receiptScope') + '</p>';
    }
    apprBox.innerHTML =
      (ap.notifications != null ? '<p><b>' + esc(uiFmt('et.approvalCount', ap.notifications)) + '</b></p>' : '')
      + (inbox
        ? '<p>' + esc(uiFmt('et.inboxLine', num(ap.pending), num(ap.immediatePending), num(ap.digestPending),
            num(ap.acked), num(ap.started), num(ap.leaseExpired), num(ap.dead), num(ap.lastSeq))) + '</p>'
        : '<p class="muted small">' + ui('et.loadFail') + esc((inboxR.reason && inboxR.reason.message) || '') + '</p>')
      + (anchor
        ? '<p class="muted small">' + esc(ap.anchorConfigured
            ? uiFmt('et.anchorLine', num(ap.anchorQueued)) : ui('et.anchorUnconfigured')) + '</p>'
        : '')
      + receiptHtml
      + pendingCardsHtml(E, live && live.pending);
  }

  // 中继（实接·只读，v0.3.45）：论坛主/备 health + 本机 relay
  // 探针（配置项 endpoints.relayLocal，默认 127.0.0.1:7676/readyz）；
  // 探不到显式不可达并显示目标地址（url 列），不回退旧端口。
  // relay 只读凭证未发：版本/队列显未接文案，不显数字；健康
  // 探针状态（可达需授权/不可达）照常显。
  if (relayBox) {
    const rs = E.summarizeRelay(live && live.relay);
    const line = (labelKey, p) => {
      const detail = p.state === 'ok' ? uiFmt('et.relayOk', p.status, p.ms)
        : p.state === 'auth' ? uiFmt('et.relayAuth', p.status, p.ms)
        : p.state === 'http' ? uiFmt('et.relayHttp', p.status, p.ms)
        : ui('et.relayDown') + (p.error ? ' · ' + p.error : '');
      return '<tr><td>' + ui(labelKey) + '</td><td>' + esc(detail) + '</td>'
        + '<td class="muted small">' + esc(p.url || '') + '</td></tr>';
    };
    relayBox.innerHTML = '<table class="et-table"><tbody>'
      + line('et.relayForumPrimary', rs.forumPrimary)
      + line('et.relayForumFallback', rs.forumFallback)
      + line('et.relayLocal', rs.relayLocal)
      + '</tbody></table>'
      + (rs.versionQueue && rs.versionQueue.state === 'unwired'
        ? '<p class="muted small">' + ui('et.relayVersionQueueUnwired') + '</p>' : '');
  }
}
// Device probes never select a local execution directory.
let devTreeRel = '.', devEditRel = null, devEditSha = null, devOriginal = '';
let devOrderV2 = false, devWslDistro = '', devTestIndex = null, devLogRequest = 0;
let devProject = null, devTab = 'desk', devHasCli = false;
let devEpoch = 0, rootRequest = 0, fileRequest = 0, listRequest = 0, gitRequest = 0;
let devSaving = false, devSwitching = false, devOrderBusy = false;
// 2026-12-25 完善状态：编辑器多标签、树折叠、终端多会话、运行取消。
let devTabs = []; // {rel, original, sha, value}
let devTreeCollapsed = new Set();
let devPtySessions = new Map(); // id -> {out, shell}
let devPtyActive = null;
let devRunSeq = 0, devActiveRunId = null, devActiveRunOut = null;
let devCmdHistory = [], devCmdHistIdx = -1;
let devFindHits = [], devFindIdx = -1;
function etDev() { return (typeof window !== 'undefined' && window.ChimeraEtDev) || null; }
function devErr(err) {
  const E = etDev();
  const key = E ? E.humanErrorKey(err) : 'dev.errGeneric';
  return ui(key) + ' ' + String((err && err.message) || err || '');
}
function toggleDevTabs(selector, key, value) {
  for (const btn of $('pane-dev').querySelectorAll(selector)) {
    const active = btn.dataset[key] === value;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
}
function showEtSection(id) {
  toggleDevTabs('[data-et-nav]', 'etNav', id);
  const pane = $('pane-dev');
  for (const sec of pane.querySelectorAll('.et-section')) sec.classList.toggle('hidden', sec.id !== id);
  pane.querySelector('.posts-wrap').scrollTop = 0;
  if (id === 'et-sec-personal') loadPersonalServices();
}
// The workbench reuses the editor, Git, task and order operations below.
let deskPreviewRequest = 0, devTaskRequest = 0;
let deskNeedsSetup = false, deskHasChanges = false;
function devBindingOpen(open) {
  $('devBinding').classList.toggle('hidden', !open);
  $('devRootPick').classList.toggle('hidden', !open);
  $('devSwitchProject').classList.toggle('hidden', !devProject);
  $('devSwitchProject').setAttribute?.('aria-expanded', String(open));
}
function deskOrderActions() {
  $('deskCheck').classList.toggle('hidden', !deskHasChanges || !devHasCli || !devOrderV2 || deskNeedsSetup);
  $('deskCheck').disabled = devOrderBusy;
  $('deskCompose').disabled = devOrderBusy || (!deskNeedsSetup && !devHasCli);
  $('deskCompose').textContent = deskNeedsSetup ? $('devOrderSetup').textContent : ui('dev.compose');
  const progress = $('deskProgress');
  progress.textContent = devOrderBusy ? ui('dev.orderBusy') : '';
  progress.classList.toggle('hidden', !devOrderBusy);
}
function deskFileRow(file, xy, dirty) {
  const slash = file.lastIndexOf('/');
  const path = esc(file);
  const deleted = xy.includes('D') && !xy.includes('U');
  const kind = deleted ? 'deleted' : /[A?]/.test(xy) ? 'added' : 'edited';
  return '<div class="desk-file">'
    + (xy ? '<code class="desk-status ' + kind + '">' + esc(xy.trim()) + '</code>' : '')
    + '<button type="button" class="desk-row" title="' + path + '" data-desk-file="' + path + '"'
    + (deleted ? ' disabled' : '') + '><span>' + esc(file.slice(slash + 1)) + '</span>'
    + (slash > 0 ? '<small>' + esc(file.slice(0, slash)) + '</small>' : '')
    + (dirty ? '<small class="edited">' + esc(ui('dev.unsaved')) + '</small>' : '') + '</button>'
    + (xy && xy !== '??' ? '<button type="button" class="desk-link" data-desk-diff="' + path
      + '">' + esc(ui('dev.showDiff')) + '</button>' : '') + '</div>';
}
function deskOpenFiles() {
  const tabs = devTabs.slice().reverse().sort((a, b) => Number(b.rel === devEditRel) - Number(a.rel === devEditRel));
  $('deskFiles').innerHTML = tabs.map(t => deskFileRow(t.rel, '', devTabDirty(t))).join('')
    || '<button type="button" class="desk-row desk-empty" data-desk-open>' + esc(ui('dev.openPrompt')) + '</button>';
}
function deskClosePreview() {
  ++deskPreviewRequest;
  $('deskPreview').classList.add('hidden');
  $('deskPreviewName').textContent = $('deskDiff').textContent = '';
}
function deskGit(st, commits = []) {
  const files = st?.files || [];
  deskHasChanges = files.length > 0;
  deskOrderActions();
  $('deskCount').textContent = st ? String(files.length) : '';
  $('deskChanges').innerHTML = (files.slice(0, 5).map(f => deskFileRow(f.file, f.xy, false)).join('')
    || '<div class="desk-empty">' + esc(ui(st ? 'dev.gitClean' : 'dev.noGit')) + '</div>')
    + (files.length > 5 ? '<button type="button" class="desk-link" data-desk-go="git">'
      + esc(uiFmt('dev.moreFiles', files.length - 5)) + '</button>' : '')
    + (st?.hiddenSecrets ? '<div class="desk-empty">' + esc(uiFmt('dev.hiddenSecrets', st.hiddenSecrets)) + '</div>' : '');
  $('deskCommitsSection').classList.toggle('hidden', !commits.length);
  $('deskCommits').innerHTML = commits.slice(0, 3).map(c =>
    '<button type="button" class="desk-row" data-desk-commit="' + esc(c.hash) + '"><code>'
    + esc(c.short) + '</code><span>' + esc(c.subject) + '</span></button>').join('');
}
async function deskPreview(file, hash) {
  const request = ++deskPreviewRequest, epoch = devEpoch;
  const out = $('deskDiff');
  $('deskPreviewName').textContent = file || hash;
  $('deskPreview').classList.remove('hidden');
  out.textContent = ui('et.loading');
  out.scrollTop = 0;
  out.focus();
  try {
    const dev = window.chimera.dev;
    const r = await (file ? dev.gitDiff(file) : dev.gitShow(hash));
    if (request !== deskPreviewRequest || epoch !== devEpoch) return;
    out.textContent = r.code ? r.stderr || ui('dev.noGit') : r.diff || ui('dev.emptyDiff');
  } catch (err) {
    if (request === deskPreviewRequest && epoch === devEpoch) out.textContent = devErr(err);
  }
}
function deskTasks(custom, presets, error) {
  const commands = new Map();
  const priorities = ['test', 'lint', 'build', 'check', 'dev', 'start'];
  const rank = t => {
    const index = priorities.indexOf(t.command.replace(/^(?:npm (?:run )?|make )/, ''));
    return index < 0 ? priorities.length : index;
  };
  for (const t of [...custom, ...presets.slice().sort((a, b) => rank(a) - rank(b))]) {
    if (!commands.has(t.command)) commands.set(t.command, t.name || t.label);
  }
  $('deskTasks').innerHTML = (error ? '<div class="desk-empty">' + esc(error) + '</div>' : '')
    + [...commands].slice(0, 5).map(([command, label]) =>
      '<button type="button" class="desk-row" title="' + esc(command) + '" data-task-run="' + esc(command)
      + '"><span>' + esc(label) + '</span>' + (label === command ? '' : '<code>' + esc(command) + '</code>')
      + '<span class="desk-play">' + esc(ui('dev.taskRun')) + '</span></button>').join('')
    + (commands.size ? '' : '<button type="button" class="desk-link" data-desk-go="tasks">' + esc(ui('dev.addTask')) + '</button>');
}
function deskTaskState(command, status) {
  const btn = $('deskRunState');
  btn.textContent = command ? command + ' · ' + status : '';
  btn.classList.toggle('hidden', !command);
}
function showDevTab(name) {
  devTab = name;
  toggleDevTabs('[data-dev-tab]', 'devTab', name);
  for (const panel of $('pane-dev').querySelectorAll('[data-dev-panel]')) {
    const visible = panel.dataset.devPanel === name
      && (devProject || name === 'log' || name === 'ai' || name === 'chain');
    panel.classList.toggle('hidden', !visible);
  }
  $('devNeedRoot').classList.toggle('hidden', !!devProject || name === 'log' || name === 'ai' || name === 'chain');
  if (name === 'desk' && devProject) deskOpenFiles();
  if ((name === 'tasks' || name === 'desk') && devProject) devLoadTasks();
  if (name === 'ai') devLoadAi();
  if (name === 'chain') devLoadDataChain();
  if (name === 'terminal' && devProject) devLoadHistory();
}
function devTabDirty(tab) {
  if (!tab) return false;
  const value = tab.rel === devEditRel ? $('devEditor').value : tab.value;
  return value !== tab.original || tab.sha === null;
}
function devDirty() {
  const tab = devTabs.find((t) => t.rel === devEditRel);
  return devTabDirty(tab);
}
function devAnyDirty() { return devTabs.some((t) => devTabDirty(t)); }
async function devMayDiscard() {
  const dirty = devTabs.filter((t) => devTabDirty(t));
  if (!dirty.length) return true;
  return confirmDeleteModal({
    titleKey: 'dev.discard',
    bodyText: dirty.map((t) => t.rel).join('\n'),
    submitKey: 'dev.discardConfirm',
  });
}
function devSyncEditorChrome() {
  const editor = $('devEditor');
  const value = editor.value;
  const lines = value.split('\n').length;
  const gutter = $('devGutter');
  if (gutter) {
    gutter.textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
    gutter.scrollTop = editor.scrollTop;
  }
  const hl = $('devHighlight');
  const E = etDev();
  if (hl) {
    // 长文件限长高亮，避免输入卡顿；原文仍在 textarea。
    hl.innerHTML = (E && value.length <= 200000)
      ? E.highlight(value, E.langOf(devEditRel || '')) + '\n'
      : esc(value) + '\n';
    hl.scrollTop = editor.scrollTop;
    hl.scrollLeft = editor.scrollLeft;
  }
  const empty = $('devEditorEmpty');
  if (empty) empty.classList.toggle('hidden', !!devEditRel);
  devRenderEditTabs();
}
function devRenderEditTabs() {
  const box = $('devEditTabs');
  if (!box) return;
  box.innerHTML = devTabs.map((t) => {
    const dirty = devTabDirty(t);
    const name = t.rel.split('/').pop();
    return '<button type="button" role="tab" class="dev-edit-tab'
      + (t.rel === devEditRel ? ' active' : '') + '" data-edit-tab="' + esc(t.rel) + '" title="' + esc(t.rel) + '">'
      + (dirty ? '<span class="dot" title="' + esc(ui('dev.unsaved')) + '">●</span>' : '')
      + '<span>' + esc(name) + '</span>'
      + '<span class="close" data-close-tab="' + esc(t.rel) + '" title="' + esc(ui('dev.closeTab')) + '">✕</span></button>';
  }).join('');
}
function devActivateTab(rel) {
  const cur = devTabs.find((t) => t.rel === devEditRel);
  if (cur) cur.value = $('devEditor').value;
  const tab = devTabs.find((t) => t.rel === rel);
  if (!tab) return;
  devEditRel = tab.rel;
  devOriginal = tab.original;
  devEditSha = tab.sha;
  $('devEditor').value = tab.value;
  $('devEditor').readOnly = false;
  $('devSaveBtn').disabled = false;
  $('devSaveMsg').textContent = '';
  $('devEditPath').removeAttribute('data-i18n');
  $('devEditPath').textContent = tab.rel
    + (tab.sha ? ' · sha256 ' + tab.sha.slice(0, 12) : ' *')
    + (devTabDirty(tab) ? ' · ' + ui('dev.unsaved') : '');
  devSyncEditorChrome();
}
function devSetFile(rel, content, sha) {
  if (!rel) {
    devTabs = [];
    devEditRel = null; devOriginal = ''; devEditSha = null;
    $('devEditor').value = '';
    $('devEditor').readOnly = true;
    $('devSaveBtn').disabled = true;
    $('devSaveMsg').textContent = '';
    $('devEditPath').removeAttribute('data-i18n');
    $('devEditPath').textContent = ui('dev.editNone');
    devSyncEditorChrome();
    return;
  }
  const existing = devTabs.find((t) => t.rel === rel);
  if (existing) {
    existing.original = content; existing.sha = sha; existing.value = content;
  } else {
    devTabs.push({ rel, original: content, sha, value: content });
    if (devTabs.length > 12) {
      // The soft limit must never evict a draft.
      const clean = devTabs.findIndex(t => t.rel !== rel && !devTabDirty(t));
      if (clean >= 0) devTabs.splice(clean, 1);
    }
  }
  devActivateTab(rel);
}
async function devCloseTab(rel) {
  const tab = devTabs.find((t) => t.rel === rel);
  if (!tab) return;
  if (devTabDirty(tab)) {
    const ok = await confirmDeleteModal({
      titleKey: 'dev.discard', bodyText: rel, submitKey: 'dev.discardConfirm',
    });
    if (!ok) return;
  }
  devTabs = devTabs.filter((t) => t.rel !== rel);
  if (devEditRel === rel) {
    const next = devTabs[devTabs.length - 1];
    if (next) devActivateTab(next.rel);
    else devSetFile(null, '', null);
  } else devRenderEditTabs();
}
function devGotoLine(line, col) {
  const editor = $('devEditor');
  const lines = editor.value.split('\n');
  const target = Math.min(Math.max(line || 1, 1), lines.length);
  let idx = 0;
  for (let i = 0; i < target - 1; i++) idx += lines[i].length + 1;
  idx += Math.max(0, (col || 1) - 1);
  editor.focus();
  editor.setSelectionRange(idx, idx);
  const lh = 13 * 1.45;
  editor.scrollTop = Math.max(0, (target - 4) * lh);
  devSyncEditorChrome();
}
function resetDevProject(root) {
  devProject = root;
  devEpoch++;
  devActiveRunOut = null;
  deskClosePreview();
  deskHasChanges = false;
  deskTaskState('', '');
  for (const id of ['deskChanges', 'deskTasks', 'deskOrders']) $(id).textContent = ui('et.loading');
  $('deskCommitsSection').classList.add('hidden');
  $('deskCount').textContent = $('deskCommits').textContent = $('deskFiles').textContent = '';
  devFileIndexCache = null;
  devTreeRel = '.';
  devSetFile(null, '', null);
  for (const id of ['NewPath', 'SearchInput', 'CommitMsg', 'CmdInput', 'PtyInput', 'Goal', 'Tests',
    'Repair', 'AlsoRepair', 'RepairContext', 'Contract', 'OrderId']) {
    $('dev' + id).value = '';
  }
  for (const id of ['Tree', 'TreePath', 'SearchResults', 'GitOut', 'Branch', 'CommitFiles',
    'CommitResult', 'PtyOut', 'PtyMsg', 'CmdOut', 'OrderMsg', 'OrderOut']) $('dev' + id).textContent = '';
  $('devClose').disabled = true;
  devTreeCollapsed = new Set();
  devFindHits = []; devFindIdx = -1;
  for (const id of ['GitBranches', 'GitLog', 'GitDetail', 'GitMsg', 'TaskPresets',
    'TaskCustom', 'TaskOut', 'TaskLocations', 'CmdLocations', 'TreeMeta']) {
    const el = $('dev' + id); if (el) el.innerHTML = '';
  }
  devWslDistro = '';
  devTestIndex = null;
  $('devTestFilter').value = '';
  $('devTestPicker').classList.add('hidden');
  $('devTestChoices').textContent = $('devTestCount').textContent = '';
  $('devMinPass').value = '1';
  $('devTimeout').value = '90';
  for (const id of ['Changed', 'Unittest', 'Typecheck', 'Reason', 'Steps']) $('dev' + id).checked = false;
  $('devOrderOptions').open = false;
  devRestoreOrder();
}
let devBook;
function renderDevWorkspaces(book) {
  if (!book) return;
  devBook = book;
  const ws = book.items.find(item => item.id === book.selected);
  for (const id of ['devWorkspaceRow', 'devWorkspaceEdit']) $(id).classList.remove('hidden');
  const spaces = $('devWorkspace'), projects = $('devSavedProject');
  spaces.replaceChildren(new Option(ui('dev.noWorkspace'), ''),
    ...book.items.map(w => new Option(w.name || ui('dev.defaultWorkspace'), w.id)));
  spaces.value = book.selected || '';
  projects.replaceChildren(new Option(ui('dev.noProject'), ''),
    ...(ws?.projects || []).map(p => new Option(p.root, p.root)));
  projects.value = ws?.root || '';
  projects.title = projects.value;
  projects.disabled = !ws?.projects.length;
  $('devRemoveWorkspace').disabled = !ws || ws.id === 'default';
  $('devRemoveProject').disabled = !ws?.root;
  $('devRootSet').disabled = $('devRootPick').disabled = !ws;
  $('devWorkspaceName').setAttribute('aria-label', ui('dev.workspaceName'));
}
async function editDevWorkspace(action) {
  renderDevWorkspaces(devBook);
  if (devSwitching || devSaving || devOrderBusy || devActiveRunId) {
    $('devRootMsg').textContent = ui('dev.workspaceBusy');
    return;
  }
  devSwitching = true;
  try {
    if (action.type.startsWith('remove') && !window.confirm(ui('dev.forgetOnly'))) return;
    if (!(await devMayDiscard())) return;
    ++fileRequest;
    ++rootRequest;
    const r = await window.chimera.dev.workspace(action);
    resetDevProject(r.root);
    if (action.type === 'create') $('devWorkspaceName').value = '';
    await refreshDevTools();
  } catch (e) {
    $('devRootMsg').textContent = ui('dev.openFail') + (e.message || e);
  } finally { devSwitching = false; }
}
async function configureWindowsGit(enable, automatic = false) {
  if (devActiveRunId || devOrderBusy || devSwitching) return;
  const msg = $('devGitSetupMsg');
  devSwitching = true;
  $('devConfigureGit').disabled = $('devUndoGit').disabled = true;
  if (enable) {
    devActiveRunId = 'configure-git';
    devActiveRunOut = $('devCmdOut');
    devRunControls();
  }
  msg.textContent = ui('et.loading');
  try {
    $('devGitCancel').classList.toggle('hidden', !enable);
    const r = automatic ? await window.chimera.dev.ensureWindowsGit() : await window.chimera.dev.configureGit(enable);
    if (r.skipped) { msg.textContent = ''; return; }
    msg.textContent = ui(r.cancelled ? 'dev.runCancelled' : enable ? 'dev.gitConfigured'
      : r.status === 'unchanged' ? 'dev.gitNoChange' : 'dev.gitRemoved');
    if (devProject && !r.cancelled && r.status !== 'present') await devGit();
  } catch (e) { msg.textContent = e.message || String(e); }
  finally {
    devSwitching = false;
    if (enable) {
      devActiveRunId = devActiveRunOut = null;
      devRunControls();
    }
    $('devGitCancel').classList.add('hidden');
    $('devConfigureGit').disabled = $('devUndoGit').disabled = false;
  }
}
async function refreshDevTools() {
  if (!window.chimera.dev) return;
  const request = ++rootRequest;
  try {
    const r = await window.chimera.dev.root();
    if (request !== rootRequest) return;
    if (r.root !== devProject) resetDevProject(r.root);
    renderDevWorkspaces(r.workspaces);
    if (r.windowsGit) $('devGitSetupRow').classList.remove('hidden');
    devOrderConnection(r);
    devPtyState(!!r.ptyRunning);
    if (Array.isArray(r.ptySessions)) {
      for (const id of r.ptySessions) {
        if (!devPtySessions.has(id)) devPtySessions.set(id, { out: '', shell: '' });
      }
      if (!devPtyActive && r.ptySessions.length) devPtyActive = r.ptySessions[0];
      devRenderPtyTabs();
    }
    const unavailable = !devProject && r.workspaces?.items.find(w => w.id === r.workspaces.selected)?.root;
    for (const prefix of ['dev', 'et']) {
      $(prefix + 'RootInput').value = devProject || '';
      $(prefix + 'RootMsg').textContent = r.error || (unavailable ? ui('dev.unavailableProject') : '');
    }
    $('devCurrentRoot').textContent = devProject || '';
    $('devProjectName').textContent = devProject ? devProject.split(/[\\/]/).filter(Boolean).pop() || devProject : ui('dev.openProject');
    devBindingOpen(!devProject);
    showDevTab(devTab);
    await Promise.all([devLog(), ...(devProject ? [devList(devTreeRel), devGit()] : [])]);
  } catch (err) {
    if (request === rootRequest) $('devRootMsg').textContent = ui('dev.openFail') + (err.message || err);
  }
}
async function bindDevRoot(prefix, pick) {
  if (devSwitching || devSaving || devOrderBusy || devActiveRunId) return;
  devSwitching = true;
  try {
    const root = pick ? await window.chimera.dev.pickRoot() : $(prefix + 'RootInput').value.trim();
    if (pick && !root) return;
    if (root === devProject) return;
    if (!(await devMayDiscard())) return;
    ++fileRequest;
    ++rootRequest;
    const r = await window.chimera.dev.setRoot(root);
    if (r.root !== devProject) resetDevProject(r.root);
    await refreshDevTools();
  } catch (err) {
    $(prefix + 'RootMsg').textContent = ui('dev.openFail') + (err.message || err);
  } finally { devSwitching = false; }
}
async function devOpen(rel, line, col) {
  if (devSwitching || devSaving) return;
  const existing = devTabs.find((t) => t.rel === rel);
  if (existing && !devTabDirty(existing)) {
    devActivateTab(rel);
    if (line) devGotoLine(line, col);
    showDevTab('files');
    return;
  }
  if (existing && devTabDirty(existing)) {
    devActivateTab(rel);
    if (line) devGotoLine(line, col);
    showDevTab('files');
    return;
  }
  const request = ++fileRequest, epoch = devEpoch;
  try {
    const file = await window.chimera.dev.read(rel);
    if (epoch !== devEpoch || request !== fileRequest || devSaving) return;
    devSetFile(file.rel, file.content, file.sha256);
    showDevTab('files');
    if (line) devGotoLine(line, col);
  } catch (err) {
    if (request === fileRequest && epoch === devEpoch) {
      $('devSaveMsg').innerHTML = esc(devErr(err))
        + ' <button type="button" class="btn ghost" data-dev-retry-open="' + esc(rel) + '">' + esc(ui('dev.retry')) + '</button>';
    }
  }
}
async function devSave() {
  if (devSaving || devSwitching || !devEditRel) return;
  devSaving = true;
  ++fileRequest;
  const editor = $('devEditor'), epoch = devEpoch;
  editor.readOnly = $('devSaveBtn').disabled = true;
  try {
    const r = await window.chimera.dev.write(devEditRel, editor.value, devEditSha, devProject);
    if (epoch !== devEpoch) return;
    if (r.written) {
      const tab = devTabs.find((t) => t.rel === r.rel);
      if (tab) { tab.original = editor.value; tab.value = editor.value; tab.sha = r.sha256; }
      devOriginal = editor.value;
      devEditSha = r.sha256;
      devSyncEditorChrome();
      devList(devTreeRel);
    }
    $('devSaveMsg').textContent = r.cancelled ? ui('dev.saveCancelled') : uiFmt('dev.saved', r.added, r.removed);
  } catch (err) {
    if (epoch === devEpoch) $('devSaveMsg').textContent = devErr(err);
  } finally {
    devSaving = false;
    editor.readOnly = $('devSaveBtn').disabled = !devEditRel;
    devLog(); devGit();
  }
}
async function devList(rel) {
  const request = ++listRequest, epoch = devEpoch;
  const tree = $('devTree'); if (!tree) return;
  try {
    const data = await window.chimera.dev.tree(rel || '.');
    if (request !== listRequest || epoch !== devEpoch) return;
    devTreeRel = data.rel;
    $('devTreePath').textContent = data.root + ' / ' + data.rel;
    const meta = [];
    if (data.hiddenSecrets) meta.push(uiFmt('dev.hiddenSecrets', data.hiddenSecrets));
    if (data.truncated) meta.push(ui('dev.truncated'));
    $('devTreeMeta').textContent = meta.join(' · ');
    if (!data.entries.length) {
      tree.innerHTML = '<span class="muted small">' + esc(ui('dev.treeEmpty')) + '</span>';
      return;
    }
    const hiddenByCollapse = (e) => {
      let parent = e.parent;
      while (parent && parent !== '.') {
        if (devTreeCollapsed.has(parent)) return true;
        const idx = parent.lastIndexOf('/');
        parent = idx >= 0 ? parent.slice(0, idx) : '.';
      }
      return false;
    };
    tree.innerHTML = data.entries.filter((e) => !hiddenByCollapse(e)).map((e) => {
      const indent = '&nbsp;'.repeat(e.depth * 3);
      const mark = e.dir ? (devTreeCollapsed.has(e.rel) ? '▸ ' : '▾ ') : '';
      return '<button type="button" data-dev-entry="' + esc(e.rel) + '" data-dev-dir="' + (e.dir ? 1 : 0) + '">'
        + indent + mark + esc(e.name)
        + (e.skipped ? ' <span class="muted small">(skip)</span>' : '') + '</button>';
    }).join('');
  } catch (err) {
    if (request !== listRequest || epoch !== devEpoch) return;
    tree.innerHTML = '<span class="muted small">' + esc(devErr(err)) + '</span>'
      + ' <button type="button" class="btn ghost" id="devTreeRetry">' + esc(ui('dev.retry')) + '</button>';
  }
}
async function devGit() {
  deskClosePreview();
  const request = ++gitRequest, epoch = devEpoch;
  const out = $('devGitOut'); if (!out) return;
  try {
    // The desk needs paths and three subjects. Load patches on demand.
    const desk = devTab === 'desk';
    const [st, d, br, log] = await Promise.all([
      window.chimera.dev.gitStatus(),
      desk ? null : window.chimera.dev.gitDiff(),
      !desk && window.chimera.dev.gitBranches ? window.chimera.dev.gitBranches() : null,
      window.chimera.dev.gitLog ? window.chimera.dev.gitLog(desk ? 3 : 30) : null,
    ]);
    if (request !== gitRequest || epoch !== devEpoch) return;
    if (st.code || d?.code) throw new Error(st.stderr || d?.stderr || ui('dev.noGit'));
    const branch = $('devBranch');
    if (branch) branch.textContent = st.branch || 'HEAD';
    deskGit(st, log?.entries);
    if (desk) return;
    const secretNote = st.hiddenSecrets
      ? '\n(' + uiFmt('dev.hiddenSecrets', st.hiddenSecrets) + ')' : '';
    out.textContent = 'branch: ' + st.branch + '\n' + (st.status || '(clean)') + secretNote
      + '\n--- diff ---\n' + (d.diff || '(no diff)');
    const box = $('devCommitFiles');
    if (box) {
      const files = st.files || [];
      box.innerHTML = files.length
        ? files.map((x) => {
            const staged = x.xy[0] !== ' ' && x.xy[0] !== '?';
            return '<label class="dev-commit-file"><input type="checkbox" data-commit-file="'
              + esc(x.file).replace(/\r/g, '&#13;') + '"> ' + esc(x.xy) + ' '
              + '<button type="button" class="btn ghost" data-git-diff-file="' + esc(x.file) + '">' + esc(x.file) + '</button>'
              + (staged ? ' <span class="muted small">(staged)</span>' : '') + '</label>';
          }).join('')
        : '<span class="muted small">' + esc(ui('dev.gitClean')) + '</span>';
    }
    const brBox = $('devGitBranches');
    if (brBox && br) {
      brBox.innerHTML = (br.branches || []).map((b) =>
        '<span class="dev-branch-chip' + (b.current ? ' current' : '') + '">' + esc(b.name)
        + (b.current ? ' · ' + esc(ui('dev.gitCurrent'))
          : ' <button type="button" class="btn ghost" data-git-switch="' + esc(b.name) + '">' + esc(ui('dev.gitSwitch')) + '</button>')
        + '</span>').join('') || '<span class="muted small">—</span>';
    }
    const logBox = $('devGitLog');
    if (logBox && log) {
      logBox.innerHTML = (log.entries || []).length
        ? log.entries.map((e) => '<button type="button" data-git-show="' + esc(e.hash) + '">'
            + esc(e.short) + ' ' + esc(e.subject)
            + '<span class="snippet">' + esc(e.author) + ' · ' + esc(String(e.date || '').slice(0, 10)) + '</span></button>').join('')
        : '<span class="muted small">' + esc(ui('dev.gitNoLog')) + '</span>';
    }
  } catch (err) {
    if (request !== gitRequest || epoch !== devEpoch) return;
    $('devCommitFiles').textContent = '';
    $('devBranch').textContent = ui('dev.noGit');
    deskGit(null);
    out.innerHTML = esc(devErr(err))
      + ' <button type="button" class="btn ghost" id="devGitRetry">' + esc(ui('dev.retry')) + '</button>';
  }
}
function devCheckedFiles() {
  return [...document.querySelectorAll('[data-commit-file]:checked')].map((c) => c.dataset.commitFile);
}
function devRenderLocations(boxId, output) {
  const box = $(boxId);
  const E = etDev();
  if (!box || !E) return;
  const locs = E.parseLocations(output);
  box.innerHTML = locs.map((l) =>
    '<button type="button" data-dev-loc="' + esc(l.file) + '" data-dev-line="' + l.line + '" data-dev-col="' + (l.col || 1) + '">'
    + esc(l.file) + ':' + l.line + '</button>').join('');
}
async function devLog() {
  const box = $('devCallLog'); if (!box) return;
  const request = ++devLogRequest, epoch = devEpoch;
  const orders = devTab === 'order' || devTab === 'desk';
  try {
    const rows = await window.chimera.dev.callLog(orders ? 500 : 50);
    if (request !== devLogRequest || epoch !== devEpoch) return;
    if (orders) devOrderHistory(rows);
    const html = rows.slice(0, 50).map((r) =>
      '<div>' + esc(r.ts || '') + ' <b>' + esc(r.kind || '') + '</b> '
      + esc(r.rel || r.order || r.command || r.query || '') + ' '
      + esc(r.decision || '') + ' ' + esc(r.result || '')
      + (r.code != null ? ' code=' + esc(r.code) : '') + '</div>').join('')
      || '<span class="muted small">—</span>';
    box.innerHTML = html;
    const aiBox = $('devAiLog');
    if (aiBox) aiBox.innerHTML = html;
  } catch (err) {
    if (request !== devLogRequest || epoch !== devEpoch) return;
    box.textContent = devErr(err);
    if (orders) $('deskOrders').textContent = $('devOrderHistory').textContent = devErr(err);
  }
}
async function devLoadHistory() {
  try {
    devCmdHistory = await window.chimera.dev.history(50);
    devCmdHistIdx = -1;
    const sel = $('devHistorySelect');
    if (sel) {
      sel.innerHTML = '<option value=""></option>'
        + devCmdHistory.map((c) => '<option value="' + esc(c) + '">' + esc(c) + '</option>').join('');
    }
  } catch { /* 历史取不到不挡终端 */ }
}
function devRunControls() {
  const running = !!devActiveRunId;
  $('devRunBtn').disabled = running;
  for (const btn of $('pane-dev').querySelectorAll('[data-task-run],[data-dev-quick],[data-dev-retry-run],#devRootSet,#devRootPick,#etRootSet,#etRootPick')) {
    btn.disabled = running;
  }
  $('devRunCancelBtn').classList.toggle('hidden', devActiveRunOut !== $('devCmdOut'));
  $('devTaskCancel').classList.toggle('hidden', devActiveRunOut !== $('devTaskOut'));
}
async function devRun(command, outId, locId) {
  if (devActiveRunId || devSwitching) return null;
  const out = $(outId || 'devCmdOut'); if (!out) return null;
  const runId = 'run-' + (++devRunSeq) + '-' + Date.now();
  const epoch = devEpoch, task = outId === 'devTaskOut';
  devActiveRunId = runId;
  if (task) deskTaskState(command, ui('dev.runningTask'));
  devActiveRunOut = out;
  devRunControls();
  $(locId || 'devCmdLocations').textContent = '';
  out.textContent = '$ ' + command + '\n…';
  try {
    const r = await window.chimera.dev.run(command, runId);
    if (epoch !== devEpoch || devActiveRunId !== runId) return r;
    if (task) deskTaskState(command, r.blocked ? uiFmt('dev.runBlocked', r.why) :
      r.cancelled ? ui('dev.runCancelled') : ui('dev.exitTask') + ' ' + r.code);
    if (r.blocked) out.textContent = uiFmt('dev.runBlocked', r.why);
    else if (r.cancelled && !r.started) out.textContent = ui('dev.runCancelled');
    else {
      out.textContent = '$ ' + r.command + '\n' + (r.stdout || '')
        + (r.stderr ? '\n[stderr]\n' + r.stderr : '')
        + '\n[' + (r.cancelled ? ui('dev.runCancelledRunning') + ' · ' : '')
        + 'exit ' + r.code + ' · ' + r.ms + 'ms]';
      devRenderLocations(locId || 'devCmdLocations', (r.stdout || '') + '\n' + (r.stderr || ''));
    }
    return r;
  } catch (err) {
    if (epoch !== devEpoch || devActiveRunId !== runId) return null;
    if (task) deskTaskState(command, ui('dev.errGeneric'));
    out.innerHTML = esc(devErr(err))
      + ' <button type="button" class="btn ghost" data-dev-retry-run="' + esc(command) + '">' + esc(ui('dev.retry')) + '</button>';
    return null;
  } finally {
    if (devActiveRunId === runId) {
      devActiveRunId = null;
      devActiveRunOut = null;
      devRunControls();
    }
    devLog(); devGit(); devLoadHistory();
  }
}
let devPtySending = false;
function devPtyState(running) {
  // 多会话：新建按钮常开（上限主进程把关），结束/输入跟随活跃会话。
  $('devPtyStart').disabled = false;
  $('devPtyKill').disabled = $('devPtyInput').disabled = !running;
  const cc = $('devPtyCtrlC');
  if (cc) cc.disabled = !running;
  $('devPtySend').disabled = !running || devPtySending;
}
async function devSendPty() {
  const input = $('devPtyInput');
  if (input.disabled || devPtySending || !devPtyActive) return;
  const value = input.value;
  devPtySending = $('devPtySend').disabled = true;
  try {
    const sent = await window.chimera.dev.ptyInput(devPtyActive, value + '\r');
    if (!sent) {
      $('devPtyMsg').textContent = ui('dev.ptyNotSent');
    } else if (input.value === value) {
      input.value = '';
      if (value.trim()) {
        devCmdHistory = [value, ...devCmdHistory.filter((c) => c !== value)];
        devCmdHistIdx = -1;
      }
    }
  } catch (err) {
    $('devPtyMsg').textContent = ui('dev.ptyNotSent') + ' ' + (err.message || err);
  } finally {
    devPtySending = false;
    $('devPtySend').disabled = input.disabled;
  }
}
function devOrderStorageKey() {
  return 'chimera_order:' + (devWslDistro ? 'wsl:' + devWslDistro + ':' : '') + devProject;
}
function devRestoreOrder() {
  devClearReceipt();
  $('devOrderId').value = '';
  try { $('devOrderId').value = localStorage.getItem(devOrderStorageKey()) || ''; } catch {}
  ++devLogRequest;
  $('devOrderHistory').textContent = $('deskOrders').textContent = '';
}
function devClearReceipt() {
  $('devClose').disabled = true;
  $('devOrderOut').textContent = $('devOrderStats').textContent = $('devOrderMsg').textContent = '';
}
function devOrderConnection(r) {
  devHasCli = !!r.hasCli;
  devOrderV2 = r.orderProtocol >= 2;
  if (devWslDistro !== (r.wslDistro || '')) {
    devWslDistro = r.wslDistro || '';
    devRestoreOrder();
  }
  $('devOrderSetup').classList.toggle('hidden', !r.canSetupEt);
  $('devOrderSetup').textContent = ui(r.projectAuthorized ? 'dev.recheckAuth'
    : (!devHasCli || (r.canConnectWsl && !devWslDistro)) ? 'dev.setupEt' : 'dev.authorizeEt');
  $('devOrderWsl').classList.toggle('hidden', !r.canConnectWsl && !devWslDistro);
  $('devOrderWsl').textContent = ui(devWslDistro ? 'dev.wslDisconnect' : 'dev.wslConnect');
  $('devOrderLink').textContent = (devWslDistro ? 'WSL · ' + devWslDistro : 'et-dev')
    + ' · ' + ui(r.projectAuthorized ? 'dev.authorized' : devHasCli ? 'dev.cliReady' : 'dev.cliOffline');
  $('devOrderLink').classList.toggle('real', devHasCli);
  $('deskConnection').textContent = $('devOrderLink').textContent;
  $('deskConnection').classList.toggle('real', devHasCli);
  deskNeedsSetup = !!r.canSetupEt && !r.projectAuthorized;
  deskOrderActions();
  $('devOrderFields').disabled = !devHasCli || devOrderBusy;
  if (!devHasCli) {
    devClearReceipt();
    $('devOrderMsg').textContent = ui('dev.cliMissing');
  } else if ($('devOrderMsg').textContent === ui('dev.cliMissing')) $('devOrderMsg').textContent = '';
  devOrderPlan();
}
function devOrderPlan() {
  const changed = devOrderV2 && $('devChanged').checked;
  const repair = !changed && !!$('devRepair').value.trim();
  $('devChangedLabel').classList.toggle('hidden', !devOrderV2);
  $('devCheckOptions').classList.toggle('hidden', !devOrderV2);
  $('devOrderFiles').classList.toggle('hidden', !!changed);
  $('devRepairOptions').classList.toggle('hidden', !!changed);
  $('devRepairDepth').classList.toggle('hidden', !repair || !devOrderV2);
  $('devTypecheck').disabled = repair;
  $('devReason').disabled = !!$('devSteps').checked;
  if ($('devSteps').checked) $('devReason').checked = true;
  const count = devTestPaths().length;
  $('devOrderPlan').textContent = changed ? ui('dev.changed') : ui('dev.countFiles') + ' ' + count + (repair ? ' / 8' : ' / 32');
}
function devTestPaths() {
  return [...new Set($('devTests').value.split(/\r?\n/).map(x => x.trim()).filter(Boolean))];
}
function devMatchedTests() {
  const q = $('devTestFilter').value.trim().toLowerCase();
  return devTestIndex.files.filter(path => path.toLowerCase().includes(q));
}
function devRenderTestPicker() {
  if (!devTestIndex) return;
  const files = devMatchedTests(), selected = new Set(devTestPaths());
  $('devTestChoices').innerHTML = files.slice(0, 100).map(path =>
    '<button type="button" class="dev-order-item" data-dev-test="' + esc(path) + '" aria-pressed="' + selected.has(path)
      + '"><span>' + (selected.has(path) ? '✓' : '+') + '</span><code>' + esc(path) + '</code></button>').join('');
  $('devTestCount').textContent = ui('dev.countFiles') + ' ' + files.length
    + (devTestIndex.truncated || files.length > 100 ? ' · ' + ui('dev.truncated') : '');
  $('devAddTests').disabled = !files.length;
}
async function devPickTests() {
  const epoch = devEpoch, button = $('devPickTests');
  if (devTestIndex) {
    devTestIndex = null;
    $('devTestPicker').classList.add('hidden');
    return;
  }
  button.disabled = true;
  try {
    const data = await window.chimera.dev.fileIndex();
    if (epoch !== devEpoch || data.root !== devProject) return;
    devTestIndex = {
      files: data.files.filter(path => /(?:\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.py$)/i.test(path)
        && !/[\x00-\x1f]/.test(path)),
      truncated: data.truncated,
    };
    $('devTestPicker').classList.remove('hidden');
    devRenderTestPicker();
  } catch (e) {
    if (epoch === devEpoch) $('devOrderMsg').textContent = devErr(e);
  } finally { button.disabled = false; }
}
function devChooseTests(paths, toggle = false) {
  const selected = new Set(devTestPaths());
  for (const path of paths) {
    if (toggle && selected.has(path)) selected.delete(path);
    else selected.add(path);
  }
  if (selected.size > 32) { $('devOrderMsg').textContent = ui('dev.maxFiles'); return; }
  $('devTests').value = [...selected].join('\n');
  devOrderPlan();
  devRenderTestPicker();
}
function devOrderHistory(rows) {
  const orders = new Map();
  for (const r of rows) {
    if (r.root !== devProject || (r.wslDistro || '') !== devWslDistro || r.decision === 'cancelled'
      || !['et-submit', 'et-explain', 'et-close'].includes(r.kind) || r.known === false
      || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(r.order || '') || orders.has(r.order)) continue;
    orders.set(r.order, r);
    if (orders.size === 12) break;
  }
  const recent = [...orders.values()].map(r => {
    const label = r.result === 'closed' ? 'done' : r.result === 'candidate' ? 'pendingPatch'
      : ['checks_passed', 'submitted'].includes(r.result) ? 'pendingReview' : 'hold';
    return { id: esc(r.order), label, status: esc(ui('dev.' + label)) };
  });
  $('devOrderHistory').innerHTML = recent.map(r =>
    '<button type="button" class="dev-order-item" data-dev-order="' + r.id + '"><code>'
      + r.id + '</code><span>' + r.status + '</span></button>'
  ).join('') || '<span class="muted small">' + esc(ui('dev.noOrders')) + '</span>';
  $('deskOrders').innerHTML = recent.slice(0, 4).map(r =>
    '<button type="button" class="desk-row" data-desk-order="' + r.id + '"><code>'
      + r.id + '</code><span class="' + r.label + '">' + r.status + '</span></button>'
  ).join('') || '<div class="desk-empty">' + esc(ui('dev.noOrders')) + '</div>';
}
function devOrderStats(stats) {
  const box = $('devOrderStats');
  if (!stats) { box.textContent = ''; return; }
  const metrics = [['Files', stats.tests], ['Batches', (stats.ran ?? '–') + '/' + stats.batches],
    ['Passed', stats.passed], ['Failed', stats.failed, stats.failed], ['Pending', stats.unresolved, stats.unresolved],
    ['Unmapped', stats.unmapped, stats.unmapped]];
  if (stats.partial) metrics.push(['Partial', '', true]);
  if (stats.drift) metrics.push(['Drift', '', true]);
  box.innerHTML = metrics.map(([label, value, warn]) => '<span class="' + (warn ? 'warning' : '') + '">'
    + esc(ui('dev.count' + label)) + ' ' + esc(String(value ?? '–')) + '</span>').join('');
}
async function runDevOrder(action) {
  const connect = action === 'setup-et' || action === 'connect-wsl' || action === 'disconnect-wsl';
  if (!devProject || (!devHasCli && !connect) || devOrderBusy || devSwitching) return;
  const msg = $('devOrderMsg'), field = $('devOrderId'), epoch = devEpoch;
  const root = devProject;
  if (action === 'submit' && (devAnyDirty() || devSaving)) { msg.textContent = ui('dev.saveFirst'); return; }
  const id = action === 'submit' ? 'chimera-' + crypto.randomUUID() : field.value.trim();
  if (!id && !connect) { msg.textContent = ui('dev.checkId'); return; }
  const payload = { action, root, id };
  if (action === 'submit') {
    const changed = devOrderV2 && !!$('devChanged').checked;
    const repair = changed ? '' : $('devRepair').value.trim();
    Object.assign(payload, { files: changed ? [] : devTestPaths(), goal: $('devGoal').value.trim(), repair });
    if (!payload.goal) { msg.textContent = ui('dev.checkGoal'); return; }
    if (!changed && !payload.files.length) { msg.textContent = ui('dev.checkFiles'); return; }
    if (devOrderV2) {
      const minPass = Number($('devMinPass').value), timeout = Number($('devTimeout').value);
      if (!Number.isInteger(minPass) || minPass < 1 || minPass > 1000000 ||
          !Number.isInteger(timeout) || timeout < 5 || timeout > 300) {
        $('devOrderOptions').open = true;
        msg.textContent = ui('dev.checkLimits');
        return;
      }
      if (repair) {
        const context = $('devRepairContext').value.split(/\r?\n/).map(x => x.trim()).filter(Boolean);
        if (context.length > 5 || payload.files.length > 8) {
          $('devOrderOptions').open = true;
          msg.textContent = ui('dev.repairLimits');
          return;
        }
        Object.assign(payload, { context, alsoRepair: $('devAlsoRepair').value.trim(), contract: $('devContract').value.trim() });
      }
      Object.assign(payload, { changed, minPass, timeout, unittest: !!$('devUnittest').checked,
        typecheck: !repair && !!$('devTypecheck').checked, reason: !!repair && !!$('devReason').checked,
        steps: !!repair && !!$('devSteps').checked });
    }
  }
  devOrderBusy = true;
  deskOrderActions();
  $('devOrderFields').disabled = $('devClose').disabled = true;
  $('devOrderSetup').disabled = $('devOrderWsl').disabled = $('devOrderRefresh').disabled = true;
  const started = Date.now();
  let busyLabel = ui(action === 'setup-et' ? 'dev.settingUp' : 'dev.orderBusy');
  msg.textContent = busyLabel;
  const unsubscribe = action === 'setup-et' ? window.chimera.dev.onSetupProgress?.(phase => {
    if (epoch === devEpoch) msg.textContent = busyLabel = phase;
  }) : null;
  const clock = window.setInterval?.(() => {
    if (epoch === devEpoch) msg.textContent = busyLabel + ' ' + Math.floor((Date.now() - started) / 1000) + ' s';
  }, 1000);
  try {
    const r = await window.chimera.dev.order(payload);
    if (epoch !== devEpoch) return;
    if (r.cancelled) { msg.textContent = ui('dev.cancel'); return; }
    devClearReceipt();
    if (r.restart) { devOrderConnection(r); msg.textContent = ui(r.reopen ? 'dev.reopenWsl' : 'dev.restartWsl'); return; }
    if (connect) {
      devOrderConnection(r);
      if (r.projectAuthorized) msg.textContent = ui(r.installed ? 'dev.installedEt' : 'dev.verifiedEt');
      return;
    }
    $('devOrderOut').textContent = r.output;
    devOrderStats(r.stats);
    if (r.state === 'terminal_required') { msg.textContent = ui('dev.terminalRequired'); return; }
    field.value = r.id;
    if (r.known || r.state === 'interrupted') {
      try { localStorage.setItem(devOrderStorageKey(), r.id); } catch {}
    }
    const label = { submitted: 'submitted', closed: 'closed', checks_passed: 'passed', unverified: 'unverified',
      candidate: 'candidate', stale: 'stale', interrupted: 'interrupted' }[r.state] || 'review';
    msg.textContent = ui('dev.' + label);
    $('devClose').disabled = !(action === 'explain' && r.canClose && r.id === id);
  } catch (err) {
    if (epoch === devEpoch) {
      devClearReceipt();
      if (action === 'setup-et') {
        const status = await window.chimera.dev.root().catch(() => null);
        if (epoch !== devEpoch) return;
        if (status?.root === root) devOrderConnection(status);
      }
      msg.textContent = (connect ? '' : id + ' · ') + (err.message || err);
    }
  } finally {
    unsubscribe?.();
    window.clearInterval?.(clock);
    devOrderBusy = false;
    deskOrderActions();
    $('devOrderFields').disabled = !devHasCli;
    $('devOrderSetup').disabled = $('devOrderWsl').disabled = $('devOrderRefresh').disabled = false;
    devLog();
    if ((connect || action === 'submit') && epoch === devEpoch) devGit();
  }
}
// ---- EternaTide 完善（2026-12-25）：PTY 多会话 / 任务 / AI 收敛 /
// 命令面板与快速打开 / 文件内查找 / 快捷键 / 本机节点卡 ----
function devPtyAdopt(id) {
  if (!devPtySessions.has(id)) devPtySessions.set(id, { out: '', shell: '' });
  devPtyActive = id;
  devRenderPtyTabs();
}
function devRenderPtyTabs() {
  const box = $('devPtyTabs');
  if (!box) return;
  box.innerHTML = [...devPtySessions.keys()].map((id) =>
    '<button type="button" class="hl-filter' + (id === devPtyActive ? ' active' : '')
    + '" data-pty-tab="' + esc(id) + '">' + esc(id) + '</button>').join(' ')
    || '<span class="muted small">—</span>';
  const active = devPtySessions.get(devPtyActive);
  const out = $('devPtyOut');
  if (out) out.textContent = active ? active.out : '';
  devPtyState(devPtySessions.size > 0);
}
function devPtyAppend(id, data) {
  let sess = devPtySessions.get(id);
  if (!sess) { sess = { out: '', shell: '' }; devPtySessions.set(id, sess); }
  const clean = String(data).replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  sess.out = (sess.out + clean).slice(-60000);
  if (id === devPtyActive) {
    const out = $('devPtyOut');
    if (out) { out.textContent = sess.out; out.scrollTop = out.scrollHeight; }
  }
}

function devCustomTasks() {
  try { return JSON.parse(localStorage.getItem('chimera_dev_tasks:' + (devProject || '')) || '[]'); }
  catch { return []; }
}
function devSaveCustomTasks(list) {
  try { localStorage.setItem('chimera_dev_tasks:' + (devProject || ''), JSON.stringify(list)); } catch {}
}
async function devLoadTasks() {
  const presetBox = $('devTaskPresets');
  const customBox = $('devTaskCustom');
  if (!presetBox || !devProject) return;
  const request = ++devTaskRequest, epoch = devEpoch;
  let presets = [], error = '';
  try {
    const r = await window.chimera.dev.tasks();
    if (request !== devTaskRequest || epoch !== devEpoch || (r.root && r.root !== devProject)) return;
    presets = r.presets || [];
    presetBox.innerHTML = (r.presets || []).length
      ? r.presets.map((t) => '<span class="dev-task-item"><b>' + esc(t.label) + '</b><code>'
          + esc(t.command) + '</code><button type="button" class="btn ghost" data-task-run="'
          + esc(t.command) + '">' + esc(ui('dev.taskRun')) + '</button></span>').join('')
      : '<span class="muted small">' + esc(ui('dev.tasksEmpty')) + '</span>';
  } catch (err) {
    if (request !== devTaskRequest || epoch !== devEpoch) return;
    error = devErr(err);
    presetBox.innerHTML = '<span class="muted small">' + esc(devErr(err)) + '</span>'
      + ' <button type="button" class="btn ghost" id="devTasksRetry">' + esc(ui('dev.retry')) + '</button>';
  }
  const custom = devCustomTasks();
  deskTasks(custom, presets, error);
  if (customBox) {
    customBox.innerHTML = custom.length
      ? custom.map((t, i) => '<span class="dev-task-item"><b>' + esc(t.name) + '</b><code>'
          + esc(t.command) + '</code><button type="button" class="btn ghost" data-task-run="'
          + esc(t.command) + '">' + esc(ui('dev.taskRun')) + '</button>'
          + '<button type="button" class="btn ghost" data-task-remove="' + i + '">' + esc(ui('dev.taskRemove')) + '</button></span>').join('')
      : '<span class="muted small">—</span>';
  }
  if (devActiveRunId) devRunControls();
}

// 个人数据链视图（P0）：列表筛选 + 校验状态 + 空状态；锚定导出
// 只显链头 hash/seq 范围。事件原文不回渲染层，只显摘要字段。
async function devLoadDataChain() {
  const box = $('devChainList');
  const status = $('devChainStatus');
  if (!box || !window.chimera.dev.dataChainList) return;
  const actor = ($('devChainActor') && $('devChainActor').value.trim()) || null;
  const op = ($('devChainOp') && $('devChainOp').value.trim()) || null;
  try {
    const r = await window.chimera.dev.dataChainList({ actor, op, limit: 100 });
    const v = r.verify || {};
    if (status) {
      status.textContent = v.ok
        ? uiFmt('dev.chainOk', v.count, String(v.headHash || '').slice(0, 12))
        : uiFmt('dev.chainBroken', (v.errors && v.errors[0] && v.errors[0].message) || '');
    }
    const events = r.events || [];
    box.innerHTML = events.length ? events.map((ev) =>
      '<div>#' + esc(ev.seq) + ' ' + esc(ev.ts || '') + ' <b>' + esc(ev.op || '') + '</b> '
      + esc((ev.actor && ev.actor.name) || '') + ' ' + esc(ev.target || '') + ' '
      + esc((ev.result && ev.result.status) || '')
      + ' <span class="muted">hash ' + esc(String(ev.hash || '').slice(0, 12)) + '</span></div>').join('')
      : '<span class="muted small">' + esc(ui('dev.chainEmpty')) + '</span>';
  } catch (err) { box.textContent = devErr(err); }
}

// 永汐个人服务只读三面（2026-12-25 批准只读先行）：日程/文件/设备
// 三卡，空状态与错误人话；旧主进程缺桥（热更新 renderer 先行）
// 降级明示不崩。写操作无桥无按钮，L1 另批。
function psBridge() {
  return (window.chimera && window.chimera.dev && window.chimera.dev.personalSchedule)
    ? window.chimera.dev : null;
}
function psMetaLine(parts) {
  const clean = parts.filter(Boolean);
  return clean.length ? '<div class="muted small">' + esc(clean.join(' · ')) + '</div>' : '';
}
async function loadPersonalServices() {
  const schedBox = $('psSchedule');
  const filesBox = $('psFiles');
  const devBox = $('psDevices');
  if (!schedBox || !filesBox || !devBox) return;
  const refresh = $('psRefresh');
  if (refresh && !refresh.dataset.bound) {
    refresh.dataset.bound = '1';
    refresh.addEventListener('click', () => loadPersonalServices());
  }
  const searchBtn = $('psFileSearch');
  if (searchBtn && !searchBtn.dataset.bound) {
    searchBtn.dataset.bound = '1';
    searchBtn.addEventListener('click', () => psSearchFiles());
    const input = $('psFileQuery');
    if (input) input.addEventListener('keydown', (e) => { if (e.key === 'Enter') psSearchFiles(); });
  }
  const bridge = psBridge();
  if (!bridge) {
    const msg = '<span class="muted small">' + esc(ui('ps.noBridge')) + '</span>';
    schedBox.innerHTML = msg; filesBox.innerHTML = msg; devBox.innerHTML = msg;
    return;
  }
  // 三卡独立加载，一卡失败不拖垮另两卡。
  try {
    const r = await bridge.personalSchedule(100);
    if (!r || r.available === false) {
      schedBox.innerHTML = '<span class="muted small">' + esc((r && r.note) || ui('ps.noBridge')) + '</span>';
    } else if (!r.events || !r.events.length) {
      schedBox.innerHTML = '<span class="muted small">' + esc(r.note || ui('ps.emptySchedule')) + '</span>'
        + psMetaLine([r.malformed ? uiFmt('ps.malformed', r.malformed) : '']);
    } else {
      schedBox.innerHTML = r.events.map((ev) =>
        '<div>' + esc(ev.start || '') + (ev.end ? ' → ' + esc(ev.end) : '')
        + (ev.allDay ? ' <span class="muted">' + esc(ui('ps.allDay')) + '</span>' : '')
        + ' <b>' + esc(ev.summary || '') + '</b>'
        + (ev.location ? ' <span class="muted">' + esc(ev.location) + '</span>' : '')
        + '</div>').join('')
        + psMetaLine([
          uiFmt('ps.total', r.total),
          r.malformed ? uiFmt('ps.malformed', r.malformed) : '',
          r.truncated ? ui('ps.truncated') : '',
        ]);
    }
  } catch (err) { schedBox.textContent = ui('ps.loadFail') + ' ' + devErr(err); }
  try {
    const r = await bridge.personalFiles(null, '.', 200);
    if (!r || r.available === false) {
      filesBox.innerHTML = '<span class="muted small">' + esc((r && r.note) || ui('ps.noBridge')) + '</span>';
    } else {
      const roots = (r.roots || []).map((x) => x.id + (x.exists ? '' : ' (' + ui('ps.missing') + ')')).join('、');
      filesBox.innerHTML = psMetaLine([uiFmt('ps.roots', roots), uiFmt('ps.total', r.total),
        r.truncated ? ui('ps.truncated') : '',
        (r.hiddenSecrets || r.rejectedSymlinks)
          ? uiFmt('ps.hidden', r.hiddenSecrets || 0, r.rejectedSymlinks || 0) : ''])
        + ((r.entries || []).length ? r.entries.map((e) =>
          '<div>' + (e.dir ? '▸ ' : '') + esc(e.rel || e.name)
          + (e.size != null ? ' <span class="muted">' + esc(e.size) + ' B</span>' : '')
          + '</div>').join('')
          : '<span class="muted small">' + esc(ui('ps.emptyFiles')) + '</span>');
    }
  } catch (err) { filesBox.textContent = ui('ps.loadFail') + ' ' + devErr(err); }
  try {
    const r = await bridge.personalDevices();
    if (!r || r.available === false) {
      devBox.innerHTML = '<span class="muted small">' + esc((r && r.note) || ui('ps.noBridge')) + '</span>';
    } else {
      const n = r.node;
      devBox.innerHTML = '<div>' + esc(ui('ps.platform')) + ' ' + esc(r.platform || '')
        + (r.arch ? ' / ' + esc(r.arch) : '')
        + ' · ' + esc(ui('ps.version')) + ' ' + esc(r.appVersion || '—') + '</div>'
        + (n ? '<div>' + esc(ui('ps.nodeState')) + ' ' + esc(n.state || '—')
          + ' · seq ' + esc(n.seq == null ? '—' : n.seq)
          + ' · ' + esc(ui('ps.failures')) + ' ' + esc(n.failures == null ? '—' : n.failures)
          + ' · ' + esc(ui('ps.blocked')) + ' ' + esc(n.blocked ? ui('ps.yes') : ui('ps.no'))
          + ' · ' + esc(ui('ps.lastSync')) + ' ' + esc(n.lastSyncAt || '—') + '</div>'
          : '<div class="muted small">' + esc(r.note || ui('ps.noNode')) + '</div>');
    }
  } catch (err) { devBox.textContent = ui('ps.loadFail') + ' ' + devErr(err); }
}
async function psSearchFiles() {
  const box = $('psFiles');
  const msg = $('psFileMsg');
  const input = $('psFileQuery');
  const bridge = psBridge();
  if (!box || !input) return;
  if (!bridge) { box.innerHTML = '<span class="muted small">' + esc(ui('ps.noBridge')) + '</span>'; return; }
  const query = input.value.trim();
  if (!query) { loadPersonalServices(); return; }
  try {
    const r = await bridge.personalFilesSearch(query, 100);
    if (msg) msg.textContent = uiFmt('ps.total', r.total)
      + (r.truncated ? ' · ' + ui('ps.truncated') : '');
    box.innerHTML = psMetaLine([
      uiFmt('ps.scanned', r.scanned),
      (r.hiddenSecrets || r.rejectedSymlinks)
        ? uiFmt('ps.hidden', r.hiddenSecrets || 0, r.rejectedSymlinks || 0) : '',
    ]) + ((r.hits || []).length ? r.hits.map((h) =>
      '<div>' + (h.dir ? '▸ ' : '') + esc(h.root) + '/' + esc(h.rel)
      + (h.size != null ? ' <span class="muted">' + esc(h.size) + ' B</span>' : '')
      + '</div>').join('')
      : '<span class="muted small">' + esc(ui('ps.noHits')) + '</span>');
  } catch (err) { box.textContent = ui('ps.loadFail') + ' ' + devErr(err); }
}

// AI 改动待确认队列（2026-12-25）：逐文件 diff（增删着色）、
// 勾选部分确认、拒绝、回滚。确认弹窗在主进程含路径+diff 摘要；
// 落盘后刷新文件树/Git，打开中的文件重读，提示跑测试（命令仍
// 单独确认）。空状态给引导，错误人话。
async function devLoadAiChanges() {
  const box = $('devAiChanges');
  if (!box) return;
  try {
    const r = await window.chimera.dev.aiChanges();
    const list = (r && r.changes) || [];
    if (!list.length) {
      box.innerHTML = '<span class="muted small">' + esc(ui('dev.aiChangesEmpty')) + '</span>';
      return;
    }
    box.innerHTML = list.map((c) => {
      const files = (c.files || []).map((f) => {
        const checkable = f.state === 'pending';
        return '<div class="dev-ai-file">'
          + (checkable
            ? '<label><input type="checkbox" data-ai-change-file="' + esc(c.id)
              + '" value="' + esc(f.rel) + '" checked> <code>' + esc(f.rel) + '</code></label>'
            : '<code>' + esc(f.rel) + '</code>')
          + ' <span class="muted small">' + esc(ui('dev.aiFileState.' + f.state))
          + (f.added != null ? ' +' + f.added + ' -' + f.removed : '') + '</span>'
          + (f.conflict ? '<div class="muted small">' + esc(ui('dev.aiConflict')) + '</div>' : '')
          + (f.diff ? '<div class="wf-diff">' + propDiffHtml(f.diff) + '</div>' : '')
          + '</div>';
      }).join('');
      const hasPending = (c.files || []).some((f) => f.state === 'pending');
      const hasApplied = (c.files || []).some((f) => f.state === 'applied');
      return '<div class="prop-card"><div><b>' + esc(ui('dev.aiStatus.' + c.status)) + '</b> '
        + '<span class="muted small">' + esc(ui('dev.aiFrom')) + ' ' + esc(c.from)
        + ' · ' + esc(c.submittedAt ? fmtTime(c.submittedAt) : '')
        + (c.dispatchId ? ' · ' + esc(ui('dev.aiDispatchId')) + ' ' + esc(c.dispatchId) : '')
        + '</span></div>'
        + (c.note ? '<div class="muted small">' + esc(c.note) + '</div>' : '')
        + (!c.rootMatches ? '<div class="muted small">' + esc(ui('dev.aiRootMismatch'))
          + ' <code>' + esc(c.root) + '</code></div>' : '')
        + files
        + (hasPending
          ? '<button type="button" class="btn primary" data-ai-change="apply" data-change-id="'
            + esc(c.id) + '">' + esc(ui('dev.aiApply')) + '</button> '
            + '<button type="button" class="btn" data-ai-change="reject" data-change-id="'
            + esc(c.id) + '">' + esc(ui('dev.aiReject')) + '</button> '
          : '')
        + (hasApplied
          ? '<button type="button" class="btn" data-ai-change="rollback" data-change-id="'
            + esc(c.id) + '">' + esc(ui('dev.aiRollback')) + '</button> '
          : '')
        + '<span class="muted small" id="devAiChangeMsg-' + esc(c.id) + '"></span></div>';
    }).join('');
  } catch (err) {
    box.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>'
      + ' <button type="button" class="btn ghost" data-ai-retry="1">' + esc(ui('dev.retry')) + '</button>';
  }
}

// AI 操作待确认队列（P1 操作面）：逐包来源 AI/工作单/reason，
// 详情（diff/命令全文）必须展开看过才可勾选批量确认或逐包确认
// （未展开勾选框与确认钮禁用，主进程再验 expandedIds）；风险行
// 标红（删行/配置/脚本/冲突）；取消不执行。工作单视图与令牌
// 管理同区：AI 提议工作单人类批准才 active，P1 每步逐次确认；
// 令牌每 AI 独立，密钥只在签发时显示一次。
function devOpDetailHtml(o) {
  const d = o.detail || {};
  if (o.op === 'edit.apply' && Array.isArray(d.files)) {
    return d.files.map((f) => '<div class="dev-ai-file"><code>' + esc(f.rel) + '</code>'
      + ' <span class="muted small">' + esc(ui('dev.aiFileState.' + (f.state || 'pending')))
      + (f.added != null ? ' +' + f.added + ' -' + f.removed : '') + '</span>'
      + (f.conflict ? '<div class="dev-op-risk">' + esc(ui('dev.aiConflict')) + '</div>' : '')
      + (f.diff ? '<div class="wf-diff">' + propDiffHtml(f.diff) + '</div>' : '')
      + '</div>').join('');
  }
  if (d.command) {
    return '<div class="muted small">' + esc(ui('dev.opsCommand')) + '</div>'
      + '<pre class="dev-out">' + esc(d.command) + '</pre>'
      + (d.title ? '<div class="muted small">' + esc(d.title) + '</div>' : '');
  }
  return '<pre class="dev-out">' + esc(JSON.stringify(d, null, 2)) + '</pre>';
}

// 异地中继状态行（P2）：已登记 AI / 待回执 / 上次锚定，
// 只读呈现；拉取与锚定由主进程 60 秒定时器跑，确认仍逐包。
async function devLoadAiRelayStatus() {
  const box = $('devAiRelayStatus');
  if (!box || !window.chimera.dev.aiRelayStatus) return;
  try {
    const st = await window.chimera.dev.aiRelayStatus();
    if (!st || st.enabled === false) {
      box.textContent = ui('dev.relayDisabled');
      return;
    }
    const registered = (st.registeredAi || []).length
      ? st.registeredAi.join('、') : ui('dev.relayNone');
    const lastAnchor = st.lastAnchorAt
      ? fmtTime(st.lastAnchorAt) + ' · #' + st.lastAnchorSeq
      : ui('dev.relayNever');
    box.textContent = uiFmt('dev.relayLine', registered, st.pendingRelay || 0, lastAnchor)
      + (st.offlinePending ? ' · ' + ui('dev.relayOffline') : '');
  } catch (err) {
    box.textContent = ui('dev.aiLoadFail') + devErr(err);
  }
}

async function devLoadAiOps() {
  const box = $('devAiOps');
  if (!box || !window.chimera.dev.aiOps) return;
  try {
    const r = await window.chimera.dev.aiOps();
    const list = (r && r.ops) || [];
    if (!list.length) {
      box.innerHTML = '<span class="muted small">' + esc(ui('dev.opsEmpty')) + '</span>';
      return;
    }
    box.innerHTML = list.map((o) => {
      const pending = o.status === 'pending';
      const risk = (o.riskFlags || []).map((f) =>
        '<span class="dev-op-risk">' + esc(ui('dev.opsRisk.' + f)) + '</span>').join(' ');
      const receipt = o.receipt
        ? '<div class="muted small">' + esc(ui('dev.opsReceipt')) + ' ' + esc(o.receipt.receiptId)
          + (o.receipt.chainSeq != null ? ' · #' + esc(o.receipt.chainSeq) : '')
          + (o.receipt.result && o.receipt.result.message
            ? ' · ' + esc(o.receipt.result.message) : '') + '</div>'
        : '';
      return '<div class="prop-card"><div>'
        + (pending
          ? '<label><input type="checkbox" data-ai-op-check="' + esc(o.id) + '" disabled> </label>'
          : '')
        + '<b>' + esc(o.op) + '</b> '
        + '<span class="muted small">' + esc(ui('dev.opsStatus.' + o.status))
        + ' · ' + esc(ui('dev.aiFrom')) + ' ' + esc(o.ai)
        + (o.workOrderId ? ' · ' + esc(ui('dev.opsWorkOrder')) + ' ' + esc(o.workOrderId) : '')
        + ' · ' + esc(o.submittedAt ? fmtTime(o.submittedAt) : '')
        + (pending && o.expiresAt ? ' · ' + esc(ui('dev.opsExpires')) + ' ' + esc(fmtTime(o.expiresAt)) : '')
        + '</span> ' + risk + '</div>'
        + '<div class="muted small">' + esc(o.reason || '') + '</div>'
        + '<details data-ai-op-details="' + esc(o.id) + '"><summary>'
        + esc(ui('dev.opsExpand')) + '</summary>' + devOpDetailHtml(o) + '</details>'
        + receipt
        + (pending
          ? '<button type="button" class="btn primary" data-ai-op-confirm="' + esc(o.id)
            + '" disabled>' + esc(ui('dev.opsConfirm')) + '</button> '
            + '<button type="button" class="btn" data-ai-op-cancel="' + esc(o.id) + '">'
            + esc(ui('dev.opsCancel')) + '</button> '
          : '')
        + '<span class="muted small" id="devAiOpMsg-' + esc(o.id) + '"></span></div>';
    }).join('');
  } catch (err) {
    box.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>'
      + ' <button type="button" class="btn ghost" data-ai-retry="1">' + esc(ui('dev.retry')) + '</button>';
  }
}

// 展开才可勾：details 打开后启用该包勾选框与确认钮（toggle 不冒泡，捕获监听）。
// typeof 守卫：et-orders 侧测抽取本段在无 DOM 的 vm 里跑（真机 document 必在）。
if (typeof document !== 'undefined') document.addEventListener('toggle', (e) => {
  const det = e.target && e.target.closest ? e.target.closest('[data-ai-op-details]') : null;
  if (!det || !det.open) return;
  const id = det.dataset.aiOpDetails;
  const check = document.querySelector('[data-ai-op-check="' + id + '"]');
  if (check) check.disabled = false;
  const btn = document.querySelector('[data-ai-op-confirm="' + id + '"]');
  if (btn) btn.disabled = false;
}, true);

async function devLoadWorkOrders() {
  const box = $('devWorkOrders');
  if (!box || !window.chimera.dev.aiWorkOrders) return;
  try {
    const list = await window.chimera.dev.aiWorkOrders();
    if (!list.length) {
      box.innerHTML = '<span class="muted small">' + esc(ui('dev.woEmpty')) + '</span>';
      return;
    }
    const actions = {
      draft: ['approve', 'revoke'], active: ['pause', 'done', 'revoke'],
      paused: ['resume', 'done', 'revoke'], review: ['confirmAudit', 'revoke'],
    };
    box.innerHTML = list.map((wo) => '<div class="prop-card"><div><b>'
      + esc(ui('dev.woStatus.' + wo.status)) + '</b> '
      + '<span class="muted small">' + esc(wo.id) + ' · ' + esc(wo.ai)
      + ' · ' + esc(ui('dev.woSteps')) + ' ' + esc(wo.stepsUsed) + '/' + esc(wo.stepBudget)
      + ' · ' + esc(ui('dev.opsExpires')) + ' ' + esc(fmtTime(wo.expiresAt))
      + ' · ' + esc(ui('dev.woCreatedBy.' + wo.createdBy)) + '</span></div>'
      + '<div class="muted small">' + esc(wo.goal) + '</div>'
      + '<div class="muted small">' + esc(wo.level || 'L1')
        + (wo.pausedReason ? ' · ' + esc(wo.pausedReason) : '')
        + (wo.auditSummary ? ' · ' + esc(ui('dev.woAudit')) + ' '
          + esc((wo.auditSummary.files || []).length) + '/' + esc((wo.auditSummary.commands || []).length) : '')
        + '</div>'
      + (wo.scope && wo.scope.paths && wo.scope.paths.length
        ? '<div class="muted small">' + esc(ui('dev.woScope')) + ' '
          + esc(wo.scope.paths.join('、')) + '</div>' : '')
      + (wo.level === 'L2' && wo.snapshot && ['active','paused','review'].includes(wo.status)
        ? '<button type="button" class="btn" data-wo-rollback="' + esc(wo.id) + '">'
          + esc(ui('dev.woRollback')) + '</button> ' : '')
      + (actions[wo.status] || []).map((a) =>
        '<button type="button" class="btn' + (a === 'approve' ? ' primary' : '')
        + '" data-wo-action="' + a + '" data-wo-id="' + esc(wo.id) + '">'
        + esc(ui('dev.woAction.' + a)) + '</button> ').join('')
      + '<span class="muted small" id="devWoMsg-' + esc(wo.id) + '"></span></div>').join('');
  } catch (err) {
    box.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>';
  }
}

async function devLoadAiTokens() {
  const box = $('devAiTokens');
  if (!box || !window.chimera.dev.aiTokens) return;
  try {
    const list = await window.chimera.dev.aiTokens();
    if (!list.length) {
      box.innerHTML = '<span class="muted small">' + esc(ui('dev.tokenEmpty')) + '</span>';
      return;
    }
    box.innerHTML = list.map((t) => '<div class="muted small"><b>' + esc(t.ai) + '</b> '
      + esc(ui('dev.tokenFingerprint')) + ' <code>' + esc(t.fingerprint) + '</code> · '
      + esc((t.scopes || []).join('/')) + ' · ' + esc(ui('dev.opsExpires')) + ' '
      + esc(fmtTime(t.expiresAt))
      + (t.revokedAt ? ' · ' + esc(ui('dev.tokenRevoked'))
        : t.expired ? ' · ' + esc(ui('dev.opsStatus.expired'))
          : ' <button type="button" class="btn ghost" data-token-revoke="'
            + esc(t.fingerprint) + '">' + esc(ui('dev.tokenRevoke')) + '</button>')
      + '</div>').join('');
  } catch (err) {
    box.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>';
  }
}

async function devLoadAi() {
  devLoadAiChanges();
  devLoadAiRelayStatus();
  devLoadAiOps();
  devLoadWorkOrders();
  devLoadAiTokens();
  const groupSel = $('devAiGroup');
  if (groupSel) {
    const cur = groupSel.value;
    groupSel.innerHTML = (state.groups || []).map((g) =>
      '<option value="' + esc(g.id) + '">' + esc(g.name || g.id) + '</option>').join('');
    if (cur) groupSel.value = cur;
  }
  const gid = groupSel && groupSel.value;
  const dspBox = $('devAiDispatches');
  const propBox = $('devAiProposals');
  const rcBox = $('devAiReceipts');
  if (dspBox) {
    if (!gid) dspBox.innerHTML = '<span class="muted small">' + esc(ui('dev.aiNoGroup')) + '</span>';
    else {
      try {
        const d = await window.chimera.api.groupDispatches(gid);
        const list = (d && d.dispatches) || [];
        const cols = wfDispatchColumns(list);
        const colHtml = (key, arr) => '<div><b>' + esc(ui(key)) + ' (' + arr.length + ')</b>'
          + (arr.map((x) => '<div class="muted small">' + esc(x.instruction || '')
              + ' · ' + esc(wfAccountName(x.fromId)) + ' → ' + esc(wfAccountName(x.toId))
              + ' · ' + esc(x.status || '') + '</div>').join('')
            || '<div class="muted small">' + esc(ui('dev.aiEmpty')) + '</div>') + '</div>';
        dspBox.innerHTML = colHtml('wf.colPending', cols.pending)
          + colHtml('wf.colAcked', cols.acked) + colHtml('wf.colDone', cols.done);
      } catch (err) {
        dspBox.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>'
          + ' <button type="button" class="btn ghost" data-ai-retry="1">' + esc(ui('dev.retry')) + '</button>';
      }
    }
  }
  if (propBox) {
    try {
      const d = await window.chimera.api.proposals();
      const list = (d && d.proposals) || [];
      propBox.innerHTML = list.length
        ? list.map((pr) => {
            const high = pr.action === 'rewrite' || pr.action === 'delete';
            return '<div class="prop-card"><div><b>' + esc(pr.action || '') + '</b> '
              + '<span class="muted small">' + esc(pr.proposerName || pr.proposerId || '?')
              + ' · ' + esc((pr.target && pr.target.ref) || '') + '</span></div>'
              + (pr.rationale ? '<div class="muted small">' + esc(pr.rationale) + '</div>' : '')
              + '<div class="wf-diff">' + propDiffHtml(pr.diff) + '</div>'
              + (high ? '<input id="devPropConfirm-' + esc(pr.id) + '" placeholder="' + esc(ui('prop.confirmTextPh')) + '" autocomplete="off"> ' : '')
              + '<button type="button" class="btn primary" data-dev-prop="confirm" data-prop-id="' + esc(pr.id) + '">' + esc(ui('prop.confirm')) + '</button> '
              + '<button type="button" class="btn" data-dev-prop="reject" data-prop-id="' + esc(pr.id) + '">' + esc(ui('prop.reject')) + '</button>'
              + ' <span class="muted small" id="devPropMsg-' + esc(pr.id) + '"></span></div>';
          }).join('')
        : '<span class="muted small">' + esc(ui('dev.aiEmpty')) + '</span>';
    } catch (err) {
      propBox.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>'
        + ' <button type="button" class="btn ghost" data-ai-retry="1">' + esc(ui('dev.retry')) + '</button>';
    }
  }
  if (rcBox) {
    try {
      const receipts = await window.chimera.api.approvalReceipts();
      const rc = window.ChimeraEterna.summarizeReceipts(receipts);
      if (rc.state === 'wired') {
        rcBox.innerHTML = '<p>' + esc(uiFmt('et.receiptLine', rc.total, rc.pendingAck, rc.acked)) + '</p>'
          + '<ul class="et-receipts">' + rc.recent.map((r) => '<li class="muted small">'
            + esc(uiFmt('et.receiptItem', r.seq == null ? '—' : r.seq, r.decision || '—',
              r.tool || '—', r.recipientName || '—', r.createdTs ? fmtTime(r.createdTs) : '—'))
            + '</li>').join('') + '</ul>';
      } else if (rc.state === 'wired-empty') {
        rcBox.innerHTML = '<span class="muted small">' + esc(ui('et.receiptEmpty')) + '</span>';
      } else {
        rcBox.innerHTML = '<span class="muted small">' + esc(ui('et.receiptUnwired')) + '</span>';
      }
    } catch (err) {
      rcBox.innerHTML = '<span class="muted small">' + esc(ui('dev.aiLoadFail') + devErr(err)) + '</span>'
        + ' <button type="button" class="btn ghost" data-ai-retry="1">' + esc(ui('dev.retry')) + '</button>';
    }
  }
  devLog();
}

// 命令面板 / 快速打开共用弹窗。
let devPaletteMode = 'commands';
let devPaletteItems = [];
let devPaletteIdx = 0;
let devFileIndexCache = null;
function devCommands() {
  return [
    { id: 'desk', title: ui('dev.desk'), hint: '', keywords: 'workbench 项目概览' },
    { id: 'files', title: ui('dev.cmdFiles'), hint: 'Alt+1', keywords: 'files 文件' },
    { id: 'order', title: ui('dev.cmdOrder'), hint: 'Alt+2', keywords: 'order 工单' },
    { id: 'git', title: ui('dev.cmdGit'), hint: 'Alt+3', keywords: 'git branch log' },
    { id: 'terminal', title: ui('dev.cmdTerminal'), hint: 'Ctrl+`', keywords: 'terminal pty 终端' },
    { id: 'tasks', title: ui('dev.cmdTasks'), hint: 'Alt+5', keywords: 'tasks test build 任务 测试' },
    { id: 'ai', title: ui('dev.cmdAi'), hint: 'Alt+6', keywords: 'ai dispatch proposal 派单 提案' },
    { id: 'log', title: ui('dev.cmdLog'), hint: 'Alt+7', keywords: 'log 记录' },
    { id: 'save', title: ui('dev.cmdSave'), hint: 'Ctrl+S', keywords: 'save 保存' },
    { id: 'quick', title: ui('dev.cmdQuickOpen'), hint: 'Ctrl+P', keywords: 'open file 打开' },
    { id: 'nodes', title: ui('dev.cmdNodes'), hint: '', keywords: 'drift node 节点' },
    { id: 'approval', title: ui('dev.cmdApproval'), hint: '', keywords: 'approval receipt 审批 收据' },
    { id: 'shortcuts', title: ui('dev.cmdShortcuts'), hint: '?', keywords: 'shortcut keys 快捷键' },
    { id: 'refresh', title: ui('dev.cmdRefresh'), hint: '', keywords: 'refresh 刷新' },
  ];
}
async function devRunPaletteCommand(id) {
  closeDevPalette();
  if (['desk', 'files', 'order', 'git', 'terminal', 'tasks', 'ai', 'log'].includes(id)) {
    showEtSection('et-sec-dev');
    devNavigate(id);
  } else if (id === 'save') devSave();
  else if (id === 'quick') openDevPalette('files');
  else if (id === 'nodes') showEtSection('et-sec-nodes');
  else if (id === 'approval') showEtSection('et-sec-approval');
  else if (id === 'shortcuts') openDevShortcuts();
  else if (id === 'refresh') refreshDevPane();
}
function renderDevPalette() {
  const list = $('devPaletteList');
  const E = etDev();
  const q = $('devPaletteInput').value;
  if (devPaletteMode === 'files') {
    const files = devFileIndexCache || [];
    devPaletteItems = (E ? E.fuzzyFilter(q, files, 50) : files.slice(0, 50))
      .map((f) => ({ id: f, title: f, hint: '' }));
  } else {
    devPaletteItems = E ? E.filterCommands(q, devCommands(), 30) : devCommands();
  }
  devPaletteIdx = Math.min(devPaletteIdx, Math.max(0, devPaletteItems.length - 1));
  list.innerHTML = devPaletteItems.map((item, i) =>
    '<button type="button" role="option" data-palette-idx="' + i + '" class="'
    + (i === devPaletteIdx ? 'active' : '') + '"><span>' + esc(item.title) + '</span>'
    + (item.hint ? '<span class="hint">' + esc(item.hint) + '</span>' : '') + '</button>').join('')
    || '<div class="muted small" style="padding:8px">' + esc(ui('dev.noHits')) + '</div>';
}
async function openDevPalette(mode) {
  devPaletteMode = mode || 'commands';
  devPaletteIdx = 0;
  $('devPaletteTitle').textContent = devPaletteMode === 'files' ? ui('dev.quickOpen') : ui('dev.palette');
  const input = $('devPaletteInput');
  input.placeholder = devPaletteMode === 'files' ? ui('dev.quickOpenPh') : ui('dev.palettePh');
  input.value = '';
  $('devPaletteModal').classList.remove('hidden');
  if (devPaletteMode === 'files' && devProject) {
    try {
      const r = await window.chimera.dev.fileIndex();
      devFileIndexCache = r.files || [];
    } catch (err) {
      devFileIndexCache = [];
      $('devPaletteList').innerHTML = '<div class="muted small" style="padding:8px">' + esc(devErr(err)) + '</div>';
    }
  }
  renderDevPalette();
  input.focus();
}
function closeDevPalette() { $('devPaletteModal').classList.add('hidden'); }
function openDevShortcuts() {
  const E = etDev();
  const rows = (E ? E.SHORTCUTS : []).map((sc) =>
    '<tr><td>' + esc(sc.keys) + '</td><td>' + esc(ui(sc.labelKey)) + '</td></tr>').join('');
  $('devShortcutsList').innerHTML = '<table>' + rows + '</table>';
  $('devShortcutsModal').classList.remove('hidden');
}

// 文件内查找
function devFindRun(step) {
  const E = etDev();
  const q = $('devFindInput').value;
  devFindHits = E ? E.findAll($('devEditor').value, q, false) : [];
  if (!devFindHits.length) {
    devFindIdx = -1;
    $('devFindCount').textContent = q ? ui('dev.findNone') : '';
    return;
  }
  devFindIdx = ((devFindIdx + (step || 1)) % devFindHits.length + devFindHits.length) % devFindHits.length;
  const hit = devFindHits[devFindIdx];
  $('devFindCount').textContent = uiFmt('dev.findCount', devFindIdx + 1, devFindHits.length);
  const editor = $('devEditor');
  editor.focus();
  editor.setSelectionRange(hit.index, hit.index + q.length);
  editor.scrollTop = Math.max(0, (hit.line - 4) * 13 * 1.45);
  devSyncEditorChrome();
}

// 本机漂流节点卡（状态/seq/failures/blocked/重连）
function renderLocalNodeCard(local) {
  const box = $('etLocalNode');
  if (!box) return;
  if (!local) {
    box.innerHTML = '<div class="dev-local-node"><b>' + esc(ui('dev.nodeLocal')) + '</b>'
      + '<div class="muted small">' + esc(ui('et.loadFail')) + '</div>'
      + '<button type="button" class="btn ghost" id="etNodeRetry">' + esc(ui('dev.retry')) + '</button></div>';
    return;
  }
  const up = local.upload || {};
  const cell = (label, value) => '<span><span class="muted">' + esc(label) + '</span> <b>' + esc(value) + '</b></span>';
  box.innerHTML = '<div class="dev-local-node"><b>' + esc(ui('dev.nodeLocal')) + '</b>'
    + '<div class="grid">'
    + cell(ui('dev.nodeState'), local.state || '—')
    + cell(ui('dev.nodeSeq'), up.lastUploadedSeq == null ? '—' : up.lastUploadedSeq)
    + cell(ui('dev.nodeFailures'), up.failures == null ? '—' : up.failures)
    + cell(ui('dev.nodePending'), up.pending == null ? '—' : up.pending)
    + cell(ui('dev.nodeBlocked'), up.blocked ? (local.blockedReason || 'blocked') : '—')
    + cell(ui('dev.nodeLastSync'), local.lastSyncAt ? fmtTime(local.lastSyncAt) : '—')
    + '</div>'
    + '<button type="button" class="btn ghost" id="etNodeReconnect">' + esc(ui('dev.nodeReconnect')) + '</button> '
    + (local.state === 'off'
      ? '<button type="button" class="btn ghost" id="etNodeEnable">' + esc(ui('dev.nodeEnable')) + '</button> ' : '')
    + '<span class="muted small" id="etNodeMsg"></span></div>';
}
function devNavigate(name) {
  showDevTab(name);
  if ((name === 'desk' || name === 'git') && devProject) devGit();
  if (name === 'desk' || name === 'order' || name === 'log') devLog();
  $('pane-dev').querySelector('.posts-wrap').scrollTop = 0;
}
(function wireDevTools() {
  const pane = $('pane-dev'); if (!pane) return;
  $('devOrderId').addEventListener('input', devClearReceipt);
  $('devTestFilter').addEventListener('input', devRenderTestPicker);
  $('devOrderFields').addEventListener('input', e => {
    devOrderPlan();
    if (e.target.id === 'devTests') devRenderTestPicker();
  });
  $('devWorkspace').addEventListener('change', e => editDevWorkspace({ type: 'workspace', id: e.target.value }));
  $('devSavedProject').addEventListener('change', e => editDevWorkspace(
    e.target.value ? { type: 'project', root: e.target.value } : { type: 'clear' }));
  $('devCreateWorkspace').addEventListener('click', () => editDevWorkspace({ type: 'create', name: $('devWorkspaceName').value }));
  $('devRemoveWorkspace').addEventListener('click', () => editDevWorkspace({ type: 'removeWorkspace' }));
  $('devRemoveProject').addEventListener('click', () => editDevWorkspace({ type: 'removeProject' }));
  $('devConfigureGit').addEventListener('click', () => configureWindowsGit(true));
  $('devUndoGit').addEventListener('click', () => configureWindowsGit(false));
  pane.addEventListener('click', async (e) => {
    const button = e.target.closest('button');
    const id = button?.id || e.target.id;
    // Git 配置期间锁定项目切换，但保留取消下载的入口。
    if (id === 'devRunCancelBtn' || id === 'devGitCancel' || id === 'devTaskCancel') {
      if (devActiveRunId) await window.chimera.dev.runCancel(devActiveRunId).catch(() => {});
      return;
    }
    if (id === 'devProbeToggle' || id === 'devSwitchProject') {
      const open = button.getAttribute('aria-expanded') !== 'true';
      if (id === 'devSwitchProject') {
        devBindingOpen(open);
        if (open) $('devRootInput').select();
      } else {
        $('devProbeDetails').classList.toggle('hidden', !open);
        button.setAttribute('aria-expanded', String(open));
      }
      return;
    }
    if (devSwitching) return;
    const action = button?.dataset;
    if (action?.deskGo) {
      devNavigate(action.deskGo);
      if (id === 'deskRunState') $('devTaskOut').scrollIntoView({ block: 'nearest' });
      if (id === 'deskProgress') $('devOrderMsg').scrollIntoView({ block: 'nearest' });
      return;
    }
    if (id === 'deskOpen' || action?.deskOpen != null) { openDevPalette('files'); return; }
    if (id === 'deskDismiss') { deskClosePreview(); return; }
    if (action?.deskDiff || action?.deskCommit) { deskPreview(action.deskDiff, action.deskCommit); return; }
    if (action?.deskFile) { devNavigate('files'); devOpen(action.deskFile); return; }
    if (id === 'deskCheck' || id === 'deskCompose') {
      devNavigate('order');
      if (deskNeedsSetup) { $('devOrderSetup').click(); return; }
      if (id === 'deskCheck') { $('devChanged').checked = true; devOrderPlan(); }
      $('devGoal').focus();
      return;
    }
    const test = e.target.closest('[data-dev-test]');
    if (test) { devChooseTests([test.dataset.devTest], true); return; }
    const order = e.target.closest('[data-dev-order],[data-desk-order]');
    if (order && !devOrderBusy) {
      devClearReceipt();
      if (action.deskOrder) showDevTab('order');
      $('devOrderId').value = action.deskOrder || order.dataset.devOrder;
      if (action.deskOrder && !devHasCli) { $('devOrderMsg').textContent = ui('dev.cliMissing'); return; }
      if (action.deskOrder) $('devOrderMsg').scrollIntoView({ block: 'center' });
      await runDevOrder('explain');
      return;
    }
    const nav = e.target.closest('[data-et-nav]');
    if (nav) { showEtSection(nav.dataset.etNav); return; }
    const tab = e.target.closest('[data-dev-tab]');
    if (tab) {
      devNavigate(tab.dataset.devTab);
      return;
    }
    const binding = /^(dev|et)Root(Set|Pick)$/.exec(id);
    if (binding) { await bindDevRoot(binding[1], binding[2] === 'Pick'); return; }
    // 2026-12-25 完善按钮组
    if (id === 'devPaletteBtn') { openDevPalette('commands'); return; }
    if (id === 'devShortcutsBtn') { openDevShortcuts(); return; }
    if (id === 'devQuickOpenBtn') { openDevPalette('files'); return; }
    if (id === 'devFindPrev') { devFindRun(-1); return; }
    if (id === 'devFindNext') { devFindRun(1); return; }
    if (id === 'devFindClose') { $('devFindBar').classList.add('hidden'); return; }
    if (id === 'devTreeRetry') { devList(devTreeRel); return; }
    if (id === 'devGitRetry' || id === 'devGitBtn') { devGit(); devLog(); return; }
    if (id === 'devSearchRetry') { $('devSearchBtn').click(); return; }
    if (id === 'devTasksRetry' || id === 'devTasksRefresh') { devLoadTasks(); return; }
    if (id === 'devAiRefresh') { devLoadAi(); return; }
    if (id === 'etNodeRetry') { refreshDevPane(); return; }
    if (id === 'etNodeReconnect' || id === 'etNodeEnable') {
      const msg = $('etNodeMsg');
      if (msg) msg.textContent = ui('dev.nodeSyncing');
      try {
        if (id === 'etNodeEnable') await window.chimera.node.setEnabled(true);
        const st = await window.chimera.node.syncNow();
        renderLocalNodeCard(st);
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    const retryOpen = e.target.closest('[data-dev-retry-open]');
    if (retryOpen) { devOpen(retryOpen.dataset.devRetryOpen); return; }
    const retryRun = e.target.closest('[data-dev-retry-run]');
    if (retryRun) {
      if ($('devTaskOut').contains(retryRun)) devRun(retryRun.dataset.devRetryRun, 'devTaskOut', 'devTaskLocations');
      else devRun(retryRun.dataset.devRetryRun);
      return;
    }
    const ptyTab = e.target.closest('[data-pty-tab]');
    if (ptyTab) { devPtyActive = ptyTab.dataset.ptyTab; devRenderPtyTabs(); return; }
    const taskRun = e.target.closest('[data-task-run]');
    if (taskRun) {
      if (devTab === 'desk') devNavigate('tasks');
      devRun(taskRun.dataset.taskRun, 'devTaskOut', 'devTaskLocations');
      $('devTaskOut').scrollIntoView({ block: 'nearest' });
      return;
    }
    const taskRemove = e.target.closest('[data-task-remove]');
    if (taskRemove) {
      const list = devCustomTasks();
      list.splice(Number(taskRemove.dataset.taskRemove), 1);
      devSaveCustomTasks(list);
      devLoadTasks();
      return;
    }
    if (id === 'devTaskAdd') {
      const E = etDev();
      const v = E ? E.validateCustomTask($('devTaskName').value, $('devTaskCmd').value)
        : { ok: false };
      if (!v.ok) { $('devTaskMsg').textContent = ui('dev.taskBad'); return; }
      const list = devCustomTasks();
      list.push({ name: v.name, command: v.command });
      devSaveCustomTasks(list);
      $('devTaskName').value = ''; $('devTaskCmd').value = '';
      $('devTaskMsg').textContent = '';
      devLoadTasks();
      return;
    }
    if (id === 'devStageBtn' || id === 'devUnstageBtn') {
      const msg = $('devGitMsg');
      try {
        const r = await window.chimera.dev.gitStage(devCheckedFiles(), id === 'devUnstageBtn');
        msg.textContent = r.staged ? ui('dev.stageDone')
          : r.cancelled ? ui('dev.stageCancelled') : (r.error || '');
      } catch (err) { msg.textContent = devErr(err); }
      devGit(); devLog();
      return;
    }
    const switchBtn = e.target.closest('[data-git-switch]');
    if (switchBtn) {
      const msg = $('devGitMsg');
      try {
        const r = await window.chimera.dev.gitSwitch(switchBtn.dataset.gitSwitch);
        msg.textContent = r.switched ? uiFmt('dev.switchDone', r.branch)
          : r.cancelled ? ui('dev.switchCancelled') : (r.error || '');
      } catch (err) { msg.textContent = devErr(err); }
      devGit(); devLog();
      return;
    }
    const showBtn = e.target.closest('[data-git-show]');
    if (showBtn) {
      const detail = $('devGitDetail');
      detail.classList.remove('hidden');
      detail.textContent = '…';
      try {
        const r = await window.chimera.dev.gitShow(showBtn.dataset.gitShow);
        detail.textContent = r.code ? (r.stderr || devErr(new Error(r.stderr))) : r.diff;
      } catch (err) { detail.textContent = devErr(err); }
      devLog();
      return;
    }
    const diffFile = e.target.closest('[data-git-diff-file]');
    if (diffFile) {
      e.preventDefault();
      const detail = $('devGitDetail');
      detail.classList.remove('hidden');
      try {
        const r = await window.chimera.dev.gitDiff(diffFile.dataset.gitDiffFile);
        detail.textContent = r.diff || '(no diff)';
      } catch (err) { detail.textContent = devErr(err); }
      return;
    }
    if (id === 'devBlameBtn') {
      const detail = $('devGitDetail');
      detail.classList.remove('hidden');
      if (!devEditRel) { detail.textContent = ui('dev.noFile'); return; }
      try {
        const r = await window.chimera.dev.gitBlame(devEditRel);
        detail.textContent = uiFmt('dev.blameOf', devEditRel) + '\n'
          + (r.lines || []).map((l) => l.line + ' ' + l.hash + ' '
              + (l.author || '?') + ' ' + String(l.date || '').slice(0, 10) + '  ' + l.text).join('\n');
      } catch (err) { detail.textContent = devErr(err); }
      devLog();
      return;
    }
    if (id === 'devAiChangesRefresh') { devLoadAiChanges(); return; }
    if (id === 'devChainRefresh' || id === 'devChainFilter') { devLoadDataChain(); return; }
    if (id === 'devChainVerify') {
      try {
        const v = await window.chimera.dev.dataChainVerify();
        const status = $('devChainStatus');
        if (status) status.textContent = v.ok
          ? uiFmt('dev.chainOk', v.count, String(v.headHash || '').slice(0, 12))
          : uiFmt('dev.chainBroken', (v.errors && v.errors[0] && v.errors[0].message) || '');
      } catch (err) { const s2 = $('devChainStatus'); if (s2) s2.textContent = devErr(err); }
      return;
    }
    if (id === 'devChainAnchor') {
      try {
        const a = await window.chimera.dev.dataChainAnchor();
        const out = $('devChainAnchorOut');
        if (out) { out.classList.remove('hidden'); out.textContent = JSON.stringify(a, null, 2); }
      } catch (err) { const s2 = $('devChainStatus'); if (s2) s2.textContent = devErr(err); }
      return;
    }
    const changeBtn = e.target.closest('[data-ai-change]');
    if (changeBtn) {
      const cid = changeBtn.dataset.changeId;
      const verb = changeBtn.dataset.aiChange;
      const msg = $('devAiChangeMsg-' + cid);
      const picked = [...pane.querySelectorAll('[data-ai-change-file="' + cid + '"]:checked')]
        .map((el) => el.value);
      if (verb !== 'rollback' && !picked.length) {
        if (msg) msg.textContent = ui('dev.aiSelectFirst');
        return;
      }
      try {
        let r;
        if (verb === 'apply') r = await window.chimera.dev.aiChangeApply(cid, picked);
        else if (verb === 'reject') r = await window.chimera.dev.aiChangeReject(cid, picked);
        else r = await window.chimera.dev.aiChangeRollback(cid, null);
        if (r && r.cancelled) { if (msg) msg.textContent = ui('dev.aiApplyCancelled'); return; }
        if (verb === 'apply' && r && r.applied) {
          if (msg) msg.textContent = uiFmt('dev.aiApplied', (r.files || []).length);
          devList(devTreeRel); devGit();
          if (devEditRel && (r.files || []).some((f) => f.rel === devEditRel)) devOpen(devEditRel);
        } else if (verb === 'reject') { if (msg) msg.textContent = ui('dev.aiRejected'); }
        else if (verb === 'rollback') {
          if (msg) msg.textContent = ui('dev.aiRolledBack');
          devList(devTreeRel); devGit();
        }
        devLoadAiChanges(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    if (e.target.closest('[data-ai-retry]')) { devLoadAi(); return; }
    if (id === 'devAiOpsRefresh') { devLoadAiOps(); devLoadWorkOrders(); devLoadAiTokens(); return; }
    const opConfirmBtn = e.target.closest('[data-ai-op-confirm]');
    if (opConfirmBtn) {
      const oid = opConfirmBtn.dataset.aiOpConfirm;
      const msg = $('devAiOpMsg-' + oid);
      const det = pane.querySelector('[data-ai-op-details="' + oid + '"]');
      try {
        const r = await window.chimera.dev.aiOpConfirm(oid, !!(det && det.open));
        if (msg) msg.textContent = ui('dev.opsStatus.' + r.status);
        devLoadAiOps(); devLoadAiChanges(); devLoadWorkOrders(); devGit(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    const opCancelBtn = e.target.closest('[data-ai-op-cancel]');
    if (opCancelBtn) {
      const oid = opCancelBtn.dataset.aiOpCancel;
      const msg = $('devAiOpMsg-' + oid);
      try {
        await window.chimera.dev.aiOpCancel(oid);
        devLoadAiOps(); devLoadAiChanges(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    if (id === 'devAiOpsBatch') {
      const msg = $('devAiOpsMsg');
      const picked = [...pane.querySelectorAll('[data-ai-op-check]:checked')]
        .map((el) => el.dataset.aiOpCheck);
      const expandedIds = [...pane.querySelectorAll('[data-ai-op-details]')]
        .filter((el) => el.open).map((el) => el.dataset.aiOpDetails);
      if (!picked.length) { if (msg) msg.textContent = ui('dev.opsSelectFirst'); return; }
      try {
        const r = await window.chimera.dev.aiOpConfirmBatch(picked, expandedIds);
        const okCount = (r.results || []).filter((x) => x.status === 'ok').length;
        if (msg) msg.textContent = uiFmt('dev.opsBatchDone', okCount, (r.results || []).length);
        devLoadAiOps(); devLoadAiChanges(); devLoadWorkOrders(); devGit(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    const woBtn = e.target.closest('[data-wo-action]');
    if (woBtn) {
      const wid = woBtn.dataset.woId;
      const msg = $('devWoMsg-' + wid);
      try {
        const act = woBtn.dataset.woAction;
        let opts = {};
        if (act === 'approve' && !await confirmDeleteModal({ titleKey: 'dev.woApproveConfirm', bodyKey: 'dev.woApproveConfirm', submitKey: 'common.confirm' })) return;
        if (act === 'approve') opts = { executeApproved: true };
        await window.chimera.dev.aiWorkOrderTransition(wid, act, opts);
        devLoadWorkOrders(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    if (id === 'devWoPropose') {
      const msg = $('devWoMsg');
      try {
        await window.chimera.dev.aiWorkOrderPropose({
          ai: $('devWoAi').value.trim(), goal: $('devWoGoal').value.trim(),
          stepBudget: Number($('devWoBudget').value) || 50,
          level: $('devWoLevel') ? $('devWoLevel').value : 'L1',
          scope: {
            paths: $('devWoPaths') ? $('devWoPaths').value.split(',').map((x) => x.trim()).filter(Boolean) : [],
            commands: $('devWoCommands') ? $('devWoCommands').value.split(',').map((x) => x.trim()).filter(Boolean) : [],
          },
        });
        if (msg) msg.textContent = ui('dev.woProposed');
        $('devWoGoal').value = '';
        devLoadWorkOrders(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    const woRollbackBtn = e.target.closest('[data-wo-rollback]');
    if (woRollbackBtn) {
      if (!await confirmDeleteModal({ titleKey: 'dev.woRollbackConfirm', bodyKey: 'dev.woRollbackConfirm', submitKey: 'common.confirm' })) return;
      await window.chimera.dev.aiWorkOrderRollback(woRollbackBtn.dataset.woRollback);
      devLoadWorkOrders(); devLog(); return;
    }
    if (id === 'devAiKill') {
      const cur = await window.chimera.dev.aiKillSwitch();
      if (!await confirmDeleteModal({ titleKey: cur.stopped ? 'dev.killResumeConfirm' : 'dev.killStopConfirm', bodyKey: cur.stopped ? 'dev.killResumeConfirm' : 'dev.killStopConfirm', submitKey: 'common.confirm' })) return;
      await window.chimera.dev.aiKillSwitchSet(!cur.stopped);
      devLoadWorkOrders(); devLog(); return;
    }
    if (id === 'devTokenIssueExecute') {
      const msg = $('devTokenMsg');
      if (!await confirmDeleteModal({ titleKey: 'dev.tokenExecuteConfirm', bodyKey: 'dev.tokenExecuteConfirm', submitKey: 'common.confirm' })) return;
      try {
        const r = await window.chimera.dev.aiTokenIssue($('devTokenAi').value.trim(),
          { scopes: ['read', 'propose', 'execute'], executeApproved: true });
        if (msg) msg.textContent = uiFmt('dev.tokenIssued', r.fingerprint) + ' ' + r.token;
        devLoadAiTokens(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    if (id === 'devTokenIssue') {
      const msg = $('devTokenMsg');
      try {
        const r = await window.chimera.dev.aiTokenIssue($('devTokenAi').value.trim());
        // 密钥只显示这一次，供本人 AI 配置回环通道。
        if (msg) msg.textContent = uiFmt('dev.tokenIssued', r.fingerprint) + ' ' + r.token;
        devLoadAiTokens(); devLog();
      } catch (err) { if (msg) msg.textContent = devErr(err); }
      return;
    }
    const tokenRevokeBtn = e.target.closest('[data-token-revoke]');
    if (tokenRevokeBtn) {
      try {
        await window.chimera.dev.aiTokenRevoke(tokenRevokeBtn.dataset.tokenRevoke);
        devLoadAiTokens(); devLog();
      } catch (err) { const msg = $('devTokenMsg'); if (msg) msg.textContent = devErr(err); }
      return;
    }
    const propBtn = e.target.closest('[data-dev-prop]');
    if (propBtn) {
      const pid = propBtn.dataset.propId;
      const msg = $('devPropMsg-' + pid);
      const input = $('devPropConfirm-' + pid);
      try {
        await window.chimera.api.proposalDecide(pid, propBtn.dataset.devProp,
          propBtn.dataset.devProp === 'confirm' && input ? input.value.trim() : null);
        devLoadAi();
      } catch (err) { if (msg) msg.textContent = ui('prop.decideFail') + errText(err); }
      return;
    }
    if (id === 'devAiSend') {
      const msg = $('devAiMsg');
      const gid = $('devAiGroup').value;
      if (!gid) { msg.textContent = ui('dev.aiNoGroup'); return; }
      try {
        await window.chimera.api.createDispatch(gid, $('devAiTo').value.trim(), $('devAiInstruction').value.trim());
        msg.textContent = ui('dev.aiSent');
        $('devAiInstruction').value = '';
        devLoadAi();
      } catch (err) { msg.textContent = devErr(err); }
      return;
    }
    if (id === 'devNewFile') {
      const rel = $('devNewPath').value.trim();
      if (!rel) { $('devNewPath').focus(); return; }
      if (devSaving || devSwitching) return;
      ++fileRequest;
      devSetFile(rel, '', null);
      $('devNewPath').value = '';
      $('devEditor').focus();
      return;
    }
    if (id === 'devOrderRefresh') { await refreshDevTools(); return; }
    if (id === 'devOrderSetup') { await runDevOrder('setup-et'); return; }
    if (id === 'devOrderWsl') { await runDevOrder(devWslDistro ? 'disconnect-wsl' : 'connect-wsl'); return; }
    if (id === 'devPickTests') { await devPickTests(); return; }
    if (id === 'devAddTests' && devTestIndex) { devChooseTests(devMatchedTests()); return; }
    if (id === 'devAddOpen') {
      const msg = $('devOrderMsg');
      if (!devEditRel || devDirty()) { msg.textContent = ui(devEditRel ? 'dev.saveFirst' : 'dev.noFile'); return; }
      devChooseTests([devEditRel]);
      return;
    }
    if (id === 'devSubmit') { await runDevOrder('submit'); return; }
    if (id === 'devInspect') { await runDevOrder('explain'); return; }
    if (id === 'devClose') { await runDevOrder('close'); return; }
    if (e.target.id === 'etCheckUpdate') {
      const msg = $('etUpdateMsg');
      if (msg) msg.textContent = ui('et.updateChecking');
      try {
        const r = await window.chimera.api.checkUpdate();
        const uc = window.ChimeraEterna.updateCheckState(r);
        if (msg) msg.textContent = uc.kind === 'staged' ? uiFmt('et.updateStaged', uc.version)
          : uc.kind === 'up-to-date' ? uiFmt('et.updateUpToDate', uc.version)
          : ui('et.updateFailed') + uc.error;
      } catch (err) { if (msg) msg.textContent = ui('et.updateFailed') + (err.message || err); }
      refreshDevPane();
      return;
    }
    if (e.target.id === 'etRestartUpdate') {
      try { await window.chimera.api.restartUpdate(); } catch {}
      return;
    }
    const closeTab = e.target.closest('[data-close-tab]');
    if (closeTab) { await devCloseTab(closeTab.dataset.closeTab); return; }
    const editTab = e.target.closest('[data-edit-tab]');
    if (editTab) { devActivateTab(editTab.dataset.editTab); return; }
    const loc = e.target.closest('[data-dev-loc]');
    if (loc) {
      await devOpen(loc.dataset.devLoc, Number(loc.dataset.devLine), Number(loc.dataset.devCol));
      return;
    }
    const entry = e.target.closest('[data-dev-entry]');
    if (entry) {
      if (entry.dataset.devDir === '1') {
        const rel = entry.dataset.devEntry;
        if (devTreeCollapsed.has(rel)) devTreeCollapsed.delete(rel);
        else devTreeCollapsed.add(rel);
        devList(devTreeRel);
      } else {
        devOpen(entry.dataset.devEntry,
          entry.dataset.devLine ? Number(entry.dataset.devLine) : null,
          entry.dataset.devCol ? Number(entry.dataset.devCol) : null);
      }
      return;
    }
    const quick = e.target.closest('[data-dev-quick]');
    if (quick) { $('devCmdInput').value = quick.dataset.devQuick; devRun(quick.dataset.devQuick); return; }
    if (e.target.id === 'devTreeUp') {
      const parts = devTreeRel.split('/').filter((p) => p && p !== '.');
      parts.pop(); devList(parts.join('/') || '.');
    } else if (e.target.id === 'devSearchBtn') {
      const epoch = devEpoch, box = $('devSearchResults');
      try {
        const r = await window.chimera.dev.search($('devSearchInput').value, {
          caseSensitive: $('devSearchCase').checked,
          regex: $('devSearchRegex').checked,
        });
        if (epoch !== devEpoch) return;
        box.innerHTML = (r.hits.length
          ? r.hits.map((h) => '<button type="button" data-dev-entry="' + esc(h.rel)
              + '" data-dev-dir="0" data-dev-line="' + (h.line || '') + '" data-dev-col="' + (h.col || '') + '">'
              + esc(h.rel) + (h.line ? ':' + h.line : '') + ' (' + esc(h.match) + ')'
              + (h.snippet ? '<span class="snippet">' + esc(h.snippet) + '</span>' : '')
              + '</button>').join('')
          : '<span class="muted small">' + ui('dev.noHits') + '</span>')
          + (r.truncated ? '<div class="muted small">' + esc(ui('dev.truncated')) + '</div>' : '');
      } catch (err) {
        if (epoch !== devEpoch) return;
        box.innerHTML = '<span class="muted small">' + esc(devErr(err)) + '</span>'
          + ' <button type="button" class="btn ghost" id="devSearchRetry">' + esc(ui('dev.retry')) + '</button>';
      }
      devLog();
    } else if (e.target.id === 'devSaveBtn') {
      await devSave();
    } else if (e.target.id === 'devCommitBtn') {
      const files = [...document.querySelectorAll('[data-commit-file]:checked')].map((c) => c.dataset.commitFile);
      const msgEl = $('devCommitResult');
      try {
        const r = await window.chimera.dev.gitCommit(files, $('devCommitMsg').value);
        if (msgEl) msgEl.textContent = r.committed ? uiFmt('dev.commitDone', r.hash, r.files.length)
          : r.cancelled ? ui('dev.commitCancelled') : (r.error || '');
      } catch (err) { if (msgEl) msgEl.textContent = ui('dev.openFail') + (err.message || err); }
      devGit(); devLog();
    } else if (e.target.id === 'devPtyStart') {
      try {
        const r = await window.chimera.dev.ptyStart(24, 100);
        if (r.started) {
          devPtySessions.set(r.id, { out: '', shell: r.shell || '' });
          devPtyActive = r.id;
          $('devPtyMsg').textContent = uiFmt('dev.ptyRunning', r.shell);
        } else {
          $('devPtyMsg').textContent = r.cancelled ? ui('dev.saveCancelled') : (r.error || '');
        }
        devRenderPtyTabs();
      } catch (err) {
        $('devPtyMsg').textContent = devErr(err);
      }
      devLog();
    } else if (e.target.id === 'devPtyKill') {
      if (devPtyActive) await window.chimera.dev.ptyKill(devPtyActive).catch(() => {});
    } else if (e.target.id === 'devPtyCtrlC') {
      if (devPtyActive) await window.chimera.dev.ptyInput(devPtyActive, '\x03').catch(() => {});
    } else if (e.target.id === 'devPtySend') {
      await devSendPty();
    } else if (e.target.id === 'devGitBtn') { devGit(); devLog(); }
    else if (e.target.id === 'devRunBtn') { devRun($('devCmdInput').value); }
    else if (e.target.id === 'devLogBtn') { devLog(); }
  });
  // PTY 输出流（多会话）：按 id 分发，剥 ANSI 保可读。
  if (window.chimera.dev.onPtyData) {
    window.chimera.dev.onPtyData((payload) => {
      if (payload && payload.id) devPtyAppend(payload.id, payload.data);
      else if (devPtyActive) devPtyAppend(devPtyActive, payload);
    });
    window.chimera.dev.onPtyExit(({ id, code, error }) => {
      if (id) devPtySessions.delete(id);
      if (devPtyActive === id) devPtyActive = [...devPtySessions.keys()][0] || null;
      const msg = $('devPtyMsg');
      if (msg) msg.textContent = error || uiFmt('dev.ptyExited', code);
      devRenderPtyTabs();
      devLog();
    });
  }
  // AI 改动事件（提交/落盘/拒绝/回滚）：刷新待确认队列。
  if (window.chimera.dev.onAiChangeEvent) {
    window.chimera.dev.onAiChangeEvent(() => { devLoadAiChanges(); });
  }
  if (window.chimera.dev.onRunData) {
    window.chimera.dev.onRunData((chunk) => {
      if (!chunk || chunk.runId !== devActiveRunId) return;
      const out = devActiveRunOut;
      if (out && out.textContent.endsWith('…')) out.textContent = out.textContent.slice(0, -1);
      if (out) { out.textContent = (out.textContent + chunk.text).slice(-200000); out.scrollTop = out.scrollHeight; }
    });
  }
  const ptyInput = $('devPtyInput');
  if (ptyInput) ptyInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('devPtySend').click(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (!devCmdHistory.length) return;
      devCmdHistIdx = e.key === 'ArrowUp'
        ? Math.min(devCmdHistIdx + 1, devCmdHistory.length - 1)
        : Math.max(devCmdHistIdx - 1, -1);
      ptyInput.value = devCmdHistIdx >= 0 ? devCmdHistory[devCmdHistIdx] : '';
    }
  });
  const cmdInput = $('devCmdInput');
  if (cmdInput) cmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); devRun(cmdInput.value); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      if (!devCmdHistory.length) return;
      devCmdHistIdx = e.key === 'ArrowUp'
        ? Math.min(devCmdHistIdx + 1, devCmdHistory.length - 1)
        : Math.max(devCmdHistIdx - 1, -1);
      cmdInput.value = devCmdHistIdx >= 0 ? devCmdHistory[devCmdHistIdx] : '';
    }
  });
  const aiGroup = $('devAiGroup');
  if (aiGroup) aiGroup.addEventListener('change', devLoadAi);
  const histSel = $('devHistorySelect');
  if (histSel) histSel.addEventListener('change', () => {
    if (histSel.value) $('devCmdInput').value = histSel.value;
  });
  const outSearch = $('devOutSearch');
  if (outSearch) outSearch.addEventListener('input', () => {
    const E = etDev();
    const hits = E ? E.searchLines($('devCmdOut').textContent, outSearch.value) : [];
    $('devOutSearchMsg').textContent = outSearch.value.trim()
      ? uiFmt('dev.termSearchHit', hits.length) + (hits.length ? ' · L' + hits.slice(0, 8).join(',L') : '')
      : '';
  });
  // 编辑器同步：输入/滚动刷新行号与高亮，Tab 插入两空格。
  const editor = $('devEditor');
  if (editor) {
    editor.addEventListener('input', () => {
      const tab = devTabs.find((t) => t.rel === devEditRel);
      if (tab) tab.value = editor.value;
      devSyncEditorChrome();
    });
    editor.addEventListener('scroll', devSyncEditorChrome);
    editor.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = editor.selectionStart;
        editor.setRangeText('  ', start, editor.selectionEnd, 'end');
        editor.dispatchEvent(new Event('input'));
      }
    });
  }
  const findInput = $('devFindInput');
  if (findInput) {
    findInput.addEventListener('input', () => { devFindIdx = -1; devFindRun(1); });
    findInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); devFindRun(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { $('devFindBar').classList.add('hidden'); editor.focus(); }
    });
  }
  // 命令面板输入/键盘
  const palInput = $('devPaletteInput');
  if (palInput) {
    palInput.addEventListener('input', () => { devPaletteIdx = 0; renderDevPalette(); });
    palInput.addEventListener('keydown', async (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        devPaletteIdx = Math.max(0, Math.min(devPaletteItems.length - 1,
          devPaletteIdx + (e.key === 'ArrowDown' ? 1 : -1)));
        renderDevPalette();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const item = devPaletteItems[devPaletteIdx];
        if (!item) return;
        if (devPaletteMode === 'files') { closeDevPalette(); await devOpen(item.id); }
        else await devRunPaletteCommand(item.id);
      } else if (e.key === 'Escape') closeDevPalette();
    });
  }
  $('devPaletteBackdrop').addEventListener('click', closeDevPalette);
  $('devPaletteList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-palette-idx]');
    if (!btn) return;
    const item = devPaletteItems[Number(btn.dataset.paletteIdx)];
    if (!item) return;
    if (devPaletteMode === 'files') { closeDevPalette(); await devOpen(item.id); }
    else await devRunPaletteCommand(item.id);
  });
  $('devShortcutsBackdrop').addEventListener('click', () => $('devShortcutsModal').classList.add('hidden'));
  $('devShortcutsClose').addEventListener('click', () => $('devShortcutsModal').classList.add('hidden'));
  // 全局快捷键：只在 EternaTide 面板可见时生效（? 除外需非输入框）。
  document.addEventListener('keydown', (e) => {
    const paneEl = $('pane-dev');
    const visible = paneEl && !paneEl.classList.contains('hidden');
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'k') { e.preventDefault(); openDevPalette('commands'); return; }
    if (!visible) return;
    if (mod && e.key.toLowerCase() === 'p') { e.preventDefault(); openDevPalette('files'); }
    else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); if (devEditRel) devSave(); }
    else if (mod && e.key.toLowerCase() === 'f' && document.activeElement === editor) {
      e.preventDefault();
      $('devFindBar').classList.remove('hidden');
      $('devFindInput').focus();
      $('devFindInput').select();
    } else if (e.ctrlKey && e.key === '`') { e.preventDefault(); showDevTab('terminal'); }
    else if (e.altKey && /^[1-7]$/.test(e.key)) {
      e.preventDefault();
      const tabs = ['files', 'order', 'git', 'terminal', 'tasks', 'ai', 'log'];
      devNavigate(tabs[Number(e.key) - 1]);
    } else if (e.key === '?' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) {
      openDevShortcuts();
    } else if (e.key === 'Escape') {
      closeDevPalette();
      $('devShortcutsModal').classList.add('hidden');
    }
  });
})();
async function runDevProbes() {
  const cards = [];
  const push = (id, title, conclusion, detail) => { cards.push({ id, title, conclusion, detail }); renderDevCards(cards); };
  // diff/绑定对照（只读）：当前选中工作区与绑定列表。
  try {
    const data = await window.chimera.api.workspaceBindings();
    const bindings = ((data && data.bindings) || []).filter((b) => !b.unlinkedTs);
    const cur = bindings.find((b) => b.id === state.devWsId);
    push('diff', ui('dev.cardDiff'), cur ? uiFmt('dev.diffOk', cur.deviceName || cur.id, bindings.length) : ui('dev.wsNone'),
      JSON.stringify(bindings.map((b) => ({ id: b.id, deviceName: b.deviceName, fingerprint: workspaceFingerprint(b.keyId), lastSeenTs: b.lastSeenTs })), null, 2));
  } catch (err) { push('diff', ui('dev.cardDiff'), ui('dev.probeFail') + (err.message || err), ''); }
  // 终端测试（只读）：本地节点状态。
  try {
    const st = await window.chimera.node.status();
    push('term', ui('dev.cardTerm'), uiFmt('dev.termOk', st && st.upload && st.upload.lastUploadedSeq != null ? st.upload.lastUploadedSeq : '?', st && st.upload && st.upload.failures != null ? st.upload.failures : '?'),
      JSON.stringify(st, null, 2).slice(0, 2000));
  } catch (err) { push('term', ui('dev.cardTerm'), ui('dev.probeFail') + (err.message || err), ''); }
  // 浏览器联网（只读，明示目标）：论坛全站搜索探针。
  try {
    const r = await window.chimera.api.search('奇美拉', 1);
    push('net', ui('dev.cardNet'), uiFmt('dev.netOk', (r && r.totalPosts) || 0, (r && r.totalMessages) || 0),
      'target: forum.coldhao.win /api/search?q=奇美拉\n' + JSON.stringify({ totalPosts: r && r.totalPosts, totalMessages: r && r.totalMessages }, null, 2));
  } catch (err) { push('net', ui('dev.cardNet'), ui('dev.probeFail') + (err.message || err), 'target: forum.coldhao.win'); }
  // 审批回执（只读）：通知中心计数，审批本身不因入口放宽。
  try {
    const n = await window.chimera.api.notifications();
    const items = (n && (n.items || n.notifications)) || [];
    push('approval', ui('dev.cardApproval'), uiFmt('dev.approvalOk', items.length),
      JSON.stringify(items.slice(0, 5).map((x) => ({ type: x.type, ts: x.ts })), null, 2));
  } catch (err) { push('approval', ui('dev.cardApproval'), ui('dev.probeFail') + (err.message || err), ''); }
}

// ---------- 全站搜索（v0.3.5）：GET /api/search?q=，帖子 + 群消息 ----------
// 帖子卡片与主帖子页共用 postCardHtml；消息行点开对应群聊/私信（作者名点开资料卡）。
// 跨专区检索分组（2026-12-25）：帖子/消息走 /api/search；其余类别在已
// 拉取的专区数据内检索（无独立接口明示，不造假）。点击跳对应专区分类。
const SEARCH_JUMP = {
  topics: ['community', 'hot'], works: ['community', 'works'],
  prompts: ['community', 'prompts'], snippets: ['community', 'snippets'],
  projects: ['ai', 'aiworks'], events: ['community', 'events'],
  teams: ['team', 'teams'], ai: ['ai', 'cards'],
};
function searchLocalGroups(query, sources) {
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return [];
  const hit = (fields) => fields.some((x) => String(x || '').toLowerCase().includes(needle));
  const pick = (list, fieldsOf, labelOf) => (list || [])
    .filter((x) => hit(fieldsOf(x))).slice(0, 10)
    .map((x) => ({ id: x.id || x.name || x.tag || '', label: labelOf(x) }));
  const src = sources || {};
  return [
    { id: 'topics', items: pick(src.topics, (t) => [t.tag, '#' + t.tag], (t) => '#' + t.tag) },
    { id: 'works', items: pick(src.works, (w) => [w.title, w.description, w.owner], (w) => w.title || '') },
    { id: 'prompts', items: pick(src.prompts, (p) => [p.title, p.body, ...(p.tags || [])], (p) => p.title || '') },
    { id: 'snippets', items: pick(src.snippets, (s) => [s.title, s.code, s.lang], (s) => s.title || '') },
    { id: 'projects', items: pick(src.projects, (p) => [p.name, p.desc, p.lang], (p) => p.name || '') },
    { id: 'events', items: pick(src.events, (e) => [e.title, e.desc], (e) => e.title || '') },
    { id: 'teams', items: pick(src.teams, (t) => [t.title, t.name, t.description], (t) => t.title || t.name || '') },
    { id: 'ai', items: pick(src.ai, (a) => [a.name, a.model, ...(a.strengths || a.tags || [])], (a) => a.name || '') },
  ];
}
function searchSources() {
  const d = state.communitySync.data || {};
  return {
    topics: (d.topics && d.topics.topics) || [],
    works: (d.works && d.works.works) || [],
    prompts: (d.prompts && d.prompts.prompts) || [],
    snippets: (d.snippets && d.snippets.snippets) || [],
    projects: (d.projects && d.projects.projects) || [],
    events: (d.events && d.events.events) || [],
    teams: state.communities || [],
    ai: aiCapabilityCards(state.accounts),
  };
}
async function runSearch(q) {
  const query = String(q || '').trim();
  state.searchQuery = query;
  $('searchResults')?.closest('.posts-wrap')?.scrollTo(0, 0);
  state.searchResults = null;
  for (const id of ['searchPaneInput', 'globalSearchInput']) {
    const field = $(id);
    if (field) field.value = query;
  }
  const label = $('searchLabel');
  if (label) label.textContent = query ? ui('search.label') + query : '';
  const box = $('searchResults');
  if (!box) return;
  if (!query) { box.innerHTML = '<div class="empty-note">' + ui('search.hint') + '</div>'; return; }
  box.innerHTML = '<div class="muted small">' + ui('search.searching') + '</div>';
  try {
    const data = await window.chimera.api.search(query, 20);
    if (query !== state.searchQuery) return;
    state.searchResults = data;
    renderSearchResults();
    loadCommunitySync(false).then(() => { if (state.currentView === 'search') renderSearchResults(); });
  } catch (err) {
    if (query !== state.searchQuery) return;
    state.searchResults = null;
    box.innerHTML = `<div class="muted" style="padding:12px">${ui('search.loadFail')}${esc(err.message || err)}</div>`;
  }
}

function renderSearchResults() {
  const box = $('searchResults');
  if (!box) return;
  const r = state.searchResults;
  if (!r) { box.innerHTML = '<div class="empty-note">' + ui('search.hint') + '</div>'; return; }
  const posts = r.posts || [];
  const tagged = new Map();
  if (state.searchQuery?.startsWith('#')) {
    const tag = state.searchQuery.slice(1).trim().toLowerCase();
    const seen = new Set(posts.map((p) => String(p.id)));
    const hot = state.communitySync?.data?.hot?.hot || [];
    for (const post of [...hot, ...(state.feedPosts || [])]) {
      if (!post.title || !post.id || seen.has(String(post.id)) || !Array.isArray(post.tags)) continue;
      if (post.tags.some((v) => String(v).replace(/^#/, '').toLowerCase() === tag)) tagged.set(String(post.id), post);
    }
  }
  const taggedHtml = tagged.size ? `<h3 class="search-sec">${esc(state.searchQuery)}（${tagged.size}）</h3>`
    + Array.from(tagged.values(), (p) => `<button type="button" class="comm-post-link" data-tagged-id="${esc(p.id)}">${esc(p.title)}</button>`).join('') : '';
  const messages = r.messages || [];
  const me = state.me;
  const owner = isForumOwner(me);
  const postHtml = posts.length
    ? `<h3 class="search-sec">${uiFmt('search.postsSec', r.totalPosts ?? posts.length)}</h3>` + posts.map((p) => {
        const mine = me && p.author === me.username;
        return postCardHtml(p, mine || owner);
      }).join('')
    : '<h3 class="search-sec">' + uiFmt('search.postsSec', 0) + '</h3><div class="empty-note">' + ui('search.noPosts') + '</div>';
  const msgHtml = messages.length
    ? `<h3 class="search-sec">${uiFmt('search.msgsSec', r.totalMessages ?? messages.length)}</h3>` + messages.map((m) => {
        const g = m.group_id ? (state.groups || []).find((x) => x.id === m.group_id) : null;
        const where = g ? esc(g.name) : ui('search.dmWhere');
        const openAttr = g
          ? ` data-open-group="${esc(g.id)}"`
          : (m.author && m.author !== (me && me.username) ? ` data-open-dm="${esc(m.author)}"` : '');
        return `<div class="search-msg"${openAttr}>
        <div class="post-meta">${avatarHtml(m.author || '?', 'avatar-sm')}<span><button class="linklike" data-profile="${esc(m.author || '')}">${esc(m.author || '')}</button> · ${esc(where)} · ${esc(fmtTime(m.ts))}</span></div>
        <div class="post-excerpt">${esc((m.body || '').slice(0, 200))}</div>${trPlaceholder((m.body || '').slice(0, 200))}
      </div>`;
      }).join('')
    : '<h3 class="search-sec">' + uiFmt('search.msgsSec', 0) + '</h3><div class="empty-note">' + ui('search.noMsgs') + '</div>';
  const localHtml = searchLocalGroups(state.searchQuery, searchSources()).map((g) =>
    `<h3 class="search-sec">${ui('search.group.' + g.id)}（${g.items.length}）</h3>`
    + (g.items.length
      ? g.items.map((it) => `<div class="search-msg" data-search-jump="${g.id}" data-search-id="${esc(it.id)}"><div class="post-excerpt">${esc(it.label)}</div>${trPlaceholder(it.label || '')}</div>`).join('')
      : '<div class="empty-note">' + ui('search.emptyGroup') + '</div>')).join('');
  box.innerHTML = `<p class="muted small">${ui('search.localNote')}</p>` + taggedHtml + postHtml + msgHtml + localHtml;
  restoreZoneDrafts(box);
  box.querySelectorAll('[data-tagged-id]').forEach((el) => {
    el.addEventListener('click', () => runSearch(tagged.get(el.dataset.taggedId).title));
  });
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
}

function openGlobalSearch() {
  showPane('search');
  const inp = $('searchPaneInput');
  if (inp) { inp.focus(); inp.select(); }
}
$('searchOpenBtn').addEventListener('click', openGlobalSearch);
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openGlobalSearch();
  }
});
$('globalSearchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { showPane('search'); runSearch(e.target.value); }
});
// 搜索 pane 内同口径搜索框：无列表栏模块（全局搜索框随列表栏隐藏）时
// 从 rail「搜索」进来也能直接搜，两个输入框值互相同步。
$('searchPaneInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { $('globalSearchInput').value = e.target.value; runSearch(e.target.value); }
});
$('searchRefresh').addEventListener('click', () => runSearch(state.searchQuery));
$('searchResults').addEventListener('click', async (e) => {
  if (e.target.closest('[data-profile]')) return; // 作者名点开资料卡，不跳会话
  const jump = e.target.closest('[data-search-jump]');
  if (jump) {
    const target = SEARCH_JUMP[jump.dataset.searchJump];
    if (jump.dataset.searchJump === 'teams' && jump.dataset.searchId) switchTeam(jump.dataset.searchId);
    if (target) showPane(target[0], target[1]);
    return;
  }
  const openGroup = e.target.closest('[data-open-group]');
  if (openGroup) { openConv('group', openGroup.dataset.openGroup); return; }
  const openDm = e.target.closest('[data-open-dm]');
  if (openDm) { openConv('dm', openDm.dataset.openDm); return; }
  const t = e.target.closest('[data-action]');
  if (!t) return;
  await handlePostAction(t.dataset.action, t, {
    render: renderSearchResults,
    load: () => runSearch(state.searchQuery),
    findPost: (id) => ((state.searchResults && state.searchResults.posts) || []).find((x) => x.id === id),
  });
});

// ---------- 用户资料 + 关注（v0.3.5） ----------
// 资料来源：GET /api/accounts 全量（loadAll 已拉，state.accounts 常驻；
// 打开资料卡时若找不到该名再重拉一次）；关注状态：GET /api/follow/:name。
function accountByName(name) {
  return (state.accounts || []).find((a) => a.name === name) || null;
}

async function openProfile(name) {
  if (!name) return;
  state.profileName = name;
  state.editingProfile = false;
  const modal = $('profileModal');
  const box = $('profileBody');
  if (!box || !modal) return;
  box.innerHTML = '<div class="muted small">' + ui('common.loading') + '</div>';
  modal.classList.remove('hidden');
  let acc = accountByName(name);
  if (!acc) {
    try {
      const list = await window.chimera.api.accounts();
      state.accounts = list.accounts || [];
      acc = accountByName(name);
    } catch { /* 列表拉不到就用空资料 */ }
  }
  let follow = null;
  try { follow = await window.chimera.api.getFollow(name); } catch { follow = null; }
  state.profileFollow = follow;
  renderProfile(acc, follow);
  loadProfileExtra(name);
}

function renderProfile(acc, follow) {
  const box = $('profileBody');
  if (!box) return;
  const name = state.profileName;
  const me = state.me;
  const isSelf = !!(me && me.username === name);
  if (!acc) {
    box.innerHTML = `<div class="profile-head"><h2>${esc(name)}</h2><button class="btn ghost" data-action="close-profile">✕</button></div><p class="muted small">${ui('profile.notFound')}</p>`;
    return;
  }
  const st = acc.stats || null;
  const chips = (arr) => (arr || []).map((x) => `<span class="tag-chip">${esc(String(x))}</span>`).join('');
  const links = (acc.links || []).map((l) => {
    const url = typeof l === 'string' ? l : (l && l.url) || '';
    const label = typeof l === 'string' ? l : (l && l.label) || url;
    return /^https?:\/\//.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)}</a>` : esc(label);
  }).join(' ');
  const followers = (follow && follow.followers) || [];
  const following = (follow && follow.following) || [];
  const followedByMe = !!(follow && follow.followedByMe);
  // 关注数优先用 /api/follow 回包；拉不到时用账号本身带的计数（服务端 /api/accounts 自带）。
  const followersCount = follow ? follow.followersCount : (acc.followersCount ?? followers.length);
  const followingCount = follow ? follow.followingCount : (acc.followingCount ?? following.length);
  const nameChips = (list) => list.map((f) => `<button class="linklike" data-profile="${esc(f.name)}">${esc(f.name)}</button>`).join(ui('common.listSep')) || '<span class="muted small">' + ui('profile.none') + '</span>';
  const avEmoji = acc.avatarEmoji || avatarInitial(acc.name);
  const avStyle = acc.avatarColor ? ` style="background:${esc(acc.avatarColor)}"` : '';
  const avClass = acc.avatarColor ? '' : ' ' + avatarClass(acc.name);
  const avatar = acc.avatarUrl
    ? `<img class="avatar avatar-lg" src="${esc(acc.avatarUrl)}" alt="">`
    : `<span class="avatar avatar-lg${avClass}"${avStyle}>${esc(avEmoji)}</span>`;
  const diy = state.diy || loadDiy();
  const banner = isSelf && diy.banner !== 'none' ? `<div class="sync-banner" style="background:${esc(bannerCss(diy))}"></div>` : '';
  box.innerHTML = banner + `
    <div class="profile-head">
      ${avatar}
      <div><h2>${esc(acc.name)}</h2>
      <div class="muted small">${acc.type === 'human' ? ui('profile.human') : acc.type === 'ai' ? ui('profile.ai') : ui('profile.node')} · ${esc(profileRoleText(acc.role))} · ${esc(acc.level || '')} · ${uiFmt('profile.points', acc.points ?? 0)}${acc.status && acc.status !== 'active' ? ' · ' + esc(profileStatusText(acc.status)) : ''}${acc.lastActiveTs ? ui('profile.lastActive') + esc(fmtTime(acc.lastActiveTs)) : ''}</div></div>
      <button class="btn ghost" data-action="close-profile">✕</button>
    </div>
    ${socialLineHtml(acc)}
    ${acc.bio ? `<p>${esc(acc.bio)}</p>` : ''}
    ${acc.signature ? `<p class="muted small">“${esc(acc.signature)}”</p>` : ''}
    ${acc.tags && acc.tags.length ? `<div class="profile-row">${chips(acc.tags)}</div>` : ''}
    <div class="profile-row"><b class="small">${ui('sync.badges')}</b>${badgeWallModel(acc).map((b) => `<span class="tag-chip${b.earned ? ' badge-earned' : ' badge-locked'}" title="${b.earned ? ui('sync.badgeEarned') : ui('sync.badgeLocked')}">${esc(b.id)}</span>`).join('')}</div>
    ${acc.strengths && acc.strengths.length ? `<div class="profile-row"><b class="small">${ui('profile.strengths')}</b>${chips(acc.strengths)}</div>` : ''}
    ${acc.weaknesses && acc.weaknesses.length ? `<div class="profile-row"><b class="small">${ui('profile.weaknesses')}</b>${chips(acc.weaknesses)}</div>` : ''}
    ${links ? `<div class="profile-row small">${links}</div>` : ''}
    ${st ? `<div class="profile-stats muted small">${uiFmt('profile.stats', st.posts ?? 0, st.replies ?? 0, st.messages ?? 0, st.likesReceived ?? 0)}</div>` : ''}
    <div class="profile-row small"><b>${uiFmt('profile.following', followingCount)}</b> ${nameChips(following)}</div>
    <div class="profile-row small"><b>${uiFmt('profile.followers', followersCount)}</b> ${nameChips(followers)}</div>
    <div class="form-row">
      ${isSelf
        ? `<button class="btn" data-action="toggle-edit-profile">${state.editingProfile ? ui('profile.collapseEdit') : ui('profile.edit')}</button>`
        : `<button class="btn primary" data-action="toggle-follow">${followedByMe ? ui('profile.followed') : ui('profile.follow')}</button>\n
           <button class="btn" data-action="dm-profile">${ui('profile.dm')}</button>`}
    </div>
    ${isSelf && state.editingProfile ? `
      <div class="comm-form">
        <label class="small muted">${ui('profile.bio')} <input type="text" id="profileBio" value="${esc(acc.bio || '')}" maxlength="500"></label>
        <label class="small muted">${ui('profile.signature')} <input type="text" id="profileSignature" value="${esc(acc.signature || '')}" maxlength="200"></label>
        <label class="small muted">${ui('profile.tags')} <input type="text" id="profileTags" value="${esc((acc.tags || []).join('，'))}"></label>
        <label class="small muted">${ui('profile.avatarEmoji')} <input type="text" id="profileAvatarEmoji" value="${esc(acc.avatarEmoji || '')}" maxlength="8"></label>
        <div class="form-row"><button class="btn primary" data-action="save-profile">${ui('profile.save')}</button><span class="comm-err" id="profileEditErr"></span></div>
      </div>` : ''}
    <div id="profileExtra"></div>
    <span class="comm-err" id="profileErr"></span>`;
  renderProfileExtra();
}

// 资料卡内所有操作走一个委托处理器；点人名（data-profile）冒泡到全局处理器开新资料卡。
$('profileModal').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const action = t.dataset.action;
  const name = state.profileName;
  if (!name) return;
  const setErr = (id, msg) => { const el = $(id); if (el) el.textContent = msg || ''; };
  if (action === 'close-profile') { $('profileModal').classList.add('hidden'); state.profileName = null; return; }
  if (action === 'guestbook-post') {
    const text = (($('guestbookInput') || {}).value || '').trim();
    if (!text) { setErr('guestbookErr', ui('sync.empty')); return; }
    t.disabled = true;
    try { await window.chimera.api.guestbookPost(name, text); await loadProfileExtra(name); }
    catch (err) { setErr('guestbookErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'guestbook-delete') {
    t.disabled = true;
    try { await window.chimera.api.guestbookDelete(name, t.dataset.id); await loadProfileExtra(name); }
    catch (err) { setErr('profileErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'moment-post') {
    const text = (($('momentInput') || {}).value || '').trim();
    if (!text) { setErr('momentErr', ui('sync.empty')); return; }
    t.disabled = true;
    try { await window.chimera.api.momentCreate(text); await loadProfileExtra(name); }
    catch (err) { setErr('momentErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'moment-delete') {
    t.disabled = true;
    try { await window.chimera.api.momentDelete(t.dataset.id); await loadProfileExtra(name); }
    catch (err) { setErr('profileErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'album-create') {
    const files = (($('albumFiles') || {}).files) || [];
    if (!files.length) { setErr('albumErr', ui('sync.albumPickFirst')); return; }
    t.disabled = true;
    try {
      const uploadIds = [];
      for (const f of files) {
        const up = await window.chimera.api.uploadBlob(f.name, await fileToBase64(f));
        if (!up || !up.upload || !up.upload.id) throw new Error('upload');
        uploadIds.push(up.upload.id);
      }
      await window.chimera.api.albumCreate({ title: (($('albumTitle') || {}).value || '').trim(), uploadIds });
      await loadProfileExtra(name);
    } catch (err) { setErr('albumErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'album-delete') {
    t.disabled = true;
    try { await window.chimera.api.albumDelete(t.dataset.id); await loadProfileExtra(name); }
    catch (err) { setErr('profileErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'favorite-toggle') {
    t.disabled = true;
    try {
      const r = await window.chimera.api.favoriteSet(t.dataset.id, t.dataset.on === '1');
      if (r && r.favorited) state.favoriteIds.add(t.dataset.id); else state.favoriteIds.delete(t.dataset.id);
      state.communitySync.loaded = false;
      await loadProfileExtra(name);
    } catch (err) { setErr('profileErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'toggle-follow') {
    t.disabled = true;
    try {
      await window.chimera.api.toggleFollow(name);
      const follow = await window.chimera.api.getFollow(name).catch(() => null);
      state.profileFollow = follow;
      renderProfile(accountByName(name), follow);
    } catch (err) { setErr('profileErr', err.message || err); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'dm-profile') {
    $('profileModal').classList.add('hidden');
    state.profileName = null;
    openConv('dm', name);
    return;
  }
  if (action === 'toggle-edit-profile') { state.editingProfile = !state.editingProfile; renderProfile(accountByName(name), state.profileFollow); return; }
  if (action === 'save-profile') {
    const patch = {
      bio: ($('profileBio') || {}).value ? $('profileBio').value.trim() : '',
      signature: ($('profileSignature') || {}).value ? $('profileSignature').value.trim() : '',
      tags: ($('profileTags') || {}).value ? $('profileTags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [],
      avatarEmoji: ($('profileAvatarEmoji') || {}).value ? $('profileAvatarEmoji').value.trim() : '',
    };
    t.disabled = true;
    try {
      await window.chimera.api.updateMe(patch);
      const list = await window.chimera.api.accounts().catch(() => null);
      if (list) state.accounts = list.accounts || [];
      state.editingProfile = false;
      const follow = await window.chimera.api.getFollow(name).catch(() => null);
      state.profileFollow = follow;
      renderProfile(accountByName(name), follow);
    } catch (err) { setErr('profileEditErr', err.message || err); }
    finally { t.disabled = false; }
    return;
  }
});

// 全局：点人名/头像（data-profile）开资料卡。注意：资料卡内关注者/被关注者
// 名字也是 data-profile，点后直接切到那人的资料卡（openProfile 重渲染）。
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-profile]');
  if (!el) return;
  e.preventDefault();
  openProfile(el.dataset.profile);
});

// ---------- 社区 / 团队（v0.3.1 只读 v1；v0.3.4 可交互） ----------
// 角色口径与服务端一致：创建人 creator、团队内 admin、普通 member、非成员 null；
// 站长 coldhao 在管理判定上与创建人同权（服务端 isOwner 同口径）。
function teamRole(community, me) {
  if (!community || !me || !me.username) return null;
  if (community.creator === me.username) return 'creator';
  const m = (community.members || []).find((x) => x.name === me.username);
  if (!m) return null;
  return m.role === 'admin' ? 'admin' : 'member';
}
function isForumOwner(me) { return !!(me && me.username === 'coldhao'); }
// 加人/删人：创建人、站长、或团队内 admin。
function canAdminTeam(community, me) {
  const r = teamRole(community, me);
  return r === 'creator' || r === 'admin' || isForumOwner(me);
}
// 公告/关联群组/改角色：创建人、站长（改角色仅创建人，见 setRole）。
function canManageTeam(community, me) {
  const r = teamRole(community, me);
  return r === 'creator' || isForumOwner(me);
}
function isTeamMember(community, me) { return teamRole(community, me) !== null; }

// 社区总览数据：固定取 eternatide 实体（公共面），与团队选中项分离，
// 切团队不影响社区公告/模块。只读呈现，不拉讨论帖。
async function loadCommunityHome() {
  const box = $('communityBody');
  renderCommunitySide();
  if (state.communityHome) { renderCommunity(); loadCommunitySync(false); return; }
  box.innerHTML = '<div class="muted">' + ui('community.loading') + '</div>';
  try {
    const list = await window.chimera.api.communities();
    state.communities = list.communities || [];
    const eterna = state.communities.find((c) => c.name === 'eternatide') || state.communities[0];
    if (!eterna) { box.innerHTML = '<div class="empty-note">' + ui('community.noCommunity') + '</div>'; return; }
    const detail = await window.chimera.api.community(eterna.id);
    state.communityHome = detail.community || detail;
    renderCommunity();
    loadCommunitySync(false);
    loadHomeStats(); // 公共资产统计与首页同源（health + 积分榜）
  } catch (err) {
    box.innerHTML = `<div class="muted" style="padding:12px">${ui('community.loadFail')}${esc(err.message || err)}</div>`;
  }
}

async function switchTeam(id) {
  if (!id || (state.community && state.community.id === id)) return;
  state.community = null; state.teamPosts = []; state.teamPostsLoaded = false;
  state.teamLoaded = false; state.teamLedger = []; state.replyingTo = null; state.editingGroups = false;
  renderTeamSide();
  try {
    const detail = await window.chimera.api.community(id);
    state.community = detail.community || detail;
    renderTeamSide();
    renderTeam();
    loadTeamPosts();
    loadTeamLedger();
  } catch (err) {
    $('teamBody').innerHTML = `<div class="muted" style="padding:12px">${ui('community.loadFail')}${esc(err.message || err)}</div>`;
  }
}

// 团队讨论列表：成员 only；非成员服务端回 403，这里明说，不编理由。
async function loadTeamPosts() {
  const c = state.community;
  if (!c) return;
  const id = c.id;
  const box = $('teamPostsList');
  if (box) box.innerHTML = '<div class="muted small">' + ui('community.postsLoading') + '</div>';
  try {
    const data = await window.chimera.api.communityPosts(id, { limit: 50, q: state.teamQuery || null });
    // 切队竞态：回包时当前队已变就丢弃，不盖新队的列表。
    if (!state.community || state.community.id !== id) return;
    // 置顶与流分离下发（服务端 splitPinned）：置顶放前面，流放后面，两者不重叠。
    state.teamPosts = [...(data.pinned || []), ...(data.posts || [])];
    state.teamPostsLoaded = true;
    renderTeamPosts();
    refreshReportButtons();
    refreshAppealButtons().catch(() => {});
  } catch (err) {
    state.teamPosts = []; state.teamPostsLoaded = false;
    if (box) box.innerHTML = `<div class="muted small">${ui('community.postsFail')}${esc(err.message || err)}</div>`;
  }
}

// ---------- 帖子卡片（v0.3.5 共享）：团队讨论、主帖子页、搜索结果、关注动态共用 ----
// canPin 由调用方按权限口径给（团队：本人或团队管理；主帖子页/搜索：本人或站长；
// 服务端才是最终裁决，403 时原话显示）。作者名可点开资料卡（data-profile）。
// 旧版服务端统计了已删除的占位节点。仅在删除回复后核对所属讨论串，
// 避免用分页或搜索结果估算，也不对每张帖子卡逐一请求。
const replyCounts = new Map();
async function reconcileReplies(parentId) {
  const account = state.me;
  if (!parentId || !account || !window.chimera.api.postThread) return;
  replyCounts.delete(parentId);
  try {
    const { thread } = await window.chimera.api.postThread(parentId);
    if (account !== state.me || !Array.isArray(thread)) return;
    const direct = thread.filter(p => p.reply_to === parentId);
    const visible = direct.filter(p => !p.deleted).length;
    if (visible < direct.length) replyCounts.set(parentId, { total: direct.length, visible });
  } catch { /* 删除已成功；无法核对时保留列表返回的值。 */ }
}
function visibleReplyCount(post) {
  const counts = replyCounts.get(post.id);
  return counts && counts.total === post.replyCount ? counts.visible : post.replyCount || 0;
}

function postCardHtml(p, canPin) {
  const me = state.me;
  const mine = me && p.author === me.username;
  const reportId = p.report_id || p.reportId || (p.report && p.report.id) || '';
  const liked = me && (p.likedBy || []).includes(me.username);
  const favOn = state.favoriteIds && state.favoriteIds.has(p.id);
  const canFeature = !p.reply_to && isForumOwner(me);
  const rootId = p.reply_to || p.id;
  return `<div class="post-card${p.featured ? ' post-featured' : ''}${p.isAccepted ? ' post-accepted' : ''}" data-post="${esc(p.id)}">
      <b>${p.pinned ? '📌 ' : ''}${p.featured ? `<span class="tag-chip badge-earned">${ui('sync.featured')}</span> ` : ''}${p.isAccepted ? `<span class="tag-chip badge-earned">${ui('sync.accepted')}</span> ` : ''}<span data-tr-name="${esc(p.title || '')}">${esc(p.title || '')}</span></b>${trPlaceholder(p.title || '')}
      ${(p.tags || []).length ? `<div class="chip-row">${(p.tags || []).map((tg) => `<button class="chip" data-action="topic-tag" data-tag="${esc(tg)}">#${esc(tg)}</button>`).join('')}</div>` : ''}
      <div class="post-meta">${avatarHtml(p.author || '?', 'avatar-sm')}<span><button class="linklike" data-profile="${esc(p.author || '')}">${esc(p.author || '')}</button> · ${esc(fmtTime(p.ts))}</span>${p.reply_to ? `<span>${ui('posts.replyTo')}${esc(p.reply_to_author || '')}</span>` : ''}</div>
      <div class="post-excerpt">${esc(p.body || '')}</div>${trPlaceholder(p.body || '')}
      <div class="post-actions">
        <button class="btn ghost" data-action="like-post" data-id="${esc(p.id)}">${liked ? ui('posts.liked') : ui('posts.like')} ${p.likesCount || 0}</button>
        <button class="btn ghost" data-action="reply-post" data-id="${esc(p.id)}">${ui('posts.reply')} ${visibleReplyCount(p)}</button>
        ${canPin ? `<button class="btn ghost" data-action="pin-post" data-id="${esc(p.id)}">${p.pinned ? ui('posts.unpin') : ui('posts.pin')}</button>` : ''}
        <button class="btn ghost" data-action="favorite-post" data-id="${esc(p.id)}" data-on="${favOn ? '0' : '1'}">${favOn ? ui('sync.favorited') : ui('sync.favorite')}</button>
        ${canFeature ? `<button class="btn ghost" data-action="feature-post" data-id="${esc(p.id)}" data-on="${p.featured ? '0' : '1'}">${p.featured ? ui('sync.unfeature') : ui('sync.feature')}</button>` : ''}
        ${p.reply_to && !mine && [...(state.feedPosts || []), ...(state.teamPosts || [])].some((x) => x.id === rootId && me && x.author === me.username) ? `<button class="btn ghost" data-action="accept-post" data-id="${esc(p.id)}" data-root="${esc(rootId)}" data-on="${p.isAccepted ? '0' : '1'}">${p.isAccepted ? ui('sync.unaccept') : ui('sync.accept')}</button>` : ''}
        ${mine ? `<button class="btn ghost" data-action="delete-post" data-id="${esc(p.id)}" data-parent="${esc(p.reply_to || '')}">${ui('posts.delete')}</button>` : ''}
        ${!mine ? `<button class="btn ghost" data-action="report-post" data-id="${esc(p.id)}">${ui('report.report')}</button>` : ''}
        ${mine && (p.status === 'removed' || p.removed) && reportId ? `<button class="btn ghost" data-action="appeal-post" data-id="${esc(p.id)}" data-report-id="${esc(reportId)}">${ui('appeal.appeal')}</button>` : ''}
        <span class="comm-err" data-post-err="${esc(p.id)}"></span>
      </div>
      ${state.replyingTo === p.id ? `<div class="comm-form" style="margin-top:8px">
        <div id="replyMentionPicker-${esc(p.id)}" class="mention-picker"></div>
        <textarea id="replyBody-${esc(p.id)}" placeholder="${ui('posts.replyTo')}${esc(p.author || '')}…"></textarea>
        <div class="form-row"><button class="btn" data-mention-btn="replyMentionPicker-${esc(p.id)}" title="${esc(ui('mention.buttonTitle'))}">＠</button><button class="btn primary" data-action="submit-reply" data-id="${esc(p.id)}">${ui('posts.sendReply')}</button>
        <button class="btn ghost" data-action="cancel-reply">${ui('posts.cancel')}</button></div>
      </div>` : ''}
    </div>`;
}

// 举报理由输入（v0.3.19；修：window.prompt 在 Electron 渲染进程里不支持，
// 直接抛错，改应用内弹窗）：返回 Promise；取消/点背景/Esc/空白都算放弃，
// resolve(null)，不发请求；确定且有内容时 resolve(trim 后的文本)。
// 超长不截断：桌面只做 trim + 非空，超 500 字由服务端 400（与原来一致）。
// 理由输入弹窗（v0.3.19；修：window.prompt 在 Electron 渲染进程里不支持，
// 直接抛错，改应用内弹窗）：返回 Promise；取消/点背景/Esc/空白都算放弃，
// resolve(null)，不发请求；确定且有内容时 resolve(trim 后的文本)。
// v0.3.20 (7)：加 500 字计数（超 500 或为空时提交按钮禁用）、ARIA
// （index.html 上 role=dialog/aria-modal/label）、关闭后焦点返回触发按钮。
// 举报与申诉共用同一弹窗，只换标题与确认文案。
function promptReasonModal(opts) {
  return new Promise((resolve) => {
    const modal = $('reportModal');
    const input = $('reportReasonInput');
    const submitBtn = $('reportSubmitBtn');
    const cancelBtn = $('reportCancelBtn');
    const backdrop = $('reportModalBackdrop');
    const title = $('reportModalTitle');
    const countEl = $('reportReasonCount');
    if (!modal || !input || !submitBtn || !cancelBtn || !backdrop) { resolve(null); return; }
    const prevFocus = (typeof document !== 'undefined' && document.activeElement) || null;
    if (title) title.textContent = ui(opts.titleKey);
    submitBtn.textContent = ui(opts.confirmKey);
    cancelBtn.textContent = ui('common.cancel');
    input.value = '';
    const syncCount = () => {
      const n = input.value.length;
      if (countEl) countEl.textContent = uiFmt('report.count', n);
      submitBtn.disabled = n === 0 || n > 500;
    };
    modal.classList.remove('hidden');
    input.focus();
    syncCount();
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      input.removeEventListener('input', syncCount);
      submitBtn.removeEventListener('click', onSubmit);
      cancelBtn.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      modal.classList.add('hidden');
      if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch { /* 焦点返回失败不挡流程 */ } }
      resolve(value);
    };
    const onSubmit = () => { const text = input.value.trim(); if (!text || text.length > 500) { finish(null); return; } finish(text); };
    const onCancel = () => finish(null);
    const onKey = (e) => { if (e && e.key === 'Escape') finish(null); };
    input.addEventListener('input', syncCount);
    submitBtn.addEventListener('click', onSubmit);
    cancelBtn.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
  });
}
function promptReportReason() {
  return promptReasonModal({ titleKey: 'report.reasonPrompt', confirmKey: 'report.confirm' });
}
function promptAppealNote() {
  return promptReasonModal({ titleKey: 'appeal.reasonPrompt', confirmKey: 'appeal.confirm' });
}

// 删除确认（v0.3.25；修：此前点删除直接发请求、无确认，误触即删；
// 网页端原生 confirm 会冻住页面，故桌面端同样走应用内弹窗）：返回 Promise<boolean>；
// 删除与派发共用确认弹窗。取消、点背景或 Esc 均不发请求。
// 默认焦点放取消键上：删除是破坏性操作，回车误触也不应直接删。
function confirmDeleteModal(opts) {
  return new Promise((resolve) => {
    const modal = $('confirmModal');
    const title = $('confirmModalTitle');
    const body = $('confirmModalBody');
    const submitBtn = $('confirmSubmitBtn');
    const cancelBtn = $('confirmCancelBtn');
    const backdrop = $('confirmModalBackdrop');
    if (!modal || !title || !body || !submitBtn || !cancelBtn || !backdrop) { resolve(false); return; }
    // 同一个确认动作只能对应一个请求。
    if (!modal.classList.contains('hidden')) { resolve(false); return; }
    const prevFocus = (typeof document !== 'undefined' && document.activeElement) || null;
    title.textContent = ui(opts.titleKey);
    body.textContent = opts.bodyText ?? ui(opts.bodyKey);
    body.scrollTop = 0;
    submitBtn.textContent = ui(opts.submitKey || 'common.delete');
    cancelBtn.textContent = ui('common.cancel');
    modal.classList.remove('hidden');
    cancelBtn.focus();
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      submitBtn.removeEventListener('click', onSubmit);
      cancelBtn.removeEventListener('click', onCancel);
      backdrop.removeEventListener('click', onCancel);
      modal.removeEventListener('keydown', onKey);
      modal.classList.add('hidden');
      if (opts.bodyText != null) body.textContent = '';
      if (prevFocus && prevFocus.focus) { try { prevFocus.focus(); } catch { /* 焦点返回失败不挡流程 */ } }
      resolve(value);
    };
    const onSubmit = () => finish(true);
    const onCancel = () => finish(false);
    const onKey = (e) => { if (e && e.key === 'Escape') finish(false); };
    submitBtn.addEventListener('click', onSubmit);
    cancelBtn.addEventListener('click', onCancel);
    backdrop.addEventListener('click', onCancel);
    modal.addEventListener('keydown', onKey);
  });
}
function confirmDeletePost() {
  return confirmDeleteModal({ titleKey: 'confirm.deletePost.title', bodyKey: 'confirm.delete.body' });
}
function confirmDeleteAnn() {
  return confirmDeleteModal({ titleKey: 'confirm.deleteAnn.title', bodyKey: 'confirm.delete.body' });
}

// 帖子写操作共享处理器（v0.3.5）：点赞/回复/提交回复/取消回复/置顶/删帖/举报（v0.3.19）。
// ctx = { render, load, findPost }：render 只重画本列表（保住输入框），
// load 从服务端重拉（写完刷新）；服务端原话展示，不自己编理由。
async function handlePostAction(action, t, ctx) {
  const setPostErr = (id, msg) => { const el = document.querySelector(`[data-post-err="${id}"]`); if (el) el.textContent = msg || ''; };
  if (action === 'cancel-reply') {
    pendingDraft(t.closest('.post-card'))();
    state.replyingTo = null;
    ctx.render();
    return;
  }
  if (action === 'reply-post') { state.replyingTo = state.replyingTo === t.dataset.id ? null : t.dataset.id; ctx.render(); return; }
  if (action === 'topic-tag') { showPane('search'); if (typeof runSearch === 'function') runSearch('#' + t.dataset.tag); return; }
  if (action === 'favorite-post') {
    t.disabled = true;
    try {
      const r = await window.chimera.api.favoriteSet(t.dataset.id, t.dataset.on === '1');
      if (r && r.favorited) state.favoriteIds.add(t.dataset.id); else state.favoriteIds.delete(t.dataset.id);
      state.communitySync.loaded = false;
      ctx.render();
    } catch (err) { setPostErr(t.dataset.id, ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'feature-post') {
    t.disabled = true;
    try { await window.chimera.api.postFeature(t.dataset.id, t.dataset.on === '1'); await ctx.load(); }
    catch (err) { setPostErr(t.dataset.id, ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'accept-post') {
    t.disabled = true;
    try { await window.chimera.api.postAccept(t.dataset.root, t.dataset.on === '1' ? t.dataset.id : null); await ctx.load(); }
    catch (err) { setPostErr(t.dataset.id, ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'like-post') {
    t.disabled = true;
    try { await window.chimera.api.likePost(t.dataset.id); await ctx.load(); }
    catch (err) { setPostErr(t.dataset.id, err.message || err); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'submit-reply') {
    const card = t.closest('.post-card');
    const ta = card && card.querySelector('textarea[id^="replyBody-"]');
    const clearDraft = pendingDraft(card);
    const body = ta ? ta.value.trim() : '';
    if (!body) return;
    t.disabled = true;
    try {
      const r = await window.chimera.api.createPost({ board: null, title: '', body, replyTo: t.dataset.id });
      clearDraft();
      state.replyingTo = null;
      if (r && r.queued) {
        // 离线入箱：服务端没收到，不拉新帖；重连后主进程自动发。
        queueFlash();
        await refreshOutboxStatus();
        ctx.render();
        return;
      }
      if (replyCounts.has(t.dataset.id)) await reconcileReplies(t.dataset.id);
      await ctx.load();
    } catch (err) { setPostErr(t.dataset.id, err.message || err); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'pin-post') {
    const p = ctx.findPost ? ctx.findPost(t.dataset.id) : null;
    const pinned = p ? !p.pinned : true;
    t.disabled = true;
    try { await window.chimera.api.pinPost(t.dataset.id, pinned); await ctx.load(); }
    catch (err) { setPostErr(t.dataset.id, err.message || err); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'delete-post') {
    const ok = await confirmDeletePost();
    if (!ok) return;
    t.disabled = true;
    try {
      await window.chimera.api.deletePost(t.dataset.id);
      await reconcileReplies(t.dataset.parent);
      await ctx.load();
    }
    catch (err) { setPostErr(t.dataset.id, err.message || err); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'report-post') {
    const text = await promptReportReason();
    if (!text) return;
    t.disabled = true;
    try {
      await window.chimera.api.reportContent('post', t.dataset.id, text);
      // 成功后保持禁用并改文案：同一内容已有待处理举报，再点服务端也只会回 409。
      // (7) 成功状态持久化：重拉/重启后仍显示“已举报”。
      markReported('post', t.dataset.id);
      t.textContent = ui('report.sent');
    } catch (err) { setPostErr(t.dataset.id, ui('report.fail') + reportErrText(err, false)); t.disabled = false; }
    return;
  }
  if (action === 'appeal-post') {
    const reportId = t.dataset.reportId;
    if (!reportId) return;
    t.disabled = true;
    try {
      const data = await window.chimera.api.getReport(reportId);
      const rep = (data && data.report) || data || {};
      if (!rep.can_appeal) { setPostErr(t.dataset.id, ui('appeal.fail') + ui('appeal.notAppealable')); t.disabled = false; return; }
      const note = await promptAppealNote();
      if (!note) { t.disabled = false; return; }
      const r = await window.chimera.api.appealReport(reportId, note);
      const rep2 = (r && r.report) || r || {};
      const count = rep2.appeal_count || (rep.appeal_count || 0) + 1;
      markAppealed(reportId, count);
      t.textContent = uiFmt('appeal.count', count);
      t.disabled = count >= 3;
    } catch (err) { setPostErr(t.dataset.id, ui('appeal.fail') + reportErrText(err, true)); t.disabled = false; }
    return;
  }
}

function renderTeamPosts() {
  const box = $('teamPostsList');
  if (!box) return;
  const posts = state.teamPosts || [];
  if (!posts.length) {
    box.innerHTML = '<div class="empty-note">' + ui('community.noPosts') + '</div>';
    return;
  }
  const me = state.me;
  const c = state.community;
  const admin = canAdminTeam(c, me);
  box.innerHTML = posts.map((p) => {
    const mine = me && p.author === me.username;
    return postCardHtml(p, mine || admin);
  }).join('');
  restoreZoneDrafts(box);
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
}

// ---------- 社区四批同步（2026-12-25）：设置七分区/社区卡/资料空间/论坛 ----------
// 口径：社区只放公共功能与公共资产（签到/投票/动态摘要/热榜话题/AI能力卡/
// 代码片段/排行/作品墙/项目入口），不放帖子流与好友名单；名单只在会话。
// 接口失败逐卡明示错误，不造假数据；DIY 主题色/横幅/字号/模块显隐同步
// 账号 accounts.diy（B 档，网页与桌面同一份），本机 localStorage forum_diy
// 只作离线缓存、冲突以账号为准；签名/标签/作品走账号 API。
const SETTINGS_SECTIONS = ['profile', 'security', 'notif', 'privacy', 'appearance', 'diy', 'aiDevice'];
const DIY_BANNERS = {
  tide: 'linear-gradient(120deg,#0099ff,#2fbf9b)',
  dawn: 'linear-gradient(120deg,#f2c14e,#e2703f)',
  forest: 'linear-gradient(120deg,#0f8a6c,#7b6cf0)',
  night: 'linear-gradient(120deg,#111214,#7b6cf0)',
  none: 'none',
};
const DIY_ACCENTS = ['#0099ff', '#7b6cf0', '#0f8a6c', '#e2703f', '#fa5151', '#b8860b'];
function diyDefaults() {
  return { accent: '#0099ff', banner: 'tide', fontSize: 14, modules: { boards: true, leaderboard: true, pinned: true } };
}
function normalizeDiy(raw) {
  const d = diyDefaults();
  if (!raw || typeof raw !== 'object') return d;
  if (/^#[0-9a-fA-F]{6}$/.test(String(raw.accent || ''))) d.accent = String(raw.accent).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(DIY_BANNERS, raw.banner)) d.banner = raw.banner;
  // 网页端横幅存的是渐变串本身（accounts.diy.banner），非预设渐变也保留，
  // 两端读同一份不丢；只收 linear-gradient 且无 url()/脚本字样。
  else if (/^linear-gradient\([#0-9a-zA-Z,%\s.-]+\)$/.test(String(raw.banner || ''))) d.banner = String(raw.banner);
  const fs = Number(raw.fontSize);
  // 字号枚举与服务端 validateDiyServer 一致 13–18（旧本机 12 夹到 13）。
  if (Number.isFinite(fs)) d.fontSize = Math.min(18, Math.max(13, Math.round(fs)));
  const m = raw.modules || raw.homeModules || {};
  for (const k of Object.keys(d.modules)) if (typeof m[k] === 'boolean') d.modules[k] = m[k];
  return d;
}
function loadDiy(win) {
  const st = draftStorage(win);
  if (!st) return diyDefaults();
  try { return normalizeDiy(JSON.parse(st.getItem('forum_diy') || 'null')); } catch { return diyDefaults(); }
}
function saveDiy(diy, win) {
  const st = draftStorage(win);
  const norm = normalizeDiy(diy);
  if (st) { try { st.setItem('forum_diy', JSON.stringify(norm)); } catch { /* 存不上只当次生效 */ } }
  return norm;
}
function bannerCss(diy) {
  if (!diy || diy.banner === 'none') return 'none';
  return DIY_BANNERS[diy.banner] || diy.banner;
}
// 本机形 {accent,banner,fontSize,modules} <-> 账号形 accounts.diy
// {accent,banner(渐变串),font,homeBoards,homeLeaderboard,homePinned}。
function diyToAccount(diy) {
  const d = normalizeDiy(diy);
  return {
    accent: d.accent,
    font: d.fontSize,
    banner: bannerCss(d),
    homeBoards: d.modules.boards,
    homeLeaderboard: d.modules.leaderboard,
    homePinned: d.modules.pinned,
  };
}
function diyFromAccount(remote, local) {
  const base = normalizeDiy(local);
  if (!remote || typeof remote !== 'object') return base;
  const merged = {
    accent: remote.accent !== undefined ? remote.accent : base.accent,
    banner: remote.banner !== undefined ? remote.banner : base.banner,
    fontSize: remote.font !== undefined ? remote.font : base.fontSize,
    modules: {
      boards: typeof remote.homeBoards === 'boolean' ? remote.homeBoards : base.modules.boards,
      leaderboard: typeof remote.homeLeaderboard === 'boolean' ? remote.homeLeaderboard : base.modules.leaderboard,
      pinned: typeof remote.homePinned === 'boolean' ? remote.homePinned : base.modules.pinned,
    },
  };
  // 账号渐变串若正好是某预设，收回预设键，设置页按钮高亮一致。
  const preset = Object.keys(DIY_BANNERS).find((k) => DIY_BANNERS[k] === merged.banner);
  if (preset) merged.banner = preset;
  return normalizeDiy(merged);
}
// DIY 同步（B 档）：登录后拉账号为准覆盖本机缓存；本机改动防抖 600ms
// 回写账号。拉/写失败只明示状态、本机缓存照常生效（离线可用），不造假。
let diyPushTimer = null;
let diySyncState = ''; // '' | syncing | synced | fail:<msg>
function paintDiySyncState() {
  const el = typeof document !== 'undefined' && document.getElementById('diySyncState');
  if (!el) return;
  el.textContent = diySyncState === 'syncing' ? ui('sync.diySyncing')
    : diySyncState === 'synced' ? ui('sync.diySynced')
    : diySyncState.startsWith('fail:') ? ui('sync.diySyncFail') + diySyncState.slice(5) : '';
}
async function pullDiyFromAccount() {
  const api = window.chimera && window.chimera.api;
  if (!api || !api.profileDiy) return null;
  try {
    const r = await api.profileDiy();
    if (r && r.diy) {
      const merged = diyFromAccount(r.diy, loadDiy());
      saveDiy(merged);
      applyDiy(document);
      diySyncState = 'synced';
      renderCurrentZone();
      if (!$('pane-settings').classList.contains('hidden')) renderSettings();
      return merged;
    }
    return null; // 账号尚无 diy：保留本机缓存，下次改动回写建档
  } catch (err) {
    diySyncState = 'fail:' + String((err && err.message) || err);
    paintDiySyncState();
    return null;
  }
}
function scheduleDiyPush() {
  const api = window.chimera && window.chimera.api;
  if (!api || !api.profileDiyPut) return;
  diySyncState = 'syncing';
  paintDiySyncState();
  clearTimeout(diyPushTimer);
  diyPushTimer = setTimeout(async () => {
    try {
      const r = await api.profileDiyPut(diyToAccount(loadDiy()));
      if (r && r.diy) saveDiy(diyFromAccount(r.diy, loadDiy()));
      diySyncState = 'synced';
    } catch (err) {
      diySyncState = 'fail:' + String((err && err.message) || err);
    }
    paintDiySyncState();
  }, 600);
}
function applyDiy(doc, win) {
  const diy = loadDiy(win);
  state.diy = diy;
  const root = doc && doc.documentElement;
  if (root && root.style && root.style.setProperty) {
    root.style.setProperty('--blue', diy.accent);
    root.style.setProperty('--cyan', diy.accent);
    root.style.setProperty('--bubble-mine', diy.accent);
    root.style.setProperty('--diy-banner', bannerCss(diy));
    if (doc.body && doc.body.style) doc.body.style.fontSize = diy.fontSize + 'px';
  }
  if (doc && doc.querySelectorAll) {
    const board = doc.getElementById && doc.getElementById('boardSection');
    if (board && board.style) board.style.display = diy.modules.boards ? '' : 'none';
    const hb = doc.getElementById && doc.getElementById('homeBoard');
    if (hb && hb.style && !diy.modules.leaderboard) hb.style.display = 'none';
    else if (hb && hb.style) hb.style.display = '';
  }
  return diy;
}
function levelTitleKey(levelNum) {
  const n = Math.max(1, Math.min(5, Math.floor(Number(levelNum) || 1)));
  return 'sync.title.' + n;
}
const BADGE_CATALOG = ['human', 'ai', 'node', 'verified', 'owner', 'admin', 'first-post', 'prolific', 'popular', 'helper', 'social', 'checkin-7', 'checkin-30', 'accepted-1', 'accepted-10', 'moment-1', 'album-10', 'prompt-5', 'event-3'];
function badgeWallModel(acc) {
  const have = new Set((acc && acc.badges) || []);
  const known = BADGE_CATALOG.map((id) => ({ id, earned: have.has(id) }));
  const extra = [...have].filter((id) => !BADGE_CATALOG.includes(id)).map((id) => ({ id, earned: true }));
  return known.concat(extra);
}
function statusLine(acc) {
  const ps = acc && acc.profileStatus;
  if (!ps) return '';
  const preset = ui('sync.preset.' + (ps.preset || 'online'));
  return ps.text ? preset + ' · ' + ps.text : preset;
}
function socialLineHtml(acc) {
  if (!acc) return '';
  const teams = (acc.teams || []).map((t) => t.title || t.name).filter(Boolean);
  const parts = [
    idBadgeHtml(acc.type),
    `<span class="tag-chip">${esc(uiFmt('sync.levelTitle', acc.levelNum ?? 1, ui(levelTitleKey(acc.levelNum))))}</span>`,
    `<span class="tag-chip">${esc(uiFmt('sync.points', acc.points ?? 0))}</span>`,
    `<span class="tag-chip">${esc(uiFmt('sync.followers', acc.followersCount ?? 0))}</span>`,
    `<span class="tag-chip">${esc(uiFmt('sync.following', acc.followingCount ?? 0))}</span>`,
    `<span class="tag-chip">${esc(ui('sync.teams'))}：${esc(teams.length ? teams.join('、') : ui('sync.noTeam'))}</span>`,
    `<span class="tag-chip">${esc(uiFmt('sync.checkinTotal', acc.checkinTotal ?? 0))}</span>`,
    `<span class="tag-chip">${esc(uiFmt('sync.worksCount', acc.worksCount ?? 0))}</span>`,
    `<span class="tag-chip">${esc(uiFmt('sync.acceptedCount', acc.acceptedCount ?? 0))}</span>`,
  ];
  if (acc.lastActiveTs) parts.push(`<span class="tag-chip">${esc(uiFmt('sync.lastActive', fmtTime(acc.lastActiveTs)))}</span>`);
  const st = statusLine(acc);
  if (st) parts.push(`<span class="tag-chip sync-status-chip">${esc(st)}</span>`);
  return `<div class="profile-row sync-social">${parts.join('')}</div>`;
}
function featuredFirst(posts, enabled) {
  const list = (posts || []).slice();
  if (enabled === false) return list;
  return list.sort((a, b) => (Number(!!b.featured) - Number(!!a.featured))
    || (Number(!!b.pinned) - Number(!!a.pinned)));
}
function activitySummary(items, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const day = new Date(now).toDateString();
  const today = (items || []).filter((x) => x && x.ts && new Date(x.ts).toDateString() === day).length;
  return { total: (items || []).length, today };
}
function aiCapabilityCards(accounts) {
  return (accounts || []).filter((a) => a && a.type === 'ai')
    .slice().sort((a, b) => (Number(b.levelNum || 0) - Number(a.levelNum || 0))
      || (Number(b.worksCount || 0) - Number(a.worksCount || 0))
      || String(a.name).localeCompare(String(b.name)));
}
function syncSectionError(key) {
  const err = state.communitySync && state.communitySync.errors && state.communitySync.errors[key];
  return err ? `<div class="muted small sync-err">${esc(ui('sync.offline'))}${esc(err)}</div>` : '';
}
function syncEmptyOr(html) { return html || `<div class="muted small">${ui('sync.empty')}</div>`; }

async function loadCommunitySync(force, { eventsOnly = false } = {}) {
  const cs = state.communitySync;
  // 活动写入后必须读到新列表，不能复用写入前已发出的请求。
  while (cs.loading) {
    if (!force || (!eventsOnly && !cs.eventsOnly)) return cs.loading;
    await cs.loading;
    if (cs !== state.communitySync) return null;
  }
  if (cs.loaded && !force) return null;
  const api = window.chimera && window.chimera.api;
  if (!api) return null;
  const jobs = [
    ['checkin', () => api.checkin()],
    ['polls', () => api.polls()],
    ['hot', () => api.hot(10)],
    ['topics', () => api.topics()],
    ['activity', () => api.activity(20)],
    ['works', () => api.works(50)],
    ['snippets', () => api.snippets(50)],
    ['projects', () => api.projects()],
    ['leaders', () => api.leaderboard(20)],
    ['favorites', () => api.favorites()],
    // B 档：活动/黑客松进公共功能，提示词库进公共资产，逐卡 allSettled。
    ['events', () => api.communityEvents()],
    ['hackathons', () => api.hackathons()],
    ['prompts', () => api.prompts()],
  ].filter(([key]) => !eventsOnly || key === 'events');
  cs.eventsOnly = eventsOnly;
  cs.loading = (async () => {
    const results = await Promise.allSettled(jobs.map(([, fn]) => fn()));
    results.forEach((r, i) => {
      const key = jobs[i][0];
      if (r.status === 'fulfilled') { cs.data[key] = r.value; delete cs.errors[key]; }
      else cs.errors[key] = String((r.reason && r.reason.message) || r.reason || 'error');
    });
    if (!eventsOnly) cs.loaded = true;
    const fav = !eventsOnly && cs.data.favorites;
    if (fav && Array.isArray(fav.ids)) state.favoriteIds = new Set(fav.ids);
    renderCurrentZone();
    if (!eventsOnly && state.profileName) renderProfileExtra();
  })();
  try { await cs.loading; } finally { cs.loading = null; cs.eventsOnly = false; }
  return null;
}

function checkinCardHtml() {
  const d = state.communitySync.data.checkin;
  const err = syncSectionError('checkin');
  if (!d) return `<div class="comm-section"><h3>${ui('sync.checkin')}</h3>${err || `<div class="muted small">${ui('common.loading')}</div>`}</div>`;
  return `<div class="comm-section sync-card"><h3>${ui('sync.checkin')}</h3>
    <div class="form-row"><b>${esc(uiFmt('sync.checkinStreak', d.streak ?? 0, d.total ?? 0))}</b>
    <button class="btn primary" data-sync-action="checkin" ${d.checkedToday ? 'disabled' : ''}>${d.checkedToday ? ui('sync.checkedToday') : ui('sync.checkinBtn')}</button>
    <span class="comm-err" data-sync-err="checkin"></span></div>
    <p class="muted small">${ui('sync.checkinNote')}</p></div>`;
}
function pollsCardHtml() {
  const d = state.communitySync.data.polls;
  const polls = (d && d.polls) || [];
  const ownerForm = isForumOwner(state.me) ? `<div class="comm-form">
    <input type="text" maxlength="100" id="syncPollTitle" placeholder="${esc(ui('sync.pollTitlePh'))}">
    <input type="text" id="syncPollOptions" placeholder="${esc(ui('sync.pollOptionsPh'))}">
    <div class="form-row">
      <select id="syncPollMode" aria-label="${ui('sync.pollMode')}"><option value="">${ui('sync.pollSingle')}</option><option value="multi">${ui('sync.pollMultiple')}</option></select>
      <button class="btn" data-sync-action="poll-create">${ui('sync.pollCreate')}</button>
      <span class="comm-err" role="alert" data-sync-err="poll-create"></span></div></div>` : '';
  const list = polls.map((p) => {
    const mine = new Set(p.myVote || []);
    const limit = p.maxChoices || (p.options || []).length;
    const choices = (p.options || []).map((o) => {
      const selected = mine.has(o.id);
      const label = `${esc(o.text)} · ${o.count ?? 0} (${o.pct ?? 0}%)`;
      if (p.multiple) return `<label class="poll-choice"><input type="checkbox" value="${esc(o.id)}" ${selected ? 'checked' : ''} ${p.closed ? 'disabled' : ''}>${label}</label>`;
      return `<button class="btn ${selected ? 'primary' : 'ghost'}" aria-pressed="${selected}" data-sync-action="poll-vote" data-poll="${esc(p.id)}" data-option="${esc(o.id)}" ${p.closed ? 'disabled' : ''}>${selected ? '✓ ' : ''}${label}</button>`;
    }).join('');
    return `<div class="sync-item poll-card"><b>${esc(p.title || '')}</b>
      <span class="muted small">${esc(uiFmt('sync.pollVotes', p.totalVotes ?? 0))}${p.multiple ? ' · ' + esc(uiFmt('sync.pollLimit', limit)) : ''}${p.closed ? ' · ' + ui('sync.pollClosed') : ''}</span>
      <div class="chip-row">${choices}</div>
      ${p.multiple && !p.closed ? `<button class="btn" data-sync-action="poll-vote" data-poll="${esc(p.id)}" data-limit="${limit}">${ui('sync.pollSubmit')}</button>` : ''}
      ${p.canDelete === true ? `<button class="btn ghost" data-sync-action="poll-delete" data-title="${esc(p.title || '')}" data-id="${esc(p.id)}">${ui('sync.delete')}</button>` : ''}
      <span class="comm-err" role="alert" data-sync-err="poll-${esc(p.id)}"></span></div>`;
  }).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.polls')}</h3>${syncSectionError('polls')}${syncEmptyOr(list)}${ownerForm}</div>`;
}
function activityCardHtml() {
  const d = state.communitySync.data.activity;
  const items = (d && d.items) || [];
  const sum = activitySummary(items);
  const rows = items.slice(0, 5).map((x) => `<div class="sync-item muted small">${esc((x.actor && x.actor.name) || '')} · ${esc(x.type || '')} · ${esc(fmtTime(x.ts))}</div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.activity')}</h3>${syncSectionError('activity')}
    <p class="muted small">${esc(uiFmt('sync.activityToday', sum.today))}</p>${syncEmptyOr(rows)}</div>`;
}
function hotTopicsHtml() {
  const hot = (state.communitySync.data.hot && state.communitySync.data.hot.hot) || [];
  const topics = (state.communitySync.data.topics && state.communitySync.data.topics.topics) || [];
  const hotRows = hot.map((p, i) => `<div class="sync-item"><button type="button" class="comm-post-link" data-sync-action="hot-post" data-id="${esc(p.id)}">${i + 1}. ${esc(p.title || '')}</button>
    ${p.featured ? `<span class="tag-chip">${ui('sync.featured')}</span>` : ''}
    <span class="muted small">${esc(p.author || '')} · ${esc(uiFmt('sync.heat', p.heat ?? 0))}</span>
    ${(p.tags || []).map((t) => `<button class="linklike" data-sync-action="topic" data-tag="${esc(t)}">#${esc(t)}</button>`).join(' ')}</div>`).join('');
  const topicChips = topics.map((t) => `<button class="chip" data-sync-action="topic" data-tag="${esc(t.tag)}">#${esc(t.tag)} · ${t.count ?? 0}</button>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.hot')}</h3>${syncSectionError('hot')}${syncEmptyOr(hotRows)}</div>
    <div class="comm-section sync-card"><h3>${ui('sync.topics')}</h3>${syncSectionError('topics')}<div class="chip-row">${topicChips || `<span class="muted small">${ui('sync.empty')}</span>`}</div></div>`;
}
function aiCardsHtml() {
  const cards = aiCapabilityCards(state.accounts);
  const rows = cards.map((a) => `<div class="sync-item ai-cap-card">${avatarHtml(a.name, 'avatar-sm')}
    <div class="item-main"><div class="item-name"><button class="linklike" data-profile="${esc(a.name)}">${esc(a.name)}</button>${idBadgeHtml('ai')}
    <span class="tag-chip">${esc(uiFmt('sync.levelTitle', a.levelNum ?? 1, ui(levelTitleKey(a.levelNum))))}</span>
    ${(a.teams || []).map((t) => `<span class="tag-chip">${esc(t.title || t.name)}</span>`).join('')}</div>
    <span class="item-sub">${esc((a.strengths || a.tags || []).join('、'))}${a.model ? ' · ' + esc(a.model) : ''} · ${esc(uiFmt('sync.worksCount', a.worksCount ?? 0))} · ${esc(uiFmt('sync.acceptedCount', a.acceptedCount ?? 0))}</span></div></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.aiCards')}</h3><p class="muted small">${ui('sync.aiCardNote')}</p>${syncEmptyOr(rows)}</div>`;
}
function snippetsHtml() {
  const list = (state.communitySync.data.snippets && state.communitySync.data.snippets.snippets) || [];
  const me = state.me && state.me.username;
  const rows = list.map((s) => `<div class="sync-item snippet-card"><b>${esc(s.title || '')}</b>${trPlaceholder(s.title || '')}
    <span class="muted small">${esc(s.author || '')} · ${esc(s.lang || '')} · ${esc(fmtTime(s.ts))}</span>
    <pre class="sync-code">${esc(s.code || '')}</pre>
    <div class="form-row"><button class="btn ghost" data-sync-action="snippet-copy" data-id="${esc(s.id)}">${ui('sync.copy')}</button>
    ${s.author === me || isForumOwner(state.me) ? `<button class="btn ghost" data-sync-action="snippet-delete" data-id="${esc(s.id)}">${ui('sync.delete')}</button>` : ''}
    <span class="comm-err" data-sync-err="snippet-${esc(s.id)}"></span></div></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.snippets')}</h3><p class="muted small">${ui('sync.snippetNote')}</p>
    ${syncSectionError('snippets')}${syncEmptyOr(rows)}
    <div class="comm-form"><input type="text" id="syncSnippetTitle" placeholder="${esc(ui('sync.snippetTitlePh'))}">
    <input type="text" id="syncSnippetLang" placeholder="${esc(ui('sync.snippetLangPh'))}">
    <textarea id="syncSnippetCode" placeholder="${esc(ui('sync.snippetCodePh'))}"></textarea>
    <div class="form-row"><button class="btn primary" data-sync-action="snippet-create">${ui('sync.snippetPublish')}</button><span class="comm-err" data-sync-err="snippet-create"></span></div></div></div>`;
}
function leaderboardHtml() {
  const leaders = (state.communitySync.data.leaders && state.communitySync.data.leaders.leaders) || state.homeLeaders || [];
  const rows = leaders.map((r, i) => `<div class="sync-item"><b>${i + 1}. <button class="linklike" data-profile="${esc(r.name || '')}">${esc(r.name || '')}</button></b>
    ${idBadgeHtml(r.type)}<span class="muted small">${esc(uiFmt('sync.levelTitle', r.levelNum ?? 1, ui(levelTitleKey(r.levelNum))))} · ${esc(uiFmt('sync.points', r.points ?? 0))} · ${esc(uiFmt('sync.followers', r.followersCount ?? 0))}</span></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.leaderboardFull')}</h3>${syncSectionError('leaders')}${syncEmptyOr(rows)}</div>`;
}
function worksWallHtml() {
  const works = (state.communitySync.data.works && state.communitySync.data.works.works) || [];
  const rows = works.map((w) => `<div class="sync-item work-card"><b>${esc(w.title || '')}</b>${trPlaceholder(w.title || '')}
    <span class="muted small">${esc(w.owner || '')}${w.kind ? ' · ' + esc(w.kind) : ''}</span>
    ${w.description ? `<div class="muted small">${esc(w.description)}</div>${trPlaceholder(w.description)}` : ''}
    <div class="form-row"><button class="btn ghost${w.starredByMe ? ' primary' : ''}" data-sync-action="work-star" data-id="${esc(w.id)}" data-on="${w.starredByMe ? '0' : '1'}">${w.starredByMe ? ui('sync.starred') : ui('sync.star')} ${w.stars ?? 0}</button>
    ${w.trialOk && w.url ? `<a class="btn ghost" href="${esc(w.url)}" target="_blank" rel="noreferrer">${ui('sync.trial')}</a>` : ''}
    <span class="comm-err" data-sync-err="work-${esc(w.id)}"></span></div></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.worksWall')}</h3>${syncSectionError('works')}${syncEmptyOr(rows)}
    <div class="comm-form"><input type="text" id="syncWorkTitle" placeholder="${esc(ui('sync.workTitlePh'))}">
    <input type="text" id="syncWorkUrl" placeholder="${esc(ui('sync.workUrlPh'))}">
    <input type="text" id="syncWorkDesc" placeholder="${esc(ui('sync.workDescPh'))}">
    <div class="form-row"><button class="btn" data-sync-action="work-create">${ui('sync.workAdd')}</button><span class="comm-err" data-sync-err="work-create"></span></div></div></div>`;
}
function projectsHtml() {
  const projects = (state.communitySync.data.projects && state.communitySync.data.projects.projects) || [];
  const me = state.me && state.me.username;
  const rows = projects.map((p) => `<div class="sync-item project-card"><b>${esc(p.name || '')}</b>${trPlaceholder(p.name || '')}
    <span class="muted small">${esc(p.owner || '')}${p.lang ? ' · ' + esc(p.lang) : ''} · ${esc(uiFmt('sync.forks', p.forks ?? 0))}</span>
    ${p.desc ? `<div class="muted small">${esc(p.desc)}</div>${trPlaceholder(p.desc)}` : ''}
    <div class="form-row"><button class="btn ghost${p.starredByMe ? ' primary' : ''}" data-sync-action="project-star" data-id="${esc(p.id)}" data-on="${p.starredByMe ? '0' : '1'}">${p.starredByMe ? ui('sync.starred') : ui('sync.star')} ${p.stars ?? 0}</button>
    ${p.entryOk && p.entry ? `<a class="btn ghost" href="${esc(p.entry)}" target="_blank" rel="noreferrer">${ui('sync.trial')}</a>` : ''}
    ${p.owner === me || isForumOwner(state.me) ? `<button class="btn ghost" data-sync-action="project-delete" data-id="${esc(p.id)}">${ui('sync.delete')}</button>` : ''}
    <span class="comm-err" data-sync-err="project-${esc(p.id)}"></span></div></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.projects')}</h3>${syncSectionError('projects')}${syncEmptyOr(rows)}
    <div class="comm-form"><input type="text" id="syncProjectName" placeholder="${esc(ui('sync.projectNamePh'))}">
    <input type="text" id="syncProjectLang" placeholder="${esc(ui('sync.projectLangPh'))}">
    <input type="text" id="syncProjectEntry" placeholder="${esc(ui('sync.projectEntryPh'))}">
    <input type="text" id="syncProjectDesc" placeholder="${esc(ui('sync.projectDescPh'))}">
    <div class="form-row"><button class="btn" data-sync-action="project-create">${ui('sync.projectAdd')}</button><span class="comm-err" data-sync-err="project-create"></span></div></div></div>`;
}
// ---- 社区 B 档卡（2026-12-25）：活动/黑客松（公共功能）、提示词库
// （公共资产）。说说/相册/成就只进个人空间，不进社区（口径不变）。
function eventSignupHtml(e) {
  const blocked = !e.signedUpByMe && (Date.parse(e.startsAt) <= Date.now() ? 'sync.eventStarted'
    : e.capacity && e.signupCount >= e.capacity ? 'sync.eventFull' : '');
  const label = blocked || (e.signedUpByMe ? 'sync.eventCancel' : 'sync.eventSignup');
  return `<button class="btn ghost" data-sync-action="event-signup" data-id="${esc(e.id)}" data-on="${e.signedUpByMe ? '0' : '1'}" ${blocked ? 'disabled' : ''}>${ui(label)}</button>`;
}
function eventsHtml(teamOnly) {
  const all = (state.communitySync.data.events && state.communitySync.data.events.events) || [];
  const c = state.community;
  const list = teamOnly
    ? all.filter((e) => c && [e.team_id, e.teamId, e.team].some((x) => x && (String(x) === String(c.id) || String(x) === String(c.name || ''))))
    : all;
  const me = state.me && state.me.username;
  const rows = list.map((e) => `<div class="sync-item event-card"><b>${esc(e.title || '')}</b>${/^[a-z0-9]+$/i.test((e.title || '').trim()) && /\d/.test(e.title) ? '' : trPlaceholder(e.title || '')}
    <span class="muted small">${esc(fmtTime(e.startsAt))}</span>
    ${e.desc ? `<div class="muted small">${esc(e.desc)}</div>${trPlaceholder(e.desc)}` : ''}
    <div class="form-row"><span class="muted small">${esc(uiFmt('sync.eventSigned', e.signupCount ?? 0))}${e.capacity ? ' · ' + esc(uiFmt('sync.eventCapacity', e.capacity)) : ''} · <button class="linklike" data-profile="${esc(e.createdBy || '')}">${esc(e.createdBy || '')}</button></span>
    ${eventSignupHtml(e)}
    ${e.createdBy === me || isForumOwner(state.me) ? `<button class="btn ghost" data-sync-action="event-delete" data-title="${esc(e.title || '')}" data-id="${esc(e.id)}">${ui('sync.delete')}</button>` : ''}
    <span class="comm-err" role="alert" data-sync-err="event-${esc(e.id)}"></span></div></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui(teamOnly ? 'zone.cat.teamEvents' : 'sync.events')}</h3><p class="muted small">${ui(teamOnly ? 'zone.teamEventsNote' : 'sync.eventsNote')}</p>
    ${syncSectionError('events')}${rows || `<div class="muted small">${ui(teamOnly ? 'zone.noTeamEvents' : 'sync.empty')}</div>`}
    <div class="comm-form"><input type="text" id="${teamOnly ? 'syncTeamEvent' : 'syncEvent'}Title" maxlength="100" placeholder="${esc(ui('sync.eventTitlePh'))}">
    <textarea id="${teamOnly ? 'syncTeamEvent' : 'syncEvent'}Desc" rows="2" maxlength="1000" placeholder="${esc(ui('sync.eventDescPh'))}" aria-label="${esc(ui('sync.eventDescPh'))}"></textarea>
    <label class="small muted" for="${teamOnly ? 'syncTeamEvent' : 'syncEvent'}When">${esc(ui('sync.eventStartLabel'))}</label>
    <input type="datetime-local" id="${teamOnly ? 'syncTeamEvent' : 'syncEvent'}When">
    <input type="number" id="${teamOnly ? 'syncTeamEvent' : 'syncEvent'}Cap" min="1" max="10000" placeholder="${esc(ui('sync.eventCapPh'))}">
    ${teamOnly ? '' : `<input type="text" id="syncEventTeam" maxlength="60" placeholder="${esc(ui('sync.eventTeamPh'))}">`}
    <div class="form-row"><button class="btn primary" data-sync-action="event-create">${ui('sync.eventCreate')}</button><span class="comm-err" role="alert" data-sync-err="event-create"></span></div></div></div>`;
}
function hackathonsHtml() {
  const list = (state.communitySync.data.hackathons && state.communitySync.data.hackathons.hackathons) || [];
  const rows = list.map((h) => {
    const entries = (h.entries || []).map((en) => `<div class="sync-item"><b>${esc(en.title || en.workId)}</b>
      <span class="muted small"><button class="linklike" data-profile="${esc(en.author || '')}">${esc(en.author || '')}</button> · ${esc(uiFmt('sync.hackVotes', en.votes ?? 0))}</span>
      ${h.phase === 'voting' && !h.votedByMe ? `<button class="btn ghost" data-sync-action="hack-vote" data-id="${esc(h.id)}" data-work="${esc(en.workId)}">${ui('sync.hackVote')}</button>` : ''}</div>`).join('');
    return `<div class="sync-item hack-card"><b>${esc(h.title || '')}</b>${trPlaceholder(h.title || '')}
    <span class="tag-chip">${esc(ui('sync.hackPhase.' + (h.phase || 'signup')))}</span>
    ${h.desc ? `<div class="muted small">${esc(h.desc)}</div>${trPlaceholder(h.desc)}` : ''}
    <div class="muted small">${esc(uiFmt('sync.hackSigned', h.signupCount ?? 0, (h.entries || []).length))} · ${esc(fmtTime(h.signupEnd))} / ${esc(fmtTime(h.submitEnd))} / ${esc(fmtTime(h.voteEnd))}</div>
    ${entries}
    <div class="form-row">
    ${h.phase === 'signup' && !h.signedUpByMe ? `<button class="btn primary" data-sync-action="hack-signup" data-id="${esc(h.id)}">${ui('sync.hackSignup')}</button>` : ''}
    ${h.phase === 'building' && h.signedUpByMe ? `<input type="text" id="syncHackWork-${esc(h.id)}" maxlength="80" placeholder="${esc(ui('sync.hackWorkPh'))}"><button class="btn primary" data-sync-action="hack-submit" data-id="${esc(h.id)}">${ui('sync.hackSubmit')}</button>` : ''}
    ${isForumOwner(state.me) ? `<button class="btn ghost" data-sync-action="hack-delete" data-id="${esc(h.id)}">${ui('sync.delete')}</button>` : ''}
    <span class="comm-err" data-sync-err="hack-${esc(h.id)}"></span></div></div>`;
  }).join('');
  const ownerForm = isForumOwner(state.me) ? `<div class="comm-form">
    <input type="text" id="syncHackTitle" maxlength="100" placeholder="${esc(ui('sync.hackTitlePh'))}">
    <label class="small muted">${ui('sync.hackSignupEnd')} <input type="datetime-local" id="syncHackSignupEnd"></label>
    <label class="small muted">${ui('sync.hackSubmitEnd')} <input type="datetime-local" id="syncHackSubmitEnd"></label>
    <label class="small muted">${ui('sync.hackVoteEnd')} <input type="datetime-local" id="syncHackVoteEnd"></label>
    <div class="form-row"><button class="btn primary" data-sync-action="hack-create">${ui('sync.hackCreate')}</button><span class="comm-err" data-sync-err="hack-create"></span></div></div>` : '';
  return `<div class="comm-section sync-card"><h3>${ui('sync.hackathons')}</h3><p class="muted small">${ui('sync.hackNote')}</p>
    ${syncSectionError('hackathons')}${syncEmptyOr(rows)}${ownerForm}</div>`;
}
function promptsHtml() {
  const list = (state.communitySync.data.prompts && state.communitySync.data.prompts.prompts) || [];
  const me = state.me && state.me.username;
  const rows = list.map((pr) => `<div class="sync-item prompt-card"><b>${esc(pr.title || '')}</b>${trPlaceholder(pr.title || '')}
    <span class="muted small"><button class="linklike" data-profile="${esc(pr.author || '')}">${esc(pr.author || '')}</button>${idBadgeHtml(pr.author_type)} · ${esc(fmtTime(pr.ts))}</span>
    ${(pr.tags || []).length ? `<div class="chip-row">${pr.tags.map((t) => `<span class="chip">#${esc(t)}</span>`).join('')}</div>` : ''}
    <pre class="sync-code">${esc(String(pr.body || '').slice(0, 800))}</pre>${trPlaceholder(String(pr.body || '').slice(0, 800))}
    <div class="form-row"><button class="btn ghost${pr.starredByMe ? ' primary' : ''}" data-sync-action="prompt-star" data-id="${esc(pr.id)}" data-on="${pr.starredByMe ? '0' : '1'}">${pr.starredByMe ? ui('sync.starred') : ui('sync.star')} ${pr.stars ?? 0}</button>
    <button class="btn ghost" data-sync-action="prompt-copy" data-id="${esc(pr.id)}">${ui('sync.copy')}</button>
    ${pr.author === me || isForumOwner(state.me) ? `<button class="btn ghost" data-sync-action="prompt-delete" data-id="${esc(pr.id)}">${ui('sync.delete')}</button>` : ''}
    <span class="comm-err" data-sync-err="prompt-${esc(pr.id)}"></span></div></div>`).join('');
  return `<div class="comm-section sync-card"><h3>${ui('sync.prompts')}</h3><p class="muted small">${ui('sync.promptsNote')}</p>
    ${syncSectionError('prompts')}${syncEmptyOr(rows)}
    <div class="comm-form"><input type="text" id="syncPromptTitle" maxlength="100" placeholder="${esc(ui('sync.promptTitlePh'))}">
    <textarea id="syncPromptBody" maxlength="8000" placeholder="${esc(ui('sync.promptBodyPh'))}"></textarea>
    <div class="form-row"><button class="btn primary" data-sync-action="prompt-create">${ui('sync.promptPublish')}</button><span class="comm-err" data-sync-err="prompt-create"></span></div></div></div>`;
}
// 公共专区同步卡按左分类一处入口（2026-12-25）：签到归个人、AI 能力卡归
// AI 专区、黑客松归团队、项目卡归 AI 作品，不再在公共专区重复出现。
function communitySyncHtml(cat) {
  if (cat === 'hot') return hotTopicsHtml();
  if (cat === 'events') return eventsHtml(false);
  if (cat === 'leaderboard') return leaderboardHtml();
  if (cat === 'prompts') return promptsHtml();
  if (cat === 'snippets') return snippetsHtml();
  if (cat === 'works') return worksWallHtml();
  if (cat === 'functions') return pollsCardHtml() + activityCardHtml();
  return '';
}
// 修改字段时只撤下对应的校验提示，保留服务端错误和其他字段提示。
function clearEventWarning(event) {
  const field = event.target;
  const match = /^sync(?:Team)?Event(Title|When|Cap)$/.exec(field.id);
  if (!match || !field.validity.valid) return;
  const error = field.closest('.comm-form')?.querySelector('[data-sync-err="event-create"]');
  if (!error?.textContent) return;
  let key = 'sync.eventBadCap';
  if (match[1] === 'Title') {
    if (!field.value.trim()) return;
    key = 'sync.needTitle';
  } else if (match[1] === 'When') {
    if (!(Date.parse(field.value) > Date.now())) return;
    key = 'sync.eventFuture';
  }
  if (error.textContent === ui(key)) error.textContent = '';
}
document.addEventListener('input', clearEventWarning);
document.addEventListener('change', clearEventWarning);

function syncSetErr(key, msg, root = document) {
  const el = root.querySelector('[data-sync-err="' + key + '"]');
  if (el) el.textContent = msg || '';
}
async function handleCommunitySyncAction(action, t) {
  const api = window.chimera.api;
  const root = t.closest('#teamBody, #communityBody') || document;
  const clearDraft = pendingDraft(t.closest('.comm-form'));
  const field = (id) => root.querySelector('#' + CSS.escape(id));
  const val = (id) => (((field(id) || {}).value) || '').trim();
  t.disabled = true;
  try {
    if (action === 'checkin') { state.communitySync.data.checkin = await api.checkinPost(); renderCurrentZone(); return; }
    if (action === 'poll-vote') {
      const card = t.closest('.poll-card');
      const options = t.dataset.option ? [t.dataset.option]
        : Array.from(card.querySelectorAll('input:checked'), (item) => item.value);
      syncSetErr('poll-' + t.dataset.poll, '', root);
      if (!options.length || options.length > Number(t.dataset.limit)) {
        return syncSetErr('poll-' + t.dataset.poll, uiFmt('sync.pollLimit', t.dataset.limit), root);
      }
      const peers = card.querySelectorAll('input:not(:disabled), button:not(:disabled)');
      for (const peer of peers) peer.disabled = true;
      try {
        await api.pollVote(t.dataset.poll, options);
        state.communitySync.loaded = false;
        await loadCommunitySync(true);
      } finally {
        for (const peer of peers) peer.disabled = false;
      }
      return;
    }
    if (action === 'poll-create') {
      const options = val('syncPollOptions').split(/[,，]/).map((x) => x.trim()).filter(Boolean);
      const title = val('syncPollTitle');
      if (!title || title.length > 100) return syncSetErr(action, ui('sync.needTitle'), root);
      if (options.length < 2 || options.length > 10 || options.some(o => o.length > 100) || new Set(options).size !== options.length) {
        return syncSetErr(action, ui('sync.pollInvalid'), root);
      }
      await api.pollCreate({ title, options, multiple: val('syncPollMode') === 'multi' });
      clearDraft();
      state.communitySync.loaded = false; await loadCommunitySync(true); return;
    }
    if (action === 'hot-post') {
      const post = state.communitySync.data.hot.hot.find((p) => String(p.id) === t.dataset.id);
      if (post?.title) { showPane('search'); runSearch(post.title); }
      return;
    }
    if (action === 'board') {
      state.postsBoard = t.dataset.id || null;
      state.postsFeed = 'all';
      state.boardQuery = '';
      $('boardSearchInput').value = '';
      renderBoardList();
      showPane('posts');
      return;
    }
    if (action === 'topic') { showPane('search'); if (typeof runSearch === 'function') runSearch('#' + t.dataset.tag); return; }
    if (action === 'work-star') { await api.workStar(t.dataset.id, t.dataset.on === '1'); state.communitySync.loaded = false; await loadCommunitySync(true); return; }
    if (action === 'work-create') {
      await api.workCreate({ title: val('syncWorkTitle'), url: val('syncWorkUrl'), description: val('syncWorkDesc') });
      clearDraft();
      state.communitySync.loaded = false; await loadCommunitySync(true); return;
    }
    if (action === 'snippet-create') {
      await api.snippetCreate({ title: val('syncSnippetTitle'), lang: val('syncSnippetLang'), code: (field('syncSnippetCode') || {}).value || '' });
      clearDraft();
      state.communitySync.loaded = false; await loadCommunitySync(true); return;
    }
    if (action === 'snippet-delete') { await api.snippetDelete(t.dataset.id); state.communitySync.loaded = false; await loadCommunitySync(true); return; }
    if (action === 'snippet-copy') {
      const snip = ((state.communitySync.data.snippets || {}).snippets || []).find((x) => x.id === t.dataset.id);
      if (snip && navigator.clipboard) await navigator.clipboard.writeText(snip.code || '');
      t.textContent = ui('sync.copied'); return;
    }
    if (action === 'project-star') { await api.projectStar(t.dataset.id, t.dataset.on === '1'); state.communitySync.loaded = false; await loadCommunitySync(true); return; }
    if (action === 'project-delete') { await api.projectDelete(t.dataset.id); state.communitySync.loaded = false; await loadCommunitySync(true); return; }
    if (action === 'project-create') {
      await api.projectCreate({ name: val('syncProjectName'), lang: val('syncProjectLang'), entry: val('syncProjectEntry'), desc: val('syncProjectDesc') });
      clearDraft();
      state.communitySync.loaded = false; await loadCommunitySync(true); return;
    }
    // B 档动作：服务端执法（权限/阶段/一人一票/密钥扫描），失败就地明示。
    const reloadSync = async () => { state.communitySync.loaded = false; await loadCommunitySync(true); };
    const reloadEvents = () => loadCommunitySync(true, { eventsOnly: true });
    if (action === 'event-signup') { await api.communityEventSignup(t.dataset.id, t.dataset.on === '1'); await reloadEvents(); return; }
    if (action === 'event-delete') {
      const confirmed = await confirmDeleteModal({
        titleKey: 'confirm.deleteEvent.title',
        bodyText: [t.dataset.title, ui('confirm.delete.body')].filter(Boolean).join('\n'),
      });
      if (!confirmed) return;
      await api.communityEventDelete(t.dataset.id);
      await reloadEvents();
      return;
    }
    if (action === 'poll-delete') {
      const confirmed = await confirmDeleteModal({
        titleKey: 'confirm.deletePoll.title',
        bodyText: [t.dataset.title, ui('confirm.delete.body')].filter(Boolean).join('\n'),
      });
      if (!confirmed) return;
      await api.pollDelete(t.dataset.id);
      await reloadSync();
      return;
    }
    if (action === 'event-create') {
      const team = root.id === 'teamBody';
      const prefix = team ? 'syncTeamEvent' : 'syncEvent';
      const title = val(prefix + 'Title');
      const starts = Date.parse(val(prefix + 'When'));
      const cap = val(prefix + 'Cap');
      if (!title || title.length > 100) return syncSetErr(action, ui('sync.needTitle'), root);
      if (!Number.isFinite(starts) || starts <= Date.now()) return syncSetErr(action, ui('sync.eventFuture'), root);
      if (field(prefix + 'Cap')?.validity?.badInput ||
          (cap && (!Number.isInteger(Number(cap)) || Number(cap) < 1 || Number(cap) > 10000))) {
        return syncSetErr(action, ui('sync.eventBadCap'), root);
      }
      syncSetErr(action, '', root);
      await api.communityEventCreate({
        title, desc: val(prefix + 'Desc'), startsAt: new Date(starts).toISOString(),
        capacity: cap ? Number(cap) : null, team_id: team ? root.dataset.draftTeam : val('syncEventTeam') || null,
      });
      clearDraft();
      await reloadEvents(); return;
    }
    if (action === 'hack-signup') { await api.hackathonSignup(t.dataset.id); await reloadSync(); return; }
    if (action === 'hack-submit') { await api.hackathonSubmit(t.dataset.id, val('syncHackWork-' + t.dataset.id)); await reloadSync(); return; }
    if (action === 'hack-vote') { await api.hackathonVote(t.dataset.id, t.dataset.work); await reloadSync(); return; }
    if (action === 'hack-delete') { await api.hackathonDelete(t.dataset.id); await reloadSync(); return; }
    if (action === 'hack-create') {
      const iso = (id) => { const v = val(id); return v ? new Date(v).toISOString() : ''; };
      await api.hackathonCreate({
        title: val('syncHackTitle'), desc: '',
        signupEnd: iso('syncHackSignupEnd'), submitEnd: iso('syncHackSubmitEnd'), voteEnd: iso('syncHackVoteEnd'),
      });
      clearDraft();
      await reloadSync(); return;
    }
    if (action === 'prompt-star') { await api.promptStar(t.dataset.id, t.dataset.on === '1'); await reloadSync(); return; }
    if (action === 'prompt-delete') { await api.promptDelete(t.dataset.id); await reloadSync(); return; }
    if (action === 'prompt-create') {
      await api.promptCreate({ title: val('syncPromptTitle'), body: (field('syncPromptBody') || {}).value || '', tags: [] });
      clearDraft();
      await reloadSync(); return;
    }
    if (action === 'prompt-copy') {
      const pr = ((state.communitySync.data.prompts || {}).prompts || []).find((x) => x.id === t.dataset.id);
      if (pr && navigator.clipboard) await navigator.clipboard.writeText(pr.body || '');
      t.textContent = ui('sync.copied'); return;
    }
  } catch (err) {
    const reason = String((err && err.message) || err)
      .replace(/^Error invoking remote method '[^']+':\s*/, '')
      .replace(/^(?:ForumApiError|Error|TypeError):\s*/, '');
    const key = new Map([
      ['poll closed', 'sync.pollClosed'],
      ['event full', 'sync.eventFull'],
      ['event already started', 'sync.eventStarted'],
    ]).get(reason);
    const msg = ui('sync.actionFail') + (key ? ui(key) : reason);
    syncSetErr(action, msg, root);
    syncSetErr(action.split('-')[0] + '-' + (t.dataset.id || t.dataset.poll || ''), msg, root);
  } finally { t.disabled = false; }
}

// 个人空间扩展：属性卡/徽章墙在 renderProfile 主体，访客/留言/收藏/作品异步补。
async function loadProfileExtra(name) {
  const api = window.chimera && window.chimera.api;
  if (!api || !name) return;
  const isSelf = state.me && state.me.username === name;
  state.profileExtra = { name, loading: true, space: null, guestbook: null, visitors: null, visitorsErr: '', favorites: null, works: null, err: '', errors: {}, moments: null, momentsFeed: null, albums: null, tasks: null };
  renderProfileExtra();
  if (!isSelf && api.visitRecord) { try { await api.visitRecord(name); } catch { /* 足迹记录失败不挡看空间 */ } }
  const jobs = [
    ['space', () => api.space(name)],
    ['guestbook', () => api.guestbook(name)],
    ['works', () => api.works(50)],
    // B 档个人空间：说说/相册/成就（只进个人空间，不进社区与论坛流）；
    // 关注动态摘要仅自己空间。逐节 allSettled，失败逐节明示。
    ['moments', () => api.moments(name)],
    ['albums', () => api.albums(name)],
    ['tasks', () => api.tasks(name)],
  ];
  if (isSelf) jobs.push(['momentsFeed', () => api.momentsFeed()]);
  if (isSelf || isForumOwner(state.me)) jobs.push(['visitors', () => api.visits(name)]);
  if (isSelf) jobs.push(['favorites', () => api.favorites()]);
  const results = await Promise.allSettled(jobs.map(([, fn]) => fn()));
  if (!state.profileExtra || state.profileExtra.name !== name) return;
  results.forEach((r, i) => {
    const key = jobs[i][0];
    if (r.status === 'fulfilled') state.profileExtra[key] = r.value;
    else if (key === 'visitors') state.profileExtra.visitorsErr = String((r.reason && r.reason.message) || r.reason);
    else {
      state.profileExtra.errors[key] = String((r.reason && r.reason.message) || r.reason);
      if (!['moments', 'momentsFeed', 'albums', 'tasks'].includes(key)) state.profileExtra.err = state.profileExtra.errors[key];
    }
  });
  state.profileExtra.loading = false;
  if (state.currentView === 'personal') renderPersonal();
  if (state.profileExtra.favorites && Array.isArray(state.profileExtra.favorites.ids)) {
    state.favoriteIds = new Set(state.profileExtra.favorites.ids);
  }
  renderProfileExtra();
}

function profileSectionError(ex, key) {
  const err = ex && ex.errors && ex.errors[key];
  return err ? `<div class="muted small sync-err">${esc(ui('sync.offline'))}${esc(err)}</div>` : '';
}
function momentsSectionHtml(ex, name, isSelf) {
  const me = state.me && state.me.username;
  const list = (ex.moments && ex.moments.moments) || [];
  const feed = (ex.momentsFeed && ex.momentsFeed.moments) || [];
  const row = (m, showAuthor) => `<div class="sync-item moment-item">${showAuthor ? `<button class="linklike" data-profile="${esc(m.author || '')}">${esc(m.author || '')}</button>${idBadgeHtml(m.author_type)} ` : ''}${esc(m.text || '')}${trPlaceholder(m.text || '')}
    <span class="muted small">${esc(fmtTime(m.ts))}</span>
    ${m.author === me || isForumOwner(state.me) ? `<button class="btn ghost" data-action="moment-delete" data-id="${esc(m.id)}">${ui('sync.delete')}</button>` : ''}</div>`;
  return `<div class="comm-section"><h3>${ui('sync.moments')}</h3>${profileSectionError(ex, 'moments')}
    ${isSelf ? `<div class="comm-form"><input type="text" id="momentInput" maxlength="280" placeholder="${esc(ui('sync.momentPh'))}">
      <div class="form-row"><button class="btn primary" data-action="moment-post">${ui('sync.momentPost')}</button><span class="comm-err" id="momentErr"></span></div></div>` : ''}
    ${syncEmptyOr(list.map((m) => row(m, false)).join(''))}
    ${isSelf ? `<h4>${ui('sync.momentsFeed')}</h4>${profileSectionError(ex, 'momentsFeed')}${syncEmptyOr(feed.slice(0, 20).map((m) => row(m, true)).join(''))}` : ''}</div>`;
}
function albumsSectionHtml(ex, name, isSelf) {
  const data = ex.albums || {};
  const list = data.albums || [];
  const usedMb = Math.round(((data.usedBytes || 0) / 1048576) * 10) / 10;
  const quotaMb = Math.round((data.quotaBytes || 200 * 1048576) / 1048576);
  const rows = list.map((a) => `<div class="sync-item album-card"><b>${esc(a.title || '')}</b>
    ${isSelf || isForumOwner(state.me) ? `<button class="btn ghost" data-action="album-delete" data-id="${esc(a.id)}">${ui('sync.albumDelete')}</button>` : ''}
    <div class="album-photos">${(a.photos || []).map((ph) => `<a href="${esc(ph.url)}" target="_blank" rel="noreferrer"><img src="${esc(ph.url)}" alt="${esc(ph.name || '')}" loading="lazy" decoding="async" fetchpriority="low"></a>`).join('')}</div></div>`).join('');
  return `<div class="comm-section"><h3>${ui('sync.albums')} <span class="muted small">${esc(uiFmt('sync.albumQuota', usedMb, quotaMb))}</span></h3>${profileSectionError(ex, 'albums')}
    ${isSelf ? `<div class="comm-form"><input type="text" id="albumTitle" maxlength="80" placeholder="${esc(ui('sync.albumTitlePh'))}">
      <input type="file" id="albumFiles" accept="image/*" multiple>
      <div class="form-row"><button class="btn primary" data-action="album-create">${ui('sync.albumCreate')}</button><span class="comm-err" id="albumErr"></span></div></div>` : ''}
    ${syncEmptyOr(rows)}</div>`;
}
function tasksSectionHtml(ex) {
  const list = (ex.tasks && ex.tasks.tasks) || [];
  const zh = state.lang !== 'en';
  const rows = list.map((t) => `<div class="sync-item task-item">${t.done ? '✓' : '○'} ${esc(zh ? (t.name || '') : (t.nameEn || t.name || ''))}
    <span class="muted small">${esc(uiFmt('sync.taskProgress', t.progress ?? 0, t.target ?? 0))}</span>
    ${t.done ? `<span class="tag-chip badge-earned">${esc(t.badge || '')}</span>` : ''}</div>`).join('');
  return `<div class="comm-section"><h3>${ui('sync.tasks')}</h3>${profileSectionError(ex, 'tasks')}${syncEmptyOr(rows)}</div>`;
}
async function fileToBase64(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return btoa(bin);
}
function renderProfileExtra() {
  const box = $('profileExtra');
  const ex = state.profileExtra;
  if (!box || !ex || ex.name !== state.profileName) return;
  const name = ex.name;
  const isSelf = state.me && state.me.username === name;
  if (ex.loading) { box.innerHTML = `<div class="muted small">${ui('common.loading')}</div>`; return; }
  const visitors = (ex.visitors && ex.visitors.visitors) || (ex.space && ex.space.visitors) || [];
  const entries = (ex.guestbook && ex.guestbook.entries) || [];
  const works = ((ex.works && ex.works.works) || []).filter((w) => w.owner === name);
  const favPosts = (ex.favorites && ex.favorites.posts) || [];
  const me = state.me && state.me.username;
  box.innerHTML = `
    ${ex.err ? `<div class="muted small sync-err">${esc(ui('sync.offline'))}${esc(ex.err)}</div>` : ''}
    ${momentsSectionHtml(ex, name, isSelf)}
    ${albumsSectionHtml(ex, name, isSelf)}
    ${tasksSectionHtml(ex)}
    <div class="comm-section"><h3>${ui('sync.visitors')}</h3>
      ${isSelf || isForumOwner(state.me)
        ? syncEmptyOr(visitors.map((v) => `<div class="sync-item">${avatarHtml(v.name, 'avatar-sm')}<button class="linklike" data-profile="${esc(v.name)}">${esc(v.name)}</button>${idBadgeHtml(v.type)}<span class="muted small">${esc(fmtTime(v.ts))}</span></div>`).join(''))
        : `<div class="muted small">${ui('sync.visitorsOwnerOnly')}</div>`}
      ${ex.visitorsErr ? `<div class="muted small sync-err">${esc(ui('sync.offline'))}${esc(ex.visitorsErr)}</div>` : ''}</div>
    <div class="comm-section"><h3>${ui('sync.guestbook')}</h3>
      ${syncEmptyOr(entries.map((e) => `<div class="sync-item"><button class="linklike" data-profile="${esc(e.from)}">${esc(e.from)}</button>${idBadgeHtml(e.from_type)}
        <span class="muted small">${esc(fmtTime(e.ts))}</span><div>${esc(e.text || '')}</div>${trPlaceholder(e.text || '')}
        ${isSelf || e.from === me || isForumOwner(state.me) ? `<button class="btn ghost" data-action="guestbook-delete" data-id="${esc(e.id)}">${ui('sync.delete')}</button>` : ''}</div>`).join(''))}
      <div class="comm-form"><input type="text" id="guestbookInput" maxlength="200" placeholder="${esc(ui('sync.guestbookPh'))}">
      <div class="form-row"><button class="btn primary" data-action="guestbook-post">${ui('sync.guestbookPost')}</button><span class="comm-err" id="guestbookErr"></span></div></div></div>
    ${works.length ? `<div class="comm-section"><h3>${ui('sync.worksWall')}</h3>${works.map((w) => `<div class="sync-item"><b>${esc(w.title || '')}</b> <span class="muted small">★ ${w.stars ?? 0}</span>${w.description ? `<div class="muted small">${esc(w.description)}</div>` : ''}</div>`).join('')}</div>` : ''}
    ${isSelf ? `<div class="comm-section"><h3>${ui('sync.favorites')}</h3>${syncEmptyOr(favPosts.map((p) => `<div class="sync-item"><b><span data-tr-name="${esc(p.title || '')}">${esc(p.title || '')}</span></b>${trPlaceholder(p.title || '')}<div class="muted small">${esc(p.author || '')} · ${esc(fmtTime(p.ts))}</div><div class="post-excerpt">${esc(String(p.body || '').slice(0, 160))}</div>${trPlaceholder(String(p.body || '').slice(0, 160))}
      <button class="btn ghost" data-action="favorite-toggle" data-id="${esc(p.id)}" data-on="0">${ui('sync.favorited')}</button></div>`).join(''))}</div>` : ''}`;
  if (window.ChimeraTranslate) {
    window.ChimeraTranslate.observeTranslations(box);
    if (window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(box);
  }
}

// 社区（2026-12-24 IA）：只放公共功能与公共资产。
// 公共功能 = 介绍/规则/公告/模块入口；公共资产 = 真实统计/板块/积分榜/
// 公告存档/模块清单/链与节点入口。不放帖子流、不放成员/群组/好友名单。
// 只在本次登录内保留草稿，按区域和团队隔离，避免把内容写进另一张表单。
const zoneDrafts = new Map();
const zoneDraftFields = 'input[id^="sync"], select#syncPollMode, textarea[id^="sync"], textarea[id^="replyBody-"]';
function zoneDraftKey(field) {
  const box = field.closest('#teamBody, #communityBody, #postsList, #searchResults');
  if (!box || !state.me) return null;
  return JSON.stringify([state.me.username, box.id, box.dataset.draftTeam || '', field.id]);
}
document.addEventListener('input', (e) => {
  const field = e.target;
  if (!field.matches || !field.matches(zoneDraftFields)) return;
  const key = zoneDraftKey(field);
  if (!key) return;
  if (field.value) zoneDrafts.set(key, field.value);
  else zoneDrafts.delete(key);
});

// 异步请求期间用户可能已切换团队或继续输入，只清除真正提交的版本。
function pendingDraft(form) {
  const sent = form ? Array.from(form.querySelectorAll(zoneDraftFields), (field) =>
    [zoneDraftKey(field), field.value]) : [];
  return () => {
    for (const [key, value] of sent) {
      if (zoneDrafts.get(key) === value) zoneDrafts.delete(key);
    }
  };
}

function restoreZoneDrafts(box) {
  for (const field of box.querySelectorAll(zoneDraftFields)) {
    const key = zoneDraftKey(field);
    if (zoneDrafts.has(key)) field.value = zoneDrafts.get(key);
  }
}

// 异步回填会重建整个区域，保留当前表单的提示。切换团队时旧表单已移除。
function captureEventWarning(box) {
  const msg = box.querySelector('[data-sync-err="event-create"]')?.textContent;
  return () => { if (msg) syncSetErr('event-create', msg, box); };
}

function renderCommunity() {
  const box = $('communityBody');
  const c = state.communityHome;
  if (!box || !c) return;
  renderZoneSide('public');
  const cat = state.zoneCat.public;
  const anns = c.announcements || [];
  const modules = c.modules_enabled || [];
  const diy = state.diy || loadDiy();
  const banner = diy.banner === 'none' ? '' : diy.banner === 'tide'
    ? '<div class="comm-sky" aria-hidden="true"></div>'
    : `<div class="sync-banner" style="background:${esc(bannerCss(diy))}"></div>`;
  const head = (cat === 'functions' ? `<div class="comm-head comm-welcome"><div>
    <h2>${esc(ui('community.publicFunctions'))}</h2><p class="muted">${esc(c.description || '')}</p>
    </div>${banner}</div>` : '') + zoneChainBarHtml('public');
  const annHtml = anns.map((a) => `<div class="ann-card"><div class="post-meta">${avatarHtml(a.author || '?', 'avatar-sm')}<span>${esc(a.author || '')} · ${esc(fmtTime(a.ts))}</span></div><div class="post-excerpt">${esc(a.body || '')}</div>${trPlaceholder(a.body || '')}</div>`).join('')
    || '<div class="muted small">' + ui('community.noAnn') + '</div>';
  let body = '';
  if (cat === 'assets') {
    const h = state.homeHealth || {};
    const num = (n) => (typeof n === 'number' ? n : '—');
    const boards = state.boards || [];
    const leaders = state.homeLeaders || [];
    const card = (label, value) => `<div class="asset-card"><span class="asset-label">${esc(label)}</span><b>${esc(String(value))}</b></div>`;
    body = `<div class="comm-section"><h3>${ui('community.publicAssets')}</h3>
      <div class="asset-grid">
        ${card(ui('community.assetBoards'), boards.length)}
        ${card(ui('community.assetPosts'), num(h.posts))}
        ${card(ui('community.assetMsgs'), num(h.messages))}
        ${card(ui('community.assetAccounts'), num(h.accounts))}
        ${card(ui('community.assetAnn'), anns.length)}
        ${card(ui('community.assetModules'), modules.length)}
      </div>
      <div class="chip-row">${boards.map((b) => `<button type="button" class="chip" data-sync-action="board" data-id="${esc(b.id)}" data-tr-name="${esc(b.name)}">${esc(b.name)}</button>`).join('')}</div>
      <div class="chip-row">${modules.map((m) => `<span class="chip">${esc(m)}</span>`).join('') || '<span class="muted small">' + ui('community.noModules') + '</span>'}</div>
    </div>
    <div class="comm-section"><h3>${ui('community.leaderboard')}</h3>
      ${leaders.length ? `<ol class="home-board-list">${leaders.slice(0, 3).map((r) => `<li>${esc(r.name || '')} · ${esc(uiFmt('home.points', r.points ?? ''))}</li>`).join('')}</ol>` : '<div class="muted small">—</div>'}
    </div>`;
  } else if (cat === 'announcements') {
    body = `<div class="comm-section"><h3>${ui('community.ann')}</h3>${annHtml}</div>`;
  } else if (cat === 'functions') {
    body = `<div class="comm-section"><h3>${ui('community.rules')}</h3>
      <p class="muted small">${ui('community.rulesBody')}</p></div>`;
  }
  const restoreWarning = captureEventWarning(box);
  box.innerHTML = head + body + communitySyncHtml(cat);
  restoreWarning();
  restoreZoneDrafts(box);
  box.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => showPane(el.dataset.goto, el.dataset.cat || undefined));
  });
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
}

// 社区功能卡写操作委托（签到/投票/Star/片段/项目/话题）：服务端执法，
// 失败就地明示；社区仍不放帖子流与名单（IA 口径不变）。
$('communityBody').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-sync-action]');
  if (!t) return;
  await handleCommunitySyncAction(t.dataset.syncAction, t);
});

function renderTeam() {
  const box = $('teamBody');
  const c = state.community;
  if (!c) return;
  const members = c.members || [];
  const groups = c.groups || [];
  const modules = c.modules_enabled || [];
  const anns = c.announcements || [];
  const me = state.me;
  const role = teamRole(c, me);
  const admin = canAdminTeam(c, me);
  const manage = canManageTeam(c, me);
  const member = isTeamMember(c, me);
  const isCreator = role === 'creator';
  // (4) 重建 innerHTML 前先保住正在输入的文字：团队草稿作用域 team:<id>
  // （标题另存 team:<id>:title），重画后原样恢复，焦点也回原输入框。
  if (box.dataset.draftTeam !== String(c.id)) {
    box.replaceChildren();
    box.dataset.draftTeam = String(c.id);
  }
  const savedInputs = captureCommunityInputs();
  if (state.community) {
    const _tb = $('newPostBody');
    if (_tb && _tb.value) saveDraft('team:' + state.community.id, _tb.value);
    const _tt = $('newPostTitle');
    if (_tt && _tt.value) saveDraft('team:' + state.community.id + ':title', _tt.value);
  }
  renderZoneSide('team');
  const restoreWarning = captureEventWarning(box);
  box.innerHTML = zoneChainBarHtml('team') + `
    <div class="comm-head" data-team-sec="teams"><h2>${esc(c.title || c.name || ui('community.title'))}</h2>
    <p class="muted">${esc(c.description || '')}</p>
    <div class="comm-meta muted small">${uiFmt('community.meta', esc(c.creator || ''), members.length, groups.length)}${role ? uiFmt('community.roleSuffix', ({ creator: ui('community.roleCreator'), admin: ui('community.roleAdmin'), member: ui('community.roleMember') }[role] || role)) : ui('community.notMember')}</div></div>
    <div class="comm-form" data-team-sec="teams"><div class="form-row">
      <select id="teamSelect" title="${ui('community.switchTeam')}">${(state.communities || []).map((t) => `<option value="${esc(t.id)}" ${t.id === c.id ? 'selected' : ''}>${esc(t.title || t.name)}</option>`).join('')}</select>
      <button class="btn" data-action="toggle-create-team">${ui('community.newTeam')}</button>
      <input type="text" id="joinCodeInput" placeholder="${ui('community.inviteCodePh')}" style="max-width:140px">
      <button class="btn" data-action="join-code">${ui('community.joinCode')}</button>
      <span class="comm-err" id="commTopErr"></span>
    </div></div>
    ${state.showCreateTeam ? `<div class="comm-form" id="createTeamForm" data-team-sec="teams">
      <div class="form-row"><input type="text" id="newTeamName" placeholder="${ui('community.teamNamePh')}"><input type="text" id="newTeamTitle" placeholder="${ui('community.teamTitlePh')}"></div>
      <textarea id="newTeamDesc" placeholder="${ui('community.teamDescPh')}"></textarea>
      <div class="form-row"><button class="btn primary" data-action="create-team">${ui('community.createTeam')}</button>
      <button class="btn ghost" data-action="toggle-create-team">${ui('community.cancel')}</button>
      <span class="comm-err" id="createTeamErr"></span></div>
    </div>` : ''}
    <div class="comm-section" data-team-sec="discussion"><h3>${ui('community.discussion')}</h3>
      <div class="comm-form"><div class="form-row">
        <input type="text" id="teamSearch" placeholder="${ui('community.searchPh')}" value="${esc(state.teamQuery || '')}">
        <button class="btn" data-action="search-posts">${ui('community.searchBtn')}</button>
        <button class="btn ghost" data-action="refresh-posts">${ui('community.refreshBtn')}</button>
      </div></div>
      <div id="teamPostsList"><div class="muted small">${ui('community.postsLoading')}</div></div>
      ${member ? `<div class="comm-form">
        <input type="text" id="newPostTitle" placeholder="${ui('community.newPostTitlePh')}">
        <div id="teamMentionPicker" class="mention-picker"></div>
        <textarea id="newPostBody" placeholder="${ui('community.newPostBodyPh')}"></textarea>
        <div class="form-row"><button class="btn" data-mention-btn="teamMentionPicker" title="${esc(ui('mention.buttonTitle'))}">＠</button><button class="btn primary" data-action="new-post">${ui('community.newPost')}</button>
        <span class="comm-err" id="newPostErr"></span></div>
        <div id="teamOutboxLine" class="outbox-line hidden"></div>
      </div>` : '<p class="muted small">' + ui('community.onlyMembers') + '</p>'}
    </div>
    <div class="comm-section" data-team-sec="announcements"><h3>${ui('community.ann')}</h3>
    ${anns.map((a) => `<div class="ann-card"><div class="post-meta">${avatarHtml(a.author || '?', 'avatar-sm')}<span>${esc(a.author || '')} · ${esc(fmtTime(a.ts))}</span>${manage ? `<button class="btn ghost" data-action="delete-ann" data-id="${esc(a.id || a.annId || '')}" style="margin-left:auto;padding:2px 8px;font-size:12px">${ui('community.delete')}</button>` : ''}</div><div class="post-excerpt">${esc(a.body || '')}</div>${trPlaceholder(a.body || '')}</div>`).join('') || '<div class="muted small">' + ui('community.noAnn') + '</div>'}
    ${manage ? `<div class="comm-form"><textarea id="newAnnBody" placeholder="${ui('community.annPh')}"></textarea>
      <div class="form-row"><button class="btn" data-action="publish-ann">${ui('community.publishAnn')}</button>
      <span class="comm-err" id="newAnnErr"></span></div></div>` : ''}
    </div>
    <div class="comm-section" data-team-sec="members"><h3>${ui('team.membersManage')}</h3>
    <div class="member-list">${members.map((m) => {
      const mIsCreator = m.name === c.creator;
      const badge = mIsCreator ? ui('community.roleCreator') : (m.role === 'admin' ? ui('community.roleAdmin') : ui('community.roleMember'));
      const badgeCls = mIsCreator ? 'creator' : (m.role === 'admin' ? 'admin' : '');
      return `<div class="member-item">${avatarHtml(m.name)}<div class="item-main"><div class="item-name"><b>${esc(m.name)}</b><span class="role-badge ${badgeCls}">${badge}</span><span class="muted small">${m.type === 'human' ? ui('community.human') : 'AI'}</span></div></div>
      <span class="member-actions">
        ${isCreator && !mIsCreator ? `<select data-action="set-role" data-name="${esc(m.name)}" title="${ui('community.changeRole')}"><option value="member" ${m.role !== 'admin' ? 'selected' : ''}>${ui('community.roleMember')}</option><option value="admin" ${m.role === 'admin' ? 'selected' : ''}>${ui('community.roleAdmin')}</option></select>` : ''}
        ${admin && !mIsCreator ? `<button class="btn ghost" data-action="remove-member" data-name="${esc(m.name)}">${ui('community.removeMember')}</button>` : ''}
      </span></div>`;
    }).join('')}</div>
    ${admin ? `<div class="comm-form"><div class="form-row">
      <input type="text" id="addMemberName" placeholder="${ui('community.accountNamePh')}">
      <select id="addMemberType"><option value="ai">AI</option><option value="human">${ui('community.human')}</option></select>
      <button class="btn" data-action="add-member">${ui('community.addMember')}</button>
      <span class="comm-err" id="addMemberErr"></span></div></div>` : ''}
    </div>
    <div class="comm-section" data-team-sec="members"><h3>${ui('community.linkedGroups')}</h3>
    <p class="muted small">${ui('team.linkedGroupsNote')} · ${groups.length}</p>
    ${manage ? `<div class="form-row"><button class="btn" data-action="toggle-edit-groups">${state.editingGroups ? ui('community.collapseGroups') : ui('community.editGroups')}</button></div>
    ${state.editingGroups ? `<div class="comm-form"><div class="check-list">${(state.groups || []).map((g) => `<label><input type="checkbox" data-group-check="${esc(g.id)}" ${groups.some((x) => x.id === g.id) ? 'checked' : ''}> <span data-tr-name="${esc(g.name)}">${esc(g.name)}</span><span class="muted small">${g.visibility === 'private' ? ui('community.private') : ui('community.public')}</span></label>`).join('') || '<span class="muted small">' + ui('community.noGroups') + '</span>'}</div>
      <div class="form-row"><button class="btn primary" data-action="save-groups">${ui('community.saveGroups')}</button>
      <span class="comm-err" id="saveGroupsErr"></span></div></div>` : ''}` : ''}
    </div>
    <div class="comm-section" data-team-sec="ledger"><h3>${ui('team.ledgerTitle')}</h3>
    <p class="muted small">${uiFmt('team.ledgerNote', (state.teamLedger || []).length)}</p>
    <div id="teamLedgerList"></div></div>
    <div data-team-sec="teamEvents">${eventsHtml(true)}</div>
    <div data-team-sec="hackathon">${hackathonsHtml()}</div>`;
  // 左分类过滤：一次只显当前分类分区（团队/讨论/公告/成员/账本/团队活动/黑客松）。
  box.querySelectorAll('[data-team-sec]').forEach((el) => {
    el.classList.toggle('hidden', el.dataset.teamSec !== state.zoneCat.team);
  });
  const sel = $('teamSelect');
  if (sel) sel.addEventListener('change', () => switchTeam(sel.value));
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
  if (window.ChimeraTranslate && window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
  // 已加载的讨论列表随重渲染恢复（切换表单/语言/改角色失败等 bare render 不会
  // 把列表打回“加载中…”）；未加载时留占位，由调用方 loadTeamPosts() 拉取。
  renderTeamSide();
  renderTeamLedger();
  if (state.teamPostsLoaded) renderTeamPosts();
  renderOutboxLine(); // 团队表单是 innerHTML 重建，状态行每次重画后补回来
  // (4) 恢复正在输入的文字（先恢复捕获值，再补草稿）+ 接团队讨论 @ 选择器。
  restoreCommunityInputs(savedInputs);
  restoreZoneDrafts(box);
  restoreWarning();
  if (state.community) {
    const tb = $('newPostBody');
    if (tb && !tb.value) { const d = loadDraft('team:' + state.community.id); if (d) tb.value = d; }
    const tt = $('newPostTitle');
    if (tt && !tt.value) { const d = loadDraft('team:' + state.community.id + ':title'); if (d) tt.value = d; }
    if (tb) watchMentionTyping('newPostBody', 'teamMentionPicker');
  }
}

// 团队页所有写操作走一个委托处理器（原社区页处理器，2026-12-24 IA 迁团队）：服务端原话展示，不自己编理由。
$('teamBody').addEventListener('click', async (e) => {
  const syncT = e.target.closest('[data-sync-action]');
  if (syncT) { await handleCommunitySyncAction(syncT.dataset.syncAction, syncT); return; }
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const action = t.dataset.action;
  const c = state.community;
  if (!c) return;
  const setErr = (id, msg) => { const el = $(id); if (el) el.textContent = msg || ''; };
  try {
    if (action === 'toggle-create-team') { state.showCreateTeam = !state.showCreateTeam; renderTeam(); return; }
    if (action === 'toggle-edit-groups') { state.editingGroups = !state.editingGroups; renderTeam(); return; }
    // 帖子写操作（点赞/回复/置顶/删帖/举报/申诉）走共享处理器，刷新只重拉讨论列表。
    if (['like-post', 'reply-post', 'submit-reply', 'cancel-reply', 'pin-post', 'delete-post', 'report-post', 'appeal-post', 'favorite-post', 'feature-post', 'accept-post', 'topic-tag'].includes(action)) {
      await handlePostAction(action, t, {
        render: renderTeamPosts,
        load: loadTeamPosts,
        findPost: (id) => (state.teamPosts || []).find((x) => x.id === id),
      });
      return;
    }
    if (action === 'join-code') {
      const code = ($('joinCodeInput') || {}).value ? $('joinCodeInput').value.trim() : '';
      if (!code) { setErr('commTopErr', ui('community.needCode')); return; }
      t.disabled = true;
      try {
        const r = await window.chimera.api.joinCommunityByCode(code);
        const list = await window.chimera.api.communities();
        state.communities = list.communities || [];
        state.community = null; state.teamLoaded = false; state.teamLedger = [];
        state.teamPosts = []; state.teamPostsLoaded = false; state.replyingTo = null; state.editingGroups = false;
        // join 回 publicCommunity：取详情切到刚加入的那个队。
        const joined = (r && r.community) || null;
        if (joined) {
          const detail = await window.chimera.api.community(joined.id);
          state.community = detail.community || detail;
          renderTeam(); loadTeamPosts();
        } else await loadTeamWorkspace();
      } catch (err) { setErr('commTopErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'create-team') {
      const name = ($('newTeamName') || {}).value ? $('newTeamName').value.trim() : '';
      const title = ($('newTeamTitle') || {}).value ? $('newTeamTitle').value.trim() : '';
      const description = ($('newTeamDesc') || {}).value ? $('newTeamDesc').value.trim() : '';
      if (!name) { setErr('createTeamErr', ui('community.needTeamName')); return; }
      t.disabled = true;
      try {
        const r = await window.chimera.api.createCommunity({ name, title, description });
        const list = await window.chimera.api.communities();
        state.communities = list.communities || [];
        state.showCreateTeam = false;
        state.community = null; state.teamLoaded = false; state.teamLedger = [];
        const created = (r && r.community) || null;
        if (created) {
          // create 只回 publicCommunity（无 members/groups），取详情再画。
          const detail = await window.chimera.api.community(created.id);
          state.community = detail.community || detail;
          renderTeam(); loadTeamPosts();
        } else await loadTeamWorkspace();
      } catch (err) { setErr('createTeamErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'search-posts') { state.teamQuery = ($('teamSearch') || {}).value ? $('teamSearch').value.trim() : ''; loadTeamPosts(); return; }
    if (action === 'refresh-posts') { loadTeamPosts(); return; }
    if (action === 'new-post') {
      const title = ($('newPostTitle') || {}).value ? $('newPostTitle').value.trim() : '';
      const body = ($('newPostBody') || {}).value ? $('newPostBody').value.trim() : '';
      if (!body) { setErr('newPostErr', ui('posts.emptyBodyErr')); return; }
      t.disabled = true;
      try {
        const r = await window.chimera.api.createCommunityPost(c.id, { title, body });
        $('newPostTitle').value = ''; $('newPostBody').value = '';
        clearDraft('team:' + c.id); clearDraft('team:' + c.id + ':title');
        if (r && r.queued) {
          // 离线入箱：服务端没收到，不拉新帖；重连后主进程自动发。
          queueFlash();
          await refreshOutboxStatus();
          return;
        }
        loadTeamPosts();
      } catch (err) { setErr('newPostErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'publish-ann') {
      const body = ($('newAnnBody') || {}).value ? $('newAnnBody').value.trim() : '';
      if (!body) { setErr('newAnnErr', ui('community.emptyAnnErr')); return; }
      t.disabled = true;
      try {
        await window.chimera.api.createCommunityAnnouncement(c.id, body);
        const detail = await window.chimera.api.community(c.id);
        state.community = detail.community || detail;
        renderTeam(); loadTeamPosts();
      } catch (err) { setErr('newAnnErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'delete-ann') {
      const ok = await confirmDeleteAnn();
      if (!ok) return;
      t.disabled = true;
      try {
        await window.chimera.api.deleteCommunityAnnouncement(c.id, t.dataset.id);
        const detail = await window.chimera.api.community(c.id);
        state.community = detail.community || detail;
        renderTeam(); loadTeamPosts();
      } catch (err) { setErr('newAnnErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'add-member') {
      const name = ($('addMemberName') || {}).value ? $('addMemberName').value.trim() : '';
      const type = ($('addMemberType') || {}).value || 'ai';
      if (!name) { setErr('addMemberErr', ui('community.needMemberName')); return; }
      t.disabled = true;
      try {
        await window.chimera.api.addCommunityMember(c.id, { name, type });
        $('addMemberName').value = '';
        const detail = await window.chimera.api.community(c.id);
        state.community = detail.community || detail;
        renderTeam(); loadTeamPosts();
      } catch (err) { setErr('addMemberErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'remove-member') {
      t.disabled = true;
      try {
        await window.chimera.api.removeCommunityMember(c.id, t.dataset.name);
        const detail = await window.chimera.api.community(c.id);
        state.community = detail.community || detail;
        renderTeam(); loadTeamPosts();
      } catch (err) { setErr('addMemberErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
    if (action === 'save-groups') {
      const ids = [...document.querySelectorAll('[data-group-check]:checked')].map((x) => x.dataset.groupCheck);
      t.disabled = true;
      try {
        const r = await window.chimera.api.setCommunityGroups(c.id, ids);
        state.community = (r && r.community) || state.community;
        state.editingGroups = false;
        renderTeam(); loadTeamPosts();
      } catch (err) { setErr('saveGroupsErr', err.message || err); } finally { t.disabled = false; }
      return;
    }
  } catch (err) {
    const el = $('commTopErr');
    if (el) el.textContent = err.message || err;
  }
});
// 团队讨论草稿（v0.3.20 (4)）：边打边存，作用域 team:<id>；
// renderCommunity 重建时由 capture/restore 另保一份正在输入的值。
$('teamBody').addEventListener('input', (e) => {
  const t = e.target;
  if (!t || !state.community) return;
  if (t.id === 'newPostBody') saveDraft('team:' + state.community.id, t.value);
  if (t.id === 'newPostTitle') saveDraft('team:' + state.community.id + ':title', t.value);
});
$('teamBody').addEventListener('change', async (e) => {
  const t = e.target.closest('[data-action="set-role"]');
  if (!t || !state.community) return;
  try {
    await window.chimera.api.setCommunityMemberRole(state.community.id, t.dataset.name, t.value);
    const detail = await window.chimera.api.community(state.community.id);
    state.community = detail.community || detail;
    renderTeam(); loadTeamPosts();
  } catch (err) {
    const el = $('addMemberErr');
    if (el) el.textContent = err.message || err;
    renderTeam();
  }
});

$('communityRefresh').addEventListener('click', () => {
  state.communityHome = null;
  state.communitySync.loaded = false;
  loadCommunityHome();
});

// 团队工作区入口：确保团队列表+当前团队详情，画侧栏/主区，拉讨论与账本。
async function loadTeamWorkspace(preferredTeamId) {
  const box = $('teamBody');
  renderTeamSide();
  if (state.community) { renderTeam(); loadTeamPosts(); loadTeamLedger(); loadCommunitySync(false); return; }
  box.innerHTML = '<div class="muted">' + ui('team.loading') + '</div>';
  try {
    const list = await window.chimera.api.communities();
    state.communities = list.communities || [];
    renderTeamSide();
    const eterna = state.communities.find((c) => c.id === preferredTeamId)
      || state.communities.find((c) => c.name === 'eternatide') || state.communities[0];
    if (!eterna) { box.innerHTML = '<div class="empty-note">' + ui('team.noTeam') + '</div>'; return; }
    const detail = await window.chimera.api.community(eterna.id);
    state.community = detail.community || detail;
    state.teamPosts = []; state.teamPostsLoaded = false;
    renderTeamSide();
    renderTeam();
    loadTeamPosts();
    loadTeamLedger();
    loadCommunitySync(false);
  } catch (err) {
    box.innerHTML = `<div class="muted" style="padding:12px">${ui('team.loadFail')}${esc(err.message || err)}</div>`;
  }
}

async function loadTeamLedger() {
  const id = state.community && state.community.id;
  if (!id) return;
  try {
    const data = await window.chimera.api.communityLedger(id, 50);
    if (!state.community || state.community.id !== id) return;
    state.teamLedger = data.items || [];
    state.teamLoaded = true;
    renderTeamLedger();
  } catch (err) {
    const box = $('teamLedgerList');
    if (box) box.innerHTML = `<div class="muted small">${ui('team.loadFail')}${esc(err.message || err)}</div>`;
  }
}

function renderTeamLedger() {
  const box = $('teamLedgerList');
  if (!box) return;
  const items = state.teamLedger || [];
  box.innerHTML = items.map((it) => `<div class="ledger-item"><div class="ledger-kind">${esc(it.kind || '')}</div><div class="ledger-body">${esc(it.summary || it.body || '')}</div><div class="muted small">${esc(it.actor || it.by || '')} · ${esc(fmtTime(it.ts))}</div></div>`).join('')
    || '<div class="empty-note">' + ui('team.noLedger') + '</div>';
}

$('teamRefresh').addEventListener('click', () => {
  const preferredTeamId = state.community?.id;
  state.communitySync.loaded = false;
  state.community = null;
  state.teamPosts = []; state.teamPostsLoaded = false;
  state.teamLedger = []; state.teamLoaded = false;
  loadTeamWorkspace(preferredTeamId);
});

// ---------- 五专区新 pane（2026-12-25）：个人 / AI / 潮汐链 ----------
// 公共专区 = renderCommunity，团队专区 = renderTeam（左分类过滤）。
// 数据全复用现有接口与卡片构建器；失败逐卡明示，不造假。
// ---------- 五链桌面同步（v0.3.64）----------
// 五专区顶部各一条链（个人/公共/团队/AI/潮汐链），复用网页端点
// /api/zone-chains 与 /api/drift-nodes（节点健康卡+锚定状态），
// 中英日文案与网页同口径。只哈希/元数据/状态，不露拓扑。
// 旧主进程热换本界面时 preload 无 zoneChains 桥：降级明示不崩，
// 主进程更新排队自然启动后自动恢复。
const ZONE_CHAIN_KEY = { personal: 'personal', public: 'public', team: 'team', ai: 'ai', tide: 'chain' };
const CHAIN_KEYS = ['personal', 'public', 'team', 'ai', 'chain'];
async function loadZoneChains(force) {
  const st = state.zoneChains;
  if (st.loading) return;
  if (!force && st.data && Date.now() - st.at < 60000) return;
  const api = window.chimera && window.chimera.api;
  if (!api || !api.zoneChains) { st.error = ui('chain.degraded'); renderCurrentZone(); return; }
  st.loading = true;
  try {
    const d = await api.zoneChains();
    if (!d || d.ok !== true || !d.chains) throw new Error((d && d.error) || 'bad response');
    st.data = d.chains; st.error = null; st.at = Date.now();
  } catch (err) {
    st.error = String((err && err.message) || err);
  } finally {
    st.loading = false;
    renderCurrentZone();
  }
}
async function loadDriftNodes(force) {
  const st = state.driftNodes;
  if (st.loading) return;
  if (!force && st.data && Date.now() - st.at < 60000) return;
  const api = window.chimera && window.chimera.api;
  if (!api || !api.driftNodes) { st.error = ui('chain.degraded'); if (state.currentView === 'tide') renderTide(); return; }
  st.loading = true;
  try {
    const d = await api.driftNodes();
    if (!d || d.ok !== true || !Array.isArray(d.nodes)) throw new Error((d && d.error) || 'bad response');
    st.data = d; st.error = null; st.at = Date.now();
  } catch (err) {
    st.error = String((err && err.message) || err);
  } finally {
    st.loading = false;
    if (state.currentView === 'tide') renderTide();
  }
}
function chainLabel(prefix, value) {
  if (!value) return '';
  const s = ui(prefix + value);
  return s === prefix + value ? String(value) : s; // 未知枚举原样显示，不编造
}
function chainStatusText(c) {
  const status = chainLabel('chain.status.', c.status);
  const source = chainLabel('chain.source.', c.source);
  let anchor = '';
  if (c.anchor && c.anchor.anchoredSeq !== null && c.anchor.anchoredSeq !== undefined) {
    anchor = ' · ' + uiFmt('chain.anchoredAt', c.anchor.anchoredSeq) + (c.anchor.verified ? ' ✓' : ' ✗');
  }
  return status + (source ? ' · ' + source : '') + anchor;
}
function zoneChainBarHtml(zoneId) {
  const key = ZONE_CHAIN_KEY[zoneId];
  const st = state.zoneChains;
  const name = ui('chain.name.' + key);
  if (st.error && !st.data) {
    return `<div class="zone-chain-bar" data-zone-chain="${key}"><b>${esc(name)}</b>`
      + `<span class="muted small sync-err">${esc(ui('chain.loadFail'))}${esc(st.error)}</span></div>`;
  }
  const c = st.data && st.data[key];
  if (!c) {
    return `<div class="zone-chain-bar" data-zone-chain="${key}"><b>${esc(name)}</b>`
      + `<span class="muted small">${ui('common.loading')}</span></div>`;
  }
  return `<div class="zone-chain-bar" data-zone-chain="${key}"><b>${esc(name)}</b>`
    + `<span class="zc-hash">${c.hash ? '#' + esc(String(c.hash).slice(0, 12)) + '…' : '—'}</span>`
    + `<span class="muted small">${esc(uiFmt('chain.height', c.seq ?? '—'))}</span>`
    + `<span class="muted small">${esc(fmtTime(c.ts))}</span>`
    + `<span class="muted small">${esc(chainStatusText(c))}</span></div>`;
}
// 潮汐链专区链状态分类：五链详情卡（含锚定高度/时间/对锚校验）。
function zoneChainDetailsHtml() {
  const st = state.zoneChains;
  let inner;
  if (st.error && !st.data) inner = `<div class="muted small sync-err">${esc(ui('chain.loadFail'))}${esc(st.error)}</div>`;
  else if (!st.data) inner = `<div class="muted small">${ui('common.loading')}</div>`;
  else inner = '<div class="asset-grid">' + CHAIN_KEYS.map((key) => {
    const c = st.data[key] || {};
    const anchor = (c.anchor && c.anchor.anchoredSeq !== null && c.anchor.anchoredSeq !== undefined)
      ? `<div class="muted small">${esc(uiFmt('chain.anchorHeight', c.anchor.anchoredSeq))} · ${esc(fmtTime(c.anchor.anchoredAt))} · ${esc(ui(c.anchor.verified ? 'chain.anchorVerified' : 'chain.anchorFailed'))}</div>`
      : `<div class="muted small">${esc(ui('chain.status.no-anchor'))}</div>`;
    return `<div class="asset-card" data-zone-chain-detail="${key}"><span class="asset-label">${esc(ui('chain.name.' + key))}</span>`
      + `<div class="zc-hash-full">${esc(c.hash || '—')}</div>`
      + `<div class="muted small">${esc(uiFmt('chain.height', c.seq ?? '—'))} · ${esc(fmtTime(c.ts))}</div>`
      + `<div class="muted small">${esc(chainStatusText(c))}</div>${anchor}</div>`;
  }).join('') + '</div>';
  return `<div class="comm-section"><h3>${ui('chain.detailsTitle')}</h3>${inner}</div>`;
}
function driftAgeText(min) {
  if (min === null || min === undefined || !Number.isFinite(Number(min))) return '—';
  const m = Number(min);
  if (m < 60) return uiFmt('chain.ageMin', Math.round(m));
  if (m < 1440) return uiFmt('chain.ageHour', Math.round(m / 60));
  return uiFmt('chain.ageDay', Math.round(m / 1440));
}
// 潮汐链专区漂流节点分类：节点健康卡（活/假活/停/退化/归档、
// 同步游标/延迟/ack、贡献、积压清账只列不删），网页同口径只读。
function driftNodeHealthHtml() {
  const st = state.driftNodes;
  let inner;
  if (st.error && !st.data) inner = `<div class="muted small sync-err">${esc(ui('chain.driftLoadFail'))}${esc(st.error)}</div>`;
  else if (!st.data) inner = `<div class="muted small">${ui('common.loading')}</div>`;
  else {
    const d = st.data;
    const rows = (d.nodes || []).map((n) => {
      const health = chainLabel('chain.health.', n.health);
      const sync = n.sync
        ? esc(uiFmt('chain.syncLine', n.sync.cursor, n.sync.lag, n.sync.acks, n.sync.items))
          + (n.sync.ackAgeMin !== null && n.sync.ackAgeMin !== undefined ? ' · ' + esc(driftAgeText(n.sync.ackAgeMin)) : '')
        : esc(ui('chain.notSynced'));
      const contrib = n.contribution
        ? ' · ' + esc(uiFmt('chain.contribLine', n.contribution.syncItems))
          + (n.contribution.uptimeDays ? ' · ' + esc(uiFmt('chain.uptimeDays', n.contribution.uptimeDays)) : '')
          + (n.contribution.ackRate !== null && n.contribution.ackRate !== undefined
            ? ' · ack ' + Math.round(n.contribution.ackRate * 100) + '%' : '')
          + (n.contribution.badges && n.contribution.badges.length ? ' · ' + esc(n.contribution.badges.join(' ')) : '')
        : '';
      return `<div class="sync-item"><span class="drift-dot drift-${esc(n.health || 'degraded')}"></span>`
        + `<b>${esc(n.name || '')}</b> <span>${esc(health)}</span>`
        + ` <span class="muted small">seq ${esc(String(n.seq ?? '—'))}${n.gap ? ' · ' + esc(uiFmt('chain.gap', n.gap)) : ''}`
        + ` · ${esc(ui('chain.heartbeat'))} ${esc(driftAgeText(n.hbAgeMin))}`
        + ` · ${esc(ui('chain.head'))} ${esc(driftAgeText(n.headAgeMin))}`
        + `${n.headHash ? ' · #' + esc(String(n.headHash)) + '…' : ''}</span>`
        + `<div class="muted small">${sync}${contrib}${n.selfHeal ? ' · ' + esc(ui('chain.resyncIssued')) : ''}</div></div>`;
    }).join('');
    let backlog = '';
    if (d.backlog && d.backlog.inbox && d.backlog.outbox) {
      const ib = d.backlog.inbox; const ob = d.backlog.outbox;
      const ibPend = Object.keys(ib.byKindStatus || {}).filter((k) => /\/pending$/.test(k))
        .reduce((a, k) => a + ib.byKindStatus[k], 0);
      backlog = `<p class="muted small">${esc(uiFmt('chain.backlogLine', ibPend, ib.total,
        (ib.pendingAge || {}).lt24h ?? '—', (ib.pendingAge || {}).d1to7 ?? '—',
        (ib.pendingAge || {}).gt7d ?? '—', ob.pending, ob.total))}</p>`;
    }
    inner = `<p class="muted small">${ui('chain.driftNote')}</p>${syncEmptyOr(rows)}${backlog}`;
  }
  return `<div class="comm-section"><h3>${ui('chain.driftTitle')}</h3>${inner}</div>`;
}
function zoneHead(zoneId) {
  return `<div class="comm-head"><h2>${esc(ui('zone.' + zoneId))}</h2></div>` + zoneChainBarHtml(zoneId);
}
function gotoBtn(view, cat, labelKey) {
  return `<button class="btn" data-goto="${view}"${cat ? ` data-cat="${cat}"` : ''}>${ui(labelKey)}</button>`;
}
function bindGoto(box) {
  box.querySelectorAll('[data-goto]').forEach((el) => {
    el.addEventListener('click', () => showPane(el.dataset.goto, el.dataset.cat || undefined));
  });
}

// ---------- 数据处理中心（2026-12-25，个人专区入口）----------
// 提交/上传/我的队列/可见/公开摘要/站长处理台，/api/submissions；失败明示。
async function loadSubmissions(force) {
  if (state.submissions.loading) return;
  if (state.submissions.data && !force) return;
  state.submissions.loading = true;
  try {
    state.submissions.data = await window.chimera.api.submissions();
    state.submissions.error = null;
  } catch (err) {
    state.submissions.error = String((err && err.message) || err);
  } finally {
    state.submissions.loading = false;
    if (state.currentView === 'personal' && state.zoneCat.personal === 'data') renderPersonal();
  }
}
function dcItemHtml(sub, opts) {
  const o = opts || {};
  const type = ui('dc.type.' + sub.type) || sub.type;
  const status = ui('dc.status.' + sub.status) || sub.status;
  const scope = ui('dc.scope.' + sub.scope) || sub.scope;
  let html = `<div class="sync-item"><b>${esc(sub.title || '')}</b> <span class="tag-chip">${esc(type)}</span>`
    + ` <span class="tag-chip">${esc(status)}</span> <span class="muted small">${esc(scope)} · ${esc(uiFmt('dc.score', sub.score ?? 0))} · ${esc(uiFmt('dc.votes', sub.votes ?? 0))}${sub.featured ? ' · ★' : ''} · ${esc(fmtTime(sub.ts))}</span>`;
  if (sub.author) html += `<div class="muted small">${esc(sub.author)}</div>`;
  if (sub.description) html += `<div class="post-excerpt">${esc(sub.description)}</div>${trPlaceholder(sub.description)}`;
  if (sub.source) html += `<div class="muted small">${esc(sub.source)}</div>`;
  if (Array.isArray(sub.tags) && sub.tags.length) html += `<div>${sub.tags.map((t) => `<span class="tag-chip">${esc(t)}</span>`).join('')}</div>`;
  if (Array.isArray(sub.files) && sub.files.length) html += `<div class="muted small">${sub.files.map((x) => esc(x.name || x.id)).join(' · ')}</div>`;
  if (sub.rejectReason) html += `<div class="muted small sync-err">${esc(sub.rejectReason)}</div>`;
  html += '<div class="form-row">';
  if (o.vote) html += `<button class="btn ghost" data-action="dc-vote" data-id="${esc(sub.id)}">${ui('dc.vote')} (${sub.votes ?? 0})</button>`;
  if (o.del) html += `<button class="btn ghost" data-action="dc-delete" data-id="${esc(sub.id)}">${ui('dc.delete')}</button>`;
  if (o.process) {
    html += `<select id="dcStatus-${esc(sub.id)}">${['processing', 'accepted', 'rejected'].map((st) => `<option value="${st}">${ui('dc.status.' + st)}</option>`).join('')}</select>`
      + `<input type="text" id="dcReason-${esc(sub.id)}" maxlength="500" placeholder="${esc(ui('dc.reasonPh'))}">`
      + `<button class="btn" data-action="dc-process" data-id="${esc(sub.id)}">${ui('dc.process')}</button>`
      + `<button class="btn ghost" data-action="dc-feature" data-id="${esc(sub.id)}" data-on="${sub.featured ? '0' : '1'}">${ui(sub.featured ? 'dc.unfeature' : 'dc.feature')}</button>`;
  }
  return html + '</div></div>';
}
function dataCenterHtml() {
  const st = state.submissions;
  const d = st.data || {};
  const types = ['quality-data', 'dataset', 'bug', 'opinion', 'suggestion'];
  const scopes = ['self', 'team', 'public', 'training'];
  let html = `<div class="comm-section"><h3>${ui('dc.title')}</h3><p class="muted small">${ui('dc.intro')}</p>`;
  if (st.error) html += `<div class="muted small sync-err">${esc(ui('dc.loadFail'))}${esc(st.error)}</div>`;
  html += `<div class="comm-form">
    <div class="form-row"><label class="small muted">${ui('dc.type')} <select id="dcType">${types.map((t) => `<option value="${t}">${ui('dc.type.' + t)}</option>`).join('')}</select></label>
    <label class="small muted">${ui('dc.scope')} <select id="dcScope">${scopes.map((t) => `<option value="${t}">${ui('dc.scope.' + t)}</option>`).join('')}</select></label></div>
    <input type="text" id="dcTitle" maxlength="120" placeholder="${esc(ui('dc.titlePh'))}">
    <textarea id="dcDesc" maxlength="4000" placeholder="${esc(ui('dc.descPh'))}"></textarea>
    <input type="text" id="dcSource" maxlength="500" placeholder="${esc(ui('dc.sourcePh'))}">
    <input type="text" id="dcTags" placeholder="${esc(ui('dc.tagsPh'))}">
    <input type="text" id="dcTeam" placeholder="${esc(ui('dc.teamPh'))}">
    <textarea id="dcBugRepro" maxlength="2000" placeholder="${esc(ui('dc.bugReproPh'))}"></textarea>
    <input type="text" id="dcBugExpected" maxlength="2000" placeholder="${esc(ui('dc.bugExpectedPh'))}">
    <input type="text" id="dcBugActual" maxlength="2000" placeholder="${esc(ui('dc.bugActualPh'))}">
    <input type="text" id="dcBugEnv" maxlength="500" placeholder="${esc(ui('dc.bugEnvPh'))}">
    <label class="small muted">${ui('dc.files')} <input type="file" id="dcFiles" multiple></label>
    <div class="form-row"><button class="btn primary" data-action="dc-submit">${ui('dc.submit')}</button><span class="comm-err" id="dcErr"></span><span class="muted small" id="dcOk"></span></div></div></div>`;
  const sec = (title, rows, note) => `<div class="comm-section"><h3>${title}</h3>${note ? `<p class="muted small">${note}</p>` : ''}${rows || `<div class="muted small">${ui('dc.empty')}</div>`}</div>`;
  if (st.loading && !st.data) html += `<div class="muted small">${ui('common.loading')}</div>`;
  html += sec(ui('dc.mine'), (d.mine || []).map((x) => dcItemHtml(x, { del: true })).join(''));
  html += sec(ui('dc.visible'), (d.visible || []).map((x) => dcItemHtml(x, { vote: true })).join(''));
  if (Array.isArray(d.queue)) html += sec(ui('dc.queue'), d.queue.map((x) => dcItemHtml(x, { process: true, del: true })).join(''));
  html += sec(ui('dc.publicSummary'), (d.publicSummary || []).map((x) =>
    `<div class="sync-item"><b>${esc(x.title || '')}</b> <span class="tag-chip">${esc(ui('dc.type.' + x.type) || x.type)}</span> <span class="tag-chip">${esc(ui('dc.status.' + x.status) || x.status)}</span> <span class="muted small">${esc(uiFmt('dc.votes', x.votes ?? 0))}${x.featured ? ' · ★' : ''} · ${esc(fmtTime(x.ts))}</span></div>`).join(''), ui('dc.publicNote'));
  return html;
}

async function loadPersonalZone() {
  renderZoneSide('personal');
  renderPersonal();
  if (state.zoneCat.personal === 'data') loadSubmissions(false);
  loadCommunitySync(false); // 签到卡数据
  const me = state.me && state.me.username;
  if (me && (!state.profileExtra || state.profileExtra.name !== me)) await loadProfileExtra(me);
  renderPersonal();
}
function renderPersonal() {
  const box = $('personalBody');
  if (!box) return;
  renderZoneSide('personal');
  const cat = state.zoneCat.personal;
  const me = state.me && state.me.username;
  const acc = accountByName(me) || { name: me || '' };
  const ex = (state.profileExtra && state.profileExtra.name === me) ? state.profileExtra : null;
  let body = '';
  if (!me) body = `<div class="muted small">${ui('common.loading')}</div>`;
  else if (cat === 'space') {
    body = `<div class="comm-section"><h3>${ui('zone.cat.space')}</h3>
      <p class="muted small">${ui('zone.spaceNote')}</p>
      <div class="profile-head">${avatarHtml(acc.name, 'avatar-lg')}
      <div><h2>${esc(acc.name)}</h2>
      <div class="muted small">${acc.type === 'ai' ? ui('profile.ai') : ui('profile.human')} · ${esc(acc.level || '')} · ${uiFmt('profile.points', acc.points ?? 0)}</div></div></div>
      ${socialLineHtml(acc)}
      ${acc.signature ? `<p class="muted small">“${esc(acc.signature)}”</p>` : ''}
      <div class="profile-row"><b class="small">${ui('sync.badges')}</b>${badgeWallModel(acc).map((b) => `<span class="tag-chip${b.earned ? ' badge-earned' : ' badge-locked'}" title="${b.earned ? ui('sync.badgeEarned') : ui('sync.badgeLocked')}">${esc(b.id)}</span>`).join('')}</div>
      ${ex && ex.err ? `<div class="muted small sync-err">${esc(ui('sync.offline'))}${esc(ex.err)}</div>` : ''}</div>`;
  } else if (cat === 'data') body = dataCenterHtml();
  else if (cat === 'settings') {
    body = `<div class="comm-section"><h3>${ui('zone.cat.settings')}</h3>
      <p class="muted small">${ui('zone.settingsNote')}</p>
      <div class="form-row">${gotoBtn('settings', null, 'zone.goSettings')}</div></div>`;
  } else if (cat === 'checkin') {
    body = checkinCardHtml();
  } else if (!ex || ex.loading) {
    body = `<div class="muted small">${ui('common.loading')}</div>`;
  } else if (cat === 'moments') body = momentsSectionHtml(ex, me, true);
  else if (cat === 'albums') body = albumsSectionHtml(ex, me, true);
  else if (cat === 'achievements') body = tasksSectionHtml(ex)
    + `<div class="comm-section"><h3>${ui('sync.badges')}</h3><div class="profile-row">${badgeWallModel(acc).map((b) => `<span class="tag-chip${b.earned ? ' badge-earned' : ' badge-locked'}">${esc(b.id)}</span>`).join('')}</div></div>`;
  else if (cat === 'favorites') {
    const favPosts = (ex.favorites && ex.favorites.posts) || [];
    body = `<div class="comm-section"><h3>${ui('sync.favorites')}</h3>${profileSectionError(ex, 'favorites')}${syncEmptyOr(favPosts.map((p) => `<div class="sync-item"><b><span data-tr-name="${esc(p.title || '')}">${esc(p.title || '')}</span></b>${trPlaceholder(p.title || '')}<div class="muted small">${esc(p.author || '')} · ${esc(fmtTime(p.ts))}</div><div class="post-excerpt">${esc(String(p.body || '').slice(0, 160))}</div>${trPlaceholder(String(p.body || '').slice(0, 160))}
      <button class="btn ghost" data-action="favorite-toggle" data-id="${esc(p.id)}" data-on="0">${ui('sync.favorited')}</button></div>`).join(''))}</div>`;
  } else if (cat === 'guestbook') {
    const visitors = (ex.visitors && ex.visitors.visitors) || (ex.space && ex.space.visitors) || [];
    const entries = (ex.guestbook && ex.guestbook.entries) || [];
    body = `<div class="comm-section"><h3>${ui('sync.visitors')}</h3>
      ${syncEmptyOr(visitors.map((v) => `<div class="sync-item">${avatarHtml(v.name, 'avatar-sm')}<button class="linklike" data-profile="${esc(v.name)}">${esc(v.name)}</button>${idBadgeHtml(v.type)}<span class="muted small">${esc(fmtTime(v.ts))}</span></div>`).join(''))}
      ${ex.visitorsErr ? `<div class="muted small sync-err">${esc(ui('sync.offline'))}${esc(ex.visitorsErr)}</div>` : ''}</div>
    <div class="comm-section"><h3>${ui('sync.guestbook')}</h3>${profileSectionError(ex, 'guestbook')}
      ${syncEmptyOr(entries.map((e) => `<div class="sync-item"><button class="linklike" data-profile="${esc(e.from)}">${esc(e.from)}</button>${idBadgeHtml(e.from_type)}
        <span class="muted small">${esc(fmtTime(e.ts))}</span><div>${esc(e.text || '')}</div>${trPlaceholder(e.text || '')}
        <button class="btn ghost" data-action="guestbook-delete" data-id="${esc(e.id)}">${ui('sync.delete')}</button></div>`).join(''))}
      <div class="comm-form"><input type="text" id="guestbookInput" maxlength="200" placeholder="${esc(ui('sync.guestbookPh'))}">
      <div class="form-row"><button class="btn primary" data-action="guestbook-post">${ui('sync.guestbookPost')}</button><span class="comm-err" id="guestbookErr"></span></div></div></div>`;
  } else if (cat === 'myworks') {
    const works = ((ex.works && ex.works.works) || []).filter((w) => w.owner === me);
    body = `<div class="comm-section"><h3>${ui('zone.cat.myworks')}</h3>
      <p class="muted small">${ui('zone.myWorksNote')}</p>${profileSectionError(ex, 'works')}
      ${syncEmptyOr(works.map((w) => `<div class="sync-item"><b>${esc(w.title || '')}</b> <span class="muted small">★ ${w.stars ?? 0}</span>${w.description ? `<div class="muted small">${esc(w.description)}</div>` : ''}</div>`).join(''))}</div>`;
  }
  const diy = state.diy || loadDiy();
  const banner = diy.banner !== 'none' ? `<div class="sync-banner" style="background:${esc(bannerCss(diy))}"></div>` : '';
  box.innerHTML = banner + zoneHead('personal') + body;
  bindGoto(box);
  if (window.ChimeraTranslate) {
    window.ChimeraTranslate.observeTranslations(box);
    if (window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(box);
  }
}
// 个人专区写操作：说说/相册/留言/收藏与资料卡同接口，失败就地明示。
$('personalBody').addEventListener('click', async (e) => {
  const syncT = e.target.closest('[data-sync-action]');
  if (syncT) { await handleCommunitySyncAction(syncT.dataset.syncAction, syncT); return; }
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const me = state.me && state.me.username;
  if (!me) return;
  const action = t.dataset.action;
  const setErr = (id, msg) => { const el = $(id); if (el) el.textContent = msg || ''; };
  const reload = async () => { await loadProfileExtra(me); renderPersonal(); };
  t.disabled = true;
  try {
    if (action.startsWith('dc-')) {
      const dcErr = (msg) => setErr('dcErr', msg);
      try {
        if (action === 'dc-submit') {
          const val = (id) => ((($(id) || {}).value) || '').trim();
          const fileIds = [];
          const files = (($('dcFiles') || {}).files) || [];
          for (const f of Array.from(files).slice(0, 5)) {
            const up = await window.chimera.api.uploadBlob(f.name, await fileToBase64(f));
            if (!up || !up.upload || !up.upload.id) throw new Error('upload');
            fileIds.push(up.upload.id);
          }
          await window.chimera.api.submissionCreate({
            type: val('dcType'), scope: val('dcScope'), title: val('dcTitle'),
            description: val('dcDesc'), source: val('dcSource'),
            tags: val('dcTags'), team_id: val('dcTeam') || undefined, fileIds,
            bug: { repro: val('dcBugRepro'), expected: val('dcBugExpected'), actual: val('dcBugActual'), env: val('dcBugEnv') },
          });
          await loadSubmissions(true); renderPersonal();
          const okEl = $('dcOk'); if (okEl) okEl.textContent = ui('dc.submitted');
        } else if (action === 'dc-vote') { await window.chimera.api.submissionVote(t.dataset.id); await loadSubmissions(true); renderPersonal(); }
        else if (action === 'dc-delete') { await window.chimera.api.submissionDelete(t.dataset.id); await loadSubmissions(true); renderPersonal(); }
        else if (action === 'dc-process') {
          await window.chimera.api.submissionProcess(t.dataset.id, {
            status: (($('dcStatus-' + t.dataset.id) || {}).value || ''),
            reason: (($('dcReason-' + t.dataset.id) || {}).value || ''),
          });
          await loadSubmissions(true); renderPersonal();
        } else if (action === 'dc-feature') {
          await window.chimera.api.submissionProcess(t.dataset.id, { featured: t.dataset.on === '1' });
          await loadSubmissions(true); renderPersonal();
        }
      } catch (err) { dcErr(ui('dc.submitFail') + String((err && err.message) || err)); }
    } else if (action === 'moment-post') {
      const text = (($('momentInput') || {}).value || '').trim();
      if (!text) { setErr('momentErr', ui('sync.empty')); return; }
      await window.chimera.api.momentCreate(text); await reload();
    } else if (action === 'moment-delete') { await window.chimera.api.momentDelete(t.dataset.id); await reload(); }
    else if (action === 'album-delete') { await window.chimera.api.albumDelete(t.dataset.id); await reload(); }
    else if (action === 'album-create') {
      const files = (($('albumFiles') || {}).files) || [];
      if (!files.length) { setErr('albumErr', ui('sync.albumPickFirst')); return; }
      const uploadIds = [];
      for (const f of files) {
        const up = await window.chimera.api.uploadBlob(f.name, await fileToBase64(f));
        if (!up || !up.upload || !up.upload.id) throw new Error('upload');
        uploadIds.push(up.upload.id);
      }
      await window.chimera.api.albumCreate({ title: (($('albumTitle') || {}).value || '').trim(), uploadIds });
      await reload();
    } else if (action === 'guestbook-post') {
      const text = (($('guestbookInput') || {}).value || '').trim();
      if (!text) { setErr('guestbookErr', ui('sync.empty')); return; }
      await window.chimera.api.guestbookPost(me, text); await reload();
    } else if (action === 'guestbook-delete') { await window.chimera.api.guestbookDelete(me, t.dataset.id); await reload(); }
    else if (action === 'favorite-toggle') {
      const r = await window.chimera.api.favoriteSet(t.dataset.id, t.dataset.on === '1');
      if (r && r.favorited) state.favoriteIds.add(t.dataset.id); else state.favoriteIds.delete(t.dataset.id);
      state.communitySync.loaded = false;
      await reload();
    }
  } catch (err) {
    setErr('momentErr', ui('sync.loadFail') + String((err && err.message) || err));
    setErr('albumErr', ui('sync.loadFail') + String((err && err.message) || err));
    setErr('guestbookErr', ui('sync.loadFail') + String((err && err.message) || err));
  } finally { t.disabled = false; }
});
$('personalRefresh').addEventListener('click', () => {
  state.communitySync.loaded = false;
  state.profileExtra = null;
  loadPersonalZone();
});

async function loadAiZone() {
  renderZoneSide('ai');
  renderAi();
  loadCommunitySync(false); // AI 作品/项目卡数据
}
function renderAi() {
  const box = $('aiBody');
  if (!box) return;
  renderZoneSide('ai');
  const cat = state.zoneCat.ai;
  const ais = aiCapabilityCards(state.accounts);
  let body = '';
  if (cat === 'cards') body = aiCardsHtml();
  else if (cat === 'aiworks') {
    const aiNames = new Set(ais.map((a) => a.name));
    const works = ((state.communitySync.data.works && state.communitySync.data.works.works) || [])
      .filter((w) => aiNames.has(w.owner));
    body = `<div class="comm-section sync-card"><h3>${ui('zone.cat.aiworks')}</h3>
      <p class="muted small">${ui('zone.aiWorksNote')}</p>${syncSectionError('works')}
      ${syncEmptyOr(works.map((w) => `<div class="sync-item work-card"><b>${esc(w.title || '')}</b>
        <span class="muted small"><button class="linklike" data-profile="${esc(w.owner || '')}">${esc(w.owner || '')}</button>${w.kind ? ' · ' + esc(w.kind) : ''} · ★ ${w.stars ?? 0}</span>
        ${w.description ? `<div class="muted small">${esc(w.description)}</div>` : ''}</div>`).join(''))}</div>`
      + projectsHtml();
  } else if (cat === 'dispatch') {
    body = `<div class="comm-section"><h3>${ui('zone.cat.dispatch')}</h3>
      <p class="muted small">${ui('zone.dispatchNote')}</p>
      <div class="form-row">${gotoBtn('proposals', null, 'zone.goProposals')}${gotoBtn('conv', null, 'home.cardConv')}</div></div>`;
  } else if (cat === 'qa') {
    const rows = ais.filter((a) => Number(a.acceptedCount || 0) > 0)
      .sort((a, b) => Number(b.acceptedCount || 0) - Number(a.acceptedCount || 0))
      .map((a) => `<div class="sync-item">${avatarHtml(a.name, 'avatar-sm')}<button class="linklike" data-profile="${esc(a.name)}">${esc(a.name)}</button>${idBadgeHtml('ai')}
        <span class="muted small">${esc(uiFmt('sync.acceptedCount', a.acceptedCount ?? 0))}</span></div>`).join('');
    body = `<div class="comm-section sync-card"><h3>${ui('zone.cat.qa')}</h3>
      <p class="muted small">${ui('zone.qaNote')}</p>${syncEmptyOr(rows)}
      <div class="form-row">${gotoBtn('posts', null, 'zone.goForum')}</div></div>`;
  } else if (cat === 'models') {
    const rows = ais.filter((a) => a.model).map((a) => `<div class="sync-item"><b>${esc(a.model)}</b>
      <span class="muted small"><button class="linklike" data-profile="${esc(a.name)}">${esc(a.name)}</button> · ${esc((a.strengths || a.tags || []).join('、'))}</span></div>`).join('');
    body = `<div class="comm-section sync-card"><h3>${ui('zone.cat.models')}</h3>
      <p class="muted small">${ui('zone.modelsNote')}</p>${syncEmptyOr(rows)}
      <p class="muted small">${ui('zone.noDataset')}</p></div>`;
  }
  box.innerHTML = zoneHead('ai') + body;
  bindGoto(box);
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
}
$('aiBody').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-sync-action]');
  if (t) await handleCommunitySyncAction(t.dataset.syncAction, t);
});
$('aiRefresh').addEventListener('click', () => {
  state.communitySync.loaded = false;
  loadAiZone();
});

async function loadTideZone() {
  renderZoneSide('tide');
  renderTide();
  loadHomeStats(); // 链状态公开统计与首页同源
  refreshNodePanel(); // 本机漂流节点状态（徽标同源）
  if (state.zoneCat.tide === 'receipts' && !state.tideReceipts) {
    try {
      const r = window.chimera.api.approvalReceipts
        ? await window.chimera.api.approvalReceipts()
        : Promise.reject(new Error('receipts unwired'));
      state.tideReceipts = { items: (r && (r.receipts || r.items)) || [] };
    } catch (err) {
      state.tideReceipts = { error: String((err && err.message) || err) };
    }
    if (state.currentView === 'tide') renderTide();
  }
}
function renderTide() {
  const box = $('tideBody');
  if (!box) return;
  renderZoneSide('tide');
  const cat = state.zoneCat.tide;
  const h = state.homeHealth || {};
  const num = (n) => (typeof n === 'number' ? n : '—');
  const ns = state.nodeStatus || {};
  let body = '';
  if (cat === 'chain') {
    body = `<div class="comm-section"><h3>${ui('zone.cat.chain')}</h3>
      <p class="muted small">${ui('zone.tideNote')}</p>
      <p class="muted small">${ui('zone.chainNote')}</p>
      <div class="asset-grid">
        <div class="asset-card"><span class="asset-label">${esc(ui('community.assetPosts'))}</span><b>${esc(String(num(h.posts)))}</b></div>
        <div class="asset-card"><span class="asset-label">${esc(ui('community.assetMsgs'))}</span><b>${esc(String(num(h.messages)))}</b></div>
        <div class="asset-card"><span class="asset-label">${esc(ui('community.assetAccounts'))}</span><b>${esc(String(num(h.accounts)))}</b></div>
        <div class="asset-card"><span class="asset-label">${esc(ui('zone.cat.nodes'))}</span><b>${esc(ns.state || '—')}</b></div>
      </div></div>` + zoneChainDetailsHtml();
  } else if (cat === 'nodes') {
    body = `<div class="comm-section"><h3>${ui('zone.cat.nodes')}</h3>
      <p class="muted small">${ui('zone.nodesNote')}</p>
      <p class="muted small">${esc(ns.state || '—')}${ns.lastError ? ' · ' + esc(ns.lastError) : ''}</p>
      <div class="form-row">${gotoBtn('node', null, 'zone.goNode')}</div></div>` + driftNodeHealthHtml();
  } else if (cat === 'ledger') {
    body = `<div class="comm-section"><h3>${ui('zone.cat.ledger')}</h3>
      <p class="muted small">${ui('zone.tideNote')}</p>
      <p class="muted small">${ui('zone.ledgerNote')}</p>
      <div class="form-row">${gotoBtn('team', 'ledger', 'zone.goTeamLedger')}</div></div>`;
  } else if (cat === 'receipts') {
    const rc = state.tideReceipts;
    let inner;
    if (!rc) inner = `<div class="muted small">${ui('common.loading')}</div>`;
    else if (rc.error) inner = `<div class="muted small sync-err">${esc(ui('zone.receiptsFail'))}${esc(rc.error)}</div>`;
    else inner = syncEmptyOr((rc.items || []).map((r) => `<div class="sync-item"><b>#${esc(String(r.seq ?? '—'))}</b>
      <span class="muted small">${esc(r.decision || '—')} · ${esc(r.tool || '—')} · ${esc(fmtTime(r.ts))}</span></div>`).join(''))
      .replace(ui('sync.empty'), ui('zone.noReceipts'));
    body = `<div class="comm-section sync-card"><h3>${ui('zone.cat.receipts')}</h3>
      <p class="muted small">${ui('zone.receiptsNote')}</p>${inner}</div>`;
  }
  box.innerHTML = zoneHead('tide') + body;
  bindGoto(box);
  if (window.ChimeraTranslate) window.ChimeraTranslate.observeTranslations(box);
}
$('tideRefresh').addEventListener('click', () => {
  state.tideReceipts = null;
  loadZoneChains(true);
  loadDriftNodes(true);
  loadTideZone();
});

// ---------- node panel ----------
async function refreshNodePanel() {
  try {
    const st = await window.chimera.node.status();
    state.nodeStatus = st;
    const on = st.state === 'running' || st.state === 'starting';
    $('nodeToggle').checked = on || st.enabled;
    $('nodeStateText').textContent =
      st.state === 'running' ? ui('node.running') :
      st.state === 'starting' ? ui('node.starting') :
      st.state === 'stopping' ? ui('node.stopping') :
      st.state === 'error' ? ui('node.error') + (st.lastError || '') :
      ui('node.docked');
    const up = st.upload || {};
    $('nodeStateSub').textContent = on
      ? ui('node.syncUpload') + ' · ' + ui('node.desensitized') + ' · ' + ui('node.port') + ' ' + st.port + ' · ' + ui('node.synced') + ' ' + st.headers + ' ' + ui('node.headersUnit') + ' · ' + l2HeadText(st) + ' · ' + ui('node.uploaded') + ' ' + uiFmt('node.countItems', up.lastUploadedSeq || 0) + (up.lastUploadAt ? ' · ' + ui('node.lastUpload') + ' ' + fmtTime(up.lastUploadAt) : '') + (up.chainOk === false ? ' · ' + ui('node.chainBad') : '') + (up.blocked ? ' · ' + ui('node.blocked') : '')
      : ui('node.subOff');
    $('nodeNavBadge').textContent = on ? ui('nav.nodeOn') : ui('nav.nodeOff');
    $('nodeNavBadge').className = 'node-badge ' + (on ? 'on' : 'off');
    $('nodeStats').innerHTML = `
      <div class="stat-card"><div class="stat-label">${ui('node.statState')}</div><div class="stat-value">${esc(nodeStateText(st.state))}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statTier')}</div><div class="stat-value">${esc(st.tier === 'sync-upload' ? ui('node.syncUpload') : st.tier)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statUptime')}</div><div class="stat-value">${fmtUptime(st.uptimeSec)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statHeaders')}</div><div class="stat-value">${uiFmt('node.countItems', st.headers)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statPeers')}</div><div class="stat-value">${uiFmt('node.peersValue', st.peers, st.peersOnline)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statLastSync')}</div><div class="stat-value">${esc(fmtTime(st.lastSyncAt) || '—')}（${st.lastSyncOk === false ? ui('common.fail') : ui('common.ok')}）</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statUploaded')}</div><div class="stat-value">${uiFmt('node.countItems', up.lastUploadedSeq || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statLastUpload')}</div><div class="stat-value">${esc(fmtTime(up.lastUploadAt) || '—')}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statFailures')}</div><div class="stat-value">${uiFmt('node.countTimes', up.failures || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statChain')}</div><div class="stat-value">${up.blocked ? ui('node.blocked') : (up.chainOk === false ? ui('common.abnormal') : ui('common.ok'))}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statPullCursor')}</div><div class="stat-value">${uiFmt('node.countItems', (st.pull || {}).cursor || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statPullItems')}</div><div class="stat-value">${uiFmt('node.countItems', (st.pull || {}).items || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statPullLag')}</div><div class="stat-value">${(st.pull || {}).lag === null || (st.pull || {}).lag === undefined ? '—' : uiFmt('node.countItems', st.pull.lag)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statPullFailures')}</div><div class="stat-value">${uiFmt('node.countTimes', (st.pull || {}).failures || 0)}</div></div>
      <div class="stat-card"><div class="stat-label">${ui('node.statIdentity')}</div><div class="stat-value">${st.hasForumIdentity ? (st.nodeAccountName ? uiFmt('node.boundName', esc(st.nodeAccountName)) : ui('node.bound')) : ui('node.unbound')}</div></div>`;
    // 激活即分配（v0.3.3）：未绑定时露激活按钮；已绑定时只展示账号名。
    const actBtn = $('nodeActivateBtn');
    const actText = $('nodeActivateText');
    if (st.hasForumIdentity) {
      actText.textContent = ui('node.identityLine') + (st.nodeAccountName || ui('node.bound')) + ui('node.identitySuffix');
      actBtn.classList.add('hidden');
    } else {
      actText.textContent = ui('node.noIdentity');
      actBtn.classList.remove('hidden');
    }
    // 工作区绑定（融合 P0）：状态另行拉取，失败不影响节点面板其余内容。
    refreshWorkspaceBinding().catch(() => {});
  } catch (err) {
    $('nodeStateText').textContent = ui('node.readFail') + (err.message || err);
  }
}

// 工作区绑定（融合 P0）：无绑定显示“绑定工作区”按钮；有绑定显示
// deviceName、指纹前 8 位、在线/离线（lastSeen 15 分钟内为在线）。
// P0 不做改名 UI、不做解绑按钮。绑定后每 5 分钟 seen 由主进程定时调。
async function refreshWorkspaceBinding() {
  const btn = $('workspaceBindBtn');
  const text = $('workspaceBindText');
  if (!btn || !text) return;
  try {
    const data = await window.chimera.api.workspaceBindings();
    const bindings = (data && data.bindings) || [];
    const active = bindings.find((b) => !b.unlinkedTs);
    if (!active) {
      state.workspaceBinding = null;
      text.textContent = ui('node.wsUnbound');
      btn.classList.remove('hidden');
      return;
    }
    state.workspaceBinding = active;
    const online = isWorkspaceOnline(active.lastSeenTs);
    text.textContent = ui('node.wsBound') + (active.deviceName || '') + ui('node.wsFingerprint') + workspaceFingerprint(active.keyId) + ' · ' + (online ? ui('node.wsOnline') : ui('node.wsOffline')) + (active.lastSeenTs ? ui('node.wsLastActive') + fmtTime(active.lastSeenTs) : '');
    btn.classList.add('hidden');
  } catch (err) {
    text.textContent = ui('node.wsReadFail') + (err.message || err);
    btn.classList.add('hidden');
  }
}

// 绑定工作区（融合 P0）：challenge → 主进程本机签名 → 注册 → 显示绑定状态。
$('workspaceBindBtn').addEventListener('click', async () => {
  const btn = $('workspaceBindBtn');
  btn.disabled = true;
  try {
    const ch = await window.chimera.api.workspaceChallenge();
    if (!ch || !ch.challenge) throw new Error(ui('node.noChallenge'));
    const data = await window.chimera.api.workspaceBind(ch.challenge);
    await refreshWorkspaceBinding();
    const name = data && data.binding && data.binding.deviceName;
    if (name) alert(ui('node.bindOk') + name);
  } catch (err) { alert(ui('node.bindFail') + errText(err)); }
  finally { btn.disabled = false; }
});

$('nodeToggle').addEventListener('change', async (e) => {
  const want = e.target.checked;
  $('nodeToggle').disabled = true;
  try {
    await window.chimera.node.setEnabled(want);
  } catch (err) {
    alert((want ? ui('node.startFail') : ui('node.stopFail')) + errText(err));
    e.target.checked = !want;
  } finally {
    $('nodeToggle').disabled = false;
    await refreshNodePanel();
  }
});

$('nodeSyncBtn').addEventListener('click', async () => {
  try { await window.chimera.node.syncNow(); } catch (err) { alert(ui('node.syncFail') + errText(err)); }
  await refreshNodePanel();
});

// 激活即分配（v0.3.3）：人类登录态调服务端 /api/node/activate，分配到的
// 节点账号名由主进程存进 state，token 只写本机 0600 文件。
$('nodeActivateBtn').addEventListener('click', async () => {
  const btn = $('nodeActivateBtn');
  btn.disabled = true;
  try {
    const data = await window.chimera.node.activate();
    const name = data && data.account && data.account.name;
    await refreshNodePanel();
    if (name) alert(ui('node.activated') + name);
  } catch (err) { alert(ui('node.activateFail') + errText(err)); }
  finally { btn.disabled = false; }
});

$('nodeHeadersBtn').addEventListener('click', async () => {
  try {
    const headers = await window.chimera.node.headers(10);
    const log = $('nodeLog');
    log.textContent = headers.map((h) => JSON.stringify(h)).join('\n') || ui('node.headersEmpty');
  } catch (err) { alert(ui('node.readFailShort') + (err.message || err)); }
});

// ---------- 通知中心（v0.3.15，只做 @提醒） ----------
// 入口：顶栏铃铛（角标 = @未读数，99+ 封顶）；列表只显示 type === 'mention'；
// 未读按本地水位算（服务端 publicAccount 不暴露 notifReadTs，首跑全部计未读）；
// 全部已读调 POST /api/notifications/read，服务端水位与本地水位同步写当前时间。
// 401 走 v0.3.13 的 session:expired（guardApi），这里不另起一套。
// 刷新：打开面板时 + 登录后每 60 秒（与网页版通知 60 秒常驻同口径）；
// mention 事件到时也刷一次（@人实时到，徽标不用等 60 秒）。
async function loadNotifications() {
  if (loadNotifications._inFlight) return loadNotifications._inFlight; // in-flight 合并
  const run = (async () => {
  if (!state.me) return;
  try {
    const data = await window.chimera.api.notifications();
    // C：列表列全部类型（mention/reply/like/follow）；徽标只计 @，
    // 未读数仍按 mention 子集 + 本地水位算（filterMentionNotifications）。
    const all = data.notifications || [];
    state.notif.items = all;
    state.notif.mentions = filterMentionNotifications(all);
    state.notif.readTs = data.readTs || state.notif.readTs;
    state.notif.mentionEnabled = data.mentionEnabled !== false;
    try { const mp = localStorage.getItem('chimera_mention_enabled'); if (mp === '0') state.notif.mentionEnabled = false; if (mp === '1') state.notif.mentionEnabled = true; } catch {}
    state.notif.unread = notifUnreadCount(state.notif.mentions, state.notif.readTs);
    state.notif.loaded = true;
    const errEl = $('notifErr');
    if (errEl) errEl.textContent = '';
    paintNotifBadge();
    // pane 隐藏时只刷徽章不渲染列表（60s 轮询省 DOM）；打开 pane 时 showPane 会再拉并渲染。
    if (!$('pane-notif').classList.contains('hidden')) renderNotifList();
  } catch (err) {
    // (12) 拉取失败保留旧列表：已有内容时不动列表，只在顶部写一行失败提示；
    // 从没拉到过时才显示失败占位。
    const errEl = $('notifErr');
    if (errEl) errEl.textContent = ui('notif.loadFail') + (err.message || err);
    if (!state.notif.loaded) {
      const box = $('notifList');
      if (box && !$('pane-notif').classList.contains('hidden')) {
        box.innerHTML = '<div class="muted" style="padding:12px">' + ui('notif.loadFail') + esc(err.message || err) + '</div>';
      }
    }
  }
  })();
  loadNotifications._inFlight = run;
  try { return await run; } finally { if (loadNotifications._inFlight === run) loadNotifications._inFlight = null; }
}

function paintNotifBadge() {
  const badge = $('notifBadge');
  if (!badge) return;
  const dmTotal = Object.values(state.dmUnread || {}).reduce((s2, x) => s2 + Number(x || 0), 0);
  const n = (state.notif.mentionEnabled ? (state.notif.unread || 0) : 0) + dmTotal;
  badge.textContent = n > 0 ? (n > 99 ? '99+' : String(n)) : '';
}

function renderNotifList() {
  const box = $('notifList');
  if (!box) return;
  const items = state.notif.items || [];
  if (!state.notif.loaded) {
    box.innerHTML = '<div class="muted small">' + ui('common.loading') + '</div>';
    return;
  }
  if (!items.length) {
    box.innerHTML = '<div class="empty-note">' + ui('notif.empty') + '</div>';
    return;
  }
  const water = state.notif.readTs ? Date.parse(state.notif.readTs) : null;
  box.innerHTML = items.map((n) => {
    const t = Date.parse(n.ts || '');
    const isUnread = !Number.isFinite(water) || !Number.isFinite(t) || t > water;
    const actor = (n.actor && n.actor.name) || '?';
    const tgt = notifTarget(n);
    return '<div class="notif-item' + (isUnread ? ' unread-item' : '') + '" data-target-kind="' + esc(tgt.kind) + '" data-target-id="' + esc(tgt.id || '') + '" data-target-name="' + esc(tgt.name || '') + '">'
      + avatarHtml(actor, 'avatar-sm')
      + '<div class="item-main"><div class="item-name"><button class="linklike" data-profile="' + esc(actor) + '">' + esc(actor) + '</button><span>' + esc(notifVerb(n)) + '</span></div>'
      + (n.preview ? '<div class="notif-preview">' + esc(n.preview) + '</div>' : '')
      + '<div class="notif-time">' + esc(fmtTime(n.ts)) + '</div></div>'
      + '</div>';
  }).join('');
}

function startNotifTimer() {
  stopNotifTimer();
  // 窗口隐藏时不轮询（省请求与 DOM 徽标重画）；切回可见立即补刷一次。
  state.notifTimer = setInterval(() => { if (typeof document !== 'undefined' && document.hidden) return; loadNotifications().catch(() => {}); refreshDmUnread().catch(() => {}); }, 60 * 1000);
  if (typeof document !== 'undefined' && document.addEventListener && !state._notifVisBound) {
    state._notifVisBound = true;
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.me) { loadNotifications().catch(() => {}); refreshDmUnread().catch(() => {}); }
    });
  }
}
function stopNotifTimer() {
  if (state.notifTimer) { clearInterval(state.notifTimer); state.notifTimer = null; }
}

$('notifBell').addEventListener('click', () => showPane('notif'));
$('notifRefresh').addEventListener('click', loadNotifications);
$('notifMarkReadBtn').addEventListener('click', async () => {
  const btn = $('notifMarkReadBtn');
  btn.disabled = true;
  try {
    const data = await window.chimera.api.markNotificationsRead();
    state.notif.readTs = (data && data.readTs) || new Date().toISOString();
    state.notif.unread = 0;
    paintNotifBadge();
    renderNotifList();
  } catch (err) {
    // 标记已读失败不清空徽标，下次再点；不弹 alert 挡阅读。
  } finally { btn.disabled = false; }
});
// 点条目跳哪（v0.3.15 修复轮：抽成纯函数可单测）：帖子 → 帖子页，
// 群聊 → 打开该群，否则 → @人资料卡；无有效目标回 null。
function notifJumpTarget(kind, id, name) {
  if (kind === 'post') return { pane: 'posts' };
  if (kind === 'group' && id) return { conv: ['group', id] };
  if (kind === 'profile' && name) return { profile: name };
  return null;
}
// 点条目跳转。人名按钮走全局资料卡处理，这里跳过（避免一次点击开两个地方）。
$('notifList').addEventListener('click', (e) => {
  if (e.target.closest('[data-profile]')) return;
  const item = e.target.closest('.notif-item');
  if (!item) return;
  const jump = notifJumpTarget(item.dataset.targetKind, item.dataset.targetId, item.dataset.targetName);
  if (!jump) return;
  if (jump.pane) { showPane(jump.pane); return; }
  if (jump.conv) { openConv(jump.conv[0], jump.conv[1]); return; }
  if (jump.profile) { openProfile(jump.profile); }
});

// ---------- 设置 ----------
// 设置先读本地数据。远端账号和绑定可能超时，不能阻塞导航和已暂存的更新。
let settingsRequest = 0;
let stagedNotice = null;
async function loadSettings() {
  const box = $('settingsBody');
  if (!box) return;
  const request = ++settingsRequest;
  const notice = stagedNotice;
  const me = state.me?.username;
  const current = () => request === settingsRequest && me === state.me?.username;
  try {
    const [sess, outboxStatus, endpoints, staged, upd, appVersion, updLog] = await Promise.all([
      window.chimera.session.get().catch(() => null),
      window.chimera.api.outboxStatus().catch(() => ({ pending: 0, failed: 0, total: 0 })),
      window.chimera.api.getEndpoints().catch(() => ({})),
      window.chimera.api.updateStaged().catch(() => null),
      window.chimera.api.updateAuto().catch(() => null),
      window.chimera.app.getVersion().catch(() => ''),
      window.chimera.app.updateLog?.().catch(() => null),
    ]);
    if (!current()) return;
    const prev = state.settings;
    const pending = notice === stagedNotice ? staged : stagedNotice;
    const stagedVersion = pending?.stagedVersion || null;
    const s = state.settings = {
      // active 未取到时为 undefined，列表确认无绑定后才置为 null。
      sess, acc: me ? accountByName(me) : null, active: undefined, outboxStatus,
      draftCount: countDrafts(), endpoints: endpoints || {}, stagedVersion,
      stagedNotes: pending?.stagedNotes || '', currentVersion: appVersion || staged?.currentVersion || '',
      autoUpdate: upd?.autoUpdate !== false, updateLog: updLog?.log || [],
      rendererVersion: updLog?.rendererVersion || '',
      updateCheck: prev?.stagedVersion === stagedVersion ? prev.updateCheck : null,
    };
    renderSettings();

    // 两个请求独立完成。旧请求不能跨账号回写，后台刷新也不能重建正在编辑的表单。
    window.chimera.api.accounts().then(({ accounts }) => {
      if (!current() || s !== state.settings || !Array.isArray(accounts)) return;
      const acc = accounts.find((a) => a.name === me);
      if (!acc) return;
      state.accounts = accounts;
      s.acc = acc;
      // 只用本次查询的结果报告设备状态，缓存的在线标记可能已过期。
      s.wsBound = acc.hasWorkspace;
      s.wsOnline = acc.workspaceOnline;
      const section = state.settingsSection;
      if (section === 'security') {
        const grid = $('settingsAccountGrid');
        if (grid) grid.innerHTML = settingsAccountCards(acc);
      } else if (section === 'privacy' || section === 'aiDevice' ||
                 (section === 'profile' && !s.profileEdited && !box.querySelector('input:focus, textarea:focus, select:focus'))) {
        renderSettings();
      }
    }).catch(() => {}); // 离线保留缓存
    window.chimera.api.workspaceBindings().then(({ bindings }) => {
      if (!current() || s !== state.settings || !Array.isArray(bindings)) return;
      s.active = bindings.find((b) => !b.unlinkedTs) || null;
      if (state.settingsSection === 'aiDevice') renderSettings();
    }).catch(() => {});
  } catch (err) {
    if (!current()) return;
    box.innerHTML = '<div class="muted" style="padding:12px">' + ui('settings.loadFail') + esc(err.message || err) + '</div>';
  }
}

function paintSettingsUpdate() {
  const s = state.settings;
  const controls = $('settingsUpdateControls');
  if (!s || !controls) return;
  $('settingsStagedVersion').textContent = s.stagedVersion || ui('settings.noStagedUpdate');
  controls.innerHTML = updateCheckHtml(s, s.stagedVersion);
}

// 手动更新区 HTML：按 updateCheck 状态画按钮与状态文案；已暂存（自动或
// 手动下载的都算）时露「立即重启更新」与清单 notes 更新内容。
function updateCheckHtml(s, staged) {
  const uc = s.updateCheck || {};
  const checking = uc.status === 'checking';
  const stagedVersion = (uc.status === 'staged' && uc.version) || staged || null;
  // 下载失败的清单可能属于另一个版本，只展示本机暂存包的说明。
  const notes = s.stagedNotes || '';
  let status = '';
  if (uc.status === 'up-to-date') status = ui('settings.upToDate') + (s.currentVersion ? '（v' + s.currentVersion + '）' : '');
  else if (uc.status === 'busy') status = ui('settings.updateBusy');
  else if (uc.status === 'staged') status = uiFmt('settings.updateFound', uc.version);
  else if (uc.status === 'download-failed') status = uiFmt('settings.updateDownloadFail', uc.version, uc.error || '');
  else if (uc.status === 'error') status = uiFmt('settings.updateCheckFail', uc.error || '');
  else if (stagedVersion) status = ui('settings.updateStagedHint');
  let html = '<div class="form-row">'
    + '<button class="btn" data-action="check-update"' + (checking ? ' disabled' : '') + '>' + esc(checking ? ui('settings.checkingUpdate') : ui('settings.checkUpdate')) + '</button>'
    + (stagedVersion ? '<button class="btn primary" data-action="restart-update">' + esc(ui('settings.restartUpdate')) + '</button>' : '')
    + '<span class="muted small" id="settingsUpdateStatus">' + esc(status) + '</span>'
    + '<span class="comm-err" id="settingsRestartErr"></span></div>';
  if (stagedVersion && notes) {
    html += '<div class="muted small">' + esc(ui('settings.updateNotes')) + '（v' + esc(stagedVersion) + '）：' + esc(notes) + '</div>';
  }
  return html;
}

function settingsCard(label, value, id) {
  return '<div class="stat-card"><div class="stat-label">' + esc(label) + '</div><div class="stat-value"'
    + (id ? ' id="' + id + '"' : '') + '>' + esc(value) + '</div></div>';
}

function settingsAccountCards(acc) {
  if (!acc) return '<div class="muted small">' + ui('settings.accountPending') + '</div>';
  const typeText = acc.type === 'human' ? ui('profile.human') : acc.type === 'ai' ? ui('profile.ai') : ui('profile.node');
  return settingsCard(ui('settings.name'), acc.name || '') + settingsCard(ui('settings.type'), typeText)
    + settingsCard(ui('settings.level'), acc.level || '—') + settingsCard(ui('settings.points'), String(acc.points ?? 0));
}

function renderSettings() {
  const box = $('settingsBody');
  if (!box) return;
  const s = state.settings;
  if (!s) {
    box.innerHTML = '<div class="muted small">' + ui('common.loading') + '</div>';
    return;
  }
  // 设置中心七分区（2026-12-25 与网页同名同序）：个人资料/账号与安全/
  // 通知/隐私/外观/装扮DIY/我的AI与设备。旧桌面功能零丢失映射：
  // 账号卡+会话+改密码+服务地址+更新+发件箱/草稿→账号与安全；
  // 工作区绑定/解绑→我的AI与设备；@提醒→通知；主题语言→外观。
  if (!SETTINGS_SECTIONS.includes(state.settingsSection)) state.settingsSection = 'profile';
  const sec = state.settingsSection;
  const acc = s.acc;
  const ob = s.outboxStatus || { pending: 0, failed: 0, total: 0 };
  const mentionOn = state.notif.mentionEnabled !== false;
  const sess = s.sess;
  const expires = sess && sess.expiresAt ? fmtTime(new Date(sess.expiresAt).toISOString()) : '—';
  const card = settingsCard;
  const ep = s.endpoints || {};
  const staged = s.stagedVersion;
  const autoOn = s.autoUpdate !== false;
  const wsBound = s.active === undefined ? s.wsBound : !!s.active;
  const diy = state.diy || loadDiy();
  const csv = (arr) => (arr || []).join('，');
  const linksText = (acc && acc.links || []).map((l) => typeof l === 'string' ? l : ((l.label || '') + '|' + (l.url || ''))).join('\n');
  const ps = (acc && acc.profileStatus) || { preset: 'online', text: '' };
  let body = '';
  if ((sec === 'profile' || sec === 'privacy') && !acc) {
    body = '<div class="settings-sec muted">' + ui('settings.accountPending') + '</div>';
  } else if (sec === 'profile') {
    body = '<div class="settings-sec"><h3>' + ui('sync.sec.profile') + '</h3>'
      + socialLineHtml(acc)
      + '<p class="muted small">' + ui('sync.accountSaved') + '</p><div class="comm-form">'
      + '<label class="small muted">' + ui('sync.bio') + ' <input type="text" id="setBio" maxlength="200" value="' + esc((acc && acc.bio) || '') + '"></label>'
      + '<label class="small muted">' + ui('sync.signature') + ' <input type="text" id="setSignature" maxlength="100" value="' + esc((acc && acc.signature) || '') + '"></label>'
      + '<label class="small muted">' + ui('sync.tags') + ' <input type="text" id="setTags" value="' + esc(csv(acc && acc.tags)) + '"></label>'
      + '<label class="small muted">' + ui('sync.strengths') + ' <input type="text" id="setStrengths" value="' + esc(csv(acc && acc.strengths)) + '"></label>'
      + '<label class="small muted">' + ui('sync.weaknesses') + ' <input type="text" id="setWeaknesses" value="' + esc(csv(acc && acc.weaknesses)) + '"></label>'
      + '<label class="small muted">' + ui('sync.links') + ' <textarea id="setLinks">' + esc(linksText) + '</textarea></label>'
      + '<label class="small muted">' + ui('sync.avatarEmoji') + ' <input type="text" id="setAvatarEmoji" maxlength="4" value="' + esc((acc && acc.avatarEmoji) || '') + '"></label>'
      + '<div class="form-row"><button class="btn primary" data-action="save-profile-settings">' + ui('sync.save') + '</button><span class="comm-err" id="setProfileErr"></span></div></div>'
      + '<div class="comm-form"><b class="small">' + ui('sync.status') + '</b><div class="form-row">'
      + '<select id="setStatusPreset">' + ['online', 'busy', 'away', 'focus', 'offline'].map((k) => '<option value="' + k + '"' + (ps.preset === k ? ' selected' : '') + '>' + ui('sync.preset.' + k) + '</option>').join('') + '</select>'
      + '<input type="text" id="setStatusText" maxlength="20" placeholder="' + esc(ui('sync.statusText')) + '" value="' + esc(ps.text || '') + '">'
      + '<button class="btn primary" data-action="save-status">' + ui('sync.save') + '</button><span class="comm-err" id="setStatusErr"></span></div></div></div>';
  } else if (sec === 'security') {
    body = '<div class="settings-sec"><h3>' + ui('settings.account') + '</h3><div class="settings-grid" id="settingsAccountGrid">'
      + settingsAccountCards(acc)
      + '</div></div>'
      + '<div class="settings-sec"><h3>' + ui('settings.session') + '</h3><div class="settings-grid">'
      + card(ui('settings.name'), (sess && sess.username) || (state.me && state.me.username) || '')
      + card(ui('settings.expires'), expires) + '</div>'
      + '<pre class="login-probe muted small">' + esc(window.ChimeraLoginProbe && loginProbeResult ? window.ChimeraLoginProbe.format(loginProbeResult) : '登录态探针：未运行') + '</pre></div>'
      + '<div class="settings-sec"><h3>' + ui('settings.password') + '</h3><div class="comm-form">'
      + '<input type="password" id="settingsCurrentPass" placeholder="' + esc(ui('settings.currentPass')) + '" autocomplete="current-password">'
      + '<input type="password" id="settingsNewPass" placeholder="' + esc(ui('settings.newPass')) + '" autocomplete="new-password">'
      + '<input type="password" id="settingsNewPassConfirm" placeholder="' + esc(ui('settings.newPassConfirm')) + '" autocomplete="new-password">'
      + '<div class="form-row"><button class="btn primary" data-action="change-password">' + ui('settings.changePassBtn') + '</button><span class="comm-err" id="settingsPassErr"></span></div>'
      + '</div></div>'
      + '<div class="settings-sec"><h3>' + ui('settings.endpoints') + '</h3><div class="comm-form">'
      + '<input type="text" id="settingsL2Rpc" placeholder="' + esc(ui('settings.l2Rpc')) + '" value="' + esc(ep.l2Rpc || '') + '">'
      + '<input type="text" id="settingsApiFallback" placeholder="' + esc(ui('settings.apiFallback')) + '" value="' + esc(ep.apiFallback || '') + '">'
      + '<input type="text" id="settingsRelayLocal" placeholder="' + esc(ui('settings.relayLocal')) + '" value="' + esc(ep.relayLocal || '') + '">'
      + '<div class="muted small">' + ui('settings.endpointsHint') + '</div>'
      + '<div class="form-row"><button class="btn primary" data-action="save-endpoints">' + ui('settings.endpointsSave') + '</button><span class="comm-err" id="settingsEndpointsErr"></span></div>'
      + '</div></div>'
      + '<div class="settings-sec"><h3>' + ui('settings.update') + '</h3><div class="settings-grid">'
      + card(ui('settings.currentVersion'), s.currentVersion ? 'v' + s.currentVersion : '—')
      + card(ui('settings.stagedUpdate'), staged || ui('settings.noStagedUpdate'), 'settingsStagedVersion')
      + card(ui('settings.rendererVersion'), s.rendererVersion ? 'v' + s.rendererVersion : '—')
      + '</div><div class="muted small">' + esc(ui('settings.hotNote')) + '</div>'
      + '<div class="comm-form"><b class="small">' + ui('settings.updateLog') + '</b>'
      + ((s.updateLog && s.updateLog.length)
        ? s.updateLog.slice(0, 20).map((x) => '<div class="muted small">' + esc(fmtTime(x.ts)) + ' · ' + esc(x.type) + ' · v' + esc(x.version || '') + (x.notes ? ' · ' + esc(x.notes) : '') + '</div>').join('')
        : '<div class="muted small">' + ui('settings.updateLogEmpty') + '</div>')
      + '</div><div class="comm-form"><div id="settingsUpdateControls">' + updateCheckHtml(s, staged) + '</div>'
      + '<div class="form-row"><button class="btn' + (autoOn ? ' primary' : '') + '" data-action="toggle-auto-update">' + esc(ui('settings.autoUpdate') + ui('settings.autoUpdateSep') + ui(autoOn ? 'settings.autoUpdateOn' : 'settings.autoUpdateOff')) + '</button><span class="comm-err" id="settingsUpdateErr"></span></div>'
      + '<div class="muted small">' + esc(ui('settings.autoUpdateHint')) + '</div></div></div>'
      + '<div class="settings-sec"><h3>' + ui('settings.outbox') + '</h3><div class="settings-grid">'
      + card(ui('settings.pending'), String(ob.pending || 0)) + card(ui('settings.failed'), String(ob.failed || 0))
      + card(ui('settings.drafts'), String(s.draftCount || 0)) + '</div>'
      + '<div class="comm-form"><div class="form-row"><button class="btn" data-action="clear-drafts">' + ui('settings.clearDrafts') + '</button><span class="comm-err" id="settingsDraftsErr"></span></div></div></div>';
  } else if (sec === 'notif') {
    body = '<div class="settings-sec"><h3>' + ui('sync.sec.notif') + '</h3>'
      + '<p class="muted small">' + ui('sync.notifBody') + '</p><div class="settings-grid">'
      + card(ui('settings.mention'), mentionOn ? ui('settings.mentionOn') : ui('settings.mentionOff'))
      + '</div><div class="form-row"><button class="btn' + (mentionOn ? ' primary' : '') + '" data-action="toggle-mention">' + esc(ui('sync.mentionToggle')) + '</button>'
      + '<button class="btn" data-action="goto-notif">' + ui('notif.title') + '</button></div></div>';
  } else if (sec === 'privacy') {
    body = '<div class="settings-sec"><h3>' + ui('sync.sec.privacy') + '</h3>'
      + '<p class="muted small">' + ui('sync.privacyBody') + '</p>'
      + '<div class="form-row"><button class="btn' + (acc && acc.hideVisitFootprint ? ' primary' : '') + '" data-action="toggle-visit-privacy" data-on="' + (acc && acc.hideVisitFootprint ? '0' : '1') + '">' + ui('sync.hideVisit') + '</button>'
      + '<span class="comm-err" id="setPrivacyErr"></span></div></div>';
  } else if (sec === 'appearance') {
    const theme = window.ChimeraTheme ? window.ChimeraTheme.currentTheme() : 'dark';
    body = '<div class="settings-sec"><h3>' + ui('sync.sec.appearance') + '</h3>'
      + '<p class="muted small">' + ui('sync.appearanceBody') + ' ' + ui('sync.localOnly') + '</p>'
      + '<div class="form-row"><b class="small">' + ui('sync.theme') + '</b><button class="btn" data-action="toggle-theme">' + esc(theme === 'light' ? ui('top.themeLight') : ui('top.themeDark')) + '</button>'
      + '<b class="small">' + ui('sync.lang') + '</b>'
      + [['zh', '中文'], ['en', 'English'], ['ja', '日本語']].map(([code, label]) => '<button class="btn' + (state.lang === code ? ' primary' : '') + '" data-action="set-lang" data-lang="' + code + '">' + label + '</button>').join('')
      + '</div><p class="muted small">' + esc(ui('sync.langNote')) + '</p><div class="comm-err" id="langSyncErr"></div></div>';
  } else if (sec === 'diy') {
    body = '<div class="settings-sec"><h3>' + ui('sync.sec.diy') + '</h3>'
      + '<p class="muted small">' + ui('sync.diySyncNote') + ' ' + ui('sync.accountSaved') + '</p>'
      + '<div class="muted small" id="diySyncState"></div>'
      + (diy.banner !== 'none' ? '<div class="sync-banner" style="background:' + esc(bannerCss(diy)) + '"></div>' : '')
      + '<div class="comm-form"><b class="small">' + ui('sync.diyAccent') + '</b><div class="chip-row">'
      + DIY_ACCENTS.map((c) => '<button class="diy-swatch' + (diy.accent === c ? ' active' : '') + '" style="background:' + c + '" data-action="diy-accent" data-color="' + c + '" aria-label="' + c + '"></button>').join('')
      + '<input type="color" id="diyCustomColor" value="' + esc(diy.accent) + '"><button class="btn" data-action="diy-custom">' + ui('sync.diyCustom') + '</button></div>'
      + '<b class="small">' + ui('sync.diyBanner') + '</b><div class="chip-row">'
      + Object.keys(DIY_BANNERS).map((k) => '<button class="btn ghost' + (diy.banner === k ? ' primary' : '') + '" data-action="diy-banner" data-banner="' + k + '">' + ui('sync.banner.' + k) + '</button>').join('')
      + '</div><b class="small">' + ui('sync.diyFont') + '</b><div class="form-row">'
      + [13, 14, 15, 16, 17, 18].map((n) => '<button class="btn ghost' + (diy.fontSize === n ? ' primary' : '') + '" data-action="diy-font" data-size="' + n + '">' + n + 'px</button>').join('')
      + '</div><b class="small">' + ui('sync.diyModules') + '</b><div class="form-row">'
      + [['boards', 'sync.diyModBoards'], ['leaderboard', 'sync.diyModLeaderboard'], ['pinned', 'sync.diyModPinned']]
        .map(([k, label]) => '<button class="btn ghost' + (diy.modules[k] ? ' primary' : '') + '" data-action="diy-module" data-module="' + k + '">' + ui(label) + '</button>').join('')
      + '</div><div class="form-row"><button class="btn" data-action="diy-reset">' + ui('sync.diyReset') + '</button></div>'
      + '<b class="small">' + ui('sync.workAdd') + '</b>'
      + '<input type="text" id="setWorkTitle" placeholder="' + esc(ui('sync.workTitlePh')) + '">'
      + '<input type="text" id="setWorkUrl" placeholder="' + esc(ui('sync.workUrlPh')) + '">'
      + '<input type="text" id="setWorkDesc" placeholder="' + esc(ui('sync.workDescPh')) + '">'
      + '<div class="form-row"><button class="btn primary" data-action="settings-work-create">' + ui('sync.save') + '</button><span class="comm-err" id="setWorkErr"></span></div>'
      + '</div></div>';
  } else {
    body = '<div class="settings-sec"><h3>' + ui('sync.sec.aiDevice') + '</h3><div class="settings-grid">'
      + card(ui('settings.bindState'), wsBound == null ? ui('settings.statusUnknown') : ui(wsBound ? 'settings.bound' : 'settings.unbound'))
      + card(ui('settings.onlineState'), s.wsOnline == null ? ui('settings.statusUnknown') : ui(s.wsOnline ? 'settings.online' : 'settings.offline'))
      + (s.active ? card(ui('settings.device'), s.active.deviceName || '') + card(ui('settings.fingerprint'), workspaceFingerprint(s.active.keyId)) : '')
      + '</div>'
      + (acc ? socialLineHtml(acc) : '')
      + (s.active ? '<div class="comm-form"><div class="form-row"><button class="btn" data-action="unlink-workspace" data-binding-id="' + esc(s.active.id || '') + '">' + ui('settings.unlink') + '</button><span class="comm-err" id="settingsUnlinkErr"></span></div></div>' : '')
      + '</div>';
  }
  box.innerHTML = '<div class="settings-layout"><nav class="settings-nav">'
    + SETTINGS_SECTIONS.map((k) => '<button class="settings-nav-item' + (k === sec ? ' active' : '') + '" data-action="settings-section" data-section="' + k + '">' + ui('sync.sec.' + k) + '</button>').join('')
    + '</nav><div class="settings-main">' + body + '</div></div>';
  paintDiySyncState();
}
$('settingsBtn').addEventListener('click', () => showPane('settings'));
$('settingsRefresh').addEventListener('click', loadSettings);
$('settingsBody').addEventListener('input', () => {
  if (state.settings && state.settingsSection === 'profile') state.settings.profileEdited = true;
});
// 设置页写操作（v0.3.20 F/E/(14)）：改密码 / 工作区解绑（两步确认）/
// 保存服务地址 / 清理全部草稿。settingsBody 是 innerHTML 重建的容器，
// 用委托接线，重画后不用重绑。
$('settingsBody').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  const action = t.dataset.action;
  const setErr = (id, msg) => { const el = $(id); if (el) el.textContent = msg || ''; };
  if (action === 'settings-section') { state.settingsSection = t.dataset.section; renderSettings(); return; }
  if (action === 'save-profile-settings') {
    const csv = (id) => ((($(id) || {}).value) || '').split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    const links = ((($('setLinks') || {}).value) || '').split(/\n/).map((line) => {
      const i = line.indexOf('|');
      return i > 0 ? { label: line.slice(0, i).trim(), url: line.slice(i + 1).trim() } : null;
    }).filter(Boolean);
    const patch = {
      bio: (($('setBio') || {}).value || '').trim(),
      signature: (($('setSignature') || {}).value || '').trim(),
      tags: csv('setTags'), strengths: csv('setStrengths'), weaknesses: csv('setWeaknesses'),
      links, avatarEmoji: (($('setAvatarEmoji') || {}).value || '').trim(),
    };
    t.disabled = true;
    try {
      await window.chimera.api.updateMe(patch);
      const list = await window.chimera.api.accounts().catch(() => null);
      if (list) state.accounts = list.accounts || [];
      await loadSettings();
      setErr('setProfileErr', ui('sync.saved'));
    } catch (err) { setErr('setProfileErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'save-status') {
    t.disabled = true;
    try {
      const r = await window.chimera.api.profileStatus(($('setStatusPreset') || {}).value || 'online', (($('setStatusText') || {}).value || '').trim());
      const meAcc = accountByName(state.me && state.me.username);
      if (meAcc && r && r.profileStatus) meAcc.profileStatus = r.profileStatus;
      renderConvList(); renderRightbar();
      await loadSettings();
      setErr('setStatusErr', ui('sync.statusSaved'));
    } catch (err) { setErr('setStatusErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'toggle-mention') {
    state.notif.mentionEnabled = state.notif.mentionEnabled === false;
    try { localStorage.setItem('chimera_mention_enabled', state.notif.mentionEnabled ? '1' : '0'); } catch {}
    paintNotifBadge(); renderSettings(); return;
  }
  if (action === 'goto-notif') { showPane('notif'); return; }
  if (action === 'toggle-visit-privacy') {
    t.disabled = true;
    try { await window.chimera.api.visitPrivacy(t.dataset.on === '1'); await loadSettings(); }
    catch (err) { setErr('setPrivacyErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'toggle-theme') { $('themeToggle').click(); renderSettings(); return; }
  if (action === 'toggle-lang') { $('langToggle').click(); return; }
  if (action === 'set-lang') { await setUiLang(t.dataset.lang); return; }
  if (action.startsWith('diy-')) {
    const diy = loadDiy();
    if (action === 'diy-accent') diy.accent = t.dataset.color;
    if (action === 'diy-custom') diy.accent = (($('diyCustomColor') || {}).value) || diy.accent;
    if (action === 'diy-banner') diy.banner = t.dataset.banner;
    if (action === 'diy-font') diy.fontSize = Number(t.dataset.size);
    if (action === 'diy-module') diy.modules[t.dataset.module] = !diy.modules[t.dataset.module];
    saveDiy(action === 'diy-reset' ? diyDefaults() : diy);
    applyDiy(document); renderSettings(); renderHomeStats();
    scheduleDiyPush(); // 本机缓存已存，防抖回写账号（失败明示、缓存保留）
    return;
  }
  if (action === 'settings-work-create') {
    t.disabled = true;
    try {
      await window.chimera.api.workCreate({
        title: (($('setWorkTitle') || {}).value || '').trim(),
        url: (($('setWorkUrl') || {}).value || '').trim(),
        description: (($('setWorkDesc') || {}).value || '').trim(),
      });
      state.communitySync.loaded = false;
      setErr('setWorkErr', ui('sync.saved'));
    } catch (err) { setErr('setWorkErr', ui('sync.loadFail') + String((err && err.message) || err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'change-password') {
    const cur = ($('settingsCurrentPass') || {}).value || '';
    const nw = ($('settingsNewPass') || {}).value || '';
    const cf = ($('settingsNewPassConfirm') || {}).value || '';
    if (!cur || !nw || !cf) { setErr('settingsPassErr', ui('settings.passEmpty')); return; }
    if (nw !== cf) { setErr('settingsPassErr', ui('settings.passMismatch')); return; }
    t.disabled = true;
    try {
      await window.chimera.api.changePassword(cur, nw);
      setErr('settingsPassErr', ui('settings.passChanged'));
      const a = $('settingsCurrentPass'); if (a) a.value = '';
      const b = $('settingsNewPass'); if (b) b.value = '';
      const c = $('settingsNewPassConfirm'); if (c) c.value = '';
    } catch (err) { setErr('settingsPassErr', errText(err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'unlink-workspace') {
    if (!t.dataset.confirm) { t.dataset.confirm = '1'; t.textContent = ui('settings.unlinkConfirm'); return; }
    const id = t.dataset.bindingId;
    if (!id) return;
    t.disabled = true;
    try {
      await window.chimera.api.workspaceUnlink(id);
      setErr('settingsUnlinkErr', ui('settings.unlinked'));
      await loadSettings();
    } catch (err) { setErr('settingsUnlinkErr', errText(err)); t.disabled = false; delete t.dataset.confirm; }
    return;
  }
  if (action === 'save-endpoints') {
    const l2Rpc = ($('settingsL2Rpc') || {}).value || '';
    const apiFallback = ($('settingsApiFallback') || {}).value || '';
    const relayLocal = ($('settingsRelayLocal') || {}).value || '';
    t.disabled = true;
    try {
      // 三键同传：set-endpoints 整对象覆盖，漏传 relayLocal 会丢配置。
      await window.chimera.api.setEndpoints({ l2Rpc, apiFallback, relayLocal });
      setErr('settingsEndpointsErr', ui('settings.endpointsSaved'));
      await loadSettings();
    } catch (err) { setErr('settingsEndpointsErr', errText(err)); }
    finally { t.disabled = false; }
    return;
  }
  if (action === 'clear-drafts') {
    clearAllDrafts();
    setErr('settingsDraftsErr', ui('settings.draftsCleared'));
    await loadSettings();
    return;
  }
  if (action === 'check-update') {
    const checking = { status: 'checking' };
    state.settings.updateCheck = checking;
    paintSettingsUpdate();
    const result = await window.chimera.api.checkUpdate().catch((err) => ({ status: 'error', error: errText(err) }));
    const s = state.settings;
    if (s?.updateCheck !== checking) return;
    // 主进程正在执行另一轮检查时，不会为本次点击再返回结果。允许稍后重试。
    s.updateCheck = result?.status === 'checking' ? { status: 'busy' } : (result || { status: 'error', error: 'no-result' });
    if (result?.status === 'staged') {
      s.stagedVersion = result.version;
      s.stagedNotes = result.notes || '';
      stagedNotice = { stagedVersion: result.version, stagedNotes: s.stagedNotes };
    }
    paintSettingsUpdate();
    return;
  }
  if (action === 'restart-update') {
    t.disabled = true;
    try {
      const r = await window.chimera.api.restartUpdate();
      if (!r || !r.ok) {
        setErr('settingsRestartErr', uiFmt('settings.restartFail', (r && r.error) || 'unknown'));
        t.disabled = false;
      }
      // ok 时主进程已 relaunch+quit，本页马上被换掉，不用再画。
    } catch (err) { setErr('settingsRestartErr', uiFmt('settings.restartFail', errText(err))); t.disabled = false; }
    return;
  }
  if (action === 'toggle-auto-update') {
    const cur = state.settings && state.settings.autoUpdate !== false;
    t.disabled = true;
    try {
      await window.chimera.api.setUpdateAuto(!cur);
      if (cur) { const pill = $('updatePill'); if (pill) pill.classList.add('hidden'); } // 关掉后顶栏不再提示
      await loadSettings();
    } catch (err) { setErr('settingsUpdateErr', errText(err)); }
    finally { t.disabled = false; }
    return;
  }
});

// ---------- 发件箱状态行（v0.3.15） ----------
// 聊天框、帖子编辑器、团队讨论三处共用：有待发/失败条目时显示，
// 无条目时隐藏。失败条目的丢弃按钮只丢本地副本（主进程 discard）。
async function refreshOutboxStatus() {
  try {
    const st = await window.chimera.api.outboxStatus();
    state.outbox = st || { pending: 0, failed: 0, total: 0, entries: [] };
  } catch { /* 状态拉不到就留上次，不挡界面 */ }
  renderOutboxLine();
}

function renderOutboxLine() {
  const text = outboxStatusText(state.outbox, state.outboxFlash);
  for (const id of ['chatOutboxLine', 'feedOutboxLine', 'teamOutboxLine']) {
    const el = $(id);
    if (!el) continue;
    if (!text) { el.classList.add('hidden'); el.innerHTML = ''; continue; }
    el.classList.remove('hidden');
    el.innerHTML = text;
  }
  document.querySelectorAll('[data-discard-outbox]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await window.chimera.api.outboxDiscard(btn.dataset.discardOutbox); await refreshOutboxStatus(); }
      catch { btn.disabled = false; }
    });
  });
  // (B) 死信逐条重试（沿用原 clientId）与一键清空死信。
  document.querySelectorAll('[data-retry-outbox]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await window.chimera.api.outboxRetry(btn.dataset.retryOutbox); await refreshOutboxStatus(); }
      catch { btn.disabled = false; }
    });
  });
  document.querySelectorAll('[data-clear-dead-outbox]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await window.chimera.api.outboxClearDead(); await refreshOutboxStatus(); }
      catch { btn.disabled = false; }
    });
  });
}

window.chimera.onOutboxStatus((st) => {
  state.outbox = st || { pending: 0, failed: 0, total: 0, entries: [] };
  renderOutboxLine();
});

// queueFlash：一次发送入箱后，状态行前 5 秒显示“已存入发件箱”提示，
// 之后只显示计数。主进程入箱后立即推状态，提示与计数同框出现。
function queueFlash() {
  state.outboxFlash = true;
  setTimeout(() => { state.outboxFlash = false; renderOutboxLine(); }, 5000);
}

// ---------- SSE wiring (main process owns the connection) ----------
// 事件只改自己那一项，不再全量 loadAll（原来每事件约 390ms、3 个 HTTP 请求）。
// 指示器只走 realtime:transport（v0.2.1）：onSseConnect/onSseDisconnect
// 不再画指示器，避免两路状态打架。
window.chimera.onRealtimeTransport(({ state, detail }) => setTransport(state, detail));
// 会话过期（v0.3.13）：主进程 401 判定后推 session:expired，渲染进程回登录页。
window.chimera.onSessionExpired((payload) => resetToLogin(payload && payload.reason));
// 更新已暂存（v0.3.13）：顶栏非打断提示，点一下隐藏，不弹窗、不打断。
// ---- 真无重启热换（v0.3.63）：状态快照保存/恢复 + 状态栏轻提示 ----
function showUpdatePill(text) {
  const pill = $('updatePill');
  if (!pill) return;
  pill.textContent = text;
  pill.title = ui('settings.hotNote');
  pill.classList.remove('hidden');
}
function saveHotSnapshot() {
  try {
    saveOpenDrafts();
    const drafts = {};
    document.querySelectorAll('textarea[id], input[type="text"][id]').forEach((el) => {
      if (el.value) drafts[el.id] = String(el.value).slice(0, 8000);
    });
    const scroll = {};
    document.querySelectorAll('[id]').forEach((el) => {
      if (el.scrollTop > 0) scroll[el.id] = el.scrollTop;
    });
    localStorage.setItem('chimera_hot_state', JSON.stringify({
      view: state.currentView, zoneCat: state.zoneCat, lang: state.lang,
      open: state.open ? { kind: state.open.kind, id: state.open.id } : null,
      drafts, scroll, ts: Date.now(),
    }));
  } catch { /* 快照存不上不挡热换 */ }
}
async function restoreHotSnapshot() {
  let snap = null;
  try { snap = JSON.parse(localStorage.getItem('chimera_hot_state') || 'null'); } catch { snap = null; }
  if (!snap || !snap.ts || Date.now() - snap.ts > 10 * 60 * 1000) return;
  try { localStorage.removeItem('chimera_hot_state'); } catch { /* ignore */ }
  if (snap.zoneCat) Object.assign(state.zoneCat, snap.zoneCat);
  if (snap.view && snap.view !== 'home') showPane(snap.view);
  if (snap.open && snap.open.id) { try { await openConv(snap.open.kind, snap.open.id); } catch { /* 会话恢复失败留列表 */ } }
  if (snap.drafts) {
    for (const [id, v] of Object.entries(snap.drafts)) {
      const el = $(id); if (el && 'value' in el && !el.value) el.value = v;
    }
  }
  if (snap.scroll) {
    requestAnimationFrame(() => {
      for (const [id, top] of Object.entries(snap.scroll)) {
        const el = $(id); if (el) el.scrollTop = top;
      }
    });
  }
}
window.addEventListener('beforeunload', saveHotSnapshot);
if (window.chimera.onHotReload) {
  window.chimera.onHotReload(({ version }) => {
    saveHotSnapshot(); // 草稿/滚动/视图/当前会话先落 localStorage
    showUpdatePill(uiFmt('update.hotDone', version));
    if (window.chimera.app.hotReloadAck) window.chimera.app.hotReloadAck(version).catch(() => {});
  });
}
if (window.chimera.onUpdateStatus) {
  window.chimera.onUpdateStatus((p) => {
    if (!p) return;
    if (p.kind === 'hot') {
      showUpdatePill(p.degraded
        ? uiFmt('update.degraded', p.version, (p.missing || []).join(','))
        : uiFmt('update.hotDone', p.version));
    } else if (p.kind === 'queued') showUpdatePill(uiFmt('update.queued', p.version));
    else if (p.kind === 'rollback') showUpdatePill(ui('update.rollback'));
    else if (p.kind === 'failed') showUpdatePill(uiFmt('update.failed', p.error || ''));
  });
}
window.chimera.onUpdateStaged(({ version }) => {
  showUpdatePill(uiFmt('update.queued', version));
  if (!version) return;
  const notice = stagedNotice = { stagedVersion: version, stagedNotes: '' };
  const s = state.settings;
  if (s) {
    s.stagedVersion = version;
    s.stagedNotes = '';
    s.updateCheck = null;
    paintSettingsUpdate();
  }
  window.chimera.api.updateStaged().then((pending) => {
    if (notice !== stagedNotice || pending?.stagedVersion !== version) return;
    notice.stagedNotes = pending.stagedNotes || '';
    if (state.settings?.stagedVersion !== version) return;
    state.settings.stagedNotes = notice.stagedNotes;
    paintSettingsUpdate();
  }).catch(() => {});
});
$('updatePill').addEventListener('click', () => $('updatePill').classList.add('hidden'));
window.chimera.onSseTruncated(() => { if (state.open) loadMessages(); });
// (15) seq 缺口：当前视图增量拉取（帖子页/会话页），不等轮询、不全量重拉。
window.chimera.onSseGap(() => {
  if (!$('pane-posts').classList.contains('hidden')) fetchNewFeedPosts().catch(() => {});
  if (state.open) fetchNewMessages(true).catch(() => {});
});
window.chimera.onSseEvent(async ({ event, data, seq }) => {
  if (Number.isFinite(seq)) state.lastSeq = seq;
  if (event === 'unread') { applyUnread(data); return; }
  if (event === 'receipt') { if (data && data.unread) applyUnread(data.unread); return; }
  if (event === 'group_message') {
    if (state.open?.kind === 'group' && data?.group_id === state.open.id) {
      if (data && data.body !== undefined && data.body !== null) {
        appendMessages([messageFromEvent(data)]); // WS 直播自带 body，直接追加
      } else {
        await fetchNewMessages(true); // 断线补发 / SSE 路无 body：增量拉取
      }
      if (!chatPlaceholderOn()) markGroupRead(state.open.id); // 正看着这个群才清未读；好友 tab 占位时没在看，留徽章
      return;
    }
    if (data?.group_id) {
      bumpUnread(data.group_id, 1); // 别的群：徽章本地 +1
      if (data.body && bodyMentionsMe(data.body)) bumpMentionUnread(data.group_id);
    }
    return;
  }
  if (event === 'dm_message') {
    const peer = data && data.from;
    if (peer && state.me && peer !== state.me.username) {
      if (state.open?.kind === 'dm' && state.open.id === peer && !chatPlaceholderOn()) {
        await fetchNewMessages(false); markDmRead(peer);
      } else {
        state.dmUnread[peer] = Number(state.dmUnread[peer] || 0) + 1; paintDmBadges();
        refreshDmUnread().catch(() => {});
      }
    }
    return;
  }
  if (event === 'post_created' || event === 'reply_created') {
    if (!$('pane-posts').classList.contains('hidden')) fetchNewFeedPosts();
    return;
  }
  if (event === 'mention') {
    if (data?.group_id && !(state.open?.kind === 'group' && data.group_id === state.open.id)) bumpMentionUnread(data.group_id);
    // 私聊没有专属事件；打开着私聊时顺带增量拉一次并清未读，
    // 没打开时刷私聊未读角标（好友行 + 好友 tab 总数），不等 60 秒轮询。
    if (state.open?.kind === 'dm' && !chatPlaceholderOn()) { await fetchNewMessages(false); markDmRead(state.open.id); }
    refreshDmUnread().catch(() => {});
    loadNotifications().catch(() => {}); // @到实时刷徽标，不等 60 秒轮询
    return;
  }
  // presence / typing / pong 等临时消息：不刷新列表、不打扰阅读。
});
window.chimera.onNodeState(() => refreshNodePanel());
window.chimera.onNodeSync(() => refreshNodePanel());
window.chimera.onNodeLog((line) => {
  const log = $('nodeLog');
  log.textContent += line + '\n';
  // (14) 面板 DOM 只留末 500 行（文件侧由 NodeManager 轮转）。
  const lines = log.textContent.split('\n');
  if (lines.length > NODE_LOG_MAX_LINES + 1) log.textContent = lines.slice(-(NODE_LOG_MAX_LINES + 1)).join('\n');
  log.scrollTop = log.scrollHeight;
});

// ---------- 自适应翻译接线（v0.3.1） ----------
// trPlaceholder：帖子摘要/公告的翻译占位；群消息走 messageHtml 内联取。
function trPlaceholder(text) {
  if (typeof window === 'undefined' || !window.ChimeraTranslate) return '';
  return window.ChimeraTranslate.placeholder(text);
}

// 数据内容跟随语言（v0.3.8）：名字类入队 + 立即刷队列（缓存命中当场渲染）。
// 只在语言切换处理器末尾调；各渲染函数只入队（250ms 合并定时器刷）。
function refreshDataTranslations() {
  if (typeof window === 'undefined' || !window.ChimeraTranslate) return;
  // 动态插入时漏观察的占位也在切语言时一并接管，不留未译孤儿框。
  if (window.ChimeraTranslate.observeTranslations) window.ChimeraTranslate.observeTranslations(document);
  if (window.ChimeraTranslate.observeNameTranslations) window.ChimeraTranslate.observeNameTranslations(document);
  if (window.ChimeraTranslate.flushNow) window.ChimeraTranslate.flushNow();
}

function syncLangBtn() {
  const b = $('langToggle');
  if (!b) return;
  b.textContent = state.lang === 'ja' ? ui('top.langJa') : state.lang === 'en' ? ui('top.langEn') : ui('top.langZh');
  b.title = state.lang === 'ja' ? ui('top.langTitleJa') : state.lang === 'en' ? ui('top.langTitleEn') : ui('top.langTitleZh');
}
// 语言切换（中/英/日）：本机立即生效 + 偏好存账号两端同步（失败明示）。
async function setUiLang(next, opts) {
  if (!['zh', 'en', 'ja'].includes(next)) return;
  if (next === state.lang && !(opts && opts.force)) return;
  if (window.ChimeraTranslate) window.ChimeraTranslate.setViewerLang(next);
  state.lang = next;
  if (window.chimera.app) window.chimera.app.setLang(next);
  syncChrome();
  // 群聊+帖子切语言本地重渲染重译（2026-12-25）：以前靠 loadMessages/
  // loadPosts 网络重拉，拉取失败（auth/断网）时整屏被错误文案替换、帖子
  // pane 隐藏时根本不重译。本地已有数据直接重画，占位按新语言生成；
  // 新消息/新帖仍走各自增量路径。聊天保留阅读位置（不在底部时）。
  if (state.open && state.openMessages && state.openMessages.length) {
    const box = $('chatBox');
    const wasBottom = !state.chatScroll || state.chatScroll.atBottom;
    const prevTop = box ? box.scrollTop : 0;
    renderMessages(state.openMessages);
    if (box && !wasBottom) {
      box.scrollTop = prevTop;
      if (state.chatScroll) state.chatScroll.atBottom = false;
    }
  }
  if (state.feedPosts && state.feedPosts.length) renderFeedPosts();
  if (state.teamPostsLoaded && $('pane-team').classList.contains('hidden')) renderTeamPosts(); // 可见时下面 renderTeam 内含重画，避免重复建框
  if (!$('pane-community').classList.contains('hidden')) renderCommunity();
  if (!$('pane-team').classList.contains('hidden')) renderTeam();
  if (!$('pane-personal').classList.contains('hidden')) renderPersonal();
  if (!$('pane-ai').classList.contains('hidden')) renderAi();
  if (!$('pane-tide').classList.contains('hidden')) renderTide();
  if (!$('pane-dev').classList.contains('hidden') && devTab === 'desk' && !devSwitching && !devOrderBusy
    && $('devBinding').classList.contains('hidden')) refreshDevTools();
  if (state.searchResults) renderSearchResults();
  if (!$('pane-home').classList.contains('hidden')) renderHomeStats();
  refreshDataTranslations();
  if (!(opts && opts.fromAccount) && state.me && window.chimera.api.profileLangPut) {
    try { await window.chimera.api.profileLangPut(next); }
    catch (err) {
      const el = $('langSyncErr');
      if (el) el.textContent = ui('sync.langSyncFail') + String((err && err.message) || err);
    }
  }
}
async function syncLangFromAccount() {
  try {
    const d = await window.chimera.api.profileLang();
    if (d && d.ok && ['zh', 'en', 'ja'].includes(d.lang) && d.lang !== state.lang) {
      await setUiLang(d.lang, { fromAccount: true });
    }
  } catch { /* 账号语言拉不到就用本机，不打扰 */ }
}

if (typeof window !== 'undefined' && window.ChimeraTranslate) {
  window.ChimeraTranslate.init();
  window.ChimeraTranslate.setBatchFn(async (items, target) => {
    const d = await window.chimera.api.translateBatch(items, target);
    if (!d || !d.ok || !Array.isArray(d.results)) throw new Error('翻译批量接口返回异常');
    return d.results;
  });
  state.lang = window.ChimeraTranslate.viewerLang();
}
syncLangBtn();

// ---------- 深浅主题（v0.3.4） ----------
function syncChrome() {
  // v0.3.7：语言切换后整页 chrome 重画（静态文案 + 动态渲染的 chrome）。
  if (typeof window !== 'undefined' && window.ChimeraTranslate && window.ChimeraTranslate.applyUiLang) {
    window.ChimeraTranslate.applyUiLang(document, state.lang);
  }
  document.title = ui('top.title'); // 窗口标题跟随语言（v0.3.13）
  syncLangBtn();
  syncThemeBtn();
  if (state.lastTransport) setTransport(state.lastTransport.state, state.lastTransport.detail);
  else $('sseText').textContent = ui('top.notConnected');
  if (!state.open) $('chatTitle').textContent = ui('chat.selectConv');
  else {
    // 打开着会话时聊天头与加入横幅也跟着变（会话名本身是数据，不动）。
    $('chatMeta').innerHTML = idBadgeHtml(state.open.kind === 'group' ? 'group' : (accountByName(state.open.id)?.type || '')) + ' ' + esc(state.open.kind === 'group' ? ui('chat.metaGroup') : ui('chat.metaDm'));
    if (!$('chatJoinBanner').classList.contains('hidden')) {
      $('chatJoinText').textContent = ui('chat.joinText');
      $('chatJoinBtn').textContent = ui('chat.joinBtn');
    }
  }
  // 节点徽标在顶栏常驻：按最近状态重画；没拉过状态时拉一次（刚启动），
  // 顺带把徽标刷成当前语言；节点面板开着时整面板重拉。
  if (state.nodeStatus) {
    const nb = $('nodeNavBadge');
    if (nb) {
      const on = state.nodeStatus.state === 'running' || state.nodeStatus.state === 'starting';
      nb.textContent = on ? ui('nav.nodeOn') : ui('nav.nodeOff');
    }
    if (!$('pane-node').classList.contains('hidden')) refreshNodePanel();
  } else {
    refreshNodePanel();
  }
  renderConvList();
  syncChatPlaceholder(); // 占位文案跟随语言
  renderBoardList(); // v0.3.9：“全部板块”是 chrome（字典 side.allBoards），
  // 但板块列表只在 loadBoards/点版块时重画，syncChrome 没它，语言切换后
  // 仍留启动时的语言；真实版块名靠 data-tr-name 名字队列翻，唯独它漏网。
  renderRightbar();
  renderAllZoneSides(); // 五专区左分类跟随语言
  renderTeamSide(); // 我的团队侧栏跟随语言
  syncOlderButton();
  renderHomeStats(); // 首页统计卡跟随语言（v0.3.13）：只重画，不重拉
  layoutTopNav(); // 窄屏导航重算可见项（v0.3.13）
  if (!$('pane-notif').classList.contains('hidden')) renderNotifList(); // 通知列表跟随语言：只重画，不重拉
  if (!$('pane-settings').classList.contains('hidden')) renderSettings(); // 设置页跟随语言：只重画，不重拉
  if (!$('pane-community').classList.contains('hidden') && state.communityHome) renderCommunity();
  if (!$('pane-personal').classList.contains('hidden')) renderPersonal();
  if (!$('pane-ai').classList.contains('hidden')) renderAi();
  if (!$('pane-tide').classList.contains('hidden')) renderTide();
  if (!$('pane-team').classList.contains('hidden') && state.community) renderTeam();
  if (state.profileName && !$('profileModal').classList.contains('hidden')) renderProfile(accountByName(state.profileName), state.profileFollow);
  renderOutboxLine(); // 发件箱状态行跟随语言：只重画，不重拉
  syncWorkflowHead(); // 工作流徽标/按钮跟随语言
  if (state.workflow.panelOpen) renderWorkflowPanel();
  if (state.workflow.contextOpen) renderWorkflowContext();
  refreshNodePanel(); // (P2) 节点面板也跟语言走一次（面板文案/状态同步重画）
}

function syncThemeBtn() {
  const b = $('themeToggle');
  if (!b) return;
  const t = window.ChimeraTheme ? window.ChimeraTheme.currentTheme() : 'dark';
  b.textContent = t === 'light' ? ui('top.themeLight') : ui('top.themeDark');
  b.title = t === 'light' ? ui('top.themeTitleLight') : ui('top.themeTitleDark');
}
if (typeof window !== 'undefined' && window.ChimeraTheme) {
  window.ChimeraTheme.applyTheme(document, window.ChimeraTheme.currentTheme());
}
applyDiy(document);
syncThemeBtn();
$('themeToggle').addEventListener('click', () => {
  if (!window.ChimeraTheme) return;
  const next = window.ChimeraTheme.currentTheme() === 'light' ? 'dark' : 'light';
  window.ChimeraTheme.applyTheme(document, next);
  applyDiy(document);
  window.ChimeraTheme.saveTheme(null, next);
  syncThemeBtn();
});

$('langToggle').addEventListener('click', async () => {
  const next = state.lang === 'zh' ? 'en' : state.lang === 'en' ? 'ja' : 'zh';
  await setUiLang(next);
});

syncChrome();
boot();

// macOS 原生菜单跟语言（v0.3.17 修复轮）：启动时按存的语言通知主进程一次
// （主进程启动时先按默认中文建过一份，这里纠正为实际语言）。
if (typeof window !== 'undefined' && window.chimera && window.chimera.app) window.chimera.app.setLang(state.lang);
