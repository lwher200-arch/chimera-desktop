'use strict';
/* test/operate-p1.js — 统一 AI 操作面 P1 断言（2026-12-25）。
 * 安全：成员 AI 拒绝（签发/提交/回环）、硬门无 op、命令硬门拦截、
 * 密钥文件 read/search/tree 零泄漏、令牌密钥不落盘不回显、
 * 冲突整包拒绝、过期不执行、取消不执行、批量未展开不可勾、
 * 幂等重放不重复执行。功能：L0 全目录、L1 队列确认（改码/暂存/
 * 提交草稿/命令/任务/派单/提案/数据提交）、工作单提议批准记账、
 * 收据与数据链互引、收件箱导入、回环鉴权。夹具全假数据。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DevTools, CallLog } = require('../lib/devTools');
const { AiChanges } = require('../lib/aiChanges');
const { DataChain } = require('../lib/dataChain');
const { AiOps, CATALOG, HARD_GATE_OPS, validateOpPackage, startAiOpsServer, sha256 } = require('../lib/aiOps');

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-ops-p1-'));
  const root = path.join(base, 'ws');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 1;\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(root, '.env'), 'FAKE_SECRET=do-not-leak-12345\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'fixture', scripts: { test: 'node -e "console.log(1)"' },
  }));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'Fixture']);
  git(['add', 'src/a.js', 'README.md', 'package.json']);
  git(['commit', '-qm', 'init fixture']);
  const head = git(['rev-parse', 'HEAD']).trim();

  let nowMs = Date.now();
  const now = () => new Date(nowMs);
  const confirmSeen = [];
  const dev = new DevTools({
    getRoot: () => root,
    log: new CallLog(path.join(base, 'dev-calls.jsonl')),
    backupDir: path.join(base, 'backups'),
    confirm: async (req) => { confirmSeen.push(req); return true; },
  });
  const chain = new DataChain({ dir: path.join(base, 'datachain') });
  let identity = { humanName: 'coldhao', ownAiNames: ['xilan', 'lingxi'] };
  const getIdentity = async () => identity;
  const changes = new AiChanges({
    dev, chain, storeDir: path.join(base, 'ai-changes'), getIdentity,
  });
  const executorCalls = [];
  const ops = new AiOps({
    dev, changes, chain, now,
    storeDir: path.join(base, 'ai-ops'),
    getIdentity,
    executors: {
      dispatchReply: async (p) => { executorCalls.push(['dispatch', p.dispatchId, p.verb]); return { ok: true }; },
      proposalDispose: async (p) => { executorCalls.push(['proposal', p.proposalId, p.verb]); return { ok: true }; },
      dataSubmit: async (p) => { executorCalls.push(['data', p.type, p.scope]); return { id: 'sub-fixture-1' }; },
    },
    getNodeStatus: () => ({ available: true, state: 'running', headers: 3 }),
  });
  ops.ensureDirs();

  let keySeq = 0;
  const pkg = (op, params, over) => ({
    v: 1, op, idempotencyKey: 'key-' + (++keySeq),
    workOrderId: null,
    actor: { ai: 'xilan', tokenFingerprint: token.fingerprint },
    reason: '夹具操作 ' + op, params, baseHash: null,
    ...(over || {}),
  });

  await check('硬门不设 op：目录无 push/部署/删数据/改权限，提交明示拒绝', async () => {
    for (const op of HARD_GATE_OPS) assert.ok(!CATALOG[op], op + ' 不应在目录');
    assert.ok(!Object.keys(CATALOG).some((op) => /push|deploy|delete|permission/.test(op)));
    assert.throws(() => validateOpPackage({
      v: 1, op: 'git.push', idempotencyKey: 'k1', actor: { ai: 'xilan', tokenFingerprint: 'a'.repeat(16) },
      reason: 'x', params: {},
    }), (e) => e.code === 'AI_OP_HARD_GATE');
    assert.throws(() => validateOpPackage({
      v: 1, op: 'nope.op', idempotencyKey: 'k1', actor: { ai: 'xilan', tokenFingerprint: 'a'.repeat(16) },
      reason: 'x', params: {},
    }), (e) => e.code === 'AI_OP_UNKNOWN');
  });

  await check('成员 AI 无令牌可领：签发拒绝并明示 P0 隔离', async () => {
    await assert.rejects(() => ops.issueToken('muse-main', {}, 'coldhao'),
      (e) => e.code === 'AI_MEMBER_REJECTED' && /P0/.test(e.message));
    await assert.rejects(() => ops.issueToken('dabai', {}, 'coldhao'),
      (e) => e.code === 'AI_MEMBER_REJECTED');
  });

  const token = await ops.issueToken('xilan', {}, 'coldhao');
  const lingxiToken = await ops.issueToken('lingxi', { scopes: ['read'] }, 'coldhao');

  await check('令牌 0600、密钥不落盘不回列表、指纹留痕', async () => {
    const file = path.join(base, 'ai-ops', 'tokens.json');
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
    }
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes(token.token), '密钥明文不应落盘');
    const listed = ops.listTokens();
    assert.ok(!JSON.stringify(listed).includes(token.token));
    assert.ok(!JSON.stringify(listed).includes('secretHash'));
    assert.strictEqual(token.fingerprint, sha256(token.token).slice(0, 16));
    assert.deepStrictEqual(token.scopes, ['read', 'propose']);
  });

  await check('成员 AI 提交拒绝；无令牌/错指纹拒绝', async () => {
    await assert.rejects(
      () => ops.submit(pkg('read.file', { rel: 'README.md' },
        { actor: { ai: 'muse-main', tokenFingerprint: token.fingerprint } })),
      (e) => e.code === 'AI_MEMBER_REJECTED' && /隔离/.test(e.message));
    await assert.rejects(
      () => ops.submit(pkg('read.file', { rel: 'README.md' },
        { actor: { ai: 'xilan', tokenFingerprint: 'b'.repeat(16) } })),
      (e) => e.code === 'AI_OP_TOKEN');
    await assert.rejects(
      () => ops.submit(pkg('read.file', { rel: 'README.md' }), { tokenSecret: 'wrong' }),
      (e) => e.code === 'AI_OP_UNAUTHORIZED');
  });

  await check('scope 只读令牌不能提交 L1 提案', async () => {
    await assert.rejects(
      () => ops.submit(pkg('command.propose', { command: 'echo hi' },
        { actor: { ai: 'lingxi', tokenFingerprint: lingxiToken.fingerprint } })),
      (e) => e.code === 'AI_OP_SCOPE');
  });

  await check('L0 只读全目录可执行并回执', async () => {
    const read = await ops.submit(pkg('read.file', { rel: 'src/a.js' }));
    assert.strictEqual(read.status, 'ok');
    assert.match(read.result.content, /const x = 1/);
    assert.ok(read.receipt.receiptId && read.receipt.chainSeq >= 1);
    for (const [op, params] of [
      ['read.tree', {}], ['read.search', { query: 'const x' }],
      ['git.status', {}], ['git.diff', {}], ['git.log', { limit: 5 }],
      ['git.show', { hash: head }], ['git.blame', { rel: 'src/a.js' }],
      ['git.branches', {}], ['task.list', {}], ['command.history', {}],
      ['node.status', {}], ['project.summary', {}],
    ]) {
      const r = await ops.submit(pkg(op, params));
      assert.strictEqual(r.status, 'ok', op + ' 应成功: ' + JSON.stringify(r.receipt));
    }
    const summary = await ops.submit(pkg('project.summary', {}));
    assert.strictEqual(summary.result.branch, git(['rev-parse', '--abbrev-ref', 'HEAD']).trim());
    const receipts = await ops.submit(pkg('receipt.query', { limit: 5 }));
    assert.ok(receipts.result.receipts.length >= 1);
    const chainQ = await ops.submit(pkg('chain.query', { limit: 5 }));
    assert.ok(chainQ.result.events.length >= 1);
    assert.ok(!('payload' in chainQ.result.events[0]), 'chain.query 只回摘要不回原文');
  });

  await check('密钥零泄漏：read/search/tree/收据/数据链均无密钥值', async () => {
    const r = await ops.submit(pkg('read.file', { rel: '.env' }));
    assert.strictEqual(r.status, 'error');
    assert.ok(!JSON.stringify(r).includes('do-not-leak-12345'));
    const s = await ops.submit(pkg('read.search', { query: 'do-not-leak' }));
    assert.strictEqual(s.status, 'ok');
    assert.ok(!JSON.stringify(s.result).includes('do-not-leak-12345'));
    const t = await ops.submit(pkg('read.tree', {}));
    assert.ok(t.result.hiddenSecrets >= 1);
    assert.ok(!t.result.entries.some((e) => e.rel === '.env'));
    const chainRaw = fs.readFileSync(path.join(base, 'datachain', 'events.ndjson'), 'utf8');
    assert.ok(!chainRaw.includes('do-not-leak-12345'));
    assert.ok(!chainRaw.includes(token.token));
  });

  await check('命令硬门与 training 预设在校验期拒绝，不进队列', async () => {
    await assert.rejects(
      () => ops.submit(pkg('command.propose', { command: 'git push origin main' })),
      (e) => e.code === 'AI_OP_HARD_GATE');
    await assert.rejects(
      () => ops.submit(pkg('data.submit', { type: 'bug', title: 'x', scope: 'training' })),
      (e) => e.code === 'AI_OP_HARD_GATE');
  });

  // 工作单：AI 提议 draft → 未批准不能提交 → 人类批准 active。
  const wo = await ops.proposeWorkOrder(
    { ai: 'xilan', goal: '夹具：改 a.js 并验证', stepBudget: 10, scope: { paths: ['src/**'] } },
    { kind: 'ai', fingerprint: token.fingerprint });
  await check('工作单 AI 提议 draft、未批准提交拒绝、批准后 active', async () => {
    assert.strictEqual(wo.status, 'draft');
    assert.strictEqual(wo.createdBy, 'ai-propose');
    await assert.rejects(
      () => ops.submit(pkg('read.file', { rel: 'README.md' }, { workOrderId: wo.id })),
      (e) => e.code === 'AI_OP_BAD_STATE');
    // P3：L2 可提议 draft，但批准须单独批准（executeApproved）。
    const l2 = await ops.proposeWorkOrder({ ai: 'xilan', goal: 'x', level: 'L2' }, { kind: 'ai' });
    assert.strictEqual(l2.status, 'draft');
    await assert.rejects(
      () => ops.transitionWorkOrder(l2.id, 'approve', 'coldhao'),
      (e) => e.code === 'AI_OP_HARD_GATE');
    const active = await ops.transitionWorkOrder(wo.id, 'approve', 'coldhao');
    assert.strictEqual(active.status, 'active');
    assert.strictEqual(active.approvedBy, 'coldhao');
  });

  await check('工作单 scope 外文件拒绝', async () => {
    await assert.rejects(
      () => ops.submit(pkg('edit.apply', {
        files: [{ rel: 'README.md', baseSha256: sha256(fs.readFileSync(path.join(root, 'README.md'))), newContent: '# changed\n' }],
      }, { workOrderId: wo.id })),
      (e) => e.code === 'AI_OP_OUT_OF_SCOPE');
  });

  const editPkg = pkg('edit.apply', {
    files: [{
      rel: 'src/a.js',
      baseSha256: sha256(fs.readFileSync(path.join(root, 'src', 'a.js'))),
      newContent: 'const x = 2;\n',
    }],
  }, { workOrderId: wo.id });
  const editSubmit = await ops.submit(editPkg);
  await check('L1 edit.apply 入待确认队列，未展开不可确认/不可批量', async () => {
    assert.strictEqual(editSubmit.status, 'pending');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 1;\n');
    await assert.rejects(() => ops.confirmOp(editSubmit.id, 'coldhao', {}),
      (e) => e.code === 'AI_OP_NOT_EXPANDED');
    await assert.rejects(() => ops.confirmBatch([editSubmit.id], 'coldhao', []),
      (e) => e.code === 'AI_OP_NOT_EXPANDED');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 1;\n');
    const described = await ops.status(editSubmit.id);
    assert.ok(described.detail.files[0].diff.includes('const x = 2'));
  });

  await check('展开确认落盘：收据/链互引、工作单记账、无二次弹窗', async () => {
    const dialogsBefore = confirmSeen.length;
    const r = await ops.confirmOp(editSubmit.id, 'coldhao', { expanded: true });
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 2;\n');
    assert.strictEqual(confirmSeen.length, dialogsBefore, '队列确认后不应二次弹窗');
    assert.strictEqual(r.receipt.confirm.by, 'coldhao');
    assert.strictEqual(r.receipt.workOrderId, wo.id);
    assert.ok(r.receipt.chainSeq >= 1);
    const ev = chain.list({ op: 'op.edit.apply', limit: 5 }).events
      .find((e) => e.seq === r.receipt.chainSeq);
    assert.ok(ev && ev.result.receiptId === r.receipt.receiptId, '收据与链事件互引');
    const woNow = ops.listWorkOrders().find((w) => w.id === wo.id);
    assert.strictEqual(woNow.stepsUsed, 1);
    assert.strictEqual(chain.verify().ok, true);
  });

  await check('幂等重放不重复执行；同键不同内容拒绝', async () => {
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 99;\n');
    const replay = await ops.submit(editPkg);
    assert.strictEqual(replay.duplicate, true);
    assert.strictEqual(replay.status, 'ok');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 99;\n',
      '重放不应再次落盘覆盖');
    await assert.rejects(
      () => ops.submit({ ...editPkg, reason: '换了内容' }),
      (e) => e.code === 'AI_OP_IDEMPOTENCY_CONFLICT');
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 2;\n');
  });

  await check('冲突整包拒绝：旧 hash 不符 / baseHash HEAD 不符', async () => {
    const stale = await ops.submit(pkg('edit.apply', {
      files: [{ rel: 'src/a.js', baseSha256: sha256('stale'), newContent: 'const x = 3;\n' }],
    }));
    assert.strictEqual(stale.status, 'conflict');
    assert.strictEqual(stale.receipt.result.retryable, true);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 2;\n');
    const badBase = await ops.submit(pkg('git.stage', { files: ['src/a.js'] },
      { baseHash: 'f'.repeat(40) }));
    assert.strictEqual(badBase.status, 'conflict');
  });

  await check('过期不执行：提交时已过期 + 队列中到期清扫', async () => {
    const past = await ops.submit(pkg('command.propose', { command: 'echo never' },
      { expiresAt: new Date(nowMs - 1000).toISOString() }));
    assert.strictEqual(past.status, 'expired');
    const marker = path.join(root, 'expired-marker.txt');
    const pending = await ops.submit(pkg('command.propose',
      { command: `node -e "require('fs').writeFileSync('expired-marker.txt','x')"` },
      { expiresAt: new Date(nowMs + 60 * 1000).toISOString() }));
    assert.strictEqual(pending.status, 'pending');
    nowMs += 61 * 1000;
    await ops.list();
    const after = await ops.status(pending.id);
    assert.strictEqual(after.status, 'expired');
    assert.ok(!fs.existsSync(marker), '过期包不应执行');
    await assert.rejects(() => ops.confirmOp(pending.id, 'coldhao', { expanded: true }),
      (e) => e.code === 'AI_OP_BAD_STATE');
  });

  await check('取消不执行且入链', async () => {
    const marker = path.join(root, 'cancel-marker.txt');
    const pending = await ops.submit(pkg('command.propose',
      { command: `node -e "require('fs').writeFileSync('cancel-marker.txt','x')"` }));
    const r = await ops.cancelOp(pending.id, 'coldhao');
    assert.strictEqual(r.status, 'cancelled');
    assert.ok(!fs.existsSync(marker));
    const ev = chain.list({ op: 'op.command.propose', limit: 20 }).events
      .find((e) => e.seq === r.receipt.chainSeq);
    assert.ok(ev && ev.result.status === 'cancelled');
  });

  await check('批量确认：任一未展开整批不执行；全展开逐包执行', async () => {
    const a = await ops.submit(pkg('command.propose', { command: 'node -e "console.log(\'A\')"' }));
    const b = await ops.submit(pkg('task.propose', { title: '夹具任务', command: 'node -e "console.log(\'B\')"' }));
    await assert.rejects(() => ops.confirmBatch([a.id, b.id], 'coldhao', [a.id]),
      (e) => e.code === 'AI_OP_NOT_EXPANDED');
    assert.strictEqual((await ops.status(a.id)).status, 'pending', '整批拒绝时已展开包也不执行');
    const r = await ops.confirmBatch([a.id, b.id], 'coldhao', [a.id, b.id]);
    assert.deepStrictEqual(r.results.map((x) => x.status), ['ok', 'ok']);
    assert.match(r.results[0].result.stdout, /A/);
    assert.match(r.results[1].result.stdout, /B/);
  });

  await check('git.stage + git.commitDraft 确认执行（只提交不推送）', async () => {
    const stage = await ops.submit(pkg('git.stage', { files: ['src/a.js'] }, { baseHash: head }));
    assert.strictEqual(stage.status, 'pending');
    const sr = await ops.confirmOp(stage.id, 'coldhao', { expanded: true });
    assert.strictEqual(sr.status, 'ok');
    const commit = await ops.submit(pkg('git.commitDraft',
      { files: ['src/a.js'], message: 'fixture: x=2' }));
    const cr = await ops.confirmOp(commit.id, 'coldhao', { expanded: true });
    assert.strictEqual(cr.status, 'ok', JSON.stringify(cr.receipt));
    assert.match(git(['log', '-1', '--format=%s']), /fixture: x=2/);
  });

  await check('dispatch/proposal/data 提案确认后才走执行面', async () => {
    const d = await ops.submit(pkg('dispatch.reply', { dispatchId: 'dsp-1', verb: 'ack' }));
    const pr = await ops.submit(pkg('proposal.disposeSuggest', { proposalId: 'prop-1', verb: 'reject' }));
    const ds = await ops.submit(pkg('data.submit', { type: 'bug', title: '夹具 bug', scope: 'self' }));
    assert.strictEqual(executorCalls.length, 0, '确认前不应调用执行面');
    for (const id of [d.id, pr.id, ds.id]) {
      const r = await ops.confirmOp(id, 'coldhao', { expanded: true });
      assert.strictEqual(r.status, 'ok', JSON.stringify(r.receipt));
    }
    assert.deepStrictEqual(executorCalls, [
      ['dispatch', 'dsp-1', 'ack'], ['proposal', 'prop-1', 'reject'], ['data', 'bug', 'self'],
    ]);
  });

  await check('收件箱导入：合法包入队、成员包进 rejected 附原因', async () => {
    const inbox = ops.dirs().inbox;
    fs.writeFileSync(path.join(inbox, 'good.json'), JSON.stringify(
      pkg('task.propose', { title: '收件箱任务' })));
    fs.writeFileSync(path.join(inbox, 'member.json'), JSON.stringify(
      pkg('task.propose', { title: '成员任务' },
        { actor: { ai: 'muse-main', tokenFingerprint: token.fingerprint } })));
    const r = await ops.importInbox();
    assert.strictEqual(r.imported, 1);
    assert.strictEqual(r.rejected, 1);
    assert.ok(fs.existsSync(path.join(ops.dirs().processed, 'good.json')));
    assert.ok(fs.existsSync(path.join(ops.dirs().rejected, 'member.json')));
    assert.match(fs.readFileSync(path.join(ops.dirs().rejected, 'member.json.error.txt'), 'utf8'),
      /AI_MEMBER_REJECTED/);
  });

  await check('回环服务：令牌鉴权、目录、跨 AI 查包 404、无令牌 401', async () => {
    const srv = await startAiOpsServer({
      ops, endpointFile: path.join(base, 'ai-ops', 'endpoint.json'),
    });
    try {
      const baseUrl = `http://127.0.0.1:${srv.port}`;
      const noAuth = await fetch(baseUrl + '/v1/ops/catalog');
      assert.strictEqual(noAuth.status, 401);
      const cat = await fetch(baseUrl + '/v1/ops/catalog', {
        headers: { authorization: 'Bearer ' + token.token },
      });
      assert.strictEqual(cat.status, 200);
      const catBody = await cat.json();
      assert.ok(catBody.catalog['edit.apply']);
      assert.ok(!catBody.catalog['git.push']);
      const submit = await fetch(baseUrl + '/v1/ops', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token.token, 'content-type': 'application/json' },
        body: JSON.stringify(pkg('read.file', { rel: 'README.md' })),
      });
      assert.strictEqual(submit.status, 200);
      const submitBody = await submit.json();
      assert.strictEqual(submitBody.status, 'ok');
      const cross = await fetch(baseUrl + '/v1/ops/' + submitBody.id, {
        headers: { authorization: 'Bearer ' + lingxiToken.token },
      });
      assert.strictEqual(cross.status, 404, '其他 AI 不应查到本包');
      const member = await fetch(baseUrl + '/v1/ops', {
        method: 'POST',
        headers: { authorization: 'Bearer fake-member-token', 'content-type': 'application/json' },
        body: JSON.stringify(pkg('read.file', { rel: 'README.md' })),
      });
      assert.strictEqual(member.status, 401);
    } finally {
      await srv.close();
    }
  });

  await check('令牌撤销即时失效', async () => {
    const t2 = await ops.issueToken('xilan', {}, 'coldhao');
    await ops.revokeToken(t2.fingerprint, 'coldhao');
    await assert.rejects(
      () => ops.submit(pkg('read.file', { rel: 'README.md' },
        { actor: { ai: 'xilan', tokenFingerprint: t2.fingerprint } })),
      (e) => e.code === 'AI_OP_TOKEN');
  });

  await check('渲染器批量未展开不可勾（静态断言）+ i18n 中英齐全日文核心', async () => {
    const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
    assert.match(renderer, /data-ai-op-check[^>]*disabled/);
    assert.match(renderer, /data-ai-op-details/);
    assert.match(renderer, /addEventListener\('toggle'/);
    assert.match(renderer, /aiOpConfirmBatch\(picked, expandedIds\)/);
    const index = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    for (const id of ['devAiOps', 'devWorkOrders', 'devAiTokens', 'devAiOpsBatch']) {
      assert.ok(index.includes('id="' + id + '"'), id);
    }
    const t = require('../renderer/translate.js');
    const zhKeys = Object.keys(t._uiStrings.zh)
      .filter((k) => k.startsWith('dev.ops') || k.startsWith('dev.wo') || k.startsWith('dev.token'));
    assert.ok(zhKeys.length >= 50);
    for (const k of zhKeys) assert.ok(t._uiStrings.en[k], 'en 缺 ' + k);
    const jaCore = Object.keys(t._uiStrings.ja)
      .filter((k) => k.startsWith('dev.ops') || k.startsWith('dev.wo') || k.startsWith('dev.token'));
    assert.ok(jaCore.length >= 5, '日文核心键应存在，其余回退中文');
  });

  await check('数据链整链校验通过，wo/op 事件齐全', async () => {
    const v = chain.verify();
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors));
    const opsSeen = new Set(chain.list({ limit: 500 }).events.map((e) => e.op));
    for (const op of ['wo.propose', 'wo.approve', 'op.edit.apply', 'op.read.file',
      'op.command.propose', 'op.token-issue', 'op.token-revoke']) {
      assert.ok(opsSeen.has(op), '链缺事件 ' + op);
    }
  });

  console.log(`operate-p1: ${passed} checks passed`);
}

module.exports = main;
if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
