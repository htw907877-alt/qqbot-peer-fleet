// QQ 桥接安全硬边界：只允许 QQ MCP 工具与少量无害模型侧工具。
//
// 本文件是 qq-agent-presets bundle 里的**唯一权威实现**，由 qq-chat / qq-chat-v2 两个
// agent preset 的 qq-tool-restrict 行共同引用（dsh/agent-presets/<preset>/qq-tool-restrict.mjs
// 只是个 re-export 壳，避免出现两份会漂移的实现）。
//
// 为什么引用方式是「包名/子路径」而不是 `./qq-tool-restrict.mjs`（DSH 0.1.7 的机制变化）：
//   0.1.5 的 preset 是 ~/.dsh/.agent-presets/<preset>/ 目录，相对名按 preset 目录解析；
//   0.1.7 的 preset 变成一条 loader 行，子行 name 按**声明它的 loader 上下文**
//   （= profile 目录 file:///…/.dsh/profiles/<profile>/）解析，因此 `./x.mjs` 会去找
//   profile 根目录下的文件（不存在）。bundle patch 文件只对 insert 行自己的 name 做
//   「相对 patch 文件锚定」（dsh-app-boot 的 anchorInsertedPluginNames），不会走进
//   preset 行的 config.plugins —— 所以守卫只能用**从 profile 目录可解析的裸说明符**。
//   该包以 link: 依赖注册在 profile package.json，node_modules junction 由
//   scripts/setup-dsh.mjs（或 dsh-super-injector 的 dev_heal_links）维护：
//   不写死任何绝对路径，仓库搬家后重建链接即可。
// 作用：
//  1) 用 tools.restrict 把本地执行/文件类工具与开发工具从**工具清单**里隐藏（注册期）；
//  2) 用 tools.guard 白名单兜底：任何不在允许范围内的工具，执行时一律拒绝。
//
// ⚠️ 第 1 条是铁律 L7 的落点，不是"附注"：仿真会话的 preset 永不包含本地工具。
//    `tools.guard` 只能拒绝**执行**，工具名仍会出现在模型的 schema 里——
//    那既不满足"仿真会话不得拥有本地执行能力"的注册期要求，也会诱导模型去调它。
//    所以本地工具必须同时出现在下面的 restrict 名单里。
export const name = 'qq-tool-restrict'

export const inject = ['tools']

/**
 * 本地执行 / 文件访问 / 进程控制类工具：仿真会话**不得**拥有。
 *
 * 名字**逐个核对过** DSH 0.1.7-rc.2 实际注册的工具名（来源包见每条注释），
 * 不是凭印象列举。教训：本名单初版把 `pwsh_persistent`/`bash_persistent`/
 * `cordis`/`goal_write`/`goal_read` 当成工具名，这五个**根本不存在**——
 * 而 `tools.restrict()` 对未知名字会抛错、被下面的 try/catch 逐个吞掉，
 * 于是坏名字**静默失效**。`test-preset-local-tools.mjs` 现在会把本数组与
 * DSH 真实工具名集合求差，专门防这类拼写假名。
 *
 * 2026-09-27 针对 0.1.7-rc.2 重新对账（不是逐个打补丁）：`dsh-tool-cordis` 仍在，
 * 但 `cordis_define`/`cordis_undefine`/`cordis_run`/`cordis_stop` 四个名字**已被删除**，
 * 现在只注册 `cordis_inspect_list`/`cordis_inspect_query`——旧名字留在名单里
 * 只会换来四条静默失效的 restrict（正是本名单最怕的失败模式），
 * 而新名字能读宿主运行期状态，属于必须隐藏的那一类，所以是**替换**不是删除。
 * 同一轮对账还补上了 0.1.7 新增的两个能力：
 *   - `load_workspace_dependencies`（自带 Python/Node/pnpm 的绝对路径 ⇒ 等于递上执行能力）
 *   - `list_subagent_models`（派生 agent 家族，暴露宿主模型路由配置）
 *
 * 来源包（0.1.7-rc.2）：
 *   dsh-tool-pwsh / -pwsh-persistent   → pwsh（persistent 变体注册的就是 "pwsh"）
 *   dsh-tool-bash / -bash-persistent   → bash（同上）
 *   dsh-tool-fs                        → read / read_image / write / edit
 *   dsh-tool-fs-search                 → glob / grep
 *   dsh-tool-str-replace-editor        → str_replace_editor
 *   dsh-tool-workspace-dependencies    → load_workspace_dependencies
 *                                        （返回内置 Python/Node/pnpm 的绝对路径）
 *   dsh-tool-subagent                  → subagent / subagent_fork / list_subagent_models
 *   dsh-tool-subagent-control          → send_message / interrupt_agent / list_agents
 *   dsh-tool-workflow / -ralph         → workflow / ralph
 *   dsh-tool-jobs                      → job_list / job_output / job_kill
 *   dsh-tool-todo / -skill / -present  → todo_write / skill / present
 *   dsh-tool-goal                      → get_goal / create_goal / update_goal
 *   dsh-tool-cordis                    → cordis_inspect_list / cordis_inspect_query
 *                                        （读宿主运行期状态；0.1.7 已无装载类工具名）
 *   dsh-plugin-guard（web profile bundle）→ dsh_snapshot / dsh_rollback / incident_resolved
 *                                        （读写 package.json/lockfile/patch 并 **spawn pnpm**）
 *   dsh-mode-boost（已装插件，当前未进 bundles）→ dev_mode_set / _status / _subagent
 *                                        （dev_mode_subagent 会派生 agent）
 *
 * ⚠️ 硬证据：2026-08-29 的一次 **qq-chat-v2 仿真会话**记录下来的工具清单里，
 * 除了 MCP 工具就只有 `ask_user_question`、`todo_write`、`dev_mode_*`、
 * `dsh_rollback`、`dsh_snapshot`、`incident_resolved`。也就是说
 * **`dsh_snapshot`/`dsh_rollback` 真的进过仿真会话的 schema**——本名单初版漏了它们。
 *
 * 2026-09-29 针对 DSH 0.2.0-rc.2 重新对账（同样不是逐个打补丁，而是拿安装包重扫）。
 * 对账工具：`node scripts/scan-dsh-tool-names.mjs`（可重复运行；它从已安装的
 * `@deepseek-ai/dsh-*` 里抽真实工具名，与本名单求双向差）。
 * 该轮结论：**旧名字全部还在**（0 个假名，0.1.7 那次替换后没有再次改名），
 * 但 0.2.0 的包里多出 13 个「危险语义」名字是名单没覆盖的，逐条判定如下：
 *
 *   ① 真的会进仿真会话、必须隐藏的（它们在**全局层**，所有 preset 都继承）：
 *      · `list_mcp_resources` / `list_mcp_resource_templates` / `read_mcp_resource`
 *        —— `dsh-base` 的 `mcp-resources` 行**默认启用**（cordis.patch.yml 里没有
 *        disabled），所以每个 QQ 会话都会继承这三个工具。`read_mcp_resource` 的
 *        `server` 参数可以指向**任意已配置的 MCP server**：用户一旦挂了
 *        filesystem 之类的能力型 MCP，QQ 群就通过它拿到了文件读取权。
 *        这正是 L7 要挡的那类越权路径，因此必须从 schema 里隐藏。
 *   ② 会派生 agent / 执行外部代码（当前只在 DSH 自带 preset 里挂载，QQ preset 不挂；
 *      列进来是**回归网**：别的 composition 一旦把它们推进全局层就被挡住）：
 *      · `subagent_codex` / `subagent_claude_code`（Codex / Claude Code 子智能体）
 *      · `spawn_teammate` / `team_task_create|get|list|update`（实验性 Team 模式）
 *   ③ 等于把插件装载权交出去 ⇒ 任意代码执行：
 *      · `plugin_manager`（安装/卸载/启停插件，内部会 spawn pnpm）
 *   ④ 无人值守的自我调度（`dsh-schedule`，0.2.0 起是可选 bundle）：
 *      · `schedule_create` / `schedule_list` / `schedule_update` / `schedule_delete`
 */
const LOCAL_EXECUTION_TOOLS = [
  // shell / 进程
  'pwsh', 'bash',
  // 文件读写
  'read', 'read_image', 'write', 'edit', 'str_replace_editor',
  // 文件检索
  'glob', 'grep',
  // 自带运行时（Python/Node/pnpm 的绝对路径）⇒ 等于把"跑代码"递给模型
  'load_workspace_dependencies',
  // 派生 agent 与编排（都能间接拿到 shell）
  'subagent', 'subagent_fork', 'list_subagent_models',
  'send_message', 'interrupt_agent', 'list_agents',
  'workflow', 'ralph',
  // 插件/cordis 运行期检查：能读宿主状态（0.1.7 起只有这两个名字）
  'cordis_inspect_list', 'cordis_inspect_query',
  // [2026-11-12, DSH 0.2.2] plugin-guard 已不在 bundles：dsh_snapshot / dsh_rollback /
  // incident_resolved 三个名字在全安装面零出现，保留只会 restrict 抛错被吞（静默失效）。
  // 会话/交付/任务面
  // 注意：`todo_write` 与 `ask_user_question` **故意不在**此名单——它们是下面
  // SAFE_EXACT 允许的无害模型侧工具，两边不能自相矛盾。
  'job_list', 'job_output', 'job_kill', 'skill', 'present',
  'get_goal', 'create_goal', 'update_goal',
  // 0.2.0 新增对账（见上方长注释的 4 类判定）：
  //   ① 全局层默认启用 ⇒ 真的会进仿真会话
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  //   ② 派生 agent / 执行外部代码
  // [0.2.2] subagent_codex / subagent_claude_code / spawn_teammate 已删除
  // （Team 改用标准 subagent / subagent_fork，见 upgrade-guide v0.2.1-rc.2）；
  // team_task_* 仍在注册，保留。
  'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  //   ③ 插件装载权（= 任意代码执行）
  'plugin_manager',
  //   ④ 无人值守的自我调度
  // [0.2.2] schedule_update / schedule_delete 删除，继任者 schedule_edit（含 update/delete
  // 两种 action）+ 新增 schedule_view（见 upgrade-guide v0.2.2-alpha.2）——必须覆盖继任者。
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  // [2026-11-21, R7] DSH 0.2.2 全安装面对账：文件补丁、终端/进程、Office 文件、
  // 宿主会话历史与插件市场元信息。QQ preset 当前不直接挂这些插件，但全局继承或
  // 后续 composition 一旦引入，执行期白名单之外的 schema 也绝不能暴露。
  'apply_patch',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'user_terminal_list', 'user_terminal_read',
  'office_render', 'office_convert', 'office_recalculate',
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  // 只读索引，不直接安装（安装仍由 plugin_manager 拦截）；隐藏宿主索引与包元信息。
  'plugin_market',
  // 已装但当前未进 bundles 的插件（一旦加回就是新口子）
  'dev_mode_set', 'dev_mode_status', 'dev_mode_subagent',
]

const KNOWN_DANGEROUS_GLOBAL_TOOLS = [
  // 本地执行面（见上）
  ...LOCAL_EXECUTION_TOOLS,
  // dsh-super-injector / 开发注入器（0.1.7-rc.2 实测注册的全局工具）
  // 说明：这些名字是**运行时**才出现的（注入即注册、卸载即消失），所以只能尽力 restrict；
  // 真正的边界是下面的执行期白名单。
  'dev_build_plugin',
  'dev_clear_routes',
  'dev_fix_patch',
  'dev_heal_links',
  'dev_inject_plugin',
  'dev_injected_list',
  'dev_install_package',
  'dev_plugin_status',
  'dev_release_plugin',
  'dev_reload_package',
  'dev_scaffold_plugin',
  'dev_self_test',
  'dev_stage_add',
  'dev_stage_call',
  'dev_stage_demote',
  'dev_stage_list',
  'dev_stage_promote',
  'dev_uninject_plugin',
]

// 供 test-preset-local-tools.mjs 导入并与 DSH 真实工具名对账，避免两份名单漂移。
export const RESTRICTED_TOOL_NAMES = Object.freeze([...KNOWN_DANGEROUS_GLOBAL_TOOLS])

// 执行期白名单：不在这些范围内的工具一律拒绝。
// 前缀覆盖 DSH MCP client 暴露的命名空间工具。
const SAFE_PREFIXES = [
  'mcp__snowluma__',
  // 容错别名：模型高频把 snowluma 拼成 snowluna（luma/luna 都是常见词根）。
  // 2026-10-20 实测：一整晚 164 次调用全栽在这个少一个 m 的拼写上，而且报错
  // 伪装成「不在白名单」，比「工具不存在」难排查得多。放行它只是让报错变准确；
  // 真正的解法是提示词里强制逐字复制（见 qq-chat-v2 preset 的第 0 条）。
  'mcp__snowluna__',
  'mcp__snowluma-host__',
  'mcp__snowluna-host__',
  'mcp__web-search-safe__',
  // QQ 专属长期记忆：2026-10-23 起**统一走 Basic Memory**（原 mcp__lingshu-qq__ 已下线）。
  // 为什么必须放行：basic-memory 是 QQ bot 唯一的长期记忆入口，
  // 不放行则 search_notes / write_note / grep 全部被 guard 拒绝。
  // 注意它含**写能力**（write_note/edit_note/delete_note）；
  // 上游 allow.groups 为空、allow.private 仅 owner，群里碰不到，故可放行。
  // ⚠️ 若将来放开群聊，务必先复查这一行。
  'mcp__basic-memory__',
]

// 手机侧特权命令：执行期精确拒绝；注册期隐藏对运行时注入的 MCP 工具无效，
// 已由 mcp_phone.py 源头移除这两个 schema（见 apply() 1c 与 mcp_phone.py docstring）。
// 必须放在 SAFE_PREFIXES 判断之前，否则会被 `mcp__phone__` 前缀整体放行。
// 只摘工具面的这两个名字，脚本内部 wake/tap 的 `su -c` 不受影响。
export const PHONE_PRIVILEGED_DENY = Object.freeze([
  'mcp__phone__phone_root',
  'mcp__phone__phone_shell',
  'phone_root',
  'phone_shell',
])

// ── 刷B站（dsh-bili-scroll）──────────────────────────────────────────────────
// 2026-10-23：用户明确要求把刷B站插件「当第二个刷B站入口」接进 QQ bot，含写操作。
//
// 为什么不能靠上面的 SAFE_PREFIXES：那 11 个工具是**宿主插件注册的裸名**
// （bili_search / bili_run / bili_config …），根本没有 mcp__ 前缀，前缀匹配一个都盖不住。
// 所以走下面这个精确名单（在 guard 里单独判断，放在前缀检查之前）。
//
// 放进来的权力，明确记账：
//   · bili_run          → 能直接发起一轮刷B站（会花 token、会真的往 B站 投稿评论/私信）
//   · bili_config       → 能改额度 / dmMode / dmUid / autoComment 等设置
//   · bili_reply        → 能发评论（插件内部还有一道 autoComment 的闸，关着时会拒绝）
//   · bili_login_start  → 能出登录二维码（agentToken 绑定，只有 owner 扫得到结果）
//   · 其余是只读（search / subtitle / comments / status / whoami / setup / login_poll）
//
// ⚠️ 前提条件（改这里之前先确认）：config.json 的 allow.groups 必须为空、
//    allow.private 只有 owner。一旦放开群聊，这些写工具就等于对群里所有人开放。
export const BILI_READONLY_TOOLS = Object.freeze([
  'bili_whoami', 'bili_search', 'bili_subtitle', 'bili_comments',
])

export const BILI_PRIVILEGED_TOOLS = Object.freeze([
  'bili_status', 'bili_reply', 'bili_run', 'bili_config', 'bili_setup', 'bili_login_start', 'bili_login_poll',
])

const BILI_HOST_TOOLS = [...BILI_READONLY_TOOLS, ...BILI_PRIVILEGED_TOOLS]

// 关于 qq_get_file_content（读管理员发来的文本文件，2026-10-15 加）：
// 它落在上面的 `mcp__snowluma__` 前缀里，**自动放行**。这是有意的，因为它的
// 安全边界不在工具层而在桥接层 —— /api/files/message → readMessageFile 强制三条闸门：
//   ① 只认 private:<ownerQQ>（别人发的文件直接 403）
//   ② 只允许文本类扩展名（.md/.txt/.json/.csv/.log/.py/... 拒绝可执行与二进制）
//   ③ 大小上限 + NUL 字节二进制探测 + 内容截断
// 关键区别：它只能读「**某条 QQ 消息里附带的**文件」，**不能读本机任意路径** ——
// 这正是它与 read/glob/grep 的本质差异（那三个必须 deny，见 LOCAL_EXECUTION_TOOLS）。
// 所以放行它只多了「主人主动发来的文件」这一条通道，不扩大本机访问面。

// ── 灵枢记忆的隔离闸门 ───────────────────────────────────────────────────────
// 桌面 profile 里 @furongjun1999/dsh-memory 是**全局 bundle**，它在全局层注册了
// 裸名工具 `lingshu_cg` / `lingshu_stg`，指向 ~/.dsh/.dsh-memory（DSH 助手的记忆）。
//
// 这是**跨会话信息泄漏面**：QQ 角色若能调它，就能读到「WS token 修复」「bridge 补丁」
// 「装插件」这类运维记忆 —— 既污染人格，也可能让它复述不该知道的系统信息。
// 因此这里显式 deny 这两个裸名，只允许 mcp__lingshu-qq__* （独立记忆根）。
//
// 为什么用 deny 而不是只靠白名单：白名单已经会拒（它们不在 SAFE_PREFIXES 里），
// 但 deny 还会把它们**从工具 schema 里隐藏** —— 模型看不到就不会尝试调用，
// 既省 token、也避免它反复撞 403 后被诱导去找别的路径。
const QQ_LINGSHU_BUNDLE_TOOLS = [
  'lingshu_cg',
  'lingshu_stg',
]

// 无害模型侧工具：ask_user_question 用于把问题转给管理员/用户，
// todo_write 仅维护任务列表。若后续 preset 不再挂载这些工具，保留无害。
const SAFE_EXACT = new Set([
  'ask_user_question',
  'todo_write',
])

export const BASIC_MEMORY_CORE_SUFFIXES = Object.freeze([
  'search_notes',
  'grep',
  'read_note',
  'write_note',
  'edit_note',
])

export const BASIC_MEMORY_REDUNDANT_SUFFIXES = Object.freeze([
  'basic_memory_diagnostics',
  'build_context',
  'cat',
  'create_memory_project',
  'delete_note',
  'delete_project',
  'fetch',
  'find',
  'list_directory',
  'list_memory_projects',
  'list_workspaces',
  'ls',
  'man',
  'move_note',
  'read_content',
  'recent_activity',
  'schema_diff',
  'schema_infer',
  'schema_validate',
  'search',
  'tail',
  'view_note',
])

const BASIC_MEMORY_ALL_SUFFIXES = [...BASIC_MEMORY_CORE_SUFFIXES, ...BASIC_MEMORY_REDUNDANT_SUFFIXES]
const BASIC_MEMORY_REDUNDANT_SET = new Set(BASIC_MEMORY_REDUNDANT_SUFFIXES)

const SNOWLMA_TOOL_SUFFIXES = [
  'qq_collect_sticker',
  'qq_get_active_members',
  'qq_get_file_content',
  'qq_get_forward_msg',
  'qq_get_group_history',
  'qq_get_group_members',
  'qq_get_message_detail',
  'qq_get_message_images',
  'qq_get_my_recent_messages',
  'qq_get_prompt',
  'qq_get_recent_messages',
  'qq_get_self_image',
  'qq_get_sticker_image',
  'qq_get_unread_messages',
  'qq_list_groups',
  'qq_list_stickers',
  'qq_list_voices',
  'qq_listen_audio',
  'qq_mark_read',
  'qq_memory_append',
  'qq_memory_clear',
  'qq_memory_query',
  'qq_search_history',
  'qq_memory_remove',
  'qq_reply',
  'qq_report_feedback',
  'qq_send_burst',
  'qq_send_group_message',
  'qq_send_message',
  'qq_send_poke',
  'qq_send_private_message',
  'qq_send_sticker',
  'qq_send_voice',
  'qq_set_sticker_remark',
  'qq_set_wake_config',
  'qq_slang_query',
  'qq_slang_submit',
  'qq_social_state',
  'qq_speak',
  'qq_status',
  'qq_sticker_note',
  'qq_task_done',
  'qq_wait_for_messages',
]

const HOST_EXTRA_DENY_TOOLS = [
  'ops_bash',
  'ops_discover_tools',
  'ops_read_files',
  'memory_search',
  'working_directory',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
]

const PHONE_EXTRA_DENY_TOOLS = [
  'phone_bili_comment',
  'phone_bili_feed',
  'phone_clipboard',
  'phone_connect',
  'phone_current',
  'phone_do',
  'phone_find',
  'phone_ime',
  'phone_key',
  'phone_launch',
  'phone_paste',
  'phone_screen_size',
  'phone_swipe',
  'phone_tap_text',
  'phone_type',
  'phone_ui_brief',
  'phone_wait',
  'phone_wake',
  'phone_screenshot',
  'phone_tap',
]

const DEFAULT_RETRY_DELAYS = [1500, 4000, 10000, 20000]

/** 计算本预设需要异步退避隐藏的外源跨 Bot MCP 与冗余工具清单。 */
export function buildAsyncDenyTools({
  allowPrefixes = SAFE_PREFIXES,
  allowPhone = false,
  allowBili = false,
  allowBiliWrite = false,
  extraDenyTools = [],
} = {}) {
  const prefixes = Array.isArray(allowPrefixes) && allowPrefixes.length > 0
    ? allowPrefixes.map(String)
    : SAFE_PREFIXES
  const deny = [...HOST_EXTRA_DENY_TOOLS]

  for (const ns of ['mcp__basic-memory__', 'mcp__basic-memory-gemini__']) {
    const suffixes = prefixes.includes(ns) ? BASIC_MEMORY_REDUNDANT_SUFFIXES : BASIC_MEMORY_ALL_SUFFIXES
    for (const s of suffixes) deny.push(`${ns}${s}`)
  }

  if (!prefixes.includes('mcp__snowluma__')) {
    for (const s of SNOWLMA_TOOL_SUFFIXES) deny.push(`mcp__snowluma__${s}`)
    deny.push('mcp__snowluma-host__snowluma_status')
  }
  if (!prefixes.includes('mcp__snowluma-gemini__')) {
    for (const s of SNOWLMA_TOOL_SUFFIXES) deny.push(`mcp__snowluma-gemini__${s}`)
  }

  if (allowBili !== true) {
    deny.push(...BILI_HOST_TOOLS)
  } else if (allowBiliWrite !== true) {
    deny.push(...BILI_PRIVILEGED_TOOLS)
  }
  if (allowPhone !== true) {
    deny.push(...PHONE_PRIVILEGED_DENY)
    for (const s of PHONE_EXTRA_DENY_TOOLS) deny.push(`mcp__phone__${s}`)
  }
  if (Array.isArray(extraDenyTools)) {
    for (const t of extraDenyTools) {
      const s = String(t ?? '').trim()
      if (s) deny.push(s)
    }
  }
  return [...new Set(deny)]
}

export function apply(ctx, config = {}) {
  const allowPrefixes = Array.isArray(config?.allowPrefixes) && config.allowPrefixes.length > 0
    ? config.allowPrefixes.map(String)
    : SAFE_PREFIXES
  // C2: 手机控制与 B站写工具改为默认 fail-closed（必须由 preset 显式配置 true 才放行）。
  const allowPhone = config?.allowPhone === true
  const allowBili = config?.allowBili === true
  const allowBiliWrite = allowBili && config?.allowBiliWrite === true
  const denyTools = Array.isArray(config?.extraDenyTools) ? config.extraDenyTools.map(String) : []
  const retryDelays = Array.isArray(config?.retryDelays) ? config.retryDelays : DEFAULT_RETRY_DELAYS

  const syncCoreDeny = [...new Set([
    ...KNOWN_DANGEROUS_GLOBAL_TOOLS,
    ...QQ_LINGSHU_BUNDLE_TOOLS,
    ...PHONE_PRIVILEGED_DENY,
    ...denyTools,
  ])]
  const asyncSlimDeny = buildAsyncDenyTools({
    allowPrefixes,
    allowPhone,
    allowBili,
    allowBiliWrite,
    extraDenyTools: denyTools,
  })
  const allDeny = [...new Set([...syncCoreDeny, ...asyncSlimDeny])]

  const done = new Set()
  const disposers = []
  const timers = []
  const agentEntries = new Map()
  let round = 0
  let inRestrictPass = false
  let toolsChangeQueued = false
  let disposed = false

  const attemptRestrict = (toolsSvc, names, targetDone, targetDisposers) => {
    const unknown = []
    if (!toolsSvc || typeof toolsSvc.restrict !== 'function') return names
    inRestrictPass = true
    try {
      for (const toolName of names) {
        if (targetDone.has(toolName)) continue
        try {
          const dispose = toolsSvc.restrict({ deny: [toolName] })
          if (typeof dispose === 'function') targetDisposers.push(dispose)
          targetDone.add(toolName)
        } catch {
          unknown.push(toolName)
        }
      }
    } finally {
      inRestrictPass = false
    }
    return unknown
  }

  const runPresetImmediatePass = () => {
    if (disposed) return []
    const pending = allDeny.filter((n) => !done.has(n))
    if (pending.length === 0) return []
    return attemptRestrict(ctx.tools, pending, done, disposers)
  }

  const runRetryPass = () => {
    if (disposed) return
    const stillUnknown = runPresetImmediatePass()
    round += 1
    if (stillUnknown.length === 0) return
    const delay = retryDelays[round - 1]
    if (delay === undefined) return
    const t = setTimeout(runRetryPass, Math.max(0, Number(delay) || 0))
    t?.unref?.()
    timers.push(t)
  }

  const runAgentPass = (entry, scheduleNext = false) => {
    if (disposed || entry.disposed || !entry.tools) return
    // 已在 preset 层成功掩码的工具无需重复下发；仅对 preset 层不认识（preset 局部注册）的继续在子 agent 层隐藏
    const pending = allDeny.filter((n) => !done.has(n) && !entry.done.has(n))
    if (pending.length === 0) return
    const stillUnknown = attemptRestrict(entry.tools, pending, entry.done, entry.disposers)
    if (!scheduleNext || stillUnknown.length === 0) return
    entry.round += 1
    const delay = retryDelays[entry.round - 1]
    if (delay === undefined) return
    const t = setTimeout(() => runAgentPass(entry, true), Math.max(0, Number(delay) || 0))
    t?.unref?.()
    entry.timers.push(t)
  }

  const detachAgent = (agent) => {
    const entry = agentEntries.get(agent)
    if (!entry) return
    agentEntries.delete(agent)
    entry.disposed = true
    for (const t of entry.timers) clearTimeout(t)
    entry.timers.length = 0
    for (const d of entry.disposers) {
      try { d() } catch {}
    }
    entry.disposers.length = 0
    try { entry.fiber?.dispose?.() } catch {}
    entry.fiber = null
  }

  const attachAgent = (agent) => {
    if (disposed || !agent?.ctx || agentEntries.has(agent)) return
    const entry = {
      done: new Set(),
      disposers: [],
      timers: [],
      tools: null,
      fiber: null,
      round: 0,
      disposed: false,
    }
    agentEntries.set(agent, entry)
    const bindTools = (toolsSvc) => {
      if (disposed || entry.disposed || !toolsSvc || typeof toolsSvc.restrict !== 'function') return
      entry.tools = toolsSvc
      runAgentPass(entry, true)
    }
    const directTools = agent.ctx.tools ?? agent.ctx.get?.('tools')
    if (directTools && typeof directTools.restrict === 'function') {
      bindTools(directTools)
      return
    }
    if (typeof agent.ctx.plugin === 'function') {
      try {
        entry.fiber = agent.ctx.plugin((child) => {
          child.inject?.(['tools'], (toolsCtx) => {
            if (!entry.disposed && toolsCtx?.tools) bindTools(toolsCtx.tools)
          })
        })
      } catch {}
    }
  }

  runRetryPass()

  try {
    for (const existingAgent of ctx.get?.('agents')?.list?.() ?? []) {
      attachAgent(existingAgent)
    }
    ctx.on?.('agent/created', (ev) => {
      const a = ev?.agent ?? ev
      if (a) attachAgent(a)
    })
    ctx.on?.('agent/disposed', (ev) => {
      const a = ev?.agent ?? ev
      if (a) detachAgent(a)
    })
    ctx.on?.('tools/change', () => {
      if (disposed || inRestrictPass || toolsChangeQueued) return
      toolsChangeQueued = true
      queueMicrotask(() => {
        toolsChangeQueued = false
        if (disposed) return
        runPresetImmediatePass()
        for (const entry of agentEntries.values()) {
          if (!entry.disposed && entry.tools) runAgentPass(entry, false)
        }
      })
    })
    ctx.on?.('dispose', () => {
      disposed = true
      for (const t of timers) clearTimeout(t)
      timers.length = 0
      for (const d of disposers) {
        try { d() } catch {}
      }
      disposers.length = 0
      for (const agent of [...agentEntries.keys()]) {
        detachAgent(agent)
      }
    })
  } catch {}

  // 2) 执行期白名单：任何不在允许范围内的工具调用都会被拒绝。
  ctx.tools.guard((exec) => {
    const name = exec?.name
    if (typeof name !== 'string' || name.length === 0) return '工具名无效，已拒绝'
    // 显式拒绝手机侧 uid-0 命令工具：放在白名单判断之前，
    // 保证 `mcp__phone__` 前缀放行其余手机工具时不会把它们一起放进来。
    if (PHONE_PRIVILEGED_DENY.includes(name) || (!allowPhone && name.startsWith('mcp__phone__'))) {
      return `工具 "${name}" 被拒绝：该预设未开放手机控制能力`
    }
    // 显式拒绝 bundle 版灵枢工具：它指向 DSH 助手的记忆库，属于跨会话泄漏面。
    // 放在白名单判断**之前**，保证即使将来有人往 SAFE_PREFIXES 里加了宽前缀也不会放它进来。
    if (QQ_LINGSHU_BUNDLE_TOOLS.includes(name)) {
      return `工具 "${name}" 被拒绝：它指向共享记忆库（DSH 助手的记忆），QQ 角色只能用隔离的记忆项目`
    }
    // 纵深防御：即便是放行的 basic-memory 命名空间，也禁用高危/冗余写删库工具
    for (const bmNs of ['mcp__basic-memory__', 'mcp__basic-memory-gemini__']) {
      if (name.startsWith(bmNs)) {
        const suffix = name.slice(bmNs.length)
        if (BASIC_MEMORY_REDUNDANT_SET.has(suffix)) {
          return `工具 "${name}" 被拒绝：属于精简屏蔽的冗余或高危记忆工具`
        }
      }
    }
    if (SAFE_EXACT.has(name)) return
    // 刷B站：默认只允许 4 个纯只读内容查询工具；状态（含宿主目录路径）与写/配置/登录/执行工具必须显式 allowBiliWrite=true 才放行
    if (!allowBiliWrite && BILI_PRIVILEGED_TOOLS.includes(name)) {
      return `工具 "${name}" 被拒绝：QQ 预设仅开放 B 站只读工具，禁止写/配置/登录/执行操作`
    }
    if (allowBili && BILI_READONLY_TOOLS.includes(name)) return
    if (allowBiliWrite && BILI_PRIVILEGED_TOOLS.includes(name)) return
    if (allowPrefixes.some((prefix) => name.startsWith(prefix))) return
    return `工具 "${name}" 不在 QQ 桥接白名单内，已拒绝（仅允许当前预设绑定的 QQ MCP 工具与无害模型侧工具）`
  })
}
