'use strict';
/* test/dev-tools.js — EternaTide 开发工具（v0.3.44，A 档）。
 * 覆盖：路径围栏（穿越/软链逃逸拒绝）、只读树/查看/搜索、
 * 写确认与取消不落盘（哈希不变）、命令确认与取消不启动、
 * 拦截类命令（提交/删/改权限/联网写）、git status/真 diff、
 * 调用日志只追加可查。构造临时项目，不联网、不碰真实项目。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { DevTools, CallLog, fencePath, diffText, blockedReason } = require('../lib/devTools');

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-devtools-'));
  try {
    await exercise(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

async function exercise(base) {
  let passed = 0;
  async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }
  const root = path.join(base, 'proj');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), '# demo\nhello chimera\n');
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 1;\n');
  fs.writeFileSync(path.join(base, 'outside.txt'), 'secret\n');
  fs.symlinkSync(path.join(base, 'outside.txt'), path.join(root, 'escape.txt'));
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: root });

  const logFile = path.join(base, 'dev-calls.jsonl');
  let confirmAnswer = true;
  let confirmSeen = [];
  const tools = new DevTools({
    getRoot: () => root,
    log: new CallLog(logFile),
    backupDir: path.join(base, 'backups'),
    confirm: async (req) => { confirmSeen.push(req); return confirmAnswer; },
  });

  await check('围栏：../ 穿越拒绝', () => {
    assert.throws(() => fencePath(root, '../outside.txt'), /之外/);
    assert.throws(() => tools.readFile('../outside.txt'), /之外/);
  });
  await check('围栏：软链逃逸拒绝', () => {
    assert.throws(() => tools.readFile('escape.txt'), /之外/);
  });
  await check('围栏：根内正常', () => {
    assert.strictEqual(tools.readFile('README.md').content.includes('hello'), true);
  });
  await check('文件树只读列目录', () => {
    const t = tools.listDir('.');
    assert.ok(t.entries.some((e) => e.name === 'src' && e.dir));
    assert.ok(t.entries.some((e) => e.name === 'README.md'));
  });
  await check('搜索文件名与内容', () => {
    const s = tools.search('chimera');
    assert.ok(s.hits.some((h) => h.rel === 'README.md' && h.match === 'content'));
  });
  await check('diffText 计数', () => {
    const d = diffText('a\nb\n', 'a\nc\nd\n');
    assert.strictEqual(d.added, 2);
    assert.strictEqual(d.removed, 1);
  });
  await check('拦截类命令判定', () => {
    assert.ok(blockedReason('git commit -m x'));
    assert.ok(blockedReason('git push'));
    assert.ok(blockedReason('rm -rf build'));
    assert.ok(blockedReason('chmod 777 x'));
    assert.ok(blockedReason('curl -X POST https://example.com'));
    assert.strictEqual(blockedReason('npm test'), null);
    assert.strictEqual(blockedReason('git status'), null);
  });

  // 负向自测：写取消 → 哈希不变 + 日志可查。
  await check('A档写取消：不落盘、哈希不变、日志记 cancelled', async () => {
    const target = path.join(root, 'src', 'a.js');
    const before = sha(target);
    confirmAnswer = false; confirmSeen = [];
    const r = await tools.writeFile('src/a.js', 'const x = 2;\n');
    assert.strictEqual(r.written, false);
    assert.strictEqual(r.cancelled, true);
    assert.strictEqual(sha(target), before);
    assert.strictEqual(confirmSeen.length, 1);
    assert.ok(confirmSeen[0].detail.includes('a.js'));
    const log = tools.callLog(50);
    assert.ok(log.some((e) => e.kind === 'write' && e.decision === 'cancelled'));
  });

  await check('A档写确认：落盘+备份+日志', async () => {
    confirmAnswer = true;
    const r = await tools.writeFile('src/a.js', 'const x = 2;\n');
    assert.strictEqual(r.written, true);
    assert.ok(r.backup && fs.existsSync(r.backup));
    assert.strictEqual(fs.readFileSync(r.backup, 'utf8'), 'const x = 1;\n');
    assert.strictEqual(tools.readFile('src/a.js').content, 'const x = 2;\n');
  });

  // 负向自测：跑取消 → 命令不启动（标记文件不生成）+ 日志可查。
  await check('A档跑取消：命令不启动、日志记 cancelled', async () => {
    confirmAnswer = false; confirmSeen = [];
    const r = await tools.runCommand('touch SHOULD_NOT_EXIST');
    assert.strictEqual(r.started, false);
    assert.strictEqual(r.cancelled, true);
    assert.strictEqual(fs.existsSync(path.join(root, 'SHOULD_NOT_EXIST')), false);
    assert.ok(confirmSeen[0].detail.includes('touch SHOULD_NOT_EXIST'));
    assert.ok(tools.callLog(50).some((e) => e.kind === 'run' && e.decision === 'cancelled'));
  });

  await check('A档跑确认：真执行并回输出', async () => {
    confirmAnswer = true;
    const r = await tools.runCommand('node -e "console.log(42)"');
    assert.strictEqual(r.started, true);
    assert.strictEqual(r.code, 0);
    assert.ok(r.stdout.includes('42'));
  });

  await check('拦截命令：不进确认、不启动、日志记 blocked', async () => {
    confirmSeen = [];
    const r = await tools.runCommand('git commit -m x');
    assert.strictEqual(r.blocked, true);
    assert.strictEqual(r.started, false);
    assert.strictEqual(confirmSeen.length, 0);
    assert.ok(tools.callLog(50).some((e) => e.kind === 'run' && e.decision === 'blocked'));
  });

  await check('git status 与真 diff（只读）', async () => {
    const st = await tools.gitStatus();
    assert.ok(st.branch.length > 0);
    assert.ok(st.status.includes('src/a.js'));
    const d = await tools.gitDiff('src/a.js');
    assert.ok(d.diff.includes('-const x = 1;'));
    assert.ok(d.diff.includes('+const x = 2;'));
  });

  await check('调用日志只追加：条数单调增', async () => {
    const n1 = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
    tools.listDir('.');
    const n2 = fs.readFileSync(logFile, 'utf8').trim().split('\n').length;
    assert.strictEqual(n2, n1 + 1);
  });

  console.log(`dev-tools: ${passed} passed`);
}

module.exports = main;
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
