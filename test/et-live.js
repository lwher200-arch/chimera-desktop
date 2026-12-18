'use strict';
/* test/et-live.js — v0.3.45 总控台 live 探针单测（注入 fetch，不联网）。
 * 覆盖：链头三档解析、单档失败不掩盖、RPC 不可达明示、
 * 中继探活 reachable/status 区分、汇总纯逻辑；
 * relay 探针配置化（2026-12-17 定版③④）：默认 7676、配置覆盖、
 * 探不到显式 unreachable 且不回退旧端口、非法值明示、
 * 版本/队列未接状态、store endpoints 默认与旧文件合并。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  chainHeads, httpProbe, relayProbes, blockHeight,
  RELAY_LOCAL, RELAY_LOCAL_DEFAULT, relayLocalTarget, pendingCards,
} = require('../lib/etLive');
const { Store, DEFAULT_STATE } = require('../lib/store');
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

  // relay 探针默认目标：null/未传 = 127.0.0.1:7676/readyz，只探一次。
  assert.strictEqual(RELAY_LOCAL_DEFAULT, 'http://127.0.0.1:7676/readyz');
  assert.strictEqual(RELAY_LOCAL, RELAY_LOCAL_DEFAULT);
  assert.deepStrictEqual(relayLocalTarget(null),
    { url: 'http://127.0.0.1:7676/readyz', configured: false, valid: true });
  assert.deepStrictEqual(relayLocalTarget('  '),
    { url: 'http://127.0.0.1:7676/readyz', configured: false, valid: true });
  const seenDefault = [];
  const relayDefault = await relayProbes({}, {
    fetch: async (url) => { seenDefault.push(url); return { status: 401 }; },
  });
  assert.deepStrictEqual(seenDefault, ['http://127.0.0.1:7676/readyz']);
  assert.strictEqual(relayDefault.relayLocal.url, 'http://127.0.0.1:7676/readyz');
  assert.strictEqual(relayDefault.relayLocal.reachable, true);
  assert.strictEqual(relayDefault.relayLocal.status, 401);
  ok('relay 探针默认目标 7676');

  // 配置覆盖生效：endpoints.relayLocal 传什么探什么（完整 URL）。
  const seenCustom = [];
  const relayCustom = await relayProbes(
    { relayLocal: 'http://127.0.0.1:9999/readyz' },
    { fetch: async (url) => { seenCustom.push(url); return { status: 200 }; } },
  );
  assert.deepStrictEqual(seenCustom, ['http://127.0.0.1:9999/readyz']);
  assert.strictEqual(relayCustom.relayLocal.url, 'http://127.0.0.1:9999/readyz');
  assert.strictEqual(relayCustom.relayLocal.status, 200);
  ok('relay 探针配置覆盖生效');

  // 探不到：显式 unreachable（reachable=false + 目标地址 + error），
  // 只探配置目标一次，不回退旧端口、不重试别的地址。
  const seenDown = [];
  const relayDown = await relayProbes(
    { relayLocal: 'http://127.0.0.1:7676/readyz' },
    { fetch: async (url) => { seenDown.push(url); throw new Error('ECONNREFUSED'); } },
  );
  assert.deepStrictEqual(seenDown, ['http://127.0.0.1:7676/readyz']);
  assert.strictEqual(relayDown.relayLocal.reachable, false);
  assert.strictEqual(relayDown.relayLocal.url, 'http://127.0.0.1:7676/readyz');
  assert.ok(relayDown.relayLocal.error.includes('ECONNREFUSED'));
  const rsDown = E.summarizeRelay(relayDown);
  assert.strictEqual(rsDown.relayLocal.state, 'down');
  assert.strictEqual(rsDown.relayLocal.unreachable, true);
  assert.strictEqual(rsDown.relayLocal.url, 'http://127.0.0.1:7676/readyz');
  ok('relay 探不到显式 unreachable 显示目标、不回退');

  // 非法配置值：不发请求、不回默认，显式不可达并明示非法
  // （写入侧 settings:set-endpoints 同口径拒绝，见 main.js）。
  for (const bad of ['127.0.0.1:7676/readyz', 'ftp://127.0.0.1/readyz', 'http://']) {
    const seenBad = [];
    const relayBad = await relayProbes({ relayLocal: bad }, {
      fetch: async (url) => { seenBad.push(url); return { status: 200 }; },
    });
    assert.deepStrictEqual(seenBad, [], bad);
    assert.strictEqual(relayBad.relayLocal.reachable, false, bad);
    assert.strictEqual(relayBad.relayLocal.url, bad, bad);
    assert.ok(relayBad.relayLocal.error.includes('invalid relayLocal URL'), bad);
  }
  ok('relay 非法配置值明示不可达、不回默认');

  // 版本/队列未接：只读凭证未发，恒 unwired 且数字恒 null，
  // 健康探针状态（auth/down）不受影响照常显。
  for (const input of [null, {}, {
    relayLocal: { reachable: true, status: 401, ms: 3, url: 'http://127.0.0.1:7676/readyz' },
  }, relayDown]) {
    const r = E.summarizeRelay(input);
    assert.deepStrictEqual(r.versionQueue,
      { state: 'unwired', version: null, queueDepth: null });
  }
  assert.strictEqual(E.summarizeRelay({
    relayLocal: { reachable: true, status: 401, ms: 3 },
  }).relayLocal.state, 'auth');
  ok('relay 版本/队列未接状态、健康状态照常');

  // store：endpoints.relayLocal 默认 null；旧 state 文件（无此键）
  // 加载后补 null 不丢其他键；整对象覆盖三键齐写后读回一致。
  assert.strictEqual(DEFAULT_STATE.endpoints.relayLocal, null);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'et-live-store-'));
  try {
    const file = path.join(tmpDir, 'state.json');
    fs.writeFileSync(file, JSON.stringify({
      endpoints: { l2Rpc: 'http://rpc.example', apiFallback: null },
    }));
    const store = new Store(file);
    assert.strictEqual(store.state.endpoints.l2Rpc, 'http://rpc.example');
    assert.strictEqual(store.state.endpoints.relayLocal, null);
    store.update((s) => {
      s.endpoints = {
        l2Rpc: null, apiFallback: null,
        relayLocal: 'http://127.0.0.1:9999/readyz',
      };
    });
    const reloaded = new Store(file);
    assert.strictEqual(reloaded.state.endpoints.relayLocal, 'http://127.0.0.1:9999/readyz');
    assert.ok('l2Rpc' in reloaded.state.endpoints);
    assert.ok('apiFallback' in reloaded.state.endpoints);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  ok('store endpoints.relayLocal 默认/旧文件合并/整对象覆盖');

  // 文案双键 + 旧端口字面量不进代码与文案（拼接构造，避免字面量
  // 本身留在测试里；etLive/translate/renderer/eternatide 四文件）。
  const oldPort = '70' + '70';
  const translate = fs.readFileSync(
    path.join(__dirname, '..', 'renderer', 'translate.js'), 'utf8');
  assert.strictEqual(translate.split("'et.relayVersionQueueUnwired'").length - 1, 2);
  assert.strictEqual(translate.split("'settings.relayLocal'").length - 1, 2);
  assert.ok(translate.includes('relay 只读凭证未发，版本/队列未接'));
  assert.ok(translate.includes('version/queue not wired'));
  for (const rel of ['lib/etLive.js', 'lib/store.js', 'main.js',
    'renderer/translate.js', 'renderer/eternatide.js', 'renderer/renderer.js']) {
    const text = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    assert.ok(!text.includes(oldPort), rel + ' 仍含旧端口');
  }
  ok('relay 未接文案 zh/en 双键、旧端口无残留');


  // 待批卡只读拉取（relay 只读凭证）：无凭证/401/畸形回未接，
  // 成功回 payload 且 Authorization 只带 token、路径固定。
  const noCred = await pendingCards({ relayLocal: null, token: null },
    { fetch: async () => { throw new Error('must not fetch'); } });
  assert.strictEqual(noCred.producerWired, false);
  let seenUrl = null; let seenAuth = null;
  const okFetch = async (url, opts) => {
    seenUrl = url; seenAuth = opts.headers.authorization;
    return { status: 200, json: async () => ({ ok: true, producerWired: true, count: 1,
      cards: [{ id: 'c1', who: 'alice', machine: 'Eterna_Genesis', tool: 'host_command',
        riskBand: 'high', riskTags: [], createdTs: new Date().toISOString(),
        expiresTs: new Date(Date.now() + 3600_000).toISOString(), taskRef: null,
        command: 'SECRET_SHOULD_BE_STRIPPED_BY_RENDERER' }] }) };
  };
  const wired = await pendingCards({ relayLocal: null, token: 'rop_test' }, { fetch: okFetch });
  assert.strictEqual(seenUrl, 'http://127.0.0.1:7676/readonly/pending-cards');
  assert.strictEqual(seenAuth, 'Bearer rop_test');
  assert.strictEqual(wired.producerWired, true);
  const summarized = E.summarizePendingCards(wired);
  assert.strictEqual(summarized.state, 'wired');
  assert.ok(!JSON.stringify(summarized).includes('SECRET_SHOULD_BE_STRIPPED'));
  const denied = await pendingCards({ relayLocal: null, token: 'rop_bad' },
    { fetch: async () => ({ status: 401, json: async () => ({}) }) });
  assert.strictEqual(denied.producerWired, false);
  assert.strictEqual(denied.status, 401);
  const malformed = await pendingCards({ relayLocal: null, token: 'rop_test' },
    { fetch: async () => ({ status: 200, json: async () => ({ producerWired: true, cards: 'x' }) }) });
  assert.strictEqual(malformed.producerWired, false);
  const pendingDown = await pendingCards({ relayLocal: null, token: 'rop_test' },
    { fetch: async () => { throw new Error('conn refused'); } });
  assert.strictEqual(pendingDown.producerWired, false);
  ok('pendingCards 无凭证/401/畸形/不可达回未接，成功白名单呈现');

  console.log(`et-live: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
