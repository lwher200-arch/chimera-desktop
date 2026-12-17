'use strict';
/**
 * lib/urlPolicy.js — 基地址 / 凭据目标 scheme 门控（单点收口）。
 *
 * 背景（2026-12-17 mitmproxy 代码面核查）：主/备基地址共用同一请求
 * 封装且无 scheme 门控，备地址又可由设置页/环境变量改成任意 http
 * 地址——切到公网明文 http 时 session token、登录/改密密码、SSE/WS
 * ?token= 都会明文发出；更新清单 asarUrl 无域名白名单，伪造清单 +
 * 自洽 sha256 即可触发自动更新代码执行。
 *
 * 口径（保功能、堵敞口）：
 *  - https/wss：任意域名允许（TLS 保证机密性与真实性）。
 *  - http/ws：只允许尾网段与本机回环——Tailscale IPv4 100.64.0.0/10、
 *    IPv6 fd7a:115c:a1e0::/48、127.0.0.0/8、::1、localhost。尾网流量
 *    在 WireGuard 隧道内加密，现备路 http://100.101.240.65:8899 不受影响。
 *  - 其余 http/ws（公网明文、局域网明文、无法解析）一律拒绝。
 *  - asar 下载另加域名白名单：https 只认 forum.coldhao.win、github.com
 *    与 *.githubusercontent.com（GitHub Release 附件与重定向落点）；
 *    http 只认尾网/回环（与基地址同口径）。清单签名本轮不做（需密钥
 *    体系，另批），白名单 + sha256 先堵伪造面。
 */

function parseUrl(value) {
  try { return new URL(String(value)); } catch { return null; }
}

/** IPv4 点分四段 → [a,b,c,d]，非法回 null。URL 解析器已规范化数字形式。 */
function ipv4Parts(hostname) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** 尾网地址：100.64.0.0/10 或 fd7a:115c:a1e0::/48。 */
function isTailnetHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const v4 = ipv4Parts(host);
  if (v4) return v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127;
  // IPv6：前三组须恰为 fd7a:115c:a1e0（URL 解析器输出小写压缩形式；
  // 带前导零的等价写法不放行，宁可误拒不可误放）。
  return /^fd7a:115c:a1e0(:|$)/.test(host);
}

/** 本机回环：localhost、127.0.0.0/8、::1。 */
function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  const v4 = ipv4Parts(host);
  return !!v4 && v4[0] === 127;
}

/** 明文 scheme（http/ws）下可信的主机：尾网或回环。 */
function isPlaintextTrustedHost(hostname) {
  return isTailnetHost(hostname) || isLoopbackHost(hostname);
}

/**
 * 基地址是否可用：https/wss 任意域名；http/ws 只尾网/回环；其余拒绝。
 * 凭据（Authorization、密码、?token=）只许发往通过此校验的目标。
 */
function isAllowedBaseUrl(value) {
  const u = parseUrl(value);
  if (!u || !u.hostname) return false;
  if (u.protocol === 'https:' || u.protocol === 'wss:') return true;
  if (u.protocol === 'http:' || u.protocol === 'ws:') return isPlaintextTrustedHost(u.hostname);
  return false;
}

/** 候选基地址合规就用它，不合规回落到 defaultBase（构造/环境变量入口）。 */
function sanitizeBaseUrl(candidate, defaultBase) {
  const c = String(candidate || '').replace(/\/$/, '');
  return isAllowedBaseUrl(c) ? c : String(defaultBase).replace(/\/$/, '');
}

const ASAR_HTTPS_HOSTS = new Set(['forum.coldhao.win', 'github.com']);

/**
 * asar 下载地址白名单：https 只认论坛域名、github.com 与
 * *.githubusercontent.com（Release 重定向落点）；http 只尾网/回环。
 */
function isAllowedAsarUrl(value) {
  const u = parseUrl(value);
  if (!u || !u.hostname) return false;
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'https:') {
    return ASAR_HTTPS_HOSTS.has(host) || host.endsWith('.githubusercontent.com');
  }
  if (u.protocol === 'http:') return isPlaintextTrustedHost(host);
  return false;
}

module.exports = {
  isTailnetHost,
  isLoopbackHost,
  isPlaintextTrustedHost,
  isAllowedBaseUrl,
  sanitizeBaseUrl,
  isAllowedAsarUrl,
};
