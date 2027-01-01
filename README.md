# dsh-restart

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）侧边栏「更多」菜单加两行：**重载插件** 和 **重启 DSH**。

当前版本：`0.1.6`。Linux（systemd 托管）与 Windows（DSH Desktop 桌面版）双平台支持；已兼容 DSH 0.2.x / 0.3.x / 0.4.x（按 `0.4.0-rc.2` 实测校验）；0.1.4 起侧边栏「更多」菜单改走无会话同源接口，不再要求打开会话，也不会向会话写入执行结果。

一句话：**能重载就别重启，必须重启时重启得干净。**

> English summary at the end.

## 简介与作用

改完插件、配置或宿主模块后，通常有两种生效方式：

- 小改动：**重载插件**，连接不断、页面不刷新、会话不丢。
- 需要整体换进程：**重启 DSH**，Windows 下窗口会关闭并自动重开，Linux 下由 systemd 立刻拉起。

具体能力：

- 侧边栏「更多」菜单直接操作，不需要打开会话、不需要记命令，结果只显示在菜单行内。
- 重启前检查运行环境；检查不通过时明确说明原因，不会把服务停掉。
- 有代理正在运行时先警告，二次确认后才中断。
- Linux 自动从 `/proc/self/cgroup` 识别主管 DSH 的 systemd unit，不写死服务名。
- Windows 自动识别 DSH Desktop 的 Host 进程与 Electron 主进程，由独立助手在应用进程之外完成重启。
- Windows 的重启链路已用与桌面版同款的 Electron 子进程验证；真实窗口的端到端重启请在保存工作后执行一次 `/restart` 确认（开发机没有自动触发，以免中断当前会话）。
- 0.1.4 的无会话同源接口 `/api/dsh-restart/*` 复用 `dsh-hi3d` 已验证的 `ctx.connection.fetch.register()` 模式；当前已完成语法检查、JSON 校验与 `dsh --profile web --dump-config`，Linux Web 与 Windows DSH Desktop 的端到端菜单点击**尚未在运行中进程实测**。

## 适用场景

- 插件更新后提示「需整体重启才生效」。
- 改动了宿主模块、未托管插件，HMR 无法就地替换。
- 配置变更需要重新创建进程才能加载。
- DSH Desktop 在 Windows 上运行，希望菜单里的「重启 DSH」真正可用。

## 如何安装和使用

要求：DSH 0.2.x、0.3.x 或 0.4.x（`>=0.2.2-rc.5 <0.5.0-0`；已按 `0.4.0-rc.2` 核对服务端与客户端 API 并在桌面版加载验证）。

1. 打开 DSH 的 **插件（Plugins）→ 添加插件（Add plugin）**。
2. 输入仓库地址 `https://github.com/wellsoren/dsh-restart`，或选择本地插件目录。
3. 安装并启用后刷新一次页面，菜单才会出现。
4. Linux：让 systemd 在 DSH 退出后自动拉起。执行一次 `/restart`，若未配置，插件会打印当前 unit 的 drop-in 命令，复制执行即可。
5. Windows：确认 DSH 是从桌面窗口启动的（不是命令行里的 `dsh` 子进程），菜单中的「重启 DSH」会自动走桌面重启路径。

菜单项：

| 菜单项 | 行为 |
| --- | --- |
| 重载插件 | 点击立即执行，结果显示在行内，约 1.5 秒后菜单收起 |
| 重启 DSH（空闲） | 第一次点击只检查，变成「再次点击以重启 / 3 秒内有效」；3 秒内再点才执行 |
| 重启 DSH（有代理运行） | 变成琥珀色警示「确认中断并重启 / N 个代理正在运行」；再点才执行 |
| 重启 DSH（条件不满足） | 变红并说明原因；修好后可以再点一次重新检查 |

命令：

| 命令 | 作用 |
| --- | --- |
| `/reload` | 立即重载插件与配置 |
| `/restart` | 检查后重启；有代理运行时拒绝并提示 |
| `/restart now` | 强制重启（跳过代理检查，仍校验运行环境） |
| `/restart check` | 只检查，不重启 |
| `/restart status` | 查看重启方式、Host/主进程 PID、运行中代理数 |

## 依赖和环境

- DSH：`>=0.2.2-rc.5 <0.5.0-0`。
- Linux：systemd 托管的 DSH 进程；需要 unit 设置 `Restart=always`。
- Windows：DSH Desktop 桌面版；使用系统自带的 Windows PowerShell 5.1，不额外安装依赖。
- 不依赖网络；不读取凭据文件。

## 边界和限制

- 重启会中断正在运行的回合和子代理，且不会自动续跑。
- Linux 只重启主管本进程的 systemd unit，不处理其他服务。
- Windows 重启会关闭整个 DSH Desktop 窗口再重新启动；以当前用户环境重新拉起，不保留启动时的特殊命令行参数。
- Windows 路径只支持 DSH Desktop 的 Host 进程；在普通命令行 `dsh` 进程里会提示不可用。
- 重载不是万能的：宿主模块或未托管插件会继续跑旧代码，提示「需整体重启」时请用重启。
- 完整边界、实现机制与验证方法见 [Instructions.md](Instructions.md)。

## 性能与安全

- 重载走宿主 HMR，通常 1 秒内完成；重启在 Windows 上约 5–10 秒，Linux 上取决于 systemd 的 `RestartSec`。
- Windows 助手只做四件事：等待、结束指定 PID 的 Electron 主进程、等待 Host 退出、启动原可执行文件；不写入注册表，不创建服务，不常驻。
- 助手日志位于 `%LOCALAPPDATA%\dsh-restart\desktop-restart.log`，只记录 PID、路径与时间，不记录凭据。
- 失败时不会强行结束不相关的进程：只有父进程映像名与 DSH Desktop 可执行文件一致时才执行重启。

## 注意事项

- 升级插件后重载或重启 DSH，再验证菜单行为。
- 从 `0.1.3` 及更早版本升级后，没有打开会话时也能直接点击侧边栏「更多」菜单里的「重载插件」和「重启 DSH」；若你在 Windows DSH Desktop 遇到菜单请求失败，可先用 `/restart`、`/reload` 命令替代。
- 不要在 DSH 正在执行重要任务时重启；有代理运行时菜单会二次确认。
- Windows 若安装了多份 DSH Desktop，请从需要重启的那份窗口内操作；插件按当前 Host 的父进程精确定位。
- 测试重启功能时先保存工作；被中断的回合不会恢复。

## 感谢

感谢 DSH 社区与所有插件开发者。

## 开源许可

[MIT](LICENSE)

## English

**dsh-restart** adds **Reload plugins** and **Restart DSH** to the DSH sidebar "More" menu.

- **Linux**: restart relies on systemd; DSH must be supervised by a unit with `Restart=always`.
- **Windows**: works inside DSH Desktop. A PowerShell helper launched outside the app's job object stops the Electron main process, waits for the Host to exit, then relaunches the original executable.

Commands: `/reload`, `/restart`, `/restart now`, `/restart check`, `/restart status`.

See [Instructions.en.md](Instructions.en.md) for implementation details and verification.
