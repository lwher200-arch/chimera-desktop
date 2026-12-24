'use strict';
/* renderer/scrollLogic.js — 聊天贴底意图与代次守卫纯逻辑（可单测）。
 * 意图模型：atBottom 是“用户想看最新”的意图，不是几何快照。
 * 只有用户明确上滚（wheel deltaY<0 / 触摸上滑 / PageUp/Home/ArrowUp /
 * 拖滚动条上移）才退出；普通 scroll 事件（内容撑高、程序滚动）不清意图；
 * 滚回距底 NEAR_BOTTOM_PX 内恢复。浏览器挂 window.ChimeraScroll，Node require 供测试。
 */
(function (root) {
var NEAR_BOTTOM_PX = 120;

function nearBottom(geom, px) {
  if (!geom) return false;
  return geom.scrollHeight - geom.scrollTop - geom.clientHeight < (px || NEAR_BOTTOM_PX);
}

/** 用户明确上滚意图？event: {type:'wheel',deltaY}|{type:'touch',dy}|{type:'key',key}|{type:'scrollbar',fromTop,toTop} */
function isExplicitScrollUp(ev) {
  if (!ev) return false;
  if (ev.type === 'wheel') return ev.deltaY < 0;
  if (ev.type === 'touch') return ev.dy > 0; // 手指下滑 = 内容上滚看历史
  if (ev.type === 'key') return ev.key === 'PageUp' || ev.key === 'Home' || ev.key === 'ArrowUp';
  if (ev.type === 'scrollbar') return typeof ev.fromTop === 'number' && typeof ev.toTop === 'number' && ev.toTop < ev.fromTop - 2;
  return false;
}

/**
 * 意图转移：输入当前意图与事件，输出新意图。
 * ev: {kind:'explicit-up'} | {kind:'scroll', geom} | {kind:'to-bottom'} | {kind:'open'}
 * scroll 只在滚回近底时恢复意图，绝不因几何远离而清意图（撑高误清根因）。
 */
function nextIntent(atBottom, ev) {
  if (!ev) return !!atBottom;
  if (ev.kind === 'explicit-up') return false;
  if (ev.kind === 'to-bottom' || ev.kind === 'open') return true;
  if (ev.kind === 'scroll') return atBottom || nearBottom(ev.geom, ev.px);
  return !!atBottom;
}

/** append 时是否贴底：意图在底或几何近底才贴；翻历史只累计 pending。 */
function shouldStickOnAppend(atBottom, geom, placeholderOn) {
  if (placeholderOn) return false;
  return !!atBottom || nearBottom(geom);
}

/** 代次守卫：捕获 {kind,id,gen}，与当前不一致即丢弃（快速切群旧请求不覆盖）。 */
function captureGen(open, gen) {
  return open ? { kind: open.kind, id: open.id, gen: gen } : null;
}
function genMatches(cap, open, gen) {
  return !!cap && !!open && cap.kind === open.kind && cap.id === open.id && cap.gen === gen;
}

var api = {
  NEAR_BOTTOM_PX: NEAR_BOTTOM_PX,
  nearBottom: nearBottom,
  isExplicitScrollUp: isExplicitScrollUp,
  nextIntent: nextIntent,
  shouldStickOnAppend: shouldStickOnAppend,
  captureGen: captureGen,
  genMatches: genMatches,
};
if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (root) root.ChimeraScroll = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
