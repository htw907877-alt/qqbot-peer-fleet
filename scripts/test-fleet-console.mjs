import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createFleetConsoleServer } from '../src/fleet-console.js';

function createFixtureRoot() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-fleet-console-'));
  const root = path.join(tmp, 'qq-bridge');
  const publicDir = path.join(root, 'public');
  fs.mkdirSync(publicDir, { recursive: true });
  fs.copyFileSync(new URL('../public/fleet-console.html', import.meta.url), path.join(publicDir, 'fleet-console.html'));
  fs.copyFileSync(new URL('../public/fleet-console.js', import.meta.url), path.join(publicDir, 'fleet-console.js'));

  const bot1State = path.join(root, 'state');
  const bot2State = path.join(root, 'bots', 'gemini', 'state');
  const bm1 = path.join(tmp, 'bm-data-qq');
  const bm2 = path.join(tmp, 'bm-data-gemini');
  fs.mkdirSync(path.join(bm1, 'qq-bond'), { recursive: true });
  fs.mkdirSync(path.join(bm2, 'gemini-bond'), { recursive: true });
  fs.mkdirSync(bot1State, { recursive: true });
  fs.mkdirSync(bot2State, { recursive: true });

  const bot1Cfg = path.join(root, 'config.json');
  const bot2Cfg = path.join(root, 'bots', 'gemini', 'config.json');
  fs.writeFileSync(bot1Cfg, JSON.stringify({
    consolePort: 0,
    agentPreset: 'qq-chat',
    snowluma: { selfQQ: '100000003', accessToken: 'secret-sl-token-1' },
    dsh: {
      provider: 'openai-compat',
      model: 'auto/deepseek-v4.1-flash',
      reasoningEffort: 'high',
      fallbackChain: ['openai-compat/auto/deepseek-v4.1-flash'],
    },
  }, null, 2));
  fs.writeFileSync(bot2Cfg, JSON.stringify({
    consolePort: 39999,
    agentPreset: 'qq-chat-gemini',
    snowluma: { selfQQ: '100000002', accessToken: 'secret-sl-token-2' },
    dsh: {
      provider: 'openai-compat',
      model: 'ai-studio/gemini-3.8-flash',
      reasoningEffort: 'low',
      fallbackChain: ['openai-compat/ai-studio/gemini-3.8-flash', 'openai-compat/auto/deepseek-v4.1-flash'],
    },
  }, null, 2));

  fs.writeFileSync(path.join(bot1State, 'console-token'), 'bot1-local-token\n');
  fs.writeFileSync(path.join(bot2State, 'console-token'), 'bot2-local-token\n');
  fs.writeFileSync(path.join(bot2State, 'bridge.log'), [
    '11:26:10 [bridge] 正常启动',
    '11:26:20 [bridge] Bearer should-be-redacted-12345 failed with 429 quota exceeded',
    '11:27:25 [bridge] 连接 DSH 事件流…',
  ].join('\n'));
  fs.writeFileSync(path.join(bot2State, 'qq-activity.log'), '[11:20:00] private:100000001 已标记已读\n');
  fs.writeFileSync(path.join(bot2State, 'token-usage.jsonl'), JSON.stringify({
    k: 'turn', t: Date.now() - 1000, key: 'private:100000001',
    b: { cacheMiss: 1200, cacheHit: 50000, output: 120, reasoning: 0 },
  }) + '\n');
  fs.writeFileSync(path.join(bm2, 'gemini-bond', 'daily-note.md'), '# 约定\n今天记住主人喜欢喝乌龙茶。\n');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'top-secret-outside-bm');

  const settingsPath = path.join(tmp, 'settings.yaml');
  fs.writeFileSync(settingsPath, `
llm-pi-ai:
  providers:
    openai-compat:
      displayName: Proxy
      models:
        - id: auto/deepseek-v4.1-flash
          name: DeepSeek V4.1 Flash
          reasoningEfforts:
            low: low
            high: high
        - id: ai-studio/gemini-3.8-flash
          name: Gemini 3.8 Flash
          reasoningEfforts:
            low: low
            high: high
        - id: auto/kimi-k3.1-pro
          name: Kimi K3.1 Pro
          reasoningEfforts:
            low: low
            high: high
            max: max
        - id: provider-a/fast-flash
          name: Fast Flash
          reasoningEfforts:
            high: high
`);

  return {
    tmp,
    root,
    publicDir,
    settingsPath,
    bot1Cfg,
    bot2Cfg,
    bot1State,
    bot2State,
    bm1,
    bm2,
  };
}

test('fleet-console enforces Host/CSRF/token security and supports offline/online switching, logs, diaries, and power', async () => {
  const fx = createFixtureRoot();
  const pushedToBot1 = [];
  const powerCalls = [];

  // Mock an online Bot 1 console server to verify live hot-reload forwarding.
  const mockBot1 = http.createServer(async (req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode: 'reserved2', dshReady: true }));
      return;
    }
    if (req.url === '/api/dsh/model' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ provider: 'openai-compat', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' }));
      return;
    }
    if (req.url === '/api/dsh/model' && req.method === 'POST') {
      assert.equal(req.headers['x-console-token'], 'bot1-local-token');
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      pushedToBot1.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...body }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => mockBot1.listen(0, '127.0.0.1', resolve));
  const mockBot1Port = mockBot1.address().port;
  const bot1Json = JSON.parse(fs.readFileSync(fx.bot1Cfg, 'utf8'));
  bot1Json.consolePort = mockBot1Port;
  fs.writeFileSync(fx.bot1Cfg, JSON.stringify(bot1Json, null, 2));

  const fc = createFleetConsoleServer({
    port: 0,
    root: fx.root,
    publicDir: fx.publicDir,
    settingsPath: fx.settingsPath,
    token: 'fleet-test-token-12345678901234567890',
    proxyBaseUrl: '',
    discoverDsh: async () => ({ port: null, baseUrl: null, source: 'not-found' }),
    powerRunner: async (bot, action) => {
      powerCalls.push({ botId: bot.id, action });
      return { ok: true, action, running: action !== 'stop' };
    },
    bots: [
      { id: 'bot1', name: 'Bot-Alpha', taskName: 'QQBot-4-Bridge', configFile: fx.bot1Cfg, stateDir: fx.bot1State, bmDir: fx.bm1 },
      { id: 'bot2', name: 'Bot-Beta', taskName: 'QQBot-12-Bridge-Gemini', configFile: fx.bot2Cfg, stateDir: fx.bot2State, bmDir: fx.bm2 },
    ],
  });

  try {
    const info = await fc.start();
    const base = `http://127.0.0.1:${info.port}`;
    const auth = { 'x-console-token': info.token };

    // 1. Static UI loads and rejects unauthorized API calls
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /QQ 双 Bot 统一控制台/);

    const unauth = await fetch(`${base}/api/fleet/overview`);
    assert.equal(unauth.status, 401);

    // 2. Host & Origin validation
    const badHost = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: info.port, path: '/api/fleet/overview', headers: { Host: 'evil.example:3102', ...auth } }, (res) => resolve(res.statusCode));
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHost, 403);

    const badOrigin = await fetch(`${base}/api/fleet/bot/power`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', origin: 'https://evil.example' },
      body: JSON.stringify({ botId: 'bot2', action: 'start' }),
    });
    assert.equal(badOrigin.status, 403);

    // 3. Overview & Catalog
    const ov = await (await fetch(`${base}/api/fleet/overview`, { headers: auth })).json();
    assert.equal(ov.ok, true);
    assert.equal(ov.bots.length, 2);
    assert.equal(ov.bots[0].online, true);
    assert.equal(ov.bots[1].online, false);
    assert.equal(ov.bots[1].tokenUsage.turns24h, 1);
    assert.equal(ov.bots[1].logsMeta.diaryCount, 1);
    assert.ok(!JSON.stringify(ov).includes('secret-sl-token'));

    const cat = await (await fetch(`${base}/api/fleet/catalog`, { headers: auth })).json();
    assert.equal(cat.ok, true);
    assert.ok(cat.providers.some((p) => p.id === 'openai-compat' && p.models.length >= 4));
    const hy4 = cat.providers.find((p) => p.id === 'openai-compat')?.models.find((m) => m.id === 'provider-a/fast-flash');
    assert.deepEqual(hy4?.efforts, ['high']);

    // 3b. Reject unsupported effort for a model with declared efforts
    const badEffort = await fetch(`${base}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ botId: 'bot2', provider: 'openai-compat', model: 'provider-a/fast-flash', reasoningEffort: 'max' }),
    });
    assert.equal(badEffort.status, 400);
    const badEffortBody = await badEffort.json();
    assert.match(badEffortBody.error, /不支持思考强度/);

    // 4. Switch offline Bot 2 model channel -> persists to config.json cleanly
    const sw2 = await (await fetch(`${base}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        botId: 'bot2',
        provider: 'openai-compat',
        model: 'auto/kimi-k3.1-pro',
        reasoningEffort: 'low',
        fallbackChain: ['openai-compat/auto/kimi-k3.1-pro', 'openai-compat/auto/deepseek-v4.1-flash'],
      }),
    })).json();
    assert.equal(sw2.ok, true);
    assert.equal(sw2.appliedLive, false);
    const saved2 = JSON.parse(fs.readFileSync(fx.bot2Cfg, 'utf8'));
    assert.equal(saved2.dsh.model, 'auto/kimi-k3.1-pro');
    assert.deepEqual(saved2.dsh.fallbackChain, ['openai-compat/auto/kimi-k3.1-pro', 'openai-compat/auto/deepseek-v4.1-flash']);

    // 5. Switch online Bot 1 model channel -> persists AND pushes live via /api/dsh/model
    const sw1 = await (await fetch(`${base}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ botId: 'bot1', provider: 'openai-compat', model: 'auto/kimi-k3.1-pro', reasoningEffort: 'low' }),
    })).json();
    assert.equal(sw1.ok, true);
    assert.equal(sw1.appliedLive, true);
    assert.equal(pushedToBot1.length, 1);
    assert.equal(pushedToBot1[0].model, 'auto/kimi-k3.1-pro');

    // 6. Logs (with redaction + warn filter), activity logs, and diaries (with path traversal guard)
    const bridgeLogs = await (await fetch(`${base}/api/fleet/bot/logs?botId=bot2&kind=bridge&level=warn`, { headers: auth })).json();
    assert.equal(bridgeLogs.lines.length, 1);
    assert.ok(!bridgeLogs.lines[0].includes('should-be-redacted-12345'));
    assert.match(bridgeLogs.lines[0], /Bearer \*\*\*/);

    const diaries = await (await fetch(`${base}/api/fleet/bot/logs?botId=bot2&kind=diaries`, { headers: auth })).json();
    assert.equal(diaries.notes.length, 1);
    assert.equal(diaries.notes[0].path, 'gemini-bond/daily-note.md');

    const note = await (await fetch(`${base}/api/fleet/bot/logs?botId=bot2&kind=diary&path=${encodeURIComponent('gemini-bond/daily-note.md')}`, { headers: auth })).json();
    assert.match(note.note.content, /乌龙茶/);

    const traversal = await fetch(`${base}/api/fleet/bot/logs?botId=bot2&kind=diary&path=${encodeURIComponent('../../secret.txt')}`, { headers: auth });
    assert.equal(traversal.status, 400);

    // 7. Power control
    const pwr = await (await fetch(`${base}/api/fleet/bot/power`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ botId: 'bot2', action: 'restart' }),
    })).json();
    assert.equal(pwr.ok, true);
    assert.deepEqual(powerCalls, [{ botId: 'bot2', action: 'restart' }]);
  } finally {
    await fc.close();
    await new Promise((resolve) => mockBot1.close(resolve));
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('fleet-console isolates openai-compat vs anthropic-compat, blocks mismatched switches, and exposes runtime mismatch', async () => {
  const fx = createFixtureRoot();
  // Add anthropic-compat to settings.yaml and simulate Bot 2 having a broken openai-compat + provider-b config
  fs.appendFileSync(fx.settingsPath, `    anthropic-compat:
      displayName: Anthropic Compat
      models:
        - id: provider-b/glm-flash
          name: GLM Flash · Provider B
          reasoningEfforts:
            low: low
            high: high
            max: max
`);
  const b2Cfg = JSON.parse(fs.readFileSync(fx.bot2Cfg, 'utf8'));
  b2Cfg.dsh.provider = 'openai-compat';
  b2Cfg.dsh.model = 'provider-b/glm-flash';
  b2Cfg.dsh.reasoningEffort = 'max';
  fs.writeFileSync(fx.bot2Cfg, JSON.stringify(b2Cfg, null, 2));
  fs.writeFileSync(path.join(fx.bot2State, 'token-usage.jsonl'), [
    JSON.stringify({
      k: 'turn', t: Date.now() - 2000, key: 'private:100000001',
      provider: 'openai-compat', model: 'provider-a/fast-flash',
      b: { cacheMiss: 1000, cacheHit: 50000, output: 80, reasoning: 0 },
    }),
    JSON.stringify({
      k: 'turn', t: Date.now() - 1000, key: 'internal:黑话学习',
      provider: 'openai-compat', model: 'auto/deepseek-v4.1-flash',
      b: { cacheMiss: 500, cacheHit: 0, output: 40, reasoning: 0 },
    }),
  ].join('\n') + '\n');

  // Mock live Proxy /v1/models exposing both OpenAI and Anthropic models + an unregistered model
  const mockProxy = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        data: [
          { id: 'provider-a/fast-flash', label: 'Fast Flash · Provider A', reasoning: true, reasoning_levels: ['high'], native_endpoints: ['/v1/chat/completions'] },
          { id: 'provider-b/glm-flash', label: 'GLM Flash · Provider B', reasoning: true, reasoning_levels: ['low', 'high', 'max'], native_endpoints: ['/v1/messages'] },
          { id: 'unregistered/ghost-model', label: 'Ghost', reasoning: true, reasoning_levels: ['high'], native_endpoints: ['/v1/chat/completions'] },
        ],
      }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => mockProxy.listen(0, '127.0.0.1', resolve));
  const proxyPort = mockProxy.address().port;

  // Mock online Bot 2 reporting selectModel failure
  const mockBot2 = http.createServer(async (req, res) => {
    if (req.url === '/api/status') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode: 'reserved2', dshReady: true }));
      return;
    }
    if (req.url === '/api/dsh/model' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        provider: 'openai-compat',
        model: 'provider-b/glm-flash',
        reasoningEffort: 'max',
        lastModelApply: {
          ok: false,
          requestedProvider: 'openai-compat',
          requestedModel: 'provider-b/glm-flash',
          appliedProvider: 'openai-compat',
          appliedModel: 'provider-a/fast-flash',
          error: 'session.selectModel failed: session/model-unavailable',
          at: Date.now(),
        },
      }));
      return;
    }
    if (req.url === '/api/dsh/model' && req.method === 'POST') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...body }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => mockBot2.listen(0, '127.0.0.1', resolve));
  const mockBot2Port = mockBot2.address().port;
  b2Cfg.consolePort = mockBot2Port;
  fs.writeFileSync(fx.bot2Cfg, JSON.stringify(b2Cfg, null, 2));

  const fc = createFleetConsoleServer({
    port: 0,
    root: fx.root,
    publicDir: fx.publicDir,
    settingsPath: fx.settingsPath,
    token: 'fleet-test-token-22345678901234567890',
    proxyBaseUrl: `http://127.0.0.1:${proxyPort}`,
    discoverDsh: async () => ({ port: null, baseUrl: null, source: 'not-found' }),
    bots: [
      { id: 'bot1', name: 'Bot-Alpha', taskName: 'QQBot-4-Bridge', configFile: fx.bot1Cfg, stateDir: fx.bot1State, bmDir: fx.bm1 },
      { id: 'bot2', name: 'Bot-Beta', taskName: 'QQBot-12-Bridge-Gemini', configFile: fx.bot2Cfg, stateDir: fx.bot2State, bmDir: fx.bm2 },
    ],
  });

  try {
    const info = await fc.start();
    const base = `http://127.0.0.1:${info.port}`;
    const auth = { 'x-console-token': info.token };

    // 1. Catalog strictly keeps provider-b/* in anthropic-compat, never leaks it or ghost model into openai-compat
    const cat = await (await fetch(`${base}/api/fleet/catalog`, { headers: auth })).json();
    const openaiProv = cat.providers.find((p) => p.id === 'openai-compat');
    const anthropicProv = cat.providers.find((p) => p.id === 'anthropic-compat');
    assert.ok(openaiProv && anthropicProv);
    assert.equal(openaiProv.models.some((m) => m.id === 'provider-b/glm-flash'), false);
    assert.equal(openaiProv.models.some((m) => m.id === 'unregistered/ghost-model'), false);
    const glm = anthropicProv.models.find((m) => m.id === 'provider-b/glm-flash');
    assert.ok(glm);
    assert.deepEqual(glm.efforts, ['low', 'high', 'max']);

    // 2. Overview detects configInvalid + suggestedProviders + actualProvider/actualModel + selectError
    const ov = await (await fetch(`${base}/api/fleet/overview`, { headers: auth })).json();
    const bot2 = ov.bots.find((b) => b.id === 'bot2');
    assert.equal(bot2.dsh.configInvalid, true);
    assert.deepEqual(bot2.dsh.suggestedProviders, ['anthropic-compat']);
    assert.equal(bot2.dsh.actualProvider, 'openai-compat');
    assert.equal(bot2.dsh.actualModel, 'provider-a/fast-flash');
    assert.match(bot2.dsh.selectError, /model-unavailable/);
    assert.equal(bot2.dsh.mismatch, true);

    // 3. Reject switching to openai-compat + provider-b/glm-flash with actionable 400 error
    const badSwitch = await fetch(`${base}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ botId: 'bot2', provider: 'openai-compat', model: 'provider-b/glm-flash', reasoningEffort: 'max' }),
    });
    assert.equal(badSwitch.status, 400);
    const badBody = await badSwitch.json();
    assert.match(badBody.error, /anthropic-compat/);

    // 4. Reject mismatched fallbackChain entry
    const badFb = await fetch(`${base}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        botId: 'bot2',
        provider: 'anthropic-compat',
        model: 'provider-b/glm-flash',
        reasoningEffort: 'max',
        fallbackChain: ['openai-compat/provider-b/glm-flash'],
      }),
    });
    assert.equal(badFb.status, 400);
    assert.match((await badFb.json()).error, /anthropic-compat\/provider-b\/glm-flash/);

    // 5. Accept correct provider anthropic-compat + provider-b/glm-flash
    const okSwitch = await fetch(`${base}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        botId: 'bot2',
        provider: 'anthropic-compat',
        model: 'provider-b/glm-flash',
        reasoningEffort: 'max',
        fallbackChain: ['anthropic-compat/provider-b/glm-flash', 'openai-compat/auto/deepseek-v4.1-flash'],
      }),
    });
    assert.equal(okSwitch.status, 200);
    const okBody = await okSwitch.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.appliedLive, true);
    const saved = JSON.parse(fs.readFileSync(fx.bot2Cfg, 'utf8'));
    assert.equal(saved.dsh.provider, 'anthropic-compat');
    assert.equal(saved.dsh.model, 'provider-b/glm-flash');
    assert.equal(saved.dsh.reasoningEffort, 'max');
  } finally {
    await fc.close();
    await new Promise((resolve) => mockProxy.close(resolve));
    await new Promise((resolve) => mockBot2.close(resolve));
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('qq-fleet-console DSH plugin apply/dispose starts and cleanly stops without throwing on port conflict', async () => {
  const { apply } = await import('../plugins/qq-fleet-console/index.mjs');
  const disposeCallbacks = [];
  const fakeCtx = { on(ev, fn) { if (ev === 'dispose') disposeCallbacks.push(fn); } };
  // Use ephemeral port 0 so test never collides with live 3102
  const dispose = apply(fakeCtx, { port: 0 });
  assert.equal(typeof dispose, 'function');
  await new Promise((r) => setTimeout(r, 150));
  dispose();
  await new Promise((r) => setTimeout(r, 80));
});

test('fleet-console keeps Proxy and ProxyExtra opt-in (configured=false by default)', async () => {
  const fx = createFixtureRoot();
  const fc = createFleetConsoleServer({
    port: 0,
    root: fx.root,
    publicDir: fx.publicDir,
    settingsPath: fx.settingsPath,
    token: 'fleet-optin-token-12345678901234567890',
    discoverDsh: async () => ({ port: null, baseUrl: null, source: 'not-found' }),
    bots: [
      { id: 'bot1', name: 'Bot-Alpha', configFile: fx.bot1Cfg, stateDir: fx.bot1State, bmDir: fx.bm1 },
      { id: 'bot2', name: 'Bot-Beta', configFile: fx.bot2Cfg, stateDir: fx.bot2State, bmDir: fx.bm2 },
    ],
  });
  try {
    const info = await fc.start();
    const ov = await (await fetch(`http://127.0.0.1:${info.port}/api/fleet/overview`, {
      headers: { 'x-console-token': info.token },
    })).json();
    assert.equal(ov.ok, true);
    assert.equal(ov.infra.proxy.configured, false);
    assert.equal(ov.infra.proxy.online, false);
  } finally {
    await fc.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('fleet-console real runBotPower calls POST /api/shutdown with bot console token', async () => {
  const fx = createFixtureRoot();
  let shutdownCalled = false;
  let receivedToken = '';
  const mockBot1 = http.createServer((req, res) => {
    if (req.url === '/api/shutdown' && req.method === 'POST') {
      shutdownCalled = true;
      receivedToken = String(req.headers['x-console-token'] || '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      setTimeout(() => mockBot1.close(), 30);
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((resolve) => mockBot1.listen(0, '127.0.0.1', resolve));
  const bot1Json = JSON.parse(fs.readFileSync(fx.bot1Cfg, 'utf8'));
  bot1Json.consolePort = mockBot1.address().port;
  fs.writeFileSync(fx.bot1Cfg, JSON.stringify(bot1Json, null, 2));

  const fc = createFleetConsoleServer({
    port: 0,
    root: fx.root,
    publicDir: fx.publicDir,
    settingsPath: fx.settingsPath,
    token: 'fleet-shutdown-token-123456789012345',
    discoverDsh: async () => ({ port: null, baseUrl: null, source: 'not-found' }),
    bots: [
      { id: 'bot1', name: 'Bot-Alpha', configFile: fx.bot1Cfg, stateDir: fx.bot1State, bmDir: fx.bm1 },
      { id: 'bot2', name: 'Bot-Beta', configFile: fx.bot2Cfg, stateDir: fx.bot2State, bmDir: fx.bm2 },
    ],
  });
  try {
    const info = await fc.start();
    const res = await fetch(`http://127.0.0.1:${info.port}/api/fleet/bot/power`, {
      method: 'POST',
      headers: { 'x-console-token': info.token, 'content-type': 'application/json' },
      body: JSON.stringify({ botId: 'bot1', action: 'stop' }),
    });
    assert.equal(res.status, 200);
    assert.equal(shutdownCalled, true, 'runBotPower must invoke POST /api/shutdown');
    assert.equal(receivedToken, 'bot1-local-token', 'runBotPower must pass bot object to readBotConsoleToken');
  } finally {
    await fc.close();
    try { mockBot1.close(); } catch {}
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});

test('fleet-console allows Direct bot hot-switch with unlisted model, off effort, and fallbackChain even when DSH settings.yaml exists', async () => {
  const fx = createFixtureRoot();
  const bot1Json = JSON.parse(fs.readFileSync(fx.bot1Cfg, 'utf8'));
  bot1Json.runtime = { engine: 'direct', baseUrl: 'http://127.0.0.1:1/v1' };
  bot1Json.dsh = { provider: 'openai', model: 'initial-model', reasoningEffort: 'medium' };
  fs.writeFileSync(fx.bot1Cfg, JSON.stringify(bot1Json, null, 2));

  // Add a colliding provider named "openai" in DSH settings.yaml with a different model list
  fs.writeFileSync(fx.settingsPath, [
    'llm-pi:',
    '  providers:',
    '    - id: openai',
    '      displayName: DSH OpenAI',
    '      models:',
    '        - id: dsh-only-model',
    '          name: DSH Only Model',
  ].join('\n'), 'utf8');

  const fc = createFleetConsoleServer({
    port: 0,
    root: fx.root,
    publicDir: fx.publicDir,
    settingsPath: fx.settingsPath,
    token: 'fleet-direct-token-123456789012345678',
    discoverDsh: async () => ({ port: null, baseUrl: null, source: 'not-found' }),
    bots: [
      { id: 'bot1', name: 'Bot-Alpha', configFile: fx.bot1Cfg, stateDir: fx.bot1State, bmDir: fx.bm1 },
      { id: 'bot2', name: 'Bot-Beta', configFile: fx.bot2Cfg, stateDir: fx.bot2State, bmDir: fx.bm2 },
    ],
  });
  try {
    const info = await fc.start();
    const res = await fetch(`http://127.0.0.1:${info.port}/api/fleet/bot/model`, {
      method: 'POST',
      headers: { 'x-console-token': info.token, 'content-type': 'application/json' },
      body: JSON.stringify({
        botId: 'bot1',
        provider: 'openai',
        model: 'unlisted-custom-model',
        reasoningEffort: 'off',
        fallbackChain: ['openai/backup-model'],
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);

    const saved = JSON.parse(fs.readFileSync(fx.bot1Cfg, 'utf8'));
    assert.equal(saved.dsh.provider, 'openai');
    assert.equal(saved.dsh.model, 'unlisted-custom-model');
    assert.equal(saved.dsh.reasoningEffort, 'off');
    assert.deepEqual(saved.dsh.fallbackChain, ['openai/backup-model']);
  } finally {
    await fc.close();
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }
});
