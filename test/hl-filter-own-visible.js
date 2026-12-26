'use strict';
/* test/hl-filter-own-visible.js — 「只看重点」过滤下自己消息始终显示
 * （2026-12-26 Kelly 报：开只看重点看不见自己发的消息，误判被系统吞）。
 * 抽真实 renderer.js 的 applyChatFilter + 假 DOM 断言；不登录、不联网。
 * 单独跑：node test/hl-filter-own-visible.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const rendererSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function extractFn(name) {
  const m = rendererSrc.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
  assert.ok(m, `renderer.js 应包含 ${name}`);
  return m[0];
}

function makeEl(classes, dataset) {
  const set = new Set(classes);
  return {
    dataset: dataset || {},
    classList: {
      contains: (c) => set.has(c),
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle: (c, force) => { if (force) set.add(c); else set.delete(c); },
    },
    _set: set,
  };
}

function runFilter(filter, els) {
  const box = {
    querySelectorAll: (sel) => (sel.includes('msg-filtered')
      ? els.filter((e) => e._set.has('msg-filtered'))
      : els),
  };
  const state = { hlFilter: filter };
  const $ = () => box;
  const documentStub = { querySelectorAll: () => [] };
  const applyChatFilter = new Function('$', 'state', 'document',
    `${extractFn('applyChatFilter')}; return applyChatFilter;`)($, state, documentStub);
  applyChatFilter();
  return els.map((e) => !e._set.has('msg-filtered'));
}

// 只看重点：自己（非重点）可见、他人非重点藏、他人重点可见
{
  const els = [
    makeEl(['msg', 'mine'], {}),
    makeEl(['msg'], {}),
    makeEl(['msg'], { hl: 'strong' }),
    makeEl(['msg'], { hl: 'mid' }),
    makeEl(['msg', 'mine'], { hl: 'weak' }),
  ];
  const vis = runFilter('important', els);
  ok(vis[0] === true, '只看重点：自己发的非重点消息可见');
  ok(vis[1] === false, '只看重点：他人非重点消息仍藏');
  ok(vis[2] === true, '只看重点：他人强档重点可见');
  ok(vis[3] === true, '只看重点：他人次档重点可见');
  ok(vis[4] === true, '只看重点：自己发的弱档消息可见');
}

// 其他筛选下自己也始终显示（防同类误判）
{
  const els = [makeEl(['msg', 'mine'], {}), makeEl(['msg'], {})];
  const vis = runFilter('mention', els);
  ok(vis[0] === true, '@我筛选：自己消息可见');
  ok(vis[1] === false, '@我筛选：他人非 @我仍藏');
}

// 全部：都可见且清残留隐藏
{
  const els = [makeEl(['msg', 'mine', 'msg-filtered'], {}), makeEl(['msg', 'msg-filtered'], {})];
  const vis = runFilter('all', els);
  ok(vis[0] === true && vis[1] === true, '全部：自己与他人都可见、残留隐藏清除');
}

console.log(JSON.stringify({ ok: true, passed }));
