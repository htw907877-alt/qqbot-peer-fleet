// 双层主动记忆 v2 后台增量提纯引擎（Phase 1B）。
//
// 核心架构：
// - 增量水位线读取 memory/raw-events.jsonl（携带真实 OneBot userId 与 isOwner 硬标记）；
// - 直连本地或远程 OpenAI 兼容端点（默认回环 http://127.0.0.1:11434/v1/chat/completions），零 DSH 会话开销、零 MCP Schema 税；
// - 6 道确定性代码落盘硬闸门：
//   1) 先备份 archive/（保留最近 14 份），备份失败绝不改盘；
//   2) 严格 JSON 补丁校验，结构异常整批丢弃；
//   3) 群聊 isOwner 硬隔离：增量窗口无主人消息时拒绝任何 src:owner 写入/删除或 explicit 事实；
//   4) 置信度覆写铁律：explicit > inferred，inferred 永不可覆盖或删除 explicit（支持按 f001 短 ID 精准更新/删除）；
//   5) 幻觉熔断器：单次 upsert_facts > 10 条整批拒收；facts <= 120 条；ephemeral <= 15 条；近况卡 <= 600 字；
//   6) DLP 脱敏 + 敏感模式/已知令牌拦截 + {{ 转义 + atomicWriteText(0o600) + 活跃回合顺延。

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { SENSITIVE_RE } from './sensitive.js';
import { beijingParts } from './model-prices.js';
import { atomicWriteJsonFile, atomicWriteText } from './core/file-store.js';
import { hardenFile } from './state-acl.mjs';
import { isPrivateIp, resolveSafeHost } from './safe-fetch.js';

const safeHarden = (p) => { try { hardenFile(p); } catch {} };
import {
  FACTS_MAX_ITEMS,
  EPHEMERAL_MAX_ITEMS,
  CARD_MAX_CHARS,
  parseFactsMarkdown,
  formatFactsMarkdown,
  nextFactId,
  normalizeFactKeywords,
  parseEphemeralJson,
  filterActiveEphemeral,
  smartTruncateText
} from '../plugins/dsh-memosync/lib/memory-v2.mjs';

export const DEFAULT_UTILITY_URL = 'http://127.0.0.1:11434/v1/chat/completions';
export const DEFAULT_UTILITY_MODELS = [
  'deepseek-chat'
];

export const ACTIVE_MEMORY_DEFAULTS = {
  enabled: false,
  apiUrl: '',
  apiKey: '',
  utilityUrl: DEFAULT_UTILITY_URL,
  allowRemote: false,
  models: DEFAULT_UTILITY_MODELS,
  minDeltaChars: 400,
  minDeltaMessages: 30,
  minIntervalMs: 90 * 60 * 1000,
  idleMinMs: 30 * 60 * 1000,
  idleMinMessages: 60,
  dailySweepHour: 4,
  batchMaxChars: 8000,
  maxUpsertPerRun: 10,
  maxRemovePerRun: 5,
  maxAddEphemeralPerRun: 15,
  maxFacts: FACTS_MAX_ITEMS,
  maxEphemeral: EPHEMERAL_MAX_ITEMS,
  maxCardChars: CARD_MAX_CHARS,
  promptCardTargetChars: 420,
  archiveKeep: 14,
  timeoutMs: 45000,
  checkIntervalMs: 5 * 60 * 1000
};

const VALID_EPHEMERAL_KINDS = new Set(['project', 'state', 'plan', 'mood']);
const VALID_SRC_RE = /^(owner|group:\d{4,20})$/;
const VALID_ARCHIVE_ID_RE = /^\d{8}-\d{6}(?:-[a-zA-Z0-9_-]{1,12})?$/;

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

function sanitizeLineText(raw, { redact, containsKnownToken, maxLen = 200 } = {}) {
  let s = String(raw ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return { ok: false, reason: 'empty', text: '' };
  if (typeof containsKnownToken === 'function' && containsKnownToken(s)) {
    return { ok: false, reason: 'known_token', text: '' };
  }
  if (SENSITIVE_RE.test(s)) {
    return { ok: false, reason: 'sensitive_pattern', text: '' };
  }
  if (typeof redact === 'function') {
    try { s = String(redact(s) ?? '').trim(); } catch {}
  }
  s = escapeTemplateBraces(s).replace(/<!--|-->/g, '').trim();
  if (!s) return { ok: false, reason: 'empty_after_sanitize', text: '' };
  if (s.length > maxLen) s = smartTruncateText(s, maxLen);
  return { ok: true, text: s };
}

function extractYamlFrontmatter(raw) {
  const m = /^(---\r?\n[\s\S]*?\r?\n---\r?\n+)/.exec(String(raw ?? ''));
  return m ? m[1] : '';
}

function sanitizeMultilineCard(raw, { redact, containsKnownToken, maxChars = CARD_MAX_CHARS } = {}) {
  let s = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!s) return { ok: false, reason: 'empty', text: '', truncated: false };
  if (typeof containsKnownToken === 'function' && containsKnownToken(s)) {
    return { ok: false, reason: 'known_token', text: '', truncated: false };
  }
  if (SENSITIVE_RE.test(s)) {
    return { ok: false, reason: 'sensitive_pattern', text: '', truncated: false };
  }
  if (typeof redact === 'function') {
    try { s = String(redact(s) ?? '').trim(); } catch {}
  }
  s = escapeTemplateBraces(s).trim();
  let truncated = false;
  if (s.length > maxChars) {
    s = smartTruncateText(s, maxChars);
    truncated = true;
  }
  return { ok: Boolean(s), text: s, truncated, reason: s ? '' : 'empty_after_sanitize' };
}

function formatBeijingStamp(ms) {
  const p = beijingParts(ms);
  const d = new Date(Number(ms) + 8 * 3600_000);
  const sec = String(d.getUTCSeconds()).padStart(2, '0');
  const hhmm = p.clock.replace(':', '');
  return `${p.date.replace(/-/g, '')}-${hhmm}${sec}`;
}

function formatBeijingIso(ms) {
  const d = new Date(Number(ms) + 8 * 3600_000);
  return d.toISOString().replace('Z', '+08:00');
}

function normalizeFactMatchText(s) {
  return String(s || '').replace(/\s+/g, '').toLowerCase();
}

/** 从模型输出文本中稳健提取 JSON 对象（兼容 markdown 代码块包裹）。 */
export function extractJsonPatch(rawText) {
  const s = String(rawText ?? '').trim();
  if (!s) return { ok: false, error: 'empty_response' };
  const candidates = [s];
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fence?.[1]) candidates.unshift(fence[1].trim());
  const firstBrace = s.indexOf('{');
  const lastBrace = s.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(s.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, patch: parsed };
      }
    } catch {}
  }
  return { ok: false, error: 'invalid_json' };
}

/**
 * 确定性 6 道闸门补丁校验与合并（纯函数，无磁盘副作用，便于单测全覆盖）。
 */
export function applyConsolidationPatch({
  currentFacts = [],
  currentEphemeral = [],
  currentCard = '',
  patch,
  deltaMeta = { hasOwnerEvent: false },
  nowMs = Date.now(),
  maxUpsertPerRun = ACTIVE_MEMORY_DEFAULTS.maxUpsertPerRun,
  maxRemovePerRun = ACTIVE_MEMORY_DEFAULTS.maxRemovePerRun,
  maxAddEphemeralPerRun = ACTIVE_MEMORY_DEFAULTS.maxAddEphemeralPerRun,
  maxFacts = FACTS_MAX_ITEMS,
  maxEphemeral = EPHEMERAL_MAX_ITEMS,
  maxCardChars = CARD_MAX_CHARS,
  redact,
  containsKnownToken
} = {}) {
  const audit = {
    addedFacts: 0,
    updatedFacts: 0,
    removedFacts: 0,
    addedEphemeral: 0,
    expiredEphemeral: 0,
    cardUpdated: false,
    cardTruncated: false,
    rejected: []
  };

  // Gate 2: 严格结构校验
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, code: 'invalid_patch_object', error: '补丁不是合法 JSON 对象', audit };
  }
  const upserts = patch.upsert_facts === undefined ? [] : patch.upsert_facts;
  const removes = patch.remove_facts === undefined ? [] : patch.remove_facts;
  const addEph = patch.add_ephemeral === undefined ? [] : patch.add_ephemeral;
  const expEph = patch.expire_ephemeral_ids === undefined ? [] : patch.expire_ephemeral_ids;
  if (!Array.isArray(upserts) || !Array.isArray(removes) || !Array.isArray(addEph) || !Array.isArray(expEph)) {
    return { ok: false, code: 'invalid_patch_types', error: '补丁数组字段类型非法', audit };
  }
  if (patch.continuity_card !== undefined && patch.continuity_card !== null && typeof patch.continuity_card !== 'string') {
    return { ok: false, code: 'invalid_card_type', error: 'continuity_card 必须为字符串', audit };
  }

  // Gate 5 (a): 幻觉熔断器 — 单次新增/修改/删除/新增短期条数超过上限，整批拒收
  if (upserts.length > maxUpsertPerRun) {
    return {
      ok: false,
      code: 'hallucination_breaker',
      error: `单次 upsert_facts=${upserts.length} 超过熔断上限 ${maxUpsertPerRun}，整批拒收`,
      audit
    };
  }
  if (removes.length > maxRemovePerRun) {
    return {
      ok: false,
      code: 'hallucination_breaker',
      error: `单次 remove_facts=${removes.length} 超过熔断上限 ${maxRemovePerRun}，整批拒收`,
      audit
    };
  }
  if (addEph.length > maxAddEphemeralPerRun) {
    return {
      ok: false,
      code: 'hallucination_breaker',
      error: `单次 add_ephemeral=${addEph.length} 超过熔断上限 ${maxAddEphemeralPerRun}，整批拒收`,
      audit
    };
  }

  const today = beijingParts(nowMs).date;
  const hasOwner = Boolean(deltaMeta?.hasOwnerEvent);
  const facts = currentFacts.map((f) => ({ ...f }));
  let removedExplicitCount = 0;

  // 处理 remove_facts（支持大小写无关短 ID 如 f003/F003 或按正文匹配）
  for (const rawTarget of removes) {
    const target = String(rawTarget ?? '').trim();
    if (!target) continue;
    const lowerTarget = target.toLowerCase();
    const normTarget = normalizeFactMatchText(target);
    const idx = facts.findIndex((f) => String(f.id || '').toLowerCase() === lowerTarget || normalizeFactMatchText(f.text) === normTarget);
    if (idx < 0) continue;
    const existing = facts[idx];
    // Gate 3: 增量窗口没有主人发言时，禁止删除任何 src:owner 事实
    if (!hasOwner && existing.src === 'owner') {
      audit.rejected.push({ op: 'remove_fact', id: existing.id, reason: 'no_owner_in_window' });
      continue;
    }
    // Gate 4: explicit 事实在无主人明确发言的窗口不可被删除
    if (!hasOwner && existing.conf === 'explicit') {
      audit.rejected.push({ op: 'remove_fact', id: existing.id, reason: 'cannot_remove_explicit_without_owner' });
      continue;
    }
    if (existing.conf === 'explicit') removedExplicitCount += 1;
    facts.splice(idx, 1);
    audit.removedFacts += 1;
  }

  // 处理 upsert_facts
  for (const item of upserts) {
    if (!item || typeof item !== 'object') {
      audit.rejected.push({ op: 'upsert_fact', reason: 'not_object' });
      continue;
    }
    const clean = sanitizeLineText(item.text, { redact, containsKnownToken, maxLen: 180 });
    if (!clean.ok) {
      audit.rejected.push({ op: 'upsert_fact', reason: `dlp_${clean.reason}` });
      continue;
    }
    const cleanTagRes = sanitizeLineText(String(item.tag || '其他').replace(/[\[\]<>]/g, ''), { redact, containsKnownToken, maxLen: 16 });
    if (!cleanTagRes.ok && (cleanTagRes.reason === 'known_token' || cleanTagRes.reason === 'sensitive_pattern')) {
      audit.rejected.push({ op: 'upsert_fact', reason: `dlp_tag_${cleanTagRes.reason}` });
      continue;
    }
    const tag = (cleanTagRes.ok ? cleanTagRes.text.replace(/[\[\]\r\n<>]/g, '').trim() : '') || '其他';
    const src = String(item.src || '').trim();
    const conf = item.conf === 'explicit' ? 'explicit' : 'inferred';
    const reqId = typeof item.id === 'string' ? item.id.trim() : '';
    const hasKeywordsProp = item.keywords !== undefined;
    let keywords = [];
    if (hasKeywordsProp) {
      const rawKws = Array.isArray(item.keywords)
        ? item.keywords
        : (typeof item.keywords === 'string' ? item.keywords.split(/[,，/|]+/) : []);
      const validKws = [];
      for (const kw of rawKws) {
        const cleanKw = sanitizeLineText(kw, { redact, containsKnownToken, maxLen: 12 });
        if (!cleanKw.ok) {
          if (cleanKw.reason === 'known_token' || cleanKw.reason === 'sensitive_pattern') {
            audit.rejected.push({ op: 'upsert_fact_keyword', reason: `dlp_${cleanKw.reason}` });
          }
          continue;
        }
        validKws.push(cleanKw.text);
      }
      keywords = normalizeFactKeywords(validKws);
    }

    // Gate 3: 来源合法性与群聊硬隔离
    if (!VALID_SRC_RE.test(src)) {
      audit.rejected.push({ op: 'upsert_fact', text: clean.text.slice(0, 24), reason: 'invalid_src' });
      continue;
    }
    if (!hasOwner && src === 'owner') {
      audit.rejected.push({ op: 'upsert_fact', text: clean.text.slice(0, 24), reason: 'owner_fact_without_owner_event' });
      continue;
    }
    if (!hasOwner && conf === 'explicit') {
      audit.rejected.push({ op: 'upsert_fact', text: clean.text.slice(0, 24), reason: 'explicit_without_owner_event' });
      continue;
    }

    const normText = normalizeFactMatchText(clean.text);
    let existingIdx = -1;
    if (reqId) {
      const lowerReqId = reqId.toLowerCase();
      existingIdx = facts.findIndex((f) => String(f.id || '').toLowerCase() === lowerReqId);
    }
    if (existingIdx < 0) {
      existingIdx = facts.findIndex((f) => normalizeFactMatchText(f.text) === normText);
    }

    if (existingIdx >= 0) {
      const existing = facts[existingIdx];
      // Gate 3: 非主人窗口不可修改既有 src:owner 事实
      if (!hasOwner && existing.src === 'owner') {
        audit.rejected.push({ op: 'upsert_fact', id: existing.id, reason: 'modify_owner_fact_without_owner' });
        continue;
      }
      // Gate 4: inferred 永不可覆盖 explicit
      if (existing.conf === 'explicit' && conf !== 'explicit') {
        audit.rejected.push({ op: 'upsert_fact', id: existing.id, reason: 'inferred_cannot_overwrite_explicit' });
        continue;
      }
      const nextObj = {
        ...existing,
        tag,
        text: clean.text,
        src,
        conf,
        date: today
      };
      if (hasKeywordsProp) {
        if (keywords.length) nextObj.keywords = keywords;
        else delete nextObj.keywords;
      }
      facts[existingIdx] = nextObj;
      audit.updatedFacts += 1;
    } else {
      // Gate 4: 同批先删 explicit 再插 inferred，拦截借删重插降级覆盖
      if (removedExplicitCount > 0 && conf !== 'explicit') {
        audit.rejected.push({ op: 'upsert_fact', text: clean.text.slice(0, 24), reason: 'inferred_insert_after_explicit_remove' });
        continue;
      }
      const id = nextFactId(facts);
      facts.push({ id, tag, text: clean.text, src, date: today, conf, ...(keywords.length ? { keywords } : {}) });
      audit.addedFacts += 1;
    }
  }

  // Gate 5 (b): facts 数量封顶 120 条（优先淘汰同优先级内 date 最旧的 inferred / group 事实，保护 owner+explicit）
  if (facts.length > maxFacts) {
    const pickOldestIndex = (pred) => {
      let bestIdx = -1;
      let bestDate = '';
      for (let i = 0; i < facts.length; i += 1) {
        if (!pred(facts[i])) continue;
        const d = String(facts[i]?.date || '');
        if (bestIdx < 0 || d < bestDate) {
          bestIdx = i;
          bestDate = d;
        }
      }
      return bestIdx;
    };
    while (facts.length > maxFacts) {
      let dropIdx = pickOldestIndex((f) => f.conf !== 'explicit' && f.src !== 'owner');
      if (dropIdx < 0) dropIdx = pickOldestIndex((f) => f.conf !== 'explicit');
      if (dropIdx < 0) dropIdx = pickOldestIndex(() => true);
      if (dropIdx < 0) dropIdx = 0;
      facts.splice(dropIdx, 1);
    }
  }

  // 处理 ephemeral.json
  const expireSet = new Set(expEph.map((id) => String(id ?? '').trim().toLowerCase()).filter(Boolean));
  let ephList = filterActiveEphemeral(currentEphemeral, nowMs).filter((it) => {
    if (expireSet.has(String(it.id || '').toLowerCase())) {
      if (!hasOwner && (!it.scope || it.scope === 'owner')) {
        audit.rejected.push({ op: 'expire_ephemeral', id: it.id, reason: 'no_owner_in_window' });
        return true;
      }
      audit.expiredEphemeral += 1;
      return false;
    }
    return true;
  });

  const existingEphNorm = new Set(ephList.map((it) => normalizeFactMatchText(it.text)));
  let nextEphNum = ephList.reduce((m, it) => {
    const match = /^e(\d+)$/i.exec(String(it.id || ''));
    return match ? Math.max(m, Number(match[1])) : m;
  }, 0);

  for (const item of addEph) {
    if (!item || typeof item !== 'object') continue;
    const rawScope = String(item.scope || '').trim();
    if (!hasOwner && rawScope === 'owner') {
      audit.rejected.push({ op: 'add_ephemeral', reason: 'owner_ephemeral_without_owner_event' });
      continue;
    }
    const clean = sanitizeLineText(item.text, { redact, containsKnownToken, maxLen: 120 });
    if (!clean.ok) {
      audit.rejected.push({ op: 'add_ephemeral', reason: `dlp_${clean.reason}` });
      continue;
    }
    const norm = normalizeFactMatchText(clean.text);
    if (existingEphNorm.has(norm)) continue;
    const kind = VALID_EPHEMERAL_KINDS.has(String(item.kind || '')) ? String(item.kind) : 'state';
    const defaultTtl = kind === 'project' ? 168 : (kind === 'mood' ? 12 : 24);
    const ttlHours = Math.max(1, Math.min(24 * 30, Number(item.ttl_hours) || defaultTtl));
    const scope = rawScope === 'owner' ? 'owner' : (rawScope === 'group' ? 'group' : (rawScope && VALID_SRC_RE.test(rawScope) ? rawScope : (hasOwner ? 'owner' : 'group')));
    nextEphNum += 1;
    ephList.push({
      id: `e${nextEphNum}`,
      kind,
      scope,
      text: clean.text,
      createdAt: formatBeijingIso(nowMs),
      expiresAt: formatBeijingIso(nowMs + ttlHours * 3600_000)
    });
    existingEphNorm.add(norm);
    audit.addedEphemeral += 1;
  }
  if (ephList.length > maxEphemeral) {
    ephList = ephList.slice(-maxEphemeral);
  }

  // 处理 continuity_card（整卡重写不追加；无主人事件窗口冻结旧卡；空串或 DLP 拦截时保留旧卡不清空）
  let nextCard = String(currentCard || '').trim();
  if (typeof patch.continuity_card === 'string' && patch.continuity_card.trim()) {
    if (!hasOwner) {
      audit.rejected.push({ op: 'continuity_card', reason: 'no_owner_in_window' });
    } else {
      const cleanCard = sanitizeMultilineCard(patch.continuity_card, {
        redact,
        containsKnownToken,
        maxChars: maxCardChars
      });
      if (cleanCard.ok) {
        nextCard = cleanCard.text;
        audit.cardUpdated = true;
        audit.cardTruncated = cleanCard.truncated;
      } else {
        audit.rejected.push({ op: 'continuity_card', reason: `dlp_${cleanCard.reason}` });
      }
    }
  }

  return {
    ok: true,
    nextFacts: facts,
    nextEphemeral: ephList,
    nextCard,
    audit
  };
}

function buildConsolidationMessages({
  botName,
  selfPronoun = '我',
  ownerCallName = '主人',
  ownerQQ = '',
  selfQQ = '',
  peerQQ = '',
  peerName = '',
  promptCardTargetChars = ACTIVE_MEMORY_DEFAULTS.promptCardTargetChars,
  currentCard,
  currentEphemeral,
  currentFacts,
  deltaEvents
}) {
  const identityLines = [
    `当前身份映射：你自己=${botName}${selfQQ ? ` (QQ ${selfQQ})` : ''}（事件标记 [self]）；主人=QQ ${ownerQQ || '<未设置>'}（事件标记 [owner:...]）；${peerQQ ? `对端协作机器人=${peerName || '同伴Bot'} (QQ ${peerQQ})（事件标记 [peer_bot:...]）；` : ''}其余群友均标为 [group_user:...]。`
  ];
  const system = [
    `你是「${botName}」的后台记忆整理器。你的任务是根据新增对话事件，输出严格 JSON 补丁来维护三件套记忆（长期事实 facts、临时状态 ephemeral、活态近况卡 continuity_card）。`,
    ...identityLines,
    '硬规则：',
    '1. 只输出一个合法 JSON 对象，不要解释，不要多余文字。',
    '2. 【Layer 1 长期事实 upsert_facts】只记录跨周仍有效的稳定信息（偏好/雷区/习惯/学业/称呼/语音/技术/关系/群梗）。严禁写入当日进度（如 12/30）、单日计划、临时状态或阶段性流水账，这类短时内容必须放进 add_ephemeral。每条事实精炼为完整短句且控制在 80 字以内（绝不写长段以免被截断），单次新增/修改绝不超过 10 条（通常 0~3 条）；可选附带 "keywords":["口语别名1","别名2"]（0~4 个，用于同义口语检索）。',
    '3. 群聊隔离与归因铁律：只有事件里明确标有 [owner] 的发言才允许写成 src:"owner" 且 conf:"explicit"；[peer_bot] 和 [group_user] 的发言绝不可写成 src:"owner" 或归因给主人或你自己，群友发言最多写成 src:"group:<userId>" 且 conf:"inferred"。记录事实和近况卡时必须点明主语（主人 / 对端Bot名 / 群友昵称），消息里的 [引用 X：...] 只代表引述对象，绝不可把被引用人的话当成当前发言者本人说的。',
    '4. 如需更新已有事实，请带上它原有的短 ID（如 "id":"f003"）；如需删除过时或错误事实，在 remove_facts 填入短 ID（如 "f008"）。inferred 不可覆盖 explicit。',
    '5. 【Layer 2 临时状态 add_ephemeral】放短期主线/日程计划/阶段进度/心情（kind: project|state|plan|mood，scope: "owner"|"group"）。scope 归属铁律：凡涉及私聊内容或主人个人作息/习惯/学习/约定的条目，一律标 scope:"owner"；仅当信息明确源自协同群公共互动且不涉及私聊隐私时，才标 scope:"group"。带具体日期或时刻的 plan 条目，ttl_hours 必须贴近事件结束时间（如事件结束后 2~6 小时），不要一律设 48~168 小时；mood=12，无明确结束时间的 state=24，project=168。同主题更新时把旧条目 ID 填进 expire_ephemeral_ids 及时清理，避免堆积。',
    `6. 【Layer 3 活态近况卡 continuity_card】必须整卡重写（不要机械追加，也不要把 facts 和 ephemeral 原文细节大段抄进来），严格控制在 320~${promptCardTargetChars} 字（含 5 个二级标题整卡总长度务必 ≤ 540 字，硬上限 600 字，超出将截断后两段），必须完整包含以下 5 个固定二级标题并严控各区块字数预算：## 主线（≤120字）/ ## 约定（≤80字）/ ## 关系氛围（≤90字，写出当下情绪温度、对话语气与相处节奏，不要只列流水账事件）/ ## 梗与雷区（≤70字）/ ## 最近三天（≤70字）。保持「${selfPronoun || '我'}」与角色一致的第一人称自然视角，只写事件里真实发生的事，绝不张冠李戴。对核心对象的称呼严格沿用既有记忆卡/长期事实里的习惯（称呼「${ownerCallName || '主人'}」），绝不混入其他角色口癖。`,
    '7. 严禁写入任何 API Key、令牌、密码、本地路径或隐私凭据。',
    '输出 JSON 结构：',
    '{"upsert_facts":[{"id":"可选旧ID","tag":"偏好","text":"...","keywords":["可选别名"],"conf":"explicit|inferred","src":"owner|group:<qq>"}],"remove_facts":["f008"],"add_ephemeral":[{"text":"...","kind":"project|state|plan|mood","scope":"owner|group","ttl_hours":24}],"expire_ephemeral_ids":["e1"],"continuity_card":"整卡文本"}'
  ].join('\n');

  const factsPreview = currentFacts.length
    ? currentFacts.map((f) => `- (${f.id}|${f.src}|${f.conf}${f.keywords?.length ? `|kw:${f.keywords.join(',')}` : ''}) [${f.tag}] ${f.text}`).join('\n')
    : '（暂无）';
  const ephPreview = currentEphemeral.length
    ? currentEphemeral.map((e) => `- (${e.id}|${e.kind}|${e.scope || 'owner'}|至${e.expiresAt || '未定'}) ${e.text}`).join('\n')
    : '（暂无）';
  const eventsText = deltaEvents.map((e) => {
    const isPeer = e.isPeerBot === true || (peerQQ && e.userId && String(e.userId) === String(peerQQ));
    const roleTag = e.isSelf
      ? `[self] [我·${botName}]`
      : (e.isOwner
        ? `[owner:${e.userId || ownerQQ || ''}] [${ownerCallName || '主人'}·${e.sender || ownerCallName || '主人'}]`
        : (isPeer
          ? `[peer_bot:${e.userId || peerQQ || ''}] [同伴Bot·${peerName || e.sender || '同伴Bot'}]`
          : `[group_user:${e.userId || 'unknown'}] [群友·${e.sender || '群友'}]`));
    const tStr = beijingParts(e.ts || Date.now());
    return `#${e.seq} ${tStr.date} ${tStr.clock} (${e.key}) ${roleTag}: ${e.text}`;
  }).join('\n');

  const user = [
    '【当前活态近况卡】',
    currentCard || '（暂无）',
    '',
    '【当前未过期临时状态 ephemeral】',
    ephPreview,
    '',
    '【当前长期事实 facts（含短ID）】',
    factsPreview,
    '',
    `【本次新增对话事件（共 ${deltaEvents.length} 条）】`,
    eventsText
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/**
 * 创建单 Bot 独立的后台主动记忆引擎实例。
 */
export function createActiveMemory({
  memoryDir,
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
  getLastActivityAt = () => 0,
  redact = (s) => s,
  containsKnownToken = () => false,
  onUsage = () => {},
  log = () => {},
  now = () => Date.now()
} = {}) {
  if (!memoryDir) throw new Error('createActiveMemory: memoryDir is required');
  const resolvedPronoun = String(selfPronoun || config?.selfPronoun || '我').trim() || '我';
  const resolvedOwnerCallName = String(ownerCallName || config?.ownerCallName || '主人').trim() || '主人';
  const opts = {
    ...ACTIVE_MEMORY_DEFAULTS,
    ...(config || {}),
    models: Array.isArray(config?.models) && config.models.length ? config.models : DEFAULT_UTILITY_MODELS
  };

  const rawFile = path.join(memoryDir, 'raw-events.jsonl');
  const rawPrevFile = path.join(memoryDir, 'raw-events.jsonl.1');
  const factsFile = path.join(memoryDir, 'facts.md');
  const ephFile = path.join(memoryDir, 'ephemeral.json');
  const cardFile = path.join(memoryDir, 'continuity-card.md');
  const stateFile = path.join(memoryDir, 'state.json');
  const archiveDir = path.join(memoryDir, 'archive');

  let runningPromise = null;
  let timer = null;

  function loadState() {
    try {
      const obj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (obj && typeof obj === 'object') {
        return {
          version: 1,
          lastSeq: Number(obj.lastSeq) || 0,
          lastConsolidatedAt: Number(obj.lastConsolidatedAt) || 0,
          lastDailyDate: String(obj.lastDailyDate || ''),
          runs: Number(obj.runs) || 0,
          lastModel: String(obj.lastModel || ''),
          lastError: String(obj.lastError || ''),
          lastSummary: obj.lastSummary || null
        };
      }
    } catch {}
    return {
      version: 1,
      lastSeq: 0,
      lastConsolidatedAt: 0,
      lastDailyDate: '',
      runs: 0,
      lastModel: '',
      lastError: '',
      lastSummary: null
    };
  }

  function saveState(st) {
    fs.mkdirSync(memoryDir, { recursive: true });
    atomicWriteJsonFile(stateFile, st, { mode: 0o600, beforeRename: safeHarden });
  }

  function readCurrentTrio() {
    const factsRaw = fs.existsSync(factsFile) ? fs.readFileSync(factsFile, 'utf8') : '';
    const cardRaw = fs.existsSync(cardFile) ? fs.readFileSync(cardFile, 'utf8') : '';
    const facts = factsRaw ? parseFactsMarkdown(factsRaw) : [];
    const ephemeral = fs.existsSync(ephFile) ? parseEphemeralJson(fs.readFileSync(ephFile, 'utf8')) : [];
    const card = cardRaw
      ? cardRaw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim()
      : '';
    return {
      facts,
      ephemeral,
      card,
      factsFrontmatter: extractYamlFrontmatter(factsRaw),
      cardFrontmatter: extractYamlFrontmatter(cardRaw)
    };
  }

  let deltaCache = {
    prevStamp: '',
    curIno: null,
    curReadOffset: 0,
    curMtimeMs: -1,
    curSize: -1,
    baseLastSeq: -1,
    events: []
  };

  function fileMeta(targetPath) {
    try {
      const st = fs.statSync(targetPath);
      if (!st.isFile()) return { exists: false, stamp: 'none', size: 0, mtimeMs: -1, ino: null };
      const ino = st.ino ?? 0;
      return {
        exists: true,
        stamp: `${st.size}:${st.mtimeMs}:${ino}`,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ino
      };
    } catch {
      return { exists: false, stamp: 'none', size: 0, mtimeMs: -1, ino: null };
    }
  }

  function parseJsonlEvents(text, minSeq) {
    const out = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const seq = Number(obj?.seq);
      if (!Number.isFinite(seq) || seq <= minSeq) continue;
      out.push({ ...obj, seq });
    }
    return out;
  }

  function dedupSortedEvents(list) {
    if (list.length <= 1) return list.slice();
    const sorted = list.slice().sort((a, b) => a.seq - b.seq);
    const dedup = [];
    let prevSeq = -1;
    for (const ev of sorted) {
      if (ev.seq === prevSeq) continue;
      prevSeq = ev.seq;
      dedup.push(ev);
    }
    return dedup;
  }

  function buildDeltaResult(allEvents, lastSeq, maxChars) {
    const batch = [];
    let totalChars = 0;
    let ownerEventCount = 0;
    let groupEventCount = 0;
    for (const ev of allEvents) {
      const len = String(ev.text || '').length;
      if (batch.length > 0 && totalChars + len > maxChars) break;
      batch.push(ev);
      totalChars += len;
      if (ev.isOwner === true && ev.isSelf !== true) ownerEventCount += 1;
      if (ev.kind === 'group') groupEventCount += 1;
    }

    return {
      events: batch,
      pendingTotal: allEvents.length,
      hasMore: allEvents.length > batch.length,
      nextSeq: batch.length ? batch[batch.length - 1].seq : lastSeq,
      totalChars,
      hasOwnerEvent: ownerEventCount > 0,
      ownerEventCount,
      groupEventCount
    };
  }

  /** 按水位线增量读取 raw-events.jsonl（支持跨 5MB 轮转文件衔接与尾部字节增量缓存）。 */
  function readDeltaEvents(lastSeq, { maxChars = opts.batchMaxChars } = {}) {
    const prevMeta = fileMeta(rawPrevFile);
    const curMeta = fileMeta(rawFile);

    // 1) 无改动快速路径（零磁盘读）
    if (
      deltaCache.baseLastSeq >= 0
      && lastSeq >= deltaCache.baseLastSeq
      && prevMeta.stamp === deltaCache.prevStamp
      && curMeta.size === deltaCache.curSize
      && curMeta.mtimeMs === deltaCache.curMtimeMs
      && curMeta.ino === deltaCache.curIno
      && deltaCache.curReadOffset === curMeta.size
    ) {
      if (lastSeq > deltaCache.baseLastSeq) {
        deltaCache.events = deltaCache.events.filter((e) => e.seq > lastSeq);
        deltaCache.baseLastSeq = lastSeq;
      }
      return buildDeltaResult(deltaCache.events, lastSeq, maxChars);
    }

    // 2) 仅尾部追加路径（只读新增字节范围 [curReadOffset .. curMeta.size)）
    if (
      deltaCache.baseLastSeq >= 0
      && lastSeq >= deltaCache.baseLastSeq
      && prevMeta.stamp === deltaCache.prevStamp
      && curMeta.exists
      && curMeta.ino === deltaCache.curIno
      && curMeta.size >= deltaCache.curReadOffset
    ) {
      const readLen = curMeta.size - deltaCache.curReadOffset;
      let tailBuf = Buffer.alloc(0);
      let readOk = true;
      if (readLen > 0) {
        try {
          const buf = Buffer.allocUnsafe(readLen);
          const fd = fs.openSync(rawFile, 'r');
          try {
            let off = 0;
            while (off < readLen) {
              const n = fs.readSync(fd, buf, off, readLen - off, deltaCache.curReadOffset + off);
              if (n <= 0) break;
              off += n;
            }
            tailBuf = buf.subarray(0, off);
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          readOk = false;
        }
      }
      if (readOk) {
        const lastNl = tailBuf.lastIndexOf(0x0a);
        const completeEnd = lastNl >= 0 ? lastNl + 1 : 0;
        if (completeEnd > 0) {
          const completeText = tailBuf.subarray(0, completeEnd).toString('utf8');
          const added = parseJsonlEvents(completeText, deltaCache.baseLastSeq);
          if (added.length) {
            deltaCache.events = dedupSortedEvents([...deltaCache.events, ...added]);
          }
          deltaCache.curReadOffset += completeEnd;
        }
        if (lastSeq > deltaCache.baseLastSeq) {
          deltaCache.events = deltaCache.events.filter((e) => e.seq > lastSeq);
          deltaCache.baseLastSeq = lastSeq;
        }
        deltaCache.curSize = curMeta.size;
        deltaCache.curMtimeMs = curMeta.mtimeMs;

        let allEvents = deltaCache.events;
        if (completeEnd < tailBuf.length) {
          const pendingText = tailBuf.subarray(completeEnd).toString('utf8');
          const pending = parseJsonlEvents(pendingText, lastSeq);
          if (pending.length) {
            allEvents = dedupSortedEvents([...allEvents, ...pending]);
          }
        }
        return buildDeltaResult(allEvents, lastSeq, maxChars);
      }
    }

    // 3) 冷启动 / 轮转 / 截断 / 水位回退：全量重扫并重建增量偏移缓存
    const allNew = [];
    if (prevMeta.exists) {
      try {
        const rawPrev = fs.readFileSync(rawPrevFile, 'utf8');
        allNew.push(...parseJsonlEvents(rawPrev, lastSeq));
      } catch {}
    }

    let curReadOffset = 0;
    let curFinalSize = curMeta.size;
    let curFinalMtime = curMeta.mtimeMs;
    let curFinalIno = curMeta.ino;
    let transientTail = [];
    if (curMeta.exists) {
      try {
        const buf = fs.readFileSync(rawFile);
        curFinalSize = buf.length;
        const lastNl = buf.lastIndexOf(0x0a);
        const completeEnd = lastNl >= 0 ? lastNl + 1 : 0;
        curReadOffset = completeEnd;
        if (completeEnd > 0) {
          allNew.push(...parseJsonlEvents(buf.subarray(0, completeEnd).toString('utf8'), lastSeq));
        }
        if (completeEnd < buf.length) {
          transientTail = parseJsonlEvents(buf.subarray(completeEnd).toString('utf8'), lastSeq);
        }
      } catch {
        curReadOffset = 0;
        curFinalIno = null;
      }
    }

    const dedupComplete = dedupSortedEvents(allNew);
    deltaCache = {
      prevStamp: prevMeta.stamp,
      curIno: curFinalIno,
      curReadOffset,
      curMtimeMs: curFinalMtime,
      curSize: curFinalSize,
      baseLastSeq: lastSeq,
      events: dedupComplete
    };

    const allEvents = transientTail.length ? dedupSortedEvents([...dedupComplete, ...transientTail]) : dedupComplete;
    return buildDeltaResult(allEvents, lastSeq, maxChars);
  }

  /** Gate 1: 先备份三件套到 archive/YYYYMMDD-HHMMSS/，保留最近 archiveKeep 份。 */
  function createArchiveSnapshot(nowMs) {
    fs.mkdirSync(archiveDir, { recursive: true });
    let id = formatBeijingStamp(nowMs);
    let dest = path.join(archiveDir, id);
    if (fs.existsSync(dest)) {
      id = `${id}-${Math.random().toString(36).slice(2, 6)}`;
      dest = path.join(archiveDir, id);
    }
    fs.mkdirSync(dest, { recursive: true });
    for (const [name, src] of [
      ['facts.md', factsFile],
      ['ephemeral.json', ephFile],
      ['continuity-card.md', cardFile],
      ['state.json', stateFile]
    ]) {
      if (fs.existsSync(src)) {
        const dst = path.join(dest, name);
        fs.copyFileSync(src, dst);
        safeHarden(dst);
      }
    }
    const dirs = listArchives();
    const keep = Math.max(1, Number(opts.archiveKeep) || 14);
    if (dirs.length > keep) {
      for (const stale of dirs.slice(keep)) {
        try { fs.rmSync(path.join(archiveDir, stale.id), { recursive: true, force: true }); } catch {}
      }
    }
    return id;
  }

  function listArchives() {
    try {
      if (!fs.existsSync(archiveDir)) return [];
      return fs.readdirSync(archiveDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && VALID_ARCHIVE_ID_RE.test(d.name))
        .map((d) => {
          const full = path.join(archiveDir, d.name);
          const files = fs.readdirSync(full).sort();
          return { id: d.name, files };
        })
        .sort((a, b) => b.id.localeCompare(a.id));
    } catch {
      return [];
    }
  }

  /** 调用 OpenAI 兼容 Utility Model（默认仅允许回环地址；设 allowRemote: true 可访问公网 HTTPS API）。 */
  async function callUtilityModel(messages, { nowMs, dryRun = false } = {}) {
    const url = String(opts.apiUrl || opts.utilityUrl || DEFAULT_UTILITY_URL).trim();
    const apiKey = String(opts.apiKey || process.env.UTILITY_LLM_API_KEY || '').trim();
    if (!isAllowedUtilityUrl(url, opts.allowRemote === true)) {
      throw new Error(`拒绝访问非回环 Utility Model 地址: ${url}`);
    }
    const parsedUrl = new URL(url);
    if (opts.allowRemote === true && !isLoopbackHostname(parsedUrl.hostname)) {
      const resolver = resolveHost || (fetchImpl === globalThis.fetch ? resolveSafeHost : null);
      if (resolver) await resolver(parsedUrl.hostname);
    }
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const errors = [];
    for (const model of opts.models) {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(5000, Number(opts.timeoutMs) || 45000)),
          body: JSON.stringify({
            model,
            temperature: 0.2,
            max_tokens: 2400,
            reasoning_effort: 'low',
            messages
          })
        });
        if (!res.ok) {
          const bodyErr = await res.text().catch(() => '');
          errors.push(`${model}: HTTP ${res.status} ${bodyErr.slice(0, 120)}`);
          continue;
        }
        const data = await res.json();
        const rawUsage = data?.usage;
        if (!dryRun && rawUsage && typeof rawUsage === 'object') {
          const promptTok = Number(rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0) || 0;
          const cacheHit = Number(rawUsage.prompt_tokens_details?.cached_tokens ?? rawUsage.cache_read_input_tokens ?? 0) || 0;
          const outTok = Number(rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0) || 0;
          try {
            onUsage({
              key: 'internal:主动记忆',
              model,
              provider: 'utility-llm',
              trigger: 'utility_memory',
              bot: botId,
              at: nowMs,
              usage: {
                inputTokens: Math.max(0, promptTok - cacheHit),
                cacheReadTokens: cacheHit,
                cacheWriteTokens: 0,
                outputTokens: outTok
              }
            });
          } catch {}
        }
        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          errors.push(`${model}: empty_content`);
          continue;
        }
        return { model, content, usage: rawUsage || null };
      } catch (err) {
        errors.push(`${model}: ${err?.message ?? err}`);
      }
    }
    throw new Error(`Utility Model 全部通道失败: ${errors.join(' | ')}`);
  }

  /** 执行一次增量提纯（支持 dryRun 试跑与 force 手动触发）。 */
  async function consolidateNow({ force = false, dryRun = false, reason = 'manual' } = {}) {
    if (runningPromise) return { ok: false, skipped: true, reason: 'already_running' };
    if (!force && !opts.enabled) return { ok: false, skipped: true, reason: 'disabled' };
    if (!dryRun && isAnyTurnActive()) {
      log(`[active-memory] 当前存在活跃对话回合，顺延本次提纯（reason=${reason}）`);
      return { ok: false, skipped: true, deferred: true, reason: 'turn_active' };
    }

    const task = (async () => {
      const nowMs = now();
      const st = loadState();
      const delta = readDeltaEvents(st.lastSeq);
      if (delta.events.length === 0) {
        return { ok: true, skipped: true, reason: 'no_new_events', lastSeq: st.lastSeq };
      }

      const trio = readCurrentTrio();
      const resolvedSelfQQ = String((typeof getSelfQQ === 'function' ? getSelfQQ() : '') || selfQQ || '').trim();
      const messages = buildConsolidationMessages({
        botName,
        selfPronoun: resolvedPronoun,
        ownerCallName: resolvedOwnerCallName,
        ownerQQ,
        selfQQ: resolvedSelfQQ,
        peerQQ: String(peerQQ || '').trim(),
        peerName: String(peerName || '').trim(),
        promptCardTargetChars: opts.promptCardTargetChars,
        currentCard: trio.card,
        currentEphemeral: trio.ephemeral,
        currentFacts: trio.facts,
        deltaEvents: delta.events
      });

      let llmRes;
      try {
        llmRes = await callUtilityModel(messages, { nowMs, dryRun });
      } catch (err) {
        const msg = String(err?.message ?? err);
        st.lastError = `${formatBeijingIso(nowMs)} ${msg}`;
        if (!dryRun) { try { saveState(st); } catch {} }
        log(`[active-memory] 提纯调用失败 (${reason}): ${msg}`);
        return { ok: false, error: msg };
      }

      const parsed = extractJsonPatch(llmRes.content);
      if (!parsed.ok) {
        const msg = `模型返回非合法 JSON (${parsed.error})`;
        st.lastError = `${formatBeijingIso(nowMs)} ${msg}`;
        if (!dryRun) { try { saveState(st); } catch {} }
        log(`[active-memory] ${msg}，已整批丢弃`);
        return { ok: false, code: 'invalid_json', error: msg, model: llmRes.model };
      }

      const merged = applyConsolidationPatch({
        currentFacts: trio.facts,
        currentEphemeral: trio.ephemeral,
        currentCard: trio.card,
        patch: parsed.patch,
        deltaMeta: { hasOwnerEvent: delta.hasOwnerEvent },
        nowMs,
        maxUpsertPerRun: opts.maxUpsertPerRun,
        maxRemovePerRun: opts.maxRemovePerRun,
        maxAddEphemeralPerRun: opts.maxAddEphemeralPerRun,
        maxFacts: opts.maxFacts,
        maxEphemeral: opts.maxEphemeral,
        maxCardChars: opts.maxCardChars,
        redact,
        containsKnownToken
      });

      if (!merged.ok) {
        st.lastError = `${formatBeijingIso(nowMs)} ${merged.code}: ${merged.error}`;
        if (!dryRun) { try { saveState(st); } catch {} }
        log(`[active-memory] 闸门拦截 (${merged.code}): ${merged.error}`);
        return { ok: false, code: merged.code, error: merged.error, model: llmRes.model, audit: merged.audit };
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          reason,
          model: llmRes.model,
          deltaCount: delta.events.length,
          nextSeq: delta.nextSeq,
          hasOwnerEvent: delta.hasOwnerEvent,
          audit: merged.audit,
          preview: {
            factsCount: merged.nextFacts.length,
            ephemeralCount: merged.nextEphemeral.length,
            cardChars: merged.nextCard.length,
            card: merged.nextCard,
            facts: merged.nextFacts,
            ephemeral: merged.nextEphemeral
          }
        };
      }

      if (isAnyTurnActive()) {
        log(`[active-memory] 落盘前检测到活跃回合开启，取消本次落盘等待下次重试`);
        return { ok: false, skipped: true, deferred: true, reason: 'turn_active_before_write' };
      }

      // Gate 1: 先备份，备份失败绝不改盘
      let archiveId;
      try {
        archiveId = createArchiveSnapshot(nowMs);
      } catch (err) {
        const msg = `归档备份失败，中止落盘: ${err?.message ?? err}`;
        log(`[active-memory] ${msg}`);
        return { ok: false, code: 'backup_failed', error: msg };
      }

      // Gate 6: 原子落盘 (mode: 0o600 + Windows ACL 收紧)
      fs.mkdirSync(memoryDir, { recursive: true });
      atomicWriteText(factsFile, `${trio.factsFrontmatter || ''}${formatFactsMarkdown(merged.nextFacts)}`, { mode: 0o600, beforeRename: safeHarden });
      atomicWriteJsonFile(ephFile, { version: 1, items: merged.nextEphemeral }, { mode: 0o600, beforeRename: safeHarden });
      if (merged.nextCard) {
        atomicWriteText(cardFile, `${trio.cardFrontmatter || ''}${merged.nextCard}\n`, { mode: 0o600, beforeRename: safeHarden });
      }

      const nextState = {
        version: 1,
        lastSeq: delta.nextSeq,
        lastConsolidatedAt: nowMs,
        lastDailyDate: reason === 'daily' ? beijingParts(nowMs).date : st.lastDailyDate,
        runs: (st.runs || 0) + 1,
        lastModel: llmRes.model,
        lastError: '',
        lastSummary: {
          at: formatBeijingIso(nowMs),
          reason,
          archiveId,
          deltaCount: delta.events.length,
          hasOwnerEvent: delta.hasOwnerEvent,
          ...merged.audit
        }
      };
      saveState(nextState);

      log(`[active-memory] 提纯完成 (${reason}, model=${llmRes.model}, seq ${st.lastSeq}->${delta.nextSeq}, +${merged.audit.addedFacts}/~${merged.audit.updatedFacts}/-${merged.audit.removedFacts} facts, eph=${merged.nextEphemeral.length}, card=${merged.nextCard.length}字, archive=${archiveId})`);
      return {
        ok: true,
        reason,
        model: llmRes.model,
        archiveId,
        deltaCount: delta.events.length,
        hasMore: delta.hasMore,
        nextSeq: delta.nextSeq,
        audit: merged.audit,
        state: nextState
      };
    })();

    runningPromise = task;
    try {
      return await task;
    } finally {
      if (runningPromise === task) runningPromise = null;
    }
  }

  /** 从指定 archive/ 快照一键回滚三件套。 */
  function rollbackToArchive(archiveId) {
    if (runningPromise) {
      return { ok: false, error: '主动记忆正在提纯中，请等待本轮完成后再回滚' };
    }
    if (isAnyTurnActive()) {
      return { ok: false, error: '当前存在活跃对话回合，请等待回合结束后再回滚' };
    }
    const id = String(archiveId || '').trim();
    if (!VALID_ARCHIVE_ID_RE.test(id)) {
      return { ok: false, error: '非法的归档快照 ID' };
    }
    const srcDir = path.join(archiveDir, id);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      return { ok: false, error: `找不到归档快照: ${id}` };
    }
    const preRollbackId = createArchiveSnapshot(now());
    const restored = [];
    for (const [name, dest] of [
      ['facts.md', factsFile],
      ['ephemeral.json', ephFile],
      ['continuity-card.md', cardFile],
      ['state.json', stateFile]
    ]) {
      const src = path.join(srcDir, name);
      if (fs.existsSync(src)) {
        const content = fs.readFileSync(src, 'utf8');
        atomicWriteText(dest, content, { mode: 0o600, beforeRename: safeHarden });
        restored.push(name);
      }
    }
    log(`[active-memory] 已回滚至快照 ${id}（回滚前自动备份为 ${preRollbackId}）`);
    return { ok: true, archiveId: id, preRollbackId, restored };
  }

  /** 方案 A 定时判定：增量门槛 / 空闲显著增量 / 每日北京时间 04:00 兜底。 */
  function evaluateAutoTrigger(nowMs = now()) {
    if (!opts.enabled) return { shouldRun: false, reason: 'disabled' };
    if (runningPromise) return { shouldRun: false, reason: 'already_running' };
    if (isAnyTurnActive()) return { shouldRun: false, reason: 'turn_active' };

    const st = loadState();
    const delta = readDeltaEvents(st.lastSeq);
    if (delta.events.length === 0) return { shouldRun: false, reason: 'no_new_events' };

    const bj = beijingParts(nowMs);
    // (3) 每日 04:00 兜底归并
    if (bj.hour === opts.dailySweepHour && st.lastDailyDate !== bj.date) {
      return { shouldRun: true, reason: 'daily', delta };
    }
    // (1) 增量门槛：新增 >= 400 字或 >= 30 条 且距上次 >= 90 分钟
    const sinceLast = nowMs - (st.lastConsolidatedAt || 0);
    if (
      (delta.totalChars >= opts.minDeltaChars || delta.events.length >= opts.minDeltaMessages)
      && sinceLast >= opts.minIntervalMs
    ) {
      return { shouldRun: true, reason: 'delta', delta };
    }
    // (2) 空闲 >= 30 分钟且存在显著增量（>= 60 条）
    const lastAct = Number(getLastActivityAt?.() || 0);
    const idleMs = lastAct > 0 ? Math.max(0, nowMs - lastAct) : 0;
    if (idleMs >= opts.idleMinMs && delta.events.length >= opts.idleMinMessages) {
      return { shouldRun: true, reason: 'idle', delta };
    }
    return { shouldRun: false, reason: 'threshold_not_met', deltaCount: delta.events.length, deltaChars: delta.totalChars };
  }

  function startScheduler() {
    if (timer) return;
    let deferredTurnActiveStreak = 0;
    const interval = Math.max(30_000, Number(opts.checkIntervalMs) || ACTIVE_MEMORY_DEFAULTS.checkIntervalMs);
    timer = setInterval(() => {
      try {
        const decision = evaluateAutoTrigger(now());
        if (decision.shouldRun) {
          deferredTurnActiveStreak = 0;
          void consolidateNow({ force: false, reason: decision.reason }).catch((e) => {
            log(`[active-memory] 定时提纯异常: ${e?.message ?? e}`);
          });
        } else if (decision.reason === 'turn_active') {
          deferredTurnActiveStreak += 1;
          if (deferredTurnActiveStreak === 6 || (deferredTurnActiveStreak > 6 && deferredTurnActiveStreak % 12 === 0)) {
            log(`[active-memory] 连续 ${deferredTurnActiveStreak} 次因 turn_active 顺延自动提纯`);
          }
        } else {
          deferredTurnActiveStreak = 0;
        }
      } catch (e) {
        log(`[active-memory] 调度检查异常: ${e?.message ?? e}`);
      }
    }, interval);
    if (timer.unref) timer.unref();
  }

  function stopScheduler() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  /** 控制台预览快照（含三件套、水位线、待提纯增量统计、归档列表）。 */
  function getSnapshot() {
    const st = loadState();
    const trio = readCurrentTrio();
    const activeEph = filterActiveEphemeral(trio.ephemeral, now());
    const delta = readDeltaEvents(st.lastSeq);
    const autoEval = evaluateAutoTrigger(now());
    return {
      ok: true,
      enabled: Boolean(opts.enabled),
      running: Boolean(runningPromise),
      botId,
      botName,
      memoryDir,
      models: opts.models,
      state: st,
      autoTrigger: {
        shouldRun: Boolean(autoEval.shouldRun),
        reason: String(autoEval.reason || '')
      },
      pending: {
        messages: delta.pendingTotal,
        chars: delta.totalChars,
        hasOwnerEvent: delta.hasOwnerEvent
      },
      card: {
        chars: trio.card.length,
        maxChars: opts.maxCardChars,
        text: trio.card
      },
      ephemeral: {
        total: trio.ephemeral.length,
        activeCount: activeEph.length,
        items: activeEph
      },
      facts: {
        count: trio.facts.length,
        maxItems: opts.maxFacts,
        items: trio.facts
      },
      archives: listArchives()
    };
  }

  return {
    consolidateNow,
    rollbackToArchive,
    evaluateAutoTrigger,
    getSnapshot,
    readDeltaEvents,
    startScheduler,
    stopScheduler,
    memoryDir
  };
}
