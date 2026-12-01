'use strict';
/**
 * lib/outbox.js — 离线发件箱（v0.3.15）：纯桌面端本地逻辑。
 *
 * 规则（用户 2026-11-26 定“断网自动发”）：
 *  - 只有“网络层失败（无 HTTP 响应）”的发送才入箱。HTTP 错（含 500）
 *    原样抛给用户——POST 可能已落库，重发会重复。
 *  - 每条入箱消息带客户端唯一 id（ob- + randomUUID）；发送成功即删条目，
 *    删了就不会重发；同 clientId 重复入箱直接丢弃。
 *  - 发送中（_inFlight）防并发重发：flush 单航班 + 逐条串行 + 发送中
 *    的条目跳过；discard 也不删发送中的条目。
 *  - flush 逐条按序发：网络错即停（后面的也发不出去，留待下次触发）；
 *    HTTP 错是永久失败，标 dead 继续下一条（dead 条目不再自动重试，
 *    用户可在界面上逐条重试或丢弃）；例外：401/403 不标 dead、保持
 *    pending 并停表（会话问题，不是消息问题），409 视为已落库成功、
 *    直接删条目（上次发送其实成功了，只是回包丢了）。
 *  - 条数上限 100 条：超了先清最旧死信，仍超再丢最旧待发。
 *  - 触发点（主进程）：实时流重连成功时 + 有待发条目时的 60 秒定时器。
 *  - 草稿与发件箱是两回事：草稿是没发出去的文字（渲染进程 localStorage，
 *    关应用不自动发），发件箱是已提交待发送的消息（这里）。别混在一起。
 */
const crypto = require('node:crypto');
const { ForumApiError } = require('./forumClient');

// 发件箱条数上限（v0.3.20）：超了先清最旧的死信，仍超再丢最旧的待发
// （丢待发是最后手段，丢之前记 lastError 说明原因；无界增长会把
// state.json 越写越大，旧手机/弱盘顶不住）。
const MAX_OUTBOX_ENTRIES = 100;

function createClientId() {
  return 'ob-' + crypto.randomUUID();
}

// 网络层失败 = 不是 ForumApiError（服务端已响应、带 status 的都是 HTTP 错）。
function isNetworkError(err) {
  return !(err instanceof ForumApiError);
}

class Outbox {
  /**
   * @param {object} opts { store, send, onChange }
   *   store：lib/store 的 Store 实例（state.outbox 持久化）。
   *   send：async (entry) => 实际发送（ForumClient 调法）；成功 resolve，失败 throw。
   *   onChange：(status) => 每次变动后回调（主进程推给渲染进程）。
   */
  constructor(opts = {}) {
    this.store = opts.store || null;
    this.send = opts.send || null;
    this.onChange = opts.onChange || null;
    this._flushing = false;
    this._inFlight = new Set();
  }

  get entries() {
    return this.store ? (this.store.state.outbox || []) : [];
  }

  status() {
    const list = this.entries;
    return {
      pending: list.filter((e) => !e.dead).length,
      failed: list.filter((e) => e.dead).length,
      total: list.length,
      entries: list.map((e) => ({ ...e })),
    };
  }

  _save() {
    if (this.store) this.store.save();
  }

  _emit() {
    if (this.onChange) {
      try { this.onChange(this.status()); } catch { /* 推送失败不挡发件箱本身 */ }
    }
  }

  enqueue(entry) {
    const item = {
      clientId: entry.clientId || createClientId(),
      kind: entry.kind,
      target: entry.target || {},
      body: entry.body || '',
      title: entry.title || '',
      attachments: Array.isArray(entry.attachments) ? entry.attachments : [],
      createdAt: entry.createdAt || new Date().toISOString(),
      attempts: 0,
      dead: false,
      lastError: null,
    };
    const list = this.entries;
    const dup = list.find((e) => e.clientId === item.clientId);
    if (dup) return dup;
    list.push(item);
    // 超上限：先丢最旧的死信（已失败，不会自动发），仍超再丢最旧的待发。
    while (list.length > MAX_OUTBOX_ENTRIES) {
      const deadIdx = list.findIndex((e) => e.dead);
      const dropIdx = deadIdx >= 0 ? deadIdx : 0;
      const dropped = list.splice(dropIdx, 1)[0];
      if (dropped && !dropped.dead) dropped.lastError = '发件箱已满，最旧的待发条目被丢弃';
    }
    this._save();
    this._emit();
    return item;
  }

  discard(clientId) {
    if (this._inFlight.has(clientId)) return false;
    const list = this.entries;
    const idx = list.findIndex((e) => e.clientId === clientId);
    if (idx < 0) return false;
    list.splice(idx, 1);
    this._save();
    this._emit();
    return true;
  }

  // 一键清空死信（v0.3.20）：只清 dead 条目，待发的不动；发送中的不碰。
  clearDead() {
    const list = this.entries;
    let n = 0;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].dead && !this._inFlight.has(list[i].clientId)) {
        list.splice(i, 1);
        n += 1;
      }
    }
    if (n > 0) { this._save(); this._emit(); }
    return n;
  }

  // 逐条重试死信（v0.3.20）：只把 dead 摘掉并立即 flush 一次；沿用原
  // clientId（服务端按它去重），不造新条目。返回 false = 没有这条 / 在发。
  async retry(clientId) {
    const list = this.entries;
    const entry = list.find((e) => e.clientId === clientId);
    if (!entry || !entry.dead || this._inFlight.has(clientId)) return false;
    entry.dead = false;
    entry.lastError = null;
    this._save();
    this._emit();
    await this.flush();
    return true;
  }

  async flush() {
    if (this._flushing || !this.send) return { flushed: 0, kept: this.entries.length, skipped: true };
    this._flushing = true;
    let flushed = 0;
    try {
      for (const entry of this.entries.slice()) {
        if (entry.dead) continue;
        if (this._inFlight.has(entry.clientId)) continue;
        this._inFlight.add(entry.clientId);
        try {
          entry.attempts += 1;
          await this.send(entry);
          const list = this.entries;
          const idx = list.findIndex((e) => e.clientId === entry.clientId);
          if (idx >= 0) list.splice(idx, 1);
          flushed += 1;
          this._save();
        } catch (err) {
          if (err instanceof ForumApiError) {
            // 409 = 服务端已落库（上次发送其实成功了，只是回包丢了）：
            // 视为成功删条目，不标 dead、不重发。
            if (err.status === 409) {
              const list = this.entries;
              const idx = list.findIndex((e) => e.clientId === entry.clientId);
              if (idx >= 0) list.splice(idx, 1);
              flushed += 1;
              this._save();
              continue;
            }
            // 401/403 = 会话死了或没权限：不是这条消息的问题，标 dead
            // 会让用户误以为消息本身有错；保持 pending 并停表（后面的
            // 也发不出去），等会话恢复后下次 flush 再发。
            if (err.status === 401 || err.status === 403) {
              entry.lastError = err.message || `HTTP ${err.status}`;
              this._save();
              break;
            }
            entry.dead = true;
            entry.lastError = err.message || `HTTP ${err.status}`;
            this._save();
          } else {
            this._save();
            break;
          }
        } finally {
          this._inFlight.delete(entry.clientId);
        }
      }
    } finally {
      this._flushing = false;
      this._emit();
    }
    return { flushed, kept: this.entries.length, skipped: false };
  }
}

module.exports = { Outbox, createClientId, isNetworkError, MAX_OUTBOX_ENTRIES };
