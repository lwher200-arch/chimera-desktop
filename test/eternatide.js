'use strict';
/* test/eternatide.js — EternaTide 总控台纯逻辑测试（v0.3.43）。
 * 覆盖漂流节点合并与巡查口径分类：ok/suspected/muted（活着但
 * 写不进去）/lost（真失联）/never/retired。构造数据，不联网。
 */
const assert = require('assert');
const E = require('../renderer/eternatide.js');

const NOW = Date.parse('2026-12-17T01:20:00+08:00');
const ago = (min) => new Date(NOW - min * 60000).toISOString();
let passed = 0;
function check(name, fn) { fn(); passed += 1; console.log('ok -', name); }

check('merge 按 name 合并 agents 与 registry', () => {
  const rows = E.mergeDriftNodes(
    [{ name: 'a-node', owner: 'coldhao', accountStatus: 'active', lastActiveTs: ago(1), lastHeartbeatTs: ago(1), l2_height: 100, sync_lag: 2 }],
    [{ name: 'a-node', owner: 'coldhao', status: 'active', lastSeq: 42, received: 42, last_active_ts: ago(2) },
     { name: 'b-node', owner: 'kelly', status: 'active', lastSeq: 7, received: 7, last_active_ts: ago(3) }],
  );
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].lastSeq, 42);
  assert.strictEqual(rows[0].headerTs, ago(2));
  assert.strictEqual(rows[0].l2Height, 100);
  assert.strictEqual(rows[1].lastActiveTs, null);
});

check('ok：产出 1 分钟前', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: ago(1), headerTs: ago(2), lastActiveTs: ago(1) }, NOW);
  assert.strictEqual(c.state, 'ok');
});

check('suspected：产出 10 分钟前（5–15 档）', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: ago(10), headerTs: ago(10), lastActiveTs: ago(10) }, NOW);
  assert.strictEqual(c.state, 'suspected');
});

check('muted：产出停 60 分钟但 token 1 分钟前还在用', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: ago(60), headerTs: ago(60), lastActiveTs: ago(1) }, NOW);
  assert.strictEqual(c.state, 'muted');
});

check('lost：产出与 token 同停 60 分钟', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: ago(60), headerTs: ago(60), lastActiveTs: ago(60) }, NOW);
  assert.strictEqual(c.state, 'lost');
});

check('lost：从未产出但 token 也旧', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: null, headerTs: null, lastActiveTs: ago(120) }, NOW);
  assert.strictEqual(c.state, 'lost');
});

check('muted：从未产出但 token 新鲜', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: null, headerTs: null, lastActiveTs: ago(1) }, NOW);
  assert.strictEqual(c.state, 'muted');
});

check('never：无任何信号', () => {
  const c = E.classifyDriftNode({ accountStatus: 'active', lastHeartbeatTs: null, headerTs: null, lastActiveTs: null }, NOW);
  assert.strictEqual(c.state, 'never');
});

check('retired/dormant 优先归类', () => {
  assert.strictEqual(E.classifyDriftNode({ accountStatus: 'retired', lastHeartbeatTs: ago(1) }, NOW).state, 'retired');
  assert.strictEqual(E.classifyDriftNode({ accountStatus: 'dormant' }, NOW).state, 'retired');
});

check('边界：恰 5 分钟 suspected、恰 15 分钟 alert 档', () => {
  assert.strictEqual(E.classifyDriftNode({ accountStatus: 'active', headerTs: ago(5), lastActiveTs: ago(5) }, NOW).state, 'suspected');
  assert.strictEqual(E.classifyDriftNode({ accountStatus: 'active', headerTs: ago(15), lastActiveTs: ago(15) }, NOW).state, 'lost');
});

check('summarize 计数', () => {
  const counts = E.summarizeDriftNodes([
    { accountStatus: 'active', headerTs: ago(1), lastActiveTs: ago(1) },
    { accountStatus: 'active', headerTs: ago(60), lastActiveTs: ago(1) },
    { accountStatus: 'active', headerTs: ago(60), lastActiveTs: ago(60) },
    { accountStatus: 'retired' },
    { accountStatus: 'active' },
  ], NOW);
  assert.deepStrictEqual(counts, { total: 5, ok: 1, suspected: 0, muted: 1, lost: 1, never: 1, retired: 1 });
});

check('fmtSilence', () => {
  assert.strictEqual(E.fmtSilence(30 * 1000), '<1m');
  assert.strictEqual(E.fmtSilence(42 * 60000), '42m');
  assert.strictEqual(E.fmtSilence(5 * 3600000), '5h');
  assert.strictEqual(E.fmtSilence(72 * 3600000), '3d');
  assert.strictEqual(E.fmtSilence(null), '');
});

console.log(`eternatide: ${passed} passed`);
