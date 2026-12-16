'use strict';
/* test/et-negative.js — v0.3.45 负向项逐项实测（sentinel 纠正）。
 * ①非法/越界绑定拒绝且原绑定不变 ②无新版不弹提示
 * ③检查更新失败不误报 ④A 档设置只展示不放宽
 * ⑤新版暂存才横幅且明示重启生效 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DevTools, CallLog, validateRoot, fencePath } = require('../lib/devTools');
const E = require('../renderer/eternatide');

let passed = 0;
function ok(name) { passed += 1; console.log('ok -', name); }

(async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-neg-'));
  const root = path.join(base, 'proj');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(base, 'outside.txt'), 'x');

  // ① 非法绑定拒绝：不存在/文件/空值全抛；原绑定不变（模拟
  // main set-root：校验通过才写 store）。
  let storedRoot = root;
  const setRoot = (r) => { const v = validateRoot(r); storedRoot = v; return v; };
  for (const bad of ['/nonexistent-xyz', path.join(base, 'outside.txt'), '', null, 42]) {
    assert.throws(() => setRoot(bad), /不存在或不是目录/);
    assert.strictEqual(storedRoot, root, '原绑定不变');
  }
  assert.strictEqual(setRoot(root), fs.realpathSync(root));
  // 越界文件操作拒绝（围栏）。
  assert.throws(() => fencePath(root, '../outside.txt'), /之外/);
  assert.throws(() => fencePath(root, '/etc/passwd'), /之外/);
  ok('① 非法/越界绑定拒绝且原绑定不变');

  // ② 无新版不弹：无暂存、同版不弹。
  assert.strictEqual(E.stagedBannerState(null, '0.3.45').show, false);
  assert.strictEqual(E.stagedBannerState('', '0.3.45').show, false);
  assert.strictEqual(E.stagedBannerState('0.3.45', '0.3.45').show, false);
  ok('② 无新版不弹提示');

  // ③ 检查失败不误报：error/download-failed/checking/空
  // 一律 failed，不冒充 up-to-date/staged。
  for (const r of [
    { status: 'error', error: 'net down' },
    { status: 'download-failed', version: '0.3.46', error: 'sha mismatch' },
    { status: 'checking' },
    null, {},
  ]) {
    assert.strictEqual(E.updateCheckState(r).kind, 'failed', JSON.stringify(r));
  }
  assert.strictEqual(E.updateCheckState({ status: 'up-to-date', version: '0.3.45' }).kind, 'up-to-date');
  ok('③ 检查更新失败不误报');

  // ④ A 档设置只展示不放宽：设置区无改确认行为的控件
  // （源码扫描）+ 写/跑/提交仍每次走 confirm（行为实测）。
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const settingsSection = indexHtml.slice(indexHtml.indexOf('id="et-sec-settings"'), indexHtml.indexOf('id="et-sec-dev"'));
  assert.ok(!/checkbox|select/.test(settingsSection), '设置区无开关/下拉改 A 档');
  assert.ok(settingsSection.includes('dev.aTier'), '设置区展示 A 档规则');
  let confirms = 0;
  const tools = new DevTools({
    getRoot: () => root,
    log: new CallLog(path.join(base, 'log.jsonl')),
    backupDir: path.join(base, 'bak'),
    confirm: async () => { confirms += 1; return false; },
  });
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');
  const w = await tools.writeFile('a.txt', 'changed\n');
  assert.strictEqual(w.cancelled, true);
  assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello\n', '写取消不落盘');
  const run = await tools.runCommand('echo hi');
  assert.strictEqual(run.cancelled, true);
  assert.strictEqual(run.started, false, '命令取消不启动');
  assert.strictEqual(confirms, 2, '写/跑各确认一次，不记住');
  ok('④ A 档设置只展示不放宽（写取消不落盘/命令取消不启动）');

  // ⑤ 新版暂存才横幅且明示重启生效。
  const bs = E.stagedBannerState('0.3.46', '0.3.45');
  assert.strictEqual(bs.show, true);
  const translate = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'translate.js'), 'utf8');
  assert.ok(translate.includes('重启后换版'), '横幅文案明示重启生效');
  assert.strictEqual(E.updateCheckState({ status: 'staged', version: '0.3.46' }).kind, 'staged');
  ok('⑤ 新版暂存才横幅且明示重启生效');

  console.log(`et-negative: ${passed} passed`);
})().catch((err) => { console.error(err); process.exit(1); });
