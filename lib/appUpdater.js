'use strict';
/**
 * lib/appUpdater.js — 轻量 asar 自动更新（无感更新），不用 electron-updater。
 *
 * 流程：
 *  1. 查：启动后延迟查一次，之后每 30 分钟查一次。查的是论坛上的版本
 *     清单 `{serverBase}/desktop-update.json`，走 ServerResolver 的
 *     getBase()——与功能 1 共用同一解析：公网断了也能经尾网查到清单。
 *     清单格式：{ version, asarUrl, sha256, notes? }。
 *     清单不存在（404）= 还没发布过更新，静默当“无更新”，不报错。
 *  2. 下：清单版本比当前版本新时，后台下载 asarUrl 的 asar，算 sha256，
 *     与清单里的 sha256 对不上就丢弃、不换、不崩；下载/校验失败也一样。
 *  3. 换：校验通过后暂存到 userData/updates/（app.asar.pending +
 *     pending.json）。换 asar 的时机是“下次启动”与“本次退出”：
 *       - 退出时（before-quit）：把暂存的 asar 换上去（先把当前 asar
 *         备份成 app.asar.bak，再移入新 asar），下次启动即新版。
 *       - 启动时：若上次是被杀掉的、退出时没来得及换，启动时再换一次，
 *         换上后 relaunch 一次即新版；换不上（校验失败/没权限）就
 *         继续跑旧版，不崩。
 *     换 asar 前必备份旧 asar（app.asar.bak，与 asar 同目录）；回滚
 *     就是把 .bak 拷回 app.asar 再重启。
 *  4. 注意：开发模式（npm start，app.getAppPath() 是目录不是 .asar）
 *     不换 asar，只查、只下、只暂存。
 *
 * 版本来源（发版时要做的事，详见 README §自动更新）：
 *  每次发版除打 zip/AppImage 外，还要把本次的 app.asar 传到 GitHub
 *  Release 当附件，并把论坛 public 目录下的 desktop-update.json
 *  更新为 {version, asarUrl（指到该 Release 附件）, sha256}。
 *  桌面端只认清单，不直接猜 Release——清单没更新，桌面端就不知道。
 *
 * 开关（v0.3.27）：构造参数 enabled（默认 true）。关掉后 checkForUpdates /
 * checkAndStage / downloadAndStage / applyPendingUpdate 一律拒绝；正在下载
 * 的请求会被 abort，写盘前再验一次 enabled；setEnabled(false) 会停掉
 * 定时检查（含启动后 15 秒那次待触发的定时器）并 abort 在途下载；
 * 已暂存的待换文件由调用方 discardPendingUpdate() 丢弃。setEnabled(true)
 * 按正常节奏恢复（15 秒后查一次，之后每 30 分钟），不立刻强制查。
 *
 * 手动检查（设置页「检查更新」按钮）：checkForUpdates / downloadAndStage /
 * checkAndStage / applyPendingUpdate 接受 opts.manual，manual 时跳过
 * enabled 门——自动更新关着，用户点按钮仍可查、下载暂存、立即重启换版。
 * 定时检查与退出时换版不带 manual，开关语义不变。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { isAllowedAsarUrl } = require('./urlPolicy');
const { classifyUpdate, negotiate } = require('./rendererPack');

// 操作 asar 文件本身必须用 original-fs：Electron 打过补丁的 fs 会把
// “app.asar”当成归档、去找里面的文件（空文件名），copy/rename 都会报
// “ENOENT, not found in .../app.asar”。original-fs 是 Electron 内置
// 的未打补丁 fs（主进程可用）；普通 Node（测试）里没有，退回 fs。
let fsOrig = fs;
try { fsOrig = require('original-fs'); } catch { /* 普通 Node：没有 original-fs */ }

const MANIFEST_PATH = '/desktop-update.json';
const CHECK_INTERVAL_MS = 30 * 60 * 1000; // 每 30 分钟查一次（v0.3.45：原 6 小时太慢，新版发了旧进程半天看不到）
const STARTUP_CHECK_DELAY_MS = 15000; // 启动 15 秒后再查，不堵启动
const MANIFEST_TIMEOUT_MS = 10000;
const DOWNLOAD_TIMEOUT_MS = 120000;

function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

class AppUpdater extends EventEmitter {
  /**
   * @param {object} opts {
   *   currentVersion, userDataDir, appAsarPath, resolver, getBase, fetch,
   *   manifestPath, checkIntervalMs, startupCheckDelayMs }
   *   appAsarPath：app.getAppPath()，只有以 .asar 结尾时才换 asar；
   *   开发模式传目录或不传，换 asar 会自动跳过。
   *   resolver：共用论坛的主备线路和探测；未传时兼容 getBase。
   *   fetch：仅供测试注入；正常用全局 fetch。
   */
  constructor(opts = {}) {
    super();
    this.currentVersion = opts.currentVersion || '0.0.0';
    this.userDataDir = opts.userDataDir;
    this.appAsarPath = opts.appAsarPath || null;
    this.resolver = opts.resolver;
    this.getBase = this.resolver ? () => this.resolver.getBase()
      : (typeof opts.getBase === 'function' ? opts.getBase : () => 'https://forum.coldhao.win');
    this._fetch = opts.fetch || fetch;
    this.manifestPath = opts.manifestPath || MANIFEST_PATH;
    this._fsOrig = opts.fsOrig || fsOrig; // 操作 asar 文件本身用的 fs（可注入测试）
    this._scheduleSwap = opts.scheduleSwap || (process.platform === 'win32' && require('./winAsarSwap').scheduleSwap);
    this.swapScheduled = false;
    this.checkIntervalMs = opts.checkIntervalMs || CHECK_INTERVAL_MS;
    this.startupCheckDelayMs = opts.startupCheckDelayMs != null ? opts.startupCheckDelayMs : STARTUP_CHECK_DELAY_MS;
    this._timer = null;
    this._checking = false;
    this._started = false;
    this.enabled = opts.enabled !== false; // 自动更新开关：默认开（v0.3.27）
    this.bugLog = opts.bugLog || null; // v0.3.29：失败进 bug.log（无则只记 console）
    this._startupTimer = null; // startPeriodicCheck 的启动延迟定时器
    this._dlController = null; // 在途下载的 AbortController
    this.rendererVersion = opts.rendererVersion || this.currentVersion; // 当前 renderer 包版本（无包=内置=app 版本）
    this.rendererPackStore = opts.rendererPackStore || null; // 真无重启：renderer 包缓存/原子切换
  }

  get updatesDir() { return path.join(this.userDataDir, 'updates'); }
  get pendingAsar() { return path.join(this.updatesDir, 'app.asar.pending'); }
  get pendingManifest() { return path.join(this.updatesDir, 'pending.json'); }

  /** 读远端清单。404 = 未发布更新，返回 null；其它失败抛错。 */
  async fetchManifest(opts = {}) {
    const base = String(this.getBase()).replace(/\/$/, '');
    try {
      return await this._readManifest(base);
    } catch (err) {
      // 只对网络故障探测一次。HTTP、格式或域名校验失败均保留原错误。
      const network = err.name === 'TimeoutError' || err.name === 'AbortError'
        || (err instanceof TypeError && err.cause && err.cause.code);
      if (!network || !this.resolver || (!this.enabled && !opts.manual)) throw err;
      if (String(this.getBase()).replace(/\/$/, '') === base) await this.resolver.reportFailure();
      const next = String(this.getBase()).replace(/\/$/, '');
      if (next === base || (!this.enabled && !opts.manual)) throw err;
      return this._readManifest(next);
    }
  }

  async _readManifest(base) {
    const res = await this._fetch(base + this.manifestPath, {
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`manifest HTTP ${res.status}`);
    const m = await res.json();
    if (!m || typeof m.version !== 'string' || typeof m.asarUrl !== 'string' || typeof m.sha256 !== 'string') {
      throw new Error('manifest 格式不对（缺 version / asarUrl / sha256）');
    }
    // asarUrl 域名白名单（lib/urlPolicy.js）：清单无签名，靠白名单 +
    // sha256 堵伪造面——https 只认论坛/github 域，http 只尾网/回环。
    if (!isAllowedAsarUrl(m.asarUrl)) {
      throw new Error('manifest asarUrl 不在白名单内，已拒绝');
    }
    // renderer 包（真无重启，可选）：格式不对整单拒绝，不半信。
    if (m.renderer !== undefined) {
      const r = m.renderer;
      if (!r || typeof r.version !== 'string' || typeof r.url !== 'string' || typeof r.sha256 !== 'string') {
        throw new Error('manifest renderer 格式不对（缺 version / url / sha256）');
      }
      if (!isAllowedAsarUrl(r.url)) throw new Error('manifest renderer.url 不在白名单内，已拒绝');
    }
    return m;
  }

  /** 查一次：{available, version, asarUrl, sha256, notes, reason, error}。
   * opts.manual = 设置页手动检查，不受自动更新开关限制。 */
  async checkForUpdates(opts = {}) {
    if (!opts.manual) { if (!this.enabled) return { available: false, reason: 'disabled' }; }
    if (this._checking) return { available: false, reason: 'checking' };
    this._checking = true;
    try {
      const m = await this.fetchManifest(opts);
      if (!this.enabled && !opts.manual) return { available: false, reason: 'disabled' };
      if (!m) return { available: false, reason: 'no-manifest' };
      const cls = classifyUpdate(m, { appVersion: this.currentVersion, rendererVersion: this.rendererVersion });
      if (cls.kind === 'none') {
        return { available: false, reason: 'up-to-date', version: m.version };
      }
      return { available: true, version: m.version, asarUrl: m.asarUrl, sha256: m.sha256,
        notes: m.notes || '', renderer: m.renderer || null, classify: cls };
    } catch (err) {
      if (!this.enabled && !opts.manual) return { available: false, reason: 'disabled' };
      if (this.bugLog) this.bugLog.error('updater', '检查更新失败', { error: String((err && err.message) || err) });
      return { available: false, reason: 'check-failed', error: String((err && err.message) || err) };
    } finally {
      this._checking = false;
    }
  }

  /**
   * 后台下载 + 校验 + 暂存。成功返回 {ok:true, version, bytes, sha256}；
   * 任何一步失败返回 {ok:false, error}，不换、不崩、不留坏文件。
   */
  /** 静默下载 renderer 包 + sha 校验 + 暂存（不切换，切换由主进程热重载）。 */
  async downloadRendererPack(renderer, opts = {}) {
    if (!opts.manual && !this.enabled) return { ok: false, error: 'disabled' };
    if (!this.rendererPackStore) return { ok: false, error: 'no-renderer-pack-store' };
    if (!isAllowedAsarUrl(renderer.url)) return { ok: false, error: 'renderer.url 不在白名单内，已拒绝下载' };
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      let res = null; let dlUrl = renderer.url;
      for (let hop = 0; hop <= 5; hop++) {
        res = await this._fetch(dlUrl, { signal: ctrl.signal, redirect: 'manual' });
        const loc = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : null;
        if (![301, 302, 303, 307, 308].includes(res.status) || !loc) break;
        const next = new URL(loc, dlUrl).toString();
        if (!isAllowedAsarUrl(next)) return { ok: false, error: 'renderer 包重定向到白名单外，已拒绝' };
        dlUrl = next;
        if (hop === 5) return { ok: false, error: 'renderer 包重定向次数过多' };
      }
      if (!res.ok) return { ok: false, error: `renderer 包下载 HTTP ${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      if (!opts.manual && !this.enabled) return { ok: false, error: 'disabled' };
      const staged = this.rendererPackStore.stage(buf, renderer);
      if (!staged.ok && this.bugLog) this.bugLog.error('updater', 'renderer 包校验失败，已丢弃', { version: String(renderer.version || '') });
      return staged;
    } catch (err) {
      return { ok: false, error: String((err && err.message) || err) };
    } finally { clearTimeout(to); }
  }

  async downloadAndStage(info, opts = {}) {
    if (!opts.manual) { if (!this.enabled) return { ok: false, error: 'disabled' }; }
    // 真无重启：renderer 包先静默下载暂存并通知主进程热换；
    // asar（主进程）部分照旧暂存排队下次自然启动，不强制重启。
    let rendererStaged = null;
    const cls = info.classify || classifyUpdate(info, { appVersion: this.currentVersion, rendererVersion: this.rendererVersion });
    if (info.renderer && cls.rendererNewer) {
      rendererStaged = await this.downloadRendererPack(info.renderer, opts);
      if (rendererStaged.ok) {
        this.emit('renderer-staged', { version: info.renderer.version, renderer: info.renderer,
          negotiate: negotiate(info.renderer), mainChanged: cls.mainNewer, notes: info.notes || '' });
      } else {
        console.log('[updater] renderer 包下载/校验失败，不热换：', rendererStaged.error);
        this.emit('renderer-failed', { version: info.renderer.version, error: rendererStaged.error });
      }
      if (!cls.mainNewer) {
        return rendererStaged.ok
          ? { ok: true, version: info.renderer.version, renderer: rendererStaged, hot: cls.hot }
          : { ok: false, error: rendererStaged.error, renderer: rendererStaged };
      }
    }
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), DOWNLOAD_TIMEOUT_MS);
    this._dlController = ctrl;
    try {
      // 下载前再验一次白名单（info 可能绕过 fetchManifest 直传），
      // 重定向逐跳验：GitHub Release 附件会 302 到
      // *.githubusercontent.com，合法；跳到白名单外一律拒绝。
      if (!isAllowedAsarUrl(info.asarUrl)) return { ok: false, error: 'asarUrl 不在白名单内，已拒绝下载' };
      let res = null;
      let dlUrl = info.asarUrl;
      for (let hop = 0; hop <= 5; hop++) {
        res = await this._fetch(dlUrl, { signal: ctrl.signal, redirect: 'manual' });
        const loc = res && res.headers && typeof res.headers.get === 'function'
          ? res.headers.get('location') : null;
        if (![301, 302, 303, 307, 308].includes(res.status) || !loc) break;
        const next = new URL(loc, dlUrl).toString();
        if (!isAllowedAsarUrl(next)) return { ok: false, error: 'asar 下载重定向到白名单外，已拒绝' };
        dlUrl = next;
        if (hop === 5) return { ok: false, error: 'asar 下载重定向次数过多' };
      }
      if (!res.ok) { if (this.bugLog) this.bugLog.error('updater', '下载新版 asar 失败', { status: res.status }); return { ok: false, error: `下载 HTTP ${res.status}` }; }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!opts.manual && !this.enabled) return { ok: false, error: 'disabled' }; // 关掉后不写盘（手动下载除外）
      const actual = sha256Hex(buf);
      if (actual.toLowerCase() !== String(info.sha256).toLowerCase()) {
        if (this.bugLog) this.bugLog.error('updater', '下载的 asar sha256 不符，已丢弃', { version: String(info.version || '') });
        return { ok: false, error: `sha256 不符（期望 ${info.sha256}，实际 ${actual}）` };
      }
      fs.mkdirSync(this.updatesDir, { recursive: true });
      fs.writeFileSync(this.pendingAsar, buf);
      fs.writeFileSync(this.pendingManifest, JSON.stringify({
        version: info.version, sha256: info.sha256, notes: info.notes || '', stagedAt: new Date().toISOString(),
      }, null, 2));
      return { ok: true, version: info.version, bytes: buf.length, sha256: actual, renderer: rendererStaged, queued: true };
    } catch (err) {
      if (this.bugLog) this.bugLog.error('updater', '下载/暂存新版失败', { error: String((err && err.message) || err) });
      return { ok: false, error: String((err && err.message) || err) };
    } finally {
      clearTimeout(to);
      if (this._dlController === ctrl) this._dlController = null;
    }
  }

  /** 丢弃已暂存的待换更新（关开关时调用）。返回 true 表示删掉过文件。 */
  discardPendingUpdate() {
    let dropped = false;
    for (const f of [this.pendingAsar, this.pendingManifest]) {
      try { if (fs.existsSync(f)) { fs.unlinkSync(f); dropped = true; } } catch { /* 删不掉就算了 */ }
    }
    return dropped;
  }

  /** 有没有已暂存、待换的更新。 */
  hasPendingUpdate() {
    try {
      return fs.existsSync(this.pendingAsar) && fs.existsSync(this.pendingManifest);
    } catch { return false; }
  }

  /** 已暂存更新的 {version, notes}（设置页展示更新内容用）；无暂存回 null。 */
  pendingUpdateInfo() {
    if (!this.hasPendingUpdate()) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(this.pendingManifest, 'utf8'));
      if (typeof meta.version !== 'string' || compareVersions(meta.version, this.currentVersion) <= 0) return null;
      return { version: meta.version, notes: meta.notes || '' };
    } catch { return null; }
  }

  /**
   * 把暂存的 asar 换上去：再验一次 sha256 → 备份当前 asar 为 .bak →
   * 移入新 asar → 清掉暂存。true 表示换上或已安排退出后换版。
   * swapScheduled 时由独立进程按需重启，调用方只需正常退出。
   * 以下情况返回 false 且不换：开发模式（无 .asar 可换）、无暂存、
   * 暂存校验失败（删掉坏暂存）、当前 asar 不存在、没写权限。
   */
  applyPendingUpdate(opts = {}) {
    if (this.swapScheduled) return true;
    try {
      if (!opts.manual) {
        if (!this.enabled) return false; // 开关关着不换（v0.3.27；手动重启更新除外）
      }
      if (!this.appAsarPath || !this.appAsarPath.endsWith('.asar')) return false;
      if (!this.hasPendingUpdate()) return false;
      const meta = JSON.parse(fs.readFileSync(this.pendingManifest, 'utf8'));
      // 离线安装后可能残留同版或旧版，不能在下次启动时覆盖当前安装。
      if (typeof meta.version !== 'string' || compareVersions(meta.version, this.currentVersion) <= 0) {
        this.discardPendingUpdate();
        return false;
      }
      const buf = fs.readFileSync(this.pendingAsar);
      if (sha256Hex(buf).toLowerCase() !== String(meta.sha256 || '').toLowerCase()) {
        try { fs.unlinkSync(this.pendingAsar); } catch { /* 删不掉就算了 */ }
        try { fs.unlinkSync(this.pendingManifest); } catch { /* 删不掉就算了 */ }
        if (this.bugLog) this.bugLog.error('updater', '暂存 asar sha256 不符，已丢弃，不换', {});
        console.error('[updater] 暂存 asar 的 sha256 不符，已丢弃，不换。');
        return false;
      }
      // 下面几步碰 asar 文件本身，一律走 _fsOrig（见文件头注释）：
      // 打补丁的 fs 会把 app.asar 当归档处理，copy/rename 必报 ENOENT。
      if (!this._fsOrig.existsSync(this.appAsarPath)) return false;
      this._fsOrig.copyFileSync(this.appAsarPath, this.appAsarPath + '.bak'); // 备份旧 asar
      try {
        this._fsOrig.renameSync(this.pendingAsar, this.appAsarPath);
      } catch (err) {
        if (this._scheduleSwap && ['EPERM', 'EBUSY', 'EACCES', 'EXDEV'].includes(err.code)) {
          this.swapScheduled = this._scheduleSwap({
            parent: process.pid, target: this.appAsarPath, pending: this.pendingAsar, manifest: this.pendingManifest,
            oldHash: sha256Hex(this._fsOrig.readFileSync(this.appAsarPath + '.bak')), newHash: sha256Hex(buf),
            args: opts.quitting ? null : process.argv.slice(1),
          });
          return this.swapScheduled;
        }
        if (err && err.code === 'EXDEV') {
          // 跨盘符 rename 不行，改走拷 + 删。
          this._fsOrig.copyFileSync(this.pendingAsar, this.appAsarPath);
          this._fsOrig.unlinkSync(this.pendingAsar);
        } else { throw err; }
      }
      try { fs.unlinkSync(this.pendingManifest); } catch { /* 清不掉就算了 */ }
      console.log(`[updater] 已换上新 asar（${meta.version}），旧版已备份为 app.asar.bak。`);
      return true;
    } catch (err) {
      if (this.bugLog) this.bugLog.error('updater', '换 asar 失败，继续跑旧版', { error: String((err && err.message) || err) });
      console.error('[updater] 换 asar 失败（继续跑旧版）：', (err && err.message) || err);
      return false;
    }
  }

  /** 查一次，有新版就后台下载暂存；失败只记日志，不抛。
   * opts.manual = 手动检查：开关关着也查、也下（设置页按钮）。 */
  async checkAndStage(opts = {}) {
    if (!opts.manual) { if (!this.enabled) return { available: false, reason: 'disabled' }; }
    const info = await this.checkForUpdates(opts);
    if (!info.available) {
      if (info.reason && info.reason !== 'up-to-date' && info.reason !== 'no-manifest') {
        console.log('[updater] 检查更新失败：', info.reason, info.error || '');
      }
      return info;
    }
    const staged = await this.downloadAndStage(info, opts);
    if (staged.ok) {
      console.log(`[updater] 新版 ${info.version} 已下载暂存（${staged.bytes} 字节），下次启动/退出时换上。`);
      this.emit('update-staged', { version: info.version, bytes: staged.bytes, sha256: staged.sha256 });
    } else {
      console.log('[updater] 新版下载/校验失败，不换：', staged.error);
    }
    return { ...info, staged };
  }

  /** 开/关自动更新。关：停定时检查（含待触发的启动延迟）并 abort 在途下载；
   * 开：按正常节奏恢复（15 秒后查一次，之后每 30 分钟），不立刻强制查。 */
  setEnabled(on) {
    this.enabled = !!on;
    if (!this.enabled) {
      this.stopPeriodicCheck();
      if (this._dlController) { try { this._dlController.abort(); } catch { /* 已 abort 就算了 */ } }
    } else {
      this.startPeriodicCheck();
    }
  }

  /** 启动后延迟查一次，之后每隔 checkIntervalMs 查一次。关着时不启动。 */
  startPeriodicCheck() {
    if (this._started || !this.enabled) return;
    this._started = true;
    this._startupTimer = setTimeout(() => { this._startupTimer = null; this.checkAndStage().catch(() => {}); }, this.startupCheckDelayMs);
    if (typeof this._startupTimer.unref === 'function') this._startupTimer.unref();
    this._timer = setInterval(() => { this.checkAndStage().catch(() => {}); }, this.checkIntervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stopPeriodicCheck() {
    this._started = false;
    if (this._startupTimer) { clearTimeout(this._startupTimer); this._startupTimer = null; }
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }
}

module.exports = { AppUpdater, compareVersions, sha256Hex, MANIFEST_PATH, CHECK_INTERVAL_MS, STARTUP_CHECK_DELAY_MS };
