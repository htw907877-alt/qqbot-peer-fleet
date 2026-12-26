# dsh-memosync

让 DSH 会话自动沉淀进 Basic Memory 的插件：**采集**（用户消息 → 每日流水笔记）+ **召回**（最近流水投影 + 按当前话题 BM25 检索长期笔记，自动注入系统提示）。

## 为什么存在

2026-10-23 长期记忆从灵枢迁到 Basic Memory 后出现能力回退：灵枢自动落库 + 自动召回，Basic Memory 的 MCP 完全被动（不主动 write_note 就不写、不主动 search 就想不起来）。Basic Memory 自带 `bm hook` 不支持 DSH，所以在 DSH 侧补这两个钩子。与灵枢故意不同：**按天聚合**（一天一篇，不逐条建碎片）、**只采用户消息**、**不做脱敏以外的推断**（提炼留给模型）。

## 两个钩子

1. `session/event`（user/message）→ 过滤 → `redactSecrets` → 追加 `<root>/<inboxDir>/YYYY-MM-DD.md`
2. `system-prompt/assemble` → 注入【最近记忆】（流水投影，只留真人原话）+【相关的旧记忆】（BM25 top-N，`longTermNotes` 目录）。同一条消息的重复装配复用稳定的长期召回结果，语料快照只缓存基础 BM25 分；命中加成和新鲜度仍按次计算。

长期召回只合并标题、日期和正文完全相同的重复笔记，不会把内容相近但不同的笔记合并。

过滤链（全部实测事故驱动）：子代理 → 非真人（必须有 rpcId）→ 系统注入提醒 → **跨会话路由**（cwd 优先：`peer-fleet/state/agents` = QQ；内容标记兜底）→ 长度上限 → 垃圾/纯应答短语 → **QQ 无快照模板拦截**（R3）。

## 配置

| 键 | 默认 | 说明 |
| --- | --- | --- |
| capture / recall | true / true | 两个钩子各自可关 |
| root | ''（= bm-data） | 数据根，相对 `.dsh/`。**QQ 实例配 `bm-data-peer-bot1` / `bm-data-peer-bot2`**（M2 硬隔离） |
| inboxDir | inbox | 流水目录。QQ 用 qq-inbox，桌面用 inbox，互不串台 |
| maxUserChars | 1000 | QQ 实例配 6000：有意放行整块唤醒提示（实测 3.5k~7.5k 字符） |
| recallLines / maxChars | 12 / 4000 | 最近记忆注入规模 |
| longTermNotes / longTermCount | '' / 3 | 长期检索目录与条数；QQ 配 qq-bond |
| minChars / subagent / debug | 4 / false / true | 短消息过滤 / 子代理不记 / 逐事件日志 |

## 安全

- **脱敏在唯一落盘入口**（appendToInbox → redactSecrets）：【会话令牌】/Bearer/x-agent-token 只换值留标签。MCP 直写（write_note/edit_note）不经过这里——由 **sweepSecrets 定期清扫兜底**（M6）：采集事件驱动 + 1h 节流，形态规则 + 活令牌精确匹配，备份成功才改、单轮上限 20、fail-open，备份放 backups/memory-secret-sweep（继承紧 ACL）。
- 注入块打【不可信历史数据】边界 + `{{` 转义（宿主严格插值，裸 `{{` 会整轮 throw）。
- 所有失败 fail-open：写不进就少记一条，绝不影响对话。
- 召回只读自己的 root/inboxDir；QQ 的 MCP 另由 `--project qq` 硬约束（见 qq-agent-presets README 与 TODO M2）。

## 部署与回滚

- **repo 是权威源**（本目录）；部署 = `~/.dsh/profiles/desktop/node_modules/dsh-memosync/` 真实拷贝，无自动同步，**改完两边同步 + 重启 DSH**。`scripts/test-memosync.mjs` 有同步守卫。
- QQ 实例的配置在 preset 源 `dsh/agent-presets/qq-chat-v2/agent.cordis.yml` 的 memosync 行（改完跑 build-agent-preset-patches.mjs）。
- 回滚点：部署侧 `index.mjs.bak-pre-m2-20261112`（M2 root 可配改动前）。

## 测试

`node scripts/test-memosync.mjs`（已注册审计套件）：路由真值表、快照提取、流水投影、frontmatter 锚定剥离、脱敏规则、密钥清扫（备份/幂等/上限）、BM25 排序/降权/常用度/新鲜度、repo↔部署同步守卫。
## QQ 模板过滤（2026-11-21 R3）

- QQ 会话里带【本次消息快照】的唤醒仍保留完整原文；快照里的 messages 为空也正常，代表回复检查或定时唤醒。
- 带【当前角色】/【会话令牌】/【当前唤醒】等模板标记、但没有消息快照的 RPC 消息直接跳过，不写入 inbox，也不覆盖上一轮长期检索查询。
- 桌面纯文本不受影响。历史模板清理须先备份，不能用“无快照”一刀切：完整角色卡等历史文本没有快照但并非垃圾。
