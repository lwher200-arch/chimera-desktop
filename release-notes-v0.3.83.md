# 奇美拉桌面版 0.3.83

Windows 版在退出后等待程序释放文件，再校验并替换主程序。正常退出后，下次启动使用新版。选择“立即重启”时会自动重新打开。下载文件或备份校验失败时保留原版。

## Windows 0.3.72 和 0.3.82 用户请看这里

旧版可能已下载更新，但重启后仍显示旧版。这个问题出在旧版更新器，反复点击更新无法解除文件占用。请先正常退出奇美拉，包括托盘里的程序，然后任选一种方式。

- **完整包**　下载 [Windows x64 完整版](https://github.com/lwher200-arch/chimera-desktop/releases/download/v0.3.83/Chimera-Desktop-0.3.83-win.zip)，解压到新的空目录，运行其中的 Chimera 桌面端.exe。保留原目录，记得更新快捷方式。
- **原目录升级**　解压 [Windows 补救包](https://github.com/lwher200-arch/chimera-desktop/releases/download/v0.3.83/Chimera-Repair-0.3.83-win.zip)，把含有 Chimera 桌面端.exe 和 resources 的旧版文件夹拖到解压出的 Upgrade.cmd 上。也可以将整个 Chimera-Repair-0.3.83 文件夹放到旧版 exe 旁边，双击其中的 Upgrade.cmd。无需联网或修改系统安全设置。

看到 Upgraded 或 Already at 0.3.83 后，正常打开程序，在设置中确认主程序版本为 0.3.83。升级工具只接受原版文件，会在 resources 中保留 app.asar.v旧版本号.随机编号.bak，不改用户数据。遇到版本不符、写入受限或系统禁止运行脚本时请用完整包。若要恢复文件，先退出奇美拉，另存当前 app.asar，再将备份改名为 app.asar。联网后仍可能提示有可用更新。

Linux x64 可使用 AppImage 或应用内更新。移动端不受影响。
