# dsh-restart 实现说明

本文件面向想了解机制、排查问题或二次开发的读者；日常使用看 [README.md](README.md)。

## 1. 文件结构

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半边：注册 `/restart`、`/reload` 命令及无会话同源接口 `/api/dsh-restart/*`，探测运行环境，选择重启路径 |
| `desktop-restart.js` | Windows 桌面支持：识别 DSH Desktop Host、构造并启动作业对象之外的 PowerShell 助手 |
| `restart-helper.ps1` | Windows 重启助手：等待、结束 Electron 主进程、等待 Host 退出、重新启动 DSH Desktop |
| `client.js` | Client 半边：侧边栏「更多」菜单两行、双击确认、状态展示（直接调用 `/api/dsh-restart/*`） |
| `cordis.patch.yml` | Bundle patch，插入 `dsh-restart` 插件行 |
| `locale/*.json` | 菜单中英文文案 |

## 2. 探测与重启流程

### Linux / systemd

1. 从 `/proc/self/cgroup` 取以 `.service` 结尾的路径，得到 unit 名。
2. 执行 `systemctl show -p LoadState -p Restart <unit>`。
3. 仅当 `LoadState=loaded` 且 `Restart=always` 时允许重启。
4. 重启方式：延迟 800ms 后调用宿主 `appExit(0)`，由 systemd 拉起；9 秒兜底 `process.exit(0)`。

### Windows / DSH Desktop

Windows 下没有 systemd，且 DSH Desktop 把整个进程树放进设置了
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Windows Job Object。插件自己 `spawn` 的
detached 助手也在作业对象里，Electron 一退就会被一起杀掉，不能用来重启。

因此 Windows 路径分三步：

1. **识别**：当前进程满足 `win32` + `process.versions.electron` +
   `ELECTRON_RUN_AS_NODE=1`，且 `tasklist` 查到的父进程映像名等于
   `process.execPath` 的文件名。父进程就是 DSH Desktop 的 Electron 主进程。
2. **拉起助手**：通过 `Invoke-CimMethod Win32_Process Create` 创建
   `restart-helper.ps1`。WMI 创建的进程落在 DSH Desktop 的作业对象之外，能活过应用退出。
3. **重启**：助手等待 3 秒让命令结果落盘 → `Stop-Process` 结束 Electron 主进程 →
   等待 Host 进程退出（必要时强杀）→ 等 1.5 秒释放单实例锁 → 用原
   `process.execPath` 启动 DSH Desktop。

## 3. 配置与状态

插件没有用户配置项。状态可通过 `/restart status` 查看：

- Linux：`unit=<name> Restart=always；运行中代理=N`，以及 `MainPID` 和启动时间。
- Windows：`运行方式=DSH Desktop；Host PID=<pid>，主进程 PID=<ppid>；运行中代理=N`。

Windows 助手日志：`%LOCALAPPDATA%\dsh-restart\desktop-restart.log`。

## 4. 边界

- 只处理当前 DSH 实例；不管理其他 DSH 进程或服务。
- Windows 重启是整窗重启，不保留启动参数；若从快捷方式带了特殊参数，重启后会丢失。
- Windows 下普通命令行 `dsh` 进程不走桌面路径，会提示不可用。
- Linux 下容器、用户级 scope、非 systemd 环境只支持 `/reload`。
- 重启会中断运行中的代理，不自动续跑。

## 5. 验证方法

### 静态检查

```powershell
node --check index.js
node --check desktop-restart.js
node --check client.js
powershell.exe -NoProfile -Command "[void][scriptblock]::Create((Get-Content -Raw -LiteralPath 'restart-helper.ps1'))"
```

### Windows 识别

安装后在 DSH Desktop 内执行：

```text
/restart status
```

应显示 `运行方式=DSH Desktop`，且 `主进程 PID` 等于任务管理器里 DSH Desktop 主进程 PID。

### Windows 助手（不重启 DSH 的模拟验证）

用临时目录启动一个假父进程和一个假应用 `.cmd`，调用 `spawnDesktopRestart({ target })`
指向假目标，确认：

1. 假父进程被结束；
2. 助手日志出现 `DSH Desktop started`；
3. 假应用写出 marker 文件；
4. 真的 DSH 进程不受影响。

### Linux

在 systemd 托管的测试服务里执行 `/restart check`，应返回「可以重启」；
未设置 `Restart=always` 时应返回「无法重启」并打印 drop-in 命令。

## 6. 代码结构

- `client.js` 优先从 `@deepseek-ai/dsh-client-ui-primitives/client` 加载浏览器组件；该子路径不存在或为空时回退到包根入口，以兼容 DSH 0.2.x 与 0.3.x。
- `client.js` 的 `inject` 保留 `'remote.commands'`：DSH 0.4.0-rc.2 中 Cordis 仍通过 P19 兼容层将 `.` 规范化为 `:`（`remote:commands`），保留 `.` 写法可继续兼容 DSH 0.2.x / 0.3.x；未来移除 0.2.x / 0.3.x 支持（或升级至 0.5.x）时需迁移为 `'remote:commands'`。
- DSH 0.4.0-rc.2 兼容核对范围：`commands.register`、`agents.list`、`hmr.reconcileProfile`、`connection.fetch.register`、`commandUi`（由 `@deepseek-ai/dsh-client-commands` 提供）、`locale`、`connection/reset`（双参数调用）、`sidebar.panellist.actions` 插槽与 `onDismiss`、以及 `dsh-client-ui-primitives/client` 的 6 个导出符号。
- `probe()` 是唯一的运行环境探测入口，返回 `ok` / `absent` / `unavailable`。
- `ready()` 接受 `restart === 'always'`（Linux）或 `restart === 'desktop'`（Windows）。
- `spawnDesktopRestart()` 接受可选的 `target` 注入，仅用于测试；生产路径从
  `detectDesktopHost()` 自动取父进程信息。
- `restart-helper.ps1` 的所有路径参数都由 Node 侧用绝对路径传入，日志只写 PID、路径和时间。
- `ctx.inject(['connection'], ...)` 注册 4 条精确路由（受 DSH Host/Origin 与 owner 鉴权保护）：
  - `GET /api/dsh-restart/check` → `{ kind, text }`
  - `GET /api/dsh-restart/status` → `{ kind, text }`
  - `POST /api/dsh-restart/reload` → `{ kind, text }`
  - `POST /api/dsh-restart/restart`（可选 JSON 体 `{ force?: boolean }`，非布尔值返回 400）→ `{ kind, text }`
  响应统一带 `Cache-Control: no-store` 和 `X-Content-Type-Options: nosniff`。宿主未提供 `connection` 时插件仍正常加载，slash 命令继续可用。
  Windows DSH Desktop（Electron）下前端 `fetch('/api/dsh-restart/*')` 的 IPC 转发尚未验证。
