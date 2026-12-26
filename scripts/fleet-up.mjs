#!/usr/bin/env node
// fleet-up.mjs — Single-terminal unified launcher for Bot 1, optional Bot 2, and Fleet Console.
// Automatically reuses an already-running Fleet Console (e.g. hosted by DSH plugin).
// Never prints raw console tokens unless --show-tokens is explicitly supplied.
//
// Usage:
//   npm run up
//   node scripts/fleet-up.mjs --root <dir> --fleet-port 0 --smoke-exit

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createFleetConsoleServer } from '../src/fleet-console.js';
import { readJsonSafe } from '../src/core/file-store.js';
import { checkTcpPort } from '../src/core/http-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function argVal(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : '';
}

function resolveBotToken(cfg, stateDir) {
  const fromCfg = String(cfg?.consoleToken || '').trim();
  if (fromCfg) return fromCfg;
  try {
    const tokFile = path.join(stateDir, 'console-token');
    if (fs.existsSync(tokFile)) return fs.readFileSync(tokFile, 'utf8').trim();
  } catch {}
  return '';
}

async function stopChild(child, opts = {}, timeoutMs = 3000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', () => resolve(true));
  });
  // Windows 下 SIGTERM 等效强杀；优先调本地 /api/shutdown 让 bridge 优雅落盘并释放锁。
  if (opts?.consolePort && opts?.stateDir) {
    try {
      const token = resolveBotToken(opts.cfg, opts.stateDir);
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

function prefixStream(stream, label) {
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim()) console.log(`[${label}] ${line}`);
    }
  });
  stream.on('end', () => {
    if (buf.trim()) console.log(`[${label}] ${buf}`);
  });
}

async function waitForBotConsole(child, stateDir, port, label, cfg = {}, timeoutMs = 15000) {
  const url = `http://127.0.0.1:${port}/`;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${label} 提前退出（exit=${child.exitCode}）`);
    const token = resolveBotToken(cfg, stateDir);
    if (token) {
      try {
        const r = await fetch(`${url}api/status`, {
          headers: { 'x-console-token': token },
          signal: AbortSignal.timeout(2000),
        });
        if (r.status === 200) return { url, token };
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`${label} 控制台在 ${timeoutMs}ms 内未就绪（${url}）`);
}

const argv = process.argv.slice(2);
const rootArg = argVal(argv, '--root');
const root = rootArg ? path.resolve(rootArg) : REPO_ROOT;
const workspaceRoot = path.resolve(root, '..');
const fleetPortArg = argVal(argv, '--fleet-port');
const fleetPort = fleetPortArg !== '' ? Number(fleetPortArg) : 3202;
const noFleet = argv.includes('--no-fleet');
const showTokens = argv.includes('--show-tokens');
const smokeExit = argv.includes('--smoke-exit');

const bot1CfgFile = path.join(root, 'config.json');
if (!fs.existsSync(bot1CfgFile)) {
  console.error(`[up] 未找到 ${bot1CfgFile}，请先运行 npm run init 生成配置。`);
  process.exit(1);
}

const bot1Cfg = readJsonSafe(bot1CfgFile, null);
if (!bot1Cfg || typeof bot1Cfg !== 'object') {
  console.error('[up] config.json 无法解析，请检查 JSON 格式或重新运行 npm run init。');
  process.exit(1);
}

const botsToRun = [
  {
    id: 'bot1',
    name: 'Bot-Alpha（Bot 1）',
    configFile: bot1CfgFile,
    stateDir: path.join(root, 'state'),
    bmDir: path.join(workspaceRoot, '.dsh', 'bm-data-peer-bot1'),
    consolePort: Number(bot1Cfg.consolePort) || 3200,
    cfg: bot1Cfg,
  },
];

const bot2CfgFile = fs.existsSync(path.join(root, 'bots', 'bot2', 'config.json'))
  ? path.join(root, 'bots', 'bot2', 'config.json')
  : (fs.existsSync(path.join(root, 'bots', 'gemini', 'config.json'))
    ? path.join(root, 'bots', 'gemini', 'config.json')
    : '');

if (bot2CfgFile) {
  const bot2Cfg = readJsonSafe(bot2CfgFile, null);
  if (bot2Cfg && typeof bot2Cfg === 'object') {
    botsToRun.push({
      id: 'bot2',
      name: 'Bot-Beta（Bot 2）',
      configFile: bot2CfgFile,
      stateDir: path.join(path.dirname(bot2CfgFile), 'state'),
      bmDir: path.join(workspaceRoot, '.dsh', 'bm-data-peer-bot2'),
      consolePort: Number(bot2Cfg.consolePort) || 3201,
      cfg: bot2Cfg,
    });
  }
}

if (botsToRun.length === 2) {
  const [a, b] = botsToRun;
  if (
    (a.cfg.snowluma?.httpUrl && a.cfg.snowluma.httpUrl === b.cfg.snowluma?.httpUrl)
    || (a.cfg.snowluma?.wsUrl && a.cfg.snowluma.wsUrl === b.cfg.snowluma?.wsUrl)
  ) {
    console.warn('[up] ⚠️ 检测到 bot1 与 bot2 配置了相同的 OneBot 地址！建议先运行 npm run doctor 或在协议端错开端口（如 3000/3001 与 3002/3003）。');
  }
}

const children = [];
const childMeta = new Map();
const childByBotId = new Map();
let fleetServer = null;
let cleaned = false;

function spawnManagedBot(b) {
  const child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, 'src', 'bridge.js'), '--config', b.configFile, '--state-dir', b.stateDir],
    { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  prefixStream(child.stdout, b.id);
  prefixStream(child.stderr, `${b.id}:err`);
  children.push(child);
  childMeta.set(child, { consolePort: b.consolePort, stateDir: b.stateDir, cfg: b.cfg });
  childByBotId.set(b.id, child);
  return child;
}

async function managedPowerRunner(bot, action) {
  const spec = botsToRun.find((x) => x.id === bot.id);
  if (!spec) throw new Error(`未知 Bot: ${bot.id}`);
  const prev = childByBotId.get(bot.id);
  if (action === 'stop' || action === 'restart') {
    if (prev) {
      await stopChild(prev, childMeta.get(prev) || {});
      const idx = children.indexOf(prev);
      if (idx >= 0) children.splice(idx, 1);
      childMeta.delete(prev);
      childByBotId.delete(bot.id);
    }
    if (action === 'stop') return { ok: true, action: 'stop', running: false };
    await new Promise((r) => setTimeout(r, 300));
  }
  const cur = childByBotId.get(bot.id);
  if (cur && cur.exitCode === null && cur.signalCode === null) {
    return { ok: true, action, running: true, consolePort: spec.consolePort };
  }
  const latestCfg = readJsonSafe(spec.configFile, spec.cfg) || spec.cfg;
  spec.cfg = latestCfg;
  spec.consolePort = Number(latestCfg?.consolePort) || spec.consolePort;
  const child = spawnManagedBot(spec);
  await waitForBotConsole(child, spec.stateDir, spec.consolePort, spec.id, spec.cfg);
  return { ok: true, action, running: true, consolePort: spec.consolePort };
}

async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  await Promise.resolve(fleetServer?.close()).catch(() => {});
  await Promise.all(children.map((c) => stopChild(c, childMeta.get(c) || {})));
}

try {
  const readyBots = [];
  for (const b of botsToRun) {
    const child = spawnManagedBot(b);
    readyBots.push({ spec: b, child });
  }

  const botStatuses = await Promise.all(
    readyBots.map(({ spec, child }) => waitForBotConsole(child, spec.stateDir, spec.consolePort, spec.id, spec.cfg)),
  );

  let fleetUrl = '';
  let fleetToken = '';
  let fleetReused = false;
  if (!noFleet) {
    const alreadyListening = fleetPort > 0 ? await checkTcpPort('127.0.0.1', fleetPort, 500) : false;
    if (alreadyListening) {
      fleetReused = true;
      fleetUrl = `http://127.0.0.1:${fleetPort}/`;
      console.log(`[fleet] 检测到 ${fleetUrl} 已被托管（例如 DSH 插件），直接复用。`);
    } else {
      fleetServer = createFleetConsoleServer({
        root,
        workspaceRoot,
        port: fleetPort,
        powerRunner: managedPowerRunner,
        bots: botsToRun.map(({ id, name, configFile, stateDir, bmDir }) => ({ id, name, configFile, stateDir, bmDir })),
      });
      const info = await fleetServer.start();
      fleetUrl = info.url;
      fleetToken = info.token;
    }
  }

  console.log('\n=== peer-fleet 已就绪 ===');
  botsToRun.forEach((b, i) => {
    const tokPart = showTokens ? `  令牌: ${botStatuses[i].token}` : '';
    console.log(`  ${b.name}: ${botStatuses[i].url}${tokPart}`);
  });
  if (fleetUrl) {
    const tokPart = showTokens && fleetToken ? `  令牌: ${fleetToken}` : '';
    console.log(`  双 Bot 总控制台: ${fleetUrl}${fleetReused ? '（复用既有实例）' : ''}${tokPart}`);
  }
  console.log('提示：运行 npm run token 可一键复制总控制台令牌（加 -- --bot1 / --bot2 复制单 Bot 令牌）；按 Ctrl+C 停止全部服务。\n');

  if (smokeExit) {
    await cleanup();
    console.log('[up] --smoke-exit 校验通过，已干净停止全部子进程。');
    process.exit(0);
  }

  await new Promise((resolve) => {
    const stop = () => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (!fleetServer) {
      for (const c of children) {
        c.once('exit', () => {
          if (children.every((x) => x.exitCode !== null || x.signalCode !== null)) resolve();
        });
      }
    }
  });
  await cleanup();
  process.exit(0);
} catch (err) {
  console.error('[up] 启动失败:', err?.message ?? err);
  await cleanup();
  process.exit(1);
}
