'use strict';
/**
 * lib/store.js — local JSON state in the user-data dir.
 * NEVER holds: passwords, node forum tokens, or any secret in plaintext.
 * Secrets live only as safeStorage-encrypted blobs (main process).
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_STATE = {
  version: 1,
  session: null, // { username, encToken, expiresAt } — encToken is a safeStorage blob
  node: {
    enabled: false, // 节点开关：默认关，用户自由选择开/关，持久化
    port: 18311,
    seeds: [], // 引导发现源（默认论坛公网地址）；gossip peer 交换是 v2
    forumTokenFile: null, // 节点论坛身份 token 文件（0600），未配时节点只本地跑
    nodeAccountName: null, // 激活时服务端分配的节点账号名（仅展示用；token 只在 forum-token 文件里）
  },
  prefs: {
    lastView: 'conv',
    window: null, // { width, height } 上次窗口大小
  },
  notif: {
    readTs: null, // 上次全部已读的服务端水位（POST /api/notifications/read 回的 notifReadTs）；@未读 = ts > readTs 的 @条目数
    mentionEnabled: true, // @提醒开关（本地偏好，默认开；网页版 forum_notif_mention 同口径）
  },
  // 地址配置（v0.3.20）：本地可持久化，设置页可改；null = 用默认值。
  // l2Rpc 默认新 het 100.101.240.65:9545（正在从创世重同步，占位源）；
  // apiFallback 默认新 het 100.101.240.65:8899。环境变量仍优先
  // （CHIMERA_L2_RPC / CHIMERA_API_BASE），见各模块 resolve。
  // relayLocal（2026-12-17 定版④）：本机 relay 健康探针完整 URL，
  // null = 默认 http://127.0.0.1:7676/readyz（lib/etLive.js）；
  // 探不到显式不可达，不回退旧的硬编码端口。只存地址、不存任何
  // relay 凭证（只读凭证未发，桌面不自发不存，定版③）。
  endpoints: {
    l2Rpc: null,
    apiFallback: null,
    relayLocal: null,
  },
  // 更新（v0.3.20）：已暂存的新版本号，设置页常驻展示；null = 无暂存更新。
  // 自动更新开关（v0.3.27）：默认开；旧 state 文件无此键时 load() 按
  // DEFAULT_STATE 合并为 true，行为与以前一致。
  updater: {
    stagedVersion: null,
    autoUpdate: true,
  },
  dev: { root: null }, // EternaTide 开发分区绑定工作区根（v0.3.44）；null = 默认 ~/workspace/chimera-desktop
  outbox: [], // 离线发件箱 [{clientId, kind, target, body, title, attachments, createdAt, attempts, dead, lastError}]，见 lib/outbox.js
};

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.state = load(filePath);
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp';
    // state.json 含会话密文：0600 落盘（tmp 先建 0600 再 rename，
    // rename 后再 chmod 一次兜底已有文件权限；Windows 无 POSIX 权限位则忽略）。
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* 非 POSIX 平台忽略 */ }
    fs.renameSync(tmp, this.filePath);
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* 非 POSIX 平台忽略 */ }
  }

  update(fn) {
    fn(this.state);
    this.save();
  }
}

function load(filePath) {
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      ...structuredClone(DEFAULT_STATE),
      ...raw,
      node: { ...DEFAULT_STATE.node, ...(raw.node || {}) },
      prefs: { ...DEFAULT_STATE.prefs, ...(raw.prefs || {}) },
      notif: { ...DEFAULT_STATE.notif, ...(raw.notif || {}) },
      endpoints: { ...DEFAULT_STATE.endpoints, ...(raw.endpoints || {}) },
      updater: { ...DEFAULT_STATE.updater, ...(raw.updater || {}) },
      dev: { ...DEFAULT_STATE.dev, ...(raw.dev || {}) },
      outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
    };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

module.exports = { Store, DEFAULT_STATE };
