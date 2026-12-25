'use strict';
/* 登录态探针单测（v0.3.70）：三键只报存在/长度不报值、哨兵跨启动、
 * 写入失败、session 描述与判读分支。只读本地，不登录。 */
const assert = require('node:assert');
const probe = require('../renderer/loginProbe.js');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }
function fakeStorage(init) {
  const m = new Map(Object.entries(init || {}));
  return {
    getItem(k) { return m.has(k) ? m.get(k) : null; },
    setItem(k, v) { m.set(k, String(v)); },
    removeItem(k) { m.delete(k); },
    _map: m,
  };
}

// 首启：哨兵不在，写入读回 ok；秘密值绝不进 format
{
  const st = fakeStorage({ forum_session: 'SECRET-SESSION-VALUE', forum_user: 'coldhao' });
  const begin = probe.begin(st);
  ok(begin.before.sentinel.present === false, '首启启动前哨兵不在');
  ok(begin.before.forum_session.present && begin.before.forum_session.len === 20, 'forum_session 只报长度');
  ok(begin.writeOk === true, '哨兵写入读回 ok');
  const r = probe.finish(st, begin, { username: 'coldhao', expiresAt: 123 });
  const text = probe.format(r);
  ok(!text.includes('SECRET-SESSION-VALUE') && !text.includes('coldhao'), 'format 不含任何键值/用户名');
  ok(text.includes('validate前') && text.includes('validate后') && text.includes('session:get=有会话'), 'format 含 validate 前后与 session 行');
  ok(text.includes('首启属正常'), '首启判读提示杀进程重开再看');
}
// 二启（同一 storage）：哨兵跨启动在 + 有会话 = 正常分支
{
  const st = fakeStorage({});
  probe.begin(st);
  const r = probe.finish(st, probe.begin(st), { username: 'kelly', expiresAt: 1 });
  ok(r.before.sentinel.present === true, '二启启动前哨兵在（跨启动落盘）');
  ok(probe.format(r).includes('本轮正常'), '哨兵在+有会话判读正常');
}
// 哨兵在但无会话 = 本地清理/会话存储不在分支
{
  const st = fakeStorage({});
  probe.begin(st);
  const r = probe.finish(st, probe.begin(st), null);
  ok(probe.format(r).includes('session:get=无会话'), '无会话行明示');
  ok(probe.format(r).includes('会话存储'), '哨兵在无会话判读指向本地清理/会话存储');
}
// 三键在但会话判失效 = 过期/validate 分支，reason 明示
{
  const st = fakeStorage({ forum_session: 'x'.repeat(40), forum_user: 'u' });
  probe.begin(st);
  const r = probe.finish(st, probe.begin(st), { authenticated: false, reason: 'expired', username: 'coldhao' });
  ok(probe.format(r).includes('reason=expired'), '失效 reason 明示');
  ok(probe.format(r).includes('本地过期/validate'), '三键在判失效走过期分支');
}
// 存储写失败：writeOk false 明示，不抛错
{
  const st = { getItem() { return null; }, setItem() { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; } };
  const r = probe.finish(st, probe.begin(st), null);
  ok(r.writeOk === false && r.writeError === 'QuotaExceededError', '写入失败记录错误名');
  ok(probe.format(r).includes('写入/读回失败'), '写入失败判读明示');
}
// 无 storage 不崩
{
  const r = probe.finish(null, probe.begin(null), null);
  ok(r.before.sentinel.error === 'no-storage', '无 storage 明示 no-storage');
}
console.log(`login-probe: ${passed} passed`);
