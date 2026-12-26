/**
 * 共享会话（sharedSession: true / 单脑双入口）回归测试：
 * - 验证 sharedSlotFor 在默认关闭、reserved2、closed-agent 与未授权键下的隔离规则；
 * - 验证 createSessionTurnRouter 对同 sessionId 并发多入口 FIFO 归属与异常取消回收；
 * - 验证 pickNextPendingWakeCandidate 跨入口按优先级调度待补发唤醒且不误吞兄弟队列；
 * - 验证 social-v2.js 跨入口忙检测、共享脑区唤醒提示、逐键令牌隔离与手机任务全清理；
 * - 验证 bridge.js / console-server.js 的共享会话静态接线。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  sharedSlotFor,
  keysSharingSession,
  createSessionTurnRouter,
  pickNextPendingWakeCandidate
} from '../src/shared-session.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import {
  initSocialV2,
  getSocialV2State,
  isConversationBusyV2,
  isConversationBusyQuietV2,
  buildWakePromptV2,
  clearPhoneTaskBySessionV2
} from '../src/social-v2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function setupSocialV2Shared({ sharedSession = true, sessions = {}, pendingWakeKeys = new Set(), promptQueues = new Map(), v2TurnStartAt = new Map(), collectors = new Map(), phoneTaskSessions = new Map(), reverse = new Map() } = {}) {
  const cfg = {
    sharedSession,
    ownerQQ: 100000001,
    dsh: { provider: 'openai-compat', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' },
    socialV2: {
      wake: { batchWindowMs: 3500 },
      context: {},
      sticker: { enabled: false },
      mood: {},
      proactive: {},
      phoneTask: {}
    }
  };
  const socialV2 = { paused: false, conversations: new Map() };
  const state = { sessions, sessionPolicies: {} };
  const currentMode = 'reserved2';
  const isAllowed = (k) => k === 'private:100000001' || k === 'group:200000001';

  initSocialV2({
    EXPLICIT_END_RE: /$a/,
    SOCIAL_V2_FILE: path.join(ROOT, 'state', 'nonexistent-test-social-v2.json'),
    SPEAK_CREATIVE_REASONS: new Set(),
    TURN_REBIND_MIN_GAP_MS: 60000,
    appendActivity: () => {},
    atomicWriteJson: () => {},
    canonicalV2Key: (k) => k,
    cfg,
    collectors,
    convertExampleSpacesToComma: (s) => s,
    deliverPrompt: async () => ({ ok: true }),
    isDirectedAtAi: () => false,
    isSessionAllowedInCurrentMode: isAllowed,
    isStallRetryExempt: () => false,
    keysSharingSession: (sid) => keysSharingSession(state.sessions, sid),
    log: () => {},
    markReadCalledKeys: new Set(),
    messageMediaStore: new Map(),
    mood: () => ({ contextLine: () => '' }),
    noteChannelFailureV2: () => false,
    pendingWakeArmedAt: new Map(),
    pendingWakeKeys,
    pendingWakeLeaseTimers: new Map(),
    peerCoordinator: { promptStatusLine: () => '' },
    phoneTaskSessions,
    promptQueues,
    readJsonSafe: () => ({}),
    readRoleState: () => ({ role: 'Bot-Alpha' }),
    redactKnownTokensOnly: (s) => s,
    rememberAgentToken: () => {},
    resolveReplyInfo: () => null,
    reverse,
    roleHintForMode: () => '',
    seenForwardIds: new Map(),
    sharedSlotFor: (k) => sharedSlotFor(k, { cfg, currentMode, isAllowed }),
    social: { recentMessages: new Map(), states: new Map() },
    socialV2,
    v2CurrentTurnBySession: new Map(),
    v2ToolEnabled: () => true,
    v2TurnStartAt,
    wakeConfigMissCount: new Map(),
    wakeConfigUpdatedKeys: new Set(),
    get currentMode() { return currentMode; },
    set currentMode(_v) {},
    get selfNickname() { return 'Bot-Alpha'; },
    set selfNickname(_v) {},
    get state() { return state; },
    set state(v) { Object.assign(state, v); },
    get stickerEntries() { return []; },
    set stickerEntries(_v) {},
    get visionInlineDisabled() { return false; },
    set visionInlineDisabled(_v) {},
    get ORPHAN_COLLECTOR_MAX_MS() { return 120000; },
    get TURN_TRACK_MAX_MS() { return 1800000; },
    get WAKE_PRIORITY() { return { private: 100, anyMessage: 50 }; },
    get orphanCollectorSince() { return new Map(); },
    get sleepDeadlineFiredAt() { return new Map(); }
  });

  return { cfg, state, socialV2, pendingWakeKeys, promptQueues, v2TurnStartAt, collectors, phoneTaskSessions, reverse };
}

test('sharedSlotFor 与 keysSharingSession 仅在 sharedSession 开启且非 closed-agent 时合并槽位', () => {
  const isAllowed = (k) => k === 'private:100000001' || k === 'group:200000001';
  assert.equal(sharedSlotFor('group:200000001', { cfg: { sharedSession: false }, currentMode: 'reserved2', isAllowed }), 'group:200000001');
  assert.equal(sharedSlotFor('group:200000001', { cfg: { sharedSession: true }, currentMode: 'reserved2', isAllowed }), '__shared__');
  assert.equal(sharedSlotFor('private:100000001', { cfg: { sharedSession: true }, currentMode: 'reserved2', isAllowed }), '__shared__');
  assert.equal(sharedSlotFor('private:100000001', { cfg: { sharedSession: true }, currentMode: 'closed-agent', isAllowed }), 'private:100000001');
  assert.equal(sharedSlotFor('group:999999', { cfg: { sharedSession: true }, currentMode: 'reserved2', isAllowed }), 'group:999999');

  const sessions = {
    'private:100000001': 'sid-shared',
    'group:200000001': 'sid-shared',
    'group:222222': 'sid-other'
  };
  assert.deepEqual(keysSharingSession(sessions, 'sid-shared'), ['private:100000001', 'group:200000001']);
  assert.deepEqual(keysSharingSession(sessions, 'missing'), []);
});

test('createSessionTurnRouter 正确按 FIFO 绑定并发回合归属并安全回滚失败预占', () => {
  const router = createSessionTurnRouter();
  const reverse = new Map();
  const sid = 'sid-shared';

  const t1 = router.reserve(sid, 'private:100000001', reverse);
  const t2 = router.reserve(sid, 'group:200000001', reverse);
  assert.ok(t1 && t2);

  // t2 写入时 reverse 已指向 group，但 FIFO 认领 t1 后 activeTurn 必须严格绑定到 private
  assert.equal(router.onTurnStart(sid, reverse), 'private:100000001');
  assert.equal(router.resolveKey(sid, reverse), 'private:100000001');

  // private 期间再插入失败的取消，不影响已运行 turn 也不影响队列里排着的 group
  const tCanceled = router.reserve(sid, 'private:100000001', reverse);
  assert.equal(router.cancelReservation(sid, tCanceled), true);
  assert.equal(router.resolveKey(sid, reverse), 'private:100000001');

  // private 结束后，resolveKey 立即看到等待认领的 group
  router.onTurnEnd(sid);
  assert.equal(router.resolveKey(sid, reverse), 'group:200000001');

  // group 开跑并返回后清空队列，保留 reverse 兜底
  assert.equal(router.onTurnStart(sid, reverse), 'group:200000001');
  assert.equal(router.resolveKey(sid, reverse), 'group:200000001');
  router.onTurnEnd(sid);
  assert.equal(router.resolveKey(sid, reverse), 'group:200000001');

  router.removeKey(sid, 'group:200000001');
  router.clearSession(sid);
});

test('pickNextPendingWakeCandidate 过滤已读条目并跨兄弟入口按优先级选出一条', () => {
  const states = {
    'group:200000001': {
      unread: [{ seq: 20 }],
      pendingWakeReasons: [{ reason: 'anyMessage', seq: 15 }]
    },
    'private:100000001': {
      unread: [{ seq: 30 }],
      pendingWakeReasons: [{ reason: 'keyword', seq: 10 }, { reason: 'private', seq: 25 }]
    }
  };
  const priority = { private: 100, keyword: 60, anyMessage: 50 };

  // keyword@10 小于私聊最低未读 30？注：stillRelevant 条件为存在 unread.seq >= item.seq，所以两项均有效，先选私聊队头 keyword(60) > anyMessage(50)
  states['private:100000001'].unread = [{ seq: 30 }];
  states['private:100000001'].pendingWakeReasons = [{ reason: 'private', seq: 25 }];
  const picked = pickNextPendingWakeCandidate({
    targetKeys: ['group:200000001', 'private:100000001'],
    getSocialV2State: (k) => states[k],
    wakePriority: (_k, r) => priority[r] || 0
  });
  assert.equal(picked?.key, 'private:100000001');
  assert.equal(picked?.item?.reason, 'private');
  // 群聊的积压不得被误消费
  assert.equal(states['group:200000001'].pendingWakeReasons.length, 1);

  // 私聊已清空，接下来选群聊
  const picked2 = pickNextPendingWakeCandidate({
    targetKeys: ['group:200000001', 'private:100000001'],
    getSocialV2State: (k) => states[k],
    wakePriority: (_k, r) => priority[r] || 0
  });
  assert.equal(picked2?.key, 'group:200000001');
  assert.equal(picked2?.item?.reason, 'anyMessage');
});

test('social-v2 跨入口忙判定、共享提示词与按 sessionId 清理手机任务', () => {
  const sid = 'sid-shared';
  const ctx = setupSocialV2Shared({
    sharedSession: true,
    sessions: {
      'private:100000001': sid,
      'group:200000001': sid
    }
  });
  const stPriv = getSocialV2State('private:100000001');
  const stGroup = getSocialV2State('group:200000001');
  assert.notEqual(stPriv.agentToken, stGroup.agentToken, '共享会话的两个入口仍保留独立令牌');

  // 初始空闲
  assert.equal(isConversationBusyV2('group:200000001', stGroup), false);
  assert.equal(isConversationBusyQuietV2('group:200000001', stGroup), false);

  // 仅有对端防抖定时器不阻断本端判定
  stPriv.pendingWakeTimer = 123;
  assert.equal(isConversationBusyQuietV2('group:200000001', stGroup), false);
  stPriv.pendingWakeTimer = null;

  // 对端进入 pendingWakeKeys 时，本端立即感知忙
  ctx.pendingWakeKeys.add('private:100000001');
  assert.equal(isConversationBusyV2('group:200000001', stGroup), true);
  assert.equal(isConversationBusyQuietV2('group:200000001', stGroup), true);
  ctx.pendingWakeKeys.delete('private:100000001');

  // __shared__ 队列运行中也阻断兄弟入口
  ctx.promptQueues.set('__shared__', { queue: [], running: true });
  assert.equal(isConversationBusyQuietV2('group:200000001', stGroup), true);
  ctx.promptQueues.clear();

  // 唤醒提示词包含共享脑区与当前入口真实令牌
  const prompt = buildWakePromptV2('group:200000001', 'atMention');
  assert.match(prompt, /【共享脑区】/);
  assert.match(prompt, /private:100000001/);
  assert.match(prompt, new RegExp(stGroup.agentToken));
  assert.doesNotMatch(prompt, new RegExp(stPriv.agentToken));

  // clearPhoneTaskBySessionV2 清除共享同一 sid 的全部入口
  ctx.phoneTaskSessions.set('private:100000001', { startedAt: 1 });
  ctx.phoneTaskSessions.set('group:200000001', { startedAt: 1 });
  ctx.phoneTaskSessions.set('group:other', { startedAt: 1 });
  clearPhoneTaskBySessionV2(sid);
  assert.equal(ctx.phoneTaskSessions.has('private:100000001'), false);
  assert.equal(ctx.phoneTaskSessions.has('group:200000001'), false);
  assert.equal(ctx.phoneTaskSessions.has('group:other'), true);
});

test('bridge.js 与 console-server.js 共享会话关键接线检查', () => {
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const consoleSrc = fs.readFileSync(path.join(ROOT, 'src', 'console-server.js'), 'utf8');
  assert.match(bridgeSrc, /new Set\(Object\.values\(state\.sessions\)\)/, '启动 follow 必须对共享 sessionId 去重');
  assert.match(bridgeSrc, /resetSessionMapping,/);
  assert.match(consoleSrc, /resetSessionMapping\(key\)/);
});

test('bridgeHarness 集成：并发 ensureSession 只建一个 DSH 会话，retireSession 引用计数准确，resetSessionMapping 连带分离兄弟入口', async () => {
  const h = await bridgeHarness({ config: { sharedSession: true } });
  try {
    h.setMode('reserved2');
    const [sidPriv, sidGroup] = await Promise.all([
      h.ensureSession('private:123'),
      h.ensureSession('group:456')
    ]);
    assert.equal(sidPriv, sidGroup, '并发初始化应绑定到同一个 DSH sessionId');
    assert.equal(h.calls.created.length, 1, '只能创建一个 DSH 会话');
    assert.equal(h.state.sessions['private:123'], sidPriv);
    assert.equal(h.state.sessions['group:456'], sidPriv);

    // 停用其中一个子入口：不得停掉/归档仍在被私聊共用的 DSH 会话
    h.retireSession('group:456');
    assert.equal(h.state.sessions['group:456'], undefined);
    assert.equal(h.state.sessions['private:123'], sidPriv);
    assert.equal(h.calls.archived.length, 0);
    assert.equal(h.calls.cancelled.length, 0);

    // 重新让群聊加入并校验复用
    const sidRejoined = await h.ensureSession('group:456');
    assert.equal(sidRejoined, sidPriv);
    assert.equal(h.calls.created.length, 1);

    // resetSessionMapping 必须连带解绑所有共用同一 DSH sessionId 的入口
    const resetInfo = h.resetSessionMapping('group:456');
    assert.equal(resetInfo?.oldSessionId, sidPriv);
    assert.deepEqual(new Set(resetInfo?.affectedKeys), new Set(['group:456', 'private:123']));
    assert.equal(h.state.sessions['group:456'], undefined);
    assert.equal(h.state.sessions['private:123'], undefined);

    // 新一轮建会话 + 逐个 retire 到 0 时才真正停用归档
    const sidNext = await h.ensureSession('private:123');
    assert.notEqual(sidNext, sidPriv);
    assert.equal(await h.ensureSession('group:456'), sidNext);
    h.retireSession('group:456');
    assert.equal(h.calls.archived.length, 0);
    h.retireSession('private:123');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.calls.cancelled.includes(sidNext), true);
    assert.equal(h.calls.archived.includes(sidNext), true);
  } finally {
    await h.close();
  }
});

test('bridgeHarness 集成：sharedSession 下双入口 deliverPrompt 通过 __shared__ 严格串行投递', async () => {
  const h = await bridgeHarness({ config: { sharedSession: true } });
  try {
    h.setMode('reserved2');
    const release = [];
    const seenSlots = [];
    h.api.sessions.prompt = async (params) => {
      seenSlots.push({ params, hasSharedQueue: h.promptQueues.has('__shared__') });
      await new Promise((r) => release.push(r));
      return { result: { ok: true, value: {} } };
    };
    const p1 = h.deliverPrompt('private:123', 'from-private');
    const p2 = h.deliverPrompt('group:456', 'from-group');
    while (release.length < 1) await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(release.length, 1, '第二条来自不同入口的 prompt 必须等待第一条投递完成后再发往 DSH');
    release[0]();
    await p1;
    while (release.length < 2) await new Promise((r) => setImmediate(r));
    release[1]();
    await p2;
    assert.equal(seenSlots.length, 2);
    assert.ok(seenSlots.every((s) => s.hasSharedQueue), '两轮投递都走 __shared__ 串行队列');
    assert.equal(seenSlots[0].params.sessionId, seenSlots[1].params.sessionId);
  } finally {
    await h.close();
  }
});

test('Batch 1: pickNextPendingWakeCandidate 豁免 cron/timeout/proactiveCheck 等无消息事件并保留 cronJob 载荷', () => {
  const states = {
    'private:100000001': {
      unread: [],
      pendingWakeReasons: [
        { reason: 'anyMessage', seq: 10 },
        { reason: 'cron:evening', seq: 10, cronJob: { id: 'evening', name: '晚安', prompt: '打卡' } }
      ]
    }
  };
  const priority = { private: 100, cron: 35, timeout: 30, anyMessage: 50 };
  const picked = pickNextPendingWakeCandidate({
    targetKeys: ['private:100000001'],
    getSocialV2State: (k) => states[k],
    wakePriority: (_k, r) => priority[String(r).split(':')[0]] || 0
  });
  assert.equal(picked?.item?.reason, 'cron:evening');
  assert.deepEqual(picked?.item?.cronJob, { id: 'evening', name: '晚安', prompt: '打卡' });
});
