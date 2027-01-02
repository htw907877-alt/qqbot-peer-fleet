#!/usr/bin/env node
// init-wizard.mjs — Beginner-friendly interactive config generator for peer-fleet.
// Detects DSH port, settings.yaml models, and SnowLuma onebot_<QQ>.json automatically.
// Never echoes tokens or peer.secret to stdout.
//
// Usage:
//   npm run init
//   node scripts/init-wizard.mjs --non-interactive --dual=true --owner=100000003 --group=200000001 --bot1-qq=100000001 --bot2-qq=100000002 --force

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { discoverDshPort } from '../src/dsh-port-discovery.js';
import { atomicWriteJsonFile, readJsonSafe } from '../src/core/file-store.js';
import { hardenFile } from '../src/state-acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseFlags(argv) {
  const map = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      map.set(a.slice(2, eq), a.slice(eq + 1));
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      map.set(a.slice(2), argv[i + 1]);
      i += 1;
    } else {
      map.set(a.slice(2), 'true');
    }
  }
  return map;
}

function parseModelRef(raw, fallbackProvider = 'openai', fallbackModel = 'deepseek-chat') {
  const s = String(raw || '').trim();
  if (!s) return { provider: fallbackProvider, model: fallbackModel };
  const slash = s.indexOf('/');
  if (slash <= 0) return { provider: fallbackProvider, model: s };
  return { provider: s.slice(0, slash), model: s.slice(slash + 1) };
}

function loadAvailableModels(dshHome) {
  const file = path.join(dshHome, 'settings.yaml');
  if (!fs.existsSync(file)) return [];
  try {
    const doc = yaml.load(fs.readFileSync(file, 'utf8'));
    const provs = doc?.['llm-pi-ai']?.providers || {};
    const list = [];
    for (const [prov, cfg] of Object.entries(provs)) {
      for (const m of (cfg?.models || [])) {
        if (!m?.id) continue;
        list.push({ provider: prov, model: String(m.id), ref: `${prov}/${m.id}` });
      }
    }
    return list;
  } catch {
    return [];
  }
}

function readSnowLumaOneBot(snowDir, selfQQ) {
  const qq = String(selfQQ || '').trim();
  if (!qq || qq === '0') return null;
  const f = path.join(snowDir, 'config', `onebot_${qq}.json`);
  if (!fs.existsSync(f)) return null;
  const data = readJsonSafe(f, null);
  const httpSrv = data?.networks?.httpServers?.[0];
  const wsSrv = data?.networks?.wsServers?.[0];
  if (!httpSrv?.port || !wsSrv?.port) return null;
  const hHost = String(httpSrv.host || '127.0.0.1');
  const wHost = String(wsSrv.host || '127.0.0.1');
  const hPath = String(httpSrv.path || '').replace(/^\/+/, '').replace(/\/+$/, '');
  const wPath = String(wsSrv.path || '').replace(/^\/+/, '');
  const hTok = String(httpSrv.accessToken || '').trim();
  const wTok = String(wsSrv.accessToken || '').trim();
  const wsObj = new URL(`ws://${wHost}:${Number(wsSrv.port)}${wPath ? `/${wPath}` : '/'}`);
  if (wTok && hTok && wTok !== hTok) wsObj.searchParams.set('access_token', wTok);
  return {
    httpUrl: `http://${hHost}:${Number(httpSrv.port)}${hPath ? `/${hPath}` : ''}`,
    wsUrl: wsObj.search ? wsObj.toString() : `ws://${wHost}:${Number(wsSrv.port)}${wPath ? `/${wPath}` : ''}`,
    httpPort: Number(httpSrv.port),
    wsPort: Number(wsSrv.port),
    accessToken: hTok || wTok || '',
  };
}

function backupIfExists(file) {
  if (!fs.existsSync(file)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(file, `${file}.bak-${stamp}`);
}

const flags = parseFlags(process.argv.slice(2));
const nonInteractive = flags.get('non-interactive') === 'true';
const force = flags.get('force') === 'true';
const outRoot = path.resolve(flags.get('out-root') || REPO_ROOT);
const workspaceRoot = path.resolve(outRoot, '..');
const dshHome = path.resolve(flags.get('dsh-home') || process.env.DSH_HOME || path.join(os.homedir(), '.dsh'));
const snowDir = path.resolve(flags.get('snowluma-dir') || path.join(workspaceRoot, 'SnowLuma'));

const skipDshDiscover = flags.get('skip-dsh-discover') === 'true';
const dshUrlFlag = flags.get('dsh-url') || '';
const engineFlagRaw = String(flags.get('engine') || '').trim().toLowerCase();
const baseUrlFlag = String(flags.get('base-url') || '').trim();
const apiKeyFlag = String(flags.get('api-key') || '').trim();
const apiKeyEnvFlag = String(flags.get('api-key-env') || '').trim();
const inferredNonInteractiveEngine = engineFlagRaw === 'dsh' || engineFlagRaw === 'direct'
  ? engineFlagRaw
  : ((baseUrlFlag || apiKeyFlag || apiKeyEnvFlag)
    ? 'direct'
    : (flags.has('dsh-home') || dshUrlFlag ? 'dsh' : 'direct'));
const dshDiscovered = (skipDshDiscover || dshUrlFlag || (nonInteractive && inferredNonInteractiveEngine === 'direct'))
  ? null
  : await discoverDshPort().catch(() => null);
const defaultDshUrl = dshUrlFlag || dshDiscovered?.baseUrl || 'http://127.0.0.1:3080';
const models = loadAvailableModels(dshHome);

let rl = null;
const ask = async (label, fallback = '') => {
  const suffix = fallback ? ` [${fallback}]` : '';
  const ans = (await rl.question(`${label}${suffix}: `)).trim();
  return ans || fallback;
};

const pickModel = async (label, fallbackRef) => {
  if (models.length === 0) {
    return parseModelRef(await ask(`${label}（格式 provider/model）`, fallbackRef));
  }
  const preview = models.slice(0, 12);
  console.log(`\n检测到 ${models.length} 个本地 DSH 模型（输入序号或直接输入 provider/model）：`);
  preview.forEach((m, i) => console.log(`  [${i + 1}] ${m.ref}`));
  const raw = await ask(label, fallbackRef);
  const idx = Number(raw);
  if (Number.isInteger(idx) && idx >= 1 && idx <= preview.length) {
    return { provider: preview[idx - 1].provider, model: preview[idx - 1].model };
  }
  return parseModelRef(raw);
};

try {
  const bot1Out = path.join(outRoot, 'config.json');
  const bot2Out = path.join(outRoot, 'bots', 'bot2', 'config.json');

  let dual = flags.get('dual') === 'true';
  let engine = inferredNonInteractiveEngine;
  let directBaseUrl = baseUrlFlag || 'https://api.deepseek.com/v1';
  let kVal = apiKeyFlag;
  let directApiKeyEnv = apiKeyEnvFlag || 'OPENAI_API_KEY';
  let ownerQQ = Number(flags.get('owner') || 0);
  let groupId = Number(flags.get('group') || 0);
  let bot1QQ = String(flags.get('bot1-qq') || '').trim();
  let bot2QQ = String(flags.get('bot2-qq') || '').trim();
  let model1 = parseModelRef(flags.get('model1') || (models[0]?.ref || 'openai/deepseek-chat'));
  let model2 = parseModelRef(flags.get('model2') || (models[1]?.ref || models[0]?.ref || 'openai/deepseek-chat'));
  let useMem = flags.get('active-memory') === 'true';
  let utilityUrlFlag = flags.get('utility-url') || '';
  let utilityKeyFlag = flags.get('utility-key') || '';
  let onebot1HttpFlag = flags.get('onebot1-http') || '';
  let onebot1WsFlag = flags.get('onebot1-ws') || '';
  let onebot1TokFlag = flags.get('onebot1-token') || '';
  let onebot2HttpFlag = flags.get('onebot2-http') || '';
  let onebot2WsFlag = flags.get('onebot2-ws') || '';
  let onebot2TokFlag = flags.get('onebot2-token') || '';

  if (!nonInteractive) {
    rl = readline.createInterface({ input, output });
    console.log('\n=== peer-fleet 交互式配置向导（仅写入本地 .gitignore 文件，不回显令牌）===\n');
    if (fs.existsSync(bot1Out) && !force) {
      const ov = (await ask('检测到已有 config.json，是否覆盖（会自动备份旧文件）？(y/N)', 'N')).toLowerCase();
      if (ov !== 'y' && ov !== 'yes') {
        console.log('[init] 已取消，未修改任何文件。');
        process.exit(0);
      }
    }
    const modeAns = (await ask('部署模式：1=单 Bot，2=双 Bot 同群协同', '2')).trim();
    dual = modeAns === '2';
    const engAns = (await ask('运行引擎：1=Direct 直连模式（推荐，免装 DSH，任意 OpenAI 兼容 API），2=DSH 模式', '1')).trim();
    engine = engAns === '2' ? 'dsh' : 'direct';
    if (engine === 'direct') {
      directBaseUrl = await ask('OpenAI 兼容 API Base URL', directBaseUrl);
      directApiKeyEnv = await ask('API Key 环境变量名（推荐留用 OPENAI_API_KEY，不落盘密钥）', directApiKeyEnv);
      const rawKey = await ask('直接写入 API Key（可选，留空则从环境变量读取）', '');
      if (rawKey) kVal = rawKey;
    }
    ownerQQ = Number(await ask('你的管理员 QQ 号（ownerQQ）', '0')) || 0;
    groupId = Number(await ask('测试群号（留空则白名单默认拒绝全部）', '0')) || 0;
    bot1QQ = await ask('Bot 1（小号一）QQ 号（可留空）', '');
    model1 = await pickModel('Bot 1 模型', model1.provider + '/' + model1.model);
    if (dual) {
      bot2QQ = await ask('Bot 2（小号二）QQ 号（可留空）', '');
      model2 = await pickModel('Bot 2 模型', model2.provider + '/' + model2.model);
    }
    const amAns = (await ask('是否启用主动记忆（需 Ollama / 本地 OpenAI 兼容端点，或远程 HTTPS API Key）？(y/N)', 'N')).toLowerCase();
    useMem = amAns === 'y' || amAns === 'yes';
    if (useMem && !utilityUrlFlag) {
      utilityUrlFlag = await ask('主动记忆 OpenAI 兼容接口地址', 'http://127.0.0.1:11434/v1/chat/completions');
      if (/^https:\/\//i.test(utilityUrlFlag) && !/^https:\/\/(?:127\.0\.0\.1|localhost|\[?::1\]?)(?:[:/]|$)/i.test(utilityUrlFlag)) {
        utilityKeyFlag = await ask('远程接口 API Key（可选，留空可后续在 config.json 填写）', '');
      }
    }
  }

  const sl1 = readSnowLumaOneBot(snowDir, bot1QQ);
  const sl2 = dual ? readSnowLumaOneBot(snowDir, bot2QQ) : null;

  if (!nonInteractive && !sl1 && !onebot1HttpFlag) {
    rl = rl || readline.createInterface({ input, output });
    console.log('\n未检测到 Bot 1 的 SnowLuma 配置（若使用 NapCat / Lagrange / LLOneBot 请直接输入端口）：');
    onebot1HttpFlag = await ask('Bot 1 OneBot HTTP 地址', 'http://127.0.0.1:3000');
    onebot1WsFlag = await ask('Bot 1 OneBot WebSocket 地址', 'ws://127.0.0.1:3001');
    onebot1TokFlag = await ask('Bot 1 OneBot Access Token（无则留空）', '');
  }
  if (!nonInteractive && dual && !sl2 && !onebot2HttpFlag) {
    rl = rl || readline.createInterface({ input, output });
    console.log('\n未检测到 Bot 2 的 SnowLuma 配置：');
    onebot2HttpFlag = await ask('Bot 2 OneBot HTTP 地址', 'http://127.0.0.1:3002');
    onebot2WsFlag = await ask('Bot 2 OneBot WebSocket 地址', 'ws://127.0.0.1:3003');
    onebot2TokFlag = await ask('Bot 2 OneBot Access Token（无则留空）', '');
  }

  const onebot1Http = onebot1HttpFlag || sl1?.httpUrl || 'http://127.0.0.1:3000';
  const onebot1Ws = onebot1WsFlag || sl1?.wsUrl || 'ws://127.0.0.1:3001';
  const tok1 = onebot1TokFlag || sl1?.accessToken || '';

  const onebot2Http = onebot2HttpFlag || sl2?.httpUrl || 'http://127.0.0.1:3002';
  const onebot2Ws = onebot2WsFlag || sl2?.wsUrl || 'ws://127.0.0.1:3003';
  const tok2 = onebot2TokFlag || sl2?.accessToken || '';

  const utilityUrl = utilityUrlFlag || 'http://127.0.0.1:11434/v1/chat/completions';
  const utilityAllowRemote = (() => {
    try {
      const u = new URL(utilityUrl);
      const isLoop = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname.toLowerCase());
      return !isLoop && u.protocol === 'https:';
    } catch {
      return false;
    }
  })();

  const peerSec = dual ? crypto.randomBytes(16).toString('hex') : '';
  const inWorkspace = outRoot === REPO_ROOT;
  const mem1Dir = inWorkspace
    ? path.join(workspaceRoot, '.dsh', 'bm-data-peer-bot1', 'memory')
    : path.join(outRoot, 'state', 'memory');
  const mem2Dir = inWorkspace
    ? path.join(workspaceRoot, '.dsh', 'bm-data-peer-bot2', 'memory')
    : path.join(outRoot, 'bots', 'bot2', 'state', 'memory');

  const tpl1 = readJsonSafe(path.join(REPO_ROOT, 'config.example.json'), {});
  const runtimeCfg = engine === 'direct'
    ? {
      engine: 'direct',
      baseUrl: directBaseUrl,
      apiKey: kVal,
      apiKeyEnv: directApiKeyEnv,
      nativeMemory: true,
    }
    : { engine: 'dsh' };
  const bot1Cfg = {
    ...tpl1,
    runtime: runtimeCfg,
    dsh: {
      ...(tpl1.dsh || {}),
      baseUrl: defaultDshUrl,
      provider: model1.provider,
      model: model1.model,
      reasoningEffort: 'medium',
      authToken: '',
      fallbackChain: [],
    },
    snowluma: {
      ...(tpl1.snowluma || {}),
      ...(bot1QQ ? { selfQQ: bot1QQ } : {}),
      httpUrl: onebot1Http,
      wsUrl: onebot1Ws,
      accessToken: tok1,
      followDiscoveredEndpoint: false,
      ...(fs.existsSync(snowDir) ? { homeDir: snowDir } : {}),
    },
    ownerQQ,
    allow: {
      private: ownerQQ > 0 ? [ownerQQ] : [],
      groups: groupId > 0 ? [groupId] : [],
      allowAllWhenEmpty: false,
    },
    consolePort: 3200,
    socialV2: {
      ...(tpl1.socialV2 || {}),
      wake: {
        ...(tpl1.socialV2?.wake || {}),
        preSleepWaitEnabled: false,
        preSleepWaitMs: 60000,
      },
      peer: {
        ...(tpl1.socialV2?.peer || {}),
        enabled: dual,
        selfId: 'bot1',
        selfName: 'Bot-Alpha',
        peerId: 'bot2',
        peerName: 'Bot-Beta',
        peerQQ: dual && bot2QQ ? Number(bot2QQ) : 0,
        coordinatorUrl: 'http://127.0.0.1:3200',
        peerApiUrl: 'http://127.0.0.1:3201',
        secret: peerSec,
        maxBotRepliesPerHumanTurn: 4,
        disableReplyCheck: true,
      },
    },
    memoryV2: {
      ...(tpl1.memoryV2 || {}),
      dir: mem1Dir,
      active: {
        ...(tpl1.memoryV2?.active || {}),
        enabled: useMem,
        apiUrl: useMem ? utilityUrl : (tpl1.memoryV2?.active?.apiUrl || ''),
        apiKey: useMem && utilityKeyFlag ? utilityKeyFlag : (tpl1.memoryV2?.active?.apiKey || ''),
        allowRemote: useMem ? utilityAllowRemote : false,
        models: [model1.model],
      },
    },
  };

  backupIfExists(bot1Out);
  atomicWriteJsonFile(bot1Out, bot1Cfg, { mode: 0o600, beforeRename: hardenFile });
  console.log(`✅ 已生成 ${path.relative(outRoot, bot1Out)}（OneBot=${onebot1Http} / 模型=${model1.provider}/${model1.model}${sl1 ? '，已自动同步 SnowLuma 令牌' : ''}）`);

  if (dual) {
    const tpl2 = readJsonSafe(path.join(REPO_ROOT, 'bots', 'bot2', 'config.example.json'), {});
    const bot2Cfg = {
      ...tpl2,
      runtime: runtimeCfg,
      dsh: {
        ...(tpl2.dsh || {}),
        baseUrl: defaultDshUrl,
        provider: model2.provider,
        model: model2.model,
        reasoningEffort: 'medium',
        authToken: '',
        fallbackChain: [],
      },
      snowluma: {
        ...(tpl2.snowluma || {}),
        ...(bot2QQ ? { selfQQ: bot2QQ } : {}),
        httpUrl: onebot2Http,
        wsUrl: onebot2Ws,
        accessToken: tok2,
        followDiscoveredEndpoint: false,
        ...(fs.existsSync(snowDir) ? { homeDir: snowDir } : {}),
      },
      ownerQQ,
      allow: {
        private: ownerQQ > 0 ? [ownerQQ] : [],
        groups: groupId > 0 ? [groupId] : [],
        allowAllWhenEmpty: false,
      },
      consolePort: 3201,
      socialV2: {
        ...(tpl2.socialV2 || {}),
        wake: {
          ...(tpl2.socialV2?.wake || {}),
          preSleepWaitEnabled: false,
          preSleepWaitMs: 60000,
        },
        peer: {
          ...(tpl2.socialV2?.peer || {}),
          enabled: true,
          selfId: 'bot2',
          selfName: 'Bot-Beta',
          peerId: 'bot1',
          peerName: 'Bot-Alpha',
          peerQQ: bot1QQ ? Number(bot1QQ) : 0,
          coordinatorUrl: 'http://127.0.0.1:3200',
          peerApiUrl: 'http://127.0.0.1:3200',
          secret: peerSec,
          maxBotRepliesPerHumanTurn: 4,
          disableReplyCheck: true,
        },
      },
      memoryV2: {
        ...(tpl2.memoryV2 || {}),
        dir: mem2Dir,
        active: {
          ...(tpl2.memoryV2?.active || {}),
          enabled: useMem,
          apiUrl: useMem ? utilityUrl : (tpl2.memoryV2?.active?.apiUrl || ''),
        apiKey: useMem && utilityKeyFlag ? utilityKeyFlag : (tpl2.memoryV2?.active?.apiKey || ''),
        allowRemote: useMem ? utilityAllowRemote : false,
          models: [model2.model],
        },
      },
    };
    backupIfExists(bot2Out);
    atomicWriteJsonFile(bot2Out, bot2Cfg, { mode: 0o600, beforeRename: hardenFile });
    console.log(`✅ 已生成 ${path.relative(outRoot, bot2Out)}（OneBot=${onebot2Http} / 模型=${model2.provider}/${model2.model}${sl2 ? '，已自动同步 SnowLuma 令牌' : ''}）`);
    if (sl1 && sl2 && (sl1.httpPort === sl2.httpPort || sl1.wsPort === sl2.wsPort)) {
      console.log(`⚠️ 检测到 SnowLuma 中两个小号共用了相同端口（${sl1.httpPort}/${sl1.wsPort}）！请在 SnowLuma 中将小号二改为 3002/3003 后运行 npm run sync:snowluma。`);
    }
  }

  if (engine === 'direct') {
    console.log('\n下一步只需 2 条命令（Direct 模式无需安装 DSH 或 Python）：');
    console.log('  1. npm run doctor      # 1 秒体检配置 / OneBot / API 端点');
    console.log('  2. npm run up          # 单终端一键启动全部服务（Ctrl+C 全部停止）\n');
  } else {
    console.log('\n下一步只需 3 条命令：');
    console.log('  1. npm run setup:dsh   # 挂载 DSH 预设与插件（自动备份，支持 --restore 一键还原）');
    console.log('  2. npm run doctor      # 1 秒体检配置 / OneBot / DSH / 模型');
    console.log('  3. npm run up          # 单终端一键启动全部服务（Ctrl+C 全部停止）\n');
  }
} finally {
  rl?.close();
}
