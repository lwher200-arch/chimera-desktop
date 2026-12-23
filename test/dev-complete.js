'use strict';
/* test/dev-complete.js — v0.3.46 AI 入口/PTY/提交负向+正向。
 * 负向：未勾选不进提交、提交取消不提交、高危命令不进普通
 * 确认（拦截）、PTY 取消不启动（confirm 层）。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { DevTools, CallLog, parsePorcelain, blockedReason } = require('../lib/devTools');
const { PtySession } = require('../lib/ptyBridge');
const E = require('../renderer/eternatide');

async function main() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-dev46-'));
  try {
    await exercise(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

async function exercise(base) {
  let passed = 0;
  function ok(name) { passed += 1; console.log('ok -', name); }
  const root = path.join(base, 'proj');
  fs.mkdirSync(root);
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git(['init', '-q']);
  git(['config', 'user.name', 'Chimera QA']);
  git(['config', 'user.email', 'qa@invalid.test']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(root, 'b.txt'), 'b1\n');
  git(['add', '-A']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a2\n');
  fs.writeFileSync(path.join(root, 'b.txt'), 'b2\n');

  assert.deepStrictEqual(
    parsePorcelain(' M a.txt\0?? new.txt\0 D old.txt\0?? a -> b.txt\0'),
    [{ xy: ' M', file: 'a.txt' }, { xy: '??', file: 'new.txt' }, { xy: ' D', file: 'old.txt' }, { xy: '??', file: 'a -> b.txt' }],
  );
  assert.throws(() => parsePorcelain('?? cut'), /不完整/);
  ok('parsePorcelain');

  let confirmAnswer = true;
  let confirmReq = null;
  const tools = new DevTools({
    getRoot: () => root,
    log: new CallLog(path.join(base, 'log.jsonl')),
    backupDir: path.join(base, 'bak'),
    confirm: async (req) => { confirmReq = req; return confirmAnswer; },
  });

  // 未勾选不进提交：只提交 a.txt，b.txt 仍脏。
  const r1 = await tools.gitCommit(['a.txt'], 'change a');
  assert.strictEqual(r1.committed, true);
  assert.ok(r1.hash);
  assert.ok(confirmReq.detail.includes('a.txt'));
  const status = git(['status', '--porcelain']);
  assert.ok(status.includes('b.txt'), '未勾选 b.txt 不进提交');
  assert.ok(!status.includes('a.txt'));
  assert.strictEqual(git(['log', '-1', '--pretty=%s']).trim(), 'change a');
  ok('提交勾选文件，未勾选不进提交');

  const names = ['中文 记录.txt', 'draft[1].md'];
  if (process.platform !== 'win32') names.push('a -> b.txt', ' leading ', 'note\n"two".txt');
  for (const f of [...names, 'draft1.md']) fs.writeFileSync(path.join(root, f), 'new\n');
  git(['add', '--', 'draft1.md']);
  const st = await tools.gitStatus();
  for (const f of names) assert.ok(st.files.some((x) => x.file === f), f);
  const selected = await tools.gitCommit(names, 'literal paths');
  assert.ok(selected.committed, selected.error);
  const committed = git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD']);
  assert.deepStrictEqual(committed.split('\0').filter(Boolean).sort(), [...names].sort());
  assert.strictEqual(git(['diff', '--cached', '--name-only']).trim(), 'draft1.md');
  git(['rm', '-q', '--', names[0]]);
  const deleted = await tools.gitCommit([names[0]], 'staged deletion');
  assert.ok(deleted.committed, deleted.error);
  assert.strictEqual(git(['diff', '--cached', '--name-only']).trim(), 'draft1.md');
  ok('特殊路径和已暂存删除按原名提交，保留未勾选的暂存项');

  const sub = path.join(root, '模块 1');
  fs.mkdirSync(sub);
  const local = new DevTools({ getRoot: () => sub, log: tools.log, confirm: async () => true });
  const doc = path.join(sub, 'edit.txt');
  fs.writeFileSync(doc, 'base\n');
  git(['add', '--', '模块 1/edit.txt']);
  const staged = await local.gitDiff();
  assert.ok(staged.diff.includes('+base'));
  assert.ok(!staged.diff.includes('draft1.md') && !staged.diff.includes('b.txt'));
  fs.appendFileSync(doc, 'change\n');
  fs.writeFileSync(path.join(sub, 'new.txt'), 'new\n');
  const nested = await local.gitStatus();
  assert.deepStrictEqual(nested.files, [{ xy: 'AM', file: 'edit.txt' }, { xy: '??', file: 'new.txt' }]);
  assert.ok((await local.gitDiff('edit.txt')).diff.includes('+change'));
  const picked = await local.gitCommit(['edit.txt', 'new.txt'], 'nested change');
  assert.ok(picked.committed, picked.error);
  assert.strictEqual(git(['show', 'HEAD:模块 1/edit.txt']), 'base\nchange\n');
  assert.strictEqual(git(['diff', '--cached', '--name-only']).trim(), 'draft1.md');
  ok('子项目仅显示、提交自身文件，显示已暂存和未暂存差异');

  const before = 'unchanged line\n'.repeat(480);
  fs.writeFileSync(path.join(root, 'preview.txt'), before);
  confirmAnswer = false;
  await tools.writeFile('preview.txt', before + 'UI-ET-CHECK\n');
  assert.ok(confirmReq.detail.includes('+ UI-ET-CHECK'));
  assert.strictEqual(fs.readFileSync(path.join(root, 'preview.txt'), 'utf8'), before);
  confirmAnswer = true;
  ok('较长文件的保存确认展示末尾实际改动，取消保留原文');

  // 提交取消不提交。
  confirmAnswer = false;
  const headBefore = git(['rev-parse', 'HEAD']).trim();
  const r2 = await tools.gitCommit(['b.txt'], 'change b');
  assert.strictEqual(r2.cancelled, true);
  assert.strictEqual(git(['rev-parse', 'HEAD']).trim(), headBefore);
  confirmAnswer = true;
  // 空勾选/空信息/未知文件拒绝。
  await assert.rejects(() => tools.gitCommit([], 'x'), /未勾选/);
  await assert.rejects(() => tools.gitCommit(['b.txt'], ' '), /提交信息为空/);
  await assert.rejects(() => tools.gitCommit(['nope.txt'], 'x'), /不在变更列表/);
  ok('提交取消/空勾选/未知文件拒绝');

  // 高危不进普通确认：push/部署/强删拦截，confirm 不被调用。
  let confirms = 0;
  const tools2 = new DevTools({
    getRoot: () => root,
    log: new CallLog(path.join(base, 'log2.jsonl')),
    backupDir: path.join(base, 'bak'),
    confirm: async () => { confirms += 1; return true; },
  });
  for (const cmd of ['git push origin main', 'rm -rf build', 'systemctl restart x', 'chmod 777 a.txt', 'curl -X POST https://example.com']) {
    const r = await tools2.runCommand(cmd);
    assert.strictEqual(r.blocked, true, cmd);
    assert.strictEqual(r.started, false, cmd);
  }
  assert.strictEqual(confirms, 0, '高危不进普通确认');
  assert.ok(blockedReason('git commit -m x'), '等效通道 git commit 仍拦截（走提交入口）');
  ok('高危动作拦截不进普通确认');

  // AI 补丁解析。
  const patch = E.parseAiPatch('说明\nFILE: src/hello.js\n```js\nconsole.log(1);\n```\n尾');
  assert.deepStrictEqual(patch, { file: 'src/hello.js', content: 'console.log(1);\n' });
  assert.strictEqual(E.parseAiPatch('没有补丁'), null);
  assert.strictEqual(E.parseAiPatch('FILE: ../evil.js\n```\nx\n```'), null);
  assert.strictEqual(E.parseAiPatch('FILE: /etc/passwd\n```\nx\n```'), null);
  ok('parseAiPatch 格式与越界拒绝');

  // 真 PTY：启动 shell、echo、退出。
  if (PtySession.supported()) {
    const out = await new Promise((resolve, reject) => {
      let buf = '';
      let exiting = false;
      const timer = setTimeout(() => reject(new Error('pty timeout: ' + buf)), 15000);
      const s = new PtySession({
        cwd: root, shell: '/bin/bash', rows: 24, cols: 100,
        onData: (d) => {
          buf += d;
          if (!exiting && buf.includes('PTY_OK_46')) {
            exiting = true;
            s.write('exit\r');
          }
        },
        onExit: ({ code }) => {
          clearTimeout(timer);
          assert.strictEqual(s.write('after exit'), false);
          resolve({ buf, code });
        },
      });
      assert.strictEqual(s.write('before start'), false);
      s.start();
      // 输入回显不含完整标记，只有 shell 执行命令后才能匹配。
      setTimeout(() => assert.strictEqual(s.write('echo PTY_OK_""46\r'), true), 600);
    });
    assert.ok(out.buf.includes('PTY_OK_46'));
    ok('真 PTY echo 全流程');
  } else {
    console.log('skip - PTY unsupported platform');
  }

  console.log(`dev-complete: ${passed} passed`);
}

module.exports = main;
if (require.main === module) main().catch((err) => { console.error(err); process.exit(1); });
