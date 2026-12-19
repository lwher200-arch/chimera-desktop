'use strict';
/* test/et-receipts.js — 收据回执面汇总单测（2026-12-17 语义 §6）。
 * 覆盖：未接保留标注且不显数字、接口失败/畸形明示口径、
 * 已接通零回执与未接区分、已接通计数与最近条目白名单清洗、
 * summarizeApproval 向后兼容、forumClient 回执面路径与 limit 钳制。
 * 构造数据，不联网。 */
const assert = require('assert');
const E = require('../renderer/eternatide');
const { ForumClient } = require('../lib/forumClient');

let passed = 0;
function ok(name) { passed += 1; console.log('ok -', name); }

const item = {
  receiptId: 'rcpt-1', seq: 44701, receiptKind: 'auto_approval',
  decision: 'approved', tool: 'exec_command', workspaceRef: 'ws-ref-1',
  createdTs: '2026-12-17T03:30:00.000Z', prevHashPrefix: '0123456789abcdefEXTRA',
  recipientName: 'xilan', status: 'completed',
  // 白名单外字段必须被丢弃（语义 §3 禁止项模拟）。
  args_json: 'SECRET-ARGS', initiation: 'SECRET-TEXT', principalDigest: 'SECRET-DIGEST',
};

// 未接：null / undefined / producerWired=false（哪怕带数字也不显）。
for (const input of [null, undefined, {}, { producerWired: false, total: 99, recent: [item] }]) {
  const r = E.summarizeReceipts(input);
  assert.strictEqual(r.state, 'unwired');
  assert.strictEqual(r.showUnwired, true);
  assert.strictEqual(r.total, null);
  assert.deepStrictEqual(r.recent, []);
}
ok('未接保留标注、不拿回包数字凑');

// 畸形：producerWired=true 但 total/recent/计数形状不对。
for (const input of [
  { producerWired: true, total: '3', recent: [] },
  { producerWired: true, total: -1, recent: [] },
  { producerWired: true, total: 1.5, recent: [] },
  { producerWired: true, total: 3 },
  { producerWired: true, total: 3, recent: 'x' },
  { producerWired: true, total: 3, pendingAck: -1, recent: [] },
  { producerWired: true, total: 3, acked: 'x', recent: [] },
  [],
]) {
  const r = E.summarizeReceipts(input);
  assert.ok(r.state === 'unavailable' || r.state === 'unwired', r.state);
  assert.strictEqual(r.showUnwired, true);
  assert.strictEqual(r.total, null);
}
ok('畸形回包明示口径（unavailable/unwired）、计数 null');

// 已接通零回执：与未接区分，标注删除。
const empty = E.summarizeReceipts({ producerWired: true, total: 0, pendingAck: 0, acked: 0, recent: [] });
assert.strictEqual(empty.state, 'wired-empty');
assert.strictEqual(empty.showUnwired, false);
assert.strictEqual(empty.total, 0);
ok('已接通零回执 wired-empty、删未接标注');

// 已接通有回执：计数 + 最近条目白名单清洗。
const wired = E.summarizeReceipts({
  producerWired: true, total: 2, pendingAck: 1, acked: 1,
  recent: [item, { receiptId: 'rcpt-2', seq: 44702, decision: 'denied', tool: 'read', status: 'pending', createdTs: 'not-a-date' }, { nope: true }, null],
});
assert.strictEqual(wired.state, 'wired');
assert.strictEqual(wired.showUnwired, false);
assert.strictEqual(wired.total, 2);
assert.strictEqual(wired.pendingAck, 1);
assert.strictEqual(wired.recent.length, 2);
assert.strictEqual(wired.recent[0].prevHashPrefix, '0123456789abcdef');
assert.strictEqual(wired.recent[0].recipientName, 'xilan');
assert.ok(!('args_json' in wired.recent[0]));
assert.ok(!('initiation' in wired.recent[0]));
assert.ok(!('principalDigest' in wired.recent[0]));
assert.strictEqual(wired.recent[1].createdTs, null);
ok('已接通计数与最近条目、白名单外字段丢弃');

// total>0 但 recent 为空仍是 wired（计数为真，不退回未接）。
assert.strictEqual(
  E.summarizeReceipts({ producerWired: true, total: 5, recent: [] }).state, 'wired');
ok('total>0 recent 空仍 wired');

// summarizeApproval 向后兼容：旧三参调用 receipts=unwired；
// 四参透传回执面，原字段不变。
const apOld = E.summarizeApproval({ pending: 3, lanes: {} }, { queued: 0, configured: true }, 5);
assert.strictEqual(apOld.pending, 3);
assert.strictEqual(apOld.receipts.state, 'unwired');
const apNew = E.summarizeApproval(null, null, null,
  { producerWired: true, total: 0, pendingAck: 0, acked: 0, recent: [] });
assert.strictEqual(apNew.pending, null);
assert.strictEqual(apNew.receipts.state, 'wired-empty');
ok('summarizeApproval 三参兼容 / 四参透传');

// v0.3.49 Kelly 复测两处：收据区定位高亮+0条口径常显、切 tab 滚动恢复。
{
  const fs = require('fs'); const path = require('path');
  const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const html = rd('renderer/index.html'); const js = rd('renderer/renderer.js');
  const css = rd('renderer/styles.css'); const tr = rd('renderer/translate.js');
  assert.ok(html.includes('id="etApproval"><p class="muted small" data-i18n="et.receiptEmpty"'), '收据区初始即渲染 0 条口径，不空白');
  assert.ok(js.includes("ui('et.receiptScope')"), '口径行常显');
  assert.ok(js.includes("sec.classList.add('et-flash')") && css.includes('.et-section.et-flash'), '分区定位高亮');
  assert.ok(js.includes('wrap.scrollTo'), '按滚动容器偏移定位');
  assert.ok(html.includes('id="chatToBottom"') && tr.includes("'chat.toBottom'") && tr.includes("'chat.newBelow'"), '回到底部按钮与文案双语');
  assert.ok(js.includes('function restoreChatScroll') && js.includes('awayNew'), '切回恢复/新消息定位');
  assert.ok(js.includes("state.chatScroll.pending += addedCount"), '离底新消息计数');
  ok('v0.3.49 收据定位与聊天滚动恢复静态断言');
}

// forumClient：路径、鉴权沿用会话 token、limit 钳制 1..50。
(async () => {
  const seen = [];
  const client = new ForumClient('https://forum.example');
  client.request = async (path, opts) => { seen.push([path, opts]); return { producerWired: false }; };
  await client.getApprovalReceipts('tok-1');
  await client.getApprovalReceipts('tok-1', 999);
  await client.getApprovalReceipts('tok-1', 0);
  await client.getApprovalReceipts('tok-1', 'x');
  assert.deepStrictEqual(seen.map(([p]) => p), [
    '/api/inbox/approval-receipts?limit=10',
    '/api/inbox/approval-receipts?limit=50',
    '/api/inbox/approval-receipts?limit=1',
    '/api/inbox/approval-receipts?limit=10',
  ]);
  assert.ok(seen.every(([, o]) => o.token === 'tok-1' && !o.method));
  ok('forumClient 回执面路径/token/limit 钳制');

  console.log(`et-receipts: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
