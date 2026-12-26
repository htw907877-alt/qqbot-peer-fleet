// Phase 2 测试：5 段式北京时间 Cron 引擎 + 安全护栏 + 控制台鉴权 + Active Threads & 夜间静默。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  beijingCalendar,
  isBeijingQuietHours,
  validateCronExpr,
  matchesCron,
  createCronScheduler
} from '../src/core/cron-scheduler.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

function bjMs(isoWithOffset) {
  return Date.parse(isoWithOffset);
}

// ── 1. 北京时间日历与 23:30–08:00 夜间静默时段 ────────────────────────────────
test('Beijing calendar & 23:30–08:00 quiet hours boundaries', () => {
  // 2026-12-13 23:29 UTC+8 -> 非静默
  const t1 = bjMs('2026-12-13T23:29:00+08:00');
  const c1 = beijingCalendar(t1);
  assert.equal(c1.minuteKey, '2026-12-13 23:29');
  assert.equal(c1.dayOfWeek, 0); // Sunday
  assert.equal(isBeijingQuietHours(t1), false);

  // 2026-12-13 23:30 UTC+8 -> 静默开始
  assert.equal(isBeijingQuietHours(bjMs('2026-12-13T23:30:00+08:00')), true);
  // 2026-12-14 00:05 UTC+8 (UTC 上一天 16:05) -> 跨日与静默正确
  const tCross = bjMs('2026-12-14T00:05:00+08:00');
  const cCross = beijingCalendar(tCross);
  assert.equal(cCross.dateKey, '2026-12-14');
  assert.equal(cCross.hour, 0);
  assert.equal(cCross.dayOfWeek, 1); // Monday
  assert.equal(isBeijingQuietHours(tCross), true);

  // 2026-12-14 07:59 UTC+8 -> 仍静默; 08:00 -> 解除
  assert.equal(isBeijingQuietHours(bjMs('2026-12-14T07:59:00+08:00')), true);
  assert.equal(isBeijingQuietHours(bjMs('2026-12-14T08:00:00+08:00')), false);
});

// ── 2. 5 段式 Cron 校验与匹配 ────────────────────────────────────────────────
test('5-field Cron validation & Beijing matching (steps/ranges/lists/Sunday 0&7)', () => {
  assert.equal(validateCronExpr('').ok, false);
  assert.equal(validateCronExpr('* * *').ok, false);
  assert.equal(validateCronExpr('60 8 * * *').ok, false);
  assert.equal(validateCronExpr('0 25 * * *').ok, false);
  assert.equal(validateCronExpr('0 8 15-10 * *').ok, false);
  assert.equal(validateCronExpr('*/0 8 * * *').ok, false);

  // 每天 08:30
  assert.equal(matchesCron('30 8 * * *', bjMs('2026-12-13T08:30:00+08:00')), true);
  assert.equal(matchesCron('30 8 * * *', bjMs('2026-12-13T08:31:00+08:00')), false);

  // */15 范围与星期 7=Sunday
  assert.equal(matchesCron('*/15 9-18 * 12 0', bjMs('2026-12-13T12:45:00+08:00')), true);
  assert.equal(matchesCron('*/15 9-18 * 12 7', bjMs('2026-12-13T12:45:00+08:00')), true);
  assert.equal(matchesCron('*/15 9-18 * 12 1,3,5', bjMs('2026-12-13T12:45:00+08:00')), false);

  // UTC+8 跨日校验：UTC 2026-12-13 18:00 = 北京 2026-12-14 02:00 (周一)
  const utcCross = Date.parse('2026-12-13T18:00:00Z');
  assert.equal(matchesCron('0 2 * * 1', utcCross), true);
  assert.equal(matchesCron('0 18 * * 0', utcCross), false);
});

// ── 3. 默认空列表、CRUD 持久化、分钟防重、8 道安全护栏与抖动 ─────────────────
test('Cron scheduler: empty default, CRUD persistence, dedup, all 8 guards & jitter', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cron-unit-'));
  const file = path.join(dir, 'cron-jobs.json');
  try {
    let now = bjMs('2026-12-14T10:00:00+08:00');
    let mode = 'reserved2';
    let paused = false;
    let silent = false;
    let allowed = true;
    let busy = false;
    let peerBlocked = false;
    let lastAct = 0;
    const wakes = [];

    const sched = createCronScheduler({
      file,
      nowFn: () => now,
      isPaused: () => paused,
      isSilentMode: () => silent,
      getCurrentMode: () => mode,
      isTargetAllowed: () => allowed,
      getTargetActivity: () => lastAct,
      isTargetBusy: () => busy,
      isPeerBlocked: () => peerBlocked,
      triggerWake: async (k, job) => { wakes.push({ k, id: job.id, name: job.name }); }
    });

    // 默认空任务列表
    assert.deepEqual(sched.listJobs(), []);

    // 非法输入拦截
    assert.equal(sched.upsertJob({ name: 'x', expr: 'bad', targetKey: 'group:1', prompt: 'p' }).ok, false);
    assert.equal(sched.upsertJob({ name: 'x', expr: '0 10 * * *', targetKey: 'invalid', prompt: 'p' }).ok, false);

    // 新建任务并持久化
    const add = sched.upsertJob({
      id: 'morning-check',
      name: '上午冒泡',
      expr: '0 10 * * *',
      targetKey: 'group:456',
      prompt: '自然冒泡问候一句',
      skipIfActiveWithinMs: 15 * 60 * 1000
    });
    assert.equal(add.ok, true);
    assert.equal(fs.existsSync(file), true);

    // 1) 同分钟 tick 防重：首次触发，同分钟第二次跳过
    const r1 = await sched.tick({ nowMs: now });
    assert.equal(r1.results.length, 1);
    assert.equal(r1.results[0].fired, true);
    assert.equal(wakes.length, 1);

    const r2 = await sched.tick({ nowMs: now + 20_000 });
    assert.equal(r2.results.length, 0);
    assert.equal(wakes.length, 1);

    // 2) 切分钟测试全部 8 道护栏
    const tNext = bjMs('2026-12-15T10:00:00+08:00');
    sched.upsertJob({ id: 'guard-test', name: '护栏测试', expr: '0 10 * * *', targetKey: 'group:456', prompt: '测试' });

    mode = 'chat';
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'mode_not_reserved2');
    mode = 'reserved2';

    paused = true;
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'paused');
    paused = false;

    silent = true;
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'silent_mode');
    silent = false;

    allowed = false;
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'target_not_allowed');
    allowed = true;

    const tNight = bjMs('2026-12-15T23:45:00+08:00');
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNight })).reason, 'quiet_hours');
    sched.upsertJob({ id: 'guard-test', quietHoursExempt: true });
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNight })).wouldFire, true);
    sched.upsertJob({ id: 'guard-test', quietHoursExempt: false });

    busy = true;
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'target_busy');
    busy = false;

    lastAct = tNext - 5 * 60 * 1000; // 5 分钟前刚活跃
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'recently_active');
    lastAct = tNext - 20 * 60 * 1000; // 20 分钟前活跃 -> 放行

    peerBlocked = true;
    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).reason, 'peer_guard');
    peerBlocked = false;

    assert.equal((await sched.runJobNow('guard-test', { dryRun: true, nowMs: tNext })).wouldFire, true);

    // 3) Jitter 调度（延迟极短验证定时器分支 + stopScheduler 清理）
    const jAdd = sched.upsertJob({
      id: 'jitter-job',
      name: '抖动任务',
      expr: '30 14 * * *',
      targetKey: 'private:123',
      prompt: '抖动测试',
      jitterMinutes: 1
    });
    assert.equal(jAdd.ok, true);
    const schedJitter = createCronScheduler({
      file,
      nowFn: () => bjMs('2026-12-15T14:30:00+08:00'),
      randomFn: () => 0.0001, // ~6ms 触发
      triggerWake: async (k, job) => { wakes.push({ k, id: job.id, jittered: true }); }
    });
    const rJit = await schedJitter.tick({ nowMs: bjMs('2026-12-15T14:30:00+08:00') });
    const jitEntry = rJit.results.find((x) => x.id === 'jitter-job');
    assert.ok(jitEntry && jitEntry.scheduledJitterMs > 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(wakes.some((w) => w.id === 'jitter-job' && w.jittered === true), true);
    schedJitter.stopScheduler();

    // 4) 重载持久化与停用/删除
    assert.equal(sched.toggleJob('morning-check', false).job.enabled, false);
    assert.equal(sched.deleteJob('guard-test').ok, true);
    const reloaded = createCronScheduler({ file });
    assert.equal(reloaded.listJobs().some((j) => j.id === 'guard-test'), false);
    assert.equal(reloaded.listJobs().find((j) => j.id === 'morning-check')?.enabled, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4. Bridge 端到端：控制台鉴权隔离、主动触发唤醒、Active Threads ───────────
test('Bridge E2E: Cron console auth guard, forced trigger wake, Active Threads & proactive context', async () => {
  const h = await bridgeHarness();
  let server = null;
  try {
    h.setMode('reserved2');
    server = h.startConsoleServer();
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // 获取会话 agentToken，验证 x-agent-token 访问 /api/cron/* 一律被拒 403
    const st = h.getSocialV2State('private:123');
    const agentRes = await fetch(`${baseUrl}/api/cron/jobs`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': st.agentToken }
    });
    assert.equal(agentRes.status, 403);

    // 控制台读取默认空列表
    const listRes = await fetch(`${baseUrl}/api/cron/jobs`, {
      headers: { 'x-console-token': 'fixture-console-token' }
    });
    assert.equal(listRes.status, 200);
    const listBody = await listRes.json();
    assert.equal(listBody.ok, true);
    assert.deepEqual(listBody.jobs, []);

    // 新增 -> 试跑 -> 强制立即触发 -> 检查注入的唤醒 prompt
    const saveRes = await fetch(`${baseUrl}/api/cron/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify({
        id: 'evening-checkin',
        name: '晚间打卡提醒',
        expr: '0 21 * * *',
        targetKey: 'private:123',
        prompt: '问问主人今天单词背得怎么样'
      })
    });
    assert.equal(saveRes.status, 200);

    const runRes = await fetch(`${baseUrl}/api/cron/jobs/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify({ id: 'evening-checkin', dryRun: false, force: true })
    });
    assert.equal(runRes.status, 200);
    const runBody = await runRes.json();
    assert.equal(runBody.fired, true);

    await new Promise((r) => setTimeout(r, 40));
    assert.ok(h.calls.prompts.length >= 1);
    const lastPromptText = (h.calls.prompts[h.calls.prompts.length - 1]?.content || [])
      .map((p) => p?.text || '').join('\n');
    assert.match(lastPromptText, /【周期日程唤醒】private:123/);
    assert.match(lastPromptText, /晚间打卡提醒/);
    assert.match(lastPromptText, /问问主人今天单词背得怎么样/);

    // Active Threads：maxFollowUps 上限钳制为 2，上限 8 条，格式化 + proactiveCheck 线索优先
    for (let i = 1; i <= 10; i++) {
      const addMem = await fetch(`${baseUrl}/api/socialV2/memory-append`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': 'fixture-console-token',
          'x-agent-token': st.agentToken
        },
        body: JSON.stringify({
          key: 'private:123',
          category: 'activeThread',
          content: `待跟进事项-${i}`,
          extra: { maxFollowUps: 99, dueAt: Date.now() - 1000 }
        })
      });
      assert.equal(addMem.status, 200);
    }

    const qMem = await fetch(`${baseUrl}/api/socialV2/memory?key=${encodeURIComponent('private:123')}&category=activeThread`, {
      headers: {
        'x-console-token': 'fixture-console-token',
        'x-agent-token': st.agentToken
      }
    });
    assert.equal(qMem.status, 200);
    const qBody = await qMem.json();
    assert.equal(qBody.raw.activeThreads.length, 8);
    assert.equal(qBody.raw.activeThreads[0].maxFollowUps, 2);
    assert.match(qBody.formatted, /【待跟进线索】/);

    const proactiveText = h.buildWakePromptV2('private:123', 'proactiveCheck', {
      proactiveContext: { kind: 'activeThread', thread: qBody.raw.activeThreads[0] }
    });
    assert.match(proactiveText, /【优先跟进线索】/);
    assert.match(proactiveText, /待跟进事项-/);
  } finally {
    try { server?.close(); } catch {}
    await h.close();
  }
});

test('Batch 1 P1-2 & P0-3: Cron allowed===false、creative配额、pendingWake保留cronJob、activeThreads优先留open且不触发slice(-0)', async () => {
  const {
    initSocialV2, getSocialV2State, appendMemoryV2, saveSocialV2State, pickProactiveFollowUpV2, issueSpeakTicketV2
  } = await import('../src/social-v2.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cron-b1-'));
  try {
    const ephItem = {
      id: 'e1',
      kind: 'plan',
      text: '一小时后开会',
      priority: 'normal',
      expiresAt: new Date(Date.now() + 3600_000).toISOString()
    };
    initSocialV2({
      EXPLICIT_END_RE: /$a/,
      SOCIAL_V2_FILE: path.join(tmpDir, 'social-v2.json'),
      SPEAK_CREATIVE_REASONS: new Set(['timeout', 'proactiveCheck']),
      TURN_REBIND_MIN_GAP_MS: 60000,
      appendActivity: () => {},
      atomicWriteJson: (f, o) => fs.writeFileSync(f, JSON.stringify(o)),
      canonicalV2Key: (k) => k,
      cfg: { ownerQQ: 100000001, socialV2: { wake: {}, context: {} } },
      collectors: new Map(),
      deliverPrompt: async () => ({ ok: true }),
      getActiveEphemeralItems: () => [ephItem],
      isDirectedAtAi: () => false,
      isSessionAllowedInCurrentMode: () => true,
      isStallRetryExempt: () => false,
      keysSharingSession: () => [],
      log: () => {},
      markReadCalledKeys: new Set(),
      messageMediaStore: new Map(),
      mood: () => ({ observe: () => {} }),
      pendingWakeArmedAt: new Map(),
      pendingWakeKeys: new Set(),
      pendingWakeLeaseTimers: new Map(),
      phoneTaskSessions: new Map(),
      promptQueues: new Map(),
      readJsonSafe: () => null,
      readRoleState: () => ({ role: null }),
      redactKnownTokensOnly: (s) => s,
      rememberAgentToken: () => {},
      reverse: new Map(),
      seenForwardIds: new Map(),
      sharedSlotFor: (k) => k,
      social: { states: new Map() },
      socialV2: { paused: false, conversations: new Map() },
      state: { sessions: {}, sessionPolicies: {} },
      v2TurnStartAt: new Map(),
      wakeConfigUpdatedKeys: new Set()
    });

    const st = getSocialV2State('private:100000001');
    for (let i = 1; i <= 5; i++) {
      appendMemoryV2(st, 'activeThread', `已结束-${i}`, { id: `c-${i}`, status: 'done' });
    }
    for (let i = 1; i <= 8; i++) {
      appendMemoryV2(st, 'activeThread', `未完结-${i}`, { id: `o-${i}`, status: 'open', dueAt: new Date(Date.now() - 1000).toISOString() });
    }
    assert.equal(st.activeThreads.filter((t) => t.status === 'open').length, 8, 'open 线索必须全量保留不被 closed 挤掉');
    assert.equal(st.activeThreads.length, 8, 'open 占满 8 条时 closed 条目为 0（不可 slice(-0) 全留）');
    saveSocialV2State();

    // pickProactiveFollowUpV2: ISO expiresAt 解析 + owner 私聊独占 ephemeral
    st.activeThreads = [];
    assert.equal(pickProactiveFollowUpV2(st, Date.now(), { key: 'group:200000001' }), null, '群聊不可拉取主人 ephemeral');
    const ownerPick = pickProactiveFollowUpV2(st, Date.now(), { key: 'private:100000001' });
    assert.equal(ownerPick?.kind, 'ephemeral');
    assert.equal(ownerPick?.item?.id, 'e1');

    // issueSpeakTicketV2: cron:* 必须授予创作型配额
    issueSpeakTicketV2('private:100000001', 'cron:nightly');
    assert.equal(st.speakTicket?.creative, true);

    const bridgeSrc = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1')), '..', 'src', 'bridge.js'), 'utf8');
    const isPeerBlockedBlock = /isPeerBlocked:\s*\(k\)\s*=>\s*\{[\s\S]*?\n\s*\},/.exec(bridgeSrc)?.[0] || '';
    assert.match(isPeerBlockedBlock, /isWaitingForFirst/, 'Cron 护栏 #8 仍需等待先手 Bot 发言完');
    assert.doesNotMatch(isPeerBlockedBlock, /canSendInGroup/, 'P1-2: Cron 护栏 #8 不得在 grantAlarmBypass 前用 4/4 熔断提前拦死');
    assert.match(bridgeSrc, /cron:\s*35/);

    // Batch 2 P2-1: dow n/step 不得把 7->0 周日混入 1/2，activeThreads 自动 GC 过期与耗尽线索
    const stepDow = validateCronExpr('0 9 * * 1/2');
    assert.equal(stepDow.ok, true);
    assert.deepEqual([...stepDow.parsed.dow.values].sort((a, b) => a - b), [1, 3, 5], 'dow 1/2 只能匹配周一/三/五，不能混入周日(0)');
    const rangeSun = validateCronExpr('0 9 * * 5-7');
    assert.equal(rangeSun.ok, true);
    assert.equal(rangeSun.parsed.dow.values.has(0), true, '5-7 仍应支持 7->0 周日');

    const nowGc = Date.now();
    const { gcActiveThreadsV2 } = await import('../src/social-v2.js');
    const gcList = [
      { id: 'old', text: '7天前线索', status: 'open', createdAt: nowGc - 8 * 86400_000, followUpCount: 0, maxFollowUps: 2 },
      { id: 'exhausted', text: '已达上限', status: 'open', createdAt: nowGc - 3600_000, followUpCount: 2, maxFollowUps: 2 },
      { id: 'fresh', text: '正常活跃', status: 'open', createdAt: nowGc - 3600_000, followUpCount: 1, maxFollowUps: 2 }
    ];
    const expiredCount = gcActiveThreadsV2(gcList, nowGc);
    assert.equal(expiredCount, 2);
    assert.equal(gcList[0].status, 'done');
    assert.equal(gcList[1].status, 'done');
    assert.equal(gcList[2].status, 'open');

    // P2-3: getSessionIdleState 需将 peerCoordinator.isWaitingForFirst 与 st.replyCheckTimer 计入 hasPendingWakes
    assert.match(bridgeSrc, /peerCoordinator\?\.isWaitingForFirst\?\.\(k\).*hasPendingWakes\s*=\s*true/s);
    assert.match(bridgeSrc, /Boolean\(st\.replyCheckTimer\)[\s\S]*?hasPendingWakes\s*=\s*true/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P2-3: Cron runJobNow 同分钟防重 & skipped/rejected triggerWake 不累加 fireCount', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-cron-p23-'));
  const file = path.join(dir, 'cron-jobs.json');
  try {
    const tRun = bjMs('2026-12-15T12:30:00+08:00');
    let wakeOutcome = { ok: false, skipped: true, reason: 'rate_limited' };
    let fireCalls = 0;
    const sched = createCronScheduler({
      file,
      nowFn: () => tRun,
      triggerWake: async () => {
        fireCalls += 1;
        return wakeOutcome;
      }
    });
    sched.upsertJob({
      id: 'p23-job',
      name: '防重与失败计数测试',
      expr: '30 12 * * *',
      targetKey: 'private:123',
      prompt: '检查'
    });

    // 1) skipped/rejected 不递增 fireCount
    const skipRes = await sched.runJobNow('p23-job', { dryRun: false, nowMs: tRun });
    assert.equal(skipRes.fired, false);
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.reason, 'rate_limited');
    assert.equal(skipRes.job.fireCount, 0);
    assert.equal(skipRes.job.lastStatus, 'skipped:rate_limited');

    wakeOutcome = { ok: false, skipped: false, reason: 'deliver_rejected' };
    const rejRes = await sched.runJobNow('p23-job', { dryRun: false, nowMs: tRun });
    assert.equal(rejRes.fired, false);
    assert.equal(rejRes.skipped, false);
    assert.equal(rejRes.job.fireCount, 0);
    assert.equal(rejRes.job.lastStatus, 'error:deliver_rejected');

    // 2) 手动立即执行成功后应记录 lastFiredMinute，同分钟 tick 不得重复触发
    wakeOutcome = { ok: true, queued: false };
    const okRes = await sched.runJobNow('p23-job', { dryRun: false, nowMs: tRun });
    assert.equal(okRes.fired, true);
    assert.equal(okRes.job.fireCount, 1);
    assert.equal(okRes.job.lastFiredMinute, '2026-12-15 12:30');
    const callsBeforeTick = fireCalls;

    const tickRes = await sched.tick({ nowMs: tRun + 15_000 });
    assert.equal(tickRes.results.length, 0);
    assert.equal(fireCalls, callsBeforeTick, '同分钟内手工触发后 tick 不可重复唤醒');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
