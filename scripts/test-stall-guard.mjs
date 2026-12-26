import test from 'node:test';
import assert from 'node:assert/strict';
import { computeStallIdleMs, resolveStallCancelPolicy, shouldCancelStalledTurn } from '../src/core/stall-guard.js';

test('recent step/tool progress prevents false stall cancellation when DSH meta.updatedAt is stale', () => {
  const now = 1_700_000_200_000;
  const res = shouldCancelStalledTurn({
    waiting: true,
    busyByBridge: true,
    metaUpdatedAt: now - 98_000,   // session.list 停留在 98 秒前
    turnProgressAt: now - 9_000,   // 但 9 秒前刚完成一步 tool/result 或 step/start
    turnStartAt: now - 98_000,
    lastCancelAt: 0,
    stallCancelMs: 90_000,
    bridgeStartedAt: now - 600_000,
    now,
  });
  assert.equal(res.cancel, false);
  assert.equal(res.staleMs, 9_000);
});

test('back-to-back hung turns cancel at stallCancelMs instead of waiting 5 minutes once lastCancelAt resets on turn/start', () => {
  const now = 1_700_000_500_000;
  const res = shouldCancelStalledTurn({
    waiting: true,
    busyByBridge: true,
    metaUpdatedAt: now - 92_000,
    turnProgressAt: now - 92_000,
    turnStartAt: now - 92_000,
    lastCancelAt: 0, // cleared when the new turn started
    stallCancelMs: 90_000,
    bridgeStartedAt: now - 600_000,
    now,
  });
  assert.equal(res.cancel, true);
  assert.equal(res.threshold, 90_000);
  assert.equal(res.cooldownMs, 90_000);
});

test('same stuck turn respects dynamic cancel cooldown (90s default for 90s stallCancelMs) rather than 5 minutes or 10s spam', () => {
  const now = 1_700_000_500_000;
  const policy = resolveStallCancelPolicy({
    stallCancelMs: 90_000,
    bridgeStartedAt: now - 600_000,
    now,
  });
  assert.equal(policy.cooldownMs, 90_000);

  const blocked = shouldCancelStalledTurn({
    waiting: true,
    busyByBridge: true,
    metaUpdatedAt: now - 130_000,
    lastCancelAt: now - 40_000,
    stallCancelMs: 90_000,
    bridgeStartedAt: now - 600_000,
    now,
  });
  assert.equal(blocked.cancel, false);

  const retryAllowed = shouldCancelStalledTurn({
    waiting: true,
    busyByBridge: true,
    metaUpdatedAt: now - 185_000,
    lastCancelAt: now - 95_000,
    stallCancelMs: 90_000,
    bridgeStartedAt: now - 600_000,
    now,
  });
  assert.equal(retryAllowed.cancel, true);
});

test('computeStallIdleMs falls back gracefully to zero when all timestamps are absent', () => {
  assert.equal(computeStallIdleMs({ now: 123456 }), 0);
});
