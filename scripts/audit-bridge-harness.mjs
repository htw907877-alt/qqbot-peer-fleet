// Execute the real bridge initialization/functions against temporary files and fake peers.
// No production config, QQ connection, DSH process, or persistent home is accessed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as markdown from '../src/md-to-plain.js';
import * as sensitive from '../src/sensitive.js';
import * as wait from '../src/v2-wait.js';
import * as safeFetch from '../src/safe-fetch.js';
import * as forward from '../src/forward.js';
import * as slang from '../src/slang-learner.js';
import * as sticker from '../src/sticker-lib.js';
import * as modelPrices from '../src/model-prices.js';
import * as tokenLedger from '../src/token-ledger.js';
import * as memoryRawLog from '../src/memory-raw-log.js';
import * as activeMemoryMod from '../src/active-memory.js';
import * as sessionRolloverMod from '../src/core/session-rollover.js';
import * as offlineDiaryMod from '../src/core/offline-diary.js';
import * as cronSchedulerMod from '../src/core/cron-scheduler.js';
import * as stateAcl from '../src/state-acl.mjs';
import * as presetPrompt from '../src/preset-prompt.js';
import * as roleCard from '../src/role-card.js';
import * as mood from '../src/mood.js';
import * as visionImage from '../src/vision-image.js';
import { createVisionDecoder, mapBounded } from '../src/vision-image-async.js';
import * as snowlumaConn from '../src/snowluma-conn.js';
import * as peerCoordination from '../src/peer-coordination.js';
import * as sharedSession from '../src/shared-session.js';
import * as fileStore from '../src/core/file-store.js';
import * as httpGuard from '../src/core/http-guard.js';
import * as textToolRecovery from '../src/core/text-tool-recovery.js';
import * as fallbackChannel from '../src/core/fallback-channel.js';
import yaml from 'js-yaml';
import { unwrap, createTurnCollector } from '../src/dsh-client.js';
import { resolveRuntimeEngine } from '../src/runtime/dsh-adapter.js';
import { createDirectRuntimeAdapter } from '../src/runtime/direct-runtime.js';
import { createMemosyncBridge } from '../src/runtime/memosync-bridge.js';
import { createToolRegistry } from '../src/runtime/tool-registry.js';

const root = fileURLToPath(new URL('..', import.meta.url));
export async function bridgeHarness({ config = {}, savedState, globals = {}, apiEventsMux } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-audit-bridge-'));
  fs.mkdirSync(path.join(temp, 'src'));
  fs.mkdirSync(path.join(temp, 'state'));
  fs.writeFileSync(path.join(temp, 'config.json'), JSON.stringify({
    dsh: { authToken: 'fixture-only' }, ownerQQ: 123,
    allow: { private: ['123'], groups: ['456'] }, consolePort: 0,
    consoleToken: 'fixture-console-token', slang: { enabled: false },
    memoryV2: { dir: path.join(temp, 'memory'), active: { enabled: false }, rollover: { enabled: false }, diary: { enabled: false } },
    cron: { enabled: false }, ...config,
  }));
  if (savedState) fs.writeFileSync(path.join(temp, 'state/sessions.json'), JSON.stringify(savedState));
  const calls = { created: [], archived: [], sent: [], prompts: [], follows: [], cancelled: [], images: [], http: [] };
  // 语音发送在桥接里是**直接 fetch 网关**（与文本/表情共用 sendChain，但要自己带 record 段），
  // 所以这里给 VM 注入一个记录型 fetch：既不让测试真的发 QQ 消息，又能断言发出的段内容。
  const fakeFetch = async (url, init = {}) => {
    const body = (() => { try { return JSON.parse(init.body ?? '{}'); } catch { return init.body; } })();
    calls.http.push({ url: String(url), body });
    const action = String(url).split('/').pop();
    if (action === 'fetch_ptt_text') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { text: 'fixture-transcript' } }) };
    }
    // get_msg：语音落地校验用 —— 回一个带 record 段的消息，模拟真实网关
    if (action === 'get_msg') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          retcode: 0,
          data: { message_id: 9001, message: [{ type: 'record', data: { file: 'fixture-record.amr', duration: 3 } }] }
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 9001 } }) };
  };
  const success = (value) => ({ result: { ok: true, value } });
  const api = {
    events: {
      follow: (id) => calls.follows.push(id),
      ...(apiEventsMux ? { mux: apiEventsMux } : {}),
    },
    workspace: {
      create: async () => success({ created: false, workspace: { workspaceId: 'fixture-workspace' } }),
      archiveSession: async ({ sessionId }) => { calls.archived.push(sessionId); return success({}); },
    },
    sessions: {
      create: async (params) => { calls.created.push(params); return success({ sessionId: `fixture-${calls.created.length}` }); },
      selectModel: async () => success({ selected: { provider: 'fixture', model: 'fixture' } }),
      prompt: async (params) => { calls.prompts.push(params); return success({}); },
    },
    respond: async () => success({}),
    stopSessionWork: async (sessionId) => { calls.cancelled.push(sessionId); return { removed: 0 }; },
    callUnary: async (method, params) => { calls.cancelled.push({ method, params }); return success({ accepted: true }); },
  };
  class FakeBot {
    async sendPrivateMessage(id, text) { calls.sent.push({ kind: 'private', id, text }); }
    async sendGroupMessage(id, text) { calls.sent.push({ kind: 'group', id, text }); }
    async getImage({ file }) {
      calls.images.push(file);
      // Valid 1 × 1 PNG, supplied entirely in memory by the fixture gateway.
      return { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4AWP4DwQACfsD/c8LaHIAAAAASUVORK5CYII=' };
    }
    async request() { return { status: 'ok', retcode: 0, data: [{ emoji_id: 'fixture-sticker', url: 'https://public.invalid/sticker' }] }; }
    async getPrivateFileUrl() { return { url: 'https://public.invalid/private-file' }; }
  }
  let source = fs.readFileSync(path.join(root, 'src/bridge.js'), 'utf8');
  // 去掉顶层 import（VM 里靠 context 注入提供这些绑定）。
  // 必须按行处理：这些 import 有**多行**写法，用单行正则（/^import[\s\S]*?;/gm）会在
  // 第一个分号处停下，把紧跟其后的正常代码一起删掉（曾把 `cfg.socialV2.voice = {…}`
  // 整段吞掉，导致语音相关断言在虚拟环境里悄悄失真）。
  source = source.split(/\r?\n/).reduce((acc, line) => {
    if (acc.droppingImport) {
      if (/;\s*$/.test(line)) acc.droppingImport = false;
      return acc;
    }
    if (/^import[\s{*]/.test(line) || /^import\s+['"]/.test(line)) {
      if (!/;\s*$/.test(line)) acc.droppingImport = true;
      return acc;
    }
    acc.out.push(line);
    return acc;
  }, { out: [], droppingImport: false }).out.join('\n');
  source = source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(path.join(temp, 'src/bridge.js')).href));
  source = source.slice(0, source.indexOf("process.on('SIGINT'"));
  source = source.replace('  bot.onPrivateMessage(async (event) => {', `
  return {
    ensureSession, ensureSlangLearnerSession, resolvePresetName, deliverPrompt, drainPromptQueue,
    sendToQQ, sendStickerV2, computeGapsV2, handleIncoming, startConsoleServer, cfg, state, api, promptQueues,
    getSocialV2State, appendSocialV2Message, recordSentMessagesV2, activeWaits,
    bot, lastSendSucceeded, withTimeout, isTimeoutError, sendBurstToQQ, sendMessagesV2,
    enforceSleepDeadlineV2, setupSleepTimerV2, scheduleWakeV2,
    collectVisionInlineMediaV2, readMessageFile, fetchOneBotImage, fetchMediaData, resolveMediaList, closeVisionDecoder,
    buildWakePromptV2, buildWakeSnapshotV2, sendWakePromptV2, socialV2, cronScheduler,
    flushQueue, retireSession, resetSessionMapping, softRolloverSessionMapping,
    voiceCfg, voiceLibrary, resolveVoicePathForV2, resolveVoicePathForOperator,
    voiceBudgetCheck, sendVoiceV2, sendVoiceForV2, assertOutboundAuditOk,
    pumpMux,
    setMode(value) { currentMode = value; },
    setReady(value) { dshReady = value; },
    setPresets(value) { dshPresetIds = value; dshDefaultPreset = 'standard'; },
    resetEpoch() { sessionEpoch++; },
  };
  bot.onPrivateMessage(async (event) => {`);
  const timers = new Set();
  const context = vm.createContext({
    fs, os, path, http, crypto, fileURLToPath, URL, Buffer, AbortSignal, AbortController, console: { log() {}, error() {} },
    yaml,
    // 端口发现会真扫宿主机；测试路径不该调用，桩成报错以暴露意外使用。
    discoverDshPort: () => { throw new Error('fixture: discoverDshPort should not be called'); },
    fetch: fakeFetch,
    // 锁文件探测用（bridge.js 顶层的 consolePortInUse）；
    // 固定桩掉：测试不应该真去 netstat 宿主机。
    execFileSync: () => '',
    // process 桩要带 env：voice-core / bridge 会读 process.env.FFMPEG_PATH、FFPROBE_PATH 等。
    // 之前只给 pid/platform/kill/exit，导致 `process.env.FFMPEG_PATH` 直接抛 TypeError。
    process: { pid: process.pid, platform: process.platform, kill: process.kill, env: {}, exit: (code) => { throw new Error('unexpected exit ' + code); } },
    setTimeout: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return timer; },
    clearTimeout, setInterval: () => ({ unref() {} }), clearInterval: () => {},
    NodeApiClient: class { constructor() { return api; } },
    resolveRuntimeEngine,
    createDshRuntimeAdapter: () => { api.engine = 'dsh'; api.isDirect = false; return api; },
    createDirectRuntimeAdapter,
    createMemosyncBridge,
    createToolRegistry,
    SnowLumaWebSocketClient: FakeBot, text: (s) => s,
    discoverDshLaunchToken: () => '', unwrap, createTurnCollector,
    ...markdown, ...sensitive, ...wait, ...safeFetch, ...forward, ...slang, ...sticker,
    ...modelPrices, ...tokenLedger, ...memoryRawLog, ...activeMemoryMod, ...sessionRolloverMod, ...offlineDiaryMod, ...cronSchedulerMod, ...stateAcl, ...presetPrompt, ...roleCard,
    ...mood, ...visionImage, ...snowlumaConn, ...peerCoordination, ...sharedSession, ...fileStore, ...httpGuard,
    ...textToolRecovery, ...fallbackChannel,
    computeSharedSlotFor: sharedSession.sharedSlotFor,
    findKeysSharingSession: sharedSession.keysSharingSession,
    createVisionDecoder, mapBounded,
    // ACL 收紧会 spawn icacls 去改**真实**文件系统；测试不该做这件事（同理见下面的
    // cleanupTemp / processAudioVolume 桩）。桩成成功，让 hardenStateDirAcl 走正常分支。
    hardenDir: () => ({ ok: true, detail: 'stub' }),
    rebuildAndSyncPatches: () => ({ ok: true, synced: [] }),
    // 音量靠 ffmpeg；测试环境不该真跑 ffmpeg（也不该在沙箱里 spawn）。
    // 默认桩成"按倍数记账但不转码"，调用方可用 globals 覆盖来断言真实行为。
    processAudioVolume: async (file, { volume = 1, normalize = false, loudness = 'normal' } = {}) => {
      const v = Number(volume);
      const changed = normalize === true || Math.abs(v - 1) > 1e-9;
      return {
        path: changed ? `${file}.vol` : file,
        converted: changed,
        applied: changed,
        volume: normalize ? 1 : v,
        loudness: normalize ? -16 : null,
        mode: normalize ? 'loudnorm' : (changed ? 'volume' : 'original'),
        detail: normalize ? `智能音量（响度归一 ${loudness === 'loud' ? -13 : loudness === 'quiet' ? -20 : -16} LUFS）`
          : (changed ? `音量 ${Math.round(v * 100)}%` : '原始音量')
      };
    },
    cleanupTemp: () => {},
    ...globals,
  });
  // Execute the pure model view in the bridge realm. Its plain-object checks
  // should see the same prototypes as real bridge messages, just as in Node.
  const modelViewSource = fs.readFileSync(path.join(root, 'src/qq-model-view.js'), 'utf8').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${modelViewSource}\nreturn { compactModelMessage, compactModelData, serializeModelData, compactPromptData, resolvePromptSections, formatMessageTimeText, formatLocalClockAnchor }; })());`, context);
  for (const [relPath, exportNames] of [
    ['src/core/media-reader.js', ['MAX_MEDIA_COUNT', 'MAX_MEDIA_BYTES', 'MAX_MEDIA_PIXELS', 'FILE_TEXT_EXTENSIONS', 'FILE_LIMITS', 'mimeFromBuffer', 'mimeFromUrl', 'getImageDimensions', 'base64FromMaybe', 'isProbablySafeImageFileRef', 'fileExtensionOf', 'looksLikeTextBuffer', 'createMediaReader']],
    ['src/routes/role-slang-routes.js', ['createRoleSlangRouter']],
    ['src/routes/v2-memory-forward-routes.js', ['createV2MemoryForwardRouter']],
  ]) {
    const routeSource = fs.readFileSync(path.join(root, relPath), 'utf8')
      .split(/\r?\n/).filter((l) => !/^import\s/.test(l)).join('\n').replace(/^export /gm, '');
    vm.runInContext(`Object.assign(globalThis, (() => { ${routeSource}\nreturn { ${exportNames.join(', ')} }; })());`, context);
  }
  // 控制台模块（2026-11-11 从 bridge.js 抽出）：同样剥 import/export 后在 bridge realm 执行，
  // 让它与 bridge 共享同一套 fake fetch/定时器/模块桩。import 均为单行，按行剥离即可。
  const consoleSource = fs.readFileSync(path.join(root, 'src/console-server.js'), 'utf8')
    .split(/\r?\n/).filter((l) => !/^import\s/.test(l)).join('\n').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${consoleSource}\nreturn { startConsoleServerImpl: startConsoleServer }; })());`, context);
  // social-v2 引擎模块（2026-11-12 抽出）：同样剥 import/export 进 bridge realm。
  // 导出函数全部挂到 globalThis，bridge 源码（import 已剥）按裸名引用。
  const socialSourceRaw = fs.readFileSync(path.join(root, 'src/social-v2.js'), 'utf8');
  const socialExports = [...socialSourceRaw.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);
  const socialSource = socialSourceRaw.split(/\r?\n/).filter((l) => !/^import\s/.test(l)).join('\n').replace(/^export /gm, '');
  vm.runInContext(`Object.assign(globalThis, (() => { ${socialSource}\nreturn { ${socialExports.join(', ')} }; })());`, context);
  vm.runInContext(source + '\nglobalThis.auditReady = main();', context);
  const bridge = await context.auditReady;
  bridge.setPresets(['standard', 'qq-chat', 'qq-chat-v2']);
  bridge.setReady(true);
  return { ...bridge, calls, temp, async close() {
    for (const timer of timers) clearTimeout(timer);
    if (typeof bridge.stopActiveMemory === 'function') bridge.stopActiveMemory();
    if (typeof bridge.stopSessionRollover === 'function') bridge.stopSessionRollover();
    if (typeof bridge.stopOfflineDiary === 'function') bridge.stopOfflineDiary();
    if (typeof bridge.stopCronScheduler === 'function') bridge.stopCronScheduler();
    if (typeof bridge.closeVisionDecoder === 'function') await bridge.closeVisionDecoder();
    fs.rmSync(temp, { recursive: true, force: true });
  } };
}
