// 空闲期会话滚动换新引擎（SESSION_ROLL · Phase 1C）。
//
// 核心目标：在不碰 DSH compaction-basic 压缩线（防 code=4026 压缩自锁）的前提下，
// 在会话累计轮数或输入体积达到预算、且所有共享入口连续空闲 >= 45 分钟时，
// 先强制同步执行一次主动记忆提纯并校验近况卡非空，再无感重置映射并归档旧 DSH 会话。

import { isPeakAt } from '../model-prices.js';

export const SESSION_ROLLOVER_DEFAULTS = {
  enabled: false,
  minTurnsBeforeRoll: 12,
  hardMinTurnsBeforeRoll: 6,
  softTurns: 60,
  softInputTokens: 120_000,
  hardInputTokens: 220_000,
  idleMs: 45 * 60 * 1000,
  hardIdleMs: 10 * 60 * 1000,
  checkIntervalMs: 5 * 60 * 1000,
  cooldownMs: 30 * 60 * 1000,
  preferOffPeak: true
};

function resolveHardIdleMs(cfg) {
  const raw = cfg?.hardIdleMs;
  if (raw !== undefined && raw !== null && Number.isFinite(Number(raw))) {
    return Math.max(0, Number(raw));
  }
  return Math.min(Number(cfg?.idleMs) || SESSION_ROLLOVER_DEFAULTS.idleMs, SESSION_ROLLOVER_DEFAULTS.hardIdleMs);
}

/**
 * 纯判定函数：给定单个 DSH 会话及其全部共享入口的状态，决定此刻是否应滚动换新。
 */
export function evaluateSessionRolloverCandidate({
  sessionId = '',
  keys = [],
  metrics = {},
  idleMs = 0,
  busy = false,
  hasPendingWakes = false,
  hasActiveWaits = false,
  isPeak = false,
  config = {}
} = {}) {
  const cfg = { ...SESSION_ROLLOVER_DEFAULTS, ...(config || {}) };
  if (!cfg.enabled) return { shouldRoll: false, reason: 'disabled' };
  if (!sessionId || !Array.isArray(keys) || keys.length === 0) {
    return { shouldRoll: false, reason: 'no_session' };
  }
  if (busy) return { shouldRoll: false, reason: 'busy' };
  if (hasPendingWakes) return { shouldRoll: false, reason: 'pending_wakes' };
  if (hasActiveWaits) return { shouldRoll: false, reason: 'active_waits' };

  const turns = Number(metrics?.turns) || 0;
  const lastInputTokens = Number(metrics?.lastInputTokens) || 0;

  // 硬上限：达到硬上限且仅需短空闲窗口即可滚动，防止深夜长聊卡死在 45 分钟空闲门槛上
  if (turns >= cfg.hardMinTurnsBeforeRoll && lastInputTokens >= cfg.hardInputTokens) {
    const hardIdleMs = resolveHardIdleMs(cfg);
    if (idleMs < hardIdleMs) return { shouldRoll: false, reason: 'not_idle_enough' };
    return { shouldRoll: true, reason: 'hard_input' };
  }

  if (idleMs < cfg.idleMs) return { shouldRoll: false, reason: 'not_idle_enough' };

  const softTurnsHit = turns >= cfg.softTurns;
  const softInputHit = turns >= cfg.minTurnsBeforeRoll && lastInputTokens >= cfg.softInputTokens;
  if (!softTurnsHit && !softInputHit) {
    return { shouldRoll: false, reason: 'below_threshold' };
  }

  if (cfg.preferOffPeak && isPeak) {
    return { shouldRoll: false, reason: 'peak_hours_deferred' };
  }

  if (softTurnsHit) return { shouldRoll: true, reason: 'soft_turns' };
  return { shouldRoll: true, reason: 'soft_input' };
}

/**
 * 创建会话滚动换新管理器。
 */
export function createSessionRollover({
  config = {},
  getActiveSessions = () => new Map(),
  getSessionMetrics = () => ({ turns: 0, steps: 0, lastInputTokens: 0, maxInputTokens: 0, totalTokens: 0, lastAt: 0 }),
  getSessionIdleState = () => ({ idleMs: 0, busy: true, hasPendingWakes: false, hasActiveWaits: false, lastActivityAt: 0 }),
  activeMemory = null,
  resetSessionMapping = () => null,
  stopSessionWork = async () => {},
  archiveSession = async () => {},
  isPeakAt: isPeakFn = isPeakAt,
  log = () => {},
  now = () => Date.now()
} = {}) {
  const opts = { ...SESSION_ROLLOVER_DEFAULTS, ...(config || {}) };
  let timer = null;
  let rolling = null;
  let totalRollovers = 0;
  let lastCheckedAt = 0;
  let lastRollover = null;
  const cooldowns = new Map(); // keyJoined -> timestamp

  function inspectSessions(nowMs = now()) {
    const map = getActiveSessions();
    const entries = map instanceof Map ? [...map.entries()] : Object.entries(map || {});
    const isPeak = Boolean(isPeakFn(nowMs));
    const list = [];

    for (const [sessionId, keys] of entries) {
      if (!sessionId || !Array.isArray(keys) || !keys.length) continue;
      const metrics = getSessionMetrics(sessionId) || {
        sessionId, turns: 0, steps: 0, lastInputTokens: 0, maxInputTokens: 0, totalTokens: 0, lastAt: 0
      };
      const idleState = getSessionIdleState(sessionId, keys, nowMs) || {
        idleMs: 0, busy: false, hasPendingWakes: false, hasActiveWaits: false, lastActivityAt: 0
      };
      const decision = evaluateSessionRolloverCandidate({
        sessionId,
        keys,
        metrics,
        idleMs: idleState.idleMs,
        busy: idleState.busy,
        hasPendingWakes: idleState.hasPendingWakes,
        hasActiveWaits: idleState.hasActiveWaits,
        isPeak,
        config: opts
      });
      list.push({
        sessionId,
        keys: [...keys],
        metrics,
        idleMs: idleState.idleMs,
        idleMinutes: Math.round((Number(idleState.idleMs) || 0) / 60000),
        busy: Boolean(idleState.busy),
        hasPendingWakes: Boolean(idleState.hasPendingWakes),
        hasActiveWaits: Boolean(idleState.hasActiveWaits),
        isPeak,
        decision
      });
    }
    return list;
  }

  async function checkAndRollover({ force = false, dryRun = false, targetSessionId = '' } = {}) {
    if (rolling) return { ok: false, skipped: true, reason: 'already_running' };
    if (!force && !opts.enabled) return { ok: false, skipped: true, reason: 'disabled' };

    const task = (async () => {
      const nowMs = now();
      lastCheckedAt = nowMs;
      const sessions = inspectSessions(nowMs);
      let candidate = null;
      let matchReason = '';

      if (targetSessionId) {
        const found = sessions.find((s) => s.sessionId === targetSessionId);
        if (!found) return { ok: false, skipped: true, reason: 'session_not_found', sessions };
        if (force) {
          if (found.busy || found.hasPendingWakes || found.hasActiveWaits) {
            return { ok: false, skipped: true, reason: 'session_busy', candidate: found, sessions };
          }
          candidate = found;
          matchReason = found.decision.shouldRoll ? found.decision.reason : 'forced';
        } else if (found.decision.shouldRoll) {
          candidate = found;
          matchReason = found.decision.reason;
        }
      } else {
        candidate = sessions.find((s) => s.decision.shouldRoll) || null;
        if (!candidate && force) {
          candidate = sessions.find((s) => !s.busy && !s.hasPendingWakes && !s.hasActiveWaits) || null;
          matchReason = candidate ? 'forced' : '';
        } else if (candidate) {
          matchReason = candidate.decision.reason;
        }
      }

      if (!candidate) {
        return { ok: true, skipped: true, reason: 'no_eligible_session', sessions };
      }

      const cooldownKey = [...candidate.keys].sort().join(',');
      if (!force) {
        const lastCd = cooldowns.get(cooldownKey) || 0;
        if (nowMs - lastCd < opts.cooldownMs) {
          return { ok: true, skipped: true, reason: 'cooldown', candidate, sessions };
        }
      }

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          candidate: { ...candidate, matchedReason: matchReason },
          sessions
        };
      }

      if (!activeMemory) {
        return { ok: false, code: 'no_active_memory', error: 'activeMemory 未初始化，拒绝滚动换新' };
      }

      // 安全序列第 1 步：强制先同步提纯（积压多批时最多连跑 3 批把 hasMore 排干）
      let conRes = null;
      for (let batch = 0; batch < 3; batch++) {
        conRes = await activeMemory.consolidateNow({
          force: true,
          dryRun: false,
          reason: 'pre-rollover'
        });
        if (!conRes?.ok || !conRes?.hasMore) break;
      }
      if (!conRes?.ok) {
        const errMsg = conRes?.error || conRes?.reason || 'consolidate_failed';
        log(`[session-rollover] 提纯未成功，中止滚动换新 (${candidate.sessionId}): ${errMsg}`);
        return { ok: false, code: 'consolidate_failed', error: String(errMsg), candidate };
      }

      // 安全序列第 2 步：核验活态近况卡非空，防止失忆开新档
      const cardText = String(activeMemory.getSnapshot?.()?.card?.text ?? '').trim();
      if (!cardText) {
        log(`[session-rollover] 近况卡为空，中止滚动换新 (${candidate.sessionId})`);
        return { ok: false, code: 'empty_continuity_card', error: 'continuity-card.md 为空，拒绝滚动换新', candidate };
      }

      // 安全序列第 3 步：提纯期间若收到新消息或进入活跃状态，立即中止切换
      const recheck = getSessionIdleState(candidate.sessionId, candidate.keys, now()) || {};
      const requiredIdleMs = matchReason === 'hard_input' ? resolveHardIdleMs(opts) : opts.idleMs;
      if (recheck.busy || recheck.hasPendingWakes || recheck.hasActiveWaits || (!force && (Number(recheck.idleMs) || 0) < requiredIdleMs)) {
        log(`[session-rollover] 提纯期间会话恢复活跃，取消本次滚动换新 (${candidate.sessionId})`);
        return { ok: false, skipped: true, reason: 'became_busy_during_consolidate', candidate };
      }

      // 安全序列第 4 步：原子重置映射 + 停止/归档旧 DSH 会话
      resetSessionMapping(candidate.keys[0]);
      try { await stopSessionWork(candidate.sessionId); } catch (err) {
        log(`[session-rollover] stopSessionWork 警告 (${candidate.sessionId}): ${err?.message ?? err}`);
      }
      try { await archiveSession(candidate.sessionId); } catch (err) {
        log(`[session-rollover] archiveSession 警告 (${candidate.sessionId}): ${err?.message ?? err}`);
      }

      const endMs = now();
      cooldowns.set(cooldownKey, endMs);
      totalRollovers += 1;
      lastRollover = {
        at: endMs,
        sessionId: candidate.sessionId,
        keys: candidate.keys,
        reason: matchReason,
        metrics: candidate.metrics,
        archiveId: conRes.archiveId || null
      };
      log(`[session-rollover] 会话空闲滚动换新完成 (${candidate.keys.join(',')}): ${candidate.sessionId} -> 下条消息无感新建 (turns=${candidate.metrics.turns}, lastIn=${candidate.metrics.lastInputTokens}, reason=${matchReason})`);
      return {
        ok: true,
        rolled: true,
        ...lastRollover
      };
    })();

    rolling = task;
    try {
      return await task;
    } finally {
      if (rolling === task) rolling = null;
    }
  }

  function startScheduler() {
    if (timer) return;
    const interval = Math.max(30_000, Number(opts.checkIntervalMs) || SESSION_ROLLOVER_DEFAULTS.checkIntervalMs);
    timer = setInterval(() => {
      if (!opts.enabled) return;
      void checkAndRollover({ force: false, dryRun: false }).catch((err) => {
        log(`[session-rollover] 定时检查异常: ${err?.message ?? err}`);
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
    return {
      enabled: Boolean(opts.enabled),
      running: Boolean(rolling),
      config: opts,
      totalRollovers,
      lastCheckedAt,
      lastRollover,
      sessions: inspectSessions(now())
    };
  }

  return {
    inspectSessions,
    checkAndRollover,
    startScheduler,
    stopScheduler,
    getStatus
  };
}
