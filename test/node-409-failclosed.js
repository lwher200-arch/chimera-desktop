'use strict';
/* 节点上传 409 fail-closed 回归（v0.3.28）：只读本地 + 桩 fetch，不登录、不发消息。
 * 与手机节点 drift_node.py（2026-12-05 修复版）同一口径，验十点：
 *  1. 上传撞 409 → 停传写 CONFLICT 标记；链文件只多已追加的一行、旧行字节不变；
 *     seq 不回退、游标不动、不重传（二次同步零节点 POST）、状态可查。
 *  2. 启动校验：服务端超前 → 停传，零上传请求。
 *  3. 启动校验：同长不同哈希 → 停传。
 *  4. 启动校验：本地为空、服务端有链 → 停传（绝不从空链起新链）。
 *  5. 启动校验：尾一致、游标落后 → 只纠正游标（不动链），继续上传。
 *  6. 启动校验：本地尾超前且待传头从服务端尾哈希续上 → 纠正游标后续传。
 *  7. 自检坏链 → 移旁 + 停传；seq 不归 1、游标不动、不重建新链。
 *  8. 写一半的残行（末行不成行、未上传）→ 截掉重验，恢复正常。
 *  9. 状态原子写：无 .tmp 残留，upload-state.json 可解析。
 *  10. 标记跨重启生效；人工删标记 + 重启 → 启动校验通过、续传恢复。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { NodeManager } = require('../lib/nodeManager');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function canonical(obj) { return JSON.stringify(obj, Object.keys(obj).sort()); }
function sha256hex(s) { return crypto.createHash('sha256').update(s, 'utf8').digest('hex'); }
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-node409-')); }

function makeHeader(seq, prevHash, extra) {
  const body = { seq, kind: 'community-head', ts: '2026-12-06T00:00:00.000Z', posts: 10, accounts: 5, groups: 2, messages: 100, dms: 3, prevHash, ...(extra || {}) };
  return { ...body, hash: sha256hex(canonical(body)) };
}

// 建一条 n 头的合法本地链；cursor 为上传游标。返回 { dir, tokenFile, hashes }。
function makeNodeDir(n, cursor) {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'replica'), { recursive: true });
  const tokenFile = path.join(dir, 'forum-token');
  fs.writeFileSync(tokenFile, 'test-node-token\n');
  fs.chmodSync(tokenFile, 0o600);
  const hashes = [];
  let prev = '0'.repeat(64);
  const lines = [];
  for (let seq = 1; seq <= n; seq++) {
    const h = makeHeader(seq, prev);
    hashes.push(h.hash);
    prev = h.hash;
    lines.push(JSON.stringify(h));
  }
  if (lines.length) fs.writeFileSync(path.join(dir, 'replica', 'headers.jsonl'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'upload-state.json'), JSON.stringify({ lastUploadedSeq: cursor, lastUploadAt: null, failures: 0, lastRebaseAt: 0 }, null, 2));
  return { dir, tokenFile, hashes };
}

function makeManager(dir, tokenFile, logs) {
  return new NodeManager({
    nodeDir: dir,
    apiBase: 'https://forum.example.invalid',
    config: { enabled: false, port: 0, seeds: ['https://forum.example.invalid'], forumTokenFile: tokenFile },
    onLog: (line) => { if (logs) logs.push(line); },
  });
}

// 桩 fetch：serverState 为 GET /api/node/headers 的回包；mode.post409 切 POST 409/200。
function stubFetch(serverState, mode) {
  const calls = { health: 0, getState: 0, postHeaders: 0, heartbeat: 0 };
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const u = String(url);
    const method = (opts && opts.method) || 'GET';
    if (u.includes('/api/health')) { calls.health++; return { ok: true, status: 200, json: async () => ({ posts: 10, accounts: 5, groups: 2, messages: 100, dms: 3 }) }; }
    if (u.endsWith('/api/node/headers') && method === 'GET') {
      calls.getState++;
      return { ok: true, status: 200, json: async () => ({ ok: true, lastSeq: serverState.lastSeq, lastHash: serverState.lastHash }) };
    }
    if (u.endsWith('/api/node/headers') && method === 'POST') {
      calls.postHeaders++;
      const body = JSON.parse(opts.body);
      if (mode.post409) {
        return { ok: false, status: 409, json: async () => ({ ok: false, error: 'chain gap', expectedSeq: serverState.lastSeq + 1, expectedPrevHash: serverState.lastHash, lastSeq: serverState.lastSeq }) };
      }
      const last = body.headers[body.headers.length - 1];
      return { ok: true, status: 200, json: async () => ({ ok: true, accepted: body.headers.length, lastSeq: last.seq, lastHash: last.hash }) };
    }
    if (u.endsWith('/api/heartbeat')) { calls.heartbeat++; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    throw new Error('L2 unreachable (stub): ' + u);
  };
  return { calls, restore: () => { global.fetch = realFetch; } };
}

function readConflict(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'CONFLICT'), 'utf8'));
}

async function main() {
  // ---- 1. 上传撞 409：停传，链不动、seq 不回退、不重传 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(3, 3);
    const before = fs.readFileSync(path.join(dir, 'replica', 'headers.jsonl'), 'utf8');
    const mode = { post409: true };
    const stub = stubFetch({ lastSeq: 3, lastHash: hashes[2] }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start(); // 启动校验通过；首轮同步追加 seq 4，上传撞 409 → 停传
      ok(nm._blockedReason === 'conflict-409', '409 后应停传，原因 conflict-409');
      ok(fs.existsSync(path.join(dir, 'CONFLICT')), '409 后应写 CONFLICT 标记');
      const m = readConflict(dir);
      ok(m.reason === 'conflict-409' && m.server_lastSeq === 3 && m.local_tail_seq === 4, 'CONFLICT 应记服务端/本地 seq（3/4）');
      ok(m.expectedSeq === 4 && m.expectedPrevHash === hashes[2], 'CONFLICT 应记首待传 seq 与期望 prevHash');
      const lines = fs.readFileSync(path.join(dir, 'replica', 'headers.jsonl'), 'utf8').split('\n').filter(Boolean);
      ok(lines.length === 4, '链文件应只多已追加的 1 行（共 4 行），不删不重建');
      ok(lines.slice(0, 3).join('\n') + '\n' === before, '旧 3 行应字节不变');
      ok(nm.lastUploadedSeq === 3, '游标应不动（仍 3）');
      ok(nm._nextSeq === 5, 'seq 不应回退（仍 5，不归 1）');
      ok(nm.status().upload.blocked === true && nm.status().blockedReason === 'conflict-409', 'status 应可查 blocked');
      ok(!fs.existsSync(path.join(dir, 'CONFLICT.tmp')) && !fs.existsSync(path.join(dir, 'upload-state.json.tmp')), '停传后不应留 .tmp 文件');
      const postsBefore = stub.calls.postHeaders;
      await nm.syncOnce(); // 二次同步：只记日志与心跳，不上传
      ok(stub.calls.postHeaders === postsBefore, '停传后二次同步应零节点 POST');
      ok(fs.readFileSync(path.join(dir, 'replica', 'headers.jsonl'), 'utf8').split('\n').filter(Boolean).length === 4, '停传后二次同步不应再追加头');
      const st = JSON.parse(fs.readFileSync(path.join(dir, 'upload-state.json'), 'utf8'));
      ok(st.lastUploadedSeq === 3, 'upload-state.json 游标仍 3，可解析');
    } finally { await nm.stop().catch(() => {}); stub.restore(); }

    // ---- 10. 标记跨重启生效；人工删标记 + 重启 → 续传恢复 ----
    const mode2 = { post409: false };
    const stub2 = stubFetch({ lastSeq: 3, lastHash: hashes[2] }, mode2);
    const nm2 = makeManager(dir, tokenFile);
    try {
      ok(nm2._blockedReason === 'conflict-409', '重启构造即应读到 CONFLICT 标记、保持停传');
      await nm2.start();
      ok(nm2._blockedReason === 'conflict-409' && stub2.calls.postHeaders === 0, '标记在位时重启仍停传、零上传');
    } finally { await nm2.stop().catch(() => {}); }
    fs.unlinkSync(path.join(dir, 'CONFLICT'));
    const nm3 = makeManager(dir, tokenFile);
    try {
      await nm3.start(); // 校验：本地尾 4 超前服务端 3，seq 4 从服务端尾哈希续上 → 纠正游标续传
      ok(nm3._blockedReason === null, '删标记重启后应解除停传');
      ok(nm3.lastUploadedSeq === 5, '删标记重启后应续传至 seq 5（4 已传、首轮又追 5）');
      ok(!fs.existsSync(path.join(dir, 'CONFLICT')), '恢复后不应重写 CONFLICT');
    } finally { await nm3.stop().catch(() => {}); stub2.restore(); }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- 2. 启动校验：服务端超前 → 停传，零上传 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(3, 3);
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 5, lastHash: 'f'.repeat(64) }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start();
      ok(nm._blockedReason === 'conflict', '本地尾落后服务端时启动应停传');
      ok(stub.calls.postHeaders === 0, '停传前应零上传请求');
      ok(readConflict(dir).server_lastSeq === 5, 'CONFLICT 应记服务端 lastSeq=5');
      ok(nm.lastUploadedSeq === 3, '游标不动');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 3. 启动校验：同长不同哈希 → 停传 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(3, 3);
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 3, lastHash: 'e'.repeat(64) }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start();
      ok(nm._blockedReason === 'conflict', '同长不同哈希（分叉）启动应停传');
      ok(stub.calls.postHeaders === 0, '分叉停传前应零上传请求');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 4. 启动校验：本地为空、服务端有链 → 停传 ----
  {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'replica'), { recursive: true });
    const tokenFile = path.join(dir, 'forum-token');
    fs.writeFileSync(tokenFile, 'test-node-token\n');
    fs.chmodSync(tokenFile, 0o600);
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 7, lastHash: 'd'.repeat(64) }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start();
      ok(nm._blockedReason === 'conflict', '本地空链、服务端有链时启动应停传（绝不从空链起新链）');
      ok(stub.calls.postHeaders === 0, '空链停传前应零上传请求');
      ok(!fs.existsSync(path.join(dir, 'replica', 'headers.jsonl')), '停传不应新建链文件');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 5. 启动校验：尾一致、游标落后 → 只纠正游标 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(3, 1);
    const logs = [];
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 3, lastHash: hashes[2] }, mode);
    const nm = makeManager(dir, tokenFile, logs);
    try {
      await nm.start();
      ok(nm._blockedReason === null, '尾一致时不应停传');
      ok(logs.some((l) => l.includes('自动纠正为 3')), '游标落后应日志记自动纠正');
      ok(nm.lastUploadedSeq === 4, '纠正后首轮应续传至 seq 4');
      ok(nm._nextSeq === 5, '链本身不动（_nextSeq 仍 5）');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 6. 启动校验：本地尾超前且续得上 → 纠正游标后续传 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(5, 1);
    const logs = [];
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 3, lastHash: hashes[2] }, mode);
    const nm = makeManager(dir, tokenFile, logs);
    try {
      await nm.start();
      ok(nm._blockedReason === null, '待传头续得上时不应停传');
      ok(logs.some((l) => l.includes('自动纠正为 3')), '游标落后应日志记自动纠正');
      ok(nm.lastUploadedSeq === 6, '纠正后首轮应续传至 seq 6（4、5 补传 + 新 6）');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 7. 自检坏链 → 移旁 + 停传，不重起新链 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(3, 3);
    const hf = path.join(dir, 'replica', 'headers.jsonl');
    const lines = fs.readFileSync(hf, 'utf8').split('\n').filter(Boolean);
    const bad = JSON.parse(lines[1]);
    bad.hash = '0'.repeat(64);
    lines[1] = JSON.stringify(bad);
    fs.writeFileSync(hf, lines.join('\n') + '\n');
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 3, lastHash: hashes[2] }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start();
      ok(nm._blockedReason === 'quarantine', '自检坏链应停传，原因 quarantine');
      const corrupt = fs.readdirSync(path.join(dir, 'replica')).filter((f) => f.startsWith('headers.jsonl.corrupt-'));
      ok(corrupt.length === 1, '坏文件应移旁一份');
      ok(!fs.existsSync(hf), '隔离后不应重建新链文件');
      ok(nm._nextSeq === 4, 'seq 不应归 1（仍 4）');
      ok(nm.lastUploadedSeq === 3, '游标不动');
      await nm.syncOnce();
      ok(!fs.existsSync(hf), '停传后二次同步仍不应重建链文件');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 8. 写一半的残行 → 截掉重验，恢复正常 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(3, 3);
    const hf = path.join(dir, 'replica', 'headers.jsonl');
    fs.appendFileSync(hf, '{"seq":4,"kind":"community-head"');
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 3, lastHash: hashes[2] }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start();
      ok(nm._blockedReason === null, '残行修好后不应停传');
      const kept = fs.readFileSync(hf, 'utf8').split('\n').filter(Boolean);
      ok(kept.length === 4 && JSON.parse(kept[3]).seq === 4, '残行截掉后首轮应追加新 seq 4');
      ok(nm.lastUploadedSeq === 4, '残行修好后应正常上传至 4');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  // ---- 9. 状态原子写：无 .tmp 残留 ----
  {
    const { dir, tokenFile, hashes } = makeNodeDir(2, 2);
    const mode = { post409: false };
    const stub = stubFetch({ lastSeq: 2, lastHash: hashes[1] }, mode);
    const nm = makeManager(dir, tokenFile);
    try {
      await nm.start();
      const tmps = fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'));
      ok(tmps.length === 0, '启动 + 同步后节点目录不应留 .tmp 文件');
      const st = JSON.parse(fs.readFileSync(path.join(dir, 'upload-state.json'), 'utf8'));
      ok(st.lastUploadedSeq === 3 && st.failures === 0, 'upload-state.json 应完整可解析');
    } finally { await nm.stop().catch(() => {}); stub.restore(); fs.rmSync(dir, { recursive: true, force: true }); }
  }

  console.log(`node-409-failclosed: ${passed} passed`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
