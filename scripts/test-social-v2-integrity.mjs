// 离线回归：检查 social-v2 / console-server 与 bridge 依赖注入包完整性，
// 以及 R1(9 处 D.* 错写)、R2(提示词自相矛盾) 的功能回归。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { QQ_WAKE_STATIC_RULES } from '../src/qq-wake-static-rules.mjs';
import {
  initSocialV2,
  computeWakeSafetyV2,
  appendSocialV2Message,
  resolveReplyTargetV2,
  requeueWakeReasonV2,
  sendWakePromptV2,
  scheduleWakeV2,
  buildWakePromptV2,
  buildWakeReminderPromptV2,
  buildWakeSnapshotV2,
  formatMemoryV2,
  appendMemoryV2,
  normalizePendingThoughtExpiresAtV2,
  sanitizePendingThoughtsV2,
  getSocialV2State,
  defaultWakeConfigV2,
} from '../src/social-v2.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function checkDependencyBag(moduleFile, initCallName) {
  const modSrc = fs.readFileSync(path.join(ROOT, 'src', moduleFile), 'utf8');
  const codeOnly = modSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const requiredProps = new Set([...codeOnly.matchAll(/\bD\.([A-Za-z0-9_]+)/g)].map((m) => m[1]));
  for (const m of codeOnly.matchAll(/\bdeps\.([A-Za-z0-9_]+)/g)) {
    requiredProps.add(m[1]);
  }
  const destructureMatch = codeOnly.match(/\bconst\s*\{([\s\S]*?)\}\s*=\s*deps\s*;/);
  if (destructureMatch) {
    for (const raw of destructureMatch[1].split(',')) {
      const cleaned = raw.trim();
      if (!cleaned) continue;
      const key = cleaned.split(':')[0].split('=')[0].trim();
      if (/^[A-Za-z0-9_]+$/.test(key)) requiredProps.add(key);
    }
  }
  const start = bridgeSrc.indexOf(`${initCallName}({`);
  assert.ok(start >= 0, `找不到 ${initCallName} 调用`);
  const end = bridgeSrc.indexOf('});', start);
  assert.ok(end > start, `找不到 ${initCallName} 结束位置`);
  const provided = bridgeSrc.slice(start, end);
  const missing = [...requiredProps].filter((prop) => !new RegExp(`\\b${prop}\\b`).test(provided));
  assert.deepEqual(missing, [], `${moduleFile} 使用了 bridge.js 未注入的依赖字段: ${missing.join(', ')}`);
}

function setupMockSocialV2(overrides = {}) {
  const logs = [];
  const stateMap = new Map();
  const pendingWakeKeys = new Set();
  const promptQueues = new Map();
  const v2TurnStartAt = new Map();
  const collectors = new Map();
  const deps = {
    cfg: {
      ownerQQ: 100000001,
      socialV2: {
        enabled: true,
        wake: { batchWindowMs: 3500, maxWakePerMinute: 10, maxWakePerHour: 100 },
        context: { contextWindow: 20, recentLimit: 100, unreadLimit: 30, inlineWakeMessages: false },
        sticker: { enabled: false },
        mood: { enabled: false },
        proactive: { enabled: false },
      },
    },
    socialV2: { paused: false, conversations: stateMap },
    state: { sessions: { 'private:10001': 'sid-1' } },
    currentMode: 'reserved2',
    isSessionAllowedInCurrentMode: () => true,
    canonicalV2Key: (k) => k,
    pendingWakeKeys,
    promptQueues,
    v2TurnStartAt,
    collectors,
    orphanCollectorSince: new Map(),
    pendingWakeArmedAt: new Map(),
    pendingWakeLeaseTimers: new Map(),
    phoneTaskSessions: new Map(),
    seenForwardIds: new Map(),
    messageMediaStore: new Map(),
    wakeConfigUpdatedKeys: new Set(),
    markReadCalledKeys: new Set(),
    wakeConfigMissCount: new Map(),
    v2CurrentTurnBySession: new Map(),
    sleepDeadlineFiredAt: new Map(),
    TURN_TRACK_MAX_MS: 15 * 60 * 1000,
    ORPHAN_COLLECTOR_MAX_MS: 45 * 1000,
    WAKE_PRIORITY: { private: 50, atMention: 80, replyCheck: 10, timeout: 5 },
    SPEAK_CREATIVE_REASONS: new Set(['private', 'atMention']),
    EXPLICIT_END_RE: /再见/,
    TURN_REBIND_MIN_GAP_MS: 5000,
    SOCIAL_V2_FILE: path.join(ROOT, 'state', '.__nonexistent_test_social_v2.json'),
    readJsonSafe: () => null,
    atomicWriteJson: () => {},
    readRoleState: () => ({ role: 'Bot-Alpha' }),
    roleHintForMode: () => '',
    selfNickname: () => '哦鲸鲸',
    isDirectedAtAi: () => false,
    mood: () => ({ contextLine: () => '' }),
    stickerEntries: [],
    visionInlineDisabled: false,
    v2ToolEnabled: () => true,
    redactKnownTokensOnly: (s) => s,
    rememberAgentToken: () => {},
    appendActivity: () => {},
    deliverPrompt: async () => ({ ok: true }),
    isStallRetryExempt: () => false,
    noteChannelFailureV2: () => {},
    resolveReplyInfo: async () => null,
    convertExampleSpacesToComma: (s) => s,
    log: (...args) => logs.push(args.join(' ')),
    ...overrides,
  };
  initSocialV2(deps);
  return { deps, logs, stateMap, pendingWakeKeys };
}

test('social-v2.js 与 console-server.js 引用的所有 D.* 字段都在 bridge.js 中注入', () => {
  checkDependencyBag('social-v2.js', 'initSocialV2');
  checkDependencyBag('console-server.js', 'startConsoleServerImpl');
});

test('computeWakeSafetyV2 正确计算 24h stale 标记（非 D.stale）', () => {
  setupMockSocialV2();
  const fresh = computeWakeSafetyV2({ mode: 'diving', infinite: true, triggers: { poke: true }, confirmedAt: Date.now() });
  assert.equal(fresh.stale, false);
  const expired = computeWakeSafetyV2({ mode: 'diving', infinite: true, triggers: { poke: true }, confirmedAt: Date.now() - 25 * 3600 * 1000 });
  assert.equal(expired.stale, true);
  const missing = computeWakeSafetyV2({ mode: 'diving', infinite: true, triggers: { poke: true }, confirmedAt: 0 });
  assert.equal(missing.stale, true);
});

test('appendSocialV2Message 保留真实 sender 且唤醒提示不显示 未知 或 沉睡前强制等待', () => {
  setupMockSocialV2();
  const key = 'private:10001';
  appendSocialV2Message(key, '测试群友', '今天吃什么', '今天吃什么', false, false, 'm1', [], '10001');
  const msg = getSocialV2State(key).recentMessages.at(-1);
  assert.equal(msg.sender, '测试群友');
  const prompt = buildWakePromptV2(key, 'private');
  assert.match(prompt, /最近一条来自 测试群友：今天吃什么/);
  assert.ok(!prompt.includes('最近一条来自 未知'));
  assert.ok(!prompt.includes('沉睡前强制等待'), '唤醒提示不应再残存矛盾的【沉睡前强制等待】旧句');
  assert.match(prompt, /【会话令牌】/);
  assert.match(prompt, /【首回复节奏】.*quietMs=\d+/);
  assert.ok(!prompt.includes('【反AI味】'), 'static anti-AI rule must come from preset');
  assert.ok(!prompt.includes('【答应过的事】'), 'static task rule must come from preset');
  assert.ok(!prompt.includes('【收尾不需要先等待】'), 'static closing rule must come from preset');
  assert.ok(QQ_WAKE_STATIC_RULES.includes('不需要先调 qq_wait_for_messages'));
});

test('繁忙暂存与投递失败重排均保留真实 wake reason（非 undefined）', async () => {
  const { pendingWakeKeys } = setupMockSocialV2();
  const key = 'private:10001';
  const st = getSocialV2State(key);
  appendSocialV2Message(key, 'A', 'hi', 'hi', false, false, 'm2', [], '10001');

  // 1) requeueWakeReasonV2
  requeueWakeReasonV2(key, 'private', 'network');
  assert.equal(st.pendingWakeReasons.at(-1)?.reason, 'private');

  // 2) scheduleWakeV2 while busy
  st.pendingWakeReasons = [];
  pendingWakeKeys.add(key);
  scheduleWakeV2(key, 'atMention');
  assert.equal(st.pendingWakeReasons.at(-1)?.reason, 'atMention');

  // 3) sendWakePromptV2 while busy
  st.pendingWakeReasons = [];
  await sendWakePromptV2(key, 'poke');
  assert.equal(st.pendingWakeReasons.at(-1)?.reason, 'poke');
});

test('resolveReplyTargetV2 在 resolveReplyInfo 命中时返回真实 info 对象', async () => {
  const expectedInfo = { sender: '老王', text: '原话', userId: '999', messageId: 'm99' };
  setupMockSocialV2({ resolveReplyInfo: async () => expectedInfo });
  const st = getSocialV2State('private:10001');
  const res = await resolveReplyTargetV2(st, 'private', '10001', 'm99');
  assert.deepEqual(res, { info: expectedInfo, messageId: 'm99' });
});

test('R2：防永眠提醒与 MCP 收尾工具均不强制先等待', () => {
  setupMockSocialV2();
  const reminder = buildWakeReminderPromptV2('private:10001');
  assert.match(reminder, /直接收尾即可，不需要先调用 qq_wait_for_messages 等待/);
  assert.doesNotMatch(reminder, /timeoutMs=|沉睡前观察|设置潜水前先/);

  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
  const markRead = mcp.match(/server\.tool\(\s*'qq_mark_read',\s*'([^']*)'/);
  const wakeConfig = mcp.match(/server\.tool\(\s*'qq_set_wake_config',\s*'([^']*)'/);
  const waitMessages = mcp.match(/server\.tool\(\s*'qq_wait_for_messages',\s*'([^']*)'/);
  assert.ok(markRead && wakeConfig && waitMessages, '必须能读取三个工具的真实描述');
  assert.match(markRead[1], /标记已读并收尾/);
  assert.match(wakeConfig[1], /无需先调 qq_mark_read 或 wait/);
  for (const description of [markRead[1], wakeConfig[1]]) {
    assert.doesNotMatch(description, /timeoutMs=300000|每次设置潜水.*先.*qq_wait_for_messages|沉睡前观察/);
  }
  assert.match(waitMessages[1], /禁用于收尾/);
  assert.match(waitMessages[1], /仅用于首答前短静默/);
  assert.match(waitMessages[1], /purpose="reply"/);
  assert.match(waitMessages[1], /purpose="messages"/);
  assert.doesNotMatch(waitMessages[1], /决定潜水\/收尾时才用|timeoutMs=300000|preSleepWaitRemainingMs|参与回复则下次收尾重新观察/);
});

test('R9：batchWindowMs 缺省 3500ms，显式配置不覆盖', () => {
  setupMockSocialV2();
  assert.equal(defaultWakeConfigV2().batchWindowMs, 3500);
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  assert.equal(example.socialV2.wake.batchWindowMs, 3500);
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  assert.match(bridge, /batchWindowMs: 3500/);
  assert.doesNotMatch(bridge, /batchWindowMs: 8000/);
  const custom = setupMockSocialV2({ cfg: { socialV2: { wake: { batchWindowMs: 7000 }, context: {}, sticker: {}, mood: {}, proactive: {} } } });
  assert.equal(defaultWakeConfigV2().batchWindowMs, 7000);
  const explicit = getSocialV2State('private:10001');
  explicit.wakeConfig.batchWindowMs = 9000;
  explicit.wakeConfig.confirmedBy = 'set_wake_config';
  assert.equal(explicit.wakeConfig.batchWindowMs, 9000, '不得覆盖已确认的显式状态');
});

test('LAT-2：scheduleWakeV2 在 immediate=true 时快速唤醒，普通入站仍尊重 batchWindowMs', async () => {
  const deliveries = [];
  setupMockSocialV2({
    deliverPrompt: async (key, promptText, meta) => {
      deliveries.push({ key, at: Date.now(), reason: meta?.wakeReason });
      return { ok: true };
    }
  });
  const key = 'private:10001';
  const startImmediate = Date.now();
  scheduleWakeV2(key, 'private', { immediate: true, delayMs: 60 });
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(deliveries.length, 1, 'immediate 唤醒应在短防抖后投递');
  assert.ok(deliveries[0].at - startImmediate < 350, `immediate 投递耗时过长: ${deliveries[0].at - startImmediate}ms`);

  // 普通入站唤醒应继续走 batchWindowMs（不会在 180ms 内提前触发）
  const key2 = 'private:10002';
  const st2 = getSocialV2State(key2);
  st2.wakeConfig.batchWindowMs = 1000;
  scheduleWakeV2(key2, 'private');
  await new Promise((r) => setTimeout(r, 180));
  assert.equal(deliveries.filter((d) => d.key === key2).length, 0, '普通入站唤醒不应跳过 batchWindowMs');
  if (st2.pendingWakeTimer) {
    clearTimeout(st2.pendingWakeTimer);
    st2.pendingWakeTimer = null;
  }

  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  assert.match(bridge, /scheduleWakeV2\(key,\s*item\.reason,\s*\{[\s\S]{0,160}immediate:\s*true/);
  assert.match(bridge, /stallCancelMs[\s\S]{0,80}3\s*\*\s*60\s*\*\s*1000/);
  assert.match(bridge, /const turnAborted = ended\.reason\?\.kind === 'aborted'(?:\s*\|\|\s*ended\.reason\?\.kind === 'cancelled')?;[\s\S]{0,200}turnAborted\)/);
  assert.match(bridge, /(?:pickNextPendingWakeCandidate|while\s*\(Array\.isArray\(stEnd\.pendingWakeReasons\)\s*&&\s*stEnd\.pendingWakeReasons\.length\))/);
  const consoleSrc = fs.readFileSync(path.join(ROOT, 'src', 'console-server.js'), 'utf8');
  assert.doesNotMatch(consoleSrc, /(^|[^\w.])modelCatalogInFlight\s*=/m, 'console-server.js 必须通过 deps.modelCatalogInFlight 读写');
});

test('P1-2：activeTopic 不因裸人名(participantHit)无限续期，仅 topicHit 续期并遵守 24h/72h 上限', () => {
  setupMockSocialV2();
  const key = 'group:200000001';
  const st = getSocialV2State(key);
  const oldMention = Date.now() - 23 * 60 * 60 * 1000;
  st.activeTopics = [
    {
      text: 'Google Pro（200 计算单元）做实时语音试验',
      createdAt: Date.now() - 30 * 60 * 60 * 1000,
      lastMentionAt: oldMention,
      participants: ['槿', 'Bot-Beta'],
      pendingQuestion: '',
    },
    {
      text: '超过24小时未提及的旧话题',
      createdAt: Date.now() - 30 * 60 * 60 * 1000,
      lastMentionAt: Date.now() - 25 * 60 * 60 * 1000,
      participants: ['槿'],
      pendingQuestion: '',
    },
    {
      text: '刚被提过但寿命已满72小时的旧话题',
      createdAt: Date.now() - 73 * 60 * 60 * 1000,
      lastMentionAt: Date.now() - 5 * 60 * 1000,
      participants: ['槿'],
      pendingQuestion: '',
    },
  ];

  // 1) 群聊中仅出现参与者名字 "槿 / Bot-Beta"，不得刷新 Google Pro 话题的 lastMentionAt
  appendSocialV2Message(key, 'Bot-Alpha', '@槿 @Bot-Beta 晚安收工啦', '@槿 @Bot-Beta 晚安收工啦', false, false, 'm-name', [], '111');
  assert.equal(st.activeTopics[0].lastMentionAt, oldMention, '仅提及参与者人名不得延长无关话题 TTL');

  // 2) formatMemoryV2 应过滤 24h 未提及与 72h 绝对超龄话题，仅保留活跃的 Google Pro 话题
  const renderedBefore = formatMemoryV2(st);
  assert.ok(renderedBefore.includes('Google Pro（200 计算单元）'), '活跃话题应正常渲染');
  assert.equal(renderedBefore.includes('超过24小时未提及的旧话题'), false, '超过 24h 未提必须淘汰');
  assert.equal(renderedBefore.includes('寿命已满72小时的旧话题'), false, '超过 72h 绝对上限必须淘汰');

  // 3) 真正聊到话题前 10 字关键词（忽略英文大小写）时，允许续期 lastMentionAt
  appendSocialV2Message(key, '槿', 'google pro 今晚测不测', 'google pro 今晚测不测', false, false, 'm-topic', [], '100000001');
  assert.ok(st.activeTopics[0].lastMentionAt > oldMention, '精确提及话题关键词应刷新 lastMentionAt');
});

test('inlineRecentIgnoreToolFlag allows normal-wake recent anchors while keeping default guarded', () => {
  const { deps } = setupMockSocialV2({
    v2ToolEnabled: (name) => name === 'getUnread',
    cfg: {
      ownerQQ: 100000001,
      socialV2: {
        enabled: true,
        wake: { batchWindowMs: 3500, maxWakePerMinute: 10, maxWakePerHour: 100 },
        context: { contextWindow: 20, recentLimit: 100, unreadLimit: 30, inlineWakeMessages: true, wakeRecentLimit: 3, wakeContinuousRecentLimit: 2 },
        sticker: { enabled: false },
        mood: { enabled: false },
        proactive: { enabled: false },
      },
    },
  });
  const key = 'group:200000001';
  const st = getSocialV2State(key);
  appendSocialV2Message(key, 'A', '历史1', '历史1', false, false, 'm1', [], '111');
  appendSocialV2Message(key, 'B', '历史2', '历史2', false, false, 'm2', [], '222');
  appendSocialV2Message(key, 'C', '历史3', '历史3', false, false, 'm3', [], '333');
  st.unread = [];
  appendSocialV2Message(key, 'D', '新消息', '新消息', false, false, 'm4', [], '444');

  // Default (inlineRecentIgnoreToolFlag unset/false): recent stays empty
  const guardedSnap = buildWakeSnapshotV2(key, { sessionId: 's1', reason: 'group:human' });
  assert.equal(guardedSnap.recent.length, 0);

  // Enabled: normal wake carries up to wakeRecentLimit anchors without enabling getRecent tool
  deps.cfg.socialV2.context.inlineRecentIgnoreToolFlag = true;
  const enabledSnap = buildWakeSnapshotV2(key, { sessionId: 's1', reason: 'group:human' });
  assert.equal(enabledSnap.recent.length, 3);
  assert.deepEqual(enabledSnap.recent.map((m) => m.text), ['历史1', '历史2', '历史3']);

  // Continuous wake caps at wakeContinuousRecentLimit=2
  st.wakeSnapshotContext = { sessionId: 's1', token: st.agentToken, at: Date.now() };
  const contSnap = buildWakeSnapshotV2(key, { sessionId: 's1', reason: 'group:human' });
  assert.equal(contSnap.recent.length, 2);
});

test('pendingThoughts expiresAtMs normalization repairs Year-2083 zombies and formatMemoryV2 caps topics/thoughts to 3', () => {
  setupMockSocialV2();
  const now = 1797950000000;
  // Relative TTL
  assert.equal(normalizePendingThoughtExpiresAtV2(2 * 3600_000, { now }), now + 2 * 3600_000);
  // Valid absolute epoch
  assert.equal(normalizePendingThoughtExpiresAtV2(now + 86400_000, { now }), now + 86400_000);
  // Double-epoch Year-2083 bug (Date.now() + epoch)
  assert.equal(normalizePendingThoughtExpiresAtV2(now * 2, { now }), now + 86400_000);
  // Relative > 30 days clamped
  assert.equal(normalizePendingThoughtExpiresAtV2(60 * 86400_000, { now }), now + 30 * 86400_000);

  const sanitized = sanitizePendingThoughtsV2([
    { text: '旧僵尸', createdAt: now - 48 * 3600_000, expiresAt: now * 2, motivation: 'old' },
    { text: '刚创建误算', createdAt: now - 1000, expiresAt: now * 2, motivation: 'fresh' },
    { text: '正常未过期', createdAt: now - 1000, expiresAt: now + 3600_000, motivation: 'ok' },
  ], now);
  assert.deepEqual(sanitized.map((t) => t.text), ['刚创建误算', '正常未过期']);
  assert.ok(sanitized[0].expiresAt <= now + 86400_000);

  const st = getSocialV2State('group:200000001');
  st.activeTopics = [];
  st.pendingThoughts = [];
  for (let i = 1; i <= 5; i++) {
    appendMemoryV2(st, 'activeTopic', `话题${i}-` + '长'.repeat(160), { pendingQuestion: '问'.repeat(100) });
    appendMemoryV2(st, 'pendingThought', `想法${i}-` + '想'.repeat(160), { motivation: '因'.repeat(60), expiresAtMs: Date.now() * 2 });
  }
  const rendered = formatMemoryV2(st);
  assert.equal(rendered.includes('话题1-'), false);
  assert.equal(rendered.includes('话题2-'), false);
  assert.equal(rendered.includes('话题3-'), true);
  assert.equal(rendered.includes('话题5-'), true);
  assert.equal(rendered.includes('想法1-'), false);
  assert.equal(rendered.includes('想法2-'), false);
  assert.equal(rendered.includes('想法3-'), true);
  assert.equal(rendered.includes('想法5-'), true);
  assert.equal(st.pendingThoughts.every((t) => t.expiresAt <= Date.now() + 25 * 3600_000), true);
});

test('buildWakePromptV2 includes full-year tail anchor and formatMemoryV2 prefixes cross-year dueAt', () => {
  setupMockSocialV2();
  const key = 'group:200000001';
  const st = getSocialV2State(key);
  const nowYear = new Date().getFullYear();
  const nextYearDue = new Date(`${nowYear + 1}-01-05T20:00:00+08:00`).getTime();
  st.pendingTasks = [{ text: '跨年考前提醒', status: 'pending', dueAt: nextYearDue, createdAt: Date.now() }];
  const formatted = formatMemoryV2(st);
  assert.ok(formatted.includes(`${nowYear + 1}/01/05`), `formatMemoryV2 应包含跨年年份前缀，实际: ${formatted}`);

  const prompt = buildWakePromptV2(key, 'question');
  assert.match(prompt, new RegExp(`【此刻状态】时间 ${nowYear}-\\d{2}-\\d{2} \\d{2}:\\d{2}`));
});
