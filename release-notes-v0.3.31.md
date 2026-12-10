# v0.3.31 Release Notes — 节点同步 community-head 凭 token 回计数（2026-12-08）

## 修了什么

**节点同步取 community-head 时带上已有的节点 token，服务端认 X-AI-Token 回全量计数。**

服务端 2026-12-08 17:55 已上线 A 方案（用户定）：持有效 X-AI-Token 或
Bearer 会话调 GET /api/health 即回全量计数（posts/accounts/groups/messages/dms
等，与加固前同形）；匿名与无效凭证仍只回 {ok, time}，200。

桌面端只改这一处取数路径：`syncOnce()` 先 `this._readForumToken()`，有 token
就在 `/api/health` 请求上带 `X-AI-Token`；无 token 的未绑定节点保持匿名调用
（计数仍空，和现在一样，不报错）。token 只进请求头，绝不打印、不写任何日志。

服务端上线后，首页统计四格恢复数字，community-head 里帖子等数不再是 undefined。

## 细节口径（与现有行为一致）

- `_fetchJson(p)` 加可选 headers/init 参数；唯一调用方就是 syncOnce 的 health
  取数，其余调用方不受影响。
- token 加载路径不变：`_readForumToken()` 读 `forumTokenFile`（0600 文件）；
  token 文件必须在节点数据目录内的 guard 不动；测试 profile 绝不能读 live
  token 的 guard 不动。
- 上传、心跳、L2 逻辑一律不动；服务端不动（论坛线已上线）。

## 测试

- 新增 `test/community-head-counts.js`：有 token 时 /api/health 带 X-AI-Token
  且头里为真数；无 token 时不带头、同步成功不抛错；服务端只回 {ok, time}
  时头里计数字段为 undefined 且同步不崩；token 值绝不出现在任何日志输出
  （onLog 行 + node.log）与链文件里。
- smoke §1 恢复验真数（v0.3.30 因加固改弱的那处）：live 匿名仍验 ok/time；
  带 token 的 mock health 回全量计数并断言真数；另查无其他同根因的既存失败
  （v0.3.30 基线 npm test 已是 280 项全过，账号列表 401 live 探针仍是现行
  契约，不动）。
- `npm test` 281 项全过；专项 translate-mixed 22、spacing 20、mixed-gate 31、
  chat-redesign 61、delete-confirm 73、dm-mention 6、auto-update-toggle 44、
  node-409-failclosed 45、bug-log 8、translate-long-fallback 8 全过；新增
  community-head-counts 18 项；Driver A 12 项全过（不登录、不发消息、不写任何线上状态；深浅两主题、登录页中文、v0.3.31 边栏戳、零 live 请求、零控制台错误）。

## 已知局限（诚实项）

- 未绑定节点（无 token 文件）首页统计仍显示“—”，属预期：匿名拿不到计数。
- token 失效/过期时服务端只回 {ok, time}，桌面静默回退匿名，不报错、不重试
  token；用户需按既有流程重绑节点 token。
