'use strict';
/* test/ai-operate-p2.js — 异地中继 + 数据链锚定 P2 断言（2026-12-25）。
 * 加密往返、伪造签名拒、无登记拒、篡改密文 GCM 拒、pull 流程
 * mock fetch+mock ops 进队列、receipt 回传、锚定触发 100 条/10 分钟、
 * 离线补锚标注、verifyAgainstAnchors 篡改双报。夹具全假数据，
 * mock fetch 不出网，mock ops 不执行真操作。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DataChain, sha256 } = require('../lib/dataChain');
const {
  AiOpsRelay, generateDesktopKeys, generateAiKeys,
  encryptPackage, signEnvelope, verifyEnvelope, decryptPackage,
} = require('../lib/aiOpsRelay');

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }

function mockRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (body == null ? '' : JSON.stringify(body)),
  };
}

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ops-p2-'));
  let nowMs = Date.parse('2026-12-25T12:00:00.000Z');
  const now = () => new Date(nowMs);

  const pkg = {
    v: 1, op: 'command.propose', idempotencyKey: 'idem-1', workOrderId: null,
    actor: { ai: 'xilan', tokenFingerprint: '0123456789abcdef' },
    reason: '跑测试', params: { command: 'npm test' },
    baseHash: null, expiresAt: '2026-12-26T12:00:00.000Z',
  };

  await check('加密往返：x25519+HKDF+AES-GCM 解回原包，容器字段定版', () => {
    const desk = generateDesktopKeys();
    const ciphertext = encryptPackage({
      pkg, desktopPubPem: desk.desktopPubPem, id: 'relay-1', ai: 'xilan', owner: 'coldhao',
    });
    const container = JSON.parse(Buffer.from(ciphertext, 'base64').toString('utf8'));
    assert.strictEqual(container.v, 1);
    assert.strictEqual(container.alg, 'x25519-hkdf-sha256-aes256gcm');
    assert.ok(container.epk && container.iv && container.tag && container.data);
    assert.ok(!ciphertext.includes('npm test'), '密文不应含明文');
    const back = decryptPackage(
      { id: 'relay-1', ai: 'xilan', owner: 'coldhao', ciphertext }, desk.desktopPrivPem);
    assert.deepStrictEqual(back, pkg);
  });

  await check('签名往返 + 伪造签名拒 + 改信封字段拒', () => {
    const desk = generateDesktopKeys();
    const ai = generateAiKeys();
    const attacker = generateAiKeys();
    const env = {
      v: 1, id: 'relay-2', ai: 'xilan', owner: 'coldhao',
      idempotencyKey: 'idem-1', expiresAt: pkg.expiresAt,
      ciphertext: encryptPackage({
        pkg, desktopPubPem: desk.desktopPubPem, id: 'relay-2', ai: 'xilan', owner: 'coldhao',
      }),
    };
    signEnvelope(env, ai.aiPrivPem);
    assert.strictEqual(env.ciphertextHash, sha256(env.ciphertext));
    assert.strictEqual(verifyEnvelope(env, ai.aiPubPem), true);
    assert.strictEqual(verifyEnvelope(env, attacker.aiPubPem), false, '伪造者公钥验不过');
    const forged = { ...env };
    signEnvelope(forged, attacker.aiPrivPem);
    assert.strictEqual(verifyEnvelope(forged, ai.aiPubPem), false, '伪造签名拒');
    assert.strictEqual(verifyEnvelope({ ...env, owner: 'mallory' }, ai.aiPubPem), false, '改 owner 拒');
    assert.strictEqual(verifyEnvelope({ ...env, expiresAt: '2999-01-01T00:00:00.000Z' }, ai.aiPubPem), false, '改过期拒');
  });

  await check('篡改密文 GCM 拒 + AAD 字段不符拒', () => {
    const desk = generateDesktopKeys();
    const ciphertext = encryptPackage({
      pkg, desktopPubPem: desk.desktopPubPem, id: 'relay-3', ai: 'xilan', owner: 'coldhao',
    });
    const container = JSON.parse(Buffer.from(ciphertext, 'base64').toString('utf8'));
    const data = Buffer.from(container.data, 'base64');
    data[0] ^= 0xff;
    container.data = data.toString('base64');
    const tampered = Buffer.from(JSON.stringify(container), 'utf8').toString('base64');
    assert.throws(
      () => decryptPackage({ id: 'relay-3', ai: 'xilan', owner: 'coldhao', ciphertext: tampered }, desk.desktopPrivPem),
      (e) => e.code === 'AI_RELAY_DECRYPT');
    assert.throws(
      () => decryptPackage({ id: 'relay-3', ai: 'mallory', owner: 'coldhao', ciphertext }, desk.desktopPrivPem),
      (e) => e.code === 'AI_RELAY_DECRYPT', 'AAD 不符拒');
  });

  // ---- 中继类：mock fetch 路由 + mock ops ----
  const calls = [];
  let pendingEnvelopes = [];
  let anchorBodies = [];
  let serverAnchors = [];
  let offline = false;
  const fetchFn = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers.Authorization });
    if (offline) throw new Error('fetch failed (fixture offline)');
    if (url.endsWith('/api/ai-ops/keys')) return mockRes(200, { ok: true });
    if (url.endsWith('/api/ai-ops/pending')) return mockRes(200, { pkgs: pendingEnvelopes, frozenAi: [] });
    if (/\/api\/ai-ops\/[^/]+\/receipt$/.test(url)) return mockRes(200, { ok: true });
    if (url.endsWith('/api/ai-ops/anchor')) {
      const body = JSON.parse(opts.body);
      anchorBodies.push(body);
      serverAnchors.push({ ...body });
      return mockRes(200, { ok: true, anchorHash: sha256('anchor:' + body.headHash) });
    }
    if (url.endsWith('/api/ai-ops/anchors')) return mockRes(200, { anchors: serverAnchors });
    return mockRes(404, { error: 'not found' });
  };
  const submitted = [];
  let opsList = { ops: [] };
  const mockOps = {
    submit: async (p, opts) => {
      submitted.push({ pkg: p, opts });
      return { id: 'op-' + submitted.length, op: p.op, level: 'L1', status: 'pending' };
    },
    list: async () => opsList,
  };
  const chain = new DataChain({ dir: path.join(base, 'datachain'), now });
  const relay = new AiOpsRelay({
    dir: path.join(base, 'ai-ops-relay'),
    ops: mockOps, chain, fetchFn, now,
    getSessionToken: () => 'fixture-human-token',
    getBaseUrl: () => 'https://fixture.invalid',
  });
  const ai = generateAiKeys();

  await check('ensureKeys 落盘 0600 + status 不回私钥', () => {
    const { desktopPubPem } = relay.ensureKeys();
    assert.ok(desktopPubPem.includes('BEGIN PUBLIC KEY'));
    const privFile = path.join(base, 'ai-ops-relay', 'desktop-private.pem');
    assert.strictEqual(fs.statSync(privFile).mode & 0o777, 0o600);
    const again = relay.ensureKeys();
    assert.strictEqual(again.desktopPubPem, desktopPubPem, '重复调用不换钥');
    const st = relay.status();
    assert.deepStrictEqual(st.registeredAi, []);
    assert.strictEqual(st.pendingRelay, 0);
    assert.strictEqual(st.offlinePending, false);
    assert.ok(!JSON.stringify(st).includes('PRIVATE KEY'), 'status 不回私钥');
  });

  await check('registerKeys 本地登记表 0600 + POST 服务端 keys 人类 Bearer', async () => {
    const r = await relay.registerKeys('xilan', ai.aiPubPem);
    assert.strictEqual(r.registered, true);
    assert.strictEqual(r.serverOk, true);
    const regFile = path.join(base, 'ai-ops-relay', 'registry.json');
    assert.strictEqual(fs.statSync(regFile).mode & 0o777, 0o600);
    const call = calls.find((c) => c.url.endsWith('/api/ai-ops/keys'));
    assert.strictEqual(call.method, 'POST');
    assert.strictEqual(call.auth, 'Bearer fixture-human-token');
    assert.strictEqual(call.body.ai, 'xilan');
    assert.strictEqual(call.body.aiPubPem, ai.aiPubPem);
    assert.ok(call.body.desktopPubPem.includes('BEGIN PUBLIC KEY'));
    assert.deepStrictEqual(relay.status().registeredAi, ['xilan']);
  });

  function makeEnvelope(id, aiName, aiPrivPem, pkgIn) {
    const env = {
      v: 1, id, ai: aiName, owner: 'coldhao',
      idempotencyKey: pkgIn.idempotencyKey, expiresAt: pkgIn.expiresAt,
      ciphertext: encryptPackage({
        pkg: pkgIn, desktopPubPem: relay.ensureKeys().desktopPubPem,
        id, ai: aiName, owner: 'coldhao',
      }),
    };
    return signEnvelope(env, aiPrivPem);
  }

  await check('pull 流程：验签解密进 P1 队列 source=relay，映射落盘', async () => {
    pendingEnvelopes = [makeEnvelope('relay-10', 'xilan', ai.aiPrivPem, pkg)];
    const r = await relay.pullPending();
    assert.strictEqual(r.pulled, 1);
    assert.strictEqual(r.accepted, 1);
    assert.strictEqual(r.rejected, 0);
    assert.strictEqual(submitted.length, 1);
    assert.strictEqual(submitted[0].opts.source, 'relay');
    assert.deepStrictEqual(submitted[0].pkg, pkg);
    assert.strictEqual(relay.status().pendingRelay, 1);
    assert.ok(relay.status().lastPullAt);
    const again = await relay.pullPending();
    assert.strictEqual(again.duplicates, 1, '重拉不重复进队列');
    assert.strictEqual(submitted.length, 1);
  });

  await check('无登记拒不解密 + 伪造签名拒，均不进队列', async () => {
    const stranger = generateAiKeys();
    const strangerPkg = { ...pkg, idempotencyKey: 'idem-2', actor: { ai: 'stranger', tokenFingerprint: 'x' } };
    const forgedPkg = { ...pkg, idempotencyKey: 'idem-3' };
    pendingEnvelopes = [
      makeEnvelope('relay-11', 'stranger', stranger.aiPrivPem, strangerPkg),
      makeEnvelope('relay-12', 'xilan', stranger.aiPrivPem, forgedPkg),
    ];
    const before = submitted.length;
    const r = await relay.pullPending();
    assert.strictEqual(r.accepted, 0);
    assert.strictEqual(r.rejected, 2);
    assert.strictEqual(submitted.length, before, '拒绝包不进队列');
    const codes = r.errors.map((e) => e.code).sort();
    assert.deepStrictEqual(codes, ['AI_RELAY_BAD_SIGNATURE', 'AI_RELAY_UNREGISTERED']);
  });

  await check('receipt 回传：终态映射 executed/rejected + receiptHash，不重发', async () => {
    opsList = {
      ops: [{
        id: 'op-1', status: 'ok',
        receipt: { receiptId: 'rcpt-op-1', result: { status: 'ok' } },
      }],
    };
    const r = await relay.syncReceipts();
    assert.strictEqual(r.sent, 3, 'op-1 executed + 两条本地拒绝 rejected');
    const receiptCalls = calls.filter((c) => c.url.includes('/receipt'));
    const byId = {};
    for (const c of receiptCalls) byId[c.url.split('/').slice(-2)[0]] = c.body;
    assert.strictEqual(byId['relay-10'].status, 'executed');
    assert.strictEqual(byId['relay-10'].receiptHash,
      sha256(JSON.stringify({ receiptId: 'rcpt-op-1', result: { status: 'ok' } })));
    assert.strictEqual(byId['relay-11'].status, 'rejected');
    assert.strictEqual(byId['relay-12'].status, 'rejected');
    const again = await relay.syncReceipts();
    assert.strictEqual(again.sent, 0, '已回传不重发');
    assert.strictEqual(relay.status().pendingRelay, 0);
  });

  await check('锚定触发：100 条到期，POST 组包 + chain.anchor 事件 + 状态更新', async () => {
    for (let i = 0; i < 100; i += 1) {
      chain.append({
        actor: { name: 'coldhao', kind: 'human' }, op: 'op.test',
        target: 't' + i, payload: { i }, confirm: null, result: { status: 'ok' },
      });
    }
    const r = await relay.maybeAnchor();
    assert.strictEqual(r.anchored, true);
    assert.strictEqual(r.fromSeq, 1);
    assert.strictEqual(r.toSeq, 100);
    assert.strictEqual(r.count, 100);
    assert.strictEqual(r.offline, false);
    assert.ok(r.anchorHash);
    const body = anchorBodies[anchorBodies.length - 1];
    assert.deepStrictEqual(Object.keys(body).sort(),
      ['count', 'deviceIdHash', 'fromSeq', 'headHash', 'toSeq'],
      '锚定包只有 hash/范围/设备 hash，无内容');
    const ev = chain.list({ op: 'chain.anchor', limit: 5 }).events[0];
    assert.strictEqual(ev.payload.headHash, r.headHash);
    assert.strictEqual(ev.payload.anchorHash, r.anchorHash);
    assert.strictEqual(ev.payload.offline, false);
    const st = relay.status();
    assert.strictEqual(st.lastAnchorSeq, 100);
    assert.ok(st.lastAnchorAt);
    const notDue = await relay.maybeAnchor();
    assert.strictEqual(notDue.anchored, false, '刚锚完不重复锚');
  });

  await check('锚定触发：10 分钟到期（不足 100 条也锚）', async () => {
    chain.append({
      actor: { name: 'coldhao', kind: 'human' }, op: 'op.test',
      target: 'later', payload: {}, confirm: null, result: { status: 'ok' },
    });
    const early = await relay.maybeAnchor();
    assert.strictEqual(early.anchored, false, '未满 10 分钟不锚');
    nowMs += 10 * 60 * 1000;
    const r = await relay.maybeAnchor();
    assert.strictEqual(r.anchored, true);
    assert.strictEqual(r.fromSeq, 101);
    assert.ok(r.toSeq >= 102);
    assert.strictEqual(relay.status().lastAnchorSeq, r.toSeq);
  });

  await check('离线补锚：失败存 pendingAnchor 不抛错，联网补锚标注离线区间', async () => {
    chain.append({
      actor: { name: 'coldhao', kind: 'human' }, op: 'op.test',
      target: 'offline-1', payload: {}, confirm: null, result: { status: 'ok' },
    });
    nowMs += 10 * 60 * 1000;
    offline = true;
    const failed = await relay.maybeAnchor();
    assert.strictEqual(failed.anchored, false);
    assert.strictEqual(failed.offline, true);
    assert.strictEqual(relay.status().offlinePending, true);
    const anchorState = JSON.parse(fs.readFileSync(
      path.join(base, 'ai-ops-relay', 'anchorState.json'), 'utf8'));
    assert.ok(anchorState.pendingAnchor);
    assert.strictEqual(anchorState.pendingAnchor.offlineFrom, failed.fromSeq);
    assert.strictEqual(anchorState.pendingAnchor.offlineTo, failed.toSeq);
    assert.ok(anchorState.deviceIdHash);
    // 离线期间照常记链不阻塞。
    chain.append({
      actor: { name: 'coldhao', kind: 'human' }, op: 'op.test',
      target: 'offline-2', payload: {}, confirm: null, result: { status: 'ok' },
    });
    offline = false;
    const r = await relay.maybeAnchor();
    assert.strictEqual(r.anchored, true, '联网后补锚');
    assert.strictEqual(r.offline, true);
    assert.strictEqual(r.offlineFrom, failed.fromSeq);
    assert.strictEqual(r.offlineTo, failed.toSeq);
    assert.strictEqual(relay.status().offlinePending, false);
    const ev = chain.list({ op: 'chain.anchor', limit: 5 }).events[0];
    assert.strictEqual(ev.payload.offline, true);
    assert.strictEqual(ev.payload.offlineFrom, failed.fromSeq);
    assert.strictEqual(ev.payload.offlineTo, failed.toSeq);
  });

  await check('verifyAgainstAnchors：正常通过，改一字节整链+锚点双报', async () => {
    const ok = await relay.verifyAgainstAnchors();
    assert.strictEqual(ok.ok, true);
    assert.ok(ok.anchorsChecked >= 3);
    assert.deepStrictEqual(ok.mismatches, []);
    // 篡改已锚定区间内一条历史事件的 payload 一字节。
    const file = path.join(base, 'datachain', 'events.ndjson');
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const ev = JSON.parse(lines[9]);
    ev.payload.i = 99999;
    lines[9] = JSON.stringify(ev);
    fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
    const bad = await relay.verifyAgainstAnchors();
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.chainVerify.ok, false, '整链校验报断');
    assert.ok(bad.mismatches.length >= 1, '锚点比对报不符');
    assert.ok(bad.mismatches.some((m) => m.code === 'head-hash-mismatch'));
  });

  await check('熔断开关：enabled=false 时 pull/sync/anchor 全停', async () => {
    const killed = new AiOpsRelay({
      dir: path.join(base, 'ai-ops-relay'),
      ops: mockOps, chain, fetchFn, now, enabled: false,
      getSessionToken: () => 'fixture-human-token',
      getBaseUrl: () => 'https://fixture.invalid',
    });
    assert.strictEqual((await killed.pullPending()).disabled, true);
    assert.strictEqual((await killed.syncReceipts()).disabled, true);
    assert.strictEqual((await killed.maybeAnchor()).disabled, true);
    assert.strictEqual(killed.status().enabled, false);
  });

  console.log(`\nai-operate-p2: ${passed} passed`);
}

main().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
