'use strict';
/* test/data-chain.js — 个人数据链 P0 断言（2026-12-25）。
 * 链：seq/prevHash/hash 链接、0600、密钥键只留 hash、篡改一字节
 * 检出、删行断链、坏链拒绝续写、筛选/回放、锚定导出无内容。
 * 接线：AI 改码确认/拒绝/回滚、命令确认/取消/拦截、git commit
 * 均入链且原文（命令/提交信息/文件内容）不在链文件里。夹具假数据。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DataChain, GENESIS_HASH } = require('../lib/dataChain');
const { DevTools, CallLog } = require('../lib/devTools');
const { AiChanges, sha256 } = require('../lib/aiChanges');

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'data-chain-'));
  const dir = path.join(base, 'datachain');
  const chain = new DataChain({ dir });

  await check('空链校验通过、锚定为创世 hash', () => {
    const v = chain.verify();
    assert.deepStrictEqual([v.ok, v.count, v.headSeq], [true, 0, 0]);
    const a = chain.exportAnchor();
    assert.strictEqual(a.headHash, GENESIS_HASH);
    assert.strictEqual(a.verifyOk, true);
    assert.deepStrictEqual(chain.list({}).events, []);
  });

  await check('追加事件：seq/prevHash/hash 链接与字段齐', () => {
    const e1 = chain.append({
      actor: { name: 'coldhao', kind: 'human' }, op: 'command.run',
      target: 'command:npm:abc', payload: { commandHash: 'h1' },
      confirm: { by: 'coldhao', method: 'dialog' }, result: { status: 'ok', receiptId: 'run-1' },
    });
    const e2 = chain.append({
      actor: { name: 'xilan', kind: 'ai' }, op: 'ai-change.apply', target: 'chg-1',
      payload: { id: 'chg-1', files: ['src/a.js'] },
      confirm: { by: 'coldhao', method: 'dialog' }, result: { status: 'ok', receiptId: 'chg-1' },
    });
    assert.strictEqual(e1.seq, 1);
    assert.strictEqual(e1.prevHash, GENESIS_HASH);
    assert.strictEqual(e2.seq, 2);
    assert.strictEqual(e2.prevHash, e1.hash);
    assert.match(e1.payloadHash, /^[0-9a-f]{64}$/);
    assert.strictEqual(chain.verify().ok, true);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(chain.file).mode & 0o777, 0o600, 'events.ndjson 0600');
      assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700, 'datachain 目录 0700');
    }
  });

  await check('密钥类键不入链只留 hash', () => {
    chain.append({
      actor: { name: 'coldhao', kind: 'human' }, op: 'dispatch.create', target: 'xilan',
      payload: { instructionHash: 'h', token: 'FAKE-SECRET-VALUE', nested: { password: 'FAKE-PW' } },
      confirm: { by: 'coldhao', method: 'ui' }, result: { status: 'ok' },
    });
    const raw = fs.readFileSync(chain.file, 'utf8');
    assert.ok(!raw.includes('FAKE-SECRET-VALUE') && !raw.includes('FAKE-PW'), '密钥原文不在链文件');
    assert.ok(raw.includes('"redacted":true'));
    assert.strictEqual(chain.verify().ok, true);
  });

  await check('筛选与回放（只读重演、按序）', () => {
    assert.strictEqual(chain.list({ actor: 'xilan' }).total, 1);
    assert.strictEqual(chain.list({ op: 'command.run' }).total, 1);
    assert.strictEqual(chain.list({ status: 'ok' }).total, 3);
    const r = chain.replay(2, 3);
    assert.deepStrictEqual(r.steps.map((s) => s.seq), [2, 3]);
    assert.deepStrictEqual(r.steps.map((s) => s.op), ['ai-change.apply', 'dispatch.create']);
    assert.strictEqual(r.verify.ok, true);
  });

  await check('锚定导出只有 hash+seq 范围，无内容/路径/actor', () => {
    const a = chain.exportAnchor();
    assert.strictEqual(a.toSeq, 3);
    assert.strictEqual(a.fromSeq, 1);
    const s = JSON.stringify(a);
    assert.ok(!s.includes('xilan') && !s.includes('src/a.js') && !s.includes('payload'));
  });

  await check('篡改一字节历史事件：校验检出且拒绝续写', () => {
    const lines = fs.readFileSync(chain.file, 'utf8').trim().split('\n');
    lines[0] = lines[0].replace('coldhao', 'coldhaX');
    fs.writeFileSync(chain.file, lines.join('\n') + '\n');
    const fresh = new DataChain({ dir });
    const v = fresh.verify();
    assert.strictEqual(v.ok, false);
    assert.ok(v.errors.some((e) => e.seq === 1 && e.code === 'hash'), 'seq1 hash 不符被检出');
    assert.throws(
      () => fresh.append({ actor: 'coldhao', op: 'command.run', payload: {} }),
      (e) => e.code === 'DATA_CHAIN_BROKEN');
  });

  await check('删中间行断链检出', () => {
    const dir2 = path.join(base, 'dc2');
    const c2 = new DataChain({ dir: dir2 });
    for (let i = 0; i < 3; i++) {
      c2.append({ actor: 'coldhao', op: 'command.run', target: 't' + i, payload: { i }, result: { status: 'ok' } });
    }
    const lines = fs.readFileSync(c2.file, 'utf8').trim().split('\n');
    fs.writeFileSync(c2.file, [lines[0], lines[2]].join('\n') + '\n');
    const v = new DataChain({ dir: dir2 }).verify();
    assert.strictEqual(v.ok, false);
    assert.ok(v.errors.some((e) => e.code === 'seq-gap' || e.code === 'prev-hash'));
  });

  // ---- 接线：AI 改码 / 命令 / git commit 入链 ----
  const ws = path.join(base, 'ws');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const x = 1;\n');
  execFileSync('git', ['init', '-q'], { cwd: ws });
  execFileSync('git', ['config', 'user.email', 'fixture@example.invalid'], { cwd: ws });
  execFileSync('git', ['config', 'user.name', 'fixture'], { cwd: ws });
  execFileSync('git', ['add', '.'], { cwd: ws });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: ws });

  const chain2 = new DataChain({ dir: path.join(base, 'dc-wire') });
  let confirmAnswer = true;
  const dev = new DevTools({
    getRoot: () => ws,
    log: new CallLog(path.join(base, 'dev-calls.jsonl')),
    backupDir: path.join(base, 'backups'),
    chain: chain2,
    getActor: () => 'coldhao',
    confirm: async () => confirmAnswer,
  });
  const changes = new AiChanges({
    dev, chain: chain2,
    storeDir: path.join(base, 'ai-changes'),
    getIdentity: async () => ({ humanName: 'coldhao', ownAiNames: ['xilan'] }),
  });
  const pkgFor = (id, content) => ({
    version: 1, id, from: 'xilan', note: 'fixture', dispatchId: 'dsp-9',
    files: [{
      rel: 'src/a.js',
      baseSha256: sha256(fs.readFileSync(path.join(ws, 'src', 'a.js'))),
      newContent: content,
    }],
  });

  await check('AI 改码确认落盘/拒绝/回滚入链，内容原文不在链', async () => {
    await changes.submit(pkgFor('chg-ok', 'const x = 2; // SECRET-CONTENT\n'));
    const r = await changes.confirmApply('chg-ok', null, 'coldhao');
    assert.strictEqual(r.applied, true);
    await changes.rollback('chg-ok', null, 'coldhao');
    await changes.submit(pkgFor('chg-no', 'const x = 3;\n'));
    await changes.reject('chg-no', null, 'coldhao');
    const ops = chain2.list({ limit: 50 }).events.map((e) => e.op + ':' + e.result.status).sort();
    assert.deepStrictEqual(ops, [
      'ai-change.apply:ok', 'ai-change.reject:rejected', 'ai-change.rollback:ok',
    ]);
    const raw = fs.readFileSync(chain2.file, 'utf8');
    assert.ok(!raw.includes('SECRET-CONTENT'), '文件内容原文不入链');
    const applyEv = chain2.list({ op: 'ai-change.apply' }).events[0];
    assert.strictEqual(applyEv.actor.name, 'xilan');
    assert.strictEqual(applyEv.actor.kind, 'ai');
    assert.strictEqual(applyEv.confirm.by, 'coldhao');
  });

  await check('命令确认执行/取消/拦截入链，命令原文不在链', async () => {
    const okRun = await dev.runCommand('node -e "console.log(1)" # FAKE-CMD-SECRET');
    assert.strictEqual(okRun.started, true);
    confirmAnswer = false;
    const cancelled = await dev.runCommand('node -e "console.log(2)"');
    assert.strictEqual(cancelled.cancelled, true);
    confirmAnswer = true;
    const blocked = await dev.runCommand('git push origin main');
    assert.strictEqual(blocked.blocked, true);
    const statuses = chain2.list({ op: 'command.run', limit: 50 }).events
      .map((e) => e.result.status).sort();
    assert.deepStrictEqual(statuses, ['blocked', 'cancelled', 'ok']);
    const raw = fs.readFileSync(chain2.file, 'utf8');
    assert.ok(!raw.includes('FAKE-CMD-SECRET') && !raw.includes('console.log'), '命令原文不入链');
  });

  await check('git commit 入链，提交信息原文不在链', async () => {
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'const x = 9;\n');
    const r = await dev.gitCommit(['src/a.js'], 'fixture commit FAKE-MSG-SECRET');
    assert.strictEqual(r.committed, true);
    const ev = chain2.list({ op: 'git.commit' }).events[0];
    assert.strictEqual(ev.result.status, 'ok');
    assert.strictEqual(ev.result.receiptId, r.hash);
    assert.ok(!fs.readFileSync(chain2.file, 'utf8').includes('FAKE-MSG-SECRET'));
    assert.strictEqual(chain2.verify().ok, true);
  });

  console.log(`data-chain: ${passed} checks passed`);
  fs.rmSync(base, { recursive: true, force: true });
}

module.exports = main;
if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
