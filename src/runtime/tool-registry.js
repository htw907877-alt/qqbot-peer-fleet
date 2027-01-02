// Unified in-process tool registry for DirectAgentRuntime:
// - Connects mcp-snowluma-safe and mcp-web-search-safe via MCP SDK InMemoryTransport (zero IPC overhead);
// - Propagates AbortSignal via AsyncLocalStorage so turn cancellation aborts long waits cleanly;
// - Optionally attaches the pure-Node native SQLite FTS5 memory engine (5 frozen tools);
// - Freezes lexicographically sorted OpenAI tools[] schema for byte-stable prompt prefix caching;
// - Caps tool text outputs at 16,000 chars and injects live Beijing serverTime into wait/unread responses.

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createExternalMcpBridge } from './mcp-bridge.js';

export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = 16_000;
const TRUNC_HEAD_CHARS = 12_000;
const TRUNC_TAIL_CHARS = 1_500;

export function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v !== undefined) out[key] = canonicalizeJson(v);
  }
  return out;
}

export function truncateToolOutput(text, maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const head = Math.min(TRUNC_HEAD_CHARS, Math.floor(maxChars * 0.75));
  const tail = Math.min(TRUNC_TAIL_CHARS, Math.max(0, maxChars - head - 120));
  const note = `\n\n...[工具输出已截断：原长 ${s.length} 字符，仅保留前 ${head} 与后 ${tail} 字符；如需全文请分段读取]...\n\n`;
  return tail > 0 ? `${s.slice(0, head)}${note}${s.slice(-tail)}` : `${s.slice(0, head)}${note}`;
}

function formatBeijingClock(nowMs = Date.now()) {
  const d = new Date(nowMs + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

export function normalizeMcpToolResult(res, { toolName = '', maxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS, nowMs = Date.now() } = {}) {
  const isError = res?.isError === true;
  const blocks = Array.isArray(res?.content) ? res.content : [];
  const texts = [];
  const images = [];
  const FRAME_LABEL_RE = /^\[(?:图片\d+\s|视频\d+\s|表情帧\s|帧\s)/;
  let pendingImageLabel = '';

  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      const trimmed = b.text.trim();
      if (FRAME_LABEL_RE.test(trimmed) && trimmed.length <= 200) {
        pendingImageLabel = trimmed;
      } else {
        pendingImageLabel = '';
        texts.push(b.text);
      }
    } else if (b.type === 'image' && typeof b.data === 'string' && b.data.length > 0) {
      images.push({
        mimeType: String(b.mimeType || b.mediaType || 'image/jpeg'),
        data: b.data,
        ...(pendingImageLabel ? { label: pendingImageLabel } : {}),
      });
      pendingImageLabel = '';
    }
  }

  let text = texts.join('\n').trim();
  if (!text && images.length > 0) {
    text = `已返回 ${images.length} 张图片，附于紧随其后的用户图片块中。`;
  }

  const baseName = String(toolName).split('__').pop();
  if (!isError && (baseName === 'qq_wait_for_messages' || baseName === 'qq_get_unread_messages') && text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && !parsed.serverTime) {
        parsed.serverTime = formatBeijingClock(nowMs);
        text = JSON.stringify(parsed);
      }
    } catch {}
  }

  return {
    text: truncateToolOutput(text, maxChars),
    images,
    isError,
  };
}

function toOpenAiTool(name, description, inputSchema) {
  const rawSchema = inputSchema && typeof inputSchema === 'object'
    ? { ...inputSchema }
    : { type: 'object', properties: {} };
  delete rawSchema.$schema;
  if (!rawSchema.type) rawSchema.type = 'object';
  if (!rawSchema.properties) rawSchema.properties = {};
  return {
    type: 'function',
    function: {
      name,
      description: String(description ?? ''),
      parameters: canonicalizeJson(rawSchema),
    },
  };
}

export async function createToolRegistry({
  cfg = {},
  botId = 'bot1',
  configFile = '',
  stateDir = '',
  workspaceRoot = '',
  bmDataDir = '',
  maxOutputChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  externalMcpBridge = null,
  includeSnowluma = true,
  includeWebSearch = true,
  log = () => {},
} = {}) {
  const idLower = String(botId || 'bot1').toLowerCase();
  const isBot2 = idLower === 'bot2' || idLower === 'gemini';
  const snowlumaServerName = String(cfg?.socialV2?.mcpServerName || (isBot2 ? 'snowluma-gemini' : 'snowluma')).trim();
  const snowlumaPrefix = `mcp__${snowlumaServerName}__`;
  const webPrefix = 'mcp__web-search-safe__';

  const openAiTools = [];
  const executors = new Map();
  const aliasMap = new Map();
  const closers = [];

  if (includeSnowluma) {
    if (configFile) process.env.QQ_BRIDGE_CONFIG = configFile;
    if (stateDir) process.env.QQ_BRIDGE_STATE_DIR = stateDir;
    const { snowlumaMcpServer, runWithCallSignal } = await import('../mcp-snowluma-safe.js');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'peer-fleet-snowluma-inmem', version: '1.0.0' });
    await snowlumaMcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => {
      try { await client.close(); } catch {}
      try { await snowlumaMcpServer.close(); } catch {}
    });

    const listed = await client.listTools();
    for (const tool of listed?.tools ?? []) {
      const fullName = `${snowlumaPrefix}${tool.name}`;
      openAiTools.push(toOpenAiTool(fullName, tool.description, tool.inputSchema));
      executors.set(fullName, async (args, { signal } = {}) => {
        const res = await runWithCallSignal(signal, () =>
          client.callTool({ name: tool.name, arguments: args && typeof args === 'object' ? args : {} })
        );
        return normalizeMcpToolResult(res, { toolName: fullName, maxChars: maxOutputChars });
      });
      aliasMap.set(tool.name, fullName);
      if (isBot2) {
        for (const altServer of ['snowluma-gemini', 'snowluma-bot2']) {
          const altName = `mcp__${altServer}__${tool.name}`;
          if (altName !== fullName && !aliasMap.has(altName)) {
            aliasMap.set(altName, fullName);
          }
        }
      }
    }
  }

  if (includeWebSearch) {
    const { webSearchMcpServer } = await import('../mcp-web-search-safe.js');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'peer-fleet-web-inmem', version: '1.0.0' });
    await webSearchMcpServer.connect(serverTransport);
    await client.connect(clientTransport);
    closers.push(async () => {
      try { await client.close(); } catch {}
      try { await webSearchMcpServer.close(); } catch {}
    });

    const listed = await client.listTools();
    for (const tool of listed?.tools ?? []) {
      const fullName = `${webPrefix}${tool.name}`;
      openAiTools.push(toOpenAiTool(fullName, tool.description, tool.inputSchema));
      executors.set(fullName, async (args) => {
        const res = await client.callTool({ name: tool.name, arguments: args && typeof args === 'object' ? args : {} });
        return normalizeMcpToolResult(res, { toolName: fullName, maxChars: maxOutputChars });
      });
      aliasMap.set(tool.name, fullName);
    }
  }

  const extBridge = externalMcpBridge ?? createExternalMcpBridge({
    botId,
    workspaceRoot,
    basicMemory: {
      ...(cfg?.runtime?.basicMemory ?? {}),
      ...(bmDataDir ? { dataDir: bmDataDir } : {}),
      ...(cfg?.runtime?.nativeMemory !== undefined ? { native: cfg.runtime.nativeMemory } : {}),
    },
    log,
  });
  if (extBridge) {
    // Close synchronous SQLite handles first so shutdown never drops pending db.close() behind async MCP teardowns
    closers.unshift(async () => { try { extBridge.close?.(); } catch {} });
    for (const tool of extBridge.tools ?? []) {
      openAiTools.push(toOpenAiTool(tool.name, tool.description, tool.inputSchema));
      executors.set(tool.name, async (args, opts) => {
        const res = await extBridge.execute(tool.name, args, opts);
        return normalizeMcpToolResult(res, { toolName: tool.name, maxChars: maxOutputChars });
      });
      const bare = String(tool.name).split('__').pop();
      if (bare && !aliasMap.has(bare)) aliasMap.set(bare, tool.name);
    }
  }

  openAiTools.sort((a, b) => a.function.name.localeCompare(b.function.name));
  const frozenOpenAiTools = Object.freeze(openAiTools);

  function resolveToolName(rawName) {
    const clean = String(rawName ?? '').trim();
    if (executors.has(clean)) return clean;
    if (aliasMap.has(clean)) return aliasMap.get(clean);
    return clean;
  }

  async function execute(rawName, rawArgs, opts = {}) {
    const resolved = resolveToolName(rawName);
    const fn = executors.get(resolved);
    if (!fn) {
      return {
        text: `错误：工具 "${rawName}" 不存在或未在当前配置中开启。请逐字检查工具名前缀。`,
        images: [],
        isError: true,
        resolvedName: resolved,
      };
    }
    try {
      const out = await fn(rawArgs, opts);
      return { ...out, resolvedName: resolved };
    } catch (error) {
      return {
        text: `工具 ${resolved} 执行失败：${error?.message ?? error}`,
        images: [],
        isError: true,
        resolvedName: resolved,
      };
    }
  }

  async function close() {
    for (const fn of closers) {
      try { await fn(); } catch {}
    }
  }

  return {
    openAiTools: frozenOpenAiTools,
    toolNames: Object.freeze(frozenOpenAiTools.map((t) => t.function.name)),
    resolveToolName,
    execute,
    status: () => ({
      toolCount: frozenOpenAiTools.length,
      external: extBridge?.status?.() ?? null,
    }),
    close,
  };
}
