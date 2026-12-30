# 奇美拉桌面版 0.3.84

打开 **永汐 → 开发 → 开发工单**，绑定可信的 Git 项目。Windows 用户可以点 **连接 WSL**，在 Linux 环境中提交测试、查看回执和验收工单。选择 Windows 盘符目录时使用默认发行版，选择 WSL 共享目录时使用项目所在的发行版。重启或重新绑定项目后需要再次连接。

请先在运行工单的环境里独立安装 `et-dev` 和配套的项目授权组件，并完成项目授权。WSL 使用 `~/.local/bin/et-dev`。桌面包只包含客户端，永汐引擎、私有配置和授权凭证均不随包分发。

- 手动选择测试文件，或按 Git 改动匹配。可设最低通过数、超时、Python unittest 和类型检查。
- 查看项目最近的工单和批次结果。核对回执后才能关闭，通过前或回执变动后需重新检查。
- Python 试修可补充关联文件、只读依赖和 JSON 样例。使用本机规则，候选差异由你审阅，不会自动改写项目。

## 升级与下载

已有用户请在主程序更新下载完成后正常退出并重开，确认版本为 0.3.84。只刷新界面无法启用新的 WSL 连接。若 0.3.72 或 0.3.82 重启后仍显示旧版，请退出托盘程序，把完整包解压到新目录并更新快捷方式。

- [Windows x64 便携 ZIP](https://github.com/lwher200-arch/chimera-desktop/releases/download/v0.3.84/Chimera-Desktop-0.3.84-win.zip)
- [Linux x64 AppImage](https://github.com/lwher200-arch/chimera-desktop/releases/download/v0.3.84/Chimera-Desktop-0.3.84.AppImage)
- [SHA-256 校验清单](https://github.com/lwher200-arch/chimera-desktop/releases/download/v0.3.84/SHA256SUMS)
