'use strict';
/* test/et-pending-cards.js — 待批卡只读呈现单测（审批卡第 3 步）。
 * 覆盖：未接保留标注不显卡、畸形 unavailable、已接通零卡区分、
 * 白名单清洗（自报 summary/参数原文丢弃）、倒计时临期标红阈值、
 * 过期态保留沉底、等待链分组、风险档非法值归 null。构造数据不联网。 */
const assert = require('assert');
const E = require('../renderer/eternatide');

let passed = 0;
function ok(name) { passed += 1; console.log('ok -', name); }

const NOW = Date.parse('2026-12-18T02:00:00.000Z');
const card = (over) => Object.assign({
  id: 'card-1', who: 'xilan', machine: 'lenghao', tool: 'exec_command',
  riskBand: 'medium', riskTags: ['shell'],
  createdTs: '2026-12-18T01:50:00.000Z',
  expiresTs: '2026-12-18T02:30:00.000Z',
  taskRef: 'task-a',
  summary: 'SELF-REPORTED', args: 'SECRET-ARGS',
}, over || {});

// 未接：null / producerWired=false（带卡也不显）。
for (const input of [null, undefined, {}, { producerWired: false, cards: [card()] }]) {
  const r = E.summarizePendingCards(input, NOW);
  assert.strictEqual(r.state, 'unwired');
  assert.strictEqual(r.showUnwired, true);
  assert.strictEqual(r.total, null);
  assert.deepStrictEqual(r.cards, []);
}
ok('未接保留标注、不拿回包卡凑');

// 畸形：producerWired=true 但 cards 非数组。
const bad = E.summarizePendingCards({ producerWired: true, cards: 'x' }, NOW);
assert.strictEqual(bad.state, 'unavailable');
assert.strictEqual(bad.total, null);
ok('畸形回包 unavailable、计数 null');

// 已接通零卡与未接区分。
const empty = E.summarizePendingCards({ producerWired: true, cards: [] }, NOW);
assert.strictEqual(empty.state, 'wired-empty');
assert.strictEqual(empty.showUnwired, false);
assert.strictEqual(empty.total, 0);
ok('已接通零卡 wired-empty、删未接标注');

// 白名单 + 倒计时 + 等待时长。
const wired = E.summarizePendingCards({ producerWired: true, cards: [card()] }, NOW);
assert.strictEqual(wired.state, 'wired');
assert.strictEqual(wired.total, 1);
const c0 = wired.cards[0];
assert.strictEqual(c0.who, 'xilan');
assert.strictEqual(c0.waitedMs, 10 * 60 * 1000);
assert.strictEqual(c0.remainingMs, 30 * 60 * 1000);
assert.strictEqual(c0.urgent, false);
assert.strictEqual(c0.expired, false);
assert.ok(!('summary' in c0) && !('args' in c0));
ok('白名单清洗自报摘要/参数、等待与剩余时长正确');

// 临期标红：剩 <2 分钟 urgent，恰 2 分钟不标。
const urgent = E.summarizePendingCards({ producerWired: true, cards: [
  card({ id: 'u', expiresTs: '2026-12-18T02:01:30.000Z' }),
  card({ id: 'n', expiresTs: '2026-12-18T02:02:00.000Z' }),
] }, NOW);
assert.strictEqual(urgent.urgent, 1);
assert.strictEqual(urgent.cards[0].id, 'u');
assert.strictEqual(urgent.cards[0].urgent, true);
assert.strictEqual(urgent.cards[1].urgent, false);
ok('临期 <2 分钟标红、恰 2 分钟不标、最急在前');

// 过期态：保留呈现、沉底、计数。
const exp = E.summarizePendingCards({ producerWired: true, cards: [
  card({ id: 'old', expiresTs: '2026-12-18T01:59:00.000Z' }),
  card({ id: 'live' }),
] }, NOW);
assert.strictEqual(exp.expired, 1);
assert.strictEqual(exp.cards[0].id, 'live');
assert.strictEqual(exp.cards[1].id, 'old');
assert.strictEqual(exp.cards[1].expired, true);
ok('过期卡保留沉底不消失');

// 等待链分组：同 taskRef 合并、最老等待。
const chain = E.summarizePendingCards({ producerWired: true, cards: [
  card({ id: 'a', createdTs: '2026-12-18T01:40:00.000Z' }),
  card({ id: 'b', createdTs: '2026-12-18T01:55:00.000Z' }),
  card({ id: 'c', taskRef: 'task-b' }),
] }, NOW);
assert.strictEqual(chain.chains.length, 2);
const ga = chain.chains.find((g) => g.key === 'task-a');
assert.strictEqual(ga.count, 2);
assert.strictEqual(ga.oldestWaitedMs, 20 * 60 * 1000);
ok('等待链按 taskRef 分组、最老等待正确');

// 非法风险档归 null、无 id 卡丢弃、riskTags 清洗钳制。
const misc = E.summarizePendingCards({ producerWired: true, cards: [
  card({ id: 'x', riskBand: 'critical', riskTags: ['a', 1, 'b'] }),
  card({ id: '' }),
  null,
] }, NOW);
assert.strictEqual(misc.total, 1);
assert.strictEqual(misc.cards[0].riskBand, null);
assert.deepStrictEqual(misc.cards[0].riskTags, ['a', 'b']);
ok('非法风险档 null、无 id 丢弃、tags 清洗');

console.log('et-pending-cards: ' + passed + ' passed');
