// 双层主动记忆 v2 数据格式解析、渲染与 Top-8 事实检索引擎。
//
// 供 dsh-memosync 插件（实时注入）与 qq-bridge 后台提纯（Phase 1B）共用：
// - facts.md：长期稳定事实，每条带短 ID（如 f001）、来源 src 与置信度 conf；
// - ephemeral.json：带过期时间的近期状态（按小时桶过滤，确保 DSH 单回合字节级稳定）；
// - continuity-card.md：≤600 字活态近况卡。

import fs from 'node:fs';
import path from 'node:path';
import { tokenize } from './memory-index.mjs';

export const FACTS_MAX_ITEMS = 120;
export const EPHEMERAL_MAX_ITEMS = 15;
export const CARD_MAX_CHARS = 600;
export const DEFAULT_FACTS_MIN_SCORE = 1.6;

const STOP_UNI = new Set(
  '的了是我你他她它们在有和就不也都很吗吧呢啊呀哦嗯这那个一上下来去说要会能着过把被让给对向从到么嘛啦哇咯嘛呗啥哪谁怎么什么为什么可以因为所以如果但是而且或者还是已经正在刚刚一下一点一些非常特别比较挺真太好'.split('')
);

const STOP_BI = new Set([
  '什么', '哪个', '哪些', '时候', '有点', '怎么', '怎样', '如何',
  '可以', '不是', '没有', '一个', '一下', '这个', '那个', '这么', '那么',
  '这里', '那里', '多少', '是否', '今天', '明天', '昨天', '现在',
  '已经', '还是', '但是', '因为', '所以', '如果', '就是', '觉得',
  '知道', '应该', '需要', '可能', '刚才', '最近', '其实', '然后',
  '我们', '你们', '他们', '她们', '自己', '东西', '事情', '地方'
]);

const VALID_EPHEMERAL_KINDS = new Set(['project', 'state', 'plan', 'mood']);

const FACT_LINE_RE = /^\s*-\s*(?:\[([^\]]{1,24})\]\s*)?(.+?)(?:\s*<!--\s*(.*?)\s*-->)?\s*$/;

/**
 * 面向短句事实的增强切词：
 * 1) 保留 memory-index 的英文/数字整词与中文二元字组；
 * 2) 补齐短中英混排词（如 "b站"、"t4"、"v2"、"ai"、"qq"）；
 * 3) 输出去停用字后的内容单字，供弱权重的同义/口语改写兜底匹配。
 */
export function tokenizeFact(text) {
  const s = String(text || '').toLowerCase();
  const terms = tokenize(s).filter((t) => !STOP_BI.has(t));
  const seenMix = new Set(terms);
  // 短英文+中文或短字母数字组合（如 b站、v2、t4、c盘）
  for (const m of s.matchAll(/[a-z][0-9]|[0-9][a-z]|[a-z0-9][\u4e00-\u9fff]|[\u4e00-\u9fff][a-z0-9]/g)) {
    if (!seenMix.has(m[0])) {
      seenMix.add(m[0]);
      terms.push(m[0]);
    }
  }
  const unigrams = [];
  for (const ch of s) {
    if (/[\u4e00-\u9fff]/.test(ch) && !STOP_UNI.has(ch)) {
      unigrams.push(ch);
    }
  }
  return { terms, unigrams };
}

/** 规范化事实的检索别名数组（供 kw: 元数据存储与同义口语召回使用）。 */
export function normalizeFactKeywords(raw, { maxCount = 6, maxLen = 12 } = {}) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[,，/|]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    let s = String(item ?? '')
      .replace(/<!--|-->/g, '')
      .replace(/[\[\]<>,，/|\\\r\n\t]/g, '')
      .replace(/\s+/g, '')
      .trim();
    if (s.length < 2) continue;
    if (s.length > maxLen) s = s.slice(0, maxLen);
    const low = s.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(s);
    if (out.length >= maxCount) break;
  }
  return out;
}

/** 解析 facts.md 全文为结构化条目数组。 */
export function parseFactsMarkdown(raw) {
  const lines = stripYamlFrontmatter(raw).split(/\r?\n/);
  const out = [];
  let autoIdx = 1;
  for (const line of lines) {
    if (!/^\s*-\s+/.test(line)) continue;
    const m = FACT_LINE_RE.exec(line);
    if (!m) continue;
    const tag = String(m[1] || '其他').trim() || '其他';
    const text = String(m[2] || '').trim();
    const metaRaw = String(m[3] || '').trim();
    if (!text) continue;

    const idMatch = /\bid:([a-zA-Z0-9_-]{2,20})\b/.exec(metaRaw);
    const srcMatch = /\bsrc:([^\s]+)/.exec(metaRaw);
    const confMatch = /\bconf:(explicit|inferred)\b/.exec(metaRaw);
    const dateMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(metaRaw);
    const kwMatch = /\bkw:([^\s]+)/.exec(metaRaw);
    const keywords = normalizeFactKeywords(kwMatch ? kwMatch[1] : []);

    const id = idMatch ? idMatch[1] : `f${String(autoIdx).padStart(3, '0')}`;
    autoIdx += 1;
    out.push({
      id,
      tag,
      text,
      src: srcMatch ? srcMatch[1] : 'owner',
      date: dateMatch ? dateMatch[1] : '',
      conf: confMatch ? confMatch[1] : 'inferred',
      ...(keywords.length ? { keywords } : {}),
      rawLine: line.trim()
    });
  }
  return out;
}

/** 计算下一条可用的短事实 ID（如 f001、f002）。 */
export function nextFactId(facts = []) {
  let maxNum = 0;
  for (const f of facts) {
    const m = /^f(\d+)$/i.exec(String(f?.id || '').trim());
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return `f${String(maxNum + 1).padStart(3, '0')}`;
}

/** 将结构化事实数组序列化为规范的 facts.md 文本。 */
export function formatFactsMarkdown(facts = []) {
  const lines = ['# 长期事实', ''];
  const usedIds = new Set();
  const list = Array.isArray(facts) ? facts : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const text = String(item.text || '').replace(/\r?\n/g, ' ').replace(/<!--|-->/g, '').trim();
    if (!text) continue;
    const tag = String(item.tag || '其他').replace(/[\[\]\r\n]/g, '').trim() || '其他';
    let id = String(item.id || '').trim();
    if (!id || usedIds.has(id)) {
      let n = 1;
      while (usedIds.has(`f${String(n).padStart(3, '0')}`)) n += 1;
      id = `f${String(n).padStart(3, '0')}`;
    }
    usedIds.add(id);
    const src = String(item.src || 'owner').replace(/\s+/g, '') || 'owner';
    const conf = item.conf === 'explicit' ? 'explicit' : 'inferred';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(item.date || '')) ? String(item.date) : '';
    const keywords = normalizeFactKeywords(item.keywords);
    const meta = [`id:${id}`, `src:${src}`, ...(date ? [date] : []), `conf:${conf}`, ...(keywords.length ? [`kw:${keywords.join(',')}`] : [])].join(' ');
    lines.push(`- [${tag}] ${text} <!-- ${meta} -->`);
  }
  lines.push('');
  return lines.join('\n');
}

/** 为 facts 数组构建轻量倒排索引（120 条规模毫秒级完成）。 */
export function buildFactsIndex(facts = []) {
  const docs = [];
  const dfTerm = new Map();
  const dfUni = new Map();
  let totalTermLen = 0;
  let totalUniLen = 0;

  for (const f of facts) {
    if (!f || !f.text) continue;
    const tagLower = String(f.tag || '').toLowerCase();
    const textLower = String(f.text || '').toLowerCase();
    const kwList = normalizeFactKeywords(f.keywords);
    const kwLower = kwList.map((k) => k.toLowerCase());
    const { terms, unigrams } = tokenizeFact(`${f.tag || ''} ${f.text} ${kwList.join(' ')}`);
    const tfTerm = new Map();
    for (const t of terms) tfTerm.set(t, (tfTerm.get(t) || 0) + 1);
    for (const t of tfTerm.keys()) dfTerm.set(t, (dfTerm.get(t) || 0) + 1);

    const tfUni = new Map();
    for (const u of unigrams) tfUni.set(u, (tfUni.get(u) || 0) + 1);
    for (const u of tfUni.keys()) dfUni.set(u, (dfUni.get(u) || 0) + 1);

    totalTermLen += terms.length;
    totalUniLen += unigrams.length;
    docs.push({
      fact: f,
      tagLower,
      textLower,
      kwLower,
      termsLen: Math.max(1, terms.length),
      uniLen: Math.max(1, unigrams.length),
      tfTerm,
      tfUni
    });
  }

  const N = docs.length;
  return {
    N,
    docs,
    dfTerm,
    dfUni,
    avgTermLen: N > 0 ? Math.max(1, totalTermLen / N) : 1,
    avgUniLen: N > 0 ? Math.max(1, totalUniLen / N) : 1
  };
}

/**
 * 从 facts.md（上限 120 条）检索与当前对话最相关的 Top-K 事实。
 *
 * 打分策略（针对单句短事实专门标定）：
 * - 主信号：BM25（二元字组 + 英文/数字 + 短中英混排，k1=1.2, b=0.5）；
 * - 标签加权：query 直接命中 [偏好]/[雷区]/[习惯] 等标签时给予加分；
 * - 字面子串加成：query 中 2+ 字词元直接出现在事实正文时小幅加分；
 * - 弱单字兜底：去停用字后的内容单字 BM25 × 0.22，提升口语改写召回（不单独压过精确命中）；
 * - 置信度与来源系数：explicit × 1.15、owner × 1.05、group:* × 0.90。
 */
export function searchFacts(factsOrIndex, query, {
  topK = 8,
  minScore = DEFAULT_FACTS_MIN_SCORE
} = {}) {
  const index = Array.isArray(factsOrIndex) ? buildFactsIndex(factsOrIndex) : factsOrIndex;
  if (!index || !index.N) return [];
  const qRaw = String(query || '').trim().toLowerCase();
  if (!qRaw) return [];

  const { terms: qTermsRaw, unigrams: qUniRaw } = tokenizeFact(qRaw);
  const qTerms = [...new Set(qTermsRaw)];
  const qUnis = [...new Set(qUniRaw)];
  if (!qTerms.length && !qUnis.length) return [];

  const N = index.N;
  const k1 = 1.2;
  const b = 0.5;
  const scored = [];

  for (const d of index.docs) {
    let termScore = 0;
    let termHits = 0;
    let exactBonus = 0;

    for (const t of qTerms) {
      const f = d.tfTerm.get(t);
      if (f) {
        const df = index.dfTerm.get(t) || 0;
        if (df > 0) {
          // 加平滑地板，防止小库（如 3~5 条）下 idf 塌陷
          const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5)) + 0.35;
          const denom = f + k1 * (1 - b + b * (d.termsLen / index.avgTermLen));
          termScore += idf * ((f * (k1 + 1)) / denom);
          termHits += 1;
        }
      }
      if (t.length >= 2 && d.textLower.includes(t)) {
        exactBonus += 0.25;
      }
    }

    let uniScore = 0;
    let uniHits = 0;
    for (const u of qUnis) {
      const f = d.tfUni.get(u);
      if (!f) continue;
      const df = index.dfUni.get(u) || 0;
      if (df === 0) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      const denom = f + k1 * (1 - b + b * (d.uniLen / index.avgUniLen));
      uniScore += idf * ((f * (k1 + 1)) / denom);
      uniHits += 1;
    }

    const tagHit = d.tagLower && d.tagLower !== '其他' && d.tagLower.length >= 2 && qRaw.includes(d.tagLower);
    const tagBonus = tagHit ? 2.2 : 0;

    let kwHits = 0;
    if (Array.isArray(d.kwLower) && d.kwLower.length) {
      for (const kw of d.kwLower) {
        if (kw.length >= 2 && qRaw.includes(kw)) kwHits += 1;
      }
    }
    const kwBonus = Math.min(3.0, kwHits * 1.8);

    // 防止单字偶发碰撞制造假阳性：若既无二元/英文命中也无标签/别名命中，需至少命中 2 个高区分度内容单字。
    const effectiveUni = (termHits > 0 || tagHit || kwHits > 0 || uniHits >= 2) ? uniScore * 0.22 : 0;
    let total = termScore + Math.min(1.0, exactBonus) + tagBonus + kwBonus + effectiveUni;
    if (total <= 0) continue;

    const confMul = d.fact.conf === 'explicit' ? 1.15 : 1.0;
    const srcMul = String(d.fact.src || '').startsWith('group:') ? 0.90 : 1.05;
    total *= confMul * srcMul;

    if (total >= minScore) {
      scored.push({ ...d.fact, score: Number(total.toFixed(4)) });
    }
  }

  scored.sort((a, b) => (
    b.score - a.score
    || (b.conf === 'explicit' ? 1 : 0) - (a.conf === 'explicit' ? 1 : 0)
    || String(b.date || '').localeCompare(String(a.date || ''))
    || String(a.id || '').localeCompare(String(b.id || ''))
  ));
  return scored.slice(0, Math.max(1, Number(topK) || 8));
}

/** 渲染 Top-K 事实块（剥离注释元数据，严格遵守 maxChars 预算）。 */
export function renderFactsBlock(hits, { maxChars = 450 } = {}) {
  if (!Array.isArray(hits) || !hits.length) return '';
  const limit = Math.max(80, Number(maxChars) || 450);
  const lines = [];
  let len = 0;
  for (const h of hits) {
    const tag = String(h?.tag || '其他').trim();
    const text = String(h?.text || '').trim();
    if (!text) continue;
    const line = `- [${tag}] ${text}`;
    const nextLen = len + (lines.length ? 1 : 0) + line.length;
    if (nextLen > limit) {
      if (lines.length === 0) lines.push(line.slice(0, limit));
      break;
    }
    lines.push(line);
    len = nextLen;
  }
  return lines.join('\n');
}

/** 整点小时桶：同一小时内保持过滤结果字节级稳定，防止 DSH 快照抖动。 */
export function hourBucketMs(nowMs = Date.now()) {
  const n = Number(nowMs);
  if (!Number.isFinite(n)) return 0;
  return Math.floor(n / 3600_000) * 3600_000;
}

/** 解析 ephemeral.json，容错返回标准化数组。 */
export function parseEphemeralJson(raw) {
  let obj;
  try {
    obj = JSON.parse(String(raw || ''));
  } catch {
    return [];
  }
  const items = Array.isArray(obj) ? obj : (Array.isArray(obj?.items) ? obj.items : []);
  const out = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const text = String(it.text || '').replace(/\r?\n/g, ' ').trim();
    if (!text) continue;
    const id = String(it.id || `e${out.length + 1}`).trim();
    const kind = VALID_EPHEMERAL_KINDS.has(String(it.kind || '')) ? String(it.kind) : 'state';
    const createdAt = typeof it.createdAt === 'string' ? it.createdAt : '';
    const expiresAt = typeof it.expiresAt === 'string' ? it.expiresAt : '';
    const scope = typeof it.scope === 'string' && it.scope.trim() ? it.scope.trim() : '';
    const priority = typeof it.priority === 'string' && it.priority.trim() ? it.priority.trim() : '';
    out.push({
      id,
      kind,
      text,
      createdAt,
      expiresAt,
      ...(scope ? { scope } : {}),
      ...(priority ? { priority } : {})
    });
    if (out.length >= EPHEMERAL_MAX_ITEMS * 2) break;
  }
  return out;
}

/** 按小时桶过滤未过期 ephemeral 条目。 */
export function filterActiveEphemeral(items, nowMs = Date.now()) {
  if (!Array.isArray(items) || !items.length) return [];
  const bucket = hourBucketMs(nowMs);
  const active = [];
  for (const it of items) {
    if (!it || !it.text) continue;
    if (it.expiresAt) {
      const exp = Date.parse(it.expiresAt);
      if (Number.isFinite(exp) && exp <= bucket) continue;
    }
    active.push(it);
    if (active.length >= EPHEMERAL_MAX_ITEMS) break;
  }
  return active;
}

/** 渲染未过期 ephemeral 列表（超预算时优先保留最新条目，并按时间正序渲染）。 */
export function renderEphemeralBlock(items, { maxChars = 300 } = {}) {
  if (!Array.isArray(items) || !items.length) return '';
  const limit = Math.max(60, Number(maxChars) || 300);
  const kindLabel = { project: '主线', state: '状态', plan: '约定', mood: '情绪' };
  const formatted = [];
  for (const it of items) {
    const text = String(it?.text || '').trim();
    if (!text) continue;
    const label = kindLabel[it.kind] || it.kind || '状态';
    formatted.push(`- [${label}] ${text}`);
  }
  if (!formatted.length) return '';

  const selected = [];
  let len = 0;
  for (let i = formatted.length - 1; i >= 0; i -= 1) {
    const line = formatted[i];
    const nextLen = len + (selected.length ? 1 : 0) + line.length;
    if (nextLen > limit) {
      if (selected.length === 0) selected.push(line.slice(0, limit));
      break;
    }
    selected.push(line);
    len = nextLen;
  }
  return selected.reverse().join('\n');
}

function fileStamp(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return 'none';
    return `${st.size}:${st.mtimeMs}`;
  } catch {
    return 'none';
  }
}

function stripYamlFrontmatter(raw) {
  return String(raw || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
}

/** 按句/行边界智能截断文本，避免在半句话或半个词中间腰斩。 */
export function smartTruncateText(raw, maxChars = CARD_MAX_CHARS) {
  const limit = Math.max(1, Number(maxChars) || CARD_MAX_CHARS);
  const s = String(raw || '').trim();
  if (!s || s.length <= limit) return s;
  const slice = s.slice(0, limit);
  const minKeep = Math.floor(limit * 0.5);
  let cut = -1;
  for (let i = slice.length - 1; i >= minKeep; i -= 1) {
    const ch = slice[i];
    if (ch === '\n' || ch === '。' || ch === '！' || ch === '？' || ch === '；' || ch === '.' || ch === '!' || ch === '?' || ch === ';') {
      cut = ch === '\n' ? i : i + 1;
      break;
    }
  }
  const trimmed = (cut >= minKeep ? slice.slice(0, cut) : slice).trim();
  return trimmed || slice.trim();
}

/**
 * 读取 memory/ 三件套快照，带 mtime+size 缓存（文件未改时不重复读盘或重建索引）。
 */
export function loadMemoryV2Snapshot(memoryDir, holder = { cache: null }, { cardMaxChars = CARD_MAX_CHARS } = {}) {
  if (!memoryDir) return null;
  const cardPath = path.join(memoryDir, 'continuity-card.md');
  const ephPath = path.join(memoryDir, 'ephemeral.json');
  const factsPath = path.join(memoryDir, 'facts.md');

  const cardStamp = fileStamp(cardPath);
  const ephStamp = fileStamp(ephPath);
  const factsStamp = fileStamp(factsPath);
  const prev = holder.cache;

  let cardText = prev?.cardText ?? '';
  if (!prev || prev.cardStamp !== cardStamp) {
    if (cardStamp === 'none') {
      cardText = '';
    } else {
      try {
        cardText = smartTruncateText(stripYamlFrontmatter(fs.readFileSync(cardPath, 'utf8')), Math.max(100, Number(cardMaxChars) || CARD_MAX_CHARS));
      } catch {
        cardText = '';
      }
    }
  }

  let ephemeralItems = prev?.ephemeralItems ?? [];
  if (!prev || prev.ephStamp !== ephStamp) {
    if (ephStamp === 'none') {
      ephemeralItems = [];
    } else {
      try {
        ephemeralItems = parseEphemeralJson(fs.readFileSync(ephPath, 'utf8'));
      } catch {
        ephemeralItems = [];
      }
    }
  }

  let facts = prev?.facts ?? [];
  let factsIndex = prev?.factsIndex ?? null;
  if (!prev || prev.factsStamp !== factsStamp) {
    if (factsStamp === 'none') {
      facts = [];
      factsIndex = null;
    } else {
      try {
        facts = parseFactsMarkdown(fs.readFileSync(factsPath, 'utf8')).slice(0, FACTS_MAX_ITEMS);
        factsIndex = facts.length ? buildFactsIndex(facts) : null;
      } catch {
        facts = [];
        factsIndex = null;
      }
    }
  }

  holder.cache = {
    cardStamp,
    ephStamp,
    factsStamp,
    cardText,
    ephemeralItems,
    facts,
    factsIndex
  };
  return holder.cache;
}
