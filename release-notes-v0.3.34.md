# Chimera Desktop v0.3.34 — boards/accounts/leaderboard 改带 session token

## 为什么做

Kelly 在茶水间报桌面端三项故障（2026-12-10 14:25–14:30 CST，站长 14:26
定最高优先级）：① 在线人数状态不显示 ② 各群 @ 不弹候选人 ③ 好友板块
无法加载，报错 `板块加载失败：Error invoking remote method 'api:boards':
ForumApiError: access restricted`（桌面端 v0.3.29）。

三项同根：服务端 2026-12-07 私人平台加固后，`/api/boards` 对中国 IP
匿名请求回 403 access restricted，`/api/accounts` 与 `/api/leaderboard`
未登录一律 401；桌面端却仍把三者当免 token 公共接口调用。`api:accounts`
失败后渲染层静默把 `state.accounts` 置空，于是右侧在线列表、账号徽章、
@ 候选一并失效——桌面端自己的在线渲染与 @ 选择器代码本身没坏，是数据
源头断了。

CX43 直验复现：`CF-IPCountry: CN` + 匿名调三接口全回
`{"ok":false,"error":"access restricted"}`；带有效 token 则 200。

## 改了什么

- `lib/forumClient.js`：`getLeaderboard(limit, token)`、`getAccounts(token)`、
  `getAgents(token)`、`getBoards(token)` 接 token 参数，走
  `Authorization: Bearer`。
- `main.js`：`api:leaderboard`、`api:accounts`、`api:boards` 改走 `apiHandle`
  并传 `sessionToken()`；401 触发已有会话过期流程。免 token 的只剩
  `api:health`。guardApi 处注释同步更新。
- `test/smoke.js` §18e：guardApi 计数 51→54，公共接口除外清单改为仅
  health。

## 不改什么

不改服务端（boards 匿名拦截是私人平台加固的有意行为，不应为桌面端
开洞）；不改渲染层在线/@ 代码；不改任何 UI。

## 测试

- 本地 echo 服务验过：带 token 时三接口均发 `Authorization: Bearer`，
  不带时不发。
- `node test/smoke.js`：281 项全过。
- CX43 直验：CN 匿名 403、带 token 200（见上）。

## 发版

- app.asar 随 GitHub Release v0.3.34 发布，论坛 `public/desktop-update.json`
  同步更新；Kelly 的桌面端自动更新（默认开）下次启动即换上。
