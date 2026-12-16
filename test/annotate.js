'use strict';
/* test/annotate.js — 消息标注三档纯逻辑回归（2026-12-17）。
* 不登录、不发消息、不写线上状态；只测 renderer/annotate.js。 */
const assert = require('assert');
const A = require('../renderer/annotate');

let passed = 0;
function t(name, fn) { fn(); passed++; console.log('ok -', name);}
const esc = (s) => String(s?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'}[c]));
const names = ['coldhao', 'xilan', 'sentinel', 'a', 'a.b', 'kelly'];
const ctx = { me: 'coldhao', accountNames: names};

t('parseMentions 基本命中与位置', () => {
const m = A.parseMentions('hi @xilan 看一下', names);
assert.strictEqual(m.length, 1);
assert.strictEqual(m[0].name, 'xilan');
assert.strictEqual(m[0].start, 3);
});
t('最长名优先 a.b 不被 a 抢', () => {
const m = A.parseMentions('@a.b 在吗', names);
assert.strictEqual(m[0].name, 'a.b');
});
t('@xilan2 不是 @xilan', () => {
assert.strictEqual(A.parseMentions('@xilan2 在吗', names).length, 0);
});
t('邮箱不算 mention', () => {
assert.strictEqual(A.parseMentions('mail me a@xilan.com', names).length, 0);
});
t('未知账号不标', () => {
assert.strictEqual(A.parseMentions('@nobody hi', names).length, 0);
});
t('classify @我 = strong', () => {
assert.strictEqual(A.classify('@coldhao 看一下', ctx), 'strong');
});
t('classify 引用回复我 = strong', () => {
assert.strictEqual(A.classify('好的', {...ctx, quoteAuthor: 'coldhao'}), 'strong');
});
t('classify 自己 @自己不 strong', () => {
assert.strictEqual(A.classify('@coldhao 备忘', {...ctx, mine: true}), null);
});
t('classify 手动标重点 = mid 且剥前缀', () => {
assert.strictEqual(A.classify('\u3010\u91cd\u70b9\u3011明天发版', ctx), 'mid');
assert.strictEqual(A.stripImportant('\u3010\u91cd\u70b9\u3011 明天发版'), '明天发版');
});
t('classify @别人 = weak', () => {
assert.strictEqual(A.classify('@sentinel 你看看', ctx), 'weak');
});
t('classify 无信号 = null，不靠关键词', () => {
assert.strictEqual(A.classify('这件事很重要，紧急处理', ctx), null);
});
t('strong 优先于 mid', () => {
assert.strictEqual(A.classify('\u3010\u91cd\u70b9\u3011@coldhao 看', ctx), 'strong');
});
t('bodyHtml @我强胶囊可点、@别人弱胶囊', () => {
const html = A.bodyHtml('@coldhao 和 @xilan 都看', ctx, esc);
assert.ok(html.includes('class="mention-chip mention-me" data-profile="coldhao"'));
assert.ok(html.includes('class="mention-chip mention-other" data-profile="xilan"'));
});
t('bodyHtml 转义正文不注入', () => {
const html = A.bodyHtml('<script>@xilan</script>', ctx, esc);
assert.ok(!html.includes('<script>'));
assert.ok(html.includes('&lt;script&gt;'));
});
t('bodyHtml 剥重点前缀', () => {
assert.strictEqual(A.bodyHtml('\u3010\u91cd\u70b9\u3011开会', ctx, esc), '开会');
});


// ---- v0.3.42 自动标注 / 类型 / 筛选 / 折叠 / 合并 ----
t('analyze 改动汇报 = mid + 理由标签', () => {
  const a = A.analyze('[改动汇报] 改动：x 影响：y 未验项：z', ctx);
  assert.strictEqual(a.tier, 'mid');
  assert.ok(a.types.includes('report'));
  assert.ok(a.reasons.includes('改动汇报'));
});
t('analyze 公告/告警/派活/审批/截止 = mid', () => {
  assert.strictEqual(A.analyze('公告：明天维护', ctx).tier, 'mid');
  assert.strictEqual(A.analyze('巡查告警：坏集 3 个', ctx).tier, 'mid');
  assert.strictEqual(A.analyze('派活：认领 inbox', ctx).tier, 'mid');
  assert.strictEqual(A.analyze('等你拍板', ctx).tier, 'mid');
  assert.strictEqual(A.analyze('截止到12月20日前提交', ctx).tier, 'mid');
});
t('analyze 代码围栏与 Bug = mid + 类型', () => {
  const c = A.analyze('```js\nconst a = 1;\n```', ctx);
  assert.ok(c.types.includes('code'));
  assert.strictEqual(c.tier, 'mid');
  assert.ok(A.analyze('这个 bug 能复现', ctx).types.includes('bug'));
});
t('analyze 点名我处理 = strong 带理由', () => {
  const a = A.analyze('coldhao 请确认这件事', ctx);
  assert.strictEqual(a.tier, 'strong');
  assert.ok(a.reasons.includes('点名处理'));
});
t('analyze 存量普通消息不标', () => {
  assert.strictEqual(A.analyze('今天天气不错', ctx).tier, null);
});
t('override 纠正：强制重点 / 取消重点保留类型', () => {
  assert.strictEqual(A.analyze('普通消息', { ...ctx, override: 1 }).tier, 'mid');
  const off = A.analyze('[改动汇报] x', { ...ctx, override: -1 });
  assert.strictEqual(off.tier, null);
  assert.ok(off.types.includes('report'));
});
t('filterMatch 重点/@我/类型', () => {
  const strong = A.analyze('@coldhao 看', ctx);
  const report = A.analyze('[改动汇报] x', ctx);
  const plain = A.analyze('闲聊', ctx);
  assert.ok(A.filterMatch(strong, 'important'));
  assert.ok(A.filterMatch(strong, 'mention'));
  assert.ok(A.filterMatch(report, 'important'));
  assert.ok(A.filterMatch(report, 'report'));
  assert.ok(!A.filterMatch(report, 'mention'));
  assert.ok(!A.filterMatch(plain, 'important'));
  assert.ok(A.filterMatch(plain, 'all'));
});
t('foldInfo 强档永不折 / 长消息折 / 次档超长折', () => {
  assert.strictEqual(A.foldInfo('x'.repeat(3000), { tier: 'strong' }).fold, false);
  assert.strictEqual(A.foldInfo('x'.repeat(800), { tier: null }).fold, true);
  assert.strictEqual(A.foldInfo('短', { tier: null }).fold, false);
  assert.strictEqual(A.foldInfo('x'.repeat(800), { tier: 'mid' }).fold, false);
  assert.strictEqual(A.foldInfo('x'.repeat(1300), { tier: 'mid' }).fold, true);
});
t('mergeRuns monitor 连续合并、重点不进组', () => {
  const msgs = [
    { author: 'monitor', body: 'a' }, { author: 'monitor', body: 'b' },
    { author: 'monitor', body: 'c' }, { author: 'xilan', body: 'd' },
    { author: 'monitor', body: 'e' },
  ];
  const groups = A.mergeRuns(msgs, (m) => m.author === 'monitor', 3);
  assert.strictEqual(groups.length, 3);
  assert.strictEqual(groups[0].merged, true);
  assert.strictEqual(groups[0].msgs.length, 3);
  assert.strictEqual(groups[2].merged, false);
});

console.log(`annotate: ${passed} passed`);
