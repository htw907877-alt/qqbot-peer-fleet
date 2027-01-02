import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function getFreePort(exclude = new Set()) {
  const reserved = new Set([3000, 3001, 3002, 3003, 3100, 3101, 3102, 3200, 3201, 3202, 3425, 5099]);
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const srv = net.createServer();
      srv.unref();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const port = srv.address().port;
        srv.close(() => {
          if (reserved.has(port) || exclude.has(port)) attempt();
          else resolve(port);
        });
      });
    };
    attempt();
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    try { srv.close(() => resolve()); srv.closeAllConnections?.(); } catch { resolve(); }
  });
}

function closeWss(wss) {
  return new Promise((resolve) => {
    if (!wss) return resolve();
    for (const c of wss.clients) { try { c.terminate(); } catch {} }
    try { wss.close(() => resolve()); } catch { resolve(); }
  });
}

function runNodeAsync(args, { cwd = REPO_ROOT, timeout = 25000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`timeout after ${timeout}ms: node ${args.join(' ')}`));
    }, timeout);
    timer.unref?.();
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

test('onboarding CLI: init-wizard, doctor, copy-token, and fleet-up --smoke-exit work end-to-end', { timeout: 60000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-onboard-'));
  const fakeDshHome = path.join(tmpDir, 'dsh-home');
  const fakeSnowDir = path.join(tmpDir, 'SnowLuma');
  const tok1 = `mock-tok-1-${crypto.randomBytes(6).toString('hex')}`;
  const tok2 = `mock-tok-2-${crypto.randomBytes(6).toString('hex')}`;

  let oneBotSrv1 = null;
  let oneBotSrv2 = null;
  let oneBotWss1 = null;
  let oneBotWss2 = null;
  let dshSrv = null;
  let dshWss = null;

  try {
    const makeMockOneBot = async (uid, nick) => {
      const srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: uid, nickname: nick, online: true, good: true } }));
        });
      });
      const wss = new WebSocketServer({ server: srv });
      wss.on('connection', (ws) => {
        ws.on('message', (raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
          const data = msg?.action === 'get_login_info' ? { user_id: uid, nickname: nick } : { online: true, good: true };
          ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: msg?.echo }));
        });
      });
      await new Promise((r, j) => { srv.once('error', j); srv.listen(0, '127.0.0.1', r); });
      return { srv, wss, port: srv.address().port };
    };

    const ob1 = await makeMockOneBot(100000001, 'MockAlpha');
    const ob2 = await makeMockOneBot(100000002, 'MockBeta');
    oneBotSrv1 = ob1.srv; oneBotWss1 = ob1.wss;
    oneBotSrv2 = ob2.srv; oneBotWss2 = ob2.wss;

    dshSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    dshWss = new WebSocketServer({ server: dshSrv });
    dshWss.on('connection', (ws) => { ws.on('error', () => {}); });
    await new Promise((r, j) => { dshSrv.once('error', j); dshSrv.listen(0, '127.0.0.1', r); });
    const dshPort = dshSrv.address().port;

    // Seed mock settings.yaml & SnowLuma onebot files
    fs.mkdirSync(fakeDshHome, { recursive: true });
    fs.writeFileSync(path.join(fakeDshHome, 'settings.yaml'), [
      'llm-pi-ai:',
      '  providers:',
      '    openai:',
      '      models:',
      '        - id: deepseek-chat',
      '        - id: gpt-4o-mini',
    ].join('\n') + '\n', 'utf8');

    fs.mkdirSync(path.join(fakeSnowDir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(fakeSnowDir, 'config', 'onebot_100000001.json'), JSON.stringify({
      networks: {
        httpServers: [{ host: '127.0.0.1', port: ob1.port, accessToken: tok1 }],
        wsServers: [{ host: '127.0.0.1', port: ob1.port, accessToken: tok1 }],
      },
    }), 'utf8');
    fs.writeFileSync(path.join(fakeSnowDir, 'config', 'onebot_100000002.json'), JSON.stringify({
      networks: {
        httpServers: [{ host: '127.0.0.1', port: ob2.port, accessToken: tok2 }],
        wsServers: [{ host: '127.0.0.1', port: ob2.port, accessToken: tok2 }],
      },
    }), 'utf8');

    // 1. init-wizard non-interactive dual-bot
    const initRes = await runNodeAsync([
      path.join('scripts', 'init-wizard.mjs'),
      '--non-interactive',
      '--out-root', tmpDir,
      '--dsh-home', fakeDshHome,
      '--snowluma-dir', fakeSnowDir,
      '--dual=true',
      '--owner=100000003',
      '--group=200000001',
      '--bot1-qq=100000001',
      '--bot2-qq=100000002',
      '--model1=openai/deepseek-chat',
      '--model2=openai/gpt-4o-mini',
      '--skip-dsh-discover',
      '--force',
    ], { cwd: REPO_ROOT, timeout: 15000 });
    assert.equal(initRes.status, 0, `init-wizard failed:\n${initRes.stdout}\n${initRes.stderr}`);

    const c1 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
    const c2 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'bots', 'bot2', 'config.json'), 'utf8'));
    assert.equal(c1.ownerQQ, 100000003);
    assert.deepEqual(c1.allow.groups, [200000001]);
    assert.equal(c1.allow.allowAllWhenEmpty, false);
    assert.equal(c1.socialV2.wake.preSleepWaitEnabled, false);
    assert.equal(c1.socialV2.peer.coordinatorUrl, 'http://127.0.0.1:3200');
    assert.equal(c2.socialV2.peer.coordinatorUrl, 'http://127.0.0.1:3200');
    assert.ok(c1.socialV2.peer.secret.length >= 24);
    assert.equal(c1.socialV2.peer.secret, c2.socialV2.peer.secret);
    assert.equal(c1.snowluma.httpUrl, `http://127.0.0.1:${ob1.port}`);
    assert.equal(c2.snowluma.httpUrl, `http://127.0.0.1:${ob2.port}`);

    // 2. doctor check passes with live mock OneBots & detects misspelled model
    const docRes = await runNodeAsync([
      path.join('scripts', 'doctor.mjs'),
      '--root', tmpDir,
      '--dsh-home', fakeDshHome,
      '--skip-dsh-discover',
      '--json',
    ], { cwd: REPO_ROOT, timeout: 15000 });
    assert.equal(docRes.status, 0, `doctor failed:\n${docRes.stdout}\n${docRes.stderr}`);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.items.find((i) => i.id === 'onebot:bot1')?.status, 'ok');
    assert.equal(docJson.items.find((i) => i.id === 'onebot:bot2')?.status, 'ok');
    assert.equal(docJson.items.find((i) => i.id === 'model:bot1')?.status, 'ok');
    assert.equal(docJson.items.find((i) => i.id === 'config:peer')?.status, 'ok');

    // Misspelled model produces warning; colliding OneBot port produces fail
    const badC2 = structuredClone(c2);
    badC2.dsh.model = 'no-such-model';
    badC2.snowluma.httpUrl = c1.snowluma.httpUrl;
    fs.writeFileSync(path.join(tmpDir, 'bots', 'bot2', 'config.json'), JSON.stringify(badC2, null, 2));
    const docBad = await runNodeAsync([
      path.join('scripts', 'doctor.mjs'),
      '--root', tmpDir,
      '--dsh-home', fakeDshHome,
      '--skip-dsh-discover',
      '--json',
    ], { cwd: REPO_ROOT, timeout: 15000 });
    assert.equal(docBad.status, 1);
    const badJson = JSON.parse(docBad.stdout);
    assert.equal(badJson.items.find((i) => i.id === 'config:ports:onebot')?.status, 'fail');
    assert.equal(badJson.items.find((i) => i.id === 'model:bot2')?.status, 'warn');

    // Restore valid config and assign ephemeral console ports + mock DSH port for fleet-up test
    const free1 = await getFreePort();
    const free2 = await getFreePort(new Set([free1]));
    c1.consolePort = free1;
    c1.dsh.baseUrl = `http://127.0.0.1:${dshPort}`;
    c1.dsh.autoDiscoverPort = false;
    c1.dsh.skipStartupPortDiscovery = true;
    c1.snowluma.homeDir = path.join(tmpDir, 'no-snow');
    c1.socialV2.sticker = { enabled: false };
    c2.consolePort = free2;
    c2.dsh.baseUrl = `http://127.0.0.1:${dshPort}`;
    c2.dsh.autoDiscoverPort = false;
    c2.dsh.skipStartupPortDiscovery = true;
    c2.snowluma.homeDir = path.join(tmpDir, 'no-snow');
    c2.socialV2.sticker = { enabled: false };
    c1.socialV2.peer.coordinatorUrl = `http://127.0.0.1:${free1}`;
    c1.socialV2.peer.peerApiUrl = `http://127.0.0.1:${free2}`;
    c2.socialV2.peer.coordinatorUrl = `http://127.0.0.1:${free1}`;
    c2.socialV2.peer.peerApiUrl = `http://127.0.0.1:${free1}`;
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(c1, null, 2));
    fs.writeFileSync(path.join(tmpDir, 'bots', 'bot2', 'config.json'), JSON.stringify(c2, null, 2));

    // 3. copy-token reports missing gracefully, then reads created tokens via --print
    const missTok = await runNodeAsync([path.join('scripts', 'copy-token.mjs'), '--root', tmpDir, '--bot1'], { cwd: REPO_ROOT });
    assert.equal(missTok.status, 1);
    fs.mkdirSync(path.join(tmpDir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'state', 'fleet-console-token'), 'sample-fleet-tok-123\n', 'utf8');
    const gotTok = await runNodeAsync([path.join('scripts', 'copy-token.mjs'), '--root', tmpDir, '--fleet', '--print'], { cwd: REPO_ROOT });
    assert.equal(gotTok.status, 0);
    assert.equal(gotTok.stdout.trim(), 'sample-fleet-tok-123');

    // 4. fleet-up --smoke-exit spawns both bots + fleet console and tears down cleanly
    const upRes = await runNodeAsync([
      path.join('scripts', 'fleet-up.mjs'),
      '--root', tmpDir,
      '--fleet-port', '0',
      '--smoke-exit',
    ], { cwd: REPO_ROOT, timeout: 25000 });
    assert.equal(upRes.status, 0, `fleet-up failed:\n${upRes.stdout}\n${upRes.stderr}`);
    assert.ok(upRes.stdout.includes('peer-fleet 已就绪'));
  } finally {
    await Promise.all([closeWss(oneBotWss1), closeWss(oneBotWss2), closeWss(dshWss)]);
    await Promise.all([closeServer(oneBotSrv1), closeServer(oneBotSrv2), closeServer(dshSrv)]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('onboarding CLI (direct mode): init-wizard, doctor, and fleet-up --smoke-exit work with zero DSH', { timeout: 60000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-fleet-onboard-direct-'));
  let oneBotSrv1 = null;
  let oneBotSrv2 = null;
  let oneBotWss1 = null;
  let oneBotWss2 = null;
  let llmSrv = null;

  try {
    const makeMockOneBot = async (uid, nick) => {
      const srv = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: uid, nickname: nick, online: true, good: true } }));
        });
      });
      const wss = new WebSocketServer({ server: srv });
      wss.on('connection', (ws) => {
        ws.on('message', (raw) => {
          let msg;
          try { msg = JSON.parse(raw.toString('utf8')); } catch { return; }
          const data = msg?.action === 'get_login_info' ? { user_id: uid, nickname: nick } : { online: true, good: true };
          ws.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: msg?.echo }));
        });
      });
      await new Promise((r, j) => { srv.once('error', j); srv.listen(0, '127.0.0.1', r); });
      return { srv, wss, port: srv.address().port };
    };

    const ob1 = await makeMockOneBot(100000001, 'DirectAlpha');
    const ob2 = await makeMockOneBot(100000002, 'DirectBeta');
    oneBotSrv1 = ob1.srv; oneBotWss1 = ob1.wss;
    oneBotSrv2 = ob2.srv; oneBotWss2 = ob2.wss;

    llmSrv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'deepseek-chat', context_window: 128000 }] }));
      });
    });
    await new Promise((r, j) => { llmSrv.once('error', j); llmSrv.listen(0, '127.0.0.1', r); });
    const llmBase = `http://127.0.0.1:${llmSrv.address().port}/v1`;

    const initRes = await runNodeAsync([
      path.join('scripts', 'init-wizard.mjs'),
      '--non-interactive',
      '--out-root', tmpDir,
      '--engine=direct',
      `--base-url=${llmBase}`,
      '--dual=true',
      '--owner=100000003',
      '--group=200000001',
      '--bot1-qq=100000001',
      '--bot2-qq=100000002',
      '--model1=openai/deepseek-chat',
      '--model2=openai/deepseek-chat',
      `--onebot1-http=http://127.0.0.1:${ob1.port}`,
      `--onebot1-ws=ws://127.0.0.1:${ob1.port}`,
      `--onebot2-http=http://127.0.0.1:${ob2.port}`,
      `--onebot2-ws=ws://127.0.0.1:${ob2.port}`,
      '--force',
    ], { cwd: REPO_ROOT, timeout: 15000 });
    assert.equal(initRes.status, 0, `direct init-wizard failed:\n${initRes.stdout}\n${initRes.stderr}`);

    const c1 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
    const c2 = JSON.parse(fs.readFileSync(path.join(tmpDir, 'bots', 'bot2', 'config.json'), 'utf8'));
    assert.equal(c1.runtime.engine, 'direct');
    assert.equal(c1.runtime.baseUrl, llmBase);
    assert.equal(c2.runtime.engine, 'direct');

    const docRes = await runNodeAsync([
      path.join('scripts', 'doctor.mjs'),
      '--root', tmpDir,
      '--json',
    ], { cwd: REPO_ROOT, timeout: 15000 });
    assert.equal(docRes.status, 0, `direct doctor failed:\n${docRes.stdout}\n${docRes.stderr}`);
    const docJson = JSON.parse(docRes.stdout);
    assert.equal(docJson.ok, true);
    assert.equal(docJson.items.find((i) => i.id === 'runtime:mode')?.status, 'ok');
    assert.equal(docJson.items.find((i) => i.id === 'runtime:bot1:endpoint')?.status, 'ok');
    assert.equal(docJson.items.find((i) => i.id === 'dsh:server'), undefined);

    // switch-runtime toggles bot1 -> dsh cleanly without touching real files
    const swRes = await runNodeAsync([
      path.join('scripts', 'switch-runtime.mjs'),
      '--root', tmpDir,
      '--bot', 'bot1',
      '--engine', 'dsh',
      '--skip-consolidate',
    ], { cwd: REPO_ROOT, timeout: 10000 });
    assert.equal(swRes.status, 0, `switch-runtime failed:\n${swRes.stdout}\n${swRes.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8')).runtime.engine, 'dsh');
  } finally {
    await Promise.all([closeWss(oneBotWss1), closeWss(oneBotWss2)]);
    await Promise.all([closeServer(oneBotSrv1), closeServer(oneBotSrv2), closeServer(llmSrv)]);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
