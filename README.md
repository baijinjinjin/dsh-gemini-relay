# dsh-gemini-relay

DSH ↔ Gemini Desktop 双向中继插件（v1.0）：

- 不修改 DSH 核心代码，不提取 Cookie，不反代 `gemini.google.com`。
- 配合独立无模型中继会话预设 `gemini-relay` 使用：user 消息入队转发到本机 `desktop-driver`（`127.0.0.1:8795`），Gemini 回答完成后通过 `relay_reply` 或桌面兜底抓取以 assistant 消息幂等写回原会话，绝不触发本地 LLM 二次推理。
- 暴露工具：`relay_reply`、`relay_status`、`relay_send`。
- 暴露本机 Web API：`/plugins/dsh-gemini-relay/{status,mappings,settings,jobs,jobs/:id,send,reply}`（`auth: 'required'`）。
- 注册 DSH 原生模型适配器：`provider: gemini-desktop` / `model: gemini-desktop-relay`（`inputModalities: ['text', 'image']`），并支持与 `dsh-gemini-image` 右侧栏「生图小会话」的 `ctx.llm.stream()` 动态转发分支互通。
- 协议与防循环保护：使用精简 3 行 `[DSH_RELAY sid=... job=...]` 封装；自动剥离 `<system-reminder>`，本地秒回 DSH 会话标题生成/更新请求，并熔断拦截递归 `[DSH_RELAY]` 回声；用户中止时联动 `POST /cancel` 停止桌面监听。
- 路由设置抽屉：支持持久化配置 `defaultGeminiUrl`、`replyMode`（`both|mcp|uia`）、`timeoutMs`（15s–600s）与 `wrapPrompt`；`both` 模式下对 UIA 回传保留 3500ms MCP 优先窗口。
- 图片与附件支持：
  - 原生图片块经 `attachments.imageHostPath` 解析，对无扩展名的 DSH sha256 blob 按 `mediaType` 自动复制到 `%TEMP%\dsh-gemini-relay-media\` 补齐后缀，由 `uia-send.ps1` 走 `Clipboard::SetImage` 原生粘贴。
  - 自动识别用户文本里的 `@"本地路径"`（含空格/中文路径）与无引号 `@X:\...` Windows 文件路径，仅在目标存在且为文件时去重附带发送（目录与不存在路径自动忽略），通过 Win32 Unicode 参数和 `Clipboard::SetFileDropList` 传递给 Gemini Desktop。
  - 非敏感媒体块形状日志写入 `~/.dsh/gemini-relay/adapter-media.log`。
- `GET /jobs` 返回按 `createdAt` 排序的任务列表（`state.json` 上限 200 条自动裁剪），包含 `replyText`；客户端启动/刷新时会恢复消息流，并在 `queued/sending/waiting` 任务存在时每 1.5 秒轮询更新状态标注和回复正文。
- 持久化状态：`~/.dsh/gemini-relay/state.json`。

## 安装

### DSH Web（CLI）

```bash
# 从 GitHub 仓库安装（推荐钉住 Release tag 或 commit）
dsh plugin --profile web add github:baijinjinjin/dsh-gemini-relay#v1.0.0

# 或下载 GitHub Release 中的 tarball 安装
dsh plugin --profile web add ./dsh-gemini-relay-1.0.0.tgz

# 校验配置层并重启
dsh --profile web --dump-config
```

### DSH Desktop

在 **Settings → Plugins → Add plugin** 中输入 `github:baijinjinjin/dsh-gemini-relay#v1.0.0` 或本地 `.tgz` 路径安装；完成后完全退出并重开 DSH Desktop。

> 提示：本插件需配合本机 `desktop-driver`（默认 `127.0.0.1:8795`）及 Gemini Desktop 桌面客户端使用。

## 卸载与清理

- **DSH Web**：`dsh plugin --profile web remove dsh-gemini-relay` 后重启 `dsh web`。
- **DSH Desktop**：在 **Settings → Plugins** 中停用并移除 `dsh-gemini-relay` 后完全退出并重开应用。
- **可选手动清理外部数据**：
  - 状态与日志：`~/.dsh/gemini-relay/`（`state.json`、`adapter-media.log`、`driver.log`）
  - 临时图片缓存：`%TEMP%\dsh-gemini-relay-media\`

## 升级

GitHub / tarball 安装方式不支持自动更新，请按：**停用 → 卸载 → 安装新版本 → 重启** 执行。

## 许可证

MIT，见 [LICENSE](LICENSE)。
