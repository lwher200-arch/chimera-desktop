'use strict';
/* test/et-live.js — v0.3.45 总控台 live 探针单测（注入 fetch，不联网）。
 * 覆盖：链头三档解析、单档失败不掩盖、RPC 不可达明示、
 * 中继探活 reachable/status 区分、汇总纯逻辑。 */
const assert = require('assert');
const { chainHeads, httpProbe, relayProbes, blockHeight } = require('../lib/etLive');
const E = require('../renderer/eternatide');

let passed = 0;
function ok(name) { passed += 1; console.log('ok -', name); }

function rpcFetch(map) {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    const key = body.method === 'eth_syncing' ? 'syncing' : body.params[0];
    const v = map[key];
    if (v instanceof Error) throw v;
    return { status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, result: v }) };
  };
}

(async () => {
  assert.strictEqual(blockHeight({ number: '0x10' }), 16);
  assert.strictEqual(blockHeight(null), null);
  assert.strictEqual(blockHeight({}), null);
  ok('blockHeight 解析');

  const heads = await chainHeads('http://rpc', {
    fetch: rpcFetch({
      latest: { number: '0x126a00' }, safe: { number: '0x1269f0' },
      finalized: { number: '0x126900' }, syncing: false,
    }),
  });
  assert.strictEqual(heads.ok, true);
  assert.strictEqual(heads.latest, 0x126a00);
  assert.strictEqual(heads.finalized, 0x126900);
  assert.strictEqual(heads.syncing, false);
  ok('chainHeads 三档 + 非同步');

  const partial = await chainHeads('http://rpc', {
    fetch: rpcFetch({
      latest: { number: '0x64' }, safe: new Error('safe unsupported'),
      finalized: { number: '0x60' }, syncing: { currentBlock: '0x1' },
    }),
  });
  assert.strictEqual(partial.ok, true);
  assert.strictEqual(partial.safe, null);
  assert.ok(partial.errors.safe.includes('safe unsupported'));
  assert.strictEqual(partial.syncing, true);
  ok('chainHeads 单档失败不掩盖、syncing 对象判 true');

  const down = await chainHeads('http://rpc', {
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.strictEqual(down.ok, false);
  assert.ok(down.error.includes('ECONNREFUSED'));
  const noRpc = await chainHeads(null);
  assert.strictEqual(noRpc.ok, false);
  ok('chainHeads 不可达/无配置明示');

  const p401 = await httpProbe('http://x/readyz', { fetch: async () => ({ status: 401 }) });
  assert.deepStrictEqual([p401.reachable, p401.status], [true, 401]);
  const pDown = await httpProbe('http://x', { fetch: async () => { throw new Error('timeout'); } });
  assert.strictEqual(pDown.reachable, false);
  assert.ok(pDown.error.includes('timeout'));
  ok('httpProbe 可达与状态区分');

  const relay = await relayProbes(
    { primary: 'https://forum.example/', fallback: 'http://100.0.0.1:8899' },
    { fetch: async (url) => ({ status: url.includes('readyz') ? 401 : 200 }) },
  );
  assert.strictEqual(relay.forumPrimary.url, 'https://forum.example/api/health');
  assert.strictEqual(relay.forumPrimary.status, 200);
  assert.strictEqual(relay.relayLocal.status, 401);
  ok('relayProbes 三探拼址');

  // 汇总纯逻辑（renderer/eternatide.js）
  const cs = E.summarizeChain({ ok: true, latest: 1000, safe: 990, finalized: 900, syncing: false }, { l2Head: { height: 1000 }, l2Syncing: false, l2Placeholder: true });
  assert.strictEqual(cs.finalityLag, 100);
  assert.strictEqual(cs.safeLag, 10);
  assert.strictEqual(cs.state, 'ok');
  const csSync = E.summarizeChain({ ok: true, latest: 100, safe: null, finalized: null, syncing: true }, null);
  assert.strictEqual(csSync.state, 'syncing');
  const csDown = E.summarizeChain({ ok: false, error: 'x' }, { l2Head: { height: 55 } });
  assert.strictEqual(csDown.state, 'unreachable');
  assert.strictEqual(csDown.localHeight, 55);
  ok('summarizeChain 状态与 lag');

  const ap = E.summarizeApproval(
    { pending: 3, leaseExpired: 1, dead: 0, acked: 2, started: 1, lastSeq: 42, lanes: { immediate: { pending: 2 }, digest: { pending: 1 } } },
    { queued: 0, configured: true },
    5,
  );
  assert.strictEqual(ap.pending, 3);
  assert.strictEqual(ap.immediatePending, 2);
  assert.strictEqual(ap.anchorQueued, 0);
  assert.strictEqual(ap.notifications, 5);
  const apNull = E.summarizeApproval(null, null, null);
  assert.strictEqual(apNull.pending, null);
  ok('summarizeApproval 计数与空值');

  const rs = E.summarizeRelay({
    forumPrimary: { reachable: true, status: 200, ms: 120 },
    forumFallback: { reachable: false, status: null, error: 'timeout' },
    relayLocal: { reachable: true, status: 401, ms: 3 },
  });
  assert.strictEqual(rs.forumPrimary.state, 'ok');
  assert.strictEqual(rs.forumFallback.state, 'down');
  assert.strictEqual(rs.relayLocal.state, 'auth');
  ok('summarizeRelay ok/down/auth');

  console.log(`et-live: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
