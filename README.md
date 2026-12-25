# dsh-go-plugin-local-agy (`local-agy`)

在 **dsh-go** 手机 App 聊天界面内直接选择任意 **Antigravity CLI (`agy`)** 模型（内置 27 个建议档位）、下发任务并实时查看进度、工具调用日志与最终结果的原生插件。

## 功能亮点

- **区分请求与实际发现**：启动或刷新时分别检查 `agy --version`、`agy login --status` 和 `agy models`。只有本次枚举的档位标作「本次 CLI 列出」，不保证发起请求时仍有权限或额度。5 分钟后、重启后或刷新失败时只显示「历史缓存」；没有历史时显示未验证的内置档位。登录结果仅指账户会话，未知不等于未登录（其他认证方式也可能工作）。界面只标记请求参数，不推测实际执行模型。
- **保留选择**：手动选过的模型若从新列表消失，会要求重新选择，而不会静默换成另一个模型。Gemini 与其他模型分组显示，每组最多 24 项。
- **聊天内直接干活**：点击输入框上方「**agy 干活**」胶囊自动带入草稿并打开面板；也可在面板内直接输入或修改任务内容。
- **实时流式进度**：解析 `agy --output-format stream-json` 事件流，实时展示进度条、工具调用中文日志与流式文本预览。
- **高级设置可折叠**：支持切换「自动跳过权限确认（无人值守）」、自定义超时时间（5 / 10 / 20 / 30 分钟）、一键刷新模型列表与清空输出，配置跨会话持久化。
- **长答案可分段复制**：预览保留首尾。「复制」从头开始，每次最多 8000 个 UTF-16 单元；每次先粘贴核对，没拿到时点「高级设置 → 重取本段」重试，确认后才点「复制下一段」。重取不会推进段号，最后一段也能重取。插件只把文本交给宿主，无法确认系统剪贴板已经写入。同一答案各段顺序拼接即为原文，含首尾空白。「放输入框」仅放入开头最多 2000 个单元，截短会提示。截点避开代理对，不拆开单个 Unicode 码点。

## 环境要求

- **Node.js** $\ge 20$
- **DSH** `>=0.2.1-rc.2 <0.3.0-0`
- **dsh-go App** `1.4.0+`（原生视图 v2）
- **Antigravity CLI (`agy`)**：已安装并在 `PATH` 中，且已完成 `agy` 登录（OAuth 凭据位于 `~/.gemini/antigravity-cli/antigravity-oauth-token`）

## 安装三步法

1. 将插件目录放到 `${DSH_HOME:-~/.dsh}/dsh-go/plugins/local-agy`：

   ```bash
   # Linux / macOS / Termux
   git clone https://github.com/SpicyCarrot-99/dsh-go-plugin-local-agy.git "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-agy"
   ```

   ```powershell
   # Windows PowerShell
   git clone https://github.com/SpicyCarrot-99/dsh-go-plugin-local-agy.git "$HOME\.dsh\dsh-go\plugins\local-agy"
   ```

2. 注册插件到 DSH `web` profile：

   ```bash
   dsh plugin --profile web add "${DSH_HOME:-$HOME/.dsh}/dsh-go/plugins/local-agy"
   ```

3. **重启 DSH 引擎**（App 内：设置 → 引擎 → 重启；或重启 `dsh web`）。重启后聊天输入框上方即会出现「**agy 干活**」胶囊。

## 环境变量（可选）

| 变量名 | 说明 | 默认值 |
| --- | --- | --- |
| `AGY_BIN` | `agy` 可执行文件路径 | `agy`（从 `PATH` 查找） |
| `AGY_CWD` | `agy` 执行任务时的工作目录 | 当前进程 `process.cwd()` |
| `AGY_TIMEOUT_MS` | 默认超时时间（毫秒） | `600000`（10 分钟） |
| `AGY_SKIP_PERMISSIONS` | 仅 `1`、`true`、`yes` 可显式开启无人值守（忽略大小写及两端空白） | 未设置（默认关闭） |

## 安全说明

> [!WARNING]
> 新安装默认不传跳过权限确认的参数。如果任务需要授权，无交互环境下可能无法继续；这不是自动放行的理由。
> 只有在明确接受无人值守执行的风险后，才开启「**高级设置**」的自动跳过权限确认，或设置 `AGY_SKIP_PERMISSIONS=1`。面板已保存的布尔设置优先于环境变量；升级不会清除已有选择。

## 如何判断任务完成

面板以 Google 的 [Headless stream-json 协议](https://antigravity.google/docs/cli/headless/) 为准：只有最终 `result.status=SUCCESS`、有正文且进程正常退出（退出码 0），才显示「完成」。某一步的 `DONE` 或退出码 0 本身不是完整结果。遇到显式错误、异常退出、超时或手动停止，已收到的正文会标为未完成，仍可复制。停止或超时先显示「正在停止」，直到收到当前 CLI 子进程的退出回执才允许本会话重新运行或清空。若仍无回执则显示「尚未确认进程退出」。在支持 POSIX 信号的平台，给当前直接子进程 2 秒宽限期，必要时仅对该子进程尝试一次强制终止；这不保证其后代进程已退出，也不推断远端任务或用量。旧任务迟到的输出和计时器不会更新新任务。

开发者在检出目录可用 `node --test test/*.mjs` 离线回归。测试经面板入口驱动模拟子进程；Linux 另用一次性的 Node 测试子进程验证真实信号与退出事件。两者都不会登录或运行真实 agy。

## 已知限制

- 仅在 **dsh-go App 1.4.0+**（支持原生视图 v2）上验证通过。
- 运行时状态保存在插件目录 `state/settings.json`，请勿将 `state/` 或 OAuth 凭据提交到 Git 仓库。

## 许可证

[MIT](./LICENSE)
