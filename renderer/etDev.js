'use strict';
/* renderer/etDev.js — EternaTide 纯逻辑（2026-12-25 完善）。
 * 编辑器高亮、快速打开模糊匹配、文件内查找、任务输出定位解析、
 * 命令面板过滤、快捷键表、错误人话映射。无 DOM 依赖：
 * 浏览器挂 window.ChimeraEtDev，Node 里 require 供测试。
 * 高亮只做转义后着色，输入永远按文本处理，不执行不注入。 */
(function (root) {

function escHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

var LANG_BY_EXT = {
  js: 'js', mjs: 'js', cjs: 'js', ts: 'js', tsx: 'js', jsx: 'js',
  json: 'json', jsonc: 'json',
  py: 'py', rb: 'py', sh: 'sh', bash: 'sh', zsh: 'sh',
  html: 'html', htm: 'html', xml: 'html', svg: 'html',
  css: 'css', scss: 'css', less: 'css',
  md: 'md', markdown: 'md',
  yml: 'yaml', yaml: 'yaml', toml: 'yaml', ini: 'yaml',
  c: 'c', h: 'c', cpp: 'c', cc: 'c', rs: 'c', go: 'c', java: 'c',
};
function langOf(rel) {
  var name = String(rel || '').split('/').pop() || '';
  if (name === 'Makefile' || name === 'Dockerfile') return 'sh';
  var dot = name.lastIndexOf('.');
  if (dot < 0) return 'text';
  return LANG_BY_EXT[name.slice(dot + 1).toLowerCase()] || 'text';
}

// 轻量高亮：注释/字符串/数字/关键字四类，逐段转义。
// 不是完整词法分析，长文件界面侧限长调用。
var KEYWORDS = {
  js: 'const let var function return if else for while class extends new await async import from export default try catch throw typeof instanceof of in switch case break continue this null true false undefined',
  py: 'def return if elif else for while class import from as with try except finally raise lambda None True False and or not in is pass yield async await global',
  sh: 'if then else elif fi for while do done case esac function return echo export local set cd exit',
  c: 'int void char long short unsigned struct enum union typedef static const return if else for while switch case break continue sizeof fn let mut pub impl use mod func package var type interface go defer select',
  css: '',
  json: 'true false null',
  yaml: 'true false null',
  html: '',
  md: '',
  text: '',
};
function highlight(code, lang) {
  var src = String(code == null ? '' : code);
  var kw = {};
  (KEYWORDS[lang] || '').split(' ').forEach(function (w) { if (w) kw[w] = 1; });
  var commentRe = (lang === 'py' || lang === 'sh' || lang === 'yaml')
    ? /#[^\n]*/ : (lang === 'html' ? /<!--[\s\S]*?-->/ : /\/\/[^\n]*|\/\*[\s\S]*?\*\//);
  var tokenRe = new RegExp(
    '(' + commentRe.source + ')'
    + '|("(?:\\\\.|[^"\\\\\n])*"|\'(?:\\\\.|[^\'\\\\\n])*\'|`(?:\\\\.|[^`\\\\])*`)'
    + '|(\\b\\d[\\w.]*\\b)'
    + '|([A-Za-z_$][\\w$]*)',
    'g');
  var out = '';
  var last = 0;
  var m;
  while ((m = tokenRe.exec(src)) !== null) {
    out += escHtml(src.slice(last, m.index));
    if (m[1]) out += '<span class="tok-com">' + escHtml(m[1]) + '</span>';
    else if (m[2]) out += '<span class="tok-str">' + escHtml(m[2]) + '</span>';
    else if (m[3]) out += '<span class="tok-num">' + escHtml(m[3]) + '</span>';
    else if (m[4] && kw[m[4]]) out += '<span class="tok-kw">' + escHtml(m[4]) + '</span>';
    else out += escHtml(m[0]);
    last = m.index + m[0].length;
    if (m[0].length === 0) tokenRe.lastIndex += 1;
  }
  out += escHtml(src.slice(last));
  return out;
}

// 快速打开模糊匹配：子序列匹配打分，连续/词首/文件名命中加权。
function fuzzyScore(query, target) {
  var q = String(query || '').toLowerCase();
  var t = String(target || '');
  if (!q) return 0;
  var tl = t.toLowerCase();
  var base = tl.split('/').pop();
  var score = 0;
  var ti = 0;
  var prevHit = -2;
  for (var qi = 0; qi < q.length; qi++) {
    var idx = tl.indexOf(q[qi], ti);
    if (idx < 0) return -1;
    score += 1;
    if (idx === prevHit + 1) score += 3;
    if (idx === 0 || '/._-'.indexOf(tl[idx - 1]) >= 0) score += 2;
    prevHit = idx;
    ti = idx + 1;
  }
  if (base.indexOf(q) >= 0) score += 10;
  if (tl.indexOf(q) >= 0) score += 5;
  score -= Math.min(10, Math.floor(t.length / 24));
  return score;
}
function fuzzyFilter(query, files, limit) {
  var cap = limit || 50;
  var scored = [];
  (files || []).forEach(function (f) {
    var s = fuzzyScore(query, f);
    if (s >= 0) scored.push({ file: f, score: s });
  });
  scored.sort(function (a, b) {
    return b.score - a.score || (a.file < b.file ? -1 : 1);
  });
  return scored.slice(0, cap).map(function (x) { return x.file; });
}

// 文件内查找：全部命中位置（index/line/col），大小写可选。
function findAll(text, query, caseSensitive) {
  var src = String(text == null ? '' : text);
  var q = String(query || '');
  if (!q) return [];
  var hay = caseSensitive ? src : src.toLowerCase();
  var needle = caseSensitive ? q : q.toLowerCase();
  var out = [];
  var idx = hay.indexOf(needle);
  while (idx >= 0 && out.length < 1000) {
    var before = src.slice(0, idx);
    var line = before.split('\n').length;
    var col = idx - before.lastIndexOf('\n');
    out.push({ index: idx, line: line, col: col });
    idx = hay.indexOf(needle, idx + Math.max(1, needle.length));
  }
  return out;
}

// 任务/终端输出定位：path:line(:col) 与 path(line,col) 两式。
// 只认像文件路径的片段（带扩展名或斜杠），行号正整数。
function parseLocations(output) {
  var text = String(output == null ? '' : output);
  var out = [];
  var seen = {};
  var re = /([\w@./\\-]+\.[A-Za-z]{1,10})[:\(](\d+)(?:[:,](\d+))?\)?/g;
  var m;
  while ((m = re.exec(text)) !== null && out.length < 200) {
    var file = m[1].replace(/\\/g, '/').replace(/^\.\//, '');
    if (/^(https?|node|internal)/.test(file)) continue;
    if (file.indexOf('//') === 0) continue;
    var line = Number(m[2]);
    if (!line || line > 1000000) continue;
    var key = file + ':' + line;
    if (seen[key]) continue;
    seen[key] = 1;
    out.push({ file: file, line: line, col: m[3] ? Number(m[3]) : null, raw: m[0] });
  }
  return out;
}

// 输出搜索：命中行号列表（1 起），大小写不敏感。
function searchLines(text, query) {
  var q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  var out = [];
  String(text == null ? '' : text).split('\n').forEach(function (line, i) {
    if (line.toLowerCase().indexOf(q) >= 0) out.push(i + 1);
  });
  return out;
}

// 命令面板：条目 {id, title, hint, keywords}，按标题/关键词过滤。
function filterCommands(query, commands, limit) {
  var q = String(query || '').trim().toLowerCase();
  var list = commands || [];
  if (!q) return list.slice(0, limit || 30);
  return list.filter(function (c) {
    var hay = (c.title + ' ' + (c.keywords || '') + ' ' + c.id).toLowerCase();
    return q.split(/\s+/).every(function (part) { return hay.indexOf(part) >= 0; });
  }).slice(0, limit || 30);
}

// 快捷键表（界面与文档同源）：keys + i18n key。
var SHORTCUTS = [
  { keys: 'Ctrl/Cmd+K', labelKey: 'dev.scPalette' },
  { keys: 'Ctrl/Cmd+P', labelKey: 'dev.scQuickOpen' },
  { keys: 'Ctrl/Cmd+S', labelKey: 'dev.scSave' },
  { keys: 'Ctrl/Cmd+F', labelKey: 'dev.scFind' },
  { keys: 'Ctrl+`', labelKey: 'dev.scTerminal' },
  { keys: 'Alt+1..7', labelKey: 'dev.scTabs' },
  { keys: '↑ / ↓', labelKey: 'dev.scHistory' },
  { keys: 'Esc', labelKey: 'dev.scEsc' },
  { keys: '?', labelKey: 'dev.scHelp' },
];

// 错误人话：把主进程/系统错误映射到 i18n key，未知回通用 key，
// 原文由界面附在后面（不吞细节、不编理由）。
function humanErrorKey(err) {
  var msg = String((err && err.message) || err || '');
  if (/DEV_SECRET|密钥文件/.test(msg)) return 'dev.errSecret';
  if (/DEV_FENCE|工作区之外/.test(msg)) return 'dev.errFence';
  if (/DEV_NO_ROOT|未绑定本地工作区|请选择本机项目/.test(msg)) return 'dev.errNoRoot';
  if (/DEV_BAD_REGEX|正则不合法/.test(msg)) return 'dev.errRegex';
  if (/not a git repository|不是 git|无法读取 Git/.test(msg)) return 'dev.errNoGit';
  if (/ENOENT|no such file|不存在/.test(msg)) return 'dev.errNotFound';
  if (/EACCES|EPERM|permission denied/i.test(msg)) return 'dev.errPerm';
  if (/文件过大/.test(msg)) return 'dev.errTooBig';
  if (/二进制/.test(msg)) return 'dev.errBinary';
  if (/已被修改|已变化|重新打开/.test(msg)) return 'dev.errChanged';
  if (/fetch failed|ECONNREFUSED|ETIMEDOUT|network/i.test(msg)) return 'dev.errNetwork';
  return 'dev.errGeneric';
}

// 自定义任务校验：名字一行、命令一行非空，长度有界。
function validateCustomTask(name, command) {
  var n = String(name || '').trim();
  var c = String(command || '').trim();
  if (!n || n.length > 60 || /[\r\n]/.test(n)) return { ok: false, reason: 'name' };
  if (!c || c.length > 500 || /[\r\n]/.test(c)) return { ok: false, reason: 'command' };
  return { ok: true, name: n, command: c };
}

var api = {
  escHtml: escHtml,
  langOf: langOf,
  highlight: highlight,
  fuzzyScore: fuzzyScore,
  fuzzyFilter: fuzzyFilter,
  findAll: findAll,
  parseLocations: parseLocations,
  searchLines: searchLines,
  filterCommands: filterCommands,
  SHORTCUTS: SHORTCUTS,
  humanErrorKey: humanErrorKey,
  validateCustomTask: validateCustomTask,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.ChimeraEtDev = api;
})(typeof window !== 'undefined' ? window : null);
