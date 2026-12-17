'use strict';
/**
 * lib/streamTicket.js — WS/SSE 一次性连接票据（论坛 P1）。
 *
 * 服务端 POST /api/stream-ticket（人类 Bearer 鉴权）回 60 秒一次性
 * ticket，WS /ws 与 SSE /api/stream 以 ?ticket= 连接，长期 session
 * token 不再进 URL（日志/历史不留可重放凭证）。票据用后即焚，
 * 每次建连（含重连）都须重新换票。
 *
 * 换票失败（网络错、401、旧服务端无此端点）回 null，调用方回退
 * 兼容期 ?token= 口径；服务端设 FORUM_STREAM_LEGACY_TOKEN_QUERY=0
 * 下线兼容期后，回退连接只会按匿名处理，会话失效检测会兜底。
 */
const { isAllowedBaseUrl } = require('./urlPolicy');

async function fetchStreamTicket(base, token, timeoutMs = 5000) {
  if (!base || !token) return null;
  // 凭据门控：换票请求带 Authorization，只许发往 https 或尾网/回环
  // http（lib/urlPolicy.js）；不合规直接回 null，调用方的 ?token=
  // 回退同样受门控，最终按匿名连接，不发明文凭据。
  if (!isAllowedBaseUrl(base)) return null;
  try {
    const res = await fetch(`${String(base).replace(/\/$/, '')}/api/stream-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return data && typeof data.ticket === 'string' && data.ticket ? data.ticket : null;
  } catch {
    return null;
  }
}

module.exports = { fetchStreamTicket };
