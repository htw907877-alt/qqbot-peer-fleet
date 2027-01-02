// 离线第一人称主观夜间小记（Batch 3）。
//
// 核心设计：
// - 每天北京时间 04:00~06:00（空闲窗口内）调用本地或远程 OpenAI 兼容廉价工具模型，
//   为每只 Bot 生成一篇 180~320 字的第一人称主观小记，写入 Basic Memory 的
//   qq-diary/ 或 gemini-diary/ 目录，走 memosync 按需召回（零常驻前缀膨胀）；
// - 独立于 src/active-memory.js，不碰既有三件套提纯链路；
// - 含 DLP 脱敏、SENSITIVE_RE / knownToken 硬拦截、{{}} 转义、回环 URL 强校验与原子落盘。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { SENSITIVE_RE } from '../sensitive.js';
import { beijingParts } from '../model-prices.js';
import { atomicWriteJsonFile, atomicWriteText } from './file-store.js';
import { hardenFile } from '../state-acl.mjs';
import { smartTruncateText } from '../../plugins/dsh-memosync/lib/memory-v2.mjs';
import { isPrivateIp, resolveSafeHost } from '../safe-fetch.js';

const safeHarden = (p) => { try { hardenFile(p); } catch {} };

export const DEFAULT_UTILITY_URL = 'http://127.0.0.1:11434/v1/chat/completions';
export const DEFAULT_DIARY_MODELS = [
  'deepseek-chat'
];

export const OFFLINE_DIARY_DEFAULTS = {
  enabled: false,
  apiUrl: '',
  apiKey: '',
  utilityUrl: DEFAULT_UTILITY_URL,
  allowRemote: false,
  models: DEFAULT_DIARY_MODELS,
  dailyHour: 4,
  windowHours: 2,
  minEvents: 6,
  minChars: 120,
  maxInputChars: 7000,
  maxBodyChars: 420,
  timeoutMs: 45000,
  checkIntervalMs: 15 * 60 * 1000,
  includePrivate: true
};

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function isAllowedUtilityUrl(rawUrl, allowRemote = false) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    if (isLoopbackHostname(h)) return true;
    if (!allowRemote) return false;
    if (u.protocol !== 'https:') return false;
    const bare = h.replace(/^\[|\]$/g, '');
    if (bare.endsWith('.localhost') || bare.endsWith('.local')) return false;
    if (net.isIP(bare) && isPrivateIp(bare)) return false;
    return true;
  } catch {
    return false;
  }
}

function escapeTemplateBraces(s) {
  let cur = String(s ?? '');
  while (/\{\{|\}\}/.test(cur)) {
    cur = cur.replace(/\{\{/g, '{ {').replace(/\}\}/g, '} }');
  }
  return cur;
}

function shortBotDisplayName(botName, botId) {
  const isBot2 = botId === 'bot2' || botId === 'gemini';
  const raw = String(botName || (isBot2 ? 'Bot-Beta' : 'Bot-Alpha')).trim();
  const base = raw.split(/[（(]/)[0].trim();
  const cleaned = (base || raw || 'bot').replace(/[<>:"/\\|?*\x00-\x1f]/g, '').trim();
  return cleaned || (isBot2 ? 'Bot-Beta' : 'Bot-Alpha');
}

/**
 * 返回目标小记日期：默认为昨天（北京时间 YYYY-MM-DD）。
 */
export function resolveTargetDiaryDate(nowMs = Date.now()) {
  return beijingParts(nowMs - 86_400_000).date;
}

/**
 * 从 memoryDir/raw-events.jsonl(.1) 读取指定北京时间日期的已清洗对话事件，
 * 按 seq 去重并升序排列。
 */
export function readDayEventsFromRawLog(memoryDir, targetDate, { includePrivate = true } = {}) {
  if (!memoryDir || !DATE_RE.test(String(targetDate || ''))) {
    return { events: [], totalChars: 0 };
  }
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
      if (!includePrivate && String(ev.key ?? '').startsWith('private:')) continue;
      const ts = Number(ev.ts) || 0;
      if (!ts) continue;
      if (beijingParts(ts).date !== targetDate) continue;
      const text = String(ev.text ?? '').trim();
      if (!text) continue;
      const dedupKey = Number.isFinite(Number(ev.seq)) && Number(ev.seq) > 0
        ? `seq:${Number(ev.seq)}`
        : `anon:${ts}:${anonIdx++}:${text.slice(0, 24)}`;
      if (!byKey.has(dedupKey)) byKey.set(dedupKey, ev);
    }
  }

  const events = [...byKey.values()].sort((a, b) => {
    const sa = Number(a.seq) || 0;
    const sb = Number(b.seq) || 0;
    if (sa && sb && sa !== sb) return sa - sb;
    return (Number(a.ts) || 0) - (Number(b.ts) || 0);
  });
  let totalChars = 0;
  for (const e of events) totalChars += String(e.text ?? '').length;
  return { events, totalChars };
}

/**
 * 构造夜间小记提示词（只保留最新 maxInputChars 字符，避免长天爆窗）。
 */
export function buildDiaryPromptMessages({
  botName = 'Bot-Alpha',
  selfPronoun = '我',
  ownerCallName = '主人',
  ownerQQ = '',
  selfQQ = '',
  peerQQ = '',
  peerName = '',
  targetDate = '',
  events = [],
  maxInputChars = OFFLINE_DIARY_DEFAULTS.maxInputChars
} = {}) {
  const lines = [];
  for (const e of events) {
    const isPeer = e.isPeerBot === true || (peerQQ && e.userId && String(e.userId) === String(peerQQ));
    const roleTag = e.isSelf
      ? `[我·${botName}]`
      : (e.isOwner
        ? `[${ownerCallName}·${e.sender || ownerCallName}]`
        : (isPeer
          ? `[同伴Bot·${peerName || e.sender || '同伴Bot'}]`
          : `[群友·${e.sender || '群友'}]`));
    const tStr = beijingParts(Number(e.ts) || Date.now());
    lines.push(`${tStr.clock} (${e.key || 'chat'}) ${roleTag}: ${String(e.text ?? '').replace(/\s+/g, ' ').trim()}`);
  }

  const kept = [];
  let used = 0;
  const cap = Math.max(500, Number(maxInputChars) || OFFLINE_DIARY_DEFAULTS.maxInputChars);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (kept.length > 0 && used + line.length + 1 > cap) break;
    kept.push(line);
    used += line.length + 1;
  }
  kept.reverse();

  const system = [
    `你是「${botName}」，请用「${selfPronoun || '我'}」的第一人称口吻，为 ${targetDate} 写一篇极短的夜间主观小记（180~320 字）。`,
    `身份映射：你自己=${botName}${selfQQ ? ` (QQ ${selfQQ})` : ''}；核心对象=${ownerCallName || '主人'}${ownerQQ ? ` (QQ ${ownerQQ})` : ''}${peerQQ ? `；同伴Bot=${peerName || '同伴Bot'} (QQ ${peerQQ})` : ''}。`,
    '硬规则：',
    '1. 只输出纯正文（自然段或 2~3 条简短随笔即可），不要输出 YAML frontmatter、不要写标题、不要用代码围栏 ```。',
    '2. 写出当天的真实氛围、对某次讨论或互怼的主观印象、对核心对象/同伴Bot 的小吐槽或念想，以及还没聊完的小悬念。',
    '3. 只写记录里真实发生过的事，严禁编造、严禁反转说话人与对象。',
    '4. 严禁写入任何 API Key、令牌、密码、本地路径、系统内部配置或他人隐私凭据。',
    `5. 称呼核心对象时沿用「${ownerCallName || '主人'}」，不要混入其他角色口癖。`
  ].join('\n');

  const user = [
    `【${targetDate} 对话节选（共截取 ${kept.length}/${events.length} 条）】`,
    kept.join('\n')
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/**
 * 清洗并校验夜间小记正文，包裹 Basic Memory YAML frontmatter。
 */
export function sanitizeDiaryMarkdown(rawText, {
  targetDate = '',
  botName = 'Bot-Alpha',
  redact,
  containsKnownToken,
  maxBodyChars = OFFLINE_DIARY_DEFAULTS.maxBodyChars
} = {}) {
  let s = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  // 去除可能误输出的 ``` 围栏或前置 YAML frontmatter
  if (s.startsWith('```')) {
    s = s.replace(/^```[a-zA-Z0-9_-]*\n?/, '').replace(/\n?```$/, '').trim();
  }
  s = s.replace(/^---\n[\s\S]*?\n---\n+/, '').trim();
  s = s.replace(/\n{3,}/g, '\n\n').trim();

  if (!s) return { ok: false, reason: 'empty', markdown: '', bodyChars: 0, truncated: false };
  if (s.length < 30) return { ok: false, reason: 'too_short', markdown: '', bodyChars: s.length, truncated: false };
  if (typeof containsKnownToken === 'function' && containsKnownToken(s)) {
    return { ok: false, reason: 'known_token', markdown: '', bodyChars: 0, truncated: false };
  }
  if (SENSITIVE_RE.test(s)) {
    return { ok: false, reason: 'sensitive_pattern', markdown: '', bodyChars: 0, truncated: false };
  }
  if (typeof redact === 'function') {
    try { s = String(redact(s) ?? '').trim(); } catch {}
  }
  s = escapeTemplateBraces(s).replace(/<!--|-->/g, '').trim();
  if (!s || s.length < 30) {
    return { ok: false, reason: 'empty_after_sanitize', markdown: '', bodyChars: s.length, truncated: false };
  }

  let truncated = false;
  const maxC = Math.max(80, Number(maxBodyChars) || OFFLINE_DIARY_DEFAULTS.maxBodyChars);
  if (s.length > maxC) {
    s = smartTruncateText(s, maxC);
    truncated = true;
  }

  const title = `${targetDate} ${botName}夜间小记`.trim();
  const markdown = [
    '---',
    `title: ${title}`,
    'type: diary',
    `date: ${targetDate}`,
    'tags:',
    '- 日记',
    '- 夜间小记',
    '---',
    '',
    `# ${title}`,
    '',
    s,
    ''
  ].join('\n');

  return { ok: true, markdown, bodyChars: s.length, truncated };
}

/**
 * 创建单 Bot 独立的离线夜间小记调度器。
 */
export function createOfflineDiary({
  memoryDir,
  diaryDir,
  botId = 'whale',
  botName = 'Bot-Alpha',
  selfPronoun = '',
  ownerCallName = '',
  ownerQQ = '',
  selfQQ = '',
  getSelfQQ,
  peerQQ = '',
  peerName = '',
  config = {},
  fetchImpl = globalThis.fetch,
  resolveHost = null,
  isAnyTurnActive = () => false,
  redact = (s) => s,
  containsKnownToken = () => false,
  onUsage = () => {},
  log = () => {},
  now = () => Date.now()
} = {}) {
  if (!memoryDir) throw new Error('createOfflineDiary: memoryDir is required');
  if (!diaryDir) throw new Error('createOfflineDiary: diaryDir is required');

  const safeBotName = shortBotDisplayName(botName, botId);
  const resolvedPronoun = String(selfPronoun || config?.selfPronoun || '我').trim() || '我';
  const resolvedOwnerCallName = String(ownerCallName || config?.ownerCallName || '主人').trim() || '主人';
  const opts = {
    ...OFFLINE_DIARY_DEFAULTS,
    ...(config || {}),
    models: Array.isArray(config?.models) && config.models.length ? config.models : DEFAULT_DIARY_MODELS
  };

  const stateFile = path.join(memoryDir, 'diary-state.json');
  let runningPromise = null;
  let timer = null;

  function loadState() {
    try {
      const obj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (obj && typeof obj === 'object') {
        return {
          version: 1,
          lastDiaryDate: String(obj.lastDiaryDate || ''),
          lastCheckedDate: String(obj.lastCheckedDate || ''),
          lastFile: String(obj.lastFile || ''),
          lastRunAt: Number(obj.lastRunAt) || 0,
          runs: Number(obj.runs) || 0,
          lastModel: String(obj.lastModel || ''),
          lastError: String(obj.lastError || '')
        };
      }
    } catch {}
    return {
      version: 1,
      lastDiaryDate: '',
      lastCheckedDate: '',
      lastFile: '',
      lastRunAt: 0,
      runs: 0,
      lastModel: '',
      lastError: ''
    };
  }

  function saveState(st) {
    try {
      fs.mkdirSync(memoryDir, { recursive: true });
      atomicWriteJsonFile(stateFile, st, 0o600);
      safeHarden(stateFile);
    } catch (err) {
      log(`[offline-diary] 保存状态失败: ${err?.message ?? err}`);
    }
  }

  function targetFileForDate(date) {
    return path.join(diaryDir, `${date} ${safeBotName}夜间小记.md`);
  }

  async function callUtilityModel(messages) {
    const url = String(opts.apiUrl || opts.utilityUrl || DEFAULT_UTILITY_URL).trim();
    const apiKey = String(opts.apiKey || process.env.UTILITY_LLM_API_KEY || '').trim();
    if (!isAllowedUtilityUrl(url, opts.allowRemote === true)) {
      throw new Error(`拒绝非回环 Utility LLM 地址: ${url}`);
    }
    const parsedUrl = new URL(url);
    if (opts.allowRemote === true && !isLoopbackHostname(parsedUrl.hostname)) {
      const resolver = resolveHost || (fetchImpl === globalThis.fetch ? resolveSafeHost : null);
      if (resolver) await resolver(parsedUrl.hostname);
    }
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    let lastErr = null;
    for (const model of opts.models) {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          redirect: 'error',
          body: JSON.stringify({
            model,
            messages,
            temperature: 0.6,
            max_tokens: 550
          }),
          signal: AbortSignal.timeout(Math.max(5000, Number(opts.timeoutMs) || OFFLINE_DIARY_DEFAULTS.timeoutMs))
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        const content = String(data?.choices?.[0]?.message?.content ?? '').trim();
        if (!content) throw new Error('empty_content');
        return { model, content, usage: data?.usage || null };
      } catch (err) {
        lastErr = err;
        log(`[offline-diary] 模型 ${model} 失败: ${err?.message ?? err}`);
      }
    }
    throw lastErr || new Error('all_models_failed');
  }

  async function generateNow({ force = false, dryRun = false, targetDate = '' } = {}) {
    if (runningPromise) return { ok: false, skipped: true, reason: 'already_running' };
    const task = (async () => {
      const nowMs = now();
      const date = String(targetDate || '').trim() || resolveTargetDiaryDate(nowMs);
      if (!DATE_RE.test(date)) {
        return { ok: false, reason: 'invalid_date', targetDate: date };
      }
      const targetUrl = String(opts.apiUrl || opts.utilityUrl || DEFAULT_UTILITY_URL).trim();
      if (!isAllowedUtilityUrl(targetUrl, opts.allowRemote === true)) {
        return { ok: false, reason: 'non_loopback_url', targetDate: date };
      }
      if (!force && isAnyTurnActive()) {
        return { ok: true, skipped: true, reason: 'turn_active', targetDate: date };
      }

      const st = loadState();
      const targetFile = targetFileForDate(date);
      if (!force && (st.lastDiaryDate === date || fs.existsSync(targetFile))) {
        return { ok: true, skipped: true, reason: 'already_exists', targetDate: date, file: targetFile };
      }

      const { events, totalChars } = readDayEventsFromRawLog(memoryDir, date, {
        includePrivate: opts.includePrivate !== false
      });
      const meetsMin = events.length >= opts.minEvents && totalChars >= opts.minChars;
      if (!force && !meetsMin) {
        if (!dryRun) {
          st.lastCheckedDate = date;
          st.lastRunAt = nowMs;
          saveState(st);
        }
        return {
          ok: true,
          skipped: true,
          reason: 'insufficient_events',
          targetDate: date,
          file: targetFile,
          eventCount: events.length,
          totalChars
        };
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          targetDate: date,
          file: targetFile,
          eventCount: events.length,
          totalChars,
          wouldWrite: meetsMin || (force && events.length > 0)
        };
      }

      if (events.length === 0) {
        return { ok: true, skipped: true, reason: 'no_events', targetDate: date, file: targetFile, eventCount: 0, totalChars: 0 };
      }

      const resolvedSelfQQ = (() => {
        try { return String((typeof getSelfQQ === 'function' ? getSelfQQ() : selfQQ) || '').trim(); } catch { return String(selfQQ || '').trim(); }
      })();
      const messages = buildDiaryPromptMessages({
        botName: safeBotName,
        selfPronoun: resolvedPronoun,
        ownerCallName: resolvedOwnerCallName,
        ownerQQ,
        selfQQ: resolvedSelfQQ,
        peerQQ,
        peerName,
        targetDate: date,
        events,
        maxInputChars: opts.maxInputChars
      });

      let llmRes;
      try {
        llmRes = await callUtilityModel(messages);
      } catch (err) {
        const msg = String(err?.message ?? err);
        st.lastError = msg;
        st.lastRunAt = nowMs;
        saveState(st);
        return { ok: false, reason: 'utility_llm_failed', error: msg, targetDate: date };
      }

      if (llmRes.usage && typeof llmRes.usage === 'object' && typeof onUsage === 'function') {
        const rawU = llmRes.usage;
        const promptTok = Number(rawU.prompt_tokens ?? rawU.input_tokens ?? rawU.inputTokens ?? 0) || 0;
        const cacheHit = Number(rawU.prompt_tokens_details?.cached_tokens ?? rawU.cache_read_input_tokens ?? rawU.cacheReadTokens ?? 0) || 0;
        const outTok = Number(rawU.completion_tokens ?? rawU.output_tokens ?? rawU.outputTokens ?? 0) || 0;
        try {
          onUsage({
            key: 'internal:夜间小记',
            trigger: 'utility_diary',
            model: llmRes.model,
            provider: 'utility-llm',
            usage: {
              inputTokens: Math.max(0, promptTok - cacheHit),
              cacheReadTokens: cacheHit,
              cacheWriteTokens: 0,
              outputTokens: outTok
            },
            bot: botId,
            at: now()
          });
        } catch {}
      }

      const sanitized = sanitizeDiaryMarkdown(llmRes.content, {
        targetDate: date,
        botName: safeBotName,
        redact,
        containsKnownToken,
        maxBodyChars: opts.maxBodyChars
      });
      if (!sanitized.ok) {
        st.lastError = `sanitize:${sanitized.reason}`;
        st.lastRunAt = nowMs;
        saveState(st);
        return { ok: false, reason: sanitized.reason, targetDate: date };
      }

      fs.mkdirSync(diaryDir, { recursive: true });
      atomicWriteText(targetFile, sanitized.markdown, 0o600);
      safeHarden(targetFile);

      st.lastDiaryDate = date;
      st.lastCheckedDate = date;
      st.lastFile = targetFile;
      st.lastRunAt = now();
      st.runs = (Number(st.runs) || 0) + 1;
      st.lastModel = llmRes.model;
      st.lastError = '';
      saveState(st);

      log(`[offline-diary] 已写入 ${date} 夜间小记 (${sanitized.bodyChars}字, model=${llmRes.model}): ${path.basename(targetFile)}`);
      return {
        ok: true,
        wrote: true,
        targetDate: date,
        file: targetFile,
        model: llmRes.model,
        bodyChars: sanitized.bodyChars,
        truncated: sanitized.truncated,
        eventCount: events.length
      };
    })();

    runningPromise = task;
    try {
      return await task;
    } finally {
      if (runningPromise === task) runningPromise = null;
    }
  }

  async function tickScheduled() {
    if (!opts.enabled) return { ok: true, skipped: true, reason: 'disabled' };
    const nowMs = now();
    const parts = beijingParts(nowMs);
    const rawHour = Number(opts.dailyHour);
    const startH = Number.isFinite(rawHour) ? Math.max(0, Math.min(23, Math.floor(rawHour))) : OFFLINE_DIARY_DEFAULTS.dailyHour;
    const rawWin = Number(opts.windowHours);
    const winH = Number.isFinite(rawWin) && rawWin >= 1 ? Math.min(12, Math.floor(rawWin)) : OFFLINE_DIARY_DEFAULTS.windowHours;
    if (((parts.hour - startH + 24) % 24) >= winH) {
      return { ok: true, skipped: true, reason: 'outside_window' };
    }
    const targetDate = resolveTargetDiaryDate(nowMs);
    const st = loadState();
    if (st.lastDiaryDate === targetDate || st.lastCheckedDate === targetDate) {
      return { ok: true, skipped: true, reason: 'already_checked_today', targetDate };
    }
    return generateNow({ force: false, dryRun: false, targetDate });
  }

  function startScheduler() {
    if (timer) return;
    const interval = Math.max(60_000, Number(opts.checkIntervalMs) || OFFLINE_DIARY_DEFAULTS.checkIntervalMs);
    timer = setInterval(() => {
      if (!opts.enabled) return;
      void tickScheduled().catch((err) => {
        log(`[offline-diary] 定时检查异常: ${err?.message ?? err}`);
      });
    }, interval);
    if (timer.unref) timer.unref();
  }

  function stopScheduler() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getStatus() {
    const st = loadState();
    return {
      enabled: Boolean(opts.enabled),
      running: Boolean(runningPromise),
      botId,
      botName: safeBotName,
      diaryDir,
      dailyHour: opts.dailyHour,
      windowHours: opts.windowHours,
      includePrivate: opts.includePrivate !== false,
      minEvents: opts.minEvents,
      minChars: opts.minChars,
      state: st
    };
  }

  return {
    generateNow,
    tickScheduled,
    startScheduler,
    stopScheduler,
    getStatus
  };
}
