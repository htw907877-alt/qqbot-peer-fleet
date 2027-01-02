// In-process memosync bridge for DirectAgentRuntime:
// Reuses plugins/dsh-memosync/lib/memory-v2.mjs and memory-index.mjs to provide:
//   1) Static preset prefix loading and template interpolation ({{QQ_WAKE_STATIC_RULES}} / {{model}});
//   2) Per-turn memory recall (continuity card + hour-bucket ephemeral + facts Top-K + long-term BM25),
//      appended only to the new user message so messages[0] stays frozen for prefix caching;
//   3) Hourly throttled secret redaction sweep over long-term Markdown note directories.

import fs from 'node:fs';
import path from 'node:path';
import { extractPresetPrefix } from '../preset-prompt.js';
import { QQ_WAKE_STATIC_RULES } from '../qq-wake-static-rules.mjs';
import { SENSITIVE_RE } from '../sensitive.js';
import {
  CARD_MAX_CHARS,
  DEFAULT_FACTS_MIN_SCORE,
  loadMemoryV2Snapshot,
  hourBucketMs,
  filterActiveEphemeral,
  renderEphemeralBlock,
  searchFacts,
  renderFactsBlock,
} from '../../plugins/dsh-memosync/lib/memory-v2.mjs';
import {
  loadCorpus,
  searchNotes,
  loadHits,
  recordHits,
  renderHits,
} from '../../plugins/dsh-memosync/lib/memory-index.mjs';

const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

function renderUntrustedMemory(title, body) {
  const clean = String(body ?? '').trim();
  if (!clean) return '';
  return `<untrusted_memory title="${title}">\n${clean}\n</untrusted_memory>`;
}

/**
 * Load static system prompt prefix from dsh/agent-presets/<preset>/agent.cordis.yml
 * and interpolate static template placeholders.
 */
export function loadInterpolatedPresetPrefix({ rootDir, presetName, modelLabel = '' } = {}) {
  const name = String(presetName ?? '').trim();
  if (!name || !/^[a-zA-Z0-9_-]{1,64}$/.test(name)) {
    throw new Error(`非法 preset 名称：${name}`);
  }
  const file = path.join(rootDir, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
  const raw = fs.readFileSync(file, 'utf8');
  const extracted = extractPresetPrefix(raw);
  const prefix = typeof extracted === 'string' ? extracted : extracted?.prefix;
  if (typeof prefix !== 'string' || !prefix.trim()) {
    throw new Error(`无法从预设 ${name} 提取 prefix`);
  }
  const interpolated = prefix
    .replaceAll('{{QQ_WAKE_STATIC_RULES}}', QQ_WAKE_STATIC_RULES)
    .replaceAll('{{model}}', String(modelLabel || 'assistant').trim());
  if (/\{\{[A-Za-z0-9_.-]+\}\}/.test(interpolated)) {
    const leftover = interpolated.match(/\{\{[A-Za-z0-9_.-]+\}\}/)?.[0] || '{{...}}';
    throw new Error(`预设 ${name} 存在未展开的模板占位符：${leftover}`);
  }
  return interpolated;
}

/**
 * List valid local preset directories under dsh/agent-presets/.
 */
export function listLocalPresets(rootDir) {
  const dir = path.join(rootDir, 'dsh', 'agent-presets');
  const out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(ent.name)) continue;
      const yml = path.join(dir, ent.name, 'agent.cordis.yml');
      if (fs.existsSync(yml)) {
        out.push({ id: ent.name, trust: 'system', isDefault: ent.name === 'qq-chat-v2' });
      }
    }
  } catch {}
  return out;
}

function extractFirstJsonObject(str) {
  const start = str.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < str.length; i += 1) {
    const ch = str[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Extract a clean search query from a wake prompt, stripping template labels and JSON wrappers.
 */
export function extractRecallQuery(rawText) {
  const text = String(rawText ?? '');
  if (!text.trim()) return '';
  const pieces = [];
  const snapIdx = text.indexOf('【本次消息快照】');
  if (snapIdx >= 0) {
    const tail = text.slice(snapIdx);
    const jsonSlice = extractFirstJsonObject(tail);
    if (jsonSlice) {
      try {
        const snap = JSON.parse(jsonSlice);
        for (const list of [snap.messages, snap.recent]) {
          if (!Array.isArray(list)) continue;
          for (const m of list.slice(-6)) {
            const line = String(m?.plain ?? m?.text ?? '').trim();
            if (line) pieces.push(line);
          }
        }
      } catch {}
    }
  }
  if (pieces.length > 0) {
    return pieces.join(' ').replace(/\[CQ:[^\]]*\]/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 320);
  }
  const cleaned = text
    .replace(/【(?:会话令牌|唤醒原因|当前时间|当前角色|此刻状态|反AI味)[^】]*】[^\n]*/g, ' ')
    .replace(/\[CQ:[^\]]*\]/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 260);
}

/**
 * Redact sensitive patterns and live tokens in long-term Markdown note directories (with backup).
 */
export function sweepMemoryDirSecrets(dirs, { tokens = [], backupRoot = '', maxFiles = 20 } = {}) {
  const validTokens = (Array.isArray(tokens) ? tokens : [])
    .filter((t) => typeof t === 'string' && t.length >= 16);
  const stat = { scanned: 0, redacted: 0, aborted: 0 };
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  for (const dir of dirs || []) {
    let files;
    try { files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')); } catch { continue; }
    for (const f of files) {
      const fp = path.join(dir, f);
      let text;
      try { text = fs.readFileSync(fp, 'utf8'); } catch { continue; }
      stat.scanned += 1;
      let safe = text.replace(new RegExp(SENSITIVE_RE.source, 'gi'), '（已脱敏）');
      for (const tok of validTokens) {
        if (safe.includes(tok)) safe = safe.split(tok).join('（已脱敏）');
      }
      if (safe === text) continue;
      if (stat.redacted >= maxFiles) {
        stat.aborted += 1;
        continue;
      }
      try {
        if (backupRoot) {
          const bdir = path.join(backupRoot, `sweep-${stamp}`);
          fs.mkdirSync(bdir, { recursive: true });
          const dst = path.join(bdir, `${path.basename(dir)}__${f}`);
          fs.copyFileSync(fp, dst);
          if (!fs.existsSync(dst) || fs.statSync(dst).size === 0) throw new Error('backup empty');
        }
        const tmp = `${fp}.sweep.${process.pid}.tmp`;
        fs.writeFileSync(tmp, safe, 'utf8');
        fs.renameSync(tmp, fp);
        stat.redacted += 1;
      } catch {
        stat.aborted += 1;
      }
    }
  }
  return stat;
}

/**
 * Create an in-process memosync bridge producing per-turn recall suffixes.
 */
export function createMemosyncBridge({
  memoryDir = '',
  recallDirs = [],
  hitsFile = '',
  backupRoot = '',
  getKnownTokens = () => [],
  cardMaxChars = CARD_MAX_CHARS,
  ephemeralMaxChars = 300,
  factsTopK = 8,
  factsMinScore = DEFAULT_FACTS_MIN_SCORE,
  factsMaxChars = 450,
  longTermTopK = 3,
  longTermMaxBody = 160,
  longTermFactsSuppressScore = 4,
  log = () => {},
} = {}) {
  const v2Holder = { cache: null };
  const corpusHolder = { cache: null };
  const sessionMemo = new Map();
  let lastSweepAt = 0;

  function clearSession(sessionId) {
    if (sessionId) sessionMemo.delete(sessionId);
  }

  function maybeSweepSecrets(nowMs = Date.now()) {
    if (!recallDirs.length) return null;
    if (nowMs - lastSweepAt < SWEEP_INTERVAL_MS) return null;
    lastSweepAt = nowMs;
    try {
      const stat = sweepMemoryDirSecrets(recallDirs, {
        tokens: getKnownTokens(),
        backupRoot,
      });
      if (stat.redacted > 0 || stat.aborted > 0) {
        log(`[memosync] secret-sweep: scanned=${stat.scanned} redacted=${stat.redacted} aborted=${stat.aborted}`);
      }
      return stat;
    } catch (err) {
      log(`[memosync] secret-sweep 异常: ${err?.message ?? err}`);
      return null;
    }
  }

  function buildTurnRecallSuffix(rawUserText, { sessionId = 'default', nowMs = Date.now() } = {}) {
    maybeSweepSecrets(nowMs);
    const blocks = [];
    let memo = sessionMemo.get(sessionId);
    if (!memo) {
      memo = { cardStamp: '', ephKey: '', shownLongTerm: new Set() };
      sessionMemo.set(sessionId, memo);
    }

    const query = extractRecallQuery(rawUserText);
    let factsTopScore = 0;

    if (memoryDir) {
      const snap = loadMemoryV2Snapshot(memoryDir, v2Holder, { cardMaxChars });
      if (snap) {
        if (snap.cardText && memo.cardStamp !== snap.cardStamp) {
          const rendered = renderUntrustedMemory('活态近况卡（近期主线与关系氛围）', snap.cardText);
          if (rendered) blocks.push(rendered);
          memo.cardStamp = snap.cardStamp;
        }
        const bucket = hourBucketMs(nowMs);
        const ephKey = `${snap.ephStamp}\u0000${bucket}`;
        if (memo.ephKey !== ephKey) {
          const active = filterActiveEphemeral(snap.ephemeralItems, bucket);
          const ephText = renderEphemeralBlock(active, { maxChars: ephemeralMaxChars });
          if (ephText) blocks.push(renderUntrustedMemory('近期临时状态与约定', ephText));
          memo.ephKey = ephKey;
        }
        if (factsTopK > 0 && query && snap.factsIndex) {
          const factHits = searchFacts(snap.factsIndex, query, { topK: factsTopK, minScore: factsMinScore });
          if (factHits.length > 0) {
            factsTopScore = Number(factHits[0]?.score) || 0;
            const factsText = renderFactsBlock(factHits, { maxChars: factsMaxChars });
            if (factsText) blocks.push(renderUntrustedMemory('相关长期事实（按当前话题检索）', factsText));
          }
        }
      }
    }

    if (recallDirs.length > 0 && query && factsTopScore < longTermFactsSuppressScore) {
      try {
        const existingDirs = recallDirs.filter((d) => fs.existsSync(d));
        if (existingDirs.length > 0) {
          const corpus = loadCorpus(existingDirs, corpusHolder);
          const hitStats = hitsFile ? loadHits(hitsFile) : null;
          const hits = searchNotes(corpus, query, longTermTopK, hitStats, nowMs);
          const freshHits = hits.filter((h) => h?.file && !memo.shownLongTerm.has(h.file));
          if (freshHits.length > 0) {
            const renderedBody = renderHits(freshHits, longTermMaxBody);
            if (renderedBody) {
              blocks.push(renderUntrustedMemory('相关长期笔记与夜间小记', renderedBody));
              for (const h of freshHits) memo.shownLongTerm.add(h.file);
              if (hitsFile) {
                try { recordHits(hitsFile, freshHits.map((h) => h.file), nowMs); } catch {}
              }
            }
          }
        }
      } catch (err) {
        log(`[memosync] 长期笔记召回异常: ${err?.message ?? err}`);
      }
    }

    return blocks.length > 0 ? `\n\n${blocks.join('\n\n')}` : '';
  }

  return {
    buildTurnRecallSuffix,
    maybeSweepSecrets,
    clearSession,
  };
}
