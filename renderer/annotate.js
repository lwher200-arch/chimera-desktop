'use strict';
/* renderer/annotate.js — 消息自动标注纯逻辑（桌面端）。
* v0.3.41 三档标注；v0.3.42 按 coldhao 纠正定版：自动标注为主、
* 手动只作纠正、存量打开即重算。识别口径（结构化信号优先）：
* 强 = @我 / 回复我 / 点名我处理；
* 次 = 派活 / 审批 / 告警 / 公告 / 改动汇报 / 代码 / Bug / 截止待办，
* 每条带理由标签（为什么标重点看得见）；
* 弱 = @别人，仅胶囊。
* 类型识别是启发式，误判可接受：可按类型筛选、可用星标手动纠正
* （override=1 强制重点 / -1 取消重点，本地保存）。
* 折叠：强档永不自动折叠；次档仅超长折叠正文（标注与预览常显）；
* 弱/无标注长消息默认折叠。
* 浏览器挂 window.ChimeraAnnotate；Node 里 require 供测试。
*/
(function (root) {
var mentionReCache = (typeof WeakMap !== 'undefined') ? new WeakMap() : null;
var IMPORTANT_PREFIX = '\u3010\u91cd\u70b9\u3011';

function isImportant(body) {
return String(body || '').indexOf(IMPORTANT_PREFIX) === 0;
}
function stripImportant(body) {
var s = String(body || '');
return isImportant(s)? s.slice(IMPORTANT_PREFIX.length).replace(/^\s+/, ''): s;
}

// 在 body 里找 @账号名：只认已知账号名（最长优先），@ 前不能是
// 字母数字下划线（邮箱不算），名字后不能紧跟名字字符。
function parseMentions(body, accountNames, sortedNames) {
var s = String(body || '');
// sortedNames：调用方批量渲染时预排序一次传入，免每条重复 filter+sort。
var names = sortedNames || (accountNames || []).filter(Boolean).slice()
.sort(function (a, b) { return b.length - a.length;});
var out = [];
if (!names.length || s.indexOf('@') < 0) return out;
var nameChar = /[A-Za-z0-9_.\-]/;
// 批量路径：sortedNames 同一数组复用预编译交替正则（WeakMap 缓存），
// 免每个 @ 线性扫全部账号名；正则命中被 after 规则拒时回退手动扫该位置，
// 语义与逐名扫描一致（最长优先、@ 前/名字后字符规则不变）。
if (sortedNames && typeof WeakMap !== 'undefined') {
var re = mentionReCache.get(sortedNames);
if (!re) {
var escRe = function (t) { return String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); };
re = new RegExp('@(' + names.map(escRe).join('|') + ')', 'g');
mentionReCache.set(sortedNames, re);
}
re.lastIndex = 0;
var mm;
while ((mm = re.exec(s)) !== null) {
var i2 = mm.index;
var nm = mm[1];
if (i2 > 0 && /[A-Za-z0-9_]/.test(s[i2 - 1])) { re.lastIndex = i2 + 1; continue; }
var after2 = s[i2 + 1 + nm.length];
if (after2 && nameChar.test(after2)) {
// 最长名被拒：手动试其余名字（短名可能成立），都不成立则前进一格。
var hit = null;
for (var j2 = 0; j2 < names.length; j2++) {
var cand = names[j2];
if (s.substr(i2 + 1, cand.length) !== cand) continue;
var af = s[i2 + 1 + cand.length];
if (af && nameChar.test(af)) continue;
hit = cand; break;
}
if (!hit) { re.lastIndex = i2 + 1; continue; }
nm = hit;
}
out.push({ name: nm, start: i2, end: i2 + 1 + nm.length });
re.lastIndex = i2 + 1 + nm.length;
}
return out;
}
for (var i = 0; i < s.length; i++) {
if (s[i]!== '@') continue;
if (i > 0 && /[A-Za-z0-9_]/.test(s[i - 1])) continue;
for (var j = 0; j < names.length; j++) {
var name = names[j];
if (s.substr(i + 1, name.length)!== name) continue;
var after = s[i + 1 + name.length];
if (after && nameChar.test(after)) continue;
out.push({ name: name, start: i, end: i + 1 + name.length});
i += name.length;
break;
}
}
return out;
}

// 类型识别：结构化信号优先（代码围栏、汇报格式、方括号标签），
// 其次固定词组。返回命中的类型键数组（去重、按下面顺序）。
var TYPE_RULES = [
['announce', /\[公告\]|^\s*公告[:：]|^\s*通知[:：]/m],
['report', /\[改动汇报\]|改动汇报|改动[:：][\s\S]{0,400}影响[:：]|已(上线|发版|部署|发布)[^\n]{0,40}v?\d+\.\d+/],
['dispatch', /派活|dispatch|认领|指派|请[^\n，。]{0,10}(处理|执行|修复|跟进|开干)/i],
['approval', /审批|批准|拍板|待确认|等你(定|确认|批准|拍板)|请确认|需要你决定/],
['alert', /告警|警报|⚠|ALERT|坏集|巡查异常|服务(停了|挂了|不通|异常)/],
['bug', /\bbug\b|故障|报错|崩溃|复现步骤|回归失败/i],
['deadline', /截止|到期|期限|\d{1,2}月\d{1,2}日[^\n]{0,8}前|(明天|今晚|本周)[^\n]{0,10}(之前|截止)/],
];
var TYPE_LABELS = {
announce: '公告', report: '改动汇报', dispatch: '派活',
approval: '审批', alert: '告警', bug: 'Bug', code: '代码',
deadline: '截止待办',
};

function detectTypes(body) {
var s = stripImportant(body);
var types = [];
TYPE_RULES.forEach(function (rule) {
if (rule[1].test(s)) types.push(rule[0]);
});
// 代码：围栏，或多行代码形态（关键字行 / 箭头 / 行尾分号）。
var code = s.indexOf('```') >= 0;
if (!code) {
var lines = s.split('\n');
var codeLines = 0;
for (var i = 0; i < lines.length; i++) {
if (/^\s*(function|const|let|var|import|export|def|class|return|if\s*\(|for\s*\(|while\s*\()/.test(lines[i])
|| /=>/.test(lines[i]) || /;\s*$/.test(lines[i])) codeLines++;
}
code = codeLines >= 3;
}
if (code) types.push('code');
return types;
}

// 点名我处理：正文出现我的名字（非 @ 形式也算）且近处有行动动词。
function namedMeToAct(body, me) {
if (!me) return false;
var s = stripImportant(body);
var verbs = '(处理|执行|回复|确认|跟进|开干|看看|看一下|动手|推进)';
var esc = me.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
return new RegExp(esc + '[^\\n，。]{0,12}' + verbs).test(s)
|| new RegExp(verbs + '[^\\n，。]{0,12}' + esc).test(s);
}

// 全量分析：{tier, reasons:[标签], types:[类型键], manual}
// opts: {me, accountNames, mine, quoteAuthor, override}
function analyze(body, opts) {
opts = opts || {};
var me = opts.me || null;
var manual = isImportant(body);
var mentions = parseMentions(stripImportant(body), opts.accountNames || [], opts.sortedAccountNames);
var mentionsMe =!!me && mentions.some(function (m) { return m.name === me;});
var mentionsOther = mentions.some(function (m) { return m.name!== me;});
var replyToMe =!!me &&!!opts.quoteAuthor && opts.quoteAuthor === me &&!opts.mine;
var named =!opts.mine && namedMeToAct(body, me);
var types = detectTypes(body);
var reasons = [];
var tier = null;
if (!opts.mine && mentionsMe) { tier = 'strong'; reasons.push('@我');}
if (replyToMe) { tier = 'strong'; reasons.push('回复我');}
if (named && tier!== 'strong') { tier = 'strong'; reasons.push('点名处理');}
types.forEach(function (t) { reasons.push(TYPE_LABELS[t]);});
if (manual) reasons.push('手动重点');
if (!tier && (types.length || manual)) tier = 'mid';
if (!tier && mentionsOther) tier = 'weak';
// 手动纠正优先于自动：1 强制重点，-1 取消重点（类型保留供筛选）。
if (opts.override === 1 && tier!== 'strong') {
tier = 'mid';
if (reasons.indexOf('手动标重点') < 0) reasons.push('手动标重点');
} else if (opts.override === -1) {
tier = mentionsOther? 'weak': null;
reasons = [];
}
return { tier: tier, reasons: reasons, types: types, manual: manual};
}

// 兼容 v0.3.41 调用方与测试。
function classify(body, opts) {
return analyze(body, opts).tier;
}

// 折叠判定：强档永不；次档超长才折正文；弱/无标注长消息默认折。
function foldInfo(body, analysis) {
var s = stripImportant(body);
var lines = s.split('\n').length;
var chars = s.length;
var tier = analysis && analysis.tier;
if (tier === 'strong') return { fold: false, lines: lines, chars: chars};
if (tier === 'mid') {
return { fold: chars > 1200 || lines > 20, lines: lines, chars: chars};
}
return { fold: chars > 700 || lines > 12, lines: lines, chars: chars};
}

// 筛选匹配：filter = all | important | mention | 类型键。
function filterMatch(analysis, filter) {
if (!filter || filter === 'all') return true;
if (!analysis) return false;
if (filter === 'important') return analysis.tier === 'strong' || analysis.tier === 'mid';
if (filter === 'mention') {
return analysis.reasons.some(function (r) {
return r === '@我' || r === '回复我' || r === '点名处理';
});
}
return analysis.types.indexOf(filter) >= 0;
}

// 连续同作者可合并段：isMergeable(m) 为真且连续 >= minRun 条时成组。
// 返回 [{msgs:[...], merged:boolean}]，顺序不变。
function mergeRuns(msgs, isMergeable, minRun) {
var out = [];
var i = 0;
var list = msgs || [];
while (i < list.length) {
if (isMergeable(list[i])) {
var j = i + 1;
while (j < list.length && isMergeable(list[j])
&& (list[j].author || list[j].from) === (list[i].author || list[i].from)) j++;
if (j - i >= (minRun || 3)) {
out.push({ msgs: list.slice(i, j), merged: true});
i = j;
continue;
}
}
out.push({ msgs: [list[i]], merged: false});
i++;
}
return out;
}

// 正文 HTML：先转义再把 @名字 包成可点胶囊（data-profile 开资料卡）。
function bodyHtml(body, opts, esc) {
var s = stripImportant(body);
var mentions = parseMentions(s, (opts && opts.accountNames) || [], opts && opts.sortedAccountNames);
if (!mentions.length) return esc(s);
var me = opts && opts.me;
var html = '';
var pos = 0;
mentions.forEach(function (m) {
html += esc(s.slice(pos, m.start));
var cls = (me && m.name === me)? 'mention-chip mention-me': 'mention-chip mention-other';
html += '<button type="button" class="' + cls + '" data-profile="' + esc(m.name) + '">@' + esc(m.name) + '</button>';
pos = m.end;
});
html += esc(s.slice(pos));
return html;
}

var api = {
IMPORTANT_PREFIX: IMPORTANT_PREFIX,
TYPE_LABELS: TYPE_LABELS,
isImportant: isImportant,
stripImportant: stripImportant,
parseMentions: parseMentions,
detectTypes: detectTypes,
analyze: analyze,
classify: classify,
foldInfo: foldInfo,
filterMatch: filterMatch,
mergeRuns: mergeRuns,
bodyHtml: bodyHtml,
};
if (typeof module!== 'undefined' && module.exports) module.exports = api;
if (typeof root!== 'undefined') root.ChimeraAnnotate = api;
})(typeof window!== 'undefined'? window: (typeof globalThis!== 'undefined'? globalThis: this));
