# dsh-go-plugin-local-agy (`local-agy`)

在 **dsh-go** 手机 App 聊天界面内直接选择任意 **Antigravity CLI (`agy`)** 模型（全量 27+ 档位）、下发任务并实时查看进度、工具调用日志与最终结果的原生插件。

## 功能亮点

- **全量模型一键直选**：自动分流为「Gemini 模型」与「Claude / GPT 模型」两个下拉菜单（严格符合 `view.schema.json` 单组 $\le 24$ 项规范），内置 27 档兜底并在后台/手动刷新 `agy models`。
- **聊天内直接干活**：点击输入框上方「**agy 干活**」胶囊自动带入草稿并打开面板；也可在面板内直接输入或修改任务内容。
- **实时流式进度**：解析 `agy --output-format stream-json` 事件流，实时展示进度条、工具调用中文日志与流式文本预览。
- **高级设置可折叠**：支持切换「自动跳过权限确认（无人值守）」、自定义超时时间（5 / 10 / 20 / 30 分钟）、一键刷新模型列表与清空输出，配置跨会话持久化。
- **超长答案友好展示**：面板内保留头部结论 + 尾部摘要，点击「**复制**」可获取最多 8000 字完整答案，点击「**放输入框**」可将结果填入聊天输入框。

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
| `AGY_SKIP_PERMISSIONS` | 设为 `0` 或 `false` 时默认关闭无人值守权限跳过 | `1`（默认开启） |

## 安全说明

> [!WARNING]
> 本插件默认开启「自动跳过权限确认（`--dangerously-skip-permissions`）」，以便 `agy` 在手机端无人值守时直接执行命令和读写文件。
> 如需更严格的控制，请在面板展开「**高级设置**」关闭该开关，或设置环境变量 `AGY_SKIP_PERMISSIONS=0`。

## 已知限制

- 仅在 **dsh-go App 1.4.0+**（支持原生视图 v2）上验证通过。
- 运行时状态保存在插件目录 `state/settings.json`，请勿将 `state/` 或 OAuth 凭据提交到 Git 仓库。

## 许可证

[MIT](./LICENSE)
