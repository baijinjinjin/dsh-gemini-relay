# dsh-gemini-relay

DSH ↔ Gemini Desktop 双向中继插件（v1.1）：

- 不修改 DSH 核心代码，不提取 Cookie，不反代 `gemini.google.com`。
- 配合独立中继会话预设 `gemini-relay` 使用：user 消息入队转发到本机 `desktop-driver`（`127.0.0.1:8795`），Gemini 回答完成后通过 `relay_reply`（MCP）或桌面 UIA 兜底抓取以 assistant 消息幂等写回原会话。
- 注册 DSH 原生模型适配器：`provider: gemini-desktop` / `model: gemini-desktop-relay`（`inputModalities: ['text', 'image']`）。**说明**：DSH 原生 `StreamChunk` 无 `image` 块，本插件回传图像时以 `wx` 模式落盘至会话 `cwd`（无有效 `cwd` 时兜底 `~/.dsh/gemini-relay/media/`）并通过 Markdown `![生成图像](filename.png)` 在文本流中渲染；API 生图仍由独立的 `dsh-gemini-image` 负责，未内置联动。
- 暴露工具：`relay_reply`、`relay_status`、`relay_send`、`relay_send_image`。
- 暴露本机 Web API：`/plugins/dsh-gemini-relay/{status,mappings,settings,jobs,jobs/:id,send,reply,media-command,media-command-error,media-request,media}`（`auth: 'required'`；本机回环回调端口 `127.0.0.1:8796`）。
- 协议与防循环保护：精简 3 行 `[DSH_RELAY sid=... job=...]` 封装；自动剥离 `<system-reminder>`，本地秒回 DSH 会话标题生成/更新请求，熔断拦截递归 `[DSH_RELAY]` 回声；用户中止时联动 `POST /cancel` 停止桌面监听。
- 路由设置抽屉：持久化配置 `defaultGeminiUrl`、`replyMode`（`both|mcp|uia`）、`timeoutMs`（15s–600s）与 `wrapPrompt`；`both` 模式下对 UIA 回传保留 3500ms MCP 优先窗口。
- 图片与附件支持：
  - **DSH → Gemini 方向**：原生图片块经 `attachments.imageHostPath` 解析，对无扩展名的 DSH sha256 blob 按 `mediaType` 自动复制到 `%TEMP%\dsh-gemini-relay-media\` 补齐后缀，由 `uia-send.ps1` 走 `Clipboard::SetImage` 原生粘贴；自动识别用户文本中的 `@"本地路径"`（含空格/中文路径）与无引号 `@X:\...` Windows 文件路径，仅在目标存在且为文件时去重附带发送（目录与不存在路径自动忽略），经 `Clipboard::SetFileDropList` 传递给 Gemini Desktop。
  - **Gemini 网页端 → DSH 方向（命令驱动，可选）**：通过 `relay_send_image` 工具或 `POST /media-request` 向 `GET /media-command` 长轮询下发抓图指令，由配套 MV3 Chrome 扩展 `gemini-image-bridge`（`v0.3.0`，无 `MutationObserver`、无手动按钮/弹窗）抓取指定生成图像（Canvas PNG）并经 `POST /media` 校验 PNG 魔数、按 `sha256` 去重后落盘；若文本回复已完成则自动补发纯 Markdown 图片消息。
  - 非敏感媒体块形状日志写入 `~/.dsh/gemini-relay/adapter-media.log`。
- `GET /jobs` 返回按 `createdAt` 排序的任务列表（`state.json` 上限 200 条自动裁剪），持久化于 `~/.dsh/gemini-relay/state.json`。

## 桌面端与网页端共存说明

- **仅开 Gemini Desktop、未打开 Chrome / 网页端**：纯文本中继、UIA 兜底与 `relay_reply` 正常不受影响；此时若调用 `relay_send_image` 抓图，会在超时或扩展报错后优雅返回 `504` / `502`，不会阻塞会话。
- **同时打开 Gemini Desktop 与 Chrome 网页端**：`desktop-driver` 仅操作桌面客户端，抓图扩展仅作用于 `https://gemini.google.com/*` 标签页，两者职责分离；若网页端未打开对应生图会话，可在 `relay_send_image` 中通过 `tabUrlContains` 与 `imageIndex` 指定目标标签页与图片。

## 前置条件

仅安装本插件无法独立完成闭环，需提前准备以下组件：

1. **Windows 桌面环境** + 已登录的 **Gemini Desktop** 客户端。
2. **DSH（`>=0.3.0-0 <0.4.0 || >=0.4.0-0 <0.5.0-0`，已适配 `0.4.0-rc.1`）** 与 **Node.js `>=22`**。
3. **`desktop-driver` 本机守护进程**：默认监听 `127.0.0.1:8795`，负责通过 UIA 向 Gemini Desktop 粘贴/发送消息、读取回复及响应 `/cancel`。
4. **`dsh-as-mcp` 插件**（若需走 MCP 快速回传 `relay_reply`、`relay_send_image` 或让 Gemini 读写本机文件）：默认监听 `127.0.0.1:8790/mcp`。
5. **本地 OAuth 2.1 网关**（如 `dsh-mcp-gateway.mjs`，默认监听 `127.0.0.1:8791`）：为 `dsh-as-mcp` 提供 OAuth 2.1 鉴权封装，建议用 Windows 计划任务常驻。
6. **Tailscale Funnel（或同类 HTTPS 反向隧道）**：将本机 `127.0.0.1:8791` 暴露为 `https://<your-node>.tailnet.ts.net` 等 HTTPS 地址，供 Gemini 远端连接 MCP。
7. **（可选）`gemini-image-bridge` MV3 Chrome 扩展（`v0.3.0`）**：仅在需要把 Gemini 网页端生成图命令驱动回传至 DSH 会话时安装（权限仅 `tabs`、`alarms` 与 `https://gemini.google.com/*`、`http://127.0.0.1:8796/*`）。

## 完整部署流程

1. **安装并启用 `dsh-as-mcp`**：确认 `127.0.0.1:8790/mcp` 处于监听状态。
2. **启动 `desktop-driver`**：确认 `127.0.0.1:8795` 监听正常，且本机已打开并登录 Gemini Desktop。
3. **启动本地 OAuth 2.1 网关**：确认 `127.0.0.1:8791` 监听正常（可用计划任务开机自启）。
4. **配置 Tailscale Funnel**：将 `127.0.0.1:8791` 暴露为 HTTPS 地址，并用 `tailscale status` 确认 `Funnel on`。
5. **在 Gemini 中注册 MCP 连接器**：填入你的 `https://<your-node>.tailnet.ts.net` MCP 地址并完成 OAuth 2.1 授权登录。
6. **安装 `dsh-gemini-relay`**：
   - **DSH Web（CLI）**：
     ```bash
     dsh plugin --profile web add github:baijinjinjin/dsh-gemini-relay#v1.1.2
     # 或使用 Release tarball：
     dsh plugin --profile web add ./dsh-gemini-relay-1.1.2.tgz
     dsh --profile web --dump-config
     ```
   - **DSH Desktop**：在 **Settings → Plugins → Add plugin** 中输入 `github:baijinjinjin/dsh-gemini-relay#v1.1.2` 或本地 `.tgz` 路径安装；完成后**完全退出并重开 DSH Desktop**。
7. **（可选）加载 `gemini-image-bridge` 扩展**：在 Chrome 打开 `chrome://extensions/` → 开启开发者模式 → 加载已解压的扩展程序（`gemini-image-bridge` 目录），保持目标 Gemini 网页标签页开启即可响应 `relay_send_image`。
8. **验证与日常使用**：
   - 可用 `Get-NetTCPConnection -State Listen -LocalPort 8790,8791,8795,8796` 核对四个本机端口。
   - 未在 Gemini 对话中挂载 `@Dsh As Mcp` 时，纯文本回传自动走 UIA 兜底；挂载后可走 `relay_reply` / `relay_send_image` 及本机文件/命令行工具。

## 升级、卸载与残留清理

- **升级**：GitHub / tarball 安装不支持自动更新，请按 **停用 → 卸载 → 安装新版本 → 重启** 执行。
- **卸载本体**：
  - DSH Web：`dsh plugin --profile web remove dsh-gemini-relay` 后重启 `dsh web`。
  - DSH Desktop：在 **Settings → Plugins** 中停用并移除 `dsh-gemini-relay`，然后完全退出并重开应用。
- **需手动清理的外部残留**（DSH 不会自动删除）：
  - 运行态、日志与兜底媒体：`~/.dsh/gemini-relay/`（`state.json`、`adapter-media.log`、`driver.log`、`media/` 及早期调试遗留的 `media-probe-*.png`）
  - 临时图片缓存：`%TEMP%\dsh-gemini-relay-media\`
  - 已落盘至各会话工作目录的 `gemini-relay-*.png`
  - 外部服务与网络：`desktop-driver`（`8795`）、OAuth 2.1 网关计划任务（`8791`）、Tailscale Funnel 配置、Gemini 中已注册的 MCP 连接器及可选的 `gemini-image-bridge` Chrome 扩展。

## 许可证

MIT，见 [LICENSE](LICENSE)。
