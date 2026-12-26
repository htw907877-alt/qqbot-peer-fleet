/**
 * P1 拆分模块回归测试：
 * - src/core/text-tool-recovery.js：文本化调用检测、JSON/松散消息捞回、非发送工具参数解析
 * - src/core/fallback-channel.js：通道失败判据、降级链构建、探针指数退避与恢复归因
 * - src/core/http-guard.js：ensureAgentV2Access 统一鉴权与开关拦截
 * - src/routes/role-slang-routes.js：修复严格模式下 roleInjectMaxChars / slangEntries 写回异常
 * - src/routes/v2-memory-forward-routes.js：转发/活跃成员/记忆读写路由集成行为
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import {
  looksLikeTextifiedToolCall,
  recoverTextifiedMessages,
  previewRecoverableCount,
  parseTextifiedInvocation,
} from '../src/core/text-tool-recovery.js';
import {
  formatWaitMs,
  parseChainEntryV2,
  looksLikeChannelFailureV2,
  buildFallbackChain,
  createFallbackChannelController,
} from '../src/core/fallback-channel.js';
import { ensureAgentV2Access } from '../src/core/http-guard.js';
import { createRoleSlangRouter } from '../src/routes/role-slang-routes.js';
import { createV2MemoryForwardRouter, parseAndValidateDueAt } from '../src/routes/v2-memory-forward-routes.js';

function makeRecorder() {
  const sent = [];
  const sendJson = (obj, status = 200) => sent.push({ status, body: obj });
  return { sent, sendJson };
}

test('text-tool-recovery 正确识别并捞回标准与错配标签消息，同时解析非发送工具参数', () => {
  assert.equal(looksLikeTextifiedToolCall('<mcp__snowluma__qq_send_message><messages>["嗯"]</messages>'), true);
  assert.equal(looksLikeTextifiedToolCall('普通聊天消息'), false);

  const mixed = '<invoke name="qq_send_message"><parameter name="messages">["第一句","第二句"]</messages><parameter name="token">secret</parameter></invoke>';
  assert.deepEqual(recoverTextifiedMessages(mixed), ['第一句', '第二句']);
  assert.equal(previewRecoverableCount(mixed), 2);

  const loose = '<messages>嗯,好</parameter>';
  assert.deepEqual(recoverTextifiedMessages(loose), ['嗯', '好']);

  const inv = parseTextifiedInvocation('<original_call><invoke name="mcp__snowluma__qq_memory_append"><category>pendingTask</category><content>明天提醒</content></invoke></original_call>');
  assert.deepEqual(inv, {
    tool: 'qq_memory_append',
    params: { category: 'pendingTask', content: '明天提醒' },
  });
});

test('fallback-channel 正确判定通道故障并维护探针指数退避与恢复清零', () => {
  assert.equal(looksLikeChannelFailureV2('HTTP 429 Too Many Requests'), true);
  assert.equal(looksLikeChannelFailureV2('quota exhausted'), true);
  assert.equal(looksLikeChannelFailureV2('normal syntax error'), false);
  assert.equal(formatWaitMs(12_000), '12 秒');
  assert.equal(formatWaitMs(90_000), '1.5 分钟');
  assert.deepEqual(parseChainEntryV2('a/b/c'), { provider: 'a', model: 'b/c', raw: 'a/b/c' });
  assert.equal(parseChainEntryV2('invalid'), null);

  const cfg = {
    dsh: {
      provider: 'p1',
      model: 'm1',
      fallbackChain: ['p1/m1', 'p2/m2'],
      fallbackProbeMs: 60000,
      probeBackoffMs: [15000, 30000],
    },
  };
  assert.equal(buildFallbackChain(cfg.dsh).length, 2);

  let epoch = 0;
  const persisted = [];
  const logs = [];
  const ctrl = createFallbackChannelController({
    cfg,
    persistDshChannelV2(provider, model) {
      cfg.dsh.provider = provider;
      cfg.dsh.model = model;
      persisted.push(`${provider}/${model}`);
    },
    bumpModelSelectionEpoch() { epoch += 1; },
    log(msg) { logs.push(msg); },
  });

  // 连续非关键词错误达 2 次触发降级
  assert.equal(ctrl.noteChannelFailureV2('test', 'fetch failed', 2), false);
  assert.equal(ctrl.noteChannelFailureV2('test', 'fetch failed', 2), true);
  assert.equal(cfg.dsh.provider, 'p2');
  assert.equal(epoch, 1);
  assert.deepEqual(persisted, ['p2/m2']);

  // 探针失败后记退避，当前通道健康恢复后应清除当前通道退避并归零计数
  assert.equal(ctrl.noteProbeFailureV2('p1/m1'), 15000);
  assert.ok(ctrl.probeBackoffRemainingMs('p1/m1') > 0);
  ctrl.onChannelSwitched('p1', 'm1');
  assert.equal(ctrl.probeBackoffRemainingMs('p1/m1'), 0);
  ctrl.noteTurnHealthy();
});

test('ensureAgentV2Access 集中拦截无效 token、非白名单会话与禁用工具', () => {
  const base = {
    key: 'group:100',
    toolFlag: 'memory',
    toolLabel: 'qq_memory_append',
    agentTokenOk: (_k, t) => t === 'good-tok',
    v2SessionAllowed: (k) => k === 'group:100',
    v2ToolEnabled: (f) => f === 'memory',
  };

  {
    const { sent, sendJson } = makeRecorder();
    assert.equal(ensureAgentV2Access({ ...base, req: { headers: {} }, sendJson }), true);
    assert.equal(sent.length, 0);
  }
  {
    const { sent, sendJson } = makeRecorder();
    assert.equal(ensureAgentV2Access({ ...base, req: { headers: { 'x-agent-token': 'bad' } }, sendJson }), false);
    assert.equal(sent[0].status, 403);
    assert.match(sent[0].body.error, /agent token 无效/);
  }
  {
    const { sent, sendJson } = makeRecorder();
    assert.equal(ensureAgentV2Access({ ...base, key: 'group:999', req: { headers: { 'x-agent-token': 'good-tok' } }, sendJson }), false);
    assert.match(sent[0].body.error, /模式允许/);
  }
  {
    const { sent, sendJson } = makeRecorder();
    assert.equal(ensureAgentV2Access({ ...base, toolFlag: 'sendVoice', toolLabel: 'qq_send_voice', req: { headers: { 'x-agent-token': 'good-tok' } }, sendJson }), false);
    assert.match(sent[0].body.error, /qq_send_voice/);
  }
  {
    const { sent, sendJson } = makeRecorder();
    assert.equal(ensureAgentV2Access({ ...base, req: { headers: { 'x-agent-token': 'good-tok' } }, sendJson }), true);
    assert.equal(sent.length, 0);
  }
});

test('role-slang-routes 在严格 ESM 下正确写回 roleInjectMaxChars 与 slangEntries 且支持黑话/人格清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-p1-route-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(cfgPath, '{}');
    let roleInjectMaxChars = 2000;
    let slangEntries = [
      { id: '1', content: 'A', status: 'candidate' },
      { id: '2', content: 'B', status: 'confirmed' },
    ];
    const cfg = { role: {}, slang: {} };
    const handle = createRoleSlangRouter({
      CONFIG_FILE: cfgPath,
      PRESET_BACKUP_DIR: tmpDir,
      PRESET_NAMES: { v1: 'qq-chat', v2: 'qq-chat-v2' },
      ROLE_CONTENT_MAX_BYTES: 10000,
      ROLE_NAME_MAX: 32,
      ROOT: tmpDir,
      agentTokenOk: () => false,
      allowSlangSubmit: () => true,
      appendActivity: () => {},
      applyRoleInjectLimit: (v) => Number(v) || 2000,
      atomicWriteJson: (p, obj) => fs.writeFileSync(p, JSON.stringify(obj)),
      atomicWriteText: () => {},
      backupPresetFile: () => '',
      cfg,
      confirmedSlangListV2: () => slangEntries.filter((e) => e.status === 'confirmed'),
      getRoleInjectMaxChars: () => roleInjectMaxChars,
      setRoleInjectMaxChars: (v) => { roleInjectMaxChars = v; },
      getSlangEntries: () => slangEntries,
      setSlangEntries: (v) => { slangEntries = v; },
      installedPresetYaml: () => '',
      invalidateSlangLearnerSession: () => {},
      listPresetBackups: () => [],
      log: () => {},
      presetSourceYaml: () => '',
      presetStatus: () => ({}),
      publicSlangEntry: (e) => e,
      queueSlangTask: () => {},
      readConfigObject: (p) => JSON.parse(fs.readFileSync(p, 'utf8')),
      readPresetPromptText: () => ({ text: '', prefix: '' }),
      readRoleContent: () => '',
      readRoleState: () => ({ role: null }),
      redactKnownTokensOnly: (s) => s,
      resolvePresetName: (p) => p,
      roleFilePath: (n) => path.join(tmpDir, n),
      roleSummaries: () => [],
      roleWarnings: () => [],
      runSlangExtraction: () => {},
      runSlangResearch: () => {},
      saveSlangStore: () => {},
      slangExtractionCooldowns: new Map(),
      slangResearchingIds: new Set(),
      slangSubmitTimes: new Map(),
      slangWindows: new Map(),
      v2SessionAllowed: () => true,
      v2ToolEnabled: () => true,
      validateRoleContent: (s) => s,
      validateRoleName: (s) => s,
      writeRoleContent: () => {},
      writeRoleState: () => {},
    });

    {
      const { sent, sendJson } = makeRecorder();
      const handled = await handle({
        req: { method: 'POST', headers: {} },
        url: new URL('http://127.0.0.1/api/roles/limit'),
        sendJson,
        readBody: async () => ({ maxInjectChars: 3500 }),
      });
      assert.equal(handled, true);
      assert.equal(roleInjectMaxChars, 3500);
      assert.equal(sent[0].body.maxInjectChars, 3500);
    }

    {
      const { sent, sendJson } = makeRecorder();
      const handled = await handle({
        req: { method: 'POST', headers: {} },
        url: new URL('http://127.0.0.1/api/slang/clear'),
        sendJson,
        readBody: async () => ({ status: 'candidate' }),
      });
      assert.equal(handled, true);
      assert.equal(sent[0].body.removedCount, 1);
      assert.deepEqual(slangEntries.map((e) => e.id), ['2']);
    }

    {
      const { sent, sendJson } = makeRecorder();
      const handled = await handle({
        req: { method: 'GET', headers: {} },
        url: new URL('http://127.0.0.1/api/status'),
        sendJson,
        readBody: async () => ({}),
      });
      assert.equal(handled, false);
      assert.equal(sent.length, 0);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v2-memory-forward-routes 支持短期记忆追加与原型键防护', async () => {
  const st = { activeTopics: [], pendingThoughts: [], memberImpressions: {}, pendingTasks: [], recentMessages: [], unread: [] };
  let saved = 0;
  const handle = createV2MemoryForwardRouter({
    agentTokenOk: (_k, t) => t === 'tok',
    appendMemoryV2: (state, cat, content) => {
      if (cat === 'activeTopic') state.activeTopics.push({ text: content });
    },
    bot: { raw: async () => ({}) },
    cfg: {},
    fetchMediaData: async () => [],
    formatMemoryV2: (state) => state,
    getCurrentMode: () => 'reserved2',
    getSocialV2State: () => st,
    log: () => {},
    modeAllowed: () => true,
    prunePendingTaskHistory: () => {},
    redactKnownTokensOnly: (s) => s,
    saveSocialV2State: () => { saved += 1; },
    seenForwardIds: new Map(),
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
  });

  {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-append'),
      sendJson,
      readBody: async () => ({ key: 'group:100', category: 'activeTopic', content: '周末去玩' }),
    });
    assert.equal(sent[0].status, 200);
    assert.equal(st.activeTopics[0].text, '周末去玩');
  }
  {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-remove'),
      sendJson,
      readBody: async () => ({ key: 'group:100', category: 'memberImpression', target: '__proto__' }),
    });
    assert.equal(sent[0].status, 400);
    assert.equal(saved, 0);
  }
});

test('v2-memory-forward-routes 拒绝过期或非法 dueAt，但允许销账已有过期任务', async () => {
  const now = Date.now();
  const pastIso = '2025-12-25T10:00:00+08:00';
  const futureIso = new Date(now + 2 * 3600_000).toISOString();

  // parseAndValidateDueAt direct checks
  assert.equal(parseAndValidateDueAt(undefined, { nowMs: now }).ok, true);
  assert.equal(parseAndValidateDueAt('', { nowMs: now }).hasValue, false);
  assert.equal(parseAndValidateDueAt(now - 1000, { nowMs: now }).ok, true);
  assert.equal(parseAndValidateDueAt(futureIso, { nowMs: now }).ok, true);
  const badPast = parseAndValidateDueAt(pastIso, { nowMs: now });
  assert.equal(badPast.ok, false);
  assert.match(badPast.error, /超过 5 分钟/);
  assert.equal(parseAndValidateDueAt('not-a-date', { nowMs: now }).ok, false);
  assert.equal(parseAndValidateDueAt(pastIso, { nowMs: now, allowPast: true }).ok, true);

  const overdueDue = now - 3600_000;
  const st = {
    activeTopics: [],
    pendingThoughts: [],
    memberImpressions: {},
    pendingTasks: [{ text: '已有过期提醒', dueAt: overdueDue, status: 'pending' }],
    activeThreads: [],
    recentMessages: [],
    unread: [],
  };
  let saved = 0;
  const handle = createV2MemoryForwardRouter({
    agentTokenOk: (_k, t) => t === 'tok',
    appendMemoryV2: (state, cat, content, extra) => {
      if (cat === 'pendingTask') state.pendingTasks.push({ text: content, dueAt: Date.parse(String(extra.dueAt || '')) || extra.dueAt, status: 'pending' });
      if (cat === 'activeThread') state.activeThreads.push({ text: content, dueAt: Date.parse(String(extra.dueAt || '')) || extra.dueAt, status: extra.status || 'open' });
    },
    bot: { raw: async () => ({}) },
    cfg: {},
    fetchMediaData: async () => [],
    formatMemoryV2: (state) => state,
    getCurrentMode: () => 'reserved2',
    getSocialV2State: () => st,
    log: () => {},
    modeAllowed: () => true,
    prunePendingTaskHistory: () => {},
    redactKnownTokensOnly: (s) => s,
    saveSocialV2State: () => { saved += 1; },
    seenForwardIds: new Map(),
    v2SessionAllowed: () => true,
    v2ToolEnabled: () => true,
  });

  // 1) memory-append rejects past pendingTask & activeThread
  for (const category of ['pendingTask', 'activeThread']) {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-append'),
      sendJson,
      readBody: async () => ({ key: 'group:100', category, content: '去年闹钟', extra: { dueAt: pastIso } }),
    });
    assert.equal(sent[0].status, 400);
    assert.equal(sent[0].body.ok, false);
  }
  assert.equal(st.pendingTasks.length, 1);
  assert.equal(st.activeThreads.length, 0);

  // 2) memory-append rejects unparseable dueAt
  {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-append'),
      sendJson,
      readBody: async () => ({ key: 'group:100', category: 'pendingTask', content: '坏日期', extra: { dueAt: '明年一月五号' } }),
    });
    assert.equal(sent[0].status, 400);
    assert.equal(st.pendingTasks.length, 1);
  }

  // 3) memory-append accepts future dueAt and slight lag (now - 1000)
  {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-append'),
      sendJson,
      readBody: async () => ({ key: 'group:100', category: 'pendingTask', content: '未来提醒', extra: { dueAt: futureIso } }),
    });
    assert.equal(sent[0].status, 200);
    assert.equal(st.pendingTasks.length, 2);
  }
  {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-append'),
      sendJson,
      readBody: async () => ({ key: 'group:100', category: 'activeThread', content: '刚到点线索', extra: { dueAt: now - 1000 } }),
    });
    assert.equal(sent[0].status, 200);
    assert.equal(st.activeThreads.length, 1);
  }

  // 4) memory-update rejects moving active pendingTask to past dueAt without mutating state
  {
    const origSaved = saved;
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-update'),
      sendJson,
      readBody: async () => ({
        key: 'group:100',
        category: 'pendingTask',
        oldContent: '未来提醒',
        newContent: '不应被改写',
        newExtra: { dueAt: pastIso },
      }),
    });
    assert.equal(sent[0].status, 400);
    assert.equal(saved, origSaved);
    assert.equal(st.pendingTasks[1].text, '未来提醒');
  }

  // 5) memory-update allows closing an already-overdue pendingTask without changing dueAt
  {
    const { sent, sendJson } = makeRecorder();
    await handle({
      req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
      url: new URL('http://127.0.0.1/api/socialV2/memory-update'),
      sendJson,
      readBody: async () => ({
        key: 'group:100',
        category: 'pendingTask',
        oldContent: '已有过期提醒',
        newExtra: { status: 'done', note: '已补发' },
      }),
    });
    assert.equal(sent[0].status, 200);
    assert.equal(st.pendingTasks[0].status, 'done');
    assert.equal(st.pendingTasks[0].dueAt, overdueDue);
  }
});

test('time-cognition: 模型视图与时间锚点直接携带今天与明天星期几，qq-time-guard 兼容无 undefined', async () => {
  const {
    compactModelMessage,
    compactPromptData,
    formatMessageTimeText,
    formatLocalClockAnchor,
  } = await import('../src/qq-model-view.js');

  process.env.QQ_TIME_GUARD_NO_FILELOG = '1';
  process.env.QQ_TIME_GUARD_NO_SAMPLE = '1';
  const {
    buildClockText,
    extractStamps,
    markStaleTimestamps,
    degradeStaleClocks,
  } = await import('../plugins/qq-time-guard/index.mjs');

  const thuNight = new Date('2026-12-03T21:03:00+08:00');
  const anchor = formatLocalClockAnchor(thuNight, { withSeconds: true });
  assert.ok(anchor.includes('2026/12/3'), '含年月日');
  assert.ok(anchor.includes('今天：2026年12月3日 星期四'), '写明今天完整年月日与星期四');
  assert.ok(anchor.includes('明天：2026年12月4日 星期五'), '写明明天完整年月日与星期五');

  const newYearsEve = new Date('2026-12-31T23:55:00+08:00');
  const nyAnchor = formatLocalClockAnchor(newYearsEve, { withSeconds: false });
  assert.ok(nyAnchor.includes('明天：2027年1月1日 星期五'), '跨年日期明天推算准确并带年份');

  assert.equal(formatMessageTimeText(0), '');
  assert.equal(formatMessageTimeText(100006), '');
  assert.equal(formatMessageTimeText(thuNight.getTime(), thuNight.getTime()), '12/03 周四 21:03');
  assert.equal(
    formatMessageTimeText(new Date('2027-01-05T20:00:00+08:00').getTime(), thuNight.getTime()),
    '2027/01/05 周二 20:00',
    '跨年未来时间应自动带 YYYY/'
  );
  assert.equal(
    formatMessageTimeText(new Date('2025-12-25T08:49:00+08:00').getTime(), thuNight.getTime()),
    '2025/12/25 周四 08:49',
    '跨年历史时间应自动带 YYYY/'
  );
  const msgView = compactModelMessage({ seq: 2804, sender: '私聊', text: '明天周五嘞', time: thuNight.getTime() });
  assert.equal(msgView.timeText, '12/03 周四 21:03');
  assert.equal(msgView.time, thuNight.getTime());

  const zeroView = compactModelMessage({ seq: 1, text: 'hi', time: 0 });
  assert.equal('timeText' in zeroView, false);

  const promptSummary = compactPromptData({ ok: true, key: 'private:1', time: thuNight.toISOString(), localTime: anchor, role: { name: 'Bot-Alpha' } }, { model: true });
  assert.equal(promptSummary.localTime, anchor);

  const clock = buildClockText(thuNight);
  assert.ok(clock.includes('12/3 星期四'), '实时时钟包含今天星期');
  assert.ok(clock.includes('12/4 星期五'), '实时时钟包含明天星期');
  const stamps = extractStamps(clock);
  assert.equal(stamps.length, 1);
  assert.equal(stamps[0].label.includes('undefined'), false, 'extractStamps 不再产出 :undefined');

  const staleClock = buildClockText(new Date('2026-12-03T18:00:00+08:00'));
  const degraded = degradeStaleClocks(staleClock, Math.floor(thuNight.getTime() / 1000));
  assert.equal(degraded.changed, 1);
  assert.ok(degraded.text.includes('【历史快照·非当前】'));

  const nowSec = Math.floor(thuNight.getTime() / 1000);
  const staleHead = `【当前时间】${formatLocalClockAnchor(new Date('2026-12-03T18:00:00+08:00'))}\n对话正文`;
  const marked = markStaleTimestamps(staleHead, nowSec, nowSec);
  assert.equal(marked.changed, 1);
  assert.ok(marked.text.startsWith('【历史快照·非当前】【当前时间】'));
});

test('Batch 2 P2-1: http-guard readJsonBody 校验 413/400/非对象 与 memoryManage 路由鉴权对齐', async () => {
  const { readJsonBody } = await import('../src/core/http-guard.js');
  const { Readable } = await import('node:stream');

  // 1) Content-Length 预检超限 -> 413
  await assert.rejects(
    () => readJsonBody(Object.assign(Readable.from(['{}']), { headers: { 'content-length': '999999' } }), 1024),
    (err) => err?.status === 413
  );
  // 2) 非法 JSON -> 400
  await assert.rejects(
    () => readJsonBody(Readable.from(['{bad json']), 1024),
    (err) => err?.status === 400
  );
  // 3) JSON 数组（非对象）-> 400
  await assert.rejects(
    () => readJsonBody(Readable.from(['[1,2,3]']), 1024),
    (err) => err?.status === 400
  );
  // 4) memory-remove / memory-clear 使用 memoryManage 开关
  const handle = createV2MemoryForwardRouter({
    cfg: {},
    log: () => {},
    appendActivity: () => {},
    getSocialV2State: () => ({ activeTopics: [], pendingThoughts: [], pendingTasks: [], activeThreads: [], memberImpressions: {} }),
    saveSocialV2State: () => {},
    formatMemoryV2: () => '',
    agentTokenOk: () => true,
    v2SessionAllowed: () => true,
    v2ToolEnabled: (flag) => flag !== 'memoryManage',
  });
  const sent = [];
  await handle({
    req: { method: 'POST', headers: { 'x-agent-token': 'tok' } },
    url: new URL('http://127.0.0.1/api/socialV2/memory-remove'),
    sendJson: (data, status = 200) => sent.push({ status, data }),
    readBody: async () => ({ key: 'group:100', category: 'activeTopic', content: 'x' })
  });
  assert.equal(sent[0].status, 403);
});
