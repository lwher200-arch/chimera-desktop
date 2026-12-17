'use strict';
/**
 * lib/etLive.js — EternaTide 总控台 live 数据只读探针（v0.3.45）。
 *
 * 三路只读信号，全部失败明示、不编造：
 *  - 链头：L2 RPC eth_getBlockByNumber(latest/safe/finalized) +
 *    eth_syncing。RPC 地址由主进程传入（nodeManager 同源配置，
 *    设置页可改）；不可达回 {ok:false,error}，界面明示取不到。
 *  - 中继：论坛主/备基地址 /api/health 探活（与 ServerResolver
 *    同口径）+ 本机 relay 探针可达性。探针地址是配置项
 *    store.endpoints.relayLocal（完整 readyz URL，设置页可改），
 *    null/空 = 默认 http://127.0.0.1:7676/readyz（2026-12-17
 *    定版）；探不到显式不可达并显示目标地址，不回退旧的硬编码
 *    端口、不重试别的地址。relay 只读凭证未发（定版③：只给
 *    版本/队列深度/健康、可轮换限速，未发前桌面显示未接）：
 *    桌面不自发、不存凭证，版本/队列不编造数字，只显未接。
 *    健康探针有 HTTP 响应即「可达（需授权）」照常显示。
 * fetch 可注入供测试。超时一律 AbortSignal.timeout。
 */
const RELAY_LOCAL_DEFAULT = 'http://127.0.0.1:7676/readyz';
// 兼容旧导出名，值即新默认（不再有旧端口常量）。
const RELAY_LOCAL = RELAY_LOCAL_DEFAULT;

// 解析 relay 探针目标：null/空串用默认；非空须是 http(s) URL。
// 非法值不回默认、更不回退旧端口：原样保留为目标并标 valid=false，
// relayProbes 直接回显式不可达（error 明示非法），界面显示该地址。
// 写入侧 settings:set-endpoints 同口径拒绝非法值（见 main.js），
// 这里是存量/手改 store 的第二道防线。
function relayLocalTarget(configured) {
  const s = String(configured == null ? '' : configured).trim();
  if (!s) return { url: RELAY_LOCAL_DEFAULT, configured: false, valid: true };
  let valid = /^https?:\/\//.test(s);
  if (valid) { try { new URL(s); } catch { valid = false; } }
  return { url: s, configured: true, valid };
}

async function rpcCall(fetchFn, rpc, method, params, timeoutMs) {
  const res = await fetchFn(rpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json();
  if (data && data.error) throw new Error(data.error.message || 'rpc error');
  return data ? data.result : null;
}

function blockHeight(block) {
  if (!block || block.number == null) return null;
  const n = parseInt(block.number, 16);
  return Number.isFinite(n) ? n : null;
}

// 链头三档 + 同步状态。任一档取不到记 null 并附 error，不整路失败
// 掩盖已取到的档；RPC 整体不可达才 ok:false。
async function chainHeads(rpc, opts = {}) {
  const fetchFn = opts.fetch || fetch;
  const timeoutMs = opts.timeoutMs || 8000;
  if (!rpc) return { ok: false, rpc: null, error: 'no rpc configured' };
  const out = { ok: false, rpc, latest: null, safe: null, finalized: null, syncing: null, at: new Date().toISOString(), errors: {} };
  const jobs = [
    ['latest', () => rpcCall(fetchFn, rpc, 'eth_getBlockByNumber', ['latest', false], timeoutMs).then(blockHeight)],
    ['safe', () => rpcCall(fetchFn, rpc, 'eth_getBlockByNumber', ['safe', false], timeoutMs).then(blockHeight)],
    ['finalized', () => rpcCall(fetchFn, rpc, 'eth_getBlockByNumber', ['finalized', false], timeoutMs).then(blockHeight)],
    ['syncing', () => rpcCall(fetchFn, rpc, 'eth_syncing', [], timeoutMs)
      .then((r) => (r === false ? false : true))],
  ];
  const settled = await Promise.allSettled(jobs.map(([, fn]) => fn()));
  settled.forEach((r, i) => {
    const key = jobs[i][0];
    if (r.status === 'fulfilled') out[key] = r.value;
    else out.errors[key] = String((r.reason && r.reason.message) || r.reason);
  });
  out.ok = out.latest != null;
  if (!out.ok) out.error = out.errors.latest || 'rpc unreachable';
  return out;
}

// 单个 HTTP 探活：返回 {url, reachable, status, ms, error}。
// reachable = 拿到任何 HTTP 响应（含 401/403）；status 供界面区分
// 健康（2xx）与需授权（401/403）。
async function httpProbe(url, opts = {}) {
  const fetchFn = opts.fetch || fetch;
  const timeoutMs = opts.timeoutMs || 5000;
  const t0 = Date.now();
  try {
    const res = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    return { url, reachable: true, status: res.status, ms: Date.now() - t0, error: null };
  } catch (err) {
    return { url, reachable: false, status: null, ms: Date.now() - t0, error: String((err && err.message) || err) };
  }
}

// 中继三探：论坛主基地址、备基地址、本机 relay readyz（配置项
// relayLocal，null = 默认 7676）。relay 探针只探这一个目标：
// 不可达即显式 unreachable（reachable=false + url 目标地址），
// 不回退任何旧地址。版本/队列不在此探（只读凭证未发，未接）。
async function relayProbes({ primary, fallback, relayLocal } = {}, opts = {}) {
  const targets = [];
  if (primary) targets.push(['forumPrimary', String(primary).replace(/\/$/, '') + '/api/health']);
  if (fallback) targets.push(['forumFallback', String(fallback).replace(/\/$/, '') + '/api/health']);
  const relayTarget = relayLocalTarget(relayLocal);
  targets.push(['relayLocal', relayTarget.url]);
  const out = { at: new Date().toISOString() };
  const settled = await Promise.allSettled(targets.map(([key, url]) => (
    key === 'relayLocal' && !relayTarget.valid
      ? Promise.resolve({
        url, reachable: false, status: null, ms: null,
        error: 'invalid relayLocal URL (must start with http:// or https://)',
      })
      : httpProbe(url, opts)
  )));
  settled.forEach((r, i) => {
    out[targets[i][0]] = r.status === 'fulfilled'
      ? r.value
      : { url: targets[i][1], reachable: false, status: null, ms: null, error: String(r.reason) };
  });
  return out;
}

module.exports = {
  chainHeads, httpProbe, relayProbes, blockHeight,
  RELAY_LOCAL, RELAY_LOCAL_DEFAULT, relayLocalTarget,
};
