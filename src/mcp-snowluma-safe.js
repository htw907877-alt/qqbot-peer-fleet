// 安全版 QQ MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 安全设计：
// - 只暴露聊天所需的**安全动作子集**（查状态/查群/查消息/发消息），
//   不暴露任何管理类动作（禁言、踢人、改群设置、文件上传下载等）。
// - 发送类工具强制校验白名单：目标群/私聊必须命中 config.json 的
//   allow.groups / allow.private，否则拒绝 —— agent 只能往被允许的地方发消息。
// - 所有调用走 OneBot HTTP API（httpUrl + accessToken）。
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
// 出站文本的敏感信息拦截**统一由桥接负责**（bridge.js 的 auditAndSend / 各发送端点的
// SENSITIVE_RE 校验）：所有 QQ 发送都经由桥接 HTTP API，因此 MCP 侧不再重复实现一遍。
// 这里 import 只用于「出站审计口径一致」的说明，不在 MCP 内做拦截——
// 在 MCP 里拦会连「安全拒绝理由」都拿不到，反而让模型无法把话说清楚。
import { SENSITIVE_RE } from './sensitive.js';
import { serializeModelData, compactPromptData, QQ_PROMPT_SECTIONS } from './qq-model-view.js';
import { normalizeToolMessages } from './core/text-tool-recovery.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function resolveMcpPathArg(flagName, envName, defaultPath) {
  const argv = Array.isArray(process?.argv) ? process.argv : [];
  const env = process?.env ?? {};
  const idx = argv.indexOf(flagName);
  const raw = (idx >= 0 && argv[idx + 1]) ? argv[idx + 1] : env[envName];
  if (!raw || !String(raw).trim()) return defaultPath;
  const s = String(raw).trim();
  return path.isAbsolute(s) ? s : path.resolve(ROOT, s);
}

const CONFIG_FILE = resolveMcpPathArg('--config', 'QQ_BRIDGE_CONFIG', path.join(ROOT, 'config.json'));
const STATE_DIR = resolveMcpPathArg('--state-dir', 'QQ_BRIDGE_STATE_DIR', path.join(ROOT, 'state'));

function loadConfig() {
  try {
    let text = fs.readFileSync(CONFIG_FILE, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return {};
  }
}

const cfg = loadConfig();

function readPersistedMode() {
  try {
    let raw = fs.readFileSync(path.join(STATE_DIR, 'mode.json'), 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    return String(JSON.parse(raw)?.mode ?? '').trim().toLowerCase();
  } catch {
    return '';
  }
}

function getConfig() {
  return loadConfig();
}

function getAccess() {
  const c = getConfig();
  return {
    allowGroups: (c.allow?.groups ?? []).map(String),
    allowPrivate: (c.allow?.private ?? []).map(String),
    denyGroups: (c.deny?.groups ?? []).map(String),
    denyPrivate: (c.deny?.private ?? []).map(String),
    allowAllWhenEmpty: c.allow?.allowAllWhenEmpty === true || c.allowAllWhenEmpty === true
  };
}

function getOneBotConfig() {
  const c = getConfig();
  return {
    httpUrl: (c.snowluma?.httpUrl ?? 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: c.snowluma?.accessToken ?? ''
  };
}

// 与 bridge.allowed 保持一致：allow 列表为空时按 allowAllWhenEmpty 放行
function isAllowed(allowList, denyList, id, allowAllWhenEmpty) {
  const s = String(id);
  if (denyList.includes(s)) return false;
  if (allowList.length > 0) return allowList.includes(s);
  return allowAllWhenEmpty;
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// 说明：本文件曾经有一对 escapeCqText() / messageSegments()，用于在 MCP 侧构造消息段。
// 它们从来没有被任何工具调用（发送一律走桥接的 /api/send/*，由桥接统一构造文本段并做
// CQ 转义，见 bridge.js 的 onebotSend），属于"看起来在防护、实际是死代码"的假安全。
// 这里直接删除，避免以后有人以为 MCP 侧还有一道 CQ 转义而放松桥接那一层。

async function onebot(action, params = {}) {
  const { httpUrl, token } = getOneBotConfig();
  const res = await fetch(`${httpUrl}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    const hint = res.status === 426 ? '；HTTP 426 通常表示 httpUrl 指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址' : '';
    throw new Error(`HTTP ${res.status}${hint}`);
  }
  const body = await res.json();
  if (body.status !== 'ok' || body.retcode !== 0) {
    throw new Error(`OneBot ${action} 失败: retcode=${body.retcode} ${body.wording ?? ''}`);
  }
  return body.data;
}

// 桥接控制台/内部 Agent API 访问：二代仿真模式的状态工具都通过这里读写桥接内存态。
function agentApiBase() {
  const port = Number(getConfig().consolePort) || 3100;
  return `http://127.0.0.1:${port}`;
}
function readConsoleToken() {
  // 每次请求都重新读取，优先 config.json 里的 consoleToken，其次 state/console-token，
  // 避免 token 变化后 MCP 仍使用启动时缓存的旧值导致一直 401。
  try {
    const c = getConfig();
    if (c.consoleToken) return String(c.consoleToken);
  } catch {}
  try {
    const tokenFile = path.join(STATE_DIR, 'console-token');
    return fs.readFileSync(tokenFile, 'utf8').trim();
  } catch {
    return '';
  }
}

const callSignalStorage = new AsyncLocalStorage();

/** Bind an external AbortSignal for in-process MCP tool calls so cancellation interrupts long waits. */
export function runWithCallSignal(signal, fn) {
  return callSignalStorage.run(signal || null, fn);
}

async function agentApi(path, init = {}) {
  const timeoutMs = init.timeoutMs || 15000;
  const { timeoutMs: _omit, ...rest } = init;
  const consoleToken = readConsoleToken();
  const headers = {
    'content-type': 'application/json',
    ...(consoleToken ? { 'x-console-token': consoleToken } : {}),
    ...(rest.headers ?? {})
  };
  // 声明「这是一次智能体调用」。桥接据此把「没带会话令牌」判定为**拒绝**，而不是
  // 退化成「管理端全权」——所以这个头绝不能随 token 一起被省略。历史上 331/355/379/877
  // 行用 `...(token ? {headers:{...}} : {})` 把整个头省掉了，于是「模型漏传 token」
  // 不是被拒绝，反而提权成控制台权限（confused deputy）。
  // 令牌本身仍然只在真有时才发：/api/status 的模式探测（legacyReadToolAllowed）本来就是
  // 无令牌调用，桥接对它单独放行并按最小对象返回。
  headers['x-agent-call'] = '1';
  const callerSignal = rest.signal || callSignalStorage.getStore() || null;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = callerSignal && typeof AbortSignal.any === 'function'
    ? AbortSignal.any([timeoutSignal, callerSignal])
    : (callerSignal || timeoutSignal);
  const res = await fetch(`${agentApiBase()}${path}`, { ...rest, headers, signal: combinedSignal });
  let body = null;
  try { body = await res.json(); } catch { body = null; }
  if (!res.ok) {
    const error = new Error(body?.error || `桥接 API HTTP ${res.status}`);
    error.bridge = body;
    throw error;
  }
  // 桥接的部分端点会用 200 + {ok:false,error} 表达业务失败（例如发送被审计拦截）。
  // 不检查 body.ok 会把「被拦截」当成「发送成功」上报给模型 —— 模型据此认为消息已发出，
  // 于是不再重试也不告诉用户，是典型的静默错误。
  if (body && typeof body === 'object' && body.ok === false) {
    const error = new Error(body.error || '桥接 API 返回 ok:false（未说明原因）');
    error.bridge = body;
    throw error;
  }
  return body;
}

function staleCursor(error) {
  const body = error?.bridge;
  return body?.code === 'STALE_CURSOR' && Number.isSafeInteger(body.readThroughSeq) ? body : null;
}

async function setWakeConfigWithRecovery({ key, token, config, throughSeq }) {
  try {
    return await agentApi('/api/socialV2/wake-config', {
      method: 'POST', body: JSON.stringify({ key, config, throughSeq }), headers: { 'x-agent-token': token },
    });
  } catch (error) {
    const stale = staleCursor(error);
    // Only wake-config is retried: at this point its update was rejected atomically.
    // A read tool must never silently advance and acknowledge an older turn's gap.
    if (!stale || !Number.isSafeInteger(throughSeq) || throughSeq < 0 || stale.readThroughSeq <= throughSeq) throw error;
    const refreshed = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=100&afterSeq=${throughSeq}`, { headers: { 'x-agent-token': token } });
    if (!Number.isSafeInteger(refreshed?.readThroughSeq) || refreshed.readThroughSeq <= throughSeq) throw error;
    const data = await agentApi('/api/socialV2/wake-config', {
      method: 'POST', body: JSON.stringify({ key, config, throughSeq: refreshed.readThroughSeq }), headers: { 'x-agent-token': token },
    });
    return { ...data, cursorRefreshed: true, previousThroughSeq: throughSeq };
  }
}

async function authorizeRead(key) {
  // 会话令牌必须显式携带：桥接已把空令牌的请求一律拒绝（避免把该端点变成免鉴权入口）。
  // 旧只读工具没有令牌，因此它们改由 legacyReadToolAllowed() 做模式判定，不再调用本函数。
  throw new Error('旧只读工具没有会话令牌；请使用带会话令牌的 v2 读工具');
}

// 旧只读工具（qq_status 之外的 qq_list_groups / qq_get_group_members / qq_get_group_history）
// 没有会话令牌，因此**只能在封闭 agent（管理员私聊）里使用**。
//
// 这里用「确认是 closed-agent 才放行」的白名单写法，而不是「看到 reserved2 就拒绝」的黑名单写法：
// 桥接的 /api/status 在「带 agent 令牌」时返回的是最小状态对象（不含 mode 字段），
// 用 `status?.mode === 'reserved2'` 判断会得到 undefined ⇒ 黑名单判定为假 ⇒ 旧工具被放行，
// 等于在二代仿真模式下把白名单群名、群成员名单注入模型上下文。
async function legacyReadToolAllowed() {
  const status = await agentApi('/api/status');
  return String(status?.mode ?? '') === 'closed-agent';
}

const server = new McpServer({ name: 'snowluma-safe', version: '0.2.0-r3' });

// ── 工具开关必须在**注册期**生效，而不是只在校验期 ──────────────────────────
//
// 为什么：每个工具的描述 + 参数 schema 都会随 system prompt 在**每一次**请求里重发
// （实测 41 个工具约 8.8k token）。只在校验时 403 的话，被关掉的工具依然占着上下文、
// 依然会让模型看见并调用它（然后拿到一个错误），等于「关了个寂寞」。
//
// 这里用一个注册过滤器统一处理：开关关闭 ⇒ 该工具根本不注册 ⇒ 既省 token 又不给模型误调的机会。
// DSH 在启动时读取工具清单，所以关掉/打开后需要重启 DSH 才会刷新（控制台面板已注明）。
//
// 只列**各模式共用的工具不在其中**：qq_send_group_message / qq_send_private_message / qq_reply
// 同时服务 chat / reserved / closed-agent 模式，用 v2 的开关去决定它们是否注册会误伤其它模式，
// 所以这三个仍然只在调用时由桥接校验。
const TOOL_CONFIG_FLAGS = {
  qq_status: 'status',
  qq_list_groups: 'legacyRead',
  qq_get_group_members: 'legacyRead',
  qq_get_group_history: 'legacyRead',
  qq_send_group_message: 'sendGroup',
  qq_send_private_message: 'sendPrivate',
  qq_get_prompt: 'getPrompt',
  qq_get_unread_messages: 'getUnread',
  qq_get_recent_messages: 'getRecent',
  qq_social_state: 'socialState',
  qq_mark_read: 'markRead',
  qq_set_wake_config: 'setWakeConfig',
  qq_send_burst: 'sendBurst',
  qq_send_message: 'sendMessage',
  qq_wait_for_messages: 'waitMessages',
  qq_report_feedback: 'feedback',
  qq_get_my_recent_messages: 'getMyRecent',
  qq_get_message_detail: 'getMessageDetail',
  qq_get_active_members: 'getActiveMembers',
  qq_memory_append: 'memory',
  qq_memory_query: 'memory',
  qq_search_history: 'searchHistory',
  qq_memory_remove: 'memoryManage',
  qq_memory_clear: 'memoryManage',
  qq_task_done: 'memory',
  qq_slang_query: 'slangQuery',
  qq_slang_submit: 'slangSubmit',
  // 下面这些曾经漏登记。漏一个不是"多注册一个工具"那么轻：桥接那边按 `v2ToolEnabled(flag)`
  // 在**调用期**一律 403，而这里不登记就等于"控制台显示已关闭、模型每次请求仍收到它的完整
  // 描述与参数 schema，然后调用它、再拿到 403"——既白烧 token（本文件开头 176 行起就是为省这份
  // token 才改注册期过滤的），又诱导模型误调。`qq_set_sticker_remark` 默认就是 `false`
  // （见 bridge.js 的 socialV2.tools 默认表），所以此前它一直是"默认关闭却仍然可见"。
  qq_send_poke: 'sendPoke',
  qq_get_message_images: 'getImages',
  qq_get_forward_msg: 'getForwardMsg',
  qq_list_stickers: 'listStickers',
  qq_get_sticker_image: 'getStickerImage',
  qq_send_sticker: 'sendSticker',
  qq_collect_sticker: 'collectSticker',
  qq_get_self_image: 'getSelfImage',
  qq_sticker_note: 'stickerNote',
  qq_set_sticker_remark: 'setStickerRemark',
  qq_get_file_content: 'getFileContent',
};
const LEGACY_COMPAT_TOOLS = new Set([
  'qq_status',
  'qq_list_groups',
  'qq_get_group_members',
  'qq_get_group_history',
  'qq_send_group_message',
  'qq_send_private_message',
  'qq_send_burst',
  'qq_social_state',
  'qq_get_my_recent_messages',
  'qq_get_active_members',
  'qq_report_feedback',
  'qq_memory_clear',
  'qq_slang_query',
  'qq_slang_submit',
]);
const persistedMode = readPersistedMode();
const runtimeMode = String(cfg.mode || persistedMode || '').trim().toLowerCase();
const isReserved2Runtime = runtimeMode === 'reserved2' || runtimeMode === 'simulation';
const legacyCompatExplicit = cfg.socialV2?.tools?.legacyCompat;
const legacyCompatEnabled = legacyCompatExplicit === true
  || (legacyCompatExplicit !== false && !isReserved2Runtime);

const DESC_KEY = '会话 key（group:群号 或 private:QQ号）';
const DESC_TOKEN = '会话令牌';
const DESC_MSG_ID = '消息 ID（可为负数或本地 seq）';

const disabledTools = [];
{
  const registerTool = server.tool.bind(server);
  server.tool = (name, ...rest) => {
    if (!legacyCompatEnabled && LEGACY_COMPAT_TOOLS.has(name)) {
      disabledTools.push(`${name}(legacyCompat)`);
      return undefined;
    }
    const flag = TOOL_CONFIG_FLAGS[name];
    if (flag && cfg.socialV2?.tools?.[flag] === false) {
      disabledTools.push(`${name}(${flag})`);
      return undefined;
    }
    return registerTool(name, ...rest);
  };
}

server.tool(
  'qq_status',
  '查询 QQ 机器人登录状态与账号信息（只读）。',
  {},
  async () => {
    try {
      const login = await onebot('get_login_info');
      let status = {};
      try { status = await onebot('get_status'); } catch (error) { console.error('[qq_status] get_status 失败：', error?.message ?? error); }
      return { content: [{ type: 'text', text: serializeModelData({ ...login, online: status.online, good: status.good }) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_list_groups',
  '列出机器人所在的全部 QQ 群（只读）：群号、群名。',
  {},
  async () => {
    // 旧只读工具没有 agent token：只允许在封闭 agent（管理员私聊）里使用。
    // 判定失败一律拒绝（fail-closed），不依赖「看到某个模式才拒绝」的黑名单写法。
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝执行：${error?.message ?? error}` }], isError: true };
    }
    try {
      const a = getAccess();
      const data = await onebot('get_group_list');
      const list = (Array.isArray(data) ? data : (data?.data ?? []))
          .filter((g) => isAllowed(a.allowGroups, a.denyGroups, g.group_id, a.allowAllWhenEmpty))
          .map((g) => ({ group_id: g.group_id, group_name: g.group_name }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_group_members',
  '列出指定群的成员列表（只读）：QQ 号、昵称、群名片。',
  { groupId: z.union([z.number(), z.string()]).describe('群号') },
  async ({ groupId }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const data = await onebot('get_group_member_list', { group_id: Number(g) });
      const list = (Array.isArray(data) ? data : (data?.data ?? [])).map((m) => ({ user_id: m.user_id, nickname: m.nickname, card: m.card }));
      return { content: [{ type: 'text', text: serializeModelData(list) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_group_history',
  '获取指定群的最近消息历史（只读）。messageSeq 可选：从该消息序号往前取。注意：是否可用取决于 SnowLuma 是否实现 get_group_msg_history。',
  { groupId: z.union([z.number(), z.string()]).describe('群号'), messageSeq: z.number().optional().describe('起始消息序号（可选）') },
  async ({ groupId, messageSeq }) => {
    const g = String(groupId);
    try {
      if (!(await legacyReadToolAllowed())) {
        return { content: [{ type: 'text', text: '旧只读工具仅在封闭 agent（管理员私聊）模式可用；其它模式请使用带会话令牌的 v2 读工具' }], isError: true };
      }
    } catch (error) {
      return { content: [{ type: 'text', text: `无法确认当前模式，拒绝读取：${error?.message ?? error}` }], isError: true };
    }
    const a = getAccess();
    if (!isAllowed(a.allowGroups, a.denyGroups, g, a.allowAllWhenEmpty)) {
      return { content: [{ type: 'text', text: `拒绝：群 ${g} 不在只读白名单中` }], isError: true };
    }
    try {
      const params = { group_id: Number(g) };
      if (messageSeq !== undefined) params.message_seq = messageSeq;
      const data = await onebot('get_group_msg_history', params);
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_group_message',
  '向指定 QQ 群发送一条纯文本消息；如需引用某条消息，可传 replyToMessageId（非零整数，可为负数），可先用 qq_get_recent_messages / qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；reserved2 下调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标群必须命中系统白名单（config.json 的 allow.groups），否则拒绝。',
  {
    groupId: z.union([z.number(), z.string()]).describe('群号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ groupId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/group', {
        method: 'POST',
        // token 既放 body（兼容旧调用）又放 header：桥接的「agent 流量」判定基于 header，
        // 只带 body 会让这条请求在桥接眼里像控制台请求，绕过 agent 专用的闸门与审计。
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ groupId: String(groupId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_reply',
  '引用/回复某条消息发送文本：群聊填 groupId，私聊填 userId（二选一）。仅在回较早消息或需区分对象时使用；reserved2 下须带 token。',
  {
    groupId: z.union([z.number(), z.string()]).optional().describe('群号（群聊时填，与 userId 二选一）'),
    userId: z.union([z.number(), z.string()]).optional().describe('私聊 QQ 号（私聊时填，与 groupId 二选一）'),
    replyToMessageId: z.union([z.number(), z.string()]).describe('被引用消息 ID（非零整数，可为负数）'),
    message: z.string().describe('纯文本消息（不用 Markdown/CQ 码）'),
    token: z.string().optional().describe(DESC_TOKEN)
  },
  async ({ groupId, userId, replyToMessageId, message, token }) => {
    try {
      // 私聊会话的令牌绑在 private:key 上；旧版只有 groupId，私聊里把对方 QQ 当群号传
      // 会查不到会话 → 误报「agent token 无效」（2026-11-12 机器人实测报告）。
      if ((groupId == null) === (userId == null)) {
        return { content: [{ type: 'text', text: '发送失败：groupId（群聊）与 userId（私聊）必须二选一' }], isError: true };
      }
      const isPrivate = userId != null;
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi(isPrivate ? '/api/send/private' : '/api/send/reply', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ ...(isPrivate ? { userId: String(userId) } : { groupId: String(groupId) }), replyToMessageId, message: cleanMessage, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_private_message',
  '向指定 QQ 好友发送一条私聊消息。若提供 replyToMessageId，会以 QQ 引用/回复形式发出（引用条 + 文本）。replyToMessageId 必须是非零整数消息 id（QQ 消息 id 可能为负数），可先用 qq_get_message_detail 查询。二代模式（reserved2）下这是可用的发送工具之一，但优先使用 qq_send_message；调用时必须携带会话令牌 token，否则会被拒绝。不要在发送后输出“已发送”类汇报。目标 QQ 必须命中系统白名单（config.json 的 allow.private），否则拒绝。',
  {
    userId: z.union([z.number(), z.string()]).describe('好友 QQ 号（必须在白名单内）'),
    message: z.string().describe('消息文本，纯文本，不要用 Markdown 或 CQ 码'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('要引用/回复的消息 id（非零整数，可为负数，可选）'),
    token: z.string().optional().describe('二代会话令牌（reserved2 模式下必填；closed-agent 模式不需要）')
  },
  async ({ userId, message, replyToMessageId, token }) => {
    try {
      const cleanMessage = unquoteJsonString(message);
      const data = await agentApi('/api/send/private', {
        method: 'POST',
        ...(token ? { headers: { 'x-agent-token': token } } : {}),
        body: JSON.stringify({ userId: String(userId), message: cleanMessage, replyToMessageId, token: token || undefined })
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 二代仿真模式（reserved2）工具 ─────────────────────────────────────────
server.tool(
  'qq_get_prompt',
  '只读查询角色卡或状态。首次用 view="full"，角色变化用 sections=["role"]；已知勿重复查。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    view: z.enum(['summary', 'full']).optional().describe('summary 或 full'),
    sections: z.array(z.enum(QQ_PROMPT_SECTIONS)).min(1).max(QQ_PROMPT_SECTIONS.length).optional()
      .describe('按需选部分（覆盖 view）：role/state 等'),
  },
  async ({ key, token, view = 'summary', sections }) => {
    try {
      const query = new URLSearchParams({ key, view });
      if (sections) query.set('sections', sections.join(','));
      const data = await agentApi(`/api/socialV2/prompt?${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(compactPromptData(data, { view, sections, model: true })) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取提示词失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_unread_messages',
  '查看未读消息（不标已读）。快照 partial=true 时用 afterSeq=readThroughSeq 按序补读。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    limit: z.number().optional().describe('最多条数，默认 30，最大 100'),
    afterSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('读取本地 seq 大于此水位的最早一页')
  },
  async ({ key, token, limit, afterSeq }) => {
    try {
      const data = await agentApi(`/api/socialV2/unread?key=${encodeURIComponent(key)}&limit=${limit ?? 30}${afterSeq === undefined ? '' : `&afterSeq=${afterSeq}`}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取未读消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_recent_messages',
  '查看最近消息（只读），可用 offset 向前翻看。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    limit: z.number().optional().describe('最多条数，默认 20，最大 100'),
    offset: z.number().optional().describe('跳过最近 N 条，默认 0')
  },
  async ({ key, token, limit, offset }) => {
    try {
      const data = await agentApi(`/api/socialV2/recent?key=${encodeURIComponent(key)}&limit=${limit ?? 20}&offset=${offset ?? 0}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取最近消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_social_state',
  '查看指定会话的二代仿真状态：WakeConfig、未读数、上次唤醒原因、上次发言时间等（只读）。',
  { key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'), token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）') },
  async ({ key, token }) => {
    try {
      const data = await agentApi(`/api/socialV2/state?key=${encodeURIComponent(key)}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取状态失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_mark_read',
  '按已读水位 readThroughSeq 标记已读并收尾（不改唤醒条件时用；发消息可直接在 qq_send_message 传 throughSeq 一步收尾）。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('已查看结果的 readThroughSeq 水位')
  },
  async ({ key, token, throughSeq }) => {
    try {
      const data = await agentApi('/api/socialV2/mark-read', { method: 'POST', body: JSON.stringify({ key, throughSeq }), headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `标记已读失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_set_wake_config',
  '设置唤醒/潜水配置，并可同时传 throughSeq=readThroughSeq 一步确认已读收尾（无需先调 qq_mark_read 或 wait）。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    throughSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().describe('已读水位 readThroughSeq（与设置唤醒一步完成收尾）'),
    config: z.object({
      mode: z.enum(['diving', 'active']).optional().describe('diving=潜水，active=活跃'),
      infinite: z.boolean().optional().describe('true=无限期，false=有限时间'),
      sleepMs: z.number().optional().describe('有限潜水毫秒数'),
      sleepUntil: z.string().optional().describe('有限潜水截止时间 ISO 字符串'),
      triggers: z.object({
        atMention: z.boolean().optional().describe('被 @ 或引用时唤醒'),
        nameMention: z.boolean().optional().describe('被叫名字时唤醒'),
        speakerIds: z.array(z.union([z.number(), z.string()])).max(20).optional().describe('指定群友 QQ 号数组（仅群聊，最多 20 个）'),
        keywords: z.array(z.string()).optional().describe('关键词唤醒列表'),
        question: z.boolean().optional().describe('被直接提问时唤醒'),
        poke: z.boolean().optional().describe('有人拍一拍时唤醒'),
        anyMessage: z.boolean().optional().describe('任意新消息唤醒'),
        probability: z.number().optional().describe('普通消息随机唤醒概率（0~1）')
      }).optional(),
      batchWindowMs: z.number().optional().describe('合并唤醒窗口（ms，>=1000）')
    }).describe('唤醒配置（缺省保留原值）')
  },
  async ({ key, token, config, throughSeq }) => {
    try {
      const data = await setWakeConfigWithRecovery({ key, token, config, throughSeq });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `设置唤醒配置失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_burst',
  '分多条发送消息（二代仿真模式专用），桥接会按真人化随机间隔发送，比一次性发完更像真人。群聊、私聊都支持。暂不支持引用，需要引用请用 qq_reply。注意：数组里的每个字符串就是一条 QQ 消息，字符串内部不要用空格分隔中文短句，需要多条请用数组元素；每条消息要读起来完整，不要把同一句话拆到两条里。',
  {
    groupId: z.union([z.number(), z.string()]).describe('目标会话：群号（群聊）或 private:QQ号（私聊）；也可以直接传完整的 group:群号 / private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    messages: z.union([z.array(z.string()).min(1), z.string()]).describe('要发送的消息数组，每条为纯文本；也兼容传入 JSON 数组字符串')
  },
  async ({ groupId, token, messages }) => {
    try {
      // 2026-11-01 修：这里原来无条件拼 `group:${groupId}`。
      // 模型若按 qq_send_message 的习惯传 `private:100000001`，就会拼成
      // `group:private:100000001` —— 这个会话不存在，于是 agentTokenOk 返回 false，
      // 桥接回 403「agent token 无效」。**那个报错文案是错的**：token 本身没问题，
      // 同一个 token 传给 qq_send_message 立刻就能发。真正的原因是 key 拼错了。
      // 现在：已经带 group:/private: 前缀就直接用，没带才按群号补 group:。
      const rawKey = String(groupId ?? '').trim();
      const key = /^(group|private):/i.test(rawKey) ? rawKey : `group:${rawKey}`;
      const finalMessages = normalizeToolMessages(messages);
      const data = await agentApi('/api/socialV2/send-burst', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `分条发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_send_message',
  '统一发送工具（发 1 条或数组分条）。不改唤醒条件时传 throughSeq=readThroughSeq 一步发送并收尾（省去 qq_mark_read）。仅回较早消息/区分对象时才用 replyToMessageId。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    messages: z.union([z.string(), z.array(z.string()).min(1)]).describe('纯文本或文本数组'),
    replyToMessageId: z.union([z.number(), z.string()]).optional().describe('引用消息 ID（非零整数，可选）'),
    atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（可选）'),
    gapMode: z.enum(['auto', 'fixed', 'byLength']).optional().describe('条间间隔模式'),
    gapMs: z.number().optional().describe('fixed 间隔毫秒数'),
    gaps: z.array(z.number()).optional().describe('fixed 逐条间隔数组'),
    throughSeq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe('已读水位 readThroughSeq：一步发送+标已读收尾')
  },
  async ({ key, token, messages, replyToMessageId, atUserId, gapMode, gapMs, gaps, throughSeq }) => {
    try {
      const finalMessages = normalizeToolMessages(messages);
      const data = await agentApi('/api/socialV2/send-message', {
        method: 'POST',
        body: JSON.stringify({ key, messages: finalMessages, replyToMessageId, atUserId: atUserId ?? null, gapMode, gapMs, gaps, ...(throughSeq !== undefined ? { throughSeq } : {}) }),
        headers: { 'x-agent-token': token },
        timeoutMs: 300000
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `发送失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

if (cfg.socialV2?.tools?.sendPoke !== false) {
  server.tool(
    'qq_send_poke',
    '发送拍一拍（群聊须传 targetUserId，私聊可省）；偶尔回应或逗熟人，勿频繁。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      targetUserId: z.union([z.number(), z.string()]).optional().describe('群聊必填：目标 QQ 号')
    },
    async ({ key, token, targetUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-poke', {
          method: 'POST',
          body: JSON.stringify({ key, targetUserId: targetUserId != null ? String(targetUserId) : '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `拍一拍失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

server.tool(
  'qq_wait_for_messages',
  '仅用于首答前短静默(purpose="reply", quietMs=10000, timeoutMs=30000)或对方明显没说完时等下文(purpose="messages", timeoutMs=60000)；禁用于收尾或超过 60000。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    purpose: z.enum(['messages', 'reply']).optional().describe('reply=首答短静默，messages=等下文'),
    timeoutMs: z.number().optional().describe('最长预算 ms（reply 用 30000，messages 用 60000）'),
    minNewMessages: z.number().optional().describe('messages 最少等待条数，默认 1'),
    quietMs: z.number().optional().describe('静默窗口 ms，建议 10000~12000')
  },
  async ({ key, token, purpose, timeoutMs, minNewMessages, quietMs }) => {
    try {
      const data = await agentApi('/api/socialV2/wait', {
        method: 'POST',
        body: JSON.stringify({ key, purpose, timeoutMs, minNewMessages, quietMs }),
        headers: { 'x-agent-token': token },
        timeoutMs: Math.min(725000, (Number(timeoutMs) || 30000) + Math.max(Number(quietMs) || 0, 10000) + 20000)
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `等待失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_report_feedback',
  '向控制台/管理端反馈 AI 遇到的问题、困惑或需要管理员介入的情况。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    level: z.enum(['info', 'warning', 'error']).optional().describe('反馈级别，默认 info'),
    message: z.string().describe('反馈内容')
  },
  async ({ key, token, level, message }) => {
    try {
      const data = await agentApi('/api/socialV2/feedback', {
        method: 'POST',
        body: JSON.stringify({ key, level, message }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `反馈失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_my_recent_messages',
  '查看自己最近发过的消息（只读），避免重复/保持人设。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回条数，默认 10，最大 50')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/my-recent?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取自己消息失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_message_detail',
  '按 messageId 或本地 seq 查看单条消息的发送者、userId 与引用正文（最多 200 字，只读）。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    messageId: z.union([z.number(), z.string()]).describe(DESC_MSG_ID)
  },
  async ({ key, token, messageId }) => {
    try {
      const data = await agentApi(`/api/socialV2/message-detail?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取消息详情失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_get_active_members',
  '查看最近活跃成员列表（只读），帮助判断话题参与者。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    limit: z.number().optional().describe('最多返回人数，默认 10，最大 20')
  },
  async ({ key, token, limit }) => {
    try {
      const data = await agentApi(`/api/socialV2/active-members?key=${encodeURIComponent(key)}&limit=${limit ?? 10}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `获取活跃成员失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_append',
  '记录短期记忆：activeTopic / pendingThought / memberImpression / pendingTask(带 dueAt 自动设闹钟) / activeThread(跨天待跟进线索)。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression', 'pendingTask', 'activeThread']).describe('记忆类别'),
    content: z.string().describe('记忆内容'),
    extra: z.object({
      target: z.string().optional().describe('memberImpression 群友昵称'),
      participants: z.array(z.string()).optional().describe('activeTopic 参与者'),
      pendingQuestion: z.string().optional().describe('activeTopic 待追问'),
      motivation: z.string().optional().describe('pendingThought 动机'),
      expiresAtMs: z.number().optional().describe('pendingThought 过期 ms'),
      dueAt: z.string().optional().describe('pendingTask / activeThread 到期 ISO 时间'),
      note: z.string().optional().describe('pendingTask 备注'),
      id: z.string().optional().describe('activeThread 指定 ID'),
      maxFollowUps: z.number().int().min(1).max(2).optional().describe('activeThread 最多跟进次数(<=2)'),
      status: z.enum(['open', 'done', 'dropped']).optional().describe('activeThread 状态')
    }).optional().describe('附加字段')
  },
  async ({ key, token, category, content, extra }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-append', {
        method: 'POST',
        body: JSON.stringify({ key, category, content, extra: extra || {} }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆写入失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_query',
  '查看当前会话短期记忆（只读），可按 category 过滤。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression', 'pendingTask', 'activeThread']).optional().describe('记忆类别')
  },
  async ({ key, token, category }) => {
    try {
      const q = new URLSearchParams({ key });
      if (category) q.set('category', category);
      const data = await agentApi(`/api/socialV2/memory?${q.toString()}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆读取失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_search_history',
  '按关键词检索当前会话历史原话（只读，限当前 key 通道，最多15条/2400字）。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    query: z.string().max(80).optional().describe('关键词（空格AND匹配）'),
    days: z.number().int().min(1).max(30).optional().describe('回溯天数，默认7，最多30'),
    limit: z.number().int().min(1).max(15).optional().describe('条数，默认8，最多15'),
    sender: z.string().max(32).optional().describe('发言人昵称过滤')
  },
  async ({ key, token, query, days, limit, sender }) => {
    try {
      const keyStr = String(key ?? '').trim();
      if (!/^(group|private):\d+$/.test(keyStr)) {
        return { content: [{ type: 'text', text: '历史检索失败：key 必须为单一合法通道（group:群号 或 private:QQ号）' }], isError: true };
      }
      const qStr = String(query ?? '').trim().slice(0, 80);
      const senderStr = String(sender ?? '').trim().slice(0, 32);
      if (!qStr && !senderStr) {
        return { content: [{ type: 'text', text: '历史检索失败：query 与 sender 不能同时为空' }], isError: true };
      }
      const clampedDays = Math.min(30, Math.max(1, Math.floor(Number(days) || 7)));
      const clampedLimit = Math.min(15, Math.max(1, Math.floor(Number(limit) || 8)));
      const q = new URLSearchParams({
        key: keyStr,
        days: String(clampedDays),
        limit: String(clampedLimit)
      });
      if (qStr) q.set('query', qStr);
      if (senderStr) q.set('sender', senderStr);
      const data = await agentApi(`/api/socialV2/history-search?${q.toString()}`, { headers: { 'x-agent-token': token } });
      let text = serializeModelData(data);
      if (text.length > 2800) {
        text = `${text.slice(0, 2780)}…(已截断)`;
      }
      return { content: [{ type: 'text', text }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `历史检索失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_remove',
  '删除一条短期记忆（memberImpression 传 target，其余传 content 或 thread id）。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression', 'pendingTask', 'activeThread']).describe('记忆类别'),
    content: z.string().optional().describe('待删记忆原文或 thread id'),
    target: z.string().optional().describe('memberImpression 群友昵称')
  },
  async ({ key, token, category, content, target }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-remove', {
        method: 'POST',
        body: JSON.stringify({ key, category, content: content || '', target: target || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆删除失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_memory_clear',
  '清空轻量记忆：不传 category 清空全部；传 activeTopic/pendingThought/memberImpression/pendingTask/activeThread 只清空对应类别。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    category: z.enum(['activeTopic', 'pendingThought', 'memberImpression', 'pendingTask', 'activeThread']).optional().describe('要清空的类别，缺省清空全部')
  },
  async ({ key, token, category }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-clear', {
        method: 'POST',
        body: JSON.stringify({ key, category: category || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `记忆清空失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_task_done',
  '将 pendingTask 标记为 done(已兑现) 或 cancelled(已取消)，兑现承诺后必调。',
  {
    key: z.string().describe(DESC_KEY),
    token: z.string().describe(DESC_TOKEN),
    content: z.string().describe('任务原文'),
    status: z.enum(['done', 'cancelled']).optional().describe('done 或 cancelled'),
    note: z.string().optional().describe('可选说明')
  },
  async ({ key, token, content, status, note }) => {
    try {
      const data = await agentApi('/api/socialV2/memory-update', {
        method: 'POST',
        body: JSON.stringify({
          key,
          category: 'pendingTask',
          oldContent: content,
          newExtra: { status: status || 'done', note: note || '' }
        }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `任务状态更新失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_query',
  '查看当前已确认的群聊黑话/梗/网络表达（只读）。返回已确认词条列表和格式化黑话表；遇到不熟悉的词可先查这里，再决定是否搜索/使用。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().min(1).describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    q: z.string().optional().describe('可选搜索词，按词条/含义/用法/示例过滤')
  },
  async ({ key, token, q }) => {
    try {
      const query = q ? `&q=${encodeURIComponent(String(q))}` : '';
      const data = await agentApi(`/api/socialV2/slang/query?key=${encodeURIComponent(key)}${query}`, { headers: { 'x-agent-token': token } });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `查询黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

server.tool(
  'qq_slang_submit',
  '把你在群里经常看到但不确定含义/用法的陌生词、黑话、梗或网络表达提交给管理员筛选。提交后进入候选库，管理员确认后会被写入黑话提示词，成为你后续可查询和使用的记忆。',
  {
    key: z.string().describe('会话 key，格式 group:群号 或 private:QQ号'),
    token: z.string().describe('会话令牌（见唤醒提示中的【会话令牌】）'),
    content: z.string().describe('要提交的陌生词/黑话/梗（最多 50 字）'),
    context: z.string().optional().describe('可选：你是在什么语境/哪条消息里看到的，帮助管理员判断')
  },
  async ({ key, token, content, context }) => {
    try {
      const data = await agentApi('/api/socialV2/slang/submit', {
        method: 'POST',
        body: JSON.stringify({ key, content, context: context || '' }),
        headers: { 'x-agent-token': token }
      });
      return { content: [{ type: 'text', text: serializeModelData(data) }] };
    } catch (error) {
      return { content: [{ type: 'text', text: `提交黑话失败：${error?.message ?? error}` }], isError: true };
    }
  }
);

// ── 图片/表情查看工具（一代/二代仿真共用） ─────────────────────────────────
if (cfg.socialV2?.tools?.getImages !== false) {
  server.tool(
    'qq_get_message_images',
    '获取消息中的图片/表情并以图像内容返回；消息含 [图片]/[表情] 或 hasMedia=true 时调用。',
    {
      key: z.string().describe(DESC_KEY),
      messageId: z.union([z.number(), z.string()]).describe(DESC_MSG_ID),
      token: z.string().optional().describe(DESC_TOKEN)
    },
    async ({ key, messageId, token }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        const data = await agentApi(`/api/images/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const images = Array.isArray(data?.images) ? data.images : [];
        if (!images.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可返回的图片/表情：${data?.note || '未找到'}` }] };
        }
        const content = [];
        const textParts = [];
        for (const img of images) {
          if (img?.data && img?.mimeType) {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : ''}]`);
            content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
          } else {
            textParts.push(`[${img.kind === 'face' ? '表情' : '图片'}${img.index ?? ''}${img.text ? ' ' + img.text : '（获取失败）'}]`);
          }
        }
        if (textParts.length) {
          content.unshift({ type: 'text', text: `消息 ${messageId} 的媒体内容（${images.length} 项）：\n${textParts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 文件内容读取工具（仅限管理员发来的文本类文件）────────────────────────────
if (cfg.socialV2?.tools?.getFileContent !== false) {
  server.tool(
    'qq_get_file_content',
    '读取主人(ownerQQ)私聊发来的文本类文件。若返回 hasMore=true，传 offset=nextOffset 分段续读至 hasMore=false。',
    {
      key: z.string().describe(DESC_KEY),
      messageId: z.union([z.number(), z.string()]).describe(DESC_MSG_ID),
      token: z.string().describe(DESC_TOKEN),
      offset: z.number().optional().describe('起始字符偏移，续读传 nextOffset')
    },
    async ({ key, messageId, token, offset }) => {
      try {
        const q = new URLSearchParams({ key, messageId: String(messageId) });
        if (offset != null) q.set('offset', String(offset));
        const data = await agentApi(`/api/files/message?${q.toString()}`, {
          headers: token ? { 'x-agent-token': token } : {},
          timeoutMs: 180000
        });
        const files = Array.isArray(data?.files) ? data.files : [];
        if (!files.length) {
          return { content: [{ type: 'text', text: `消息 ${messageId} 没有可读取的文件：${data?.note || '未找到'}` }] };
        }
        const parts = [];
        for (const f of files) {
          const head = `【文件 ${f.name}】${f.size ? ` ${Math.round(f.size / 1024)}KB` : ''}`;
          if (f.ok === false) {
            parts.push(`${head}\n无法读取：${f.reason}`);
            continue;
          }
          // 分段元信息：让模型知道「这段是全文的第几段、后面还有没有」。
          // 为什么必须显式给：原来只标 truncated，模型分不清「文件读完了」与「被截断了」，
          // 容易拿半截内容当全文下结论。
          const total = Number(f.totalChars) || 0;
          const from = Number(f.offset) || 0;
          const to = from + String(f.text ?? '').length;
          const meta = total
            ? `（第 ${from + 1}~${to} / 共 ${total} 字符）`
            : '';
          const more = f.hasMore
            ? `\n⚠️ 这只是其中一段，后面还有。继续读请再调一次：offset=${f.nextOffset}`
            : (f.parsedTruncated
              ? `\n⚠️ 已达单次解析上限，文件可能更长；可加大 socialV2.file.maxChars 后重试`
              : '\n（已读完）');
          parts.push(`${head}${meta}\n----\n${f.text}\n${more}`);
        }
        return { content: [{ type: 'text', text: parts.join('\n\n') }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `读取文件失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 表情包体系工具（二代仿真模式） ─────────────────────────────────────────
if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.listStickers !== false) {
  server.tool(
    'qq_list_stickers',
    '查看或按 query 搜索收藏表情包（含 id、desc、localNote、tags）。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      query: z.string().optional().describe('按备注/笔记/标签搜索'),
      count: z.number().optional().describe('最多返回条数，默认 48'),
      refresh: z.boolean().optional().describe('是否强制从 QQ 重新同步')
    },
    async ({ key, token, query, count, refresh }) => {
      try {
        // 强制同步走 POST：GET 上的 refresh 参数会让「读接口」产生写副作用
        // （真的去问 OneBot 拉收藏表情并落盘 state/stickers.json），
        // 从而绕开控制台对所有非 GET 请求的 CSRF 防护（一个 <img src=...> 就能触发）。
        const data = await agentApi('/api/socialV2/sticker-list', {
          method: 'POST',
          headers: { 'x-agent-token': token },
          body: JSON.stringify({ key, query: query ? String(query) : '', count, refresh: refresh === true, token })
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情列表失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.getStickerImage !== false) {
  server.tool(
    'qq_get_sticker_image',
    '获取收藏表情图片以确认画面含义（常与 qq_sticker_note 配合）。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      stickerId: z.string().describe('表情 id / md5 / url')
    },
    async ({ key, token, stickerId }) => {
      try {
        const q = new URLSearchParams({ key, stickerId: String(stickerId) });
        const data = await agentApi(`/api/socialV2/sticker-image?${q.toString()}`, { headers: { 'x-agent-token': token }, timeoutMs: 180000 });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `表情没有可返回的图片：${data?.error || '未知'}` }], isError: true };
        }
        const content = [
          { type: 'text', text: `表情 ${data.sticker?.id || stickerId}${data.sticker?.desc ? '（备注：' + data.sticker.desc + '）' : ''} 的图片内容：` },
          { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
        ];
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取表情图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.sendSticker !== false) {
  server.tool(
    'qq_send_sticker',
    '发送单个收藏表情包（一条仅一张，不附带文字）；可选 replyToMessageId / atUserId。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      stickerId: z.string().describe('表情 id / md5 / url'),
      replyToMessageId: z.union([z.number(), z.string()]).optional().describe('引用消息 ID（非零整数）'),
      atUserId: z.union([z.number(), z.string()]).optional().describe('要 @ 的群成员 QQ 号（仅群聊）')
    },
    async ({ key, token, stickerId, replyToMessageId, atUserId }) => {
      try {
        const data = await agentApi('/api/socialV2/send-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), replyToMessageId, atUserId: atUserId ?? null }),
          headers: { 'x-agent-token': token },
          timeoutMs: 300000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        const msg = String(error?.message ?? error);
        return { content: [{ type: 'text', text: msg.startsWith('发送表情失败') ? msg : `发送表情失败：${msg}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.collectSticker !== false) {
  server.tool(
    'qq_collect_sticker',
    '收藏别人发的图片/表情并写简短备注（先看图确认，勿频繁收藏）。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      messageId: z.union([z.number(), z.string()]).describe(DESC_MSG_ID),
      remark: z.string().optional().describe('简短备注，<=20 字')
    },
    async ({ key, token, messageId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/collect-sticker', {
          method: 'POST',
          body: JSON.stringify({ key, messageId: String(messageId), remark: remark || '' }),
          headers: { 'x-agent-token': token },
          timeoutMs: 60000
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `收藏表情失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.tools?.getSelfImage !== false) {
  server.tool(
    'qq_get_self_image',
    '查看你自己的默认 Q 版形象图片。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN)
    },
    async ({ key, token }) => {
      try {
        const q = new URLSearchParams({ key });
        const data = await agentApi(`/api/socialV2/self-image?${q.toString()}`, { headers: { 'x-agent-token': token } });
        if (!data?.image?.data || !data?.image?.mimeType) {
          return { content: [{ type: 'text', text: `没有可返回的形象图片：${data?.error || '未知'}` }], isError: true };
        }
        return {
          content: [
            { type: 'text', text: '这是你的默认 Q 版形象：' },
            { type: 'image', mimeType: data.image.mimeType, data: data.image.data }
          ]
        };
      } catch (error) {
        return { content: [{ type: 'text', text: `获取形象图片失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.stickerNote !== false) {
  server.tool(
    'qq_sticker_note',
    '给收藏表情记录本地备注、标签或用法，方便后续选图。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      stickerId: z.string().describe('表情 id / md5 / url'),
      note: z.string().optional().describe('含义/场景，<=200 字'),
      tags: z.array(z.string()).optional().describe('标签列表'),
      usage: z.string().optional().describe('用法说明，<=200 字')
    },
    async ({ key, token, stickerId, note, tags, usage }) => {
      try {
        const payload = { key, stickerId: String(stickerId) };
        if (note !== undefined && note !== null) payload.note = String(note);
        if (tags !== undefined && tags !== null) payload.tags = Array.isArray(tags) ? tags.map(String) : [];
        if (usage !== undefined && usage !== null) payload.usage = String(usage);
        const data = await agentApi('/api/socialV2/sticker-note', {
          method: 'POST',
          body: JSON.stringify(payload),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `记录表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

if (cfg.socialV2?.sticker?.enabled !== false && cfg.socialV2?.tools?.setStickerRemark === true) {
  server.tool(
    'qq_set_sticker_remark',
    '修改 QQ 官方表情备注（需显式开启 setStickerRemark=true）。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      stickerId: z.string().describe('表情 id / md5 / url'),
      remark: z.string().describe('新备注，<=50 字')
    },
    async ({ key, token, stickerId, remark }) => {
      try {
        const data = await agentApi('/api/socialV2/sticker-remark', {
          method: 'POST',
          body: JSON.stringify({ key, stickerId: String(stickerId), remark: String(remark || '') }),
          headers: { 'x-agent-token': token }
        });
        return { content: [{ type: 'text', text: serializeModelData(data) }] };
      } catch (error) {
        return { content: [{ type: 'text', text: `修改表情备注失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

// ── 合并转发消息查看工具（二代仿真模式） ────────────────────────────────────
if (cfg.socialV2?.tools?.getForwardMsg !== false) {
  server.tool(
    'qq_get_forward_msg',
    '查看本会话收到过的合并转发内容（含图片与 nestedForwardIds 嵌套预览，只读）。',
    {
      key: z.string().describe(DESC_KEY),
      token: z.string().describe(DESC_TOKEN),
      id: z.string().describe('合并转发 id')
    },
    async ({ key, token, id }) => {
      try {
        const q = new URLSearchParams({ key, id: String(id) });
        const data = await agentApi(`/api/socialV2/forward-message?${q.toString()}`, {
          headers: { 'x-agent-token': token },
          timeoutMs: 120000
        });
        const content = [{ type: 'text', text: serializeModelData(data) }];
        // 收集所有层级的图片/表情元数据（含嵌套预览），最多返回 5 张。
        const images = [];
        const seen = new Set();
        const collectMedia = (msgs) => {
          if (!Array.isArray(msgs)) return;
          for (const m of msgs) {
            if (!m || typeof m !== 'object') continue;
            for (const media of Array.isArray(m.media) ? m.media : []) {
              if (!media || typeof media !== 'object') continue;
              const keyId = media.url || media.file || media.faceId || '';
              if (!keyId || seen.has(keyId)) continue;
              seen.add(keyId);
              images.push(media);
            }
          }
        };
        collectMedia(data?.messages);
        if (Array.isArray(data?.nestedPreviews)) {
          for (const np of data.nestedPreviews) collectMedia(np?.messages);
        }
        const MAX_IMAGES = 5;
        const imageTexts = [];
        if (images.length) {
          try {
            const mediaRes = await agentApi('/api/socialV2/forward-media', {
              method: 'POST',
              body: JSON.stringify({ key, media: images.slice(0, MAX_IMAGES) }),
              headers: { 'x-agent-token': token },
              timeoutMs: 180000
            });
            const mediaImages = Array.isArray(mediaRes?.images) ? mediaRes.images : [];
            for (const img of mediaImages) {
              if (img?.data && img?.mimeType) {
                content.push({ type: 'image', mimeType: img.mimeType, data: img.data });
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}${img.text ? ' ' + img.text : ''}]`);
              } else {
                imageTexts.push(`[转发内图片${img.index != null ? ' ' + img.index : ''}（${img.text || '获取失败'}）]`);
              }
            }
          } catch (error) {
            imageTexts.push(`[转发内图片（批量获取失败：${error?.message ?? error}）]`);
          }
        }
        if (imageTexts.length) {
          content.unshift({ type: 'text', text: `合并转发 ${id} 的图片内容（${imageTexts.length} 项）：\n${imageTexts.join('\n')}` });
        }
        return { content };
      } catch (error) {
        return { content: [{ type: 'text', text: `查看合并转发失败：${error?.message ?? error}` }], isError: true };
      }
    }
  );
}

export { server as snowlumaMcpServer };

const isMainSnowluma = (() => {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32'
      ? argvReal.toLowerCase() === selfReal.toLowerCase()
      : argvReal === selfReal;
  } catch {
    return path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
})();
if (isMainSnowluma) {
  await server.connect(new StdioServerTransport());
}
