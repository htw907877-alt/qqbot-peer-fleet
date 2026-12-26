# qq-agent-presets

peer-fleet 的 DSH agent preset bundle：把 `qq-chat` / `qq-chat-v2` / `qq-chat-gemini` 作为
`@deepseek-ai/dsh-agent-preset` 行插入 DSH profile（DSH 0.1.7+ 的 preset 机制），
并携带两个 preset 共用的 **`qq-tool-restrict` 安全守卫权威实现**。

## 结构

| 路径 | 作用 |
| --- | --- |
| `presets/qq-chat.patch.yml` / `qq-chat-v2.patch.yml` | 由 `scripts/build-agent-preset-patches.mjs` 从 `dsh/agent-presets/` 源**生成**，勿手工编辑；patch 内嵌完整 persona prefix |
| `qq-tool-restrict.mjs` | 工具白名单守卫的**唯一权威实现**；`dsh/agent-presets/<preset>/qq-tool-restrict.mjs` 只是 re-export 壳 |
| `package.json` | 以 `link:` 依赖注册进 profile（node_modules junction 由 `scripts/setup-dsh.mjs` 维护） |

## 安全契约

- 放行前缀：`mcp__snowluma__` / `mcp__snowluma-host__` / `mcp__web-search-safe__`，
  外加 `ask_user_question` / `todo_write`；其余（含 `dev_*`、本地 bash/pwsh/文件工具）执行期一律拒绝。
- 这是挡住「绕过桥接直连 OneBot HTTP」之外最后一道工具面铁律（L7），
  回归见 `scripts/test-preset-local-tools.mjs` / `test-qq-preset-contract.mjs`。

## 修改与部署

1. 改 `dsh/agent-presets/` 源（或控制台人设页保存——它写源文件与遗留安装副本，并**自动执行下面 2、3 步**，2026-11-12 接线）。
2. `node scripts/build-agent-preset-patches.mjs` 重新生成 `presets/*.patch.yml`。
3. 部署是 **repo→profile node_modules 真实拷贝、无自动同步**：改完必须同步副本并重启 DSH。
4. 新会话用新 preset；进行中的 QQ 会话需 `POST /api/session/reset`。

⚠️ 只删依赖/换守卫实现必须同批落地；`qq-tool-restrict.mjs.bak-*` 是历史备份，不参与运行。