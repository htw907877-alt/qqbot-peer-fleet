// Batch 2 只读历史记录检索（qq_search_history / searchRawHistory）单测、鉴权隔离与共享会话防越权验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  searchRawHistory,
  HISTORY_SEARCH_MAX_LIMIT,
  HISTORY_SEARCH_ITEM_MAX_CHARS,
  HISTORY_SEARCH_TOTAL_MAX_CHARS
} from '../src/memory-raw-log.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-history-search-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeEv(seq, key, tsIso, sender, text, extra = {}) {
  return JSON.stringify({
    seq,
    ts: Date.parse(tsIso),
    key,
    kind: key.startsWith('group:') ? 'group' : 'private',
    userId: key.startsWith('private:') ? key.slice(8) : '999',
    isOwner: key.startsWith('private:'),
    isSelf: false,
    sender,
    text,
    ...extra
  });
}

test('searchRawHistory: 严格通道隔离、参数校验、多关键词 AND 与 .1 去重', () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const nowMs = Date.parse('2026-12-20T20:00:00+08:00');
    const prev = [
      makeEv(1, 'group:200000001', '2026-12-18T10:00:00+08:00', '群友甲', '今天聊到猫猫换新记忆系统'),
      makeEv(2, 'private:100000001', '2026-12-18T10:05:00+08:00', '主人', '私聊绝密猫猫暗号 XYZ'),
      makeEv(3, 'group:999999', '2026-12-18T10:10:00+08:00', '外群', '外群猫猫记忆'),
      makeEv(4, 'group:200000001', '2026-12-18T12:00:00+08:00', '群友乙', '重复边界猫猫记录')
    ];
    const curr = [
      makeEv(4, 'group:200000001', '2026-12-18T12:00:00+08:00', '群友乙', '重复边界猫猫记录'),
      makeEv(5, 'group:200000001', '2026-12-01T12:00:00+08:00', '群友甲', '太久以前的猫猫记忆'),
      makeEv(6, 'group:200000001', '2026-12-19T18:00:00+08:00', '群友甲', '昨晚猫猫说还要加记忆护栏'),
      makeEv(7, 'group:200000001', '2026-12-20T12:00:00+08:00', '群友甲', '泄露 sk-1234567890abcdefghijklmnop 猫猫'),
      makeEv(8, 'group:200000001', '2026-12-20T13:00:00+08:00', '群友丙', '只有猫猫没有另一个词')
    ];
    fs.writeFileSync(path.join(dir, 'raw-events.jsonl.1'), prev.join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'raw-events.jsonl'), curr.join('\n') + '\n', 'utf8');

    // 非法或通配 key 必须拒绝
    for (const bad of ['', 'all', 'group:*', 'private:abc', 'group:1,group:2']) {
      assert.equal(searchRawHistory({ memoryDir: dir, key: bad, query: '猫猫', now: nowMs }).ok, false, bad);
    }
    // query 与 sender 不能同时为空
    assert.equal(searchRawHistory({ memoryDir: dir, key: 'group:200000001', now: nowMs }).ok, false);

    // 严格隔离：群聊查不到私聊与外群，也过滤掉超 7 天记录
    const grp = searchRawHistory({ memoryDir: dir, key: 'group:200000001', query: '猫猫 记忆', days: 7, now: nowMs });
    assert.equal(grp.ok, true);
    assert.deepEqual(grp.items.map((x) => x.seq), [1, 6]);
    assert.ok(!JSON.stringify(grp).includes('私聊绝密'));
    assert.ok(!JSON.stringify(grp).includes('外群猫猫'));

    // .1 与当前文件边界去重
    const dup = searchRawHistory({ memoryDir: dir, key: 'group:200000001', query: '重复边界', now: nowMs });
    assert.equal(dup.totalMatched, 1);

    // 敏感模式复检脱敏
    const sens = searchRawHistory({ memoryDir: dir, key: 'group:200000001', query: '泄露', now: nowMs });
    assert.equal(sens.returned, 1);
    assert.equal(sens.items[0].text, '（含敏感信息，已脱敏）');
    assert.ok(!JSON.stringify(sens).includes('sk-1234567890'));

    // sender 过滤
    const bySender = searchRawHistory({ memoryDir: dir, key: 'group:200000001', sender: '群友丙', now: nowMs });
    assert.deepEqual(bySender.items.map((x) => x.seq), [8]);
  } finally {
    cleanup();
  }
});

test('searchRawHistory: 强制条数上限(<=15)、单条截断(<=160)与整包总字符上限(<=2400)', () => {
  const { dir, cleanup } = makeTempDir();
  try {
    const nowMs = Date.parse('2026-12-20T20:00:00+08:00');
    const lines = [];
    for (let i = 1; i <= 40; i++) {
      lines.push(makeEv(
        i,
        'group:200000001',
        `2026-12-20T1${Math.min(9, Math.floor(i / 5))}:${String(i % 60).padStart(2, '0')}:00+08:00`,
        '测试员',
        `第${i}条超长历史记录_${'啊'.repeat(260)}`
      ));
    }
    fs.writeFileSync(path.join(dir, 'raw-events.jsonl'), lines.join('\n') + '\n', 'utf8');

    const res = searchRawHistory({
      memoryDir: dir,
      key: 'group:200000001',
      query: '超长历史记录',
      limit: 100,
      days: 99,
      now: nowMs
    });
    assert.equal(res.ok, true);
    assert.equal(res.days, 30);
    assert.equal(res.limit, HISTORY_SEARCH_MAX_LIMIT);
    assert.equal(res.totalMatched, 40);
    assert.equal(res.truncated, true);
    assert.ok(res.returned >= 1 && res.returned <= HISTORY_SEARCH_MAX_LIMIT);
    assert.ok(JSON.stringify(res).length <= HISTORY_SEARCH_TOTAL_MAX_CHARS);
    for (const item of res.items) {
      assert.ok(item.text.length <= HISTORY_SEARCH_ITEM_MAX_CHARS + 1);
    }
    // 应优先保留最新命中（含 seq=40）
    assert.equal(res.items[res.items.length - 1].seq, 40);
  } finally {
    cleanup();
  }
});

test('Bridge /api/socialV2/history-search: 鉴权、开关及共享会话群聊回合禁查私聊硬闸门', async () => {
  const h = await bridgeHarness({ config: { sharedSession: true } });
  const server = h.startConsoleServer();
  try {
    h.setMode('reserved2');
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const privSt = h.getSocialV2State('private:123');
    const grpSt = h.getSocialV2State('group:456');

    const nowIso = new Date().toISOString();
    const memDir = h.cfg.memoryV2.dir;
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'raw-events.jsonl'), [
      makeEv(1, 'private:123', nowIso, '主人', '这是私聊秘密口令'),
      makeEv(2, 'group:456', nowIso, '群友', '这是群聊公共秘密')
    ].join('\n') + '\n', 'utf8');

    // 1) 非法 key 返回 400
    const badKey = await fetch(`${base}/api/socialV2/history-search?key=all&query=秘密`, {
      headers: { 'x-console-token': 'fixture-console-token' }
    });
    assert.equal(badKey.status, 400);

    // 2) 错误令牌返回 403
    const badTok = await fetch(`${base}/api/socialV2/history-search?key=group:456&query=秘密`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': privSt.agentToken }
    });
    assert.equal(badTok.status, 403);

    // 3) 共享会话下，当前活跃回合源自 group:456 时，哪怕拿着私聊合法 token 也拒绝跨通道查私聊
    await h.ensureSession('group:456');
    await h.ensureSession('private:123');
    const delivered = await h.deliverPrompt('group:456', '', { wakeReason: 'question' });
    assert.equal(delivered.ok, true);

    const crossRes = await fetch(`${base}/api/socialV2/history-search?key=private:123&query=秘密`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': privSt.agentToken }
    });
    assert.equal(crossRes.status, 403);

    // 3b) P2-1: 软换新过渡期 private:123 尚未重建映射，群聊仍有活跃回合时仍必须 fail-closed 返回 403
    delete h.state.sessions['private:123'];
    const crossPostRollRes = await fetch(`${base}/api/socialV2/history-search?key=private:123&query=秘密`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': privSt.agentToken }
    });
    assert.equal(crossPostRollRes.status, 403);
    await h.ensureSession('private:123');

    // 4) 同群正常查询返回 200 且仅含本群记录
    const grpRes = await fetch(`${base}/api/socialV2/history-search?key=group:456&query=秘密`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': grpSt.agentToken }
    });
    assert.equal(grpRes.status, 200);
    const grpJson = await grpRes.json();
    assert.deepEqual(grpJson.items.map((x) => x.seq), [2]);
    assert.ok(!JSON.stringify(grpJson).includes('私聊秘密口令'));

    // 5) 工具开关关闭返回 403
    h.cfg.socialV2.tools.searchHistory = false;
    const offRes = await fetch(`${base}/api/socialV2/history-search?key=group:456&query=秘密`, {
      headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': grpSt.agentToken }
    });
    assert.equal(offRes.status, 403);
    h.cfg.socialV2.tools.searchHistory = true;
  } finally {
    try { server.close(); } catch {}
    await h.close();
  }
});

test('MCP qq_search_history: 工具层直接拦截非法 key 与空查询', async () => {
  const { dir, cleanup } = makeTempDir();
  const cfgPath = path.join(dir, 'config.json');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({
    consolePort: 1,
    consoleToken: 'fixture-only',
    socialV2: { enabled: true, tools: { legacyCompat: false, searchHistory: true } }
  }));
  fs.writeFileSync(path.join(stateDir, 'mode.json'), JSON.stringify({ mode: 'reserved2' }));
  const client = new Client({ name: 'test-history', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      path.resolve('src/mcp-snowluma-safe.js'),
      '--config', cfgPath,
      '--state-dir', stateDir
    ],
    stderr: 'pipe'
  });
  try {
    await client.connect(transport);
    const badKeyRes = await client.callTool({
      name: 'qq_search_history',
      arguments: { key: 'all', token: 'tok', query: '猫猫' }
    });
    assert.equal(badKeyRes.isError, true);
    assert.match(badKeyRes.content[0].text, /单一合法通道/);

    const emptyRes = await client.callTool({
      name: 'qq_search_history',
      arguments: { key: 'group:200000001', token: 'tok' }
    });
    assert.equal(emptyRes.isError, true);
    assert.match(emptyRes.content[0].text, /不能同时为空/);
  } finally {
    await client.close().catch(() => {});
    cleanup();
  }
});
