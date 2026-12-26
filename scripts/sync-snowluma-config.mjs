#!/usr/bin/env node
// sync-snowluma-config.mjs — Sync OneBot HTTP/WS ports and tokens from local SnowLuma
// `config/onebot_<selfQQ>.json` files into peer-fleet's gitignored bot configs.
//
// Never prints access tokens to stdout.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJsonFile, readJsonSafe } from '../src/core/file-store.js';
import { hardenFile } from '../src/state-acl.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WORKSPACE_ROOT = path.resolve(REPO_ROOT, '..');

function resolveBot2ConfigPath() {
  const bot2 = path.join(REPO_ROOT, 'bots', 'bot2', 'config.json');
  if (fs.existsSync(bot2)) return bot2;
  const legacy = path.join(REPO_ROOT, 'bots', 'gemini', 'config.json');
  if (fs.existsSync(legacy)) return legacy;
  return bot2;
}

const TARGETS = [
  { id: 'bot1', configFile: path.join(REPO_ROOT, 'config.json') },
  { id: 'bot2', configFile: resolveBot2ConfigPath() },
];

function syncOneBot({ id, configFile }) {
  if (!fs.existsSync(configFile)) {
    console.log(`[sync-snowluma] ${id}: 跳过（配置文件不存在：${path.relative(REPO_ROOT, configFile)}）`);
    return { id, status: 'missing-config' };
  }
  const cfg = readJsonSafe(configFile, null);
  if (!cfg || typeof cfg !== 'object') {
    console.log(`[sync-snowluma] ${id}: 跳过（无法解析配置文件）`);
    return { id, status: 'invalid-config' };
  }
  const selfQQ = String(cfg?.snowluma?.selfQQ ?? '').trim();
  if (!selfQQ || selfQQ === '0') {
    console.log(`[sync-snowluma] ${id}: 跳过（snowluma.selfQQ 未填写）`);
    return { id, status: 'missing-qq' };
  }

  const homeDir = String(cfg?.snowluma?.homeDir ?? '').trim() || path.join(WORKSPACE_ROOT, 'SnowLuma');
  const oneBotFile = path.join(homeDir, 'config', `onebot_${selfQQ}.json`);
  if (!fs.existsSync(oneBotFile)) {
    console.log(`[sync-snowluma] ${id}: onebot_${selfQQ}.json 未找到，请先在 SnowLuma 中登录该账号并启用 OneBot 服务`);
    return { id, status: 'waiting-login' };
  }

  const oneBotCfg = readJsonSafe(oneBotFile, null);
  if (!oneBotCfg || typeof oneBotCfg !== 'object') {
    console.log(`[sync-snowluma] ${id}: 无法解析 onebot_${selfQQ}.json`);
    return { id, status: 'invalid-onebot' };
  }

  const httpSrv = oneBotCfg?.networks?.httpServers?.[0];
  const wsSrv = oneBotCfg?.networks?.wsServers?.[0];
  if (!httpSrv?.port || !wsSrv?.port) {
    console.log(`[sync-snowluma] ${id}: onebot_${selfQQ}.json 缺少 httpServers[0] 或 wsServers[0] 端口配置`);
    return { id, status: 'incomplete-onebot' };
  }

  const httpHost = String(httpSrv.host || '127.0.0.1').trim() || '127.0.0.1';
  const httpPort = Number(httpSrv.port);
  const httpPath = String(httpSrv.path || '').replace(/^\/+/, '').replace(/\/+$/, '');
  const httpUrl = `http://${httpHost}:${httpPort}${httpPath ? `/${httpPath}` : ''}`;

  const wsHost = String(wsSrv.host || '127.0.0.1').trim() || '127.0.0.1';
  const wsPort = Number(wsSrv.port);
  const wsPath = String(wsSrv.path || '').replace(/^\/+/, '');
  const httpToken = String(httpSrv.accessToken || '').trim();
  const wsToken = String(wsSrv.accessToken || '').trim();

  const wsObj = new URL(`ws://${wsHost}:${wsPort}${wsPath ? `/${wsPath}` : '/'}`);
  if (wsToken && httpToken && wsToken !== httpToken) {
    wsObj.searchParams.set('access_token', wsToken);
  }
  const normalizedWsUrl = wsObj.search ? wsObj.toString() : `ws://${wsHost}:${wsPort}${wsPath ? `/${wsPath}` : ''}`;
  const chosenToken = httpToken || wsToken || '';

  cfg.snowluma = {
    ...(cfg.snowluma || {}),
    selfQQ,
    httpUrl,
    wsUrl: normalizedWsUrl,
    accessToken: chosenToken,
  };
  atomicWriteJsonFile(configFile, cfg, { mode: 0o600, beforeRename: hardenFile });

  const tokenState = chosenToken ? `已同步令牌（len=${chosenToken.length}${wsToken && httpToken && wsToken !== httpToken ? '，WS 令牌已附带于 query' : ''}）` : '无令牌';
  console.log(`[sync-snowluma] ${id}: 已同步 -> http=${httpUrl}, ws=ws://${wsHost}:${wsPort}${wsPath ? `/${wsPath}` : ''}, ${tokenState}`);
  return { id, status: 'synced', httpPort, wsPort };
}

const results = TARGETS.map(syncOneBot);
const syncedCount = results.filter((r) => r.status === 'synced').length;
console.log(`[sync-snowluma] 完成（已同步 ${syncedCount}/${TARGETS.length} 个实例）`);

const syncedBots = results.filter((r) => r.status === 'synced');
if (syncedBots.length === 2) {
  const [a, b] = syncedBots;
  if (a.httpPort === b.httpPort || a.wsPort === b.wsPort) {
    console.error(`[sync-snowluma] ⚠️ 检测到 ${a.id} 与 ${b.id} 使用了相同的 OneBot 端口（${a.httpPort}/${a.wsPort} vs ${b.httpPort}/${b.wsPort}）！`);
    console.error('[sync-snowluma] 请在 SnowLuma 中将小号二改为独立端口（例如 HTTP 3002 / WS 3003），保存后重新执行 npm run sync:snowluma。');
    process.exitCode = 2;
  }
}
