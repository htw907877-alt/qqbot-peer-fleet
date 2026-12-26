# 权限与安全规则（RULES）

## 运行模式（四模式）

模式由**单 Bot 控制台**（默认 Bot 1 `http://127.0.0.1:3200`，Bot 2 `http://127.0.0.1:3201`）顶部的模式按钮切换，或直接通过 DSH 设置的 `qq-mode` 命名空间配置；统一双 Bot 总控制台默认监听 `http://127.0.0.1:3202`。控制台会同时写入 DSH 设置与本地 `state/mode.json`（Bot 2 对应 `bots/bot2/state/mode.json`）。

全新安装运行 `npm run setup:dsh` 后，默认模式为 `reserved2`；若已存在 `state/mode.json` 或 DSH 设置旧值，脚本不会覆盖。

| 模式 | 允许通道 | agent preset | 用途 |
| --- | --- | --- | --- |
| `chat` | 白名单群 + 白名单私聊 | `qq-chat`（安全聊天） | 日常聊天，回复文本自动转发 |
| `closed-agent` | **仅** 私聊 `ownerQQ` | DSH 默认 preset（完整工具） | 管理员在 QQ 私聊中操控 DSH |
| `reserved`（一代仿真） | 暂同 `chat` | `qq-chat` | 状态机控制观望/活跃/退场 |
| `reserved2`（二代仿真，默认） | 暂同 `chat` | `qq-chat-v2`（Bot 1）/ `qq-chat-gemini`（Bot 2） | 文本不自动转发，AI 通过工具自主看消息、发言、设置唤醒与潜水 |

> `closed-agent` 模式下管理员私聊会话拥有完整本地工具，该模式严格拦截所有非 `ownerQQ` 通道；切回 `chat` 或 `reserved2` 后自动重建低权限会话。

## 权限分层

| 主体 | 通道 | 权限 |
| --- | --- | --- |
| **管理员（`ownerQQ`）** | QQ 群 / 私聊 | 正常聊天 + 由桥接硬执行的管理命令（`/role <角色名>`、`/role off`、`/silent`、`/active`、`/reset`、`/status`） |
| **群友** | QQ 群 | 仅正常聊天；管理命令与控制词会被桥接拦截 |
| **管理员（本地控制台）** | `:3200` / `:3201` / `:3202` | 最高权限：需携带 `x-console-token`（运行 `npm run token` 一键复制），仅绑定 `127.0.0.1` 并校验 `Host`、`Origin` 与 `Content-Type` |
| **QQ 会话 agent（`chat` / `reserved2`）** | — | 最低权限面（见下） |

## QQ 会话 agent 硬边界

1. **无本地工具**：`qq-chat` / `qq-chat-v2` / `qq-chat-gemini` 预设不挂载终端、文件读写、子代理或工作流工具。
2. **工具白名单守卫**：`plugins/qq-agent-presets/qq-tool-restrict.mjs` 在执行期拒绝白名单外工具调用。精简开源版仅放行：
   - Bot 1：`mcp__snowluma__*`、`mcp__web-search-safe__*`
   - Bot 2：`mcp__snowluma-gemini__*`、`mcp__web-search-safe__*`
   - 宿主 B 站插件、手机控制插件、语音合成/转写插件及独立 Basic Memory MCP 均未包含在本精简壳中且保持禁用（`allowPhone: false`、`allowBili: false`）。
3. **只读联网安全抓取**：内置 `tool-web` 已关闭，统一走 `src/mcp-web-search-safe.js` 与 `src/safe-fetch.js`（仅 http/https、禁止 localhost/私有 IP/链路本地/CGNAT/凭据 URL、DNS 全解析校验、Fake-IP DoH、逐跳重定向校验与响应体限量）。
4. **发送强制白名单**：所有发送类工具的目标必须命中 `allow.groups` / `allow.private`；列表为空时默认拒绝全部（除非显式设置 `allow.allowAllWhenEmpty: true`）。
5. **敏感输出拦截**：回复文本若命中本机路径或凭据特征会被整条拦截不发送。
6. **跨会话记忆隔离（C1）**：`plugins/dsh-memosync/index.mjs` 按会话 `cwd` 隔离 `qqbot-peer-fleet/state/agents`、`peer-fleet/state/agents`、`bots/*/state/agents` 与桌面根会话，防止桌面记忆注入 QQ 群聊。
7. **文件读取边界**：`qq_get_file_content` 仅允许 `ownerQQ` 私聊发来的文本文件，群聊或他人一律拒绝。
8. **双层记忆与 Utility LLM 安全**：`src/active-memory.js` 与 `src/core/offline-diary.js` 默认仅允许回环地址（如 `http://127.0.0.1:11434/v1/chat/completions`）；访问公网 HTTPS API 需显式设 `allowRemote: true`，并执行 `isPrivateIp`、DNS 解析与 `redirect: 'error'` 校验。

## 提示词与角色分层

| 层 | 权威源 | 生效方式 |
| --- | --- | --- |
| **仿真提示词** | `dsh/agent-presets/<preset>/agent.cordis.yml` | 修改后运行 `npm run build:presets` 并同步部署副本（控制台保存/还原已自动通过 `src/preset-patch-sync.js` 重建并解析占位符写入部署目录），重启 DSH 生效 |
| **人格提示词** | `roles/<角色名>.md` | 桥接每轮消息前注入，保存即生效（不要在人格卡里写工具协议） |

- 仓库内的 `plugins/qq-agent-presets/presets/*.patch.yml` 保持可移植占位符（`__NODE_BIN__` / `__REPO_ROOT__` / `__WORKSPACE_ROOT__`），禁止提交带本机路径的生成物。
- 提示词修改端点严格拒绝携带 `x-agent-token` 的会话级调用。

## 常用运维命令

```bash
npm run init          # 交互式配置向导（支持 SnowLuma 自动发现与 NapCat/Lagrange/LLOneBot 手填）
npm run setup:dsh     # 挂载 DSH 预设与插件（自动备份，支持 --restore 一键还原）
npm run doctor        # 6 层只读体检（Node / 配置 / 端口 / OneBot / DSH / 模型 / Utility LLM）
npm run up            # 单终端拉起 Bot 1、可选 Bot 2 与双 Bot 总控制台（Ctrl+C 优雅落盘退出）
npm run token         # 复制总控制台令牌（加 -- --bot1 / --bot2 复制单 Bot 令牌）
npm run privacy-scan  # 发布前离线隐私与敏感信息扫描
npm test              # 预设一致性 + 核心单元测试
npm run test:smoke    # 隔离端口双 Bot 端到端冒烟
```

## 启停与事故兜底

- 在 `npm run up` 窗口按 `Ctrl+C`，或在总控制台（`:3202`）点击停止/重启，均优先调用本地鉴权 `POST /api/shutdown` 完成状态落盘与锁释放。
- 出现异常优先运行 `npm run doctor`，或查看 `state/bridge.log` / `bots/bot2/state/bridge.log`。
- 同一份配置不要同时启动多个 `node src/bridge.js` 实例（由 `bridge.lock` 防重保护）。
