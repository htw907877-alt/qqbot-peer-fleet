/**
 * 文本化工具调用检测、消息捞回与非发送工具参数解析。
 *
 * 当模型把本该走 MCP 工具调用的内容直接写成 XML 正文输出时：
 * - 发送类调用（qq_send_message 等）尽量捞回纯净消息文本；
 * - 非发送状态类调用（qq_mark_read / qq_set_wake_config / qq_memory_append）解析出工具名与参数供桥接代执行。
 */

const TEXTIFIED_CALL_RE = /<mcp__[a-z0-9_-]+__qq_[a-z0-9_]+>|<mcp[a-z0-9_]*qq_[a-z0-9_]+>|<invoke\s+name\s*=\s*"[^"]*qq_[a-z0-9_]+"|<original_call>[\s\S]*?(?:qq_[a-z0-9_]+|<invoke\b)|<lang>\s*MCP\s+CONNECT\s+TIMEOUT\s*<\/lang>/i;

export const TEXTIFIED_REPLAY_PATHS = Object.freeze({
  qq_mark_read: '/api/socialV2/mark-read',
  qq_set_wake_config: '/api/socialV2/wake-config',
  qq_memory_append: '/api/socialV2/memory-append',
});

/** 判断文本是否疑似包含被降级输出为正文的 MCP 工具调用片段。 */
export function looksLikeTextifiedToolCall(text) {
  return TEXTIFIED_CALL_RE.test(String(text ?? ''));
}

/**
 * 从文本化调用里把模型真正想说的话捞回来。
 * 优先 `<messages>["…","…"]</messages>`，其次 `<parameter name="messages">…</parameter>`。
 * 解析不出来就返回空数组 —— 宁可不发，也不把半截 XML 丢进聊天。
 */
export function recoverTextifiedMessages(text) {
  const s = String(text ?? '');
  const out = [];
  const takeJson = (raw) => {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed) return false;
    let parsed;
    const before = out.length;
    try { parsed = JSON.parse(trimmed); } catch { return false; }
    if (Array.isArray(parsed)) {
      for (const v of parsed) if (typeof v === 'string' && v.trim()) out.push(v.trim());
    } else if (typeof parsed === 'string' && parsed.trim()) {
      out.push(parsed.trim());
    }
    return out.length > before;
  };
  let m;
  const takeLoose = (raw) => {
    const body = String(raw ?? '');
    const before = out.length;
    for (let piece of body.split(/[,，]|\n/)) {
      piece = piece.replace(/<[^>]*>/g, '').trim();
      piece = piece.replace(/^[\s"'[\]{}]+|[\s"'[\]{}]+$/g, '').trim();
      if (!piece) continue;
      if (/^(?:token|key|gapMode|messages|parameter)\b/i.test(piece)) continue;
      out.push(piece);
    }
    return out.length > before;
  };
  const openRe = /<parameter\s+name\s*=\s*"messages"[^>]*>|<messages>/gi;
  while ((m = openRe.exec(s))) {
    const start = m.index + m[0].length;
    const rest = s.slice(start);
    const endMatch = rest.search(/<parameter\s|<\/invoke>|<\/original_call>|<\/mcp__|<\/messages>|<\/parameter>/i);
    const body = endMatch === -1 ? rest : rest.slice(0, endMatch);
    if (!takeJson(body)) takeLoose(body);
  }
  return out;
}

/** 预判正文里被写成正文的发送调用能捞回多少条消息。 */
export function previewRecoverableCount(text) {
  const s = String(text ?? '');
  if (!s || !looksLikeTextifiedToolCall(s)) return 0;
  return recoverTextifiedMessages(s).length;
}

/** 解析文本化 MCP 调用的工具名与参数字典。 */
export function parseTextifiedInvocation(text) {
  const s = String(text == null ? '' : text);
  let tool = null;
  const m1 = s.match(/<mcp__[a-z0-9_-]+?__(qq_[a-z0-9_]+)>/i);
  if (m1) tool = m1[1];
  if (!tool) {
    const m2 = s.match(/<\s*invoke\s+name\s*=\s*"[^"]*?(qq_[a-z0-9_]+)"/i);
    if (m2) tool = m2[1];
  }
  if (!tool) return null;
  const params = {};
  let m;
  const longRe = /<parameter\s+name\s*=\s*"([a-zA-Z0-9_]+)"[^>]*>([\s\S]*?)<\/(?:parameter|messages)>/gi;
  while ((m = longRe.exec(s))) params[m[1]] = String(m[2]).trim();
  const inner = s
    .replace(/<\/?original_call>/gi, '')
    .replace(/<\/?call>/gi, '')
    .replace(/<\s*invoke\b[^>]*>/gi, '')
    .replace(/<\/\s*invoke>/gi, '')
    .replace(/<\/?mcp__[a-z0-9_-]+>/gi, '');
  const shortRe = /<([a-zA-Z0-9_]+)>([\s\S]*?)<\/\1>/g;
  while ((m = shortRe.exec(inner))) {
    const k = m[1];
    if (!k || /^(?:mcp__.*|invoke|original_call|parameter)$/i.test(k)) continue;
    if (k in params) continue;
    params[k] = String(m[2]).trim();
  }
  return { tool, params };
}

function tryParseStringOrArray(jsonText) {
  try {
    const parsed = JSON.parse(jsonText);
    // 仅当数组元素全为字符串时才视为多条消息数组，避免把普通文本 "[1, 2, 3]" 误拆成多条气泡。
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every((v) => typeof v === 'string')) {
      return parsed;
    }
    if (typeof parsed === 'string') return parsed;
  } catch {}
  return null;
}

/**
 * 规范化 qq_send_message / qq_send_burst 的 messages 入参：
 * 1. 完整 JSON 字符串数组/字符串（如 '["a","b"]'、'"hi"'）直接解析还原；
 * 2. 兼容部分模型（如 GLM 工具解析器）吞掉开头 `["` 或 `[`、仅保留尾部 `"]` 的半截数组串。
 */
export function normalizeToolMessages(messages) {
  if (typeof messages !== 'string') return messages;
  const trimmed = messages.trim();
  if (!trimmed) return messages;

  if (trimmed.startsWith('[') || trimmed.startsWith('"')) {
    const direct = tryParseStringOrArray(trimmed);
    if (direct !== null) return direct;
  }

  if (trimmed.startsWith('"') && trimmed.endsWith('"]')) {
    const wrapped = tryParseStringOrArray('[' + trimmed);
    if (Array.isArray(wrapped)) return wrapped;
  }

  if (!trimmed.startsWith('[') && trimmed.endsWith('"]')) {
    const wrapped = tryParseStringOrArray('["' + trimmed);
    if (Array.isArray(wrapped)) return wrapped;
    if (!trimmed.includes('[')) {
      return trimmed.slice(0, -2).replace(/^"/, '');
    }
  }

  // 仅当整串呈现成对 JSON 字符串切片（如 `a", "b"` 且无外层引号失配）时拆解，避免误拆普通含引号的句子。
  if (!trimmed.startsWith('[') && !trimmed.includes('\n') && /[^\\]",\s*"/.test(trimmed) && (trimmed.endsWith('"') || /^[^"]+",\s*"[^"]+$/.test(trimmed))) {
    const candidate = trimmed.endsWith('"') ? '["' + trimmed + ']' : '["' + trimmed + '"]';
    const wrapped = tryParseStringOrArray(candidate);
    if (Array.isArray(wrapped) && wrapped.length >= 2) return wrapped;
  }

  return messages;
}
