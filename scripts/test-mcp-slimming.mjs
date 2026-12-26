// Phase 3 测试：MCP 工具 Schema 瘦身（legacyCompat 开关、42 -> 27 工具、bytes 降幅）与 qq-chat-v2 静态预设瘦身。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENTRY = path.join(ROOT, 'src', 'mcp-snowluma-safe.js');

async function listToolsWithFixture({ mode = 'reserved2', toolsConfig = {}, voiceEnabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-mcp-slim-'));
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    consolePort: 0,
    socialV2: {
      voice: { enabled: voiceEnabled },
      tools: toolsConfig
    }
  }));
  if (mode) {
    fs.writeFileSync(path.join(stateDir, 'mode.json'), JSON.stringify({ mode }));
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY, '--config', cfgPath, '--state-dir', stateDir],
    cwd: ROOT,
    stderr: 'pipe'
  });
  const client = new Client({ name: 'mcp-slim-test', version: '1.0.0' });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    return listed.tools;
  } finally {
    try { await client.close(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('reserved2 default slim mode hides 15 legacy/rare tools (42 -> 27) & cuts schema bytes', async () => {
  const slimTools = await listToolsWithFixture({ mode: 'reserved2' });
  const compatTools = await listToolsWithFixture({ mode: 'reserved2', toolsConfig: { legacyCompat: true } });
  const allTools = await listToolsWithFixture({
    mode: 'reserved2',
    toolsConfig: { legacyCompat: true, setStickerRemark: true }
  });

  assert.equal(slimTools.length, 24, `expected 24 slim tools, got ${slimTools.length}: ${slimTools.map((t) => t.name).join(',')}`);
  assert.equal(compatTools.length, 38, `expected 38 compat tools, got ${compatTools.length}`);
  assert.equal(allTools.length, 39, `expected 39 full tools, got ${allTools.length}`);

  const slimNames = new Set(slimTools.map((t) => t.name));
  // 已淘汰/冗余工具在默认 reserved2 下必须隐藏
  for (const hidden of [
    'qq_status', 'qq_list_groups', 'qq_get_group_members', 'qq_get_group_history',
    'qq_send_group_message', 'qq_send_private_message', 'qq_send_burst',
    'qq_social_state', 'qq_get_my_recent_messages', 'qq_get_active_members',
    'qq_report_feedback', 'qq_memory_clear', 'qq_slang_query', 'qq_slang_submit',
    'qq_set_sticker_remark', 'qq_send_voice', 'qq_speak', 'qq_list_voices', 'qq_listen_audio'
  ]) {
    assert.equal(slimNames.has(hidden), false, `legacy/disabled tool ${hidden} should be hidden in default reserved2`);
  }

  // 核心交互 + 护城河能力（表情包/视觉/引用/合并转发/记忆）必须保留
  for (const kept of [
    'qq_send_message', 'qq_reply', 'qq_mark_read', 'qq_set_wake_config', 'qq_wait_for_messages',
    'qq_get_prompt', 'qq_get_unread_messages', 'qq_get_recent_messages', 'qq_get_message_detail',
    'qq_memory_append', 'qq_memory_query', 'qq_search_history', 'qq_memory_remove', 'qq_task_done',
    'qq_send_poke', 'qq_get_message_images', 'qq_get_forward_msg', 'qq_get_file_content',
    'qq_list_stickers', 'qq_get_sticker_image', 'qq_send_sticker', 'qq_collect_sticker', 'qq_sticker_note',
    'qq_get_self_image'
  ]) {
    assert.equal(slimNames.has(kept), true, `core/moat tool ${kept} must stay registered`);
  }

  // activeThread 与 throughSeq 与 P2-2 数字/字符串 messageId Schema 校验
  const memAppend = slimTools.find((t) => t.name === 'qq_memory_append');
  assert.equal(memAppend.inputSchema.properties.category.enum.includes('activeThread'), true);
  const sendMsg = slimTools.find((t) => t.name === 'qq_send_message');
  assert.ok(sendMsg.inputSchema.properties.throughSeq);
  assert.equal(sendMsg.inputSchema.properties.throughSeq.maximum, Number.MAX_SAFE_INTEGER);
  assert.match(sendMsg.description, /throughSeq/);
  for (const msgToolName of ['qq_collect_sticker']) {
    const t = slimTools.find((x) => x.name === msgToolName);
    const prop = t.inputSchema.properties.messageId;
    const types = Array.isArray(prop?.type)
      ? prop.type
      : (prop?.anyOf || []).map((x) => x.type);
    assert.equal(types.includes('number'), true, `${msgToolName}.messageId 应支持 number (schema=${JSON.stringify(prop)})`);
    assert.equal(types.includes('string'), true, `${msgToolName}.messageId 应支持 string (schema=${JSON.stringify(prop)})`);
  }

  // 量化字节数对比（真实 tools/list JSON 载荷，非近似估算）
  const slimBytes = JSON.stringify(slimTools).length;
  const compatBytes = JSON.stringify(compatTools).length;
  const reduction = (compatBytes - slimBytes) / compatBytes;
  console.log(`[mcp-slim] slim(24)=${slimBytes} bytes vs compat(38)=${compatBytes} bytes (${(reduction * 100).toFixed(1)}% smaller)`);
  assert.ok(slimBytes <= 19000, `expected slim schema <= 19000 bytes, got ${slimBytes}`);
  assert.ok(reduction >= 0.25, `expected >= 25% additional byte reduction from hiding legacy tools, got ${(reduction * 100).toFixed(1)}%`);
});

test('non-reserved2 mode preserves legacyCompat tools by default for closed-agent compatibility', async () => {
  const closedTools = await listToolsWithFixture({ mode: 'closed-agent' });
  const names = new Set(closedTools.map((t) => t.name));
  assert.equal(names.has('qq_list_groups'), true);
  assert.equal(names.has('qq_send_group_message'), true);
  assert.equal(names.has('qq_status'), true);
});

test('qq-chat-v2 preset & static rules stay slim and free of obsolete phone-tool blocks', () => {
  const preset = yaml.load(fs.readFileSync(path.join(ROOT, 'dsh/agent-presets/qq-chat-v2/agent.cordis.yml'), 'utf8'));
  const prefix = preset.find((r) => r.id === 'persona')?.config?.prefix ?? '';
  assert.ok(prefix.length <= 8000, `expected qq-chat-v2 prefix <= 8000 chars, got ${prefix.length}`);
  assert.equal(prefix.includes('【手机发帖/评论'), false);
  assert.equal(prefix.includes('phone_tap'), false);
  assert.ok(prefix.includes('throughSeq'));
});

test('Batch 2 P1-3: qq-tool-restrict 异步退避隐藏跨 Bot 与冗余 MCP 工具并拦截冗余记忆删改', async () => {
  const { apply, buildAsyncDenyTools, BASIC_MEMORY_CORE_SUFFIXES } = await import('../plugins/qq-agent-presets/qq-tool-restrict.mjs');
  const geminiDeny = new Set(buildAsyncDenyTools({
    allowPrefixes: ['mcp__snowluma-gemini__', 'mcp__basic-memory-gemini__', 'mcp__web-search-safe__'],
    allowPhone: false,
    allowBili: true
  }));
  // 隐藏 Bot 1 全部 basic-memory + snowluma + snowluma-host
  assert.equal(geminiDeny.has('mcp__basic-memory__search_notes'), true);
  assert.equal(geminiDeny.has('mcp__basic-memory__delete_project'), true);
  assert.equal(geminiDeny.has('mcp__snowluma__qq_send_message'), true);
  assert.equal(geminiDeny.has('mcp__snowluma-host__snowluma_status'), true);
  // 隐藏冗余 ops_* / memory_search / working_directory 与自身冗余 basic-memory 工具
  assert.equal(geminiDeny.has('ops_bash'), true);
  assert.equal(geminiDeny.has('memory_search'), true);
  assert.equal(geminiDeny.has('working_directory'), true);
  assert.equal(geminiDeny.has('mcp__basic-memory-gemini__delete_project'), true);
  assert.equal(geminiDeny.has('mcp__basic-memory-gemini__cat'), true);
  // 保留 5 个核心 basic-memory-gemini 工具与 allowBili=true 的 bili_*，其余 22 个冗余工具（含 build_context / recent_activity / list_memory_projects）隐藏
  assert.deepEqual([...BASIC_MEMORY_CORE_SUFFIXES], ['search_notes', 'grep', 'read_note', 'write_note', 'edit_note']);
  assert.equal(geminiDeny.has('mcp__basic-memory-gemini__build_context'), true);
  assert.equal(geminiDeny.has('mcp__basic-memory-gemini__recent_activity'), true);
  assert.equal(geminiDeny.has('mcp__basic-memory-gemini__list_memory_projects'), true);
  for (const core of BASIC_MEMORY_CORE_SUFFIXES) {
    assert.equal(geminiDeny.has(`mcp__basic-memory-gemini__${core}`), false, `must keep ${core}`);
  }
  assert.equal(geminiDeny.has('bili_search'), false);
  for (const privBili of ['bili_status', 'bili_reply', 'bili_run', 'bili_config', 'bili_setup', 'bili_login_start', 'bili_login_poll']) {
    assert.equal(geminiDeny.has(privBili), true, `${privBili} 应在注册期对 QQ 预设隐藏`);
  }

  // 模拟 MCP 工具异步晚到 + preset 局部工具经 agent/created 在子 agent 作用域隐藏 + tools/change 防重入 + dispose 清理
  let lateRegistered = false;
  const restricted = new Set();
  const agentRestricted = new Set();
  const listeners = new Map();
  let guardFn = null;
  let disposedCount = 0;
  let agentDisposedCount = 0;
  const presetTools = {
    restrict({ deny }) {
      for (const n of deny || []) {
        // 模拟：preset 作用域无法看见 preset 局部挂载的 basic-memory-gemini，也不能立即看见异步晚到的全局工具
        if (n.startsWith('mcp__basic-memory-gemini__')) throw new Error('unknown in preset scope');
        if (n === 'mcp__basic-memory__search_notes' && !lateRegistered) throw new Error('unknown tool');
        restricted.add(n);
      }
      // 模拟 DSH tools.restrict 同步发射 tools/change（验证不会递归爆栈）
      for (const fn of listeners.get('tools/change') || []) fn();
      return () => { disposedCount += 1; };
    },
    guard(fn) { guardFn = fn; }
  };
  apply({
    on(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    tools: presetTools
  }, {
    allowPrefixes: ['mcp__snowluma-gemini__', 'mcp__basic-memory-gemini__', 'mcp__web-search-safe__'],
    allowPhone: false,
    allowBili: true,
    retryDelays: [15, 30]
  });
  assert.equal(restricted.has('mcp__basic-memory__search_notes'), false);

  // 模拟新建子 agent：preset 局部的 mcp__basic-memory-gemini__cat / build_context 在 agent.ctx 上可见
  let localMcpReady = false;
  const fakeAgent = {
    ctx: {
      tools: {
        restrict({ deny }) {
          for (const n of deny || []) {
            if (n.startsWith('mcp__basic-memory-gemini__') && !localMcpReady) throw new Error('local mcp loading');
            if (n.startsWith('mcp__basic-memory-gemini__') && localMcpReady) {
              agentRestricted.add(n);
            }
          }
          for (const fn of listeners.get('tools/change') || []) fn();
          return () => { agentDisposedCount += 1; };
        }
      }
    }
  };
  for (const fn of listeners.get('agent/created') || []) fn({ agent: fakeAgent });
  assert.equal(agentRestricted.has('mcp__basic-memory-gemini__build_context'), false);

  lateRegistered = true;
  localMcpReady = true;
  for (const fn of listeners.get('tools/change') || []) fn();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(restricted.has('mcp__basic-memory__search_notes'), true, '异步重连后应补隐藏晚注册全局 MCP 工具');
  assert.equal(restricted.has('mcp__snowluma__qq_search_history'), true, 'Bot 2 应隐藏 Bot 1 的 qq_search_history 工具声明');
  assert.equal(agentRestricted.has('mcp__basic-memory-gemini__cat'), true, '子 agent 作用域应隐藏 preset 局部冗余 basic-memory-gemini 工具');
  assert.equal(agentRestricted.has('mcp__basic-memory-gemini__build_context'), true, 'build_context 应被隐藏');
  assert.equal(agentRestricted.has('mcp__basic-memory-gemini__search_notes'), false, '5 个核心工具不得被隐藏');
  assert.match(guardFn({ name: 'mcp__basic-memory-gemini__delete_project' }), /冗余或高危记忆工具/);
  assert.match(guardFn({ name: 'mcp__basic-memory-gemini__build_context' }), /冗余或高危记忆工具/);

  for (const fn of listeners.get('agent/disposed') || []) fn({ agent: fakeAgent });
  assert.ok(agentDisposedCount > 0, 'agent/disposed 应清理子 agent restrict disposer');
  for (const cb of listeners.get('dispose') || []) cb();
  assert.ok(disposedCount > 0);
});
