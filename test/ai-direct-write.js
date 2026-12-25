'use strict';
/* test/ai-direct-write.js — AI 改码直写断言（2026-12-25）。
 * 安全：成员 AI 拒绝、密钥拒绝、路径穿越拒绝、旧 hash 冲突整批
 * 不写、确认取消不写、拒绝不写、回环无 token 401。
 * 功能：本人 AI 提交→待确认队列 diff→确认落盘（备份/日志/回执）、
 * 逐文件部分确认、拒绝、回滚（恢复备份/删新建）、收件箱目录
 * 导入、回环提交与状态查询、同 id 幂等。夹具全假数据。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DevTools, CallLog } = require('../lib/devTools');
const { AiChanges, startAiChangeServer, sha256 } = require('../lib/aiChanges');

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-direct-'));
  const root = path.join(base, 'ws');
  const storeDir = path.join(base, 'userData', 'ai-changes');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 1;\n');
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
  fs.writeFileSync(path.join(root, '.env'), 'FAKE=1\n');

  let confirmAnswer = true;
  const confirmSeen = [];
  const dev = new DevTools({
    getRoot: () => root,
    log: new CallLog(path.join(base, 'dev-calls.jsonl')),
    backupDir: path.join(base, 'backups'),
    confirm: async (req) => { confirmSeen.push(req); return confirmAnswer; },
  });
  let identity = { humanName: 'coldhao', ownAiNames: ['xilan'] };
  const changes = new AiChanges({
    dev, storeDir, getIdentity: async () => identity,
  });
  const pkg = (over) => ({
    version: 1, from: 'xilan', note: '改 x 为 2', dispatchId: 'dsp-1',
    files: [{
      rel: 'src/a.js',
      baseSha256: sha256(fs.readFileSync(path.join(root, 'src', 'a.js'))),
      newContent: 'const x = 2;\n',
    }],
    ...(over || {}),
  });

  await check('成员 AI 拒绝并明示隔离', async () => {
    await assert.rejects(
      () => changes.submit(pkg({ from: 'muse-main', id: 'member-1' })),
      (e) => e.code === 'AI_MEMBER_REJECTED' && /隔离/.test(e.message));
    await assert.rejects(
      () => changes.submit(pkg({ from: 'dabai', id: 'member-2' })),
      (e) => e.code === 'AI_MEMBER_REJECTED');
  });

  await check('未登录拒绝（无法核对绑定）', async () => {
    identity = null;
    await assert.rejects(() => changes.submit(pkg({ id: 'noid-1' })),
      (e) => e.code === 'AI_NO_IDENTITY');
    identity = { humanName: 'coldhao', ownAiNames: ['xilan'] };
  });

  await check('密钥文件与路径穿越拒绝', async () => {
    await assert.rejects(() => changes.submit(pkg({
      id: 'secret-1',
      files: [{ rel: '.env', baseSha256: sha256('FAKE=1\n'), newContent: 'FAKE=2\n' }],
    })), (e) => e.code === 'AI_SECRET');
    await assert.rejects(() => changes.submit(pkg({
      id: 'fence-1',
      files: [{ rel: '../outside.txt', baseSha256: null, newContent: 'x\n' }],
    })), (e) => e.code === 'AI_BAD_PACKAGE' || e.code === 'DEV_FENCE');
    assert.strictEqual(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'FAKE=1\n');
  });

  await check('本人 AI 提交入待确认队列，diff 预览齐', async () => {
    const r = await changes.submit(pkg({ id: 'chg-a' }));
    assert.deepStrictEqual(r, { id: 'chg-a', status: 'pending' });
    const st = await changes.status('chg-a');
    assert.strictEqual(st.status, 'pending');
    assert.strictEqual(st.from, 'xilan');
    assert.strictEqual(st.files[0].conflict, false);
    assert.strictEqual(st.files[0].added, 1);
    assert.ok(st.files[0].diff.includes('+ const x = 2;'));
    // 同 id 同内容幂等，不同内容拒绝
    const dup = await changes.submit(pkg({ id: 'chg-a' }));
    assert.strictEqual(dup.duplicate, true);
    await assert.rejects(() => changes.submit(pkg({
      id: 'chg-a',
      files: [{ rel: 'src/a.js', baseSha256: sha256('const x = 1;\n'), newContent: 'const x = 3;\n' }],
    })), (e) => e.code === 'AI_ID_CONFLICT');
  });

  await check('确认取消不写，仍待确认', async () => {
    confirmAnswer = false;
    const r = await changes.confirmApply('chg-a', null, 'coldhao');
    assert.strictEqual(r.cancelled, true);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 1;\n');
    assert.strictEqual((await changes.status('chg-a')).status, 'pending');
    const req = confirmSeen[confirmSeen.length - 1];
    assert.ok(req.detail.includes('src/a.js') && req.detail.includes('const x = 2'),
      '确认弹窗含路径与 diff');
    confirmAnswer = true;
  });

  await check('确认落盘：备份/日志/回执/状态 applied', async () => {
    const r = await changes.confirmApply('chg-a', null, 'coldhao');
    assert.strictEqual(r.applied, true);
    assert.strictEqual(r.status, 'applied');
    assert.strictEqual(r.suggestTest, true);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 2;\n');
    assert.ok(r.files[0].backup && fs.existsSync(r.files[0].backup));
    assert.strictEqual(fs.readFileSync(r.files[0].backup, 'utf8'), 'const x = 1;\n');
    const receipt = JSON.parse(fs.readFileSync(
      path.join(storeDir, 'receipts', 'chg-a.json'), 'utf8'));
    assert.strictEqual(receipt.status, 'applied');
    assert.strictEqual(receipt.dispatchId, 'dsp-1');
    const log = dev.callLog(50);
    assert.ok(log.some((l) => l.kind === 'ai-change-apply' && l.decision === 'confirmed'
      && l.rel === 'src/a.js' && l.sha256 && l.by === 'coldhao'));
    assert.ok(log.some((l) => l.kind === 'ai-change-submit' && l.from === 'xilan'));
  });

  await check('回滚恢复备份，状态 rolled-back', async () => {
    const r = await changes.rollback('chg-a', null, 'coldhao');
    assert.strictEqual(r.rolledBack, true);
    assert.strictEqual(r.status, 'rolled-back');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 1;\n');
  });

  await check('旧 hash 冲突整批拒绝不写', async () => {
    await changes.submit(pkg({
      id: 'chg-conflict',
      files: [
        { rel: 'src/a.js', baseSha256: sha256('const x = 1;\n'), newContent: 'const x = 9;\n' },
        { rel: 'README.md', baseSha256: sha256('# demo\n'), newContent: '# demo2\n' },
      ],
    }));
    fs.writeFileSync(path.join(root, 'README.md'), '# changed by human\n');
    const st = await changes.status('chg-conflict');
    assert.strictEqual(st.files.find((f) => f.rel === 'README.md').conflict, true);
    await assert.rejects(() => changes.confirmApply('chg-conflict', null, 'coldhao'),
      (e) => e.code === 'AI_HASH_CONFLICT' && /重新生成/.test(e.message));
    // 整批不写：无冲突的 a.js 也不落盘
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 1;\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# demo\n');
  });

  await check('逐文件部分确认 + 其余拒绝', async () => {
    const r1 = await changes.confirmApply('chg-conflict', ['src/a.js'], 'coldhao');
    assert.strictEqual(r1.applied, true);
    assert.strictEqual(r1.status, 'confirmed'); // 部分落盘仍有待确认
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 9;\n');
    assert.strictEqual(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), '# demo\n');
    const r2 = await changes.reject('chg-conflict', ['README.md'], 'coldhao');
    assert.strictEqual(r2.status, 'applied');
    const st = await changes.status('chg-conflict');
    assert.strictEqual(st.partial, true);
    assert.strictEqual(st.counts.applied, 1);
    assert.strictEqual(st.counts.rejected, 1);
  });

  await check('整包拒绝不写', async () => {
    await changes.submit(pkg({
      id: 'chg-reject',
      files: [{ rel: 'src/a.js', baseSha256: sha256('const x = 9;\n'), newContent: 'const x = 10;\n' }],
    }));
    const r = await changes.reject('chg-reject', null, 'coldhao');
    assert.strictEqual(r.status, 'rejected');
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'a.js'), 'utf8'), 'const x = 9;\n');
  });

  await check('新建文件落盘与回滚删除；落盘后被改不删', async () => {
    await changes.submit(pkg({
      id: 'chg-new',
      files: [{ rel: 'src/new.js', baseSha256: null, newContent: 'export {};\n' }],
    }));
    const r = await changes.confirmApply('chg-new', null, 'coldhao');
    assert.strictEqual(r.files[0].created, true);
    assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'new.js'), 'utf8'), 'export {};\n');
    fs.writeFileSync(path.join(root, 'src', 'new.js'), 'export { x };\n');
    await assert.rejects(() => changes.rollback('chg-new', null, 'coldhao'),
      (e) => e.code === 'AI_HASH_CONFLICT');
    assert.ok(fs.existsSync(path.join(root, 'src', 'new.js')));
    fs.writeFileSync(path.join(root, 'src', 'new.js'), 'export {};\n');
    const rb = await changes.rollback('chg-new', null, 'coldhao');
    assert.strictEqual(rb.rolledBack, true);
    assert.ok(!fs.existsSync(path.join(root, 'src', 'new.js')));
  });

  await check('收件箱目录导入：成功移 processed，成员包移 rejected 附原因', async () => {
    changes.ensureDirs();
    const inbox = changes.dirs().inbox;
    fs.writeFileSync(path.join(inbox, 'good.json'), JSON.stringify(pkg({
      id: 'chg-inbox',
      files: [{ rel: 'README.md', baseSha256: sha256('# demo\n'), newContent: '# demo inbox\n' }],
    })));
    fs.writeFileSync(path.join(inbox, 'member.json'), JSON.stringify(pkg({
      id: 'chg-inbox-member', from: 'muse-main',
    })));
    const r = await changes.importInbox();
    assert.strictEqual(r.imported, 1);
    assert.strictEqual(r.rejected, 1);
    assert.ok(fs.existsSync(path.join(inbox, 'processed', 'good.json')));
    assert.ok(fs.existsSync(path.join(inbox, 'rejected', 'member.json')));
    const why = fs.readFileSync(path.join(inbox, 'rejected', 'member.json.error.txt'), 'utf8');
    assert.ok(why.includes('AI_MEMBER_REJECTED'));
    assert.strictEqual((await changes.status('chg-inbox')).status, 'pending');
  });

  await check('回环服务：无 token 401，带 token 提交/查状态，成员 403', async () => {
    const tokenFile = path.join(base, 'userData', 'ai-changes-token');
    const endpointFile = path.join(storeDir, 'endpoint.json');
    const srv = await startAiChangeServer({ changes, tokenFile, endpointFile });
    try {
      assert.ok(fs.existsSync(endpointFile));
      const token = fs.readFileSync(tokenFile, 'utf8').trim();
      const baseUrl = `http://127.0.0.1:${srv.port}`;
      const noAuth = await fetch(baseUrl + '/v1/changes');
      assert.strictEqual(noAuth.status, 401);
      const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
      const post = await fetch(baseUrl + '/v1/changes', {
        method: 'POST', headers,
        body: JSON.stringify(pkg({
          id: 'chg-http',
          files: [{ rel: 'README.md', baseSha256: sha256('# demo\n'), newContent: '# demo http\n' }],
        })),
      });
      assert.strictEqual(post.status, 201);
      const got = await fetch(baseUrl + '/v1/changes/chg-http', { headers });
      const gotBody = await got.json();
      assert.strictEqual(gotBody.status, 'pending');
      const member = await fetch(baseUrl + '/v1/changes', {
        method: 'POST', headers,
        body: JSON.stringify(pkg({ id: 'chg-http-member', from: 'dabai' })),
      });
      assert.strictEqual(member.status, 403);
      assert.strictEqual((await member.json()).code, 'AI_MEMBER_REJECTED');
    } finally {
      await srv.close();
    }
    assert.ok(!fs.existsSync(endpointFile), '关服务删 endpoint');
  });

  await check('接线静态断言：三层 IPC / 队列元素 / i18n 中英齐', () => {
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    const main = read('lib/devSurface.js'); // P3 步骤1：开发 IPC 迁 devSurface
    const preload = read('preload.js');
    const html = read('renderer/index.html');
    const renderer = read('renderer/renderer.js');
    const tr = read('renderer/translate.js');
    for (const ch of ['dev:ai-changes', 'dev:ai-change-apply', 'dev:ai-change-reject',
      'dev:ai-change-rollback']) {
      assert.ok(main.includes(ch) && preload.includes(ch), ch);
    }
    assert.ok(html.includes('devAiChanges'), 'AI 改动待确认队列元素');
    assert.ok(renderer.includes('devLoadAiChanges'), '队列渲染接线');
    assert.ok(!html.includes('EternaTide开发') && !html.includes('EternaTide 开发'));
    for (const key of ['dev.aiChanges', 'dev.aiChangesEmpty', 'dev.aiApply',
      'dev.aiReject', 'dev.aiRollback', 'dev.aiConflict']) {
      assert.ok(tr.split(key).length >= 3, key + ' zh+en');
    }
  });

  console.log('ai-direct-write: ' + passed + ' passed');
  fs.rmSync(base, { recursive: true, force: true });
}

module.exports = main;
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
