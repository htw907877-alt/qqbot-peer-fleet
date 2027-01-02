import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  resolveModelId,
  clampReasoningEffort,
  computeEffectiveHardTokens,
  resolveDirectApiKey,
  validateDirectBaseUrl,
  normalizeOpenAiUsage,
  repairDanglingToolCalls,
  buildApiMessages,
  createDirectRuntimeAdapter,
} from '../src/runtime/direct-runtime.js';
import { resolveRuntimeEngine } from '../src/runtime/dsh-adapter.js';
import {
  canonicalizeJson,
  truncateToolOutput,
  normalizeMcpToolResult,
  createToolRegistry,
} from '../src/runtime/tool-registry.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function sseChunk(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

function makeTempDir(prefix = 'peer-fleet-direct-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockOpenAi(handler) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    await handler(req, res, body);
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const port = srv.address().port;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () => new Promise((resolve) => {
      try { srv.close(() => resolve()); srv.closeAllConnections?.(); } catch { resolve(); }
    }),
  };
}

test('resolveRuntimeEngine defaults to dsh and switches to direct cleanly', () => {
  assert.equal(resolveRuntimeEngine({}), 'dsh');
  assert.equal(resolveRuntimeEngine({ runtime: { engine: 'dsh' } }), 'dsh');
  assert.equal(resolveRuntimeEngine({ runtime: { engine: 'direct' } }), 'direct');
  assert.equal(resolveRuntimeEngine({ runtime: { engine: 'DIRECT' } }), 'direct');
});

test('resolveModelId, clampReasoningEffort, and computeEffectiveHardTokens stay provider-agnostic', () => {
  assert.equal(resolveModelId('openai', 'openai/deepseek-chat'), 'deepseek-chat');
  assert.equal(resolveModelId('openai', 'deepseek-chat'), 'deepseek-chat');
  assert.equal(resolveModelId('custom', 'org/model-v1'), 'org/model-v1');

  assert.equal(clampReasoningEffort('any-model', 'off'), undefined);
  assert.equal(clampReasoningEffort('any-model', 'none'), undefined);
  assert.equal(clampReasoningEffort('any-model', 'on'), 'high');
  assert.equal(clampReasoningEffort('any-model', 'low'), 'low');
  assert.equal(clampReasoningEffort('any-model', 'medium'), 'medium');
  assert.equal(clampReasoningEffort('any-model', 'xhigh'), 'xhigh');
  assert.equal(clampReasoningEffort('any-model', 'max'), 'max');

  assert.equal(computeEffectiveHardTokens({ emergencyHardTokens: 180_000, contextWindow: 64_000 }), 48_000);
  assert.equal(computeEffectiveHardTokens({ emergencyHardTokens: 180_000, contextWindow: 128_000 }), 96_000);
  assert.equal(computeEffectiveHardTokens({ emergencyHardTokens: 180_000, contextWindow: 1_000_000 }), 180_000);
  assert.equal(computeEffectiveHardTokens({ emergencyHardTokens: 180_000, contextWindow: 0 }), 180_000);
  assert.equal(computeEffectiveHardTokens({ emergencyHardTokens: 180_000, contextWindow: 16_000 }), 24_000);
});

test('validateDirectBaseUrl and resolveDirectApiKey enforce safe URLs without dummy credentials', () => {
  assert.equal(validateDirectBaseUrl('https://api.deepseek.com/v1/'), 'https://api.deepseek.com/v1');
  assert.equal(validateDirectBaseUrl('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1');
  assert.equal(validateDirectBaseUrl('http://localhost:8000/v1'), 'http://localhost:8000/v1');
  assert.throws(() => validateDirectBaseUrl('http://example.com/v1'), /明文 HTTP/);
  assert.equal(validateDirectBaseUrl('http://example.com/v1', { allowInsecureHttp: true }), 'http://example.com/v1');
  assert.throws(() => validateDirectBaseUrl('https://user:pass@example.com/v1'), /用户名或密码/);
  assert.throws(() => validateDirectBaseUrl('ftp://127.0.0.1/v1'), /不支持/);

  assert.equal(resolveDirectApiKey({}, {}), '');
  assert.equal(resolveDirectApiKey({ runtime: { apiKeyEnv: 'CUSTOM_KEY' } }, { CUSTOM_KEY: 'abc-from-env' }), 'abc-from-env');
  assert.equal(resolveDirectApiKey({ runtime: { apiKey: 'explicit-val', apiKeyEnv: 'CUSTOM_KEY' } }, { CUSTOM_KEY: 'abc' }), 'explicit-val');
});

test('normalizeOpenAiUsage computes 4 mutually exclusive token buckets', () => {
  const u = normalizeOpenAiUsage({
    prompt_tokens: 1000,
    completion_tokens: 200,
    prompt_tokens_details: { cached_tokens: 700, cache_write_tokens: 100 },
    completion_tokens_details: { reasoning_tokens: 50 },
  });
  assert.equal(u.inputTokens, 200);
  assert.equal(u.cacheReadTokens, 700);
  assert.equal(u.cacheWriteTokens, 100);
  assert.equal(u.outputTokens, 200);
  assert.equal(u.reasoningTokens, 50);
  assert.equal(u.rawPromptTokens, 1000);
});

test('buildApiMessages preserves reasoning only after lastUserIdx, skips empty assistants, and closes dangling tool_calls', () => {
  const history = [
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: 'old reply', hasReasoning: true, reasoningContent: 'old think' },
    { role: 'assistant', content: null },
    { role: 'user', content: 'turn 2' },
    {
      role: 'assistant',
      content: null,
      hasReasoning: true,
      reasoningContent: 'new think',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 't1', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 't2', arguments: '{}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: 'ok1' },
  ];
  const out = buildApiMessages('STATIC_SYS', history);
  assert.equal(out[0].role, 'system');
  assert.equal(out[0].content, 'STATIC_SYS');
  assert.equal('reasoning_content' in out[2], false);
  assert.equal(out[3].role, 'user');
  assert.equal(out[4].reasoning_content, 'new think');
  assert.equal(out[5].tool_call_id, 'c1');
  assert.equal(out[6].role, 'tool');
  assert.equal(out[6].tool_call_id, 'c2');
  assert.ok(out[6].content.includes('tool_interrupted_by_abort'));
});

test('repairDanglingToolCalls and tool-registry helpers work deterministically', () => {
  const hist = [
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'foo', arguments: '{}' } }],
    },
  ];
  const rep = repairDanglingToolCalls(hist);
  assert.equal(rep.repaired, 1);
  assert.equal(hist[1].role, 'tool');
  assert.equal(hist[1].tool_call_id, 'tc1');

  assert.equal(JSON.stringify(canonicalizeJson({ b: 1, a: { d: 2, c: 3 } })), '{"a":{"c":3,"d":2},"b":1}');
  const trunc = truncateToolOutput('x'.repeat(20_000), 2000);
  assert.ok(trunc.includes('工具输出已截断'));
  assert.ok(trunc.length < 2200);

  const norm = normalizeMcpToolResult({
    content: [
      { type: 'text', text: '[图片1 2027-01-01]' },
      { type: 'image', mediaType: 'image/png', data: 'AAAA' },
      { type: 'text', text: '{"ok":true}' },
    ],
  }, { toolName: 'mcp__snowluma__qq_get_unread_messages' });
  assert.equal(norm.images.length, 1);
  assert.equal(norm.images[0].mimeType, 'image/png');
  assert.equal(norm.images[0].label, '[图片1 2027-01-01]');
  assert.ok(JSON.parse(norm.text).serverTime);
});

test('DirectAgentRuntime end-to-end: multi-step tool loop, real provider attribution, vision 400 fallback, and dynamic rollover', async () => {
  const tmp = makeTempDir();
  const seenRequests = [];
  const events = [];
  const rollovers = [];
  let reqCount = 0;

  const mock = await startMockOpenAi(async (req, res, body) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: [{ id: 'demo-model', name: 'Demo Model', context_window: 64_000 }],
      }));
      return;
    }
    reqCount += 1;
    seenRequests.push({ auth: req.headers.authorization || '', body });

    // Call 1: emit parallel tool call with image attachment
    if (reqCount === 1) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk({
        choices: [{
          delta: {
            reasoning_content: 'checking tools',
            tool_calls: [{ index: 0, id: 'call_img', function: { name: 'get_pic', arguments: '{"id":1}' } }],
          },
          finish_reason: null,
        }],
      }));
      res.write(sseChunk({
        choices: [{ delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 1000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 600 } },
      }));
      res.end('data: [DONE]\n\n');
      return;
    }

    // Call 2: reject synthetic tool image with 400 -> runtime must strip images and retry automatically!
    if (reqCount === 2) {
      const hasImg = JSON.stringify(body?.messages || []).includes('image_url');
      assert.equal(hasImg, true);
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'model does not support image_url content' } }));
      return;
    }

    // Call 3: retry succeeds after image strip; return prompt_tokens=50000 (> 75% of 64000 = 48000) to trigger dynamic rollover!
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseChunk({
      choices: [{ delta: { content: 'done without image' }, finish_reason: null }],
    }));
    res.write(sseChunk({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50_000, completion_tokens: 12 },
    }));
    res.end('data: [DONE]\n\n');
  });

  const toolRegistry = {
    openAiTools: [{
      type: 'function',
      function: { name: 'get_pic', description: 'fetch pic', parameters: { type: 'object', properties: {} } },
    }],
    toolNames: ['get_pic'],
    resolveToolName: (n) => n,
    execute: async () => ({
      text: 'pic ready',
      images: [{ mimeType: 'image/jpeg', data: 'QUJD', label: '[图片1]' }],
      isError: false,
    }),
    close: async () => {},
  };

  let adapter;
  const abort = new AbortController();
  try {
    adapter = createDirectRuntimeAdapter({
      cfg: {
        runtime: { engine: 'direct', baseUrl: mock.baseUrl, provider: 'custom-oa' },
        dsh: { provider: 'custom-oa', model: 'demo-model', reasoningEffort: 'medium' },
      },
      botId: 'bot1',
      rootDir: REPO_ROOT,
      stateDir: tmp,
      toolRegistry,
      onEmergencyRollover: (sid, info) => rollovers.push({ sid, info }),
    });

    const cat = await adapter.callUnary('session.modelCatalog', {});
    assert.equal(cat.result.ok, true);
    assert.equal(cat.result.value.providers[0].id, 'custom-oa');
    assert.equal(cat.result.value.groups[0].models[0].contextWindow, 64_000);

    const created = await adapter.sessions.create({ agentPreset: 'qq-chat-v2' });
    assert.equal(created.result.ok, true);
    const sid = created.result.value.sessionId;
    assert.ok(sid.startsWith('direct-'));

    const sel = await adapter.sessions.selectModel({
      sessionId: sid,
      provider: 'custom-oa',
      model: 'demo-model',
      reasoningEffort: 'low',
    });
    assert.equal(sel.result.value.selected.provider, 'custom-oa');
    assert.equal(sel.result.value.selected.reasoningEffort, 'low');

    const muxDone = (async () => {
      for await (const env of adapter.events.mux({}, abort.signal)) {
        events.push(env.payload.event);
        if (env.payload.event.type === 'turn/end') {
          abort.abort();
          break;
        }
      }
    })();

    await adapter.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'hello' }] });
    await muxDone;

    // Auth header must be omitted when apiKey is empty
    assert.equal(seenRequests[0].auth, '');
    // Retry request must have stripped image_url
    assert.equal(JSON.stringify(seenRequests[2].body.messages).includes('image_url'), false);
    // Provider attribution must use real sess.provider, never hardcoded private proxy name
    const msgEvents = events.filter((e) => e.type === 'assistant/message');
    assert.equal(msgEvents.length, 2);
    assert.equal(msgEvents[0].data.provider, 'custom-oa');
    assert.equal(msgEvents[0].data.usage.inputTokens, 400);
    assert.equal(msgEvents[0].data.usage.cacheReadTokens, 600);
    // Dynamic rollover threshold (64k * 0.75 = 48k) must have fired at 50k tokens
    assert.equal(rollovers.length, 1);
    assert.equal(rollovers[0].info.reason, 'emergency_hard_tokens');
    assert.equal(rollovers[0].info.threshold, 48_000);
  } finally {
    abort.abort();
    await adapter?.close?.();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('DirectAgentRuntime repairs dangling tool_calls when reloading JSONL from disk', async () => {
  const tmp = makeTempDir();
  const sessDir = path.join(tmp, 'direct-sessions');
  fs.mkdirSync(sessDir, { recursive: true });
  const sid = 'direct-recover-1';
  fs.writeFileSync(path.join(sessDir, `${sid}.jsonl`), [
    JSON.stringify({ kind: 'meta', sessionId: sid, preset: 'qq-chat-v2', provider: 'openai', model: 'm1', systemPrompt: 'SYS' }),
    JSON.stringify({ kind: 'msg', msg: { role: 'user', content: 'hi' } }),
    JSON.stringify({
      kind: 'msg',
      msg: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'orphan_1', type: 'function', function: { name: 'noop', arguments: '{}' } }],
      },
    }),
  ].join('\n') + '\n', 'utf8');

  let receivedMsgs = null;
  const mock = await startMockOpenAi(async (_req, res, body) => {
    receivedMsgs = body.messages;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseChunk({ choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] }));
    res.end('data: [DONE]\n\n');
  });

  const abort = new AbortController();
  let adapter;
  try {
    adapter = createDirectRuntimeAdapter({
      cfg: { runtime: { engine: 'direct', baseUrl: mock.baseUrl } },
      rootDir: REPO_ROOT,
      stateDir: tmp,
      toolRegistry: { openAiTools: [], toolNames: [], resolveToolName: (n) => n, execute: async () => ({ text: '', images: [], isError: false }), close: async () => {} },
    });
    const listed = await adapter.sessions.list();
    assert.equal(listed.result.value.items.length, 1);
    assert.equal(listed.result.value.items[0].sessionId, sid);

    const muxDone = (async () => {
      for await (const env of adapter.events.mux({}, abort.signal)) {
        if (env.payload.event.type === 'turn/end') { abort.abort(); break; }
      }
    })();
    await adapter.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'continue' }] });
    await muxDone;

    const patchTool = receivedMsgs.find((m) => m.role === 'tool' && m.tool_call_id === 'orphan_1');
    assert.ok(patchTool, 'expected auto-repaired tool message for orphan_1');
    assert.ok(patchTool.content.includes('tool_interrupted_by_restart'));
  } finally {
    abort.abort();
    await adapter?.close?.();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createToolRegistry defaults Bot 2 to snowluma-gemini with bidirectional bot2 aliases', async () => {
  const emptyExt = { tools: [], execute: async () => ({ content: [], isError: false }), close: () => {} };
  const regDefault = await createToolRegistry({
    botId: 'bot2',
    includeWebSearch: false,
    externalMcpBridge: emptyExt,
  });
  try {
    assert.ok(regDefault.toolNames.includes('mcp__snowluma-gemini__qq_send_message'));
    assert.equal(
      regDefault.resolveToolName('mcp__snowluma-gemini__qq_send_message'),
      'mcp__snowluma-gemini__qq_send_message',
    );
    assert.equal(
      regDefault.resolveToolName('mcp__snowluma-bot2__qq_send_message'),
      'mcp__snowluma-gemini__qq_send_message',
    );
    assert.equal(
      regDefault.resolveToolName('qq_send_message'),
      'mcp__snowluma-gemini__qq_send_message',
    );
  } finally {
    await regDefault.close();
  }

  const regOverride = await createToolRegistry({
    botId: 'bot2',
    cfg: { socialV2: { mcpServerName: 'snowluma-bot2' } },
    includeWebSearch: false,
    externalMcpBridge: emptyExt,
  });
  try {
    assert.ok(regOverride.toolNames.includes('mcp__snowluma-bot2__qq_send_message'));
    assert.equal(
      regOverride.resolveToolName('mcp__snowluma-gemini__qq_send_message'),
      'mcp__snowluma-bot2__qq_send_message',
    );
    assert.equal(
      regOverride.resolveToolName('qq_send_message'),
      'mcp__snowluma-bot2__qq_send_message',
    );
  } finally {
    await regOverride.close();
  }
});

test('DirectAgentRuntime distinguishes step timeout (error) from external abort (aborted)', async () => {
  const tmp = makeTempDir();
  const events = [];
  const abort = new AbortController();
  let adapter;
  const mock = await startMockOpenAi((req, res) => {
    req.on('close', () => {
      try { res.end(); } catch {}
    });
    // Intentionally stall until client aborts or times out
  });
  try {
    adapter = createDirectRuntimeAdapter({
      cfg: { runtime: { engine: 'direct', baseUrl: mock.baseUrl, stepTimeoutMs: 80 } },
      rootDir: REPO_ROOT,
      stateDir: tmp,
      toolRegistry: { openAiTools: [], toolNames: [], resolveToolName: (n) => n, execute: async () => ({ text: '', images: [], isError: false }), close: async () => {} },
    });
    const created = await adapter.sessions.create({ agentPreset: 'qq-chat-v2' });
    const sid = created.result.value.sessionId;

    const muxDone = (async () => {
      for await (const env of adapter.events.mux({}, abort.signal)) {
        events.push(env.payload.event);
        if (env.payload.event.type === 'turn/end') { abort.abort(); break; }
      }
    })();

    await adapter.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'stall timeout' }] });
    await muxDone;

    const ended = events.find((e) => e.type === 'turn/end');
    assert.ok(ended);
    assert.equal(ended.data.reason.kind, 'error');
    assert.match(String(ended.data.reason.error?.message || ''), /步骤超时/);
  } finally {
    abort.abort();
    await adapter?.close?.();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const tmp2 = makeTempDir();
  const events2 = [];
  const abort2 = new AbortController();
  let adapter2;
  const mock2 = await startMockOpenAi((req, res) => {
    req.on('close', () => {
      try { res.end(); } catch {}
    });
  });
  try {
    adapter2 = createDirectRuntimeAdapter({
      cfg: { runtime: { engine: 'direct', baseUrl: mock2.baseUrl, stepTimeoutMs: 10_000 } },
      rootDir: REPO_ROOT,
      stateDir: tmp2,
      toolRegistry: { openAiTools: [], toolNames: [], resolveToolName: (n) => n, execute: async () => ({ text: '', images: [], isError: false }), close: async () => {} },
    });
    const created = await adapter2.sessions.create({ agentPreset: 'qq-chat-v2' });
    const sid = created.result.value.sessionId;

    const muxDone = (async () => {
      for await (const env of adapter2.events.mux({}, abort2.signal)) {
        events2.push(env.payload.event);
        if (env.payload.event.type === 'turn/end') { abort2.abort(); break; }
      }
    })();

    await adapter2.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'stall abort' }] });
    await new Promise((r) => setTimeout(r, 40));
    await adapter2.stopSessionWork(sid);
    await muxDone;

    const ended = events2.find((e) => e.type === 'turn/end');
    assert.ok(ended);
    assert.equal(ended.data.reason.kind, 'aborted');
  } finally {
    abort2.abort();
    await adapter2?.close?.();
    await mock2.close();
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('DirectAgentRuntime auto-strips unsupported reasoning_effort (400), passes redirect:error, and checks rollover at maxStepsPerTurn', async () => {
  const tmp = makeTempDir();
  const seenFetchOpts = [];
  const seenBodies = [];
  const rollovers = [];
  let chatCalls = 0;

  const mock = await startMockOpenAi((req, res, body) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'plain-model', context_window: 64_000 }] }));
      return;
    }
    chatCalls += 1;
    seenBodies.push(body);
    if (chatCalls === 1) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Unknown parameter: reasoning_effort' } }));
      return;
    }
    if (chatCalls === 2) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseChunk({ choices: [{ delta: { content: 'ok without effort' }, finish_reason: 'stop' }] }));
      res.end('data: [DONE]\n\n');
      return;
    }
    // Turn 2: verify reasoning_effort stays omitted
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sseChunk({
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'tc_max', type: 'function', function: { name: 'noop_tool', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 52_000, completion_tokens: 10 },
    }));
    res.end('data: [DONE]\n\n');
  });

  const wrappedFetch = (url, init = {}) => {
    seenFetchOpts.push({ url: String(url), redirect: init.redirect });
    return fetch(url, init);
  };

  const abort = new AbortController();
  let adapter;
  try {
    adapter = createDirectRuntimeAdapter({
      cfg: {
        runtime: { engine: 'direct', baseUrl: mock.baseUrl, maxStepsPerTurn: 1 },
        dsh: { provider: 'openai', model: 'plain-model', reasoningEffort: 'medium' },
      },
      rootDir: REPO_ROOT,
      stateDir: tmp,
      fetchImpl: wrappedFetch,
      toolRegistry: {
        openAiTools: [{ type: 'function', function: { name: 'noop_tool', description: 'noop', parameters: { type: 'object', properties: {} } } }],
        toolNames: ['noop_tool'],
        resolveToolName: (n) => n,
        execute: async () => ({ text: 'done', images: [], isError: false }),
        close: async () => {},
      },
      onEmergencyRollover: (sid, info) => rollovers.push({ sid, info }),
    });

    await adapter.callUnary('session.modelCatalog', {});
    const created = await adapter.sessions.create({ agentPreset: 'qq-chat-v2' });
    const sid = created.result.value.sessionId;

    let endCount = 0;
    const muxDone = (async () => {
      for await (const env of adapter.events.mux({}, abort.signal)) {
        if (env.payload.event.type === 'turn/end') {
          endCount += 1;
          if (endCount >= 2) { abort.abort(); break; }
        }
      }
    })();

    await adapter.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'turn 1' }] });
    await adapter.sessions.prompt({ sessionId: sid, content: [{ type: 'text', text: 'turn 2 max steps' }] });
    await muxDone;

    assert.equal(seenBodies[0].reasoning_effort, 'medium');
    assert.equal('reasoning_effort' in seenBodies[1], false, 'retry must omit reasoning_effort');
    assert.equal('reasoning_effort' in seenBodies[2], false, 'subsequent turn must remember skipReasoningEffort');
    assert.ok(seenFetchOpts.every((o) => o.redirect === 'error'), 'all direct fetchImpl calls must enforce redirect: error');
    assert.ok(seenFetchOpts.some((o) => o.url.endsWith('/models')));
    assert.ok(seenFetchOpts.some((o) => o.url.endsWith('/chat/completions')));
    assert.equal(rollovers.length, 1, 'maxStepsPerTurn exhaustion with pending tool calls must still trigger hard rollover');
    assert.equal(rollovers[0].info.reason, 'emergency_hard_tokens');
  } finally {
    abort.abort();
    await adapter?.close?.();
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
