'use strict';
/* test/et-perfect-20261225.js — EternaTide 完善断言（2026-12-25）。
 * 安全：路径穿越、密钥拦截（读/写/树/搜索/status/diff/stage/commit）、
 * 确认取消不执行（stage/切分支/运行取消）。
 * 功能：递归树、快速打开索引、全文搜索多命中/正则、Git
 * branches/log/show/blame/stage/switch、任务探测、命令历史、
 * etDev 纯逻辑（高亮转义、模糊、查找、定位、面板、错误人话）。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { DevTools, CallLog, isSecretPath, blockedReason } = require('../lib/devTools');
const etDev = require('../renderer/etDev');

let passed = 0;
async function check(name, fn) { await fn(); passed += 1; console.log('ok -', name); }
function git(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf8' }); }

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'et-perfect-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'et-outside-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 1;\n// needle here\nconst y = needle;\n');
    fs.writeFileSync(path.join(root, 'README.md'), '# demo\nneedle in readme\n');
    fs.writeFileSync(path.join(root, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { test: 'node t.js', build: 'node b.js' } }));
    fs.writeFileSync(path.join(root, 'Makefile'), 'check:\n\tnode t.js\n');
    // 密钥夹具：内容是假值，只验拦截不回显
    fs.writeFileSync(path.join(root, '.env'), 'FAKE=1\n');
    fs.writeFileSync(path.join(root, 'cert.pem'), 'FAKE\n');
    fs.writeFileSync(path.join(root, 'id_rsa'), 'FAKE\n');
    fs.writeFileSync(path.join(root, 'credentials.json'), '{}\n');
    fs.writeFileSync(path.join(root, '.env.example'), 'EXAMPLE=1\n');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n');
    try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt')); } catch {}

    git(root, ['init', '-q', '-b', 'main']);
    git(root, ['config', 'user.email', 't@example.com']);
    git(root, ['config', 'user.name', 't']);
    git(root, ['add', 'src/a.js', 'README.md', 'package.json']);
    git(root, ['commit', '-qm', 'init']);
    git(root, ['branch', 'feature']);

    let confirmAnswer = true;
    const confirmSeen = [];
    const tools = new DevTools({
      getRoot: () => root,
      log: new CallLog(path.join(root, '.calls.jsonl')),
      backupDir: path.join(root, '.backups'),
      confirm: async (req) => { confirmSeen.push(req); return confirmAnswer; },
    });

    await check('密钥路径判定', () => {
      for (const p of ['.env', '.env.local', 'a/b.pem', 'id_rsa', 'id_ed25519.pub',
        'credentials.json', '.npmrc', 'x.key', '.aws/config', 'secrets.yaml']) {
        assert.strictEqual(isSecretPath(p), true, p);
      }
      for (const p of ['.env.example', 'src/a.js', 'README.md', 'keyboard.js']) {
        assert.strictEqual(isSecretPath(p), false, p);
      }
    });

    await check('路径穿越与软链逃逸拒绝', () => {
      assert.throws(() => tools.readFile('../outside.txt'), /之外/);
      assert.throws(() => tools.readFile('escape.txt'), /之外/);
      assert.throws(() => tools.tree('../'), /之外/);
    });

    await check('密钥不读不写不显', async () => {
      assert.throws(() => tools.readFile('.env'), /密钥/);
      assert.throws(() => tools.readFile('cert.pem'), /密钥/);
      await assert.rejects(() => tools.writeFile('.env', 'X=2\n'), /密钥/);
      assert.strictEqual(fs.readFileSync(path.join(root, '.env'), 'utf8'), 'FAKE=1\n');
      const listed = tools.listDir('.');
      const names = listed.entries.map((e) => e.name);
      assert.ok(!names.includes('.env') && !names.includes('cert.pem')
        && !names.includes('id_rsa') && !names.includes('credentials.json'));
      assert.ok(names.includes('.env.example'));
      assert.ok(listed.hiddenSecrets >= 4);
      const tree = tools.tree('.');
      assert.ok(!tree.entries.some((e) => isSecretPath(e.rel)));
      assert.ok(tree.entries.some((e) => e.rel === 'src/a.js' && e.depth === 1));
      const idx = tools.fileIndex();
      assert.ok(idx.files.includes('src/a.js'));
      assert.ok(!idx.files.some((f) => isSecretPath(f)));
    });

    await check('全文搜索多命中/片段/正则/大小写', () => {
      const r = tools.search('needle');
      const content = r.hits.filter((h) => h.match === 'content');
      assert.ok(content.some((h) => h.rel === 'src/a.js' && h.line === 2 && h.snippet.includes('needle')));
      assert.ok(content.some((h) => h.rel === 'src/a.js' && h.line === 3));
      assert.ok(!r.hits.some((h) => isSecretPath(h.rel)));
      const cs = tools.search('NEEDLE', null, { caseSensitive: true });
      assert.strictEqual(cs.hits.filter((h) => h.match === 'content').length, 0);
      const rx = tools.search('const \\w+ =', null, { regex: true });
      assert.ok(rx.hits.some((h) => h.rel === 'src/a.js' && h.line === 1));
      assert.throws(() => tools.search('([', null, { regex: true }), /正则/);
    });

    await check('任务探测 package/Makefile', () => {
      const t = tools.tasks();
      assert.ok(t.presets.some((x) => x.command === 'npm test'));
      assert.ok(t.presets.some((x) => x.command === 'npm run build'));
      assert.ok(t.presets.some((x) => x.command === 'make check'));
    });

    await check('Git branches/log/show/blame 只读', async () => {
      const br = await tools.gitBranches();
      assert.strictEqual(br.current, 'main');
      assert.ok(br.branches.some((b) => b.name === 'feature'));
      const log = await tools.gitLog(5);
      assert.strictEqual(log.entries[0].subject, 'init');
      const show = await tools.gitShow(log.entries[0].hash);
      assert.ok(show.diff.includes('src/a.js'));
      const blame = await tools.gitBlame('src/a.js');
      assert.strictEqual(blame.lines.length, 3);
      assert.strictEqual(blame.lines[0].line, 1);
      await assert.rejects(() => tools.gitBlame('.env'), /密钥/);
      await assert.rejects(() => tools.gitShow('zzz;rm'), /不合法/);
    });

    await check('Git status/diff 隐藏密钥', async () => {
      fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const x = 2;\n');
      const st = await tools.gitStatus();
      assert.ok(!st.files.some((f) => isSecretPath(f.file)));
      assert.ok(st.hiddenSecrets >= 1);
      const d = await tools.gitDiff();
      assert.ok(d.diff.includes('const x = 2'));
      assert.ok(!d.diff.includes('FAKE'));
      await assert.rejects(() => tools.gitDiff('.env'), /密钥/);
    });

    await check('stage 确认取消不执行，确认后生效', async () => {
      confirmAnswer = false;
      const before = git(root, ['diff', '--cached', '--name-only']);
      const r1 = await tools.gitStage(['src/a.js']);
      assert.strictEqual(r1.cancelled, true);
      assert.strictEqual(git(root, ['diff', '--cached', '--name-only']), before);
      const req = confirmSeen[confirmSeen.length - 1];
      assert.ok(req.detail.includes(root) && req.detail.includes('src/a.js'));
      confirmAnswer = true;
      const r2 = await tools.gitStage(['src/a.js']);
      assert.strictEqual(r2.staged, true);
      assert.ok(git(root, ['diff', '--cached', '--name-only']).includes('src/a.js'));
      const r3 = await tools.gitStage(['src/a.js'], true);
      assert.strictEqual(r3.staged, true);
      assert.strictEqual(git(root, ['diff', '--cached', '--name-only']).trim(), '');
      await assert.rejects(() => tools.gitStage(['.env']), /密钥/);
    });

    await check('切分支确认取消不切，确认后切换', async () => {
      git(root, ['checkout', '-q', '--', 'src/a.js']);
      confirmAnswer = false;
      const r1 = await tools.gitSwitchBranch('feature');
      assert.strictEqual(r1.cancelled, true);
      assert.strictEqual(git(root, ['branch', '--show-current']).trim(), 'main');
      confirmAnswer = true;
      const r2 = await tools.gitSwitchBranch('feature');
      assert.strictEqual(r2.switched, true);
      assert.strictEqual(git(root, ['branch', '--show-current']).trim(), 'feature');
      await tools.gitSwitchBranch('main');
      await assert.rejects(() => tools.gitSwitchBranch('nope'), /不是已有本地分支/);
    });

    await check('commit 拒绝密钥文件', async () => {
      await assert.rejects(() => tools.gitCommit(['.env'], 'x'), /密钥/);
    });

    await check('运行可取消，历史来自日志', async () => {
      confirmAnswer = true;
      const runP = tools.runCommand(
        'node -e "setTimeout(()=>console.log(\\"done\\"),5000)"', { runId: 'test-run-1' });
      await new Promise((r) => setTimeout(r, 400));
      assert.strictEqual(tools.cancelRun('test-run-1'), true);
      const r = await runP;
      assert.strictEqual(r.cancelled, true);
      assert.ok(!String(r.stdout).includes('done'));
      const hist = tools.commandHistory(10);
      assert.ok(hist.some((c) => c.includes('setTimeout')));
      assert.strictEqual(tools.cancelRun('no-such'), false);
    });

    await check('拦截类命令不进确认', () => {
      assert.ok(blockedReason('git push'));
      assert.ok(blockedReason('git switch main'));
      assert.ok(blockedReason('sudo ls'));
      assert.strictEqual(blockedReason('npm test'), null);
    });

    await check('etDev 高亮转义与语言', () => {
      const html = etDev.highlight('const s = "<script>"; // c\n', 'js');
      assert.ok(!html.includes('<script>'));
      assert.ok(html.includes('&lt;script&gt;'));
      assert.ok(html.includes('tok-kw') && html.includes('tok-str') && html.includes('tok-com'));
      assert.strictEqual(etDev.langOf('src/a.js'), 'js');
      assert.strictEqual(etDev.langOf('Makefile'), 'sh');
    });

    await check('etDev 模糊打开/查找/定位/面板/错误', () => {
      const files = ['src/a.js', 'src/apple.js', 'README.md'];
      assert.strictEqual(etDev.fuzzyFilter('aple', files)[0], 'src/apple.js');
      assert.strictEqual(etDev.fuzzyFilter('zzz', files).length, 0);
      const hits = etDev.findAll('a needle b\nneedle', 'needle');
      assert.strictEqual(hits.length, 2);
      assert.strictEqual(hits[1].line, 2);
      const locs = etDev.parseLocations('src/a.js:12:3 error\nREADME.md(4,1) warn\nhttps://x.y/a.js:1');
      assert.ok(locs.some((l) => l.file === 'src/a.js' && l.line === 12 && l.col === 3));
      assert.ok(locs.some((l) => l.file === 'README.md' && l.line === 4));
      assert.ok(!locs.some((l) => l.file.includes('x.y')));
      const cmds = [{ id: 'git', title: 'Open Git', keywords: 'branch' }];
      assert.strictEqual(etDev.filterCommands('branch', cmds).length, 1);
      assert.strictEqual(etDev.humanErrorKey(new Error('密钥文件不读不显')), 'dev.errSecret');
      assert.strictEqual(etDev.humanErrorKey(new Error('路径在绑定工作区之外')), 'dev.errFence');
      assert.strictEqual(etDev.validateCustomTask('t', 'npm test').ok, true);
      assert.strictEqual(etDev.validateCustomTask('t', 'a\nb').ok, false);
      assert.ok(etDev.SHORTCUTS.length >= 8);
    });

    await check('界面与 i18n 接线在位', () => {
      const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
      for (const id of ['devPaletteModal', 'devEditTabs', 'devGutter', 'devHighlight',
        'data-dev-panel="tasks"', 'data-dev-panel="ai"', 'etLocalNode', 'devGitLog',
        'devPtyTabs', 'etDev.js']) {
        assert.ok(html.includes(id), id);
      }
      assert.ok(!html.includes('EternaTide开发') && !html.includes('EternaTide 开发'));
      const tr = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'translate.js'), 'utf8');
      for (const key of ['dev.tasks', 'dev.ai', 'dev.palette', 'dev.errSecret']) {
        assert.ok(tr.split(key).length >= 3, key + ' zh+en');
      }
      const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');
      for (const fn of ['gitStage', 'gitSwitch', 'ptyKill', 'runCancel', 'fileIndex']) {
        assert.ok(preload.includes(fn), fn);
      }
    });

    console.log('et-perfect-20261225: ' + passed + ' passed');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}
main().catch((err) => { console.error(err); process.exit(1); });
