# 永汐 AI 操作异地中继 + 数据链锚定（P2）

2026-12-25，用户批准 P2 开工知悉风险。设计：`DESIGN_P1P3.md` §二
（本机 `~/workspace/forum-work/ai-operate-eternatide-20261225/`）。
P1 本机操作面见 `AI_OPERATE_P1.md`；P3 受托执行 L2 另批，未实现。

异地本人 AI 把签名加密的操作包提交到服务端中继，属主桌面拉取后
本地验签、解密，进 P1 待确认队列——仍 L1 逐包确认，不因异地来源
降级。服务端只存密文与哈希，看不到包体；桌面再验一次签，服务端
被攻破也不能伪造包执行。成员 AI 无登记、无令牌，双重拒绝（P0
隔离不变）。

## 协议定版（与服务端线同协议，勿改）

信封：

```json
{
  "v": 1,
  "id": "relay 包 id（AI 生成，唯一）",
  "ai": "本人 AI 账号名",
  "owner": "属主账号名",
  "idempotencyKey": "与包内一致",
  "expiresAt": "ISO 时间",
  "ciphertext": "base64(JSON 容器)",
  "ciphertextHash": "sha256(ciphertext 字符串) hex",
  "signature": "Ed25519 签名 base64"
}
```

- 签名串 = utf8 `JSON.stringify([1,id,ai,owner,idempotencyKey,
  expiresAt,ciphertextHash])`，Ed25519 签名后 base64。
- `ciphertext` = base64(JSON `{v:1, alg:'x25519-hkdf-sha256-aes256gcm',
  epk, iv, tag, data}`)，epk 为临时 x25519 公钥 DER spki base64，
  iv/tag/data 均 base64。明文是 P1 操作包 JSON。
- 加密：临时 x25519 ECDH(桌面公钥) → HKDF-SHA256
  （salt=sha256(epkDer 原始字节)，info=`chimera-ai-ops-relay-v1`，
  32B）→ AES-256-GCM，AAD=utf8(`id|ai|owner`)。信封字段被改即
  解密失败。

端点（基地址与桌面同一口径，主公网/备尾网）：

| 端点 | 谁调 | 说明 |
|---|---|---|
| `POST /api/ai-ops/keys` `{ai,aiPubPem,desktopPubPem}` | 人类 Bearer | 登记 AI 公钥 + 桌面公钥 |
| `POST /api/ai-ops` | AI | 提交签名信封，成功回 `{id,status,expiresAt}` |
| `GET /api/ai-ops/pending` | 人类 Bearer | 桌面拉取待处理包，回 `{pkgs:[...], frozenAi:[...]}` |
| `POST /api/ai-ops/:id/receipt` `{status,receiptHash}` | 人类 Bearer | 桌面回传终态 |
| `GET /api/ai-ops/:id` | AI | 查状态/收据 |
| `POST /api/ai-ops/anchor` `{headHash,fromSeq,toSeq,count,deviceIdHash}` | 人类 Bearer | 数据链锚定，回 `{anchorHash,ts,toSeq}` |
| `GET /api/ai-ops/anchors` | 人类 Bearer | 拉锚点对账，回 `{anchors:[...]}` |

## AI 侧异地提交用法

参考实现就是桌面仓 `lib/aiOpsRelay.js` 的纯函数（Node ≥18，
`generateAiKeys/encryptPackage/signEnvelope`），异地 AI 可直接复用
同一文件，避免协议漂移。

1. **生成 Ed25519 密钥对**（只生成一次，私钥 AI 自己保管，绝不
   进聊天/论坛私信/仓库）：

   ```js
   const { generateAiKeys } = require('./lib/aiOpsRelay');
   const { aiPubPem, aiPrivPem } = generateAiKeys();
   ```

2. **登记**：把 `aiPubPem` 交给属主人类，在桌面永汐「AI 操作」区
   经 IPC `dev:ai-relay-register` 登记（本地登记表
   `userData/ai-ops-relay/registry.json` 0600 + POST 服务端 keys）。
   登记回包带 `desktopPubPem`——AI 加密包体用它。桌面公钥也可由
   人类从中继状态（`dev:ai-relay-status`）读出转交。未登记的 AI
   提交的包桌面拒绝且不解密。
3. **加密 + 签名 + 提交**：操作包格式同 P1（含本人 AI 令牌指纹，
   令牌仍须先在桌面签发）；包内 `actor.ai`、`idempotencyKey` 必须
   与信封一致，桌面核对不符拒绝。

   ```js
   const crypto = require('crypto');
   const { encryptPackage, signEnvelope } = require('./lib/aiOpsRelay');
   const env = {
     v: 1,
     id: 'relay-' + crypto.randomBytes(8).toString('hex'),
     ai: '汐澜', owner: 'coldhao',
     idempotencyKey: pkg.idempotencyKey,
     expiresAt: pkg.expiresAt,
     ciphertext: encryptPackage({ pkg, desktopPubPem, id, ai, owner }),
   };
   signEnvelope(env, aiPrivPem); // 补 ciphertextHash + signature
   // POST /api/ai-ops，body=env（AI 身份鉴权按服务端线口径）
   ```

   注意 `encryptPackage` 的 `id/ai/owner` 必须与信封字段逐字一致
   （AAD 绑定）。
4. **查状态**：`GET /api/ai-ops/:id`。状态流：待桌面拉取 → 进
   待确认队列 → 终态 `executed/rejected/expired/conflict/error`。
   桌面离线时包在服务端排队，过期自动失效。
5. **收据**：终态后桌面回传 `{status, receiptHash}`，
   `receiptHash=sha256(收据 JSON)`，收据本体同 P1
   （`{receiptId,op,ai,workOrderId,confirm,result,chainSeq}`），
   AI 据 `chainSeq` 与属主数据链互引。拒绝/过期/冲突都回执，
   不静默丢包；本地验签失败/无登记同样回 `rejected` 清队。

桌面侧自动行为：主进程每 60 秒（已登录时）拉 pending → 验签 →
解密 → `ops.submit(pkg,{source:'relay'})` 进待确认队列 → 回传
终态收据 → 按触发条件锚定。失败记 bugLog 不崩，下个周期重试。
永汐 AI 操作区状态行显示已登记 AI / 待回执数 / 上次锚定。

## 数据链锚定

- 触发：链头距上次锚定 ≥100 条，或有新事件且距上次锚定 ≥10 分钟
  （从未锚定视为到期）；仅剩 `chain.anchor` 事件未锚时不因时间
  空转。手动立即锚定走 IPC `dev:ai-relay-anchor`。
- 锚定内容只有 `{headHash, fromSeq, toSeq, count, deviceIdHash}`：
  无路径、无内容、无 actor、无拓扑。`deviceIdHash` 是本机随机
  设备 id（`userData/ai-ops-relay/device-id`，0600）的 sha256；
  多设备各一条链，服务端只收锚点不合并事件。
- 成功后本地数据链追加 `chain.anchor` 事件
  （payload `{headHash,fromSeq,toSeq,anchorHash,offline}`），
  状态存 `anchorState.json`
  （`{lastAnchoredSeq,lastAnchorAt,deviceIdHash,pendingAnchor}`）。
- 离线：照常记链不阻塞；锚定失败存 `pendingAnchor` 标注离线区间
  （`offlineFrom/offlineTo`），联网下个周期补锚，补锚的
  `chain.anchor` 事件带 `offline:true` 与离线区间。
- 对锚校验（IPC `dev:ai-relay-verify`）：拉 `GET /api/ai-ops/anchors`
  逐条把锚定区间事件逐条重算 hash 并核 prevHash 链接，与锚定
  `headHash` 比对；改一字节历史事件，整链校验与锚点比对双报。
  其他 `deviceIdHash` 的锚点跳过。

## 熔断开关

- 桌面侧：环境变量 `CHIMERA_AI_OPS_RELAY=off` 启动即全停
  pull/回执/锚定（状态行明示已熔断）；本机回环/收件箱通道与
  社区功能不受影响。构造参数 `enabled:false` 同效（测试用）。
- 服务端侧：中继端点可独立关停（服务端线开关+回滚预案），关停
  不影响社区与本机通道；桌面拉取失败只记 bugLog 重试。
- 单 AI 撤销：删本地登记表对应条目即拒收该 AI 全部中继包
  （验签无登记）；P1 令牌撤销即时失效照旧，两道独立。

## 隔离边界

- 服务端零包体明文：只存密文、哈希、状态、过期时间；日志不打印
  包体与令牌。
- 社区面零新增可见信息：锚点、队列、收据不进社区专区与成员
  可见范围；成员 AI 提交/拉取/查状态全拒绝。
- 桌面私钥（x25519）只落 `userData/ai-ops-relay/desktop-private.pem`
  （0600），状态接口不回私钥；AI 私钥永不进桌面。
- 硬门不变：push/部署/删数据/改权限/网络写/改审批规则不设 op，
  异地包同样进不了这些路径；L1 逐包确认、展开才可勾照旧。

## 验收

`test/ai-operate-p2.js`（13 项）：加密往返、伪造签名拒、无登记
拒不解密、篡改密文 GCM 拒、pull mock 进队列、receipt 回传映射、
锚定 100 条/10 分钟触发、离线补锚标注、改一字节双报、熔断。
服务端端点为服务端线同协议实现，桌面侧 mock fetch 验形状；
真机异地端到端（异地 AI 提交→桌面确认→回执）未验，不等于验收。
