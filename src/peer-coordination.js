// 双 Bot 同群协同与防无限互聊熔断（基于本地桥接互调 + OneBot 事件计数）。
//
// 规则：
//  1) 真人在协同群发言时重置连发计数（botReplies = 0）：
//     - 若明确仅 @ 其中一只 Bot（或仅引用其历史消息），被点名者先答、另一只等先手完成后唤醒；
//     - 其余情况（@ 群友 / @ 全体 / 同时 @ 两只 / 随便闲聊）按随机抽签决定先后手（50/50 共享结果）。
//  2) 互聊吐槽上限（maxBotRepliesPerHumanTurn，默认 4 句）：
//     - 统计自上次真人发言起两只 Bot 在该群的累计消息条数（本机发送 + 收到对端 Bot 群消息）；
//     - 达到上限后停止互聊唤醒并拒绝继续发群消息，直至下一条真人消息重置轮次，
//       或群聊无互动满 banterCooldownMs（默认 30 分钟）后自动解除限额。
import crypto from 'node:crypto';

const DEFAULT_BANTER_COOLDOWN_MS = 30 * 60 * 1000;
const SHORT_ACK_RE = /^(?:行|好|好的|好嘞|好吧|收到|收到啦|嗯|嗯嗯|懂了|明白|明白啦|ok|okay|copy|roger|行吧|可以|确实|对|哈哈|哈哈哈|噗|草|啧|喵|over|散了吧|先撤了|撤了|晚安|安|睡了|拜拜)[。！!~～.…、，,\s🌙💤✨]*$/i;
const META_GOODNIGHT_RE = /(?:撤回|取消|不准|别说|那张|表情|贴纸|图片|专利).{0,6}晚安|晚安.{0,4}(?:那张|表情|贴纸|图片|专利)/i;
const TAIL_CLOSING_RE = /(?:^|[，,、—\-\s])(?:好啦[，,]?|好了[，,]?|真)?(?:晚安|早点睡|都睡|先睡|睡了|真睡了|去睡了|去窝着了|散了|散了吧|真散了|散场|先撤|撤了|下线|明天见|拜拜|溜了|收工|回见|好梦|歇了|到此为止|不聊了|先这样|交卷|over)(?:$|[，,、。！!~～.…\s🌙💤✨—\-]|笨蛋|吧|啦|咯|了|哦|哈|喵)/i;
const GRACE_FAREWELL_INTENT_RE = /(?:晚安|好梦|散了|散场|先撤|撤了|先睡|睡了|下线|明天见|拜拜|溜了|收工|回见|歇了|到此为止|不聊了|先这样|over)/i;

/** 判断对端 Bot 消息是否属于「纯短应答」或「明确收尾/晚安告别」，仅用于在 banter 阶段抑制无意义互聊唤醒。 */
export function isClosingOrShortAckPeerMessage(plainContent, { event = null, selfQQ = '' } = {}) {
  const text = String(plainContent ?? '').trim();
  if (!text) return false;
  if (selfQQ && extractAtQQs(event?.message).has(String(selfQQ))) return false;
  if (text.length <= 22 && !/[?？]/.test(text) && SHORT_ACK_RE.test(text)) {
    return true;
  }
  const tail = text.slice(-36).trim();
  if (!tail || /[?？]/.test(tail) || META_GOODNIGHT_RE.test(tail)) return false;
  const clauses = tail.split(/[。！？!\n]+/).map((s) => s.trim()).filter(Boolean);
  if (clauses.length === 0) return false;
  const lastTwo = clauses.slice(-2);
  if (lastTwo.some((c) => TAIL_CLOSING_RE.test(c))) return true;
  return lastTwo.length === 2 && TAIL_CLOSING_RE.test(lastTwo.join('，'));
}

/** 判断本次拟发送文本是否满足「熔断后唯一一次简短告别宽限」。 */
export function isShortGraceFarewell(texts, { maxChars = 40 } = {}) {
  if (!Array.isArray(texts) || texts.length !== 1) return false;
  const t = String(texts[0] ?? '').trim();
  if (t.length < 2 || t.length > maxChars) return false;
  if (t.includes('\n') || /[?？]/.test(t)) return false;
  if (META_GOODNIGHT_RE.test(t)) return false;
  return GRACE_FAREWELL_INTENT_RE.test(t);
}

/** 从 OneBot 消息段里提取显式 @ 的 QQ 号集合（忽略 all）。 */
export function extractAtQQs(segments) {
  const out = new Set();
  if (!Array.isArray(segments)) return out;
  for (const seg of segments) {
    if (seg?.type !== 'at') continue;
    const qq = String(seg.data?.qq ?? '').trim();
    if (qq && qq !== 'all' && /^\d+$/.test(qq)) out.add(qq);
  }
  return out;
}

/** 从显示名（如「Bot-Beta（Bot-Beta）」）与显式别名表提取去重后的称呼词列表。 */
export function normalizePeerAliases(name = '', explicitAliases = []) {
  const set = new Set();
  const add = (s) => {
    const t = String(s ?? '').trim();
    if (t.length >= 2) set.add(t);
  };
  if (Array.isArray(explicitAliases)) {
    for (const a of explicitAliases) add(a);
  }
  const rawName = String(name ?? '').trim();
  if (rawName) {
    for (const part of rawName.split(/[（()）/\s,，、]+/)) add(part);
  }
  return [...set];
}

/**
 * 根据显式 @、单方引用、以及纯文本单方点名判断是否存在「明确只找其中一只 Bot」的场景。
 * 优先级：显式 @ > 引用回复 > 正文单方称呼 > 随机抽签。
 */
export function detectAddressedOrder({
  event,
  selfQQ,
  peerQQ,
  quoteTargetIsSelf = false,
  quoteTargetIsPeer = false,
  plainContent = '',
  selfAliases = [],
  peerAliases = [],
}) {
  const atQQs = extractAtQQs(event?.message);
  if (atQQs.size > 0) {
    const atSelf = Boolean(selfQQ && atQQs.has(selfQQ));
    const atPeer = Boolean(peerQQ && atQQs.has(peerQQ));
    if (atSelf && !atPeer) return 'self';
    if (atPeer && !atSelf) return 'peer';
    return 'random';
  }
  if (quoteTargetIsSelf && !quoteTargetIsPeer) return 'self';
  if (quoteTargetIsPeer && !quoteTargetIsSelf) return 'peer';

  const text = String(plainContent ?? '').trim();
  if (text && (selfAliases.length > 0 || peerAliases.length > 0)) {
    const lower = text.toLowerCase();
    const hitSelf = selfAliases.some((a) => a && lower.includes(String(a).toLowerCase()));
    const hitPeer = peerAliases.some((a) => a && lower.includes(String(a).toLowerCase()));
    if (hitSelf && !hitPeer) return 'self';
    if (hitPeer && !hitSelf) return 'peer';
  }
  return 'random';
}

/** 从 OneBot 原始消息段构造跨账号一致的归一化文本（避免本地群名片/语音转写差异导致双 Bot 签名漂移）。 */
function canonicalSegmentsForSig(segments, fallbackPlain = '') {
  if (!Array.isArray(segments) || segments.length === 0) {
    return String(fallbackPlain ?? '').trim().slice(0, 80);
  }
  const parts = [];
  for (const seg of segments) {
    const t = String(seg?.type ?? '').trim();
    if (!t) continue;
    if (t === 'text') {
      const s = String(seg?.data?.text ?? '').replace(/\s+/g, ' ').trim();
      if (s) parts.push(s);
    } else if (t === 'at') {
      parts.push(`@:${String(seg?.data?.qq ?? '').trim()}`);
    } else if (t === 'face') {
      parts.push(`face:${String(seg?.data?.id ?? '')}`);
    } else if (t === 'reply') {
      parts.push('reply');
    } else if (t === 'image' || t === 'mface' || t === 'record' || t === 'video' || t === 'file' || t === 'forward') {
      parts.push(`[${t}]`);
    } else {
      parts.push(`[${t}]`);
    }
  }
  const joined = parts.join('|').trim();
  return (joined || String(fallbackPlain ?? '').trim()).slice(0, 80);
}

/** 构造用于双桥共享抽签的稳定签名（跨账号 message_id 不同，改用群+人+3秒窗+原始段摘要）。 */
export function buildHumanMessageSignature(key, event, plainContent, bucketOffset = 0) {
  const uid = String(event?.user_id ?? event?.sender?.user_id ?? '');
  const sec = Number(event?.time) > 0 ? Number(event.time) : Math.floor(Date.now() / 1000);
  const bucket = Math.floor(sec / 3) + (Number(bucketOffset) || 0);
  const snippet = canonicalSegmentsForSig(event?.message, plainContent);
  return crypto.createHash('sha256').update(`${key}|${uid}|${bucket}|${snippet}`).digest('hex').slice(0, 24);
}

export function createPeerCoordinator(deps = {}) {
  const {
    getCfg = () => ({}),
    getSelfId = () => '',
    scheduleWake = () => {},
    onRoundReset = () => {},
    onWaitForFirst = () => {},
    log = () => {},
    fetchFn = globalThis.fetch,
    randomBit = () => crypto.randomInt(2),
    now = () => Date.now()
  } = deps;

  /** key -> { roundId, botReplies, waitingForFirst, firstQQ, lastHumanAt, lastHumanSig, waitTimer, settleTimer } */
  const rounds = new Map();
  /** sig -> { firstQQ, at }（Coordinator 节点短期去重抽签结果） */
  const claimCache = new Map();

  function peerConfig() {
    return getCfg()?.socialV2?.peer ?? null;
  }

  function resolveSelfQQ() {
    const p = peerConfig();
    const s = String(getSelfId?.() || p?.selfQQ || getCfg()?.snowluma?.selfQQ || '').trim();
    return s;
  }

  function resolvePeerQQ() {
    return String(peerConfig()?.peerQQ ?? '').trim();
  }

  function isEnabledForKey(key) {
    const p = peerConfig();
    if (!p?.enabled) return false;
    if (!String(key ?? '').startsWith('group:')) return false;
    const peerQQ = resolvePeerQQ();
    if (!peerQQ) return false;
    const allow = Array.isArray(p.groups) && p.groups.length
      ? p.groups.map((g) => String(g).startsWith('group:') ? String(g) : `group:${String(g).trim()}`)
      : null;
    if (allow && !allow.includes(key)) return false;
    return true;
  }

  function maxReplies() {
    const p = peerConfig();
    const n = Number(p?.maxBotRepliesPerHumanTurn ?? p?.maxBotRepliesPerHuman);
    return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 4;
  }

  function cooldownMs() {
    const raw = peerConfig()?.banterCooldownMs;
    if (raw === undefined || raw === null || raw === '') return DEFAULT_BANTER_COOLDOWN_MS;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DEFAULT_BANTER_COOLDOWN_MS;
  }

  function getRound(key) {
    let r = rounds.get(key);
    if (!r) {
      r = {
        roundId: 0,
        botReplies: 0,
        alarmBypass: 0,
        graceUsed: false,
        activeTurnSig: '',
        waitingForFirst: false,
        firstQQ: '',
        lastHumanAt: 0,
        lastActivityAt: 0,
        lastHumanSig: '',
        lastHumanPrevSig: '',
        waitTimer: null,
        settleTimer: null
      };
      rounds.set(key, r);
    }
    return r;
  }

  function maybeResetOnCooldown(key, r, nowMs = now()) {
    const cd = cooldownMs();
    if (cd <= 0 || r.botReplies <= 0 || !r.lastActivityAt) return false;
    if (nowMs - r.lastActivityAt < cd) return false;
    const prev = r.botReplies;
    const idleMin = Math.round((nowMs - r.lastActivityAt) / 60_000);
    r.botReplies = 0;
    r.alarmBypass = 0;
    r.graceUsed = false;
    r.lastActivityAt = 0;
    log(`[peer] ${key} 群聊无互动已满 ${idleMin} 分钟（>= ${Math.round(cd / 60_000)} 分钟），自动解除互聊限额（${prev}/${maxReplies()} -> 0/${maxReplies()}）`);
    return true;
  }

  function clearWaitTimers(r) {
    if (r.waitTimer) { clearTimeout(r.waitTimer); r.waitTimer = null; }
    if (r.settleTimer) { clearTimeout(r.settleTimer); r.settleTimer = null; }
  }

  function pruneClaims(now = Date.now()) {
    for (const [k, v] of claimCache.entries()) {
      if (now - v.at > 60_000) claimCache.delete(k);
    }
  }

  /**
   * 抽签裁判端点：同一 sig（或紧邻前一个 3 秒桶 prevSig）首次命中按 50/50 决定先手 QQ，后续询问返回同一结果。
   */
  function claimFirstSpeaker({ sig, prevSig = '', selfQQ, peerQQ }) {
    const now = Date.now();
    pruneClaims(now);
    const existing = (sig && claimCache.get(sig)) || (prevSig && claimCache.get(prevSig)) || null;
    if (existing) {
      if (sig && !claimCache.has(sig)) claimCache.set(sig, existing);
      return existing.firstQQ;
    }
    const a = String(selfQQ || '').trim();
    const b = String(peerQQ || '').trim();
    if (!a || !b) return a || b || '';
    const firstQQ = randomBit() === 0 ? a : b;
    const entry = { firstQQ, at: now };
    if (sig) claimCache.set(sig, entry);
    if (prevSig && !claimCache.has(prevSig)) claimCache.set(prevSig, entry);
    return firstQQ;
  }

  async function resolveRandomFirstQQ(sig, prevSig, selfQQ, peerQQ) {
    const p = peerConfig() || {};
    const coordUrl = String(p.coordinatorUrl ?? '').trim().replace(/\/+$/, '');
    const myPort = Number(getCfg()?.consolePort) || 3100;
    const isLocalCoord = !coordUrl || coordUrl.endsWith(`:${myPort}`);
    if (isLocalCoord) {
      return claimFirstSpeaker({ sig, prevSig, selfQQ, peerQQ });
    }
    try {
      const res = await fetchFn(`${coordUrl}/api/peer/claim`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(p.secret ? { 'x-peer-secret': String(p.secret) } : {})
        },
        body: JSON.stringify({ sig, prevSig, a: selfQQ, b: peerQQ }),
        signal: AbortSignal.timeout(900)
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.ok && data.firstQQ) return String(data.firstQQ);
    } catch { /* 对端不可达时退回双方一致的哈希奇偶，防止卡死 */ }
    const sorted = [selfQQ, peerQQ].sort();
    const parity = Number.parseInt(sig.slice(0, 2), 16) & 1;
    return sorted[parity] || selfQQ;
  }

  function releaseSecondSpeaker(key, reason, delayMs) {
    const r = getRound(key);
    maybeResetOnCooldown(key, r);
    if (!r.waitingForFirst) return;
    r.waitingForFirst = false;
    clearWaitTimers(r);
    if (r.botReplies >= maxReplies()) {
      log(`[peer] ${key} 后手准备接话时已达 ${r.botReplies}/${maxReplies()} 句上限，跳过唤醒`);
      return;
    }
    scheduleWake(key, reason, { delayMs });
  }

  async function postPeerEvent(payload) {
    const p = peerConfig() || {};
    const peerUrl = String(p.peerApiUrl ?? p.peerUrl ?? '').trim().replace(/\/+$/, '');
    if (!peerUrl) return;
    try {
      await fetchFn(`${peerUrl}/api/peer/event`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(p.secret ? { 'x-peer-secret': String(p.secret) } : {})
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(1200)
      });
    } catch { /* 对端尚未启动或重启中，不阻塞主流程 */ }
  }

  /**
   * 仅处理协同群内的消息；返回 { handled: true } 表示本次唤醒已由协同器接管，调用方不应重复 scheduleWake。
   */
  async function handleGroupInbound(key, { event, plainContent, quoteTargetIsSelf = false, quoteTargetIsPeer = false, wakeReasonFallback = 'group:human' }) {
    if (!isEnabledForKey(key)) return { handled: false };
    const selfQQ = resolveSelfQQ();
    const peerQQ = resolvePeerQQ();
    const senderQQ = String(event?.user_id ?? event?.sender?.user_id ?? '').trim();
    const p = peerConfig() || {};
    const limit = maxReplies();
    const r = getRound(key);

    // 1) 收到对端 Bot 发来的群消息：计入本轮发言次数，绝不重置计数器（除非已满无互动冷却期）
    const nowMs = now();
    if (senderQQ && senderQQ === peerQQ) {
      maybeResetOnCooldown(key, r, nowMs);
      r.botReplies += 1;
      r.lastActivityAt = nowMs;
      if (r.botReplies > limit) {
        r.graceUsed = true;
      }
      const peerLabel = String(p.peerName || peerQQ);
      if (r.waitingForFirst) {
        // 先手已发言：短等待批完先手可能存在的连发再唤醒后手
        const settleMs = Math.max(300, Number(p.secondAfterPeerDelayMs) || 1200);
        if (r.settleTimer) clearTimeout(r.settleTimer);
        r.settleTimer = setTimeout(() => {
          releaseSecondSpeaker(key, `peerFollow:${peerLabel}`, 200);
        }, settleMs);
        log(`[peer] ${key} 收到先手 ${peerLabel} 发言（${r.botReplies}/${limit} 句），${settleMs}ms 后唤醒本机后手`);
        return { handled: true, isPeer: true };
      }
      if (r.botReplies >= limit) {
        log(`[peer] ${key} 已达本轮互聊上限（${r.botReplies}/${limit} 句），跳过唤醒并等待真人发言`);
        return { handled: true, isPeer: true, suppressed: true };
      }
      if (p.suppressClosingBanterWake !== false && isClosingOrShortAckPeerMessage(plainContent, { event, selfQQ })) {
        log(`[peer] ${key} 收到 ${peerLabel} 收尾/短应答发言（${r.botReplies}/${limit} 句），跳过互聊唤醒`);
        return { handled: true, isPeer: true, suppressed: true, suppressReason: 'closing_or_ack' };
      }
      const banterDelay = Math.max(400, Number(p.banterDelayMs) || 1400);
      scheduleWake(key, `peer:${peerLabel}`, { delayMs: banterDelay });
      log(`[peer] ${key} 收到 ${peerLabel} 发言（${r.botReplies}/${limit} 句），${banterDelay}ms 后唤醒接话`);
      return { handled: true, isPeer: true };
    }

    // 2) 真人消息：开新一轮、清零互聊计数器并决定先后手
    clearWaitTimers(r);
    const myRound = ++r.roundId;
    r.waitingForFirst = false;
    r.botReplies = 0;
    r.alarmBypass = 0;
    r.graceUsed = false;
    r.lastHumanAt = nowMs;
    r.lastActivityAt = nowMs;
    const sig = buildHumanMessageSignature(key, event, plainContent, 0);
    const prevSig = buildHumanMessageSignature(key, event, plainContent, -1);
    r.lastHumanSig = sig;
    r.lastHumanPrevSig = prevSig;
    try { onRoundReset(key); } catch {}

    const selfAliases = normalizePeerAliases(p.selfName, p.selfAliases);
    const peerAliases = normalizePeerAliases(p.peerName, p.peerAliases);
    const addressed = detectAddressedOrder({
      event,
      selfQQ,
      peerQQ,
      quoteTargetIsSelf,
      quoteTargetIsPeer,
      plainContent,
      selfAliases,
      peerAliases,
    });
    let firstQQ;
    let orderSource = addressed;
    if (addressed === 'self') firstQQ = selfQQ;
    else if (addressed === 'peer') firstQQ = peerQQ;
    else firstQQ = await resolveRandomFirstQQ(sig, prevSig, selfQQ, peerQQ);

    // 防止 await 期间已有更新的真人消息抢先开了新一轮，旧回合返回后倒灌覆盖新回合状态。
    if (r.roundId !== myRound) {
      log(`[peer] ${key} 回合 #${myRound} 在抽签等待期间已被 #${r.roundId} 取代，丢弃过期判定`);
      return { handled: true, stale: true, sig };
    }

    r.firstQQ = firstQQ;
    const amIFirst = firstQQ === selfQQ;
    const firstDelay = Math.max(200, Number(p.firstDelayMs) || 900);
    const secondWait = Math.max(3000, Number(p.secondWaitMs) || 15000);
    const randomSecondWait = Math.max(3000, Number(p.randomSecondWaitMs) || Math.min(secondWait, 10000));
    const effectiveWait = orderSource === 'random' ? Math.min(secondWait, randomSecondWait) : secondWait;

    if (amIFirst) {
      r.waitingForFirst = false;
      scheduleWake(key, addressed === 'self' ? 'atMention' : wakeReasonFallback, { delayMs: firstDelay });
      log(`[peer] ${key} 新回合 #${r.roundId}（${orderSource}）：本机先手（${firstDelay}ms 后唤醒）`);
      return { handled: true, role: 'first', sig };
    }

    r.waitingForFirst = true;
    try { onWaitForFirst(key); } catch {}
    const expectedRound = r.roundId;
    r.waitTimer = setTimeout(() => {
      const cur = getRound(key);
      if (cur.roundId !== expectedRound || !cur.waitingForFirst) return;
      log(`[peer] ${key} 等待先手超时（${effectiveWait}ms），唤醒本机接管回答`);
      releaseSecondSpeaker(key, 'peerTimeout', 200);
    }, effectiveWait);
    log(`[peer] ${key} 新回合 #${r.roundId}（${orderSource}）：本机后手（等待先手 ${peerQQ}，上限 ${effectiveWait}ms）`);
    return { handled: true, role: 'second', sig };
  }

  function grantAlarmBypass(key, count = 1, { reason = '' } = {}) {
    if (!isEnabledForKey(key)) return false;
    const r = getRound(key);
    maybeResetOnCooldown(key, r);
    const n = Math.max(1, Math.min(2, Math.floor(Number(count) || 1)));
    r.alarmBypass = Math.max(Number(r.alarmBypass) || 0, n);
    if (r.botReplies >= maxReplies()) {
      log(`[peer] ${key} 闹钟/定时任务唤醒授予 ${r.alarmBypass} 条免熔断群发额度（${reason || 'alarm'}，当前互聊计数 ${r.botReplies}/${maxReplies()}）`);
    }
    return true;
  }

  function clearAlarmBypass(key) {
    if (!isEnabledForKey(key)) return;
    const r = rounds.get(key);
    if (r) r.alarmBypass = 0;
  }

  function noteSelfGroupSend(key, count = 1) {
    if (!isEnabledForKey(key)) return;
    const nowMs = now();
    const r = getRound(key);
    maybeResetOnCooldown(key, r, nowMs);
    const n = Math.max(1, Number(count) || 1);
    if (r.alarmBypass > 0) {
      r.alarmBypass = Math.max(0, r.alarmBypass - n);
    }
    r.botReplies += n;
    r.lastActivityAt = nowMs;
  }

  function noteTurnStarted(key) {
    if (!isEnabledForKey(key)) return;
    const r = getRound(key);
    r.activeTurnSig = r.lastHumanSig;
  }

  function clearTurnStarted(key) {
    if (!isEnabledForKey(key)) return;
    const r = rounds.get(key);
    if (r) r.activeTurnSig = '';
  }

  function markGraceFarewellUsed(key) {
    if (!isEnabledForKey(key)) return;
    const r = getRound(key);
    r.graceUsed = true;
    log(`[peer] ${key} 已使用本轮唯一短告别宽限（${r.botReplies}/${maxReplies()}）`);
    void postPeerEvent({
      type: 'graceUsed',
      key,
      sig: r.lastHumanSig,
      fromQQ: resolveSelfQQ()
    });
  }

  function canSendInGroup(key, plannedCount = 1, opts = {}) {
    if (!isEnabledForKey(key)) return { allowed: true };
    const nowMs = now();
    const r = getRound(key);
    maybeResetOnCooldown(key, r, nowMs);
    const limit = maxReplies();
    const planned = Math.max(1, Math.floor(Number(plannedCount) || 1));
    const normalRemaining = Math.max(0, limit - r.botReplies);
    const bypassRemaining = Math.max(0, Number(r.alarmBypass) || 0);
    const effectiveRemaining = Math.max(normalRemaining, bypassRemaining);
    if (effectiveRemaining <= 0) {
      if (
        peerConfig()?.graceFarewellEnabled !== false
        && opts?.allowGraceFarewell === true
        && planned === 1
        && r.botReplies === limit
        && !r.graceUsed
        && isShortGraceFarewell(opts?.texts)
      ) {
        return {
          allowed: true,
          botReplies: r.botReplies,
          limit,
          remaining: 1,
          plannedCount: 1,
          viaAlarmBypass: false,
          viaGraceFarewell: true
        };
      }
      const cd = cooldownMs();
      const remainMin = (cd > 0 && r.lastActivityAt > 0)
        ? Math.max(1, Math.ceil((cd - (nowMs - r.lastActivityAt)) / 60_000))
        : 0;
      return {
        allowed: false,
        botReplies: r.botReplies,
        limit,
        remaining: 0,
        plannedCount: planned,
        reason: `本轮双 Bot 在群里已累计发言 ${r.botReplies}/${limit} 句，已触发防刷屏熔断；请调用 qq_mark_read 结束本轮并等待真人再次发言${remainMin > 0 ? `（或无互动冷却约 ${remainMin} 分钟后自动解除）` : ''}`
      };
    }
    if (planned > effectiveRemaining) {
      const reason = normalRemaining === 0
        ? `本次闹钟/定时任务仅授予 ${effectiveRemaining} 条免熔断群发额度，计划发送 ${planned} 条超出上限；请合并为不超过 ${effectiveRemaining} 条简短提醒发出`
        : `本轮双 Bot 在群里仅剩 ${effectiveRemaining}/${limit} 句额度，本次计划发送 ${planned} 条将超出上限；请精简至不超过 ${effectiveRemaining} 条或调用 qq_mark_read 结束本轮`;
      return {
        allowed: false,
        botReplies: r.botReplies,
        limit,
        remaining: effectiveRemaining,
        plannedCount: planned,
        reason
      };
    }
    return {
      allowed: true,
      botReplies: r.botReplies,
      limit,
      remaining: effectiveRemaining,
      plannedCount: planned,
      viaAlarmBypass: normalRemaining === 0 && bypassRemaining > 0
    };
  }

  function notifyTurnEnded(key, { sent = false, hasQueuedHumanWake = false } = {}) {
    if (!isEnabledForKey(key)) return;
    const r = getRound(key);
    r.alarmBypass = 0;
    const turnSig = r.activeTurnSig || r.lastHumanSig;
    r.activeTurnSig = '';
    if (!sent && ((turnSig && r.lastHumanSig && turnSig !== r.lastHumanSig) || hasQueuedHumanWake)) {
      log(`[peer] ${key} 结束的旧回合不对应当前人类轮次（或有新人类唤醒排队），跳过发送 turnDone(sent=false)`);
      return;
    }
    void postPeerEvent({
      type: 'turnDone',
      key,
      sig: turnSig,
      sent: Boolean(sent),
      fromQQ: resolveSelfQQ()
    });
  }

  function handlePeerEvent(body) {
    const key = String(body?.key ?? '').trim();
    if (!isEnabledForKey(key)) return { ok: false, ignored: true };
    const type = String(body?.type ?? '');
    if (type === 'graceUsed') {
      const r = getRound(key);
      const bodySig = String(body?.sig ?? '').trim();
      if (bodySig && r.lastHumanSig && bodySig !== r.lastHumanSig && bodySig !== r.lastHumanPrevSig) {
        return { ok: true, ignored: true, reason: 'stale-sig' };
      }
      r.graceUsed = true;
      return { ok: true };
    }
    if (type === 'turnDone') {
      const r = getRound(key);
      const bodySig = String(body?.sig ?? '').trim();
      if (bodySig && r.lastHumanSig && bodySig !== r.lastHumanSig && bodySig !== r.lastHumanPrevSig) {
        return { ok: true, ignored: true, reason: 'stale-sig' };
      }
      if (r.waitingForFirst) {
        if (!body?.sent) {
          log(`[peer] ${key} 对端先手回合结束且未发言，立即唤醒本机后手`);
          releaseSecondSpeaker(key, `peerSkipped:${peerConfig()?.peerName || resolvePeerQQ()}`, 300);
        } else {
          // 对端已发消息：若 OneBot 推送稍慢于 turnDone，留 1500ms 给消息落未读后再放行
          const settleMs = Math.max(500, Number(peerConfig()?.secondAfterPeerDelayMs) || 1200);
          if (!r.settleTimer) {
            r.settleTimer = setTimeout(() => {
              releaseSecondSpeaker(key, `peerFollow:${peerConfig()?.peerName || resolvePeerQQ()}`, 200);
            }, settleMs);
          }
        }
      }
      return { ok: true };
    }
    return { ok: true, ignored: true };
  }

  function promptStatusLine(key) {
    if (!isEnabledForKey(key)) return '';
    const p = peerConfig() || {};
    const r = getRound(key);
    maybeResetOnCooldown(key, r);
    const limit = maxReplies();
    const cd = cooldownMs();
    const cdHint = cd > 0 ? `（无互动满 ${Math.round(cd / 60_000)} 分钟后自动重置）` : '';
    const selfLabel = p.selfName || resolveSelfQQ();
    const peerLabel = p.peerName || resolvePeerQQ();
    const remain = Math.max(0, limit - r.botReplies);
    const bypass = Math.max(0, Number(r.alarmBypass) || 0);
    const warn = (r.botReplies >= limit && bypass > 0)
      ? `已达互聊上限，但本次为到期闹钟/定时任务唤醒，已额外授予 ${bypass} 条免熔断群发额度（请合并为 ${bypass} 条简短提醒发出，不要展开互聊）。`
      : (remain === 0
        ? ((p.graceFarewellEnabled !== false && !r.graceUsed && r.botReplies === limit)
          ? `已达本轮 ${limit} 句上限${cdHint}；常规群发将被拦截并自动暂存草稿位，仅保留 1 次简短告别宽限（≤40字纯文本收尾，如晚安/散了）。`
          : `已达本轮 ${limit} 句上限且告别宽限已用完，请直接 qq_mark_read 结束本轮等待真人发言${cdHint}。`)
        : (remain === 1
          ? `只剩最后 1 句额度，说完这轮直接收尾，等真人再说话${cdHint}。`
          : `若无必要可适时收尾；达到 ${limit} 句将自动停聊等待真人${cdHint}。`));
    return `【同群协作】你是 ${selfLabel}，同群另一位机器人是 ${peerLabel}；本轮真人发言后双 Bot 合计已发 ${r.botReplies}/${limit} 句，${warn}\n\n`;
  }

  function isWaitingForFirst(key) {
    if (!isEnabledForKey(key)) return false;
    return Boolean(rounds.get(key)?.waitingForFirst);
  }

  function statusForKey(key) {
    if (!isEnabledForKey(key)) return null;
    const nowMs = now();
    const r = getRound(key);
    maybeResetOnCooldown(key, r, nowMs);
    const cd = cooldownMs();
    const cooldownRemainingMs = (cd > 0 && r.botReplies > 0 && r.lastActivityAt > 0)
      ? Math.max(0, cd - (nowMs - r.lastActivityAt))
      : 0;
    return {
      roundId: r.roundId,
      botReplies: r.botReplies,
      alarmBypass: Number(r.alarmBypass) || 0,
      graceUsed: Boolean(r.graceUsed),
      limit: maxReplies(),
      waitingForFirst: r.waitingForFirst,
      firstQQ: r.firstQQ,
      lastActivityAt: r.lastActivityAt,
      cooldownMs: cd,
      cooldownRemainingMs
    };
  }

  return {
    isEnabledForKey,
    isWaitingForFirst,
    handleGroupInbound,
    grantAlarmBypass,
    clearAlarmBypass,
    noteTurnStarted,
    clearTurnStarted,
    markGraceFarewellUsed,
    noteSelfGroupSend,
    canSendInGroup,
    notifyTurnEnded,
    claimFirstSpeaker,
    handlePeerEvent,
    promptStatusLine,
    statusForKey
  };
}
