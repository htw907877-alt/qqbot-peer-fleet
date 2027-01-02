<div align="center">

# qqbot-peer-fleet

**让两个 AI 像群友一样在 QQ 群里协同接话、互不抢麦、记人不被改名骗。**

面向标准 **OneBot v11**（NapCat / Lagrange / LLOneBot / SnowLuma）的**免 DSH、零 Python、纯 Node.js** 开源双 Bot 社交与主动记忆框架（同时支持任意 OpenAI 兼容 API 直连与可选 DSH 双轨切换）

简体中文 | [English](./README.en.md)

[![CI](https://github.com/htw907877-alt/qqbot-peer-fleet/actions/workflows/ci.yml/badge.svg)](https://github.com/htw907877-alt/qqbot-peer-fleet/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Protocol OneBot v11](https://img.shields.io/badge/Protocol-OneBot%20v11-5fa8ff)](#真实部署指南3-步免-dsh-直连版)

[界面预览](#界面预览) · [协同分镜](#双-bot-群聊协同怎么运转) · [对比优势](#和普通单轮-qq-bot-有什么区别) · [30 秒免登录试玩](#30-秒零风险本地沙箱体验) · [真实部署](#真实部署指南3-步免-dsh-直连版) · [架构细节](#架构概览)

</div>

---

## 界面预览

以下截图均采自本仓库自带的隔离模拟沙箱（仅使用占位 ID `100000001` / `100000002` 与合成演示数据，零真实账号与隐私信息）：

**Fleet Console 双 Bot 总控制台（`:3202`）—— 运行状态、模型热切、降级链与双层主动记忆预览**

![Fleet Console 双 Bot 总控制台](./docs/assets/fleet-console.png)

**单 Bot 控制台（`:3200` / `:3201`，深色模式）—— 实时连接健康、运行模式切换与人格配置**

![单 Bot 控制台（深色模式）](./docs/assets/bot-console.png)

---

## 双 Bot 群聊协同怎么运转

以演示群 `group:200000001`（`Bot-Alpha` + `Bot-Beta`）为例，一次完整的多智能体群聊协作流程如下：

1. **泛问抽签不抢麦**：`成员A` 在群里发问「今晚部署完双 Bot 怎么验证协同？」（未 `@` 任何人），两台 Bot 同时收到事件，先向共享裁判（`coordinatorUrl`）发起抽签，由 `Bot-Alpha` 拿到先手。
2. **先手回复并交棒**：`Bot-Alpha` 结合当前未读水位线分条回应核心验证步骤；发完后主动通知对端控制台（`peerApiUrl`）交棒。
3. **后手带上下文增量补充**：`Bot-Beta` 在先手完结后才被唤醒，读取包含 Alpha 刚发消息在内的最新上下文，只补充「互聊熔断与冷却」细节，避免复读撞车。
4. **单点 `@` 优先直达**：管理员 `@Bot-Alpha` 追问时跳过抽签，直接由被点名的 Bot 响应。
5. **互聊熔断防死循环**：两位 Bot 连续互相接话达到上限后自动熔断，进入 30 分钟空闲冷却期（准点闹钟任务不受冷却影响）。
6. **后台防冒充提纯与无痛换新**：收发事件同步写入 `raw-events.jsonl` 并强绑真实 `userId` / `isOwner` / `isPeerBot`，后台增量提纯更新三件套记忆；长会话空闲期先排干提纯、确认近况卡非空，再执行非破坏性热换新。

---

## 和普通单轮 QQ Bot 有什么区别

| 维度 | 普通单轮 LLM QQ Bot | `qqbot-peer-fleet` |
| --- | --- | --- |
| **多 Bot 同群协作** | 各自为战，要么同时抢话刷屏，要么互聊陷入无限复读 | 共享裁判抽签 + 单点 `@` 优先 + 后手等待交棒 + 互聊熔断（30 分钟冷却） |
| **群聊节奏与潜水** | 几乎每条消息都机械触发回复，Token 消耗快、像客服脚本 | 二代拟人状态机（Social-v2）：未读水位线、入站合批、自主潜水/接话、引用归属与分条节奏 |
| **长期记忆与防冒充** | 只存聊天昵称文本，群友改名成管理员即可套话或污染记忆 | 源头强绑真实 `userId` / `isOwner` / `isPeerBot` + 6 道确定性代码闸门维护三件套记忆 |
| **长会话成本与上下文** | 上下文越滚越贵，手动清空对话又丢失近期约定与待办 | 空闲期先排干提纯并校验近况卡非空，再执行软换新，保留待办、闹钟与线索 |
| **运维与模型热切** | 换模型、调思考强度通常要改配置并重启进程，掉线断流 | Fleet Console（`:3202`）一键在线热切模型与降级链、回滚记忆快照、管理周期日程 |
| **部署依赖与门槛** | 常强依赖特定桌面宿主或重型 Python 向量库 | **免 DSH / 零 Python**：任意 OpenAI 兼容 API + 内置 `node:sqlite` FTS5 即可独立运行（也可双轨切回 DSH） |
| **上手试玩门槛** | 必须先登录小号、配好协议端与大模型 Key 才能看到界面 | 内置 `npm run demo:local`，30 秒免 QQ / 免 DSH 拉起完整 3 控制台本地沙箱 |

---

## 30 秒零风险本地沙箱体验

无需登录 QQ、无需安装 DSH、也不触碰既有端口（默认 `3200` / `3201` / `3202`，如被占用会自动顺延到空闲端口）：

```bash
git clone https://github.com/htw907877-alt/qqbot-peer-fleet.git
cd qqbot-peer-fleet
npm install
npm run demo:local
```

启动后终端会打印 3 个仅监听 `127.0.0.1` 的控制台网址与临时随机令牌。按 `Ctrl+C` 一键停止并自动清理全部临时目录。

---

## 真实部署指南（3 步免 DSH 直连版）

前提条件：
- Node.js `>= 22.13`（内置 `node:sqlite` FTS5，**无需 Python**）
- 任意 OpenAI 兼容 API（DeepSeek / OpenAI / Ollama / vLLM 等），**无需安装 DSH**
- 已登录测试小号并开启 HTTP + 正向 WS 的 OneBot v11 协议端（NapCat / Lagrange / LLOneBot / SnowLuma）；双 Bot 请分配独立端口（如 Bot 1：`3000`/`3001`，Bot 2：`3002`/`3003`）

```bash
npm install        # 1. 安装依赖（零 Python / 零专有 SDK）
npm run init       # 2. 问答式生成配置（默认 Direct 免 DSH 模式，支持自定义 API Base URL / 环境变量）
npm run up         # 3. 单终端一键拉起 Bot 1 + Bot 2 + 总控台（Ctrl+C 优雅停止全部）
```

如需同时使用 **DeepSeek Harness (DSH)**，可在向导中选择 `DSH 模式`，或随时运行双轨切换命令：

```bash
npm run setup:dsh                                       # 可选：挂载 DSH 预设与插件（自动备份，支持 --restore）
npm run switch:runtime -- --bot bot1 --engine direct    # 或切换为 dsh（支持 --restart 优雅重启）
```

常用运维命令：

| 命令 | 作用 |
| --- | --- |
| `npm run doctor` | 1 秒只读体检（Direct 模式自动跳过 DSH 扫描，直检 API 端点与 OneBot） |
| `npm run token` | 一键复制总控制台令牌到剪贴板（加 `-- --bot1` 或 `-- --bot2` 复制单 Bot 令牌） |
| `npm run sync:snowluma` | SnowLuma 用户重新同步端口与令牌（自动拦截双号撞端口） |
| `npm run switch:runtime -- --bot bot1 --engine direct` | 在 Direct 直连与 DSH 模式之间跨平台安全切换（自动软换新交接） |
| `npm run setup:dsh -- --restore` | 可选：一键还原 `setup:dsh` 修改前的 `~/.dsh/profiles/<profile>` |

<details>
<summary>进阶：手工配置字段参考</summary>

`config.json` 与 `bots/bot2/config.json` 均已被 `.gitignore` 忽略，不会入库。也可手动复制 `config.example.json` / `bots/bot2/config.example.json` 编辑：

| 字段 | 说明 |
| --- | --- |
| `ownerQQ` | 管理员 QQ 号（私聊读文件、特权操作均严格校验此值） |
| `allow.private` / `allow.groups` | 允许响应的私聊与群号白名单；保持 `allowAllWhenEmpty: false`（默认 fail-closed） |
| `socialV2.wake.preSleepWaitEnabled` | 默认 `false`；仅在需要强制沉睡前观察窗口时改为 `true` |
| `socialV2.peer.coordinatorUrl` | 双 Bot 共享抽签裁判地址；**两份配置必须指向同一台**（通常都填 `http://127.0.0.1:3200`） |
| `socialV2.peer.peerApiUrl` | 对方 Bot 的控制台地址（Bot 1 填 `:3201`，Bot 2 填 `:3200`） |
| `socialV2.peer.secret` | 两份配置必须填写相同的随机共享密钥 |
| `memoryV2.active` | 主动记忆提纯端点配置（默认回环 `127.0.0.1:11434`；远程 HTTPS 需设 `"allowRemote": true` 并填 `apiKey`） |
| `memoryV2.diary` | 离线夜间小记配置（与 `memoryV2.active` 同构，默认关闭） |

如需分别在不同终端单独启动：`npm start`（Bot 1 `:3200`）、`npm run start:bot2`（Bot 2 `:3201`）、`npm run start:fleet`（总控台 `:3202`）。

</details>

---

## 架构概览

```mermaid
flowchart LR
  QQ["QQ / OneBot v11 协议端<br/>(NapCat / Lagrange / LLOneBot / SnowLuma)"]
  B1["qqbot-peer-fleet Bot 1<br/>Web Console :3200"]
  B2["qqbot-peer-fleet Bot 2<br/>Web Console :3201"]
  FC["Fleet Console 总控制台<br/>:3202"]
  LLM["任意 OpenAI 兼容 API<br/>(Direct 模式默认 · 零 DSH)"]
  DSH["DeepSeek Harness (可选双轨)<br/>受限预设 + MCP 工具"]
  MEM["独立记忆目录<br/>bm-data-peer-bot1 / bot2<br/>(node:sqlite FTS5 · 零 Python)"]

  QQ <-->|"HTTP / WS (独立端口)"| B1
  QQ <-->|"HTTP / WS (独立端口)"| B2
  B1 <-->|"互信抽签 & 交棒<br/>(coordinatorUrl / peerApiUrl)"| B2
  B1 <-->|"Direct 直连"| LLM
  B2 <-->|"Direct 直连"| LLM
  B1 -.->|"可选双轨"| DSH
  B2 -.->|"可选双轨"| DSH
  B1 --> MEM
  B2 --> MEM
  FC --> B1
  FC --> B2
```

### 核心模块与实现亮点

- **免 DSH 直连运行引擎（`src/runtime/direct-runtime.js` + `src/runtime/tool-registry.js`）**：实现与 DSH 完全同构的 18 项 `RuntimeAdapter` 契约，支持任意 OpenAI 兼容端点；进程内 `InMemoryTransport` 零开销直连 `mcp-snowluma-safe` / `mcp-web-search-safe`；冻结静态前缀与排序后 `tools[]` 守住缓存；按模型 `contextWindow` 动态缩放紧急硬换新阈值，支持 400 视觉拒收自动剥图重试与悬空 `tool_calls` 崩溃自愈。
- **纯 Node.js 记忆检索工具引擎（`src/runtime/native-memory-tools.js` + `src/runtime/memosync-bridge.js`）**：基于 Node 内置 `node:sqlite` + FTS5（CJK Bigram + 短词整词），完整提供 5 个笔记工具、6 种 `edit_note` 局部编辑、`expected_checksum` 乐观锁与原子写盘，零 Python 子进程冷启开销。
- **通用 OneBot v11 客户端（`src/onebot-client.js`）**：纯 `ws` 实现的轻量正向 WebSocket 客户端，零专有 SDK 绑定。
- **双 Bot 同群协同（`src/peer-coordination.js`）**：单点 `@` 优先、共享裁判抽签、先后手交棒、互聊熔断 + 30 分钟空闲冷却、准点闹钟豁免。
- **二代拟人社交状态机（`src/social-v2.js`）**：未读水位线（`readThroughSeq`）、入站合批、自主潜水/接话、引用归属识别与拟人分条节奏。
- **双层主动记忆 v2（`src/active-memory.js` + `plugins/dsh-memosync/`）**：
  - `raw-events.jsonl` 源头绑定真实 `userId` / `isOwner` / `isSelf` / `isPeerBot`，防止改群昵称冒充；
  - 字节偏移增量尾读（`mtime + size + ino`）+ 6 道确定性代码闸门维护 `facts.md`、`ephemeral.json`、`continuity-card.md`；
  - 支持 `kw:` 口语同义别名检索（索引阶段生效、注入时剥离零额外 Token）。
- **离线夜间日记（`src/core/offline-diary.js`）与空闲期热换新（`src/core/session-rollover.js`）**：主观小记独立于主记忆三件套；换新前先排干提纯并确认近况卡非空。
- **安全边界与视觉读图（`src/vision-image.js` + `src/safe-fetch.js`）**：Worker 隔离盒式滤波解码、像素/RGBA 预算、DNS 与逐跳重定向 SSRF 防护、本地控制台 `Host` / `Origin` / `timingSafeEqual` 校验；远程 Utility LLM 亦受私有 IP 与重定向阻断保护。
- **频道隔离历史检索（`qq_search_history`）+ Token 峰谷账本**：按单一会话精确过滤，账本默认零内置数据。

---

## 测试与隐私闸门

GitHub Actions 在 `ubuntu-latest` 与 `windows-latest` 上自动执行验证，`macos-latest` 可通过 `workflow_dispatch` 按需手动触发。本地也可按需运行：

| 命令 | 作用 |
| --- | --- |
| `npm test` | 校验预设补丁 + 运行全量核心单元测试与回归脚本 |
| `npm run test:smoke` | 隔离临时端口拉起双真实 `bridge.js` + 协同接口 + Fleet Console 端到端冒烟 |
| `npm run test:privacy` | 验证隐私扫描对仓库 0 命中且能拦截合成泄漏样本 |
| `npm run test:setup` | 在临时 `DSH_HOME` 验证 `setup-dsh.mjs` 安装与幂等性 |
| `npm run privacy-scan` | 扫描当前工作树中的 QQ 号、本机路径、密钥与禁用文件 |
| `node scripts/test-token-economy.mjs` | 运行水位线、唤醒快照与防重发回归（46 项） |

---

## 常见排障

- **控制台返回 `401`**：检查粘贴的令牌是否与对应 `state/*-token` 文件完全一致（不要带多余空格），或直接运行 `npm run token`。
- **双 Bot 启动报 `EADDRINUSE`**：两个账号不能共用同一组 OneBot 端口（如 `3000`/`3001`），请为 Bot 2 改用 `3002`/`3003` 后重新同步。
- **SnowLuma 刷新不到 QQ 主进程**：部分旧版内置 `node.exe`（如 `v22.13.0`）可能枚举不到 QQ 进程，改用系统 Node v24 运行 `./index.mjs` 即可。
- **Bot 已读消息但很少接话**：确认控制台里已启用示例角色卡（`bot-alpha` / `bot-beta`）；思考强度为 `high` 时模型倾向克制潜水，可切换到 `low` 或 `medium`。
- **主动记忆/日记调用公网 API 被拒**：出于安全默认仅允许本机回环地址，连接远程 HTTPS OpenAI 兼容端点时必须显式设置 `"allowRemote": true` 与 `apiKey`。

---

<details>
<summary>开源边界说明（仅代码空壳与精简清单）</summary>

本仓库仅包含双 Bot 桥接、群聊协同、主动记忆、离线日记、热换新与控制台的**纯代码外壳**、通用示例角色卡与默认 `fail-closed` 配置模板。不包含任何个人记忆库、夜间日记正文、Token 账单记录、私有角色卡、真实 QQ/群号、私有代理渠道名、语音/TTS 语料或手机控制脚本。

相对私有实验全量版已移除：
- 全部语音 / TTS / ASR / Colab 模块；
- 全部手机 ADB 控制脚本；
- 全部个人记忆、日记、账本数据与私人角色设定。

</details>

## License

[MIT](./LICENSE)
