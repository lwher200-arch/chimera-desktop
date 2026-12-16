'use strict';
/* renderer/annotate.js — 消息标注纯逻辑（桌面端，2026-12-17 coldhao 三项）。
 * 服务端消息不存结构化 mention id（messages.json 只有 body），@ 按注册
 * 账号名解析，与服务端 mentions 解析同口径。本文件只做结构化信号：
 * @我 / 回复我（最强）、发送者手动标重点（次强）、@别人（弱）；
 * 不靠关键词高亮、不放大正文字号。
 * 手动标重点约定：正文以重点前缀开头（桌面发送时加），渲染时剥掉
 * 前缀并打次强标注；其他客户端看到的是原文前缀，不丢信息。
 * 浏览器挂 window.ChimeraAnnotate；Node 里 require 供测试。
 */
(function (root) {
  var IMPORTANT_PREFIX = '【重点】';

  function isImportant(body) {
    return String(body || '').indexOf(IMPORTANT_PREFIX) === 0;
  }
  function stripImportant(body) {
    var s = String(body || '');
    return isImportant(s) ? s.slice(IMPORTANT_PREFIX.length).replace(/^\s+/, '') : s;
  }

  // 在 body 里找 @账号名：只认已知账号名（最长优先，避免 a 抢 a.b 的前缀），
  // @ 前不能是字母数字下划线（邮箱之类不算），名字后不能紧跟名字字符
  // （@xilan2 不是 @xilan）。返回 [{name, start, end}]，end 为名字末尾下标。
  function parseMentions(body, accountNames) {
    var s = String(body || '');
    var names = (accountNames || []).filter(Boolean).slice()
      .sort(function (a, b) { return b.length - a.length; });
    var out = [];
    if (!names.length) return out;
    var nameChar = /[A-Za-z0-9_.\-]/;
    for (var i = 0; i < s.length; i++) {
      if (s[i] !== '@') continue;
      if (i > 0 && /[A-Za-z0-9_]/.test(s[i - 1])) continue;
      for (var j = 0; j < names.length; j++) {
        var name = names[j];
        if (s.substr(i + 1, name.length) !== name) continue;
        var after = s[i + 1 + name.length];
        if (after && nameChar.test(after)) continue;
        out.push({ name: name, start: i, end: i + 1 + name.length });
        i += name.length;
        break;
      }
    }
    return out;
  }

  // 三档：'strong'（@我或引用回复我）/ 'mid'（手动标重点）/
  // 'weak'（@别人）/ null。自己 @自己不算 strong。
  // quoteAuthor 为引用行作者（parseQuote 结果）。
  function classify(body, opts) {
    opts = opts || {};
    var me = opts.me || null;
    var mentions = parseMentions(stripImportant(body), opts.accountNames || []);
    var mentionsMe = !!me && mentions.some(function (m) { return m.name === me; });
    var mentionsOther = mentions.some(function (m) { return m.name !== me; });
    var replyToMe = !!me && !!opts.quoteAuthor && opts.quoteAuthor === me && !opts.mine;
    if ((mentionsMe && !opts.mine) || replyToMe) return 'strong';
    if (isImportant(body)) return 'mid';
    if (mentionsOther) return 'weak';
    return null;
  }

  // 正文 HTML：先转义再把 @名字 包成可点胶囊（data-profile 开资料卡）。
  // esc 由调用方传入（renderer 的 esc），保证转义口径一致。
  function bodyHtml(body, opts, esc) {
    var s = stripImportant(body);
    var mentions = parseMentions(s, (opts && opts.accountNames) || []);
    if (!mentions.length) return esc(s);
    var me = opts && opts.me;
    var html = '';
    var pos = 0;
    mentions.forEach(function (m) {
      html += esc(s.slice(pos, m.start));
      var cls = (me && m.name === me) ? 'mention-chip mention-me' : 'mention-chip mention-other';
      html += '<button type="button" class="' + cls + '" data-profile="' + esc(m.name) + '">@' + esc(m.name) + '</button>';
      pos = m.end;
    });
    html += esc(s.slice(pos));
    return html;
  }

  var api = {
    IMPORTANT_PREFIX: IMPORTANT_PREFIX,
    isImportant: isImportant,
    stripImportant: stripImportant,
    parseMentions: parseMentions,
    classify: classify,
    bodyHtml: bodyHtml,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.ChimeraAnnotate = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
