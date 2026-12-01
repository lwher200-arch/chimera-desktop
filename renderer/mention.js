'use strict';
/* renderer/mention.js — @ 选择器纯逻辑（桌面端，v0.3.19）。
 * 与网页版 public/index.html 的 mention 逻辑同口径：
 * 候选按名字子串过滤（不区分大小写）、最多 8 个；
 * 输入框里 @xxx 触发；选人后把光标前的 @xxx 换成 @name + 空格。
 * 本文件是浏览器脚本（index.html 在 renderer.js 之前引入），同时以
 * module.exports 导出纯逻辑供 Node 测试 require（见 test/smoke.js）。
 * 浏览器里挂 window.ChimeraMention；Node 里 require('./mention')。
 */
(function (root) {
  var MAX_ITEMS = 8;
  // v0.3.20 (8)：放宽——账号名里可能有点号（a.b）、扩展汉字（Ext A
  // \u3400-\u4dbf、兼容汉字 \uf900-\ufaff）与 \u9fa6-\u9fff 段；
  // 仍只认“光标前紧贴的 @xxx”，空格/标点即断开。
  var MENTION_RE = /@([A-Za-z0-9_\-\.\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]*)$/;

  // 候选：按名字子串过滤（不区分大小写），空 query 返回前 8 个，最多 8 个。
  function mentionCandidates(accounts, query) {
    var q = String(query || '').toLowerCase();
    return (accounts || []).filter(function (a) {
      return a && a.name && (!q || a.name.toLowerCase().indexOf(q) !== -1);
    }).slice(0, MAX_ITEMS);
  }

  // 光标前的 @query：有 @ 返回 query（刚打 @ 时为空串），没有 @ 返回 null。
  function extractMentionQuery(value, cursorPos) {
    var before = String(value || '').slice(0, cursorPos || 0);
    var m = MENTION_RE.exec(before);
    return m ? m[1] : null;
  }

  // 把光标前的 @xxx 换成 @name + 空格，返回新值与新光标位置。
  function applyMention(value, cursorPos, name) {
    var v = String(value || '');
    var pos = cursorPos || 0;
    var before = v.slice(0, pos);
    var m = MENTION_RE.exec(before);
    var start = m ? pos - m[0].length : pos;
    var at = '@' + name + ' ';
    return { value: v.slice(0, start) + at + v.slice(pos), cursor: start + at.length };
  }

  var api = {
    MAX_ITEMS: MAX_ITEMS,
    mentionCandidates: mentionCandidates,
    extractMentionQuery: extractMentionQuery,
    applyMention: applyMention,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof root !== 'undefined') root.ChimeraMention = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
