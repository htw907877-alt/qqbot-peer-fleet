import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createFleetConsoleServer } from '../src/fleet-console.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ONE_BOT_TOKEN_1 = 'smoke-onebot-token-bot1-123';
const ONE_BOT_TOKEN_2 = 'smoke-onebot-token-bot2-456';
const DSH_TOKEN = 'smoke-dsh-token-123456';
const PEER_SECRET = 'smoke-peer-secret-123456';
const RESERVED_PORTS = new Set([3000, 3001, 3100, 3101, 3102, 3425]);

function getFreePort(exclude = new Set()) {
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        srv.close(() => {
          if (RESERVED_PORTS.has(port) || exclude.has(port)) attempt();
          else resolve(port);
        });
      });
    };
    attempt();
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    try {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    } catch {
      resolve();
    }
  });
}

function closeWss(wss) {
  return new Promise((resolve) => {
    if (!wss) return resolve();
    for (const client of wss.clients) {
      try { client.terminate(); } catch {}
    }
    try {
      wss.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function stopChild(child, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return resolve();
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function rmDirWithRetry(dir, attempts = 6) {
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === attempts - 1 || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(err?.code)) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  }
}

async function startMockOneBotServer() {
  const wsAuthHeaders = [];
  const wsActions = [];
  const httpPaths = [];

  const identityForAuth = (authHeader) => {
    if (String(authHeader || '').includes(ONE_BOT_TOKEN_2)) {
      return { user_id: 100000002, nickname: 'SmokeBotBeta' };
    }
    return { user_id: 100000001, nickname: 'SmokeBotAlpha' };
  };

  const httpServer = http.createServer((req, res) => {
    httpPaths.push(String(req.url || '/'));
    const id = identityForAuth(req.headers.authorization);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        status: 'ok',
        retcode: 0,
        data: { online: true, good: true, ...id },
      }));
    });
  });

  const wss = new WebSocketServer({ server: httpServer });
  wss.on('connection', (ws, req) => {
    const auth = String(req.headers.authorization || '');
    const id = identityForAuth(auth);
    wsAuthHeaders.push(auth);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      const action = String(msg?.action || '');
      const echo = msg?.echo;
      if (action) wsActions.push(action);
      let data = {};
      if (action === 'get_login_info') {
        data = id;
      } else if (action === 'get_status') {
        data = { online: true, good: true };
      }
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo }));
    });
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    wsAuthHeaders,
    wsActions,
    httpPaths,
    async close() {
      await closeWss(wss);
      await closeServer(httpServer);
    },
  };
}

async function startMockDshServer() {
  const httpServer = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, status: 'ok' }));
    });
  });
  const wss = new WebSocketServer({ server: httpServer });
  wss.on('connection', (ws) => {
    ws.on('error', () => {});
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = httpServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  return {
    port,
    async close() {
      await closeWss(wss);
      await closeServer(httpServer);
    },
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    signal: AbortSignal.timeout(4000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function makeBotConfig({ consolePort, ownerQQ, selfQQ, oneBotPort, oneBotToken, dshPort, noSnowDir, peer }) {
  return {
    consolePort,
    ownerQQ,
    snowluma: {
      selfQQ,
      wsUrl: `ws://127.0.0.1:${oneBotPort}`,
      httpUrl: `http://127.0.0.1:${oneBotPort}`,
      accessToken: oneBotToken,
      followDiscoveredEndpoint: false,
      homeDir: noSnowDir,
    },
    dsh: {
      baseUrl: `http://127.0.0.1:${dshPort}`,
      authToken: DSH_TOKEN,
      autoDiscoverPort: false,
      skipStartupPortDiscovery: true,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    },
    allow: {
      private: [],
      groups: [],
      allowAllWhenEmpty: false,
    },
    socialV2: {
      enabled: true,
      sticker: { enabled: false },
      wake: { preSleepWaitEnabled: false, preSleepWaitMs: 60000 },
      peer,
    },
    activeMemory: { enabled: false },
    offlineDiary: { enabled: false },
    sessionRollover: { enabled: false },
  };
}

function spawnBridge(configFile, stateDir, outputRing, label) {
  const child = spawn(
    process.execPath,
    [path.join('src', 'bridge.js'), '--config', configFile, '--state-dir', stateDir],
    {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env },
    },
  );
  const pushOutput = (stream, chunk) => {
    const lines = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      outputRing.push(`[${label}:${stream}] ${line}`);
      if (outputRing.length > 100) outputRing.shift();
    }
  };
  child.stdout.on('data', (c) => pushOutput('out', c));
  child.stderr.on('data', (c) => pushOutput('err', c));
  return child;
}

async function waitForBotReady(child, stateDir, port, label, outputRing, timeoutMs = 15000) {
  const tokenFile = path.join(stateDir, 'console-token');
  const baseUrl = `http://127.0.0.1:${port}`;
  let botToken = '';
  let lastStatus = null;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`${label} bridge.js exited early (code=${child.exitCode}):\n${outputRing.join('\n')}`);
    }
    if (!botToken && fs.existsSync(tokenFile)) {
      botToken = fs.readFileSync(tokenFile, 'utf8').trim();
    }
    if (botToken) {
      try {
        const r = await fetchJson(`${baseUrl}/api/status`, {
          headers: { 'x-console-token': botToken },
        });
        if (r.status === 200) {
          lastStatus = r.json;
          if (r.json?.snowluma?.connected === true) {
            return { botToken, baseUrl, status: lastStatus };
          }
        }
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${label} failed to become ready in ${timeoutMs}ms (token=${Boolean(botToken)}, connected=${lastStatus?.snowluma?.connected}):\n${outputRing.join('\n')}`);
}

async function assertBotConsoleContract({ baseUrl, botToken }) {
  const authHeaders = { 'x-console-token': botToken };

  const homeRes = await fetchJson(`${baseUrl}/`);
  assert.equal(homeRes.status, 200);
  assert.ok(String(homeRes.headers.get('content-type') || '').includes('text/html'));
  assert.ok(!homeRes.text.includes('voiceRefreshBtn'), 'stripped voiceRefreshBtn should not remain in console.html');
  assert.ok(!homeRes.text.includes('voiceSendBtn'), 'stripped voiceSendBtn should not remain in console.html');

  const unauthRes = await fetchJson(`${baseUrl}/api/status`);
  assert.equal(unauthRes.status, 401);

  const statusRes = await fetchJson(`${baseUrl}/api/status`, { headers: authHeaders });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.json?.snowluma?.connected, true);

  const rolesRes = await fetchJson(`${baseUrl}/api/roles`, { headers: authHeaders });
  assert.equal(rolesRes.status, 200);
  assert.ok(Array.isArray(rolesRes.json?.roles));
  assert.ok(rolesRes.json.roles.includes('bot-alpha'));
  assert.ok(rolesRes.json.roles.includes('bot-beta'));

  for (const endpoint of ['/api/memory/active', '/api/memory/rollover', '/api/memory/diary']) {
    const r = await fetchJson(`${baseUrl}${endpoint}`, { headers: authHeaders });
    assert.equal(r.status, 200, `${endpoint} status=${r.status}`);
    assert.equal(r.json?.ok, true, `${endpoint} body=${JSON.stringify(r.json)}`);
  }

  const sendVoiceRes = await fetchJson(`${baseUrl}/api/socialV2/send-voice`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(sendVoiceRes.status, 404);

  const voicesListRes = await fetchJson(`${baseUrl}/api/socialV2/voices`, { headers: authHeaders });
  assert.equal(voicesListRes.status, 404);
}

test('smoke-e2e: dual real bridge.js + peer coordination + fleet-console.js work end-to-end on isolated ports', { timeout: 35000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-smoke-'));
  const bot1Dir = path.join(tmpDir, 'bot1');
  const bot2Dir = path.join(tmpDir, 'bot2');
  const bot1State = path.join(bot1Dir, 'state');
  const bot2State = path.join(bot2Dir, 'state');
  const bot1CfgFile = path.join(bot1Dir, 'config.json');
  const bot2CfgFile = path.join(bot2Dir, 'config.json');
  fs.mkdirSync(bot1Dir, { recursive: true });
  fs.mkdirSync(bot2Dir, { recursive: true });

  const bot1Port = await getFreePort();
  const bot2Port = await getFreePort(new Set([bot1Port]));

  let mockOneBot = null;
  let mockDsh = null;
  let bot1Child = null;
  let bot2Child = null;
  let fleetServer = null;
  const outputRing = [];

  try {
    mockOneBot = await startMockOneBotServer();
    mockDsh = await startMockDshServer();

    const noSnowDir = path.join(tmpDir, 'no-snowluma');
    fs.writeFileSync(bot1CfgFile, JSON.stringify(makeBotConfig({
      consolePort: bot1Port,
      ownerQQ: '100000003',
      selfQQ: '100000001',
      oneBotPort: mockOneBot.port,
      oneBotToken: ONE_BOT_TOKEN_1,
      dshPort: mockDsh.port,
      noSnowDir,
      peer: {
        enabled: true,
        selfId: 'bot1',
        selfName: 'Bot-Alpha',
        peerId: 'bot2',
        peerName: 'Bot-Beta',
        peerQQ: 100000002,
        coordinatorUrl: `http://127.0.0.1:${bot1Port}`,
        peerApiUrl: `http://127.0.0.1:${bot2Port}`,
        secret: PEER_SECRET,
      },
    }), null, 2), 'utf8');

    fs.writeFileSync(bot2CfgFile, JSON.stringify(makeBotConfig({
      consolePort: bot2Port,
      ownerQQ: '100000003',
      selfQQ: '100000002',
      oneBotPort: mockOneBot.port,
      oneBotToken: ONE_BOT_TOKEN_2,
      dshPort: mockDsh.port,
      noSnowDir,
      peer: {
        enabled: true,
        selfId: 'bot2',
        selfName: 'Bot-Beta',
        peerId: 'bot1',
        peerName: 'Bot-Alpha',
        peerQQ: 100000001,
        coordinatorUrl: `http://127.0.0.1:${bot1Port}`,
        peerApiUrl: `http://127.0.0.1:${bot1Port}`,
        secret: PEER_SECRET,
      },
    }), null, 2), 'utf8');

    bot1Child = spawnBridge(bot1CfgFile, bot1State, outputRing, 'bot1');
    bot2Child = spawnBridge(bot2CfgFile, bot2State, outputRing, 'bot2');

    const [ready1, ready2] = await Promise.all([
      waitForBotReady(bot1Child, bot1State, bot1Port, 'bot1', outputRing),
      waitForBotReady(bot2Child, bot2State, bot2Port, 'bot2', outputRing),
    ]);

    assert.ok(mockOneBot.wsAuthHeaders.includes(`Bearer ${ONE_BOT_TOKEN_1}`));
    assert.ok(mockOneBot.wsAuthHeaders.includes(`Bearer ${ONE_BOT_TOKEN_2}`));
    assert.ok(mockOneBot.wsActions.filter((a) => a === 'get_login_info').length >= 2);

    await assertBotConsoleContract(ready1);
    await assertBotConsoleContract(ready2);

    // Peer coordination HTTP auth & claim contract
    const badPeer = await fetchJson(`${ready1.baseUrl}/api/peer/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-peer-secret': 'wrong-secret',
      },
      body: JSON.stringify({ sig: 'smoke-sig-1', prevSig: '', a: '100000001', b: '100000002' }),
    });
    assert.ok(badPeer.status === 401 || badPeer.status === 403, `expected 401/403 on bad peer secret, got ${badPeer.status}`);

    const goodPeer = await fetchJson(`${ready1.baseUrl}/api/peer/claim`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-peer-secret': PEER_SECRET,
      },
      body: JSON.stringify({ sig: 'smoke-sig-1', prevSig: '', a: '100000001', b: '100000002' }),
    });
    assert.equal(goodPeer.status, 200, `peer claim failed: ${JSON.stringify(goodPeer.json)}`);
    assert.equal(goodPeer.json?.ok, true);
    assert.ok(
      goodPeer.json?.firstQQ === '100000001' || goodPeer.json?.firstQQ === '100000002',
      `unexpected firstQQ: ${JSON.stringify(goodPeer.json)}`,
    );

    // Real Fleet Console monitoring both bots on ephemeral port 0
    fleetServer = createFleetConsoleServer({
      root: REPO_ROOT,
      workspaceRoot: tmpDir,
      port: 0,
      tokenFile: path.join(tmpDir, 'fleet-console-token'),
      settingsPath: path.join(tmpDir, 'no-settings.yaml'),
      proxyBaseUrl: '',
      discoverDsh: async () => ({ baseUrl: `http://127.0.0.1:${mockDsh.port}`, port: mockDsh.port, reachable: true }),
      bots: [
        {
          id: 'bot1',
          name: 'Bot-Alpha (Smoke)',
          taskName: 'PeerFleet-Smoke-1',
          configFile: bot1CfgFile,
          stateDir: bot1State,
          bmDir: path.join(tmpDir, 'bm-data-bot1'),
        },
        {
          id: 'bot2',
          name: 'Bot-Beta (Smoke)',
          taskName: 'PeerFleet-Smoke-2',
          configFile: bot2CfgFile,
          stateDir: bot2State,
          bmDir: path.join(tmpDir, 'bm-data-bot2'),
        },
      ],
    });
    const fleetInfo = await fleetServer.start();

    const fleetHome = await fetchJson(fleetInfo.url);
    assert.equal(fleetHome.status, 200);
    assert.ok(String(fleetHome.headers.get('content-type') || '').includes('text/html'));

    const fleetUnauth = await fetchJson(`${fleetInfo.url}api/fleet/overview`);
    assert.equal(fleetUnauth.status, 401);

    const fleetOverview = await fetchJson(`${fleetInfo.url}api/fleet/overview`, {
      headers: { 'x-console-token': fleetInfo.token },
    });
    assert.equal(fleetOverview.status, 200);
    assert.equal(fleetOverview.json?.ok, true);
    const b1 = (fleetOverview.json?.bots || []).find((b) => b.id === 'bot1');
    const b2 = (fleetOverview.json?.bots || []).find((b) => b.id === 'bot2');
    assert.ok(b1 && b2, `expected both bot1 & bot2 in overview: ${JSON.stringify(fleetOverview.json)}`);
    assert.equal(b1.online, true);
    assert.equal(b2.online, true);
    assert.equal(b1.snowlumaOnline, true);
    assert.equal(b2.snowlumaOnline, true);
  } finally {
    await Promise.resolve(fleetServer?.close()).catch(() => {});
    await Promise.all([stopChild(bot1Child), stopChild(bot2Child)]);
    await Promise.resolve(mockOneBot?.close()).catch(() => {});
    await Promise.resolve(mockDsh?.close()).catch(() => {});
    await rmDirWithRetry(tmpDir);
  }
});

test('smoke E2E (direct mode, zero DSH): dual bridges + peer coordination + Fleet Console', { timeout: 30000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-smoke-direct-'));
  let mockOneBot = null;
  let mockLlm = null;
  let bot1Child = null;
  let bot2Child = null;
  let fleetServer = null;

  try {
    mockOneBot = await startMockOneBotServer();
    mockLlm = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-chat', context_window: 128000 }] }));
      });
    });
    await new Promise((r, j) => { mockLlm.once('error', j); mockLlm.listen(0, '127.0.0.1', r); });
    const llmBaseUrl = `http://127.0.0.1:${mockLlm.address().port}/v1`;

    const used = new Set();
    const bot1Port = await getFreePort(used); used.add(bot1Port);
    const bot2Port = await getFreePort(used); used.add(bot2Port);
    const bot1Dir = path.join(tmpDir, 'bot1');
    const bot2Dir = path.join(tmpDir, 'bot2');
    const bot1State = path.join(bot1Dir, 'state');
    const bot2State = path.join(bot2Dir, 'state');
    const bot1CfgFile = path.join(bot1Dir, 'config.json');
    const bot2CfgFile = path.join(bot2Dir, 'config.json');
    const noSnowDir = path.join(tmpDir, 'no-snowluma');
    fs.mkdirSync(bot1Dir, { recursive: true });
    fs.mkdirSync(bot2Dir, { recursive: true });

    const writeDirectCfg = (file, { consolePort, selfQQ, token, peer }) => {
      fs.writeFileSync(file, JSON.stringify({
        consolePort,
        ownerQQ: '100000003',
        runtime: { engine: 'direct', baseUrl: llmBaseUrl, nativeMemory: true },
        snowluma: {
          selfQQ,
          wsUrl: `ws://127.0.0.1:${mockOneBot.port}`,
          httpUrl: `http://127.0.0.1:${mockOneBot.port}`,
          accessToken: token,
          followDiscoveredEndpoint: false,
          homeDir: noSnowDir,
        },
        dsh: { provider: 'openai', model: 'deepseek-chat', reasoningEffort: 'medium' },
        allow: { private: [], groups: [], allowAllWhenEmpty: false },
        socialV2: {
          enabled: true,
          sticker: { enabled: false },
          wake: { preSleepWaitEnabled: false, preSleepWaitMs: 60000 },
          peer,
        },
        memoryV2: { dir: path.join(tmpDir, `mem-${selfQQ}`, 'memory'), active: { enabled: false }, diary: { enabled: false }, rollover: { enabled: false } },
      }, null, 2), 'utf8');
    };

    writeDirectCfg(bot1CfgFile, {
      consolePort: bot1Port,
      selfQQ: '100000001',
      token: ONE_BOT_TOKEN_1,
      peer: {
        enabled: true, selfId: 'bot1', selfName: 'Bot-Alpha',
        peerId: 'bot2', peerName: 'Bot-Beta', peerQQ: 100000002,
        coordinatorUrl: `http://127.0.0.1:${bot1Port}`, peerApiUrl: `http://127.0.0.1:${bot2Port}`, secret: PEER_SECRET,
      },
    });
    writeDirectCfg(bot2CfgFile, {
      consolePort: bot2Port,
      selfQQ: '100000002',
      token: ONE_BOT_TOKEN_2,
      peer: {
        enabled: true, selfId: 'bot2', selfName: 'Bot-Beta',
        peerId: 'bot1', peerName: 'Bot-Alpha', peerQQ: 100000001,
        coordinatorUrl: `http://127.0.0.1:${bot1Port}`, peerApiUrl: `http://127.0.0.1:${bot1Port}`, secret: PEER_SECRET,
      },
    });

    bot1Child = spawn(process.execPath, [path.join('src', 'bridge.js'), '--config', bot1CfgFile, '--state-dir', bot1State], {
      cwd: REPO_ROOT, stdio: 'ignore', windowsHide: true,
    });
    bot2Child = spawn(process.execPath, [path.join('src', 'bridge.js'), '--config', bot2CfgFile, '--state-dir', bot2State], {
      cwd: REPO_ROOT, stdio: 'ignore', windowsHide: true,
    });

    const waitReady = async (child, stateDir, port) => {
      const tokFile = path.join(stateDir, 'console-token');
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new Error(`direct bridge exited early: ${child.exitCode}`);
        if (fs.existsSync(tokFile)) {
          const tok = fs.readFileSync(tokFile, 'utf8').trim();
          if (tok) {
            const r = await fetchJson(`http://127.0.0.1:${port}/api/status`, { headers: { 'x-console-token': tok } }).catch(() => null);
            if (r?.status === 200 && r.json?.dshReady === true && r.json?.snowluma?.connected === true) {
              return { tok, status: r.json };
            }
          }
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      throw new Error(`direct bridge on :${port} did not become ready`);
    };

    const [r1, r2] = await Promise.all([
      waitReady(bot1Child, bot1State, bot1Port),
      waitReady(bot2Child, bot2State, bot2Port),
    ]);
    assert.equal(r1.status.runtimeEngine, 'direct');
    assert.equal(r2.status.runtimeEngine, 'direct');
    assert.equal(r1.status.runtimeReady, true);

    const claim = await fetchJson(`http://127.0.0.1:${bot1Port}/api/peer/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-peer-secret': PEER_SECRET },
      body: JSON.stringify({ key: 'group:200000001', messageId: 'direct-m1', selfQQ: 100000001, peerQQ: 100000002 }),
    });
    assert.equal(claim.status, 200);
    assert.equal(claim.json?.ok, true);

    fleetServer = createFleetConsoleServer({
      root: REPO_ROOT,
      workspaceRoot: tmpDir,
      port: 0,
      tokenFile: path.join(tmpDir, 'fleet-console-token'),
      settingsPath: path.join(tmpDir, 'no-settings.yaml'),
      proxyBaseUrl: '',
      discoverDsh: async () => { throw new Error('should not scan DSH when all bots run direct'); },
      bots: [
        { id: 'bot1', name: 'Bot-Alpha', configFile: bot1CfgFile, stateDir: bot1State, bmDir: path.join(tmpDir, 'bm1') },
        { id: 'bot2', name: 'Bot-Beta', configFile: bot2CfgFile, stateDir: bot2State, bmDir: path.join(tmpDir, 'bm2') },
      ],
    });
    const fleetInfo = await fleetServer.start();
    const overview = await fetchJson(`${fleetInfo.url}api/fleet/overview`, {
      headers: { 'x-console-token': fleetInfo.token },
    });
    assert.equal(overview.status, 200);
    assert.equal(overview.json?.infra?.dsh?.source, 'direct-decoupled');
    assert.equal(overview.json.bots.every((b) => b.runtimeEngine === 'direct' && b.dshReady === true), true);
  } finally {
    await Promise.resolve(fleetServer?.close()).catch(() => {});
    await Promise.all([stopChild(bot1Child), stopChild(bot2Child)]);
    await Promise.resolve(mockOneBot?.close()).catch(() => {});
    await new Promise((r) => (mockLlm ? mockLlm.close(() => r()) : r()));
    await rmDirWithRetry(tmpDir);
  }
});
