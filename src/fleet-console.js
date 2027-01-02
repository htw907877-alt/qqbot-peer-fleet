/**
 * Unified QQ Bot Fleet Console (`http://127.0.0.1:3202`).
 *
 * Lets the operator inspect status, bridge logs, activity logs, and Basic Memory
 * diaries for both Bot 1 (Bot-Alpha) and Bot 2 (Bot-Beta), manually switch model
 * channels / reasoning effort / fallback chains even while a bot is offline,
 * and start/stop/restart either bridge process.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import yaml from 'js-yaml';
import { discoverDshPort } from './dsh-port-discovery.js';
import { resolveRuntimeEngine } from './runtime/dsh-adapter.js';
import { validateDirectBaseUrl } from './runtime/direct-runtime.js';
import { atomicWriteJsonFile, readJsonSafe } from './core/file-store.js';
import {
  SECURITY_HEADERS,
  checkTcpPort,
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  readJsonBody,
  tokenEq,
} from './core/http-guard.js';
import { redactSensitiveText as redactLine } from './sensitive.js';
import { hardenFile } from './state-acl.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(DEFAULT_ROOT, '..');
const DEFAULT_PORT = 3202;
const MAX_BODY_BYTES = 64 * 1024;
const VALID_EFFORTS = new Set(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function loadOrCreateToken(tokenFile) {
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing.length >= 24) return existing;
  } catch {}
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  const created = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(tokenFile, created + '\n', { encoding: 'utf8', mode: 0o600 });
  try { hardenFile(tokenFile); } catch {}
  return created;
}

function readBotConsoleToken(bot) {
  const cfg = readJsonSafe(bot.configFile, {});
  if (cfg?.consoleToken) return String(cfg.consoleToken).trim();
  try {
    return fs.readFileSync(path.join(bot.stateDir, 'console-token'), 'utf8').trim();
  } catch {
    return '';
  }
}

function readLockPid(stateDir) {
  try {
    const raw = fs.readFileSync(path.join(stateDir, 'bridge.lock'), 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      return Number.isInteger(parsed?.pid) && parsed.pid > 0 ? parsed.pid : null;
    }
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function fetchJsonSafe(url, { method = 'GET', headers = {}, body, timeoutMs = 1500, redirect } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(redirect ? { redirect } : {}),
      signal: ctl.signal,
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message ?? err) };
  } finally {
    clearTimeout(timer);
  }
}

function tailLines(filePath, { limit = 200, filter = '', warnOnly = false } = {}) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, totalLines: 0, lines: [], lastTimestamp: null, recentWarnings: 0 };
  }
  const raw = fs.readFileSync(filePath, 'utf8');
  const all = raw.split(/\r?\n/).filter((l) => l.length > 0);
  const warnRe = /⚠️|失败|错误|429|quota|rate.?limit|fallback|降级|error|退出|中止/i;
  const recentWindow = all.slice(-120);
  const recentWarnings = recentWindow.filter((l) => warnRe.test(l)).length;
  let lastLine = all.length ? all[all.length - 1] : '';
  const tsMatch = lastLine.match(/^(\d{2}:\d{2}:\d{2})/) || lastLine.match(/^\[(\d{2}:\d{2}:\d{2})\]/);
  const lastTimestamp = tsMatch ? tsMatch[1] : null;

  let selected = all;
  if (warnOnly) selected = selected.filter((l) => warnRe.test(l));
  if (filter) {
    const q = filter.toLowerCase();
    selected = selected.filter((l) => l.toLowerCase().includes(q));
  }
  const capped = Math.max(10, Math.min(1000, Number(limit) || 200));
  const sliced = selected.slice(-capped).map(redactLine);
  return {
    exists: true,
    totalLines: all.length,
    matchedLines: selected.length,
    lines: sliced,
    lastTimestamp,
    recentWarnings,
    mtimeMs: fs.statSync(filePath).mtimeMs,
  };
}

function summarizeTokenUsage(stateDir) {
  const filePath = path.join(stateDir, 'token-usage.jsonl');
  if (!fs.existsSync(filePath)) {
    return {
      turns24h: 0,
      inputTokens24h: 0,
      outputTokens24h: 0,
      lastTurnAt: null,
      lastTurnProvider: null,
      lastTurnModel: null,
      lastTurnKey: null,
    };
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let turns24h = 0;
  let inputTokens24h = 0;
  let outputTokens24h = 0;
  let lastTurnAt = null;
  let lastChatTurn = null;
  let lastAnyTurn = null;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).slice(-1500);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row?.k !== 'turn' || !row?.b) continue;
      const t = Number(row.t) || 0;
      if (t > (lastTurnAt || 0)) lastTurnAt = t;
      const prov = typeof row.provider === 'string' ? row.provider.trim() : '';
      const model = typeof row.model === 'string' ? row.model.trim() : '';
      const key = typeof row.key === 'string' ? row.key.trim() : '';
      if (prov && model) {
        if (!lastAnyTurn || t >= lastAnyTurn.at) {
          lastAnyTurn = { provider: prov, model, key: key || null, at: t };
        }
        if (!key.startsWith('internal:') && (!lastChatTurn || t >= lastChatTurn.at)) {
          lastChatTurn = { provider: prov, model, key: key || null, at: t };
        }
      }
      if (t >= cutoff) {
        turns24h += 1;
        inputTokens24h += (Number(row.b.cacheMiss) || 0) + (Number(row.b.cacheHit) || 0);
        outputTokens24h += (Number(row.b.output) || 0) + (Number(row.b.reasoning) || 0);
      }
    } catch {}
  }
  const chosen = lastChatTurn || lastAnyTurn;
  return {
    turns24h,
    inputTokens24h,
    outputTokens24h,
    lastTurnAt,
    lastTurnProvider: chosen?.provider ?? null,
    lastTurnModel: chosen?.model ?? null,
    lastTurnKey: chosen?.key ?? null,
  };
}

function listDiaryNotes(bmDir) {
  if (!bmDir || !fs.existsSync(bmDir)) return [];
  const notes = [];
  const stack = [bmDir];
  while (stack.length > 0 && notes.length < 300) {
    const dir = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        try {
          const st = fs.statSync(full);
          const rel = path.relative(bmDir, full).replace(/\\/g, '/');
          const previewRaw = fs.readFileSync(full, 'utf8').slice(0, 300);
          notes.push({
            path: rel,
            name: ent.name,
            bytes: st.size,
            mtimeMs: st.mtimeMs,
            excerpt: redactLine(previewRaw.replace(/\s+/g, ' ').trim()).slice(0, 140),
          });
        } catch {}
      }
    }
  }
  notes.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return notes;
}

function readDiaryNote(bmDir, relPath) {
  if (!bmDir || !relPath || typeof relPath !== 'string') {
    throw new Error('无效的日记路径');
  }
  const base = path.resolve(bmDir);
  const target = path.resolve(base, relPath);
  if (!target.startsWith(base + path.sep) || !target.toLowerCase().endsWith('.md')) {
    throw new Error('不允许访问该路径');
  }
  if (!fs.existsSync(target)) {
    throw new Error('日记文件不存在');
  }
  const realBase = fs.realpathSync(base);
  const realTarget = fs.realpathSync(target);
  const inside = process.platform === 'win32'
    ? realTarget.toLowerCase().startsWith((realBase + path.sep).toLowerCase())
    : realTarget.startsWith(realBase + path.sep);
  if (!inside || !realTarget.toLowerCase().endsWith('.md')) {
    throw new Error('不允许访问该路径');
  }
  const raw = fs.readFileSync(realTarget, 'utf8');
  return {
    path: path.relative(realBase, realTarget).replace(/\\/g, '/'),
    content: redactLine(raw.slice(0, 65536)),
    truncated: raw.length > 65536,
    mtimeMs: fs.statSync(realTarget).mtimeMs,
  };
}

function defaultBots(root, workspaceRoot) {
  const bot2Dir = fs.existsSync(path.join(root, 'bots', 'bot2', 'config.json'))
    ? path.join(root, 'bots', 'bot2')
    : (fs.existsSync(path.join(root, 'bots', 'gemini', 'config.json'))
      ? path.join(root, 'bots', 'gemini')
      : path.join(root, 'bots', 'bot2'));
  return [
    {
      id: 'bot1',
      name: 'Bot-Alpha（Bot 1）',
      taskName: 'PeerFleet-Bridge-1',
      configFile: path.join(root, 'config.json'),
      stateDir: path.join(root, 'state'),
      bmDir: path.join(workspaceRoot, '.dsh', 'bm-data-peer-bot1'),
    },
    {
      id: 'bot2',
      name: 'Bot-Beta（Bot 2）',
      taskName: 'PeerFleet-Bridge-2',
      configFile: path.join(bot2Dir, 'config.json'),
      stateDir: path.join(bot2Dir, 'state'),
      bmDir: path.join(workspaceRoot, '.dsh', 'bm-data-peer-bot2'),
    },
  ];
}

async function runBotPower(bot, action, root = DEFAULT_ROOT) {
  const cfg = readJsonSafe(bot.configFile, {});
  const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
  const stopCurrent = async () => {
    // 1) 优先尝试跨平台优雅关闭（POST /api/shutdown，落盘并释放 bridge.lock）
    const token = readBotConsoleToken(bot);
    if (token && await checkTcpPort('127.0.0.1', consolePort, 300)) {
      try {
        await fetch(`http://127.0.0.1:${consolePort}/api/shutdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-console-token': token },
          body: '{}',
          signal: AbortSignal.timeout(1500),
        });
        for (let i = 0; i < 12; i += 1) {
          await new Promise((r) => setTimeout(r, 200));
          const p = readLockPid(bot.stateDir);
          if (!await checkTcpPort('127.0.0.1', consolePort, 200) && (!p || !isPidAlive(p))) {
            break;
          }
        }
      } catch {}
    }

    // 2) 若仍存活，按平台安全兜底终止目标 Bot 进程
    const pid = readLockPid(bot.stateDir);
    if (pid && isPidAlive(pid)) {
      if (process.platform === 'win32') {
        const isBot2 = bot.id === 'bot2';
        const cmdGuard = isBot2
          ? `$p.CommandLine -like '*bridge.js*' -and $p.CommandLine -match 'bots[\\\\/](bot2|gemini)'`
          : `$p.CommandLine -like '*bridge.js*' -and $p.CommandLine -notmatch 'bots[\\\\/](bot2|gemini)'`;
        try {
          await execFileAsync(
            'powershell.exe',
            ['-NoProfile', '-Command', `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid} AND Name='node.exe'" -ErrorAction SilentlyContinue; if ($p -and (${cmdGuard})) { Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue }`],
            { windowsHide: true },
          );
        } catch {}
      } else {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        await new Promise((r) => setTimeout(r, 400));
        if (isPidAlive(pid)) {
          try { process.kill(pid, 'SIGKILL'); } catch {}
        }
      }
    }
    if (process.platform === 'win32' && await checkTcpPort('127.0.0.1', consolePort, 200)) {
      const isBot2 = bot.id === 'bot2';
      const cmdGuard = isBot2
        ? `$p.CommandLine -like '*bridge.js*' -and $p.CommandLine -match 'bots[\\\\/](bot2|gemini)'`
        : `$p.CommandLine -like '*bridge.js*' -and $p.CommandLine -notmatch 'bots[\\\\/](bot2|gemini)'`;
      try {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-Command', `$c = Get-NetTCPConnection -LocalPort ${consolePort} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c -and $c.OwningProcess) { $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess) AND Name='node.exe'" -ErrorAction SilentlyContinue; if ($p -and (${cmdGuard})) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue } }`],
          { windowsHide: true },
        );
      } catch {}
    }
    const lockFile = path.join(bot.stateDir, 'bridge.lock');
    if (fs.existsSync(lockFile)) {
      const p = readLockPid(bot.stateDir);
      if (!p || !isPidAlive(p)) {
        try { fs.unlinkSync(lockFile); } catch {}
      }
    }
  };

  if (action === 'stop') {
    await stopCurrent();
    return { ok: true, action: 'stop', running: false };
  }
  if (action === 'restart') {
    await stopCurrent();
    await new Promise((r) => setTimeout(r, 400));
  }
  const existingPid = readLockPid(bot.stateDir);
  if (existingPid && !isPidAlive(existingPid)) {
    try { fs.unlinkSync(path.join(bot.stateDir, 'bridge.lock')); } catch {}
  }

  // Opt-in Windows Scheduled Task 模式；默认走跨平台 detached 子进程启动。
  if (process.platform === 'win32' && process.env.PEER_FLEET_USE_SCHEDULED_TASKS === '1' && bot.taskName) {
    await execFileAsync('powershell.exe', ['-NoProfile', '-Command', `Start-ScheduledTask -TaskName '${bot.taskName.replace(/'/g, "''")}'`], { windowsHide: true });
  } else {
    fs.mkdirSync(bot.stateDir, { recursive: true });
    const bridgeEntry = path.join(root, 'src', 'bridge.js');
    const args = [bridgeEntry, '--config', bot.configFile, '--state-dir', bot.stateDir];
    const logFd = fs.openSync(path.join(bot.stateDir, 'bridge.log'), 'a');
    try {
      const child = spawn(process.execPath, args, {
        cwd: root,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
      });
      child.unref();
    } finally {
      try { fs.closeSync(logFd); } catch {}
    }
  }
  for (let i = 0; i < 16; i += 1) {
    await new Promise((r) => setTimeout(r, 400));
    if (await checkTcpPort('127.0.0.1', consolePort, 400)) {
      return { ok: true, action, running: true, consolePort };
    }
  }
  return { ok: true, action, running: await checkTcpPort('127.0.0.1', consolePort, 400), pending: true, consolePort };
}

function extractProxyEfforts(m) {
  if (!m || typeof m !== 'object') return { supportsReasoning: null, efforts: null };
  if (m.reasoning === false) return { supportsReasoning: false, efforts: [] };
  const raw = [];
  if (Array.isArray(m.supported_reasoning_levels)) {
    for (const item of m.supported_reasoning_levels) {
      const e = String(item?.effort ?? '').trim().toLowerCase();
      if (e && VALID_EFFORTS.has(e) && !raw.includes(e)) raw.push(e);
    }
  }
  if (raw.length === 0 && Array.isArray(m.reasoning_levels)) {
    for (const item of m.reasoning_levels) {
      const e = String(item ?? '').trim().toLowerCase();
      if (e && VALID_EFFORTS.has(e) && !raw.includes(e)) raw.push(e);
    }
  }
  return {
    supportsReasoning: m.reasoning === true || raw.length > 0 ? true : null,
    efforts: raw.length > 0 ? raw : null,
  };
}

export function createFleetConsoleServer(options = {}) {
  const root = options.root || DEFAULT_ROOT;
  const workspaceRoot = options.workspaceRoot || WORKSPACE_ROOT;
  const publicDir = options.publicDir || path.join(root, 'public');
  const bots = options.bots || defaultBots(root, workspaceRoot);
  const botMap = new Map(bots.map((b) => [b.id, b]));
  const settingsPath = options.settingsPath || path.join(os.homedir(), '.dsh', 'settings.yaml');
  const proxyBaseUrl = String(options.proxyBaseUrl ?? process.env.PEER_FLEET_PROXY_URL ?? '').trim();
  const tokenFile = options.tokenFile || path.join(root, 'state', 'fleet-console-token');
  const consoleToken = options.token ?? loadOrCreateToken(tokenFile);
  const dshDiscovery = options.discoverDsh ?? (() => discoverDshPort({ extra: [3080], stateDir: path.join(root, 'state') }));
  const powerRunner = options.powerRunner || ((bot, action) => runBotPower(bot, action, root));

  let boundPort = Number(options.port ?? DEFAULT_PORT);

  function loadSettingsProviders() {
    const providerMap = new Map();
    const settingsProviderIds = new Set();
    const settingsModelOwners = new Map(); // modelId -> Set<provId>
    const ensureProv = (id, displayName) => {
      if (!providerMap.has(id)) providerMap.set(id, { id, displayName: displayName || id, models: new Map() });
      return providerMap.get(id);
    };
    try {
      if (fs.existsSync(settingsPath)) {
        const doc = yaml.load(fs.readFileSync(settingsPath, 'utf8'));
        const providers = doc?.['llm-pi-ai']?.providers ?? {};
        for (const [provId, prov] of Object.entries(providers)) {
          settingsProviderIds.add(provId);
          const entry = ensureProv(provId, prov?.displayName || provId);
          for (const m of (prov?.models ?? [])) {
            if (!m?.id) continue;
            const modelId = String(m.id);
            const efforts = m?.reasoningEfforts && typeof m.reasoningEfforts === 'object'
              ? Object.keys(m.reasoningEfforts).map((k) => String(k).trim().toLowerCase()).filter((k) => VALID_EFFORTS.has(k))
              : [];
            entry.models.set(modelId, {
              id: modelId,
              name: String(m.name || modelId),
              efforts,
              effortsKnown: efforts.length > 0,
              supportsReasoning: efforts.length > 0 ? true : null,
              contextWindow: Number(m.contextWindow) || null,
              source: 'settings.yaml',
              dshRegistered: true,
            });
            if (!settingsModelOwners.has(modelId)) settingsModelOwners.set(modelId, new Set());
            settingsModelOwners.get(modelId).add(provId);
          }
        }
      }
    } catch {}
    return { providerMap, settingsProviderIds, settingsModelOwners, ensureProv };
  }

  function applyProxyEnrichment(target, m, parsed) {
    if (parsed.supportsReasoning === false) {
      target.supportsReasoning = false;
      target.efforts = [];
      target.effortsKnown = true;
    } else if (parsed.efforts && parsed.efforts.length > 0) {
      target.supportsReasoning = true;
      target.efforts = parsed.efforts;
      target.effortsKnown = true;
    }
    if (!target.contextWindow) {
      target.contextWindow = Number(m?.context_window || m?.context_length) || null;
    }
  }

  async function buildCatalog() {
    const { providerMap, settingsProviderIds, settingsModelOwners, ensureProv } = loadSettingsProviders();
    const hasDirectBot = bots.some((b) => String(readJsonSafe(b.configFile, {})?.runtime?.engine || '').toLowerCase() === 'direct');

    const proxyModels = proxyBaseUrl
      ? await fetchJsonSafe(`${proxyBaseUrl.replace(/\/+$/, '')}/v1/models`, { timeoutMs: 1200 })
      : { ok: false, data: null };
    if (proxyModels.ok && Array.isArray(proxyModels.data?.data)) {
      for (const m of proxyModels.data.data) {
        const id = String(m?.id ?? '').trim();
        if (!id) continue;
        const parsed = extractProxyEfforts(m);
        const owners = settingsModelOwners.get(id);
        if (owners && owners.size > 0) {
          for (const ownerId of owners) {
            const existing = providerMap.get(ownerId)?.models.get(id);
            if (existing) applyProxyEnrichment(existing, m, parsed);
          }
          continue;
        }
        if (settingsProviderIds.size > 0 && !hasDirectBot) continue;
        const nativeEndpoints = Array.isArray(m?.native_endpoints) ? m.native_endpoints.map(String) : [];
        const anthropicOnly = nativeEndpoints.includes('/v1/messages') && !nativeEndpoints.includes('/v1/chat/completions');
        const targetProv = anthropicOnly
          ? ensureProv('local-proxy-anthropic', 'Local Proxy · Anthropic')
          : ensureProv('local-proxy', 'Local Proxy');
        targetProv.models.set(id, {
          id,
          name: String(m?.label || m?.name || id),
          efforts: parsed.efforts ?? [],
          effortsKnown: parsed.supportsReasoning === false || Boolean(parsed.efforts?.length),
          supportsReasoning: parsed.supportsReasoning,
          contextWindow: Number(m?.context_window || m?.context_length) || null,
          source: 'proxy-live',
          dshRegistered: false,
        });
      }
    }

    if (hasDirectBot) {
      const seenEndpoints = new Set();
      for (const bot of bots) {
        const cfg = readJsonSafe(bot.configFile, {});
        if (String(cfg?.runtime?.engine || '').toLowerCase() !== 'direct') continue;
        const base = String(cfg?.runtime?.baseUrl || '').trim().replace(/\/+$/, '');
        const provId = String(cfg?.runtime?.provider || cfg?.dsh?.provider || 'openai').trim() || 'openai';
        const dedupeKey = `${provId}|${base}`;
        if (!base || seenEndpoints.has(dedupeKey)) continue;
        try {
          validateDirectBaseUrl(base, { allowInsecureRemote: Boolean(cfg?.runtime?.allowInsecureRemote) });
        } catch {
          continue;
        }
        seenEndpoints.add(dedupeKey);
        const envName = String(cfg?.runtime?.apiKeyEnv || '').trim();
        const key = String(cfg?.runtime?.apiKey || (envName ? process.env[envName] : '') || process.env.PEER_FLEET_LLM_API_KEY || process.env.OPENAI_API_KEY || '').trim();
        const live = await fetchJsonSafe(`${base}/models`, {
          headers: key ? { authorization: `Bearer ${key}` } : {},
          timeoutMs: 3500,
          redirect: 'error',
        });
        if (!live.ok || !Array.isArray(live.data?.data)) continue;
        const targetProv = ensureProv(provId, provId);
        for (const m of live.data.data) {
          const id = String(m?.id ?? '').trim();
          if (!id || targetProv.models.has(id)) continue;
          const parsed = extractProxyEfforts(m);
          targetProv.models.set(id, {
            id,
            name: String(m?.name || id),
            efforts: parsed.efforts ?? [],
            effortsKnown: parsed.supportsReasoning === false || Boolean(parsed.efforts?.length),
            supportsReasoning: parsed.supportsReasoning,
            contextWindow: Number(m?.context_window || m?.context_length) || null,
            source: 'direct-live',
            dshRegistered: false,
          });
        }
      }
    }

    for (const bot of bots) {
      const cfg = readJsonSafe(bot.configFile, {});
      const provId = String(cfg?.dsh?.provider || '').trim();
      const modelId = String(cfg?.dsh?.model || '').trim();
      const isDirect = String(cfg?.runtime?.engine || '').toLowerCase() === 'direct';
      if (provId && modelId) {
        if (!isDirect && settingsProviderIds.has(provId)) continue;
        const p = ensureProv(provId, provId);
        if (!p.models.has(modelId)) {
          p.models.set(modelId, {
            id: modelId,
            name: modelId,
            efforts: [],
            effortsKnown: false,
            supportsReasoning: null,
            contextWindow: null,
            source: 'bot-config',
            dshRegistered: null,
          });
        }
      }
    }

    return {
      proxyOnline: Boolean(proxyModels.ok),
      settingsProviders: [...settingsProviderIds],
      providers: [...providerMap.values()].map((p) => ({
        id: p.id,
        displayName: p.displayName,
        models: [...p.models.values()],
      })),
    };
  }

  function validateCatalogModelChoice(catalog, provider, model, effort, fallbackChain) {
    const settingsSet = new Set(Array.isArray(catalog?.settingsProviders) ? catalog.settingsProviders : []);
    const provEntry = (catalog?.providers || []).find((p) => p.id === provider);
    const modelEntry = provEntry?.models.find((m) => m.id === model) || null;

    if (settingsSet.has(provider) && !modelEntry) {
      const otherProviders = (catalog?.providers || [])
        .filter((p) => p.id !== provider && p.models.some((m) => m.id === model))
        .map((p) => p.id);
      if (otherProviders.length > 0) {
        return {
          ok: false,
          error: `模型 "${model}" 未注册在 provider "${provider}" 下，实际归属于：${otherProviders.join(', ')}（请先切换 Provider）`,
        };
      }
      return {
        ok: false,
        error: `模型 "${model}" 未在 DSH 配置的 provider "${provider}" 中注册，DSH 会拒绝切换（session/model-unavailable）`,
      };
    }

    if (effort !== undefined && modelEntry) {
      if (modelEntry.supportsReasoning === false && effort !== 'off' && effort !== 'none') {
        return { ok: false, error: `模型 ${provider}/${model} 不支持思考强度` };
      }
      if (modelEntry.effortsKnown && Array.isArray(modelEntry.efforts) && modelEntry.efforts.length > 0 && !modelEntry.efforts.includes(effort)) {
        return { ok: false, error: `模型 ${provider}/${model} 不支持思考强度 "${effort}"（仅支持：${modelEntry.efforts.join(', ')}）` };
      }
    }

    if (Array.isArray(fallbackChain) && settingsSet.size > 0) {
      for (const rawEntry of fallbackChain) {
        const slash = rawEntry.indexOf('/');
        if (slash <= 0 || slash === rawEntry.length - 1) continue;
        const fbProv = rawEntry.slice(0, slash);
        const fbModel = rawEntry.slice(slash + 1);
        if (!settingsSet.has(fbProv)) continue;
        const fbProvEntry = (catalog?.providers || []).find((p) => p.id === fbProv);
        if (!fbProvEntry?.models.some((m) => m.id === fbModel)) {
          const otherProviders = (catalog?.providers || [])
            .filter((p) => p.id !== fbProv && p.models.some((m) => m.id === fbModel))
            .map((p) => p.id);
          return {
            ok: false,
            error: otherProviders.length > 0
              ? `降级链项 "${rawEntry}" 中的模型实际归属于 ${otherProviders.join(', ')}，请改为 ${otherProviders[0]}/${fbModel}`
              : `降级链项 "${rawEntry}" 未在 DSH provider "${fbProv}" 中注册`,
          };
        }
      }
    }

    return { ok: true, modelEntry };
  }

  async function buildBotSummary(bot) {
    const cfg = readJsonSafe(bot.configFile, {});
    const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
    const lockPid = readLockPid(bot.stateDir);
    const pidAlive = isPidAlive(lockPid);
    const portListening = await checkTcpPort('127.0.0.1', consolePort, 600);
    const botToken = readBotConsoleToken(bot);
    const headers = botToken ? { 'x-console-token': botToken } : {};

    let liveStatus = null;
    let liveModel = null;
    if (portListening) {
      const [sRes, mRes] = await Promise.all([
        fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/status`, { headers, timeoutMs: 1000 }),
        fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/dsh/model`, { headers, timeoutMs: 1000 }),
      ]);
      if (sRes.ok) liveStatus = sRes.data;
      if (mRes.ok) liveModel = mRes.data;
    }

    const snowlumaUrl = String(cfg?.snowluma?.httpUrl || '').replace(/\/+$/, '');
    let snowlumaOnline = null;
    if (snowlumaUrl) {
      const slHeaders = cfg?.snowluma?.accessToken ? { Authorization: `Bearer ${cfg.snowluma.accessToken}` } : {};
      const sl = await fetchJsonSafe(`${snowlumaUrl}/get_status`, { headers: slHeaders, timeoutMs: 800 });
      snowlumaOnline = Boolean(sl.ok && sl.data?.data?.online !== false);
    }

    const bridgeLog = tailLines(path.join(bot.stateDir, 'bridge.log'), { limit: 8 });
    const activityLog = tailLines(path.join(bot.stateDir, 'qq-activity.log'), { limit: 5 });
    const tokenUsage = summarizeTokenUsage(bot.stateDir);
    const diaries = listDiaryNotes(bot.bmDir);

    const configuredProvider = String(liveModel?.provider ?? cfg?.dsh?.provider ?? '');
    const configuredModel = String(liveModel?.model ?? cfg?.dsh?.model ?? '');
    const botRuntimeEngine = String(liveStatus?.runtimeEngine ?? cfg?.runtime?.engine ?? 'dsh').toLowerCase();
    const { providerMap: settingsProvMap, settingsProviderIds, settingsModelOwners } = loadSettingsProviders();
    const configInvalid = botRuntimeEngine === 'direct'
      ? false
      : Boolean(
        configuredProvider
        && configuredModel
        && settingsProviderIds.has(configuredProvider)
        && !settingsProvMap.get(configuredProvider)?.models.has(configuredModel)
      );
    const suggestedProviders = configInvalid
      ? [...(settingsModelOwners.get(configuredModel) ?? [])].filter((p) => p !== configuredProvider)
      : [];
    const lastModelApply = liveModel?.lastModelApply ?? null;
    const selectError = lastModelApply?.ok === false ? String(lastModelApply.error || 'selectModel failed') : null;
    const actualProvider = (lastModelApply?.ok === true && lastModelApply.appliedProvider)
      ? String(lastModelApply.appliedProvider)
      : (tokenUsage.lastTurnProvider || (lastModelApply?.appliedProvider ? String(lastModelApply.appliedProvider) : null));
    const actualModel = (lastModelApply?.ok === true && lastModelApply.appliedModel)
      ? String(lastModelApply.appliedModel)
      : (tokenUsage.lastTurnModel || (lastModelApply?.appliedModel ? String(lastModelApply.appliedModel) : null));
    const mismatch = Boolean(
      configInvalid
      || selectError
      || (actualProvider && actualModel && (actualProvider !== configuredProvider || actualModel !== configuredModel) && lastModelApply?.ok !== true)
    );

    return {
      id: bot.id,
      name: bot.name,
      taskName: bot.taskName || null,
      consolePort,
      selfQQ: String(cfg?.snowluma?.selfQQ ?? ''),
      agentPreset: String(cfg?.agentPreset ?? ''),
      online: portListening,
      pid: pidAlive ? lockPid : null,
      mode: liveStatus?.mode ?? null,
      runtimeEngine: botRuntimeEngine,
      dshReady: liveStatus ? Boolean(liveStatus.dshReady) : null,
      snowlumaOnline,
      dsh: {
        provider: configuredProvider,
        model: configuredModel,
        reasoningEffort: String(liveModel?.reasoningEffort ?? cfg?.dsh?.reasoningEffort ?? 'high'),
        globalReasoningEffort: String(cfg?.dsh?.reasoningEffort ?? 'high'),
        fallbackChain: Array.isArray(cfg?.dsh?.fallbackChain) ? cfg.dsh.fallbackChain.map(String) : [],
        fallbackProbeMs: Number(cfg?.dsh?.fallbackProbeMs) || 900000,
        actualProvider,
        actualModel,
        lastModelApply,
        selectError,
        configInvalid,
        suggestedProviders,
        mismatch,
      },
      slangModel: cfg?.slang?.model ? `${cfg.slang.provider || cfg?.dsh?.provider || ''}/${cfg.slang.model}` : null,
      tokenUsage,
      logsMeta: {
        bridgeLastAt: bridgeLog.lastTimestamp,
        bridgeRecentWarnings: bridgeLog.recentWarnings,
        bridgeTail: bridgeLog.lines.slice(-3),
        activityLastAt: activityLog.lastTimestamp,
        activityTail: activityLog.lines.slice(-2),
        diaryCount: diaries.length,
      },
    };
  }

  let dshProbeCache = { at: 0, result: null };
  async function buildOverview() {
    const [proxyLive, ...botSummaries] = await Promise.all([
      proxyBaseUrl
        ? fetchJsonSafe(`${proxyBaseUrl.replace(/\/+$/, '')}/v1/models`, { timeoutMs: 2500 })
        : Promise.resolve({ ok: false }),
      ...bots.map(buildBotSummary),
    ]);
    const anyDshBot = botSummaries.some((b) => String(b?.runtimeEngine || 'dsh').toLowerCase() !== 'direct');
    let dshDiscovered = null;
    let dshListening = false;
    if (anyDshBot) {
      if (Date.now() - dshProbeCache.at > 30_000) {
        dshProbeCache = {
          at: Date.now(),
          result: await Promise.resolve().then(() => dshDiscovery()).catch(() => null),
        };
      }
      dshDiscovered = dshProbeCache.result;
      let dshPort = null;
      if (dshDiscovered?.baseUrl) {
        try { dshPort = Number(new URL(dshDiscovered.baseUrl).port) || null; } catch {}
      }
      dshListening = dshPort ? await checkTcpPort('127.0.0.1', dshPort, 500) : false;
    }
    return {
      now: Date.now(),
      infra: {
        dsh: anyDshBot
          ? { online: dshListening, baseUrl: dshDiscovered?.baseUrl || null, source: dshDiscovered?.source || null }
          : { online: false, baseUrl: null, source: 'direct-decoupled' },
        proxy: { configured: Boolean(proxyBaseUrl), online: Boolean(proxyLive.ok), baseUrl: proxyBaseUrl || null },
      },
      bots: botSummaries,
    };
  }

  const server = http.createServer(async (req, res) => {
    const sendJson = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...SECURITY_HEADERS });
      res.end(JSON.stringify(obj));
    };
    try {
      const hostHeader = String(req.headers.host ?? '');
      if (!isAllowedLoopbackHost(hostHeader, boundPort)) {
        sendJson({ ok: false, error: '非法 Host 头' }, 403);
        return;
      }

      let url;
      try {
        url = new URL(String(req.url ?? '/'), `http://${hostHeader}`);
      } catch {
        sendJson({ ok: false, error: '无效 URL' }, 400);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        try {
          const html = fs.readFileSync(path.join(publicDir, 'fleet-console.html'), 'utf8');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
          res.end(html);
        } catch {
          res.writeHead(404, SECURITY_HEADERS);
          res.end('Missing peer-fleet/public/fleet-console.html');
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/fleet-console.js') {
        try {
          const js = fs.readFileSync(path.join(publicDir, 'fleet-console.js'), 'utf8');
          res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', ...SECURITY_HEADERS });
          res.end(js);
        } catch {
          res.writeHead(404, SECURITY_HEADERS);
          res.end('Missing peer-fleet/public/fleet-console.js');
        }
        return;
      }

      const supplied = String(req.headers['x-console-token'] ?? '');
      if (!tokenEq(supplied, consoleToken)) {
        sendJson({ ok: false, error: '未授权：请提供双 Bot 总控制台令牌' }, 401);
        return;
      }

      if (req.method !== 'GET') {
        const ctype = String(req.headers['content-type'] ?? '').toLowerCase();
        if (!ctype.includes('application/json')) {
          sendJson({ ok: false, error: '请求必须是 application/json' }, 415);
          return;
        }
        if (!isAllowedLoopbackOrigin(req.headers.origin, boundPort)) {
          sendJson({ ok: false, error: '跨站请求被拒绝' }, 403);
          return;
        }
      }

      const readBody = () => readJsonBody(req, MAX_BODY_BYTES);

      if (req.method === 'GET' && url.pathname === '/api/fleet/overview') {
        sendJson({ ok: true, ...(await buildOverview()) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/fleet/catalog') {
        sendJson({ ok: true, ...(await buildCatalog()) });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/fleet/bot/logs') {
        const botId = String(url.searchParams.get('botId') || '');
        const bot = botMap.get(botId);
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const kind = String(url.searchParams.get('kind') || 'bridge');
        const lines = Number(url.searchParams.get('lines')) || 200;
        const filter = String(url.searchParams.get('filter') || '');
        const warnOnly = url.searchParams.get('level') === 'warn';
        if (kind === 'bridge') {
          sendJson({ ok: true, botId, kind, ...tailLines(path.join(bot.stateDir, 'bridge.log'), { limit: lines, filter, warnOnly }) });
          return;
        }
        if (kind === 'activity') {
          sendJson({ ok: true, botId, kind, ...tailLines(path.join(bot.stateDir, 'qq-activity.log'), { limit: lines, filter, warnOnly }) });
          return;
        }
        if (kind === 'diaries') {
          let notes = listDiaryNotes(bot.bmDir);
          if (filter) {
            const q = filter.toLowerCase();
            notes = notes.filter((n) => n.path.toLowerCase().includes(q) || n.excerpt.toLowerCase().includes(q));
          }
          sendJson({ ok: true, botId, kind, notes: notes.slice(0, 120) });
          return;
        }
        if (kind === 'diary') {
          const relPath = String(url.searchParams.get('path') || '');
          try {
            sendJson({ ok: true, botId, kind, note: readDiaryNote(bot.bmDir, relPath) });
          } catch (err) {
            sendJson({ ok: false, error: err?.message ?? '读取日记失败' }, 400);
          }
          return;
        }
        sendJson({ ok: false, error: '不支持的日志类型' }, 400);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/fleet/bot/model') {
        const body = await readBody();
        const bot = botMap.get(String(body.botId || ''));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const provider = typeof body.provider === 'string' ? body.provider.trim() : '';
        const model = typeof body.model === 'string' ? body.model.trim() : '';
        if (!provider || /[\r\n\0]/.test(provider) || provider.length > 80) {
          sendJson({ ok: false, error: 'provider 无效' }, 400);
          return;
        }
        if (!model || /[\r\n\0]/.test(model) || model.length > 160) {
          sendJson({ ok: false, error: 'model 无效' }, 400);
          return;
        }
        let effort;
        if (body.reasoningEffort !== undefined && body.reasoningEffort !== null && body.reasoningEffort !== '') {
          effort = String(body.reasoningEffort).trim().toLowerCase();
          if (!VALID_EFFORTS.has(effort)) {
            sendJson({ ok: false, error: `reasoningEffort 无效：${effort}` }, 400);
            return;
          }
        }
        let fallbackChain;
        if (body.fallbackChain !== undefined) {
          if (!Array.isArray(body.fallbackChain) || body.fallbackChain.length > 12) {
            sendJson({ ok: false, error: 'fallbackChain 必须是长度不超过 12 的数组' }, 400);
            return;
          }
          fallbackChain = body.fallbackChain
            .map((e) => String(e ?? '').trim())
            .filter((e) => e && !/[\r\n\0]/.test(e) && e.length <= 200);
        }

        const cfg = readJsonSafe(bot.configFile, null);
        if (!cfg || typeof cfg !== 'object') {
          sendJson({ ok: false, error: `无法读取配置文件：${bot.configFile}` }, 500);
          return;
        }
        const targetEngine = resolveRuntimeEngine(cfg);
        if (targetEngine !== 'direct') {
          const catalog = await buildCatalog();
          const check = validateCatalogModelChoice(catalog, provider, model, effort, fallbackChain);
          if (!check.ok) {
            sendJson({ ok: false, error: check.error }, 400);
            return;
          }
        }
        const nextDsh = {
          ...(cfg.dsh ?? {}),
          provider,
          model,
          ...(effort !== undefined ? { reasoningEffort: effort } : {}),
          ...(fallbackChain !== undefined ? { fallbackChain } : {}),
        };

        let appliedLive = false;
        const consolePort = Number(cfg.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (await checkTcpPort('127.0.0.1', consolePort, 500)) {
          const botToken = readBotConsoleToken(bot);
          const push = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/dsh/model`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(botToken ? { 'x-console-token': botToken } : {}),
            },
            body: {
              provider,
              model,
              ...(effort !== undefined ? { reasoningEffort: effort } : {}),
              ...(fallbackChain !== undefined ? { fallbackChain } : {}),
            },
            timeoutMs: 2500,
          });
          if (!push.ok && push.status >= 400 && push.status < 500 && push.data?.error) {
            sendJson({ ok: false, error: push.data.error }, push.status);
            return;
          }
          appliedLive = Boolean(push.ok && push.data?.ok);
        }

        cfg.dsh = nextDsh;
        atomicWriteJsonFile(bot.configFile, cfg, { mode: 0o600, beforeRename: hardenFile });

        sendJson({
          ok: true,
          botId: bot.id,
          appliedLive,
          dsh: {
            provider: nextDsh.provider,
            model: nextDsh.model,
            reasoningEffort: nextDsh.reasoningEffort,
            fallbackChain: Array.isArray(nextDsh.fallbackChain) ? nextDsh.fallbackChain : [],
          },
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/fleet/bot/power') {
        const body = await readBody();
        const bot = botMap.get(String(body.botId || ''));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const action = String(body.action || '');
        if (!['start', 'stop', 'restart'].includes(action)) {
          sendJson({ ok: false, error: 'action 仅支持 start / stop / restart' }, 400);
          return;
        }
        const result = await powerRunner(bot, action);
        sendJson(result);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/fleet/memory/active') {
        const bot = botMap.get(String(url.searchParams.get('botId') || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法读取主动记忆状态` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/memory/active`, {
          headers: botToken ? { 'x-console-token': botToken } : {},
          timeoutMs: 3000,
        });
        sendJson(res.data || { ok: false, error: res.error || '读取主动记忆失败' }, res.ok ? 200 : (res.status || 502));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/fleet/memory/consolidate') {
        const body = await readBody();
        const bot = botMap.get(String(body.botId || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法触发记忆提纯` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/memory/active/consolidate`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(botToken ? { 'x-console-token': botToken } : {}),
          },
          body: {
            force: body.force !== false,
            dryRun: body.dryRun === true,
            reason: body.reason || undefined,
          },
          timeoutMs: 65000,
        });
        sendJson(res.data || { ok: false, error: res.error || '记忆提纯请求失败' }, res.ok ? 200 : (res.status || 502));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/fleet/memory/rollback') {
        const body = await readBody();
        const bot = botMap.get(String(body.botId || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法回滚记忆快照` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/memory/active/rollback`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(botToken ? { 'x-console-token': botToken } : {}),
          },
          body: { archiveId: String(body.archiveId || '').trim() },
          timeoutMs: 5000,
        });
        sendJson(res.data || { ok: false, error: res.error || '回滚请求失败' }, res.ok ? 200 : (res.status || 400));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/fleet/memory/rollover') {
        const bot = botMap.get(String(url.searchParams.get('botId') || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法读取会话滚动状态` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/memory/rollover`, {
          headers: botToken ? { 'x-console-token': botToken } : {},
          timeoutMs: 3000,
        });
        sendJson(res.data || { ok: false, error: res.error || '读取会话滚动状态失败' }, res.ok ? 200 : (res.status || 502));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/fleet/memory/rollover/run') {
        const body = await readBody();
        const bot = botMap.get(String(body.botId || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法执行会话滚动检测` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/memory/rollover/run`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(botToken ? { 'x-console-token': botToken } : {}),
          },
          body: {
            force: body.force === true,
            dryRun: body.dryRun !== false,
            sessionId: body.sessionId ? String(body.sessionId) : undefined,
          },
          timeoutMs: 65000,
        });
        sendJson(res.data || { ok: false, error: res.error || '会话滚动请求失败' }, res.ok ? 200 : (res.status || 502));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/fleet/cron/jobs') {
        const bot = botMap.get(String(url.searchParams.get('botId') || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法读取周期日程` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}/api/cron/jobs`, {
          headers: botToken ? { 'x-console-token': botToken } : {},
          timeoutMs: 3000,
        });
        sendJson(res.data || { ok: false, error: res.error || '读取周期日程失败' }, res.ok ? 200 : (res.status || 502));
        return;
      }

      if (req.method === 'POST' && (
        url.pathname === '/api/fleet/cron/jobs'
        || url.pathname === '/api/fleet/cron/jobs/toggle'
        || url.pathname === '/api/fleet/cron/jobs/delete'
        || url.pathname === '/api/fleet/cron/jobs/run'
      )) {
        const body = await readBody();
        const bot = botMap.get(String(body.botId || 'bot2'));
        if (!bot) { sendJson({ ok: false, error: '未知的 botId' }, 404); return; }
        const cfg = readJsonSafe(bot.configFile, {});
        const consolePort = Number(cfg?.consolePort) || (bot.id === 'bot1' ? 3200 : 3201);
        if (!(await checkTcpPort('127.0.0.1', consolePort, 500))) {
          sendJson({ ok: false, error: `${bot.name} 当前离线，无法操作周期日程` }, 503);
          return;
        }
        const botToken = readBotConsoleToken(bot);
        const targetPath = url.pathname.replace('/api/fleet', '/api');
        const forwardBody = { ...body };
        delete forwardBody.botId;
        const res = await fetchJsonSafe(`http://127.0.0.1:${consolePort}${targetPath}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(botToken ? { 'x-console-token': botToken } : {}),
          },
          body: forwardBody,
          timeoutMs: 10000,
        });
        sendJson(res.data || { ok: false, error: res.error || '周期日程请求失败' }, res.ok ? 200 : (res.status || 400));
        return;
      }

      sendJson({ ok: false, error: '接口不存在' }, 404);
    } catch (error) {
      const status = Number(error?.status) || 500;
      sendJson({ ok: false, error: String(error?.message ?? error) }, status);
    }
  });

  return {
    server,
    token: consoleToken,
    tokenFile,
    start() {
      return new Promise((resolve, reject) => {
        const onErr = (err) => reject(err);
        server.once('error', onErr);
        server.listen(boundPort, '127.0.0.1', () => {
          server.off('error', onErr);
          const addr = server.address();
          boundPort = typeof addr === 'object' && addr ? addr.port : boundPort;
          resolve({ port: boundPort, token: consoleToken, url: `http://127.0.0.1:${boundPort}/` });
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    const argvReal = fs.realpathSync(path.resolve(process.argv[1]));
    const selfReal = fs.realpathSync(fileURLToPath(metaUrl));
    return process.platform === 'win32'
      ? argvReal.toLowerCase() === selfReal.toLowerCase()
      : argvReal === selfReal;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === metaUrl;
  }
}

const isEntrypoint = isMainModule(import.meta.url);
if (isEntrypoint) {
  const argv = process.argv.slice(2);
  const portIdx = argv.indexOf('--port');
  const port = portIdx >= 0 && argv[portIdx + 1] ? Number(argv[portIdx + 1]) : Number(process.env.FLEET_CONSOLE_PORT || DEFAULT_PORT);
  const instance = createFleetConsoleServer({ port });
  const info = await instance.start();
  console.log(`[fleet-console] 已启动：${info.url}`);
  console.log(`[fleet-console] 令牌文件：${instance.tokenFile}`);
}
