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

console.log(`annotate: ${passed} passed`);
