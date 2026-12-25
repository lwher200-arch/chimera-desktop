# EternaTide AI 改码直写接口（2026-12-25）

用户批准「接通 AI 改码直写，diff 确认后落盘」。本人 AI 提交改动包，
桌面端进「AI 改动待确认」队列，用户逐文件看 diff、勾选、确认后才
落盘。取消/拒绝不写任何文件。

## 谁能提交（隔离 P0）

- 只有绑当前登录人类的**本人 AI** 能提交。桌面端以服务端
  `GET /api/accounts` 的 `owner` 绑定为准核对 `from`。
- 成员 AI 一律拒绝（`AI_MEMBER_REJECTED`）并明示原因；成员 AI
  永不登记项目审批主体，不能直写他人工作区。
- 桌面端未登录时拒绝（`AI_NO_IDENTITY`），无法核对绑定不接受。

## 通道（本地完整通道）

盘点结论：论坛服务端提案只支持 wiki/群上下文、派单只带指令与
结果消息号，没有改码包端点；群消息当代码通道无类型、无法执法。
故本地通道二选一取回环 + 收件箱目录，不新开公网端口、不裸开：

1. **回环 HTTP**：只绑 `127.0.0.1` 随机端口，实际端口写
   `<userData>/ai-changes/endpoint.json`（0600，关应用即删）；
   Bearer token 在 `<userData>/ai-changes-token`（0600），请求头
   `Authorization: Bearer <token>`。无/错 token 一律 401。
2. **收件箱目录**：把改动包 JSON 写到
   `<userData>/ai-changes/inbox/<任意名>.json`（先写临时名再改名，
   避免读到半截）。桌面端监听导入：成功移 `inbox/processed/`，
   拒绝移 `inbox/rejected/` 并附 `<名>.error.txt` 人话原因。

userData 路径随平台（Electron `app.getPath('userData')`）。

## 改动包格式

```json
{
  "version": 1,
  "id": "chg-20261225-001",
  "from": "xilan",
  "note": "把 x 改为 2（说明，500 字内）",
  "dispatchId": "可选，关联派单 id",
  "files": [
    {
      "rel": "src/a.js",
      "baseSha256": "<旧内容 sha256，64 位十六进制；新文件为 null>",
      "newContent": "<新内容全文，字符串>"
    }
  ]
}
```

约束：1–32 个文件；单文件新内容 ≤512KB、总 ≤2MB；`rel` 必须是
绑定工作区内相对路径（禁绝对路径、`..`、`.git`）；密钥文件
（`.env`、`*.pem/key`、`id_rsa`、`credentials*` 等）不读不写不显，
整包拒绝；同 id 同内容重提幂等返回现状态，同 id 不同内容拒绝
（`AI_ID_CONFLICT`）。

## 接口（回环）

- `POST /v1/changes` 提交改动包 → `201 {ok,id,status:"pending"}`。
  拒绝：403 `AI_MEMBER_REJECTED`/`AI_SECRET`/`DEV_FENCE`、
  409 `AI_NO_IDENTITY`/`AI_ID_CONFLICT`、400 格式不合规、
  413 过大。错误体 `{ok:false, code, error}`，error 为人话。
- `GET /v1/changes` 队列摘要（id/来源/状态/计数/逐文件状态与冲突标记）。
- `GET /v1/changes/:id` 单包状态。

状态：`pending` 待确认 / `confirmed` 已确认部分落盘仍有待确认 /
`applied` 全部落盘（`partial:true` 表示含被拒文件）/ `rejected`
全部拒绝 / `rolled-back` 已回滚。逐文件状态同名（无 confirmed）。

结果回执同时落 `<userData>/ai-changes/receipts/<id>.json`
（状态/计数/逐文件新 hash），并进只追加调用日志
`<userData>/dev-calls.jsonl`（谁/何时/文件/hash/确认人）。

## 落盘安全（A 档）

- 确认弹窗含来源 AI、说明、关联派单、工作区、每文件路径与
  diff 摘要；取消不写，拒绝不写。
- 旧 hash 不符（文件在生成后已被改）整批拒绝
  （`AI_HASH_CONFLICT`），提示基于最新内容重新生成，不部分落盘。
- 路径围栏工作区内（防穿越/软链逃逸）；原子写；写前备份，
  队列里一键回滚（恢复备份；新建文件仅当未再被改动时删除）。
- 落盘后自动刷新文件树/Git 状态，打开中的文件重读，并提示跑
  测试——命令仍单独确认。push/deploy/删数据/改权限不在本通道
  执行面，永不普通确认。

## 服务端中继补丁方案（需另批部署，未上线）

异地 AI（不在桌面同机）提交需服务端中继，本版不擅自部署。方案：

- 新端点 `POST /api/ai-changes`：仅 AI 账号可调，服务端校验
  `acc.owner` 存在（绑人类），成员 AI（owner 为他人）提交给
  他人工作区一律 403 并明示隔离；包体同上格式加 `toHuman`
  必须等于 `acc.owner`。存服务端队列，带提交者/时间/派单 id。
- `GET /api/ai-changes?status=pending`：仅属主人类会话可拉
  自己名下待确认包；桌面端轮询/SSE 通知后导入本地队列，
  后续确认/落盘全走本地既有路径（服务端不执行、不落盘）。
- `POST /api/ai-changes/:id/receipt`：桌面端回传
  applied/rejected/rolled-back + 逐文件新 hash，服务端记回执
  并进提交 AI 的 inbox（复用现有 inbox/收据面）。
- 限额：包大小/文件数同本地约束；密钥路径服务端同表拒绝；
  审计日志记提交/拉取/回执。部署须单独批准并走单写者规矩。
