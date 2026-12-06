'use strict';
/**
 * test/bug-log.js — bug 日志回归（v0.3.29）。只读本地 + 临时目录，不登录、
 * 不发消息、不写任何线上状态。跑法：node test/bug-log.js。
 * 覆盖：格式定死、脱敏（token/密码/全文 key）、summary 截断与脱敏、
 * 轮转（大小/行数上限）、30 天旧行清理、上报游标、main handler 接线
 * （假 process）、forumClient.reportClientBugs（mock fetch）、
 * 以及 main/preload/renderer 三处接线的源码断言（与 smoke.js 同款做法）。
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { BugLog, installBugHandlers, sanitizeEntry } = require('../lib/bugLog');
const { ForumClient } = require('../lib/forumClient');

let passed = 0;
function ok(name) { passed += 1; console.log(`  ok - ${name}`); }
function tmpDir(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `chimera-buglog-${tag}-`)); }
function readLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function main() {
  console.log('bug 日志回归（v0.3.29）：');

  // ---- 1. 格式定死 ----
  {
    const dir = tmpDir('format');
    const log = new BugLog({ file: path.join(dir, 'bug.log') });
    const e = log.write('node', 'error', '409 停传', { seq: 17864, blockedReason: 'conflict-409' });
    assert.ok(e, 'write 应返回 entry');
    assert.match(e.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'ts 应为 ISO8601 UTC');
    assert.deepStrictEqual(Object.keys(e).sort(), ['context', 'level', 'module', 'summary', 'ts'], '字段定死五项');
    assert.strictEqual(e.module, 'node');
    assert.strictEqual(e.level, 'error');
    assert.strictEqual(e.summary, '409 停传');
    assert.deepStrictEqual(e.context, { seq: 17864, blockedReason: 'conflict-409' });
    assert.strictEqual(readLines(log.file).length, 1);
    ok('格式：{ts, module, level, summary, context} 五字段，ts 为 ISO UTC');
  }

  // ---- 2. 脱敏：token/密码/全文 key 一律丢弃；summary 里明文值打码；超长截断 ----
  {
    const dir = tmpDir('sanitize');
    const log = new BugLog({ file: path.join(dir, 'bug.log') });
    const e = log.write('main', 'error', 'login failed token=abc123SECRETXYZ password: hunter2', {
      forumToken: 'should-be-dropped',
      password: 'should-be-dropped',
      apiKey: 'should-be-dropped',
      Authorization: 'Bearer xyz',
      body: '这是用户原始消息全文，必须丢掉',
      message: '全文 key 也丢',
      text: '丢',
      content: '丢',
      nested: { token: 'nested-secret' }, // 对象值一律丢弃
      tags: ['a', 'b'], // 数组值一律丢弃
      status: 401,
      version: '0.3.29',
      long: 'x'.repeat(500),
    });
    assert.strictEqual(e.summary, 'login failed token=<redacted> password=<redacted>', 'summary 里 token=/password: 值应打码');
    assert.deepStrictEqual(e.context, { status: 401, version: '0.3.29', long: 'x'.repeat(200) }, '敏感 key 与全文 key 全丢，长值截断 200');
    assert.ok(!JSON.stringify(e).includes('abc123SECRETXYZ'), 'summary 里不得残留 token 明文');
    assert.ok(!JSON.stringify(e).includes('hunter2'), 'summary 里不得残留密码明文');
    assert.ok(!JSON.stringify(e).includes('should-be-dropped'), 'context 里不得残留敏感值');
    assert.ok(!JSON.stringify(e).includes('用户原始消息全文'), 'context 里不得残留原始消息全文');
    const longSummary = log.write('renderer', 'error', 'y'.repeat(500), {});
    assert.strictEqual(longSummary.summary.length, 200, 'summary 超 200 字应截断');
    const weird = sanitizeEntry('bogus-module', 'bogus-level', '', null);
    assert.strictEqual(weird.module, 'unknown', '非法 module 应归 unknown');
    assert.strictEqual(weird.level, 'error', '非法 level 应归 error');
    assert.strictEqual(weird.summary, 'unspecified', '空 summary 应为 unspecified');
    assert.deepStrictEqual(weird.context, {}, '非法 context 应为空对象');
    ok('脱敏：敏感 key/全文 key/嵌套对象全丢，summary 打码 + 截断 200');
  }

  // ---- 3. 轮转：超上限只留末 N 行；30 天旧行清理 ----
  {
    const dir = tmpDir('rotate');
    const file = path.join(dir, 'bug.log');
    const log = new BugLog({ file, maxBytes: 1024, maxLines: 10, retentionDays: 30 });
    for (let i = 0; i < 40; i += 1) log.write('node', 'error', `err-${i}`, { i });
    log._maintain();
    const lines = readLines(file);
    assert.ok(lines.length <= 10, `轮转后应 ≤10 行，实得 ${lines.length}`);
    assert.strictEqual(lines[lines.length - 1].summary, 'err-39', '轮转应留最新行');
    assert.ok(fs.statSync(file).size <= 1024 + 300, '轮转后大小应回到上限附近');
    ok('轮转：超 512KB/行数上限只留末尾行，最新行保留');
  }
  {
    const dir = tmpDir('prune');
    const file = path.join(dir, 'bug.log');
    const log = new BugLog({ file, maxBytes: 512 * 1024, maxLines: 1000, retentionDays: 30 });
    const oldTs = new Date(Date.now() - 40 * 86400000).toISOString();
    const newTs = new Date().toISOString();
    fs.writeFileSync(file, [
      JSON.stringify({ ts: oldTs, module: 'node', level: 'error', summary: 'old-should-go', context: {} }),
      JSON.stringify({ ts: newTs, module: 'node', level: 'error', summary: 'new-should-stay', context: {} }),
      'this is not json, keep as evidence',
    ].join('\n') + '\n');
    log._maintain();
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    assert.ok(!lines.some((l) => l.includes('old-should-go')), '40 天前旧行应清掉');
    assert.ok(lines.some((l) => l.includes('new-should-stay')), '新行应保留');
    assert.ok(lines.some((l) => l.includes('not json')), '坏行不删（不毁证据）');
    ok('清理：30 天前旧行清掉，新行与坏行保留');
  }

  // ---- 4. 上报游标：只读比游标新的条目，markUploaded 后不再重复 ----
  {
    const dir = tmpDir('cursor');
    const log = new BugLog({ file: path.join(dir, 'bug.log') });
    log.write('node', 'error', 'first', {});
    const second = log.write('node', 'error', 'second', {});
    assert.strictEqual(log.uploadedThroughTs(), null, '未上报过游标应为 null');
    assert.strictEqual(log.readNewerThanCursor(50).length, 2, '首次应读到全部 2 条');
    assert.ok(log.markUploaded(second.ts), 'markUploaded 应成功');
    assert.strictEqual(log.uploadedThroughTs(), second.ts, '游标应为第二条 ts');
    assert.strictEqual(log.readNewerThanCursor(50).length, 0, '上报后无新条目');
    log.write('updater', 'error', 'third', {});
    assert.strictEqual(log.readNewerThanCursor(50).length, 1, '新写一条后应读到 1 条');
    assert.strictEqual(log.readNewerThanCursor(1).length, 1, 'limit 应生效');
    ok('游标：readNewerThanCursor + markUploaded 去重上报');
  }

  // ---- 5. main handler 接线（假 process，不真退出）----
  {
    const dir = tmpDir('handlers');
    const log = new BugLog({ file: path.join(dir, 'bug.log') });
    const handlers = {};
    const exits = [];
    const fakeProc = {
      on: (ev, fn) => { handlers[ev] = fn; },
      removeListener: (ev) => { delete handlers[ev]; },
      exit: (code) => { exits.push(code); },
    };
    const uninstall = installBugHandlers(fakeProc, log);
    assert.ok(handlers.uncaughtException, '应注册 uncaughtException');
    assert.ok(handlers.unhandledRejection, '应注册 unhandledRejection');
    handlers.uncaughtException(new TypeError('boom-test'));
    handlers.unhandledRejection(new Error('reject-test'));
    const lines = readLines(log.file);
    assert.strictEqual(lines.length, 2, '两个 handler 各应写 1 条');
    assert.strictEqual(lines[0].module, 'main');
    assert.ok(lines[0].summary.includes('uncaughtException'), '第一条应为 uncaughtException');
    assert.ok(lines[0].summary.includes('TypeError'), '应带错误名');
    assert.ok(lines[1].summary.includes('unhandledRejection'), '第二条应为 unhandledRejection');
    assert.deepStrictEqual(exits, [1, 1], '记完应退出（exit 1，两次）');
    uninstall();
    assert.ok(!handlers.uncaughtException && !handlers.unhandledRejection, '卸载应移除 handler');
    ok('main handler：uncaughtException/unhandledRejection 记 bug.log 后退出');
  }

  // ---- 6. forumClient.reportClientBugs（mock fetch，不碰线上）----
  {
    const seen = [];
    const fakeFetch = async (url, opts) => {
      seen.push({ url, opts });
      if (url.endsWith('/api/client-bugs')) {
        const n = JSON.parse(opts.body).entries.length;
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, received: n }) };
      }
      return { ok: false, status: 404, text: async () => JSON.stringify({ ok: false, error: 'not found' }) };
    };
    const realFetch = global.fetch;
    global.fetch = fakeFetch;
    try {
      const client = new ForumClient('https://forum.example.test');
      const out = await client.reportClientBugs([
        { ts: '2026-12-06T14:00:00.000Z', module: 'node', level: 'error', summary: 'x', context: {} },
      ], 'test-token-123');
      assert.strictEqual(out.received, 1, '应返回服务端回包（received=entries 数）');
      assert.strictEqual(seen.length, 1, '应只发一次');
      assert.ok(seen[0].url.endsWith('/api/client-bugs'), '应 POST /api/client-bugs');
      assert.strictEqual(seen[0].opts.method, 'POST', '方法应为 POST');
      assert.strictEqual(seen[0].opts.headers.Authorization, 'Bearer test-token-123', '应带 Bearer token');
      const sentBody = JSON.parse(seen[0].opts.body);
      assert.strictEqual(sentBody.entries.length, 1, 'body 应带 entries');
    } finally {
      global.fetch = realFetch;
    }
    ok('forumClient.reportClientBugs：POST /api/client-bugs，Bearer 认证（mock）');
  }

  // ---- 7. 三处接线源码断言（与 smoke.js 同款做法）----
  {
    const src = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    const mainSrc = src('main.js');
    assert.ok(mainSrc.includes("require('./lib/bugLog')"), 'main 应引入 lib/bugLog');
    assert.ok(mainSrc.includes('installBugHandlers(process, bugLog)'), 'main 应安装未捕获异常 handler');
    assert.ok(mainSrc.includes("ipcMain.handle('bug:report'"), 'main 应注册 bug:report');
    assert.ok(mainSrc.includes("ipcMain.handle('bug:upload-now'"), 'main 应注册 bug:upload-now');
    assert.ok(mainSrc.includes('bugLog: bugLog') || mainSrc.includes('bugLog,'), 'main 应把 bugLog 传给 NodeManager/AppUpdater');
    assert.ok(mainSrc.includes('endpoint-not-deployed'), '404 时应记端点未上线，不重试');
    const preloadSrc = src('preload.js');
    assert.ok(preloadSrc.includes("report: (level, summary, context) => ipcRenderer.invoke('bug:report'"), 'preload 应暴露 bug.report');
    assert.ok(preloadSrc.includes("uploadNow: () => ipcRenderer.invoke('bug:upload-now')"), 'preload 应暴露 bug.uploadNow');
    const rendererSrc = src('renderer/renderer.js');
    assert.ok(rendererSrc.includes("window.addEventListener('error'"), 'renderer 应接 window error');
    assert.ok(rendererSrc.includes("window.addEventListener('unhandledrejection'"), 'renderer 应接 unhandledrejection');
    assert.ok(rendererSrc.includes('window.chimera.bug.report'), 'renderer 应经 chimera.bug.report 上报');
    const nodeSrc = src('lib/nodeManager.js');
    assert.ok(nodeSrc.includes('this.bugLog = opts.bugLog || null'), 'NodeManager 应收 bugLog');
    assert.ok(nodeSrc.includes("this.bugLog.error('node'"), 'NodeManager 关键失败应进 bug.log');
    const updSrc = src('lib/appUpdater.js');
    assert.ok(updSrc.includes('this.bugLog = opts.bugLog || null'), 'AppUpdater 应收 bugLog');
    assert.ok(updSrc.includes("this.bugLog.error('updater'"), 'AppUpdater 失败应进 bug.log');
    const fcSrc = src('lib/forumClient.js');
    assert.ok(fcSrc.includes('reportClientBugs(entries'), 'forumClient 应有 reportClientBugs');
    assert.ok(fcSrc.includes("'/api/client-bugs'"), '上报应走 /api/client-bugs');
    ok('接线：main 双 IPC + handler、preload、renderer 双监听、node/updater、forumClient');
  }

  console.log(`\nPASS: ${passed} 项全过`);
}

main().catch((err) => {
  console.error(`\nFAIL: ${err.message}`);
  process.exit(1);
});
