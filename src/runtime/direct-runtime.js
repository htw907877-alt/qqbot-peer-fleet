// DirectAgentRuntime: DSH-free, pure Node.js multi-step Tool-Calling engine for any
// standard OpenAI-compatible `/v1/chat/completions` endpoint (Ollama, vLLM, DeepSeek, OpenAI, etc.).
//
// Core contracts:
// - Implements the same 18-method RuntimeAdapter interface as NodeApiClient so bridge.js and
//   console-server.js switch cleanly between 'direct' and 'dsh' modes;
// - Keeps messages[0] frozen as the static preset prefix; memosync recall attaches only to the new
//   user message to preserve prompt prefix caching;
// - Preserves reasoning_content only for intra-turn assistant messages after lastUserIdx, and
//   closes parallel role="tool" text messages before appending a single synthetic image user message;
// - Normalizes OpenAI usage into 4 mutually exclusive buckets for token-ledger.js;
// - Scales emergency hard rollover tokens dynamically against model contextWindow (75% cap) and
//   recovers from 400 context overflow or 400 vision rejection automatically;
// - Persists sessions as JSONL and repairs dangling tool_calls on abort, error, or restart.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadInterpolatedPresetPrefix, listLocalPresets } from './memosync-bridge.js';

export const DEFAULT_DIRECT_BASE_URL = 'http://127.0.0.1:11434/v1';
export const DEFAULT_MAX_STEPS_PER_TURN = 24;
export const DEFAULT_MAX_TOKENS = 8192;
export const DEFAULT_EMERGENCY_HARD_TOKENS = 180_000;

const CONTEXT_OVERFLOW_RE = /(?:context.?length|maximum context|too many tokens|token limit|exceed(?:s|ed)?\s+(?:the\s+)?(?:max|model).*(?:context|token)|input is too long)/i;
const VISION_REJECT_RE = /(?:image_url|image content|multimodal|vision|does not support image|unsupported.*image|invalid.*image|too many images|max(?:imum)?\s+images|image count|image limit)/i;
const REASONING_REJECT_RE = /reasoning[_ -]?effort|(?:unknown|unexpected|unrecognized|unsupported|invalid|extra_forbidden)[^\n]{0,60}reasoning/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Strip a leading `${provider}/` prefix when present, leaving model IDs intact otherwise.
 */
export function resolveModelId(provider, model) {
  const m = String(model ?? '').trim();
  const p = String(provider ?? '').trim();
  if (!m) return '';
  if (p && m.startsWith(`${p}/`)) {
    return m.slice(p.length + 1).trim();
  }
  return m;
}

/**
 * Normalize reasoning_effort across OpenAI-compatible providers without private vendor rules.
 */
export function clampReasoningEffort(_modelId, rawEffort) {
  const raw = String(rawEffort ?? '').trim().toLowerCase();
  if (!raw || raw === 'off' || raw === 'none') return undefined;
  if (raw === 'on') return 'high';
  if (['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(raw)) {
    return raw;
  }
  return 'high';
}

/**
 * Compute effective emergency hard token threshold scaled to model contextWindow when known.
 */
export function computeEffectiveHardTokens({
  emergencyHardTokens = DEFAULT_EMERGENCY_HARD_TOKENS,
  contextWindow = 0,
} = {}) {
  const configured = Math.max(24_000, Number(emergencyHardTokens) || DEFAULT_EMERGENCY_HARD_TOKENS);
  const win = Number(contextWindow) || 0;
  if (win > 0 && Number.isFinite(win)) {
    return Math.min(configured, Math.max(24_000, Math.floor(win * 0.75)));
  }
  return configured;
}

/**
 * Resolve API key from config or environment without ever inventing a hardcoded secret.
 */
export function resolveDirectApiKey(cfg = {}, env = process.env) {
  const explicit = String(cfg?.runtime?.apiKey ?? '').trim();
  if (explicit) return explicit;
  const envName = String(cfg?.runtime?.apiKeyEnv ?? '').trim();
  if (envName && env && env[envName]) return String(env[envName]).trim();
  return String(env?.PEER_FLEET_LLM_API_KEY || env?.OPENAI_API_KEY || '').trim();
}

/**
 * Validate OpenAI-compatible baseUrl: allow https anywhere and http on loopback only
 * (unless allowInsecureHttp is explicitly enabled). Always reject embedded credentials.
 */
export function validateDirectBaseUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  const text = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!text) throw new Error('runtime.baseUrl 不能为空');
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error(`非法的 runtime.baseUrl：${text}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('runtime.baseUrl 禁止内嵌用户名或密码');
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto === 'https:') {
    return text;
  }
  if (proto === 'http:') {
    const host = parsed.hostname.toLowerCase();
    if (LOOPBACK_HOSTS.has(host) || allowInsecureHttp) {
      return text;
    }
    throw new Error(`拒绝向非回环地址使用明文 HTTP（${parsed.origin}）；请改用 HTTPS 或显式开启 runtime.allowInsecureHttp=true`);
  }
  throw new Error(`不支持的 runtime.baseUrl 协议：${parsed.protocol}`);
}

/**
 * Convert OpenAI usage payload into 4 mutually exclusive token-ledger buckets.
 */
export function normalizeOpenAiUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const promptTokens = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const cacheReadTokens = Number(
    raw.prompt_tokens_details?.cached_tokens
    ?? raw.prompt_cache_hit_tokens
    ?? raw.cached_tokens
    ?? raw.cache_read_input_tokens
    ?? 0
  );
  const cacheWriteTokens = Number(
    raw.prompt_tokens_details?.cache_write_tokens
    ?? raw.cache_creation_input_tokens
    ?? 0
  );
  const inputTokens = Math.max(
    0,
    (Number.isFinite(promptTokens) ? promptTokens : 0)
    - (Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0)
    - (Number.isFinite(cacheWriteTokens) ? cacheWriteTokens : 0)
  );
  const outputTokens = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const reasoningTokens = Number(
    raw.completion_tokens_details?.reasoning_tokens
    ?? raw.reasoning_tokens
    ?? 0
  );
  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    cacheReadTokens: Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0,
    cacheWriteTokens: Number.isFinite(cacheWriteTokens) ? cacheWriteTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    reasoningTokens: Number.isFinite(reasoningTokens) ? reasoningTokens : 0,
    rawPromptTokens: Number.isFinite(promptTokens) ? promptTokens : 0,
  };
}

/**
 * Close any assistant(tool_calls) lacking matching role="tool" responses (crash/abort recovery).
 */
export function repairDanglingToolCalls(history) {
  if (!Array.isArray(history) || history.length === 0) return { repaired: 0, entries: [] };
  const added = [];
  let i = 0;
  while (i < history.length) {
    const msg = history[i];
    if (msg?.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const expectedIds = msg.tool_calls.map((tc) => tc?.id).filter(Boolean);
      const seenIds = new Set();
      let j = i + 1;
      while (j < history.length && history[j]?.role === 'tool') {
        if (history[j].tool_call_id) seenIds.add(history[j].tool_call_id);
        j += 1;
      }
      const missing = expectedIds.filter((id) => !seenIds.has(id));
      if (missing.length > 0) {
        const patches = missing.map((id) => ({
          role: 'tool',
          tool_call_id: id,
          content: JSON.stringify({ error: 'tool_interrupted_by_restart', note: '上次运行在工具完成前中断，已自动补齐闭合。' }),
        }));
        history.splice(j, 0, ...patches);
        added.push(...patches);
        i = j + patches.length;
        continue;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return { repaired: added.length, entries: added };
}

/**
 * Build outgoing OpenAI messages[] from internal history:
 * - messages[0] is always the static system prompt;
 * - reasoning_content is preserved only for assistant messages after lastUserIdx;
 * - empty assistant messages are skipped; dangling tool_calls are closed defensively.
 */
export function buildApiMessages(systemPrompt, history, { forceReasoningField = false } = {}) {
  const out = [];
  if (systemPrompt) {
    out.push({ role: 'system', content: String(systemPrompt) });
  }
  let lastUserIdx = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i]?.role === 'user') {
      lastUserIdx = i;
      break;
    }
  }
  for (let i = 0; i < history.length; i += 1) {
    const m = history[i];
    if (!m || !m.role) continue;
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.content });
      continue;
    }
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: String(m.tool_call_id ?? ''),
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      });
      continue;
    }
    if (m.role === 'assistant') {
      const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
      const hasContent = typeof m.content === 'string' && m.content.length > 0;
      if (!hasToolCalls && !hasContent) continue;
      const msg = {
        role: 'assistant',
        content: hasContent ? m.content : null,
      };
      if (hasToolCalls) {
        msg.tool_calls = m.tool_calls;
      }
      if (i > lastUserIdx && (m.hasReasoning || forceReasoningField)) {
        msg.reasoning_content = typeof m.reasoningContent === 'string' ? m.reasoningContent : '';
      }
      out.push(msg);

      if (hasToolCalls) {
        const expectedIds = m.tool_calls.map((tc) => tc?.id).filter(Boolean);
        const seenIds = new Set();
        let j = i + 1;
        while (j < history.length && history[j]?.role === 'tool') {
          if (history[j].tool_call_id) seenIds.add(history[j].tool_call_id);
          j += 1;
        }
        const missingIds = expectedIds.filter((id) => !seenIds.has(id));
        if (missingIds.length > 0) {
          for (let k = i + 1; k < j; k += 1) {
            const tm = history[k];
            out.push({
              role: 'tool',
              tool_call_id: String(tm.tool_call_id ?? ''),
              content: typeof tm.content === 'string' ? tm.content : JSON.stringify(tm.content ?? ''),
            });
          }
          for (const id of missingIds) {
            out.push({
              role: 'tool',
              tool_call_id: String(id),
              content: JSON.stringify({ error: 'tool_interrupted_by_abort', note: '上一步工具执行被中断，已自动补齐闭合。' }),
            });
          }
          i = j - 1;
        }
      }
    }
  }
  return out;
}

function buildUserContent(contentBlocks, recallSuffix = '') {
  const blocks = Array.isArray(contentBlocks) ? contentBlocks : [{ type: 'text', text: String(contentBlocks ?? '') }];
  const texts = [];
  const ordered = [];
  let hasImages = false;
  let firstTextIdx = -1;

  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') {
      texts.push(b.text);
      if (firstTextIdx < 0) firstTextIdx = ordered.length;
      ordered.push({ type: 'text', text: b.text });
    } else if (b.type === 'image' && typeof b.data === 'string' && b.data.length > 0) {
      const mime = String(b.mimeType || b.mediaType || 'image/jpeg');
      hasImages = true;
      ordered.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b.data}` } });
    }
  }
  const plainText = texts.join('\n');
  if (!hasImages) {
    return { content: `${plainText}${recallSuffix || ''}`, hasImages: false, plainText };
  }
  if (recallSuffix) {
    if (firstTextIdx >= 0) {
      ordered[firstTextIdx] = { type: 'text', text: `${ordered[firstTextIdx].text}${recallSuffix}` };
    } else {
      ordered.unshift({ type: 'text', text: recallSuffix });
    }
  }
  const merged = [];
  for (const part of ordered) {
    const prev = merged[merged.length - 1];
    if (part.type === 'text' && prev && prev.type === 'text') {
      prev.text = `${prev.text}\n${part.text}`;
    } else {
      merged.push(part);
    }
  }
  return { content: merged, hasImages: true, plainText };
}

function stripImagesFromUserContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  const text = content
    .filter((p) => p?.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('\n')
    .trim();
  return text || '[图片内容已按模型兼容性降级省略]';
}

function userContentHasImages(content) {
  return Array.isArray(content) && content.some((p) => p?.type === 'image_url');
}

function historyHasImages(history) {
  return Array.isArray(history) && history.some((m) => m?.role === 'user' && userContentHasImages(m.content));
}

function stripAllImagesFromHistory(history) {
  if (!Array.isArray(history)) return 0;
  let count = 0;
  for (const m of history) {
    if (m?.role === 'user' && userContentHasImages(m.content)) {
      m.content = stripImagesFromUserContent(m.content);
      count += 1;
    }
  }
  return count;
}

async function readSseCompletion(res, { onChunk = null } = {}) {
  if (!res.body) throw new Error('OpenAI 兼容接口响应缺少流体');
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let content = '';
  let reasoning = '';
  let hasReasoningField = false;
  let finishReason = null;
  let rawUsage = null;
  const toolCallsMap = new Map();

  const processLine = (line) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    if (j.usage && typeof j.usage === 'object') rawUsage = j.usage;
    const choice = j.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content;
      onChunk?.();
    }
    for (const rf of ['reasoning_content', 'reasoning', 'reasoning_text']) {
      if (typeof delta[rf] === 'string' && delta[rf].length > 0) {
        hasReasoningField = true;
        reasoning += delta[rf];
        onChunk?.();
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      onChunk?.();
      for (const tc of delta.tool_calls) {
        const idx = Number.isInteger(tc.index) ? tc.index : 0;
        const cur = toolCallsMap.get(idx) || {
          id: '',
          type: 'function',
          function: { name: '', arguments: '' },
        };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        toolCallsMap.set(idx, cur);
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) processLine(line);
    }
    if (buffer.trim()) {
      for (const line of buffer.split(/\r?\n/)) processLine(line);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  const orderedCalls = [...toolCallsMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc], i) => ({
      id: tc.id || `call_${Date.now()}_${i}`,
      type: 'function',
      function: {
        name: String(tc.function?.name ?? '').trim(),
        arguments: String(tc.function?.arguments ?? ''),
      },
    }));

  const validToolCalls = [];
  const droppedToolCalls = [];
  for (const tc of orderedCalls) {
    if (!tc.function.name) {
      droppedToolCalls.push(tc);
      continue;
    }
    const argStr = tc.function.arguments.trim() || '{}';
    try {
      const parsed = JSON.parse(argStr);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        validToolCalls.push({
          ...tc,
          function: { name: tc.function.name, arguments: argStr },
          parsedArgs: parsed,
        });
      } else {
        droppedToolCalls.push(tc);
      }
    } catch {
      droppedToolCalls.push(tc);
    }
  }

  return {
    content,
    reasoning,
    hasReasoningField,
    finishReason,
    rawUsage,
    validToolCalls,
    droppedToolCalls,
    streamedToolCallCount: orderedCalls.length,
  };
}

/**
 * Create a DirectAgentRuntime adapter compatible with bridge.js RuntimeAdapter.
 */
export function createDirectRuntimeAdapter({
  cfg = {},
  botId = '',
  rootDir = process.cwd(),
  stateDir = path.join(process.cwd(), 'state'),
  toolRegistry,
  memosyncBridge = null,
  onEmergencyRollover = null,
  fetchImpl = globalThis.fetch,
  log = () => {},
} = {}) {
  const rawBaseUrl = String(
    cfg?.runtime?.baseUrl
    || process.env.PEER_FLEET_LLM_BASE_URL
    || process.env.OPENAI_BASE_URL
    || DEFAULT_DIRECT_BASE_URL
  ).trim();
  const baseUrl = validateDirectBaseUrl(rawBaseUrl, {
    allowInsecureHttp: cfg?.runtime?.allowInsecureHttp === true,
  });
  const llmToken = resolveDirectApiKey(cfg);
  const defaultProvider = String(cfg?.runtime?.provider || cfg?.dsh?.provider || 'openai').trim() || 'openai';
  const configuredContextWindow = Number(cfg?.runtime?.contextWindow) || 0;
  const maxStepsPerTurn = Math.max(2, Number(cfg?.runtime?.maxStepsPerTurn) || DEFAULT_MAX_STEPS_PER_TURN);
  const maxTokens = Math.max(512, Number(cfg?.runtime?.maxTokens) || DEFAULT_MAX_TOKENS);
  const stepTimeoutMs = Math.max(500, Number(cfg?.runtime?.stepTimeoutMs) || 180_000);
  const configuredHardTokens = Math.max(
    24_000,
    Number(cfg?.runtime?.emergencyHardTokens) || DEFAULT_EMERGENCY_HARD_TOKENS
  );

  const sessionsDir = path.join(stateDir, 'direct-sessions');
  const modeFile = path.join(stateDir, 'mode.json');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const muxListeners = new Set();
  const followedSessions = new Set();
  const sessionEventSeqs = new Map();
  const modelContextWindows = new Map();

  function buildAuthHeaders(extra = {}) {
    return llmToken ? { ...extra, authorization: `Bearer ${llmToken}` } : { ...extra };
  }

  function effectiveHardTokensFor(modelId) {
    const win = configuredContextWindow || modelContextWindows.get(modelId) || 0;
    return computeEffectiveHardTokens({
      emergencyHardTokens: configuredHardTokens,
      contextWindow: win,
    });
  }

  function emitSessionEvent(sessionId, event) {
    const seq = (sessionEventSeqs.get(sessionId) || 0) + 1;
    sessionEventSeqs.set(sessionId, seq);
    const enriched = {
      seq,
      time: Date.now(),
      ...event,
    };
    const envelope = {
      payload: {
        type: 'session/event',
        sessionId,
        event: enriched,
      },
    };
    for (const listener of muxListeners) {
      listener.push(envelope);
    }
  }

  function touchAlive() {
    for (const listener of muxListeners) {
      try { listener.onAlive?.(); } catch {}
    }
  }

  const sessions = new Map();
  let cachedCatalog = null;
  let cachedCatalogAt = 0;

  function sessionFilePath(sessionId) {
    const safe = String(sessionId ?? '').replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(sessionsDir, `${safe}.jsonl`);
  }

  function appendJsonl(sessionId, record) {
    try {
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.appendFileSync(sessionFilePath(sessionId), `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err) {
      log(`[direct-runtime] 写入会话日志失败 ${sessionId}: ${err?.message ?? err}`);
    }
  }

  const maxArchivedFiles = Math.max(10, Number(cfg?.runtime?.maxArchivedSessions) || 50);
  const maxArchivedAgeMs = Math.max(1, Number(cfg?.runtime?.maxArchivedSessionDays) || 14) * 86400 * 1000;

  function readSessionDiskMeta(fp) {
    try {
      const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/).filter(Boolean);
      let meta = null;
      for (const line of lines) {
        if (!line.includes('"meta"')) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.kind === 'meta') meta = { ...(meta || {}), ...rec };
        } catch {}
      }
      return meta;
    } catch {
      return null;
    }
  }

  function pruneArchivedSessionFiles() {
    try {
      if (!fs.existsSync(sessionsDir)) return 0;
      const nowMs = Date.now();
      const archived = [];
      for (const name of fs.readdirSync(sessionsDir)) {
        if (!name.endsWith('.jsonl')) continue;
        const sid = name.slice(0, -6);
        if (sessions.has(sid)) continue;
        const fp = path.join(sessionsDir, name);
        const meta = readSessionDiskMeta(fp);
        if (!meta?.archived) continue;
        const st = fs.statSync(fp);
        archived.push({ fp, mtimeMs: st.mtimeMs });
      }
      archived.sort((a, b) => b.mtimeMs - a.mtimeMs);
      let removed = 0;
      for (let i = 0; i < archived.length; i += 1) {
        const overLimit = i >= maxArchivedFiles;
        const expired = (nowMs - archived[i].mtimeMs) > maxArchivedAgeMs;
        if (overLimit || expired) {
          try { fs.unlinkSync(archived[i].fp); removed += 1; } catch {}
        }
      }
      return removed;
    } catch {
      return 0;
    }
  }

  function loadSessionFromDisk(sessionId) {
    const fp = sessionFilePath(sessionId);
    if (!fs.existsSync(fp)) return null;
    try {
      const lines = fs.readFileSync(fp, 'utf8').split(/\r?\n/).filter(Boolean);
      let meta = null;
      const history = [];
      let turnCounter = 0;
      for (const line of lines) {
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (rec.kind === 'meta') {
          meta = { ...(meta || {}), ...rec };
        } else if (rec.kind === 'msg' && rec.msg) {
          history.push(rec.msg);
        } else if (rec.kind === 'patch_last_user' && rec.msg) {
          for (let k = history.length - 1; k >= 0; k -= 1) {
            if (history[k]?.role === 'user') {
              history[k] = rec.msg;
              break;
            }
          }
        } else if (rec.kind === 'strip_all_images') {
          stripAllImagesFromHistory(history);
        } else if (rec.kind === 'turn' && Number.isFinite(rec.turn)) {
          turnCounter = Math.max(turnCounter, rec.turn);
        }
      }
      if (!meta || meta.archived) return null;
      const repaired = repairDanglingToolCalls(history);
      if (repaired.repaired > 0) {
        for (const patch of repaired.entries) {
          appendJsonl(sessionId, { kind: 'msg', ts: Date.now(), msg: patch });
        }
        log(`[direct-runtime] 会话 ${sessionId} 恢复时自动补齐 ${repaired.repaired} 条悬空 tool_calls`);
      }
      const sess = {
        sessionId,
        preset: String(meta.preset || cfg?.socialV2?.agentPreset || 'qq-chat-v2'),
        systemPrompt: String(meta.systemPrompt || ''),
        provider: String(meta.provider || defaultProvider),
        model: String(meta.model || cfg?.dsh?.model || 'deepseek-chat'),
        reasoningEffort: String(meta.reasoningEffort || cfg?.dsh?.reasoningEffort || 'medium'),
        history,
        turnCounter,
        running: false,
        updatedAt: Number(meta.updatedAt) || Date.now(),
        queue: [],
        activeAbort: null,
        draining: false,
        archived: false,
        lastPromptTokens: Number(meta.lastPromptTokens) || 0,
      };
      sessions.set(sessionId, sess);
      return sess;
    } catch (err) {
      log(`[direct-runtime] 加载会话 ${sessionId} 失败: ${err?.message ?? err}`);
      return null;
    }
  }

  function getSession(sessionId) {
    if (!sessionId) return null;
    const hit = sessions.get(sessionId);
    if (hit) return hit.archived ? null : hit;
    return loadSessionFromDisk(sessionId);
  }

  function readLocalMode() {
    try {
      const j = JSON.parse(fs.readFileSync(modeFile, 'utf8'));
      return String(j?.mode || 'reserved2').trim() || 'reserved2';
    } catch {
      return 'reserved2';
    }
  }

  function writeLocalMode(mode) {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      let prev = {};
      try { prev = JSON.parse(fs.readFileSync(modeFile, 'utf8')) || {}; } catch {}
      const next = { ...prev, mode: String(mode || 'reserved2'), updatedAt: Date.now() };
      const tmp = `${modeFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      fs.renameSync(tmp, modeFile);
    } catch {}
  }

  async function runOneTurn(sess, item) {
    const turn = ++sess.turnCounter;
    appendJsonl(sess.sessionId, { kind: 'turn', ts: Date.now(), turn });
    sess.running = true;
    sess.updatedAt = Date.now();
    const turnAbort = new AbortController();
    sess.activeAbort = turnAbort;

    emitSessionEvent(sess.sessionId, { type: 'turn/start', data: { turn } });

    let reason = { kind: 'completed' };
    let stepTimedOutError = null;
    try {
      const rawBlocks = Array.isArray(item.content) ? item.content : [{ type: 'text', text: String(item.content ?? '') }];
      const rawTextForRecall = rawBlocks
        .filter((b) => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text)
        .join('\n');
      const recallSuffix = memosyncBridge
        ? memosyncBridge.buildTurnRecallSuffix(rawTextForRecall, { sessionId: sess.sessionId })
        : '';
      const builtUser = buildUserContent(rawBlocks, recallSuffix);
      const userMsg = { role: 'user', content: builtUser.content };
      sess.history.push(userMsg);
      appendJsonl(sess.sessionId, { kind: 'msg', ts: Date.now(), msg: userMsg });

      const modelId = resolveModelId(sess.provider, sess.model);
      const effort = clampReasoningEffort(modelId, sess.reasoningEffort);
      const openAiTools = toolRegistry?.openAiTools ?? [];
      const emergencyHardTokens = effectiveHardTokensFor(modelId);

      let emergencyRolloverFired = false;
      let effectiveEffort = sess.skipReasoningEffort ? undefined : effort;
      let lastStepHadTools = false;

      for (let step = 1; step <= maxStepsPerTurn; step += 1) {
        if (turnAbort.signal.aborted) {
          reason = { kind: 'aborted' };
          break;
        }
        sess.updatedAt = Date.now();
        emitSessionEvent(sess.sessionId, { type: 'step/start', data: { turn, step } });

        let stepResult = null;
        let retriedTextOnly = false;
        let retriedNoEffort = false;
        let forceReasoningField = Boolean(effectiveEffort) && /deepseek/i.test(modelId);

        while (true) {
          stepTimedOutError = null;
          forceReasoningField = Boolean(effectiveEffort) && /deepseek/i.test(modelId);
          const apiMessages = buildApiMessages(sess.systemPrompt, sess.history, { forceReasoningField });
          const body = {
            model: modelId,
            messages: apiMessages,
            max_tokens: maxTokens,
            stream: true,
            stream_options: { include_usage: true },
            prompt_cache_key: sess.sessionId,
            user: sess.sessionId,
            ...(effectiveEffort ? { reasoning_effort: effectiveEffort } : {}),
            ...(openAiTools.length > 0 ? { tools: openAiTools } : {}),
          };

          let stepTimer = null;
          const armStepTimer = () => {
            if (stepTimer) clearTimeout(stepTimer);
            stepTimer = setTimeout(() => {
              stepTimedOutError = new Error(`LLM 步骤超时（${stepTimeoutMs}ms）`);
              try { turnAbort.abort(stepTimedOutError); } catch {}
            }, stepTimeoutMs);
            stepTimer.unref?.();
          };
          armStepTimer();

          let res;
          try {
            res = await fetchImpl(`${baseUrl}/chat/completions`, {
              method: 'POST',
              headers: buildAuthHeaders({ 'content-type': 'application/json' }),
              body: JSON.stringify(body),
              redirect: 'error',
              signal: turnAbort.signal,
            });

            if (!res.ok) {
              const errBody = await res.text().catch(() => '');
              const errMsg = `HTTP ${res.status}: ${errBody.slice(0, 300)}`;
              if (!retriedNoEffort && res.status === 400 && effectiveEffort && REASONING_REJECT_RE.test(errBody)) {
                retriedNoEffort = true;
                effectiveEffort = undefined;
                sess.skipReasoningEffort = true;
                log(`[direct-runtime] ${sess.sessionId} 模型不支持 reasoning_effort（400），自动剥离并重试`);
                continue;
              }
              if (!retriedTextOnly && res.status === 400 && VISION_REJECT_RE.test(errBody) && historyHasImages(sess.history)) {
                retriedTextOnly = true;
                const earlierHasImages = sess.history.some((m) => m !== userMsg && m?.role === 'user' && userContentHasImages(m.content));
                if (step === 1 && builtUser.hasImages && !earlierHasImages) {
                  userMsg.content = stripImagesFromUserContent(userMsg.content);
                  appendJsonl(sess.sessionId, { kind: 'patch_last_user', ts: Date.now(), msg: userMsg });
                  log(`[direct-runtime] ${sess.sessionId} 带图被模型拒收（400），回合内自动降级纯文本重试`);
                } else {
                  const stripped = stripAllImagesFromHistory(sess.history);
                  appendJsonl(sess.sessionId, { kind: 'strip_all_images', ts: Date.now(), step, stripped });
                  log(`[direct-runtime] ${sess.sessionId} step=${step} 视觉/多图被拒收（400），已剥离 ${stripped} 条含图消息并重试自救`);
                }
                continue;
              }
              if (res.status === 400 && CONTEXT_OVERFLOW_RE.test(errBody)) {
                if (!emergencyRolloverFired && typeof onEmergencyRollover === 'function') {
                  emergencyRolloverFired = true;
                  try {
                    onEmergencyRollover(sess.sessionId, {
                      reason: 'context_overflow_400',
                      promptTokens: sess.lastPromptTokens,
                      error: errMsg,
                    });
                  } catch {}
                }
              }
              throw new Error(errMsg);
            }

            stepResult = await readSseCompletion(res, {
              onChunk: () => {
                armStepTimer();
                sess.updatedAt = Date.now();
                touchAlive();
              },
            });
            break;
          } finally {
            if (stepTimer) {
              clearTimeout(stepTimer);
              stepTimer = null;
            }
          }
        }

        if (stepResult.droppedToolCalls.length > 0) {
          log(`⚠️ [direct-runtime] ${sess.sessionId} turn=${turn} step=${step} 丢弃 ${stepResult.droppedToolCalls.length} 条残缺 tool_calls（finish_reason=${stepResult.finishReason || 'unknown'}）`);
        }

        const usage = normalizeOpenAiUsage(stepResult.rawUsage);
        if (usage?.rawPromptTokens > 0) {
          sess.lastPromptTokens = usage.rawPromptTokens;
        }

        const contentBlocks = [];
        if (stepResult.content) {
          contentBlocks.push({ type: 'text', text: stepResult.content });
        }
        for (const tc of stepResult.validToolCalls) {
          contentBlocks.push({
            type: 'tool-call',
            callId: tc.id,
            name: tc.function.name,
            arguments: tc.parsedArgs,
          });
        }
        const streamEvents = [];
        for (let k = 0; k < stepResult.streamedToolCallCount; k += 1) {
          streamEvents.push({ chunk: { type: 'block-end', block: { type: 'tool-call' } } });
        }
        emitSessionEvent(sess.sessionId, {
          type: 'assistant/message',
          data: {
            turn,
            step,
            model: modelId,
            provider: sess.provider || defaultProvider,
            message: { content: contentBlocks },
            usage,
            stream: streamEvents,
          },
        });

        const hasAssistantPayload = Boolean(stepResult.content) || stepResult.validToolCalls.length > 0;
        if (hasAssistantPayload) {
          const assistantRecord = {
            role: 'assistant',
            content: stepResult.content || null,
            ...(stepResult.validToolCalls.length > 0
              ? {
                tool_calls: stepResult.validToolCalls.map((tc) => ({
                  id: tc.id,
                  type: 'function',
                  function: { name: tc.function.name, arguments: tc.function.arguments },
                })),
              }
              : {}),
            hasReasoning: stepResult.hasReasoningField || stepResult.reasoning.length > 0 || forceReasoningField,
            reasoningContent: stepResult.reasoning,
          };
          sess.history.push(assistantRecord);
          appendJsonl(sess.sessionId, { kind: 'msg', ts: Date.now(), msg: assistantRecord });
        }

        lastStepHadTools = stepResult.validToolCalls.length > 0;
        if (stepResult.validToolCalls.length === 0) {
          if (!emergencyRolloverFired && sess.lastPromptTokens >= emergencyHardTokens && typeof onEmergencyRollover === 'function') {
            emergencyRolloverFired = true;
            try {
              onEmergencyRollover(sess.sessionId, {
                reason: 'emergency_hard_tokens',
                promptTokens: sess.lastPromptTokens,
                threshold: emergencyHardTokens,
              });
            } catch {}
          }
          break;
        }

        const collectedImages = [];
        for (const tc of stepResult.validToolCalls) {
          if (turnAbort.signal.aborted) {
            reason = { kind: 'aborted' };
            break;
          }
          const callName = toolRegistry?.resolveToolName?.(tc.function.name) || tc.function.name;
          emitSessionEvent(sess.sessionId, {
            type: 'tool/call',
            data: {
              turn,
              step,
              callId: tc.id,
              name: callName,
              arguments: tc.parsedArgs,
            },
          });

          const resObj = await toolRegistry.execute(tc.function.name, tc.parsedArgs, {
            signal: turnAbort.signal,
            onProgress: () => {
              sess.updatedAt = Date.now();
              touchAlive();
            },
          });

          if (Array.isArray(resObj.images) && resObj.images.length > 0) {
            collectedImages.push(...resObj.images);
          }

          emitSessionEvent(sess.sessionId, {
            type: 'tool/result',
            data: {
              turn,
              step,
              message: {
                source: { callId: tc.id },
                isError: resObj.isError === true,
                content: [{ type: 'text', text: resObj.text }],
              },
            },
          });

          const toolMsg = {
            role: 'tool',
            tool_call_id: tc.id,
            content: resObj.text,
          };
          sess.history.push(toolMsg);
          appendJsonl(sess.sessionId, { kind: 'msg', ts: Date.now(), msg: toolMsg });
        }

        if (turnAbort.signal.aborted) {
          reason = { kind: 'cancelled' };
          break;
        }

        if (collectedImages.length > 0) {
          const synthParts = [{ type: 'text', text: 'Attached image(s) from tool result:' }];
          for (const img of collectedImages) {
            if (img.label) synthParts.push({ type: 'text', text: img.label });
            synthParts.push({
              type: 'image_url',
              image_url: { url: `data:${img.mimeType || 'image/jpeg'};base64,${img.data}` },
            });
          }
          const syntheticUser = {
            role: 'user',
            content: synthParts,
          };
          sess.history.push(syntheticUser);
          appendJsonl(sess.sessionId, { kind: 'msg', ts: Date.now(), msg: syntheticUser });
        }
      }
      if (lastStepHadTools && !turnAbort.signal.aborted) {
        log(`⚠️ [direct-runtime] ${sess.sessionId} turn=${turn} 达到单回合工具步数上限（${maxStepsPerTurn}）`);
        if (!emergencyRolloverFired && sess.lastPromptTokens >= emergencyHardTokens && typeof onEmergencyRollover === 'function') {
          emergencyRolloverFired = true;
          try {
            onEmergencyRollover(sess.sessionId, {
              reason: 'emergency_hard_tokens',
              promptTokens: sess.lastPromptTokens,
              threshold: emergencyHardTokens,
            });
          } catch {}
        }
      }
    } catch (err) {
      if (stepTimedOutError) {
        const msg = String(stepTimedOutError.message || err?.message || err);
        log(`[direct-runtime] 会话 ${sess.sessionId} turn=${turn} 步骤超时: ${msg}`);
        reason = { kind: 'error', error: { message: msg } };
      } else if (turnAbort.signal.aborted) {
        reason = { kind: 'aborted' };
      } else {
        const msg = String(err?.message ?? err);
        log(`[direct-runtime] 会话 ${sess.sessionId} turn=${turn} 异常: ${msg}`);
        reason = { kind: 'error', error: { message: msg } };
      }
    } finally {
      const repaired = repairDanglingToolCalls(sess.history);
      if (repaired.repaired > 0) {
        for (const patch of repaired.entries) {
          appendJsonl(sess.sessionId, { kind: 'msg', ts: Date.now(), msg: patch });
        }
        log(`[direct-runtime] 会话 ${sess.sessionId} 回合结束自动闭合 ${repaired.repaired} 条悬空 tool_calls`);
      }
      sess.running = false;
      sess.activeAbort = null;
      sess.updatedAt = Date.now();
      if (sess.lastPromptTokens > 0) {
        appendJsonl(sess.sessionId, { kind: 'meta', lastPromptTokens: sess.lastPromptTokens, updatedAt: sess.updatedAt });
      }
      emitSessionEvent(sess.sessionId, { type: 'turn/end', data: { turn, reason } });
    }
  }

  async function drainSessionQueue(sess) {
    if (sess.draining) return;
    sess.draining = true;
    try {
      while (sess.queue.length > 0 && !sess.archived) {
        const next = sess.queue.shift();
        await runOneTurn(sess, next);
      }
    } finally {
      sess.draining = false;
    }
  }

  async function fetchModelCatalog(signal) {
    const now = Date.now();
    if (cachedCatalog && now - cachedCatalogAt < 60_000) return cachedCatalog;
    const models = [];
    const defaultEfforts = ['low', 'medium', 'high', 'max'];
    try {
      const res = await fetchImpl(`${baseUrl}/models`, {
        headers: buildAuthHeaders(),
        redirect: 'error',
        signal: signal || AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const j = await res.json();
        for (const item of j?.data ?? []) {
          const id = String(item?.id ?? '').trim();
          if (!id) continue;
          const ctxWin = Number(item?.context_window ?? item?.context_length ?? item?.max_context_tokens ?? 0);
          if (ctxWin > 0 && Number.isFinite(ctxWin)) {
            modelContextWindows.set(id, ctxWin);
          }
          const rawEfforts = Array.isArray(item?.reasoning_efforts)
            ? item.reasoning_efforts.map((e) => String(e).trim().toLowerCase()).filter(Boolean)
            : defaultEfforts;
          models.push({
            id,
            name: String(item?.name || id),
            ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
            reasoningEfforts: rawEfforts,
            reasoning: {
              defaultEffort: rawEfforts.includes('medium') ? 'medium' : (rawEfforts[0] || 'high'),
              efforts: rawEfforts.map((e) => ({ id: e, name: e, description: '' })),
            },
          });
        }
      }
    } catch {}
    const fallbackId = resolveModelId(defaultProvider, cfg?.dsh?.model || 'deepseek-chat');
    const resolvedModels = models.length > 0
      ? models
      : [{
        id: fallbackId || 'deepseek-chat',
        name: fallbackId || 'default',
        ...(configuredContextWindow > 0 ? { contextWindow: configuredContextWindow } : {}),
        reasoningEfforts: defaultEfforts,
        reasoning: {
          defaultEffort: 'medium',
          efforts: defaultEfforts.map((e) => ({ id: e, name: e, description: '' })),
        },
      }];
    const group = { id: defaultProvider, name: defaultProvider, models: resolvedModels };
    const value = {
      providers: [group],
      groups: [group],
    };
    cachedCatalog = { result: { ok: true, value } };
    cachedCatalogAt = now;
    return cachedCatalog;
  }

  const adapter = {
    engine: 'direct',
    isDirect: true,
    baseUrl,
    botId,

    settings: {
      async describe() {
        const presets = listLocalPresets(rootDir);
        const def = presets.find((p) => p.isDefault)?.id || presets[0]?.id || 'qq-chat-v2';
        return {
          result: {
            ok: true,
            value: {
              namespaces: [
                { ns: 'qq-mode', value: { mode: readLocalMode() } },
                { ns: 'agent-presets', value: { default: def } },
              ],
            },
          },
        };
      },
      async update({ ns, patch } = {}) {
        if (ns === 'qq-mode' && patch && typeof patch.mode === 'string') {
          writeLocalMode(patch.mode);
        }
        return { result: { ok: true, value: {} } };
      },
    },

    agentPresets: {
      async list() {
        return { result: { ok: true, value: { presets: listLocalPresets(rootDir) } } };
      },
    },

    workspace: {
      async create() {
        return { result: { ok: true, value: { created: false, workspace: { workspaceId: 'direct-ws' } } } };
      },
      async rename() {
        return { result: { ok: true, value: {} } };
      },
      async archiveSession({ sessionId } = {}) {
        const sess = getSession(sessionId);
        if (sess) {
          sess.archived = true;
          sess.queue.length = 0;
          try { sess.activeAbort?.abort?.(new Error('archived')); } catch {}
          appendJsonl(sessionId, { kind: 'meta', archived: true, updatedAt: Date.now() });
          sessions.delete(sessionId);
        } else if (sessionId && fs.existsSync(sessionFilePath(sessionId))) {
          appendJsonl(sessionId, { kind: 'meta', archived: true, updatedAt: Date.now() });
        }
        memosyncBridge?.clearSession?.(sessionId);
        pruneArchivedSessionFiles();
        return { result: { ok: true, value: {} } };
      },
    },

    sessions: {
      async create({ agentPreset } = {}) {
        const preset = String(agentPreset || cfg?.socialV2?.agentPreset || 'qq-chat-v2').trim();
        const provider = defaultProvider;
        const model = String(cfg?.dsh?.model || 'deepseek-chat');
        const systemPrompt = loadInterpolatedPresetPrefix({
          rootDir,
          presetName: preset,
          modelLabel: resolveModelId(provider, model),
        });
        const sessionId = `direct-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
        const sess = {
          sessionId,
          preset,
          systemPrompt,
          provider,
          model,
          reasoningEffort: String(cfg?.dsh?.reasoningEffort || 'medium'),
          history: [],
          turnCounter: 0,
          running: false,
          updatedAt: Date.now(),
          queue: [],
          activeAbort: null,
          draining: false,
          archived: false,
          lastPromptTokens: 0,
        };
        sessions.set(sessionId, sess);
        appendJsonl(sessionId, {
          kind: 'meta',
          ts: Date.now(),
          sessionId,
          preset,
          provider,
          model,
          reasoningEffort: sess.reasoningEffort,
          systemPrompt,
          updatedAt: sess.updatedAt,
        });
        pruneArchivedSessionFiles();
        return { result: { ok: true, value: { sessionId } } };
      },

      async list() {
        const byId = new Map();
        for (const sess of sessions.values()) {
          if (sess.archived) continue;
          byId.set(sess.sessionId, {
            sessionId: sess.sessionId,
            cwd: sessionsDir,
            running: sess.running,
            updatedAt: sess.updatedAt,
            preset: sess.preset,
            provider: sess.provider,
            model: sess.model,
            lastPromptTokens: sess.lastPromptTokens,
          });
        }
        try {
          if (fs.existsSync(sessionsDir)) {
            for (const name of fs.readdirSync(sessionsDir)) {
              if (!name.endsWith('.jsonl')) continue;
              const sid = name.slice(0, -6);
              if (byId.has(sid)) continue;
              const fp = path.join(sessionsDir, name);
              const meta = readSessionDiskMeta(fp);
              if (!meta || meta.archived) continue;
              byId.set(sid, {
                sessionId: sid,
                cwd: sessionsDir,
                running: false,
                updatedAt: Number(meta.updatedAt) || fs.statSync(fp).mtimeMs,
                preset: String(meta.preset || ''),
                provider: String(meta.provider || defaultProvider),
                model: String(meta.model || ''),
                lastPromptTokens: Number(meta.lastPromptTokens) || 0,
              });
            }
          }
        } catch {}
        return { result: { ok: true, value: { items: [...byId.values()] } } };
      },

      async selectModel({ sessionId, provider, model, reasoningEffort } = {}) {
        const sess = getSession(sessionId);
        if (!sess) {
          return { result: { ok: false, error: { code: 'NOT_FOUND', message: `session ${sessionId} not found` } } };
        }
        if (provider && String(provider) !== sess.provider) {
          sess.provider = String(provider);
          sess.skipReasoningEffort = false;
        }
        if (model && String(model) !== sess.model) {
          sess.model = String(model);
          sess.skipReasoningEffort = false;
        }
        if (reasoningEffort !== undefined) sess.reasoningEffort = String(reasoningEffort);
        sess.updatedAt = Date.now();
        appendJsonl(sessionId, {
          kind: 'meta',
          provider: sess.provider,
          model: sess.model,
          reasoningEffort: sess.reasoningEffort,
          updatedAt: sess.updatedAt,
        });
        return {
          result: {
            ok: true,
            value: {
              sessionId,
              provider: sess.provider,
              model: sess.model,
              selected: {
                provider: sess.provider,
                model: sess.model,
                reasoningEffort: sess.reasoningEffort,
              },
            },
          },
        };
      },

      async prompt({ sessionId, content } = {}) {
        const sess = getSession(sessionId);
        if (!sess) {
          return { result: { ok: false, error: { code: 'NOT_FOUND', message: `session ${sessionId} not found` } } };
        }
        sess.queue.push({ content, queuedAt: Date.now() });
        void drainSessionQueue(sess);
        return { result: { ok: true, value: { accepted: true } } };
      },

      async cancel({ sessionId } = {}) {
        const sess = getSession(sessionId);
        if (sess?.activeAbort) {
          try { sess.activeAbort.abort(new Error('cancelled')); } catch {}
        }
        return { result: { ok: true, value: {} } };
      },
    },

    async stopSessionWork(sessionId, { timeoutMs = 4000 } = {}) {
      const sess = getSession(sessionId);
      if (!sess) return { ok: true };
      sess.queue.length = 0;
      if (sess.activeAbort) {
        try { sess.activeAbort.abort(new Error('stopSessionWork')); } catch {}
      }
      const deadline = Date.now() + Math.min(timeoutMs, 5000);
      while (sess.running && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      return { ok: true };
    },

    async callUnary(method, payload, signal) {
      if (method === 'session.modelCatalog' || method === 'session.models') {
        return fetchModelCatalog(signal);
      }
      if (method === 'session.projections') {
        const sess = getSession(payload?.sessionId);
        return {
          result: {
            ok: true,
            value: {
              projections: sess
                ? { [sess.sessionId]: { values: { inbox: sess.queue.map((_, idx) => ({ id: String(idx) })) } } }
                : {},
            },
          },
        };
      }
      return { result: { ok: true, value: {} } };
    },

    async respond() {
      return { result: { ok: true, value: {} } };
    },

    events: {
      follow(sessionId) {
        if (sessionId) followedSessions.add(sessionId);
      },
      forget(sessionId) {
        if (sessionId) followedSessions.delete(sessionId);
      },
      async *mux(_params, signal, _opts, callbacks = {}) {
        const onAlive = callbacks?.onAlive;
        const inbox = [];
        let wake = null;
        const listener = {
          onAlive,
          push(item) {
            inbox.push(item);
            if (wake) {
              const fn = wake;
              wake = null;
              fn();
            }
          },
        };
        muxListeners.add(listener);

        const heartbeat = setInterval(() => {
          try { onAlive?.(); } catch {}
        }, 30_000);
        heartbeat.unref?.();

        const onAbort = () => {
          if (wake) {
            const fn = wake;
            wake = null;
            fn();
          }
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        try { onAlive?.(); } catch {}

        try {
          while (!signal?.aborted) {
            while (inbox.length > 0) {
              yield inbox.shift();
            }
            if (signal?.aborted) break;
            await new Promise((resolve) => { wake = resolve; });
          }
        } finally {
          clearInterval(heartbeat);
          signal?.removeEventListener?.('abort', onAbort);
          muxListeners.delete(listener);
        }
      },
    },

    async close() {
      for (const sess of sessions.values()) {
        sess.queue.length = 0;
        try { sess.activeAbort?.abort?.(new Error('runtime_close')); } catch {}
      }
      try { await toolRegistry?.close?.(); } catch {}
    },
  };

  return adapter;
}
