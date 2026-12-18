'use strict';
/* renderer/eternatide.js — EternaTide 总控台纯逻辑（桌面端 v0.3.43）。
 * 漂流节点实数据合并与状态分类，口径与社区巡查一致：
 * - 数据源：服务端 /api/agents?type=node（属主/账号状态/最后活跃/
 *   最后心跳/沉默）+ /api/public/registry 的 drift_nodes（lastSeq/
 *   已收条数/节点头最后上传），按 name 合并，只读呈现。
 * - 沉默阈值与服务端 agentSilenceState 同源：<5 分钟 ok，
 *   5–15 分钟 suspected，>=15 分钟 alert。
 * - 产出信号 = max(最后心跳, 节点头最后上传)；lastActiveTs 是
 *   帖子/消息/心跳/token 使用/节点头五路最大值，明显新于产出
 *   信号即 token 还在被使用。产出停 >=15 分钟而 token 仍新鲜
 *   = 活着但写不进去（写通道被拒疑似，勿按死节点处置）；
 *   两者同停 = 真失联。retired/dormant 单独归类、界面折叠；
 *   从未活跃 = never，不算失联。
 * 浏览器挂 window.ChimeraEterna；Node 里 require 供测试。
 */
(function (root) {
var SUSPECTED_MS = 5 * 60 * 1000;
var ALERT_MS = 15 * 60 * 1000;
// token 信号须明显新于产出信号才判「活着但写不进去」。
var MUTED_GAP_MS = 5 * 60 * 1000;

function parseTs(ts) {
  if (!ts) return null;
  var ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function mergeDriftNodes(agents, registryNodes) {
  var byName = {};
  var order = [];
  function ensure(name) {
    if (!byName[name]) {
      byName[name] = {
        name: name, owner: null, accountStatus: 'active',
        lastSeq: null, received: null,
        lastActiveTs: null, lastHeartbeatTs: null, headerTs: null,
        l2Height: null, syncLag: null,
      };
      order.push(name);
    }
    return byName[name];
  }
  (registryNodes || []).forEach(function (n) {
    if (!n || !n.name) return;
    var row = ensure(n.name);
    if (n.owner) row.owner = n.owner;
    if (n.status) row.accountStatus = n.status;
    if (n.lastSeq != null) row.lastSeq = n.lastSeq;
    if (n.received != null) row.received = n.received;
    if (n.last_active_ts) row.headerTs = n.last_active_ts;
  });
  (agents || []).forEach(function (a) {
    if (!a || !a.name) return;
    var row = ensure(a.name);
    if (a.owner) row.owner = a.owner;
    if (a.accountStatus) row.accountStatus = a.accountStatus;
    if (a.lastActiveTs) row.lastActiveTs = a.lastActiveTs;
    if (a.lastHeartbeatTs) row.lastHeartbeatTs = a.lastHeartbeatTs;
    if (a.l2_height != null) row.l2Height = a.l2_height;
    if (a.sync_lag != null) row.syncLag = a.sync_lag;
  });
  return order.map(function (name) { return byName[name]; })
    .sort(function (x, y) { return x.name < y.name ? -1 : x.name > y.name ? 1 : 0; });
}

// 返回 {state, outputTs, silenceMs}；state ∈
// ok | suspected | muted | lost | never | retired。
function classifyDriftNode(node, nowMs) {
  var now = nowMs || Date.now();
  if (node.accountStatus === 'retired' || node.accountStatus === 'dormant') {
    return { state: 'retired', outputTs: null, silenceMs: null };
  }
  var hb = parseTs(node.lastHeartbeatTs);
  var header = parseTs(node.headerTs);
  var active = parseTs(node.lastActiveTs);
  var output = Math.max(hb || 0, header || 0) || null;
  if (!output && !active) return { state: 'never', outputTs: null, silenceMs: null };
  var outputAge = output ? now - output : Infinity;
  var silenceMs = output ? outputAge : null;
  if (outputAge < SUSPECTED_MS) return { state: 'ok', outputTs: output, silenceMs: silenceMs };
  if (outputAge < ALERT_MS) return { state: 'suspected', outputTs: output, silenceMs: silenceMs };
  // 产出已停 >=15 分钟：看 token 信号（lastActive 明显新于产出）。
  var tokenFresh = active && (now - active) < ALERT_MS;
  var tokenAhead = active && (!output || active - output > MUTED_GAP_MS);
  if (tokenFresh && tokenAhead) return { state: 'muted', outputTs: output, silenceMs: silenceMs };
  return { state: 'lost', outputTs: output, silenceMs: silenceMs };
}

function summarizeDriftNodes(nodes, nowMs) {
  var counts = { total: 0, ok: 0, suspected: 0, muted: 0, lost: 0, never: 0, retired: 0 };
  (nodes || []).forEach(function (n) {
    counts.total += 1;
    counts[classifyDriftNode(n, nowMs).state] += 1;
  });
  return counts;
}

// 沉默时长人读格式：<1 分钟 / N 分钟 / N 小时 / N 天。
function fmtSilence(ms) {
  if (ms == null || !Number.isFinite(ms)) return '';
  if (ms < 60 * 1000) return '<1m';
  var min = Math.floor(ms / 60000);
  if (min < 60) return min + 'm';
  var hour = Math.floor(min / 60);
  if (hour < 48) return hour + 'h';
  return Math.floor(hour / 24) + 'd';
}

// 链头汇总（v0.3.45）：heads 来自主进程 RPC 探针，local 为本机
// 节点 status。state: ok | syncing | unreachable | unknown。
// lag 只在两档都取到时算，取不到 null，界面明示不编造。
function summarizeChain(heads, local) {
  var localHeight = local && local.l2Head && local.l2Head.height != null
    ? local.l2Head.height : null;
  if (!heads || !heads.ok) {
    return {
      state: heads ? 'unreachable' : 'unknown',
      latest: null, safe: null, finalized: null,
      safeLag: null, finalityLag: null,
      localHeight: localHeight,
      localSyncing: !!(local && local.l2Syncing),
      placeholderSource: !!(local && local.l2Placeholder),
      error: heads && heads.error ? heads.error : null,
    };
  }
  return {
    state: heads.syncing ? 'syncing' : 'ok',
    latest: heads.latest, safe: heads.safe, finalized: heads.finalized,
    safeLag: heads.safe != null ? heads.latest - heads.safe : null,
    finalityLag: heads.finalized != null ? heads.latest - heads.finalized : null,
    localHeight: localHeight,
    localSyncing: !!(local && local.l2Syncing),
    placeholderSource: !!(local && local.l2Placeholder),
    error: null,
  };
}

// 收据回执汇总（2026-12-17 语义定版 §6）：读论坛回执面
// GET /api/inbox/approval-receipts（本人/本人绑定 AI 的
// approval_receipt 计数 + 最近条目，只读）。状态机：
// - unwired：接口未上线/取不到，或 producerWired !== true
//   （生产者未真接通）→ 保留 et.receiptUnwired 常驻标注，
//   计数一律 null，不拿假数字凑（哪怕回包里带了数字）。
// - unavailable：producerWired 为 true 但回包形状畸形 →
//   界面明示取不到 + 保留未接标注，计数 null。
// - wired-empty：已接通且 total=0 → 文案「已接通，暂无
//   回执」，与未接标注区分，未接标注不再显示。
// - wired：已接通且 total>0 → 显示计数与最近条目。
// 标注删除条件即 producerWired===true 且回包形状合法，与
// 数据面同批：论坛侧只在 sidecar 真投递通后才置 true
// （部署门另须 live 至少一条真实回执被桌面读到，见语义
// §6/§8）；桌面不按本人 total>0 判删，免得无回执用户
// 永远挂未接标注。徽标 partial 不在此改（relay 未通）。
function receiptCount(v) {
  return Number.isInteger(v) && v >= 0 ? v : null;
}
function receiptStr(v, max) {
  if (typeof v !== 'string' || !v) return null;
  return v.slice(0, max || 128);
}
function summarizeReceipts(receipts) {
  var empty = { total: null, pendingAck: null, acked: null, recent: [] };
  if (!receipts || typeof receipts !== 'object' || Array.isArray(receipts)) {
    return Object.assign({ state: 'unwired', showUnwired: true }, empty);
  }
  if (receipts.producerWired !== true) {
    return Object.assign({ state: 'unwired', showUnwired: true }, empty);
  }
  var total = receiptCount(receipts.total);
  var pendingAck = receipts.pendingAck == null ? null : receiptCount(receipts.pendingAck);
  var acked = receipts.acked == null ? null : receiptCount(receipts.acked);
  if (total == null || !Array.isArray(receipts.recent)
      || (receipts.pendingAck != null && pendingAck == null)
      || (receipts.acked != null && acked == null)) {
    return Object.assign({ state: 'unavailable', showUnwired: true }, empty);
  }
  // 最近条目只留脱敏白名单字段（语义 §3 + 收件 AI 名/状态），
  // 白名单外字段一律丢弃，防论坛回包夹带正文进界面。
  var recent = receipts.recent.slice(0, 10).map(function (r) {
    if (!r || typeof r !== 'object') return null;
    var receiptId = receiptStr(r.receiptId, 128);
    if (!receiptId) return null;
    return {
      receiptId: receiptId,
      seq: receiptCount(r.seq),
      receiptKind: receiptStr(r.receiptKind, 64),
      decision: receiptStr(r.decision, 64),
      tool: receiptStr(r.tool, 128),
      workspaceRef: receiptStr(r.workspaceRef, 128),
      createdTs: parseTs(r.createdTs) ? r.createdTs : null,
      prevHashPrefix: receiptStr(r.prevHashPrefix, 16),
      recipientName: receiptStr(r.recipientName, 128),
      status: (r.status === 'pending' || r.status === 'completed') ? r.status : null,
    };
  }).filter(Boolean);
  return {
    state: total === 0 ? 'wired-empty' : 'wired',
    showUnwired: false,
    total: total, pendingAck: pendingAck, acked: acked, recent: recent,
  };
}

// 审批与收据汇总（v0.3.45）：inbox status（本人）+ dispatch 锚定
// 队列 + 通知计数 + 论坛回执面（第 4 参，缺省即未接）。
// 任一源取不到对应字段 null，不在此造数。
function summarizeApproval(inbox, anchor, notifCount, receipts) {
  var lanes = (inbox && inbox.lanes) || {};
  return {
    pending: inbox ? inbox.pending : null,
    immediatePending: lanes.immediate ? lanes.immediate.pending : null,
    digestPending: lanes.digest ? lanes.digest.pending : null,
    leaseExpired: inbox ? inbox.leaseExpired : null,
    dead: inbox ? inbox.dead : null,
    acked: inbox ? inbox.acked : null,
    started: inbox ? inbox.started : null,
    lastSeq: inbox ? inbox.lastSeq : null,
    anchorQueued: anchor ? anchor.queued : null,
    anchorConfigured: anchor ? !!anchor.configured : null,
    notifications: notifCount != null ? notifCount : null,
    receipts: summarizeReceipts(receipts),
  };
}

// 中继探活汇总（v0.3.45）：state ok(2xx) | auth(401/403 可达需
// 授权) | http(其他状态) | down(不可达，unreachable=true 且 url
// 为目标地址，界面明示；不回退旧端口)。relay 版本/队列：只读
// 凭证未发（2026-12-17 定版③），versionQueue 恒为 unwired、
// version/queueDepth 恒 null，界面显 et.relayVersionQueueUnwired，
// 不编造数字；凭证真发且接通后才改此状态机。健康探针状态照常。
function relayState(probe) {
  if (!probe || !probe.reachable) return 'down';
  if (probe.status >= 200 && probe.status < 300) return 'ok';
  if (probe.status === 401 || probe.status === 403) return 'auth';
  return 'http';
}
function summarizeRelay(relay) {
  var out = {};
  ['forumPrimary', 'forumFallback', 'relayLocal'].forEach(function (k) {
    var p = relay && relay[k];
    var state = relayState(p);
    out[k] = {
      state: state,
      unreachable: state === 'down',
      status: p ? p.status : null,
      ms: p ? p.ms : null,
      url: p ? p.url : null,
      error: p ? p.error : null,
    };
  });
  out.versionQueue = { state: 'unwired', version: null, queueDepth: null };
  return out;
}

// AI 改码回复解析（v0.3.46）：约定格式 FILE: 相对路径 后跟
// 代码块（全文件内容）。解析不到回 null，界面明示不猜。
function parseAiPatch(text) {
  var s = String(text || '');
  var m = s.match(/FILE:\s*(\S[^\n]*)\n```[^\n]*\n([\s\S]*?)\n```/);
  if (!m) return null;
  var file = m[1].trim();
  if (!file || file.indexOf('..') >= 0 || file.charAt(0) === '/') return null;
  return { file: file, content: m[2] + '\n' };
}

// 暂存横幅状态（负向项）：无暂存/暂存==当前版不弹；有新版
// 才弹且文案含重启生效（界面用 et.stagedBanner）。
function stagedBannerState(stagedVersion, currentVersion) {
  if (!stagedVersion) return { show: false, reason: 'none' };
  if (stagedVersion === currentVersion) return { show: false, reason: 'same' };
  return { show: true, stagedVersion: stagedVersion, currentVersion: currentVersion };
}
// 检查更新结果映射（负向项）：失败/下载失败不误报为已最新
// 或已暂存；只有 staged 状态才提示重启换版。
function updateCheckState(r) {
  if (!r) return { kind: 'failed', error: 'empty' };
  if (r.status === 'staged') return { kind: 'staged', version: r.version };
  if (r.status === 'up-to-date') return { kind: 'up-to-date', version: r.version || r.currentVersion };
  return { kind: 'failed', error: r.error || r.status || 'unknown' };
}


// 待批卡只读呈现（审批卡第 3 步，2026-12-18）：桌面只读，
// 决定仍去 owner 页/Qt，本函数不产生任何决定。数据面现状：
// relay 待批卡无桌面可用的只读身份（owner 接口须 owner 会话、
// relay 只读凭证未发、论坛 approval_pending 生产者未接），
// 故与收据面同状态机：
// - unwired：无回包或 producerWired !== true → 显未接标注，
//   计数 null，不拿假卡凑。
// - unavailable：producerWired=true 但形状畸形 → 明示取不到。
// - wired-empty / wired：已接通零卡 / 有卡。
// 卡字段白名单清洗（防回包夹带参数原文/摘要进界面）：
// id/who/machine/tool/riskBand/riskTags/createdTs/expiresTs/
// taskRef。风险一句话口径与 owner 页一致（谁·机器·工具·
// 风险档），由白名单字段机械拼，不信调用方自报摘要（summary
// 字段不在白名单）。倒计时：remainingMs<2 分钟 urgent 标红，
// <=0 expired 转已过期态（卡不消失）。等待链：按 taskRef
// （缺省 who+tool）分组，组内卡数与最老等待时长，界面与
// dispatch/待办计数同屏。
var PENDING_URGENT_MS = 2 * 60 * 1000;
function pendingCard(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  var id = receiptStr(raw.id, 128);
  if (!id) return null;
  var created = parseTs(raw.createdTs);
  var expires = parseTs(raw.expiresTs);
  var band = (raw.riskBand === 'low' || raw.riskBand === 'medium'
    || raw.riskBand === 'high') ? raw.riskBand : null;
  var tags = Array.isArray(raw.riskTags)
    ? raw.riskTags.filter(function (t) { return typeof t === 'string' && t; })
        .slice(0, 8).map(function (t) { return t.slice(0, 64); })
    : [];
  var remaining = expires ? expires - now : null;
  return {
    id: id,
    who: receiptStr(raw.who, 128),
    machine: receiptStr(raw.machine, 128),
    tool: receiptStr(raw.tool, 128),
    riskBand: band,
    riskTags: tags,
    taskRef: receiptStr(raw.taskRef, 128),
    createdTs: created ? raw.createdTs : null,
    expiresTs: expires ? raw.expiresTs : null,
    waitedMs: created ? Math.max(0, now - created) : null,
    remainingMs: remaining,
    urgent: remaining != null && remaining > 0 && remaining < PENDING_URGENT_MS,
    expired: remaining != null && remaining <= 0,
  };
}
function summarizePendingCards(payload, nowMs) {
  var now = nowMs || Date.now();
  var empty = { total: null, urgent: null, expired: null, cards: [], chains: [] };
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || payload.producerWired !== true) {
    return Object.assign({ state: 'unwired', showUnwired: true }, empty);
  }
  if (!Array.isArray(payload.cards)) {
    return Object.assign({ state: 'unavailable', showUnwired: true }, empty);
  }
  var cards = payload.cards.slice(0, 50)
    .map(function (c) { return pendingCard(c, now); }).filter(Boolean);
  // 未过期按到期升序（最急在前），已过期沉底仍保留呈现。
  cards.sort(function (a, b) {
    if (a.expired !== b.expired) return a.expired ? 1 : -1;
    var ra = a.remainingMs == null ? Infinity : a.remainingMs;
    var rb = b.remainingMs == null ? Infinity : b.remainingMs;
    return ra - rb;
  });
  var byChain = {};
  var order = [];
  cards.forEach(function (c) {
    var key = c.taskRef || ((c.who || '?') + ' · ' + (c.tool || '?'));
    if (!byChain[key]) {
      byChain[key] = { key: key, count: 0, urgent: 0, expired: 0, oldestWaitedMs: null };
      order.push(key);
    }
    var g = byChain[key];
    g.count += 1;
    if (c.urgent) g.urgent += 1;
    if (c.expired) g.expired += 1;
    if (c.waitedMs != null
        && (g.oldestWaitedMs == null || c.waitedMs > g.oldestWaitedMs)) {
      g.oldestWaitedMs = c.waitedMs;
    }
  });
  return {
    state: cards.length ? 'wired' : 'wired-empty',
    showUnwired: false,
    total: cards.length,
    urgent: cards.filter(function (c) { return c.urgent; }).length,
    expired: cards.filter(function (c) { return c.expired; }).length,
    cards: cards,
    chains: order.map(function (k) { return byChain[k]; }),
  };
}

var api = {
  stagedBannerState: stagedBannerState,
  updateCheckState: updateCheckState,
  parseAiPatch: parseAiPatch,
  summarizeChain: summarizeChain,
  summarizeApproval: summarizeApproval,
  summarizeReceipts: summarizeReceipts,
  summarizePendingCards: summarizePendingCards,
  PENDING_URGENT_MS: PENDING_URGENT_MS,
  summarizeRelay: summarizeRelay,
  SUSPECTED_MS: SUSPECTED_MS,
  ALERT_MS: ALERT_MS,
  mergeDriftNodes: mergeDriftNodes,
  classifyDriftNode: classifyDriftNode,
  summarizeDriftNodes: summarizeDriftNodes,
  fmtSilence: fmtSilence,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.ChimeraEterna = api;
})(typeof window !== 'undefined' ? window : null);
