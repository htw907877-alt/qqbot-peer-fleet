#!/usr/bin/env node
// Cross-platform runtime engine switcher (direct <-> dsh) with graceful shutdown.
// Never uses hardcoded Windows scheduled tasks or blind Stop-Process -Force.
//
// Usage:
//   node scripts/switch-runtime.mjs --bot bot1 --engine direct [--base-url <url>] [--restart] [--skip-consolidate]
//   node scripts/switch-runtime.mjs --bot bot2 --engine dsh [--restart] [--root <dir>]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonFile, readJsonSafe } from '../src/core/file-store.js';
import { hardenFile } from '../src/state-acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { bot: '', engine: '', baseUrl: '', restart: false, skipConsolidate: false, root: DEFAULT_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--bot' && argv[i + 1]) out.bot = String(argv[++i]).trim().toLowerCase();
    else if (a === '--engine' && argv[i + 1]) out.engine = String(argv[++i]).trim().toLowerCase();
    else if (a === '--base-url' && argv[i + 1]) out.baseUrl = String(argv[++i]).trim();
    else if (a === '--root' && argv[i + 1]) out.root = path.resolve(argv[++i]);
    else if (a === '--restart') out.restart = true;
    else if (a === '--skip-consolidate') out.skipConsolidate = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!['bot1', 'bot2', 'gemini'].includes(args.bot) || !['dsh', 'direct'].includes(args.engine)) {
  console.error('用法: node scripts/switch-runtime.mjs --bot bot1|bot2 --engine direct|dsh [--base-url <url>] [--restart] [--skip-consolidate] [--root <dir>]');
  process.exit(2);
}

const isBot2 = args.bot === 'bot2' || args.bot === 'gemini';
const bot2Dir = fs.existsSync(path.join(args.root, 'bots', 'bot2', 'config.json'))
  ? path.join(args.root, 'bots', 'bot2')
  : (fs.existsSync(path.join(args.root, 'bots', 'gemini', 'config.json'))
    ? path.join(args.root, 'bots', 'gemini')
    : path.join(args.root, 'bots', 'bot2'));
const configPath = isBot2 ? path.join(bot2Dir, 'config.json') : path.join(args.root, 'config.json');
const stateDir = isBot2 ? path.join(bot2Dir, 'state') : path.join(args.root, 'state');

if (!fs.existsSync(configPath)) {
  console.error(`找不到配置文件: ${configPath}`);
  process.exit(1);
}

const cfg = readJsonSafe(configPath, null);
if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
  console.error(`配置文件格式无效: ${configPath}`);
  process.exit(1);
}

const prevEngine = String(cfg?.runtime?.engine || 'dsh').toLowerCase();
const port = Number(cfg?.consolePort) || (isBot2 ? 3201 : 3200);

function readConsoleToken() {
  if (cfg.consoleToken) return String(cfg.consoleToken).trim();
  try { return fs.readFileSync(path.join(stateDir, 'console-token'), 'utf8').trim(); } catch { return ''; }
}

const token = readConsoleToken();
if (!args.skipConsolidate && prevEngine !== args.engine && token) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/memory/active/consolidate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': token },
      body: JSON.stringify({ force: true }),
      signal: AbortSignal.timeout(12_000),
    });
    console.log(`[switch-runtime] 切换前记忆提纯响应: HTTP ${res.status}`);
  } catch (err) {
    console.log(`[switch-runtime] 切换前记忆提纯跳过（保快速切换）: ${err?.message ?? err}`);
  }
}

const nextRuntime = {
  ...(cfg.runtime && typeof cfg.runtime === 'object' ? cfg.runtime : {}),
  engine: args.engine,
  ...(args.baseUrl ? { baseUrl: args.baseUrl } : {}),
};
cfg.runtime = nextRuntime;
atomicWriteJsonFile(configPath, cfg, { mode: 0o600, beforeRename: hardenFile });
console.log(`[switch-runtime] ${isBot2 ? 'bot2' : 'bot1'} 配置已切换: ${prevEngine} -> ${args.engine} (${path.relative(args.root, configPath) || path.basename(configPath)})`);

if (args.restart) {
  if (!token) {
    console.log('[switch-runtime] 未找到本地 console-token，跳过优雅关闭请求。请手动重启服务（npm run up 或总控台）。');
    process.exit(0);
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': token },
      body: '{}',
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      console.log(`[switch-runtime] 已发送优雅关闭请求（POST :${port}/api/shutdown）。请通过 npm run up 或总控台重新启动该 Bot 以加载 ${args.engine} 引擎。`);
    } else {
      console.log(`[switch-runtime] 优雅关闭响应 HTTP ${res.status}，请手动重启该 Bot。`);
    }
  } catch {
    console.log('[switch-runtime] 当前 Bot 未在线运行，下次启动时将自动生效。');
  }
}
