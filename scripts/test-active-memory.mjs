// Phase 1B 后台主动记忆提纯引擎 + 6 道防污染硬闸门 + 管理员鉴权隔离全覆盖测试。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractJsonPatch,
  applyConsolidationPatch,
  createActiveMemory
} from '../src/active-memory.js';
import { createMemoryRawLogger } from '../src/memory-raw-log.js';
import { createTokenLedger } from '../src/token-ledger.js';
import { DEFAULT_PRICE_TABLE } from '../src/model-prices.js';
import { parseFactsMarkdown, formatFactsMarkdown } from '../plugins/dsh-memosync/lib/memory-v2.mjs';
import { formatMemoryV2 } from '../src/social-v2.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

function makeJsonResponse(content, { status = 200, usage = { prompt_tokens: 1200, completion_tokens: 180 } } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }], usage }),
    text: async () => (typeof content === 'string' ? content : JSON.stringify(content))
  };
}

// ── 1. JSON 补丁提取与 Gate 2 严格结构校验 ────────────────────────────────────
test('Gate 2: extractJsonPatch 支持 fenced JSON 并严格拒绝非法结构', () => {
  const okRes = extractJsonPatch('```json\n{"upsert_facts":[],"continuity_card":"测试卡"}\n```');
  assert.equal(okRes.ok, true);
  assert.equal(okRes.patch.continuity_card, '测试卡');

  assert.equal(extractJsonPatch('完全不是JSON').ok, false);
  assert.equal(extractJsonPatch('[1,2,3]').ok, false);

  const g1 = applyConsolidationPatch({ patch: { upsert_facts: 'not-array' } });
  assert.equal(g1.ok, false);
  assert.equal(g1.code, 'invalid_patch_types');

  const g2 = applyConsolidationPatch({ patch: { continuity_card: 12345 } });
  assert.equal(g2.ok, false);
  assert.equal(g2.code, 'invalid_card_type');
});

// ── 2. Gate 3（群聊 isOwner 硬隔离）与 Gate 4（explicit > inferred & f001）────
test('Gate 3 & 4: 非主人群聊窗拒绝写删 owner/explicit；主人窗支持按 f001 更新与删除', () => {
  const baseFacts = [
    { id: 'f001', tag: '偏好', text: '喝美式咖啡从不加糖', src: 'owner', date: '2026-12-08', conf: 'explicit' },
    { id: 'f002', tag: '雷区', text: '不要空洞彩虹屁', src: 'owner', date: '2026-12-08', conf: 'explicit' },
    { id: 'f003', tag: '群梗', text: '群友老王爱发表情图', src: 'group:888', date: '2026-12-09', conf: 'inferred' }
  ];

  // (a) 群聊仅非主人发言：企图写 src:owner、企图改 f001、企图删 f002 —— 必须全部拦下，仅放行 group:<qq>+inferred
  const groupOnly = applyConsolidationPatch({
    currentFacts: baseFacts,
    currentCard: '旧近况卡',
    deltaMeta: { hasOwnerEvent: false },
    patch: {
      upsert_facts: [
        { tag: '偏好', text: '主人其实爱吃香菜', conf: 'explicit', src: 'owner' },
        { id: 'f001', tag: '偏好', text: '美式咖啡加三份糖', conf: 'inferred', src: 'group:999999' },
        { tag: '群梗', text: '群友小张新买了机械键盘', conf: 'inferred', src: 'group:999999' },
        { tag: '群梗', text: '企图在非主人窗口写 explicit', conf: 'explicit', src: 'group:999999' }
      ],
      remove_facts: ['f002'],
      continuity_card: '新卡内容'
    }
  });
  assert.equal(groupOnly.ok, true);
  assert.equal(groupOnly.nextFacts.find((f) => f.id === 'f001').text, '喝美式咖啡从不加糖', 'f001 不可被群友覆盖');
  assert.ok(groupOnly.nextFacts.some((f) => f.id === 'f002'), 'f002 explicit/owner 不可在非主人窗被删');
  assert.ok(!groupOnly.nextFacts.some((f) => f.text.includes('香菜')), '非主人窗禁止写 src:owner');
  assert.ok(!groupOnly.nextFacts.some((f) => f.text.includes('写 explicit')), '非主人窗禁止写 explicit');
  assert.ok(groupOnly.nextFacts.some((f) => f.id === 'f004' && f.src === 'group:999999' && f.conf === 'inferred'), '合法 group:<qq>+inferred 应保留并配短ID');
  assert.ok(groupOnly.audit.rejected.length >= 4);

  // (b) 主人窗口下：inferred 仍不可覆盖 explicit；但主人 explicit 可按 id:f001 更新、按 id:f002 删除
  const ownerWindow = applyConsolidationPatch({
    currentFacts: baseFacts,
    currentCard: '旧卡',
    deltaMeta: { hasOwnerEvent: true },
    patch: {
      upsert_facts: [
        { id: 'f001', tag: '偏好', text: '只是猜测改了咖啡偏好', conf: 'inferred', src: 'owner' },
        { id: 'f003', tag: '群梗', text: '群友老王其实还爱发狗勾图', conf: 'explicit', src: 'owner' }
      ],
      remove_facts: ['f002']
    }
  });
  assert.equal(ownerWindow.nextFacts.find((f) => f.id === 'f001').text, '喝美式咖啡从不加糖', 'inferred 永不可覆盖 explicit');
  assert.equal(ownerWindow.nextFacts.find((f) => f.id === 'f003').text, '群友老王其实还爱发狗勾图', 'explicit 可更新 inferred 条目');
  assert.ok(!ownerWindow.nextFacts.some((f) => f.id === 'f002'), '主人窗口下 explicit 可按短 ID 删除');
});

// ── 3. Gate 5（>10 幻觉熔断 & 上限封顶）与 Gate 6（DLP + {{ 转义）───────────
test('Gate 5 & 6: 超过10条幻觉熔断、120条封顶、600字截断、DLP 拦截与 {{ 转义', () => {
  const eleven = Array.from({ length: 11 }, (_, i) => ({ tag: '偏好', text: `批量条目的幻觉测试 ${i}`, conf: 'inferred', src: 'owner' }));
  const breaker = applyConsolidationPatch({ deltaMeta: { hasOwnerEvent: true }, patch: { upsert_facts: eleven } });
  assert.equal(breaker.ok, false);
  assert.equal(breaker.code, 'hallucination_breaker');

  // 120 条封顶保护 owner+explicit
  const full120 = Array.from({ length: 120 }, (_, i) => ({
    id: `f${String(i + 1).padStart(3, '0')}`,
    tag: '测试',
    text: `既有条目的测试文本 ${i}`,
    src: i === 0 ? 'owner' : 'group:123456',
    conf: i === 0 ? 'explicit' : 'inferred',
    date: '2026-12-01'
  }));
  const dlpAndCap = applyConsolidationPatch({
    currentFacts: full120,
    currentCard: '保留旧卡',
    deltaMeta: { hasOwnerEvent: true },
    containsKnownToken: (s) => s.includes('LIVE_CONSOLE_TOKEN_XYZ'),
    patch: {
      upsert_facts: [
        { tag: '偏好', text: '带模板 {{danger}} 的偏好', conf: 'explicit', src: 'owner' },
        { tag: '泄露', text: '不要写 sk-abcdef1234567890abcdef', conf: 'explicit', src: 'owner' },
        { tag: '泄露', text: '含 live token LIVE_CONSOLE_TOKEN_XYZ', conf: 'explicit', src: 'owner' }
      ],
      continuity_card: '主线：' + '测试'.repeat(400) + ' {{x}}'
    }
  });
  assert.equal(dlpAndCap.ok, true);
  assert.equal(dlpAndCap.nextFacts.length, 120, '总数严格封顶 120 条');
  assert.ok(dlpAndCap.nextFacts.some((f) => f.id === 'f001'), 'owner+explicit 条目不被淘汰');
  const escaped = dlpAndCap.nextFacts.find((f) => f.text.includes('danger'));
  assert.ok(escaped && !escaped.text.includes('{{'), 'facts 中 {{ 必须被转义');
  assert.ok(!dlpAndCap.nextFacts.some((f) => f.text.includes('sk-') || f.text.includes('LIVE_CONSOLE')), 'DLP 必须拦下秘钥与已知令牌');
  assert.ok(dlpAndCap.nextCard.length <= 600, `card 硬截断 <=600 字（实得 ${dlpAndCap.nextCard.length}）`);
  assert.equal(dlpAndCap.audit.cardTruncated, true);
});

// ── 4. 完整运行时管道：增量读取 + 跨轮转 + Gate 1 备份/阻断 + 降级链 + 账本 + 回滚 ──
test('ActiveMemory 端到端: 增量水位线、Gate1备份、Utility降级链、utility_memory记账、活跃顺延与回滚', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-e2e-'));
  const ledgerFile = path.join(dir, 'token-usage.jsonl');
  const memDir = path.join(dir, 'memory');
  try {
    const ledger = createTokenLedger({ file: ledgerFile, priceTable: DEFAULT_PRICE_TABLE, botId: 'gemini' });
    const rawLogger = createMemoryRawLogger({ memoryDir: memDir, maxBytes: 420 });
    for (let i = 1; i <= 6; i += 1) {
      rawLogger.append({
        key: 'private:100000001',
        userId: '100000001',
        isOwner: true,
        isSelf: false,
        sender: '主人',
        text: `第${i}条带轮转测试的真实对话内容：喜欢在下午写代码顺便喝不加糖美式咖啡 ${'x'.repeat(40)}`
      });
    }
    assert.ok(fs.existsSync(path.join(memDir, 'raw-events.jsonl.1')), '构造跨 5MB 轮转前置条件');

    let turnActive = true;
    const calls = [];
    const am = createActiveMemory({
      memoryDir: memDir,
      botId: 'gemini',
      botName: 'Bot-Beta',
      ownerQQ: '100000001',
      config: { enabled: true, archiveKeep: 3, models: ['primary-model', 'fallback-model'] },
      isAnyTurnActive: () => turnActive,
      onUsage: (u) => ledger.ingestExternalUsage(u),
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        calls.push({ url, model: body.model });
        // 模拟主渠道 502，自动降级到第二个模型
        if (body.model === 'primary-model') {
          return makeJsonResponse('bad gateway', { status: 502 });
        }
        return makeJsonResponse({
          upsert_facts: [{ tag: '偏好', text: '下午写代码配不加糖美式咖啡', conf: 'explicit', src: 'owner' }],
          remove_facts: [],
          add_ephemeral: [{ text: '正在跑 Phase 1B 端到端验收', kind: 'project', ttl_hours: 48 }],
          expire_ephemeral_ids: [],
          continuity_card: '## 主线\n正在测试主动记忆自动提纯管道。\n## 最近三天\n跑通 Utility LLM 降级链与账本记账。'
        }, { usage: { prompt_tokens: 1500, completion_tokens: 220, prompt_tokens_details: { cached_tokens: 300 } } });
      }
    });

    // (a) 活跃回合顺延写盘，但 dryRun 应可执行
    const snapBusy = am.getSnapshot();
    assert.deepEqual(snapBusy.autoTrigger, { shouldRun: false, reason: 'turn_active' });
    const deferred = await am.consolidateNow({ force: true, reason: 'manual' });
    assert.equal(deferred.deferred, true);
    assert.equal(deferred.reason, 'turn_active');

    const dry = await am.consolidateNow({ force: true, dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.model, 'fallback-model', '应自动从 502 的主模型降级到下一个可用模型');
    assert.equal(fs.existsSync(path.join(memDir, 'facts.md')), false, 'dryRun 绝不写盘');

    // (b) 正常落盘 + 账本记账 + archive/ 备份 + 水位线推进
    turnActive = false;
    const run1 = await am.consolidateNow({ force: true, reason: 'manual' });
    assert.equal(run1.ok, true);
    assert.ok(run1.archiveId);
    assert.equal(run1.nextSeq, 6, '跨轮转文件完整读完 seq 1..6');
    assert.ok(fs.existsSync(path.join(memDir, 'facts.md')));
    assert.ok(fs.existsSync(path.join(memDir, 'continuity-card.md')));
    assert.ok(fs.existsSync(path.join(memDir, 'ephemeral.json')));

    const rec = ledger.recent(10).find((r) => r.trigger === 'utility_memory');
    assert.ok(rec && rec.tokens === 1720, `utility_memory 消耗应记入 token-ledger（实得 ${rec?.tokens}）`);

    // 再写 1 条增量，执行第 2 次提纯后测试回滚
    rawLogger.append({
      key: 'private:100000001',
      userId: '100000001',
      isOwner: true,
      sender: '主人',
      text: '今天新添了一条新习惯：晚上九点去散步'
    });
    const run2 = await am.consolidateNow({ force: true, reason: 'delta' });
    assert.equal(run2.ok, true);
    assert.ok(run2.state.lastSeq === 7);

    // 非法快照 ID 拦截 + 合法快照一键回滚
    assert.equal(am.rollbackToArchive('../evil').ok, false);
    const rb = am.rollbackToArchive(run2.archiveId);
    assert.equal(rb.ok, true);
    const rolledFacts = parseFactsMarkdown(fs.readFileSync(path.join(memDir, 'facts.md'), 'utf8'));
    assert.equal(rolledFacts.length, 1);

    // Gate 1 裁剪与阻塞测试：archiveKeep=3 且最多保留 3 份；当 archive 被文件阻塞时绝不写盘
    for (let k = 0; k < 3; k += 1) {
      rawLogger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: `备份裁剪测试 ${k}` });
      await am.consolidateNow({ force: true, reason: 'manual' });
    }
    const archDirs = fs.readdirSync(path.join(memDir, 'archive'));
    assert.ok(archDirs.length <= 3, `archiveKeep=3 应裁剪旧快照（实得 ${archDirs.length}）`);

    const blockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-blk-'));
    try {
      const blkLogger = createMemoryRawLogger({ memoryDir: blockDir });
      blkLogger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: '阻塞测试消息' });
      fs.writeFileSync(path.join(blockDir, 'archive'), 'not-a-directory');
      const blkAm = createActiveMemory({
        memoryDir: blockDir,
        config: { enabled: true },
        fetchImpl: async () => makeJsonResponse({ upsert_facts: [{ tag: '偏好', text: '不应该落盘', conf: 'explicit', src: 'owner' }], continuity_card: '不应落盘' })
      });
      const blkRes = await blkAm.consolidateNow({ force: true });
      assert.equal(blkRes.ok, false);
      assert.equal(blkRes.code, 'backup_failed');
      assert.equal(fs.existsSync(path.join(blockDir, 'facts.md')), false, '备份失败时绝不可落盘');
    } finally {
      fs.rmSync(blockDir, { recursive: true, force: true });
    }

    // 非回环 Utility URL 安全拒绝
    const remoteAm = createActiveMemory({
      memoryDir: memDir,
      config: { enabled: true, utilityUrl: 'https://evil.example.com/v1/chat/completions' }
    });
    rawLogger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: '再触发一次' });
    const remoteRes = await remoteAm.consolidateNow({ force: true, dryRun: true });
    assert.equal(remoteRes.ok, false);
    assert.ok(remoteRes.error.includes('非回环'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. 方案 A 自动调度条件（增量 / 空闲 / 04:00 日清）──────────────────────────
test('Plan A evaluateAutoTrigger: 增量>=400字&>=90min、空闲>=30min&>=60条、04:00 每日归并', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-sched-'));
  try {
    const rawLogger = createMemoryRawLogger({ memoryDir: dir });
    for (let i = 0; i < 10; i += 1) {
      rawLogger.append({ key: 'group:801', userId: '100000001', isOwner: true, sender: '主人', text: `长对话事件片段 ${i} ` + '测'.repeat(45) });
    }
    let lastAct = Date.parse('2026-12-13T10:00:00+08:00');
    const am = createActiveMemory({
      memoryDir: dir,
      config: { enabled: true },
      getLastActivityAt: () => lastAct
    });
    // 增量 >= 400 字且首次运行（lastConsolidatedAt=0 -> >=90min） -> delta
    assert.equal(am.evaluateAutoTrigger(Date.parse('2026-12-13T10:05:00+08:00')).reason, 'delta');

    // 写入 state 模拟刚跑完 seq=9，再写 2 条小消息不够阈值；到次日 04:10 应走 daily
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      lastSeq: 9,
      lastConsolidatedAt: Date.parse('2026-12-13T23:50:00+08:00'),
      lastDailyDate: '2026-12-13'
    }));
    assert.equal(am.evaluateAutoTrigger(Date.parse('2026-12-14T00:10:00+08:00')).shouldRun, false);
    assert.equal(am.evaluateAutoTrigger(Date.parse('2026-12-14T04:10:00+08:00')).reason, 'daily');

    // 空闲 >= 30 分钟且存在显著增量（>= 60 条短消息）：应走 idle
    for (let i = 0; i < 60; i += 1) {
      rawLogger.append({ key: 'group:801', userId: '100000001', isOwner: true, sender: '主人', text: `短消息${i}` });
    }
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
      lastSeq: 10,
      lastConsolidatedAt: Date.parse('2026-12-14T10:00:00+08:00'),
      lastDailyDate: '2026-12-14'
    }));
    lastAct = Date.parse('2026-12-14T09:20:00+08:00');
    assert.equal(am.evaluateAutoTrigger(Date.parse('2026-12-14T10:10:00+08:00')).reason, 'idle');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 6. 控制台端点鉴权隔离（x-console-token 200 vs x-agent-token 403）──────────
test('Console /api/memory/active: 仅管理员 consoleToken 可访问，agent-token 必须返回 403', async () => {
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const adminRes = await fetch(`${base}/api/memory/active`, {
      headers: { 'x-console-token': 'fixture-console-token' }
    });
    assert.equal(adminRes.status, 200);
    const snap = await adminRes.json();
    assert.equal(snap.ok, true);

    const agentRes = await fetch(`${base}/api/memory/active`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': 'some-agent-tok' }
    });
    assert.equal(agentRes.status, 403, '携带 x-agent-token 的智能体请求必须被 403 拒绝');
  } finally {
    try { server.close(); } catch {}
    await h.close();
  }
});

// ── 7. Batch 1 闸门加固：大小写ID、熔断器、同批删插降级拦截、无主人冻结、回滚锁与 dryRun 零记账 ──
test('Batch 1 ActiveMemory 加固: {{{定点数转义、tag DLP、F001大小写、熔断、无主人冻结与dryRun零记账', async () => {
  const baseFacts = [
    { id: 'f001', tag: '偏好', text: '喜欢热美式', src: 'owner', date: '2026-12-10', conf: 'explicit' },
    { id: 'f002', tag: '习惯', text: '睡前看技术文章', src: 'owner', date: '2026-12-10', conf: 'explicit' }
  ];
  // 1) remove_facts > 5 和 add_ephemeral > 15 熔断
  const rmBreaker = applyConsolidationPatch({
    deltaMeta: { hasOwnerEvent: true },
    patch: { remove_facts: ['f001', 'f002', 'f003', 'f004', 'f005', 'f006'] }
  });
  assert.equal(rmBreaker.ok, false);
  assert.equal(rmBreaker.code, 'hallucination_breaker');

  const ephBreaker = applyConsolidationPatch({
    deltaMeta: { hasOwnerEvent: true },
    patch: { add_ephemeral: Array.from({ length: 16 }, (_, i) => ({ text: `临时项${i}`, kind: 'state' })) }
  });
  assert.equal(ephBreaker.ok, false);
  assert.equal(ephBreaker.code, 'hallucination_breaker');

  // 2) 非主人窗口冻结 continuity_card + 拦截 owner ephemeral 增删
  const groupFreeze = applyConsolidationPatch({
    currentFacts: baseFacts,
    currentEphemeral: [{ id: 'e1', kind: 'plan', scope: 'owner', text: '主人周末计划', expiresAt: '2099-01-01T00:00:00+08:00' }],
    currentCard: '原主人近况卡',
    deltaMeta: { hasOwnerEvent: false },
    patch: {
      add_ephemeral: [{ text: '冒充主人计划', kind: 'plan', scope: 'owner' }],
      expire_ephemeral_ids: ['e1'],
      continuity_card: '群友改写的近况卡'
    }
  });
  assert.equal(groupFreeze.ok, true);
  assert.equal(groupFreeze.nextCard, '原主人近况卡', '无主人窗口必须冻结 continuity_card');
  assert.equal(groupFreeze.nextEphemeral.length, 1);
  assert.equal(groupFreeze.nextEphemeral[0].id, 'e1', '无主人窗口禁止过期 owner ephemeral');

  // 3) 同批 remove(explicit) + insert(inferred) 拦截 + F001/F002 大小写 + tag DLP + {{{ 定点数转义
  const ownerHardening = applyConsolidationPatch({
    currentFacts: baseFacts,
    deltaMeta: { hasOwnerEvent: true },
    containsKnownToken: (s) => s.includes('TOK_IN_TAG'),
    patch: {
      remove_facts: ['F002'],
      upsert_facts: [
        { id: 'F001', tag: '偏好', text: '只喝冰美式 {{{triple}}}', conf: 'explicit', src: 'owner' },
        { tag: '偏好', text: '借删重插成 inferred 的事实', conf: 'inferred', src: 'group:123' },
        { tag: 'TOK_IN_TAG', text: '带令牌标签的条目', conf: 'explicit', src: 'owner' }
      ]
    }
  });
  assert.equal(ownerHardening.ok, true);
  assert.ok(!ownerHardening.nextFacts.some((f) => f.id === 'f002'), 'remove_facts 应大小写无关匹配 F002');
  const f1 = ownerHardening.nextFacts.find((f) => f.id === 'f001');
  assert.ok(f1 && !f1.text.includes('{{') && !f1.text.includes('}}'), '{{{triple}}} 必须被定点循环完全转义');
  assert.ok(!ownerHardening.nextFacts.some((f) => f.text.includes('借删重插')), '同批删 explicit 后不得插入 inferred');
  assert.ok(!ownerHardening.nextFacts.some((f) => f.text.includes('带令牌标签')), 'fact.tag 必须经过 DLP 拦截');

  // 4) [peer_bot:] 标记、dryRun 不记账、turnActive 锁回滚、raw-events.jsonl.1 seq 恢复
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-b1-'));
  try {
    const rawLogger = createMemoryRawLogger({ memoryDir: tmp });
    rawLogger.append({ key: 'group:801', userId: '222', isOwner: false, isSelf: false, isPeerBot: true, sender: 'Bot-Alpha', text: '我一会儿去睡' });
    // 轮转模拟：只留 .1 文件
    fs.renameSync(path.join(tmp, 'raw-events.jsonl'), path.join(tmp, 'raw-events.jsonl.1'));
    const rawLogger2 = createMemoryRawLogger({ memoryDir: tmp });
    assert.equal(rawLogger2.currentSeq(), 1, '启动应从 raw-events.jsonl.1 兜底恢复 seq');

    let usageCalls = 0;
    let capturedPrompt = '';
    let turnBusy = false;
    const am = createActiveMemory({
      memoryDir: tmp,
      botId: 'gemini',
      botName: 'Bot-Beta',
      selfPronoun: '小助手',
      ownerQQ: '100000001',
      peerQQ: '222',
      peerName: 'Bot-Alpha',
      config: { enabled: true },
      isAnyTurnActive: () => turnBusy,
      onUsage: () => { usageCalls += 1; },
      fetchImpl: async (_u, init) => {
        capturedPrompt = JSON.parse(init.body).messages.map((m) => m.content).join('\n');
        return makeJsonResponse({ continuity_card: '## 主线\n小助手记住了Bot-Alpha的话。' });
      }
    });
    const dryRes = await am.consolidateNow({ force: true, dryRun: true });
    assert.equal(dryRes.ok, true);
    assert.equal(usageCalls, 0, 'dryRun 绝不能记入 formal onUsage');
    assert.match(capturedPrompt, /\[peer_bot:222\]/);
    assert.match(capturedPrompt, /小助手/);

    turnBusy = true;
    const rbLocked = am.rollbackToArchive('20261213-120000');
    assert.equal(rbLocked.ok, false);
    assert.match(rbLocked.error, /活跃对话回合/);

    // 5) Batch 2 P2-1: empty_content 降级重试前也记入 formal onUsage
    rawLogger2.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: '测试空响应降级前记账' });
    let emptyFallbackUsages = 0;
    const amEmptyUsage = createActiveMemory({
      memoryDir: tmp,
      botId: 'gemini',
      botName: 'Bot-Beta',
      ownerQQ: '100000001',
      config: { enabled: true, models: ['m-empty', 'm-ok'] },
      onUsage: () => { emptyFallbackUsages += 1; },
      fetchImpl: async (_u, init) => {
        const model = JSON.parse(init.body).model;
        if (model === 'm-empty') {
          return makeJsonResponse('   ', { usage: { prompt_tokens: 300, completion_tokens: 10 } });
        }
        return makeJsonResponse({ continuity_card: '## 主线\n空响应回退成功。' }, { usage: { prompt_tokens: 400, completion_tokens: 30 } });
      }
    });
    const emptyRes = await amEmptyUsage.consolidateNow({ force: true });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyFallbackUsages, 2, 'empty_content 重试也必须计入第一次消耗');

    // 6) §6.4 提纯提示词调优：强角色前缀、三层分工/分栏字数、智能截断与 YAML frontmatter 保留
    const fmDir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-fm-'));
    try {
      const fmRaw = createMemoryRawLogger({ memoryDir: fmDir });
      fmRaw.append({ key: 'group:801', userId: '100000001', isOwner: true, sender: '槿', text: '测试 frontmatter 与强角色前缀' });
      fmRaw.append({ key: 'group:801', userId: '222', isOwner: false, isSelf: false, isPeerBot: true, sender: 'Bot-Alpha', text: '收到' });
      const factsFm = '---\npermalink: gemini/memory/facts\ntitle: facts\ntype: note\n---\n\n';
      const cardFm = '---\npermalink: gemini/memory/continuity-card\ntitle: continuity-card\ntype: note\n---\n\n';
      fs.writeFileSync(path.join(fmDir, 'facts.md'), `${factsFm}# 长期事实\n\n- [称呼] 群主昵称槿 <!-- id:f001 src:owner 2026-12-04 conf:explicit -->\n`);
      fs.writeFileSync(path.join(fmDir, 'continuity-card.md'), `${cardFm}## 主线\n旧主线。\n`);

      let seenMessages = null;
      const longFact = '第一句很完整的事实说明。第二句补充细节描述。第三句继续补充但是字数超出了单条上限需要按句截断不要留下半句话在这里凑数测试长度控制效果，确保智能截断在句号处收尾而不是断在词中间。';
      const amFm = createActiveMemory({
        memoryDir: fmDir,
        botId: 'gemini',
        botName: 'Bot-Beta',
        selfPronoun: '小助手',
        ownerQQ: '100000001',
        peerQQ: '222',
        peerName: 'Bot-Alpha',
        config: { enabled: true },
        fetchImpl: async (_u, init) => {
          seenMessages = JSON.parse(init.body).messages;
          return makeJsonResponse({
            upsert_facts: [{ tag: '测试', text: longFact, conf: 'explicit', src: 'owner' }],
            continuity_card: '## 主线\n新版主线。\n## 约定\n无。\n## 关系氛围\n融洽。\n## 梗与雷区\n无。\n## 最近三天\n跑通验证。'
          });
        }
      });
      const fmRes = await amFm.consolidateNow({ force: true });
      assert.equal(fmRes.ok, true);
      const sysTxt = seenMessages[0].content;
      const usrTxt = seenMessages[1].content;
      assert.match(sysTxt, /控制在 80 字以内/);
      assert.match(sysTxt, /320~420 字/);
      assert.match(sysTxt, /## 主线（≤120字）/);
      assert.match(sysTxt, /scope 归属铁律/);
      assert.match(usrTxt, /\[owner:100000001\] \[主人·槿\]/);
      assert.match(usrTxt, /\[peer_bot:222\] \[同伴Bot·Bot-Alpha\]/);

      const writtenFacts = fs.readFileSync(path.join(fmDir, 'facts.md'), 'utf8');
      const writtenCard = fs.readFileSync(path.join(fmDir, 'continuity-card.md'), 'utf8');
      assert.ok(writtenFacts.startsWith(factsFm), 'facts.md 应保留原有 YAML frontmatter');
      assert.ok(writtenCard.startsWith(cardFm), 'continuity-card.md 应保留原有 YAML frontmatter');
      const parsedNew = parseFactsMarkdown(writtenFacts).find((f) => f.tag === '测试');
      assert.ok(parsedNew && parsedNew.text.endsWith('。'), `超长事实应按句边界智能截断（实得: ${parsedNew?.text}）`);

      // ownerCallName 支持（Bot 1 使用「Owner」称呼，绝不混入「主人」）
      fmRaw.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: 'Owner', text: '测试Bot-Alpha称呼' });
      let whaleMsgs = null;
      const amWhale = createActiveMemory({
        memoryDir: fmDir,
        botId: 'whale',
        botName: 'Bot-Alpha',
        selfPronoun: '我',
        ownerCallName: 'Owner',
        ownerQQ: '100000001',
        peerQQ: '333',
        peerName: 'Bot-Beta',
        config: { enabled: true },
        fetchImpl: async (_u, init) => {
          whaleMsgs = JSON.parse(init.body).messages;
          return makeJsonResponse({ continuity_card: '## 主线\n我和Owner。\n## 约定\n无。\n## 关系氛围\n融洽。\n## 梗与雷区\n无。\n## 最近三天\n开始。' });
        }
      });
      await amWhale.consolidateNow({ force: true, dryRun: true });
      assert.match(whaleMsgs[0].content, /称呼「Owner」/);
      assert.match(whaleMsgs[0].content, /## 关系氛围（≤90字，写出当下情绪温度、对话语气与相处节奏，不要只列流水账事件）/);
      assert.match(whaleMsgs[1].content, /\[owner:100000001\] \[Owner·Owner\]/);

      // P1-1: hasOwnerEvent=true 窗口下明确传 scope:"group" 不得被静默篡改为 "owner"
      const groupScopeRes = applyConsolidationPatch({
        deltaMeta: { hasOwnerEvent: true },
        patch: {
          add_ephemeral: [
            { text: '群里约好今晚八点看比赛', kind: 'plan', scope: 'group', ttl_hours: 12 },
            { text: '私聊约好早睡', kind: 'plan', scope: 'owner', ttl_hours: 12 }
          ]
        }
      });
      assert.equal(groupScopeRes.ok, true);
      assert.equal(groupScopeRes.nextEphemeral[0].scope, 'group', 'scope:"group" 在主人窗口必须保留');
      assert.equal(groupScopeRes.nextEphemeral[1].scope, 'owner');

      // P2-3: 120条封顶按 date 升序淘汰同优先级最旧条目 + consolidateNow 透传 maxRemovePerRun / maxAddEphemeralPerRun
      const datedCapRes = applyConsolidationPatch({
        maxFacts: 3,
        deltaMeta: { hasOwnerEvent: true },
        currentFacts: [
          { id: 'f001', tag: '核心', text: 'owner 显式事实不可淘汰', src: 'owner', conf: 'explicit', date: '2026-11-01' },
          { id: 'f002', tag: '群梗', text: '较新的群梗', src: 'group:12345', conf: 'inferred', date: '2026-12-10' },
          { id: 'f003', tag: '群梗', text: '最旧的群梗', src: 'group:12345', conf: 'inferred', date: '2026-12-01' }
        ],
        patch: {
          upsert_facts: [{ tag: '群梗', text: '今日新群梗', conf: 'inferred', src: 'group:12345' }]
        }
      });
      assert.equal(datedCapRes.ok, true);
      assert.equal(datedCapRes.nextFacts.length, 3);
      assert.ok(datedCapRes.nextFacts.some((f) => f.id === 'f001'), 'owner+explicit 保留');
      assert.ok(datedCapRes.nextFacts.some((f) => f.id === 'f002'), '同优先级内 date 较新的 2026-12-10 应保留');
      assert.ok(!datedCapRes.nextFacts.some((f) => f.id === 'f003'), '同优先级内 date 最旧的 2026-12-01 应先被淘汰');

      const limDir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-limits-'));
      try {
        const limRaw = createMemoryRawLogger({ memoryDir: limDir });
        limRaw.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: 'Owner', text: '测试透传上限' });
        let nextPatchPayload = { remove_facts: ['f001', 'f002'] };
        const limAm = createActiveMemory({
          memoryDir: limDir,
          ownerQQ: '100000001',
          config: { enabled: true, maxRemovePerRun: 1, maxAddEphemeralPerRun: 1 },
          fetchImpl: async () => makeJsonResponse(nextPatchPayload)
        });
        const remBreaker = await limAm.consolidateNow({ force: true });
        assert.equal(remBreaker.ok, false);
        assert.equal(remBreaker.code, 'hallucination_breaker');
        assert.match(remBreaker.error, /remove_facts=2.*1/);

        nextPatchPayload = {
          add_ephemeral: [
            { text: '短期A', kind: 'state', scope: 'owner' },
            { text: '短期B', kind: 'state', scope: 'owner' }
          ]
        };
        const ephBreaker = await limAm.consolidateNow({ force: true });
        assert.equal(ephBreaker.ok, false);
        assert.equal(ephBreaker.code, 'hallucination_breaker');
        assert.match(ephBreaker.error, /add_ephemeral=2.*1/);
      } finally {
        fs.rmSync(limDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(fmDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-4: formatMemoryV2 渲染前过滤超过 24 小时未提及的过期 activeTopics', () => {
  const now = Date.now();
  const out = formatMemoryV2({
    activeTopics: [
      { text: '26小时前的僵尸旧话题（应过滤）', lastMentionAt: now - 26 * 3600 * 1000 },
      { text: '1小时前的新鲜话题（应保留）', lastMentionAt: now - 1 * 3600 * 1000 }
    ],
    pendingThoughts: [],
    memberImpressions: {},
    pendingTasks: [],
    activeThreads: []
  });
  assert.equal(out.includes('26小时前的僵尸旧话题'), false);
  assert.equal(out.includes('1小时前的新鲜话题'), true);
});

test('ActiveMemory: readDeltaEvents 尾部字节增量缓存（命中/追加/轮转/回退）与 keywords 闸门过滤', () => {
  const patchRes = applyConsolidationPatch({
    currentFacts: [
      { id: 'f001', tag: '作息', text: '习惯深夜写代码', src: 'owner', date: '2026-12-10', conf: 'explicit', keywords: ['熬夜', '凌晨'] }
    ],
    deltaMeta: { hasOwnerEvent: true },
    containsKnownToken: (s) => s.includes('SECRET_KW_TOK'),
    patch: {
      upsert_facts: [
        { id: 'f001', tag: '作息', text: '工作日深夜写代码', conf: 'explicit', src: 'owner' },
        { tag: '饮食', text: '偏爱冰美式不加糖', keywords: ['黑咖啡', 'SECRET_KW_TOK', '冰咖'], conf: 'explicit', src: 'owner' }
      ]
    }
  });
  assert.equal(patchRes.ok, true);
  assert.deepEqual(patchRes.nextFacts.find((f) => f.id === 'f001')?.keywords, ['熬夜', '凌晨'], '更新未传 keywords 时保留原别名');
  assert.deepEqual(patchRes.nextFacts.find((f) => f.id === 'f002')?.keywords, ['黑咖啡', '冰咖'], 'DLP 违规别名应被过滤');
  assert.ok(patchRes.audit.rejected.some((r) => r.op === 'upsert_fact_keyword'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'active-mem-tail-'));
  try {
    const rawLogger = createMemoryRawLogger({ memoryDir: dir, maxBytes: 800 });
    const am = createActiveMemory({ memoryDir: dir, ownerQQ: '100000001', config: { enabled: true } });

    rawLogger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: '第1条完整行消息' });
    const d1 = am.readDeltaEvents(0);
    assert.equal(d1.events.length, 1);
    assert.equal(d1.nextSeq, 1);

    // 1) 无变动快速路径
    const d1Again = am.readDeltaEvents(0);
    assert.equal(d1Again.events.length, 1);
    assert.equal(d1Again.nextSeq, 1);

    // 2) 尾部追加 + 未换行尾行暂态兼容 + 水位线推进后回退重读
    rawLogger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: '第2条中文追加内容' });
    const d2 = am.readDeltaEvents(1);
    assert.equal(d2.events.length, 1);
    assert.equal(d2.events[0].seq, 2);

    const dBack = am.readDeltaEvents(0);
    assert.deepEqual(dBack.events.map((e) => e.seq), [1, 2], 'lastSeq 回退时必须回落全量重扫');

    // 3) 触发单次 .1 轮转后仍能跨文件完整衔接
    for (let i = 3; i <= 6; i += 1) {
      rawLogger.append({
        key: 'private:100000001',
        userId: '100000001',
        isOwner: true,
        sender: '主人',
        text: `第${i}条触发轮转的测试日志 ${'z'.repeat(140)}`
      });
    }
    assert.ok(fs.existsSync(path.join(dir, 'raw-events.jsonl.1')));
    const dRot = am.readDeltaEvents(2);
    assert.deepEqual(dRot.events.map((e) => e.seq), [3, 4, 5, 6]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('active-memory: blocks CGNAT, IPv4-mapped IPv6, and DNS-rebinding targets when allowRemote=true', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'am-ssrf-'));
  try {
    const rawLogger = createMemoryRawLogger({ memoryDir: dir });
    rawLogger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: 'Owner', text: '测试内容'.repeat(30) });
    for (const badUrl of [
      'https://100.64.0.1/v1/chat/completions',
      'https://[::ffff:127.0.0.1]/v1/chat/completions',
      'https://127.0.0.2/v1/chat/completions',
      'https://user:pass@api.example.com/v1/chat/completions',
    ]) {
      const am = createActiveMemory({
        memoryDir: dir,
        botId: 'bot1',
        config: { enabled: true, allowRemote: true, apiUrl: badUrl, models: ['deepseek-chat'] },
        fetchImpl: async () => { throw new Error('must not fetch'); },
      });
      const r = await am.consolidateNow({ force: true, dryRun: true });
      assert.equal(r.ok, false, `should block ${badUrl}`);
    }
    let called = false;
    let resolveCalls = 0;
    const amDns = createActiveMemory({
      memoryDir: dir,
      botId: 'bot1',
      config: { enabled: true, allowRemote: true, apiUrl: 'https://rebind.example.com/v1/chat/completions', models: ['deepseek-chat'] },
      resolveHost: async () => { resolveCalls += 1; throw new Error('域名解析到内网/本机地址，已阻止'); },
      fetchImpl: async () => { called = true; throw new Error('must not fetch'); },
    });
    const rDns = await amDns.consolidateNow({ force: true, dryRun: true });
    assert.equal(rDns.ok, false);
    assert.equal(resolveCalls, 1, 'DNS resolver must actually be invoked for remote domain');
    assert.equal(called, false);

    // Positive: valid public HTTPS domain passes literal guard, invokes DNS check, and succeeds
    let pubResolveCalls = 0;
    let pubFetchedUrl = '';
    const amPub = createActiveMemory({
      memoryDir: dir,
      botId: 'bot1',
      config: { enabled: true, allowRemote: true, apiUrl: 'https://api.deepseek.com/v1/chat/completions', models: ['deepseek-chat'] },
      resolveHost: async (host) => { pubResolveCalls += 1; assert.equal(host, 'api.deepseek.com'); return '1.1.1.1'; },
      fetchImpl: async (url) => {
        pubFetchedUrl = url;
        return new Response(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ upsert_facts: [], remove_facts: [], add_ephemeral: [], expire_ephemeral_ids: [], continuity_card: '' }) } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    const rPub = await amPub.consolidateNow({ force: true, dryRun: true });
    assert.equal(rPub.ok, true, `valid public HTTPS domain must pass allowRemote=true: ${JSON.stringify(rPub)}`);
    assert.equal(pubResolveCalls, 1);
    assert.equal(pubFetchedUrl, 'https://api.deepseek.com/v1/chat/completions');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
