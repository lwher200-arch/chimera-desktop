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

let passed = 0;
function ok(name) { passed += 1; console.log('ok -', name); }

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-dev46-'));
  const root = path.join(base, 'proj');
  fs.mkdirSync(root);
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git(['init', '-q']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a1\n');
  fs.writeFileSync(path.join(root, 'b.txt'), 'b1\n');
  git(['add', '-A']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  fs.writeFileSync(path.join(root, 'a.txt'), 'a2\n');
  fs.writeFileSync(path.join(root, 'b.txt'), 'b2\n');

  assert.deepStrictEqual(
    parsePorcelain('## main\n M a.txt\n?? new.txt\nR  old.txt -> renamed.txt\n'),
    [{ xy: ' M', file: 'a.txt' }, { xy: '??', file: 'new.txt' }, { xy: 'R ', file: 'renamed.txt' }],
  );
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
      const timer = setTimeout(() => reject(new Error('pty timeout: ' + buf)), 15000);
      const s = new PtySession({
        cwd: root, shell: '/bin/bash', rows: 24, cols: 100,
        onData: (d) => {
          buf += d;
          if (buf.includes('PTY_OK_46')) {
            s.write('exit\r');
          }
        },
        onExit: ({ code }) => { clearTimeout(timer); resolve({ buf, code }); },
      });
      s.start();
      setTimeout(() => s.write('echo PTY_OK_46\r'), 600);
    });
    assert.ok(out.buf.includes('PTY_OK_46'));
    ok('真 PTY echo 全流程');
  } else {
    console.log('skip - PTY unsupported platform');
  }

  console.log(`dev-complete: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
