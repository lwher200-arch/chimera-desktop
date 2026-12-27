'use strict';
/**
 * lib/rendererPack.js — 真无重启更新核心（v0.3.63）。
 * renderer 资源包（html/css/js/i18n）与 app.asar 解耦版本化：
 * 独立 asar 包下载到 userData/renderer-packs/，sha256 校验后原子切换
 * 指针（current.json tmp+rename），主进程 loadFile 热重载界面，
 * 登录态在主进程、草稿/滚动/视图由 renderer 快照恢复，不重启进程。
 * 主进程/IPC 变更走兼容层：renderer 声明所需 IPC 协议版本与能力，
 * 主进程能力表协商，缺能力降级明示不崩；实在需换主进程的变更排队
 * 下次自然启动生效（app.asar 暂存，退出/启动时换），不强制重启。
 * 热换后 renderer 未在时限内报 ready，主进程回滚上一 renderer 包。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
// 操作 renderer 包 .asar 文件本身必须用 original-fs（v0.3.64 热换实测
// 根因）：Electron 打过补丁的 fs 把 .asar 当归档，readFileSync(pack.asar)
// 报 ENOENT not found in ...asar，activate 抛错被 IPC 吞掉、热换静默
// 失败（包已下载校验、指针未切换、无日志）。普通 Node 无 original-fs，
// 退回 fs（测试环境）。指针 current.json 非 asar，仍走普通 fs。
let fsOrig = fs;
try { fsOrig = require('original-fs'); } catch { /* 普通 Node：没有 original-fs */ }

const IPC_PROTOCOL = 3; // 社区发帖与删除投票需要新版主进程
const CAPABILITIES = [
  'profile-lang', 'submissions', 'renderer-hot', 'update-log', 'data-chain',
  // v0.3.64：P1 操作面 / 五链 / 节点健康 / 节点拉取同步。旧主进程
  // 缺这些能力时 renderer 仍可热换，相关卡降级明示、排队等主进程更新。
  'ai-ops-p1', 'zone-chains', 'drift-nodes', 'node-pull-sync',
  // v0.3.65：P2 异地中继 + 数据链锚定。旧主进程缺此能力时
  // renderer 仍可热换，中继状态行降级明示、排队等主进程更新。
  'ai-ops-p2',
  // v0.3.66：P3 受托执行 L2。旧主进程缺此能力时 renderer 仍可
  // 热换，P3 入口降级明示、排队等主进程更新。
  'ai-ops-p3',
  // v0.3.67：永汐个人服务只读（日程/文件/设备）。旧主进程缺此
  // 能力时 renderer 仍可热换，个人服务卡降级明示、排队等主进程更新。
  'personal-services-ro',
  // v0.3.68：群聊/帖子翻译恒跟客户端语言。旧主进程缺此能力时
  // renderer 仍可热换，翻译修复排队等主进程更新。
  'translate-client-follow',
  // v0.3.69：桌面流畅度优化（纯 renderer）。旧主进程缺此能力时
  // renderer 仍可热换，优化排队等主进程更新。
  'perf-smooth',
  // v0.3.70：登录态探针（纯 renderer 只读诊断）。旧主进程缺此
  // 能力时 renderer 仍可热换，探针排队等主进程更新。
  'login-probe',
  'community-thread-poll-delete',
];

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function verifyBuffer(buf, sha256) {
  return !!buf && typeof sha256 === 'string'
    && sha256Hex(buf).toLowerCase() === sha256.toLowerCase();
}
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

/** 协议协商：renderer 声明 ipcProtocol + requiredCaps，主进程能力表比对。
 * 协议高于主进程 = 不能热换（排队等主进程更新）；缺能力 = 可热换但降级明示。 */
function negotiate(decl, mainCaps) {
  const d = decl || {};
  const caps = Array.isArray(mainCaps) ? mainCaps : CAPABILITIES;
  const required = Array.isArray(d.requiredCaps) ? d.requiredCaps : [];
  const missing = required.filter((c) => !caps.includes(c));
  const protocol = Number(d.ipcProtocol) || 1;
  return {
    ok: protocol <= IPC_PROTOCOL,
    protocol,
    mainProtocol: IPC_PROTOCOL,
    degraded: missing.length > 0,
    missing,
  };
}

// 主程序升级后只使用比内置界面更新、协议兼容的热更新包。
function selectRendererPack(cached, bundledVersion) {
  if (!cached || compareVersions(cached.version, bundledVersion) <= 0) return null;
  return negotiate(cached).ok ? cached : null;
}

/** 更新分类：renderer 包更新可热换；asar（主进程）更新排队自然启动。 */
function classifyUpdate(manifest, current) {
  const m = manifest || {};
  const cur = current || {};
  const renderer = (m.renderer && typeof m.renderer.version === 'string')
    ? m.renderer : null;
  const rendererNewer = !!renderer
    && compareVersions(renderer.version, cur.rendererVersion || cur.appVersion || '0') > 0;
  const mainNewer = typeof m.version === 'string'
    && compareVersions(m.version, cur.appVersion || '0') > 0;
  const neg = rendererNewer ? negotiate(renderer) : null;
  const hot = rendererNewer && neg.ok;
  const queue = mainNewer || (rendererNewer && !neg.ok);
  return {
    kind: hot && queue ? 'hot+queue' : hot ? 'hot' : queue ? 'queue' : 'none',
    hot, queue, rendererNewer, mainNewer,
    negotiate: neg,
    degraded: !!(neg && neg.degraded),
    missing: neg ? neg.missing : [],
  };
}

/** 热重载状态快照白名单清洗（视图/分类/语言/滚动/草稿），防脏数据回灌。 */
function sanitizeSnapshot(obj) {
  const o = (obj && typeof obj === 'object') ? obj : {};
  const str = (v, n) => (typeof v === 'string' ? v.slice(0, n || 200) : null);
  const out = {
    view: str(o.view, 40),
    lang: ['zh', 'en', 'ja'].includes(o.lang) ? o.lang : null,
    zoneCat: {},
    scroll: {},
    drafts: {},
    open: null,
    ts: Number(o.ts) || null,
  };
  if (o.zoneCat && typeof o.zoneCat === 'object') {
    for (const [k, v] of Object.entries(o.zoneCat).slice(0, 10)) {
      if (typeof v === 'string') out.zoneCat[String(k).slice(0, 20)] = v.slice(0, 40);
    }
  }
  if (o.scroll && typeof o.scroll === 'object') {
    for (const [k, v] of Object.entries(o.scroll).slice(0, 20)) {
      if (Number.isFinite(Number(v))) out.scroll[String(k).slice(0, 60)] = Math.max(0, Number(v));
    }
  }
  if (o.drafts && typeof o.drafts === 'object') {
    for (const [k, v] of Object.entries(o.drafts).slice(0, 30)) {
      if (typeof v === 'string' && v) out.drafts[String(k).slice(0, 60)] = v.slice(0, 8000);
    }
  }
  if (o.open && typeof o.open === 'object' && typeof o.open.id === 'string') {
    out.open = { kind: o.open.kind === 'dm' ? 'dm' : 'group', id: o.open.id.slice(0, 120) };
  }
  return out;
}

class RendererPackStore {
  constructor(userDataDir) {
    this.dir = path.join(userDataDir, 'renderer-packs');
    this.pointerFile = path.join(this.dir, 'current.json');
  }
  packFile(version) {
    return path.join(this.dir, `renderer-${String(version).replace(/[^0-9A-Za-z.-]/g, '_')}.asar`);
  }
  _readPointer() {
    try {
      const p = JSON.parse(fs.readFileSync(this.pointerFile, 'utf8'));
      return (p && typeof p === 'object') ? p : {};
    } catch { return {}; }
  }
  _writePointer(p) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = this.pointerFile + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(p, null, 2));
    fs.renameSync(tmp, this.pointerFile); // 原子切换指针
  }
  /** 校验 + 落盘暂存（不切换）。校验失败不留坏包。 */
  stage(buf, meta) {
    if (!meta || typeof meta.version !== 'string') return { ok: false, error: 'renderer 包缺 version' };
    if (!verifyBuffer(buf, meta.sha256)) return { ok: false, error: 'renderer 包 sha256 不符，已丢弃' };
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.packFile(meta.version);
    const tmp = file + '.tmp-' + process.pid;
    fsOrig.writeFileSync(tmp, buf);
    fsOrig.renameSync(tmp, file);
    return { ok: true, version: meta.version, file, bytes: buf.length };
  }
  /** 原子激活已暂存包，上一包留作回滚。 */
  activate(meta) {
    const file = this.packFile(meta.version);
    if (!fsOrig.existsSync(file)) return { ok: false, error: 'renderer 包不存在' };
    if (!verifyBuffer(fsOrig.readFileSync(file), meta.sha256)) {
      return { ok: false, error: 'renderer 包 sha256 不符，拒绝激活' };
    }
    const prev = this._readPointer();
    const entry = {
      version: meta.version, sha256: meta.sha256,
      ipcProtocol: Number(meta.ipcProtocol) || 1,
      requiredCaps: Array.isArray(meta.requiredCaps) ? meta.requiredCaps : [],
      notes: meta.notes || '', activatedAt: new Date().toISOString(),
    };
    this._writePointer({ current: entry, previous: prev.current || null });
    return { ok: true, current: entry, previous: prev.current || null };
  }
  /** 当前包（校验文件存在 + sha 一致才算数，坏包回 null 走内置 renderer）。 */
  current() {
    const p = this._readPointer();
    const cur = p.current;
    if (!cur || typeof cur.version !== 'string') return null;
    const file = this.packFile(cur.version);
    try {
      if (!verifyBuffer(fsOrig.readFileSync(file), cur.sha256)) return null;
    } catch { return null; }
    return { ...cur, file, previous: p.previous || null };
  }
  /** 回滚上一包；无上一包则清指针回内置 renderer。 */
  rollback() {
    const p = this._readPointer();
    if (p.previous && typeof p.previous.version === 'string') {
      this._writePointer({ current: p.previous, previous: p.current || null });
      return { ok: true, current: this.current(), rolledBackTo: p.previous.version };
    }
    try { fs.unlinkSync(this.pointerFile); } catch { /* 已无指针 */ }
    return { ok: true, current: null, rolledBackTo: null };
  }
}

module.exports = {
  IPC_PROTOCOL, CAPABILITIES, sha256Hex, verifyBuffer, compareVersions,
  negotiate, classifyUpdate, selectRendererPack, sanitizeSnapshot, RendererPackStore,
};
