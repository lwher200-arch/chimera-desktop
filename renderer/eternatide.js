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

var api = {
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
