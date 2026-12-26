// 结构化对话事件流写入器（memory/raw-events.jsonl）。
//
// 为什么不直接让后台提纯读 qq-inbox/*.md：
// - qq-inbox 只保存昵称，群友可以改昵称冒充主人；
// - raw-events.jsonl 在 qq-bridge 收发消息时同步落盘，携带 OneBot 真实 userId、
//   isOwner 硬判定（严格按 String(userId) === String(ownerQQ)）与 isSelf 标记，
//   从源头阻断群聊身份伪造导致的记忆污染。
//
// 特性：
// - 双 Bot 物理隔离（Bot 1 -> bm-data-qq/memory/raw-events.jsonl，Bot 2 -> bm-data-gemini/memory/raw-events.jsonl）；
// - 落盘前执行令牌脱敏与敏感模式过滤；
// - 超过 5 MB 自动轮转（raw-events.jsonl.1）；
// - 全部失败 fail-open，永不影响 QQ 主对话链路。

import fs from 'node:fs';
import path from 'node:path';
import { SENSITIVE_RE } from './sensitive.js';
import { beijingParts } from './model-prices.js';
import { hardenFile } from './state-acl.mjs';

const safeHarden = (p) => { try { hardenFile(p); } catch {} };

export const RAW_EVENTS_MAX_BYTES = 5 * 1024 * 1024;
export const RAW_EVENT_TEXT_MAX_CHARS = 400;

export const HISTORY_SEARCH_DEFAULT_LIMIT = 8;
export const HISTORY_SEARCH_MAX_LIMIT = 15;
export const HISTORY_SEARCH_DEFAULT_DAYS = 7;
export const HISTORY_SEARCH_MAX_DAYS = 30;
export const HISTORY_SEARCH_ITEM_MAX_CHARS = 160;
export const HISTORY_SEARCH_TOTAL_MAX_CHARS = 2400;

const VALID_HISTORY_KEY_RE = /^(group|private):\d+$/;

function sanitizeHistorySnippet(text, { redact, containsKnownToken, maxChars = HISTORY_SEARCH_ITEM_MAX_CHARS } = {}) {
  let s = String(text ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (typeof redact === 'function') {
    try { s = String(redact(s) ?? ''); } catch {}
  }
  if ((typeof containsKnownToken === 'function' && containsKnownToken(s)) || SENSITIVE_RE.test(s)) {
    return '（含敏感信息，已脱敏）';
  }
  if (s.length > maxChars) {
    s = s.slice(0, maxChars) + '…';
  }
  return s;
}

/**
 * 从 memoryDir/raw-events.jsonl(.1) 按单一明确 key 检索历史原话（只读）。
 * 强制单通道精确匹配、返回条数与整包字符数三重硬上限，以及敏感信息复检脱敏。
 */
export function searchRawHistory({
  memoryDir,
  key,
  query = '',
  days = HISTORY_SEARCH_DEFAULT_DAYS,
  limit = HISTORY_SEARCH_DEFAULT_LIMIT,
  sender = '',
  redact,
  containsKnownToken,
  now = Date.now()
} = {}) {
  const keyStr = String(key ?? '').trim();
  if (!VALID_HISTORY_KEY_RE.test(keyStr)) {
    return { ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' };
  }
  const qStr = String(query ?? '').trim().slice(0, 80);
  const senderStr = String(sender ?? '').trim().slice(0, 32);
  if (!qStr && !senderStr) {
    return { ok: false, error: 'query 与 sender 不能同时为空' };
  }
  if (!memoryDir) {
    return { ok: false, error: 'memoryDir 未配置' };
  }

  const clampedLimit = Math.min(HISTORY_SEARCH_MAX_LIMIT, Math.max(1, Math.floor(Number(limit) || HISTORY_SEARCH_DEFAULT_LIMIT)));
  const clampedDays = Math.min(HISTORY_SEARCH_MAX_DAYS, Math.max(1, Math.floor(Number(days) || HISTORY_SEARCH_DEFAULT_DAYS)));
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const cutoffMs = nowMs - clampedDays * 86_400_000;
  const terms = qStr ? qStr.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const senderNeedle = senderStr.toLowerCase();

  const files = [
    path.join(memoryDir, 'raw-events.jsonl.1'),
    path.join(memoryDir, 'raw-events.jsonl')
  ];
  const byKey = new Map();
  let anonIdx = 0;

  for (const fp of files) {
    if (!fs.existsSync(fp)) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(fp, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;
      // 代码层硬通道隔离：仅保留与目标 key 完全一致的记录
      if (String(ev.key ?? '') !== keyStr) continue;
      const ts = Number(ev.ts) || 0;
      if (!ts || ts < cutoffMs) continue;
      const rawText = String(ev.text ?? '');
      if (!rawText.trim()) continue;
      const dedupKey = Number.isFinite(Number(ev.seq)) && Number(ev.seq) > 0
        ? `seq:${Number(ev.seq)}`
        : `anon:${ts}:${anonIdx++}:${rawText.slice(0, 24)}`;
      if (!byKey.has(dedupKey)) byKey.set(dedupKey, ev);
    }
  }

  const matched = [];
  for (const ev of byKey.values()) {
    const senderText = String(ev.sender ?? '');
    if (senderNeedle && !senderText.toLowerCase().includes(senderNeedle)) continue;
    if (terms.length > 0) {
      const haystack = `${ev.text ?? ''} ${senderText}`.toLowerCase();
      let allHit = true;
      for (const term of terms) {
        if (!haystack.includes(term)) {
          allHit = false;
          break;
        }
      }
      if (!allHit) continue;
    }
    matched.push(ev);
  }

  // 先按时间倒序优先保留最新命中
  matched.sort((a, b) => {
    const td = (Number(b.ts) || 0) - (Number(a.ts) || 0);
    if (td !== 0) return td;
    return (Number(b.seq) || 0) - (Number(a.seq) || 0);
  });

  const totalMatched = matched.length;
  const itemsNewestFirst = [];
  let truncated = false;

  for (const ev of matched) {
    if (itemsNewestFirst.length >= clampedLimit) {
      truncated = true;
      break;
    }
    const cleanText = sanitizeHistorySnippet(ev.text, {
      redact,
      containsKnownToken,
      maxChars: HISTORY_SEARCH_ITEM_MAX_CHARS
    });
    if (!cleanText) continue;
    const p = beijingParts(Number(ev.ts) || nowMs);
    const entry = {
      seq: Number(ev.seq) || 0,
      time: `${p.date.slice(5)} ${p.clock}`,
      sender: String(ev.sender || (ev.isSelf ? '我' : '未知')).slice(0, 24),
      ...(ev.isSelf ? { isSelf: true } : {}),
      text: cleanText
    };
    const candidatePayload = {
      ok: true,
      key: keyStr,
      query: qStr,
      days: clampedDays,
      limit: clampedLimit,
      totalMatched,
      returned: itemsNewestFirst.length + 1,
      truncated: true,
      items: [...itemsNewestFirst, entry]
    };
    if (JSON.stringify(candidatePayload).length > HISTORY_SEARCH_TOTAL_MAX_CHARS) {
      truncated = true;
      break;
    }
    itemsNewestFirst.push(entry);
  }

  // 返回时按时间正序排列，便于模型顺畅阅读对话脉络
  itemsNewestFirst.reverse();
  return {
    ok: true,
    key: keyStr,
    query: qStr,
    days: clampedDays,
    limit: clampedLimit,
    totalMatched,
    returned: itemsNewestFirst.length,
    truncated: truncated || totalMatched > itemsNewestFirst.length,
    items: itemsNewestFirst
  };
}

/**
 * 解析当前 Bot 实例对应的双层记忆目录（绝对路径）。
 * 优先取 cfg.memoryV2.dir；否则按仓库与 Bot 身份隔离：
 * - peer-fleet（及非 qq-bridge 克隆）: bm-data-peer-bot1/memory 或 bm-data-peer-bot2/memory
 * - 遗留 qq-bridge: bm-data-qq/memory 或 bm-data-gemini/memory
 */
export function resolveMemoryV2Dir({ rootDir, configFile = '', cfg = {}, botId = '' } = {}) {
  const explicit = String(cfg?.memoryV2?.dir ?? '').trim();
  if (explicit) {
    return path.isAbsolute(explicit) ? explicit : path.resolve(rootDir || process.cwd(), explicit);
  }
  const resolvedRoot = path.resolve(rootDir || process.cwd());
  const wsDir = path.resolve(resolvedRoot, '..');
  const isLegacyQqBridge = path.basename(resolvedRoot).toLowerCase() === 'qq-bridge';
  const idLower = String(botId).toLowerCase();
  const isBot2 = idLower === 'bot2'
    || idLower === 'gemini'
    || /bots[/\\](?:bot2|gemini)/i.test(String(configFile || ''))
    || String(cfg?.agentPreset ?? '').includes('gemini');
  const bmRoot = isLegacyQqBridge
    ? (isBot2 ? 'bm-data-gemini' : 'bm-data-qq')
    : (isBot2 ? 'bm-data-peer-bot2' : 'bm-data-peer-bot1');
  return path.join(wsDir, '.dsh', bmRoot, 'memory');
}

function redactText(text, redactFn) {
  let s = String(text ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (typeof redactFn === 'function') {
    try { s = String(redactFn(s) ?? ''); } catch {}
  }
  if (SENSITIVE_RE.test(s)) {
    // 命中凭据/密钥类模式时整段打码，避免半截密钥落盘
    return '（含敏感信息，已脱敏）';
  }
  if (s.length > RAW_EVENT_TEXT_MAX_CHARS) {
    s = s.slice(0, RAW_EVENT_TEXT_MAX_CHARS) + '…';
  }
  return s;
}

function rotateIfNeeded(filePath, maxBytes) {
  try {
    const st = fs.statSync(filePath);
    if (st.size >= maxBytes) {
      const bak = `${filePath}.1`;
      try { fs.unlinkSync(bak); } catch {}
      fs.renameSync(filePath, bak);
      safeHarden(bak);
      return true;
    }
  } catch {}
  return false;
}

/**
 * 创建带自增序列号与轮转保护的结构化事件流写入器。
 */
export function createMemoryRawLogger({
  memoryDir,
  redact = (s) => s,
  containsKnownToken = () => false,
  log = () => {},
  maxBytes = RAW_EVENTS_MAX_BYTES,
  now = () => Date.now()
} = {}) {
  if (!memoryDir) throw new Error('createMemoryRawLogger: memoryDir is required');
  const filePath = path.join(memoryDir, 'raw-events.jsonl');
  let seq = 0;

  // 启动时尽量续接文件尾部的 seq，避免跨重启或刚轮转后序号回退
  const readTailMaxSeq = (targetPath) => {
    try {
      if (!fs.existsSync(targetPath)) return 0;
      const st = fs.statSync(targetPath);
      const readLen = Math.min(st.size, 8192);
      if (readLen <= 0) return 0;
      const fd = fs.openSync(targetPath, 'r');
      try {
        const buf = Buffer.alloc(readLen);
        fs.readSync(fd, buf, 0, readLen, st.size - readLen);
        const lines = buf.toString('utf8').split('\n').filter((l) => l.trim());
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          try {
            const obj = JSON.parse(lines[i]);
            if (Number.isFinite(Number(obj?.seq)) && Number(obj.seq) > 0) {
              return Number(obj.seq);
            }
          } catch {}
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {}
    return 0;
  };
  seq = Math.max(readTailMaxSeq(filePath), readTailMaxSeq(`${filePath}.1`));
  let hardenedCurrent = false;

  function append({
    key,
    kind,
    userId = null,
    isOwner = false,
    isSelf = false,
    isPeerBot = false,
    sender = '',
    text = '',
    ts
  } = {}) {
    const cleanText = redactText(text, redact);
    if (!cleanText) return null;
    const keyStr = String(key ?? '').trim();
    const resolvedKind = kind
      ? String(kind)
      : (keyStr.startsWith('group:') ? 'group' : (keyStr.startsWith('private:') ? 'private' : 'other'));
    // 硬隔离不变量：Bot 自身与对端协作 Bot 发言绝不标 isOwner=true，防止后台提纯把 Bot 对话误当主人事实。
    const safeIsSelf = Boolean(isSelf);
    const safeIsPeerBot = safeIsSelf ? false : Boolean(isPeerBot);
    const safeIsOwner = (safeIsSelf || safeIsPeerBot) ? false : Boolean(isOwner);
    seq += 1;
    const rec = {
      seq,
      ts: Number.isFinite(Number(ts)) ? Number(ts) : now(),
      key: keyStr,
      kind: resolvedKind,
      userId: userId != null && String(userId).trim() ? String(userId).trim() : null,
      isOwner: safeIsOwner,
      isSelf: safeIsSelf,
      ...(safeIsPeerBot ? { isPeerBot: true } : {}),
      sender: String(sender ?? '').trim().slice(0, 48),
      text: cleanText
    };
    try {
      fs.mkdirSync(memoryDir, { recursive: true });
      const rotated = rotateIfNeeded(filePath, maxBytes);
      if (rotated) hardenedCurrent = false;
      const existed = fs.existsSync(filePath);
      fs.appendFileSync(filePath, `${JSON.stringify(rec)}\n`, { encoding: 'utf8', mode: 0o600 });
      if (!hardenedCurrent || !existed) {
        safeHarden(filePath);
        hardenedCurrent = true;
      }
      return rec;
    } catch (err) {
      log(`[memory-raw] 写入 raw-events.jsonl 失败：${err?.message ?? err}`);
      return null;
    }
  }

  return {
    append,
    searchHistory: (opts = {}) => searchRawHistory({
      ...opts,
      memoryDir,
      redact,
      containsKnownToken,
      now: opts.now ?? now()
    }),
    filePath,
    memoryDir,
    currentSeq: () => seq
  };
}
