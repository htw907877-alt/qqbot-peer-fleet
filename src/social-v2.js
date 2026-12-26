// social-v2 引擎（2026-11-12 从 bridge.js 抽出）：唤醒/睡眠/定时器/发言配额/记忆/入档。
// 依赖经 initSocialV2(deps) 注入（D）：bridge 的可变绑定以 getter/setter 承载实时状态；
// 共享 Map（collectors/pendingWakeKeys 等）按引用传入，与 pumpMux/handleIncoming 同一份。
// 函数间互调为模块内部裸名；演进史注释随函数保留。
import fs from 'node:fs';
import crypto from 'node:crypto';
import { GEN1_ROLE_LINE_RE } from './role-card.js';
import { buildStickerContext } from './sticker-lib.js';
import { compactModelMessage, formatMessageTimeText } from './qq-model-view.js';
import { createTurnCollector } from './dsh-client.js';
import { looksLikeUnfinished } from './v2-wait.js';
import { sanitizeForwardId } from './forward.js';
import { truncateText, truncateTextTail } from './md-to-plain.js';
import { imageFileExtension } from './vision-image.js';
import { isBeijingQuietHours } from './core/cron-scheduler.js';

const MAX_ACTIVE_THREADS = 8;
const MAX_THREAD_FOLLOW_UPS = 2;
const ROLLOVER_HANDOFF_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_PROACTIVE_MAX_PER_DAY = 6;

function beijingDateKeyV2(nowMs = Date.now()) {
  return new Date(nowMs + 8 * 3600_000).toISOString().slice(0, 10);
}

export function resolveProactiveMaxPerDayV2(raw) {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return DEFAULT_PROACTIVE_MAX_PER_DAY;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : DEFAULT_PROACTIVE_MAX_PER_DAY;
}

export function canTriggerProactiveTodayV2(st, { maxPerDay = DEFAULT_PROACTIVE_MAX_PER_DAY, nowMs = Date.now() } = {}) {
  const limit = Number.isFinite(Number(maxPerDay)) ? Math.max(0, Math.floor(Number(maxPerDay))) : DEFAULT_PROACTIVE_MAX_PER_DAY;
  const date = beijingDateKeyV2(nowMs);
  if (limit <= 0) return { allowed: true, count: 0, maxPerDay: 0, date };
  const count = st?.proactiveDaily?.date === date ? Math.max(0, Number(st.proactiveDaily.count) || 0) : 0;
  return { allowed: count < limit, count, maxPerDay: limit, date };
}

export function noteProactiveTriggerV2(st, nowMs = Date.now()) {
  const date = beijingDateKeyV2(nowMs);
  if (st.proactiveDaily && st.proactiveDaily.date === date) {
    st.proactiveDaily.count = Math.max(0, Number(st.proactiveDaily.count) || 0) + 1;
  } else {
    st.proactiveDaily = { date, count: 1 };
  }
  return st.proactiveDaily;
}

export function hasActiveRolloverHandoffV2(st, nowMs = Date.now()) {
  const h = st?.rolloverWarmHandoffPending;
  if (!h || typeof h !== 'object') return false;
  const at = Number(h.at);
  return Number.isFinite(at) && at > 0 && (nowMs - at <= ROLLOVER_HANDOFF_TTL_MS);
}

let D = null;
let socialSaveTimer = null;
let socialSavePending = false;
let socialSaveDelayMs = 150;

/** 默认立即持久化；只有明确标注的低风险计数才允许短窗口合并。 */
export function scheduleSocialV2StateSave(delayMs) {
  socialSavePending = true;
  const delay = Math.max(0, Math.min(1000, Number(delayMs ?? socialSaveDelayMs) || socialSaveDelayMs));
  if (socialSaveTimer) return;
  socialSaveTimer = setTimeout(() => {
    socialSaveTimer = null;
    if (!socialSavePending) return;
    socialSavePending = false;
    saveSocialV2State();
  }, delay);
  socialSaveTimer.unref?.();
}

export function flushSocialV2State() {
  if (socialSaveTimer) clearTimeout(socialSaveTimer);
  socialSaveTimer = null;
  socialSavePending = false;
  saveSocialV2State();
}
/** 由 bridge main() 在 loadSocialV2State() 之前调用；此前调用任何引擎函数都会抛错。 */
export function initSocialV2(deps) { D = deps; socialSaveDelayMs = Math.max(0, Math.min(1000, Number(D.cfg.socialV2?.persistence?.writeBatchMs) || 150)); }
// 该会话此刻是否处于「手机任务进行中」——供唤醒提示词注入使用。
export function phoneTaskActiveV2(key) {
  const pt = D.phoneTaskSessions.get(key);
  if (!pt) return false;
  const cfgPT = D.cfg.socialV2?.phoneTask ?? {};
  if (cfgPT.resumeEnabled === false) return false;
  const windowMs = Math.max(0, Number(cfgPT.activeWindowMs) || 90000);
  const maxSessionMs = Math.max(0, Number(cfgPT.maxSessionMs) || 2700000);
  const now = Date.now();
  return (now - (pt.lastOpsAt || 0) <= windowMs) && (now - (pt.startedAt || 0) < maxSessionMs);
}

// 回合结束时清理该会话的手机任务状态。
export function clearPhoneTaskV2(key, why) {
  if (!D.phoneTaskSessions.has(key)) return;
  const pt = D.phoneTaskSessions.get(key);
  D.phoneTaskSessions.delete(key);
  D.log(`[reserved2] 手机任务结束 ${key}（${why}；共续摊 ${pt.resumeCount || 0} 次，`
    + `持续 ${Math.round((Date.now() - (pt.startedAt || Date.now())) / 1000)}s）`);
}

// 会话退役 / 清空工作区时按 sessionId 清掉手机任务状态。
// 会话本身都没了，不必打日志（否则会话批量归档时会刷屏）。
export function clearPhoneTaskBySessionV2(sessionId) {
  const keys = D.keysSharingSession
    ? D.keysSharingSession(sessionId)
    : [D.reverse.get(sessionId)].filter(Boolean);
  for (const k of keys) D.phoneTaskSessions.delete(k);
}

/**
 * 重连后重建「断线时正在跑的那个回合」的 collector。
 *
 * 为什么必须有这一步：`pumpMux` 的 finally 会在断线时清空 `collectors`（否则重连后
 * 旧状态会让回复重复累加）。而重连时 DSH **只**通过开场快照重放历史 —— 快照被刻意
 * 排除在事件通道之外（否则历史回合会被当成新回合重复发送）。于是断线前发出的
 * `turn/start` 再也补不回来：重连后到达的 live `turn/end` 找不到对应回合，
 * `createTurnCollector.push()` 返回 null ⇒ **这一轮的回复被静默丢弃**（QQ 上没消息、
 * 日志里没记录、token 却照付）。
 *
 * 修法：只把「有 turn/start 但没有 turn/end」的回合重放进 collector ——
 * 这些正是断线那一刻仍在进行的回合。已结束的回合一律不喂，所以不会重复回复。
 */
export function rebuildInFlightCollector(sessionId, records) {
  if (!Array.isArray(records) || !records.length) return;
  const eventOf = (entry) => (entry?.type === 'event' ? entry.event : entry);
  const open = new Set();
  for (const entry of records) {
    const event = eventOf(entry);
    if (event?.type === 'turn/start') open.add(event.data?.turn);
    else if (event?.type === 'turn/end') open.delete(event.data?.turn);
  }
  if (!open.size) return;
  const collector = createTurnCollector();
  let restored = 0;
  for (const entry of records) {
    const event = eventOf(entry);
    // 只回放未结束回合的文本来源：turn/start 建立回合，assistant/message 累积文本。
    if (event?.type !== 'turn/start' && event?.type !== 'assistant/message') continue;
    if (!open.has(event.data?.turn)) continue;
    collector.push(event);
    restored += 1;
  }
  if (!restored) return;
  D.collectors.set(sessionId, collector);
  // 同时补上回合起点：expireStaleTurnTracking 把「有 collector 却没有 v2TurnStartAt」
  // 判为孤儿，45 秒后删掉——会把这个刚恢复的真实回合误杀，之后到达的 turn/end 的回复被丢弃。
  // 补上后改由 TURN_TRACK_MAX_MS（15 分钟）兜底；起点用重连时刻，只会让上限略晚触发。
  if (!D.v2TurnStartAt.has(sessionId)) D.v2TurnStartAt.set(sessionId, Date.now());
  D.log(`重连后恢复了进行中的回合（${sessionId}，turn ${[...open].join(',')}）`);
}

// 唤醒“防卡死”租约：正常应在 turn/end 时删除 pendingWakeKeys；若 DSH 接受了但一直没回合结束，
// 30 分钟后强制解除 busy 标记，避免该会话永久无法被唤醒。
export function armPendingWakeLease(key) {
  const old = D.pendingWakeLeaseTimers.get(key);
  if (old) clearTimeout(old);
  D.pendingWakeArmedAt.set(key, Date.now());
  const timer = setTimeout(() => {
    D.pendingWakeKeys.delete(key);
    D.pendingWakeLeaseTimers.delete(key);
    D.pendingWakeArmedAt.delete(key);
  }, 30 * 60 * 1000);
  timer.unref?.();
  D.pendingWakeLeaseTimers.set(key, timer);
}

export function disarmPendingWakeLease(key) {
  const old = D.pendingWakeLeaseTimers.get(key);
  if (old) clearTimeout(old);
  D.pendingWakeLeaseTimers.delete(key);
  D.pendingWakeArmedAt.delete(key);
}

export function clearAllPendingWakeLeases() {
  for (const t of D.pendingWakeLeaseTimers.values()) clearTimeout(t);
  D.pendingWakeLeaseTimers.clear();
  D.pendingWakeArmedAt.clear();
}

export function issueSpeakTicketV2(key, reason) {
  const st = getSocialV2State(key);
  const seq = Number(st.lastUnreadSeq) || 0;
  const reasonStr = String(reason || '');
  const creative = D.SPEAK_CREATIVE_REASONS.has(reasonStr) || reasonStr.startsWith('cron:');
  const cur = st.speakTicket;
  if (!cur || creative || seq > (Number(cur.seq) || 0)) {
    st.speakTicketSeq = (Number(st.speakTicketSeq) || 0) + 1;
    st.speakTicket = {
      id: st.speakTicketSeq,
      seq,
      used: false,
      usedVia: null,
      usedAt: 0,
      turnId: null,
      creative
    };
    saveSocialV2State();
    D.log('[reserved2] 发放发言配额 #' + st.speakTicket.id + '（' + key + '，seq=' + seq + (creative ? '，创作型' : '') + '，原因=' + reason + '）');
  }
}

/** 当前会话正在进行的 turn 号（同 turn 合法连发要用它）。 */
export function currentTurnIdForKey(key) {
  const sid = D.state.sessions[D.canonicalV2Key(key)];
  if (!sid) return null;
  const t = D.v2CurrentTurnBySession.get(sid);
  return t == null ? null : t;
}

/** 发言前必须过这一道。返回 { ok:true } 或 { ok:false, why, ... }。 */
export function trySpeakV2(key, via) {
  const st = getSocialV2State(key);
  const t = st.speakTicket;
  if (!t) return { ok: true };           // 没有配额（系统消息 / 命令回执）：放行
  if (t.creative) return { ok: true };   // 创作型唤醒不限
  const turnId = currentTurnIdForKey(key);
  if (!t.used) {
    t.used = true;
    t.usedVia = via;
    t.usedAt = Date.now();
    t.turnId = turnId;
    saveSocialV2State();
    D.log('[reserved2] 消费发言配额 #' + t.id + '（' + key + '，经 ' + via + '，turn=' + (turnId == null ? '-' : turnId) + '）');
    return { ok: true };
  }
  // 同一次唤醒 + 同一个 turn 内的多次发送 = 合法连发，放行
  if (turnId != null && t.turnId != null && turnId === t.turnId) return { ok: true };

  // [2026-11-02 修复] turn 已经换人，但配额还绑在旧 turn 上 —— 这是死锁，不是重复发言。
  //
  // 实测（2026-11-02 18:43–18:54，卡了 10 分钟）：
  //   配额 #255 消费时绑的是 turn=1174；Bot-Alpha那轮很长，中途跨到 turn 1175。
  //   于是 1175 !== 1174 → 之后每一次发送都被判 same-wake 整批拦掉（成功 0/n）。
  //   Bot-Alpha只看到"发送失败"，就一路重试，turn 越跑越长（1175 跑到 26 步还在转）。
  //   turn 不结束 → pendingWakeKeys 不清 → 新配额不发 → 永远解不开。
  //   唯一的解药是外部再来一条消息（seq 变大）触发新配额 —— 18:54:16 那次
  //   replyCheck 带来了 seq=1213 才救活。中间烧掉大量 token。
  //   另外它当时说"文字发不出去、表情能发"，正是因为表情不经过这道配额。
  //
  // 语义上：turn 换了说明上一次 agent 循环已经结束，那条配额已经完成使命，
  // 不该继续按"重复发言"来拦。给新 turn 一次发言机会。
  if (turnId != null && t.turnId != null && turnId !== t.turnId) {
    const gapMs = Date.now() - (Number(t.usedAt) || 0);
    if (gapMs >= D.TURN_REBIND_MIN_GAP_MS) {
      const prevTurn = t.turnId;
      t.used = true;
      t.usedVia = via;
      t.usedAt = Date.now();
      t.turnId = turnId;
      st.speakTicketRebinds = (Number(st.speakTicketRebinds) || 0) + 1;
      saveSocialV2State();
      D.log('[reserved2] 发言配额 #' + t.id + ' 跨 turn 重绑（' + key + '，' + prevTurn + ' → ' + turnId
        + '，距上次消费 ' + Math.round(gapMs / 1000) + 's，经 ' + via
        + '，累计重绑 ' + st.speakTicketRebinds + ' 次）');
      return { ok: true };
    }
  }

  // [2026-11-03 23:35 修复] turnId 未知时同样要能重绑，否则桥接一重启她就哑。
  //
  // 实测（23:28–23:30）：连着重启两次桥接后，Bot-Alpha突然发不出消息，
  // 日志连续 8 次「抑制整批重发（same-wake，84~128s）」、每次「成功 0/n 条」。
  // 她那些内容其实是逐条不同的（在点评心情系统的打分机制），不是重复。
  //
  // 根因：`v2CurrentTurnBySession` 是**内存 Map**，只在收到 DSH 事件时填
  // （见 `frame.event.data?.turn` 那处 set）。桥接一重启它就空了，要等下一条
  // 事件才恢复；而 `speakTicket` 是**持久化**的，t.turnId 还是重启前的旧值。
  // 于是 turnId=null：上面"同 turn 连发"和"跨 turn 重绑"两个分支都要求两者
  // 非 null，全进不去，直接落判 same-wake —— 直到下一条事件到达才自愈。
  //
  // 修法：turnId 未知时退化成"只看时间间隔"。同一个 20s 下限照样挡住刷屏。
  if (turnId == null) {
    const gapMs = Date.now() - (Number(t.usedAt) || 0);
    if (gapMs >= D.TURN_REBIND_MIN_GAP_MS) {
      t.used = true;
      t.usedVia = via;
      t.usedAt = Date.now();
      t.turnId = null;
      st.speakTicketRebinds = (Number(st.speakTicketRebinds) || 0) + 1;
      saveSocialV2State();
      D.log('[reserved2] 发言配额 #' + t.id + ' 重绑（turn 未知，距上次消费 '
        + Math.round(gapMs / 1000) + 's，经 ' + via + '，累计重绑 ' + st.speakTicketRebinds + ' 次）');
      return { ok: true };
    }
  }

  return { ok: false, why: 'same-wake', ticketId: t.id, ageMs: Date.now() - (Number(t.usedAt) || 0), dt: Date.now() - (Number(t.usedAt) || 0) };
}

export function logSpeakBlocked(key, via, r, firstText) {
  D.log('↻ 抑制重复发言（配额 #' + r.ticketId + ' 已在 ' + Math.round((r.ageMs || 0) / 1000) + 's 前用过，' + key + '，经 ' + via + '）：' + String(firstText == null ? '' : firstText).slice(0, 30).replace(/\n/g, ' ') + '…');
  D.appendActivity(key + ' 抑制重复发言（配额 #' + r.ticketId + '，经 ' + via + '）');
}

// key -> Set<string>

// 归一化“指定群友发言唤醒”名单：
// - 只保留正整数 QQ 号（字符串形式），拒绝 null/对象/“null”/非法字符等脏数据；
// - 去重并限制最多 20 个，避免唤醒名单无限膨胀/被恶意塞入异常值；
// - undefined/null 都视为“不启用”（空数组）。
export function normalizeSpeakerIdsV2(value) {
  if (value === undefined || value === null) return [];
  const rawList = Array.isArray(value) ? value : String(value).split(/[,，\s]+/);
  const seen = new Set();
  const clean = [];
  for (const v of rawList) {
    const s = String(v ?? '').trim();
    if (!/^[1-9]\d*$/.test(s)) continue;
    if (seen.has(s)) continue;
    seen.add(s);
    clean.push(s);
    if (clean.length >= 20) break;
  }
  return clean;
}

export function defaultWakeConfigV2() {
  const w = D.cfg.socialV2?.wake ?? {};
  const defaultMode = w.defaultMode === 'active' ? 'active' : 'diving';
  const defaultInfinite = w.recommendedDefaultInfinite !== false;
  const recMin = Number(w.recommendedSleepMinMs) || 300000;
  const recMax = Number(w.recommendedSleepMaxMs) || 7200000;
  let finiteMs = recMin + Math.random() * Math.max(0, recMax - recMin);
  const hardMin = Math.max(0, Number(w.sleepMinMs) || 0);
  const hardMax = Number(w.sleepMaxMs) || 0;
  if (hardMin > 0 && finiteMs < hardMin) finiteMs = hardMin;
  if (hardMax > 0 && finiteMs > hardMax) finiteMs = hardMax;
  return {
    mode: defaultMode,
    infinite: defaultInfinite,
    sleepUntil: defaultInfinite ? null : new Date(Date.now() + Math.round(finiteMs)).toISOString(),
    triggers: {
      atMention: w.recommendedAtMention !== false,
      nameMention: w.recommendedNameMention !== false,
      speakerIds: [],
      keywords: Array.isArray(w.recommendedKeywords) ? w.recommendedKeywords.map(String) : [],
      question: w.recommendedQuestion !== false,
      poke: w.recommendedPoke !== false,
      anyMessage: defaultMode === 'active',
      probability: Math.min(1, Math.max(0, Number(w.recommendedProbability) || 0))
    },
    batchWindowMs: Math.max(1000, Number(w.batchWindowMs) || 3500),
    lastWakeAt: 0,
    wakeCount: 0,
    noActionCount: 0,
    confirmedAt: 0,
    confirmedBy: 'default'
  };
}

// 把“仍使用默认唤醒配置”的会话刷新为当前推荐/默认参数。
// 只有 confirmedBy === 'default' 的会话才会被刷新；AI 或管理员显式设置过的（set_wake_config / mark_read）不会被覆盖。
export function refreshDefaultWakeConfigV2(st) {
  if (!st || !st.wakeConfig) return false;
  if (st.wakeConfig.confirmedBy !== 'default') return false;
  const def = defaultWakeConfigV2();
  const old = st.wakeConfig;
  st.wakeConfig = {
    ...def,
    lastWakeAt: old.lastWakeAt || 0,
    wakeCount: old.wakeCount || 0,
    noActionCount: old.noActionCount || 0,
    confirmedAt: old.confirmedAt || 0,
    confirmedBy: 'default'
  };
  return true;
}

// 保存推荐/默认参数后，把所有仍使用默认配置的会话同步到新默认值。
export function refreshAllDefaultWakeConfigsV2() {
  let changed = false;
  for (const st of D.socialV2.conversations.values()) {
    if (refreshDefaultWakeConfigV2(st)) changed = true;
  }
  if (changed) saveSocialV2State();
  return changed;
}

export function hasExplicitEndV2(st) {
  const recent = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
  const last = [...recent].reverse().find((m) => m && !m.isSelf);
  if (!last) return false;
  return D.EXPLICIT_END_RE.test(String(last.tail || last.plain || last.text || ''));
}

export function isSleepingConfigV2(wc) {
  if (!wc) return false;
  if (wc.mode === 'active' || wc.triggers?.anyMessage) return false;
  return true; // diving 且不是 anyMessage 都视为“沉睡/潜水”，需要先观察
}

export function preSleepWaitBlockedV2(st) {
  if (!st) return false;
  const w = D.cfg.socialV2?.wake ?? {};
  if (w.preSleepWaitEnabled === false) return false;
  if (hasExplicitEndV2(st)) return false;
  const waitMs = Math.max(0, Number(w.preSleepWaitMs) || 300000);
  const now = Date.now();
  // 已经连续安静满观察窗口：可以直接设置潜水。
  if ((st.lastIncomingAt || 0) && now - st.lastIncomingAt >= waitMs) return false;
  // 已经完整等过观察窗口且之后没有新消息：放行。
  if (st.preSleepWaitSatisfiedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitSatisfiedAt)) return false;
  // 已经做过一次沉睡前观察（可能等到了新消息并已把新消息返回给 AI），只要 AI 之后没有参与、也没有更新的消息，就允许直接沉睡。
  if (st.preSleepWaitObservedAt && (!st.lastIncomingAt || st.lastIncomingAt <= st.preSleepWaitObservedAt)) return false;
  return true;
}

export function computeWakeSafetyV2(wc) {
  const tr = wc?.triggers || {};
  const hard = wc?.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.question || tr.poke ||
    (Array.isArray(tr.keywords) && tr.keywords.length > 0) ||
    normalizeSpeakerIdsV2(tr.speakerIds).length > 0;
  const timed = !wc?.infinite && wc?.sleepUntil && Date.parse(wc.sleepUntil) > Date.now();
  const soft = Number(tr.probability) > 0;
  const guaranteed = hard || timed || soft;
  const confirmedNum = Number(wc?.confirmedAt);
  const stale = !wc?.confirmedAt || !Number.isFinite(confirmedNum) || Date.now() - confirmedNum > 24 * 60 * 60 * 1000;
  return { hard, timed, soft, guaranteed, stale };
}

// 防“永眠”：检查当前 WakeConfig 是否至少有一个可触发唤醒的途径；没有则重置为默认配置。
// opts.skipSave=true 用于加载状态阶段，避免中途落盘覆盖尚未加载的会话。
export function ensureWakeableV2(st, opts = {}) {
  if (!st || !st.wakeConfig) return;
  const key = opts.key || st.key;
  const wc = st.wakeConfig;
  if (!wc.triggers || typeof wc.triggers !== 'object') wc.triggers = {};
  const tr = wc.triggers;
  // 掉垃圾数据只留有效 QQ 号，避免“null”/对象等脏值被当成可唤醒条件绕过防永眠。
  tr.speakerIds = normalizeSpeakerIdsV2(tr.speakerIds);
  const timed = !wc.infinite && wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) && Date.parse(wc.sleepUntil) > Date.now();
  const wakeable = wc.mode === 'active' || tr.anyMessage || tr.atMention || tr.nameMention || tr.poke ||
    (Array.isArray(tr.keywords) && tr.keywords.length > 0) || tr.question || Number(tr.probability) > 0 ||
    tr.speakerIds.length > 0 || timed;
  if (!wakeable) {
    if (st.sleepTimer) {
      clearTimeout(st.sleepTimer);
      st.sleepTimer = null;
    }
    st.wakeConfig = defaultWakeConfigV2();
    if (!opts.skipSave) saveSocialV2State();
    if (key) setupSleepTimerV2(key);
    D.log(`[reserved2] 唤醒配置无任何触发条件，已重置为默认配置，避免永眠`);
  }
}

export function getSocialV2State(key) {
  // 只允许内部约定的会话 key 格式，并统一成无前导零的正整数形式，防止同一会话分裂成多个状态。
  const canonical = D.canonicalV2Key(key);
  if (!canonical) {
    const err = new Error(`无效的会话 key：${String(key ?? '')}`);
    err.statusCode = 400;
    throw err;
  }
  key = canonical;
  let st = D.socialV2.conversations.get(key);
  if (!st) {
    st = {
      wakeConfig: defaultWakeConfigV2(),
      recentMessages: [],
      unread: [],
      lastWakeReason: '',
      lastAiReplyAt: 0,
      lastActionAt: 0,
      agentToken: crypto.randomBytes(16).toString('hex'),
      bootstrapSent: false,
      wakeTimes: [],
      sendTimes: [],
      stickerCollectTimes: [],
      pendingWakeTimer: null,
      sleepTimer: null,
      replyCheckTimer: null,
      phoneResumeTimer: null,
      proactiveTimer: null,
      lastIncomingAt: 0,
      preSleepWaitSatisfiedAt: 0,
      preSleepWaitObservedAt: 0,
      preSleepWaitAccumMs: 0,
      lastUnreadSeq: 0,
      lastReadThroughSeq: 0,
      speakTicket: null,      // 发言配额：见 issueSpeakTicketV2 / trySpeakV2
      speakTicketSeq: 0,
      modelSeenSeqs: new Set(),
      activeTopics: [],
      pendingThoughts: [],
      activeThreads: [],
      memberImpressions: {},
      rolloverWarmHandoffPending: null,
      proactiveDaily: { date: '', count: 0 }
    };
    D.rememberAgentToken(key, st.agentToken);
    D.socialV2.conversations.set(key, st);
    scheduleProactiveCheckV2(key);
    setupSleepTimerV2(key);
  }
  return st;
}

export function loadSocialV2State() {
  try {
    // 记下读取时刻的文件指纹。加载末尾会统一落盘一次（为了让 ensureWakeableV2
    // 中途的改动不丢），但如果这期间**别的进程**已经写过这个文件，我们手上的
    // 内存态就是旧的 —— 再写回去等于把它那份更新的状态覆盖掉。
    // 这不是假想：日志里出现过两个桥接实例同时启动，第二个实例在加载后立刻回写，
    // 把第一个实例刚更新的读水位/唤醒时间/转发 id 全部退回旧值。
    const fileStamp = (() => {
      try {
        const s = fs.statSync(D.SOCIAL_V2_FILE);
        return `${s.size}:${s.mtimeMs}`;
      } catch {
        return null;
      }
    })();
    const raw = D.readJsonSafe(D.SOCIAL_V2_FILE, null);
    D.socialV2.paused = raw?.paused === true;
    if (raw && typeof raw.conversations === 'object') {
      const seenTokens = new Set();
      for (const [key, val] of Object.entries(raw.conversations)) {
        if (!val || typeof val !== 'object') continue;
        if (!/^(group|private):\d+$/.test(key)) continue;
        const defaultWc = defaultWakeConfigV2();
        let agentToken = String(val.agentToken || crypto.randomBytes(16).toString('hex'));
        if (!agentToken || seenTokens.has(agentToken)) {
          agentToken = crypto.randomBytes(16).toString('hex');
        }
        seenTokens.add(agentToken);
        const st = {
          wakeConfig: {
            ...defaultWc,
            ...(val.wakeConfig ?? {}),
            triggers: { ...defaultWc.triggers, ...((val.wakeConfig?.triggers) ?? {}) }
          },
          recentMessages: Array.isArray(val.recentMessages) ? val.recentMessages : [],
          unread: Array.isArray(val.unread) ? val.unread : [],
          lastWakeReason: String(val.lastWakeReason ?? ''),
          lastAiReplyAt: Number(val.lastAiReplyAt) || 0,
          lastActionAt: Number(val.lastActionAt) || 0,
          agentToken,
          bootstrapSent: !!val.bootstrapSent,
          rolloverWarmHandoffPending: (val.rolloverWarmHandoffPending && typeof val.rolloverWarmHandoffPending === 'object' && Number.isFinite(Number(val.rolloverWarmHandoffPending.at)) && Number(val.rolloverWarmHandoffPending.at) > 0)
            ? { at: Number(val.rolloverWarmHandoffPending.at), oldSessionId: String(val.rolloverWarmHandoffPending.oldSessionId || '') }
            : null,
          proactiveDaily: (val.proactiveDaily && typeof val.proactiveDaily === 'object')
            ? { date: String(val.proactiveDaily.date || ''), count: Math.max(0, Number(val.proactiveDaily.count) || 0) }
            : { date: '', count: 0 },
          wakeTimes: Array.isArray(val.wakeTimes) ? val.wakeTimes : [],
          sendTimes: Array.isArray(val.sendTimes) ? val.sendTimes : [],
          stickerCollectTimes: Array.isArray(val.stickerCollectTimes) ? val.stickerCollectTimes : [],
          pendingWakeTimer: null,
          sleepTimer: null,
          replyCheckTimer: null,
          phoneResumeTimer: null,
          proactiveTimer: null,
          lastIncomingAt: Number(val.lastIncomingAt) || 0,
          preSleepWaitSatisfiedAt: Number(val.preSleepWaitSatisfiedAt) || 0,
          preSleepWaitObservedAt: Number(val.preSleepWaitObservedAt) || 0,
          preSleepWaitAccumMs: Number(val.preSleepWaitAccumMs) || 0,
          lastUnreadSeq: Number(val.lastUnreadSeq) || 0,
          // 【视觉内联游标】记录"已经内联到哪条 seq"，避免每次唤醒都把同一条表情包重复塞进去。
          // 老状态文件没有这个字段时，起点取 lastUnreadSeq —— 从"现在"开始算，不回补历史。
          lastVisionInlineSeq: Number.isSafeInteger(val.lastVisionInlineSeq)
            ? Math.max(0, val.lastVisionInlineSeq)
            : (Number(val.lastUnreadSeq) || 0),
          lastReadThroughSeq: Number.isSafeInteger(val.lastReadThroughSeq) && val.lastReadThroughSeq >= 0
            ? Math.min(val.lastReadThroughSeq, Number(val.lastUnreadSeq) || 0) : 0,
          // 【发言配额】持久化：重启后不能把「这次唤醒已经说过话」忘掉，
          // 否则重启窗口内的重复发言会漏拦。旧状态文件没有该字段时按 null 处理（=不限）。
          speakTicket: (val.speakTicket && typeof val.speakTicket === 'object')
            ? {
                id: Number(val.speakTicket.id) || 0,
                seq: Number(val.speakTicket.seq) || 0,
                used: !!val.speakTicket.used,
                usedVia: val.speakTicket.usedVia || null,
                usedAt: Number(val.speakTicket.usedAt) || 0,
                turnId: val.speakTicket.turnId == null ? null : val.speakTicket.turnId,
                creative: !!val.speakTicket.creative,
              }
            : null,
          speakTicketSeq: Number(val.speakTicketSeq) || 0,
          modelSeenSeqs: new Set(),
          activeTopics: Array.isArray(val.activeTopics) ? val.activeTopics : [],
          pendingThoughts: sanitizePendingThoughtsV2(val.pendingThoughts),
          activeThreads: Array.isArray(val.activeThreads)
            ? val.activeThreads
                .filter((t) => t && typeof t.text === 'string' && t.text.trim())
                .map((t) => ({
                  id: String(t.id || '').trim() || `th-${crypto.randomBytes(3).toString('hex')}`,
                  text: String(t.text).slice(0, 200),
                  status: ['open', 'done', 'dropped'].includes(t.status) ? t.status : 'open',
                  dueAt: Number.isFinite(Number(t.dueAt)) ? Number(t.dueAt) : undefined,
                  followUpCount: Math.max(0, Math.min(MAX_THREAD_FOLLOW_UPS, Math.floor(Number(t.followUpCount) || 0))),
                  maxFollowUps: Math.max(1, Math.min(MAX_THREAD_FOLLOW_UPS, Math.floor(Number(t.maxFollowUps) || MAX_THREAD_FOLLOW_UPS))),
                  createdAt: Number(t.createdAt) || Date.now(),
                  lastFollowUpAt: Number(t.lastFollowUpAt) || 0
                }))
                .slice(-MAX_ACTIVE_THREADS)
            : [],
          // 【待办任务】加载时归一化：丢弃无文本项，非法 status 一律视为 pending
          pendingTasks: Array.isArray(val.pendingTasks)
            ? val.pendingTasks
                .filter((t) => t && typeof t.text === 'string' && t.text.trim())
                .map((t) => ({
                  text: String(t.text).slice(0, 200),
                  dueAt: Number.isFinite(Number(t.dueAt)) ? Number(t.dueAt) : undefined,
                  status: ['pending', 'done', 'cancelled'].includes(t.status) ? t.status : 'pending',
                  createdAt: Number(t.createdAt) || Date.now(),
                  doneAt: Number(t.doneAt) || undefined,
                  note: t.note ? String(t.note).slice(0, 200) : '',
                }))
            : [],
          memberImpressions: (() => {
            const rawImp = (val.memberImpressions && typeof val.memberImpressions === 'object') ? val.memberImpressions : {};
            const clean = {};
            for (const [k, v] of Object.entries(rawImp)) {
              if (['__proto__', 'constructor', 'prototype'].includes(k)) continue;
              clean[k] = v;
            }
            return clean;
          })()
        };
        // 旧状态/异常状态里的指定成员名单也统一归一化，防止“null”/非法值污染。
        if (st.wakeConfig?.triggers && typeof st.wakeConfig.triggers === 'object') {
          st.wakeConfig.triggers.speakerIds = normalizeSpeakerIdsV2(st.wakeConfig.triggers.speakerIds);
          if (key.startsWith('private:')) st.wakeConfig.triggers.speakerIds = [];
        }
        // 仍使用默认唤醒配置的会话，在重启加载时同步到当前推荐/默认参数。
        refreshDefaultWakeConfigV2(st);
        D.rememberAgentToken(key, st.agentToken);
        D.socialV2.conversations.set(key, st);
        // 重启后从已持久化的消息与 seenForwardIds 字段重建“本会话见过的 forward id”
        {
          const rebuilt = new Set();
          if (Array.isArray(val.seenForwardIds)) {
            for (const fid of val.seenForwardIds) {
              const safe = sanitizeForwardId(fid);
              if (safe) rebuilt.add(safe);
            }
          }
          for (const m of [...(st.recentMessages || []), ...(st.unread || [])]) {
            if (Array.isArray(m?.forwardIds)) {
              for (const fid of m.forwardIds) {
                const safe = sanitizeForwardId(fid);
                if (safe) rebuilt.add(safe);
              }
            }
          }
          if (rebuilt.size) D.seenForwardIds.set(key, rebuilt);
        }
        ensureWakeableV2(st, { skipSave: true, key });
        scheduleProactiveCheckV2(key);
      }
      // 加载阶段统一落盘一次，避免 ensureWakeableV2 中途写盘覆盖未加载会话。
      // 但只有在文件仍是「我们读到的那一份」时才写：否则说明有另一个进程写过它，
      // 我们手里的内存态已经过时，回写会静默吞掉对方的新数据。
      const nowStamp = (() => {
        try {
          const s = fs.statSync(D.SOCIAL_V2_FILE);
          return `${s.size}:${s.mtimeMs}`;
        } catch {
          return null;
        }
      })();
      if (fileStamp !== null && nowStamp !== null && fileStamp !== nowStamp) {
        D.log('⚠️ state/social-v2.json 在本次加载期间被其它进程改写，跳过回写以免覆盖更新的状态（是否误开了第二个桥接实例？）');
      } else {
        saveSocialV2State();
      }
    }
  } catch (error) {
    D.log('读取 socialV2 状态失败:', error?.message ?? error);
  }
}

/** 未完成任务永不因数量被删除；完成/取消历史按时间各留 20 条。 */
export function prunePendingTaskHistory(st) {
  if (!st || !Array.isArray(st.pendingTasks)) return;
  const pending = st.pendingTasks.filter((t) => t && t.status === 'pending');
  const done = st.pendingTasks.filter((t) => t && t.status === 'done')
    .sort((a, b) => (Number(a.doneAt) || Number(a.createdAt) || 0) - (Number(b.doneAt) || Number(b.createdAt) || 0)).slice(-20);
  const cancelled = st.pendingTasks.filter((t) => t && t.status === 'cancelled')
    .sort((a, b) => (Number(a.doneAt) || Number(a.createdAt) || 0) - (Number(b.doneAt) || Number(b.createdAt) || 0)).slice(-20);
  st.pendingTasks = [...pending, ...done, ...cancelled];
}

export function saveSocialV2State() {
  if (socialSaveTimer) clearTimeout(socialSaveTimer);
  socialSaveTimer = null;
  socialSavePending = false;
  try {
    const obj = { paused: D.socialV2.paused, conversations: Object.create(null) };
    for (const [key, st] of D.socialV2.conversations) {
      obj.conversations[key] = {
        wakeConfig: st.wakeConfig,
        recentMessages: st.recentMessages.slice(-200),
        unread: st.unread.slice(-100),
        lastWakeReason: st.lastWakeReason,
        lastAiReplyAt: st.lastAiReplyAt,
        lastActionAt: st.lastActionAt,
        agentToken: st.agentToken,
        bootstrapSent: st.bootstrapSent,
        rolloverWarmHandoffPending: hasActiveRolloverHandoffV2(st) ? st.rolloverWarmHandoffPending : null,
        proactiveDaily: (st.proactiveDaily && typeof st.proactiveDaily === 'object')
          ? { date: String(st.proactiveDaily.date || ''), count: Math.max(0, Number(st.proactiveDaily.count) || 0) }
          : { date: '', count: 0 },
        wakeTimes: st.wakeTimes.slice(-200),
        sendTimes: st.sendTimes.slice(-500),
        stickerCollectTimes: Array.isArray(st.stickerCollectTimes) ? st.stickerCollectTimes.slice(-500) : [],
        lastIncomingAt: st.lastIncomingAt || 0,
        preSleepWaitSatisfiedAt: st.preSleepWaitSatisfiedAt || 0,
        preSleepWaitObservedAt: st.preSleepWaitObservedAt || 0,
        preSleepWaitAccumMs: st.preSleepWaitAccumMs || 0,
        lastUnreadSeq: st.lastUnreadSeq || 0,
        lastVisionInlineSeq: st.lastVisionInlineSeq || 0,
        lastReadThroughSeq: st.lastReadThroughSeq || 0,
        // 【发言配额】一次唤醒 = 一张 ticket；重启不清，避免重启窗口内重复发言
        speakTicket: st.speakTicket || null,
        speakTicketSeq: Number(st.speakTicketSeq) || 0,
        activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-50) : [],
        pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.slice(-50) : [],
        activeThreads: (() => {
          if (!Array.isArray(st.activeThreads)) return [];
          gcActiveThreadsV2(st.activeThreads);
          const open = st.activeThreads.filter((t) => t && t.status === 'open');
          const closed = st.activeThreads.filter((t) => t && t.status !== 'open');
          const keptOpen = open.length > MAX_ACTIVE_THREADS ? open.slice(-MAX_ACTIVE_THREADS) : open;
          const keepClosed = Math.max(0, MAX_ACTIVE_THREADS - keptOpen.length);
          return [...keptOpen, ...(keepClosed > 0 ? closed.slice(-keepClosed) : [])];
        })(),
        memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
        // 【待办任务】pending 全留；完成/取消分类各留最近 20 条，互不挤占。
        pendingTasks: (() => {
          if (!Array.isArray(st.pendingTasks)) return [];
          const pending = st.pendingTasks.filter((t) => t && t.status === 'pending');
          const history = (status) => st.pendingTasks.filter((t) => t && t.status === status)
            .sort((a, b) => (Number(a.doneAt) || Number(a.createdAt) || 0) - (Number(b.doneAt) || Number(b.createdAt) || 0)).slice(-20);
          return [...pending, ...history('done'), ...history('cancelled')];
        })(),
        seenForwardIds: Array.from(D.seenForwardIds.get(key) || []).slice(-1000)
      };
    }
    D.atomicWriteJson(D.SOCIAL_V2_FILE, obj, { compact: true });
    socialSavePending = false;
  } catch (error) {
    socialSavePending = true;
    D.log('保存 socialV2 状态失败:', error?.message ?? error);
    scheduleSocialV2StateSave(1000);
  }
}

export function formatParticipationV2(st) {
  if (!st) return '';
  const now = Date.now();
  const hour = 60 * 60 * 1000;
  const fiveMin = 5 * 60 * 1000;
  const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
  const aiCount = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < hour).length;
  const otherCount = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < hour).length;
  if (!aiCount && !otherCount) return '';
  const fiveMinOthers = recent.filter((m) => m && !m.isSelf && now - (Number(m.time) || 0) < fiveMin);
  const activeSenders = new Set(fiveMinOthers.map((m) => m && (m.sender || m.user_id || '?'))).size;
  const directUnread = Array.isArray(st.unread) ? st.unread.filter((m) => m && D.isDirectedAtAi(String(m.plain || m.text || ''))).length : 0;
  const lastAiGap = now - (Number(st.lastAiReplyAt) || 0);
  const recentAi2m = recent.filter((m) => m && m.isSelf && now - (Number(m.time) || 0) < 2 * 60 * 1000).length;
  let hint = '';
  if (directUnread > 0) {
    hint = '有人直接找你，优先回应；其余热闹可以挑着参与。';
  } else if (recentAi2m >= 2) {
    hint = '你刚刚已经连回过好几次了，这轮可以少说，但别直接消失；有值得接的仍要自然接一句。';
  } else if (lastAiGap < 120000) {
    hint = '你刚说过话，先听一会儿；有能接住的话再自然接，不用硬等点名。';
  } else if (aiCount >= 5) {
    hint = '你最近发言偏多，这轮可以少说，但遇到真正想说的仍主动说。';
  } else if (fiveMinOthers.length >= 10 || (fiveMinOthers.length >= 6 && activeSenders >= 3)) {
    hint = `群聊正热（近5分钟${fiveMinOthers.length}条${activeSenders ? `/${activeSenders}人` : ''}在聊），不用逐条关注；挑最值得接的一句主动参与，插不上再潜水。`;
  } else if (otherCount >= 10 && aiCount === 0) {
    hint = '群聊很热闹但没叫你，可以插一句有趣的，或只看不说。';
  } else if (otherCount < 3 && aiCount > 0) {
    hint = '群聊有点冷，不要一个人撑场；但有想法时仍可主动抛一句。';
  } else if (aiCount <= 1 && otherCount >= 10) {
    hint = '这轮可以简短接一句，别潜水；挑一个点参与。';
  }
  const burstText = fiveMinOthers.length ? `；近5分钟群聊 ${fiveMinOthers.length} 条${activeSenders ? `/${activeSenders}人` : ''}` : '';
  return `【参与度参考】你最近 1 小时发言 ${aiCount} 次，群友发言 ${otherCount} 条${burstText}。${hint}`;
}

export function suggestQuietMsV2(st) {
  const defaultMs = Number(D.cfg.socialV2?.wait?.defaultQuietMs) || 8000;
  if (!st) return defaultMs;
  const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
  const last = [...recent].reverse().find((m) => m && !m.isSelf);
  if (!last) return defaultMs;
  const text = String(last.tail || last.plain || last.text || '').trim();
  if (looksLikeUnfinished(text)) return 12000;
  const burst = recent.filter((m) => m && !m.isSelf && Date.now() - Number(m.time || 0) < 15000).length;
  if (burst >= 3) return 12000;
  return defaultMs;
}

/**
 * 【你不在的时候】—— 她潜水/睡着期间发生了什么。
 *
 * 2026-11-07 她自己提的需求，原话：
 *   「我睡着的时候发生的事，醒来只能看到一屏消息，中间谁在聊什么、气氛怎么变的，
 *    都摸不着。给我一句「我不在的时候发生了什么」就够了。」
 *
 * 她的**验收标准只有三条**，这个函数就是为了刚好卡在这三条上：
 *   1) 不超过三行
 *   2) 带她自己的话（她要看到自己说过什么，否则会以为自己整段缺席）
 *   3) 别多塞（不做摘要、不做情绪分析、不罗列全部消息）
 *
 * 数据来源：st.recentMessages —— 收消息就写盘，**睡着时照样累积**，
 * 所以这段能覆盖她没看的那一截。窗口取 lastReadThroughSeq（上次收尾看到的位置）
 * 之后的部分；若没有这个 seq（旧状态），退化成「最近 6 条里非自己的」。
 *
 * 为什么不做模型摘要：她明确说「别多塞」。规则拼装零延迟零费用，
 * 而且她要的是「知道发生了什么」，不是「听别人总结发生了什么事」。
 */
export function formatAwayV2(st) {
  if (!st) return '';
  const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
  if (!recent.length) return '';
  const readThrough = Number(st.lastReadThroughSeq) || 0;
  // 她不在的那一段：读位之后的所有消息。读位不存在时只看最近一小段，别把整天倒给她。
  //
  // ⚠️ 2026-11-07 实测：**她自己发的消息没有 seq**（只有收到的消息才带，100 条里 63 条缺）。
  // 所以不能只按 seq 切，否则她说完话去潜水、对方再来消息时，那截会被她自己
  // 的无 seq 消息挡住。这里两路判定：有 seq 的比 seq，没 seq 的用时间兜底，
  // 且必须晚于「读位那条消息」的时间。
  let window;
  if (readThrough > 0) {
    const cutMsg = recent.find((m) => m && Number(m.seq) === readThrough);
    // ⚠️ 读位可能指向一条**已滚出 recent 窗口**的旧消息（实测踩到过）。
    // 这时 cutMsg 找不到 → cutTime=0 → 无 seq 的消息（也就是**她自己的话**）
    // 全被 filter 丢掉，窗口只剩对方的消息，"带我自己的话"这条验收直接失败。
    // 所以找不到读位时就别硬切：整段都当作"她不在的那一截"。
    if (!cutMsg) {
      window = recent.slice(Math.max(0, recent.length - 40));
    } else {
      const cutTime = Number(cutMsg.time) || 0;
      window = recent.filter((m) => {
        if (!m) return false;
        const seq = Number(m.seq);
        if (Number.isFinite(seq) && seq > 0) return seq > readThrough;
        // 她自己发的消息没有 seq —— 用时间兜底，必须晚于读位那条
        return cutTime > 0 && Number(m.time) > cutTime;
      });
    }
  } else {
    window = recent.slice(-6);
  }
  if (!window.length) return '';
  // 只有零星一两条就别占地方了 —— 那正是「别多塞」。
  if (window.length < 2) return '';

  const mine = window.filter((m) => m && m.isSelf);
  const theirs = window.filter((m) => m && !m.isSelf);
  if (!theirs.length) return '';

  // ⚠️ 去重：唤醒时 packet.messages 已经把**未读**（最多 wakeMessageLimit 条）
  // 直接内联给她了。所以这里不能再复述同一批，否则她会看到同一句话两次，
  // 那正好违反她说的「别多塞」。
  //
  // 第一版按「窗口长度 > 内联额度」估算漏了多少 —— **错的**（实测踩到）：
  // 读位那条若已滚出切片范围，cutTime 会退化成 0，无 seq 的消息被整段丢掉，
  // window 只剩 10 条，比内联额度还小，于是判定"没漏东西"、静默返回空。
  // 改成按**身份**去重：凡是在 st.unread 里的，就是会被内联的那批，排除掉。
  const unreadMsgs = Array.isArray(st.unread) ? st.unread : [];
  const isInlined = (m) => {
    if (!m) return false;
    return unreadMsgs.some((u) => {
      if (!u) return false;
      if (u.messageId && m.messageId && String(u.messageId) === String(m.messageId)) return true;
      if (Number.isSafeInteger(Number(u.seq)) && Number.isSafeInteger(Number(m.seq))
          && Number(u.seq) > 0 && Number(u.seq) === Number(m.seq)) return true;
      return false;
    });
  };
  const hiddenFromWake = window.filter((m) => !isInlined(m));
  const hiddenTheirs = hiddenFromWake.filter((m) => m && !m.isSelf);
  // 漏的全是她自己的话就不必提醒（她本来就知道自己说过什么）。
  if (hiddenTheirs.length < 1) return '';
  // 只有零星一两条也别占位 —— 「别多塞」。
  if (hiddenFromWake.length < 2) return '';

  const wT0 = Number(hiddenFromWake[0].time) || 0;
  const wT1 = Number(hiddenFromWake[hiddenFromWake.length - 1].time) || 0;
  const hhmm = (t) => {
    const d = new Date(t);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const clean = (m) => truncateText(String(m.plain || m.text || '').replace(/\s+/g, ' ').trim(), 40);

  // 第 1 行：缺口有多大 + 总量提示（让她知道"还有这么多条没给你"）
  const spanMin = Math.max(1, Math.round((wT1 - wT0) / 60000));
  const spanText = spanMin >= 60
    ? `${Math.floor(spanMin / 60)} 小时 ${spanMin % 60} 分`
    : `${spanMin} 分钟`;
  const lines = [
    `【你不在的时候】${hhmm(wT0)}–${hhmm(wT1)} 还有 ${hiddenFromWake.length} 条没给你（${spanText}），其中 ${hiddenTheirs.length} 条是他说的`,
  ];

  // 第 2 行：他说的最关键两句 —— 取**第一句**和**最后一句**，中间省略。
  // 首 = 话题从哪起，尾 = 现在推进到哪。这正是她要的"谁在聊什么、气氛怎么变的"。
  const pick = hiddenTheirs.length <= 2
    ? hiddenTheirs
    : [hiddenTheirs[0], hiddenTheirs[hiddenTheirs.length - 1]];
  lines.push('· ' + pick.map((m) => `${hhmm(Number(m.time) || 0)} ${String(m.sender || '他')}：${clean(m)}`).join(' ｜ '));

  // 第 3 行：她自己的话（她的验收第 2 条）。没有就不出现这行，不留空壳。
  const hiddenMine = hiddenFromWake.filter((m) => m.isSelf);
  if (hiddenMine.length) {
    const lastMine = hiddenMine[hiddenMine.length - 1];
    lines.push(`· 你当时说：${clean(lastMine)}${hiddenMine.length > 1 ? `（这一截里 ${hiddenMine.length} 条）` : ''}`);
  }

  // 硬保证三行。
  return lines.slice(0, 3).join('\n');
}

const ACTIVE_TOPIC_TTL_MS = 24 * 60 * 60 * 1000;
const ACTIVE_TOPIC_MAX_AGE_MS = 72 * 60 * 60 * 1000;

function isActiveTopicFresh(t, now = Date.now()) {
  if (!t || !t.text) return false;
  if (t.lastMentionAt && now - Number(t.lastMentionAt) >= ACTIVE_TOPIC_TTL_MS) return false;
  if (t.createdAt && now - Number(t.createdAt) >= ACTIVE_TOPIC_MAX_AGE_MS) return false;
  return true;
}

export function normalizePendingThoughtExpiresAtV2(rawExpiresAtMs, { now = Date.now(), defaultTtlMs = 2 * 60 * 60 * 1000, maxTtlMs = 30 * 24 * 60 * 60 * 1000 } = {}) {
  const n = Number(rawExpiresAtMs);
  if (!Number.isFinite(n) || n <= 0) return now + defaultTtlMs;
  const oneYearMs = 365 * 24 * 60 * 60 * 1000;
  if (n > 1e11) {
    if (n > now + oneYearMs) return now + Math.min(24 * 60 * 60 * 1000, maxTtlMs);
    return Math.min(n, now + maxTtlMs);
  }
  return now + Math.min(n, maxTtlMs);
}

export function sanitizePendingThoughtsV2(list, now = Date.now()) {
  if (!Array.isArray(list)) return [];
  const oneYearMs = 365 * 24 * 60 * 60 * 1000;
  const oneDayMs = 24 * 60 * 60 * 1000;
  const out = [];
  for (const item of list) {
    if (!item || typeof item.text !== 'string' || !item.text.trim()) continue;
    let next = item;
    const exp = Number(item.expiresAt);
    if (item.expiresAt !== undefined && item.expiresAt !== null && Number.isFinite(exp) && exp > now + oneYearMs) {
      const created = Number(item.createdAt);
      const repairedExp = (Number.isFinite(created) && created > 0 ? created : now) + oneDayMs;
      next = { ...item, expiresAt: repairedExp };
    }
    if (!next.expiresAt || now < Number(next.expiresAt)) {
      out.push(next);
    }
  }
  return out;
}

export function formatMemoryV2(st) {
  if (!st) return '';
  const now = Date.now();
  const lines = [];
  const topics = Array.isArray(st.activeTopics)
    ? st.activeTopics.filter((t) => isActiveTopicFresh(t, now))
    : [];
  if (topics.length) {
    lines.push('【进行中的话题】');
    for (const t of topics.slice(-3)) {
      const ago = t.lastMentionAt ? Math.round((now - Number(t.lastMentionAt)) / 60000) : 0;
      const stale = t.lastMentionAt && now - Number(t.lastMentionAt) > 2 * 60 * 60 * 1000 ? '（已搁置）' : '';
      const q = t.pendingQuestion ? `；待追问：${truncateText(String(t.pendingQuestion), 80)}` : '';
      lines.push(`- ${truncateText(String(t.text), 140)}${stale}（${ago > 0 ? ago + '分钟前' : '刚刚'}）${q}`);
    }
  }
  const thoughts = sanitizePendingThoughtsV2(st.pendingThoughts, now);
  if (thoughts.length) {
    lines.push('【你想说但还没说的】');
    for (const t of thoughts.slice(-3)) {
      const mot = t.motivation ? `（${truncateText(String(t.motivation), 40)}）` : '';
      lines.push(`- ${truncateText(String(t.text), 140)}${mot}`);
    }
  }
  const impressions = st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {};
  const names = Object.keys(impressions);
  if (names.length) {
    lines.push('【对群友的印象】');
    for (const name of names.slice(-10)) {
      const im = impressions[name] || {};
      const traits = Array.isArray(im.traits) ? im.traits : [];
      lines.push(`- ${name}：${traits.length ? traits.join('、') : '暂无记录'}（互动 ${Number(im.interactionCount) || 0} 次）`);
    }
  }
  // 【待办任务】—— 提醒/承诺类，带执行状态，与「话题」分开存放。
  // 让 AI 能区分「我答应过要提醒他」和「我们聊到哪了」，并在兑现后标掉。
  const tasks = Array.isArray(st.pendingTasks) ? st.pendingTasks.filter((t) => t && t.text && t.status !== 'done' && t.status !== 'cancelled') : [];
  if (tasks.length) {
    lines.push('【待办任务（你答应过的事）】');
    for (const t of tasks.slice(-10)) {
      const due = t.dueAt ? (formatMessageTimeText(Number(t.dueAt), now) || new Date(Number(t.dueAt)).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })) : '未指定时间';
      const late = t.dueAt && now > Number(t.dueAt) ? '（已过期，尽快兑现或说明）' : '';
      lines.push(`- [${t.status || 'pending'}] ${t.text}　到期 ${due}${late}`);
    }
  }
  const threads = Array.isArray(st.activeThreads) ? st.activeThreads.filter((t) => t && t.text && t.status === 'open') : [];
  if (threads.length) {
    lines.push('【待跟进线索】');
    for (const th of threads.slice(-MAX_ACTIVE_THREADS)) {
      const dueTxt = th.dueAt ? `　建议跟进 ${formatMessageTimeText(Number(th.dueAt), now) || new Date(Number(th.dueAt)).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}` : '';
      lines.push(`- [${th.id}] ${th.text}（已跟进 ${Number(th.followUpCount) || 0}/${Number(th.maxFollowUps) || MAX_THREAD_FOLLOW_UPS}）${dueTxt}`);
    }
  }
  return lines.join('\n');
}

export function appendMemoryV2(st, category, content, extra = {}) {
  if (!st) return;
  const text = D.redactKnownTokensOnly(String(content ?? '')).trim();
  const cat = String(category || '').trim();
  // 轻量清理：过期想法移除（兼顾修复异常超远过期时间戳）；超过 24h 未提起的话题移除（避免无限膨胀）。
  const now = Date.now();
  if (Array.isArray(st.pendingThoughts)) {
    st.pendingThoughts = sanitizePendingThoughtsV2(st.pendingThoughts, now);
  }
  if (Array.isArray(st.activeTopics)) {
    st.activeTopics = st.activeTopics.filter((t) => isActiveTopicFresh(t, now));
  }
  if (cat === 'activeTopic' && text) {
    if (!Array.isArray(st.activeTopics)) st.activeTopics = [];
    const now = Date.now();
    const existing = st.activeTopics.find((t) => t && String(t.text || '') === text);
    if (existing) {
      existing.lastMentionAt = now;
      if (!existing.createdAt) existing.createdAt = now;
      if (Array.isArray(extra.participants)) {
        const set = new Set([...(existing.participants || []), ...extra.participants.map((p) => D.redactKnownTokensOnly(String(p)))]);
        existing.participants = [...set].slice(0, 10);
      }
      if (extra.pendingQuestion) existing.pendingQuestion = truncateText(D.redactKnownTokensOnly(String(extra.pendingQuestion)), 200);
    } else {
      st.activeTopics.push({
        text: truncateText(text, 200),
        createdAt: now,
        lastMentionAt: now,
        participants: Array.isArray(extra.participants) ? extra.participants.map((p) => D.redactKnownTokensOnly(String(p))).slice(0, 10) : [],
        pendingQuestion: D.redactKnownTokensOnly(String(extra.pendingQuestion || '')).slice(0, 200)
      });
    }
    if (st.activeTopics.length > 20) st.activeTopics.splice(0, st.activeTopics.length - 20);
  } else if (cat === 'pendingThought' && text) {
    if (!Array.isArray(st.pendingThoughts)) st.pendingThoughts = [];
    const source = extra.source ? String(extra.source).trim().slice(0, 32) : '';
    const nextExpiresAt = normalizePendingThoughtExpiresAtV2(extra.expiresAtMs, { now });
    const existing = st.pendingThoughts.find((t) => t && String(t.text || '') === text);
    if (existing) {
      existing.createdAt = now;
      existing.expiresAt = nextExpiresAt;
      if (extra.motivation) existing.motivation = D.redactKnownTokensOnly(String(extra.motivation)).slice(0, 50);
      if (source) existing.source = source;
    } else {
      const entry = {
        text: text.slice(0, 200),
        createdAt: now,
        expiresAt: nextExpiresAt,
        motivation: D.redactKnownTokensOnly(String(extra.motivation || 'curiosity')).slice(0, 50)
      };
      if (source) entry.source = source;
      st.pendingThoughts.push(entry);
    }
    const maxSourceItems = Number(extra.maxSourceItems);
    if (source && Number.isFinite(maxSourceItems) && maxSourceItems > 0) {
      const limitForSource = Math.floor(maxSourceItems);
      let matched = st.pendingThoughts.filter((t) => t && t.source === source).length;
      if (matched > limitForSource) {
        const nextList = [];
        for (const item of st.pendingThoughts) {
          if (item && item.source === source && matched > limitForSource) {
            matched -= 1;
            continue;
          }
          nextList.push(item);
        }
        st.pendingThoughts = nextList;
      }
    }
    if (st.pendingThoughts.length > 20) st.pendingThoughts.splice(0, st.pendingThoughts.length - 20);
  } else if (cat === 'memberImpression') {
    const target = String(extra.target || '').trim();
    if (!target || ['__proto__', 'constructor', 'prototype'].includes(target)) return;
    if (!st.memberImpressions || typeof st.memberImpressions !== 'object') st.memberImpressions = {};
    const old = st.memberImpressions[target] || {};
    const traits = Array.isArray(old.traits) ? old.traits.slice(0, 10) : [];
    if (text && !traits.includes(text.slice(0, 50))) traits.push(text.slice(0, 50));
    st.memberImpressions[target] = {
      traits,
      interactionCount: (Number(old.interactionCount) || 0) + 1,
      lastSeenAt: Date.now()
    };
    const impressionEntries = Object.entries(st.memberImpressions);
    if (impressionEntries.length > 50) {
      impressionEntries.sort((a, b) => (Number(a[1]?.lastSeenAt) || 0) - (Number(b[1]?.lastSeenAt) || 0));
      for (let i = 0; i < impressionEntries.length - 50; i++) {
        delete st.memberImpressions[impressionEntries[i][0]];
      }
    }
  } else if (cat === 'pendingTask' && text) {
    // 【待办任务】提醒/承诺类，带执行状态。
    //
    // 为什么单开一类：实测（2026-10-14）「两点提醒」这类承诺没有任何落点——
    // 只有 sleepUntil 一个字段承载定时，且没有「这个提醒说没说过」的记录，
    // 于是 AI 无法区分「我答应了要提醒他」与「我们聊到哪了」，
    // 也无法在兑现后标记完成（它只能说一句「我睡过头了」）。
    //
    // 字段：text(任务原文) / dueAt(到期毫秒，可选) / status(pending|done|cancelled)
    //      / createdAt / doneAt / note(兑现说明)
    if (!Array.isArray(st.pendingTasks)) st.pendingTasks = [];
    const existing = st.pendingTasks.find((t) => t && String(t.text || '') === text && t.status !== 'done' && t.status !== 'cancelled');
    const dueRaw = extra.dueAt ?? extra.dueAtMs;
    let dueAt;
    if (dueRaw !== undefined && dueRaw !== null && dueRaw !== '') {
      // 接受 ISO 字符串或毫秒时间戳
      const asNum = Number(dueRaw);
      dueAt = Number.isFinite(asNum) && asNum > 1e11 ? asNum : Date.parse(String(dueRaw));
      if (!Number.isFinite(dueAt)) dueAt = undefined;
    }
    if (existing) {
      existing.createdAt = existing.createdAt || Date.now();
      if (dueAt !== undefined) existing.dueAt = dueAt;
      existing.status = 'pending';
      if (extra.note) existing.note = D.redactKnownTokensOnly(String(extra.note)).slice(0, 200);
    } else {
      st.pendingTasks.push({
        text: truncateText(text, 200),
        dueAt,
        status: 'pending',
        createdAt: Date.now(),
        note: extra.note ? D.redactKnownTokensOnly(String(extra.note)).slice(0, 200) : ''
      });
    }
    // 未兑现的承诺不按数量淘汰；只清理已完成/已取消历史。
    // 之前的 .slice(-50) 会把最老的 pending 直接丢掉，持久化 .slice(-80) 又会再丢一次。
    prunePendingTaskHistory(st);
  } else if (cat === 'activeThread' && text) {
    if (!Array.isArray(st.activeThreads)) st.activeThreads = [];
    const rawId = String(extra.id ?? '').trim();
    const existing = st.activeThreads.find((t) => t && ((rawId && t.id === rawId) || String(t.text || '') === text));
    const dueRaw = extra.dueAt ?? extra.dueAtMs;
    let dueAt;
    if (dueRaw !== undefined && dueRaw !== null && dueRaw !== '') {
      const asNum = Number(dueRaw);
      dueAt = Number.isFinite(asNum) && asNum > 1e11 ? asNum : Date.parse(String(dueRaw));
      if (!Number.isFinite(dueAt)) dueAt = undefined;
    }
    const maxFollowUps = Math.max(1, Math.min(MAX_THREAD_FOLLOW_UPS, Math.floor(Number(extra.maxFollowUps) || MAX_THREAD_FOLLOW_UPS)));
    const nextStatus = ['open', 'done', 'dropped'].includes(String(extra.status || '')) ? String(extra.status) : 'open';
    if (existing) {
      existing.text = truncateText(text, 200);
      if (dueAt !== undefined) existing.dueAt = dueAt;
      existing.maxFollowUps = maxFollowUps;
      existing.status = nextStatus;
    } else {
      st.activeThreads.push({
        id: rawId || `th-${crypto.randomBytes(3).toString('hex')}`,
        text: truncateText(text, 200),
        status: nextStatus,
        dueAt,
        followUpCount: 0,
        maxFollowUps,
        createdAt: Date.now(),
        lastFollowUpAt: 0
      });
    }
    if (st.activeThreads.length > MAX_ACTIVE_THREADS) {
      const open = st.activeThreads.filter((t) => t && t.status === 'open');
      const closed = st.activeThreads.filter((t) => t && t.status !== 'open');
      const keptOpen = open.length > MAX_ACTIVE_THREADS ? open.slice(-MAX_ACTIVE_THREADS) : open;
      const keepClosed = Math.max(0, MAX_ACTIVE_THREADS - keptOpen.length);
      st.activeThreads = [
        ...keptOpen,
        ...(keepClosed > 0 ? closed.slice(-keepClosed) : [])
      ];
    }
  }
  saveSocialV2State();
}

/** 自动将已用尽跟进次数或过期超过 7 天的 open 线索收口为 done，避免长期占坑。 */
export function gcActiveThreadsV2(threads, nowMs = Date.now()) {
  if (!Array.isArray(threads)) return 0;
  let expired = 0;
  for (const t of threads) {
    if (!t || t.status !== 'open') continue;
    const maxF = Number(t.maxFollowUps) || MAX_THREAD_FOLLOW_UPS;
    const count = Number(t.followUpCount) || 0;
    const anchor = Number(t.dueAt) || Number(t.createdAt) || 0;
    const stale = anchor > 0 && nowMs - anchor > 7 * 86400_000;
    if (count >= maxF || stale) {
      t.status = 'done';
      expired += 1;
    }
  }
  return expired;
}

/** 挑选最值得主动跟进的未完结线索（Active Thread）或高优先短期近况（Ephemeral）。 */
export function pickProactiveFollowUpV2(st, nowMs = Date.now(), { key = '' } = {}) {
  if (!st) return null;
  const threads = Array.isArray(st.activeThreads) ? st.activeThreads : [];
  gcActiveThreadsV2(threads, nowMs);
  const dueThreads = threads
    .filter((t) => t
      && t.status === 'open'
      && (Number(t.followUpCount) || 0) < (Number(t.maxFollowUps) || MAX_THREAD_FOLLOW_UPS)
      && (!t.dueAt || nowMs >= Number(t.dueAt))
      && (!t.lastFollowUpAt || nowMs - Number(t.lastFollowUpAt) >= 30 * 60 * 1000))
    .sort((a, b) => (Number(a.dueAt || a.createdAt || 0) - Number(b.dueAt || b.createdAt || 0)));
  if (dueThreads.length > 0) {
    return { kind: 'activeThread', thread: dueThreads[0] };
  }
  const ownerPrivateKey = D?.cfg?.ownerQQ ? `private:${D.cfg.ownerQQ}` : '';
  const allowOwnerEphemeral = !key || (ownerPrivateKey && key === ownerPrivateKey);
  const ephItems = allowOwnerEphemeral && typeof D?.getActiveEphemeralItems === 'function'
    ? D.getActiveEphemeralItems(nowMs)
    : [];
  if (Array.isArray(ephItems) && ephItems.length > 0) {
    const picked = ephItems.find((e) => {
      if (!e || !e.text) return false;
      if (e.priority === 'high') return true;
      if (!e.expiresAt) return false;
      const expMs = typeof e.expiresAt === 'number' ? e.expiresAt : Date.parse(String(e.expiresAt));
      return Number.isFinite(expMs) && expMs > nowMs && expMs - nowMs <= 6 * 3600 * 1000;
    });
    if (picked) return { kind: 'ephemeral', item: picked };
  }
  return null;
}

export function socialState(key) {
  if (!D.social.states.has(key)) {
    D.social.states.set(key, { phase: 'idle', lastCheckAt: 0, nextCheckAt: 0, lastActiveMessageAt: 0, activeEnteredAt: 0, activeDeadlineAt: 0, activeExitAt: 0, lastAiReplyAt: 0, lastFollowUpAt: 0, probeDeadline: 0, proactiveNextCheckAt: 0 });
  }
  return D.social.states.get(key);
}

export function collectVisionInlineMediaV2(key) {
  try {
    const st = getSocialV2State(key);
    if (!st) return [];
    const v = (D.cfg.socialV2 && D.cfg.socialV2.visionInline) || {};
    // 【游标】只处理「上次内联之后新到」的消息。
    // 早一版扫的是 [unread, recentMessages] 兜底，而 unread 在Bot-Alpha mark_read 之后会被清空，
    // 于是任何一次唤醒（哪怕只收到一行文字）都会走 recentMessages 把上一条表情包重新内联一遍
    // —— 表现就是「我没发动图，它却说我又发了一张」（2026-10-30 22:02 用户报障）。
    // 所以改成按 seq 严格取增量：seq <= 游标的一律不看。
    const since = Number(st.lastVisionInlineSeq) || 0;
    const advanceCursor = () => {
      const next = Math.max(since, Number(st.lastUnreadSeq) || 0);
      if (next !== st.lastVisionInlineSeq) {
        st.lastVisionInlineSeq = next;
        saveSocialV2State();
      }
    };
    if (D.visionInlineDisabled || v.enabled === false) {
      advanceCursor();
      return [];
    }
    const maxImages = Math.max(0, Math.min(4, Number(v.maxImages) || 2));
    const stickersOnly = v.stickersOnly !== false;
    const out = [];
    const seen = new Set();
    const list = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!m || !Array.isArray(m.media) || m.media.length === 0) continue;
      if (m.isSelf) continue; // 自己发的消息不带 seq，也不该被当成"新收到的图"
      const seq = Number(m.seq);
      if (!Number.isSafeInteger(seq) || seq <= since) continue; // 不是新消息 / 已经内联过
      for (const media of m.media) {
        if (!media) continue;
        // 文件段里的图片（QQ 原图/大图走 file 消息）不受 stickersOnly 限制：
        // 用户显式发的文件，默认就该让模型看见；stickersOnly 只约束普通 image 段。
        const isFileImage = media.kind === 'file' && !!imageFileExtension(media.name);
        if (media.kind !== 'image' && !isFileImage) continue;
        if (media.kind === 'image' && stickersOnly && String(media.subType ?? '') !== '1') continue;
        if (!media.file && !media.url && !media.fileId) continue;
        const dedupe = String(media.file || media.url || media.fileId);
        if (seen.has(dedupe)) continue;
        seen.add(dedupe);
        out.push({ kind: 'image', file: media.file, url: media.url, fileId: media.fileId, fileHash: media.fileHash, subType: media.subType, summary: media.summary });
        if (out.length >= maxImages) {
          advanceCursor();
          return out;
        }
      }
    }
    advanceCursor();
    return out;
  } catch (error) {
    D.log('[visionInline] 收集图片失败，降级为纯文本:', error?.message ?? error);
    return [];
  }
}

// 视觉内联的下载上限。单独一个上限、不动全局 MAX_MEDIA_BYTES：
// 动图原图可能是好几 MB（实测 8.1 MB），但 qq_get_file_content / 控制台那些
// 路径完全没必要跟着放宽。默认 12 MB 留足余量，压完只有几十 KB。
export function visionInlineMaxBytes() {
  const v = (D.cfg.socialV2 && D.cfg.socialV2.visionInline) || {};
  const n = Number(v.maxBytes);
  return n > 0 ? n : 12 * 1024 * 1024;
}

export function currentRoleHintV2() {
  // 先按 〔二代〕/〔一代〕 标记筛小节；下面的逐行过滤只是给「没标记的老卡片」兜底。
  const raw = D.roleHintForMode('v2');
  if (!raw) return '';
  // 一代仿真模式专用指令整行过滤，避免污染二代工具协议。
  // 用 role-card.js 导出的那份（文件顶部已 import）：这里原先又抄了一份同源正则，
  // 两份"哪行算一代指令"的安全相关过滤器一旦漂移，就会出现"selectRoleText 认为是二代内容、
  // 这里却把一代指令漏进二代提示词"这种只在特定角色卡上复现的错。
  const lines = raw.split('\n');
  const kept = [];
  let inExampleSection = false;
  for (const line of lines) {
    if (/^##\s*.*回复示例/.test(line)) {
      inExampleSection = true;
      // 保留标题，但把“空格代表分条”的一代语义改写成二代语义
      kept.push(line.replace(/（空格代表前后分两条消息回答）/, '（示例中已用逗号表示停顿；想分多条请用数组）'));
      continue;
    }
    if (inExampleSection && /^##\s/.test(line)) {
      inExampleSection = false;
    }
    if (inExampleSection) {
      kept.push(D.convertExampleSpacesToComma(line));
    } else if (!GEN1_ROLE_LINE_RE.test(line)) {
      kept.push(line);
    }
  }
  return kept.join('\n');
}

// 发送引用时解析目标：支持真实 QQ message_id，也支持 recentMessages 里的 seq（自动映射到真实 messageId）。
export async function resolveReplyTargetV2(st, kind, convId, ref) {
  const refStr = String(ref ?? '').trim();
  if (!refStr) return null;
  const found = Array.isArray(st?.recentMessages) ? st.recentMessages.find((m) => m && String(m.seq) === refStr) : null;
  // 若 ref 命中本地 seq，且本地存有真实 messageId，优先按 seq 映射，避免与真实 id 冲突。
  if (found && found.messageId && String(found.messageId) !== refStr) {
    const realId = String(found.messageId);
    const realInfo = await D.resolveReplyInfo(kind, convId, realId);
    return {
      info: realInfo || {
        sender: String(found.sender || ''),
        text: String(found.text || found.plain || '').slice(0, 200),
        userId: null,
        messageId: realId,
        seq: found.seq
      },
      messageId: realId
    };
  }
  let info = await D.resolveReplyInfo(kind, convId, refStr);
  if (info) return { info, messageId: refStr };
  if (found && found.messageId) {
    const realId = String(found.messageId);
    const realInfo = await D.resolveReplyInfo(kind, convId, realId);
    return {
      info: realInfo || {
        sender: String(found.sender || ''),
        text: String(found.text || found.plain || '').slice(0, 200),
        userId: null,
        messageId: realId,
        seq: found.seq
      },
      messageId: realId
    };
  }
  return null;
}

// ── 二代仿真模式（reserved2）唤醒调度 ──────────────────────────────────
export function appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, messageId, media = [], userId = null, forwardIds = []) {
  const st = getSocialV2State(key);
  // 心情：收到一条消息就按关键词推一下（关闭时 observe 直接返回 null，无副作用）
  // owner 说的权重 ×1.5；私聊场景基本恒为 true。
  try { D.mood().observe(plainContent, sender, { owner: !!isOwner }); } catch (e) { D.log(`[mood] observe 失败：${e?.message ?? e}`); }
  const recentLimit = Number(D.cfg.socialV2?.context?.recentLimit) || 100;
  const unreadLimit = Number(D.cfg.socialV2?.context?.unreadLimit) || 30;
  // 2026-11-12 回归修复：file 段曾被强制转成 kind 'image' 且丢掉 name/size/fileId/fileHash，
  // 导致 qq_get_file_content 按 kind 'file' 过滤永远落空（文档全读不了）。kind 与元数据必须原样保留。
  const safeMedia = Array.isArray(media) ? media.map((m) => ({
    kind: m?.kind === 'face' ? 'face' : m?.kind === 'file' ? 'file' : m?.kind === 'record' ? 'record' : 'image',
    file: m?.file ? String(m.file) : undefined,
    url: m?.url ? String(m.url) : undefined,
    faceId: m?.faceId ? String(m.faceId) : undefined,
    name: m?.name ? String(m.name) : undefined,
    size: Number(m?.size) > 0 ? Number(m.size) : undefined,
    fileSize: Number(m?.fileSize) > 0 ? Number(m.fileSize) : undefined,
    fileId: m?.fileId ? String(m.fileId) : undefined,
    fileHash: m?.fileHash ? String(m.fileHash) : undefined,
    // 2026-10-30【视觉内联】保留 QQ 自带的表情标记：
    //   sub_type=1 一定是「动画表情」，summary 是 QQ 给出的语义（"[动画表情]"）。
    // 原来这两个字段在这里被丢掉 —— extractMediaFromSegments() 明明取了，
    // 落状态时却被剥掉，结果唤醒时既分不清「表情包 vs 照片」，也没法只挑表情包内联。
    // 只存字符串、且空值不写（JSON.stringify 会丢掉 undefined），体积可忽略。
    subType: m?.subType != null && String(m.subType) !== '' ? String(m.subType) : undefined,
    summary: m?.summary ? String(m.summary) : undefined
  })).filter((m) => m.kind === 'face' ? !!m.faceId : m.kind === 'file' ? !!(m.url || m.fileId || m.name) : !!(m.file || m.url)) : [];
  const safeForwardIds = (Array.isArray(forwardIds) ? forwardIds : []).map(sanitizeForwardId).filter(Boolean);
  if (safeForwardIds.length) {
    let set = D.seenForwardIds.get(key);
    if (!set) {
      set = new Set();
      D.seenForwardIds.set(key, set);
    }
    for (const fid of safeForwardIds) set.add(fid);
    // 有界：最多保留 1000 个最近见过的 forward id
    if (set.size > 1000) {
      for (const old of set) {
        set.delete(old);
        if (set.size <= 1000) break;
      }
    }
  }
  const msg = {
    seq: (st.lastUnreadSeq || 0) + 1,
    messageId: messageId != null ? String(messageId) : null,
    sender,
    userId: userId != null ? String(userId) : null,
    text: truncateText(String(textContent), 200),
    plain: truncateText(String(plainContent ?? textContent), 200),
    tail: truncateTextTail(String(plainContent ?? textContent), 200),
    quoteTargetIsSelf: !!quoteTargetIsSelf,
    isOwner: !!isOwner,
    ownerLabel: isOwner ? `管理员（ownerQQ ${D.cfg.ownerQQ ?? ''}）` : '',
    isSelf: false,
    media: safeMedia,
    hasMedia: safeMedia.length > 0,
    forwardIds: safeForwardIds,
    hasForward: safeForwardIds.length > 0,
    time: Date.now()
  };
  st.lastUnreadSeq = msg.seq;
  st.lastIncomingAt = Date.now();
  st.preSleepWaitSatisfiedAt = 0; // 有新消息进来，之前的“沉睡前已等待/已观察”作废
  st.preSleepWaitObservedAt = 0;
  st.preSleepWaitAccumMs = 0;
  st.recentMessages.push(msg);
  if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
  st.unread.push(msg);
  if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
  const lowerPlain = String(plainContent ?? textContent ?? '').toLowerCase();
  const nowMs = Date.now();
  for (const t of st.activeTopics || []) {
    if (!t || typeof t !== 'object') continue;
    const prefix = String(t.text || '').trim().slice(0, 10).toLowerCase();
    const topicHit = prefix.length >= 2 && lowerPlain.includes(prefix);
    if (topicHit) t.lastMentionAt = nowMs;
  }
  saveSocialV2State();
  try {
    const peerQQ = String(D.cfg.socialV2?.peer?.peerQQ ?? '').trim();
    const isPeerBot = Boolean(peerQQ && msg.userId && String(msg.userId) === peerQQ);
    D.onMemoryRawEvent?.({
      key,
      userId: msg.userId,
      isOwner: msg.isOwner,
      isSelf: false,
      isPeerBot,
      sender,
      text: String(textContent || plainContent || ''),
      ts: msg.time
    });
  } catch {}
}

// 二代拍一拍事件写入最近/未读消息流，让 AI 能看到“谁拍了拍谁/拍了拍我”。
export function appendSocialV2Poke(key, { sender, userId, targetId, targetIsSelf, isOwner = false, groupId = null, action = '', suffix = '' }) {
  const st = getSocialV2State(key);
  const recentLimit = Number(D.cfg.socialV2?.context?.recentLimit) || 100;
  const unreadLimit = Number(D.cfg.socialV2?.context?.unreadLimit) || 30;
  const actor = String(sender || userId || '未知');
  const target = targetIsSelf ? '你' : (String(targetId || '未知'));
  const actionText = action ? String(action) : '拍了拍';
  const suffixText = suffix ? ` ${String(suffix)}` : '';
  const text = `[拍一拍] ${actor} ${actionText} ${target}${suffixText}`.slice(0, 200);
  const msg = {
    seq: (st.lastUnreadSeq || 0) + 1,
    messageId: null,
    sender: actor,
    userId: userId != null ? String(userId) : null,
    text,
    plain: text,
    tail: text,
    kind: 'poke',
    quoteTargetIsSelf: !!targetIsSelf,
    isOwner: !!isOwner,
    ownerLabel: isOwner ? `管理员（ownerQQ ${D.cfg.ownerQQ ?? ''}）` : '',
    isSelf: false,
    media: [],
    hasMedia: false,
    forwardIds: [],
    hasForward: false,
    poke: { targetId: targetId != null ? String(targetId) : null, targetIsSelf: !!targetIsSelf, groupId: groupId != null ? String(groupId) : null },
    time: Date.now()
  };
  st.lastUnreadSeq = msg.seq;
  st.lastIncomingAt = Date.now();
  st.preSleepWaitSatisfiedAt = 0;
  st.preSleepWaitObservedAt = 0;
  st.preSleepWaitAccumMs = 0;
  st.recentMessages.push(msg);
  if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
  st.unread.push(msg);
  if (st.unread.length > unreadLimit) st.unread.splice(0, st.unread.length - unreadLimit);
  saveSocialV2State();
  try {
    const peerQQ = String(D.cfg.socialV2?.peer?.peerQQ ?? '').trim();
    const isPeerBot = Boolean(peerQQ && msg.userId && String(msg.userId) === peerQQ);
    D.onMemoryRawEvent?.({
      key,
      userId: msg.userId,
      isOwner: msg.isOwner,
      isSelf: false,
      isPeerBot,
      sender: actor,
      text,
      ts: msg.time
    });
  } catch {}
  return msg;
}

export function recordSentMessagesV2(key, messages) {
  const st = getSocialV2State(key);
  const now = Date.now();
  const recentLimit = Number(D.cfg.socialV2?.context?.recentLimit) || 100;
  const list = Array.isArray(messages) ? messages : [];
  for (let i = 0; i < list.length; i++) {
    const text = D.redactKnownTokensOnly(String(list[i] ?? '')).slice(0, 200);
    st.recentMessages.push({
      sender: '我',
      text,
      plain: text,
      quoteTargetIsSelf: false,
      isOwner: true,
      ownerLabel: '我',
      isSelf: true,
      time: now + i * 1000
    });
    try {
      D.onMemoryRawEvent?.({
        key,
        userId: null,
        isOwner: false,
        isSelf: true,
        sender: '我',
        text,
        ts: now + i * 1000
      });
    } catch {}
  }
  if (st.recentMessages.length > recentLimit) st.recentMessages.splice(0, st.recentMessages.length - recentLimit);
  // AI 实际发言/参与了，说明这轮选择“继续回复”，沉睡前观察状态作废；下次想睡需重新走 5 分钟等待。
  st.preSleepWaitSatisfiedAt = 0;
  st.preSleepWaitObservedAt = 0;
  st.preSleepWaitAccumMs = 0;
  saveSocialV2State();
}

export function evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf) {
  if (kind === 'private') return 'private';
  const tr = st.wakeConfig?.triggers ?? {};
  if (tr.anyMessage) return 'anyMessage';
  if (tr.atMention) {
    const atSelf = Array.isArray(event?.message) && event.message.some((seg) => seg?.type === 'at' && String(seg.data?.qq) === String(event?.self_id ?? ''));
    if (atSelf || quoteTargetIsSelf) return 'atMention';
  }
  if (tr.nameMention && D.selfNickname) {
    const lower = String(textContent ?? '').toLowerCase();
    if (lower.includes('@' + D.selfNickname.toLowerCase()) || lower.includes(D.selfNickname.toLowerCase())) return 'nameMention';
  }
  if (Array.isArray(tr.keywords) && tr.keywords.length) {
    const lower = String(plainContent ?? '').toLowerCase();
    for (const kw of tr.keywords) {
      const kwStr = String(kw ?? '').toLowerCase();
      if (!kwStr) continue;
      // 短英文/数字关键词（如 DS/R1）用词边界匹配，避免 ADS/BDSM/DSL 误触发。
      if (/^[a-z0-9]+$/.test(kwStr) && kwStr.length <= 4) {
        if (new RegExp(`\\b${kwStr}\\b`, 'i').test(lower)) return `keyword:${kw}`;
      } else if (lower.includes(kwStr)) {
        return `keyword:${kw}`;
      }
    }
  }
  if (tr.question && D.isDirectedAtAi(plainContent)) return 'question';
  if (Array.isArray(tr.speakerIds) && tr.speakerIds.length) {
    const speakerId = String(event?.user_id ?? event?.sender?.user_id ?? '');
    if (speakerId && tr.speakerIds.some((id) => String(id) === speakerId)) {
      const senderLabel = event?.sender?.card || event?.sender?.nickname || speakerId;
      return `speaker:${senderLabel}`;
    }
  }
  if (Number(tr.probability) > 0 && Math.random() < Number(tr.probability)) return 'probability';
  return null;
}

// Only messages actually offered to the model authorize cursor-based acknowledgement.
// Keep this receipt in memory: after a restart the model must fetch unread again.
export function readThroughSeqV2(st, additional = []) {
  const seen = new Set(st.modelSeenSeqs || []);
  for (const msg of additional) if (Number.isSafeInteger(msg?.seq) && msg.seq > 0) seen.add(msg.seq);
  const seqs = st.unread.map((m) => m.seq).filter((seq) => Number.isSafeInteger(seq) && seq > 0);
  const lowestBuffered = seqs.length ? Math.min(...seqs) : Infinity;
  const lastUnread = Number.isSafeInteger(st.lastUnreadSeq) ? st.lastUnreadSeq : 0;
  let through = Number.isSafeInteger(st.lastReadThroughSeq) ? st.lastReadThroughSeq : 0;
  // A seq may be reached only when it was offered to the model, or when the buffer
  // no longer holds it at all (evicted by unreadLimit, so it can never be displayed
  // again). Scoping the skip to the real buffer range is what keeps this from ever
  // stepping over a still-pending message.
  const reachable = (seq) => seen.has(seq) || (seq < lowestBuffered && seq <= lastUnread);
  while (through < lastUnread && reachable(through + 1)) through += 1;
  return through;
}

export function noteModelMessagesV2(st, messages, { sessionId } = {}) {
  // Bound receipts by the actual unread buffer; historical/self messages need no receipt.
  const unread = new Set(st.unread.map((m) => m.seq));
  st.modelSeenSeqs = new Set([...st.modelSeenSeqs || []].filter((seq) => unread.has(seq)));
  for (const msg of messages) {
    if (Number.isSafeInteger(msg?.seq) && msg.seq > 0 && unread.has(msg.seq)) st.modelSeenSeqs.add(msg.seq);
  }
  // Only an accepted wake snapshot establishes continuity. This marker is not
  // persisted, so restarts/session changes fall back to the full recent budget.
  if (sessionId) st.wakeSnapshotContext = { sessionId, token: st.agentToken, at: Date.now() };
  return readThroughSeqV2(st);
}

export function requestedReadThroughSeqV2(st, body, isAgent) {
  if (!Object.prototype.hasOwnProperty.call(body, 'throughSeq')) return null;
  const seq = body.throughSeq;
  const max = isAgent ? readThroughSeqV2(st) : st.lastUnreadSeq;
  if (!Number.isSafeInteger(seq) || seq < 0 || seq > max || seq > st.lastUnreadSeq) {
    // A later wake may advance the continuous receipt beyond an older turn's cursor.
    // Never auto-acknowledge that gap: report a recoverable stale cursor instead of
    // an opaque 400, and let the model read the missing messages explicitly.
    const error = new Error('上一次读取的水位已过期；请用 qq_get_unread_messages(afterSeq=旧throughSeq) 补读新消息后，再使用返回的最新 readThroughSeq 收尾');
    error.statusCode = 400;
    error.code = 'STALE_CURSOR';
    error.details = { requestedThroughSeq: seq, readThroughSeq: max, lastUnreadSeq: st.lastUnreadSeq, unreadCount: st.unread.length };
    throw error;
  }
  return seq;
}

export function acknowledgeMessagesV2(st, throughSeq) {
  const before = st.unread.length;
  if (throughSeq === null) {
    // Compatibility for console actions and old presets; new agents pass a cursor.
    st.unread = [];
    st.lastReadThroughSeq = st.lastUnreadSeq;
  } else {
    st.unread = st.unread.filter((m) => !Number.isSafeInteger(m.seq) || m.seq > throughSeq);
    st.lastReadThroughSeq = Math.max(st.lastReadThroughSeq || 0, throughSeq);
  }
  noteModelMessagesV2(st, []);
  return before - st.unread.length;
}

export function buildWakeSnapshotV2(key, { sessionId, reason } = {}) {
  const context = D.cfg.socialV2?.context ?? {};
  const allowInlineRecent = context.inlineRecentIgnoreToolFlag === true;
  if (context.inlineWakeMessages === false || (!D.v2ToolEnabled('getUnread') && !D.v2ToolEnabled('getRecent') && !allowInlineRecent)) return null;
  const st = getSocialV2State(key);
  const bounded = (name, fallback, min, max) => {
    const value = Number(context[name] ?? fallback);
    return Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
  };
  const baseMaxChars = bounded('wakeMaxChars', 6000, 500, 20000);
  const maxUnread = bounded('wakeMessageLimit', 12, 1, 100);
  const fullRecent = bounded('wakeRecentLimit', 4, 0, 20);
  const previous = st.wakeSnapshotContext;
  const elapsed = Date.now() - Number(previous?.at);
  const continuing = !!sessionId && previous?.sessionId === sessionId && previous.token === st.agentToken
    && elapsed >= 0 && elapsed < 10 * 60 * 1000
    && reason !== 'bootstrap' && reason !== 'post-compact-notes';
  const warmHandoff = !continuing && hasActiveRolloverHandoffV2(st);
  const rolloverRecent = bounded('wakeRolloverRecentLimit', 12, 0, 20);
  const useWarmRecent = warmHandoff && rolloverRecent > 0;
  const maxChars = useWarmRecent
    ? Math.max(baseMaxChars, bounded('wakeRolloverMaxChars', 9000, 500, 20000))
    : baseMaxChars;
  // Keep one context anchor during a continuous exchange. Bootstrap, reset,
  // inactivity and the existing post-compaction wake restore the full budget.
  const maxRecent = continuing
    ? Math.min(fullRecent, bounded('wakeContinuousRecentLimit', 1, 0, 20))
    : (useWarmRecent ? Math.max(fullRecent, rolloverRecent) : fullRecent);
  const packet = { messages: [], recent: [], unreadCount: st.unread.length, includedUnreadCount: 0, readThroughSeq: readThroughSeqV2(st), partial: st.unread.length > 0 };
  const tryAdd = (field, msg) => {
    const previousThrough = packet.readThroughSeq;
    const item = compactModelMessage(msg);
    if (Array.isArray(msg?.media) && msg.media.length && typeof D.mediaHintFor === 'function') {
      const hint = String(D.mediaHintFor(key, msg.messageId || msg.seq, msg.media) || '').trim();
      if (hint) item.mediaHint = hint;
    }
    packet[field].push(item);
    packet.includedUnreadCount = packet.messages.length;
    packet.readThroughSeq = readThroughSeqV2(st, [...packet.messages, ...packet.recent]);
    packet.partial = packet.messages.length < st.unread.length;
    if (JSON.stringify(packet).length <= maxChars) return true;
    packet[field].pop();
    packet.includedUnreadCount = packet.messages.length;
    packet.readThroughSeq = previousThrough;
    packet.partial = packet.messages.length < st.unread.length;
    return false;
  };
  if (D.v2ToolEnabled('getUnread')) {
    // Oldest unread first: a budget cutoff must not silently acknowledge unseen messages.
    for (const msg of st.unread.slice(0, maxUnread)) if (!tryAdd('messages', msg)) break;
  }
  const allowWarmRecentBypass = useWarmRecent && context.warmRolloverBypassGetRecent !== false;
  if ((D.v2ToolEnabled('getRecent') || allowInlineRecent || allowWarmRecentBypass) && maxRecent > 0) {
    const unread = new Set(st.unread.map((m) => m.seq));
    const recent = st.recentMessages.filter((m) => !Number.isSafeInteger(m.seq) || !unread.has(m.seq)).slice(-maxRecent);
    for (const msg of recent.reverse()) if (!tryAdd('recent', msg)) break;
    packet.recent.reverse();
  }
  return packet;
}

export function replyTimingV2(st) {
  const minimum = Number(D.cfg.socialV2?.wait?.minQuietAfterNewMs);
  const minQuietMs = Number.isFinite(minimum) ? Math.max(0, minimum) : 10000;
  const maxQuietMs = Math.max(minQuietMs, Math.min(120000, Number(D.cfg.socialV2?.wait?.maxMs) || 600000));
  const quietMs = Math.min(maxQuietMs, Math.max(minQuietMs, Math.round(suggestQuietMsV2(st)) || 0));
  const value = Number(st.lastIncomingAt);
  const elapsedMs = Number.isFinite(value) && value > 0 ? Math.max(0, Date.now() - value) : 0;
  return { purpose: 'reply', quietMs, remainingQuietMs: Math.max(0, quietMs - elapsedMs) };
}

export function buildWakePromptV2(key, reason, opts = {}) {
  const roleState = D.readRoleState();
  const roleLine = roleState.role ? `【当前角色】${roleState.role}（完整角色卡：qq_get_prompt(sections=["role"])）\n\n` : '';
  const st = getSocialV2State(key);
  const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
  const memoryText = formatMemoryV2(st);
  const memoryLine = memoryText ? `${memoryText}\n\n` : '';
  // 注意：黑话表不在这里注入，deliverPromptNow 的 withSlangContext 会统一注入，
  // 避免唤醒 prompt 出现两份黑话表。
  const participationText = formatParticipationV2(st);
  const participationLine = participationText ? `${participationText}\n\n` : '';
  const stickerCfg = D.cfg.socialV2?.sticker ?? {};
  const stickerLine = stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false
    ? `${buildStickerContext(D.stickerEntries, stickerCfg.promptMaxStickers ?? 8)}\n\n`
    : '';
  const replyTiming = replyTimingV2(st);
  const replyLine = `【首回复节奏】先处理已有消息，完整的问题及时回答。需要确认对方是否继续补充时，用 qq_wait_for_messages(purpose="reply", quietMs=${replyTiming.quietMs})；从最后来信计时，合批和读提示词的耗时也算，目前还差约 ${Math.ceil(replyTiming.remainingQuietMs / 1000)} 秒静默。已安静够久可直接回，工具也会立即返回并补上思考期间的新消息。只有明确没说完、你确实要等下文时，才用普通 messages 长等待。\n\n`;
  // 这行曾无条件命令 AI「每次设置潜水前必须先 wait 一次」。后果（2026-10-20 实测）：
  // 每次唤醒都逼它观察一轮，观察完收尾又触发下一次 replyCheck，9 分钟自激 5 次、
  // 队列堆到 7 条，用户看到「不聊了还一直被叫醒」。而且它与 preset 的新规则
  // （回完不要干等、交给系统叫醒）直接冲突——两处指令打架时 AI 两边都听，更糟。
  //
  // 第二次修正（同日 23:00）：用户反馈「每次收尾太快」。上一版把这段写成
  // 「直接收尾，不用再等」「看一眼就直接收尾」，措辞在催它赶紧结束回合，
  // 结果它发完消息 8 秒就 set_wake_config 潜水，对话被截断。
  // 现在改成中性表述：不催收尾，只规定「什么时候不必再做那次长观察」。
  // 第四次修正（2026-10-21 用户反馈「回一条消息等一次，聊天很不顺畅」）：
  // 上一版仍写着「刚刚还在聊…可以先调一次 qq_wait_for_messages 做沉睡前观察」。
  // 而 AI 刚回复完时，恰好永远处于「刚刚还在聊」这个分支 —— 于是每条消息都
  // 触发一次 60 秒干等。这就是用户看到的「回一条 → 等一次 → 回一条 → 等一次」。
  // 现在彻底删掉「收尾要观察」这个概念：收尾就调 mark_read / set_wake_config，
  // 「怕漏对方接话」由 replyCheck（30~45 秒后自动唤醒）保证，不靠干等。
  const lastMsg = [...(Array.isArray(st.recentMessages) ? st.recentMessages : [])].reverse().find((m) => m && !m.isSelf);
  const lastAiMin = st.lastAiReplyAt ? Math.max(0, Math.round((Date.now() - Number(st.lastAiReplyAt)) / 60000)) : null;
  const nowDate = new Date();
  const pad2 = (n) => String(n).padStart(2, '0');
  const nowStamp = `${nowDate.getFullYear()}-${pad2(nowDate.getMonth() + 1)}-${pad2(nowDate.getDate())} ${pad2(nowDate.getHours())}:${pad2(nowDate.getMinutes())}`;
  const statusBits = [`时间 ${nowStamp}`, `未读 ${(st.unread || []).length} 条`];
  if (lastMsg) statusBits.push(`最近一条来自 ${String(lastMsg.sender || '未知')}：${String(lastMsg.text || lastMsg.plain || '').slice(0, 30)}`);
  if (lastMsg && looksLikeUnfinished(String(lastMsg.tail || lastMsg.plain || lastMsg.text || ''))) statusBits.push('对方可能没说完');
  if (lastAiMin != null) statusBits.push(`你上次发言 ${lastAiMin} 分钟前`);
  const statusLine = `【此刻状态】${statusBits.join('；')}\n\n`;
  // [2026-11-04 接线] 心情终于送到她眼前了。
  //
  // 之前 mood.contextLine() 只写在 /api/socialV2/prompt 的返回值里，而Bot-Alpha
  // **平时不调 qq_get_prompt**（唤醒提示已经够用）。她自己指出：
  // 「等于写进一个我从不打开的文件。」—— 实测确认：唤醒提示里 0 处心情。
  //
  // 所以放进唤醒提示。注意只给**感觉描述**（"这会儿话少一点"），
  // 不带分数、不带档位名 —— 那是元信息，会让她对着数字演。
  const moodText = D.mood().contextLine();
  const moodLine = moodText ? `${moodText}\n\n` : '';
  // [2026-11-07] 【你不在的时候】—— 她醒来看不到中途发生了什么，见 formatAwayV2 注释。
  // 放在心情之后、唤醒原因之前：属于「当前处境」，不属于「为什么叫醒你」。
  const awayText = formatAwayV2(st);
  const awayLine = awayText ? `${awayText}\n\n` : '';
  const ctxCfg = D.cfg.socialV2?.context ?? {};
  const rawRollRecent = Number(ctxCfg.wakeRolloverRecentLimit ?? 12);
  const rolloverRecentLimit = Number.isFinite(rawRollRecent) ? Math.min(20, Math.max(0, Math.round(rawRollRecent))) : 12;
  const warmIncludesRecent = ctxCfg.inlineWakeMessages !== false
    && rolloverRecentLimit > 0
    && (D.v2ToolEnabled('getRecent') || ctxCfg.inlineRecentIgnoreToolFlag === true || ctxCfg.warmRolloverBypassGetRecent !== false);
  const rolloverHandoffLine = hasActiveRolloverHandoffV2(st)
    ? (warmIncludesRecent
      ? '【换新余温交接】这是静默会话换新后的首轮接续（长期事实、近况卡与换新前最近几轮原话已一并载入）。请顺着换新前的聊天氛围、情绪和未完话题自然往下接，不要表现出“刚重启/失忆”。\n\n'
      : '【换新余温交接】这是静默会话换新后的首轮接续（长期事实与近况卡已同步载入）。请顺着换新前的聊天氛围、情绪和未完话题自然往下接，不要表现出“刚重启/失忆”。\n\n')
    : '';
  // [2026-10-31] 这个会话最常见的失败模式：把 qq_send_message 写成 <invoke> 正文。
  // 今天 54 个回合里 48 个是这样，直接后果是"回合在第一步就结束了"——
  // 它写完了话，但这一步不是工具调用，所以后面的收尾/记笔记根本没机会做，
  // 体感就是它说的"话说到一半被拽走"。这里每次唤醒都点破一次。
  const lastTextifiedAt = Number(st.lastTextifiedAt) || 0;
  const lastTextifiedLine = lastTextifiedAt && (Date.now() - lastTextifiedAt < 10 * 60 * 1000)
    ? `【上一轮的动作】上一轮你把发送写成了正文，桥接替你补发了 ${Number(st.lastTextifiedCount) || 1} 条。那不算你做了动作：你看不到工具结果，回合也在那一步就结束了。这一轮请用真正的工具调用。\n\n`
    : '';
  const wc = st.wakeConfig || {};
  const wcTr = wc.triggers || {};
  const wcMode = wc.mode === 'active' ? '活跃' : '潜水';
  const wcTime = wc.infinite ? '无限' : (wc.sleepUntil && Number.isFinite(Date.parse(wc.sleepUntil)) ? `有限至 ${new Date(wc.sleepUntil).toLocaleString()}` : '未设时间');
  const wcTriggers = [];
  if (wcTr.atMention) wcTriggers.push('@');
  if (wcTr.nameMention) wcTriggers.push('名字');
  if (Array.isArray(wcTr.keywords) && wcTr.keywords.length) wcTriggers.push('关键词');
  if (wcTr.question) wcTriggers.push('提问');
  if (wcTr.poke) wcTriggers.push('拍一拍');
  if (Array.isArray(wcTr.speakerIds) && wcTr.speakerIds.length) wcTriggers.push(`指定成员(${wcTr.speakerIds.length}:${wcTr.speakerIds.join(',')})`);
  if (wcTr.anyMessage) wcTriggers.push('任意消息');
  if (Number(wcTr.probability) > 0) wcTriggers.push(`概率${wcTr.probability}`);
  const wakeLine = `【当前唤醒】${wcMode}，${wcTime}${wcTriggers.length ? `；触发：${wcTriggers.join('/')}` : ''}\n\n`;
  // [本地修复 v8] 把「答应过的事」的操作要领放进**桥接自己**的唤醒提示里。
  //
  // 为什么不写进预设：预设 patch 只在 **DSH 启动时**加载，改完必须重启 DSH 才生效；
  // 而 MCP 工具 schema 会随进程重启自动生效。实测后果（2026-10-14 18:23）：
  // AI 从工具 schema 知道了 pendingTask 并正确记下任务，却**从未被告知还要设闹钟**——
  // 于是它用 qq_wait_for_messages 干等，迟了 3 分 34 秒。
  // 桥接的唤醒提示是每次唤醒都重新拼的（已在注入【反AI味】【表情包策略】等），
  // 放这里既立刻生效、又不依赖 DSH 重启。
  // [2026-10-22 第二次修正] 首版文案写的是「醒来后优先接着刷…不要停在那里等谁回话」，
  // 结果它真的照做了：连续刷了几分钟，用户连问三遍「看到我消息了吗」它都没接上，
  // 用户明确表达不满。bot 自己也诊断出「我一醒就被推着接着刷，眼睛只盯着屏幕」。
  //
  // 现在改成「先看人，再看手机」，并限制单回合刷的量 —— 这点同样关键：
  // 实测有一轮它连刷 56 次操作，整个回合持续数分钟，期间用户消息全部被
  // 「会话繁忙」暂存排队（日志：暂存 private@seq582/583、poke@seq584），
  // 因为 DSH 的回合是原子的，跑完才会看新消息。所以必须让它**短回合、勤收尾**。
  const phoneTaskLine = phoneTaskActiveV2(key)
    ? '【你正在刷手机】手上的手机任务还没结束，系统会持续把你叫回来继续。但记住**优先级：先看人，再看手机**。\n'
      + '· **醒来第一件事：先查有没有新消息（qq_get_unread_messages）。有人说话就先回他，回完再谈刷。**\n'
      + '· 绝对不要因为「正在刷」就无视他 —— 实测（2026-10-22）你连刷几分钟，他连问三遍「看到我消息了吗」你都没接上，他很不高兴。\n'
      + '· **一次唤醒最多刷 5~8 屏就收尾**（qq_mark_read 或 qq_set_wake_config 都行），把回合交出去。\n'
      + '  系统 10 秒后会叫你回来接着刷，所以不用担心断掉；而短回合能让他的消息及时被你看到 —— 回合太长时他的消息只能在队列里干等。\n'
      + '· 看到值得说的先攒着，攒够几条再一次性发给他。\n\n'
    : '';
  const peerLine = D.peerCoordinator?.promptStatusLine?.(key) || '';
  const sharedSid = D.cfg?.sharedSession ? D.state?.sessions?.[key] : null;
  const sharedSiblings = (D.cfg?.sharedSession && sharedSid && D.keysSharingSession)
    ? D.keysSharingSession(sharedSid).filter((k) => k !== key)
    : [];
  const sharedBrainLine = sharedSiblings.length > 0
    ? `【共享脑区】当前与 ${sharedSiblings.join('、')} 共用同一段记忆与完整上下文（两边的对话和看过的图片都在同一段历史里）。本轮唤醒来自【${key}】：调用工具请使用本轮【会话令牌】${st.agentToken}，并优先面向【${key}】读取与回复。\n\n`
    : '';
  // 静态协议只由 qq-wake-static-rules.mjs 提供，经 preset 注入；这里只保留每次变化的上下文。
  const base = roleLine + tokenLine + sharedBrainLine + lastTextifiedLine + stickerLine + replyLine + statusLine + moodLine + awayLine + rolloverHandoffLine + wakeLine + memoryLine + phoneTaskLine + peerLine + participationLine;
  if (reason === 'bootstrap') {
    return `${base}【引导唤醒】你已接入 QQ 会话 ${key}。\n当前是二代仿真模式：你的文本输出不会自动发送到 QQ，所有发言必须通过工具完成。\n请先调用 qq_get_prompt(view="full") 查看完整角色卡、推荐值、可用工具和状态；有待回应的消息先按首回复节奏处理，最后才用 qq_set_wake_config 设置你希望如何被唤醒。`;
  }
  if (reason === 'timeout') {
    return `${base}【唤醒】${key}\n原因：你设置的有限潜水时间已到；在你规定的时间内没有任何一项条件被触发，只是因为时间到了所以你被唤醒。\n你可以查看消息，或继续设置新的唤醒条件。`;
  }
  if (reason === 'replyCheck') {
    // 这里的措辞决定了一个自激循环会不会发生（2026-10-20 实测事故）：
    // 原文案是「没人回你也不要立刻潜水，先调用 qq_wait_for_messages(timeoutMs=preSleepMs)
    // 完成沉睡前观察」。于是每次 replyCheck 都逼它再观察一轮，观察完收尾又触发下一次
    // replyCheck，9 分钟内自激唤醒了 5 次、堆了 7 条待处理唤醒，用户看到的就是
    // 「不聊了它还被反复叫醒」。replyCheck 的本意只是「回来瞄一眼有没有人回」，
    // 看一眼就可以走，不需要再做任何等待。
    //
    // 第三次修正（同日 23:00，用户反馈「每次收尾太快」）：上一版写的是
    // 「没人回就直接安静收尾」，语气在催它结束回合，于是它发完消息几秒就潜水。
    // 现在改成「有回复就接、没回复按你原本节奏走」，去掉所有催促性措辞。
    return `${base}【回复检查】${key}\n原因：你刚刚发送过消息，现在回来瞄一眼有没有人回复。\n有回复就看、想接就接；没有回复也不用硬补一句，更**不必刻意提前收尾**——按你自己的节奏决定继续聊还是收尾就行。这次唤醒只是为了看一眼，**不要**在这里再调 qq_wait_for_messages 做沉睡前观察（那会把自己反复叫醒）。`;
  }
  if (reason === 'phoneResume') {
    // [2026-10-22] 手机任务续摊唤醒。
    //
    // 这是本次修复的核心：回合制架构下，bot 每结束一个回合就"下班"，无法自己开下一轮，
    // 于是刷手机只能靠用户不断发消息来"续命"（中午实测 9 分钟零 phone_* 调用）。
    // 现在回合结束时若判定它刚在操作手机，bridge 就主动排一次这个唤醒把它送回去。
    //
    // 措辞要点（2026-10-22 二次修正）：
    //   ① **第一动作是先看消息**，有就先回人 —— 首版写「别停下来等人回话」，
    //      导致它连刷几分钟完全无视用户连问三遍，用户明确不满；
    //   ② 明确单回合刷的量（5~8 屏），迫使回合变短 —— 回合过长时用户消息
    //      只能在队列里干等（实测一轮 56 次操作，用户等了 3 分钟）；
    //   ③ 保留合法退出条件，让续摊自限。
    return `${base}【继续刷手机】${key}\n原因：你刚还在手机上翻东西，系统把你叫回来接着刷。\n`
      + `**但第一件事是看人：先 qq_get_unread_messages 查有没有新消息。有人说话就先回他，回完再继续刷。**\n`
      + `没有人说话，就直接接着手上的操作：接着翻、接着看，不用先向谁汇报。\n`
      + `**这次最多刷 5~8 屏就收尾**（qq_mark_read / qq_set_wake_config 都行）—— 系统 10 秒后会再叫你回来，不会断；\n`
      + `短回合的好处是：他的消息能在下一次叫醒时立刻被你看到，而不是在队列里干等几分钟。\n`
      + `看到值得说的先攒着，攒够几条再一次性发给他。\n`
      + `如果你不想刷了，或者他让你办别的事，就正常收尾，系统之后不会再叫你。`;
  }
  if (reason === 'proactiveCheck') {
    const pCtx = opts?.proactiveContext;
    let lead = '';
    if (pCtx?.kind === 'activeThread' && pCtx.thread) {
      lead = `\n【优先跟进线索】你记着一件待跟进的事：「${pCtx.thread.text}」（已跟进 ${Number(pCtx.thread.followUpCount) || 0}/${Number(pCtx.thread.maxFollowUps) || MAX_THREAD_FOLLOW_UPS} 次，如已聊完记得更新状态）。`;
    } else if (pCtx?.kind === 'ephemeral' && pCtx.item) {
      lead = `\n【近期近况提醒】你记得对方/群友近况：「${pCtx.item.text}」。`;
    }
    return `${base}【主动机会】${key}\n原因：群里已经安静了一段时间，这是一次你可以主动冒泡的机会。${lead}\n优先顺着待跟进线索/近况自然关心、追问上次没聊完的事或分享刚想到的想法；如果一时想不到，可以用 mcp__web-search-safe__web_search 搜一下当前热点/时事/网络热梗，再结合记忆里的群友兴趣挑一个自然角度。只要内容自然，就大胆开口；如果实在没话想说，再安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
  }
  if (typeof reason === 'string' && reason.startsWith('cron:')) {
    const job = opts?.cronJob;
    const jobName = String(job?.name || reason.slice(5) || '周期提醒');
    const exprTxt = job?.expr ? `（规则：${job.expr}，北京时间）` : '';
    const promptNote = String(job?.prompt || '按设定日程自然冒泡。');
    return `${base}【周期日程唤醒】${key}\n任务：${jobName}${exprTxt}\n提醒说明：${promptNote}\n请先查看是否有未读消息（有人说话先回人），再结合当前气氛与人设自然处理这次周期提醒；如果当下不合适打扰，也可以安静收尾（qq_mark_read / qq_set_wake_config 或 qq_send_message 传 throughSeq）。`;
  }
  if (reason === 'fallbackRetry') {
    return `${base}【唤醒】${key}\n原因：上一次唤醒因为**模型通道不可用**（限流/额度）而失败，已经自动换到备用通道 ${D.cfg.dsh?.provider}/${D.cfg.dsh?.model}，现在重试。\n请照常处理未读消息：该回的回，该收尾的收尾（qq_mark_read 或 qq_set_wake_config）。如果这次仍然一个字都发不出来，说明备用通道也有问题，系统会继续降级。`;
  }
  if (reason === 'poke') {
    return `${base}【唤醒】${key}\n原因：有人拍了一拍（可能拍了你，也可能拍了别人）。\n先看未读/最近消息里的 [拍一拍] 事件：如果是拍你，可以自然回应一句，也可以用 qq_send_poke 回一个拍一拍；如果是拍别人，觉得有趣也可以接梗。除了回应，偶尔也可以主动戳一下正在聊的人/熟人，像真人手贱/提醒/逗一下，但别频繁。不想接就安静收尾（qq_mark_read 或 qq_set_wake_config）。`;
  }
  return `${base}【唤醒】${key}\n原因：${reason}\n【行动前】先判断：群里在聊什么？热闹还是冷清？有没有人直接找你？对方说完了吗？你有没有真正想说的？\n如果群聊正热但没人叫你，可以插一句有趣的/相关的，插不上再看情况潜水；不要一上来就划走。\n【引用：只在必要时用】只有你这条消息指向的人或消息并非最新一条别人的消息，或者你连续的几句话中不同消息指代的是不同的消息或人时，才用 qq_reply 或 qq_send_message 的 replyToMessageId 指向具体那条；其他情况不要引用，别让对方猜。\n你可以调用工具查看未读消息、人设、状态，自行决定是否发言；需要结束本轮时按已读水位直接调 qq_mark_read 或 qq_set_wake_config 收尾即可（若当前唤醒配置无需调整，也可直接在 qq_send_message 传入 throughSeq 一步发送并收尾）。`;
}

export function buildWakeReminderPromptV2(key) {
  const roleState = D.readRoleState();
  const roleLine = roleState.role ? `【当前角色】${roleState.role}（完整角色卡：qq_get_prompt(sections=["role"])）\n\n` : '';
  const st = getSocialV2State(key);
  const tokenLine = `【会话令牌】${st.agentToken}（调用二代状态工具时请在参数中带上此令牌）\n\n`;
  const preSleepMs = Math.max(0, Number(D.cfg.socialV2?.wake?.preSleepWaitMs) || 300000);
  return `${roleLine}${tokenLine}【提醒】你还没有完成回合收尾。请按已读水位调用 qq_mark_read 或 qq_set_wake_config：当前唤醒配置合理就标记已读，需要改变下次唤醒条件就重新设置。直接收尾即可，不需要先调用 qq_wait_for_messages 等待；防止你忘记收尾后进入“永眠”。`;
}

export async function sendWakePromptV2(key, reason, opts = {}) {
  if (D.cfg.socialV2?.enabled === false) return { ok: false, skipped: true, reason: 'disabled' };
  if (D.currentMode !== 'reserved2' || D.socialV2.paused) return { ok: false, skipped: true, reason: 'paused_or_mode' };
  if (!D.isSessionAllowedInCurrentMode(key)) {
    D.log(`[reserved2] 跳过唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
    return { ok: false, skipped: true, reason: 'target_not_allowed' };
  }
  const st = getSocialV2State(key);
  // 双 Bot 协同时，若本机当前处于「后手等待先手发言」阶段，屏蔽上一轮残留的
  // replyCheck / proactiveCheck / cron / 旧 peer 互聊唤醒，防止后手绕过协同锁抢答先手。
  if (D.peerCoordinator?.isWaitingForFirst?.(key)) {
    const rStr = String(reason ?? '');
    if (rStr === 'replyCheck' || rStr === 'proactiveCheck' || rStr.startsWith('peer:') || rStr.startsWith('cron:')) {
      D.log(`[peer] ${key} 当前作为后手等待先手发言，跳过旧唤醒（${rStr}）`);
      return { ok: false, skipped: true, reason: 'peer_waiting_first' };
    }
  }
  if (reason === 'post-compact-notes') {
    // Compression affects every entrance sharing the DSH context. Invalidate
    // before busy/limit checks so a queued or skipped recovery cannot hide it.
    const sid = D.state.sessions[key];
    for (const peer of D.socialV2.conversations.values()) {
      if (peer === st || (sid && peer.wakeSnapshotContext?.sessionId === sid)) delete peer.wakeSnapshotContext;
    }
  }
  // 防重入：如果该会话已经有一个 DSH turn 在进行中（AI 正在思考/调用工具），
  // 或已有排队/在途 prompt，则不再投递新的候选唤醒，避免“思维链进行中又塞入一个 question 唤醒”。
  if (isConversationBusyV2(key, st)) {
    if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
    const seq = st.lastUnreadSeq || 0;
    // 按 reason 合并，不按 reason+seq 去重（2026-10-20 实测事故）。
    //
    // 旧写法 `reason === r.reason && seq === r.seq` 看似更精确，实际把「同一种原因
    // 但水位涨了」当成新事件：AI 刷手机时回合很长，用户每来一条消息 seq 就 +1，
    // 于是 private@seq200 / @201 / @202… 条条入队。实测 25 分钟堆到 10 条，AI 收尾后
    // stall-guard 每 20 秒补发一条、每条都把它叫醒——用户看到的就是「不聊了还一直被
    // 叫醒」。而这些消息早就被那个长回合处理过了，补发纯属自我骚扰。
    //
    // seq 只用于日志（真正拉消息是 AI 自己调 get_unread_messages），所以同 reason
    // 合并成一条、把 seq 更新成最新水位，语义不变而队列不再堆积。
    const wakeExtra = {
      ...(opts?.cronJob ? { cronJob: opts.cronJob } : {}),
      ...(opts?.proactiveContext ? { proactiveContext: opts.proactiveContext } : {})
    };
    const existing = st.pendingWakeReasons.find((r) => r && r.reason === reason);
    if (existing) {
      existing.seq = Math.max(Number(existing.seq) || 0, seq);
      if (wakeExtra.cronJob) existing.cronJob = wakeExtra.cronJob;
      if (wakeExtra.proactiveContext) existing.proactiveContext = wakeExtra.proactiveContext;
    } else {
      st.pendingWakeReasons.push({ reason, seq, ...wakeExtra });
    }
    // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
    if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
    D.log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，队列 ${st.pendingWakeReasons.length} 条）`);
    return { ok: false, skipped: true, deferred: true, reason: 'busy_deferred' };
  }
  // 唤醒频率硬限制：超限则跳过本次唤醒，避免成本失控
  //
  // [本地防卡死补丁 v7] 闹钟（timeout）豁免限流。
  // 闹钟是「必须在某个时刻兑现」的承诺，和普通唤醒抢同一个配额是错的：
  // 一旦那一刻配额正好用满，提醒会被**静默丢弃** —— 现象与「睡过头」完全一样
  // （2026-10-14 的 13:55 提醒失踪即属此类风险；历史上「唤醒频率超限，跳过」共出现 44 次）。
  // 闹钟本身是自限的：sleepUntil 兑现后即被清空，且设一个闹钟必须先有一个 agent 回合，
  // 所以豁免它不会打开成本失控的口子。
  const now = Date.now();
  // [v9] 降级重试（fallbackRetry）与闹钟（timeout）一样属于「必须兑现」，豁免限流。
  // 实测：降级后的重试用 private 原因发起，被唤醒频率限制挡住（日志「唤醒频率超限，跳过 private」），
  // 于是整条降级链白降 —— 通道换了，消息却还是没人回。
  // 注意只豁免这两个自限原因：闹钟兑现即清空，降级重试每次降级最多发一次；
  // 普通唤醒（private/poke/关键词…）仍受配额约束，成本护栏不变。
  //
  // [v10] 补上 **stall-guard 补发**（2026-10-15）。
  // 实测链条：通道抖动 → 降级 → 降级瞬间要重试积压消息 → 撞限额被挡 →
  // stall-guard 每 10 秒再试一次、又撞限额 → 队列以「每分钟 1 条」的速度爬
  // （日志：队列剩 9→8→7…，每次「重试暂存的唤醒」后面紧跟「唤醒频率超限，跳过」）。
  //
  // 为什么补发必须豁免：这些消息**本来就已经被收下并暂存了**，它们消耗的是
  // 「已经发生过的唤醒」的预算，不是新唤醒。拿新唤醒的配额去卡补发，等于
  // 「限额只惩罚了重试、没惩罚原始唤醒」—— 结果是消息延迟几分钟才到，
  // 而成本并没有省下（原始唤醒的配额早已计过）。
  //
  // 为什么不会失控：stall-guard 每 10 秒最多排一条（见其 lastDrainAt 退避），
  // 且队列长度有界（暂存时已去重、上限 20）。最坏情况也只是「把已经积压的消息
  // 更快排空」，不会凭空产生新的模型调用。
  //
  // 判定方式：用独立的豁免登记表（stallRetryExemptUntil，见补发处注释 —— 说明为什么
  // 不给 reason 加前缀：reason 有 4 处解析点，加前缀会一起破坏优先级与「有人等回复」判定）。
  // [v10] 补发豁免登记表（见 stall-guard 的补发处）。
  //
  // 为什么不给 reason 加前缀：reason 在全仓有 4 处解析（wakePriorityV2 取冒号前基名、
  // messageDriven 正则、buildWakePromptV2 的 === 分支、pendingWakeReasons 去重比较），
  // 加前缀会同时破坏优先级和「有人等回复」判定；改 4 处解析点风险高且易漏。
  // 这里改用独立登记：reason 保持原样，限额检查只多问一句「这条是否来自补发」。
  // 表本身声明在模块作用域（见 stallRetryExemptUntil），因为补发与检查在**两个不同函数**里。
  const wakeReasonText = String(reason ?? '');
  const isAlarm = reason === 'timeout'
    || reason === 'fallbackRetry'
    // [2026-10-22] 手机续摊豁免限流：它是**自限**的（受 maxResumeCount=70 与
    // maxSessionMs=45min 双重约束），不会无限刷；但一旦被限流丢弃，bot 就会
    // 停在"收尾完毕"状态回不到手机上 —— 正是这次要修的病。
    || reason === 'phoneResume'
    // [v10] stall-guard 的补发：同属「已经发生的唤醒的重试」，不该被新唤醒配额卡住。
    // 没有这一条时的实测现象：通道抖动 → 降级 → 重试积压消息撞限额 →
    // 队列以每分钟 1 条的速度爬（日志「队列剩 9→8→7…」且每条后面紧跟「唤醒频率超限，跳过」）。
    || D.isStallRetryExempt(key);
  const maxPerMinute = Number(D.cfg.socialV2?.wake?.maxWakePerMinute) || 0;
  const maxPerHour = Number(D.cfg.socialV2?.wake?.maxWakePerHour) || 0;
  const recentMinute = (st.wakeTimes || []).filter((t) => now - t < 60000).length;
  const recentHour = (st.wakeTimes || []).filter((t) => now - t < 3600000).length;
  if ((maxPerMinute > 0 && recentMinute >= maxPerMinute) || (maxPerHour > 0 && recentHour >= maxPerHour)) {
    if (isAlarm) {
      // [v10] 消息里区分豁免来源：闹钟 / 降级重试 / stall 补发 三种语义不同，
      // 混成一句「闹钟豁免」会让排查时误判（实测我自己就曾照着旧日志找错方向）。
      const exemptKind = reason === 'timeout' ? '闹钟'
        : reason === 'fallbackRetry' ? '降级重试'
          : reason === 'phoneResume' ? '手机续摊'
            : '补发';
      D.log(`[stall-guard] ${exemptKind}唤醒遇到限流（分钟 ${recentMinute}/${maxPerMinute}、小时 ${recentHour}/${maxPerHour}）→ 豁免限流，照常唤醒，不丢消息`);
    } else {
      D.log(`[reserved2] 唤醒频率超限，跳过 ${key}（${reason}）`);
      return { ok: false, skipped: true, reason: 'rate_limited' };
    }
  }
  // Only a real new wake resets observation; skipped/busy candidates must
  // preserve the current turn's progress through its required wait window.
  st.preSleepWaitSatisfiedAt = 0;
  st.preSleepWaitObservedAt = 0;
  st.preSleepWaitAccumMs = 0;
  cancelReplyCheckV2(key); // 本次唤醒已接管，清理仍在排队的回复检查
  // 同理清理待发的手机续摊：任何真实唤醒（用户说话 / 拍一拍 / 闹钟 / 降级重试）
  // 都优先于续摊，避免「用户刚说完话，10 秒后又被一个专为刷手机而排的唤醒打断」。
  // phoneResume 自身触发时走到这里无害 —— 它的 timer 在回调里已先置 null。
  cancelPhoneResumeV2(key);
  const wakeTime = now;
  st.wakeTimes.push(wakeTime);
  if (st.wakeTimes.length > 200) st.wakeTimes = st.wakeTimes.slice(-200);
  // 无论提前唤醒还是超时唤醒，都清理有限潜水定时器与 sleepUntil，避免状态残留/重复唤醒
  const prevSleepUntil = st.wakeConfig.sleepUntil;
  const hadFiniteSleep = !st.wakeConfig.infinite && !!prevSleepUntil && Number.isFinite(Date.parse(prevSleepUntil));
  if (st.sleepTimer) {
    clearTimeout(st.sleepTimer);
    st.sleepTimer = null;
  }
  st.wakeConfig.sleepUntil = null;
  st.wakeConfig.lastWakeAt = now;
  st.wakeConfig.wakeCount = (st.wakeConfig.wakeCount || 0) + 1;
  st.lastWakeReason = reason;
  saveSocialV2State();
  const wakeReasonStr = String(reason || '');
  const dueTaskAt = earliestPendingTaskDueV2(st);
  if (wakeReasonStr === 'timeout') {
    D.sleepDeadlineFiredAt.set(key, now);
    if (dueTaskAt != null && dueTaskAt <= now + 60_000) {
      const prevNudge = overdueTaskNudges.get(key);
      if (prevNudge && prevNudge.due === dueTaskAt && (now - prevNudge.lastAt < 10_000)) {
        prevNudge.lastAt = now;
      } else {
        const nextCount = prevNudge && prevNudge.due === dueTaskAt ? prevNudge.count + 1 : 1;
        overdueTaskNudges.set(key, { due: dueTaskAt, count: nextCount, lastAt: now });
      }
    }
  }
  const grantedAlarmBypass = key.startsWith('group:') && (
    wakeReasonStr.startsWith('cron:')
    || ((wakeReasonStr === 'timeout' || wakeReasonStr === 'fallbackRetry') && dueTaskAt != null && dueTaskAt <= now + 120_000)
  );
  if (grantedAlarmBypass) {
    D.peerCoordinator?.grantAlarmBypass?.(key, 1, { reason: wakeReasonStr });
  }
  const promptText = buildWakePromptV2(key, reason, opts);
  D.log(`[reserved2] 唤醒 ${key}（${reason}）`);
  const rollbackWakeTime = () => {
    const idx = st.wakeTimes.lastIndexOf(wakeTime);
    if (idx >= 0) st.wakeTimes.splice(idx, 1);
    saveSocialV2State();
  };
  try {
    D.pendingWakeKeys.add(key);
    armPendingWakeLease(key);
    // 2026-10-30【视觉内联】把本次唤醒涉及的图片/表情作为真正的 image 内容块一起投递。
    // 收集失败或开关关闭时 wakeMedia 为 []，投递参数与改动前完全一致 —— 可原地回退。
    const wakeMedia = collectVisionInlineMediaV2(key);
    if (wakeMedia.length) D.log(`[visionInline] 唤醒 ${key} 内联图片 ${wakeMedia.length} 张（${reason}）`);
    // 发配额：这是唯一会给「一次唤醒」发新 ticket 的地方。
    // 防遗忘提醒走 deliverPrompt 但不经这里，所以它开出来的那一轮拿不到新配额，
    // 模型想再说一遍会被 trySpeakV2 拦下 —— 这是关掉重复主因 C1 的关键。
    issueSpeakTicketV2(key, reason);
    D.peerCoordinator?.noteTurnStarted?.(key);
    const result = await D.deliverPrompt(key, promptText, {
      wakeReason: reason,
      ...(opts?.cronJob ? { cronJob: opts.cronJob } : {}),
      ...(opts?.proactiveContext ? { proactiveContext: opts.proactiveContext } : {}),
      ...(wakeMedia.length ? { media: wakeMedia, visionInline: true } : {})
    });
    const restoreFiniteSleep = () => {
      if (hadFiniteSleep) {
        st.wakeConfig.sleepUntil = prevSleepUntil;
        st.wakeConfig.infinite = false;
        saveSocialV2State();
        setupSleepTimerV2(key);
      }
    };
    const isLocalPresetError = (detail) => /不在 DSH 可用清单中|拒绝为 .* 创建会话：模式|投递前会话已重置或权限已变化/.test(String(detail ?? ''));
    const wakeExtra = {
      ...(opts?.cronJob ? { cronJob: opts.cronJob } : {}),
      ...(opts?.proactiveContext ? { proactiveContext: opts.proactiveContext } : {})
    };
    if (result && result.ok === false) {
      if (grantedAlarmBypass) D.peerCoordinator?.clearAlarmBypass?.(key);
      D.peerCoordinator?.clearTurnStarted?.(key);
      D.pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      rollbackWakeTime();
      restoreFiniteSleep();
      D.log(`[reserved2] 唤醒投递被拒 ${key}: ${result.error || '未知错误'}`);
      // [v9] 若是通道本身不可用（限流/额度），先降级再放回队列 ——
      // 这样清扫器重试时用的就是新通道，而不是对着一个已废的通道反复撞。
      const rejectDetail = String(result.error || '投递被拒');
      if (!isLocalPresetError(rejectDetail)) D.noteChannelFailureV2('投递被拒', rejectDetail);
      // [本地防卡死补丁 v3] 放回队列，交给 15 秒清扫器重试，避免消息被静默丢弃
      requeueWakeReasonV2(key, reason, rejectDetail, wakeExtra);
      return { ok: false, skipped: false, reason: 'deliver_rejected', error: rejectDetail };
    } else if (result && (result.queued === true || result.retried === true)) {
      if (grantedAlarmBypass) D.peerCoordinator?.clearAlarmBypass?.(key);
      D.peerCoordinator?.clearTurnStarted?.(key);
      // 入队而非真正在途：保留 pendingWakeKeys，等 DSH 恢复后真正投递的 turn/end 再触发收尾保护；
      // 不能在这里删除，否则补投的唤醒回合会丢失“未设置唤醒配置”的安全兜底。
      armPendingWakeLease(key);
      D.log(`[reserved2] 唤醒已${result.retried ? '排入重试' : '入队'} ${key}（${reason}），等待 DSH 恢复后补投`);
      return { ok: true, queued: true };
    } else {
      // 媒体抓取/降采样耗时可能超过 stall-guard 的 12s 宽限期，真正入 prompt 后刷新武装时间，避免误判陈旧。
      armPendingWakeLease(key);
      return { ok: true, queued: false };
    }
    // ⚠️ 这里**故意不**清零 channelFailStreak（原写法是 else 分支里清零，已删除）。
    //
    // 为什么错：通道限流时 DSH 依然会**接受** prompt（投递返回 ok），失败发生在
    // **回合内部** —— 回合以 reason=error 结束、一个字都没产出。于是互相抵消：
    //   本轮：投递成功 → 清零  …  回合失败 → 计数 1/2
    //   下轮：投递成功 → 清零  …  回合失败 → 计数 1/2   ← 永远停在 1/2
    // 实测（2026-10-15）：日志连刷 10 次「通道失败计数 1/2」，降级从未触发，
    // 机器人一直哑着。真正的「通道是好的」证据在回合结束处（有产出/有动作），
    // 那里的 `if (actionTaken)` 分支才清零。
  } catch (error) {
    if (grantedAlarmBypass) D.peerCoordinator?.clearAlarmBypass?.(key);
    D.peerCoordinator?.clearTurnStarted?.(key);
    D.pendingWakeKeys.delete(key);
    disarmPendingWakeLease(key);
    rollbackWakeTime();
    if (hadFiniteSleep) {
      st.wakeConfig.sleepUntil = prevSleepUntil;
      st.wakeConfig.infinite = false;
      saveSocialV2State();
      setupSleepTimerV2(key);
    }
    D.log(`[reserved2] 唤醒投递失败 ${key}: ${error?.message ?? error}`);
    // [v9] 抛异常也可能是通道不可用（上游 4xx/5xx 被包成异常）→ 同样先降级。
    const failDetail = String(error?.message ?? error ?? '');
    if (!isLocalPresetError(failDetail)) D.noteChannelFailureV2('投递异常', failDetail);
    // [本地防卡死补丁 v3] 抛异常（常见于 DSH 刚重启、瞬时 fetch failed）时原来直接丢弃，
    // 用户的这条消息就永远没有回应。改为放回队列，由清扫器退避重试。
    requeueWakeReasonV2(key, reason, failDetail, wakeExtra);
    return { ok: false, skipped: false, reason: 'deliver_error', error: failDetail };
  }
}

export function cancelReplyCheckV2(key) {
  const st = D.socialV2.conversations.get(key);
  if (!st || !st.replyCheckTimer) return;
  clearTimeout(st.replyCheckTimer);
  st.replyCheckTimer = null;
}

/**
 * 真人在协同群开启新回合或本机转为后手等待时，清理上一轮残留的回复检查与旧互聊排队，
 * 避免旧 replyCheckTimer 偷跑抢答，或回合结束后清扫器继续翻旧账补发。
 */
export function clearStaleGroupWakesV2(key, { clearHumanToo = false } = {}) {
  cancelReplyCheckV2(key);
  const st = D.socialV2.conversations.get(key);
  if (!st) return;
  if (st.pendingWakeTimer && st.pendingWakeReason !== 'timeout') {
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
    st.pendingWakeReason = null;
  }
  if (Array.isArray(st.pendingWakeReasons) && st.pendingWakeReasons.length > 0) {
    const isStaleReason = (r) => {
      const s = String(r ?? '');
      if (
        s === 'replyCheck'
        || s === 'proactiveCheck'
        || s === 'peerTimeout'
        || s.startsWith('peer:')
        || s.startsWith('peerFollow:')
        || s.startsWith('peerSkipped:')
      ) {
        return true;
      }
      if (clearHumanToo && (
        s === 'group:human'
        || s === 'atMention'
        || s === 'nameMention'
        || s === 'keyword'
        || s === 'anyMessage'
        || s === 'question'
        || s === 'speaker'
      )) {
        return true;
      }
      return false;
    };
    const before = st.pendingWakeReasons.length;
    st.pendingWakeReasons = st.pendingWakeReasons.filter((item) => !isStaleReason(item?.reason));
    if (st.pendingWakeReasons.length !== before) {
      D.log(`[peer] ${key} 清理上一轮过期排队唤醒 ${before - st.pendingWakeReasons.length} 条`);
    }
  }
}

export function cancelPhoneResumeV2(key) {
  const st = D.socialV2.conversations.get(key);
  if (!st || !st.phoneResumeTimer) return;
  clearTimeout(st.phoneResumeTimer);
  st.phoneResumeTimer = null;
}

// 手机任务续摊：回合结束后延迟若干秒再唤醒一次，让 AI 回去继续刷手机。
//
// 与 replyCheck 的分工：replyCheck 是「看对方回没回」，续摊是「回去接着干活」。
// 两者若同时排队会互相打断 —— replyCheck 那一眼之后 AI 往往就收尾了，回不到手机上
// （2026-10-22 午间实测：每轮都是 send → wait → set_wake_config → 原地打转）。
// 因此续摊优先：排续摊时取消已排的 replyCheck。
export function schedulePhoneResumeV2(key, delayMs) {
  if (D.cfg.socialV2?.enabled === false) return false;
  if (D.socialV2.paused || D.currentMode !== 'reserved2') return false;
  const st = getSocialV2State(key);
  // 已有真实唤醒 / 有限睡眠 / 续摊在排队时不再重复安排（replyCheck 会被本函数取消，故不检查它）
  if (st.pendingWakeTimer || st.sleepTimer || st.phoneResumeTimer) return false;
  const delay = Math.max(1000, Number(delayMs) || 45000);
  cancelReplyCheckV2(key);
  st.phoneResumeTimer = setTimeout(() => {
    st.phoneResumeTimer = null;
    void sendWakePromptV2(key, 'phoneResume')
      .catch((error) => D.log(`[reserved2] 手机续摊唤醒异常 ${key}: ${error?.message ?? error}`));
  }, delay);
  st.phoneResumeTimer.unref?.();
  D.log(`[reserved2] 已安排手机续摊唤醒 ${key}，${Math.round(delay / 1000)}s 后继续刷`);
  return true;
}

export function scheduleReplyCheckV2(key) {
  if (D.cfg.socialV2?.enabled === false) return;
  if (D.socialV2.paused || D.currentMode !== 'reserved2') return;
  if (D.peerCoordinator?.isWaitingForFirst?.(key)) return;
  // 双 Bot 协同群已有真人消息与对端发言实时唤醒；发完言再排 30s 空 replyCheck
  // 容易在下一次真人消息到来时恰好处在空检回合中并堵塞队列。默认禁用，可通过 disableReplyCheck=false 开启。
  if (D.peerCoordinator?.isEnabledForKey?.(key) && D.cfg.socialV2?.peer?.disableReplyCheck !== false) return;
  const st = getSocialV2State(key);
  // 已有真实唤醒/有限睡眠/回复检查/手机续摊在排队时不再重复安排，避免 AI 被连环唤醒。
  // 续摊也算在内：它已经要回去刷手机了，再排一个「看对方回没回」只会互相打断。
  if (st.pendingWakeTimer || st.sleepTimer || st.replyCheckTimer || st.phoneResumeTimer) return;
  let delay = Math.max(1000, Number(D.cfg.socialV2?.autoReplyCheckMs) || 30000);
  const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
  const recentSelf = recent.filter((m) => m && m.isSelf && Date.now() - Number(m.time || 0) < 15000);
  const askedQuestion = recentSelf.some((m) => /[?？吗呢怎么有没有能不能]/.test(String(m.text || m.plain || '')));
  if (askedQuestion) delay = Math.round(delay * 1.5);
  if (recentSelf.length >= 3) delay = Math.round(delay * 1.3);
  st.replyCheckTimer = setTimeout(() => {
    st.replyCheckTimer = null;
    void sendWakePromptV2(key, 'replyCheck').catch((error) => D.log(`[reserved2] replyCheck 唤醒异常 ${key}:`, error?.message ?? error));
  }, delay);
  st.replyCheckTimer.unref?.();
  D.log(`[reserved2] 已安排回复检查唤醒 ${key}，${Math.round(delay / 1000)}s 后检查`);
}

export function expireStaleTurnTracking(sid) {
  const startedAt = D.v2TurnStartAt.get(sid);
  if (startedAt) {
    D.orphanCollectorSince.delete(sid);
    if (Date.now() - startedAt > D.TURN_TRACK_MAX_MS) {
      D.v2TurnStartAt.delete(sid);
      D.collectors.delete(sid);
      D.log(`[stall-guard] 清除过期的 turn 追踪 sid=${sid}（${Math.round((Date.now() - startedAt) / 60000)} 分钟没有 turn/end）`);
      return true;
    }
    return false;
  }
  if (!D.collectors.has(sid)) {
    D.orphanCollectorSince.delete(sid);
    return false;
  }
  const first = D.orphanCollectorSince.get(sid);
  if (first == null) {
    D.orphanCollectorSince.set(sid, Date.now());
    return false;
  }
  if (Date.now() - first < D.ORPHAN_COLLECTOR_MAX_MS) return false;
  D.collectors.delete(sid);
  D.orphanCollectorSince.delete(sid);
  D.log(`[stall-guard] 清除孤儿 collector sid=${sid}（有 collector 却没有活跃 turn，已持续 ${Math.round((Date.now() - first) / 1000)}s）`);
  return true;
}

function sessionPeerKeys(key, sid) {
  if (!D.cfg?.sharedSession || !sid || !D.keysSharingSession) return [key];
  const peers = D.keysSharingSession(sid);
  return peers.includes(key) ? peers : [key, ...peers];
}

export function isConversationBusyV2(key, st) {
  // [本地诊断补丁] 命中哪个条件就打印哪个，下次卡死不必再逆向。
  if (st && st.pendingWakeTimer) { D.log(`[busy?] ${key}: pendingWakeTimer 非空（合并窗口定时器未清）`); return true; }
  if (D.pendingWakeKeys.has(key)) { D.log(`[busy?] ${key}: pendingWakeKeys 命中（等 turn/end 或 30 分钟租约）`); return true; }
  const qKey = D.sharedSlotFor ? D.sharedSlotFor(key) : key;
  const q = D.promptQueues.get(qKey);
  if (q && (q.running || q.queue.length > 0)) { D.log(`[busy?] ${key}: promptQueue(${qKey}) running=${!!q.running} queue=${q.queue.length}`); return true; }
  const sid = D.state.sessions[key];
  if (sid) {
    const peerBusyKey = sessionPeerKeys(key, sid).find((pk) => pk !== key && D.pendingWakeKeys.has(pk));
    if (peerBusyKey) {
      D.log(`[busy?] ${key}: 共享会话入口 ${peerBusyKey} 正在唤醒/等待回合结束（sid=${sid}）`);
      return true;
    }
    const cleared = expireStaleTurnTracking(sid);
    if (cleared) {
      // 卡死期间被暂存的唤醒必须补发，否则用户那几条消息等于没发。
      for (const pk of sessionPeerKeys(key, sid)) {
        if (pk === key) continue;
        const stx = getSocialV2State(pk);
        if (stx.pendingWakeTimer) continue;
        if (Array.isArray(stx.pendingWakeReasons) && stx.pendingWakeReasons.length) {
          const item = stx.pendingWakeReasons.shift();
          if (item && typeof item === 'object') {
            D.log(`[stall-guard] 补发卡死期间暂存的唤醒 ${pk}: ${item.reason}@seq${item.seq}`);
            scheduleWakeV2(pk, item.reason);
            break;
          }
        }
      }
    }
  }
  if (sid && (D.v2TurnStartAt.has(sid) || D.collectors.has(sid))) {
    D.log(`[busy?] ${key}: turn 未结束 v2TurnStartAt=${D.v2TurnStartAt.has(sid)} collectors=${D.collectors.has(sid)} sid=${sid}`);
    return true;
  }
  return false;
}

// [本地防卡死补丁 v3] 投递失败不丢消息。
// sendWakePromptV2 的两条失败路径（result.ok===false / catch）原来只是把 pendingWakeKeys
// 清掉就完事——那条唤醒对应的 QQ 消息就此永远丢失（2026-10-12 22:00:07 实测到一次
// “唤醒投递失败 … fetch failed”，是开机后 DSH 瞬时不可达，消息被静默吞掉）。
// 这里提供“放回队列 + 由周期清扫重试”的入口，失败分支调用它即可。
export function requeueWakeReasonV2(key, reason, detail, opts = {}) {
  const st = getSocialV2State(key);
  if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
  const seq = st.lastUnreadSeq || 0;
  const wakeExtra = {
    ...(opts?.cronJob ? { cronJob: opts.cronJob } : {}),
    ...(opts?.proactiveContext ? { proactiveContext: opts.proactiveContext } : {})
  };
  const existing = st.pendingWakeReasons.find((r) => r && r.reason === reason);
  if (existing) {
    existing.seq = Math.max(Number(existing.seq) || 0, seq);
    if (wakeExtra.cronJob) existing.cronJob = wakeExtra.cronJob;
    if (wakeExtra.proactiveContext) existing.proactiveContext = wakeExtra.proactiveContext;
  } else {
    st.pendingWakeReasons.push({ reason, seq, ...wakeExtra });
    if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
  }
  D.log(`[stall-guard] 唤醒投递失败，已放回队列等待重试 ${key}（${reason}）${detail ? '：' + detail : ''}`);
}

// 供清扫器使用的静默版忙判定（不打 [busy?] 日志，否则每 15 秒刷屏）
export function isConversationBusyQuietV2(key, st) {
  if (st && st.pendingWakeTimer) return true;
  if (D.pendingWakeKeys.has(key)) return true;
  const qKey = D.sharedSlotFor ? D.sharedSlotFor(key) : key;
  const q = D.promptQueues.get(qKey);
  if (q && (q.running || q.queue.length > 0)) return true;
  const sid = D.state.sessions[key];
  if (!sid) return false;
  if (sessionPeerKeys(key, sid).some((pk) => pk !== key && D.pendingWakeKeys.has(pk))) return true;
  return !!(D.v2TurnStartAt.has(sid) || D.collectors.has(sid));
}

// [本地修复 v8] 闹钟不再依赖 AI 记得「第二步」。
//
// 实测（2026-10-14 18:23）：Bot-Alpha**完全照做了第一步** ——
//   qq_memory_append(category=pendingTask, content="18:23 提醒他喝水", extra.dueAt=18:23) ✅
// 也答应了「收到，18:23准点喊你，我盯着表」，但**从未调用 qq_set_wake_config(sleepUntil=18:23)**。
// 它改用 qq_wait_for_messages 连续干等（90s → 120s → 60s），而模型没有可靠的时间感
// （【当前时间】只在回合开始注入一次），于是漂到 18:26:34 才提醒 —— 迟了 3 分 34 秒。
//
// 修法：把 pendingTask.dueAt 当作**待办层的权威到期时间**，由桥接自己武装闹钟。
// 这样「记下任务」一件事就够了；是否需要再设 sleepUntil 不再取决于模型记不记得。
export function earliestPendingTaskDueV2(st) {
  const tasks = Array.isArray(st?.pendingTasks) ? st.pendingTasks : [];
  let best = null;
  for (const t of tasks) {
    if (!t || t.status !== 'pending') continue;
    const due = Number(t.dueAt);
    if (!Number.isFinite(due) || due <= 0) continue;
    if (best == null || due < best) best = due;
  }
  return best;
}

const OVERDUE_TASK_REARM_COOLDOWN_MS = 120_000;
const OVERDUE_TASK_MAX_NUDGES = 3;
const overdueTaskNudges = new Map();
const lastAutoArmedDue = new Map();

export function armAlarmFromPendingTasksV2(key, st) {
  const wc = st?.wakeConfig;
  if (!wc) return false;
  // AI 自己设了 sleepUntil 就不动它（它可能故意设得比任务更早，比如提前 5 分钟）
  if (wc.sleepUntil) return false;
  const due = earliestPendingTaskDueV2(st);
  if (due == null) return false;
  const now = Date.now();
  if (due <= now) {
    const prev = overdueTaskNudges.get(key);
    if (prev && prev.due === due && (now - prev.lastAt < OVERDUE_TASK_REARM_COOLDOWN_MS || prev.count >= OVERDUE_TASK_MAX_NUDGES)) {
      return false;
    }
    const count = prev && prev.due === due ? prev.count + 1 : 1;
    overdueTaskNudges.set(key, { due, count, lastAt: now });
    wc.sleepUntil = new Date(due).toISOString();
    wc.infinite = false;
    D.log(`[stall-guard] 检测到过期未销账待办任务 → 安排补提醒 ${key}: ${wc.sleepUntil}（第 ${count}/${OVERDUE_TASK_MAX_NUDGES} 次）`);
    saveSocialV2State();
    return true;
  }
  wc.sleepUntil = new Date(due).toISOString();
  wc.infinite = false;
  if (lastAutoArmedDue.get(key) !== due) {
    lastAutoArmedDue.set(key, due);
    D.log(`[stall-guard] 检测到待办任务到期时间 → 自动武装闹钟 ${key}: ${wc.sleepUntil}（AI 无需再调 set_wake_config）`);
  }
  saveSocialV2State();
  setupSleepTimerV2(key);
  return true;
}

export function enforceSleepDeadlineV2(key, st) {
  // 当前模式不允许的会话不武装闹钟（模式切回时由转换路径统一重建），
  // 否则清扫会每 10s 对着 setupSleepTimerV2 的模式门槛空转一次。
  if (!D.isSessionAllowedInCurrentMode(key)) return;
  if (isConversationBusyQuietV2(key, st)) return;
  if (Array.isArray(st?.pendingWakeReasons) && st.pendingWakeReasons.length > 0) return;
  // 先补齐「AI 记了任务但没设闹钟」这个缺口，再走原有的到期兑现逻辑。
  armAlarmFromPendingTasksV2(key, st);
  const wc = st?.wakeConfig;
  if (!wc || wc.infinite || !wc.sleepUntil) {
    const dueNow = earliestPendingTaskDueV2(st);
    if (dueNow == null || dueNow > Date.now()) D.sleepDeadlineFiredAt.delete(key);
    return;
  }
  const until = Date.parse(wc.sleepUntil);
  if (!Number.isFinite(until)) return;
  const now = Date.now();
  if (until > now) {
    // 还没到点：确保定时器在（丢了就补上，兼顾正常路径）
    if (!st.sleepTimer) {
      // 唤醒已计划/在飞/排队时，睡眠定时器是被 scheduleWakeV2 **有意清掉**的，
      // 唤醒路径会兑现或恢复它——这不是断链。此处补武装是误报（2026-11-11 日志
      // 65+ 次「定时器丢失」的来源），还可能与待唤醒竞争造成双唤醒。
      if (isConversationBusyQuietV2(key, st)) return;
      if (Array.isArray(st.pendingWakeReasons) && st.pendingWakeReasons.length > 0) return;
      D.log(`[stall-guard] 有限潜水定时器丢失（sleepUntil=${wc.sleepUntil}），重新武装`);
      setupSleepTimerV2(key);
    }
    return;
  }
  // 已到期。留 5s 宽限：正常到期时 sendWakePromptV2 会先把 sleepUntil 置空，
  // 所以真正走到这里的基本都是「链断了、没人兑现」的情况。
  const overdueMs = now - until;
  if (overdueMs < 5000) return;
  if (isConversationBusyQuietV2(key, st)) return; // 忙就先等（忙本身另有兜底）
  if (now - (D.sleepDeadlineFiredAt.get(key) ?? 0) < 30000) return; // 退避，避免重复补发
  D.sleepDeadlineFiredAt.set(key, now);
  D.log(`[stall-guard] 定时唤醒已过期 ${Math.round(overdueMs / 1000)}s 却从未触发（sleepUntil=${wc.sleepUntil}）→ 立即补发，不再让它睡过头`);
  scheduleWakeV2(key, 'timeout');
}

// 唤醒原因可能带子类型（如 keyword:Bot-Alpha、speaker:昵称），取冒号前的基名计算优先级。
export function wakePriorityV2(reason) {
  const base = String(reason ?? '').split(':')[0];
  return D.WAKE_PRIORITY[base] ?? 0;
}

export function scheduleWakeV2(key, reason, opts = {}) {
  if (D.cfg.socialV2?.enabled === false) return;
  if (D.socialV2.paused) return;
  if (!D.isSessionAllowedInCurrentMode(key)) {
    D.log(`[reserved2] 跳过计划唤醒 ${key}（${reason}）：会话已不在当前模式允许范围内`);
    return;
  }
  const st = getSocialV2State(key);
  const wakeExtra = {
    ...(opts?.cronJob ? { cronJob: opts.cronJob } : {}),
    ...(opts?.proactiveContext ? { proactiveContext: opts.proactiveContext } : {})
  };
  if (st.pendingWakeTimer) {
    // 对端 Bot 短时间连发多条（burst）时，顺延互聊合并窗口，等对端把整段话说完再唤醒一次。
    const cur = st.pendingWakeReason || reason;
    if (String(cur).startsWith('peer:') && String(reason).startsWith('peer:')) {
      clearTimeout(st.pendingWakeTimer);
      const extendMs = Number.isFinite(Number(opts?.delayMs)) ? Math.max(400, Math.round(Number(opts.delayMs))) : 2000;
      st.pendingWakeReason = reason;
      st.pendingWakeOpts = { ...(st.pendingWakeOpts || {}), ...wakeExtra };
      st.pendingWakeTimer = setTimeout(() => {
        st.pendingWakeTimer = null;
        const finalReason = st.pendingWakeReason || reason;
        const finalOpts = st.pendingWakeOpts || {};
        st.pendingWakeReason = null;
        st.pendingWakeOpts = null;
        void sendWakePromptV2(key, finalReason, finalOpts).catch((error) => D.log(`[reserved2] 计划唤醒异常 ${key}:`, error?.message ?? error));
      }, extendMs);
      st.pendingWakeTimer.unref?.();
      D.log(`[peer] ${key} 对端连发消息，顺延互聊唤醒窗口 ${extendMs}ms`);
      return;
    }
    // 合并窗口内已有待发送唤醒：按优先级升级最终原因，避免先概率后 @ 却仍按概率唤醒。
    //
    // [本地防卡死补丁 v7] 但闹钟（timeout）不能被合并掉：它的语义是「承诺到点提醒」，
    // 优先级表里 timeout=30，低于 replyCheck=40，若按常规规则会被贴上别的标签，
    // AI 就不知道这是闹钟、不会说出该提醒的内容。闹钟一律获胜。
    if (reason === 'timeout' && cur !== 'timeout') {
      st.pendingWakeReason = reason;
      st.pendingWakeOpts = wakeExtra;
      D.log(`[stall-guard] 合并窗口内闹钟优先 ${key}: ${cur} -> timeout（闹钟不会被合并丢弃）`);
    } else if (wakePriorityV2(reason) > wakePriorityV2(cur)) {
      st.pendingWakeReason = reason;
      st.pendingWakeOpts = wakeExtra;
      D.log(`[reserved2] 合并窗口内升级唤醒原因 ${key}: ${cur} -> ${reason}`);
    }
    return;
  }
  if (isConversationBusyV2(key, st)) {
    if (!Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons = [];
    const seq = st.lastUnreadSeq || 0;
    // 按 reason 合并，不按 reason+seq 去重（2026-10-20 实测事故）。
    //
    // 旧写法 `reason === r.reason && seq === r.seq` 看似更精确，实际把「同一种原因
    // 但水位涨了」当成新事件：AI 刷手机时回合很长，用户每来一条消息 seq 就 +1，
    // 于是 private@seq200 / @201 / @202… 条条入队。实测 25 分钟堆到 10 条，AI 收尾后
    // stall-guard 每 20 秒补发一条、每条都把它叫醒——用户看到的就是「不聊了还一直被
    // 叫醒」。而这些消息早就被那个长回合处理过了，补发纯属自我骚扰。
    //
    // seq 只用于日志（真正拉消息是 AI 自己调 get_unread_messages），所以同 reason
    // 合并成一条、把 seq 更新成最新水位，语义不变而队列不再堆积。
    const existing = st.pendingWakeReasons.find((r) => r && r.reason === reason);
    if (existing) {
      existing.seq = Math.max(Number(existing.seq) || 0, seq);
      if (wakeExtra.cronJob) existing.cronJob = wakeExtra.cronJob;
      if (wakeExtra.proactiveContext) existing.proactiveContext = wakeExtra.proactiveContext;
    } else {
      st.pendingWakeReasons.push({ reason, seq, ...wakeExtra });
    }
    // 有界队列：最多保留 20 条，防止消息洪峰下无限增长。
    if (st.pendingWakeReasons.length > 20) st.pendingWakeReasons.splice(0, st.pendingWakeReasons.length - 20);
    D.log(`[reserved2] 会话繁忙，暂存唤醒原因 ${key}（${reason}@seq${seq}，队列 ${st.pendingWakeReasons.length} 条）`);
    return { ok: false, skipped: true, deferred: true, reason: 'busy_deferred' };
  }
  cancelReplyCheckV2(key); // 真实唤醒已接管，取消普通回复检查，避免 30s 后再补一刀
  if (st.sleepTimer) {
    clearTimeout(st.sleepTimer);
    st.sleepTimer = null;
  }
  st.pendingWakeReason = reason;
  st.pendingWakeOpts = wakeExtra;
  const hasExplicitDelay = opts && (opts.immediate === true || Number.isFinite(Number(opts.delayMs)));
  const batchMs = hasExplicitDelay
    ? Math.max(50, Math.round(Number.isFinite(Number(opts.delayMs)) ? Number(opts.delayMs) : 300))
    : Math.max(1000, Number(st.wakeConfig?.batchWindowMs) || Number(D.cfg.socialV2?.wake?.batchWindowMs) || 3500);
  st.pendingWakeTimer = setTimeout(() => {
    st.pendingWakeTimer = null;
    const finalReason = st.pendingWakeReason || reason;
    const finalOpts = st.pendingWakeOpts || {};
    st.pendingWakeReason = null;
    st.pendingWakeOpts = null;
    void sendWakePromptV2(key, finalReason, finalOpts).catch((error) => D.log(`[reserved2] 计划唤醒异常 ${key}:`, error?.message ?? error));
  }, batchMs);
  // 与其它 per-conversation 定时器保持一致：别让一个待唤醒定时器把进程钉住不退出。
  st.pendingWakeTimer.unref?.();
  D.log(`[reserved2] 计划唤醒 ${key}（${reason}），${(batchMs / 1000).toFixed(1).replace(/\.0$/, '')}s 后发送`);
}

export function setupSleepTimerV2(key, isRenewal = false) {
  if (D.cfg.socialV2?.enabled === false) return;
  if (!D.isSessionAllowedInCurrentMode(key)) return;
  const st = getSocialV2State(key);
  cancelReplyCheckV2(key); // 有限睡眠配置已接管，取消回复检查
  if (st.sleepTimer) {
    clearTimeout(st.sleepTimer);
    st.sleepTimer = null;
  }
  if (D.socialV2.paused) return;
  const wc = st.wakeConfig;
  if (!wc || wc.infinite || !wc.sleepUntil) return;
  const until = Date.parse(wc.sleepUntil);
  if (!Number.isFinite(until)) return;
  const delay = until - Date.now();
  if (delay <= 0) {
    if (isConversationBusyQuietV2(key, st)) return;
    if (Array.isArray(st.pendingWakeReasons) && st.pendingWakeReasons.length > 0) return;
    const now = Date.now();
    if (now - (D.sleepDeadlineFiredAt.get(key) ?? 0) < 30000) return;
    D.sleepDeadlineFiredAt.set(key, now);
    void sendWakePromptV2(key, 'timeout').catch((error) => D.log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
    return;
  }
  // Node setTimeout 超过 2^31-1ms 会按 1ms 触发；远未来定时器先等满上限后重新续期，而不是提前唤醒。
  const MAX_TIMEOUT_MS = 100009;
  if (delay > MAX_TIMEOUT_MS) {
    st.sleepTimer = setTimeout(() => {
      st.sleepTimer = null;
      setupSleepTimerV2(key, true);
    }, MAX_TIMEOUT_MS);
    st.sleepTimer.unref?.();
    // 续期是每 100s 一次的常态心跳，不打日志（首次武装才打），避免刷屏。
    if (!isRenewal) D.log(`[reserved2] 设置远未来有限潜水定时器 ${key}，${Math.round(delay / 3600000)}h 后到期`);
    return;
  }
  st.sleepTimer = setTimeout(() => {
    st.sleepTimer = null;
    void sendWakePromptV2(key, 'timeout').catch((error) => D.log(`[reserved2] 睡眠到期唤醒异常 ${key}:`, error?.message ?? error));
  }, delay);
  st.sleepTimer.unref?.();
  D.log(`[reserved2] 设置有限潜水定时器 ${key}，剩余 ${Math.round(delay / 1000)}s`);
}

export function cancelProactiveCheckV2(key) {
  const st = D.socialV2.conversations.get(key);
  if (!st || !st.proactiveTimer) return;
  clearTimeout(st.proactiveTimer);
  st.proactiveTimer = null;
}

export function scheduleProactiveCheckV2(key) {
  if (D.cfg.socialV2?.proactive?.enabled === false) return;
  if (D.socialV2.paused || D.currentMode !== 'reserved2') return;
  if (!D.isSessionAllowedInCurrentMode(key)) return;
  const st = getSocialV2State(key);
  if (st.proactiveTimer) return;
  const p = D.cfg.socialV2?.proactive ?? {};
  const min = Math.max(60 * 1000, Number(p.checkIntervalMinMs) || 30 * 60 * 1000);
  const max = Math.max(min, Number(p.checkIntervalMaxMs) || 90 * 60 * 1000);
  const delay = Math.floor(min + Math.random() * (max - min));
  st.proactiveTimer = setTimeout(() => {
    st.proactiveTimer = null;
    ensureWakeableV2(st, { key });
    const now = Date.now();
    if (isBeijingQuietHours(now)) {
      D.log(`[reserved2] 北京静默时段（23:30-08:00），跳过随机主动冒泡 ${key}`);
      scheduleProactiveCheckV2(key);
      return;
    }
    const maxPerDay = resolveProactiveMaxPerDayV2(p.maxPerDay);
    const daily = canTriggerProactiveTodayV2(st, { maxPerDay, nowMs: now });
    if (!daily.allowed) {
      D.log(`[reserved2] 今日主动冒泡已达上限 (${daily.count}/${daily.maxPerDay})，跳过 ${key}`);
      scheduleProactiveCheckV2(key);
      return;
    }
    const idleThreshold = Number(p.idleThresholdMs) || 15 * 60 * 1000;
    const idle = now - (st.lastIncomingAt || 0);
    const probBase = Number(p.probability);
    let prob = Math.min(1, Math.max(0, Number.isFinite(probBase) ? probBase : 0.4));
    const followUp = pickProactiveFollowUpV2(st, now, { key });
    if (followUp?.kind === 'activeThread') prob = Math.min(1, Math.max(prob, 0.75));
    else if (followUp?.kind === 'ephemeral') prob = Math.min(1, prob * 1.5);
    const pendingThoughts = sanitizePendingThoughtsV2(st.pendingThoughts, now).length;
    if (pendingThoughts > 0) prob = Math.min(1, prob * 1.4);
    if (st.lastAiReplyAt && now - Number(st.lastAiReplyAt) < 30 * 60 * 1000) prob *= 0.5;
    const recent = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const aiCount = recent.filter((m) => m && m.isSelf && now - Number(m.time || 0) < 60 * 60 * 1000).length;
    if (aiCount >= 5) prob *= 0.3;
    if (idle >= idleThreshold && Math.random() < prob && !isConversationBusyV2(key, st)) {
      let prevFollowUpCount;
      let prevLastFollowUpAt;
      if (followUp?.kind === 'activeThread' && followUp.thread) {
        prevFollowUpCount = followUp.thread.followUpCount;
        prevLastFollowUpAt = followUp.thread.lastFollowUpAt;
        followUp.thread.followUpCount = (Number(followUp.thread.followUpCount) || 0) + 1;
        followUp.thread.lastFollowUpAt = now;
      }
      noteProactiveTriggerV2(st, now);
      saveSocialV2State();
      const rollbackProactiveQuota = () => {
        let changed = false;
        if (st.proactiveDaily?.date === daily.date && st.proactiveDaily.count > 0) {
          st.proactiveDaily.count -= 1;
          changed = true;
        }
        if (followUp?.kind === 'activeThread' && followUp.thread) {
          followUp.thread.followUpCount = prevFollowUpCount;
          followUp.thread.lastFollowUpAt = prevLastFollowUpAt;
          changed = true;
        }
        if (changed) saveSocialV2State();
      };
      void sendWakePromptV2(key, 'proactiveCheck', followUp ? { proactiveContext: followUp } : {})
        .then((res) => {
          if (!res || res.ok !== true || res.skipped === true) {
            rollbackProactiveQuota();
          }
        })
        .catch((error) => {
          rollbackProactiveQuota();
          D.log(`[reserved2] proactive 唤醒异常 ${key}:`, error?.message ?? error);
        });
    }
    scheduleProactiveCheckV2(key);
  }, delay);
  st.proactiveTimer.unref?.();
  D.log(`[reserved2] 已安排主动机会检查 ${key}，约 ${Math.round(delay / 60000)}min 后`);
}

export function clearSocialV2Timers(key) {
  const st = D.socialV2.conversations.get(key);
  if (!st) return;
  if (st.pendingWakeTimer) {
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
  }
  st.pendingWakeReason = null;
  st.pendingWakeOpts = null;
  if (st.sleepTimer) {
    clearTimeout(st.sleepTimer);
    st.sleepTimer = null;
  }
  if (st.replyCheckTimer) {
    clearTimeout(st.replyCheckTimer);
    st.replyCheckTimer = null;
  }
  if (st.phoneResumeTimer) {
    clearTimeout(st.phoneResumeTimer);
    st.phoneResumeTimer = null;
  }
  if (st.proactiveTimer) {
    clearTimeout(st.proactiveTimer);
    st.proactiveTimer = null;
  }
  if (Array.isArray(st.pendingWakeReasons)) st.pendingWakeReasons.length = 0;
  overdueTaskNudges.delete(key);
  lastAutoArmedDue.delete(key);
}

export function clearAllSocialV2Timers() {
  for (const key of D.socialV2.conversations.keys()) clearSocialV2Timers(key);
  overdueTaskNudges.clear();
  lastAutoArmedDue.clear();
  D.pendingWakeKeys.clear();
  D.wakeConfigUpdatedKeys.clear();
  D.markReadCalledKeys.clear();
  D.wakeConfigMissCount.clear();
  D.messageMediaStore.clear();
}
