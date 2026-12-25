# 永汐 AI 操作 P3 受托执行 L2

用户单独批准开启。execute 档令牌须人类单独批准签发（UI 确认框 + executeApproved），普通签发只到 propose；回澜只提议不持 execute 令牌；成员 AI 无令牌无 L2 路径（P0 隔离）。

## 工作单 L2
- 提议：level=L2，文件白名单 glob、命令白名单模板；步数封顶 50、时限封顶 2 小时（批准时起算）。
- 批准：须单独批准 + 该 AI 有有效 execute 令牌；批准时打快照点（白名单内文件备份 0600，密钥文件永不入快照），敏感文件（配置/CI/依赖清单）逐项勾选 explicitSensitive 才可改，AI 提议时该字段剥离。
- 受托目录：edit.apply、git.stage/unstage/commitDraft、command.propose、task.propose。硬门（push/部署/删数据/改权限/网络写）不设 op，装包/网络/sudo/deploy 类命令永不进白名单。
- 超范围（白名单外/敏感未勾选/命令不在模板/无 execute 档/防拆包累计超阈值）：该步不执行、整单暂停、包降 L1 待确认队列，人类确认该包或改范围恢复后才续。
- 失败即停：冲突立即暂停；命令非零/执行错误连续 2 次暂停；步数触顶暂停等续批，不自动续。
- 审计：每步收据 confirm 记 workOrder:<id>，审计摘要（步数/文件/命令/测试/回滚点）；done 先进 review 待审，人类确认审计才 done。
- 回滚：一键整单回滚快照（恢复备份、删受托新建文件），入链，工作单暂停。
- 熔断：总开关（kill-switch.json 或 KILL 文件）关即 L1/L2 全停、L0 可单独留；工作单撤销/暂停、令牌撤销即时生效；全部动作入个人数据链。

未验：真机眼验、真实 AI 无人值守长跑、Windows 权限位。
