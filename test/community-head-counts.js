'use strict';
/* 节点同步 community-head 凭 token 回计数（v0.3.31，A 方案）。
 * 只读本地 + 桩 fetch，不登录、不发消息、不写线上状态。验四点：
 *  1. 有 token：/api/health 请求带 X-AI-Token（与节点 token 同值），头里计数字段为真数。
 *  2. 无 token：/api/health 不带 X-AI-Token，同步成功不抛错。
 *  3. 服务端只回 {ok, time}：头里计数字段为 undefined，同步不崩。
 *  4. token 值绝不出现在任何日志输出（onLog 行 + node.log 文件）与链文件里。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NodeManager } = require('../lib/nodeManager');

const TOKEN = 'test-community-head-token-9f2c41';
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-head-token-')); }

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

// 桩 fetch：healthMode 'full' 回全量计数，'minimal' 只回 {ok, time}（匿名/无效凭证口径）。
// 服务端状态恒为空链（lastSeq 0），上传恒 ack。
function stubFetch(healthMode) {
  const seen = { healthHeaders: [], healthCalls: 0 };
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    if (u.includes('/api/health')) {
      seen.healthCalls++;
      seen.healthHeaders.push({ ...(opts && opts.headers ? opts.headers : {}) });
      if (healthMode === 'full') return { ok: true, status: 200, json: async () => ({ ok: true, time: '2026-12-08T00:00:00.000Z', posts: 472, accounts: 30, groups: 10, messages: 1676, dms: 7 }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, time: '2026-12-08T00:00:00.000Z' }) };
    }
    if (u.endsWith('/api/node/headers') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ ok: true, lastSeq: 0, lastHash: '0'.repeat(64) }) };
    }
    if (u.endsWith('/api/node/headers') && method === 'POST') {
      const body = JSON.parse(opts.body);
      const last = body.headers[body.headers.length - 1];
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: body.headers.length, lastSeq: last.seq, lastHash: last.hash }) };
    }
    if (u.endsWith('/api/heartbeat')) { return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    throw new Error('L2 unreachable (stub): ' + u);
  };
  return { seen, restore: () => { global.fetch = realFetch; } };
}

function readLastHead(dir) {
  const lines = fs.readFileSync(path.join(dir, 'replica', 'headers.jsonl'), 'utf8').split('\n').filter(Boolean);
  return JSON.parse(lines[lines.length - 1]);
}

function assertNoTokenLeak(logs, dir, label) {
  const logged = logs.join('\n');
  ok(!logged.includes(TOKEN), label + '：onLog 输出不应含 token 值');
  const nodeLog = path.join(dir, 'node.log');
  if (fs.existsSync(nodeLog)) {
    ok(!fs.readFileSync(nodeLog, 'utf8').includes(TOKEN), label + '：node.log 不应含 token 值');
  } else {
    ok(true, label + '：无 node.log 文件（无日志可泄漏）');
  }
  ok(!fs.readFileSync(path.join(dir, 'replica', 'headers.jsonl'), 'utf8').includes(TOKEN), label + '：链文件不应含 token 值');
}

async function main() {
  // ---- 1. 有 token：health 带 X-AI-Token，头里为真数 ----
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const logs = [];
    const stub = stubFetch('full');
    const nm = makeManager(dir, tokenFile, logs);
    try {
      await nm.start();
      ok(nm.lastSyncOk === true, '有 token 时首轮同步应成功');
      ok(stub.seen.healthCalls >= 1, '有 token 时应调过 /api/health');
      ok(stub.seen.healthHeaders.some((h) => h['X-AI-Token'] === TOKEN), '有 token 时 /api/health 应带 X-AI-Token（与节点 token 同值）');
      const head = readLastHead(dir);
      ok(head.kind === 'community-head', '追加的头应为 community-head');
      ok(head.posts === 472 && head.accounts === 30 && head.groups === 10 && head.messages === 1676 && head.dms === 7, '有 token 时头里计数字段应为真数（472/30/10/1676/7）');
      assertNoTokenLeak(logs, dir, '有 token');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 2. 无 token：health 不带头，同步成功不抛错 ----
  {
    const { dir, tokenFile } = makeNodeDir(false);
    const logs = [];
    const stub = stubFetch('full');
    const nm = makeManager(dir, tokenFile, logs);
    try {
      await nm.start();
      ok(nm.lastSyncOk === true, '无 token 时首轮同步应成功（不抛错）');
      ok(stub.seen.healthCalls >= 1, '无 token 时应调过 /api/health');
      ok(stub.seen.healthHeaders.every((h) => !('X-AI-Token' in h)), '无 token 时 /api/health 不应带 X-AI-Token');
      const head = readLastHead(dir);
      ok(head.posts === 472, '无 token 时匿名 health 回全量（mock），头里仍有数');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 3. 服务端只回 {ok, time}：计数字段 undefined，同步不崩 ----
  {
    const { dir, tokenFile } = makeNodeDir(true);
    const logs = [];
    const stub = stubFetch('minimal');
    const nm = makeManager(dir, tokenFile, logs);
    try {
      await nm.start();
      ok(nm.lastSyncOk === true, '服务端只回 {ok,time} 时同步应成功（不崩）');
      const head = readLastHead(dir);
      ok(head.posts === undefined && head.accounts === undefined && head.groups === undefined && head.messages === undefined && head.dms === undefined, '服务端只回 {ok,time} 时头里计数字段应为 undefined');
      ok(head.kind === 'community-head' && head.seq === 1, '服务端只回 {ok,time} 时仍应追加 community-head（seq 1）');
      assertNoTokenLeak(logs, dir, '最小回包');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  console.log(`community-head-counts: ${passed} passed`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
