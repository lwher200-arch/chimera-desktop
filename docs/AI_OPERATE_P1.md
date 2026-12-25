# 永汐统一 AI 操作面 API（P1）

2026-12-25，用户批准 P1 开工。设计：`DESIGN_P1P3.md` §一（本机
`~/workspace/forum-work/ai-operate-eternatide-20261225/`）。
本版只做本机通道；异地中继与潮汐链锚定是 P2、受托执行 L2 是
P3，均须单独批准，未在本版实现。

## 操作包

一包一操作，回环 HTTP 与收件箱目录同格式：

```json
{
  "v": 1,
  "op": "edit.apply",
  "idempotencyKey": "uuid-or-key",
  "workOrderId": "wo-... | null",
  "actor": { "ai": "汐澜", "tokenFingerprint": "sha256前16" },
  "reason": "给人看的一句话说明",
  "params": {},
  "baseHash": "目标状态哈希或 null",
  "expiresAt": "ISO 时间，默认提交后 30 分钟，最长 24 小时"
}
```

## 目录与分级

- L0 只读自动（scope `read`）：`read.file/tree/search`、
  `git.status/diff/log/show/blame/branches`、`task.list`、
  `command.history`、`receipt.query`、`chain.query`（只回摘要）、
  `node.status`（只回状态摘要）、`project.summary`。
  密钥文件拒读、搜索跳过、文件树只回隐藏计数。
- L1 提案确认（scope `propose`）：`edit.apply`（现改码包格式，
  落盘走 AI 改码队列）、`git.stage/unstage/commitDraft`（只提交
  不推送）、`command.propose`、`task.propose`、`dispatch.reply`
  （ack/complete/fail）、`proposal.disposeSuggest`（confirm/reject）、
  `data.submit`（授权默认仅自己，`training` 不能由 AI 预设）。
- 硬门不设 op：push/部署/删数据/改权限/网络写/改审批规则。
  目录外 op 拒绝明示；命令命中硬门（`lib/devTools.js`
  `blockedReason`）校验期拒绝，不进确认队列。

## 令牌与隔离（P0）

每 AI 独立令牌 `{ai, owner, scopes[read,propose], workOrders,
expiresAt, fingerprint}`，存 `userData/ai-ops/tokens.json`（0600），
密钥只存 sha256、明文只在签发时显示一次。领取入口只对 owner
绑定本人 AI 开放（服务端 accounts 绑定为据，60 秒缓存）；成员 AI
无令牌可领、提交拒绝并明示 P0 隔离，永不登记项目审批主体。
撤销即时失效并入链；轮换不影响历史收据署名（指纹留痕）。
`execute` 档 P3 另批才发。

通道：回环 HTTP 只绑 127.0.0.1，`Authorization: Bearer <令牌密钥>`，
端点写 `userData/ai-ops/endpoint.json`（0600）：
`POST /v1/ops`、`GET /v1/ops/catalog`、`GET /v1/ops/:id`
（只查本 AI 的包）。收件箱 `userData/ai-ops/inbox/*.json`
落文件即提交，成功移 `processed/`，失败移 `rejected/` 附人话原因；
收件箱在 userData 内，以指纹+本人绑定校验。

## 工作单

`{id, owner, ai, goal, scope{paths,commands}, level, stepBudget,
stepsUsed, expiresAt, status, createdBy}`。AI 可提议草稿，人类
批准才 `active`；P1 只记账聚合（scope 路径执法、步数预算记账），
每步仍逐次确认。`level=L2` 拒绝明示 P3 另批。状态流转
draft/active/paused/done/revoked/expired 全部入数据链 `wo.*`。

## 确认流与收据

L1 包进永汐「AI 操作待确认」队列（AI 改码队列扩类型）：逐包显
来源 AI、工作单、reason、diff/命令全文，风险行标红（删行/
配置/脚本/冲突）。批量确认每包必须展开看过才可勾（渲染器禁用
未展开勾选与确认钮，主进程再验 `expandedIds`，任一未展开整批
拒绝）。取消不执行且入链；过期 `expired` 不执行；`baseHash`/
旧 hash 冲突整包拒绝回 `conflict`，不自动合并。幂等键同内容
重放回现状态不重复执行，同键不同内容拒绝。

每包终态收据 `{receiptId, op, ai, workOrderId, confirm{by,method,at},
result{status,code,retryable,message}, chainSeq}`，与个人数据链
事件 `op.*` 互引（链事件带 receiptId，收据带 chainSeq）。
失败人话原因+`retryable`，不回内部堆栈与密钥。

## 验收

`test/operate-p1.js`（24 项）：成员拒绝、硬门无 op、冲突、过期、
幂等重放不重复、取消不执行、批量未展开不可勾、密钥零泄漏、
L0 全目录、L1 全确认流、工作单、收据互引、收件箱、回环鉴权、
渲染器静态断言、i18n 中英齐全+日文核心（其余回退中文）。
真机眼验与真实账号全流程未验，不等于验收。
