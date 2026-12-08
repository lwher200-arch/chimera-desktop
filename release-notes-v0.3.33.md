# Chimera Desktop v0.3.33 — 边栏版本戳改读运行时版本

## 为什么做

v0.3.32 轮 Driver A 首跑抓出真问题：边栏版本戳是 `renderer/index.html:76` 写死的
`v0.3.31`，升版只改了 `package.json`，没改它。当时临时修了（直接 main 提交
`c1a190e`），每版都靠人手记得改，迟早再漏。本版根治：边栏戳改读运行时版本，
以后升版自动跟 `package.json` 走。

## 改了什么

- `main.js`：新增 `ipcMain.handle('app:get-version', () => app.getVersion())`，
  紧贴已有的 `app:set-lang` 处理器，同一接线风格。
- `preload.js`：`window.chimera.app` 命名空间新增
  `getVersion: () => ipcRenderer.invoke('app:get-version')`。
- `renderer/index.html`：删掉边栏 `<div class="sidebar-foot">` 里的写死 `v0.3.32`，
  改为空 div，由渲染进程启动时填。
- `renderer/renderer.js`：新增 `fillSidebarVersion()`，启动即调用（登录态无关），
  取 `window.chimera.app.getVersion()` 填 `v<版本>`；取不到时留空，绝不显示错版本号。

纠正 v0.3.32 轮的一处口径：`main.js:789` 的 `currentVersion: app.getVersion()` 是
传给 `AppUpdater` 的构造参数，不是暴露给渲染进程的口。渲染进程真正能走的口是
preload `app:` 命名空间 + `app:*` IPC，本版就是按这条现有接线补的。

## 不改什么

不改任何 UI（除版本戳本身）、不改更新逻辑、不改心跳/上传/翻译等任何行为。

## 测试

- `npm test` 全过。
- 新增 `test/sidebar-version-stamp.js`：静态断言（HTML 里无写死版本戳、
  preload/main/renderer 三处接线都在）+ 动态断言（抽出 shipped 的
  `fillSidebarVersion` 源码跑在桩上：返回包版本时渲染 `v<包版本>`、返回假想
  下一版号 `9.9.9` 时渲染 `v9.9.9`、IPC 失败与空值时留空不崩不显示错版）。
- 专项套件全过；Driver A：边栏实测显示 `v0.3.33`，深浅主题切换、零 live 请求、
  零控制台错误。
