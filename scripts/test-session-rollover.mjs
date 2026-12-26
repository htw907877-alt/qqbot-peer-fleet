// Phase 1C 空闲期会话滚动换新（SESSION_ROLL）单测与控制台鉴权隔离验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateSessionRolloverCandidate,
  createSessionRollover
} from '../src/core/session-rollover.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const OFF = Date.parse('2026-12-13T04:00:00+08:00');
const IDLE_46M = 46 * 60 * 1000;

test('evaluateSessionRolloverCandidate: 阈值、高峰顺延、硬上限与反抖动保护', () => {
  const base = {
    sessionId: 's1',
    keys: ['private:100000001', 'group:200000001'],
    metrics: { turns: 15, lastInputTokens: 130_000 },
    idleMs: IDLE_46M,
    busy: false,
    hasPendingWakes: false,
    hasActiveWaits: false,
    isPeak: false,
    config: { enabled: true }
  };

  assert.equal(evaluateSessionRolloverCandidate({ ...base, config: { enabled: false } }).reason, 'disabled');
  assert.equal(evaluateSessionRolloverCandidate({ ...base, busy: true }).reason, 'busy');
  assert.equal(evaluateSessionRolloverCandidate({ ...base, hasPendingWakes: true }).reason, 'pending_wakes');
  assert.equal(evaluateSessionRolloverCandidate({ ...base, hasActiveWaits: true }).reason, 'active_waits');
  assert.equal(evaluateSessionRolloverCandidate({ ...base, idleMs: 10 * 60 * 1000 }).reason, 'not_idle_enough');

  // 新建会话即便因 MCP Schema 起步 70K，但轮数 < minTurnsBeforeRoll(12) 绝不抖动滚动
  assert.equal(
    evaluateSessionRolloverCandidate({ ...base, metrics: { turns: 5, lastInputTokens: 150_000 } }).reason,
    'below_threshold'
  );

  // 软上限：高峰时段顺延，低峰期触发
  assert.equal(evaluateSessionRolloverCandidate({ ...base, isPeak: true }).reason, 'peak_hours_deferred');
  const softIn = evaluateSessionRolloverCandidate({ ...base, isPeak: false });
  assert.equal(softIn.shouldRoll, true);
  assert.equal(softIn.reason, 'soft_input');

  const softTurns = evaluateSessionRolloverCandidate({
    ...base,
    metrics: { turns: 60, lastInputTokens: 75_000 },
    isPeak: false
  });
  assert.equal(softTurns.shouldRoll, true);
  assert.equal(softTurns.reason, 'soft_turns');

  // 硬上限（>=220K 且 turns>=6）：高峰时段空闲窗口也直接滚动
  const hard = evaluateSessionRolloverCandidate({
    ...base,
    metrics: { turns: 8, lastInputTokens: 230_000 },
    isPeak: true
  });
  assert.equal(hard.shouldRoll, true);
  assert.equal(hard.reason, 'hard_input');
});

test('createSessionRollover: 严格按 提纯 -> 近况卡非空 -> 复核空闲 -> 重置归档 顺序执行并阻断失败场景', async () => {
  let nowMs = OFF;
  let idleState = { idleMs: IDLE_46M, busy: false, hasPendingWakes: false, hasActiveWaits: false };
  let consolidateResult = { ok: true, archiveId: '20261213-040000' };
  let cardText = '## 主线\n正在继续跑灰度';
  let sessionsMap = new Map([['sid-1', ['private:100000001', 'group:200000001']]]);
  const events = [];

  const sr = createSessionRollover({
    config: { enabled: true },
    now: () => nowMs,
    getActiveSessions: () => sessionsMap,
    getSessionMetrics: () => ({ turns: 20, lastInputTokens: 140_000 }),
    getSessionIdleState: () => idleState,
    activeMemory: {
      consolidateNow: async (opts) => {
        events.push(`consolidate:${opts.reason}`);
        if (opts.onDuringRun) opts.onDuringRun();
        return consolidateResult;
      },
      getSnapshot: () => ({ card: { text: cardText } })
    },
    resetSessionMapping: (k) => events.push(`reset:${k}`),
    stopSessionWork: async (sid) => events.push(`stop:${sid}`),
    archiveSession: async (sid) => events.push(`archive:${sid}`)
  });

  // 1) dryRun 不调用提纯也不重置
  const dry = await sr.checkAndRollover({ dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(events.length, 0);

  // 2) 提纯失败：绝不重置或归档
  consolidateResult = { ok: false, error: 'utility_502' };
  const failCon = await sr.checkAndRollover();
  assert.equal(failCon.ok, false);
  assert.equal(failCon.code, 'consolidate_failed');
  assert.deepEqual(events, ['consolidate:pre-rollover']);

  // 3) 近况卡为空：绝不重置
  events.length = 0;
  consolidateResult = { ok: true, archiveId: 'a1' };
  cardText = '   ';
  const emptyCard = await sr.checkAndRollover();
  assert.equal(emptyCard.ok, false);
  assert.equal(emptyCard.code, 'empty_continuity_card');
  assert.deepEqual(events, ['consolidate:pre-rollover']);

  // 4) 提纯期间变成 busy：中止切换
  events.length = 0;
  cardText = '## 主线\n有效近况卡';
  const srBusy = createSessionRollover({
    config: { enabled: true },
    now: () => nowMs,
    getActiveSessions: () => sessionsMap,
    getSessionMetrics: () => ({ turns: 20, lastInputTokens: 140_000 }),
    getSessionIdleState: () => idleState,
    activeMemory: {
      consolidateNow: async () => {
        events.push('consolidate');
        idleState = { idleMs: 0, busy: true, hasPendingWakes: false, hasActiveWaits: false };
        return { ok: true };
      },
      getSnapshot: () => ({ card: { text: cardText } })
    },
    resetSessionMapping: (k) => events.push(`reset:${k}`)
  });
  const becameBusy = await srBusy.checkAndRollover();
  assert.equal(becameBusy.ok, false);
  assert.equal(becameBusy.reason, 'became_busy_during_consolidate');
  assert.deepEqual(events, ['consolidate']);

  // 5) 正常成功序列 + 冷却期内不重复滚动
  events.length = 0;
  idleState = { idleMs: IDLE_46M, busy: false, hasPendingWakes: false, hasActiveWaits: false };
  const okRun = await sr.checkAndRollover();
  assert.equal(okRun.ok, true);
  assert.equal(okRun.rolled, true);
  assert.deepEqual(events, [
    'consolidate:pre-rollover',
    'reset:private:100000001',
    'stop:sid-1',
    'archive:sid-1'
  ]);
  assert.equal(sr.getStatus().totalRollovers, 1);

  const cdSkip = await sr.checkAndRollover();
  assert.equal(cdSkip.skipped, true);
  assert.equal(cdSkip.reason, 'cooldown');
});

test('Console /api/memory/rollover: 仅管理员 consoleToken 可访问，agent-token 返回 403', async () => {
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const adminRes = await fetch(`${base}/api/memory/rollover`, {
      headers: { 'x-console-token': 'fixture-console-token' }
    });
    assert.equal(adminRes.status, 200);
    const snap = await adminRes.json();
    assert.equal(snap.ok, true);
    assert.equal(snap.enabled, false);

    const agentRes = await fetch(`${base}/api/memory/rollover`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': 'some-agent-tok' }
    });
    assert.equal(agentRes.status, 403);
  } finally {
    try { server.close(); } catch {}
    await h.close();
  }
});

test('Batch 1: pre-rollover 排干多批 hasMore (<=3 批) 且 softRolloverSessionMapping 保留闹钟/待办/线索', async () => {
  // 1) hasMore 排干最多 3 批后继续安全换新
  let calls = 0;
  let resets = 0;
  const srDrain = createSessionRollover({
    config: { enabled: true },
    now: () => OFF,
    getActiveSessions: () => new Map([['sid-drain', ['private:100000001']]]),
    getSessionMetrics: () => ({ turns: 20, lastInputTokens: 130_000 }),
    getSessionIdleState: () => ({ idleMs: IDLE_46M, busy: false, hasPendingWakes: false, hasActiveWaits: false }),
    activeMemory: {
      consolidateNow: async () => {
        calls += 1;
        return { ok: true, hasMore: calls < 4, archiveId: `a${calls}` };
      },
      getSnapshot: () => ({ card: { text: '## 主线\n完整近况' } })
    },
    resetSessionMapping: () => { resets += 1; },
    stopSessionWork: async () => {},
    archiveSession: async () => {}
  });
  const resDrain = await srDrain.checkAndRollover();
  assert.equal(resDrain.ok, true);
  assert.equal(calls, 3, '积压 >3 批时最多连跑 3 批后放行换新');
  assert.equal(resets, 1);

  // 2) softRolloverSessionMapping 保留 socialV2.conversations 的闹钟/pendingTasks/activeThreads
  const h = await bridgeHarness({ config: { sharedSession: true } });
  try {
    h.setMode('reserved2');
    const sid = await h.ensureSession('private:123');
    await h.ensureSession('group:456');
    const st = h.getSocialV2State('private:123');
    const keepTok = st.agentToken;
    st.bootstrapSent = true;
    st.wakeConfig.sleepUntil = new Date(Date.now() + 3600_000).toISOString();
    st.wakeConfig.infinite = false;
    st.pendingTasks = [{ id: 't1', text: '14:00 喊主人起来', status: 'pending', dueAt: Date.now() + 3600_000 }];
    st.activeThreads = [{ id: 'th1', text: '晚上问问代码进展', status: 'open', followUpCount: 0, maxFollowUps: 2 }];

    const info = h.softRolloverSessionMapping('private:123');
    assert.equal(info?.oldSessionId, sid);
    assert.equal(h.state.sessions['private:123'], undefined);
    assert.equal(h.state.sessions['group:456'], undefined);
    const stAfter = h.getSocialV2State('private:123');
    assert.equal(stAfter.agentToken, keepTok, 'softRollover 不得摧毁会话与令牌');
    assert.equal(stAfter.bootstrapSent, false, 'softRollover 后重置 bootstrapSent 让新会话接续');
    assert.ok(stAfter.wakeConfig.sleepUntil, 'explicit sleepUntil 闹钟必须保留');
    assert.equal(stAfter.pendingTasks.length, 1);
    assert.equal(stAfter.activeThreads.length, 1);
  } finally {
    await h.close();
  }
});

test('Batch 1: hardInputTokens 使用短空闲 hardIdleMs 触发并在提纯期间恢复活跃时中止', async () => {
  const base = {
    sessionId: 's-hard',
    keys: ['private:100000001', 'group:200000001'],
    metrics: { turns: 8, lastInputTokens: 230_000 },
    busy: false,
    hasPendingWakes: false,
    hasActiveWaits: false,
    isPeak: true,
    config: { enabled: true, idleMs: 45 * 60 * 1000, hardIdleMs: 10 * 60 * 1000 }
  };

  // 硬上限在 5 分钟空闲时不触发
  assert.equal(
    evaluateSessionRolloverCandidate({ ...base, idleMs: 5 * 60 * 1000 }).reason,
    'not_idle_enough'
  );
  // 硬上限在 10 分钟空闲时即允许触发（即便处于高峰时段）
  const hardAt10m = evaluateSessionRolloverCandidate({ ...base, idleMs: 10 * 60 * 1000 });
  assert.equal(hardAt10m.shouldRoll, true);
  assert.equal(hardAt10m.reason, 'hard_input');

  // 软上限在 10 分钟空闲时仍要求满 45 分钟
  assert.equal(
    evaluateSessionRolloverCandidate({
      ...base,
      metrics: { turns: 15, lastInputTokens: 130_000 },
      isPeak: false,
      idleMs: 10 * 60 * 1000
    }).reason,
    'not_idle_enough'
  );

  // 全流程验证：第 3 步 recheck 按 hardIdleMs 放行，不会误中止 10 分钟硬上限换新
  let idleState = { idleMs: 10 * 60 * 1000, busy: false, hasPendingWakes: false, hasActiveWaits: false };
  const srOk = createSessionRollover({
    config: { enabled: true, idleMs: 45 * 60 * 1000, hardIdleMs: 10 * 60 * 1000 },
    now: () => OFF,
    getActiveSessions: () => new Map([['sid-hard', ['private:100000001']]]),
    getSessionMetrics: () => ({ turns: 8, lastInputTokens: 230_000 }),
    getSessionIdleState: () => idleState,
    activeMemory: {
      consolidateNow: async () => ({ ok: true, archiveId: 'hard-a1' }),
      getSnapshot: () => ({ card: { text: '## 主线\n深夜长聊' } })
    },
    resetSessionMapping: () => {},
    stopSessionWork: async () => {},
    archiveSession: async () => {}
  });
  const rolled = await srOk.checkAndRollover();
  assert.equal(rolled.ok, true);
  assert.equal(rolled.rolled, true);
  assert.equal(rolled.reason, 'hard_input');

  // 全流程验证：提纯期间若恢复活跃（idleMs 归零），recheck 必须中止切换
  let idleState2 = { idleMs: 10 * 60 * 1000, busy: false, hasPendingWakes: false, hasActiveWaits: false };
  let resetCalled = 0;
  const srAbort = createSessionRollover({
    config: { enabled: true, idleMs: 45 * 60 * 1000, hardIdleMs: 10 * 60 * 1000 },
    now: () => OFF,
    getActiveSessions: () => new Map([['sid-hard-2', ['private:100000001']]]),
    getSessionMetrics: () => ({ turns: 8, lastInputTokens: 230_000 }),
    getSessionIdleState: () => idleState2,
    activeMemory: {
      consolidateNow: async () => {
        idleState2 = { idleMs: 0, busy: false, hasPendingWakes: false, hasActiveWaits: false };
        return { ok: true, archiveId: 'hard-a2' };
      },
      getSnapshot: () => ({ card: { text: '## 主线\n深夜长聊' } })
    },
    resetSessionMapping: () => { resetCalled += 1; }
  });
  const aborted = await srAbort.checkAndRollover();
  assert.equal(aborted.ok, false);
  assert.equal(aborted.skipped, true);
  assert.equal(aborted.reason, 'became_busy_during_consolidate');
  assert.equal(resetCalled, 0);
});

test('Batch 1: softRolloverSessionMapping 余温交接一次性携带最近 12 条并在受理后逐通道清除', async () => {
  const h = await bridgeHarness({
    config: {
      sharedSession: true,
      socialV2: { proactive: { enabled: false }, sticker: { enabled: false } }
    }
  });
  try {
    h.setMode('reserved2');
    const oldSid = await h.ensureSession('private:123');
    await h.ensureSession('group:456');

    const privSt = h.getSocialV2State('private:123');
    const grpSt = h.getSocialV2State('group:456');
    for (let i = 1; i <= 15; i++) {
      h.appendSocialV2Message('private:123', 'user', `history-${i}`, `history-${i}`, false, true, `p-${i}`, [], '123', []);
    }
    privSt.unread.length = 0;
    privSt.lastReadThroughSeq = privSt.lastUnreadSeq;
    h.appendSocialV2Message('private:123', 'user', 'after-rollover', 'after-rollover', false, true, 'p-16', [], '123', []);
    h.appendSocialV2Message('group:456', 'user', 'group-msg', 'group-msg', false, false, 'g-1', [], '999', []);

    privSt.wakeSnapshotContext = { sessionId: oldSid, token: privSt.agentToken, at: Date.now() };
    grpSt.wakeSnapshotContext = { sessionId: oldSid, token: grpSt.agentToken, at: Date.now() };

    const info = h.softRolloverSessionMapping('private:123');
    assert.equal(info?.oldSessionId, oldSid);

    assert.ok(privSt.rolloverWarmHandoffPending?.at > 0, 'private 通道应标记余温交接');
    assert.equal(privSt.rolloverWarmHandoffPending?.oldSessionId, oldSid);
    assert.ok(grpSt.rolloverWarmHandoffPending?.at > 0, '共享群通道也应独立标记余温交接');
    assert.equal(privSt.wakeSnapshotContext, undefined);
    assert.equal(grpSt.wakeSnapshotContext, undefined);

    const warmSnap = h.buildWakeSnapshotV2('private:123', { sessionId: 'new-sid', reason: 'bootstrap' });
    assert.equal(warmSnap.recent.length, 12, '换新首轮快照应携带最近 12 条消息');
    assert.equal(warmSnap.recent[0].text, 'history-4');
    assert.equal(warmSnap.recent[11].text, 'history-15');
    const warmPrompt = h.buildWakePromptV2('private:123', 'bootstrap');
    assert.ok(warmPrompt.includes('【换新余温交接】'), '换新首轮提示词应含余温交接提示');

    // P1-1: getRecent=false 时，换新首轮默认仍一次性携带最近 12 条原话；显式关闭 warmRolloverBypassGetRecent 才归零且改写文案
    h.cfg.socialV2.tools.getRecent = false;
    const warmBypassSnap = h.buildWakeSnapshotV2('private:123', { sessionId: 'new-sid', reason: 'bootstrap' });
    assert.equal(warmBypassSnap.recent.length, 12, 'getRecent=false 下换新首轮默认仍应携带余温原话');
    const warmBypassPrompt = h.buildWakePromptV2('private:123', 'bootstrap');
    assert.ok(warmBypassPrompt.includes('换新前最近几轮原话已一并载入'));

    h.cfg.socialV2.context.warmRolloverBypassGetRecent = false;
    const noRecentSnap = h.buildWakeSnapshotV2('private:123', { sessionId: 'new-sid', reason: 'bootstrap' });
    assert.equal(noRecentSnap.recent.length, 0, '显式关闭 warmRolloverBypassGetRecent 时遵循 getRecent=false');
    const noRecentPrompt = h.buildWakePromptV2('private:123', 'bootstrap');
    assert.ok(noRecentPrompt.includes('【换新余温交接】'));
    assert.ok(!noRecentPrompt.includes('换新前最近几轮原话已一并载入'), '未载入原话时文案不得误称已载入');
    delete h.cfg.socialV2.context.warmRolloverBypassGetRecent;

    // deliverPrompt 受理后仅清除已送达通道的余温交接标记；清除后常规轮次严格遵循 getRecent=false
    const delivered = await h.deliverPrompt('private:123', '', { wakeReason: 'bootstrap' });
    assert.equal(delivered.ok, true);
    assert.equal(privSt.rolloverWarmHandoffPending, null, 'private 受理后应清除余温标记');
    assert.ok(grpSt.rolloverWarmHandoffPending?.at > 0, 'group 未首轮送达前应保留余温标记');

    const normalOffSnap = h.buildWakeSnapshotV2('private:123', { sessionId: 'new-sid', reason: 'question' });
    assert.equal(normalOffSnap.recent.length, 0, '常规轮次仍严格遵循 getRecent=false');
    h.cfg.socialV2.tools.getRecent = true;

    const nextPrompt = h.buildWakePromptV2('private:123', 'question');
    assert.ok(!nextPrompt.includes('【换新余温交接】'), '次轮不应再带余温交接提示');
    const nextSnap = h.buildWakeSnapshotV2('private:123', { sessionId: 'new-sid', reason: 'question' });
    assert.equal(nextSnap.recent.length, 4, '次轮恢复常规 recent 上限');
  } finally {
    await h.close();
  }
});

test('P3-3: 群聊超过 10 分钟的对端 Bot 残留 unread 不卡死 rollover，但真人 unread 仍阻断', async () => {
  const h = await bridgeHarness({
    config: {
      sharedSession: true,
      socialV2: {
        peer: { enabled: true, peerQQ: '100000003', groups: ['456'] },
        proactive: { enabled: false },
        sticker: { enabled: false }
      }
    }
  });
  const server = h.startConsoleServer();
  try {
    h.setMode('reserved2');
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${server.address().port}/api/memory/rollover`;
    const headers = { 'x-console-token': 'fixture-console-token' };
    await h.ensureSession('group:456');
    const grpSt = h.getSocialV2State('group:456');
    // 写入一条 15 分钟前的对端 Bot 残留未读消息
    h.appendSocialV2Message('group:456', 'Bot-Alpha', '尾句', '尾句', false, false, 'peer-1', [], '100000003', []);
    grpSt.unread[0].time = Date.now() - 15 * 60 * 1000;
    const stalePeerCheck = (await (await fetch(url, { headers })).json()).sessions;
    assert.equal(stalePeerCheck[0].hasPendingWakes, false, '过期对端 Bot 尾句不应卡死换新');

    // 写入一条 2 分钟前的新鲜对端 Bot 消息：仍应视为 pending_wakes
    grpSt.unread[0].time = Date.now() - 2 * 60 * 1000;
    const freshPeerCheck = (await (await fetch(url, { headers })).json()).sessions;
    assert.equal(freshPeerCheck[0].hasPendingWakes, true, '新鲜对端 Bot 未读仍应保护不换新');

    // 写入一条 15 分钟前的真人未读消息：仍必须阻断换新
    grpSt.unread[0].userId = '789';
    grpSt.unread[0].time = Date.now() - 15 * 60 * 1000;
    const humanCheck = (await (await fetch(url, { headers })).json()).sessions;
    assert.equal(humanCheck[0].hasPendingWakes, true, '真人未读消息无论多久都必须阻断换新');
  } finally {
    try { server.close(); } catch {}
    await h.close();
  }
});
