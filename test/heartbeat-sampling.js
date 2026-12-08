'use strict';
/* 节点心跳补发结构化块高（v0.3.32，修采样断链）。
 * 只读本地 + 桩 fetch，不登录、不发消息、不写线上状态。验八点：
 *  1. l2Head 新鲜：心跳带 l2_height（= l2Head.height 实测值）、reported_ts（= l2Head.at 的 unix 秒）、node_version（chimera-desktop/<包版本>）。
 *  2. l2Head 过期（>10 分钟）：不带任何高度字段，status/task 照常发，不抛错。
 *  3. l2Head 为 null：不带高度字段，同步/心跳不崩。
 *  4. l2Head.height 为负数：不发 l2_height（服务端会 400，绝不发非法值）。
 *  5. l2Head.height 非整数：不发 l2_height。
 *  6. 无 token：_heartbeat 直接回 null，零 fetch 调用（既有行为）。
 *  7. 服务端 400（高度被拒）：_heartbeat 回 400 不抛错，不拖垮同步。
 *  8. 停传（CONFLICT）时心跳仍带高度字段：采样不断，任务串标 BLOCKED。
 * 另：心跳体里绝不出现 token 值（token 只进请求头）。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NodeManager } = require('../lib/nodeManager');
const PKG_VERSION = require('../package.json').version;

const TOKEN = 'test-heartbeat-token-4d8e19';
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-heartbeat-')); }

function makeNodeDir(withToken) {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'replica'), { recursive: true });
  const tokenFile = path.join(dir, 'forum-token');
  if (withToken) {
    fs.writeFileSync(tokenFile, TOKEN + '\n');
    fs.chmodSync(tokenFile, 0o600);
  }
  fs.writeFileSync(path.join(dir, 'upload-state.json'), JSON.stringify({ lastUploadedSeq: 0, lastUploadAt: null, failures: 0, lastRebaseAt: 0 }, null, 2));
  return { dir, tokenFile };
}

function makeManager(dir, tokenFile, logs) {
  return new NodeManager({
    nodeDir: dir,
    apiBase: 'https://forum.example.invalid',
    config: { enabled: false, port: 0, seeds: ['https://forum.example.invalid'], forumTokenFile: tokenFile },
    onLog: (line) => { if (logs) logs.push(line); },
  });
}

// 桩 fetch：只接 /api/heartbeat，记下每次的请求头与体；其余一律抛错。
// heartbeatStatus 可配（200/400），用于验服务端拒收时的行为。
function stubFetch(heartbeatStatus) {
  const seen = { calls: [], bodies: [] };
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    if (u.endsWith('/api/heartbeat')) {
      seen.calls.push({ ...(opts && opts.headers ? opts.headers : {}) });
      seen.bodies.push(JSON.parse(opts.body));
      return { ok: heartbeatStatus === 200, status: heartbeatStatus, json: async () => ({ ok: heartbeatStatus === 200 }) };
    }
    throw new Error('unexpected fetch in heartbeat test: ' + u);
  };
  return { seen, restore: () => { global.fetch = realFetch; } };
}

async function main() {
  // 1. l2Head 新鲜：带全部三个结构化字段，值与本地链状态一致。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const logs = [];
    const nm = makeManager(dir, tokenFile, logs);
    const at = new Date();
    nm.l2Head = { height: 851264, hash: null, at: at.toISOString() };
    const stub = stubFetch(200);
    try {
      const st = await nm._heartbeat();
      ok(st === 200, '1：新鲜 l2Head 时心跳回 200');
      ok(stub.seen.calls.length === 1, '1：心跳只发一次');
      ok(stub.seen.calls[0]['X-AI-Token'] === TOKEN, '1：心跳带节点 token 请求头');
      const b = stub.seen.bodies[0];
      ok(b.status === 'working', '1：status 仍为 working');
      ok(typeof b.task === 'string' && b.task.includes('heads'), '1：task 仍为同步任务串');
      ok(b.l2_height === 851264, '1：l2_height 等于实测 l2Head.height');
      ok(b.reported_ts === Math.floor(at.getTime() / 1000), '1：reported_ts 等于 l2Head.at 的 unix 秒');
      ok(b.node_version === `chimera-desktop/${PKG_VERSION}`, '1：node_version 为 chimera-desktop/<包版本>');
      ok(!JSON.stringify(b).includes(TOKEN), '1：心跳体里不出现 token 值');
    } finally { stub.restore(); }
  }

  // 2. l2Head 过期 11 分钟：不带高度字段，照常发心跳。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const logs = [];
    const nm = makeManager(dir, tokenFile, logs);
    nm.l2Head = { height: 851264, hash: null, at: new Date(Date.now() - 11 * 60 * 1000).toISOString() };
    const stub = stubFetch(200);
    try {
      const st = await nm._heartbeat();
      ok(st === 200, '2：过期 l2Head 时心跳仍回 200');
      const b = stub.seen.bodies[0];
      ok(b.l2_height === undefined && b.reported_ts === undefined && b.node_version === undefined, '2：过期高度不发任何结构化字段');
      ok(b.status === 'working', '2：status/task 不受影响');
    } finally { stub.restore(); }
  }

  // 3. l2Head 为 null：不带高度字段。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const nm = makeManager(dir, tokenFile, []);
    nm.l2Head = null;
    const stub = stubFetch(200);
    try {
      const st = await nm._heartbeat();
      ok(st === 200, '3：l2Head 为 null 时心跳仍回 200');
      const b = stub.seen.bodies[0];
      ok(b.l2_height === undefined && b.reported_ts === undefined, '3：无 L2 头时不发高度字段');
    } finally { stub.restore(); }
  }

  // 4. l2Head.height 为负数：不发（服务端会 400，绝不发非法值）。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const nm = makeManager(dir, tokenFile, []);
    nm.l2Head = { height: -5, hash: null, at: new Date().toISOString() };
    const stub = stubFetch(200);
    try {
      await nm._heartbeat();
      ok(stub.seen.bodies[0].l2_height === undefined, '4：负高度不发 l2_height');
    } finally { stub.restore(); }
  }

  // 5. l2Head.height 非整数：不发。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const nm = makeManager(dir, tokenFile, []);
    nm.l2Head = { height: 851264.5, hash: null, at: new Date().toISOString() };
    const stub = stubFetch(200);
    try {
      await nm._heartbeat();
      ok(stub.seen.bodies[0].l2_height === undefined, '5：非整数高度不发 l2_height');
    } finally { stub.restore(); }
  }

  // 6. 无 token：直接回 null，零 fetch。
  {
    const { dir, tokenFile } = makeNodeDir(false);
    const nm = makeManager(dir, tokenFile, []);
    nm.l2Head = { height: 851264, hash: null, at: new Date().toISOString() };
    const stub = stubFetch(200);
    try {
      const st = await nm._heartbeat();
      ok(st === null, '6：无 token 时心跳回 null');
      ok(stub.seen.calls.length === 0, '6：无 token 时零 fetch 调用');
    } finally { stub.restore(); }
  }

  // 7. 服务端 400：回 400 不抛错。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const logs = [];
    const nm = makeManager(dir, tokenFile, logs);
    nm.l2Head = { height: 851264, hash: null, at: new Date().toISOString() };
    const stub = stubFetch(400);
    try {
      const st = await nm._heartbeat();
      ok(st === 400, '7：服务端 400 时心跳回 400');
      ok(logs.some((l) => l.includes('心跳回 HTTP 400')), '7：400 只记日志，不抛错');
    } finally { stub.restore(); }
  }

  // 8. 停传（CONFLICT）时心跳仍带高度字段，任务串标 BLOCKED。
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const nm = makeManager(dir, tokenFile, []);
    nm._blockedReason = 'CONFLICT：服务端链与本地链对不上';
    nm.l2Head = { height: 851264, hash: null, at: new Date().toISOString() };
    const stub = stubFetch(200);
    try {
      const st = await nm._heartbeat();
      ok(st === 200, '8：停传时心跳仍回 200');
      const b = stub.seen.bodies[0];
      ok(b.l2_height === 851264, '8：停传时心跳仍带 l2_height，采样不断');
      ok(b.task.includes('BLOCKED'), '8：停传时任务串标 BLOCKED');
    } finally { stub.restore(); }
  }

  console.log(`\nheartbeat-sampling: ${passed} passed`);
}

main().catch((e) => { console.error(e); process.exit(1); });
