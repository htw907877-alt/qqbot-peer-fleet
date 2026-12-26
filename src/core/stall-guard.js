/**
 * DSH 卡死回合（stall-guard）判定纯逻辑。
 *
 * 将「最近进度时间戳归并」与「取消冷却计算」从 bridge.js 中抽离，
 * 避免长回合在已有 step/tool 进展时被陈旧的 session.list updatedAt 误杀，
 * 同时避免连续不同回合先后卡死时被过长的同会话取消冷却锁死。
 */

const DEFAULT_STEADY_STALL_MS = 3 * 60 * 1000;
const STARTUP_GRACE_MS = 3 * 60 * 1000;
const STARTUP_STALL_MS = 90 * 1000;
const MIN_STALL_MS = 60 * 1000;
const MIN_CANCEL_COOLDOWN_MS = 30 * 1000;
const MAX_CANCEL_COOLDOWN_MS = 5 * 60 * 1000;
const DEFAULT_MAX_AUTO_COOLDOWN_MS = 120 * 1000;

/** 解析当前应生效的卡死阈值与连续取消冷却时间（毫秒）。 */
export function resolveStallCancelPolicy({
  stallCancelMs = DEFAULT_STEADY_STALL_MS,
  stallCancelCooldownMs = undefined,
  bridgeStartedAt = 0,
  now = Date.now(),
} = {}) {
  const rawSteady = Number(stallCancelMs);
  const steadyStallMs = Math.max(
    MIN_STALL_MS,
    Number.isFinite(rawSteady) && rawSteady > 0 ? rawSteady : DEFAULT_STEADY_STALL_MS
  );
  const threshold = now - bridgeStartedAt < STARTUP_GRACE_MS ? STARTUP_STALL_MS : steadyStallMs;

  const rawCooldown = Number(stallCancelCooldownMs);
  const cooldownMs = Number.isFinite(rawCooldown) && rawCooldown > 0
    ? Math.min(MAX_CANCEL_COOLDOWN_MS, Math.max(MIN_CANCEL_COOLDOWN_MS, rawCooldown))
    : Math.max(MIN_CANCEL_COOLDOWN_MS, Math.min(threshold, DEFAULT_MAX_AUTO_COOLDOWN_MS));

  return { steadyStallMs, threshold, cooldownMs };
}

/**
 * 计算当前会话距最近一次有效活动经过的毫秒数。
 * 取 DSH session.list updatedAt、本进程观测到的 step/tool/message 进度时间、
 * 以及 turn/start 时间中的最大值，避免上一步刚结束就被陈旧元数据误判卡死。
 */
export function computeStallIdleMs({
  metaUpdatedAt = 0,
  turnProgressAt = 0,
  turnStartAt = 0,
  now = Date.now(),
} = {}) {
  const lastActivityAt = Math.max(
    Number(metaUpdatedAt) || 0,
    Number(turnProgressAt) || 0,
    Number(turnStartAt) || 0
  );
  return lastActivityAt > 0 ? Math.max(0, now - lastActivityAt) : 0;
}

const DEFAULT_HARD_STALL_MS = 15 * 60 * 1000;

/** 判断当前处于 running=true 的会话是否已满足 stall-guard 取消条件。 */
export function shouldCancelStalledTurn({
  waiting = false,
  busyByBridge = false,
  hasActiveWait = false,
  metaUpdatedAt = 0,
  turnProgressAt = 0,
  turnStartAt = 0,
  lastCancelAt = 0,
  stallCancelMs = DEFAULT_STEADY_STALL_MS,
  stallCancelCooldownMs = undefined,
  hardStallCancelMs = DEFAULT_HARD_STALL_MS,
  bridgeStartedAt = 0,
  now = Date.now(),
} = {}) {
  const { threshold, cooldownMs } = resolveStallCancelPolicy({
    stallCancelMs,
    stallCancelCooldownMs,
    bridgeStartedAt,
    now,
  });
  const staleMs = computeStallIdleMs({ metaUpdatedAt, turnProgressAt, turnStartAt, now });
  if (hasActiveWait) {
    return { cancel: false, staleMs, threshold, cooldownMs, exempt: 'active-wait' };
  }
  const cooldownElapsed = now - (Number(lastCancelAt) || 0) >= cooldownMs;
  const hardCap = Math.max(threshold * 2, Number(hardStallCancelMs) || DEFAULT_HARD_STALL_MS);
  const normalCancel = Boolean(waiting && busyByBridge && staleMs >= threshold && cooldownElapsed);
  const hardCancel = Boolean(busyByBridge && staleMs >= hardCap && cooldownElapsed);
  const cancel = normalCancel || hardCancel;
  return { cancel, hardCancel, staleMs, threshold, cooldownMs };
}
