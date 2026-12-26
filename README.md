# qqbot-peer-fleet

**极简开源双 Bot 社交与主动记忆外壳** —— 面向标准 **OneBot v11**（兼容 **NapCat / Lagrange / LLOneBot / SnowLuma**）与 DeepSeek Harness（DSH）的群聊双 Agent 协同框架。

> **开源声明（仅代码空壳，零个人数据）**：本仓库仅包含双 Bot 桥接、群聊协同、主动记忆、离线日记、热换新与控制台的**纯代码外壳**与通用示例模板。不包含任何个人记忆库、夜间日记内容、Token 账单记录、私有角色卡、真实 QQ/群号、语音/TTS 语料或手机 ADB 控制脚本。所有白名单默认 `fail-closed`（空列表不放行）。

## 架构概览

```mermaid
flowchart LR
  QQ["QQ / OneBot v11 协议端<br/>(NapCat / Lagrange / LLOneBot / SnowLuma)"]
  B1["qqbot-peer-fleet Bot 1<br/>Web Console :3200"]
  B2["qqbot-peer-fleet Bot 2<br/>Web Console :3201"]
  FC["Fleet Console 总控制台<br/>:3202"]
  DSH["DeepSeek Harness (DSH)<br/>受限预设 + MCP 工具"]
  MEM["独立记忆目录<br/>bm-data-peer-bot1 / bot2"]

  QQ <-->|"HTTP / WS (独立端口)"| B1
  QQ <-->|"HTTP / WS (独立端口)"| B2
  B1 <-->|"互信抽签 & 事件<br/>(coordinatorUrl / peerApiUrl)"| B2
  B1 <--> DSH
  B2 <--> DSH
  B1 --> MEM
  B2 --> MEM
  FC --> B1
  FC --> B2
```

## 核心特性

- **通用 OneBot v11 接入（`src/onebot-client.js`）**：纯 `ws` 实现的轻量正向 WebSocket 客户端，无专有 SDK 绑定，兼容 NapCat / Lagrange / LLOneBot / SnowLuma。
- **双 Bot 同群协同（`src/peer-coordination.js`）**：单点 `@` 优先、泛问经共享裁判抽签决定先后手、后手等待先手完结再带新上下文回复、互聊次数熔断 + 30 分钟空闲冷却、准点闹钟豁免。
- **二代拟人社交状态机（`src/social-v2.js`）**：未读水位线（`readThroughSeq`）、入站合批窗口、自主决定潜水/接话、引用归属识别、拟人分条节奏与体面收尾。
- **双层主动记忆 v2（`src/active-memory.js` + `plugins/dsh-memosync/`）**：
  - 源头 `raw-events.jsonl` 强绑真实 `userId` / `isOwner` / `isSelf` / `isPeerBot`，阻断群聊改昵称冒充主人；
  - 后台增量读取（`mtime + size + ino + 字节偏移` 尾部缓存），经 6 道确定性代码闸门维护 `facts.md`、`ephemeral.json`、`continuity-card.md`；
  - 支持 `kw:` 口语同义别名检索（元数据参与索引、渲染时剥离零额外 Token）。
- **离线夜间日记（`src/core/offline-diary.js`）**：空闲时段生成第一人称主观小记，独立于主记忆三件套（支持本机回环 Ollama 或标准 OpenAI 兼容 HTTPS API）。
- **空闲期热换新（`src/core/session-rollover.js`）**：先排干提纯并确认近况卡非空，再执行非破坏性软换新，保留闹钟/待办/线索。
- **分级盒式滤波视觉读图（`src/vision-image.js` + `src/core/media-reader.js`）**：Worker 隔离解码，限制像素/RGBA 预算，SSRF + Fake-IP DoH 防护。
- **频道隔离历史搜索（`qq_search_history`）** + **Web 控制台（`:3200` / `:3201`）与 Fleet Console 总控台（`:3202`）** + **Token 峰谷账本**（代码框架，默认零数据）。

## 5 分钟零风险本地沙箱体验

无需登录 QQ、无需配置 DSH，也不触碰既有端口（默认占用 `3200` / `3201` / `3202`，如被占用会自动顺延到空闲端口）：

```bash
npm install
npm run demo:local
```

启动后终端会打印 3 个本机控制台网址及其临时随机令牌（按 `Ctrl+C` 一键停止并自动清理临时目录）。

## 真实接入指南（4 步极简版）

前提：Node.js `>= 22.13`、已登录测试小号并开启 HTTP + 正向 WS 的 OneBot v11 协议端（NapCat / Lagrange / LLOneBot / SnowLuma）、已运行的 DeepSeek Harness（DSH）。双 Bot 账号请使用不同端口（如 Bot 1：`3000`/`3001`，Bot 2：`3002`/`3003`）。

```bash
npm install        # 1. 安装依赖
npm run init       # 2. 问答式生成 config.json（自动探测 DSH 模型与 SnowLuma，自动生成共享密钥）
npm run setup:dsh  # 3. 挂载 DSH 预设与插件（自动备份，支持 --restore 一键还原）
npm run up         # 4. 单终端一键拉起 Bot 1 + Bot 2 + 总控台（Ctrl+C 全部停止）
```

常用配套命令：

| 命令 | 作用 |
| --- | --- |
| `npm run doctor` | 1 秒体检 6 层状态（Node / 配置对称性 / 端口冲突 / OneBot 探活 / DSH / 模型与 Utility LLM） |
| `npm run token` | 一键复制总控制台令牌到剪贴板（加 `-- --bot1` 或 `-- --bot2` 复制单 Bot 令牌） |
| `npm run sync:snowluma` | SnowLuma 用户重新同步端口与令牌（自动拦截双号撞端口） |
| `npm run setup:dsh -- --restore` | 一键还原 `setup:dsh` 修改前的 `~/.dsh/profiles/<profile>` |

<details>
<summary>进阶：手工配置字段参考</summary>

`config.json` 与 `bots/bot2/config.json` 均已被 `.gitignore` 忽略，不会入库。也可手动复制 `config.example.json` / `bots/bot2/config.example.json` 编辑：

| 字段 | 说明 |
| --- | --- |
| `ownerQQ` | 管理员 QQ 号（私聊读文件、特权操作均严格校验此值） |
| `allow.private` / `allow.groups` | 允许响应的私聊与群号白名单；保持 `allowAllWhenEmpty: false`（默认 fail-closed） |
| `socialV2.wake.preSleepWaitEnabled` | 默认 `false`；仅在你想强制沉睡前观察窗口时改为 `true` |
| `socialV2.peer.coordinatorUrl` | 双 Bot 共享抽签裁判地址；**两份配置必须指向同一台**（通常都填 `http://127.0.0.1:3200`） |
| `socialV2.peer.peerApiUrl` | 对方 Bot 的控制台地址（Bot 1 填 `:3201`，Bot 2 填 `:3200`） |
| `socialV2.peer.secret` | 两份配置必须填写相同的随机共享密钥 |
| `memoryV2.active` | 主动记忆提纯模型配置（本机回环直连；公网 HTTPS 需设 `"allowRemote": true` 并填 `apiKey`） |
| `memoryV2.diary` | 离线夜间小记配置（与 `memoryV2.active` 同构，默认关闭） |

如需分别在不同终端单独启动：`npm start`（Bot 1 `:3200`）、`npm run start:bot2`（Bot 2 `:3201`）、`npm run start:fleet`（总控台 `:3202`）。

</details>

## 测试与隐私闸门

| 命令 | 作用 |
| --- | --- |
| `npm test` | 校验预设补丁 + 运行核心单元测试与睡眠定时器回归 |
| `npm run test:smoke` | 隔离临时端口拉起双真实 `bridge.js` + 协同接口 + Fleet Console 端到端冒烟 |
| `npm run test:privacy` | 验证隐私扫描对仓库 0 命中且能拦截真实泄漏样本 |
| `npm run test:setup` | 在临时 `DSH_HOME` 验证 `setup-dsh.mjs` 安装与幂等性 |
| `npm run privacy-scan` | 扫描当前工作树中的 QQ 号、本机路径、密钥与禁用文件 |
| `node scripts/test-token-economy.mjs` | 运行水位线、唤醒快照与防重发回归（46 项） |

## 常见排障

- **控制台返回 `401`**：检查浏览器弹窗输入的令牌是否与对应 `state/*-token` 文件完全一致（不要带多余空格）。
- **双 Bot 启动报 `EADDRINUSE`**：OneBot 协议端中两个账号不能共用 `3000`/`3001`，请为 Bot 2 改用 `3002`/`3003` 等独立端口后重新同步。
- **SnowLuma 刷新不到 QQ 主进程**：部分旧版内置 `node.exe`（如 `v22.13.0`）可能枚举不到 QQ 进程，改用系统安装的 Node v24 运行 `./index.mjs` 即可。
- **Bot 已读消息但不太爱接话**：确认 Web 控制台里是否已选择角色卡（如 `bot-alpha` / `bot-beta`）；未选角色且思考强度为 `high` 时模型会倾向克制潜水，可切换到 `low` 档并启用示例角色卡。
- **主动记忆/日记调用公网 API 被拒**：出于安全默认仅允许本机回环地址，连接公网 HTTPS OpenAI 兼容端点时必须显式设置 `"allowRemote": true` 与 `apiKey`。

## 精简边界（相对私有全量版移除项）

- 移除全部语音/TTS/ASR/Colab 模块（`audio-ear` / `sensevoice` / `voice-tts` / `voice-core` / `colab` / `audio`）；
- 移除全部手机 ADB 控制模块（`mcp_phone.py`）；
- 移除全部私有记忆数据、日记正文、账本数据、私有渠道名与私人角色卡。

## License

MIT
