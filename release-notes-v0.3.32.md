# Chimera Desktop v0.3.32 — 节点心跳补发结构化块高，修采样断链

## 改了什么

桌面节点每次同步后的论坛心跳（`POST /api/heartbeat`）以前只发 `{status, task}`，
服务端只在心跳带 `l2_height` 时才写 `node_height_samples.jsonl`，所以采样文件
从未生成过，每日汇总 `node_uptime_daily.jsonl` 也一直是空的（次日 01:30 cron
读采样文件汇总）——v0.3.29 审计留下的断链。

本版在 `_heartbeat()` 里补发结构化字段：

- `l2_height`：`eth_blockNumber` 实测的本地 L2 头高度（`this.l2Head.height`）。
- `reported_ts`：该高度的观测时间（unix 秒）。
- `node_version`：`chimera-desktop/<包版本>`。

只发实测值，不编数字：

- L2 头须新鲜（观测时间 10 分钟内，同步周期 30 秒）才发；过期、缺失、非法
  （负数/非整数）时不发该字段、不报错、不影响心跳本身。
- `l2_safe_height` / `l2_finalized_height` 本地没有（桌面只取 tip 高度），不发。
- 停传（CONFLICT）时心跳仍带高度字段：采样不断，任务串标 BLOCKED。
- token 只进请求头，绝不进心跳体与任何日志；无 token 时心跳仍不发（既有行为）。

服务端口径（实测核对，非改动）：`/api/heartbeat` 的 `parseNodeHeightFields`
只认非负整数；`safe ≤ l2`、`finalized ≤ safe`；单次上涨超 10000 块记异常
（样本照写，只标 anomaly）；`l2_height` 是数字且本轮带新高度字段时才追加
采样行。桌面实测增速约 0.5 块/秒，远不到异常阈值。

## 验证

- `npm test` 281 项全过；新增回归 `test/heartbeat-sampling.js` 23 项
  （新鲜/过期/缺失/负数/非整数/无 token/服务端 400/停传不断采）。
- 专项全过：translate-mixed 22、spacing 20、mixed-gate 31、chat-redesign 61、
  delete-confirm 73、dm-mention 6、auto-update-toggle 44、node-409-failclosed 45、
  bug-log 8、translate-long-fallback 8、community-head-counts 18。
- Driver A 隔离走查通过（见发版记录）。
- 发版后端到端验证：新版跑起来后去 CX43 看
  `/opt/muse-forum/data/node_height_samples.jsonl` 是否开始有桌面节点的新行。

## 诚实项

- `node_uptime_daily.jsonl` 的首行要等次日 01:30 的每日汇总 cron 跑完才有
  （只汇总已结束的日期）；采样文件先长出来，每日文件后到，是设计如此。
- 手机节点（pixel-node）与 cx43-node 的 `drift_node.py` 根本不发心跳，
  它们的采样仍是断的——节点线定，本版未动。
- 桌面只报 tip 高度，不报 safe/finalized；`sync_lag` 由服务端按各节点上报
  的最大值算。
- 若 L2 RPC 不可达，高度字段缺失，心跳照常只发 status/task，不报错。
