# 本地改动说明（fox-404 fork）

基于 v1.22.1（upstream `hovancik/stretchly`）。本文件记录相对 upstream 的五项定制。

## 1. 「临时有事，等 5 分钟」按钮（snooze）

休息进行中，在「延后此次休息」和「跳过此次休息」之间新增一个按钮。点击后关闭休息窗口，
等待 `snoozeTime` 后重新弹出一次**完整时长**的同类休息。可连续点击，无次数限制。
与原有 postpone 按钮并存。

- 不增加 danger（这是正当的临时离开，不按"跳过"惩罚）。
- 不占用 `postponesNumber`，因此不受 `miniBreakPostponesLimit` / `longBreakPostponesLimit` 限制。
- 暂停/勿扰/排除应用等状态下，scheduler 行为与原休息调度一致。

涉及文件与位置：
- `app/breaksPlanner.js` `snoozeCurrentBreak()`：取消当前 scheduler，按当前休息类型重新计划。
- `app/main.js`：`snoozeMiniBreak()` / `snoozeLongBreak()`，两个 `ipcMain.on('snooze-*-break')`，
  `send-*-break-data` 返回值末尾追加 `snoozeEnabled`、`snoozeTime`、`snoozeStart`、`snoozeEnd`、
  `snoozeStyle`；IPC 处理器也会再次校验可用时段。
- `app/utils/context-bridge-exposers.js`：`window.breaks.snoozeBreak()`。
- `app/miniBreak.html` / `app/longBreak.html`：`<a id="snooze">`。
- `app/miniBreak-renderer.js` / `app/longBreak-renderer.js`：解构新参数、绑定点击、
  非 manualAwait 阶段按 `snoozeEnabled` 和当前时间显示按钮。
- 设置项：`snoozeEnabled`（默认 true）、`snoozeTime`（默认 300000ms = 5 分钟）、
  `snoozeStyle`（默认 `icon` 仅时钟图标，可选 `icon-text` / `text`）、
  `snoozeStart` / `snoozeEnd`（默认 `08:30` / `18:00`，起止相同表示全天可用）。
  `preferences.html` schedule 页有开关、样式下拉框和时段输入；翻译见 `break.snooze`、
  `preferences.schedule.enableSnooze`、`snoozeInfo` 及 `snoozeStyle*` / `snoozeWindow*` 键。
- 时钟图标：`app/images/breaks/break-snooze-clock.svg`。

## 2. 休息时隐藏倒计时

只隐藏休息窗口里的剩余时间文字（`#progress-time`），保留进度条。
手动完成阶段（manualAwait）的"已过去时间"文字也一并隐藏。

- 设置项：`hideCountdown`（默认 false）。
- `preferences.html` settings 页有开关和说明；翻译见 `preferences.settings.hideCountdown`、
  `preferences.settings.hideCountdownInfo`。
- 两个 renderer 的 `setInterval` 中，时间文字只在 `!hideCountdown` 时写入。

## 3. 轻量优化（降低空闲开销）

- 休息窗口 `setInterval` 间隔 100ms → 250ms；倒计时文字仍按秒变化才写入
  （`secondChanged`），顶部当前时间也从每 100ms 写 DOM 改为按秒写。
  进度条刷新率降低但肉眼无差异，减少 renderer 的定时器唤醒和 DOM 写入。
- 未改动打包体积、依赖清单、窗口数量或多显示器策略——这些会改变功能或需要单独评估。

## 4. 移除应用自身的网络功能

应用不再主动发起任何外网请求。注意：**Chromium/Electron 内建的 network service 进程仍然存在**，
它是运行时的一部分，不是 Stretchly 源码模块；这里移除的是 Stretchly 自己的联网功能。

删除的内容：
- 版本检查：`app/utils/versionChecker.js`（GitHub `api.github.com` fetch）、`planVersionCheck()` /
  `checkVersion()`、48 小时定时器、托盘「下载最新版」入口、相关设置与高级设置 UI。
- 设置同步：`my.stretchly.net/app/v2` 窗口、`electron-bridge.mjs`、
  `restore-remote-settings` IPC、托盘「同步偏好设置」菜单项、`hideSyncPreferences` 设置。
- 配套清理：`global` / `semver` 在 process preload 的暴露（仅供版本检查用）、
  `process.html` 与 `preferences.html` 的 CSP `connect-src` 从 `https://api.github.com` 改为 `'none'`、
  52 个语言文件里的相关键、以及 `test/versionChecker.js`。

保留：`shell.openExternal` 打开的官网/赞助/issue 链接（由系统浏览器处理，不产生本应用网络请求）、
本地音效与本地图片加载。

## 5. 个人成长系统本地事件导出（契约 v1.0）

- 新增 `stretchly events` CLI 命令，可按 ISO 8601 起始时间导出本地事件；默认输出严格匹配
  成长系统 `contracts/stretchly-events.schema.json` 的 JSON 数组（`id`/`type`/`plannedUtcMs`/
  `actualUtcMs`/`version`，8 类事件，按 id 去重）；`--format legacy` 保留旧的详细对象格式。
- 在 userData 内追加保存 JSONL 事件，新增 `work.started` 埋点与 `plannedUtcMs` 计划时间。
- 导出不包含休息想法正文、窗口标题、键盘输入、截图或设置快照。
- 契约说明与内部事件映射见 [docs/growth-integration.md](docs/growth-integration.md)。

## 6. 受权限控制的节律命令与执行回执（Issue P14 / P15）

- 新增 `stretchly control` CLI 与本地请求/响应机制：默认无任何授权，
  `--grant` / `--revoke` / `--list` 管理授权，`--apply` 执行命令并输出 JSON 回执，
  `--restore` / `--receipts` 处理恢复与回执查询。
- 支持 `pause`、`resume`、`postpone`、`set_rhythm`；每次命令都记录
  `growth-receipts.jsonl`（含回执 ID、状态、失败原因、执行与恢复时间）。
- `set_rhythm` 必须提供未来 `expiresUtcMs`，保存原设置快照到 `growth-rhythm.json`，
  到期（含重启后）自动恢复原配置并记录恢复回执；`restore` 幂等。
- 新增 `app/utils/growthContract.js`、`app/utils/growthControl.js` 与对应 vitest 单测。

## 本地仓库说明

- 本地历史最初由 zip 初始化，已通过 `git rebase --onto origin/trunk <zip-root> trunk`
  桥接到 GitHub fork（`fox-404/stretchly`）的上游历史，可直接推送。
- 前三项新增键只补了 `en.json` 与 `zh-CN.json`，其余语言回退英文；第四项删除的键已从全部 52 个语言文件移除。
- 运行方式：复用 `C:\Program Files\Stretchly` 的运行时，把改过的 `app` 挂为 `resources/app`，
  不需要下载 Electron 二进制。可运行目录：`C:\Users\fox\WorkBuddy\2026-11-30-10-32-30\stretchly-run`。
- `app/main.js` 顶部增加了 userData 隔离：优先用 `STRETCHLY_USER_DATA_DIR`，否则在独立运行目录
  （exe 目录下存在 `Stretchly.exe`）时自动使用该目录下的 `user-data`；源码目录运行保持原行为。
- 启动前必须确保 `ELECTRON_RUN_AS_NODE` 未设置，否则 Electron 会退化成 Node 而不加载界面。
