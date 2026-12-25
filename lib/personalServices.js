'use strict';
/**
 * lib/personalServices.js — 永汐个人服务扩展·只读先行（2026-12-25，
 * 用户批准「永汐个人服务扩展只读先行（日程/文件/设备），知悉风险」；
 * 设计 DESIGN_P1P3.md §五）。
 *
 * 三面全 L0 只读，只服务属主本人（经 P1 操作目录时沿用令牌+本人
 * AI 绑定校验，成员 AI 无令牌零权限）；写操作（日程建改、文件移动
 * 删除、设备控制）不设 op，L1 另批。个人数据不外发、不进社区面。
 *
 * - 日程：本地 ICS 只读解析。扫描可配置路径（calendarPaths，文件
 *   或目录），未配置时扫应用 userData 与家目录 Documents/Desktop
 *   下的 *.ics。无文件回空状态明示，绝不造假日程。只解析 VEVENT
 *   的 SUMMARY/DTSTART/DTEND/LOCATION，畸形事件跳过并计数，
 *   条数/文件数/单文件大小全截断明示。来源只回文件名不回全路径。
 * - 文件：白名单根（默认家目录 Documents/Desktop/Downloads，可
 *   配置 fileRoots）内只读浏览+按文件名搜索（不读文件内容）。
 *   路径围栏按 realpath 判，软链穿越拒绝并计数；密钥文件/目录
 *   （.env*、*.pem/*.key、id_rsa*、credentials*、.ssh/.aws 等）
 *   不读不显，只回隐藏计数。条数/扫描量截断明示。
 * - 设备：本机节点状态摘要（seq/failures/blocked/最后同步，复用
 *   nodeManager.status() 形状取子集）+ 本机平台/版本。不回端口、
 *   对等、RPC 地址、IP、主机名等拓扑细节。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { isSecretPath } = require('./devTools');

const MAX_ICS_FILES = 20;
const MAX_ICS_BYTES = 2 * 1024 * 1024;
const DEFAULT_EVENT_LIMIT = 100;
const MAX_EVENT_LIMIT = 500;
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
const DEFAULT_SEARCH_LIMIT = 100;
const MAX_SEARCH_LIMIT = 500;
const MAX_SEARCH_SCAN = 5000;
const MAX_SEARCH_DEPTH = 6;
const SKIP_DIRS = new Set(['.git', 'node_modules']);

// 个人面密钥口径比 devTools 更宽：credentials* 全族、.env* 全族、
// 常见密钥目录整目录隐藏。命中只计数，名字与内容都不回。
const PERSONAL_SECRET_RE = [
  /(^|\/)\.env($|\.)/i,
  /\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i,
  /(^|\/)id_(rsa|ed25519|ecdsa|dsa)($|\.)/i,
  /(^|\/)credentials/i,
  /(^|\/)\.(ssh|aws|gnupg|kube|docker)(\/|$)/i,
  /(^|\/)\.(npmrc|netrc|pgpass|git-credentials)$/i,
  /(^|\/)(secret|secrets|token|private[-_]?key)($|\.)/i,
];
function isPersonalSecretPath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  return isSecretPath(p) || PERSONAL_SECRET_RE.some((re) => re.test(p));
}

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
function clampLimit(v, dflt, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return dflt;
  return Math.min(Math.floor(n), max);
}
function cleanField(v, max) {
  return String(v == null ? '' : v)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, ' ').trim().slice(0, max || 200);
}

// ---- ICS 解析（纯函数，夹具可测） ----
// 折行展开（RFC 5545：行首空格/制表是上一行续行）。
function unfoldIcs(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const out = [];
  for (const line of lines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && out.length) {
      out[out.length - 1] += line.slice(1);
    } else out.push(line);
  }
  return out;
}
function unescapeIcs(v) {
  return String(v || '')
    .replace(/\\n/gi, ' ').replace(/\\,/g, ',').replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}
// DTSTART 值：YYYYMMDD（全天）/ YYYYMMDDTHHMMSS（本地）/ ...Z（UTC）。
// 返回 {iso, allDay} 或 null（畸形）。本地时间不猜时区，原样标注。
function parseIcsDate(raw) {
  const v = String(raw || '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (m) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) return null;
    return { iso: `${m[1]}-${m[2]}-${m[3]}`, allDay: true };
  }
  m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (!m) return null;
  const [, y, mo, da, h, mi, s, z] = m;
  if (+mo < 1 || +mo > 12 || +da < 1 || +da > 31 || +h > 23 || +mi > 59 || +s > 60) return null;
  const base = `${y}-${mo}-${da}T${h}:${mi}:${s}`;
  return { iso: z ? base + 'Z' : base, allDay: false };
}
function parseIcs(text, limit) {
  const cap = clampLimit(limit, DEFAULT_EVENT_LIMIT, MAX_EVENT_LIMIT);
  const events = [];
  let malformed = 0;
  let total = 0;
  let cur = null;
  for (const line of unfoldIcs(text)) {
    const t = line.trim();
    if (t === 'BEGIN:VEVENT') { cur = {}; continue; }
    if (t === 'END:VEVENT') {
      if (!cur) { malformed += 1; continue; }
      total += 1;
      const start = parseIcsDate(cur.DTSTART);
      const summary = cleanField(unescapeIcs(cur.SUMMARY), 200);
      if (!start || !summary) { malformed += 1; cur = null; continue; }
      const end = cur.DTEND ? parseIcsDate(cur.DTEND) : null;
      if (cur.DTEND && !end) malformed += 1; // 结束时间畸形：事件保留、计数明示
      events.push({
        summary,
        start: start.iso,
        end: end ? end.iso : null,
        allDay: start.allDay,
        location: cur.LOCATION ? cleanField(unescapeIcs(cur.LOCATION), 200) : null,
      });
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = t.indexOf(':');
    if (idx <= 0) continue;
    const name = t.slice(0, idx).split(';')[0].toUpperCase();
    if (['SUMMARY', 'DTSTART', 'DTEND', 'LOCATION'].includes(name) && cur[name] === undefined) {
      cur[name] = t.slice(idx + 1);
    }
  }
  if (cur) malformed += 1; // 未闭合 VEVENT
  events.sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return {
    events: events.slice(0, cap),
    total,
    malformed,
    truncated: events.length > cap,
  };
}

class PersonalServices {
  /**
   * @param {object} opts
   * @param {string} [opts.homeDir] 家目录（默认 os.homedir()）
   * @param {string} [opts.userDataDir] 应用 userData（扫 calendar*.ics）
   * @param {string[]} [opts.calendarPaths] 可配置 ICS 文件/目录清单
   * @param {string[]} [opts.fileRoots] 可配置文件白名单根（绝对路径）
   * @param {() => object|null} [opts.getNodeStatus] nodeManager.status()
   * @param {string} [opts.appVersion] 桌面版本（设备面展示）
   * @param {string} [opts.platform] 测试注入平台名
   */
  constructor(opts) {
    const o = opts || {};
    this.homeDir = o.homeDir || os.homedir();
    this.userDataDir = o.userDataDir || null;
    this.calendarPaths = Array.isArray(o.calendarPaths) && o.calendarPaths.length
      ? o.calendarPaths.map(String) : null;
    this.fileRoots = Array.isArray(o.fileRoots) && o.fileRoots.length
      ? o.fileRoots.map(String)
      : ['Documents', 'Desktop', 'Downloads'].map((n) => path.join(this.homeDir, n));
    this.getNodeStatus = o.getNodeStatus || null;
    this.appVersion = o.appVersion || null;
    this.platform = o.platform || process.platform;
    this.arch = o.arch || process.arch;
  }

  // ---- 日程（L0） ----
  _icsCandidates() {
    const files = [];
    let truncated = false;
    const pushFile = (p) => {
      if (files.length >= MAX_ICS_FILES) { truncated = true; return; }
      files.push(p);
    };
    const scanDir = (dir, pattern) => {
      let names;
      try { names = fs.readdirSync(dir); } catch { return; }
      for (const name of names.sort()) {
        if (pattern.test(name)) pushFile(path.join(dir, name));
      }
    };
    if (this.calendarPaths) {
      for (const p of this.calendarPaths) {
        let st = null;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.isDirectory()) scanDir(p, /\.ics$/i);
        else if (/\.ics$/i.test(p)) pushFile(p);
      }
    } else {
      if (this.userDataDir) scanDir(this.userDataDir, /^calendar.*\.ics$/i);
      scanDir(path.join(this.homeDir, 'Documents'), /\.ics$/i);
      scanDir(path.join(this.homeDir, 'Desktop'), /\.ics$/i);
    }
    return { files, truncated };
  }

  scheduleList(opts) {
    const limit = clampLimit(opts && opts.limit, DEFAULT_EVENT_LIMIT, MAX_EVENT_LIMIT);
    const { files, truncated: filesTruncated } = this._icsCandidates();
    if (!files.length) {
      return {
        available: true, empty: true, events: [], total: 0, malformed: 0,
        truncated: false, sources: [],
        note: '未找到本地日历文件（.ics）。把日历导出为 .ics 放到 Documents，或配置 calendarPaths 后再看；这里不造假日程。',
      };
    }
    const all = [];
    const sources = [];
    let malformed = 0;
    let skippedOversize = 0;
    for (const file of files) {
      let text;
      try {
        const st = fs.statSync(file);
        if (st.size > MAX_ICS_BYTES) { skippedOversize += 1; continue; }
        text = fs.readFileSync(file, 'utf8');
      } catch { continue; }
      const r = parseIcs(text, MAX_EVENT_LIMIT);
      malformed += r.malformed;
      sources.push({ name: path.basename(file), events: r.events.length, malformed: r.malformed });
      all.push(...r.events);
    }
    all.sort((a, b) => String(a.start).localeCompare(String(b.start)));
    return {
      available: true,
      empty: all.length === 0,
      events: all.slice(0, limit),
      total: all.length,
      malformed,
      skippedOversize,
      truncated: filesTruncated || all.length > limit,
      sources,
      note: all.length === 0 ? '找到了日历文件，但没有可解析的日程（畸形条目已跳过计数）。' : null,
    };
  }

  // ---- 文件（L0） ----
  roots() {
    return this.fileRoots.map((root) => {
      let exists = false;
      try { exists = fs.statSync(root).isDirectory(); } catch { exists = false; }
      return { id: path.basename(root), exists };
    });
  }
  _resolveRoot(rootId) {
    const roots = this.fileRoots;
    let root = null;
    if (!rootId) root = roots[0];
    else root = roots.find((r) => path.basename(r) === String(rootId)) || null;
    if (!root) {
      throw coded('PERSONAL_ROOT', '文件根不在白名单内，已拒绝。可用根：'
        + roots.map((r) => path.basename(r)).join('、'));
    }
    let rootReal;
    try { rootReal = fs.realpathSync(root); } catch {
      throw coded('PERSONAL_ROOT', '白名单根不存在或不可读：' + path.basename(root));
    }
    return { root, rootReal, id: path.basename(root) };
  }
  // rel 围栏：相对路径、realpath 必须在根内（软链穿越拒绝）。
  _fence(rootReal, rel) {
    const clean = String(rel == null || rel === '' ? '.' : rel).replace(/\\/g, '/');
    if (clean.length > 512 || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)
      || clean.split('/').some((s) => s === '..')) {
      throw coded('PERSONAL_FENCE', '路径在个人文件白名单之外，已拒绝：' + clean);
    }
    if (clean !== '.' && isPersonalSecretPath(clean)) {
      throw coded('PERSONAL_SECRET', '密钥文件不读不显，已拒绝（只计隐藏数）。');
    }
    const target = path.resolve(rootReal, clean);
    let real;
    try { real = fs.realpathSync(target); } catch {
      throw coded('PERSONAL_NOT_FOUND', '路径不存在：' + clean);
    }
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw coded('PERSONAL_FENCE', '路径经软链穿越到白名单之外，已拒绝：' + clean);
    }
    return { target: real, rel: path.relative(rootReal, real).split(path.sep).join('/') || '.' };
  }

  filesList(opts) {
    const o = opts || {};
    const limit = clampLimit(o.limit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
    const { rootReal, id } = this._resolveRoot(o.root);
    const { target, rel } = this._fence(rootReal, o.rel);
    let st;
    try { st = fs.statSync(target); } catch {
      throw coded('PERSONAL_NOT_FOUND', '路径不存在：' + rel);
    }
    if (!st.isDirectory()) {
      throw coded('PERSONAL_NOT_DIR', '不是目录，只读浏览只列目录：' + rel);
    }
    let names;
    try { names = fs.readdirSync(target, { withFileTypes: true }); } catch {
      throw coded('PERSONAL_NOT_FOUND', '目录不可读：' + rel);
    }
    let hiddenSecrets = 0;
    let rejectedSymlinks = 0;
    const entries = [];
    for (const e of names) {
      const childRel = rel === '.' ? e.name : rel + '/' + e.name;
      if (isPersonalSecretPath(childRel) || isPersonalSecretPath(e.name)) {
        hiddenSecrets += 1;
        continue;
      }
      const childAbs = path.join(target, e.name);
      if (e.isSymbolicLink()) {
        let real = null;
        try { real = fs.realpathSync(childAbs); } catch { real = null; }
        if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep))) {
          rejectedSymlinks += 1; // 穿越/断链：拒绝且不显名，只计数
          continue;
        }
      }
      let size = null;
      let mtime = null;
      let isDir = e.isDirectory();
      try {
        const cst = fs.statSync(childAbs);
        isDir = cst.isDirectory();
        if (!isDir) size = cst.size;
        mtime = cst.mtime.toISOString();
      } catch { /* 条目竞态消失：保留名字，大小未知 */ }
      entries.push({
        name: e.name, rel: childRel, dir: isDir,
        symlink: e.isSymbolicLink(), size, mtime,
      });
    }
    entries.sort((a, b) => (Number(b.dir) - Number(a.dir)) || a.name.localeCompare(b.name));
    return {
      available: true, root: id, roots: this.roots(), rel,
      entries: entries.slice(0, limit),
      total: entries.length,
      truncated: entries.length > limit,
      hiddenSecrets, rejectedSymlinks,
      note: hiddenSecrets || rejectedSymlinks
        ? '密钥条目与穿越软链不显示，只回计数。' : null,
    };
  }

  // 按文件名搜索（不读内容，防内容泄漏面）。有界扫描，截断明示。
  filesSearch(opts) {
    const o = opts || {};
    const query = cleanField(o.query, 200);
    if (!query) throw coded('PERSONAL_BAD_QUERY', '搜索词不能为空。');
    const limit = clampLimit(o.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
    const needle = query.toLowerCase();
    const hits = [];
    let scanned = 0;
    let hiddenSecrets = 0;
    let rejectedSymlinks = 0;
    let skippedDirs = 0;
    let truncated = false;
    const walk = (rootId, rootReal, abs, rel, depth) => {
      if (truncated || hits.length >= limit) { truncated = true; return; }
      let names;
      try { names = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
      names.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of names) {
        if (scanned >= MAX_SEARCH_SCAN) { truncated = true; return; }
        scanned += 1;
        const childRel = rel === '.' ? e.name : rel + '/' + e.name;
        if (isPersonalSecretPath(childRel) || isPersonalSecretPath(e.name)) {
          hiddenSecrets += 1;
          continue;
        }
        const childAbs = path.join(abs, e.name);
        if (e.isSymbolicLink()) {
          let real = null;
          try { real = fs.realpathSync(childAbs); } catch { real = null; }
          if (!real || (real !== rootReal && !real.startsWith(rootReal + path.sep))) {
            rejectedSymlinks += 1;
            continue;
          }
          // 根内软链只按名字命中，不跟随展开（防环）。
          if (e.name.toLowerCase().includes(needle) && hits.length < limit) {
            hits.push({ root: rootId, rel: childRel, name: e.name, dir: false, symlink: true, size: null });
          }
          continue;
        }
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) { skippedDirs += 1; continue; }
          if (e.name.toLowerCase().includes(needle) && hits.length < limit) {
            hits.push({ root: rootId, rel: childRel, name: e.name, dir: true, symlink: false, size: null });
          }
          if (depth < MAX_SEARCH_DEPTH) walk(rootId, rootReal, childAbs, childRel, depth + 1);
          else truncated = true;
          if (hits.length >= limit) { truncated = true; return; }
          continue;
        }
        if (e.name.toLowerCase().includes(needle) && hits.length < limit) {
          let size = null;
          try { size = fs.statSync(childAbs).size; } catch { /* 竞态 */ }
          hits.push({ root: rootId, rel: childRel, name: e.name, dir: false, symlink: false, size });
        }
        if (hits.length >= limit) { truncated = true; return; }
      }
    };
    for (const root of this.fileRoots) {
      let rootReal;
      try { rootReal = fs.realpathSync(root); } catch { continue; }
      walk(path.basename(root), rootReal, rootReal, '.', 0);
      if (truncated && scanned >= MAX_SEARCH_SCAN) break;
    }
    return {
      available: true, query, hits, total: hits.length,
      scanned, truncated, hiddenSecrets, rejectedSymlinks, skippedDirs,
      note: '只按文件名搜索，不读文件内容；密钥条目与穿越软链不显示，只回计数。',
    };
  }

  // ---- 设备（L0） ----
  devicesStatus() {
    const base = {
      available: true,
      platform: this.platform,
      arch: this.arch,
      appVersion: this.appVersion,
      node: null,
      note: null,
    };
    let st = null;
    try { st = this.getNodeStatus ? this.getNodeStatus() : null; } catch { st = null; }
    if (!st) {
      base.note = '本机节点状态未接线或未初始化；只回平台与版本，不造假节点数据。';
      return base;
    }
    // 兼容两种形状：nodeManager.status() 全量 / main 注入的摘要。
    const upload = st.upload || {};
    const pull = st.pull || {};
    const failures = (Number(upload.failures) || 0) + (Number(pull.failures) || 0);
    base.node = {
      state: st.state || null,
      enabled: !!st.enabled,
      seq: upload.lastUploadedSeq != null ? upload.lastUploadedSeq
        : (st.seq != null ? st.seq : null),
      failures,
      blocked: !!(upload.blocked || st.blockedReason),
      lastSyncAt: st.lastSyncAt || upload.lastUploadAt || null,
      lastSyncOk: st.lastSyncOk != null ? !!st.lastSyncOk : null,
      headers: st.headers != null ? st.headers : null,
      pending: upload.pending != null ? upload.pending
        : (st.uploadPending != null ? st.uploadPending : null),
      chainOk: upload.chainOk != null ? !!upload.chainOk
        : (st.chainOk != null ? !!st.chainOk : null),
    };
    return base;
  }
}

module.exports = {
  PersonalServices, parseIcs, parseIcsDate, isPersonalSecretPath,
  MAX_ICS_FILES, MAX_ICS_BYTES, MAX_SEARCH_SCAN,
};
