'use strict';
/**
 * lib/nodeManager.js — Chimera 桌面端内置轻节点（漂流节点 v2：同步 + 上传）。
 *
 * 依据：漂流节点规则草案 ETERNA_DRIFT_NODE_RULES_20261122_DRAFT.md
 * （v0.2 §5-3，草案待批）与公开节点仓库 lwher200-arch/eterna-node。
 *
 * 档位（草案 §二，三档逐级升，不设出块档）：
 *   - sync-upload（当前档，v2 实现）：同步副本 + 把副本头传回论坛，
 *     对外提供只读查询，无验证义务。
 *   - validator（验证/见证）：达到每周定额验证后升档 —— 须服务端配额。
 *   - 出块：永不由漂流节点做（sequencer 单点出块，v0.2 §3 已定）。
 *
 * v2 能真实做的事：
 *   1. 本地只读副本服务：127.0.0.1:<port> 上的 HTTP 只读接口
 *      （/health /headers /peers /status），供本机其他工具查询。
 *   2. 同步循环：从公开可读的论坛接口拉社区事件头（/api/health 计数
 *      快照 + SSE 事件 seq），逐条做哈希链记录进本地 replica/headers.jsonl
 *      （只存哈希 + 元数据 + 状态，原始文本不上节点——脱敏硬约束）。
 *      每条头带持久单调 seq（从文件尾行续接，轮转不断号）。
 *   3. 上传：每次同步后把 lastUploadedSeq 之后的新头 POST 到论坛
 *      /api/node/headers（X-AI-Token 节点身份，0600 文件）；服务端验链
 *      连续性与自哈希后回 ack（accepted / lastSeq）。失败记数并指数
 *      退避（30s 起，10 分钟封顶）。v0.3.28 fail-closed：上传撞 409 一律
 *      停传（只记日志、写 CONFLICT 标记，等人工处理），永不删链、永不
 *      从 seq=1 重传、永不自动重基（自动重基已删；它曾三次清空服务端链）。
 *      传输出错（非 409）后仍先问服务端实际收到了多少
 *      （_reconcileWithServer）：ack 丢了但服务端已存下且哈希一致时认领
 *      服务端头继续，不重发、不重基；真分叉同样停传。token 文件必须在
 *      nodeDir 内（构造即校验，测试 profile 绝不能读 live token）。
 *   4. 链自检：启动时全量验本地链（逐行 prevHash 衔接 + 自哈希重算 +
 *      seq 连续）；断了先只修一种情况——最后一行是写一半的残行且尚未
 *      上传，截掉重验；修不好就告警、把坏文件移旁
 *      （headers.jsonl.corrupt-<ts>）、停传写 CONFLICT 标记，绝不从创世
 *      重起新链（那会发创世包、清空服务端链）。另见启动链尾校验（第 9 条）。
 *   5. 副本头轮转：headers.jsonl 上限 10000 行（约 2.7MB），超了只留最新，
 *      哈希链不断；启动只读一次文件、只解析尾行，不再全量解析。
 *   6. 链头核对：L2 RPC 可达时（尾网新 het 副本）记录块高与块哈希，
 *      高度只许单调涨，回退即告警；不可达时如实报“链头不可达”，
 *      不伪造同步状态。v0.3.20：默认 RPC（新 het 100.101.240.65:9545）
 *      正在从创世全量重同步，是占位源、长期大幅落后——面板显示该头时
 *      必须标“同步中/大幅落后，仅供参考”，且 L2 头永不作为链头核对的
 *      通过依据（核对只认本地哈希链自检与服务端 ack，不认 L2 头）。
 *   7. peer 缓存：本地 peers.json 持久化；gossip 换 peer 是 v2
 *      （服务端今天没有 gossip 端点，不假装已通）。
 *   8. 论坛心跳：仅当用户配了节点 forum token（0600 文件）时才向
 *      /api/heartbeat 上报；没配时节点只本地跑，不认领身份，
 *      UI 如实显示“未绑定论坛身份”。
 *      v0.3.32：心跳补发结构化块高（l2_height / reported_ts /
 *      node_version，l2Head 新鲜时才发）——服务端采样
 *      node_height_samples.jsonl 只在心跳带 l2_height 时才写。
 *   9. 启动链尾校验（v0.3.28）：启动时拿本地链尾跟服务端对一遍
 *      （_verifyAgainstServer）：一致才传；游标落后但链能续上时只纠正
 *      游标（不动链）；其余对不上一律停传。拉不到服务端状态时跳过校验，
 *      409 处理为后备。
 *   10. SSE 缺口断点续拉：主进程收到 RealtimeClient 的 'gap' 事件时
 *      立即调 syncOnce() 重拉一次（main.js 接线），不等待 30 秒周期。
 *   11. 拉取同步（v0.3.64）：每个同步周期用节点 token 周期拉取
 *      GET /api/node/sync?cursor=&limit=（只哈希元数据条目），落盘
 *      replica/sync-items.jsonl 后 POST /api/node/sync/ack
 *      {cursor,count,digest} 确认；游标持久化在 sync-state.json，
 *      失败指数退避（30s 起、10 分钟封顶），ack 失败不推进游标、
 *      下轮重拉按 seq 去重。条目只留白名单字段，正文类字段永不落盘。
 *
 * v2 明确不做的事（须服务端/网络侧配合，见 ARCHITECTURE.md §节点）：
 *   - 完整 op-geth + op-node 验证器（Eterna Desktop 那套重节点）：
 *     需要 L1 RPC 授权（授予方式未定：尾网邀请/公开端点/快照导入），
 *     Windows 下要走 WSL2，二进制须 Go 编译 —— 不在本应用内启动。
 *   - gossip peer 交换、验证/见证升档、互评打分：须服务端端点。
 *
 * 开关：node.enabled 持久化在 store（默认关）。开 → start() 真的起
 * 服务（监听端口 + 同步循环）；关 → stop() 干净停掉（清定时器、
 * 关 HTTP server、等在途请求排空），不留后台进程。v2 全是主进程内
 * 服务，无子进程可遗留；stop 后端口即释放，可用端口探针验证。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// 桌面版本号（心跳 node_version 用）：读包内 package.json，读不到为 null。
let PKG_VERSION = null;
try { PKG_VERSION = require('../package.json').version || null; } catch { PKG_VERSION = null; }

const DEFAULT_PORT = 18311;
const SYNC_INTERVAL_MS = 30000;
const MAX_HEADERS_LINES = 10000; // 副本头上限：约 2.7MB，超了轮转只留最新
const ROTATE_SLACK_LINES = 1000; // 超上限 1000 行才轮转一次，避免每次同步都重写
const UPLOAD_BATCH_MAX = 100; // 每批最多上传 100 条头（服务端同上限）
const UPLOAD_BACKOFF_BASE_MS = 30000; // 上传失败退避起点 30 秒
const UPLOAD_BACKOFF_MAX_MS = 600000; // 上传失败退避封顶 10 分钟
const PULL_PAGE_MAX = 100; // 拉取同步每页上限（服务端同口径）
const PULL_PAGES_PER_CYCLE = 10; // 单周期最多连拉页数（追赶积压不霸占周期）
const PULL_BACKOFF_BASE_MS = 30000; // 拉取失败退避起点 30 秒
const PULL_BACKOFF_MAX_MS = 600000; // 拉取失败退避封顶 10 分钟
const MAX_SYNC_ITEMS_LINES = 20000; // 拉取条目落盘上限，超了只留最新
// 拉取条目白名单字段（只哈希元数据）：服务端将来多给字段也不落盘，
// 正文/标题类内容永不进节点副本（脱敏硬约束）。
const SYNC_ITEM_FIELDS = ['seq', 'type', 'ts', 'zones', 'ref', 'actor', 'groupHash', 'board', 'hash'];
// L2 RPC 默认地址：尾网新 het 副本（100.101.240.65:9545）。v0.3.20：
// 旧 het（100.79.244.3:9545）已死；新 het 正在从创世全量重同步，
// 是占位源、长期大幅落后——只作参考显示，永不作链头核对依据。
// 优先级：CHIMERA_L2_RPC 环境变量 > 设置页存的地址 > 默认。
// 公网机器上不可达是预期情况，如实报“链头不可达”，不伪造。
const DEFAULT_L2_RPC = 'http://100.101.240.65:9545';

/** L2 RPC 地址解析：CHIMERA_L2_RPC 优先，其次 stored（设置页持久化），最后默认。 */
function resolveL2Rpc(stored) {
  const env = (process.env.CHIMERA_L2_RPC || '').trim();
  if (env) return env;
  const s = String(stored || '').trim();
  return s || DEFAULT_L2_RPC;
}

const STATES = ['off', 'starting', 'running', 'stopping', 'error'];

function sha256hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function canonical(obj) {
  return JSON.stringify(obj, Object.keys(obj).sort());
}

class NodeManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.nodeDir  本地节点数据目录（副本、peer 缓存、日志）
   * @param {string} opts.apiBase  论坛 API 根地址
   * @param {object} opts.config   { enabled, port, seeds, forumTokenFile }
   * @param {function} opts.onLog  (line) => void 日志回调
   */
  constructor(opts = {}) {
    super();
    this.nodeDir = opts.nodeDir;
    this.apiBase = String(opts.apiBase || 'https://forum.coldhao.win').replace(/\/$/, '');
    this.config = {
      enabled: false,
      port: DEFAULT_PORT,
      seeds: opts.config?.seeds || [this.apiBase],
      forumTokenFile: opts.config?.forumTokenFile || null,
      ...(opts.config || {}),
    };
    // v0.3.10 (d) token 隔离 guard：token 文件必须在节点数据目录内。
    // 测试 profile 绝不能读 live token（R3：v0.3.6 验收 profile 抄了 live
    // state.json，空链 + live token 发 seq-1 创世，服务端按设计清链）。
    // 主进程已改为按 userData 派生 token 路径；这里是最后一道显性防线：
    // 配错了就大声失败（构造即抛），而不是悄悄用别人的 token 上传。
    if (this.config.forumTokenFile && this.nodeDir) {
      const tokenAbs = path.resolve(this.config.forumTokenFile);
      const dirAbs = path.resolve(this.nodeDir);
      if (tokenAbs !== dirAbs && !tokenAbs.startsWith(dirAbs + path.sep)) {
        // v0.3.13：错误码化（渲染层过字典翻译）；code 挂在 error 上。
        const e = new Error(
          `ERR_NODE_TOKEN_OUTSIDE_DIR: ${this.config.forumTokenFile} 不在 ${this.nodeDir} 下`,
        );
        e.code = 'ERR_NODE_TOKEN_OUTSIDE_DIR';
        throw e;
      }
    }
    this.onLog = opts.onLog || (() => {});
    this.bugLog = opts.bugLog || null; // v0.3.29：关键失败进 bug.log（无则只写 node.log）
    this.state = 'off';
    this.tier = 'sync-upload';
    this.startedAt = null;
    this.lastSyncAt = null;
    this.lastSyncOk = null;
    this.lastError = null;
    this.headersCount = 0;
    this.l2Head = null; // { height, hash, at } | null（不可达时为 null）
    // v0.3.20：L2 头可信度。l2Syncing = 实测块高在快速追赶（两次同步间
    // 增速远超正常出块速度，说明源节点自己还在同步）；l2Placeholder =
    // 当前用的就是默认占位源（新 het，正在从创世重同步）。任一成立时
    // 面板必须标“同步中/大幅落后，仅供参考”，且不作链头核对依据。
    this.l2Syncing = false;
    this._l2PrevHeight = null;
    this._l2PrevAt = 0;
    this._logLinesSinceRotateCheck = 0;
    this.peers = [];
    // 上传游标（持久化在 nodeDir/upload-state.json，轮转与重启都不丢）：
    // lastUploadedSeq = 服务端已 ack 的最大 seq；lastUploadAt = 最近成功
    // 上传时间；uploadFailures = 连续失败数（退避用）；chainOk = 启动自检结果。
    this.lastUploadedSeq = 0;
    this.lastUploadAt = null;
    this.uploadFailures = 0;
    this.chainOk = true;
    this._nextSeq = 1; // 下一条头的 seq：从文件尾行续接（_loadHead 里定）
    this._nextUploadAt = 0; // 下次允许上传的时间戳（退避门）
    this._lastRebaseAt = 0; // 历史字段：只读不写（自动重基已删，v0.3.28）
    this._blockedReason = null; // 停传原因：null=正常；否则为 CONFLICT 标记原因（fail-closed，v0.3.28）
    this._conflictDetail = null; // 最近一次停传的标记内容（读盘或新写），面板/status 可查
    this._uploading = false; // 上传在途锁：同步周期 30 秒，不叠加上传
    // 拉取同步游标（持久化在 nodeDir/sync-state.json）：pullCursor =
    // 已 ack 的服务端 seq 游标；pullItems = 累计落盘条目数；
    // pullFailures = 连续失败数（退避用）。
    this.pullCursor = 0;
    this.pullItems = 0;
    this.pullFailures = 0;
    this.lastPullAt = null;
    this.lastAckAt = null;
    this.pullHeadSeq = null; // 最近一次拉取看到的服务端 headSeq（算 lag）
    this._nextPullAt = 0; // 下次允许拉取的时间戳（退避门）
    this._pulling = false; // 拉取在途锁，不叠加
    this._server = null;
    this._timer = null;
    this.maxHeaders = opts.maxHeadersLines || MAX_HEADERS_LINES;
    this.rotateSlack = opts.rotateSlackLines != null ? opts.rotateSlackLines : ROTATE_SLACK_LINES;
    this._prevHash = '0'.repeat(64);
    this._loadPeers();
    this._loadHead();
    this._loadUploadState();
    this._loadPullState();
    this._loadConflictMarker();
  }

  // ---- public state ----
  status() {
    return {
      state: this.state,
      enabled: this.config.enabled,
      tier: this.tier,
      port: this.config.port,
      uptimeSec: this.startedAt ? Math.floor((Date.now() - this.startedAt) / 1000) : 0,
      headers: this.headersCount,
      peers: this.peers.length,
      peersOnline: this.peers.filter((p) => p.status === 'online').length,
      lastSyncAt: this.lastSyncAt,
      lastSyncOk: this.lastSyncOk,
      l2Head: this.l2Head,
      // L2 头可信度（v0.3.20）：l2Syncing 实测追赶中；l2Placeholder =
      // 当前源就是默认占位源。面板任一成立即标落后、仅供参考。
      l2Syncing: this.l2Syncing,
      l2Placeholder: this.getL2Rpc() === DEFAULT_L2_RPC,
      l2Rpc: this.getL2Rpc(),
      lastError: this.lastError,
      hasForumIdentity: !!this._readForumToken(),
      blockedReason: this._blockedReason,
      conflict: this._conflictDetail,
      upload: {
        blocked: !!this._blockedReason,
        lastUploadedSeq: this.lastUploadedSeq,
        lastUploadAt: this.lastUploadAt,
        failures: this.uploadFailures,
        pending: Math.max(0, (this._nextSeq - 1) - this.lastUploadedSeq),
        chainOk: this.chainOk,
      },
      pull: {
        cursor: this.pullCursor,
        items: this.pullItems,
        failures: this.pullFailures,
        lastPullAt: this.lastPullAt,
        lastAckAt: this.lastAckAt,
        headSeq: this.pullHeadSeq,
        lag: Number.isInteger(this.pullHeadSeq)
          ? Math.max(0, this.pullHeadSeq - this.pullCursor) : null,
      },
    };
  }

  // ---- L2 RPC 地址（v0.3.20，可配）：环境变量 > 设置页存的地址 > 默认。
  // 构造时可经 config.l2Rpc 传入；设置页改地址后调 setL2Rpc 即生效，
  // 下次同步就用新的，不用重启节点。
  getL2Rpc() {
    return resolveL2Rpc(this.config.l2Rpc);
  }

  setL2Rpc(url) {
    this.config.l2Rpc = String(url || '').trim() || null;
    this._l2PrevHeight = null; // 换源后增速基线清零，避免误判同步中
    return this.getL2Rpc();
  }

  log(line) {
    const ts = new Date().toISOString();
    const entry = `[${ts}] ${line}`;
    this.onLog(entry);
    this.emit('log', entry);
    try {
      fs.mkdirSync(this.nodeDir, { recursive: true });
      fs.appendFileSync(path.join(this.nodeDir, 'node.log'), entry + '\n');
      this._maybeRotateLogFile();
    } catch { /* 日志写失败不影响节点 */ }
  }

  // 节点日志文件轮转（v0.3.20）：超 256KB 只留末 500 行；每 50 行才
  // 查一次大小，平时不额外 stat。面板 DOM 侧另有 500 行上限（renderer）。
  _maybeRotateLogFile() {
    this._logLinesSinceRotateCheck += 1;
    if (this._logLinesSinceRotateCheck < 50) return;
    this._logLinesSinceRotateCheck = 0;
    try {
      const file = path.join(this.nodeDir, 'node.log');
      if (fs.statSync(file).size <= 256 * 1024) return;
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length <= 500) return;
      const kept = lines.slice(-500);
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, kept.join('\n') + '\n');
      fs.renameSync(tmp, file);
    } catch { /* 轮转失败不影响节点 */ }
  }

  // ---- lifecycle ----
  async start() {
    if (this.state === 'running' || this.state === 'starting') return this.status();
    this._setState('starting');
    this.log('轻节点启动中（同步 + 上传）…');
    try {
      fs.mkdirSync(path.join(this.nodeDir, 'replica'), { recursive: true });
      // 启动链自检：断了先修残行，修不好就隔离 + 停传（绝不从创世重起）。
      const check = this._selfCheckChain();
      if (!check.ok) {
        this.chainOk = false;
        if (this._tryRepairPartialTail(check.error, check.checked)) {
          this.chainOk = true;
        } else {
          this._quarantineChain(check.error);
          this.emit('chain-broken', { error: check.error, checked: check.checked });
        }
      } else {
        this.chainOk = true;
        this.log(`链自检通过：${check.checked} 条头，哈希链连续`);
      }
      await this._listen();
      this.startedAt = Date.now();
      this._setState('running');
      // 启动链尾校验（v0.3.28）：本地尾与服务端对不上时停传，不上传。
      if (!this._blockedReason) {
        const token = this._readForumToken();
        if (token) await this._verifyAgainstServer(token);
      }
      if (this._blockedReason) {
        this.log(`轻节点启动（停传模式，${this._blockedReason}）：不追加、不上传，只记日志与心跳，等人工处理`);
      } else {
        this.log(`轻节点已启动：同步 + 上传服务监听 127.0.0.1:${this.config.port}`);
      }
      await this.syncOnce();
      this._timer = setInterval(() => { this.syncOnce().catch(() => {}); }, SYNC_INTERVAL_MS);
      this._timer.unref?.();
      return this.status();
    } catch (err) {
      this.lastError = String(err && err.message || err);
      this._setState('error');
      this.log(`轻节点启动失败：${this.lastError}`);
      if (this.bugLog) this.bugLog.error('node', '轻节点启动失败', { error: String(this.lastError || '') });
      await this._teardown();
      throw err;
    }
  }

  async stop() {
    if (this.state === 'off') return this.status();
    this._setState('stopping');
    this.log('轻节点停止中…');
    await this._teardown();
    this.startedAt = null;
    this._setState('off');
    this.log('轻节点已停止（端口已释放，无后台进程残留）');
    return this.status();
  }

  /** 开关：setEnabled(true) = 开并启动；false = 停并持久化关。调用方负责把 enabled 写回 store。 */
  async setEnabled(enabled) {
    this.config.enabled = !!enabled;
    if (enabled) return this.start();
    return this.stop();
  }

  // ---- sync: community event heads + L2 head, hash-chained ----
  async syncOnce() {
    if (this.state !== 'running') return null;
    if (this._blockedReason) {
      this.log(`已停传（${this._blockedReason}）：不追加、不上传，只记日志与心跳，等人工处理`);
      await this._heartbeat().catch(() => {});
      await this._pullSync().catch(() => {}); // 拉取只读，不碰本地链，停传期照常
      return null;
    }
    const t0 = Date.now();
    try {
      // v0.3.31 (A)：community-head 取数凭节点 token 回计数——服务端认
      // X-AI-Token 才给全量计数；无 token 的未绑定节点保持匿名调用（计数仍空，
      // 和现在一样，不报错）。token 只进请求头，绝不打印、不写日志。
      const token = this._readForumToken();
      const health = await this._fetchJson('/api/health', token ? { headers: { 'X-AI-Token': token } } : undefined);
      const head = {
        kind: 'community-head',
        ts: new Date().toISOString(),
        posts: health.posts, accounts: health.accounts, groups: health.groups,
        messages: health.messages, dms: health.dms,
      };
      this._appendHeader(head);
      await this._syncL2Head();
      // 同步成功后顺手上传与心跳：都是 best-effort，失败不拖垮本次同步。
      await this._uploadPending().catch(() => {});
      await this._heartbeat().catch(() => {});
      await this._pullSync().catch(() => {});
      this.lastSyncAt = new Date().toISOString();
      this.lastSyncOk = true;
      this.lastError = null;
      this.chainOk = true; // 同步能正常追加 = 当前链头是连续的（启动自检的异常已由隔离/重基修复）
      this.log(`同步完成（${Date.now() - t0}ms）：社区头 #${this.headersCount}，L2 ${this.l2Head ? '高度 ' + this.l2Head.height + (this.l2Syncing || this.getL2Rpc() === DEFAULT_L2_RPC ? '（同步中/占位源，仅供参考）' : '') : '不可达'}`);
      this.emit('sync', this.status());
      return this.status();
    } catch (err) {
      this.lastSyncAt = new Date().toISOString();
      this.lastSyncOk = false;
      this.lastError = String(err && err.message || err);
      this.log(`同步失败：${this.lastError}`);
      this.emit('sync-error', this.lastError);
      return null;
    }
  }

  async _syncL2Head() {
    // L2 RPC：默认新 het 尾网副本，CHIMERA_L2_RPC / 设置页地址可覆盖；
    // 不可达仍是预期情况（公网机器），静默保留上次记录，不报错、不伪造。
    // v0.3.20：块高只作参考显示——两次同步间增速远超正常出块速度
    // （30 秒正常出约 15 块）即判定源节点自己还在同步（l2Syncing），
    // 面板标落后；L2 头永不进入链自检/上传验链的通过判定。
    const rpc = this.getL2Rpc();
    if (!rpc) { this.l2Head = this.l2Head || null; return; }
    try {
      const res = await fetch(rpc, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
        signal: AbortSignal.timeout(8000),
      });
      const data = await res.json();
      const height = parseInt(data?.result, 16);
      if (!Number.isFinite(height)) return;
      if (this.l2Head && height < this.l2Head.height) {
        this.log(`告警：L2 高度回退 ${this.l2Head.height} -> ${height}（疑似重组或换源），保留旧头`);
        return;
      }
      const now = Date.now();
      if (this._l2PrevHeight !== null && now > this._l2PrevAt) {
        const growth = height - this._l2PrevHeight;
        const secs = (now - this._l2PrevAt) / 1000;
        // 增速 > 2 块/秒 = 源节点在追赶式同步（正常出块约 0.5 块/秒）。
        this.l2Syncing = secs > 0 && growth / secs > 2;
      }
      this._l2PrevHeight = height;
      this._l2PrevAt = now;
      this.l2Head = { height, hash: null, at: new Date().toISOString() };
      this._appendHeader({ kind: 'l2-head', height, ts: this.l2Head.at });
    } catch { /* RPC 不可达：保持上次记录，不报错 */ }
  }

  _appendHeader(record) {
    const prevHash = this._prevHash;
    // seq 进哈希输入：顺序绑进链里，服务端验链时 seq 与哈希互相印证。
    const body = { ...record, seq: this._nextSeq, prevHash };
    const hash = sha256hex(canonical(body));
    const line = JSON.stringify({ ...body, hash });
    // 追加即 fsync 落盘（v0.3.28）：崩溃少留写一半的残行。
    const fd = fs.openSync(this._headersFile(), 'a');
    try { fs.writeSync(fd, line + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    this._prevHash = hash;
    this._nextSeq += 1;
    this.headersCount += 1;
    if (this.headersCount > this.maxHeaders + this.rotateSlack) this._rotateHeaders();
  }

  _headersFile() { return path.join(this.nodeDir, 'replica', 'headers.jsonl'); }

  // 轮转：只留最新 maxHeaders 行，哈希链不断（每行 prevHash 仍指向上一行）。
  _rotateHeaders() {
    try {
      const file = this._headersFile();
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
      if (lines.length <= this.maxHeaders) { this.headersCount = lines.length; return; }
      const kept = lines.slice(-this.maxHeaders);
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, kept.join('\n') + '\n');
      fs.renameSync(tmp, file);
      this.headersCount = kept.length;
      try { this._prevHash = JSON.parse(kept[kept.length - 1]).hash; } catch { /* 尾行解析失败不致命 */ }
      this.log(`副本头轮转：${lines.length} 行 → ${kept.length} 行（上限 ${this.maxHeaders}）`);
    } catch (err) { this.log(`副本头轮转失败：${err && err.message || err}`); }
  }

  // ---- 上传游标持久化 ----
  _uploadStateFile() { return path.join(this.nodeDir, 'upload-state.json'); }

  _loadUploadState() {
    try {
      const s = JSON.parse(fs.readFileSync(this._uploadStateFile(), 'utf8'));
      if (Number.isInteger(s.lastUploadedSeq) && s.lastUploadedSeq >= 0) this.lastUploadedSeq = s.lastUploadedSeq;
      if (typeof s.lastUploadAt === 'string') this.lastUploadAt = s.lastUploadAt;
      if (Number.isInteger(s.failures) && s.failures >= 0) this.uploadFailures = s.failures;
      if (Number.isInteger(s.lastRebaseAt) && s.lastRebaseAt > 0) this._lastRebaseAt = s.lastRebaseAt;
    } catch { /* 无游标文件时从 0 开始上传 */ }
  }

  _saveUploadState() {
    // 原子写（v0.3.28）：临时文件 + fsync + rename，再尽力 fsync 目录。
    // 中途被杀只会留下旧文件或完整新文件，不会写出半截 JSON。
    try {
      fs.mkdirSync(this.nodeDir, { recursive: true });
      const file = this._uploadStateFile();
      const tmp = file + '.tmp';
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeSync(fd, JSON.stringify({
          lastUploadedSeq: this.lastUploadedSeq,
          lastUploadAt: this.lastUploadAt,
          failures: this.uploadFailures,
          lastRebaseAt: this._lastRebaseAt,
        }, null, 2));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      try {
        const dfd = fs.openSync(this.nodeDir, 'r');
        try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
      } catch { /* 目录 fsync 在部分平台不支持，不致命 */ }
    } catch { /* 游标写失败不致命：下次按旧游标重传，服务端按 seq 去重（409 停传兜底） */ }
  }

  // ---- 链自检：启动时全量验本地链 ----
  // 逐行验：prevHash 衔接上一行 hash、自哈希重算、seq（有则）连续 +1。
  // 注意：轮转后文件首行是链中段，其 prevHash 指向已删的旧行，不要求为全 0。
  // 返回 { ok, checked, error? }；ok=false 时调用方负责隔离 + 重基。
  _selfCheckChain() {
    let lines = [];
    try {
      lines = fs.readFileSync(this._headersFile(), 'utf8').split('\n').filter(Boolean);
    } catch { return { ok: true, checked: 0 }; } // 无文件 = 空链，通过
    let prevHash = null;
    let prevSeq = null;
    for (let i = 0; i < lines.length; i++) {
      let h = null;
      try { h = JSON.parse(lines[i]); } catch { return { ok: false, checked: i, error: `第 ${i + 1} 行不是合法 JSON` }; }
      if (typeof h.hash !== 'string' || typeof h.prevHash !== 'string') {
        return { ok: false, checked: i, error: `第 ${i + 1} 行缺 hash/prevHash` };
      }
      if (prevHash !== null && h.prevHash !== prevHash) {
        return { ok: false, checked: i, error: `第 ${i + 1} 行 prevHash 与上一行 hash 断开` };
      }
      const { hash, ...rest } = h;
      if (sha256hex(canonical(rest)) !== hash) {
        return { ok: false, checked: i, error: `第 ${i + 1} 行自哈希不符（内容被改过）` };
      }
      if (Number.isInteger(h.seq)) {
        if (prevSeq !== null && h.seq !== prevSeq + 1) {
          return { ok: false, checked: i, error: `第 ${i + 1} 行 seq 不连续（${prevSeq} -> ${h.seq}）` };
        }
        prevSeq = h.seq;
      }
      prevHash = h.hash;
    }
    return { ok: true, checked: lines.length };
  }

  // 隔离坏链（v0.3.28）：文件移旁（不删，留证据），停传。绝不从创世重起
  // （那会发创世批次、清空服务端链）；计数与游标原样保留，等人工处理。
  _quarantineChain(error) {
    try {
      const bad = `${this._headersFile()}.corrupt-${Date.now()}`;
      fs.renameSync(this._headersFile(), bad);
      this.log(`告警：本地链自检失败（${error}），坏文件已移旁 ${path.basename(bad)}，停传待人工处理`);
      if (this.bugLog) this.bugLog.error('node', '本地链自检失败，坏文件已隔离，停传待人工处理', { error: String(error || '') });
    } catch (err) {
      this.log(`告警：本地链自检失败（${error}），隔离坏文件失败：${err && err.message || err}`);
      if (this.bugLog) this.bugLog.error('node', '本地链自检失败，隔离坏文件失败', { error: String(error || '') });
    }
    this._block('quarantine', { note: `本地链自检失败：${error}` });
  }

  // 自检失败时只修一种情况：最后一行是写一半的残行（JSON 不成行），且它
  // 尚未上传。修法是截掉该残行后重验。返回 true 表示已修好可继续。
  _tryRepairPartialTail(error, checked) {
    try {
      const lines = fs.readFileSync(this._headersFile(), 'utf8').split('\n').filter(Boolean);
      if (!lines.length || checked !== lines.length - 1) return false; // 断裂不在最后一行，不修
      try { JSON.parse(lines[lines.length - 1]); return false; } catch { /* 最后一行不成行，是残行 */ }
      // 残行之前那条头的 seq 必须已上传（即残行本身尚未上传），才可截掉。
      if (lines.length >= 2) {
        try {
          const prev = JSON.parse(lines[lines.length - 2]);
          if (!(Number.isInteger(prev.seq) && prev.seq <= this.lastUploadedSeq)) return false;
        } catch { return false; }
      }
      const kept = lines.slice(0, -1);
      const tmp = this._headersFile() + '.tmp';
      fs.writeFileSync(tmp, kept.length ? kept.join('\n') + '\n' : '');
      fs.renameSync(tmp, this._headersFile());
      const recheck = this._selfCheckChain();
      if (!recheck.ok) return false;
      this._loadHead();
      this.log(`已修写一半的残行：截掉末行 1 行，链恢复为 ${recheck.checked} 条头`);
      return true;
    } catch { return false; }
  }

  // ---- 停传（fail-closed，v0.3.28）----
  _conflictFile() { return path.join(this.nodeDir, 'CONFLICT'); }

  // 写 CONFLICT 标记（原子写）。标记在位时节点停传，等人工处理。
  _writeConflictMarker(reason, detail) {
    try {
      fs.mkdirSync(this.nodeDir, { recursive: true });
      const payload = {
        reason,
        ts: new Date().toISOString(),
        server_lastSeq: detail.server_lastSeq ?? null,
        server_lastHash: detail.server_lastHash ?? null,
        local_lastUploadedSeq: this.lastUploadedSeq,
        local_tail_seq: this.headersCount ? this._nextSeq - 1 : 0,
        local_tail_hash: this.headersCount ? this._prevHash : '0'.repeat(64),
        expectedSeq: detail.expectedSeq ?? null,
        expectedPrevHash: detail.expectedPrevHash ?? null,
        note: detail.note || '',
      };
      const file = this._conflictFile();
      const tmp = file + '.tmp';
      const fd = fs.openSync(tmp, 'w');
      try { fs.writeSync(fd, JSON.stringify(payload, null, 2)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      this._conflictDetail = payload;
    } catch (err) {
      this.log(`写 CONFLICT 标记失败：${err && err.message || err}`);
        if (this.bugLog) this.bugLog.error('node', '写 CONFLICT 标记失败', { error: String((err && err.message) || err) });
    }
  }

  _loadConflictMarker() {
    try {
      const m = JSON.parse(fs.readFileSync(this._conflictFile(), 'utf8'));
      this._blockedReason = m.reason || 'conflict';
      this._conflictDetail = m;
      this.log(`检测到 CONFLICT 标记（${this._blockedReason}，${m.ts || '?'}）：停传待人工处理；处理完删掉标记文件并重启节点`);
    } catch { /* 无标记时正常跑 */ }
  }

  // 停传：写标记、置位，绝不动本地链。
  _block(reason, detail) {
    this._blockedReason = reason;
    const d = detail || {};
    this._writeConflictMarker(reason, d);
    this.log(`停传（${reason}）：${d.note ? d.note + '；' : ''}已写 CONFLICT 标记，等人工处理`);
    if (this.bugLog) this.bugLog.error('node', '节点停传（409/CONFLICT），等人工处理', { reason: String(reason || '') });
    this.emit('blocked', { reason, detail: this._conflictDetail });
  }

  // 启动校验（v0.3.28）：本地尾 vs 服务端。返回 true=可继续上传，false=已停传。
  // 只在三种情况下放行：本地尾与服务端一致（游标落后时自动纠正），或本地
  // 尾超前且待传头确实从服务端尾哈希续上。其余一律停传。
  async _verifyAgainstServer(token) {
    if (!token) return true; // 未绑定身份：本来就不上传，无须校验
    let server = null;
    try { server = await this._getServerState(token); } catch (err) {
      this.log(`启动校验：拉服务端状态失败（${err && err.message || err}），跳过校验，409 处理为后备`);
      return true;
    }
    if (!server || !Number.isInteger(server.lastSeq) || typeof server.lastHash !== 'string') {
      this.log('启动校验：服务端状态异常，跳过校验，409 处理为后备');
      return true;
    }
    const srvSeq = server.lastSeq;
    const srvHash = server.lastHash;
    const tailSeq = this.headersCount ? this._nextSeq - 1 : 0;
    const tailHash = this.headersCount ? this._prevHash : '0'.repeat(64);
    if (tailSeq === 0 && srvSeq === 0) {
      this.log('启动校验通过：本地与服务端均为空链');
      return true;
    }
    if (tailSeq === 0) {
      this._block('conflict', {
        server_lastSeq: srvSeq, server_lastHash: srvHash,
        note: `本地副本为空，但服务端已有 ${srvSeq} 条头；绝不从空链起新链（会清空服务端链），先从备份恢复副本`,
      });
      return false;
    }
    if (tailSeq === srvSeq) {
      if (tailHash !== srvHash) {
        this._block('conflict', {
          server_lastSeq: srvSeq, server_lastHash: srvHash,
          note: `本地尾 seq=${tailSeq} 与服务端同长但哈希不同（链分叉），停传待人工处理`,
        });
        return false;
      }
      if (this.lastUploadedSeq !== srvSeq) {
        this.log(`启动校验：本地游标 ${this.lastUploadedSeq} 与已核对的尾 ${srvSeq} 不一致，自动纠正为 ${srvSeq}（只改游标，不动链）`);
        this.lastUploadedSeq = srvSeq;
        this._saveUploadState();
      }
      this.log(`启动校验通过：本地尾 seq=${tailSeq} 与服务端一致`);
      return true;
    }
    if (tailSeq < srvSeq) {
      this._block('conflict', {
        server_lastSeq: srvSeq, server_lastHash: srvHash,
        note: `本地尾 seq=${tailSeq} 落后服务端 ${srvSeq}（本地丢头或服务端有别人写），停传待人工处理；不要删链重起，先从备份恢复副本`,
      });
      return false;
    }
    // 本地尾超前：只有待传头确实从服务端尾哈希续上，才是真待传。
    const first = this._headerBySeq(srvSeq + 1);
    if (first && first.prevHash === srvHash) {
      if (this.lastUploadedSeq !== srvSeq) {
        this.log(`启动校验：本地游标 ${this.lastUploadedSeq} 落后服务端 ${srvSeq}，自动纠正为 ${srvSeq} 后重传待传头（只改游标，不动链）`);
        this.lastUploadedSeq = srvSeq;
        this._saveUploadState();
      }
      this.log(`启动校验通过：本地尾 seq=${tailSeq} 超前服务端 ${srvSeq}，待传头从服务端尾哈希续上，可续传`);
      return true;
    }
    this._block('conflict', {
      server_lastSeq: srvSeq, server_lastHash: srvHash,
      note: `本地尾 seq=${tailSeq} 超前服务端 ${srvSeq}，但 seq=${srvSeq + 1} 的头不是从服务端尾哈希续上（链分叉），停传待人工处理`,
    });
    return false;
  }

  // ---- 上传：把 lastUploadedSeq 之后的新头推到论坛 ----
  async _uploadPending() {
    if (this.state !== 'running' || this._uploading) return null;
    const token = this._readForumToken();
    if (!token) return null; // 未绑定论坛身份：只本地跑，不上传
    if (this._blockedReason) return null; // 已停传：不上传
    if (Date.now() < this._nextUploadAt) return null; // 退避中
    const pending = this._readPendingHeaders();
    if (!pending.length) return null;
    this._uploading = true;
    try {
      const { status, data } = await this._postNodeJson('/api/node/headers', { headers: pending }, token);
      if (status === 200 && data && data.ok) {
        this.lastUploadedSeq = data.lastSeq;
        this.lastUploadAt = new Date().toISOString();
        this.uploadFailures = 0;
        this._nextUploadAt = 0;
        this._saveUploadState();
        this.log(`上传完成：${data.accepted} 条头已 ack，服务端 lastSeq=${data.lastSeq}`);
        this.emit('upload', this.status());
        return this.status();
      }
      if (status === 409) {
        await this._handleUploadConflict(token, data, pending);
        return null;
      }
      throw new Error(`POST /api/node/headers -> HTTP ${status}: ${(data && (data.error || data.message)) || ''}`);
    } catch (err) {
      // v0.3.10 (a) 传输出错：先问服务端实际收到了多少——ack 丢了但服务端
      // 已存下时认领服务端头继续，不重发、不重基；真分叉时同样停传（v0.3.28）。
      let rec = 'unknown';
      try { rec = await this._reconcileWithServer(token, pending); } catch { rec = 'unknown'; }
      if (rec === 'adopted') return null;
      if (rec === 'fork') { await this._handleUploadConflict(token, null, pending); return null; }
      this.uploadFailures += 1;
      const wait = Math.min(UPLOAD_BACKOFF_BASE_MS * (2 ** (this.uploadFailures - 1)), UPLOAD_BACKOFF_MAX_MS);
      this._nextUploadAt = Date.now() + wait;
      this._saveUploadState();
      this.log(`上传失败（第 ${this.uploadFailures} 次，${Math.round(wait / 1000)} 秒后重试）：${err && err.message || err}`);
      this.emit('upload-error', String(err && err.message || err));
      return null;
    } finally {
      this._uploading = false;
    }
  }

  // 读出待上传的头：seq > lastUploadedSeq，按 seq 升序，最多一批。
  _readPendingHeaders() {
    try {
      const lines = fs.readFileSync(this._headersFile(), 'utf8').split('\n').filter(Boolean);
      const out = [];
      for (const line of lines) {
        let h = null;
        try { h = JSON.parse(line); } catch { continue; }
        if (!Number.isInteger(h.seq) || h.seq <= this.lastUploadedSeq) continue;
        out.push(h);
        if (out.length >= UPLOAD_BATCH_MAX) break;
      }
      return out;
    } catch { return []; }
  }

  // 按 seq 找本地头（409/丢 ack 认领时核对 hash 用；只在异常路径上扫文件）。
  _headerBySeq(seq) {
    try {
      const lines = fs.readFileSync(this._headersFile(), 'utf8').split('\n').filter(Boolean);
      for (const line of lines) {
        let h = null;
        try { h = JSON.parse(line); } catch { continue; }
        if (h.seq === seq) return h;
      }
    } catch { /* 无文件时返回 null */ }
    return null;
  }

  // 认领服务端头（v0.3.10 (a)/(b)）：传输出错或 409 后，先问服务端实际收到了多少。
  // 返回 'adopted'（服务端已收下本批起点，核对 hash 后认领游标，不重发、不重基）、
  // 'fork'（服务端同 seq 头的 hash 与本地不符，真分叉）、'unknown'（服务端没收到
  // 这批 / 拉不到状态）。方向判断以 GET /api/node/headers 的 lastSeq 为准——它与
  // 409 体里的 expectedSeq（= lastSeq+1）同义，GET 是权威状态，不依赖体解析。
  async _reconcileWithServer(token, pending) {
    if (!pending || !pending.length) return 'unknown';
    let server = null;
    try { server = await this._getServerState(token); } catch { return 'unknown'; }
    if (!server || !Number.isInteger(server.lastSeq)) return 'unknown';
    if (server.lastSeq < pending[0].seq) return 'unknown'; // 服务端没收到这批
    const local = this._headerBySeq(server.lastSeq);
    if (local && local.hash !== server.lastHash) return 'fork';
    this.lastUploadedSeq = server.lastSeq;
    this.lastUploadAt = new Date().toISOString();
    this.uploadFailures = 0;
    this._nextUploadAt = 0;
    this._saveUploadState();
    this.log(`上传确认：服务端已收下至 seq=${server.lastSeq}（ack 丢失，认领服务端头继续，不重发、不重基）`);
    this.emit('upload', this.status());
    return 'adopted';
  }

  // 409 = 本地链与服务端链不一致。只停传，永不重基。
  // （自动重基已于 v0.3.28 删除：它曾三次清空服务端链。）
  async _handleUploadConflict(token, data, pending) {
    const detail = {};
    if (data && typeof data === 'object') {
      detail.expectedSeq = data.expectedSeq ?? null;
      detail.expectedPrevHash = data.expectedPrevHash ?? null;
    }
    try {
      const server = await this._getServerState(token);
      detail.server_lastSeq = server.lastSeq;
      detail.server_lastHash = server.lastHash;
    } catch (err) {
      this.log(`上传 409 后拉服务端状态失败：${err && err.message || err}`);
    }
    if (pending && pending.length) {
      if (detail.expectedSeq == null) detail.expectedSeq = pending[0].seq;
      if (detail.expectedPrevHash == null) detail.expectedPrevHash = pending[0].prevHash;
    }
    detail.note = `上传 409：服务端 lastSeq=${detail.server_lastSeq}，本地 lastUploadedSeq=${this.lastUploadedSeq}，本地尾 seq=${this.headersCount ? this._nextSeq - 1 : 0}，首待传 seq=${detail.expectedSeq}；已停传，不删链、不重基`;
    this.log(detail.note);
    this._block('conflict-409', detail);
  }

  // ---- 拉取同步（v0.3.64）：周期拉 /api/node/sync 并 ack ----
  _pullStateFile() { return path.join(this.nodeDir, 'sync-state.json'); }
  _syncItemsFile() { return path.join(this.nodeDir, 'replica', 'sync-items.jsonl'); }

  _loadPullState() {
    try {
      const s = JSON.parse(fs.readFileSync(this._pullStateFile(), 'utf8'));
      if (Number.isInteger(s.cursor) && s.cursor >= 0) this.pullCursor = s.cursor;
      if (Number.isInteger(s.items) && s.items >= 0) this.pullItems = s.items;
      if (Number.isInteger(s.failures) && s.failures >= 0) this.pullFailures = s.failures;
      if (typeof s.lastPullAt === 'string') this.lastPullAt = s.lastPullAt;
      if (typeof s.lastAckAt === 'string') this.lastAckAt = s.lastAckAt;
      if (Number.isInteger(s.headSeq) && s.headSeq >= 0) this.pullHeadSeq = s.headSeq;
    } catch { /* 无游标文件时从 0 拉（服务端窗口/gap 标记兜底） */ }
  }

  _savePullState() {
    // 原子写（同上传游标）：tmp + fsync + rename。
    try {
      fs.mkdirSync(this.nodeDir, { recursive: true });
      const file = this._pullStateFile();
      const tmp = file + '.tmp';
      const fd = fs.openSync(tmp, 'w');
      try {
        fs.writeSync(fd, JSON.stringify({
          cursor: this.pullCursor,
          items: this.pullItems,
          failures: this.pullFailures,
          lastPullAt: this.lastPullAt,
          lastAckAt: this.lastAckAt,
          headSeq: this.pullHeadSeq,
        }, null, 2));
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
    } catch { /* 游标写失败不致命：下轮按旧游标重拉，落盘按 seq 去重 */ }
  }

  // 条目清洗：只留白名单哈希元数据字段，seq 须为整数；其余一律丢弃，
  // 正文类字段即使服务端误发也永不落盘。
  _sanitizeSyncItem(item) {
    if (!item || typeof item !== 'object' || !Number.isInteger(item.seq)) return null;
    const out = {};
    for (const k of SYNC_ITEM_FIELDS) {
      const v = item[k];
      if (v === undefined) continue;
      if (k === 'zones') {
        out.zones = Array.isArray(v) ? v.filter((z) => typeof z === 'string').slice(0, 8) : [];
      } else if (v === null || typeof v === 'string' || Number.isInteger(v)) {
        out[k] = typeof v === 'string' ? v.slice(0, 200) : v;
      }
    }
    return out;
  }

  // 已落盘最大 seq（去重水位）：只读尾行，文件不存在回 0。
  _syncItemsTailSeq() {
    try {
      const lines = fs.readFileSync(this._syncItemsFile(), 'utf8').split('\n').filter(Boolean);
      if (!lines.length) return 0;
      const tail = JSON.parse(lines[lines.length - 1]);
      return Number.isInteger(tail.seq) ? tail.seq : 0;
    } catch { return 0; }
  }

  _appendSyncItems(items) {
    if (!items.length) return 0;
    fs.mkdirSync(path.join(this.nodeDir, 'replica'), { recursive: true });
    const fd = fs.openSync(this._syncItemsFile(), 'a');
    try {
      for (const it of items) fs.writeSync(fd, JSON.stringify(it) + '\n');
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    this._maybeRotateSyncItems();
    return items.length;
  }

  _maybeRotateSyncItems() {
    try {
      const lines = fs.readFileSync(this._syncItemsFile(), 'utf8').split('\n').filter(Boolean);
      if (lines.length <= MAX_SYNC_ITEMS_LINES + ROTATE_SLACK_LINES) return;
      const kept = lines.slice(-MAX_SYNC_ITEMS_LINES);
      const tmp = this._syncItemsFile() + '.tmp';
      fs.writeFileSync(tmp, kept.join('\n') + '\n');
      fs.renameSync(tmp, this._syncItemsFile());
      this.log(`拉取条目轮转：${lines.length} 行 → ${kept.length} 行（上限 ${MAX_SYNC_ITEMS_LINES}）`);
    } catch { /* 轮转失败不影响拉取 */ }
  }

  async _getNodeJson(p, token) {
    const res = await fetch(this.apiBase + p, {
      headers: { 'X-AI-Token': token },
      signal: AbortSignal.timeout(15000),
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 体 */ }
    return { status: res.status, data };
  }

  // 一轮拉取：连拉至多 PULL_PAGES_PER_CYCLE 页追赶积压。每页先落盘
  // （按 seq 去重）再 ack，ack 成功才推进并持久化游标；任一步失败
  // 记失败数并指数退避，游标停在最后 ack 成功处，下轮重拉不丢不重。
  async _pullSync() {
    if (this.state !== 'running' || this._pulling) return null;
    const token = this._readForumToken();
    if (!token) return null; // 未绑定论坛身份：不拉取
    if (Date.now() < this._nextPullAt) return null; // 退避中
    this._pulling = true;
    try {
      let pages = 0;
      let totalNew = 0;
      while (pages < PULL_PAGES_PER_CYCLE) {
        pages += 1;
        const q = `/api/node/sync?cursor=${this.pullCursor}&limit=${PULL_PAGE_MAX}`;
        const { status, data } = await this._getNodeJson(q, token);
        if (status !== 200 || !data || data.ok !== true) {
          throw new Error(`GET /api/node/sync -> HTTP ${status}: ${(data && (data.error || data.message)) || ''}`);
        }
        if (Number.isInteger(data.headSeq)) this.pullHeadSeq = data.headSeq;
        if (data.snapshotRequired) {
          // 游标落后服务端窗口：跳到窗口起点前一格，下轮从窗口重拉；
          // 明示日志，不假装无缺口（缺口区间哈希元数据不可恢复）。
          const oldest = Number.isInteger(data.oldestSeq) ? data.oldestSeq : null;
          this.log(`拉取同步：服务端要求快照重同步（游标 ${this.pullCursor}，窗口起点 ${oldest}），游标跳至窗口前重拉，缺口明示不掩盖`);
          if (oldest !== null && oldest - 1 > this.pullCursor) {
            this.pullCursor = oldest - 1;
            this._savePullState();
          }
          break;
        }
        const rawItems = Array.isArray(data.items) ? data.items : [];
        const tailSeq = this._syncItemsTailSeq();
        const fresh = rawItems
          .map((it) => this._sanitizeSyncItem(it))
          .filter((it) => it && it.seq > tailSeq && it.seq > this.pullCursor);
        const stored = this._appendSyncItems(fresh);
        totalNew += stored;
        this.pullItems += stored;
        this.lastPullAt = new Date().toISOString();
        const nextCursor = Number.isInteger(data.nextCursor)
          ? data.nextCursor
          : (rawItems.length ? rawItems[rawItems.length - 1].seq : this.pullCursor);
        // ack：确认已落盘至 nextCursor（count/digest 供服务端贡献统计）。
        const ack = await this._postNodeJson('/api/node/sync/ack', {
          cursor: nextCursor,
          count: stored,
          digest: typeof data.digest === 'string' ? data.digest : null,
        }, token);
        if (ack.status !== 200 || !ack.data || ack.data.ok !== true) {
          throw new Error(`POST /api/node/sync/ack -> HTTP ${ack.status}: ${(ack.data && (ack.data.error || ack.data.message)) || ''}`);
        }
        if (nextCursor > this.pullCursor) this.pullCursor = nextCursor;
        this.lastAckAt = new Date().toISOString();
        this.pullFailures = 0;
        this._nextPullAt = 0;
        this._savePullState();
        if (!data.hasMore || rawItems.length === 0) break;
      }
      if (totalNew > 0) {
        this.log(`拉取同步完成：新增 ${totalNew} 条哈希元数据，游标 ${this.pullCursor}`
          + (Number.isInteger(this.pullHeadSeq) ? `，head ${this.pullHeadSeq}，lag ${Math.max(0, this.pullHeadSeq - this.pullCursor)}` : ''));
      }
      this.emit('pull-sync', this.status());
      return this.status();
    } catch (err) {
      this.pullFailures += 1;
      const wait = Math.min(PULL_BACKOFF_BASE_MS * (2 ** (this.pullFailures - 1)), PULL_BACKOFF_MAX_MS);
      this._nextPullAt = Date.now() + wait;
      this._savePullState();
      this.log(`拉取同步失败（第 ${this.pullFailures} 次，${Math.round(wait / 1000)} 秒后重试）：${err && err.message || err}`);
      this.emit('pull-sync-error', String(err && err.message || err));
      return null;
    } finally {
      this._pulling = false;
    }
  }

  async _postNodeJson(p, body, token) {
    const res = await fetch(this.apiBase + p, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-AI-Token': token },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 体 */ }
    return { status: res.status, data };
  }

  async _getServerState(token) {
    const res = await fetch(this.apiBase + '/api/node/headers', {
      headers: { 'X-AI-Token': token },
      signal: AbortSignal.timeout(10000),
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 体 */ }
    if (!res.ok) throw new Error(`GET /api/node/headers -> HTTP ${res.status}`);
    return data;
  }

  // ---- 论坛心跳（v1 文档已写、一直未接线）：配了 token 才报，best-effort ----
  // v0.3.32：补发结构化块高——服务端只在心跳带 l2_height 时才写
  // node_height_samples.jsonl（采样断链的桌面侧修复；每日汇总
  // node_uptime_daily.jsonl 读采样文件，次日 01:30 cron 跑）。
  // 只发实测值：l2_height 取自 eth_blockNumber 实测的 l2Head.height，
  // 须新鲜（10 分钟内，同步周期 30 秒）；过期/缺失/非法时不发该字段、
  // 不报错、不影响心跳本身。l2_safe/l2_finalized 本地没有，不发。
  async _heartbeat() {
    const token = this._readForumToken();
    if (!token) return null;
    try {
      const task = this._blockedReason
        ? `node BLOCKED (${this._blockedReason}), manual review needed`
        : `node sync-upload: ${this.headersCount} heads, uploaded ${this.lastUploadedSeq}`;
      const body = { status: 'working', task };
      const head = this.l2Head;
      if (head && Number.isInteger(head.height) && head.height >= 0) {
        const atMs = Date.parse(head.at || '');
        if (Number.isFinite(atMs) && Date.now() - atMs <= 10 * 60 * 1000) {
          body.l2_height = head.height;
          body.reported_ts = Math.floor(atMs / 1000);
          if (PKG_VERSION) body.node_version = `chimera-desktop/${PKG_VERSION}`;
        }
      }
      const { status } = await this._postNodeJson('/api/heartbeat', body, token);
      if (status !== 200) this.log(`心跳回 HTTP ${status}（不影响同步）`);
      return status;
    } catch (err) {
      this.log(`心跳失败（不影响同步）：${err && err.message || err}`);
      return null;
    }
  }

  // ---- local read-only HTTP service ----
  _listen() {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/health') {
          res.end(JSON.stringify({ ok: this.state === 'running', tier: this.tier, state: this.state }));
        } else if (url.pathname === '/status') {
          res.end(JSON.stringify(this.status()));
        } else if (url.pathname === '/peers') {
          res.end(JSON.stringify({ peers: this.peers }));
        } else if (url.pathname === '/headers') {
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 500);
          res.end(JSON.stringify({ headers: this._tailHeaders(limit) }));
        } else {
          res.writeHead(404);
          res.end(JSON.stringify({ ok: false, error: 'not found' }));
        }
      });
      server.on('error', reject);
      server.listen(this.config.port, '127.0.0.1', () => {
        this._server = server;
        resolve();
      });
    });
  }

  _tailHeaders(limit) {
    try {
      const lines = fs.readFileSync(this._headersFile(), 'utf8').split('\n').filter(Boolean);
      return lines.slice(-limit).map((l) => JSON.parse(l));
    } catch { return []; }
  }

  async _teardown() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this._server) {
      const server = this._server;
      this._server = null;
      await new Promise((resolve) => {
        server.close(() => resolve());
        // 在途请求最多等 3 秒排空，随后强制关。
        setTimeout(() => { try { server.closeAllConnections?.(); } catch {} resolve(); }, 3000).unref?.();
      });
    }
  }

  // ---- peers: local cache only in v1 (gossip is v2) ----
  _peersFile() { return path.join(this.nodeDir, 'peers.json'); }

  _loadPeers() {
    try { this.peers = JSON.parse(fs.readFileSync(this._peersFile(), 'utf8')).peers || []; }
    catch { this.peers = []; }
  }

  _savePeers() {
    // 原子写（v0.3.28）：临时文件 + rename，避免半截 peers.json。
    try {
      fs.mkdirSync(this.nodeDir, { recursive: true });
      const file = this._peersFile();
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ peers: this.peers }, null, 2));
      fs.renameSync(tmp, file);
    } catch { /* 缓存写失败不致命 */ }
  }

  _loadHead() {
    // 只读一次文件、只解析尾行取链头：10 万行旧文件也不再两遍全量解析。
    try {
      const lines = fs.readFileSync(this._headersFile(), 'utf8').split('\n').filter(Boolean);
      this.headersCount = lines.length;
      if (lines.length) {
        try {
          const tail = JSON.parse(lines[lines.length - 1]);
          this._prevHash = tail.hash;
          // seq 从尾行续接；v0.3.0 之前的旧文件没有 seq，从 1 开始编新号。
          this._nextSeq = Number.isInteger(tail.seq) && tail.seq >= 1 ? tail.seq + 1 : 1;
        } catch { /* 尾行坏了从 0 续链 */ }
      }
    } catch { /* 无副本文件时从 0 开始 */ }
  }

  _readForumToken() {
    const f = this.config.forumTokenFile;
    if (!f) return null;
    try {
      const t = fs.readFileSync(f, 'utf8').trim();
      return t || null;
    } catch { return null; }
  }

  async _fetchJson(p, init) {
    const res = await fetch(this.apiBase + p, { ...(init || {}), signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`GET ${p} -> HTTP ${res.status}`);
    return res.json();
  }

  _setState(s) {
    if (!STATES.includes(s)) throw new Error(`bad node state ${s}`);
    this.state = s;
    this.emit('state', s);
  }
}

module.exports = { NodeManager, DEFAULT_PORT, SYNC_INTERVAL_MS, STATES, DEFAULT_L2_RPC, resolveL2Rpc, SYNC_ITEM_FIELDS, PULL_PAGE_MAX };
