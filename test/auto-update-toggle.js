'use strict';
/* 自动更新开关回归（v0.3.27）：只读本地 + 桩 fetch，不登录、不发消息。
 * 验六点：
 *  1. 默认开；关 → 不查清单、不下载、不暂存、不换 asar。
 *  2. 开 → 现有行为不变（查清单、有新版就下载暂存）。
 *  3. 关掉时已有暂存 → 不换上，discardPendingUpdate 清掉两文件。
 *  4. 下载中关掉 → 请求被 abort，不写任何文件。
 *  5. 再打开 → 按正常节奏恢复检查（启动延迟后查一次）。
 *  6. 开关状态持久化：新 state 默认 true；旧文件无此键读回 true；写 false 存盘重读仍 false。
 * 另验字典四条 key 中英齐全。 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { AppUpdater } = require('../lib/appUpdater');
const { Store, DEFAULT_STATE } = require('../lib/store');
const tr = require('../renderer/translate.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAKE_ASAR = Buffer.from('fake-asar-bytes-v999');
const FAKE_SHA = crypto.createHash('sha256').update(FAKE_ASAR).digest('hex');
const MANIFEST = { version: '9.9.9', asarUrl: 'https://forum.coldhao.win/app.asar', sha256: FAKE_SHA };

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; console.log('ok - ' + msg); }

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'chimera-upd-')); }

function makeFetch(calls, mode) {
  return async (url, opts) => {
    calls.push(url);
    if (mode === 'hang' && !String(url).endsWith('/desktop-update.json')) {
      // 只挂 asar 下载；清单正常回，走到下载步才挂住
      return new Promise((_resolve, reject) => {
        const sig = opts && opts.signal;
        if (sig) {
          if (sig.aborted) { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); return; }
          sig.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); }, { once: true });
        }
      });
    }
    if (String(url).endsWith('/desktop-update.json')) {
      return { status: 200, ok: true, json: async () => ({ ...MANIFEST }) };
    }
    return { status: 200, ok: true, arrayBuffer: async () => FAKE_ASAR };
  };
}

function makeUpdater(dir, fetch, extra) {
  return new AppUpdater({
    currentVersion: '0.3.26',
    userDataDir: dir,
    appAsarPath: path.join(dir, 'app.asar'),
    getBase: () => 'https://forum.coldhao.win',
    fetch,
    startupCheckDelayMs: 20,
    checkIntervalMs: 50,
    ...(extra || {}),
  });
}

(async () => {
  // 1. 默认开
  {
    const u = makeUpdater(tmpDir(), makeFetch([], 'ok'));
    ok(u.enabled === true, '默认 enabled 应为 true');
    const u2 = makeUpdater(tmpDir(), makeFetch([], 'ok'), { enabled: false });
    ok(u2.enabled === false, '显式 enabled:false 应为 false');
  }
  // 2. 关 → 不查清单
  {
    const calls = [];
    const u = makeUpdater(tmpDir(), makeFetch(calls, 'ok'), { enabled: false });
    const info = await u.checkForUpdates();
    ok(info.available === false && info.reason === 'disabled', '关时 checkForUpdates 应回 disabled');
    ok(calls.length === 0, '关时 checkForUpdates 不应调 fetch');
    const staged = await u.checkAndStage();
    ok(staged.available === false && staged.reason === 'disabled', '关时 checkAndStage 应回 disabled');
    ok(calls.length === 0, '关时 checkAndStage 不应调 fetch');
    ok(u.hasPendingUpdate() === false, '关时 checkAndStage 不应暂存');
  }
  // 3. 开 → 现有行为不变
  {
    const calls = [];
    const dir = tmpDir();
    const u = makeUpdater(dir, makeFetch(calls, 'ok'));
    const info = await u.checkForUpdates();
    ok(info.available === true && info.version === '9.9.9', '开时应查到新版 9.9.9');
    const res = await u.checkAndStage();
    ok(res.staged && res.staged.ok === true, '开时应下载暂存成功');
    ok(u.hasPendingUpdate() === true, '开时应有暂存文件');
    const meta = JSON.parse(fs.readFileSync(u.pendingManifest, 'utf8'));
    ok(meta.version === '9.9.9' && meta.sha256 === FAKE_SHA, '暂存清单应记版本号与 sha');
    ok(calls.filter((x) => String(x).endsWith('/desktop-update.json')).length >= 1, '开时应调过清单');
    ok(calls.filter((x) => String(x).includes('app.asar')).length === 1, '开时应调过 asar 下载');
  }
  // 4. 关时已有暂存 → 不换上，丢弃清掉
  {
    const dir = tmpDir();
    const u = makeUpdater(dir, makeFetch([], 'ok'));
    await u.checkAndStage();
    ok(u.hasPendingUpdate() === true, '先开着暂存一份（前提）');
    const off = makeUpdater(dir, makeFetch([], 'ok'), { enabled: false });
    ok(off.applyPendingUpdate() === false, '关时 applyPendingUpdate 应返回 false');
    ok(off.hasPendingUpdate() === true, '关时 apply 本身不应删暂存（删由调用方 discard 做）');
    ok(off.discardPendingUpdate() === true, 'discardPendingUpdate 有文件时应返回 true');
    ok(off.hasPendingUpdate() === false, '丢弃后不应再有暂存');
    ok(fs.existsSync(off.pendingAsar) === false, '丢弃后 pending asar 不应存在');
    ok(fs.existsSync(off.pendingManifest) === false, '丢弃后 pending 清单不应存在');
    ok(off.discardPendingUpdate() === false, '无暂存时 discard 应返回 false');
  }
  // 5. 下载中关掉 → abort，不写文件
  {
    const dir = tmpDir();
    const calls = [];
    const u = makeUpdater(dir, makeFetch(calls, 'hang'));
    const p = u.checkAndStage();
    await sleep(30);
    u.setEnabled(false);
    const res = await p;
    ok(res.staged ? res.staged.ok === false : true, '下载中关掉应不成功暂存');
    ok(u.hasPendingUpdate() === false, '下载中关掉不应留下暂存文件');
    ok(fs.existsSync(u.pendingAsar) === false, '下载中关掉不应写半截 asar');
  }
  // 6. 再打开 → 按正常节奏恢复检查
  {
    const calls = [];
    const u = makeUpdater(tmpDir(), makeFetch(calls, 'ok'), { enabled: false });
    u.setEnabled(false);
    await sleep(80);
    ok(calls.length === 0, '关着时定时检查不应触发');
    u.setEnabled(true);
    await sleep(120);
    ok(calls.length >= 1, '再打开后启动延迟（20ms）内应查一次清单');
    u.stopPeriodicCheck();
  }
  // 7. 启动延迟定时器可取消（15 秒内关掉，不查）
  {
    const calls = [];
    const u = makeUpdater(tmpDir(), makeFetch(calls, 'ok'), { startupCheckDelayMs: 200, checkIntervalMs: 60000 });
    u.startPeriodicCheck();
    u.setEnabled(false);
    await sleep(300);
    ok(calls.length === 0, '启动延迟待触发时关掉，不应再查');
  }
  // 8. 开关状态持久化
  {
    ok(DEFAULT_STATE.updater.autoUpdate === true, 'DEFAULT_STATE.updater.autoUpdate 应为 true');
    const dir = tmpDir();
    const f = path.join(dir, 'state.json');
    const s1 = new Store(f);
    ok(s1.state.updater.autoUpdate === true, '新 state 应默认 autoUpdate true');
    s1.update((s) => { s.updater.autoUpdate = false; });
    const s2 = new Store(f);
    ok(s2.state.updater.autoUpdate === false, '写 false 存盘后重读应仍为 false');
    const s3 = new Store(f);
    s3.update((s) => { s.updater.autoUpdate = true; });
    ok(new Store(f).state.updater.autoUpdate === true, '写回 true 后重读应为 true');
    // 旧文件：updater 里只有 stagedVersion，无 autoUpdate 键 → 读回 true
    const oldFile = path.join(dir, 'old.json');
    fs.writeFileSync(oldFile, JSON.stringify({ version: 1, updater: { stagedVersion: null } }));
    ok(new Store(oldFile).state.updater.autoUpdate === true, '旧文件无 autoUpdate 键应读回 true（默认开）');
  }
  // 9. 字典四条 key 中英齐全
  {
    for (const k of ['settings.autoUpdate', 'settings.autoUpdateSep', 'settings.autoUpdateOn', 'settings.autoUpdateOff', 'settings.autoUpdateHint']) {
      ok(typeof tr._uiStrings.zh[k] === 'string' && tr._uiStrings.zh[k].length > 0, `字典应含中文 ${k}`);
      ok(typeof tr._uiStrings.en[k] === 'string' && tr._uiStrings.en[k].length > 0, `字典应含英文 ${k}`);
    }
    ok(tr._uiStrings.zh['settings.autoUpdate'] === '自动更新', '中文开关文案应为 自动更新');
    ok(tr._uiStrings.en['settings.autoUpdate'] === 'Auto-update', '英文开关文案应为 Auto-update');
  }
  console.log('auto-update-toggle: ' + passed + ' passed');
})().catch((e) => { console.error('FAIL: ' + (e && e.stack || e)); process.exit(1); });
