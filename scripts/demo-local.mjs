#!/usr/bin/env node
// Safe local interactive sandbox for peer-fleet.
// Starts Mock OneBot v11 + Mock DSH + real Bot 1 bridge + real Bot 2 bridge + Fleet Console
// using isolated temp directories and safe ports (default 3200 / 3201 / 3202, auto-fallback).
// Never logs into QQ and never touches production qq-bridge or ports 3100/3101/3102.
//
// Usage:
//   npm run demo:local             # keep running until Ctrl+C
//   node scripts/demo-local.mjs --smoke-exit  # verify all 3 consoles return 200 and exit cleanly

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { createFleetConsoleServer } from '../src/fleet-console.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SMOKE_EXIT = process.argv.includes('--smoke-exit');
const RESERVED_PORTS = new Set([3000, 3001, 3100, 3101, 3102, 3425]);
const TOKEN_1 = `demo-bot1-${crypto.randomBytes(12).toString('hex')}`;
const TOKEN_2 = `demo-bot2-${crypto.randomBytes(12).toString('hex')}`;
const DSH_TOKEN = `demo-dsh-${crypto.randomBytes(12).toString('hex')}`;
const PEER_SECRET = crypto.randomBytes(16).toString('hex');

function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function pickPort(preferred, exclude = new Set()) {
  if (!RESERVED_PORTS.has(preferred) && !exclude.has(preferred) && await canBind(preferred)) {
    return preferred;
  }
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const srv = net.createServer();
      srv.unref();
      srv.once('error', reject);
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
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch {
      resolve();
    }
  });
}

function closeWss(wss) {
  return new Promise((resolve) => {
    if (!wss) return resolve();
    for (const c of wss.clients) {
      try { c.terminate(); } catch {}
    }
    try { wss.close(() => resolve()); } catch { resolve(); }
  });
}

async function stopChild(child, opts = {}, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', () => resolve(true));
  });
  if (opts?.consolePort && opts?.stateDir) {
    try {
      const tokFile = path.join(opts.stateDir, 'console-token');
      const token = fs.existsSync(tokFile) ? fs.readFileSync(tokFile, 'utf8').trim() : '';
      if (token) {
        fetch(`http://127.0.0.1:${opts.consolePort}/api/shutdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-console-token': token },
          body: '{}',
          signal: AbortSignal.timeout(1500),
        }).catch(() => {});
        const exitedGracefully = await Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(() => r(false), 1800)),
        ]);
        if (exitedGracefully) return;
      }
    } catch {}
  }
  await new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    timer.unref?.();
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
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

async function startMockOneBot() {
  const idFor = (auth) => (String(auth || '').includes(TOKEN_2)
    ? { user_id: 100000002, nickname: 'DemoBotBeta' }
    : { user_id: 100000001, nickname: 'DemoBotAlpha' });
  const srv = http.createServer((req, res) => {
    const id = idFor(req.headers.authorization);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true, ...id } }));
    });
  });
  const wss = new WebSocketServer({ server: srv });
  wss.on('connection', (ws, req) => {
    const id = idFor(req.headers.authorization);
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
      const data = msg?.action === 'get_login_info'
        ? id
        : (msg?.action === 'get_status' ? { online: true, good: true } : {});
      ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: msg?.echo }));
    });
  });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  return {
    port: srv.address().port,
    async close() { await closeWss(wss); await closeServer(srv); },
  };
}

async function startMockDsh() {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, status: 'ok' }));
    });
  });
  const wss = new WebSocketServer({ server: srv });
  wss.on('connection', (ws) => { ws.on('error', () => {}); });
  await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(0, '127.0.0.1', resolve); });
  return {
    port: srv.address().port,
    async close() { await closeWss(wss); await closeServer(srv); },
  };
}

async function waitForBot(child, stateDir, port, label, timeoutMs = 15000) {
  const tokenFile = path.join(stateDir, 'console-token');
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${label} exited early (code=${child.exitCode})`);
    if (fs.existsSync(tokenFile)) {
      const token = fs.readFileSync(tokenFile, 'utf8').trim();
      if (token) {
        try {
          const r = await fetch(`${url}api/status`, {
            headers: { 'x-console-token': token },
            signal: AbortSignal.timeout(2000),
          });
          if (r.status === 200) {
            const j = await r.json();
            if (j?.snowluma?.connected === true) return { url, token };
          }
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${label} did not become ready within ${timeoutMs}ms`);
}

function writeDemoConfig(file, { consolePort, selfQQ, oneBotPort, oneBotToken, dshPort, noSnowDir, peer }) {
  fs.writeFileSync(file, JSON.stringify({
    consolePort,
    ownerQQ: '100000003',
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
      provider: 'openai',
      model: 'deepseek-chat',
    },
    allow: { private: [], groups: [], allowAllWhenEmpty: false },
    socialV2: {
      enabled: true,
      sticker: { enabled: false },
      wake: { preSleepWaitEnabled: false, preSleepWaitMs: 60000 },
      peer,
    },
    activeMemory: { enabled: false },
    offlineDiary: { enabled: false },
    sessionRollover: { enabled: false },
  }, null, 2), 'utf8');
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-demo-'));
let mockOneBot = null;
let mockDsh = null;
let bot1Child = null;
let bot2Child = null;
let bot1Meta = {};
let bot2Meta = {};
let fleetServer = null;
let cleaned = false;

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await Promise.resolve(fleetServer?.close()).catch(() => {});
  await Promise.all([stopChild(bot1Child, bot1Meta), stopChild(bot2Child, bot2Meta)]);
  await Promise.resolve(mockOneBot?.close()).catch(() => {});
  await Promise.resolve(mockDsh?.close()).catch(() => {});
  await rmDirWithRetry(tmpDir);
}

try {
  const used = new Set();
  const bot1Port = await pickPort(3200, used); used.add(bot1Port);
  const bot2Port = await pickPort(3201, used); used.add(bot2Port);
  const fleetPort = await pickPort(3202, used); used.add(fleetPort);

  mockOneBot = await startMockOneBot();
  mockDsh = await startMockDsh();

  const bot1Dir = path.join(tmpDir, 'bot1');
  const bot2Dir = path.join(tmpDir, 'bot2');
  const bot1State = path.join(bot1Dir, 'state');
  const bot2State = path.join(bot2Dir, 'state');
  const bot1Cfg = path.join(bot1Dir, 'config.json');
  const bot2Cfg = path.join(bot2Dir, 'config.json');
  const noSnowDir = path.join(tmpDir, 'no-snowluma');
  fs.mkdirSync(bot1Dir, { recursive: true });
  fs.mkdirSync(bot2Dir, { recursive: true });

  writeDemoConfig(bot1Cfg, {
    consolePort: bot1Port,
    selfQQ: '100000001',
    oneBotPort: mockOneBot.port,
    oneBotToken: TOKEN_1,
    dshPort: mockDsh.port,
    noSnowDir,
    peer: {
      enabled: true, selfId: 'bot1', selfName: 'Bot-Alpha',
      peerId: 'bot2', peerName: 'Bot-Beta', peerQQ: 100000002,
      coordinatorUrl: `http://127.0.0.1:${bot1Port}`, peerApiUrl: `http://127.0.0.1:${bot2Port}`, secret: PEER_SECRET,
    },
  });
  writeDemoConfig(bot2Cfg, {
    consolePort: bot2Port,
    selfQQ: '100000002',
    oneBotPort: mockOneBot.port,
    oneBotToken: TOKEN_2,
    dshPort: mockDsh.port,
    noSnowDir,
    peer: {
      enabled: true, selfId: 'bot2', selfName: 'Bot-Beta',
      peerId: 'bot1', peerName: 'Bot-Alpha', peerQQ: 100000001,
      coordinatorUrl: `http://127.0.0.1:${bot1Port}`, peerApiUrl: `http://127.0.0.1:${bot1Port}`, secret: PEER_SECRET,
    },
  });

  const stdioMode = SMOKE_EXIT ? 'ignore' : 'inherit';
  bot1Meta = { consolePort: bot1Port, stateDir: bot1State };
  bot2Meta = { consolePort: bot2Port, stateDir: bot2State };
  bot1Child = spawn(process.execPath, [path.join('src', 'bridge.js'), '--config', bot1Cfg, '--state-dir', bot1State], {
    cwd: REPO_ROOT, stdio: stdioMode, windowsHide: true,
  });
  bot2Child = spawn(process.execPath, [path.join('src', 'bridge.js'), '--config', bot2Cfg, '--state-dir', bot2State], {
    cwd: REPO_ROOT, stdio: stdioMode, windowsHide: true,
  });

  const [b1, b2] = await Promise.all([
    waitForBot(bot1Child, bot1State, bot1Port, 'bot1'),
    waitForBot(bot2Child, bot2State, bot2Port, 'bot2'),
  ]);

  fleetServer = createFleetConsoleServer({
    root: REPO_ROOT,
    workspaceRoot: tmpDir,
    port: fleetPort,
    tokenFile: path.join(tmpDir, 'fleet-console-token'),
    settingsPath: path.join(tmpDir, 'no-settings.yaml'),
    proxyBaseUrl: '',
    discoverDsh: async () => ({ baseUrl: `http://127.0.0.1:${mockDsh.port}`, port: mockDsh.port, reachable: true }),
    bots: [
      { id: 'bot1', name: 'Bot-Alpha（本地演示）', taskName: 'PeerFleet-Demo-1', configFile: bot1Cfg, stateDir: bot1State, bmDir: path.join(tmpDir, 'bm-1') },
      { id: 'bot2', name: 'Bot-Beta（本地演示）', taskName: 'PeerFleet-Demo-2', configFile: bot2Cfg, stateDir: bot2State, bmDir: path.join(tmpDir, 'bm-2') },
    ],
  });
  const fleet = await fleetServer.start();

  // Verify all 3 HTML pages return 200
  const [h1, h2, hf] = await Promise.all([
    fetch(b1.url, { signal: AbortSignal.timeout(3000) }),
    fetch(b2.url, { signal: AbortSignal.timeout(3000) }),
    fetch(fleet.url, { signal: AbortSignal.timeout(3000) }),
  ]);
  if (h1.status !== 200 || h2.status !== 200 || hf.status !== 200) {
    throw new Error(`console HTML status mismatch: bot1=${h1.status}, bot2=${h2.status}, fleet=${hf.status}`);
  }

  console.log('\n=== peer-fleet 本地无风险预览已就绪（Mock OneBot + Mock DSH，未登录真实 QQ） ===');
  console.log(`  Bot-Alpha 控制台: ${b1.url}   令牌: ${b1.token}`);
  console.log(`  Bot-Beta  控制台: ${b2.url}   令牌: ${b2.token}`);
  console.log(`  双 Bot 总控制台:  ${fleet.url}   令牌: ${fleet.token}`);
  console.log('提示：打开网址后按页面弹窗粘贴对应令牌；按 Ctrl+C 停止并自动清理临时目录。\n');

  if (SMOKE_EXIT) {
    await cleanup();
    console.log('[demo-local] --smoke-exit 校验通过，已清理全部子进程与临时目录。');
    process.exit(0);
  }

  await new Promise((resolve) => {
    const onStop = () => resolve();
    process.once('SIGINT', onStop);
    process.once('SIGTERM', onStop);
  });
  await cleanup();
  process.exit(0);
} catch (err) {
  console.error('[demo-local] ERROR:', err?.message ?? err);
  await cleanup();
  process.exit(1);
}
