# 奇美拉桌面版 0.3.67

- 永汐个人服务只读先行（日程/文件/设备三面，L0 只读）：日程只读解析本地 ICS 文件（可配置路径，默认扫 userData/Documents/Desktop，无文件空状态明示不造假，畸形条目跳过计数、来源只回文件名）；文件只读浏览与按名搜索 Documents/Desktop/Downloads 白名单根（不读内容，realpath 围栏、软链穿越拒绝，密钥文件不读不显只回计数）；设备状态只回节点脱敏子集（seq/failures/blocked/最后同步与平台/版本，不回端口/IP/主机名等拓扑）。
- 接入统一 AI 操作面 L0 目录新增四 op：personal.schedule.list / personal.files.list / personal.files.search / personal.devices.status，本人 AI 只读自动加留痕，成员 AI 零权限。写操作不设 op，拒绝明示须 L1 另批；硬门（push/部署/删数据/改权限/网络写）不变。
- 永汐「个人服务」面板三卡，中英日文案（日文核心键、余回退中文）；旧主进程缺桥时降级明示不崩。热更新：界面包静默下载校验后无重启热换，主进程部分排队下次自然启动生效，不强制重启，登录态保留。未验：真机眼验、真实 ICS 样本（RRULE 不展开、TZID 不换算）、文件内容搜索未做、配置无设置 UI。

## 下载与更新

已开启自动更新的用户可等待客户端下载并校验更新：界面先无重启热换，主进程部分正常退出后再次启动生效。手动更新可下载 Windows x64 便携 ZIP 或 Linux x64 AppImage。app.asar 供客户端自动更新使用，renderer 包供无重启热换使用。移动同源版同步 0.3.67（versionCode 367）。
