'use strict';
/* test/personal-services.js — 永汐个人服务只读三面断言（2026-12-25，
 * 用户批准只读先行）。ICS 解析/空状态/畸形计数、密钥不显只计数、
 * 围栏与软链穿越拒绝、成员 AI 零权限、写 op 不存在明示 L1 另批、
 * 设备形状无拓扑泄漏、截断明示、i18n 中英齐+日文核心回退。
 * 夹具全假数据（临时目录），不碰真实个人文件。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PersonalServices, parseIcs, isPersonalSecretPath } = require('../lib/personalServices');
const { DevTools, CallLog } = require('../lib/devTools');
const { AiChanges } = require('../lib/aiChanges');
const { DataChain } = require('../lib/dataChain');
const { AiOps, CATALOG, PERSONAL_WRITE_OPS, validateOpPackage } = require('../lib/aiOps');

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }

const ICS = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'BEGIN:VEVENT',
  'SUMMARY:夹具会议\\, 周会',
  'DTSTART:20261226T100000',
  'DTEND:20261226T110000',
  'LOCATION:夹具会议室',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:全天夹具日',
  'DTSTART;VALUE=DATE:20261227',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:UTC 夹具',
  'DTSTART:20261225T020000Z',
  'DTEND:bad-date',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'DTSTART:20261228T090000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:畸形开始',
  'DTSTART:not-a-date',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-svc-'));
  const home = path.join(base, 'home');
  const docs = path.join(home, 'Documents');
  const desktop = path.join(home, 'Desktop');
  const userData = path.join(base, 'userData');
  fs.mkdirSync(path.join(docs, 'sub'), { recursive: true });
  fs.mkdirSync(desktop, { recursive: true });
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(docs, 'note-alpha.txt'), 'fixture alpha\n');
  fs.writeFileSync(path.join(docs, 'sub', 'report-beta.md'), '# fixture\n');
  fs.writeFileSync(path.join(desktop, 'alpha-desktop.txt'), 'fixture\n');
  // 密钥夹具：名字与内容都不得出现在任何结果里。
  fs.writeFileSync(path.join(docs, '.env'), 'FAKE=do-not-leak-personal\n');
  fs.writeFileSync(path.join(docs, 'key.pem'), 'do-not-leak-personal\n');
  fs.writeFileSync(path.join(docs, 'credentials.json'), '{"x":"do-not-leak-personal"}\n');
  fs.mkdirSync(path.join(docs, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(docs, '.ssh', 'id_rsa'), 'do-not-leak-personal\n');
  // 白名单外目标 + 穿越软链。
  const outside = path.join(base, 'outside.txt');
  fs.writeFileSync(outside, 'outside fixture\n');
  let symlinkOk = true;
  try {
    fs.symlinkSync(outside, path.join(docs, 'escape-link.txt'));
    fs.symlinkSync(path.join(docs, 'note-alpha.txt'), path.join(docs, 'inside-link.txt'));
  } catch { symlinkOk = false; }

  const nodeStatus = () => ({
    state: 'running', enabled: true, port: 18311, headers: 42,
    peers: 3, peersOnline: 2, l2Rpc: 'http://127.0.0.1:9545',
    lastSyncAt: '2026-12-25T07:00:00.000Z', lastSyncOk: true,
    blockedReason: null,
    upload: { blocked: false, lastUploadedSeq: 123, failures: 2, pending: 1, chainOk: true },
    pull: { failures: 1 },
  });
  const svc = new PersonalServices({
    homeDir: home, userDataDir: userData,
    getNodeStatus: nodeStatus, appVersion: '0.3.66', platform: 'linux', arch: 'x64',
  });

  await check('ICS 解析：SUMMARY/DTSTART/DTEND/LOCATION、全天、UTC、畸形计数', () => {
    const r = parseIcs(ICS, 100);
    assert.strictEqual(r.total, 5);
    assert.strictEqual(r.events.length, 3);
    // 畸形：DTEND bad + 无 SUMMARY + DTSTART 畸形 = 3
    assert.strictEqual(r.malformed, 3);
    const meeting = r.events.find((e) => e.summary.includes('夹具会议'));
    assert.ok(meeting && meeting.summary.includes(','));
    assert.strictEqual(meeting.start, '2026-12-26T10:00:00');
    assert.strictEqual(meeting.end, '2026-12-26T11:00:00');
    assert.strictEqual(meeting.location, '夹具会议室');
    const allDay = r.events.find((e) => e.allDay);
    assert.strictEqual(allDay.start, '2026-12-27');
    const utc = r.events.find((e) => e.summary.includes('UTC'));
    assert.strictEqual(utc.start, '2026-12-25T02:00:00Z');
    assert.strictEqual(utc.end, null);
    // 排序按 start 升序
    assert.strictEqual(r.events[0].summary.includes('UTC'), true);
  });

  await check('ICS 截断明示：limit 生效且 truncated=true', () => {
    const r = parseIcs(ICS, 1);
    assert.strictEqual(r.events.length, 1);
    assert.strictEqual(r.truncated, true);
  });

  await check('日程空状态：无 .ics 明示不造假', () => {
    const r = svc.scheduleList({});
    assert.strictEqual(r.empty, true);
    assert.deepStrictEqual(r.events, []);
    assert.ok(/未找到/.test(r.note) && /不造假/.test(r.note));
  });

  await check('日程扫描：userData calendar*.ics + Documents *.ics，只回文件名', () => {
    fs.writeFileSync(path.join(userData, 'calendar-main.ics'), ICS);
    fs.writeFileSync(path.join(docs, 'extra.ics'), ICS);
    const r = svc.scheduleList({ limit: 100 });
    assert.strictEqual(r.empty, false);
    assert.strictEqual(r.events.length, 6);
    assert.strictEqual(r.malformed, 6);
    assert.deepStrictEqual(r.sources.map((x) => x.name).sort(),
      ['calendar-main.ics', 'extra.ics']);
    assert.ok(!JSON.stringify(r).includes(base), '不回全路径');
    const capped = svc.scheduleList({ limit: 2 });
    assert.strictEqual(capped.events.length, 2);
    assert.strictEqual(capped.truncated, true);
  });

  await check('可配置 calendarPaths：显式路径优先', () => {
    const only = new PersonalServices({
      homeDir: home, userDataDir: userData,
      calendarPaths: [path.join(docs, 'extra.ics')],
    });
    const r = only.scheduleList({});
    assert.strictEqual(r.sources.length, 1);
    assert.strictEqual(r.events.length, 3);
  });

  await check('文件浏览：白名单根、密钥不显只计数、内容零泄漏', () => {
    const r = svc.filesList({ root: 'Documents', rel: '.' });
    const names = r.entries.map((e) => e.name);
    assert.ok(names.includes('note-alpha.txt') && names.includes('sub'));
    for (const secret of ['.env', 'key.pem', 'credentials.json', '.ssh']) {
      assert.ok(!names.includes(secret), secret + ' 不应显示');
    }
    assert.ok(r.hiddenSecrets >= 4, 'hiddenSecrets=' + r.hiddenSecrets);
    assert.ok(!JSON.stringify(r).includes('do-not-leak-personal'));
    assert.ok(r.roots.some((x) => x.id === 'Documents' && x.exists));
    assert.ok(r.roots.some((x) => x.id === 'Downloads' && !x.exists));
  });

  await check('文件浏览截断明示', () => {
    const r = svc.filesList({ root: 'Documents', rel: '.', limit: 1 });
    assert.strictEqual(r.entries.length, 1);
    assert.strictEqual(r.truncated, true);
    assert.ok(r.total > 1);
  });

  await check('围栏：.. 穿越、白名单外根、密钥直达全拒绝', () => {
    assert.throws(() => svc.filesList({ root: 'Documents', rel: '../Desktop' }),
      (e) => e.code === 'PERSONAL_FENCE');
    assert.throws(() => svc.filesList({ root: 'etc', rel: '.' }),
      (e) => e.code === 'PERSONAL_ROOT');
    assert.throws(() => svc.filesList({ root: 'Documents', rel: '.ssh' }),
      (e) => e.code === 'PERSONAL_SECRET');
    assert.throws(() => svc.filesList({ root: 'Documents', rel: '/etc' }),
      (e) => e.code === 'PERSONAL_FENCE');
  });

  await check('软链穿越拒绝计数、根内软链可见', () => {
    if (!symlinkOk) { console.log('  (平台不支持软链，跳过实体断言)'); return; }
    const r = svc.filesList({ root: 'Documents', rel: '.' });
    const names = r.entries.map((e) => e.name);
    assert.ok(!names.includes('escape-link.txt'), '穿越软链不显示');
    assert.ok(r.rejectedSymlinks >= 1);
    assert.ok(names.includes('inside-link.txt'), '根内软链可见');
    assert.throws(() => svc.filesList({ root: 'Documents', rel: 'escape-link.txt' }),
      (e) => e.code === 'PERSONAL_FENCE' || e.code === 'PERSONAL_NOT_DIR');
  });

  await check('文件搜索：按名命中、密钥不命中、截断明示', () => {
    const r = svc.filesSearch({ query: 'alpha' });
    const rels = r.hits.map((h) => h.root + '/' + h.rel);
    assert.ok(rels.includes('Documents/note-alpha.txt'));
    assert.ok(rels.includes('Desktop/alpha-desktop.txt'));
    assert.ok(!JSON.stringify(r).includes('do-not-leak-personal'));
    const secretSearch = svc.filesSearch({ query: 'credentials' });
    assert.strictEqual(secretSearch.hits.length, 0);
    assert.ok(secretSearch.hiddenSecrets >= 1);
    const capped = svc.filesSearch({ query: 'a', limit: 1 });
    assert.strictEqual(capped.hits.length, 1);
    assert.strictEqual(capped.truncated, true);
    assert.throws(() => svc.filesSearch({ query: '  ' }),
      (e) => e.code === 'PERSONAL_BAD_QUERY');
  });

  await check('密钥口径：.env*/pem/key/id_rsa/credentials*/.ssh/.aws', () => {
    for (const p of ['.env', '.env.local', 'a/b.pem', 'x.key', 'id_rsa',
      'id_rsa.pub', 'credentials', 'credentials-backup.json',
      '.ssh/config', '.aws/credentials']) {
      assert.ok(isPersonalSecretPath(p), p);
    }
    assert.ok(!isPersonalSecretPath('note-alpha.txt'));
    assert.ok(!isPersonalSecretPath('Documents/report.md'));
  });

  await check('设备形状：seq/failures/blocked/最后同步，无拓扑泄漏', () => {
    const r = svc.devicesStatus();
    assert.strictEqual(r.platform, 'linux');
    assert.strictEqual(r.appVersion, '0.3.66');
    assert.strictEqual(r.node.seq, 123);
    assert.strictEqual(r.node.failures, 3);
    assert.strictEqual(r.node.blocked, false);
    assert.strictEqual(r.node.lastSyncAt, '2026-12-25T07:00:00.000Z');
    const text = JSON.stringify(r);
    for (const leak of ['18311', '9545', '127.0.0.1', 'peers', 'l2Rpc', 'port']) {
      assert.ok(!text.includes(leak), '设备面泄漏 ' + leak);
    }
    const bare = new PersonalServices({ homeDir: home, platform: 'win32' });
    const r2 = bare.devicesStatus();
    assert.strictEqual(r2.node, null);
    assert.ok(/未接线|未初始化/.test(r2.note));
  });

  // ---- P1 操作目录接入 ----
  const ws = path.join(base, 'ws');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'README.md'), '# fixture\n');
  const git = (args) => execFileSync('git', args, { cwd: ws, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.email', 'fixture@example.invalid']);
  git(['config', 'user.name', 'Fixture']);
  git(['add', 'README.md']);
  git(['commit', '-qm', 'init fixture']);
  const dev = new DevTools({
    getRoot: () => ws,
    log: new CallLog(path.join(base, 'dev-calls.jsonl')),
    backupDir: path.join(base, 'backups'),
    confirm: async () => true,
  });
  const chain = new DataChain({ dir: path.join(base, 'datachain') });
  const identity = { humanName: 'coldhao', ownAiNames: ['xilan'] };
  const getIdentity = async () => identity;
  const changes = new AiChanges({
    dev, chain, storeDir: path.join(base, 'ai-changes'), getIdentity,
  });
  const ops = new AiOps({
    dev, changes, chain, personal: svc,
    storeDir: path.join(base, 'ai-ops'), getIdentity,
  });
  ops.ensureDirs();
  const token = await ops.issueToken('xilan', {}, 'coldhao');
  let keySeq = 0;
  const pkg = (op, params, over) => ({
    v: 1, op, idempotencyKey: 'ps-key-' + (++keySeq),
    workOrderId: null,
    actor: { ai: 'xilan', tokenFingerprint: token.fingerprint },
    reason: '夹具个人服务 ' + op, params, baseHash: null,
    ...(over || {}),
  });

  await check('目录：四 L0 op 在册、写 op 不存在且拒绝明示 L1 另批', () => {
    for (const op of ['personal.schedule.list', 'personal.files.list',
      'personal.files.search', 'personal.devices.status']) {
      assert.deepStrictEqual(CATALOG[op], { level: 'L0', scope: 'read' });
    }
    for (const op of PERSONAL_WRITE_OPS) {
      assert.ok(!CATALOG[op], op + ' 不应在目录');
      assert.throws(() => validateOpPackage({
        v: 1, op, idempotencyKey: 'k1',
        actor: { ai: 'xilan', tokenFingerprint: 'a'.repeat(16) },
        reason: 'x', params: {},
      }), (e) => e.code === 'AI_OP_UNKNOWN' && /L1 另批/.test(e.message), op);
    }
  });

  await check('本人 AI 四 L0 op 端到端 ok + 收据', async () => {
    const sched = await ops.submit(pkg('personal.schedule.list', { limit: 5 }));
    assert.strictEqual(sched.status, 'ok');
    assert.strictEqual(sched.result.events.length, 5);
    assert.ok(sched.receipt && sched.receipt.receiptId);
    const files = await ops.submit(pkg('personal.files.list', { root: 'Documents', rel: '.' }));
    assert.strictEqual(files.status, 'ok');
    assert.ok(!JSON.stringify(files).includes('do-not-leak-personal'));
    const search = await ops.submit(pkg('personal.files.search', { query: 'beta' }));
    assert.strictEqual(search.status, 'ok');
    assert.ok(search.result.hits.some((h) => h.rel === 'sub/report-beta.md'));
    const devices = await ops.submit(pkg('personal.devices.status', {}));
    assert.strictEqual(devices.status, 'ok');
    assert.strictEqual(devices.result.node.seq, 123);
  });

  await check('成员 AI 零权限：签发与提交全拒绝（沿用 P0 隔离）', async () => {
    await assert.rejects(() => ops.issueToken('muse-main', {}, 'coldhao'),
      (e) => e.code === 'AI_MEMBER_REJECTED');
    await assert.rejects(
      () => ops.submit(pkg('personal.files.list', { root: 'Documents' },
        { actor: { ai: 'muse-main', tokenFingerprint: token.fingerprint } })),
      (e) => e.code === 'AI_MEMBER_REJECTED');
    await assert.rejects(
      () => ops.submit(pkg('personal.schedule.list', {},
        { actor: { ai: 'dabai', tokenFingerprint: 'b'.repeat(16) } })),
      (e) => e.code === 'AI_MEMBER_REJECTED' || e.code === 'AI_OP_TOKEN');
  });

  await check('围栏尝试经 op 落 error 收据、不泄漏', async () => {
    const r = await ops.submit(pkg('personal.files.list', { root: 'Documents', rel: '.ssh' }));
    assert.strictEqual(r.status, 'error');
    assert.ok(r.receipt);
    assert.ok(!JSON.stringify(r).includes('do-not-leak-personal'));
  });

  await check('未注入 personal 时 L0 降级明示不造假', async () => {
    const bare = new AiOps({
      dev, changes, chain,
      storeDir: path.join(base, 'ai-ops-bare'), getIdentity,
    });
    bare.ensureDirs();
    const t2 = await bare.issueToken('xilan', {}, 'coldhao');
    const r = await bare.submit({
      v: 1, op: 'personal.devices.status', idempotencyKey: 'ps-bare-1',
      workOrderId: null,
      actor: { ai: 'xilan', tokenFingerprint: t2.fingerprint },
      reason: '夹具降级', params: {}, baseHash: null,
    });
    assert.strictEqual(r.status, 'ok');
    assert.strictEqual(r.result.available, false);
    assert.ok(/未接线/.test(r.result.note));
  });

  await check('i18n：中英 ps.* 齐全、日文核心键在、缺键回退中文', () => {
    const tr = require('../renderer/translate.js');
    const strings = tr._uiStrings;
    const psKeys = Object.keys(strings.zh).filter((k) => k.startsWith('ps.'));
    assert.ok(psKeys.length >= 20, 'ps keys=' + psKeys.length);
    for (const k of psKeys) assert.ok(strings.en[k], 'en 缺 ' + k);
    assert.ok(strings.zh['et.personal'] && strings.en['et.personal']);
    for (const k of ['et.personal', 'ps.schedule', 'ps.files', 'ps.devices', 'ps.note']) {
      assert.ok(strings.ja[k], 'ja 核心缺 ' + k);
    }
    // 日文缺键回退中文（既有 ui 机制），不回 key 本身。
    assert.strictEqual(tr.ui('ps.hidden', 'ja'), strings.zh['ps.hidden']);
    assert.strictEqual(tr.ui('ps.schedule', 'ja'), strings.ja['ps.schedule']);
  });

  await check('renderer 面板三卡 + preload 桥 + 旧桥降级判空在源码', () => {
    const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
    for (const id of ['et-sec-personal', 'psSchedule', 'psFiles', 'psDevices', 'psFileSearch']) {
      assert.ok(html.includes(id), 'index.html 缺 ' + id);
    }
    const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');
    assert.ok(renderer.includes('loadPersonalServices'));
    assert.ok(renderer.includes('ps.noBridge'), '缺桥降级明示');
    const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
    for (const fn of ['personalSchedule', 'personalFiles', 'personalFilesSearch', 'personalDevices']) {
      assert.ok(preload.includes(fn), 'preload 缺 ' + fn);
    }
    const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
    for (const ch of ['dev:personal-schedule', 'dev:personal-files',
      'dev:personal-files-search', 'dev:personal-devices']) {
      assert.ok(main.includes(ch), 'main 缺 ' + ch);
    }
  });

  console.log(`\npersonal-services: ${passed} passed`);
}

main().catch((err) => {
  console.error('FAIL:', err && err.stack || err);
  process.exit(1);
});
