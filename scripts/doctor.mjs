#!/usr/bin/env node
// doctor.mjs — Read-only 6-layer health check for peer-fleet.
// Never prints access tokens, API keys, or peer secrets.
//
// Usage:
//   npm run doctor
//   node scripts/doctor.mjs --json

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { discoverDshPort } from '../src/dsh-port-discovery.js';
import { readJsonSafe } from '../src/core/file-store.js';
import { loadDshYaml, detectPreferredProfile } from './dsh-modules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, '..');
const EXPECTED_BUNDLES = ['qq-mode-console', 'qq-agent-presets', 'dsh-memosync', 'qq-fleet-console'];

function argVal(argv, flag) {
  const idx = argv.indexOf(flag);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : '';
}

function isNodeVersionOk(ver) {
  const [maj, min] = String(ver || '0.0.0').split('.').map(Number);
  return maj > 22 || (maj === 22 && min >= 13);
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

function portOf(rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''));
    return Number(u.port) || (u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80);
  } catch {
    return 0;
  }
}

function detectProfile(dshHome, explicit) {
  return detectPreferredProfile(dshHome, explicit);
}

async function fetchJsonSafe(url, { headers = {}, timeoutMs = 1500 } = {}) {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, error: String(err?.message ?? err) };
  }
}

const argv = process.argv.slice(2);
const rootArg = argVal(argv, '--root');
const root = rootArg ? path.resolve(rootArg) : DEFAULT_ROOT;
const dshHomeArg = argVal(argv, '--dsh-home');
const dshHome = dshHomeArg ? path.resolve(dshHomeArg) : (process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
const profile = detectProfile(dshHome, argVal(argv, '--profile'));
const asJson = argv.includes('--json');

const items = [];
const push = (id, status, message, hint = '') => items.push({ id, status, message, ...(hint ? { hint } : {}) });

// 1. Node version
if (isNodeVersionOk(process.versions.node)) {
  push('node', 'ok', `Node.js 版本 ${process.versions.node}（满足 >= 22.13）`);
} else {
  push('node', 'fail', `Node.js 版本 ${process.versions.node} 过低（要求 >= 22.13）`, '请升级到 Node.js 22.13+ 或 24 LTS');
}

// 2. Config files & symmetry
const bot1File = path.join(root, 'config.json');
const bot2File = fs.existsSync(path.join(root, 'bots', 'bot2', 'config.json'))
  ? path.join(root, 'bots', 'bot2', 'config.json')
  : (fs.existsSync(path.join(root, 'bots', 'gemini', 'config.json'))
    ? path.join(root, 'bots', 'gemini', 'config.json')
    : path.join(root, 'bots', 'bot2', 'config.json'));

const bots = [];
const bot1Cfg = fs.existsSync(bot1File) ? readJsonSafe(bot1File, null) : null;
if (!fs.existsSync(bot1File)) {
  push('config:bot1', 'fail', '未找到 config.json', '运行 npm run init 向导自动生成配置');
} else if (!bot1Cfg || typeof bot1Cfg !== 'object') {
  push('config:bot1', 'fail', 'config.json 不是合法 JSON', '检查 JSON 语法或重新运行 npm run init');
} else {
  bots.push({ id: 'bot1', file: bot1File, cfg: bot1Cfg });
  push('config:bot1', 'ok', `已加载 config.json（consolePort=${bot1Cfg.consolePort ?? 3200}）`);
}

const bot2Cfg = fs.existsSync(bot2File) ? readJsonSafe(bot2File, null) : null;
if (fs.existsSync(bot2File)) {
  if (!bot2Cfg || typeof bot2Cfg !== 'object') {
    push('config:bot2', 'fail', `${path.relative(root, bot2File)} 不是合法 JSON`, '检查 JSON 语法或重新运行 npm run init');
  } else {
    bots.push({ id: 'bot2', file: bot2File, cfg: bot2Cfg });
    push('config:bot2', 'ok', `已加载 ${path.relative(root, bot2File)}（consolePort=${bot2Cfg.consolePort ?? 3201}）`);
  }
}

for (const b of bots) {
  const c = b.cfg;
  if (!Number(c.ownerQQ)) {
    push(`config:${b.id}:owner`, 'warn', `${b.id} 未设置 ownerQQ（管理员命令与私聊读文件将不可用）`, '在配置中填入你的管理员 QQ 号');
  }
  const hasAllow = (Array.isArray(c.allow?.groups) && c.allow.groups.length > 0)
    || (Array.isArray(c.allow?.private) && c.allow.private.length > 0);
  if (!hasAllow && c.allow?.allowAllWhenEmpty !== true && c.allowAllWhenEmpty !== true) {
    push(`config:${b.id}:allow`, 'warn', `${b.id} 白名单为空且 allowAllWhenEmpty=false，不会响应任何 QQ 消息`, '在 allow.groups / allow.private 填入测试群号或私聊 QQ');
  }
  if (c.socialV2?.wake?.preSleepWaitEnabled === true) {
    push(`config:${b.id}:presleep`, 'warn', `${b.id} 开启了旧版 preSleepWaitEnabled=true，可能导致收尾被阻塞`, '建议设为 false（新版已由 replyCheck 兜底）');
  }
}

if (bots.length === 2) {
  const [b1, b2] = [bots[0].cfg, bots[1].cfg];
  const cp1 = Number(b1.consolePort) || 3200;
  const cp2 = Number(b2.consolePort) || 3201;
  if (cp1 === cp2) {
    push('config:ports:console', 'fail', `bot1 与 bot2 共用了控制台端口 ${cp1}`, '将 bot2 的 consolePort 改为 3201');
  }
  const h1 = portOf(b1.snowluma?.httpUrl);
  const h2 = portOf(b2.snowluma?.httpUrl);
  const w1 = portOf(b1.snowluma?.wsUrl);
  const w2 = portOf(b2.snowluma?.wsUrl);
  if ((h1 && h1 === h2) || (w1 && w1 === w2)) {
    push('config:ports:onebot', 'fail', `bot1 与 bot2 的 OneBot 端口冲突（bot1: ${h1}/${w1}，bot2: ${h2}/${w2}）`, '在 OneBot 协议端将 bot2 改为独立端口（如 3002/3003），再运行 npm run sync:snowluma');
  } else {
    push('config:ports:onebot', 'ok', `双 Bot OneBot 端口无冲突（bot1: ${h1}/${w1}，bot2: ${h2}/${w2}）`);
  }

  const p1 = b1.socialV2?.peer || {};
  const p2 = b2.socialV2?.peer || {};
  if (p1.enabled && p2.enabled) {
    if (!p1.secret || p1.secret !== p2.secret) {
      push('config:peer:secret', 'fail', '双 Bot 的 socialV2.peer.secret 为空或两端不一致', '确保两份配置填写相同的随机 peer.secret');
    } else if (!p1.coordinatorUrl || p1.coordinatorUrl !== p2.coordinatorUrl) {
      push('config:peer:coordinator', 'warn', `双 Bot coordinatorUrl 不一致（bot1=${p1.coordinatorUrl || '空'}，bot2=${p2.coordinatorUrl || '空'}），可能导致抽签撞成双后手`, '两端统一填 http://127.0.0.1:3200');
    } else {
      push('config:peer', 'ok', `双 Bot 协同配置对称（coordinator=${p1.coordinatorUrl}）`);
    }
  }
}

// 3. OneBot HTTP probes
for (const b of bots) {
  const httpUrl = String(b.cfg.snowluma?.httpUrl || '').replace(/\/+$/, '');
  const token = String(b.cfg.snowluma?.accessToken || '');
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  if (!httpUrl) {
    push(`onebot:${b.id}`, 'fail', `${b.id} 未配置 snowluma.httpUrl`, '填写 OneBot HTTP 地址（如 http://127.0.0.1:3000）');
    continue;
  }
  const [login, status] = await Promise.all([
    fetchJsonSafe(`${httpUrl}/get_login_info`, { headers }),
    fetchJsonSafe(`${httpUrl}/get_status`, { headers }),
  ]);
  if (!login.ok) {
    const reason = login.status === 401 || login.status === 403 ? `HTTP ${login.status}（令牌不匹配）` : (login.error || `HTTP ${login.status}`);
    push(`onebot:${b.id}`, 'warn', `${b.id} OneBot 未连通（${httpUrl}）：${reason}`, '确认 OneBot 协议端已启动并登录对应小号；SnowLuma 用户可运行 npm run sync:snowluma');
    continue;
  }
  const uid = String(login.data?.data?.user_id || '');
  const expectUid = String(b.cfg.snowluma?.selfQQ || '').trim();
  const online = status.ok ? status.data?.data?.online !== false : true;
  if (expectUid && expectUid !== '0' && uid && uid !== expectUid) {
    push(`onebot:${b.id}`, 'warn', `${b.id} OneBot 返回账号 ${uid}，与配置的 selfQQ=${expectUid} 不一致`, '检查端口是否配错或两个账号端口互换');
  } else {
    push(`onebot:${b.id}`, 'ok', `${b.id} OneBot 在线（${httpUrl}，账号=${uid || '?'}，online=${online}）`);
  }
}

// 4. Runtime engine checks (Direct vs DSH)
const dshBots = bots.filter((b) => String(b.cfg.runtime?.engine || 'dsh').toLowerCase() !== 'direct');
const directBots = bots.filter((b) => String(b.cfg.runtime?.engine || 'dsh').toLowerCase() === 'direct');
const anyDsh = dshBots.length > 0;

if (directBots.length > 0) {
  push('runtime:mode', 'ok', anyDsh
    ? `混合运行模式（Direct=${directBots.length} / DSH=${dshBots.length}）`
    : `全部 Bot 运行在 Direct 免 DSH 直连模式（${directBots.length} 个实例，零 Python 依赖）`);
  for (const b of directBots) {
    const baseUrl = String(b.cfg.runtime?.baseUrl || '').trim();
    const envName = String(b.cfg.runtime?.apiKeyEnv || '').trim();
    const hasKey = Boolean(String(b.cfg.runtime?.apiKey || '').trim())
      || Boolean(envName && process.env[envName])
      || Boolean(process.env.PEER_FLEET_LLM_API_KEY || process.env.OPENAI_API_KEY);
    if (!baseUrl) {
      push(`runtime:${b.id}:url`, 'fail', `${b.id} 为 Direct 模式但未配置 runtime.baseUrl`, '填入 OpenAI 兼容端点，如 https://api.deepseek.com/v1');
      continue;
    }
    let parsedUrl = null;
    try { parsedUrl = new URL(baseUrl); } catch {}
    if (!parsedUrl || (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:')) {
      push(`runtime:${b.id}:url`, 'fail', `${b.id} 的 runtime.baseUrl 非法：${baseUrl}`);
      continue;
    }
    const loopback = isLoopbackUrl(baseUrl);
    if (!loopback && parsedUrl.protocol === 'http:' && b.cfg.runtime?.allowInsecureHttp !== true) {
      push(`runtime:${b.id}:url`, 'fail', `${b.id} 的 runtime.baseUrl 对非回环地址使用明文 HTTP`, '请改用 HTTPS 或显式设置 runtime.allowInsecureHttp=true');
      continue;
    }
    if (loopback) {
      const modelsUrl = `${baseUrl.replace(/\/+$/, '')}/models`;
      const headers = hasKey ? { Authorization: `Bearer ${String(b.cfg.runtime?.apiKey || (envName ? process.env[envName] : '') || process.env.PEER_FLEET_LLM_API_KEY || process.env.OPENAI_API_KEY || '').trim()}` } : {};
      const probe = await fetchJsonSafe(modelsUrl, { headers, timeoutMs: 1500 });
      if (probe.ok || probe.status === 401 || probe.status === 404) {
        push(`runtime:${b.id}:endpoint`, 'ok', `${b.id} Direct 回环端点可达（${parsedUrl.origin}）`);
      } else {
        push(`runtime:${b.id}:endpoint`, 'warn', `${b.id} Direct 回环端点暂不可达（${parsedUrl.origin}）`, '确认本地模型服务（如 Ollama / vLLM）已启动');
      }
    } else if (!hasKey) {
      push(`runtime:${b.id}:key`, 'warn', `${b.id} 远程 Direct 端点尚未检测到 API Key（${envName || 'OPENAI_API_KEY'}）`, '设置对应环境变量或在本地 config.json 的 runtime.apiKey 中填写');
    } else {
      push(`runtime:${b.id}:endpoint`, 'ok', `${b.id} Direct 远程 HTTPS 端点已配置（${parsedUrl.origin}，API Key 已就绪）`);
    }
  }
}

const skipDshDiscover = argv.includes('--skip-dsh-discover');
if (anyDsh) {
  const discovered = skipDshDiscover ? null : await discoverDshPort().catch(() => null);
  if (skipDshDiscover) {
    push('dsh:server', 'warn', '已跳过 DSH 端口扫描（--skip-dsh-discover）');
  } else if (discovered?.baseUrl) {
    push('dsh:server', 'ok', `DSH 服务在线（${discovered.baseUrl}，来源=${discovered.source}）`);
  } else {
    push('dsh:server', 'warn', '未探测到运行中的 DSH 服务', '请启动 DeepSeek Harness 桌面端或确认端口配置');
  }

  const pkgFile = path.join(dshHome, 'profiles', profile, 'package.json');
  const cordisFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
  if (!fs.existsSync(pkgFile)) {
    push('dsh:profile', 'warn', `未找到 DSH profile（${profile}）`, '运行 npm run setup:dsh 安装预设与插件');
  } else {
    const pkg = readJsonSafe(pkgFile, {});
    const bundles = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : [];
    const missingBundles = EXPECTED_BUNDLES.filter((n) => !bundles.includes(n));
    if (missingBundles.length > 0) {
      push('dsh:bundles', 'warn', `DSH profile (${profile}) 缺少 bundle：${missingBundles.join(', ')}`, '运行 npm run setup:dsh 自动补齐');
    } else {
      push('dsh:bundles', 'ok', `DSH profile (${profile}) 已注册全部 4 个核心 bundle`);
    }

    if (fs.existsSync(cordisFile)) {
      try {
        const doc = loadDshYaml(fs.readFileSync(cordisFile, 'utf8'));
        const mcp = (Array.isArray(doc) ? doc : []).flatMap((op) => (Array.isArray(op?.insert) ? op.insert : []));
        const snow = mcp.find((e) => e?.id === 'mcp-snowluma');
        const arg0 = String(snow?.config?.args?.[0] || '');
        if (!snow) {
          push('dsh:mcp', 'warn', 'cordis.patch.yml 缺少 mcp-snowluma', '运行 npm run setup:dsh');
        } else if (arg0 && !arg0.toLowerCase().includes(path.basename(root).toLowerCase())) {
          push('dsh:mcp', 'warn', `mcp-snowluma 当前指向其它目录：${arg0}`, '运行 npm run setup:dsh 切换到当前 peer-fleet 目录');
        } else {
          push('dsh:mcp', 'ok', `mcp-snowluma 已指向当前目录`);
        }
      } catch (err) {
        push('dsh:mcp', 'warn', `解析 cordis.patch.yml 失败：${err?.message ?? err}`);
      }
    }
  }

  // 5. Model registration check against settings.yaml (DSH bots only)
  const settingsFile = path.join(dshHome, 'settings.yaml');
  if (fs.existsSync(settingsFile) && dshBots.length > 0) {
    let providers = {};
    try {
      const doc = yaml.load(fs.readFileSync(settingsFile, 'utf8'));
      providers = doc?.['llm-pi-ai']?.providers || {};
    } catch {}
    for (const b of dshBots) {
      const prov = String(b.cfg.dsh?.provider || '').trim();
      const model = String(b.cfg.dsh?.model || '').trim();
      if (!prov || !model) {
        push(`model:${b.id}`, 'warn', `${b.id} 未设置 dsh.provider / dsh.model`);
        continue;
      }
      const provObj = providers[prov];
      if (!provObj) {
        push(`model:${b.id}`, 'warn', `${b.id} 使用的 provider「${prov}」未在 settings.yaml 中找到（可能为内置渠道）`);
        continue;
      }
      const registered = (provObj.models || []).some((m) => String(m?.id || '') === model);
      if (registered) {
        push(`model:${b.id}`, 'ok', `${b.id} 模型已注册：${prov}/${model}`);
      } else {
        push(`model:${b.id}`, 'warn', `${b.id} 模型 ${prov}/${model} 未在 settings.yaml 中找到`, '检查模型拼写或在 http://127.0.0.1:3202/ 下拉框重新选择');
      }
    }
  }
}

// 6. Utility LLM checks (Active Memory / Offline Diary)
for (const b of bots) {
  for (const [kind, sec] of [
    ['activeMemory', b.cfg.memoryV2?.active],
    ['diary', b.cfg.memoryV2?.diary ?? b.cfg.offlineDiary],
  ]) {
    if (!sec?.enabled) continue;
    const apiUrl = String(sec.apiUrl || '').trim();
    const loopback = isLoopbackUrl(apiUrl);
    if (!apiUrl) {
      push(`llm:${b.id}:${kind}`, 'fail', `${b.id} 已启用 ${kind} 但未配置 apiUrl`);
    } else if (!loopback && sec.allowRemote !== true) {
      push(`llm:${b.id}:${kind}`, 'fail', `${b.id} 的 ${kind} 指向公网地址但 allowRemote !== true`, '公网 HTTPS API 请显式设置 allowRemote: true 并填写 apiKey');
    } else if (loopback) {
      const origin = new URL(apiUrl).origin;
      const probe = await fetchJsonSafe(`${origin}/v1/models`, { timeoutMs: 1500 });
      if (probe.ok || probe.status === 401 || probe.status === 404) {
        push(`llm:${b.id}:${kind}`, 'ok', `${b.id} ${kind} 回环端点可达（${origin}）`);
      } else {
        push(`llm:${b.id}:${kind}`, 'warn', `${b.id} ${kind} 回环端点暂不可达（${origin}）`, '确认本地模型代理（如 Ollama 或本地 OpenAI 兼容代理）已启动');
      }
    } else {
      push(`llm:${b.id}:${kind}`, 'ok', `${b.id} ${kind} 已配置公网 HTTPS 端点（allowRemote=true，apiKey=${sec.apiKey ? '已设置' : '未设置'}）`);
    }
  }
}

const hasFail = items.some((i) => i.status === 'fail');
const hasWarn = items.some((i) => i.status === 'warn');

if (asJson) {
  console.log(JSON.stringify({ ok: !hasFail, hasWarn, root, dshHome, profile, items }, null, 2));
} else {
  console.log(`\n=== peer-fleet 环境体检（${root}）===`);
  for (const it of items) {
    const icon = it.status === 'ok' ? '✅' : (it.status === 'warn' ? '⚠️' : '❌');
    console.log(`${icon} ${it.message}`);
    if (it.hint) console.log(`   ↳ 建议：${it.hint}`);
  }
  const summary = hasFail ? '发现需修复项（见上方 ❌）' : (hasWarn ? '无阻塞故障，但有提示项（见上方 ⚠️）' : '全部检查通过！');
  console.log(`\n结论：${summary}\n`);
}
process.exit(hasFail ? 1 : 0);
