// Batch 3 离线夜间小记（offline-diary.js）与主动冒泡日上限单测 + 控制台鉴权隔离验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readDayEventsFromRawLog,
  sanitizeDiaryMarkdown,
  createOfflineDiary
} from '../src/core/offline-diary.js';
import {
  canTriggerProactiveTodayV2,
  noteProactiveTriggerV2,
  resolveProactiveMaxPerDayV2
} from '../src/social-v2.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-offline-diary-'));
  const memoryDir = path.join(root, 'memory');
  const diaryDir = path.join(root, 'qq-diary');
  fs.mkdirSync(memoryDir, { recursive: true });
  return { root, memoryDir, diaryDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeEvent(seq, isoBeijing, text, extra = {}) {
  return JSON.stringify({
    seq,
    ts: Date.parse(isoBeijing),
    key: 'group:200000001',
    sender: 'Owner',
    userId: '100000001',
    isOwner: true,
    isSelf: false,
    text,
    ...extra
  });
}

test('readDayEventsFromRawLog: 合并 .1 与当前文件、按北京时间日期过滤并按 seq 去重', () => {
  const { memoryDir, cleanup } = makeTempDirs();
  try {
    const prevLines = [
      makeEvent(1, '2026-12-18T23:50:00+08:00', '前一天晚上'),
      makeEvent(2, '2026-12-19T00:05:00+08:00', '目标日凌晨第一条'),
      makeEvent(3, '2026-12-19T12:00:00+08:00', '重复边界条-旧文件')
    ];
    const currLines = [
      makeEvent(3, '2026-12-19T12:00:00+08:00', '重复边界条-新文件'),
      makeEvent(4, '2026-12-19T23:59:00+08:00', '目标日最后一条'),
      makeEvent(5, '2026-12-20T00:01:00+08:00', '次日凌晨')
    ];
    fs.writeFileSync(path.join(memoryDir, 'raw-events.jsonl.1'), prevLines.join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(memoryDir, 'raw-events.jsonl'), currLines.join('\n') + '\n{broken\n', 'utf8');

    const res = readDayEventsFromRawLog(memoryDir, '2026-12-19');
    assert.deepEqual(res.events.map((e) => e.seq), [2, 3, 4]);
    assert.equal(res.events[1].text, '重复边界条-旧文件');
    assert.ok(res.totalChars > 10);

    // P2-3: includePrivate=false 时剔除 private: 事件
    fs.appendFileSync(path.join(memoryDir, 'raw-events.jsonl'), makeEvent(6, '2026-12-19T22:00:00+08:00', '私聊内容', { key: 'private:100000001' }) + '\n', 'utf8');
    assert.deepEqual(readDayEventsFromRawLog(memoryDir, '2026-12-19', { includePrivate: true }).events.map((e) => e.seq), [2, 3, 4, 6]);
    assert.deepEqual(readDayEventsFromRawLog(memoryDir, '2026-12-19', { includePrivate: false }).events.map((e) => e.seq), [2, 3, 4]);
  } finally {
    cleanup();
  }
});

test('sanitizeDiaryMarkdown: 包裹 YAML frontmatter、转义模板花括号、拦截敏感词/已知令牌并支持截断', () => {
  const body = '今天晚上和Owner聊了不少关于记忆系统升级的话题，中途还被Bot-Beta狠狠吐槽了一顿。虽然嘴上不饶人，但大家一起把问题捋顺的感觉还挺踏实的，明天接着看看新换新效果。';
  const okRes = sanitizeDiaryMarkdown(`\`\`\`markdown\n---\ntitle: old\n---\n\n${body}{{evil}}\n\`\`\``, {
    targetDate: '2026-12-19',
    botName: 'Bot-Alpha',
    maxBodyChars: 420
  });
  assert.equal(okRes.ok, true);
  assert.ok(okRes.markdown.startsWith('---\ntitle: 2026-12-19 Bot-Alpha夜间小记\ntype: diary\ndate: 2026-12-19\n'));
  assert.ok(!okRes.markdown.includes('{{evil}}'));
  assert.ok(okRes.markdown.includes('{ {evil} }'));

  const tokRes = sanitizeDiaryMarkdown(`${body} SECRET_TOKEN_123456`, {
    targetDate: '2026-12-19',
    botName: 'Bot-Alpha',
    containsKnownToken: (s) => s.includes('SECRET_TOKEN_123456')
  });
  assert.equal(tokRes.ok, false);
  assert.equal(tokRes.reason, 'known_token');

  const sensRes = sanitizeDiaryMarkdown(`${body} sk-1234567890abcdefghijklmnop`, {
    targetDate: '2026-12-19',
    botName: 'Bot-Alpha'
  });
  assert.equal(sensRes.ok, false);
  assert.equal(sensRes.reason, 'sensitive_pattern');

  const longRes = sanitizeDiaryMarkdown('长段落记录。'.repeat(120), {
    targetDate: '2026-12-19',
    botName: 'Bot-Alpha',
    maxBodyChars: 150
  });
  assert.equal(longRes.ok, true);
  assert.equal(longRes.truncated, true);
  assert.ok(longRes.bodyChars <= 150);
});

test('createOfflineDiary: 事件不足跳过、dryRun 零写入、回环校验、落盘幂等与活跃回合让路', async () => {
  const { memoryDir, diaryDir, cleanup } = makeTempDirs();
  try {
    const nowMs = Date.parse('2026-12-20T04:15:00+08:00');
    let fetchCalls = 0;
    const usages = [];
    const mockFetch = async (url, init) => {
      fetchCalls += 1;
      const body = JSON.parse(init.body);
      assert.ok(body.messages[1].content.includes('2026-12-19'));
      return {
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '今天和Owner把换新余温交接聊透了，晚上还顺手理清了夜间小记的思路。Bot-Beta虽然嘴硬，不过关键时刻挺靠谱的，明天起来再看看云端实测表现怎么样。' } }],
          usage: { prompt_tokens: 320, completion_tokens: 90, total_tokens: 410 }
        })
      };
    };

    // 1) 非回环地址拒绝
    const badUrlDiary = createOfflineDiary({
      memoryDir,
      diaryDir,
      config: { enabled: true, utilityUrl: 'https://example.com/v1/chat/completions' },
      fetchImpl: mockFetch,
      now: () => nowMs
    });
    const badRes = await badUrlDiary.generateNow();
    assert.equal(badRes.ok, false);
    assert.equal(badRes.reason, 'non_loopback_url');
    assert.equal(fetchCalls, 0);

    // 2) 事件不足跳过
    const diary = createOfflineDiary({
      memoryDir,
      diaryDir,
      botId: 'whale',
      botName: 'Bot-Alpha（Bot-Alpha）',
      selfPronoun: '我',
      ownerCallName: 'Owner',
      peerQQ: '100000002',
      peerName: 'Bot-Beta',
      config: { enabled: true, minEvents: 6, minChars: 80 },
      fetchImpl: mockFetch,
      onUsage: (u) => usages.push(u),
      now: () => nowMs
    });
    fs.writeFileSync(path.join(memoryDir, 'raw-events.jsonl'), [
      makeEvent(1, '2026-12-19T10:00:00+08:00', '早安，今天天气不错')
    ].join('\n') + '\n', 'utf8');
    const fewRes = await diary.generateNow();
    assert.equal(fewRes.ok, true);
    assert.equal(fewRes.skipped, true);
    assert.equal(fewRes.reason, 'insufficient_events');
    assert.equal(fetchCalls, 0);

    // 写入 6 条足够长度的 2026-12-19 事件
    const lines = [];
    for (let i = 1; i <= 6; i++) {
      lines.push(makeEvent(i, `2026-12-19T1${i}:00:00+08:00`, `第${i}条足够长一点的群聊互动记录，聊到了记忆系统与换新余温。`));
    }
    fs.writeFileSync(path.join(memoryDir, 'raw-events.jsonl'), lines.join('\n') + '\n', 'utf8');

    // 3) dryRun 不写文件、不调 fetch
    const dryRes = await diary.generateNow({ dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.wouldWrite, true);
    assert.equal(dryRes.eventCount, 6);
    assert.equal(fetchCalls, 0);
    assert.equal(fs.existsSync(dryRes.file), false);

    // 4) 活跃回合让路
    const busyDiary = createOfflineDiary({
      memoryDir,
      diaryDir,
      config: { enabled: true },
      isAnyTurnActive: () => true,
      fetchImpl: mockFetch,
      now: () => nowMs
    });
    const busyRes = await busyDiary.generateNow();
    assert.equal(busyRes.ok, true);
    assert.equal(busyRes.skipped, true);
    assert.equal(busyRes.reason, 'turn_active');
    assert.equal(fetchCalls, 0);

    // 5) 正式生成并原子落盘，报告 utility_diary 用量
    const genRes = await diary.generateNow();
    assert.equal(genRes.ok, true);
    assert.equal(genRes.wrote, true);
    assert.equal(path.basename(genRes.file), '2026-12-19 Bot-Alpha夜间小记.md');
    assert.ok(fs.existsSync(genRes.file));
    assert.equal(fetchCalls, 1);
    assert.equal(usages.length, 1);
    assert.equal(usages[0].trigger, 'utility_diary');
    assert.deepEqual(usages[0].usage, {
      inputTokens: 320,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 90
    });

    // 6) 再次非强制调用保持幂等跳过
    const dupRes = await diary.generateNow();
    assert.equal(dupRes.ok, true);
    assert.equal(dupRes.skipped, true);
    assert.equal(dupRes.reason, 'already_exists');
    assert.equal(fetchCalls, 1);

    // 7) P2-5: dailyHour=0 与跨零点窗口 (dailyHour=23, windowHours=2) 均可正常命中 00:30
    const midnightMs = Date.parse('2026-12-20T00:30:00+08:00');
    const zeroHourDiary = createOfflineDiary({
      memoryDir,
      diaryDir,
      config: { enabled: true, dailyHour: 0, windowHours: 2 },
      fetchImpl: mockFetch,
      now: () => midnightMs
    });
    assert.equal((await zeroHourDiary.tickScheduled()).reason, 'already_checked_today', 'dailyHour=0 不应被误判为 4 点');

    const wrapDiary = createOfflineDiary({
      memoryDir,
      diaryDir,
      config: { enabled: true, dailyHour: 23, windowHours: 2 },
      fetchImpl: mockFetch,
      now: () => midnightMs
    });
    assert.equal((await wrapDiary.tickScheduled()).reason, 'already_checked_today', '跨零点窗口 23~01 应命中 00:30');
  } finally {
    cleanup();
  }
});

test('Console /api/memory/diary 鉴权隔离 & proactiveDaily 每日硬上限', async () => {
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;

    const adminRes = await fetch(`${base}/api/memory/diary`, {
      headers: { 'x-console-token': 'fixture-console-token' }
    });
    assert.equal(adminRes.status, 200);
    const snap = await adminRes.json();
    assert.equal(snap.ok, true);
    assert.equal(snap.enabled, false);

    const agentRes = await fetch(`${base}/api/memory/diary`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': 'some-agent-tok' }
    });
    assert.equal(agentRes.status, 403);

    // 验证 proactiveDaily 每日上限（默认 6 次，北京时间跨日清零，0 关闭上限）
    const st = h.getSocialV2State('group:456');
    const day1 = Date.parse('2026-12-20T12:00:00+08:00');
    const day2 = Date.parse('2026-12-21T09:00:00+08:00');
    for (let i = 0; i < 6; i++) {
      assert.equal(canTriggerProactiveTodayV2(st, { maxPerDay: 6, nowMs: day1 }).allowed, true);
      noteProactiveTriggerV2(st, day1);
    }
    const blocked = canTriggerProactiveTodayV2(st, { maxPerDay: 6, nowMs: day1 });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.count, 6);

    assert.equal(canTriggerProactiveTodayV2(st, { maxPerDay: 0, nowMs: day1 }).allowed, true);
    const nextDay = canTriggerProactiveTodayV2(st, { maxPerDay: 6, nowMs: day2 });
    assert.equal(nextDay.allowed, true);
    assert.equal(nextDay.count, 0);

    // P2-2: resolveProactiveMaxPerDayV2 严格校验非法配置回落默认值 6，仅显式 0 关闭
    assert.equal(resolveProactiveMaxPerDayV2(undefined), 6);
    assert.equal(resolveProactiveMaxPerDayV2(null), 6);
    assert.equal(resolveProactiveMaxPerDayV2(''), 6);
    assert.equal(resolveProactiveMaxPerDayV2('abc'), 6);
    assert.equal(resolveProactiveMaxPerDayV2(NaN), 6);
    assert.equal(resolveProactiveMaxPerDayV2(0), 0);
    assert.equal(resolveProactiveMaxPerDayV2('0'), 0);
    assert.equal(resolveProactiveMaxPerDayV2(10), 10);
  } finally {
    try { server.close(); } catch {}
    await h.close();
  }
});

test('offline-diary: blocks CGNAT, IPv4-mapped IPv6, and DNS-rebinding targets when allowRemote=true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'diary-ssrf-'));
  const memDir = path.join(tmp, 'memory');
  const diaryDir = path.join(tmp, 'diary');
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'raw-events.jsonl'), JSON.stringify({
    seq: 1, ts: Date.parse('2026-12-20T12:00:00+08:00'), key: 'group:100',
    kind: 'group', userId: '100000001', isOwner: true, isSelf: false, sender: 'Owner', text: '测试内容'.repeat(40),
  }) + '\n');
  try {
    for (const badUrl of [
      'https://100.64.0.1/v1/chat/completions',
      'https://[::ffff:127.0.0.1]/v1/chat/completions',
      'https://127.0.0.2/v1/chat/completions',
      'https://user:pass@api.example.com/v1/chat/completions',
    ]) {
      const d = createOfflineDiary({
        memoryDir: memDir,
        diaryDir,
        botId: 'bot1',
        config: { enabled: true, allowRemote: true, apiUrl: badUrl, models: ['deepseek-chat'] },
        fetchImpl: async () => { throw new Error('must not fetch'); },
      });
      const r = await d.generateNow({ force: true, targetDate: '2026-12-20' });
      assert.equal(r.ok, false, `should block ${badUrl}`);
      assert.equal(r.reason, 'non_loopback_url', `unexpected reason for ${badUrl}: ${r.reason}`);
    }
    let called = false;
    let resolveCalls = 0;
    const dDns = createOfflineDiary({
      memoryDir: memDir,
      diaryDir,
      botId: 'bot1',
      config: { enabled: true, allowRemote: true, apiUrl: 'https://rebind.example.com/v1/chat/completions', models: ['deepseek-chat'] },
      resolveHost: async () => { resolveCalls += 1; throw new Error('域名解析到内网/本机地址，已阻止'); },
      fetchImpl: async () => { called = true; throw new Error('must not fetch'); },
    });
    const rDns = await dDns.generateNow({ force: true, targetDate: '2026-12-20' });
    assert.equal(rDns.ok, false);
    assert.equal(resolveCalls, 1, 'DNS resolver must actually be invoked for remote domain');
    assert.equal(called, false);

    // Positive: valid public HTTPS domain passes literal guard, invokes DNS check, and succeeds
    let pubResolveCalls = 0;
    let pubFetchedUrl = '';
    const dPub = createOfflineDiary({
      memoryDir: memDir,
      diaryDir,
      botId: 'bot1',
      config: { enabled: true, allowRemote: true, apiUrl: 'https://api.deepseek.com/v1/chat/completions', models: ['deepseek-chat'] },
      resolveHost: async (host) => { pubResolveCalls += 1; assert.equal(host, 'api.deepseek.com'); return '1.1.1.1'; },
      fetchImpl: async (url) => {
        pubFetchedUrl = url;
        return new Response(JSON.stringify({
          choices: [{ message: { content: '今天记录一下完整的测试过程，所有核心模块都在预期节奏里稳稳运转。上午确认了双 Bot 协同和记忆隔离边界，下午复核了远程 HTTPS 域名校验与 DNS 防护逻辑，确认一切都按设计生效。整体状态挺轻松的，明天继续保持这种清爽可靠的节奏就好。' } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const rPub = await dPub.generateNow({ force: true, targetDate: '2026-12-20' });
    assert.equal(rPub.ok, true, `valid public HTTPS domain must pass allowRemote=true: ${JSON.stringify(rPub)}`);
    assert.equal(pubResolveCalls, 1);
    assert.equal(pubFetchedUrl, 'https://api.deepseek.com/v1/chat/completions');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
