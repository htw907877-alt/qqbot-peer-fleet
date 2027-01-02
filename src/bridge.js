// QQ ↔ DeepSeek Harness 桥接主程序。
//
// 链路：
//   QQ 消息 → SnowLuma (OneBot v11 WS) → 本进程 → DSH Web API session.prompt
//   DSH agent 回复/提问/审批 → events.mux 事件流 → 本进程 → send_msg → QQ
//
// 用法：node src/bridge.js （先编辑 ../config.json）
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { createMood } from './mood.js';
import { execFileSync } from 'node:child_process';
import yaml from 'js-yaml';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from './preset-prompt.js';
import { GEN1_ROLE_LINE_RE, parseRoleSections, roleCharStats, roleSectionReport, selectRoleText } from './role-card.js';
import { fileURLToPath } from 'node:url';
import { OneBotWebSocketClient as SnowLumaWebSocketClient, text } from './onebot-client.js';
import { NodeApiClient, unwrap, createTurnCollector, discoverDshLaunchToken } from './dsh-client.js';
import { resolveRuntimeEngine, createDshRuntimeAdapter } from './runtime/dsh-adapter.js';
import { createDirectRuntimeAdapter } from './runtime/direct-runtime.js';
import { createMemosyncBridge } from './runtime/memosync-bridge.js';
import { createToolRegistry } from './runtime/tool-registry.js';
// DSH 端口自动发现：DSH 桌面版 Web 端口是随机分配的（无 --port、无配置项），
// 重启后会变；写死 baseUrl 会导致桥接永久失联且不报错。详见该文件头注释。
import { discoverDshPort } from './dsh-port-discovery.js';
// DSH 端口漂移自愈：桥接运行期间 DSH 重启换端口时，checkDsh 会重新发现并改掉 api.baseUrl。
// （启动时的一次性发现只解决「桥接启动时 DSH 已在跑」，运行期漂移由 checkDsh 兜住。）
import { mdToPlain, splitForQQ, truncateText, truncateTextTail } from './md-to-plain.js';
import { SENSITIVE_RE } from './sensitive.js';
import { readJsonSafe, readConfigObject, renameWithRetry, atomicWriteJsonFile, atomicWriteText } from './core/file-store.js';
import { TEXTIFIED_REPLAY_PATHS, looksLikeTextifiedToolCall, recoverTextifiedMessages, previewRecoverableCount, parseTextifiedInvocation } from './core/text-tool-recovery.js';
import { looksLikeChannelFailureV2, parseChainEntryV2, createFallbackChannelController } from './core/fallback-channel.js';
import { shouldCancelStalledTurn } from './core/stall-guard.js';
import { looksLikeUnfinished } from './v2-wait.js';
import { compactModelMessage, formatLocalClockAnchor } from './qq-model-view.js';
import { safeFetchBuffer } from './safe-fetch.js';
// 2026-10-30【视觉内联】把大图/动图压成小 JPEG，与媒体/文件读取一并由 ./core/media-reader.js 承载。
import { MAX_MEDIA_BYTES, MAX_MEDIA_PIXELS, mimeFromBuffer, mimeFromUrl, getImageDimensions, createMediaReader } from './core/media-reader.js';
import { discoverSnowLumaConnection, persistSnowLumaEndpoint, persistToken } from './snowluma-conn.js';
import { hardenDir, hardenFile, manualDirCommand } from './state-acl.mjs';
import { startConsoleServer as startConsoleServerImpl } from './console-server.js';
import { initSocialV2, phoneTaskActiveV2, clearPhoneTaskV2, clearPhoneTaskBySessionV2, rebuildInFlightCollector, armPendingWakeLease, disarmPendingWakeLease, clearAllPendingWakeLeases, issueSpeakTicketV2, currentTurnIdForKey, trySpeakV2, logSpeakBlocked, normalizeSpeakerIdsV2, defaultWakeConfigV2, refreshDefaultWakeConfigV2, refreshAllDefaultWakeConfigsV2, hasExplicitEndV2, isSleepingConfigV2, preSleepWaitBlockedV2, computeWakeSafetyV2, ensureWakeableV2, getSocialV2State, loadSocialV2State, saveSocialV2State, flushSocialV2State, scheduleSocialV2StateSave, prunePendingTaskHistory, formatParticipationV2, suggestQuietMsV2, formatAwayV2, formatMemoryV2, appendMemoryV2, socialState, collectVisionInlineMediaV2, visionInlineMaxBytes, currentRoleHintV2, resolveReplyTargetV2, appendSocialV2Message, appendSocialV2Poke, recordSentMessagesV2, evaluateWakeTriggerV2, readThroughSeqV2, noteModelMessagesV2, requestedReadThroughSeqV2, acknowledgeMessagesV2, buildWakeSnapshotV2, replyTimingV2, buildWakePromptV2, buildWakeReminderPromptV2, sendWakePromptV2, cancelReplyCheckV2, clearStaleGroupWakesV2, cancelPhoneResumeV2, schedulePhoneResumeV2, scheduleReplyCheckV2, expireStaleTurnTracking, isConversationBusyV2, requeueWakeReasonV2, isConversationBusyQuietV2, earliestPendingTaskDueV2, armAlarmFromPendingTasksV2, enforceSleepDeadlineV2, wakePriorityV2, scheduleWakeV2, setupSleepTimerV2, cancelProactiveCheckV2, scheduleProactiveCheckV2, clearSocialV2Timers, clearAllSocialV2Timers } from './social-v2.js';
import { extractForwardIds, forwardIdFromData, sanitizeForwardId, formatForwardResponse } from './forward.js';
import { resolvePriceTable } from './model-prices.js';
import { createTokenLedger, classifyWakeTrigger } from './token-ledger.js';
import { createMemoryRawLogger, resolveMemoryV2Dir } from './memory-raw-log.js';
import { createActiveMemory } from './active-memory.js';
import { createSessionRollover } from './core/session-rollover.js';
import { createOfflineDiary } from './core/offline-diary.js';
import { createCronScheduler } from './core/cron-scheduler.js';
import { createPeerCoordinator } from './peer-coordination.js';
import {
  sharedSlotFor as computeSharedSlotFor,
  keysSharingSession as findKeysSharingSession,
  createSessionTurnRouter,
  pickNextPendingWakeCandidate
} from './shared-session.js';
import {
  loadSlang,
  saveSlang,
  upsertSlangEntry,
  buildSlangContext,
  buildExtractionPrompt,
  buildResearchPrompt,
  parseExtractionJson,
  parseResearchJson,
  createSlangEntry,
  mergeEvidence,
  SLANG_STATUS,
  SLANG_MAX_ENTRIES
} from './slang-learner.js';
import {
  loadStickerStore,
  saveStickerStore,
  mergeStickerLibrary,
  findSticker,
  formatStickerList,
  buildStickerContext,
  buildStickerStrategyHint,
  applyStickerNote,
  markStickerUsed
} from './sticker-lib.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// DSH 端口的「历史候选」清单（2026-10-18 code-review 抽出，原先在两处各写一份、且内容不一致）。
//
// 为什么还要这份清单：DSH 桌面版的 Web 端口是随机分配的，无法从配置读。
// 扫全端口段（18000-65535）一次要 6~8 秒，太慢；而我们见过的端口命中率极高，
// 所以先试这些、再退化为全扫。
//
// ⚠️ 这**不是**"DSH 会用的固定端口"，只是"曾经见过、值得先试"的加速线索。
// 旧端口失效留着无害（探测会失败并继续往下找），但新增时请只追加、别删——
// 用户可能回退到旧版本 DSH，那个端口就又会命中。
const DSH_PORT_HINTS = [59174, 56734, 52715, 19387, 3080];

/** 从 baseUrl 里取端口号；取不到返回 0。 */
function portOfBaseUrl(url) {
  const m = /:(\d+)\/?$/.exec(String(url ?? ''));
  return m ? Number(m[1]) : 0;
}

function resolveInstancePathArg(flagName, envName, defaultPath) {
  const argv = Array.isArray(process?.argv) ? process.argv : [];
  const env = process?.env ?? {};
  const idx = argv.indexOf(flagName);
  const raw = (idx >= 0 && argv[idx + 1]) ? argv[idx + 1] : env[envName];
  if (!raw || !String(raw).trim()) return defaultPath;
  const s = String(raw).trim();
  return path.isAbsolute(s) ? s : path.resolve(ROOT, s);
}

const STATE_DIR = resolveInstancePathArg('--state-dir', 'QQ_BRIDGE_STATE_DIR', path.join(ROOT, 'state'));
const CONFIG_FILE = resolveInstancePathArg('--config', 'QQ_BRIDGE_CONFIG', path.join(ROOT, 'config.json'));
const STATE_FILE = path.join(STATE_DIR, 'sessions.json');
const ROLE_STATE_FILE = path.join(STATE_DIR, 'current-role.json');
const SLANG_FILE = path.join(STATE_DIR, 'slang.json');
const SLANG_SESSION_FILE = path.join(STATE_DIR, 'slang-session.json');
const SOCIAL_V2_FILE = path.join(STATE_DIR, 'social-v2.json');
const STICKER_FILE = path.join(STATE_DIR, 'stickers.json');
const FEEDBACK_FILE = path.join(STATE_DIR, 'feedback.json');
const TOOL_LOG_FILE = path.join(STATE_DIR, 'tool-calls.jsonl');
const TOKEN_USAGE_FILE = path.join(STATE_DIR, 'token-usage.jsonl');
const CRON_JOBS_FILE = path.join(STATE_DIR, 'cron-jobs.json');
const ACTIVITY_LOG = path.join(STATE_DIR, 'qq-activity.log');
const BRIDGE_LOG = path.join(STATE_DIR, 'bridge.log');

/**
 * 模式拼写的**唯一**归一入口（输入边界）。
 *
 * `simulation` 是规范名（QSH_PLAN.md §2.1：对用户只暴露 `closed-agent` / `simulation`），
 * `chat` / `reserved` / `reserved2` 是历史拼写 —— 必须继续被**接受**（线上桥接持久化的全局值
 * 就是 `reserved2`），但进程内部一律用历史拼写存储与比较：`currentMode === 'reserved2'` 这类
 * 判断遍布发送闸门、定时器与 preset 解析，把规范名直接塞进 `currentMode` 会让它们全部变成假。
 *
 * 旧写法是 `VALID_MODES = ['chat','closed-agent','reserved','reserved2']`，控制台那处还抄了
 * 一份同样的字面量数组。后果是：在 DSH 设置或 `state/mode.json` 里写 `simulation` 会被**静默
 * 忽略**，`currentMode` 保持上一次的值（进程刚起来时是 `chat`，即一代仿真 —— preset 与工具面
 * 都和二代不同，`v2ToolEnabled` 之类的闸门也不生效）。用户以为切到了仿真，实际跑的是另一套，
 * 而且没有任何日志。规范名与历史名必须在这里收敛成同一个内部值。
 */
const MODE_INPUT_ALIASES = Object.freeze({
  chat: 'chat',
  reserved: 'reserved',
  reserved2: 'reserved2',
  simulation: 'reserved2',
  'closed-agent': 'closed-agent'
});
/** 内部合法模式集合（由别名表派生，避免"两份名单各自漂移"）。 */
const VALID_MODES = Object.freeze([...new Set(Object.values(MODE_INPUT_ALIASES))]);

/** 输入侧归一：返回内部拼写；无法识别返回 null，由调用方 fail-closed。 */
function normalizeModeInput(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  return Object.prototype.hasOwnProperty.call(MODE_INPUT_ALIASES, key) ? MODE_INPUT_ALIASES[key] : null;
}

// 原子写 JSON 文件：复用 core/file-store，并对 config.json 强制收紧 ACL 权限。
function atomicWriteJson(file, obj, { compact = false } = {}) {
  atomicWriteJsonFile(file, obj, {
    compact,
    mode: 0o600,
    beforeRename: path.resolve(file) === CONFIG_FILE
      ? (tmp) => {
          const hardened = hardenFile(tmp);
          if (!hardened.ok) throw new Error(`无法收紧 config.json 权限，已中止保存：${hardened.detail}`);
        }
      : null,
  });
}

// 控制台鉴权 token：未配置时自动生成并持久化到 state/console-token，避免默认无鉴权。
function loadOrCreateConsoleToken() {
  const tokenFile = path.join(STATE_DIR, 'console-token');
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {}
  const token = crypto.randomBytes(24).toString('hex');
  atomicWriteText(tokenFile, token);
  return token;
}

/**
 * 收紧 state/ 的访问权限。
 *
 * **Windows 上 `mode: 0o600` 是空操作**（实测：chmod 之后 ACL 不变），文件继承父目录 ACL ——
 * 本机 state/console-token 实测为 `NT AUTHORITY\Authenticated Users:(M)`，也就是任何能登录
 * 这台机器的用户都能读走控制台令牌、Snowluma accessToken、各会话 agentToken 和全部 QQ 聊天记录。
 * 这里用 icacls 切断 state/ 的继承链，只保留「当前用户 + SYSTEM + Admins」。
 *
 * ⚠️ 具体实现已抽到 `src/state-acl.mjs`（与 scripts/harden-state-acl.mjs 共用同一份）。
 * 这里原本自带一份**会破坏数据**的实现：
 *   · `icacls DIR /inheritance:r /grant:r "u:(OI)(CI)F" /T` —— (OI)(CI) 是目录专用标志，
 *     套到 /T 展开的文件上会失败，而 /inheritance:r 已摘掉文件的继承 ACE，净结果是
 *     **子文件 DACL 被清空、连属主都读不了**（实测 state/ 下 50 个文件变空，桥接读不到
 *     自己的控制台令牌）；启动日志只报「未能收紧」，看不出已经造成破坏。
 *   · 回读自检用 `/\(I\)/` 扫全文，而 DSH 沙箱的 Low 完整性标签行永远带 (I) ——
 *     于是「已收紧」被误判成「未收紧」，**每次启动都重跑一遍那个破坏性命令**。
 * 两处逻辑各写一份正是漂移的根源，故合并。失败时不能只说"可能可读"就完事，
 * 要给出一条**安全**的可复制命令，并把结果回报到控制台（/api/security 的 stateDirHardened）。
 * 宁可明确报"没做成"，也不要假装已经安全。
 */
function hardenStateDirAcl() {
  const result = hardenDir(STATE_DIR);
  if (result.ok) {
    stateDirHardened = true;
    return;
  }
  stateDirHardened = false;
  if (process.platform !== 'win32') {
    log(`⚠️ 收紧 state/ 权限失败（chmod 700）：${result.detail}`);
    return;
  }
  log('⚠️ 未能收紧 state/ 目录权限：本机任何已登录用户都可能读到控制台令牌与 QQ 聊天记录。');
  log(`   原因：${String(result.detail).slice(0, 300)}`);
  log('   改 ACL 需要管理员权限。请用**管理员身份**打开终端后执行下面这几条命令（或在控制台「访问与安全」页点按钮）：');
  log(`   ${manualDirCommand(STATE_DIR)}`);
}

function readActivityTail(n) {
  try {
    const raw = fs.readFileSync(ACTIVITY_LOG, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-n).join('\n');
  } catch {
    return '';
  }
}

function listRoles() {
  try {
    return fs.readdirSync(path.join(ROOT, 'roles'))
      .filter((f) => f.endsWith('.md') && f !== 'README.md')
      .map((f) => f.slice(0, -3))
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  } catch {
    return [];
  }
}

// ── 人格文件读写 ────────────────────────────────────────────────────────────
// 人格提示词 = roles/<名称>.md，由桥接在每条消息前注入（热生效，无需重启 DSH）。
const ROLES_DIR = path.join(ROOT, 'roles');
const ROLE_NAME_MAX = 40;
const ROLE_CONTENT_MAX_BYTES = 64 * 1024;
// 注入上限：**按模式筛完小节之后**再截断，避免另一模式的专属内容白白占掉预算。
// 默认 6000（沿用历史值，是每条约 4~6k token 的成本护栏），可用 config.json 的
// role.maxInjectChars 调整（1000~20000）；启动时由 applyRoleInjectLimit() 写入。
const ROLE_INJECT_MAX_CHARS_DEFAULT = 6000;
let roleInjectMaxChars = ROLE_INJECT_MAX_CHARS_DEFAULT;
function applyRoleInjectLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return ROLE_INJECT_MAX_CHARS_DEFAULT;
  return Math.min(20000, Math.max(1000, Math.round(n)));
}
const ROLE_RESERVED_NAMES = new Set(['README']);
// Windows 保留设备名：roles/CON.md 这类路径会被系统当成设备而不是文件，
// 写入会失败甚至挂起，因此在人格名层面直接拒绝。
const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
]);

function roleFilePath(name) {
  return path.join(ROLES_DIR, name + '.md');
}

function firstMeaningfulLine(content) {
  for (const line of String(content ?? '').split('\n')) {
    const t = line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim();
    if (t) return t.slice(0, 80);
  }
  return '';
}

function roleWarnings(content, mode = 'v2') {
  const text = String(content ?? '');
  const warnings = [];
  const stats = roleCharStats(text);
  const injected = mode === 'v1' ? stats.v1 : stats.v2;
  if (injected > roleInjectMaxChars) {
    warnings.push(`超出注入上限：当前模式实际注入 ${injected} 字符，只有前 ${roleInjectMaxChars} 字符会进入提示词（可在配置里调 role.maxInjectChars）`);
  }
  // 只在「没有用模式标记分开」的小节上提示兜底过滤，避免对已正确标记的卡片误报。
  const untagged = parseRoleSections(text)
    .filter((section) => section.mode === 'all')
    .map((section) => section.lines.join('\n'))
    .join('\n');
  if (GEN1_ROLE_LINE_RE.test(untagged)) {
    warnings.push('未标记的小节里含一代仿真专用指令（[SILENT] / 空格分句 / 自动转发…），二代下这些行会被兜底过滤——建议把它们移到带 〔一代〕 标记的小节里');
  }
  if (/回复示例/.test(untagged) && /[\u4e00-\u9fff]\s+[\u4e00-\u9fff]/.test(untagged)) {
    warnings.push('“回复示例”节里的中文空格会被自动改写成逗号（二代不用空格分条），建议直接写逗号，或把该节标记为 〔一代〕');
  }
  return warnings;
}

function roleSummaries() {
  return listRoles().map((name) => {
    const file = roleFilePath(name);
    try {
      const stat = fs.statSync(file);
      const content = fs.readFileSync(file, 'utf8');
      const stats = roleCharStats(content);
      return {
        name,
        bytes: stat.size,
        chars: content.length,
        lines: content.split('\n').length,
        mtime: stat.mtimeMs,
        excerpt: firstMeaningfulLine(content),
        // 两种模式各自实际会注入多少（已按 〔一代〕/〔二代〕 标记筛过）
        injectedV1: Math.min(stats.v1, roleInjectMaxChars),
        injectedV2: Math.min(stats.v2, roleInjectMaxChars),
        charsV1: stats.v1,
        charsV2: stats.v2,
        hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
        truncated: stats.v1 > roleInjectMaxChars || stats.v2 > roleInjectMaxChars,
        warnings: roleWarnings(content).length,
      };
    } catch {
      return { name, bytes: 0, chars: 0, lines: 0, mtime: 0, excerpt: '', injectedV1: 0, injectedV2: 0, charsV1: 0, charsV2: 0, hasModeTags: false, truncated: false, warnings: 0 };
    }
  });
}

function validateRoleName(raw) {
  const name = sanitizeRoleName(raw);
  if (!name) throw new Error('人格名不能为空（仅限中文 / 字母 / 数字 / 横线）');
  if (name.length > ROLE_NAME_MAX) throw new Error(`人格名过长（最多 ${ROLE_NAME_MAX} 字）`);
  if (ROLE_RESERVED_NAMES.has(name)) throw new Error(`「${name}」是保留名称`);
  if (WINDOWS_RESERVED_NAMES.has(name.toUpperCase())) throw new Error(`「${name}」是系统保留名称（Windows 设备名），请换一个`);
  return name;
}

function validateRoleContent(raw) {
  const content = String(raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!content) throw new Error('人格内容不能为空');
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes > ROLE_CONTENT_MAX_BYTES) {
    throw new Error(`人格内容过长（${(bytes / 1024).toFixed(1)} KB，上限 ${ROLE_CONTENT_MAX_BYTES / 1024} KB）`);
  }
  return content;
}

function readRoleContent(name) {
  return fs.readFileSync(roleFilePath(name), 'utf8');
}

function writeRoleContent(name, content) {
  fs.mkdirSync(ROLES_DIR, { recursive: true });
  atomicWriteText(roleFilePath(name), content + (content.endsWith('\n') ? '' : '\n'));
}

// ── 二代仿真预设提示词（「仿真」层）────────────────────────────────────────
// 与「人格」层的边界：
//   仿真提示词 = 预设内置，规定 AI 怎么调工具、怎么参与群聊（行为与协议）
//   人格提示词 = roles/<名称>.md，规定 AI 是谁、什么性格（人设与语气）
// 仿真层改完需要重启 DSH 才生效（preset 由 DSH 在会话创建时装配）；
// 人格层由桥接每条消息注入，保存即生效。
// 两代仿真各自有独立的预设提示词：一代 qq-chat（空格分条 / [SILENT]），
// 二代 qq-chat-v2（一切皆工具）。控制台可分别查看与修改。
const PRESET_NAMES = { v1: 'qq-chat', v2: 'qq-chat-v2' };
const PRESET_BACKUP_DIR = path.join(STATE_DIR, 'preset-backups');
const PRESET_BACKUP_KEEP = 10;

function presetSourceYaml(name) {
  return path.join(ROOT, 'dsh', 'agent-presets', name, 'agent.cordis.yml');
}

function dshHomeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function installedPresetYaml(name) {
  return path.join(dshHomeDir(), '.agent-presets', name, 'agent.cordis.yml');
}

// 这里**没有**模块级的 resolvePresetName —— 曾经有一个，但它被 main() 内部同名函数完全遮蔽
// （函数声明提升到 main 作用域，main 里所有调用点都落到内部那个），是纯死代码。
// 而且它的语义是错的：未知名字静默回退到 qq-chat-v2，等于 fail-OPEN —— 一旦哪天有人把它
// "复活"成真正生效的实现，群聊会话就会在 preset 清单校验失败时照样建起来。
// 真正在用的那个（main() 内，带 strict 开关）在名字不可用时返回 '' 让调用方拒绝建会话。
// 同理不再保留 PRESET_NAME_SET：它只服务于那个死函数，留着只会诱惑下一个人去用它。

function readPresetPromptText(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) throw new Error(`找不到预设文件 ${path.relative(ROOT, file)}`);
  const text = fs.readFileSync(file, 'utf8');
  const prefix = extractPresetPrefix(text);
  if (prefix === null) throw new Error('预设里找不到 persona.prefix（结构可能已变化）');
  return { text, prefix };
}

// 备份文件名带上预设名：两个预设的主文件名都叫 agent.cordis.yml，
// 不加前缀会让「还原」列到另一个预设的备份。
function presetBackupPrefix(name) {
  return `${name}.${path.basename(presetSourceYaml(name))}`;
}

function backupPresetFile(name) {
  const file = presetSourceYaml(name);
  if (!fs.existsSync(file)) return null;
  fs.mkdirSync(PRESET_BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(PRESET_BACKUP_DIR, `${presetBackupPrefix(name)}.${stamp}`);
  fs.copyFileSync(file, dest);
  const prefix = presetBackupPrefix(name) + '.';
  const backups = fs.readdirSync(PRESET_BACKUP_DIR).filter((f) => f.startsWith(prefix)).sort();
  for (const stale of backups.slice(0, Math.max(0, backups.length - PRESET_BACKUP_KEEP))) {
    try { fs.rmSync(path.join(PRESET_BACKUP_DIR, stale)); } catch {}
  }
  return dest;
}

function listPresetBackups(name) {
  try {
    const prefix = presetBackupPrefix(name) + '.';
    return fs.readdirSync(PRESET_BACKUP_DIR)
      .filter((f) => f.startsWith(prefix))
      .sort().reverse()
      .map((f) => ({ file: f, mtime: fs.statSync(path.join(PRESET_BACKUP_DIR, f)).mtimeMs }));
  } catch {
    return [];
  }
}

function presetStatus(name) {
  // 只回传控制台需要的信息：不回传 DSH_HOME / 安装副本的绝对路径，减少无谓的信息暴露
  // （路径已经写在服务端日志里，排查时看日志即可）。
  return {
    preset: name,
    label: name === PRESET_NAMES.v1 ? '一代仿真（reserved）' : '二代仿真（reserved2）',
    sourceFile: path.relative(ROOT, presetSourceYaml(name)),
    installed: fs.existsSync(installedPresetYaml(name)),
    requiresRestart: true,
  };
}

// 回复审计：agent 回复若命中以下特征（本机路径/凭据），硬性拦截不发送。
// 宁可误拦，不可泄露。
// 社交模式“静默标记”：模型输出该标记时，桥接不把内容发到 QQ。
// 用于让 AI 在“不想接话/潜水”时有合法沉默出口，而不是写“（内心戏）”被当成消息发出去。
const SILENT_MARKER = '[SILENT]';
function isSilentMarker(text) {
  return /^\s*\[SILENT\]\s*$/i.test(String(text ?? '').trim());
}

// DSH MCP 发送类工具：一旦 AI 在回合里调用过这些工具，说明消息已经由工具发出，
// 桥接应跳过该回合的自动转发，避免“工具发一条 + 自动转发一条”的重复。
const SEND_TOOL_RE = /^mcp__snowluma(?:-[a-z0-9_-]+)?__qq_(send_group_message|send_private_message|reply|send_burst|send_message)$/;
function isSendToolName(name) {
  return SEND_TOOL_RE.test(String(name ?? ''));
}

// 分句规则提示：真人聊天不会主动用空格，因此空格被桥接当作“分条信号”。
// 中英文/数字之间的空格同样会分条，所以不想分条就不要加空格。
const SPACE_SPLIT_HINT = '想分多条消息时用空格分隔；不想分条就不要加空格，用标点连接。注意：中英文/数字之间的空格也会被当作分条信号。';
// 群聊指向性提示：引用/回复段表示“这句话是在对被引用的人说”，避免 AI 把群友之间的对话误当成指向自己。
const DIRECTION_HINT = '注意：消息里的 [引用 某人：...] 表示这句话是在回应被引用的人；引用的是你的消息才是在找你，引用别人时别默认是在找你。';

// 已知的二代 agent token 集合：日志/活动/出站文本统一脱敏，防止令牌被模型泄露到 QQ。
const KNOWN_AGENT_TOKENS = new Set();
// M10: 系统级凭据集合（consoleToken / snowluma / peer.secret / tts.token 等），永不被 LRU 淘汰。
const SYSTEM_SECRET_TOKENS = new Set();
function registerSystemSecret(val) {
  const s = String(val ?? '').trim();
  if (s.length >= 12) {
    SYSTEM_SECRET_TOKENS.add(s);
    KNOWN_AGENT_TOKENS.add(s);
  }
}

// 会话 → 该会话「当前代 + 上一代」agentToken 的索引（见 rememberAgentToken）。
//
// 为什么必须有这份索引：retireSession() 每次轮换 token 都会把**新** token 塞进
// KNOWN_AGENT_TOKENS，而 reconcileSessionPolicies() 在**任何**策略变化（切模式、改白名单、
// preset 清单变动）时都会退役全部会话 —— 于是每切一次模式，每个会话就在集合里永久多留一个
// token，且只有 /reset、/api/session/reset、/api/socialV2/reset 会删。集合只增不减，而
// redactSensitiveText()（每写一行日志）和 redactKnownTokensOnly()/onebotSend()（每条出站消息）
// 都要先复制整个集合再线性扫，长期运行后这两条热路径会被拖垮。
//
// 选择「按会话替换」而不是硬性 LRU 上限：硬上限在会话多的时候会淘汰掉**仍然有效**的 token，
// 那等于把活令牌漏到 QQ，属于削弱安全边界。按会话记账时集合大小 ≈ 会话数 × 2，且每个会话
// 一定保留当前代（活令牌必然可脱敏）与上一代（模型上下文里最可能残留的那一个）；会话被删除
// 时用 forgetAgentToken() 整体摘除。第三代已经在两次轮换之前，不可能还在上下文里，直接丢弃。
const CONVERSATION_TOKENS = new Map();
const MAX_KNOWN_AGENT_TOKENS = 512;

/**
 * 记录某会话的当前 agentToken：丢掉它两代之前的旧 token，避免集合无界增长。
 * 另加一层上限兜底（防止异常路径下会话 key 无界增多），淘汰顺序是「先扔非活代」。
 */
function rememberAgentToken(key, token) {
  const tk = String(token ?? '');
  if (!tk) return;
  const prev = CONVERSATION_TOKENS.get(key);
  if (prev && prev[0] === tk) return;
  const next = prev ? [tk, prev[0]] : [tk];
  if (prev && prev[1]) KNOWN_AGENT_TOKENS.delete(prev[1]);
  CONVERSATION_TOKENS.set(key, next);
  KNOWN_AGENT_TOKENS.add(tk);
  if (KNOWN_AGENT_TOKENS.size > MAX_KNOWN_AGENT_TOKENS) {
    // 只淘汰已经不属于任何会话**当前代**的 token（即更早的旧代）。
    // 当前代一个都不能丢：脱敏漏掉活令牌就是把令牌发到 QQ，比内存占用严重得多。
  const live = new Set([...CONVERSATION_TOKENS.values()].map((pair) => pair[0]));
  for (const s of SYSTEM_SECRET_TOKENS) live.add(s);
  for (const old of [...KNOWN_AGENT_TOKENS]) {
    if (KNOWN_AGENT_TOKENS.size <= MAX_KNOWN_AGENT_TOKENS) break;
    if (!live.has(old)) KNOWN_AGENT_TOKENS.delete(old);
  }
  }
}

/** 会话被彻底移除（重置/清空工作区/退订）时，连同它的 token 一起从脱敏集合摘掉。 */
function forgetAgentToken(key) {
  const prev = CONVERSATION_TOKENS.get(key);
  if (!prev) return;
  for (const tk of prev) KNOWN_AGENT_TOKENS.delete(tk);
  CONVERSATION_TOKENS.delete(key);
}

// 读取 DSH 模型能力的在途 Promise：withTimeout 只做 Promise.race，不会取消底层 RPC，
// 因此并发刷新会各自留下一个不可取消的请求。这里做去重，同一时刻只发一个。
let modelCatalogInFlight = null;
// DSH 思考强度（reasoningEffort）热切换代号。
// 控制台改强度后递增它，让已在运行的会话在下一条消息重新 selectModel；
// 放在模块级是为了不依赖 main() 内部声明的执行顺序（避免 TDZ）。
let modelSelectionEpoch = 0;
// DeepSeek provider 明确支持的取值；'off'/'none'/'minimal' 供 Direct 模式下非推理模型或关闭思考使用。
const REASONING_EFFORT_OPTIONS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const REASONING_EFFORT_DEFAULT = 'max';
function normalizeReasoningEffort(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!REASONING_EFFORT_OPTIONS.includes(v)) {
    throw new Error(`思考强度只能是 ${REASONING_EFFORT_OPTIONS.join(' / ')}`);
  }
  return v;
}

// [2026-10-22] 按 provider 覆盖思考强度。
//
// 为什么需要：不同 provider 的档位词汇并不相同。DeepSeek 系用 low/high/max，
// Gemini4 系用 low/medium/high/xhigh，而 toggle-provider 用布尔语义的 'on'/'off'。
const PROVIDER_EFFORT_OPTIONS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'on'];
function normalizeProviderEffort(value) {
  const v = String(value ?? '').trim().toLowerCase();
  if (!PROVIDER_EFFORT_OPTIONS.includes(v)) return null;
  return v;
}

// 取某个 provider 实际该用的 effort：先看 dsh.providerEffort[provider]，
// 没有再回落到全局 dsh.reasoningEffort。降级切换 provider 时会自动换值。
//
// ⚠️ cfg 必须由调用方传入，**不能**在这里直接引用 cfg。
// 本文件里的 `cfg` 是 main() 内的局部变量（const cfg = loadConfig()），
// 而这个函数位于模块顶层 —— 直接写 cfg 会抛 ReferenceError: cfg is not defined。
// 实测事故（2026-10-22 19:07）：正是这个错误让每次唤醒投递都失败，
// bot 彻底收不到消息，还被误判成"通道不可用"把整条降级链跑了一遍。
function effortForProviderV2(cfgRef, provider) {
  const override = normalizeProviderEffort(cfgRef?.dsh?.providerEffort?.[provider]);
  if (override) return override;
  return String(cfgRef?.dsh?.reasoningEffort || REASONING_EFFORT_DEFAULT);
}

// 敏感文本脱敏：把 SENSITIVE_RE 命中的片段替换为 ***，供日志/反馈/活动记录写入前使用。
// SENSITIVE_RE 未带 g 标志，这里动态补 g 以替换所有命中片段。
function redactSensitiveText(text) {
  let raw = String(text ?? '');
  try {
    const flags = SENSITIVE_RE.flags.includes('g') ? SENSITIVE_RE.flags : SENSITIVE_RE.flags + 'g';
    raw = raw.replace(new RegExp(SENSITIVE_RE.source, flags), '***');
  } catch {}
  for (const token of KNOWN_AGENT_TOKENS) {
    if (token && raw.includes(token)) raw = raw.split(token).join('***');
  }
  return raw;
}

// 防止底层网关把文本中的 [CQ: 当作 CQ 码解析：替换为全角冒号。
function escapeCqText(text) {
  return String(text ?? '').replace(/\[CQ:/gi, '[CQ：');
}

// 兼容模型把单条消息序列化成 JSON 字符串的情况，例如 "\"你好\"" → "你好"。
function unquoteJsonString(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.startsWith('"')) {
    try {
      const parsed = JSON.parse(t);
      if (typeof parsed === 'string') return parsed;
    } catch {}
  }
  return value;
}

// QQ 活动日志：每次收发都追加一行，供 WebUI 侧 agent 汇报 QQ 动态。
const appendActivityLog = createCappedLogger(ACTIVITY_LOG, 500);
function appendActivity(line) {
  // 本地时间：此前用 toISOString() 写的是 UTC，日志时间与本地时间差 8 小时，排查时对不上。
  appendActivityLog(`[${localClock()}] ${redactSensitiveText(String(line).replace(/[\r\n]+/g, ' '))}\n`);
}

// 读取角色/模式状态：{"role": "示例角色", "mode": "active"|"silent"}
function readRoleState() {
  return readJsonSafe(ROLE_STATE_FILE, { role: null, mode: 'active' });
}
function writeRoleState(role, mode) {
  atomicWriteJson(ROLE_STATE_FILE, { role: role ?? null, mode: mode ?? 'active' });
}
function sanitizeRoleName(name) {
  return String(name ?? '').replace(/[^\w\u4e00-\u9fff-]/g, '');
}

// 管理员 QQ（ownerQQ）规范化：空值=未设置；必须是正整数 QQ 号。
function normalizeOwnerQQ(value) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('ownerQQ 必须是 QQ 号（正整数）');
  return n;
}

// 白名单/黑名单值规范化：只接受字符串或数字数组，非数组按空列表处理（fail-closed 语义由调用方决定）。
function normalizeIdList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => String(v).trim()).filter((v) => /^\d+$/.test(v));
}

// ── 配置 ────────────────────────────────────────────────────────────────────
function loadConfig() {
  const p = CONFIG_FILE;
  const file = readJsonSafe(p, null, true);
  if (!file || typeof file !== 'object' || Array.isArray(file)) throw new Error(`配置格式错误：${p}`);
  const cfg = {
    dsh: {
      baseUrl: 'http://127.0.0.1:3080',
      provider: 'openai',
      // 通用默认模型（避免绑定私有本地网关名）；实际使用请在 config.json 或总控台中选择。
      model: 'deepseek-chat',
      reasoningEffort: 'medium',
      // 兼容新版 DSH 的 API 鉴权：如果 DSH 升级后要求非浏览器客户端带 token，
      // 在这里配置 token；默认走 Authorization: Bearer <token>。
      authToken: '',
      authHeader: 'authorization',
      authPrefix: 'Bearer',
      // 是否允许把 DSH launch token 发往非回环地址（默认 false：那是进程启动凭据）
      allowRemote: false,
      ...(file.dsh ?? {})
    },
    runtime: {
      engine: 'dsh',
      ...(file.runtime ?? {})
    },
    snowluma: { wsUrl: 'ws://127.0.0.1:3001', accessToken: '', ...(file.snowluma ?? {}) },
    // 空 => 每个会话在 state/agents/<key> 下建独立工作目录
    sessionCwd: file.sessionCwd ?? '',
    agentPreset: file.agentPreset ?? 'qq-chat',
    workspaceTitle: file.workspaceTitle ?? 'QQ 聊天',
    ownerQQ: normalizeOwnerQQ(file.ownerQQ),
    allow: {
      private: normalizeIdList(file.allow?.private ?? file.allow?.privates ?? []),
      groups: normalizeIdList(file.allow?.groups ?? file.allow?.group ?? [])
    },
    deny: {
      private: normalizeIdList(file.deny?.private ?? file.deny?.privates ?? []),
      groups: normalizeIdList(file.deny?.groups ?? file.deny?.group ?? [])
    },
    // 私聊/群聊均未配置白名单时是否放行所有（true 时启动会打警告）
    allowAllWhenEmpty: file.allow?.allowAllWhenEmpty === true || file.allowAllWhenEmpty === true,
    ackMessage: file.ackMessage ?? '🤔 收到，正在思考…',
    sendDelayMs: file.sendDelayMs ?? 300,
    sendTimeoutMs: file.sendTimeoutMs ?? 15000,
    questionTimeoutMs: file.questionTimeoutMs ?? 5 * 60 * 1000,
    consolePort: file.consolePort ?? 3200,
    consoleToken: file.consoleToken ?? '',
    // 价目表覆盖项（可选）。留空即用 src/model-prices.js 的官方默认价。
    pricing: file.pricing ?? null,
    security: {
      interceptNotify: true,
      ...(file.security ?? {})
    },
    slang: {
      enabled: true,
      extractMinMessages: 10,
      extractCooldownMs: 5 * 60 * 1000,
      inferenceThresholds: [2, 4, 8],
      injectMax: 8,
      learnerPreset: 'qq-chat',
      workspaceTitle: 'QQ 黑话学习',
      autoResearch: true,
      provider: '',
      model: '',
      reasoningEffort: '',
      ...(file.slang ?? {})
    },
    social: {
      enabled: true,
      // 启动阶段（观望）
      triggerProbability: 0.1,        // 普通消息触发进入活跃的概率
      contextWindow: 20,              // 触发/活跃回复时附带的上下文条数
      // 活跃阶段（对话进行中）
      activeCheckMinMs: 10 * 1000,    // 活跃期检测间隔范围（当前控制台保存值）
      activeCheckMaxMs: 30 * 1000,
      activeReplyDelayMinMs: 2 * 1000, // 活跃期回复延迟范围（当前控制台保存值）
      activeReplyDelayMaxMs: 8 * 1000,
      // 活跃超时主动退出（防止活跃群中一直保持活跃）
      activeDurationEnabled: true,     // 总开关：是否启用“活跃超过时长后主动收尾退场”
      activeDurationMinMs: 15 * 60 * 1000, // 活跃状态最长持续时间下限（进入活跃那一刻起算，分钟）
      activeDurationMaxMs: 30 * 60 * 1000, // 活跃状态最长持续时间上限（分钟）
      // 冷场处理
      idleWindowMs: 6 * 60 * 1000,    // 活跃期多久没人说话算冷场
      idleRetryProbability: 0.25,     // 冷场时 AI 继续说一句（试探群友意愿）的概率
      idleRetryWaitMs: 2 * 60 * 1000, // 试探后等待回应的窗口，仍无人说话则 100% 回观望
      // 二期：观望阶段主动开话题（第三种触发）
      proactiveEnabled: true,         // 总开关
      proactiveIdleThresholdMs: 30 * 60 * 1000, // 群安静多久才进入可判定状态
      proactiveCheckMinMs: 45 * 60 * 1000,      // 判定间隔范围
      proactiveCheckMaxMs: 90 * 60 * 1000,
      proactiveProbability: 0.2,      // 每次判定的成功概率（小概率开口）
      // 选择性沉默/退让
      skipProbability: 0.15,          // 普通闲聊沉默概率（当前控制台保存值）
      surrenderProbability: 0,        // 已弃用：桥接不再直接生成退让短句（避免割裂），保留字段兼容旧配置
      // 摘要与展示
      maxReplyChars: 500,             // 单条 QQ 消息安全长度上限（防 AI 出 bug；分句交给 AI 用空格控制）
      mustReplyKeywords: ['deepseek', 'Bot-Alpha', '在吗'],
      // 真人式多消息分条发送：按空格分句，AI 用空格表示“这里要分成下一条”
      burstEnabled: true,             // 总开关：是否允许按空格拆成多条 QQ 消息
      burstIntervalMinMs: 1000,       // 条间随机间隔下限（毫秒）
      burstIntervalMaxMs: 3000,       // 条间随机间隔上限（毫秒）
      longGapProbability: 0.1,        // 长间隔概率（当前控制台保存值）
      longGapMinMs: 2500,             // 长间隔下限（当前控制台保存值）
      longGapMaxMs: 5000,             // 长间隔上限（当前控制台保存值）
      ...(file.social ?? {})
    },
    socialV2: {
      enabled: true,
      autoReplyCheckMs: 30000,
      agentPreset: 'qq-chat-v2',
      provideRecommendations: true,
      tools: {
        getPrompt: true,
        getUnread: true,
        getRecent: true,
        socialState: true,
        sendGroup: true,
        sendPrivate: true,
        reply: true,
        sendBurst: true,
        sendMessage: true,
        waitMessages: true,
        feedback: true,
        getMyRecent: true,
        getMessageDetail: true,
        getActiveMembers: true,
        setWakeConfig: true,
        markRead: true,
        memory: true,
        getImages: true,
        getForwardMsg: true,
        getFileContent: true,
        sendPoke: true,
        listStickers: true,
        getStickerImage: true,
        sendSticker: true,
        setStickerRemark: false,
        stickerNote: true,
        collectSticker: true,
        getSelfImage: true
      },
      wake: {
        defaultMode: 'diving',
        preSleepWaitEnabled: false,     // 沉睡前强制观察窗口开关（默认关闭；收尾交由 replyCheck 兜底）
        preSleepWaitMs: 60000,           // 若开启观察窗口，默认等待 60 秒（后台可调）
        recommendedDefaultInfinite: true, // 默认下一次唤醒是否无限期（true=永久潜水等条件；false=有限时长）
        sleepMinMs: 60000,
        sleepMaxMs: 0,
        recommendedSleepMinMs: 300000,
        recommendedSleepMaxMs: 7200000,
        recommendedProbability: 0.05,
        recommendedKeywords: ['Bot-Alpha', 'DeepSeek', 'deepseek', 'DS', 'D老师', 'd老师', '深度求索'],
        recommendedAtMention: true,
        recommendedNameMention: true,
        recommendedQuestion: true,
        recommendedPoke: true,
        recommendedHint: '收尾只需一个动作：直接调用 qq_mark_read(throughSeq=读到的水位)、qq_set_wake_config(config=新配置, throughSeq=读到的水位) 或 qq_send_message(..., throughSeq=读到的水位)，无需沉睡前长等待；发完消息后由系统自动 replyCheck 兜底跟进。若对方明显没说完需要短等，timeoutMs 最长只允许 60000（禁止 300000）。潜水时长推荐 5~120 分钟，普通消息概率 0.05；@/名字/提问唤醒建议保持开启。需要等特定成员时可设置 triggers.speakerIds。',
        batchWindowMs: 3500,
        maxWakePerMinute: 1,
        maxWakePerHour: 12,
        noActionLimit: 3,
        maxWakeConfigReminders: 2
      },
      send: {
        burstEnabled: true,
        burstMaxMessages: 8,
        burstIntervalMinMs: 1000,
        burstIntervalMaxMs: 3000,
        longGapProbability: 0.05,
        longGapMinMs: 3000,
        longGapMaxMs: 6000,
        maxSendPerMinute: 8,
        maxSendPerHour: 60,
        maxMessageChars: 500,
        maxGapMs: 6000,
        gapBaseMs: 800,
        gapPerCharMs: 20,
        recommendedHint: '普通闲聊建议一次 1~3 条，条间 1~3 秒；讲故事/回忆可以 5~10 秒间隔；不要连续刷屏。'
      },
      wait: {
        defaultMs: 30000,
        minMs: 5000,
        maxMs: 600000,
        defaultQuietMs: 8000,
        minQuietAfterNewMs: 10000   // 收到新消息后至少再等这么久（默认 10 秒），防止抢话
      },
      sticker: {
        enabled: true,             // 表情包体系总开关
        syncTtlMs: 60000,          // QQ 收藏表情刷新缓存 TTL（毫秒）
        maxListCount: 100,         // qq_list_stickers 单次最大返回数
        includeInPrompt: true,     // 是否在 qq_get_prompt / 唤醒提示里附带表情摘要与策略
        promptMaxStickers: 8,      // 提示里最多列出的常用表情数
        collect: {
          enabled: true,           // AI 收藏他人表情总开关
          maxPerMinute: 2,         // 每分钟最多收藏次数
          maxPerHour: 10,          // 每小时最多收藏次数
          maxRemarkChars: 20       // 收藏时备注最大长度
        }
      },
      proactive: {
        enabled: true,
        checkIntervalMinMs: 30 * 60 * 1000,
        checkIntervalMaxMs: 90 * 60 * 1000,
        idleThresholdMs: 15 * 60 * 1000,
        probability: 0.3
      },
      feedback: {
        maxLength: 500,
        notifyOwnerOnError: false
      },
      context: {
        recentLimit: 100,
        unreadLimit: 30,
        contextWindow: 20,
        inlineWakeMessages: true,
        wakeMessageLimit: 12,
        wakeRecentLimit: 4,
        wakeContinuousRecentLimit: 1,
        wakeRolloverRecentLimit: 12,
        wakeMaxChars: 6000,
        wakeRolloverMaxChars: 9000
      },
      ...(file.socialV2 ?? {})
    },
    memoryV2: {
      dir: String(file.memoryV2?.dir ?? ''),
      active: {
        enabled: file.memoryV2?.active?.enabled === true,
        ...(file.memoryV2?.active && typeof file.memoryV2.active === 'object' ? file.memoryV2.active : {})
      },
      rollover: {
        enabled: file.memoryV2?.rollover?.enabled === true,
        ...(file.memoryV2?.rollover && typeof file.memoryV2.rollover === 'object' ? file.memoryV2.rollover : {})
      },
      diary: (() => {
        const diaryCfg = (file.memoryV2?.diary && typeof file.memoryV2.diary === 'object')
          ? file.memoryV2.diary
          : (file.offlineDiary && typeof file.offlineDiary === 'object' ? file.offlineDiary : {});
        return {
          enabled: diaryCfg.enabled === true,
          ...diaryCfg
        };
      })()
    },
    cron: {
      enabled: file.cron?.enabled !== false,
      tickIntervalMs: Number(file.cron?.tickIntervalMs) || 30000,
      ...(file.cron && typeof file.cron === 'object' ? file.cron : {})
    }
  };

  // socialV2.tools 需要与默认值深度合并：旧 config.json 若缺少新增工具开关，
  // 不能因为外层 spread 覆盖而丢失默认开关。
  cfg.socialV2.tools = {
    legacyCompat: false,
    getPrompt: true,
    getUnread: true,
    getRecent: true,
    socialState: true,
    sendGroup: true,
    sendPrivate: true,
    reply: true,
    sendBurst: true,
    sendMessage: true,
    waitMessages: true,
    feedback: true,
    getMyRecent: true,
    getMessageDetail: true,
    getActiveMembers: true,
    setWakeConfig: true,
    markRead: true,
    memory: true,
    searchHistory: true,
    slangQuery: true,
    slangSubmit: true,
    getImages: true,
    getForwardMsg: true,
    getFileContent: true,
    listenAudio: false,
    sendPoke: true,
    listStickers: true,
    getStickerImage: true,
    sendSticker: true,
    setStickerRemark: false,
    stickerNote: true,
    collectSticker: true,
    getSelfImage: true,
    sendVoice: false,
    ...(cfg.socialV2.tools ?? {})
  };

  // socialV2.voice：语音发送（把准备好的音频文件当 QQ 语音发出去）。
  // dir 为相对仓库根目录的语音库路径；AI 的 qq_send_voice 默认只能从这个目录取文件，
  // 绝对路径需要显式开 allowAbsolutePath（默认关，避免 prompt injection 读到任意本地文件）。
  //
  // 默认**关闭**（enabled/sendVoice 均为 false）：语音是"开口说话"的强表达，且需要你先准备好
  // 语音库内容。没放音频就让 AI 发语音只会得到一串错误。把音频放进 audio/ 后，
  // 在控制台「二代仿真 → 语音库与语音发送」里打开开关即可。
  cfg.socialV2.voice = {
    enabled: false,
    dir: 'audio',
    maxSeconds: 300,
    maxBytes: 20 * 1024 * 1024,
    maxPerMinute: 2,
    maxPerHour: 10,
    allowAbsolutePath: false,
    // 音量：默认倍数（1 = 原样）+ 智能音量档位 + ffmpeg 位置（空 = 走 PATH）。
    // SnowLuma 的 record 段没有增益字段，所以音量必须在本地先调好再发。
    defaultVolume: 1,
    loudness: 'normal',
    ffmpegPath: '',
    autoReadback: true,
    ...(cfg.socialV2?.voice ?? {})
  };  cfg.socialV2.audio = {
    autoTranscribeRecord: true,
    maxListenBytes: 15 * 1024 * 1024,
    maxListenSeconds: 180,
    multimodalEndpoint: '',
    multimodalModel: '',
    multimodalApiKey: '',
    ...(cfg.socialV2?.audio ?? {})
  };

  // socialV2.sticker.collect 也需要深度合并，避免旧配置缺失 collect 子项时丢默认值。
  cfg.socialV2.sticker = {
    enabled: true,
    syncTtlMs: 60000,
    maxListCount: 100,
    includeInPrompt: true,
    promptMaxStickers: 8,
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    },
    ...(cfg.socialV2?.sticker ?? {}),
    collect: {
      enabled: true,
      maxPerMinute: 2,
      maxPerHour: 10,
      maxRemarkChars: 20,
      ...((cfg.socialV2?.sticker?.collect) ?? {})
    }
  };

  // DSH 0.1.7 起 launch token 是**每进程现生成的 32 字节随机数，只存在内存里**，
  // 不落盘、不可推导；只有启动器把 `dsh web` 的 stdout 重定向到文件时才能从日志读到。
  // 所以这里发现的 token 只是兜底，主路径是客户端用 ~/.dsh 里持久化的签名密钥
  // 离线铸造会话 Cookie（见 dsh-client 的 mintBrowserSessionCookie）。
  // authTokenExplicit 记录「token 是用户填的还是这里猜的」，客户端据此排优先级。
  cfg.dsh.authTokenExplicit = Boolean(cfg.dsh.authToken);
  if (!cfg.dsh.authToken) cfg.dsh.authToken = discoverDshLaunchToken();

  // 思考强度可能被手工改成非法值（config.json 是用户可编辑的）。DeepSeek 适配器对非法值
  // 会硬拒绝，若直接透传会让每个会话的 selectModel 每次都失败；这里统一规范化并告警。
  try {
    cfg.dsh.reasoningEffort = normalizeReasoningEffort(cfg.dsh.reasoningEffort ?? REASONING_EFFORT_DEFAULT);
  } catch (error) {
    log(`⚠️ config.json 的 dsh.reasoningEffort「${cfg.dsh.reasoningEffort}」非法，已回退 ${REASONING_EFFORT_DEFAULT}（${error?.message ?? error}）`);
    cfg.dsh.reasoningEffort = REASONING_EFFORT_DEFAULT;
  }

  // 人格卡注入上限（字符）。历史硬编码 6000，现在可配：每条约 4~6k token 的成本护栏。
  cfg.role = { maxInjectChars: ROLE_INJECT_MAX_CHARS_DEFAULT, ...(file.role ?? {}) };
  roleInjectMaxChars = applyRoleInjectLimit(cfg.role.maxInjectChars);
  if (roleInjectMaxChars !== cfg.role.maxInjectChars) {
    log(`人格注入上限已按范围校正为 ${roleInjectMaxChars} 字符（配置值 ${cfg.role.maxInjectChars}，允许 1000~20000）`);
  }

  cfg.sharedSession = Boolean(file.sharedSession);

  return cfg;
}

// ── 状态持久化（QQ 会话 ↔ DSH 会话映射） ─────────────────────────────────────
let activeRuntimeClose = null;
let state = { sessions: {} };
// sessions.json 读不动/读坏时必须**大声失败**，不能静默回落成空映射：
// 那会让每个 QQ 会话都拿到一个全新的 DSH 会话（上下文全丢），而紧接着的
// saveState() 会把这份空映射原子写回磁盘 —— 一次截断/占用/写满就变成永久丢失。
// 与表情库、黑话库一样走「只读不写」降级：保留原文件，等人来处理。
let stateWritable = true;
function loadState() {
  let raw;
  try {
    raw = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    state = { sessions: {}, sessionPolicies: {} };
    if (error?.code !== 'ENOENT') {
      stateWritable = false;
      log(`⚠️ sessions.json 读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
    }
    return;
  }
  let loaded = null;
  if (raw.trim() !== '') {
    try {
      const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
      loaded = JSON.parse(text);
    } catch (error) {
      state = { sessions: {}, sessionPolicies: {} };
      stateWritable = false;
      log(`⚠️ sessions.json 内容损坏，已降级为「只读不写」（不会覆盖原文件，请先备份再修复）：${error?.message ?? error}`);
      return;
    }
  }
  if (loaded && loaded.sessions && typeof loaded.sessions === 'object') state = loaded;
  else state = { sessions: {} };
  if (!state.sessionPolicies || typeof state.sessionPolicies !== 'object' || Array.isArray(state.sessionPolicies)) state.sessionPolicies = {};
}
function saveState() {
  // 统一走原子写：固定 `.tmp` 名 + 无 mode 的手写版本会在外部进程（杀软/备份）
  // 占住 sessions.json.tmp 时抛 EPERM，且写出的文件权限与其它 state 文件不一致。
  if (!stateWritable) return; // 见 loadState：读失败/损坏时绝不回写，避免把丢失变成永久
  atomicWriteJson(STATE_FILE, state);
}

// ── 单实例锁 ─────────────────────────────────────────────────────────────────
// 防止多个桥接进程同时运行（双实例会抢消息、互相覆盖映射）。
// 锁文件存 PID；启动时若该 PID 仍存活则退出（exit 2 = 已有实例），
// 否则接管。进程退出/崩溃后锁自动失效（PID 校验）。
const LOCK_FILE = path.join(STATE_DIR, 'bridge.lock');

/**
 * 控制台端口是否已被占用 —— 用来判断「是不是真的还有一个桥接在跑」。
 *
 * 为什么需要它：锁文件只存了 PID，而 Windows 会回收 PID。`process.kill(pid, 0)` 成功
 * 只能证明「有进程占着这个号」，EPERM 更是连这一点都证明不了（受保护进程）。
 * 但桥接一定绑定控制台端口（绑不上会自己 exit 2），所以端口占用是一个可靠的判据。
 * 同步探测一次，只在启动期的可疑分支里跑，不影响正常运行。
 */
function consolePortInUse() {
  try {
    const cfg = readJsonSafe(CONFIG_FILE, {});
    const port = Number(cfg?.consolePort) || 3200;
    if (process.platform === 'win32') {
      const out = execFileSync('netstat', ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      return new RegExp(`[:.]${port}\\s+\\S+\\s+LISTENING`, 'i').test(out);
    }
    const out = execFileSync('sh', ['-c', 'ss -ltn 2>/dev/null || netstat -ltn 2>/dev/null || true'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    return new RegExp(`[:.]${port}\\s`).test(out);
  } catch {
    // 探测不出来时保守认为「有人在跑」，宁可让用户手动删锁，也不要冒双实例的风险。
    return true;
  }
}

function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  // 原子创建锁文件：把 PID 一次性写入（flag 'wx'），避免“先建空文件再写 PID”的窗口被第二个进程当作过期锁偷走。
  const tryCreate = () => {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') return false;
      throw error;
    }
  };
  if (tryCreate()) return;
  // 锁文件已存在：检查 PID 是否仍存活；内容为空视为过期锁（仅兼容旧版本遗留），删除后重试一次。
  let stale = false;
  try {
    const content = fs.readFileSync(LOCK_FILE, 'utf8').trim();
    if (!content) {
      stale = true;
    } else {
      const pid = Number(content);
      if (!Number.isInteger(pid) || pid <= 0) {
        stale = true;
      } else {
        try {
          process.kill(pid, 0);
          // 没抛异常只说明「存在某个持有该 PID 的进程」，不能证明那就是桥接
          // （PID 被回收给别的程序时会误判），所以再加一道端口探测；
          // 但刚启动 60 秒内可能还在扫描 DSH 端口、尚未绑定控制台端口，不能误判为过期锁。
          if (!consolePortInUse()) {
            let lockAgeMs = Infinity;
            try { lockAgeMs = Math.max(0, Date.now() - fs.statSync(LOCK_FILE).mtimeMs); } catch {}
            if (lockAgeMs < 60_000) {
              console.error(`[bridge] 锁文件 PID ${pid} 仍存活且处于启动窗口（${Math.round(lockAgeMs / 1000)}s < 60s），判定已有实例正在启动。`);
              process.exit(2);
            }
            stale = true;
          }
        } catch (error) {
          if (error.code === 'ESRCH') {
            stale = true;
          } else if (error.code === 'EPERM') {
            // EPERM = 该 PID 属于受保护/系统进程（权限不足，无法发信号）。
            // 这**不能**证明桥接还在跑，但旧逻辑把它当成「已有实例」直接 exit(2)：
            // 一旦锁文件里的 PID 被系统回收给一个受保护进程，桥接就永久起不来，
            // 而且提示信息把人引向「已有实例在运行」这个错误方向。
            // 这里改成按「疑似过期」处理，但要先确认控制台端口没有被占用。
            if (consolePortInUse()) {
              console.error(`[bridge] 控制台端口已被占用，判定已有实例在运行（锁文件 PID ${pid} 无权限探测）。`);
              process.exit(2);
            }
            console.error(`[bridge] 锁文件 PID ${pid} 无权限探测（EPERM）且控制台端口空闲，按过期锁处理。`);
            stale = true;
          } else {
            console.error(`[bridge] 已有实例在运行（PID ${pid}，锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
            process.exit(2);
          }
        }
      }
    }
  } catch (readError) {
    console.error(`[bridge] 无法读取锁文件 ${LOCK_FILE}：${readError?.message ?? readError}`);
    process.exit(1);
  }
  if (stale) {
    console.error(`[bridge] 检测到过期锁文件（PID 不存在或为空），删除后重试…`);
    try { fs.unlinkSync(LOCK_FILE); } catch {}
    if (tryCreate()) return;
  }
  console.error(`[bridge] 已有实例在运行（锁文件 ${LOCK_FILE}）。若确认其已死，删除该文件后重试。`);
  process.exit(2);
}
function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE) && Number(fs.readFileSync(LOCK_FILE, 'utf8').trim()) === process.pid) {
      fs.unlinkSync(LOCK_FILE);
    }
  } catch {}
}

// ── 工具 ────────────────────────────────────────────────────────────────────
// 日志同时输出到 stdout 与 state/bridge.log（守护窗口不可见时也能排查）

/** 单条日志的最大长度：一条异常巨大的错误对象不能把整个日志文件变成 5MB。 */
const LOG_LINE_MAX = 1000;

/**
 * 带行数上限的追加写日志。
 *
 * 为什么不能「append 之后再读回整个文件数行数」：那样每写一行都要同步读一遍整个文件，
 * 到上限后还要整文件重写一次。实测 bridge.log 到了 2000 行（约 200KB）时，
 * 单次 log() 要 17ms 左右，而每条 QQ 消息会打 2~4 条日志 —— 每条消息白扔几十毫秒的
 * 事件循环。这里改成**内存计数器**：只在启动时数一次，之后 O(1) 追加，
 * 到上限才轮转，轮转用 rename 到 `.1`（不是整文件重写，也不会写坏）。
 */
function createCappedLogger(file, maxLines) {
  let lines = -1; // -1 = 还没数过
  return function append(text) {
    try {
      fs.mkdirSync(STATE_DIR, { recursive: true });
      if (lines < 0) {
        try {
          lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
        } catch {
          lines = 0;
        }
      }
      fs.appendFileSync(file, text, 'utf8');
      lines += 1;
      if (lines > maxLines) {
        // 轮转：当前文件改名为 .1（覆盖上一个备份），新文件从零开始。
        try {
          fs.renameSync(file, `${file}.1`);
        } catch {
          // 改名失败（被占用等）就退化成截断，保证文件不会无限增长。
          fs.writeFileSync(file, '', 'utf8');
        }
        lines = 0;
      }
    } catch {}
  };
}

/** 本地时间 HH:MM:SS。此前用的是 toISOString()，写进日志的是 UTC，和本地时间差 8 小时。 */
function localClock(atMs = Date.now()) {
  const d = new Date(atMs);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const appendBridgeLog = createCappedLogger(BRIDGE_LOG, 2000);

function log(...args) {
  let line;
  try {
    const body = args
      .map((a) => redactSensitiveText(typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')
      .replace(/[\r\n]+/g, ' ');
    line = `${localClock()} [bridge] ${body.length > LOG_LINE_MAX ? `${body.slice(0, LOG_LINE_MAX)}…[截断]` : body}`;
  } catch {
    line = `${localClock()} [bridge] (日志参数无法序列化)`;
  }
  // console.log 必须自成一个 try：stdout 的读者（守护窗口）消失时会抛 EPIPE，
  // 而 log() 是从 socket 事件回调里被调用的 —— 一旦抛出就会变成未捕获异常把进程带走。
  try { console.log(line); } catch {}
  appendBridgeLog(`${line}\n`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const convKey = (kind, id) => `${kind}:${id}`;
/**
 * 超时判定：发送超时 ≠ 发送失败 —— 请求可能已到达网关、消息已送达。
 * 失败记账若把超时当「未送达」，状态机会在下一轮补发 → 用户收到两遍。
 * 覆盖三类：withTimeout 打标、fetch AbortSignal.timeout 的 DOMException、
 * SDK 自己的 SnowLumaTimeoutError（英文消息）。
 */
function isTimeoutError(error) {
  return error?.isTimeout === true
    || error?.name === 'TimeoutError'
    || /timed?\s*out|超时/i.test(String(error?.message ?? ''));
}
/**
 * 带取消的超时包装。传 Promise 时只限时（旧行为）；传工厂 `(signal) => Promise`
 * 时，超时会 abort 底层操作（SnowLuma SDK / DSH RPC / fetch 均支持 signal），
 * 不再留下空转的在途请求。注意：取消只能停止等待，不能撤回已送达的消息。
 */
function withTimeout(promiseOrFactory, ms, label) {
  const ctl = new AbortController();
  const promise = typeof promiseOrFactory === 'function' ? promiseOrFactory(ctl.signal) : promiseOrFactory;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ctl.abort();
      const err = new Error(`操作超时(${ms}ms)：${label}`);
      err.isTimeout = true;
      reject(err);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function segmentsToText(segments, options = {}) {
  const { resolveAtName, resolveReply, includeReply = true } = options ?? {};
  // 有些 OneBot 实现直接把纯文本消息放在 message 字段里（string）
  if (typeof segments === 'string') return segments.trim();
  const out = [];
  for (const seg of segments ?? []) {
    const d = seg?.data ?? {};
    switch (seg?.type) {
      case 'text': out.push(d.text ?? ''); break;
      case 'at': {
        if (d.qq === 'all') {
          out.push('@全体成员');
        } else {
          // 优先把 @ 对象解析成群名片/昵称，解析不到再回退成 QQ 号
          let name = null;
          try { name = resolveAtName ? await resolveAtName(String(d.qq)) : null; } catch { name = null; }
          out.push(name ? `@${name}` : `@${d.qq}`);
        }
        break;
      }
      case 'face': out.push(`[表情${d.id ?? ''}]`); break;
      case 'image': {
        // 2026-10-30：QQ 的「动画表情」没有独立段类型，它就是 image + sub_type=1 + summary="[动画表情]"
        // （实测 10-30 近三天 13 张图片里 10 张是表情包，summary 全是 [动画表情]）。
        // 原来一律写死成 `[图片]`，模型分不清「你发了个表情包」和「你拍了张照片」，
        // 只能干瞪眼或反复追问。QQ 自己已经把语义放在 summary 里，直接透出去即可：
        // 纯字符串改动，不取图、不改协议、不影响任何下游。
        const subType = String(d.sub_type ?? d.subType ?? '');
        const summary = String(d.summary ?? '').trim();
        out.push(summary || (subType === '1' ? '[动画表情]' : '[图片]'));
        break;
      }
      case 'record': out.push('[语音]'); break;
      case 'video': out.push('[视频]'); break;
      case 'file': out.push(`[文件${d.name ?? ''}]`); break;
      case 'reply': {
        // 引用/回复段：默认解析成「被引用人 + 原文」，让 AI 能判断这句话是对谁说的；
        // includeReply=false 时跳过该段，得到“当前消息自己的文字”（用于指令/指向性判断）。
        if (!includeReply) break;
        let replyText = '';
        if (resolveReply) {
          try {
            const info = await resolveReply(String(d.id));
            if (info?.sender || info?.text) {
              const parts = [];
              if (info.sender) parts.push(info.sender);
              if (info.text) parts.push(info.text);
              replyText = `[引用 ${parts.join('：')}]`;
            }
          } catch {}
        }
        out.push(replyText || '[引用消息]');
        break;
      }
      case 'json': out.push('[卡片消息]'); break;
      // markdown：SnowLuma 1.14.9 的线上段落是 `{type:'markdown',data:{content}}`。
      // 上游 1.14.17+（commit 1934e4e7「include text alongside received markdown」）
      // 起还会带上 `data.text`。两个形状都读，这样将来升级 SnowLuma 运行时不会退化成
      // 字面量 `[markdown]` 被喂给模型。SDK 的 KnownMessageSegment 联合里没有 markdown，
      // 所以段类型是运行时多出来的 —— 这正是 default 分支原来会命中的情况。
      case 'markdown': out.push(String(d.text ?? d.content ?? '[Markdown]')); break;
      case 'forward': {
        const fid = forwardIdFromData(d);
        out.push(fid ? `[转发消息 id=${fid}]` : '[转发消息]');
        break;
      }
      default: out.push(`[${seg?.type ?? '未知'}]`); break;
    }
  }
  return out.join('').trim();
}

// 从 OneBot 消息段中提取图片/表情元数据（不下载字节，仅记录定位信息）。
// 供一代自动内联、二代按需工具、控制台/日志使用。
function extractMediaFromSegments(segments) {
  const media = [];
  for (const seg of segments ?? []) {
    if (!seg || typeof seg !== 'object') continue;
    const d = seg.data ?? {};
    if (seg.type === 'image') {
      media.push({
        kind: 'image',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        // 线上段落字段是 snake_case 的 `sub_type`（SnowLuma 运行时源码里就这么发）；
        // 而 SDK 的类型描述的是**内部元素**、拼作 `subType`。两个都读，别只认一个
        // —— 只读 camelCase 的话这里会永远是空串，而且不会有任何报错。
        subType: (d.sub_type ?? d.subType) != null ? String(d.sub_type ?? d.subType) : '',
        summary: String(d.summary ?? '')
      });
    } else if (seg.type === 'face') {
      media.push({
        kind: 'face',
        faceId: String(d.id ?? '')
      });
    } else if (seg.type === 'record') {
      media.push({
        kind: 'record',
        file: String(d.file ?? ''),
        url: String(d.url ?? ''),
        fileSize: Number(d.file_size ?? d.size ?? 0) || 0
      });
    } else if (seg.type === 'file') {
      // 文件段（2026-10-15 实测字段）：file / name / size / file_size /
      // file_id（69 字符）/ file_hash（87 字符）/ url（QQ 直链，556 字符）。
      //
      // 为什么必须存下来：原来文件消息只被渲染成 `[文件名]` 字符串，
      // **下载所需的 id/hash/url 全被丢掉**，于是 AI 只能看着文件名干瞪眼
      // （实测它回 "我这边只能看图和文字，看不到文件里的内容"）。
      // 存成 media 后，qq_get_file_content 才能凭 messageId 取到并下载。
      //
      // 安全：这里只**记录**，不下载。下载与解析在 /api/files 端点里，
      // 那里强制 owner 校验 + 类型/大小白名单（见该端点注释）。
      media.push({
        kind: 'file',
        name: String(d.name ?? d.file ?? ''),
        size: Number(d.size ?? d.file_size ?? 0) || 0,
        fileId: String(d.file_id ?? d.id ?? ''),
        fileHash: String(d.file_hash ?? ''),
        url: String(d.url ?? '')
      });
    }
  }
  return media;
}

function allowed(kind, id, cfg) {
  // OneBot 事件里的 id 可能是数字也可能是字符串（int64 序列化差异），统一转字符串比较。
  // 配置字段兼容单数（group/private）与复数（groups/privates）两种写法。
  const s = String(id);
  const denyList = cfg.deny[kind] ?? cfg.deny[kind + 's'] ?? [];
  if (denyList.map(String).includes(s)) return false;
  const allowList = cfg.allow[kind] ?? cfg.allow[kind + 's'] ?? [];
  if (allowList.length > 0) return allowList.map(String).includes(s);
  return cfg.allowAllWhenEmpty;
}

// 二代会话 key 规范化：只接受 group:正整数 / private:正整数，并去掉前导零，避免同一会话出现多个别名。
function canonicalV2Key(key) {
  const m = /^(group|private):(\d+)$/.exec(String(key ?? '').trim());
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return `${m[1]}:${id}`;
}

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'yes', 'y', 'approve', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'no', 'n', 'reject', 'deny']);

// state/ 的 ACL 是否已收紧（hardenStateDirAcl 的结果；控制台「访问与安全」页会显示，
// 未收紧时给出可复制的提权命令）。null = 还没跑/平台不适用。
let stateDirHardened = null;

// ── 主流程 ──────────────────────────────────────────────────────────────────
async function main() {
  const cfg = loadConfig();
  // M10: 启动时将系统凭据登记进精确脱敏集合，防止经日志或模型回复外泄。
  registerSystemSecret(cfg.consoleToken);
  registerSystemSecret(cfg.dsh?.authToken);
  registerSystemSecret(cfg.snowluma?.accessToken);
  try { registerSystemSecret(new URL(cfg.snowluma?.wsUrl || '').searchParams.get('access_token')); } catch {}
  registerSystemSecret(cfg.socialV2?.peer?.secret);
  registerSystemSecret(cfg.socialV2?.tts?.token);
  registerSystemSecret(cfg.socialV2?.audio?.multimodalApiKey);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  hardenStateDirAcl();
  acquireLock();
  loadState();

  // ── 群聊黑话/网络用语学习（slang） ──────────────────────────────────────
  let slangEntries = [];
  // 读失败时（被占用 / 权限 / JSON 损坏）必须**暂停写入**：否则内存里的空数组
  // 会在下一次 saveSlangStore() 时覆盖掉磁盘上那份数据，学到的词条全丢。
  let slangStoreWritable = true;
  try {
    slangEntries = loadSlang(SLANG_FILE, { onCorrupt: (message) => log(`⚠️ ${message}`) });
  } catch (error) {
    slangStoreWritable = false;
    log(`⚠️ 黑话库加载失败，已暂停写入以免覆盖磁盘数据（修好后重启即可恢复）：${error?.message ?? error}`);
  }
  const slangWindows = new Map();       // key -> [{sender,text,time}]：待学习消息窗口
  const slangExtractionCooldowns = new Map(); // key -> timestamp
  const slangSubmitTimes = new Map();   // key -> [timestamp]：AI 提交黑话候选限频（内存态）
  const feedbackTimes = new Map();      // key -> [timestamp]：AI 反馈限频（内存态）
  const slangResearchingIds = new Set(); // 正在研究中的候选 id，防止重复排队
  const learnerSessions = new Set();    // sessionId -> 学习会话（不映射 QQ，不发送）
  const learnerCollectors = new Map();  // sessionId -> turn collector
  const learnerWaiters = new Map();     // sessionId -> [{resolve,reject,timer}]
  const slangModelApplied = new Map();  // sessionId -> "provider\nmodel\neffort"
  let slangLearnerSessionId = null;
  let slangTaskChain = Promise.resolve();

  // ── 表情包体系（二代仿真）本地知识库 ────────────────────────────────────
  // 库文件损坏/读不动时**不能当成空库继续**：下面任何一次 saveStickerStoreSafe 都会把
  // 「空库」写回去，把 AI 学到的 localNote/tags/usage 永久清零。读失败就显式降级为
  // 「只读不写」，并留下醒目日志（与 loadSlang 的 slangStoreWritable 同一套路）。
  let stickerEntries = [];
  let stickerStoreWritable = true;
  try {
    stickerEntries = loadStickerStore(STICKER_FILE);
  } catch (error) {
    stickerStoreWritable = false;
    log(`⚠️ 表情库读取失败，已降级为「只读不写」（不会覆盖原文件）：${error?.message ?? error}`);
  }
  let stickerSyncedAt = 0; // 上次从 SnowLuma 拉取收藏表情的时间戳（毫秒）
  let lastForcedAgentStickerSync = 0; // AI 强制刷新表情库的最小间隔保护

  function stickerEnabled() {
    return cfg.socialV2?.sticker?.enabled !== false;
  }

  function saveStickerStoreSafe() {
    if (!stickerStoreWritable) return; // 读失败时绝不回写，避免把「损坏」当成「空库」落盘
    try { saveStickerStore(STICKER_FILE, stickerEntries); } catch (error) { log('保存表情库失败:', error?.message ?? error); }
  }

  // 从 SnowLuma OneBot 拉取 QQ 账号收藏表情（fetch_custom_face_detail），并合并进本地库。
  // force=true 时忽略 TTL 强制刷新；失败时返回 null（调用方决定是否使用缓存）。
  async function syncStickerLibrary(force = false) {
    if (cfg.socialV2?.sticker?.enabled === false) return null;
    const rawTtl = Number(cfg.socialV2?.sticker?.syncTtlMs);
    const ttl = Number.isFinite(rawTtl) ? Math.max(0, rawTtl) : 60000;
    const now = Date.now();
    if (!force && stickerSyncedAt && now - stickerSyncedAt < ttl) {
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: true };
    }
    try {
      const count = Math.min(500, Math.max(1, Number(cfg.socialV2?.sticker?.maxListCount) || 100));
      const response = await bot.request('fetch_custom_face_detail', { count });
      if (!response || response.status !== 'ok' || response.retcode !== 0) {
        throw new Error(`fetch_custom_face_detail 失败: ${response?.wording || response?.retcode || 'unknown'}`);
      }
      // 只有拿到合法数组才允许合并；data 缺失/异常时不能拿空数组清空本地 QQ 表情库。
      if (!Array.isArray(response.data)) {
        throw new Error('fetch_custom_face_detail 返回 data 不是数组，已放弃同步');
      }
      const fetched = response.data;
      stickerEntries = mergeStickerLibrary(stickerEntries, fetched, { complete: fetched.length < count });
      stickerSyncedAt = Date.now();
      saveStickerStoreSafe();
      log(`[sticker] 已同步 QQ 收藏表情 ${fetched.length} 个（本地库 ${stickerEntries.length} 条）`);
      return { entries: stickerEntries, syncedAt: stickerSyncedAt, fromCache: false };
    } catch (error) {
      log(`[sticker] 同步收藏表情失败: ${error?.message ?? error}`);
      return null;
    }
  }

  // 返回给 AI 的表情列表（带本地认知）。
  async function listStickersForV2(query = '', count = 48, force = false) {
    const synced = await syncStickerLibrary(force);
    const entries = synced?.entries ?? stickerEntries;
    return formatStickerList(entries, query, count);
  }

  // 取单个表情的图片字节（多模态用）。
  async function getStickerImageData(stickerId) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) {
      // 本地没有时，尝试强制刷新一次再找（收藏可能在会话过程中新增）
      const forced = await syncStickerLibrary(true);
      const entry2 = findSticker(forced?.entries ?? stickerEntries, stickerId);
      if (!entry2) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
      return entry2;
    }
    return entry;
  }

  // ── 语音发送（把准备好的音频当 QQ 语音条发出） ──────────────────────────────
  //
  // 链路：本地音频文件 → SnowLuma 的 record 段 → 网关自带 SILK 编码 → QQ 语音条。
  // 网关侧事实（v1.14.9 源码确认）：record 段的 file 接受本地路径 / file:// / http(s):// / base64://，
  // 非 SILK 的音频由网关的 native ffmpeg addon 自动转成 NT SILK，所以这里不做预转码。
  //
  // 两条通道，闸门不同（与 /api/send/* 的既有分层一致）：
  //   - agent=true ：QQ 群里的 AI 调用。必须带有效 agent token，且只能发它自己那个会话。
  //   - agent=false：操作者（CLI / 控制台，凭 consoleToken）。跳过会话/模式闸门，
  //                  但仍强制白名单 + 语音限流 + 敏感词审计。
  // 语音发送时间戳（scopeKey → number[]）：与文本发送分开计数，语音额度独立。
  const voiceSendTimes = new Map();

  /**
   * 出站语音的内容审计：与文本一致，凡是「疑似敏感信息 / 含会话令牌」的**文件名**
   * 都不允许外发（语音的音频内容本身无法审计，但文件名同样会泄露路径与项目信息）。
   */
  function assertOutboundAuditOk(key, subject) {
    const text = String(subject ?? '');
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && text.includes(t));
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(text) || hasKnownToken)) {
      log(`⚠️ 语音发送被安全策略拦截 (${key})：${hasKnownToken ? '文件名含会话令牌' : '文件名疑似含敏感信息'}`);
      appendActivity(`${key} [voice] 发送被拦截（文件名疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      throw new Error('音频文件名疑似包含敏感信息（路径/凭据/会话令牌），已阻止发送；请重命名后再发');
    }
  }

  function parseTargetKey(raw) {
    const m = /^(group|private):(\d+)$/.exec(String(raw ?? '').trim());
    return m ? { kind: m[1], id: m[2] } : null;
  }
  function voiceCfg() { return { enabled: false, dir: path.resolve(ROOT, 'audio'), maxSeconds: 300, maxBytes: 20 * 1024 * 1024, maxPerMinute: 0, maxPerHour: 0, allowAbsolutePath: false, defaultVolume: 1, loudness: 'normal', ffmpegPath: null, autoReadback: false }; }
  function voiceLibrary() { return []; }
  function resolveVoicePathForV2() { throw new Error('Voice/TTS is not included in peer-fleet slim core'); }
  function resolveVoicePathForOperator() { throw new Error('Voice/TTS is not included in peer-fleet slim core'); }
  function voiceBudgetCheck() { throw new Error('Voice/TTS is not included in peer-fleet slim core'); }
  function voiceBudgetCommit() {}
  async function sendVoiceV2() { throw new Error('Voice/TTS is not included in peer-fleet slim core'); }
  async function sendVoiceForV2() { throw new Error('Voice/TTS is not included in peer-fleet slim core'); }
  async function speakVoiceForV2() { throw new Error('Voice/TTS is not included in peer-fleet slim core'); }
  async function listenAudioForV2() { return { ok: false, error: 'Audio/ASR is not included in peer-fleet slim core' }; }
  async function verifyVoiceMessageSent() { return { confirmed: false }; }

  // 发送一个收藏表情（按 emoji_id/url/md5 解析，发图片段）。
  async function sendStickerV2(key, stickerRef, options = {}) {
    const assertSendAllowed = captureSendGuard(key);
    // 发送前强制同步一次，确保“刚新增的表情能立即用、刚删除的表情不会继续发”。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerRef);
    if (!entry) throw new Error(`找不到表情 ${stickerRef}，请先用 qq_list_stickers 获取有效 id`);
    const url = entry.url;
    if (!url) throw new Error(`表情 ${entry.id} 没有可发送的图片地址`);
    const [kind, id] = key.split(':');
    const segments = [];
    const replyToMessageId = options.replyToMessageId;
    const atUserId = options.atUserId;
    // 仿真常识：一条消息只能是一张表情，不能在同一气泡里附带文字说明。
    // 想说的话请用 qq_send_message / qq_reply 作为单独气泡发送。
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    // 在桥接内完成带 DNS 固定、逐跳校验和大小限制的下载；不能把 URL 交给网关重新抓取。
    let image;
    try {
      image = await safeFetchBuffer(url);
    } catch (error) {
      throw new Error(`表情 ${entry.id} 的图片地址不合法，已拒绝发送：${error?.message ?? error}`);
    }
    segments.push({ type: 'image', data: { file: 'base64://' + image.buffer.toString('base64') } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    // 与本会话的文本发送共用同一条会话队列，保证“先文字后表情”的真人顺序不被并发工具调用打乱。
    let sendResolve;
    let sendReject;
    const sendResult = new Promise((resolve, reject) => {
      sendResolve = resolve;
      sendReject = reject;
    });
    sealChain(key, chainFor(key).then(async () => {
      try {
        // 真人发表情前通常会有短暂停顿，避免“文字刚发完表情立刻跟上”的机械感。
        await sleep(randInt(800, 2000));
        assertSendAllowed();
        const res = await fetch(`${httpUrl}/${action}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
          },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(15000)
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
          const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
          throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
        }
        sendResolve(body.data);
      } catch (error) {
        sendReject(error);
      }
    }));
    const data = await sendResult;
    if (kind === 'group') peerCoordinator.noteSelfGroupSend(key, 1);
    // 更新本地使用统计
    const updated = markStickerUsed(stickerEntries, entry.id, 'sticker');
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return { entry: updated.entry, messageId: data?.message_id ?? null };
  }

  // 更新本地 AI 认知（含义/标签/用法）。
  function applyStickerNoteV2(stickerId, note, tags, usage) {
    const patch = {};
    if (note !== undefined && note !== null) patch.note = String(note);
    if (tags !== undefined && tags !== null) patch.tags = Array.isArray(tags) ? tags.map(String) : String(tags).split(/[,，\s]+/);
    if (usage !== undefined && usage !== null) patch.usage = String(usage);
    const updated = applyStickerNote(stickerEntries, stickerId, patch);
    if (!updated.entry) return null;
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return updated.entry;
  }

  // 修改 QQ 账号里的收藏表情备注（modify_custom_face），并同步本地 desc。
  async function setStickerRemarkV2(stickerId, remark) {
    const synced = await syncStickerLibrary(false);
    const entry = findSticker(synced?.entries ?? stickerEntries, stickerId);
    if (!entry) throw new Error(`找不到表情 ${stickerId}，请先用 qq_list_stickers 获取有效 id`);
    const cleanRemark = String(remark ?? '').trim().slice(0, 50);
    const response = await bot.request('modify_custom_face', { emoji_id: entry.id, desc: cleanRemark });
    if (!response || response.status !== 'ok' || response.retcode !== 0) {
      throw new Error(`modify_custom_face 失败: ${response?.wording || response?.retcode || 'unknown'}`);
    }
    const updated = applyStickerNote(stickerEntries, entry.id, {});
    // 直接改 desc（保留本地认知）
    const idx = (updated.entries || []).findIndex((e) => e.id === entry.id);
    if (idx >= 0) {
      updated.entries[idx] = { ...updated.entries[idx], desc: cleanRemark, updatedAt: new Date().toISOString() };
    }
    stickerEntries = updated.entries;
    saveStickerStoreSafe();
    return stickerEntries.find((e) => e.id === entry.id) || null;
  }

  // 收藏聊天里的一张表情（add_custom_face），并按 AI 看到的含义写简短备注（modify_custom_face）。
  async function collectStickerV2(key, messageRef, remark) {
    const assertSendAllowed = captureSendGuard(key);
    const st = getSocialV2State(key);
    const found = (st.recentMessages || []).find((m) => m && (String(m.seq) === String(messageRef) || (m.messageId && String(m.messageId) === String(messageRef))));
    if (!found) throw new Error('找不到这条消息，请确认 messageId/seq 有效且属于当前会话');
    if (found.isSelf) throw new Error('不能收藏自己发的表情，只能收藏群友发的');
    const mediaList = Array.isArray(found.media) ? found.media : [];
    if (!mediaList.length) throw new Error('这条消息没有可收藏的图片/表情');
    const media = mediaList[0];
    let file = '';
    if (media?.kind === 'image') {
      // 优先取图片字节转 base64，避免 SnowLuma 直接下载聊天图片 URL 失败（带签名/防盗链）。
      // 严禁把消息里的原始 media.url / media.file 直接交给 OneBot 去下载：那会绕过 SSRF/本地文件防护。
      const img = await fetchOneBotImage(media);
      if (img?.buffer) {
        file = 'base64://' + img.buffer.toString('base64');
      } else {
        throw new Error('无法安全获取该图片字节，已拒绝收藏');
      }
    } else if (media?.kind === 'face') {
      const face = await fetchFaceMedia(media);
      if (face?.buffer) file = 'base64://' + face.buffer.toString('base64');
    }
    if (!file) throw new Error('无法获取该表情的图片源');
    assertSendAllowed();
    const addRes = await bot.request('add_custom_face', { file });
    if (!addRes || addRes.status !== 'ok' || addRes.retcode !== 0) {
      throw new Error(`add_custom_face 失败: ${addRes?.wording || addRes?.retcode || 'unknown'}`);
    }
    const emojiId = String(addRes.data?.emoji_id || '');
    if (!emojiId) throw new Error('add_custom_face 未返回 emoji_id');
    const maxRemarkChars = Math.max(1, Number(cfg.socialV2?.sticker?.collect?.maxRemarkChars) || 20);
    const cleanRemark = String(remark ?? '').trim().slice(0, maxRemarkChars);
    if (cleanRemark) {
      assertSendAllowed();
      const modRes = await bot.request('modify_custom_face', { emoji_id: emojiId, desc: cleanRemark });
      if (!modRes || modRes.status !== 'ok' || modRes.retcode !== 0) {
        log(`[sticker] 收藏成功但备注失败 ${emojiId}: ${modRes?.wording || modRes?.retcode || 'unknown'}`);
      }
    }
    // 强制刷新本地库，让刚收藏的表情立即可用。
    const synced = await syncStickerLibrary(true);
    const entry = findSticker(synced?.entries ?? stickerEntries, emojiId);
    return { emojiId, entry: entry || null, remark: cleanRemark };
  }

  function saveSlangStore() {
    if (!slangStoreWritable) {
      log('⚠️ 黑话库处于只读降级状态（启动时加载失败），本次改动不落盘');
      return;
    }
    try {
      const result = saveSlang(SLANG_FILE, slangEntries);
      if (result?.dropped > 0) {
        slangEntries = result.entries;
        log(`黑话库超过 ${SLANG_MAX_ENTRIES} 条上限，已按「已确认优先」丢弃 ${result.dropped} 条最不活跃的词条`);
      }
    } catch (error) { log('保存黑话库失败:', error?.message ?? error); }
  }

  function queueSlangTask(fn) {
    slangTaskChain = slangTaskChain.then(fn).catch((error) => log('黑话学习任务异常:', error?.message ?? error));
    return slangTaskChain;
  }

  // 黑话学习会话允许通过 slang.provider / slang.model / slang.reasoningEffort 指定独立的轻量模型，
  // 避免复用主聊天的重型模型；未配置覆盖项时保持与主会话一致（ensureChatModel）。
  async function ensureSlangModel(sessionId) {
    const customProvider = String(cfg.slang?.provider ?? '').trim();
    const customModel = String(cfg.slang?.model ?? '').trim();
    if (!customProvider && !customModel) {
      slangModelApplied.delete(sessionId);
      return ensureChatModel(sessionId);
    }
    const provider = customProvider || String(cfg.dsh?.provider || 'openai').trim();
    const model = customModel || String(cfg.dsh?.model || 'deepseek-chat').trim();
    const customEffort = String(cfg.slang?.reasoningEffort ?? '').trim();
    const effort = customEffort || effortForProviderV2(cfg, provider);
    const spec = `${provider}\n${model}\n${effort}`;
    if (slangModelApplied.get(sessionId) === spec) return 'applied';
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const result = unwrap(await api.sessions.selectModel({ sessionId, provider, model, reasoningEffort: effort }), 'slang.selectModel');
        slangModelApplied.set(sessionId, spec);
        log(`已设置黑话学习会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
        return 'applied';
      } catch (error) {
        const msg = String(error?.message ?? error ?? '');
        log(`设置黑话学习会话模型失败 ${sessionId}（第 ${attempt}/2 次）: ${msg}`);
        if (/not[- ]?found/i.test(msg)) {
          slangModelApplied.delete(sessionId);
          return 'not-found';
        }
        if (attempt < 2) await sleep(1000);
      }
    }
    return 'failed';
  }

  async function ensureSlangLearnerSession() {
    const preset = resolvePresetName(cfg.slang?.learnerPreset || cfg.agentPreset, { strict: true });
    if (!preset) throw new Error('黑话学习缺少已验证的安全 preset，拒绝创建或复用会话');
    const saved = readJsonSafe(SLANG_SESSION_FILE, null);
    // 旧记录没有 preset 元数据，无法证明其权限，必须重新创建。
    if (saved?.preset !== preset) invalidateSlangLearnerSession();
    if (slangLearnerSessionId) {
      const applied = await ensureSlangModel(slangLearnerSessionId);
      if (applied === 'not-found') {
        log(`黑话学习会话 ${slangLearnerSessionId} 在 DSH 侧已不存在，准备重建`);
        invalidateSlangLearnerSession();
      } else {
        learnerSessions.add(slangLearnerSessionId);
        api.events.follow(slangLearnerSessionId);
        return slangLearnerSessionId;
      }
    }
    if (saved?.sessionId && saved.preset === preset) {
      const candidateId = String(saved.sessionId);
      const applied = await ensureSlangModel(candidateId);
      if (applied === 'not-found') {
        log(`黑话学习会话 ${candidateId} 在 DSH 侧已不存在，准备重建`);
        slangLearnerSessionId = candidateId;
        invalidateSlangLearnerSession();
      } else {
        slangLearnerSessionId = candidateId;
        learnerSessions.add(slangLearnerSessionId);
        api.events.follow(slangLearnerSessionId);
        return slangLearnerSessionId;
      }
    }
    const dir = path.join(STATE_DIR, 'slang-agent');
    fs.mkdirSync(dir, { recursive: true });
    const wsValue = unwrap(await api.workspace.create({ path: dir }), 'slang workspace.create');
    const workspaceTitle = cfg.slang?.workspaceTitle || 'QQ 黑话学习';
    if (wsValue.created && workspaceTitle) {
      try { await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: workspaceTitle }); } catch (error) { log(`⚠️ 黑话工作区改名失败：${error?.message ?? error}`); }
    }
    const params = { workspaceId: wsValue.workspace.workspaceId };
    params.agentPreset = preset;
    const value = unwrap(await api.sessions.create(params), 'slang session.create');
    slangLearnerSessionId = value.sessionId;
    learnerSessions.add(slangLearnerSessionId);
    api.events.follow(slangLearnerSessionId);
    await ensureSlangModel(slangLearnerSessionId);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    atomicWriteJson(SLANG_SESSION_FILE, { sessionId: slangLearnerSessionId, preset });
    log(`黑话学习会话已创建：${slangLearnerSessionId}`);
    return slangLearnerSessionId;
  }

  function invalidateSlangLearnerSession() {
    // 如果在途任务仍在使用旧会话，先保留 learnerSessions 以便事件继续被消费；
    // 没有等待/收集中的旧会话才从集合移除。
    const oldId = slangLearnerSessionId;
    slangLearnerSessionId = null;
    if (oldId) slangModelApplied.delete(oldId);
    if (oldId && !learnerWaiters.has(oldId) && !learnerCollectors.has(oldId)) {
      learnerSessions.delete(oldId);
    }
    try { fs.unlinkSync(SLANG_SESSION_FILE); } catch {}
  }

  function waitLearnerTurn(sessionId, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const arr = learnerWaiters.get(sessionId) ?? [];
        const idx = arr.findIndex((w) => w.timer === timer);
        if (idx >= 0) arr.splice(idx, 1);
        if (arr.length === 0) learnerWaiters.delete(sessionId);
        reject(new Error(`等待学习会话 turn 超时(${timeoutMs}ms)`));
      }, timeoutMs);
      const waiter = { resolve, reject, timer };
      const arr = learnerWaiters.get(sessionId) ?? [];
      arr.push(waiter);
      learnerWaiters.set(sessionId, arr);
    });
  }

  async function runSlangExtraction(key) {
    if (runtimeEngine === 'direct') return;
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;

    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      log(`黑话学习会话创建失败 (${key}):`, error?.message ?? error);
      return;
    }

    const promptText = buildExtractionPrompt(messages);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑话提取被拒 (${key}): ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const items = parseExtractionJson(output);
      if (!items.length) {
        log(`黑话提取：${key} 未发现候选`);
        const win = slangWindows.get(key) ?? [];
        slangWindows.set(key, win.slice(messages.length));
        return;
      }
      let added = 0;
      let updated = 0;
      const researchCandidates = [];
      const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
      const seenContents = new Set();
      for (const item of items) {
        if (seenContents.has(item.content)) continue;
        seenContents.add(item.content);
        const idx = Number(item.source_id) - 1;
        const src = Number.isInteger(idx) && idx >= 0 && idx < messages.length ? messages[idx] : null;
        const evidence = src ? [{ key, sender: src.sender, text: src.text, time: src.time }] : [];
        const result = upsertSlangEntry(slangEntries, item.content, { evidence, countIncrement: 1 });
        if (result.created) added += 1; else updated += 1;
        if (result.entry && result.entry.status === SLANG_STATUS.CANDIDATE && thresholds.includes(result.entry.count) && result.entry.count > result.entry.lastInferenceCount) {
          researchCandidates.push(result.entry);
        }
      }
      const win = slangWindows.get(key) ?? [];
      slangWindows.set(key, win.slice(messages.length));
      saveSlangStore();
      log(`黑话提取：${key} 新增 ${added} 条，更新 ${updated} 条`);
      if (researchCandidates.length && cfg.slang?.autoResearch !== false) {
        queueSlangTask(() => runSlangResearch(researchCandidates));
      }
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log(`黑话提取失败 (${key}):`, error?.message ?? error);
    }
  }

  async function runSlangResearch(candidates) {
    if (!candidates || !candidates.length) return;
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    // 过滤掉已经在研究队列里的候选，避免同一批被重复排队研究。
    const targets = candidates.filter((e) => e && !slangResearchingIds.has(e.id));
    if (!targets.length) return;
    for (const e of targets) slangResearchingIds.add(e.id);
    let sessionId;
    try {
      sessionId = await ensureSlangLearnerSession();
    } catch (error) {
      for (const e of targets) slangResearchingIds.delete(e.id);
      log('黑话研究会话创建失败:', error?.message ?? error);
      return;
    }
    const promptText = buildResearchPrompt(targets);
    try {
      const accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content: [{ type: 'text', text: promptText }] });
      if (!accepted.result.ok) {
        log(`黑话研究被拒: ${accepted.result.error.code}: ${accepted.result.error.message}`);
        return;
      }
      const output = await waitLearnerTurn(sessionId);
      const results = parseResearchJson(output);
      for (const r of results) {
        const entry = slangEntries.find((e) => e.content === r.content);
        if (!entry) continue;
        // 只有明确确认（confirmed: true）的结果才写入解释字段；
        // 不确定/未确认的结果保留原状，允许后续再次研究。
        if (r.confirmed !== true) {
          log(`黑话研究：${r.content} 未确认，保留候选待后续研究`);
          continue;
        }
        if (r.meaning) entry.meaning = r.meaning;
        if (r.usage) entry.usage = r.usage;
        if (r.example) entry.example = r.example;
        if (r.risk) entry.risk = r.risk;
        if (Array.isArray(r.sources) && r.sources.length) entry.sources = r.sources.map((s) => String(s ?? '').trim()).filter(Boolean).slice(0, 10);
        entry.lastInferenceCount = entry.count;
        entry.updatedAt = new Date().toISOString();
      }
      saveSlangStore();
      log(`黑话研究：已更新 ${results.length} 条候选解释`);
    } catch (error) {
      if (/会话|session|not found|404/i.test(String(error?.message ?? error))) {
        invalidateSlangLearnerSession();
      }
      log('黑话研究失败:', error?.message ?? error);
    } finally {
      for (const e of targets) slangResearchingIds.delete(e.id);
    }
  }

  function maybeQueueSlangExtraction(key) {
    if (cfg.slang?.enabled === false) return;
    if (!dshReady) return;
    const cooldown = Number(cfg.slang?.extractCooldownMs ?? 300000);
    const last = slangExtractionCooldowns.get(key) ?? 0;
    if (Date.now() - last < cooldown) return;
    const messages = slangWindows.get(key) ?? [];
    const min = Math.max(1, Number(cfg.slang?.extractMinMessages ?? 10));
    if (messages.length < min) return;
    slangExtractionCooldowns.set(key, Date.now());
    queueSlangTask(() => runSlangExtraction(key));
  }

  // 黑话学习素材入口：群聊普通消息进入滚动窗口（命令/角色控制语不学；
  // 只学当前消息自己的文字，不学引用原文）。一代/二代共用。
  function feedSlangWindow(key, sender, plainContent) {
    if (cfg.slang?.enabled === false) return;
    if (!key || !plainContent || typeof plainContent !== 'string') return;
    const text = plainContent.trim();
    if (!text || text.startsWith('/')) return;
    if (/进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(text)) return;
    if (!slangWindows.has(key)) slangWindows.set(key, []);
    const win = slangWindows.get(key);
    win.push({ sender: String(sender || '未知'), text: truncateText(text, 200), time: Date.now() });
    if (win.length > 80) win.splice(0, win.length - 80);
    maybeQueueSlangExtraction(key);
  }

  // AI 提交黑话候选的限频：防止单个会话在短时间内刷大量候选。
  function allowSlangSubmit(key) {
    const now = Date.now();
    const arr = (slangSubmitTimes.get(key) ?? []).filter((t) => now - t < 60 * 60 * 1000);
    const recentMinute = arr.filter((t) => now - t < 60 * 1000).length;
    const MAX_PER_MINUTE = 2;
    const MAX_PER_HOUR = 10;
    if (recentMinute >= MAX_PER_MINUTE || arr.length >= MAX_PER_HOUR) return false;
    arr.push(now);
    slangSubmitTimes.set(key, arr);
    return true;
  }

  // 返回给 AI 的“公开黑话条目”（只含安全展示字段，不泄露内部字段）。
  //
  // 刻意**不含 evidence**：证据行的形状是 `{ key, sender, text, time }`，
  // 其中 text 是提交该词条的那个会话里的消息片段、key 是那个会话的名字。
  // 黑话库是全群共享的，带上 evidence 就等于让 A 群的 AI 读到 B 群的会话名和原话。
  // 控制台要证据走 `GET /api/slang`（原始条目，含 evidence，仅控制台可达）。
  function publicSlangEntry(e) {
    return {
      id: e?.id ?? '',
      content: e?.content ?? '',
      meaning: e?.meaning ?? '',
      usage: e?.usage ?? '',
      example: e?.example ?? '',
      risk: e?.risk ?? '',
      status: e?.status ?? SLANG_STATUS.CANDIDATE,
      source: e?.source ?? 'ai',
      count: Number(e?.count) || 0,
      updatedAt: e?.updatedAt ?? ''
    };
  }

  // 已确认黑话的公开列表（按出现次数排序，最多 injectMax 条）。
  function confirmedSlangListV2() {
    const max = Math.max(1, Math.min(30, Number(cfg.slang?.injectMax) || 8));
    return slangEntries
      .filter((e) => e.status === SLANG_STATUS.CONFIRMED && e.content && e.meaning)
      .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
      .slice(0, max)
      .map(publicSlangEntry);
  }

  function withSlangContext(promptText) {
    const timeLine = `【当前时间】${formatLocalClockAnchor(new Date(), { withSeconds: true })}`;
    const parts = [timeLine];
    if (cfg.slang?.enabled !== false) {
      const block = buildSlangContext(slangEntries, cfg.slang?.injectMax ?? 8);
      if (block) parts.push(block);
    }
    return parts.join('\n\n') + '\n\n' + promptText;
  }

  if (!cfg.allow.private.length && !cfg.allow.groups.length && cfg.allowAllWhenEmpty) {
    log('⚠️  白名单为空且 allowAllWhenEmpty=true：将转发所有私聊/群聊消息给 agent');
  } else if (!cfg.allow.private.length && !cfg.allow.groups.length) {
    // 否则这是一个「静默无响应」陷阱：消息全被丢弃，用户只看到 QQ 上毫无反应。
    log(`⚠️  白名单为空且 allowAllWhenEmpty=false：不会响应任何 QQ 消息。请在 config.json 填 allow.private / allow.groups，或在控制台 http://127.0.0.1:${cfg.consolePort} 填写白名单`);
  }
  // 未配置管理员 QQ 时，一串功能会「静默失灵」：审批永远无法被回答（agent 一直等到超时）、
  // 管理命令全部被拒、封闭 agent 模式实际不可达。这里在启动日志里说清楚，避免排查时误判。
  if (!cfg.ownerQQ) {
    log('⚠️  未配置 ownerQQ：审批/管理命令/封闭 agent 模式将全部不可用。请在 config.json 或控制台「访问与安全」页填写管理员 QQ');
  }
  if (cfg.socialV2?.voice?.allowAbsolutePath === true) {
    // 该开关曾经允许 AI 发送语音库之外的任意本机音频文件（prompt injection 可用来外发文件）。
    // 现在无论开关如何，AI 通道都只接受语音库内的文件；这里提示它已经不再放宽边界。
    log('ℹ️  socialV2.voice.allowAbsolutePath=true 已不再放宽 AI 通道：AI 发的语音始终只允许来自语音库（库外文件请用语音工具/CLI 发送）');
  }

  // DSH 侧
  //
  // ── 端口自动发现（根治「DSH 端口漂移」）─────────────────────────────────
  // 背景（实测事故）：DSH 桌面版的 Web 端口是**随机分配**的，没有 --port 参数、
  // 也没有配置项能固定。2026-10-17 15:08 DSH 重启后端口从 19387 变成 59174，
  // 而 config.dsh.baseUrl 写死了旧端口 → 桥接从此永久连不上，机器人静默失联，
  // **且不报错**，只是无限重试「连接 DSH 事件流…」。人工发现时已过去很久。
  //
  // 对策：启动时探测真实端口，覆盖写死的 baseUrl。
  //   · 先看缓存（上次成功的端口，最快 80ms 内命中）
  //   · 再看配置里的端口
  //   · 最后扫端口段确认「是不是 DSH」（用 /api 的 401 特征）
  //
  // 开关：config.dsh.autoDiscoverPort !== false（默认开，关掉则启动期和运行期都不发现）。
  //
  // ⚠️ `skipStartupPortDiscovery`（原名 `autoDiscoverPortAtStart`）只影响**启动期**这一处：
  // 设成 true 就跳过"启动时先探一遍"，让桥接直奔配置里的 baseUrl，从而隔离验证
  // 「运行期漂移自愈」（checkDsh 里的那条路径）真的能独立工作。
  // 旧名 autoDiscoverPortAtStart 名实相反（听起来像"总开关"），2026-10-18 code-review 改名。
  // 它**仅用于测试**，不进 config.example.json。
  //
  // 注意：若用户显式配了**非本机**地址（远程 DSH），绝不自动改写。
  const botId = String(
    cfg.botId
    || (/bots[/\\](?:bot2|gemini)/i.test(CONFIG_FILE) || String(cfg.agentPreset ?? '').includes('gemini') ? 'bot2' : '')
    || 'bot1'
  ).trim() || 'bot1';
  const isBot2 = botId === 'bot2' || botId === 'gemini';
  const runtimeEngine = resolveRuntimeEngine(cfg);
  const memoryV2Dir = resolveMemoryV2Dir({ rootDir: ROOT, configFile: CONFIG_FILE, cfg, botId });

  function dshPortHints() {
    const raw = cfg.dsh?.portHints;
    const list = Array.isArray(raw) ? raw.map(Number).filter((p) => Number.isFinite(p) && p > 0) : [];
    return list.length ? list : DSH_PORT_HINTS;
  }
  if (runtimeEngine === 'dsh' && cfg.dsh.autoDiscoverPort !== false && cfg.dsh.skipStartupPortDiscovery !== true) {
    try {
      const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?/i.test(String(cfg.dsh.baseUrl ?? ''));
      if (isLoopback) {
        const configuredPort = portOfBaseUrl(cfg.dsh.baseUrl);
        const discovered = await discoverDshPort({
          stateDir: STATE_DIR,
          extra: [configuredPort, ...dshPortHints()].filter((p) => Number.isFinite(p) && p > 0),
        });
        if (discovered.baseUrl && discovered.baseUrl !== cfg.dsh.baseUrl) {
          log(`ℹ️  DSH 端口自动发现：${cfg.dsh.baseUrl} → ${discovered.baseUrl}（来源：${discovered.source}）`);
          cfg.dsh.baseUrl = discovered.baseUrl;
        } else if (discovered.baseUrl) {
          log(`ℹ️  DSH 端口确认：${discovered.baseUrl}（来源：${discovered.source}）`);
        } else {
          log(`⚠️  DSH 端口自动发现失败：仍按配置 ${cfg.dsh.baseUrl} 尝试（DSH 可能未启动）`);
        }
      } else {
        log(`ℹ️  DSH baseUrl 是远程地址（${cfg.dsh.baseUrl}），跳过端口自动发现`);
      }
    } catch (error) {
      log(`⚠️  DSH 端口自动发现异常（已忽略，继续按配置连）：${error?.message ?? error}`);
    }
  }

  let api;
  if (runtimeEngine === 'direct') {
    const workspaceRoot = path.resolve(ROOT, '..');
    const bmDataRoot = path.dirname(memoryV2Dir);
    const diaryDirForRecall = String(cfg.memoryV2?.diary?.dirName || (isBot2 ? 'bot2-diary' : 'bot1-diary')).trim();
    const legacyDiaryDir = isBot2 ? 'gemini-diary' : 'qq-diary';
    const recallDirs = [path.join(bmDataRoot, 'notes'), path.join(bmDataRoot, diaryDirForRecall)];
    if (legacyDiaryDir !== diaryDirForRecall) recallDirs.push(path.join(bmDataRoot, legacyDiaryDir));
    const memosyncBridge = createMemosyncBridge({
      memoryDir: memoryV2Dir,
      recallDirs,
      hitsFile: path.join(bmDataRoot, isBot2 ? 'memory-hits-bot2.json' : 'memory-hits-bot1.json'),
      backupRoot: path.join(STATE_DIR, 'backups', 'memory-secret-sweep'),
      getKnownTokens: () => [...KNOWN_AGENT_TOKENS],
      log: (...args) => log(...args),
    });
    const toolRegistry = await createToolRegistry({
      cfg,
      botId,
      configFile: CONFIG_FILE,
      stateDir: STATE_DIR,
      workspaceRoot,
      bmDataDir: bmDataRoot,
      log: (...args) => log(...args),
    });
    api = createDirectRuntimeAdapter({
      cfg,
      botId,
      rootDir: ROOT,
      stateDir: STATE_DIR,
      toolRegistry,
      memosyncBridge,
      onEmergencyRollover: (sid, info) => handleEmergencyRollover(sid, info),
      log: (...args) => log(...args),
    });
    activeRuntimeClose = () => api.close?.();
    log(`🚀 运行期引擎：direct（已脱离 DSH，直连 ${api.baseUrl}，注册 ${toolRegistry.toolNames.length} 个冻结工具）`);
  } else {
    api = createDshRuntimeAdapter({
      baseUrl: cfg.dsh.baseUrl,
      auth: {
        token: cfg.dsh.authToken,
        // true=用户在 config.json 里显式填的；false=从日志猜的。猜来的不优先于离线铸造。
        tokenExplicit: cfg.dsh.authTokenExplicit === true,
        header: cfg.dsh.authHeader,
        prefix: cfg.dsh.authPrefix,
        // 默认只允许把 launch token 交给回环地址；远程 DSH 需要显式 opt-in（见 dsh-client.ensureAuth）。
        allowRemote: cfg.dsh.allowRemote === true
      }
    });
    activeRuntimeClose = () => api.close?.();
  }
  // DSH 的模型目录 RPC：0.1.5 是 `session/modelCatalog`。**不能走基类门面**
  // `api.sessions.modelCatalog` —— 桥接钉住的 `@deepseek-ai/dsh-host-apiproxy@0.1.1-rc.2`
  // 的 sessions 门面里根本没有这个方法（只有 `models` → 已下线的 `session/models`），
  // 调用会抛 “api.sessions.modelCatalog is not a function”，让思考强度档位静默退回内置清单。
  // 这里直接用桥接自己覆写的 callUnary（它本来就是为「不依赖旧版客户端域方法」而存在的），
  // 并保留一次 `session/models` 回落以兼容更老的 DSH。
  const modelCatalogErrorLogged = new Set();
  async function fetchModelCatalog(signal) {
    try {
      return await api.callUnary('session.modelCatalog', {}, signal);
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!/not.?found|unknown|unsupported|404|invalid server-response/i.test(message)) throw error;
      return api.callUnary('session.models', {}, signal);
    }
  }
  const collectors = new Map(); // sessionId -> turn collector
  const sendToolSucceededSessions = new Set(); // sessionId：当前 turn 内 MCP 发送类工具至少成功一次
  const v2TurnStartAt = new Map(); // sessionId -> timestamp：reserved2 turn 开始时间，用于判断是否“无行动”
  const v2TurnProgressAt = new Map(); // sessionId -> timestamp：最近一次 step/tool/message 活跃进度时间
  // sessionId -> 当前 turn 号：发言配额（speakTicket）用它判断「是不是同一个 turn 内的合法连发」。
  // 在 turn/start 写入、会话退役（retireSession：reset/权限变化）时删除；turn/end 不删
  // （过期值无害，见 pumpMux 注释）。没有它就无法区分「同轮补一句」和「跨轮重发」。
  const v2CurrentTurnBySession = new Map();
  const toolCallNames = new Map(); // sessionId -> Map<callId, toolName>：用于结果日志关联工具名
  const toolCallStartedAt = new Map(); // `${sessionId}:${callId}` -> 开始时间戳：O1 工具耗时基线
  const toolCallTargetKeys = new Map(); // `${sessionId}:${callId}` -> 实际目标 key：P2-4b 共享会话归因
  const pendingSendToolCalls = new Map(); // sessionId -> Set<callId>：等待 tool/result 的发送类调用
  // reserved2 防“忘记设置唤醒条件”：key -> 当前是否等待 AI 处理唤醒回合 / 本回合已更新唤醒配置 / 连续未设置次数
  const pendingWakeKeys = new Set();

// [v10] 补发豁免登记表（2026-10-15）。
//
// 用途：stall-guard 补发被暂存的唤醒时，让唤醒限额检查放行这一次 —— 因为那是
// 「已发生过唤醒的重试」，不该再吃一遍新唤醒的配额（详见 sendWakePromptV2 的 isAlarm 注释）。
//
// 为什么必须放在模块作用域：写入方是 enforceSleepDeadlineV2（补发处），
// 读取方是 sendWakePromptV2（限额检查），**两个不同函数**。放在任一个里面都访问不到。
//
// 为什么用「带过期时间的 Map」而不是 Set：
//   Set 需要精确配对 add/delete，而补发路径有多个提前 return（会话不再允许、被合并窗口
//   吸收、投递被拒、抛异常）—— 漏掉任何一个出口，该 key 就会**永久**豁免限额，
//   等于把这个会话的成本护栏拆掉，且不会报错、极难发现。
//   Map<key, expiresAt> 则自带上下界：登记后 WINDOW_MS 内有效，窗口内重复登记只会
//   刷新时间戳，不需要任何清理代码。即使某条补发最终没走到限额检查，最多也只是
//   「这个 key 在 60 秒内可以多醒几次」——有界、可预期、不会累积。
//
// 为什么窗口取 60 秒：与 maxWakePerMinute 同量级。补发是「尽快排空积压」，60 秒足够
// 让一轮清扫把队列推完；超过这个时间还没排空，说明问题不在配额而在别处（通道/DSH），
// 那时继续豁免也没有意义 —— 反而该让配额重新生效以抑制成本。
const STALL_RETRY_EXEMPT_MS = 60000;
const stallRetryExemptUntil = new Map();

function markStallRetryExempt(key, exemptMs = STALL_RETRY_EXEMPT_MS) {
  stallRetryExemptUntil.set(String(key), Date.now() + exemptMs);
  // 顺手清理过期项，避免 Map 在长跑进程里缓慢增长。O(n) 但 n = 活跃会话数（个位数）。
  const now = Date.now();
  for (const [k, until] of stallRetryExemptUntil) {
    if (until <= now) stallRetryExemptUntil.delete(k);
  }
}

function isStallRetryExempt(key) {
  const until = stallRetryExemptUntil.get(String(key));
  if (!until) return false;
  if (until <= Date.now()) {
    stallRetryExemptUntil.delete(String(key));
    return false;
  }
  return true;
}
  // key -> { at: 开始等待的时间戳, id: 租约代际号 }（带租约）：正在执行 qq_wait_for_messages
  // 长轮询的会话，防止同一会话并发挂起。
  // 存时间戳而不是单纯放进 Set，是因为 handler 中间任何异常都会跳过 finishWait ——
  // 那样这个 key 会被永远 429 掉（DSH 的 fetch 不会主动断开连接，req 'close' 也不会触发）。
  // 代际号（2026-11-11）：租约过期被新等待接管后，旧请求的 close/完成不得误删新租约，
  // 否则会放进第三个并发长轮询。finishWait 只删「还是自己」的租约。
  const activeWaits = new Map();
  let waitLeaseSeq = 0;
  /**
   * 单次等待的租约上限：正常等待最长 = timeout 预算 + 静默窗口 + 5s 余量，
   * 这里给足余量；超过就认为上一次是异常退出留下的残留，允许新的等待接管。
   */
  const ACTIVE_WAIT_LEASE_MS = 15 * 60 * 1000;
  const pendingWakeLeaseTimers = new Map(); // key -> timeout：防止 accepted 但无 turn/end 的唤醒把 key 永久标记为 busy
  const wakeConfigUpdatedKeys = new Set();
  const markReadCalledKeys = new Set();
  const wakeConfigMissCount = new Map();
  // 本轮是否调用过 phone_* 工具（sessionId 维度）。
  //
  // 为什么需要（2026-10-20 用户反馈「莫名沉睡」）：round 结束时只有两个条件算
  // 「这轮有行动」——set_wake_config 或 mark_read。而 bot 刷手机时，它的行动
  // 全在 phone_* 上：翻页、截图、点开视频……这些在旧逻辑里完全不可见，于是
  // 被判「连续 N 次唤醒无行动」→ 重置成默认唤醒配置 → 表现为「莫名沉睡」，
  // 而且它玩得越投入越容易被判无行动。
  //
  // 现在把「玩手机」也当作一种有效行动：只要本轮调过 phone_*，
  // 就不累加「无行动」计数，也不会被重置配置。
  const phoneActiveSessions = new Set(); // sessionId：本轮至少有一次 phone_* 调用
  const lastPhoneToolAt = new Map();     // sessionId -> 最近一次 phone_* 调用时间戳

  // ── 手机任务续摊 ────────────────────────────────────────────────────────
  //
  // 为什么需要（2026-10-22 午间实测）：QQ 桥接是**回合制**的——
  // 「一次唤醒 → 一串工具调用 → 必须收尾 → 回合结束」。而「刷手机」是持续活动：
  // 回合一结束 bot 就"下班"了，没有任何机制能让它自己开下一轮，只能干等用户说话。
  // 中午日志证据：12:44:15~12:53:41 整整 9 分钟零 phone_* 调用；bot 自己也诊断出
  // 「回合一结束，我就算说完了，剩下的时间还是空着等」。
  //
  // 解法：turn/end 时若判定「它刚刚真的在操作手机」，就自动排一次续摊唤醒，
  // 使其能「刷 → 汇报 → 继续刷」，不必等用户发话。
  //
  // 隔离保证（确保纯聊天完全不受影响，参数见 config.socialV2.phoneTask）：
  //   · activeWindowMs：只有最近 90 秒内有手机操作才算「在刷」
  //   · minOpsPerTurn：本轮至少 2 次操作型调用（单次查询不算）
  //   · 只认操作型工具：排除 connect/current/screen_size/ime/clipboard/wait
  //   · 自限：下一轮没继续调 phone_* 就自动清除任务，不再续
  //   · 硬上限：maxResumeCount（70 次）/ maxSessionMs（45 分钟）
  //   · 总开关：resumeEnabled
  const phoneTaskSessions = new Map(); // key -> { startedAt, resumeCount, lastOpsAt, turnOps }

  // 纯查询/连接类工具不算「在操作手机」：它们可能出现在与刷手机无关的场景
  // （例如聊天时问一句“手机屏幕亮着吗”），算进来会误触发续摊。
  // 其余（tap/swipe/do/key/launch/ui_brief/find/screenshot/bili_* …）都算操作。
  function isPhoneOpTool(toolName) {
    const t = String(toolName ?? '');
    if (!t.includes('phone__')) return false;
    return !/(?:^|__)phone_(?:connect|current|screen_size|ime|clipboard|wait)$/.test(t);
  }






  const reverse = new Map(); // sessionId -> 最近/回退 conv key
  const sessionTurnRouter = createSessionTurnRouter();
  for (const [key, sessionId] of Object.entries(state.sessions)) reverse.set(sessionId, key);
  // 新版 DSH 事件流需要显式 follow；启动时为已持久化的 QQ 会话补上（共享会话去重 follow）。
  for (const sessionId of new Set(Object.values(state.sessions))) api.events.follow(sessionId);
  const sessionPromises = new Map(); // slot -> create promise（防并发重复创建）
  const promptQueues = new Map(); // slot -> { queue: [], running: false }：串行投递 DSH prompt，保证 turn 顺序
  const resolveSessionKey = (sessionId) => sessionTurnRouter.resolveKey(sessionId, reverse);

  // ── Token 用量账本（控制台「令牌与花费」） ───────────────────────────────
  // 权威总量取 DSH 的 tokenUsage 投影（整条会话日志累计，含桥接启动前的历史），
  // 逐轮明细由 assistant/message 的 usage 折叠而来；花费在读取时按价目表折算。
  const presetCharsCache = new Map();
  function currentPersonaChars() {
    const presetName = modePreset('', currentMode, cfg);
    if (!presetName) return 0;
    if (presetCharsCache.has(presetName)) return presetCharsCache.get(presetName);
    let len = 0;
    try {
      const res = readPresetPromptText(presetName);
      len = typeof res === 'string'
        ? res.length
        : (typeof res?.prefix === 'string' ? res.prefix.length : 0);
    } catch {
      len = 0;
    }
    presetCharsCache.set(presetName, len);
    return len;
  }

  const priceTable = resolvePriceTable(cfg.pricing);
  const memoryRawLogger = createMemoryRawLogger({
    memoryDir: memoryV2Dir,
    redact: (s) => redactKnownTokensOnly(s),
    containsKnownToken: (s) => containsKnownAgentToken(s),
    log: (...args) => log(...args)
  });
  const tokenLedger = createTokenLedger({
    file: TOKEN_USAGE_FILE,
    log: (...args) => log(...args),
    priceTable,
    botId,
    // 会话 → QQ 会话归属：学习会话单独记账，其余未知会话归入「未归属」。
    resolveKey: (sessionId) => resolveSessionKey(sessionId)
      ?? (learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId)
        ? 'internal:黑话学习'
        : undefined)
  });
  const activeMemory = createActiveMemory({
    memoryDir: memoryV2Dir,
    botId,
    botName: String(cfg.socialV2?.peer?.selfName || (isBot2 ? 'Bot-Beta' : 'Bot-Alpha')).trim(),
    selfPronoun: String(cfg.memoryV2?.active?.selfPronoun || '我').trim(),
    ownerCallName: String(cfg.memoryV2?.active?.ownerCallName || '').trim(),
    ownerQQ: String(cfg.ownerQQ ?? ''),
    getSelfQQ: () => {
      try {
        return String(selfQQId || bot?.selfId || cfg.snowluma?.selfQQ || '').trim();
      } catch {
        return String(cfg.snowluma?.selfQQ || '').trim();
      }
    },
    peerQQ: String(cfg.socialV2?.peer?.peerQQ ?? '').trim(),
    peerName: String(cfg.socialV2?.peer?.peerName ?? (isBot2 ? 'Bot-Alpha' : 'Bot-Beta')).trim(),
    config: cfg.memoryV2?.active ?? {},
    isAnyTurnActive: () => {
      for (const [k, sid] of Object.entries(state.sessions || {})) {
        if (sid && collectors.has(sid)) return true;
        if (pendingWakeKeys.has(k)) return true;
        const pq = promptQueues.get(sharedSlotFor(k));
        if (pq && (pq.running || (Array.isArray(pq.queue) && pq.queue.length > 0))) return true;
      }
      return false;
    },
    getLastActivityAt: () => {
      let latest = 0;
      for (const st of socialV2.conversations.values()) {
        const lastSend = Array.isArray(st?.sendTimes) && st.sendTimes.length ? (Number(st.sendTimes[st.sendTimes.length - 1]) || 0) : 0;
        const t = Math.max(
          Number(st?.lastIncomingAt) || 0,
          Number(st?.lastAiReplyAt) || 0,
          Number(st?.lastActionAt) || 0,
          lastSend
        );
        if (t > latest) latest = t;
      }
      return latest;
    },
    redact: (s) => redactKnownTokensOnly(s),
    containsKnownToken: (s) => containsKnownAgentToken(s),
    onUsage: (u) => tokenLedger.ingestExternalUsage(u),
    log: (...args) => log(...args)
  });
  const sessionRollover = createSessionRollover({
    config: runtimeEngine === 'direct'
      ? { enabled: true, ...(cfg.memoryV2?.rollover ?? {}) }
      : (cfg.memoryV2?.rollover ?? {}),
    getActiveSessions: () => {
      const grouped = Object.create(null);
      for (const [k, sid] of Object.entries(state.sessions || {})) {
        if (!sid) continue;
        if (!grouped[sid]) grouped[sid] = [];
        grouped[sid].push(k);
      }
      return grouped;
    },
    getSessionMetrics: (sid) => tokenLedger.sessionMetrics(sid),
    getSessionIdleState: (sid, keys, nowMs) => {
      const m = tokenLedger.sessionMetrics(sid);
      let lastActivityAt = Number(m?.lastAt) || 0;
      let busy = collectors.has(sid);
      let hasPendingWakes = false;
      let hasActiveWaits = false;
      const peerQQ = String(cfg.socialV2?.peer?.peerQQ ?? '').trim();
      for (const k of keys) {
        if (pendingWakeKeys.has(k)) busy = true;
        const pq = promptQueues.get(sharedSlotFor(k));
        if (pq && (pq.running || (Array.isArray(pq.queue) && pq.queue.length > 0))) busy = true;
        if (activeWaits.has(k)) hasActiveWaits = true;
        if (pending.has(k) || (queued.get(k)?.length ?? 0) > 0) hasPendingWakes = true;
        if (peerCoordinator?.isWaitingForFirst?.(k)) hasPendingWakes = true;
        const st = socialV2.conversations.get(canonicalV2Key(k));
        if (st) {
          const hasActionableUnread = Array.isArray(st.unread) && st.unread.some((m) => {
            if (!m) return false;
            const isPeerMsg = Boolean(peerQQ && k.startsWith('group:') && String(m.userId ?? '') === peerQQ);
            if (!isPeerMsg) return true;
            const msgAt = Number(m.time) || 0;
            return msgAt > 0 && (nowMs - msgAt) < 10 * 60 * 1000;
          });
          if ((Array.isArray(st.pendingWakeReasons) && st.pendingWakeReasons.length > 0)
              || Boolean(st.pendingWakeTimer)
              || Boolean(st.replyCheckTimer)
              || hasActionableUnread) {
            hasPendingWakes = true;
          }
          const lastSend = Array.isArray(st.sendTimes) && st.sendTimes.length ? (Number(st.sendTimes[st.sendTimes.length - 1]) || 0) : 0;
          const lastWake = Array.isArray(st.wakeTimes) && st.wakeTimes.length ? (Number(st.wakeTimes[st.wakeTimes.length - 1]) || 0) : 0;
          const tMax = Math.max(
            Number(st.lastIncomingAt) || 0,
            Number(st.lastAiReplyAt) || 0,
            Number(st.lastActionAt) || 0,
            lastSend,
            lastWake
          );
          if (tMax > lastActivityAt) lastActivityAt = tMax;
        }
      }
      const idleMs = lastActivityAt > 0 ? Math.max(0, nowMs - lastActivityAt) : 0;
      return { idleMs, busy, hasPendingWakes, hasActiveWaits, lastActivityAt };
    },
    activeMemory,
    resetSessionMapping: (k) => softRolloverSessionMapping(k),
    stopSessionWork: (sid) => api.stopSessionWork(sid),
    archiveSession: (sid) => api.workspace.archiveSession({ sessionId: sid }),
    log: (...args) => log(...args)
  });
  const diaryDirName = String(cfg.memoryV2?.diary?.dirName || (isBot2 ? 'bot2-diary' : 'bot1-diary')).trim();
  const diaryDir = path.join(path.dirname(memoryV2Dir), diaryDirName);
  const offlineDiary = createOfflineDiary({
    memoryDir: memoryV2Dir,
    diaryDir,
    botId,
    botName: String(cfg.socialV2?.peer?.selfName || (isBot2 ? 'Bot-Beta' : 'Bot-Alpha')).trim(),
    selfPronoun: String(cfg.memoryV2?.active?.selfPronoun || '我').trim(),
    ownerCallName: String(cfg.memoryV2?.active?.ownerCallName || '').trim(),
    ownerQQ: String(cfg.ownerQQ ?? ''),
    getSelfQQ: () => {
      try {
        return String(selfQQId || bot?.selfId || cfg.snowluma?.selfQQ || '').trim();
      } catch {
        return String(cfg.snowluma?.selfQQ || '').trim();
      }
    },
    peerQQ: String(cfg.socialV2?.peer?.peerQQ ?? '').trim(),
    peerName: String(cfg.socialV2?.peer?.peerName ?? (isBot2 ? 'Bot-Alpha' : 'Bot-Beta')).trim(),
    config: cfg.memoryV2?.diary ?? {},
    isAnyTurnActive: () => {
      for (const [k, sid] of Object.entries(state.sessions || {})) {
        if (sid && collectors.has(sid)) return true;
        if (pendingWakeKeys.has(k)) return true;
        const pq = promptQueues.get(sharedSlotFor(k));
        if (pq && (pq.running || (Array.isArray(pq.queue) && pq.queue.length > 0))) return true;
      }
      return false;
    },
    redact: (s) => redactKnownTokensOnly(s),
    containsKnownToken: (s) => containsKnownAgentToken(s),
    onUsage: (u) => tokenLedger.ingestExternalUsage(u),
    log: (...args) => log(...args)
  });
  const cronScheduler = createCronScheduler({
    file: CRON_JOBS_FILE,
    config: cfg.cron ?? {},
    isPaused: () => socialV2.paused,
    isSilentMode: (k) => shouldBlockSilentReply(k),
    getCurrentMode: () => currentMode,
    isTargetAllowed: (k) => isSessionAllowedInCurrentMode(k),
    getTargetActivity: (k) => {
      const st = socialV2.conversations.get(canonicalV2Key(k));
      return st ? Math.max(Number(st.lastIncomingAt) || 0, Number(st.lastAiReplyAt) || 0, Number(st.lastActionAt) || 0) : 0;
    },
    isTargetBusy: (k) => {
      const ck = canonicalV2Key(k);
      const st = socialV2.conversations.get(ck);
      return st ? isConversationBusyV2(ck, st) : false;
    },
    isPeerBlocked: (k) => {
      if (!String(k || '').startsWith('group:')) return false;
      if (peerCoordinator?.isWaitingForFirst?.(k)) return true;
      return false;
    },
    triggerWake: (k, job) => sendWakePromptV2(canonicalV2Key(k), `cron:${job.id}`, { cronJob: job }),
    log: (...args) => log(...args)
  });

  /** sessionId -> 最近一次已知的实际模型。切换模型会让单价差好几倍，所以按会话记。 */
  const sessionModels = new Map();
  const nominalModel = () => cfg.dsh?.model || 'deepseek-flash';

  function rememberModel(sessionId, selection) {
    const model = selection?.model;
    if (typeof model === 'string' && model) {
      sessionModels.set(sessionId, { model, provider: selection?.provider });
    }
  }

  /** 摄入一条会话事件到 token 账本；任何异常都不能影响 QQ 主链路。 */
  function recordSessionUsage(sessionId, event) {
    try {
      if (event?.type === 'model/selection') rememberModel(sessionId, event.data);
      const known = sessionModels.get(sessionId);
      const isSlang = learnerSessions.has(sessionId) || (slangLearnerSessionId && sessionId === slangLearnerSessionId);
      const turnMeta = isSlang ? { trigger: 'slang' } : sessionTurnRouter.resolveMeta(sessionId);
      tokenLedger.ingestEvent({
        sessionId,
        event,
        model: event?.data?.usage?.model ?? known?.model ?? nominalModel(),
        provider: event?.data?.provider ?? known?.provider ?? cfg.dsh?.provider,
        bot: botId,
        trigger: turnMeta?.trigger,
        injected: turnMeta?.injected
      });
    } catch (error) {
      log('token 账本：摄入事件失败', error?.message ?? error);
    }
  }

  /**
   * 处理会话开场快照：
   * 1. `projections.tokenUsage` 是**整条会话日志**的权威累计桶（含桥接启动前的历史）；
   * 2. `records` 是最近若干条历史事件，用来回填「逐轮花费」。
   * 重连时该帧会重新下发，账本内部按 (turn, step, retry) + seq 做幂等折叠，不会翻倍。
   */
  function recordSessionSnapshot(sessionId, snapshot) {
    try {
      if (!snapshot) return;
      const selection = snapshot.projections?.values?.modelSelection;
      rememberModel(sessionId, selection?.lastUsed ?? selection?.pending ?? null);
      const known = sessionModels.get(sessionId);
      tokenLedger.ingestBaseline({
        sessionId,
        projection: snapshot.projections,
        at: Date.now(),
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider
      });
      tokenLedger.ingestSnapshotRecords({
        sessionId,
        records: snapshot.records,
        model: known?.model ?? nominalModel(),
        provider: known?.provider ?? cfg.dsh?.provider,
        bot: botId
      });
      rebuildInFlightCollector(sessionId, snapshot.records);
    } catch (error) {
      log('token 账本：处理会话快照失败', error?.message ?? error);
    }
  }



  // [本地防卡死补丁 v4] 记录 pendingWakeKeys 的上锁时刻。
  // 原来只有一条 30 分钟租约兜底，意味着"投递出去了但回合结束事件丢了"会让该会话
  // 最长哑 30 分钟。有了上锁时刻，清扫器就能拿 DSH 的 session/list.running 做权威判断：
  // DSH 说这个会话没在跑、而我们还锁着超过宽限期 → 立即解锁。
  const pendingWakeArmedAt = new Map();


  
  

  // DSH 可用性探活 + 重启容错队列：
  // DSH 重启期间收到的 QQ 消息先入队（不丢），DSH 恢复后按序补投。
  let dshReady = false;
  let dshCheckStarted = false;
  // DSH 端口漂移自愈：连续失败次数 + 上次尝试重新发现的时刻。
  // 为什么需要（2026-10-17 21:27 实测事故）：DSH 桌面版 Web 端口是随机分配的，
  // DSH 在桥接**运行期间**重启会换端口，而桥接只认启动时那个地址 →
  // 从此无限重试「连接 DSH 事件流…」，机器人静默失联。
  // 之前只在启动时发现一次端口，运行期完全没管，这里补上。
  let dshFailStreak = 0;
  let dshLastRediscoverAt = 0;
  // 端口重发现节流阶梯（毫秒）。按「已经重发现失败过几次」取值，而不是固定 60 秒。
  //
  // 为什么改（2026-10-20 实测）：DSH 桌面版重启时，旧端口先死、新端口要等进程
  // 完全起来才监听，中间有 30~60 秒真空期。原实现是「失败 ≥3 次 且 距上次重发现
  // >60s」，于是 DSH 重启后最早也要等满 60 秒才第一次真正去扫新端口，期间机器人
  // 完全失联。实测日志：12:04:57 断开 → 12:06:18 才自愈，空了 81 秒。
  //
  // 新策略：头几次快速重试（0/5s/15s），把「DSH 只是慢启动」这种情况压到 20 秒内
  // 恢复；若一直失败说明 DSH 真的没起来，再退到 30s/60s 封顶，避免每 5 秒全端口扫描
  // （一次全扫约 6~8 秒，会明显吃 CPU）。
  const DSH_REDISCOVER_BACKOFF = [0, 5_000, 15_000, 30_000, 60_000];
  let dshRediscoverMisses = 0;
  let snowlumaWatchStarted = false; // SnowLuma 上游健康探测只启动一次（见 startSnowlumaWatch）
  // direct 引擎启动时直接从 state/mode.json 同步初始模式，避免启动瞬间被 chat 默认值误拦。
  const initialLocalMode = runtimeEngine === 'direct'
    ? (normalizeModeInput(readJsonSafe(path.join(STATE_DIR, 'mode.json'), null)?.mode) || 'reserved2')
    : 'chat';
  let currentMode = initialLocalMode; // chat | closed-agent | reserved | reserved2（由 DSH settings / state/mode.json 驱动）
  let lastMode = currentMode;
  // closed-agent 模式使用的 DSH agent preset：留空表示「用 DSH 自己声明的默认 preset」。
  // 旧版本这里硬编码 'router-standard'，但 DSH 0.1.5 已移除该 preset，硬编码会导致
  // 创建出的会话挂不上 preset，进而被 DSH 套上 standard（含本地工具）。
  let closedAgentPreset = '';
  // DSH 侧真实的 preset 清单与默认 preset：旧版本这里是硬编码的 'router-standard'，
  // 但 DSH 0.1.5 已不存在该 preset，硬编码会让 closed-agent 模式永远挂不上 preset。
  let dshPresetIds = [];        // 当前 DSH 可用的 preset id 列表（agentPresets/list）
  let dshDefaultPreset = '';    // DSH settings `agent-presets.default`，取不到时用列表里的 isDefault
  const queued = new Map(); // key -> { promptText }[]
  const queuedHintAt = new Map(); // key -> timestamp（冷却提示）
  const QUEUE_MAX = 50;
  const QUEUE_HINT_COOLDOWN_MS = 30_000;
  const queueRetries = new Map(); // key -> 连续补投失败次数（用于退避/暂停恢复）

  // reset 竞态导致 ensureSession 抛「会话创建期间已重置」时，把消息放回队列稍后重试。
  // 已在队列中的相同文本不重复入队。
  const enqueueForRetry = (key, promptText, opts = {}) => {
    const items = queued.get(key) ?? [];
    if (!items.some((it) => it.promptText === promptText)) {
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason, cronJob: opts.cronJob, proactiveContext: opts.proactiveContext });
      queued.set(key, items);
    }
    queueRetries.delete(key); // 新消息入队视为新的机会，重置退避计数
    setTimeout(() => { flushQueue(); }, 3000);
  };

  // 从 DSH settings 读取桥接模式；命名空间未注册时回退本地 state/mode.json
  async function refreshMode() {
    try {
      const s = unwrap(await api.settings.describe({}), 'settings.describe');
      // DSH 的默认 preset（`agent-presets` 命名空间的 default）——closed-agent 的兜底值来源
      const presetNs = s.namespaces.find((n) => n.ns === 'agent-presets');
      if (presetNs?.value && typeof presetNs.value.default === 'string' && presetNs.value.default) {
        dshDefaultPreset = presetNs.value.default;
      }
      const ns = s.namespaces.find((n) => n.ns === 'qq-mode');
      // 规范化后再比较：`simulation` 也走这里（见 MODE_INPUT_ALIASES）。
      const fromDsh = ns?.value ? normalizeModeInput(ns.value.mode) : null;
      if (fromDsh) {
        currentMode = fromDsh;
        // DSH 设置页也可配置管理员 QQ；未设置该字段时不覆盖 config.json。
        if (ns.value.ownerQQ !== undefined) {
          try {
            cfg.ownerQQ = normalizeOwnerQQ(ns.value.ownerQQ);
          } catch (error) {
            log(`DSH settings ownerQQ 无效，已忽略: ${error?.message ?? error}`);
          }
        }
        // DSH 的 qq-mode schema 只有 mode / ownerQQ 两个字段，没有 closedAgentPreset；
        // 该值仍以本地 state/mode.json 为准（用 typeof 判断，允许用空串显式清空），
        // 否则这里提前 return 会让控制台的 preset 下拉变成永远不生效的死设置。
        const localPreset = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
        if (typeof localPreset?.closedAgentPreset === 'string') {
          closedAgentPreset = localPreset.closedAgentPreset;
        }
        return;
      }
    } catch (error) {
      // 已经从 DSH 拿到过权威模式后，一次 RPC 抖动不能退回本地 mode.json：
      // 两者不一致时会让 reconcileSessionPolicies 把会话策略算错、集体退役。
      // 只有从未确认过（启动阶段）才允许走本地兜底。
      if (dshReady) {
        log(`refreshMode：读取 DSH 设置失败，沿用当前模式 ${currentMode}：${error?.message ?? error}`);
        return;
      }
    }
    const local = readJsonSafe(path.join(STATE_DIR, 'mode.json'), null);
    const fromLocal = local ? normalizeModeInput(local.mode) : null;
    if (fromLocal) currentMode = fromLocal;
    if (typeof local?.closedAgentPreset === 'string' && local.closedAgentPreset) {
      closedAgentPreset = local.closedAgentPreset;
    }
  }

  /** 拉取 DSH 当前可用的 agent preset 清单（供控制台下拉与 closed-agent 兜底使用）。 */
  async function refreshPresetList() {
    try {
      const { presets: list } = unwrap(await api.agentPresets.list({}), 'agentPresets.list');
      dshPresetIds = list.map((p) => String(p.id));
      if (!dshDefaultPreset) {
        const marked = list.find((p) => p.isDefault === true);
        if (marked) dshDefaultPreset = String(marked.id);
      }
    } catch (error) {
      log(`获取 DSH preset 列表失败：${error?.message ?? error}（会话将按配置的 preset 尝试创建）`);
    }
  }

  /** 当前模式是否允许该会话进入 */
  function modeAllowed(key, kind, id, cfg, mode) {
    if (mode === 'closed-agent') {
      // 封闭 agent 模式：仅 owner 私聊
      return key === `private:${String(cfg.ownerQQ ?? '')}`;
    }
    // chat / reserved / reserved2（仿真模式，暂同 chat 白名单）
    return allowed(kind, id, cfg);
  }

  /**
   * 解析一个 preset 名。
   *
   * strict=false（closed-agent，仅 owner 私聊）：名字不可用时回退到 DSH 默认 preset ——
   *   那里本来就用完整工具面，回退不构成提权。
   * strict=true（chat / reserved / reserved2，会话可能属于 QQ 群）：名字不可用时返回 ''，
   *   表示「没有可安全使用的 preset」，由调用方拒绝建会话（fail-closed）。
   *   **绝不能回退到 DSH 默认 preset（standard）**：standard 含 bash/文件读写等本地工具，
   *   一旦套在群聊会话上，群友即可驱动一个能操作本机的 agent（见 RULES.md「无本地工具」）。
   */
  function resolvePresetName(name, { strict = false } = {}) {
    const wanted = String(name ?? '').trim();
    if (!wanted) return strict ? '' : (dshDefaultPreset || '');
    // M10: 无论 DSH 离线与否，严格拒绝路径穿越或非法字符的 preset 名称。
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(wanted)) {
      log(`⛔ 拒绝非法 preset 名称："${wanted.slice(0, 48)}"`);
      return '';
    }
    // DSH 可能接受未知 preset 并套用默认值；清单未知时也必须 fail-closed。
    if (dshPresetIds.length === 0) return strict ? '' : wanted;
    if (dshPresetIds.includes(wanted)) return wanted;
    log(`⚠️ preset "${wanted}" 不在 DSH 可用清单（${dshPresetIds.join(', ')}）中`);
    if (strict) {
      log(`⛔ 群聊/仿真会话缺少 preset "${wanted}"，拒绝回退到 DSH 默认 preset（会把本地工具暴露给 QQ 群）；请运行 node scripts/setup-dsh.mjs 并重启 DSH`);
      return '';
    }
    return dshDefaultPreset || '';
  }

  /** 当前模式下的会话预设；返回 undefined 表示「该模式下没有可安全使用的 preset」 */
  function modePreset(key, mode, cfg) {
    if (mode === 'closed-agent') {
      const chosen = resolvePresetName(closedAgentPreset);
      if (!chosen) log('⚠️ 无法确定 closed-agent 的 preset（DSH preset 清单未知），将按 DSH 默认 preset 建会话');
      return chosen || undefined;
    }
    // 二代仿真模式优先使用 socialV2.agentPreset；未配置时回退到默认聊天预设。
    // 非 closed-agent 一律 strict：宁可建不出会话，也不给群聊套上带本地工具的默认 preset。
    const wanted = mode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
    return resolvePresetName(wanted, { strict: true }) || undefined;
  }

  /** 判断一个会话 key 是否仍被当前模式/白名单允许（供唤醒调度与 HTTP 路由共用）。 */
  function isSessionAllowedInCurrentMode(key) {
    const m = /^(group|private):(\d+)$/.exec(key);
    if (!m) return false;
    return modeAllowed(key, m[1], Number(m[2]), cfg, currentMode);
  }

  function sessionPolicy(key) {
    return JSON.stringify([currentMode, modePreset(key, currentMode, cfg) ?? '', currentMode === 'closed-agent' ? cfg.ownerQQ : null]);
  }

  function isCurrentSession(key, sessionId) {
    return isSessionAllowedInCurrentMode(key) && state.sessions[key] === sessionId
      && state.sessionPolicies[key] === sessionPolicy(key);
  }

  function sharedSlotFor(key) {
    return computeSharedSlotFor(key, { cfg, currentMode, isAllowed: isSessionAllowedInCurrentMode });
  }

  function keysSharingSession(sessionId) {
    return findKeysSharingSession(state.sessions, sessionId);
  }

  /**
   * 让 DSH 停下一个已经不再属于桥接的会话：先清队列再取消在途 turn，最后归档。
   * 拆出来是因为所有「撤销映射」的路径都必须做同样的事（retireSession / session-reset /
   * workspace-reset / reset，以及控制台的二代状态重置）—— 少一处就会留下
   * 「DSH 还在烧 token、桥接已经收不到也发不出」的静默黑洞。
   */
  function stopRetiredSessionWork(sessionId, key = '') {
    void (async () => {
      try { await api.stopSessionWork(sessionId); }
      catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；本地映射已撤销，请在 DSH 检查旧任务`); }
      try { await api.workspace.archiveSession({ sessionId }); }
      catch (error) { log(`归档失效会话失败 ${key}: ${error?.message ?? error}`); }
    })();
  }

  /**
   * 清掉「按会话 key 记账」的内存态。
   *
   * 为什么单独抽出来：这些 Map/Set 分散在文件各处，退役路径（retireSession）、
   * 手动重置（/api/session/reset、/reset、workspace reset）、二代状态重置
   * 各自只清了其中一部分 —— 于是「哪个 key 清哪个不清」完全靠人记。
   * 结果是有界但真实的慢性泄漏：被移出白名单的会话，其 lastSendFailed、
   * 限流时间戳会一直留在内存里。所有撤销会话映射的路径都必须调用这里。
   */
  function forgetConversationCaches(key) {
    lastSendFailed.delete(key);
    activeWaits.delete(key);
    queuedHintAt.delete(key);
    slangSubmitTimes.delete(key);
    feedbackTimes.delete(key);
    wakeConfigMissCount.delete(key);
    wakeConfigUpdatedKeys.delete(key);
    markReadCalledKeys.delete(key);
  }

  function retireSession(key) {
    const sessionId = state.sessions[key];
    delete state.sessions[key];
    delete state.sessionPolicies[key];
    // 按 key 记账的内存态在**有映射和无映射时都要清**：一条被移出白名单、
    // 但从未成功建过会话的 key 同样会留下限流时间戳与失败标记。
    forgetConversationCaches(key);
    const entry = pending.get(key);
    if (entry) { clearTimeout(entry.timer); void cancelPendingEntry(entry).catch(() => {}); }
    pending.delete(key);
    clearSocialV2Timers(key);
    cancelSocialTimers(key);
    disarmPendingWakeLease(key);
    pendingWakeKeys.delete(key);
    const st = socialV2.conversations.get(key);
    if (st) {
      // 保留旧 token 在脱敏集合中，但撤销它的调用权限。
      st.agentToken = crypto.randomBytes(24).toString('hex');
      rememberAgentToken(key, st.agentToken);
      st.bootstrapSent = false;
      st.modelSeenSeqs = new Set();
    }
    if (!sessionId) {
      saveState();
      saveSocialV2State();
      return;
    }
    sessionTurnRouter.removeKey(sessionId, key);
    phoneTaskSessions.delete(key);
    const remaining = keysSharingSession(sessionId);
    if (remaining.length > 0) {
      if (reverse.get(sessionId) === key) reverse.set(sessionId, remaining[0]);
      saveState();
      saveSocialV2State();
      log(`会话权限已变化，停用子入口映射 ${key} -> ${sessionId}（仍有 ${remaining.join(', ')} 共用，保留 DSH 会话）`);
      return;
    }
    reverse.delete(sessionId);
    collectors.delete(sessionId);
    orphanCollectorSince.delete(sessionId);
    sessionModels.delete(sessionId);
    modelAppliedSessions.delete(sessionId);
    sendToolSucceededSessions.delete(sessionId);
    pendingSendToolCalls.delete(sessionId);
    v2TurnStartAt.delete(sessionId);
    v2TurnProgressAt.delete(sessionId);
    lastCancelAt.delete(sessionId);
    v2CurrentTurnBySession.delete(sessionId);
    sessionTurnRouter.clearSession(sessionId);
    phoneActiveSessions.delete(sessionId);
    lastPhoneToolAt.delete(sessionId);
    clearPhoneTaskBySessionV2(sessionId);
    toolCallNames.delete(sessionId);
    social.silentTurns.delete(sessionId);
    social.exitingSessions.delete(sessionId);
    // 退役的会话要退订：否则 _desiredFollows 只增不减，每次重连都会为它重开一条
    // follow 流并重发一整份历史快照（内存与重连延迟都随会话数线性增长）。
    api.events.forget?.(sessionId);
    saveState();
    saveSocialV2State();
    stopRetiredSessionWork(sessionId, key);
    log(`会话权限已变化，停用旧映射 ${key} -> ${sessionId}`);
  }

  /**
   * 主动重置指定 QQ 会话映射；共享模式下会一并分离共用同一 DSH sessionId 的兄弟入口，
   * 避免归档后仍有入口指向已失效的 DSH 会话。供 /reset 与控制台 /api/session/reset 共用。
   */
  function resetSessionMapping(key) {
    const oldSessionId = state.sessions[key];
    if (!oldSessionId) return null;
    sessionEpoch++;
    const siblings = cfg.sharedSession ? keysSharingSession(oldSessionId) : [];
    const affectedKeys = [...new Set([key, ...siblings])];
    modelAppliedSessions.delete(oldSessionId);
    sessionModels.delete(oldSessionId);
    reverse.delete(oldSessionId);
    collectors.delete(oldSessionId);
    orphanCollectorSince.delete(oldSessionId);
    sendToolSucceededSessions.delete(oldSessionId);
    pendingSendToolCalls.delete(oldSessionId);
    v2TurnStartAt.delete(oldSessionId);
    v2TurnProgressAt.delete(oldSessionId);
    lastCancelAt.delete(oldSessionId);
    v2CurrentTurnBySession.delete(oldSessionId);
    sessionTurnRouter.clearSession(oldSessionId);
    toolCallNames.delete(oldSessionId);
    phoneActiveSessions.delete(oldSessionId);
    lastPhoneToolAt.delete(oldSessionId);
    clearPhoneTaskBySessionV2(oldSessionId);
    social.silentTurns.delete(oldSessionId);
    social.exitingSessions.delete(oldSessionId);
    api.events.forget?.(oldSessionId);
    for (const k of affectedKeys) {
      delete state.sessions[k];
      delete state.sessionPolicies[k];
      const pe = pending.get(k);
      if (pe) {
        clearTimeout(pe.timer);
        cancelPendingEntry(pe).catch(() => {});
      }
      pending.delete(k);
      queued.delete(k);
      queuedHintAt.delete(k);
      sessionPromises.delete(k);
      sessionPromises.delete(sharedSlotFor(k));
      drainPromptQueue(k, '会话已重置');
      social.recentMessages.delete(k);
      messageMediaStore.delete(k);
      social.pendingSummaries.delete(k);
      social.states.delete(k);
      social.silentContext.delete(k);
      slangWindows.delete(k);
      slangExtractionCooldowns.delete(k);
      slangSubmitTimes.delete(k);
      cancelSocialTimers(k);
      clearSocialV2Timers(k);
      disarmPendingWakeLease(k);
      pendingWakeKeys.delete(k);
      forgetConversationCaches(k);
      forgetAgentToken(k);
      socialV2.conversations.delete(k);
      seenForwardIds.delete(k);
    }
    saveSocialV2State();
    saveState();
    return { oldSessionId, affectedKeys };
  }

  /**
   * 空闲滚动换新专用的软解绑：只断开旧 DSH sessionId 与 QQ 会话的绑定，
   * 保留 socialV2.conversations 完整连续态（sleepUntil 闹钟、unread、pendingTasks、
   * activeThreads、定时器与 agentToken），并将 bootstrapSent/modelSeenSeqs 复位以便新会话接续。
   */
  function softRolloverSessionMapping(key) {
    const oldSessionId = state.sessions[key];
    if (!oldSessionId) return null;
    sessionEpoch++;
    const siblings = cfg.sharedSession ? keysSharingSession(oldSessionId) : [];
    const affectedKeys = [...new Set([key, ...siblings])];
    modelAppliedSessions.delete(oldSessionId);
    sessionModels.delete(oldSessionId);
    reverse.delete(oldSessionId);
    collectors.delete(oldSessionId);
    orphanCollectorSince.delete(oldSessionId);
    sendToolSucceededSessions.delete(oldSessionId);
    pendingSendToolCalls.delete(oldSessionId);
    v2TurnStartAt.delete(oldSessionId);
    v2TurnProgressAt.delete(oldSessionId);
    lastCancelAt.delete(oldSessionId);
    v2CurrentTurnBySession.delete(oldSessionId);
    sessionTurnRouter.clearSession(oldSessionId);
    toolCallNames.delete(oldSessionId);
    phoneActiveSessions.delete(oldSessionId);
    lastPhoneToolAt.delete(oldSessionId);
    clearPhoneTaskBySessionV2(oldSessionId);
    social.silentTurns.delete(oldSessionId);
    social.exitingSessions.delete(oldSessionId);
    api.events.forget?.(oldSessionId);
    for (const k of affectedKeys) {
      delete state.sessions[k];
      delete state.sessionPolicies[k];
      sessionPromises.delete(k);
      sessionPromises.delete(sharedSlotFor(k));
      pendingWakeKeys.delete(k);
      disarmPendingWakeLease(k);
      markReadCalledKeys.delete(k);
      wakeConfigUpdatedKeys.delete(k);
      const st = socialV2.conversations.get(canonicalV2Key(k));
      if (st) {
        st.bootstrapSent = false;
        st.modelSeenSeqs = new Set();
        delete st.wakeSnapshotContext;
        st.rolloverWarmHandoffPending = { at: Date.now(), oldSessionId };
        setupSleepTimerV2(canonicalV2Key(k));
      }
    }
    saveSocialV2State();
    saveState();
    return { oldSessionId, affectedKeys };
  }

  // 直连引擎达到动态硬阈值或遭遇 context_overflow 400 时触发紧急硬换新自救。
  const emergencyRolloverInFlight = new Set();
  function handleEmergencyRollover(sessionId, info = {}) {
    if (!sessionId || emergencyRolloverInFlight.has(sessionId)) return;
    emergencyRolloverInFlight.add(sessionId);
    void (async () => {
      try {
        const affected = keysSharingSession(sessionId);
        if (!affected.length) return;
        log(`🚨 [direct-runtime] 触发紧急硬换新 ${sessionId}（reason=${info.reason || '?'}，promptTokens=${info.promptTokens || 0}，涉及 ${affected.join(', ')}）`);
        try {
          await Promise.race([
            activeMemory.consolidateNow({ force: true }),
            new Promise((r) => setTimeout(r, 8000)),
          ]);
        } catch {}
        softRolloverSessionMapping(affected[0]);
        stopRetiredSessionWork(sessionId, affected[0]);
        if (info.reason === 'context_overflow_400') {
          setTimeout(() => {
            try { scheduleWakeV2(affected[0], 'fallbackRetry'); } catch {}
          }, 2000)?.unref?.();
        }
      } catch (err) {
        log(`⚠️ 紧急硬换新异常 ${sessionId}: ${err?.message ?? err}`);
      } finally {
        emergencyRolloverInFlight.delete(sessionId);
      }
    })();
  }

  // 检测 direct <-> dsh 运行期引擎切换并自动执行软换新余温交接，消除回滚断页与陈旧会话残留。
  function reconcileRuntimeEngineSwitch() {
    const prevEngine = typeof state.runtimeEngine === 'string' ? state.runtimeEngine : '';
    const entries = Object.entries(state.sessions || {});
    const hasCrossEngineSessions = entries.some(([, sid]) => {
      if (!sid) return false;
      const isDirectSid = String(sid).startsWith('direct-');
      return (runtimeEngine === 'direct' && !isDirectSid) || (runtimeEngine === 'dsh' && isDirectSid);
    });
    if ((prevEngine && prevEngine !== runtimeEngine) || hasCrossEngineSessions) {
      const rolled = new Set();
      for (const [k, sid] of entries) {
        if (!sid || rolled.has(sid)) continue;
        rolled.add(sid);
        softRolloverSessionMapping(k);
      }
      if (rolled.size > 0) {
        log(`🔁 检测到运行期引擎切换（${prevEngine || 'unknown'} → ${runtimeEngine}），已对 ${rolled.size} 个旧会话执行软换新余温交接`);
      }
    }
    if (state.runtimeEngine !== runtimeEngine) {
      state.runtimeEngine = runtimeEngine;
      saveState();
    }
  }

  function reconcileSessionPolicies() {
    // DSH preset 清单未知时**绝不能**做退役判定。
    //
    // 为什么：`sessionPolicy()` 包含 `modePreset()` 的结果，而 `modePreset()` 依赖
    // `dshPresetIds`（来自 DSH 的 `agentPresets/list`）。启动瞬间或一次瞬时失败时
    // 这个清单可能是空的，`resolvePresetName(strict)` 于是返回 ''，算出来的策略就变成
    // `["reserved2","",null]` —— 与已存的 `["reserved2","qq-chat-v2",null]` 不等，
    // 于是**所有** QQ 会话在这一个 tick 里被集体退役：DSH 会话被停掉归档、agentToken 轮换、
    // 映射删除，每个群的上下文全丢，日志里只有一句「会话权限已变化」。
    // 一次网络抖动换来全体失忆，代价完全不成比例。清单为空时宁可不判定，等下一轮。
    if (dshPresetIds.length === 0) return;
    for (const [key, sessionId] of Object.entries(state.sessions)) {
      if (!isCurrentSession(key, sessionId)) retireSession(key);
    }
  }

  let flushingQueue = false;
  let flushQueueAgain = false;
  const flushQueue = async () => {
    // 尾沿重跑：单飞锁只是「别并发跑」，不能把后来的请求直接丢掉。
    // 旧写法在 flush 正在 await 时（一次失败可能卡上 60 秒）把重试定时器的调用直接 return，
    // 于是**再也没有人重新排一次 flush**，队列里的消息会一直躺到下次收到新消息为止。
    if (flushingQueue) { flushQueueAgain = true; return; }
    flushingQueue = true;
    try {
      const entries = [...queued.entries()];
      queued.clear();
      for (const [key, items] of entries) {
        let sent = 0;
        let failed = 0;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          try {
            const [kind, idStr] = key.split(':');
            const id = Number(idStr);
            if (!modeAllowed(key, kind, id, cfg, currentMode)) {
              log(`补投跳过未授权会话 ${key}（当前模式 ${currentMode}）`);
              continue;
            }
            const result = await deliverPrompt(key, item.promptText, { farewell: item.farewell, silent: item.silent, media: item.media ?? [], wakeReason: item.wakeReason, cronJob: item.cronJob, proactiveContext: item.proactiveContext });
            if (!result.ok) {
              log(`补投失败 ${key}: ${result.error || '未知错误'}`);
              failed += 1;
              const rest = items.slice(i);
              const existing = queued.get(key) ?? [];
              queued.set(key, rest.concat(existing));
              break;
            }
            queueRetries.delete(key);
            sent += 1;
          } catch (error) {
            log(`补投异常 ${key}: ${error?.message ?? error}`);
            failed += 1;
            // 当前项 + 剩余项整体放回，避免丢失；旧消息优先
            const rest = items.slice(i);
            const existing = queued.get(key) ?? [];
            queued.set(key, rest.concat(existing));
            break;
          }
        }
        log(`已补投 ${key}: 成功 ${sent} 条，失败 ${failed} 条`);
        if (failed > 0) {
          const retries = (queueRetries.get(key) ?? 0) + 1;
          queueRetries.set(key, retries);
          if (retries > 5) {
            log(`补投持续失败，暂停快速重试，队列保留 (${key})，60 秒后恢复一次`);
            setTimeout(() => {
              queueRetries.delete(key);
              flushQueue();
            }, 60000);
          } else {
            const delay = Math.min(3000 * Math.pow(2, retries - 1), 60000);
            setTimeout(() => { flushQueue(); }, delay);
          }
        }
      }
    } finally {
      flushingQueue = false;
      if (flushQueueAgain) {
        flushQueueAgain = false;
        // 队列里还有东西才继续；用 setTimeout 让出一次事件循环，避免同步递归。
        if (queued.size > 0) setTimeout(() => { flushQueue(); }, 200);
      }
    }
  };
  /**
   * 把桥接标记为「DSH 已就绪」，并执行**所有**就绪后必须做的动作。
   *
   * 为什么抽成函数（2026-10-18 code-review 的 Shotgun Surgery）：
   * 原先有**两处**会把 dshReady 置 true —— `checkDsh` 的正常恢复分支，和
   * 「端口漂移自愈」分支。两处各自实现了不同的动作子集：自愈那条漏了
   * refreshPresetList / reconcileSessionPolicies / flushQueue / 黑话补触发 /
   * lastMode 同步 / reserved2 定时器重建。
   *
   * 后果不是报错，而是**静默的降级**：自愈成功后 preset 清单可能是旧的、
   * 会话策略没重算、离线排队的消息不补投、AI 自设的睡眠定时器没重建。
   * 一个逻辑改动要改两处，忘一处就出这种问题 —— 所以合并成一个入口。
   *
   * 调用方负责：① 先确认 DSH 真的可用（describe 成功）；
   *             ② 若之前 dshReady 为 false，本函数会补齐就绪动作；
   *                若已是 true，只做「每次探活都要跑」的轻量部分。
   *
   * @param {string} reason 用于日志区分触发来源（'probe' | 'self-heal'）
   */
  async function markDshReady(reason = 'probe') {
    const wasReady = dshReady;
    dshReady = true;

    // ── 每次都跑：读模式、必要时拉 preset 清单、重算会话策略 ──
    await refreshMode();
    if (!wasReady || dshPresetIds.length === 0) {
      try { await refreshPresetList(); } catch { /* preset 清单拉取失败不阻塞就绪 */ }
    }
    if (!wasReady) {
      reconcileRuntimeEngineSwitch();
    }
    reconcileSessionPolicies();

    if (wasReady) {
      // 已经就绪过：模式切换的清理走原有分支（由 checkDsh 处理），这里不重复。
      return;
    }

    // ── 从「不可用」变「可用」：补齐全部就绪动作 ──
    lastMode = currentMode;
    log(`DSH 已就绪（模式: ${currentMode}）${reason === 'self-heal' ? ' [端口自愈后]' : ''}`);

    if (currentMode === 'reserved2') {
      // 首次确定模式为 reserved2 后再恢复持久化的有限睡眠定时器，
      // 避免在 initial chat 模式下设置定时器导致 timeout 唤醒被模式守卫吞掉。
      for (const key of socialV2.conversations.keys()) {
        setupSleepTimerV2(key);
        scheduleProactiveCheckV2(key);
      }
      log('桥接模式已确定为 reserved2，恢复有限睡眠定时器');
    }

    // 补投 DSH 离线期间排队的消息。自愈路径原先漏了这一步 ——
    // 队列里虽有 enqueueForRetry 的 3 秒兜底重试，但若那次已耗尽退避
    // （连续失败 5 次后会转 60 秒一轮），恢复就要多等最多一分钟。
    try { await flushQueue(); } catch (error) { log('补投队列异常:', error?.message ?? error); }

    // DSH 恢复后，把离线期间攒下的黑话学习窗口补触发
    for (const key of [...slangWindows.keys()]) maybeQueueSlangExtraction(key);
  }

  let checkingDsh = false;
  const checkDsh = async () => {
    if (checkingDsh) return;
    checkingDsh = true;
    try {
    let ok = false;
    try {
      await api.settings.describe({});
      ok = true;
    } catch (error) { log(`⚠️ DSH 探针 settings.describe 失败：${error?.message ?? error}`); }
    if (ok) {
      dshFailStreak = 0;
      dshRediscoverMisses = 0;
      await markDshReady('probe');
      if (currentMode !== lastMode) {
        if (lastMode === 'reserved' && currentMode !== 'reserved') {
          cleanupSocialForModeChange();
          log('桥接模式已离开一代仿真模式，清理社交状态');
        }
        if (lastMode === 'reserved2' && currentMode !== 'reserved2') {
          clearAllSocialV2Timers();
          drainAllPromptQueues('模式切换，已取消排队中的投递');
          log('桥接模式已离开二代仿真模式，清理 reserved2 定时器与排队投递');
        }
        if (currentMode === 'reserved2' && lastMode !== 'reserved2') {
          for (const key of socialV2.conversations.keys()) {
            setupSleepTimerV2(key);
            scheduleProactiveCheckV2(key);
          }
          log('桥接模式已进入二代仿真模式，重建有限睡眠定时器');
        }
        log(`桥接模式已切换为: ${currentMode}`);
        lastMode = currentMode;
      }
    } else if (dshReady) {
      dshReady = false;
      log('⚠️ DSH 不可用（重启中？），QQ 消息将入队等待');
    }

    // ── 端口漂移自愈（无论 dshReady 之前是什么状态都要跑）────────────────────
    // 场景：DSH 在桥接运行期间重启换端口。此时 api.baseUrl 指向死端口，
    // `api.settings.describe` 一直失败，dshReady 会一直是 false，
    // 于是桥接**永远**连不回去 —— 必须主动重新发现端口并改掉 api.baseUrl。
    //
    // 门槛：连续失败 ≥3 次（≈15 秒）才触发；之后按阶梯退避，见 DSH_REDISCOVER_BACKOFF。
    if (!ok && runtimeEngine === 'dsh' && cfg.dsh?.autoDiscoverPort !== false) {
      dshFailStreak += 1;
      const now = Date.now();
      const backoff = DSH_REDISCOVER_BACKOFF[
        Math.min(dshRediscoverMisses, DSH_REDISCOVER_BACKOFF.length - 1)
      ];
      const canRediscover = dshFailStreak >= 3 && (now - dshLastRediscoverAt) >= backoff;
      if (canRediscover) {
        dshLastRediscoverAt = now;
        try {
          const curPort = Number((/:(\d+)\/?$/.exec(String(api.baseUrl ?? '')) ?? [])[1] ?? 0);
          const found = await discoverDshPort({
            stateDir: STATE_DIR,
            extra: [curPort, ...dshPortHints()].filter((p) => p > 0),
          });
          if (found?.baseUrl && found.baseUrl !== api.baseUrl) {
            log(`🔧 DSH 端口自愈：${api.baseUrl} → ${found.baseUrl}（来源：${found.source}，连续失败 ${dshFailStreak} 次）`);
            // NodeApiClient 的 baseUrl 是实例属性；事件流 pumpMux 是 for(;;) 重试循环，
            // 改这里后下一次重连就会用新地址，不需要重建客户端。
            api.baseUrl = found.baseUrl;
            cfg.dsh.baseUrl = found.baseUrl;
            dshFailStreak = 0;
            dshRediscoverMisses = 0;
            // 立刻再探一次，确认新地址真的能用；能用就走**统一**的就绪入口。
            // ⚠️ 这里原先自己置 dshReady=true 只调 refreshMode()，漏了
            // refreshPresetList / reconcileSessionPolicies / flushQueue /
            // 黑话补触发 / lastMode 同步 / reserved2 定时器重建 ——
            // 见 markDshReady() 注释（code-review 指出的 Shotgun Surgery）。
            try {
              await api.settings.describe({});
              await markDshReady('self-heal');
              log(`✅ DSH 端口自愈成功，已重新连上：${found.baseUrl}（模式: ${currentMode}）`);
            } catch (error) {
              log(`  ⚠️ 切到 ${found.baseUrl} 后仍连不上：${error?.message ?? error}`);
            }
          } else if (!found?.baseUrl) {
            dshRediscoverMisses += 1;
            const nextWait = DSH_REDISCOVER_BACKOFF[
              Math.min(dshRediscoverMisses, DSH_REDISCOVER_BACKOFF.length - 1)
            ];
            log(`⚠️ DSH 连续失败 ${dshFailStreak} 次，且端口重新发现未命中（DSH 可能真未启动）；${Math.round(nextWait / 1000)}s 后再试`);
          } else {
            // 端口没变却连不上：最常见是鉴权失败（401）或 DSH 在忙，而不是端口漂移。
            // 以前这个分支完全没有日志，表现为永久静默。日志频率由退避阶梯节流。
            //
            // 注意「连续失败 0 次」的假警报：刚自愈成功时 dshFailStreak 已被清零，
            // 但同一轮扫描里 ok 仍是 false，会走进这里打出一条「失败 0 次」的
            // 自相矛盾日志（2026-10-20 12:43:06 实测）。只在真的有失败计数时才报。
            dshRediscoverMisses += 1;
            if (dshFailStreak > 0) {
              log(`⚠️ DSH 连续失败 ${dshFailStreak} 次，但端口未漂移（仍是 ${api.baseUrl}）：疑似鉴权失败或 DSH 无响应，不是端口问题`);
            }
          }
        } catch (error) {
          log(`⚠️ DSH 端口重新发现异常：${error?.message ?? error}`);
        }
      }
    }
    } finally {
      checkingDsh = false;
    }
  };
  function startDshWatch() {
    if (dshCheckStarted) return;
    dshCheckStarted = true;
    checkDsh();
    setInterval(checkDsh, 5000);
  }

  // ── SnowLuma 上游健康：**连上了 ≠ 收得到** ──────────────────────────────────
  //
  // 为什么必须有这一段（这是一个真实存在的、被误诊过的失败形态）：
  // SnowLuma 用原生组件（`native/snowluma-win32-x64.{dll,node}`）挂进 QQ 客户端进程
  // 才能拿到消息，它自己的日志里管这层叫 `[Hook]`。这层会退化：
  //     WARN [Hook] receive path stale: ... silentFor=136193ms; reporting good=false
  // 而 **SnowLuma 进程与它的 OneBot WebSocket 都还活着**。于是桥接这边一切正常：
  // WebSocket 是通的、`bot.on('open')` 打过「SnowLuma 已连接」，控制台没有任何异常，
  // 但群里一条消息都不来 —— 运维看到的现象是「接了但没反应」，而**没有任何证据指向
  // SnowLuma 的 hook**，于是被报成「qq-bridge 注入失败」。
  //
  // 桥接本身**不可能**造成这种失败：它没有任何原生/注入面（依赖全纯 JS，源码里
  // 没有 .dll/.node/FFI/进程注入），也不启动、不控制 SnowLuma 与 QQ。它能做、也应该做的
  // 是**把这个失败变得可诊断**。
  //
  // 信号从哪来（**两处都实测核对过 SnowLuma 1.14.9 的运行时源码，别凭直觉改**）：
  //
  //   ① **心跳载荷里的 `status.good`** —— 权威信号，且是免费的。
  //      SnowLuma 每 30s 由**自己的定时器无条件**发一个 heartbeat
  //      （`index.mjs` 的 `HEARTBEAT_INTERVAL = 3e4` / `startHeartbeat()`），
  //      载荷里带 `status: { online, good: online && bridge.receiveHealthy }`。
  //      `receiveHealthy` 是它**对「QQ → hook → 我」这条接收链路**的自评，
  //      静默约 105s 就翻 false。所以：读心跳里的 good 就等于拿到了 hook 的健康度。
  //      ⚠️ 注意它**不经过** QQ 事件流水线 —— 心跳是本地生成的，所以"没有事件包"
  //      **不能**用来判断 hook 死活（见下方 ② 的措辞）。
  //
  //   ② `get_status` 的 `good`/`online` —— 与 ① 同源，用于①长期收不到时的兜底轮询。
  //      ⚠️ **不要用 `get_login_info` 取 good**：它只返回 `{ user_id, nickname }`。
  //      取错字段不会报错（SDK 只校验 status/retcode 信封，不校验 data 载荷），
  //      good 会永远停在 null —— 本文件第一版就是这么写的，等于权威信号整条是死代码。
  //      `src/mcp-snowluma-safe.js` 的 snowluma_status 工具是对的取法（get_login_info
  //      拿昵称 + get_status 拿 online/good），可对照。
  //
  //   ③ `bot_status`（账号会话上下线）—— SnowLuma 1.14.17 起才有，老运行时永不触发，
  //      所以只是加分项，不能作为唯一依据。
  //
  //   ④ 「距最近一个事件包的时长」—— 只能证明**SnowLuma 进程与 WS 链路还活着**，
  //      **不能**证明 hook 收得到 QQ 数据（心跳会一直来）。所以它只作为兜底提示，
  //      阈值取很宽，措辞必须留余地。
  const SNOWLUMA_STATUS_POLL_MS = 60_000;
  const SNOWLUMA_SILENCE_WARN_MS = Math.max(60_000, Number(cfg.snowluma?.silenceWarnMs) || 10 * 60_000);
  const snowlumaHealth = {
    lastPacketAt: 0,      // 最近一个来自 SnowLuma 的事件包（含 meta/心跳）
    lastPacketKind: '',
    accountOnline: null,  // bot_status 的 online/offline（需要较新的 SnowLuma 运行时）
    good: null,           // 接收链路健康度：来自心跳 status.good / get_status.good
    goodSource: '',       // 'heartbeat' | 'get_status' —— 便于诊断"这条判断从哪来"
    goodError: '',
    goodCheckedAt: 0,
    degraded: false,      // 当前是否处于"已告警"状态（边沿触发，避免刷屏）
    reason: '',
  };

  /** 记录一次"上游还活着"的证据。任何来自 SnowLuma 的事件包都算（含心跳）。 */
  function noteUpstreamPacket(kind) {
    snowlumaHealth.lastPacketAt = Date.now();
    snowlumaHealth.lastPacketKind = String(kind ?? '');
  }

  /** 记下一次接收链路健康度。@param good - boolean；非布尔值忽略。 */
  function noteReceiveHealth(good, source) {
    if (typeof good !== 'boolean') return;
    snowlumaHealth.good = good;
    snowlumaHealth.goodSource = source;
    snowlumaHealth.goodError = '';
    snowlumaHealth.goodCheckedAt = Date.now();
  }

  /** 供 /api/status 与控制台使用的只读快照。 */
  function snowlumaHealthSnapshot() {
    const now = Date.now();
    const agoMs = snowlumaHealth.lastPacketAt ? now - snowlumaHealth.lastPacketAt : null;
    const silent = snowlumaHealth.lastPacketAt > 0 && agoMs > SNOWLUMA_SILENCE_WARN_MS;
    // 只有 SnowLuma **明确自报** good=false 才算"确认坏了"（接收链路）。
    // 「静默」只能说明连它的进程/WS 都没动静了 —— 那是**另一个**故障面，措辞必须分开。
    const confirmed = snowlumaHealth.good === false;
    let hint = null;
    if (confirmed) {
      hint = 'SnowLuma 自报接收链路异常（good=false）：它的 [Hook] 收不到 QQ 客户端的数据，'
        + '消息进不来。这不是桥接的问题。请查看 SnowLuma 的 logs/snowluma-*.log 里的 [Hook] 行'
        + '（receive path stale / process enumeration timed out），并考虑升级 SnowLuma。';
    } else if (silent) {
      hint = `已连接但 ${Math.round(agoMs / 60000)} 分钟没有收到任何事件包（连 30 秒一次的心跳都没有）。`
        + '这说明 SnowLuma 的 OneBot 服务/进程本身可能已经卡住或不在了，而不只是收不到 QQ 数据；'
        + '请直接查看 SnowLuma 的 logs/snowluma-*.log。';
    }
    return {
      // 只读 snowlumaHealth.connected（由 bot 的 open/close 维护），**不要**在这里引用
      // `bot`：它在本闭包里声明得晚得多（`const`，TDZ），一旦有人把本函数提前调用就会
      // 抛 "Cannot access 'bot' before initialization"。
      connected: snowlumaHealth.connected,
      accountOnline: snowlumaHealth.accountOnline,
      good: snowlumaHealth.good,
      goodSource: snowlumaHealth.goodSource || null,
      goodError: snowlumaHealth.goodError || null,
      lastPacketAgoMs: agoMs,
      lastPacketKind: snowlumaHealth.lastPacketKind || null,
      silent,
      degraded: confirmed || silent,
      hint,
    };
  }

  /** 边沿触发地告警/恢复，避免每轮探测都刷一行日志。 */
  function reportSnowlumaHealth() {
    const snap = snowlumaHealthSnapshot();
    if (snap.degraded && !snowlumaHealth.degraded) {
      snowlumaHealth.degraded = true;
      snowlumaHealth.reason = snap.hint ?? '';
      log(`⚠️ SnowLuma 上游不健康：${snap.hint}`);
      log('   这不是桥接的问题：桥接没有任何原生/注入面，也不控制 SnowLuma 或 QQ。');
      log('   排查：SnowLuma 的 logs/snowluma-*.log 里搜 [Hook]（看是否有 "receive path stale" 或 "process enumeration timed out"）。');
    } else if (!snap.degraded && snowlumaHealth.degraded) {
      snowlumaHealth.degraded = false;
      snowlumaHealth.reason = '';
      log('✅ SnowLuma 上游已恢复正常（good≠false 且事件包在流动）');
    }
  }

  /**
   * 问一次 SnowLuma 的 `get_status`：账号在不在线、它自评的接收链路是否健康。
   *
   * ⚠️ 必须用 `get_status` —— `get_login_info` 只返回 `{ user_id, nickname }`，
   *    从它身上取 good 会永远拿到 undefined（而且不会报错，见上方长注释）。
   *    这里只是**兜底轮询**：主路径是每 30 秒一次的心跳（免费，见 onEvent）。
   */
  async function pollSnowlumaStatus() {
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    try {
      const res = await fetch(`${httpUrl}/get_status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {}),
        },
        body: '{}',
        signal: AbortSignal.timeout(8000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.status !== 'ok') {
        snowlumaHealth.goodError = `HTTP ${res.status}${body?.wording ? ` ${body.wording}` : ''}`;
      } else {
        noteReceiveHealth(body.data?.good, 'get_status');
        if (typeof body.data?.online === 'boolean') snowlumaHealth.accountOnline = body.data.online;
      }
    } catch (error) {
      snowlumaHealth.goodError = error?.message ?? String(error);
    }
    snowlumaHealth.goodCheckedAt = Date.now();
    reportSnowlumaHealth();
  }

  function startSnowlumaWatch() {
    if (snowlumaWatchStarted) return;
    snowlumaWatchStarted = true;
    // 首次延后一点，避免与启动时的连接/自愈抢时序
    setTimeout(() => { void pollSnowlumaStatus(); }, 5000);
    setInterval(() => { void pollSnowlumaStatus(); }, SNOWLUMA_STATUS_POLL_MS);
    // 边沿告警的兜底心跳：主信号（心跳 status.good）到达时会立刻评估，这里只防"心跳也没了"
    setInterval(reportSnowlumaHealth, 30_000);
  }

  // ── 本地控制台（独立 Web 面板，不依赖 DSH WebUI） ───────────────────────────
  // 模式/角色/静默状态都存 state/*.json，桥接即时感知；此服务只读写这些文件。
  function v2ToolEnabled(flag) {
    return cfg.socialV2?.tools?.[flag] !== false;
  }

    // 控制台实现已抽到 src/console-server.js（2026-11-11）。这里只注入依赖：
  // 稳定引用直接传；可变绑定用 getter/setter，保证控制台读到 bridge 的实时状态。
  function startConsoleServer() {
    return startConsoleServerImpl({
      ACTIVE_WAIT_LEASE_MS,
      ACTIVITY_LOG,
      CONFIG_FILE,
      CONVERSATION_TOKENS,
      FEEDBACK_FILE,
      KNOWN_AGENT_TOKENS,
      MAX_MEDIA_BYTES,
      MAX_MEDIA_PIXELS,
      PRESET_BACKUP_DIR,
      PRESET_NAMES,
      PROVIDER_EFFORT_OPTIONS,
      REASONING_EFFORT_DEFAULT,
      REASONING_EFFORT_OPTIONS,
      ROLE_CONTENT_MAX_BYTES,
      ROLE_NAME_MAX,
      ROOT,
      SOCIAL_V2_FILE,
      STATE_DIR,
      TOOL_LOG_FILE,
      VALID_MODES,
      acknowledgeMessagesV2,
      onRuntimeClose: () => { try { activeRuntimeClose?.(); } catch {} },
      runtimeEngine,
      activeWaits,
      allowSlangSubmit,
      allowed,
      api,
      appendActivity,
      appendFeedbackEntry,
      appendMemoryV2,
      applyRoleInjectLimit,
      applyStickerNoteV2,
      assertGroupMember,
      atomicWriteJson,
      atomicWriteText,
      backupPresetFile,
      bot,
      cancelAllSocialTimers,
      cancelPendingEntry,
      cancelReplyCheckV2,
      cancelSocialTimers,
      canonicalV2Key,
      cfg,
      cleanupSocialForModeChange,
      clearAllPendingWakeLeases,
      clearAllSocialV2Timers,
      clearPhoneTaskBySessionV2,
      clearSocialV2Timers,
      collectStickerV2,
      collectors,
      computeGapsV2,
      computeWakeSafetyV2,
      confirmedSlangListV2,
      currentRoleHint,
      currentRoleHintV2,
      deliverPrompt,
      drainAllPromptQueues,
      drainPromptQueue,
      effortForProviderV2,
      ensureSession,
      ensureWakeableV2,
      enterActive,
      escapeCqText,
      feedbackTimes,
      fetchMediaData,
      fetchModelCatalog,
      findCjkSpaceWarning,
      findMessageMedia,
      findSplitBoundaryWarning,
      flushSocialV2State,
      flushSummaries,
      forgetAgentToken,
      formatMemoryV2,
      formatParticipationV2,
      getImageDimensions,
      getSocialV2State,
      getStickerImageData,
      hardenStateDirAcl,
      installedPresetYaml,
      invalidateSlangLearnerSession,
      isSessionAllowedInCurrentMode,
      isSleepingConfigV2,
      keysSharingSession,
      lastPhoneToolAt,
      leaveActive,
      listPresetBackups,
      loadOrCreateConsoleToken,
      log,
      markReadCalledKeys,
      messageMediaStore,
      mimeFromBuffer,
      mimeFromUrl,
      modeAllowed,
      modelAppliedSessions,
      modelCatalogErrorLogged,
      mood,
      normalizeModeInput,
      normalizeOwnerQQ,
      normalizeProviderEffort,
      normalizeReasoningEffort,
      normalizeSpeakerIdsV2,
      noteModelMessagesV2,
      pending,
      pendingSendToolCalls,
      pendingWakeKeys,
      peerCoordinator,
      phoneActiveSessions,
      phoneTaskSessions,
      preSleepWaitBlockedV2,
      presetSourceYaml,
      presetStatus,
      priceTable,
      prunePendingTaskHistory,
      publicSlangEntry,
      queueSlangTask,
      queued,
      queuedHintAt,
      readActivityTail,
      readConfigObject,
      readFeedbackEntries,
      readJsonSafe,
      readMessageFile,
      readPresetPromptText,
      readRoleContent,
      readRoleState,
      readThroughSeqV2,
      readToolLog,
      reconcileSessionPolicies,
      recordSentMessagesV2,
      redactKnownTokensOnly,
      refreshAllDefaultWakeConfigsV2,
      releaseLock,
      replyTimingV2,
      requestedReadThroughSeqV2,
      resetSessionMapping,
      resolvePresetName,
      resolveReplyInfo,
      resolveReplyTargetV2,
      resolveVoicePathForOperator,
      resolveVoicePathForV2,
      reverse,
      sessionTurnRouter,
      sharedSlotFor,
      roleFilePath,
      roleSummaries,
      roleWarnings,
      runSlangExtraction,
      runSlangResearch,
      sanitizeRoleName,
      saveSlangStore,
      saveSocialV2State,
      saveState,
      scheduleProactiveCheckV2,
      scheduleReplyCheckV2,
      seenForwardIds,
      sendMessagesV2,
      sendStickerV2,
      sendToolSucceededSessions,
      sendVoiceForV2,
      sendVoiceV2,
      speakVoiceForV2,
      listenAudioForV2,
      sendWakePromptV2,
      sessionModels,
      sessionPromises,
      setStickerRemarkV2,
      setupSleepTimerV2,
      shouldBlockSilentReply,
      slangExtractionCooldowns,
      slangResearchingIds,
      slangSubmitTimes,
      slangWindows,
      sleep,
      snowlumaHealthSnapshot,
      social,
      socialV2,
      stickerEnabled,
      stopRetiredSessionWork,
      suggestQuietMsV2,
      syncStickerLibrary,
      tokenLedger,
      activeMemory,
      memoryRawLogger,
      getActiveTurnKeyForChannel: (k) => {
        const sid = state.sessions?.[k];
        if (sid) {
          const resolved = String(sessionTurnRouter.resolveKey(sid, reverse) || '');
          if (resolved) return resolved;
        }
        // Fail-closed during sharedSession post-rollover transition when `private:` hasn't rebuilt its mapping yet:
        // pass null for reverse so only truly active/pending group turns block cross-channel reads.
        if (cfg.sharedSession === true && !String(k || '').startsWith('group:')) {
          const seenSids = new Set();
          for (const [mappedKey, mappedSid] of Object.entries(state.sessions || {})) {
            if (!mappedSid || seenSids.has(mappedSid)) continue;
            seenSids.add(mappedSid);
            if (!mappedKey.startsWith('group:')) continue;
            const resolved = String(sessionTurnRouter.resolveKey(mappedSid, null) || '');
            if (resolved.startsWith('group:')) return resolved;
          }
        }
        return '';
      },
      sessionRollover,
      offlineDiary,
      cronScheduler,
      toolCallNames,
      unquoteJsonString,
      v2ToolEnabled,
      v2TurnStartAt,
      validateRoleContent,
      validateRoleName,
      verifyVoiceMessageSent,
      voiceBudgetCheck,
      voiceBudgetCommit,
      voiceCfg,
      voiceLibrary,
      wakeConfigMissCount,
      wakeConfigUpdatedKeys,
      withTimeout,
      writeRoleContent,
      writeRoleState,
    get closedAgentPreset() { return closedAgentPreset; },
    set closedAgentPreset(v) { closedAgentPreset = v; },
    get currentMode() { return currentMode; },
    set currentMode(v) { currentMode = v; },
    get lastMode() { return lastMode; },
    set lastMode(v) { lastMode = v; },
    get dshReady() { return dshReady; },
    set dshReady(v) { dshReady = v; },
    get lastForcedAgentStickerSync() { return lastForcedAgentStickerSync; },
    set lastForcedAgentStickerSync(v) { lastForcedAgentStickerSync = v; },
    get lastModelApply() { return { ...lastModelApply }; },
    get modelCatalogInFlight() { return modelCatalogInFlight; },
    set modelCatalogInFlight(v) { modelCatalogInFlight = v; },
    get modelSelectionEpoch() { return modelSelectionEpoch; },
    set modelSelectionEpoch(v) { modelSelectionEpoch = v; },
    onModelConfigUpdated(provider, model, effort) {
      lastModelApply.ok = null;
      lastModelApply.requestedProvider = provider;
      lastModelApply.requestedModel = model;
      if (effort !== undefined) lastModelApply.reasoningEffort = effort;
      lastModelApply.error = null;
      lastModelApply.at = Date.now();
    },
    onChannelSwitched(provider, model) {
      fallbackController.onChannelSwitched(provider, model);
    },
    get roleInjectMaxChars() { return roleInjectMaxChars; },
    set roleInjectMaxChars(v) { roleInjectMaxChars = v; },
    get sessionEpoch() { return sessionEpoch; },
    set sessionEpoch(v) { sessionEpoch = v; },
    get slangEntries() { return slangEntries; },
    set slangEntries(v) { slangEntries = v; },
    get state() { return state; },
    set state(v) { state = v; },
    get stateDirHardened() { return stateDirHardened; },
    set stateDirHardened(v) { stateDirHardened = v; },
    get stickerEntries() { return stickerEntries; },
    set stickerEntries(v) { stickerEntries = v; },
    get stickerSyncedAt() { return stickerSyncedAt; },
    set stickerSyncedAt(v) { stickerSyncedAt = v; },
    get waitLeaseSeq() { return waitLeaseSeq; },
    set waitLeaseSeq(v) { waitLeaseSeq = v; },
    activeMemory,
    stopActiveMemory: () => activeMemory.stopScheduler(),
    sessionRollover,
    stopSessionRollover: () => sessionRollover.stopScheduler(),
    offlineDiary,
    stopOfflineDiary: () => offlineDiary.stopScheduler(),
    cronScheduler,
    stopCronScheduler: () => cronScheduler.stopScheduler(),
    });
  }

  // 会话代际：reset/清空工作区时递增，防止在途 ensureSession 把旧会话"复活"
  let sessionEpoch = 0;

  // 待应答的提问/审批：convKey -> pending
  const pending = new Map(); // key -> { kind, rpcId, sessionId, ... }

  // QQ 发送队列：按会话分片（2026-11-11）。原先所有会话共用一条全局链，
  // 1-10s 的拟人间隔会让一个群的连发阻塞其它所有会话的回复。分片后间隔只阻塞
  // 本会话；会话内顺序（文字→表情→语音）不变。账号级限频独立于队列：
  // v2 的 sendTimes 计数器在入队前预占额度（见 /api/send 的 429 校验）。
  const SEND_TIMEOUT_MS = Math.max(1000, Number(cfg.sendTimeoutMs) || 15000);
  const sendChains = new Map(); // key -> Promise 链尾
  const chainFor = (key) => sendChains.get(key) ?? Promise.resolve();
  function sealChain(key, chain) {
    sendChains.set(key, chain);
    // 排空即回收条目，防 Map 无界增长；期间若有更新的入队则不动。
    chain.finally(() => { if (sendChains.get(key) === chain) sendChains.delete(key); }).catch(() => {});
    return chain;
  }

  // ── 文本化工具调用检测与恢复：核心纯函数已抽至 ./core/text-tool-recovery.js ──

  /**
   * 把「被写成正文的非发送工具调用」代为执行。
   * 返回 { ok, tool, why?, status? }；无法处理时 ok=false 且带原因（只记日志，不影响发送）。
   */
  async function replayTextifiedNonSendCall(key, text) {
    if (cfg.socialV2 && cfg.socialV2.replayTextifiedCalls === false) return { ok: false, why: 'disabled' };
    const inv = parseTextifiedInvocation(text);
    if (!inv) return { ok: false, why: 'no-tool-name' };
    const path = TEXTIFIED_REPLAY_PATHS[inv.tool];
    if (!path) return { ok: false, why: 'not-whitelisted', tool: inv.tool };

    const body = { key };
    // throughSeq 必须是有限数字，否则宁可不动（mark_read 标错水位会吞消息）
    if (inv.params.throughSeq != null) {
      const n = Number(String(inv.params.throughSeq).trim());
      if (Number.isFinite(n) && n >= 0) body.throughSeq = n;
    }
    if (inv.params.config != null) {
      try {
        const c = JSON.parse(inv.params.config);
        if (c && typeof c === 'object' && !Array.isArray(c)) body.config = c;
      } catch { /* 配置解析不出来就不带，让端点用默认值 */ }
    }
    for (const k of ['category', 'content', 'note', 'target']) {
      if (inv.params[k] != null) body[k] = inv.params[k];
    }
    if (inv.params.extra != null) {
      try {
        const e = JSON.parse(inv.params.extra);
        if (e && typeof e === 'object') body.extra = e;
      } catch { /* 忽略 */ }
    }

    try {
      const st = getSocialV2State(key);
      const port = Number(cfg.consolePort) || 3200;
      const res = await fetch('http://127.0.0.1:' + port + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // 三重头：控制台令牌过总闸、x-agent-call 声明这是智能体调用、
          // 会话令牌把它绑定到本会话（防止 unknown deputy 升级成管理员全权）。
          'x-console-token': loadOrCreateConsoleToken(),
          'x-agent-call': '1',
          'x-agent-token': st.agentToken
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(6000)
      });
      const j = await res.json().catch(() => ({}));
      const ok = res.ok && j && j.ok !== false;
      return { ok, tool: inv.tool, status: res.status, why: ok ? null : String((j && (j.error || j.wording)) || ('HTTP ' + res.status)) };
    } catch (e) {
      return { ok: false, tool: inv.tool, why: 'request-failed: ' + (e && e.message ? e.message : e) };
    }
  }

  function containsKnownAgentToken(text) {
    const s = String(text ?? '');
    if (!s) return false;
    for (const t of KNOWN_AGENT_TOKENS) if (t && s.includes(t)) return true;
    return false;
  }

  function redactKnownTokensOnly(text) {
    let s = String(text ?? '');
    for (const token of KNOWN_AGENT_TOKENS) {
      if (token && s.includes(token)) s = s.split(token).join('***');
    }
    return s;
  }

  // 最近一次发送是否全部成功（按 key）。调用方据此决定要不要刷新「我发过言了」的时间戳 ——
  // 旧实现把发送失败吞成一行日志后**照常 resolve**，于是调用方以为发言成功，
  // 更新 lastAiReplyAt / 活跃调度，实际群里什么都没收到，而且只有一行滚动日志能看出问题。
  const lastSendFailed = new Map(); // key -> true（下一次成功即清除）

  // ── 统一发送核心（2026-11-11）─────────────────────────────────────────────
  // 原先 sendToQQ / sendBurstToQQ / sendMessagesV2 三套路径各自实现
  // 「队列 + 守卫 + 超时分类 + 失败处理 + 条间间隔」，改一处漏两处。现在收敛到这里，
  // 三个入口只是传输与返回语义不同的薄包装。传输保留两个适配器：
  // v1 走 SDK WS，v2 走 OneBot HTTP（支持 reply/at）——队列/守卫/超时语义完全一致。
  function sdkSendText(key, message, signal) {
    const [kind, id] = key.split(':');
    const seg = text(escapeCqText(message));
    return kind === 'private'
      ? bot.sendPrivateMessage(Number(id), seg, { signal })
      : bot.sendGroupMessage(Number(id), seg, { signal });
  }

  // v1 失败记账：超时 ≠ 失败（消息可能已送达，记失败会触发状态机补发 → 重复）。
  function recordSendFailureV1(key, error) {
    if (isTimeoutError(error)) {
      log(`QQ 发送超时 (${key})，结果未知，按可能已送达处理（不补发）:`, error?.message ?? error);
    } else {
      lastSendFailed.set(key, true);
      log(`QQ 发送失败 (${key}):`, error?.message ?? error);
    }
  }

  // 随机间隔挑选（burst 与 v2 auto 共用）：以 longProb 概率选长间隔，制造错落感。
  function pickGap(min, max, longProb, longMin, longMax) {
    const useLong = longProb > 0 && Math.random() < longProb;
    return useLong ? randInt(longMin, longMax) : randInt(min, max);
  }

  /**
   * 队列/守卫/超时/间隔的唯一实现。
   * opts.transport(item, signal, index) —— 传输适配器；
   * opts.gaps[i] —— 第 i 条发出后等 gaps[i] ms（undefined = 不等）；
   * opts.onItemError(error, item) —— 失败回调（v1 记账，v2 收集后抛错）。
   * 返回 { chain, sent }：chain 为本会话队列尾，sent 为成功发出的条目（按序）。
   */
  function enqueueSendItems(key, items, opts) {
    const assertSendAllowed = captureSendGuard(key);
    const sent = [];
    let chain = chainFor(key);
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const gap = opts.gaps?.[i];
      chain = chain
        .then(async () => {
          if (gap != null) opts.itemStartedAt = Date.now();
          assertSendAllowed();
          await withTimeout((signal) => opts.transport(item, signal, i), SEND_TIMEOUT_MS, `QQ发送 ${key}`);
          sent.push(item);
          opts.onItemSent?.(item, i);
        })
        .catch((error) => { opts.onItemError(error, item); });
      if (gap != null) chain = chain.then(() => {
        // 网络往返本身也是拟人间隔的一部分，不能 transport 2s 后再全额等待 3s。
        const elapsed = Math.max(0, Date.now() - (opts.itemStartedAt ?? Date.now()));
        return sleep(Math.max(0, gap - elapsed));
      });
    }
    return { chain: sealChain(key, chain), sent };
  }

  function sendToQQ(key, msg) {
    const safeMsg = redactKnownTokensOnly(msg);
    const parts = splitForQQ(safeMsg);
    lastSendFailed.delete(key);
    // 消息级去重**故意不做**：sendToQQ 是在「入队时」跑的，队列被 sleep 压住时
    // 时间窗会提前过期（漏判）；发送失败也照样算「发过」（误判 → 真回复被静默吞掉）。
    // 重复的判据统一放在批次级 trySpeakV2()（v5 发言配额），见该函数注释。
    const { chain } = enqueueSendItems(key, parts, {
      transport: (part, signal) => sdkSendText(key, part, signal),
      gaps: parts.map(() => cfg.sendDelayMs), // 每段后都等固定间隔（含最后一段），保持原语义
      onItemError: (error) => recordSendFailureV1(key, error),
    });
    return chain;
  }

  /** 上一批发往该会话的消息是否全部成功。 */
  function lastSendSucceeded(key) {
    return lastSendFailed.get(key) !== true;
  }

  // ── 真人式分条发送 ──────────────────────────────────────────────────────
  function singleLineForQQ(s) {
    return String(s ?? '')
      .replace(/\s*\n\s*/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  // 超长段落：先按次要标点拆，再按字符硬拆，保证不丢内容、不退回单条长消息。
  // URL 会被当作不可拆分的原子，避免把 https://... 这种整条网页地址拆断。
  function splitLongSegment(segment, max) {
    const s = String(segment ?? '').trim();
    if (!s) return [];
    const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 500;
    if (s.length <= safeMax) return [s];

    const urlRe = /https?:\/\/[^\s，。；、]+/g;
    const urls = [];
    const masked = s.replace(urlRe, (m) => {
      urls.push(m);
      return `\u0000URL${urls.length - 1}\u0000`;
    });

    const raw = masked.split(/([，、；：,;:])/);
    const tokens = [];
    for (let i = 0; i < raw.length; i += 2) {
      tokens.push(((raw[i] ?? '') + (raw[i + 1] ?? '')).trim());
    }
    const out = [];
    let cur = '';
    // ⚠️ 占位符 \u0000URL<n>\u0000 必须是**不可切开的最小单位**。
    // 早先的实现对超长 token 直接按 safeMax 硬切，会把占位符拦腰截断
    // （如 "\u0000UR" + "L0\u0000"），后面的还原正则 \u0000URL(\d+)\u0000 就匹配不上 →
    // **URL 整条丢失 + 裸 NUL + 字面量 "URL0" 被发进 QQ 消息**（实测 13 个偏移里 5 个损坏）。
    // 这里改成按占位符边界切分，宁可某段略超 max 也绝不切碎占位符。
    const PLACEHOLDER_ANY = /\u0000URL\d+\u0000/;
    const PLACEHOLDER_ALL = /\u0000URL\d+\u0000/g;
    /** 把 token 切成 {text, isPlaceholder} 序列（占位符整体一块，绝不拆） */
    const splitByPlaceholder = (tok) => {
      const parts = [];
      let last = 0;
      let m;
      PLACEHOLDER_ALL.lastIndex = 0;
      while ((m = PLACEHOLDER_ALL.exec(tok)) !== null) {
        if (m.index > last) parts.push({ text: tok.slice(last, m.index), isPlaceholder: false });
        parts.push({ text: m[0], isPlaceholder: true });
        last = m.index + m[0].length;
      }
      if (last < tok.length) parts.push({ text: tok.slice(last), isPlaceholder: false });
      return parts;
    };
    for (const tok of tokens) {
      if (!tok) continue;
      if (tok.length > safeMax) {
        if (cur) { out.push(cur); cur = ''; }
        for (const piece of splitByPlaceholder(tok)) {
          // 占位符整块输出；普通文本仍按 safeMax 切
          if (piece.isPlaceholder) { out.push(piece.text); continue; }
          for (let i = 0; i < piece.text.length;) {
            let end = Math.min(i + safeMax, piece.text.length);
            // 绝不在代理对（emoji、部分生僻字）中间下刀：硬切会产生「半个 emoji」，
            // 两个孤立代理各自成为一条 QQ 消息、永远无法再拼回，群友看到的就是乱码方块。
            // 退一格把整个字符让给下一段；若退成空串就不退（safeMax 极小时），
            // 宁可硬切也要保证循环一定前进。逻辑内联在此，函数保持自包含
            // —— test-voice.mjs 会把这个函数的源码单独 eval 出来测。
            if (end < piece.text.length && end - i > 1) {
              const last = piece.text.charCodeAt(end - 1);
              if (last >= 0xd800 && last <= 0xdbff) end -= 1;
            }
            out.push(piece.text.slice(i, end));
            i += end > i ? end - i : safeMax;
          }
        }
      } else if (cur.length + tok.length <= safeMax) {
        cur += tok;
      } else {
        out.push(cur);
        cur = tok;
      }
    }
    if (cur) out.push(cur);

    return out
      .map((chunk) => chunk.replace(/\u0000URL(\d+)\u0000/g, (_, i) => urls[Number(i)] ?? ''))
      .filter(Boolean);
  }

  // 判断字符是否属于“中文汉字”范围，用于识别空格分句意图。
  // 注意：这里只认汉字，不认中文标点/全角符号，避免“你好， 世界”这种 AI 排版空格被误拆。
  function isCjkChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF)
    );
  }

  // 按“有意的空格”拆分：真人不会主动用空格，因此 AI 回复里的空格视为分条信号。
  // 空格两侧只要有一侧是中文/中文标点，就按分条处理（包括中英文/数字之间的空格）。
  // 注意：该逻辑只用于一代 reserved 的自动转发文本；二代 reserved2 不走这里，二代必须显式用数组分条。
  function splitByCjkSpaces(src) {
    const tokens = String(src ?? '').split(/\s+/).map((t) => t.trim()).filter(Boolean);
    if (tokens.length <= 1) return tokens;
    const groups = [];
    let cur = tokens[0];
    for (let i = 1; i < tokens.length; i++) {
      const prevLast = [...cur].pop() || '';
      const currFirst = [...tokens[i]][0] || '';
      // 空格两侧只要有一侧是汉字，就视为分条信号。
      if (isCjkChar(prevLast) || isCjkChar(currFirst)) {
        groups.push(cur);
        cur = tokens[i];
      } else {
        cur = cur + ' ' + tokens[i];
      }
    }
    if (cur) groups.push(cur);
    return groups;
  }

  // 新分句逻辑：分句权交给 AI。
  // AI 用空格表示“这里要分成下一条消息”，桥接按空格拆条；
  // 不想分条时用标点连接、不加空格即可。单条消息只做 maxReplyChars（默认 500 字）安全硬拆。
  function planSocialTimeline(text, socialCfg) {
    const src = String(text ?? '').replace(/\r\n/g, '\n').trim();
    const rawMaxChars = Number(socialCfg?.maxReplyChars ?? 500);
    const maxChars = Number.isFinite(rawMaxChars) && rawMaxChars >= 1 ? Math.floor(rawMaxChars) : 500;
    const enabled = socialCfg?.burstEnabled !== false;
    if (!src) return { main: [], followUp: null };

    // 关闭分条：整条作为一条消息发送，只做安全硬拆
    if (!enabled) {
      return { main: splitLongSegment(src, maxChars).map(singleLineForQQ), followUp: null };
    }

    // 按空格（含换行）拆成候选消息；每个候选再按 maxChars 安全硬拆
    const parts = splitByCjkSpaces(src);
    if (parts.length <= 1) {
      return { main: splitLongSegment(parts[0] || src, maxChars).map(singleLineForQQ), followUp: null };
    }

    const main = [];
    for (const part of parts) {
      main.push(...splitLongSegment(part, maxChars).map(singleLineForQQ));
    }
    return { main: main.filter(Boolean), followUp: null };
  }

  // 分条发送：与本会话的文本/表情/语音共用同一条会话队列，严格顺序；条间随机间隔，
  // 有概率使用长间隔（错落感）；最后一条后不再 sleep。
  function sendBurstToQQ(key, messages, socialCfgOrMin, maybeMax) {
    let min, max, longProb = 0, longMin = 0, longMax = 0;
    if (typeof socialCfgOrMin === 'object' && socialCfgOrMin !== null) {
      const cfg = socialCfgOrMin;
      min = Math.max(0, Number(cfg.burstIntervalMinMs) || 1000);
      max = Math.max(min, Number(cfg.burstIntervalMaxMs) || min);
      longProb = Math.min(1, Math.max(0, Number(cfg.longGapProbability) || 0));
      longMin = Math.max(0, Number(cfg.longGapMinMs) || 8000);
      longMax = Math.max(longMin, Number(cfg.longGapMaxMs) || longMin);
    } else {
      min = Math.max(0, Number(socialCfgOrMin) || 0);
      max = Math.max(min, Number(maybeMax) || min);
    }

    const items = messages.map((m) => redactKnownTokensOnly(m));
    const gaps = [];
    for (let i = 0; i < items.length - 1; i++) gaps.push(pickGap(min, max, longProb, longMin, longMax));
    const { chain, sent } = enqueueSendItems(key, items, {
      transport: (item, signal) => sdkSendText(key, item, signal),
      gaps, // 最后一条后不再 sleep
      onItemError: (error) => recordSendFailureV1(key, error),
    });
    return chain.then(() => sent);
  }


  // ── 重发抑制 ───────────────────────────────────────────────────────────────
  //
  // 治的是什么：模型把 MCP 调用写成正文后，DSH 会在几秒后**再开一个 turn** 用真正的
  // tool-call 把同一段话又说一遍。桥接两条通道都忠实执行，用户就收到两遍。
  //
  // 演进史（每条都是实测定出来的，别再退回去）：
  //   v1 12s + 同通道豁免 → 13:59 漏了（同通道 5 秒内重发）
  //   v2 60s + 纯文本指纹 → 17:45/17:51/17:52 全漏：**模型重发时会改写措辞**！
  //      例：recover「这称号我记着了」 vs tool「这称号我收了」——语义相同、字面不同。
  //      **按文本判重复这条路本身就是错的。**
  //
  // v3（消息级同文本/跨通道）已整体退休：判据上移到批次级，现由 trySpeakV2（v5 发言配额）掌管。

  // ── 批次级去重（v4）──────────────────────────────────────────────────────
  // 每次「一整批回复」调用一次，**不要每条消息调**。
  // 判据来自 2026-10-31 全天 88 批 / 201 条真实发送的审计：
  //   重复配对 24 对 = recover→tool 21 对 + recover→recover 3 对，tool→tool 0 对。
  //   模型重发会改写措辞（相似度最低 0.50），所以只能靠「通道交替」这种结构特征。
// ── 发言配额 speakTicket（v5，2026-10-31 双代理审计后重写）──────────────────
  //
  // 取代此前所有基于「时间窗 + 文本相似度」的判据。这些都是实测推翻的：
  //   · 模型重发时会改写措辞（「这称号我记着了」vs「这称号我收了」，3-gram 相似度仅 0.286）
  //   · 重复间隔 3 秒到 48 秒不等（12/25/45 秒窗口全试过，每次都被新样本推翻）
  // 判据改成「这条发言属于哪一次唤醒」，与措辞、时间、通道全部无关：
  //   一次唤醒 = 一张 ticket。ticket 未使用时允许发言，用过之后**同一次唤醒内**
  //   任何再发言（跨 turn / 跨通道）一律拦下；同一 turn 内多次调用发送工具属于
  //   合法连发（模型分两条说），放行。
  //
  // 为什么能关掉主因 C1：桥接的「防遗忘提醒」走 deliverPrompt，**不发新 ticket**，
  // 所以它开出来的那一轮里模型再想发言，拿到的是已用掉的 ticket → 直接拦。
  // 只有「新用户消息到来」（lastUnreadSeq 增长）或创作型唤醒（闹钟/主动搭话/退场）
  // 才换新 ticket。
  const SPEAK_CREATIVE_REASONS = new Set(['timeout', 'phoneResume', 'proactiveCheck', 'activeExit', 'bootstrap']);

  



  /**
   * 跨 turn 重绑发言配额的最小间隔（毫秒）。
   *
   * 为什么要这个下限：turn 换了就重绑，等于每个 turn 送一次发言机会。
   * 正常情况下 turn 是"一次完整的 agent 循环"，跨 turn 意味着有新东西进来，
   * 重绑是对的；但如果哪天 turn 因为异常在秒级疯狂轮转，没有下限就会被当成
   * 无限免费额度刷屏。20s 足以挡住那种异常，又不影响正常对话（实测卡死那次
   * 从配额消费到首次被拦已经过了 195s）。
   */
  const TURN_REBIND_MIN_GAP_MS = 20 * 1000;



  

  async function onebotSend(kind, id, message, replyToMessageId, atUserId = null, via = 'tool', signal = null) {
    const segments = [];
    if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
      const rid = String(replyToMessageId).trim();
      if (!/^-?[1-9]\d*$/.test(rid)) throw new Error('replyToMessageId 必须是非零整数（消息 id 可能为负数）');
      segments.push({ type: 'reply', data: { id: rid } });
    }
    if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
      const at = String(atUserId).trim();
      // 只允许正整数 QQ 号，禁止 @all，避免被滥用成 @全体成员
      if (!/^\d+$/.test(at)) throw new Error('atUserId 必须是正整数 QQ 号，且不能为 all');
      segments.push({ type: 'at', data: { qq: at } });
    }
    const rawMessage = String(message ?? '');
    const sendKey = `${kind}:${id}`;
    // 消息级去重**故意不做**：入队时判会把「发送失败」也算成发过（误判 → 真回复被吞）。
    // 重复判据统一在批次级 trySpeakV2()（v5 发言配额）。见该函数注释。
    const hasKnownToken = [...KNOWN_AGENT_TOKENS].some((t) => t && rawMessage.includes(t));
    if (hasKnownToken) {
      log(`发送内容包含会话令牌，已阻止发送 (${kind}:${id})`);
      throw new Error('发送内容包含会话令牌，已阻止发送');
    }
    segments.push({ type: 'text', data: { text: escapeCqText(rawMessage) } });
    const action = kind === 'private' ? 'send_private_msg' : 'send_group_msg';
    const params = kind === 'private' ? { user_id: Number(id), message: segments } : { group_id: Number(id), message: segments };
    const httpUrl = String(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const res = await fetch(`${httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cfg.snowluma?.accessToken ? { authorization: `Bearer ${cfg.snowluma.accessToken}` } : {})
      },
      body: JSON.stringify(params),
      signal: signal ?? AbortSignal.timeout(15000)
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.status !== 'ok' || body.retcode !== 0) {
      const hint = res.status === 426 ? '（HTTP 426：snowluma.httpUrl 可能指向了 WebSocket 端口，请检查 config.json 的 snowluma.httpUrl 是否为 OneBot HTTP API 地址）' : '';
      throw new Error(`OneBot ${action} 失败: ${body.wording || body.retcode || res.status}${hint}`);
    }
    // 不再在这里写批次窗口：批次配额的起点必须由 trySpeakV2 独立掌管，
    // 否则「逐条刷新」会让窗口起点变成最后一条发出的时刻（审计指出的 v4 缺陷）。
    if (kind === 'group') peerCoordinator.noteSelfGroupSend(sendKey, 1);
    return body.data;
  }

  // ── 图片/表情字节解析、视觉内联降采样与文件读取（已抽至 ./core/media-reader.js） ──
  const MAX_MEDIA_STORE_PER_KEY = 500; // 每个会话最多缓存多少条消息的媒体元数据，防止无限增长

  // 入站消息去重（2026-11-11）：SnowLuma 的 WS 重连/token 自愈窗口可能把同一条消息
  // 投递两次，而 appendSocialV2Message 无条件 seq+1 —— 重复入档会双唤醒、重复接话。
  // 在唯一入口 handleIncoming 顶部按 self_id:message_id 判重（message_id 按账号唯一，
  // 可为负数）。有界 Map，插入序淘汰；不做持久化：OneBot 重连不回放历史，
  // 风险窗口只在进程内重连，重启后旧 id 自然失效。
  const SEEN_INBOUND_CAP = 4096;
  const seenInboundMessages = new Map(); // "selfId:messageId" -> true
  function isDuplicateInbound(event) {
    const mid = event?.message_id ?? event?.msg_id ?? event?.message_seq;
    if (mid == null || mid === '') return false; // 无 id 的事件无法可靠判重，放行
    const dedupKey = `${event.self_id ?? ''}:${mid}`;
    if (seenInboundMessages.has(dedupKey)) return true;
    seenInboundMessages.set(dedupKey, true);
    while (seenInboundMessages.size > SEEN_INBOUND_CAP) {
      const oldest = seenInboundMessages.keys().next().value;
      if (oldest === undefined) break;
      seenInboundMessages.delete(oldest);
    }
    return false;
  }

  const {
    visionInlineConfig,
    fetchOneBotImage,
    resolveMediaList,
    fetchMediaData,
    closeVisionDecoder,
    mediaHintFor,
    findMessageMedia,
    readMessageFile,
  } = createMediaReader({
    cfg,
    getBot: () => bot,
    log,
    getCurrentMode: () => currentMode,
    getSocialV2: () => socialV2,
    getSocialV2State,
    getMessageMediaStore: () => messageMediaStore,
    extractMediaFromSegments,
  });

  function clampGapV2(ms, sendCfg) {
    const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 300);
    const max = Math.max(min, Number.isFinite(Number(sendCfg.maxGapMs)) && Number(sendCfg.maxGapMs) > 0 ? Number(sendCfg.maxGapMs) : 6000);
    return Math.max(min, Math.min(max, Math.round(Number(ms) || min)));
  }

  function computeGapsV2(messages, gapMode, gapMs, gaps, sendCfg) {
    const delays = [];
    if (!messages || messages.length <= 1) return delays;
    const mode = gapMode === 'fixed' || gapMode === 'byLength' ? gapMode : 'auto';
    if (mode === 'fixed') {
      if (Array.isArray(gaps) && gaps.length >= messages.length - 1) {
        for (let i = 0; i < messages.length - 1; i++) delays.push(clampGapV2(gaps[i], sendCfg));
      } else {
        const g = clampGapV2(Number(gapMs) || Number(sendCfg.burstIntervalMinMs) || 1000, sendCfg);
        for (let i = 0; i < messages.length - 1; i++) delays.push(g);
      }
    } else if (mode === 'byLength') {
      const base = Number(sendCfg.gapBaseMs) || 800;
      const perChar = Number(sendCfg.gapPerCharMs) || 20;
      for (let i = 0; i < messages.length - 1; i++) {
        const chars = Math.max(1, String(messages[i] || '').length);
        delays.push(clampGapV2(base + chars * perChar, sendCfg));
      }
    } else {
      const longProb = Math.min(1, Math.max(0, Number(sendCfg.longGapProbability) || 0));
      const min = Math.max(100, Number(sendCfg.burstIntervalMinMs) || 1000);
      const max = Math.max(100, Number(sendCfg.burstIntervalMaxMs) || 3000);
      const longMin = Math.max(100, Number(sendCfg.longGapMinMs) || 3000);
      const longMax = Math.max(100, Number(sendCfg.longGapMaxMs) || 6000);
      for (let i = 0; i < messages.length - 1; i++) {
        delays.push(clampGapV2(pickGap(min, max, longProb, longMin, longMax), sendCfg));
      }
    }
    return delays;
  }

  function sendMessagesV2(key, messages, delays, replyToMessageId, atUserId = null) {
    // 批次级去重：整批判一次（工具通道）。判为重复就整批不发。
    const claim = trySpeakV2(key, 'tool');
    if (!claim.ok) {
      log(`↻ 抑制整批重发（${claim.why}，${(claim.dt / 1000).toFixed(1)}s，${key}，经 tool）：${String(messages?.[0] ?? '').slice(0, 30).replace(/\n/g, ' ')}…`);
      appendActivity(`${key} 抑制整批重发（${claim.why}，经 tool）`);
      return Promise.resolve([]);
    }
    const [kind, id] = key.split(':');
    const failed = [];
    const { chain, sent } = enqueueSendItems(key, messages, {
      // reply/at 只挂在第一条（原语义）；signal 由统一核心的 withTimeout 传入
      transport: (msg, signal, i) => onebotSend(kind, id, msg, i === 0 ? replyToMessageId : null, i === 0 ? atUserId : null, 'tool', signal),
      gaps: delays,
      onItemError: (error) => {
        log(`QQ 发送失败 (${key}):`, error?.message ?? error);
        failed.push(error);
      },
    });
    return chain.then(() => {
      if (failed.length > 0) {
        // 超时的条目可能已送达：明确告知模型不要盲目重发（重发=用户收到两遍）。
        const timeouts = failed.filter(isTimeoutError).length;
        const hint = timeouts > 0 ? `；其中 ${timeouts} 条超时（可能已送达，请勿直接重发，先用 qq_get_recent_messages 核对）` : '';
        const err = new Error(`QQ 发送失败 ${failed.length}/${messages.length} 条：${failed[0]?.message ?? '未知错误'}${hint}`);
        err.sent = sent.slice();
        throw err;
      }
      return sent;
    });
  }

  // 审计范围：closed-agent 仅对 owner 私聊跳过；其余模式/会话一律审计
  function shouldAuditKey(key) {
    if (currentMode === 'closed-agent') {
      return !(key === `private:${String(cfg.ownerQQ ?? '')}`);
    }
    return true;
  }

  // 入队校验无法约束排队等待期间的权限变化，每条消息临近实际发送时再次校验。
  function captureSendGuard(key) {
    const policy = sessionPolicy(key);
    const sessionId = state.sessions[key];
    return () => {
      if (!isSessionAllowedInCurrentMode(key) || policy !== sessionPolicy(key)
          || (sessionId && state.sessions[key] !== sessionId)) {
        throw new Error('发送已取消：会话、模式或白名单已变化');
      }
    };
  }

  // 静默模式：除 owner 私聊外，不发送任何在途 AI 回复。
  function shouldBlockSilentReply(key) {
    const roleState = readRoleState();
    return roleState.mode === 'silent' && key !== `private:${String(cfg.ownerQQ ?? '')}`;
  }

  // 拦截提示文案：owner 私聊里说「已通知管理员」等于通知自己（ownerQQ 本人），
  // 那是给群聊写的句子。这里按会话分流，私聊直说人话。
  function interceptNotice(key, hasKnownToken) {
    const why = hasKnownToken ? '会话令牌' : '本机路径或凭据';
    if (key === `private:${String(cfg.ownerQQ ?? '')}`) {
      return `⚠️ 这条没发出去：内容里带了${why}。要看原文跟我说，我脱敏后再发。`;
    }
    return '⚠️ 本条回复因疑似包含敏感信息（路径/凭据/会话令牌）被安全策略拦截，已记录并通知管理员。';
  }

  // 统一出站消息：先完整文本审计，再发送。返回是否真的发出。
  async function auditAndSend(key, text) {
    const raw = String(text ?? '');
    // 文本化工具调用（仅 reserved2 模式）：不发给 QQ。能从中捞回原话就照发，捞不到只记日志。
    if (currentMode === 'reserved2' && looksLikeTextifiedToolCall(raw)) {
      const recovered = recoverTextifiedMessages(raw);
      log(`⚠️ 文本化工具调用已拦截（MCP 未返回）(${key})${recovered.length ? `，捞回 ${recovered.length} 条正文` : ''}`);
      appendActivity(`${key} 文本化工具调用已拦截${recovered.length ? `（捞回 ${recovered.length} 条）` : ''}`);
      let sent = false;
      // 捞回 0 条：可能是把「收尾/记账类工具」写成了正文（等于没执行）→ 代它执行一次
      if (!recovered.length) {
        const rp = await replayTextifiedNonSendCall(key, raw);
        if (rp.ok) {
          log(`↺ 文本化非发送工具已代执行：${rp.tool} (${key})`);
          appendActivity(`${key} 文本化非发送工具已代执行：${rp.tool}`);
        } else if (rp.tool || rp.why !== 'no-tool-name') {
          log(`↺ 文本化非发送工具未代执行（${rp.why}）：${rp.tool || '未知'} (${key})`);
        }
      }
      if (recovered.length && (shouldBlockSilentReply(key) || socialV2.paused)) {
        log(`   ↳ 静默或暂停状态，丢弃捞回的 ${recovered.length} 条正文 (${key})`);
        return false;
      }
      let toSend = recovered;
      if (toSend.length) {
        const stLim = getSocialV2State(key);
        const sendCfgLim = cfg.socialV2?.send ?? {};
        const nowLim = Date.now();
        const maxPerMinute = Number(sendCfgLim.maxSendPerMinute) || 0;
        const maxPerHour = Number(sendCfgLim.maxSendPerHour) || 0;
        const recentMin = (stLim.sendTimes || []).filter((t) => nowLim - t < 60000).length;
        const recentHr = (stLim.sendTimes || []).filter((t) => nowLim - t < 3600000).length;
        if ((maxPerMinute > 0 && recentMin >= maxPerMinute) || (maxPerHour > 0 && recentHr >= maxPerHour)) {
          log(`   ↳ 频率上限已满，丢弃捞回的 ${toSend.length} 条正文 (${key})`);
          return false;
        }
        if (key.startsWith('group:') && peerCoordinator?.canSendInGroup) {
          const pc = peerCoordinator.canSendInGroup(key, toSend.length);
          if (!pc.allowed) {
            if ((pc.remaining ?? 0) > 0) toSend = toSend.slice(0, pc.remaining);
            else {
              log(`   ↳ 双 Bot 互聊熔断，丢弃捞回的 ${toSend.length} 条正文 (${key})`);
              return false;
            }
          }
        }
      }
      const claim = toSend.length ? trySpeakV2(key, 'recover') : { ok: true };
      if (!claim.ok) {
        log(`↻ 抑制整批重发（${claim.why}，${(claim.dt / 1000).toFixed(1)}s，${key}，经 recover）：${String(toSend[0] ?? '').slice(0, 30).replace(/\n/g, ' ')}…`);
        appendActivity(`${key} 抑制整批重发（${claim.why}，经 recover）`);
        return false;
      }
      const sentPieces2 = [];
      for (const piece of toSend) {
        if (shouldAuditKey(key) && (SENSITIVE_RE.test(piece) || containsKnownAgentToken(piece))) {
          log(`   ↳ 捞回的正文仍含敏感信息，丢弃 (${key})`);
          continue;
        }
        await sendToQQ(key, piece);
        sent = true;
        sentPieces2.push(piece);
      }
      // 同 turn/end 路径：捞回要计入「已发言」，否则状态里这轮是零动作
      if (sentPieces2.length) {
        try {
          recordSentMessagesV2(key, sentPieces2);
          const stA = getSocialV2State(key);
          const nowA = Date.now();
          stA.lastAiReplyAt = nowA;
          stA.lastActionAt = nowA;
          stA.wakeConfig.noActionCount = 0;
          if (!Array.isArray(stA.sendTimes)) stA.sendTimes = [];
          for (let si = 0; si < sentPieces2.length; si++) stA.sendTimes.push(nowA);
          if (stA.sendTimes.length > 500) stA.sendTimes = stA.sendTimes.slice(-500);
          scheduleSocialV2StateSave();
        } catch { /* 状态写入失败不影响已发出的消息 */ }
      }
      return sent;
    }
    const hasKnownToken = containsKnownAgentToken(raw);
    if (shouldAuditKey(key) && (SENSITIVE_RE.test(raw) || hasKnownToken)) {
      log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
      appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
      if (cfg.security?.interceptNotify !== false) {
        await sendToQQ(key, interceptNotice(key, hasKnownToken));
      }
      return false;
    }
    await sendToQQ(key, raw);
    return true;
  }

  // 会话模型应用去重：每个 DSH 会话在本进程内只 selectModel 一次；
  // 控制台热切换思考强度时递增 modelSelectionEpoch，使旧记录失效并在下一条消息重新应用。
  // 四种 QQ 模式共用 DSH 会话，统一强制使用多模态模型 DeepSeek-V41-Flash（id: deepseek-flash）；
  // 它同时支持 text/image 输入，取代已下线的 deepseek-v4-flash-vision-exp。
  const modelAppliedSessions = new Map(); // sessionId -> 已应用的 modelSelectionEpoch
  const lastModelApply = {
    ok: null,
    requestedProvider: null,
    requestedModel: null,
    appliedProvider: null,
    appliedModel: null,
    reasoningEffort: null,
    error: null,
    at: null,
    sessionId: null,
  };

  function persistDshChannelV2(provider, model) {
    cfg.dsh = { ...(cfg.dsh ?? {}), provider, model };
    try {
      const file = readConfigObject(CONFIG_FILE);
      file.dsh = { ...(file.dsh ?? {}), provider, model };
      atomicWriteJson(CONFIG_FILE, file);
    } catch (error) {
      log(`[fallback] ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
  }

  // 通道降级链、探针退避与失败归因逻辑已抽至 ./core/fallback-channel.js。
  const fallbackController = createFallbackChannelController({
    cfg,
    persistDshChannelV2,
    bumpModelSelectionEpoch: () => {
      modelSelectionEpoch += 1;   // 让下一条消息重新 selectModel
      modelAppliedSessions.clear();
    },
    log,
  });
  const {
    clearProbeBackoffV2,
    rotateFallbackV2,
    noteChannelFailureV2,
    probePrimaryChannelV2,
  } = fallbackController;

  // 返回 'applied' | 'not-found' | 'failed'。
  // 'not-found' 表示 DSH 侧会话已经不存在（DSH 重启、异常退出、归档竞态），
  // 本地映射已失效，调用方必须退役重建，否则每条消息都会对着一个不存在的会话重试。
  async function ensureChatModel(sessionId) {
    if (modelAppliedSessions.get(sessionId) === modelSelectionEpoch) return 'applied';
    let lastError = null;
    // 最多经历两个通道：当前通道不可用时降级一次，然后用新通道重试本轮。
    for (let round = 0; round < 2; round += 1) {
      const provider = String(cfg.dsh?.provider || 'deepseek-official');
      const model = String(cfg.dsh?.model || 'deepseek-flash');
      // [2026-10-22] 按 provider 取 effort：toggle-provider 必须用 'on'（它拒绝 high），
      // 其余通道用全局档位（high）。注意 provider 是每轮循环重新读取的，
      // 所以降级换通道时 effort 会自动跟着换，不会把 toggle-provider 的 on 带给别人。
      const effort = effortForProviderV2(cfg, provider);
      let roundError = null;
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          const result = unwrap(await api.sessions.selectModel({ sessionId, provider, model, reasoningEffort: effort }), 'session.selectModel');
          modelAppliedSessions.set(sessionId, modelSelectionEpoch);
          lastModelApply.ok = true;
          lastModelApply.requestedProvider = provider;
          lastModelApply.requestedModel = model;
          lastModelApply.appliedProvider = result.selected.provider;
          lastModelApply.appliedModel = result.selected.model;
          lastModelApply.reasoningEffort = result.selected.reasoningEffort ?? effort;
          lastModelApply.error = null;
          lastModelApply.at = Date.now();
          lastModelApply.sessionId = sessionId;
          log(`已设置会话模型 ${sessionId} -> ${result.selected.provider}/${result.selected.model} (${result.selected.reasoningEffort ?? '默认'})`);
          return 'applied';
        } catch (error) {
          roundError = error;
          lastError = error;
          log(`设置会话模型失败 ${sessionId}（第 ${attempt}/2 次）: ${error?.message ?? error}`);
          if (attempt < 2) await sleep(1000);
        }
      }
      const roundMsg = String(roundError?.message ?? roundError ?? '');
      if (/not[- ]?found/i.test(roundMsg)) {
        // 终态失败：记下 epoch，避免退役前（或退役失败时）被反复重试刷屏。
        modelAppliedSessions.set(sessionId, modelSelectionEpoch);
        return 'not-found';
      }
      // 通道本身不可用（限流/额度）→ 降级后用新通道再试一轮
      if (round === 0 && looksLikeChannelFailureV2(roundMsg) && rotateFallbackV2('设置会话模型失败', roundMsg)) continue;
      break;
    }
    lastModelApply.ok = false;
    lastModelApply.requestedProvider = String(cfg.dsh?.provider || '');
    lastModelApply.requestedModel = String(cfg.dsh?.model || '');
    lastModelApply.reasoningEffort = effortForProviderV2(cfg, lastModelApply.requestedProvider);
    lastModelApply.error = String(lastError?.message ?? lastError ?? 'unknown');
    lastModelApply.at = Date.now();
    lastModelApply.sessionId = sessionId;
    return 'failed';
  }

  async function ensureSession(key) {
    const epoch = sessionEpoch;
    const policy = sessionPolicy(key);
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    const slot = sharedSlotFor(key);
    const existing = state.sessions[key];
    if (existing) {
      // reset/清空工作区期间旧映射可能尚未清理；发现代际不匹配必须丢弃旧会话，防止复活。
      if (!isCurrentSession(key, existing)) {
        retireSession(key);
      } else {
        const applied = await ensureChatModel(existing);
        // DSH 侧会话已不存在（DSH 重启、异常退出、归档竞态）：本地映射已经失效，
        // 必须退役并重建，否则每条消息都会对着一个不存在的会话重试 selectModel。
        if (applied === 'not-found') {
          log(`会话 ${key} 在 DSH 侧已不存在，退役本地映射并在本次调用中重建`);
          for (const k of keysSharingSession(existing)) retireSession(k);
        } else {
          if (epoch !== sessionEpoch || !isCurrentSession(key, existing)) throw new Error('会话创建期间已重置或权限已变化');
          return existing;
        }
      }
    }
    if (cfg.sharedSession === true && currentMode !== 'closed-agent') {
      for (const [otherKey, otherSid] of Object.entries(state.sessions)) {
        if (!otherSid || otherKey === key) continue;
        if (!isCurrentSession(otherKey, otherSid) || sessionPolicy(otherKey) !== policy) continue;
        const applied = await ensureChatModel(otherSid);
        if (applied === 'not-found') {
          log(`共享会话 ${otherKey} -> ${otherSid} 在 DSH 侧已不存在，清理关联映射`);
          for (const k of keysSharingSession(otherSid)) retireSession(k);
          continue;
        }
        if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
          throw new Error('会话绑定期间已重置或权限已变化');
        }
        state.sessions[key] = otherSid;
        state.sessionPolicies[key] = policy;
        if (!reverse.has(otherSid)) reverse.set(otherSid, key);
        api.events.follow(otherSid);
        saveState();
        log(`会话 ${key} 复用共享 DSH 会话 ${otherSid}（来自 ${otherKey}）`);
        return otherSid;
      }
    }
    if (sessionPromises.has(slot)) {
      const sid = await sessionPromises.get(slot);
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        throw new Error('会话创建期间已重置或权限已变化');
      }
      if (state.sessions[key] !== sid) {
        state.sessions[key] = sid;
        state.sessionPolicies[key] = policy;
        if (!reverse.has(sid)) reverse.set(sid, key);
        saveState();
        log(`会话 ${key} 加入共享 DSH 会话 ${sid}`);
      }
      return sid;
    }
    const promise = (async () => {
      const dir = cfg.sessionCwd ? String(cfg.sessionCwd) : path.join(STATE_DIR, 'agents');
      fs.mkdirSync(dir, { recursive: true });
      let sessionId;
      let lastError = null;
      const preset = modePreset(key, currentMode, cfg);
      // 非 closed-agent（chat / reserved / reserved2，会话可能属于 QQ 群）必须 fail-closed：
      // 拿不到 qq-chat* 就拒绝建会话，绝不让 DSH 用默认 preset（standard）顶上——那会把
      // bash/文件读写等本地工具暴露给 QQ 群里的任何人（见 RULES.md「无本地工具」）。
      // closed-agent 仅 owner 私聊、本来就用完整工具面，回退不构成提权。
      const strictPreset = currentMode !== 'closed-agent';
      if (strictPreset && !preset) {
        const wanted = currentMode === 'reserved2' ? (cfg.socialV2?.agentPreset || cfg.agentPreset) : cfg.agentPreset;
        throw new Error(`拒绝为 ${key} 创建会话：模式 ${currentMode} 需要 preset "${wanted}"，但它不在 DSH 可用清单中（${dshPresetIds.join(', ') || '未知'}）。回退到 DSH 默认 preset 会把本地工具暴露给 QQ 群；请先运行 node scripts/setup-dsh.mjs 并重启 DSH。`);
      }
      // 归组：所有 QQ 会话挂到同一个 workspace（幂等创建），GUI 里不再散落「未分组」
      // 创建顺序有安全含义：
      //   1) workspace + agentPreset —— 正常路径；
      //   2) workspace 无 preset     —— 仅 closed-agent 允许的降级（那里本就是完整工具面）；
      //      群聊模式绝不走这一步：DSH 会给「无 preset 会话」套上默认 preset（standard）。
      for (const withPreset of strictPreset ? [true] : [true, false]) {
        try {
          const wsValue = unwrap(await api.workspace.create({ path: dir }), 'workspace.create');
          if (wsValue.created && cfg.workspaceTitle) {
            await api.workspace.rename({ workspaceId: wsValue.workspace.workspaceId, title: cfg.workspaceTitle });
          }
          const params = { workspaceId: wsValue.workspace.workspaceId };
          if (withPreset && preset) params.agentPreset = preset;
          const value = unwrap(await api.sessions.create(params), 'session.create');
          sessionId = value.sessionId;
          if (withPreset && preset) {
            log(`会话 ${key} 已挂载 preset ${preset}`);
          } else if (preset) {
            log(`⚠️ 会话 ${key} 未能挂载 preset ${preset}（${lastError?.message ?? '未知原因'}），已降级为无 preset 会话；请检查 ~/.dsh/.agent-presets/${preset} 后重启 DSH`);
          }
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (!sessionId) {
        throw new Error(`无法为 ${key} 创建 DSH 会话（模式 ${currentMode}，preset ${preset ?? '无'}）：${lastError?.message ?? '未知原因'}。已拒绝退化为 DSH 默认 preset 会话——那会把本地工具暴露给 QQ 群。`);
      }
      // 新版 DSH 事件流需要显式 follow 该会话，否则收不到 turn 事件。
      api.events.follow(sessionId);
      // reset/清空工作区期间创建完成：丢弃，防止旧会话复活
      if (epoch !== sessionEpoch || policy !== sessionPolicy(key) || !isSessionAllowedInCurrentMode(key)) {
        log(`会话创建期间发生 reset，丢弃 ${key} 的新会话（${sessionId}）`);
        try { await api.workspace.archiveSession({ sessionId }); } catch (error) { log(`⚠️ 归档被丢弃的新会话失败 ${sessionId}：${error?.message ?? error}；请在 DSH 检查`); }
        throw new Error('会话创建期间已重置，丢弃新会话');
      }
      state.sessions[key] = sessionId;
      state.sessionPolicies[key] = policy;
      reverse.set(sessionId, key);
      saveState();
      await ensureChatModel(sessionId);
      if (epoch !== sessionEpoch || !isCurrentSession(key, sessionId)) {
        if (state.sessions[key] === sessionId) retireSession(key);
        throw new Error('会话创建期间已重置或权限已变化');
      }
      log(`新会话 ${key} -> ${sessionId}（模式 ${currentMode}，preset: ${modePreset(key, currentMode, cfg) ?? '默认'}）`);
      return sessionId;
    })();
    sessionPromises.set(slot, promise);
    try {
      return await promise;
    } finally {
      // 只有仍持有该条目的 promise 才删除，避免旧 promise 误删 reset 后新建的 promise。
      if (sessionPromises.get(slot) === promise) sessionPromises.delete(slot);
    }
  }

  // ── 仿真群友社交引擎（仿真模式，内部标识 reserved） ────────────────────────
  const randInt = (min, max) => {
    if (min > max) [min, max] = [max, min];
    return Math.floor(min + Math.random() * (max - min + 1));
  };
  let selfNickname = 'deepseek'; // 机器人昵称（启动时从网关获取，识别"被提到"用）
  let selfQQId = ''; // 机器人真实 QQ 号（由 getLoginInfo 刷新，供双 Bot 协同使用）
  const SILENT_TURN_TIMEOUT_MS = 300000; // 摘要静默名额 5 分钟未消费则作废，避免吞掉后续正常回复
  const social = {
    states: new Map(),             // key -> { phase: 'idle'|'active'|'probing'|'exiting', lastCheckAt, nextCheckAt, lastActiveMessageAt, activeEnteredAt, activeDeadlineAt, activeExitAt, probeDeadline }
    recentMessages: new Map(),     // key -> [{sender, text, time}]（最近消息窗口，AI 的"持续感知"）
    pendingSummaries: new Map(),   // key -> { items: [{sender, text, time}], since }（观望期未参与消息）
    silentContext: new Map(),      // key -> [{sender, text, time}]：选择性沉默但"已看到未回应"的消息，下次投递时带给模型
    loopTimer: null,
    silentTurns: new Map(),        // sessionId -> { id, ts }[]：待静默的摘要 turn 队列（FIFO + 超时回收）
    pendingTimers: new Map(),      // key -> Set<timerId>：社交排程中尚未触发的定时器
    exitingSessions: new Set()     // sessionId：当前正在等待“活跃超时退场”发言完成的 DSH 会话
  };

  // ── 二代仿真模式（reserved2）运行时状态与唤醒配置 ────────────────────────
  const socialV2 = {
    conversations: new Map(), // key -> state
    paused: false, // 控制台可暂停整个二代 AI 活动（停止唤醒/等待）
  };

  // 一代/普通模式的图片/表情元数据存储：key -> Map<messageId/seq, media[]>
  // 二代模式则直接存在 socialV2 会话的 recentMessages/unread 消息对象上。
  const messageMediaStore = new Map();
  // 二代会话见过的 forward id（有界，避免 recentMessages 滚动淘汰后无法读取刚见过的转发）
  const seenForwardIds = new Map(); 

  





  // 沉睡前强制观察窗口：防止 AI 聊两句就立刻潜水。
  // 新规则：每次设置潜水/下一次唤醒前，AI 必须先进入一次“沉睡前观察”（qq_wait_for_messages(timeoutMs=preSleepWaitMs)）。
  // - 观察期间没人说话 → 可以设置唤醒并沉睡（preSleepWaitSatisfiedAt）。
  // - 观察期间有人发了新消息 → 等待工具会把新消息带回给 AI（preSleepWaitObservedAt）；
  //   AI 看过新消息后若判断没必要参与，可以直接沉睡；若参与了（发送/拍一拍），则下次想睡需重新观察。
  const EXPLICIT_END_RE = /(?:不聊了|不说了|晚安|睡了|先睡了|下了|先下了|拜拜|再见|走了|先走|撤了|去忙|忙了|下次再聊|下次聊|散了吧|结束|就到这|先这样|就这样吧|886|88|睡觉了|下班了|去洗澡|去吃饭了)/i;

  

  

  

  



  

  

  

  

  



  

  

  const peerCoordinator = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => selfQQId || bot?.selfId || cfg.snowluma?.selfQQ || '',
    scheduleWake: (k, r, opts) => scheduleWakeV2(k, r, opts),
    onRoundReset: (k) => clearStaleGroupWakesV2(k, { clearHumanToo: false }),
    onWaitForFirst: (k) => clearStaleGroupWakesV2(k, { clearHumanToo: true }),
    log
  });

  // social-v2 引擎依赖注入（2026-11-12）：必须先于 loadSocialV2State()。
  // init 点之后声明的常量用惰性 getter，避免 TDZ。
  initSocialV2({
    EXPLICIT_END_RE,
    SOCIAL_V2_FILE,
    SPEAK_CREATIVE_REASONS,
    TURN_REBIND_MIN_GAP_MS,
    appendActivity,
    atomicWriteJson,
    canonicalV2Key,
    cfg,
    collectors,
    convertExampleSpacesToComma,
    deliverPrompt,
    isDirectedAtAi,
    isSessionAllowedInCurrentMode,
    isStallRetryExempt,
    keysSharingSession,
    log,
    markReadCalledKeys,
    mediaHintFor: (...args) => mediaHintFor(...args),
    messageMediaStore,
    mood,
    onMemoryRawEvent: (ev) => memoryRawLogger.append(ev),
    getActiveEphemeralItems: () => activeMemory.getSnapshot()?.ephemeral?.items || [],
    noteChannelFailureV2,
    pendingWakeArmedAt,
    pendingWakeKeys,
    pendingWakeLeaseTimers,
    peerCoordinator,
    phoneTaskSessions,
    promptQueues,
    readJsonSafe,
    readRoleState,
    redactKnownTokensOnly,
    rememberAgentToken,
    resolveReplyInfo,
    reverse,
    roleHintForMode,
    seenForwardIds,
    sharedSlotFor,
    social,
    socialV2,
    v2CurrentTurnBySession,
    v2ToolEnabled,
    v2TurnStartAt,
    wakeConfigMissCount,
    wakeConfigUpdatedKeys,
    get currentMode() { return currentMode; },
    set currentMode(v) { currentMode = v; },
    get lastMode() { return lastMode; },
    set lastMode(v) { lastMode = v; },
    get selfNickname() { return selfNickname; },
    set selfNickname(v) { selfNickname = v; },
    get state() { return state; },
    set state(v) { state = v; },
    get stickerEntries() { return stickerEntries; },
    set stickerEntries(v) { stickerEntries = v; },
    get visionInlineDisabled() { return visionInlineDisabled; },
    set visionInlineDisabled(v) { visionInlineDisabled = v; },
    get ORPHAN_COLLECTOR_MAX_MS() { return ORPHAN_COLLECTOR_MAX_MS; },
    get TURN_TRACK_MAX_MS() { return TURN_TRACK_MAX_MS; },
    get WAKE_PRIORITY() { return WAKE_PRIORITY; },
    get orphanCollectorSince() { return orphanCollectorSince; },
    get sleepDeadlineFiredAt() { return sleepDeadlineFiredAt; },
  });
  loadSocialV2State();

  function isSocialEnabled() {
    return currentMode === 'reserved' && cfg.social?.enabled !== false;
  }

  

  // 启动阶段的"明确与 AI 有关"：@ / 提到名字 / 必回关键词 / 管理员私聊
  function isDirectAddress(textContent, event, kind) {
    if (kind !== 'group') return true;
    const lower = String(textContent ?? '').toLowerCase();
    const selfId = String(event?.self_id ?? '');
    if (selfId && lower.includes('@' + selfId)) return true;
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  // 是否"直接针对 AI"的提问/挑战：提到 AI 相关词且带疑问/比较，或对"你"开火，或追问催促
  function isDirectedAtAi(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    const aiMention = /deepseek|claude|chatgpt|gpt|Bot-Alpha|Bot-Alpha|鲸鱼|d指导|d老师|d师傅|深度求索|\bds\b|ai|人工智障|机器人|模型/.test(lower);
    const challenge = /强|弱|行不行|能不能|会不会|是不是|一半|水平|垃圾|废物|白嫖|菜|不如|厉害|赢|输|比.*强|比.*弱/.test(lower);
    const question = /[?？吗呢吧]|怎么|为什么|哪|谁/.test(lower);
    if (aiMention && (question || challenge)) return true;
    // "你/您" + 疑问/比较/挑战（放宽，避免漏掉"你有claude一半强吗"这类直接问）
    if (/(你|您).{0,10}(吗|呢|？|\?|怎么|是不是|能不能|行不行|有没有|有|没有|比|不如|强|弱|一半|厉害|垃圾|菜|赢|输)/.test(lower)) return true;
    if (/^(你|您)(是不是|行不行|能不能|会不会|觉得|有|没有)/.test(lower)) return true;
    // "你是...还是... / 你是...吗 / 你是...？"（如：你是人类还是ai、你是真人吗）
    if (/(你|您)是[^？?。！!]{0,14}(还是|或者|吗|么|？|\?)/.test(lower)) return true;
    // 追问/催促：AI 没回时的真人式催促
    if (/怎么不说话|人呢|回我|说话啊|理我|别装死|在不在|装死|说话/.test(lower)) return true;
    return false;
  }

  // 活跃期批量检测用的"必须回"判断：不依赖 event，只认昵称/关键词/直接针对 AI 的提问
  function isMustReplyText(textContent) {
    const lower = String(textContent ?? '').toLowerCase();
    if (selfNickname && (lower.includes('@' + selfNickname) || lower.includes(selfNickname))) return true;
    for (const kw of (cfg.social?.mustReplyKeywords ?? [])) {
      if (lower.includes(String(kw).toLowerCase())) return true;
    }
    if (isDirectedAtAi(textContent)) return true;
    return false;
  }

  function appendRecentMessage(key, sender, textContent, plainText, quoteTargetIsSelf = false, isOwner = false, media = [], messageRef = '') {
    if (!social.recentMessages.has(key)) social.recentMessages.set(key, []);
    const arr = social.recentMessages.get(key);
    arr.push({
      sender,
      text: truncateText(String(textContent), 200),
      plain: truncateText(String(plainText ?? textContent), 200),
      quoteTargetIsSelf: !!quoteTargetIsSelf,
      isOwner: !!isOwner,
      media: Array.isArray(media) ? media : [],
      messageId: messageRef ? String(messageRef) : '',
      hasMedia: Array.isArray(media) && media.length > 0,
      time: Date.now()
    });
    const cap = Math.max(50, Number(cfg.social?.contextWindow ?? 15) * 2);
    while (arr.length > cap) arr.shift();
  }

  function appendSummary(key, sender, textContent, plainText, isOwner = false, media = [], messageRef = '') {
    if (!social.pendingSummaries.has(key)) {
      social.pendingSummaries.set(key, { items: [], since: Date.now() });
    }
    const entry = social.pendingSummaries.get(key);
    entry.items.push({ sender, text: truncateText(String(textContent), 200), plain: truncateText(String(plainText ?? textContent), 200), isOwner: !!isOwner, media: Array.isArray(media) ? media : [], messageId: messageRef ? String(messageRef) : '', hasMedia: Array.isArray(media) && media.length > 0, time: Date.now() });
    if (entry.items.length > 60) entry.items.shift();
  }

  function buildContextBlock(key) {
    const ctx = (social.recentMessages.get(key) ?? []).slice(-Number(cfg.social?.contextWindow ?? 15));
    return ctx.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media)}`).join('\n') || '（无）';
  }

  // 触发进入活跃（启动阶段 → 活跃阶段）
  function enterActive(key) {
    const now = Date.now();
    const st = socialState(key);
    st.phase = 'active';
    st.lastCheckAt = now;
    st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
    st.lastActiveMessageAt = now;
    st.activeEnteredAt = now;
    st.probeDeadline = 0;
    // 从进入活跃那一刻起，随机一个“最长活跃持续时间”；到点后主动收尾退场（当前仅群聊启用）
    if (key.startsWith('group:') && cfg.social?.activeDurationEnabled !== false) {
      st.activeDeadlineAt = now + randInt(
        Number(cfg.social?.activeDurationMinMs ?? 15 * 60 * 1000),
        Number(cfg.social?.activeDurationMaxMs ?? 30 * 60 * 1000)
      );
    } else {
      st.activeDeadlineAt = 0;
    }
    st.activeExitAt = 0;
  }

  function cancelSocialTimers(key) {
    const timers = social.pendingTimers.get(key);
    if (!timers) return;
    for (const t of timers) clearTimeout(t);
    social.pendingTimers.delete(key);
  }

  function cancelAllSocialTimers() {
    for (const timers of social.pendingTimers.values()) {
      for (const t of timers) clearTimeout(t);
    }
    social.pendingTimers.clear();
  }

  // 离开仿真模式时清理全部社交运行时状态，避免旧定时器/状态残留。
  function cleanupSocialForModeChange() {
    cancelAllSocialTimers();
    social.states.clear();
    social.recentMessages.clear();
    messageMediaStore.clear();
    social.pendingSummaries.clear();
    social.silentContext.clear();
    social.silentTurns.clear();
    social.exitingSessions.clear();
    // 拒绝仍在排队中的 prompt，避免调用方 await 永远挂起
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error('模式切换，已取消排队中的投递'));
    }
    promptQueues.clear();
  }

  function leaveActive(key) {
    cancelSocialTimers(key);
    social.states.delete(key);
    social.silentContext.delete(key);
  }

  // 活跃阶段：只贴"没给过 AI 的新消息"（上下文在会话历史里，不重复贴，不贴人格）
  // allowSilent=false 表示这条必须回（被 @/点名/私聊等），不提供 [SILENT] 出口。
  function buildBatchPrompt(key, newMsgs, allowSilent = true) {
    const lines = newMsgs.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(key, m.messageId, m.media)}`).join('\n');
    const directionHint = lines.includes('[引用') ? `${DIRECTION_HINT}\n` : '';
    if (!allowSilent) {
      return `【新消息】\n${lines}\n\n${directionHint}请回复消息。\n${SPACE_SPLIT_HINT}`;
    }
    return `【新消息】\n${lines}\n\n${directionHint}请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${SPACE_SPLIT_HINT}`;
  }

  // 冷场试探：让 AI 基于会话自然说一句（只给状态背景，不注入"试探"意图）
  function buildProbePrompt(key) {
    return `【群聊上下文】\n${buildContextBlock(key)}\n\n群里安静了一会儿，你可以说点什么。如果不想说，请只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
  }

  // 活跃超时退场：让 AI 自然地说一句收尾/潜水话，说完后安静下来。
  // 只给“该收尾了”的暗示，不暴露桥接的计时机制。
  function buildActiveExitPrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n你已经参与群聊有一阵子了，现在该自然地收尾/潜水了。请说一句简短的退场话（例如“我先潜水了”“你们聊，我摸鱼去了”），说完后就安静下来，不再继续接话。`;
    return p;
  }

  // 活跃超时判定：到达进入活跃时随机出的最长时间后，安排一次“收尾退场”投递，
  // 并把状态切到 exiting（退场中），等待 AI 的退场发言完成后再回到观望。
  function triggerActiveDurationExit(key, st, now) {
    if (!st || st.phase !== 'active') return false;
    if (!key.startsWith('group:')) return false; // 仅群聊启用，私聊不自动退场
    if (cfg.social?.activeDurationEnabled === false) return false;
    const deadline = st.activeDeadlineAt || 0;
    if (!deadline || now < deadline) return false;
    if (st.phase === 'exiting') return true;
    st.phase = 'exiting';
    st.activeExitAt = now;
    // 先取消尚未触发的旧回复/补刀定时器，避免退场期间再冒出旧发言
    cancelSocialTimers(key);
    const roleHint = currentRoleHint();
    const promptText = buildActiveExitPrompt(key, roleHint);
    scheduleSocialReply(
      key, promptText,
      Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
      Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
      '活跃超时退场',
      true
    );
    log(`社交模式：${key} 活跃超过时长上限，提示 AI 收尾退场`);
    return true;
  }

  // 二期：观望阶段主动开话题（第三种触发）
  function buildProactivePrompt(key, roleHint) {
    let p = '';
    if (roleHint) p += roleHint + '\n\n';
    p += `【群聊上下文】\n${buildContextBlock(key)}\n\n群内已经长时间没人说话了，你打算开启一个新话题。优先结合你的人格/角色设定的兴趣，其次结合群里大家的兴趣，挑一个合适的话题。可以联网搜索一些新鲜话题来聊。如果你觉得现在不适合开口，可以只输出 ${SILENT_MARKER}。\n${SPACE_SPLIT_HINT}`;
    return p;
  }

  // 实际的 DSH prompt 投递（不再直接对外暴露，统一走 promptQueues 串行队列）。
  async function deliverPromptNow(key, promptText, opts = {}) {
    if (!isSessionAllowedInCurrentMode(key)) throw new Error(`当前模式不允许会话 ${key}`);
    // Recheck queued wakes at dispatch time: no model call while paused/disabled
    // and no reserved2 prompt leaking into an ordinary chat after a mode switch.
    const wakeBlocked = () => opts.wakeReason && (currentMode !== 'reserved2' || socialV2.paused || cfg.socialV2?.enabled === false);
    const skipWake = () => {
      pendingWakeKeys.delete(key);
      disarmPendingWakeLease(key);
      return { ok: true, skipped: true };
    };
    if (wakeBlocked()) return skipWake();
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, farewell: !!opts.farewell, silent: !!opts.silent, media: opts.media ?? [], wakeReason: opts.wakeReason, cronJob: opts.cronJob, proactiveContext: opts.proactiveContext });
      queued.set(key, items);
      return { ok: true, queued: true };
    }
    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw error;
    }
    let wakeState;
    let wakeToken;
    let wakeSnapshot;
    if (opts.wakeReason) {
      if (wakeBlocked()) return skipWake();
      // Build only after session creation: retries may rotate the token, and an
      // offline queue may have received more messages since this wake was queued.
      wakeState = getSocialV2State(key);
      wakeToken = wakeState.agentToken;
      promptText = buildWakePromptV2(key, opts.wakeReason, opts);
      wakeSnapshot = buildWakeSnapshotV2(key, { sessionId, reason: opts.wakeReason });
      if (wakeSnapshot) {
        promptText += `\n\n【本次消息快照】\n${JSON.stringify(wakeSnapshot)}\n快照使用规则见 preset 的【先读已有消息】【已读水位】【读别人发来的引用消息】。partial=true 时必须继续读 afterSeq=readThroughSeq；收尾只提交已实际处理的已读水位，新到消息留待后续。`;
      }
    }
    let content = [{ type: 'text', text: withSlangContext(promptText) }];
    let hadImageParts = false;
    if (Array.isArray(opts.media) && opts.media.length > 0) {
      const vi = visionInlineConfig();
      const imageParts = await resolveMediaList(opts.media, opts.visionInline ? {
        shrink: true,
        maxBytes: visionInlineMaxBytes(),
        maxEdge: Number(vi.maxEdge) > 0 ? Number(vi.maxEdge) : 1280,
        quality: Number(vi.quality) > 0 ? Number(vi.quality) : 85,
        stickerMaxEdge: Number(vi.stickerMaxEdge) > 0 ? Number(vi.stickerMaxEdge) : 512,
        stickerQuality: Number(vi.stickerQuality) > 0 ? Number(vi.stickerQuality) : 82,
        maxOutputBytes: Number(vi.maxOutputBytes) > 0 ? Number(vi.maxOutputBytes) : 450 * 1024
      } : {});
      content = [{ type: 'text', text: withSlangContext(promptText) }, ...imageParts];
      hadImageParts = imageParts.some((p) => p && p.type === 'image');
    }
    // 媒体解析成功后再标记退场，避免解析异常时残留退场标记。
    if (!isCurrentSession(key, sessionId)) {
      if (isSessionAllowedInCurrentMode(key)) {
        enqueueForRetry(key, promptText, opts);
        return { ok: true, retried: true };
      }
      throw new Error('投递前会话已重置或权限已变化');
    }
    if (opts.farewell) social.exitingSessions.add(sessionId);
    const turnMeta = {
      trigger: classifyWakeTrigger(opts.wakeReason, { farewell: !!opts.farewell }),
      injected: {
        promptChars: typeof content?.[0]?.text === 'string' ? content[0].text.length : String(promptText ?? '').length,
        personaChars: currentPersonaChars()
      }
    };
    const turnQueueToken = sessionTurnRouter.reserve(sessionId, key, reverse, turnMeta);
    let accepted;
    try {
      accepted = await api.sessions.prompt({ sessionId, mode: 'queue', content });
    } catch (error) {
      sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      throw error;
    }
    // 2026-10-30【视觉内联·退路】带图投递被拒 → 立刻用纯文本重试一次。
    // 渠道不认 image 内容块时绝不能让它演变成「唤醒失败 → 重排队 → 再失败」，
    // 那样代价远大于收益。连续两次被拒就熔断，退回改动前的纯文本行为。
    if (!accepted.result.ok && hadImageParts) {
      const firstErr = `${accepted.result.error?.code ?? ''}: ${accepted.result.error?.message ?? ''}`;
      log(`[visionInline] 带图投递被拒（${firstErr}），降级为纯文本重试`);
      visionInlineFailures += 1;
      if (visionInlineFailures >= 2) {
        visionInlineDisabled = true;
        log('[visionInline] 连续两次失败，本次运行内已关闭图片内联（重启或改配置后恢复）');
      }
      try {
        accepted = await api.sessions.prompt({
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: withSlangContext(promptText) }]
        });
      } catch (error) {
        sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
        if (opts.farewell) social.exitingSessions.delete(sessionId);
        throw error;
      }
    } else if (hadImageParts && accepted.result.ok) {
      visionInlineFailures = 0; // 带图成功，清空失败计数
    }
    if (!accepted.result.ok) {
      sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      if (!opts.silent) await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}`);
      return { ok: false, error: safeErrText };
    }
    if (wakeSnapshot && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      // Acceptance grants visibility, never acknowledgement. New arrivals and
      // rejected/stale deliveries must not be cleared by an old cursor.
      noteModelMessagesV2(wakeState, [...wakeSnapshot.messages, ...wakeSnapshot.recent], { sessionId });
    }
    if (wakeState && wakeState.rolloverWarmHandoffPending
        && isCurrentSession(key, sessionId)
        && socialV2.conversations.get(canonicalV2Key(key)) === wakeState
        && wakeState.agentToken === wakeToken) {
      wakeState.rolloverWarmHandoffPending = null;
      saveSocialV2State();
    }
    if (accepted.result.value.command) {
      // C3: 同步斜杠命令不会产生异步模型回合，必须立即取消 turnQueueToken 预约，防止共享会话后续路由错位。
      sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
      if (opts.farewell) social.exitingSessions.delete(sessionId);
      if (accepted.result.value.command.text && !opts.silent && currentMode !== 'reserved2') {
        await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
      }
    }
    return { ok: true };
  }

  // 每个 QQ 会话串行投递 DSH prompt，保证 turn 完成顺序与提交顺序一致，
  // 从而让 [SILENT]、摘要静默、退场标记都能准确匹配到自己的 turn。
  // 2026-10-30【视觉内联】收集「本次唤醒该让模型亲眼看见」的图片。
  //
  // 为什么需要：v2 只在 prompt 里写一句「如需查看/识别，请调用 qq_get_message_images」，
  // 而那个工具把图片以 **base64 字符串** 塞进 JSON 文本返回（bridge.js 约 L5580），
  // 模型拿到的是几十万字符的 base64，它看不见图 —— 这不是模型不行，是通路只到文本。
  // 真正能"看见"的通路是 deliverPrompt 的 opts.media：它经 resolveMediaList()
  // 变成 {type:'image', mediaType, data} 内容块，随 prompt 一起进模型。这里把二者接上。
  //
  // 实测（2026-10-30，网关 get_image + 近三天 13 张图）：表情包交付的是 56~239 KB 的
  // 静态 JPEG（580×580 ~ 1264×1272），远低于 MAX_MEDIA_BYTES(4MB)，
  // 所以不需要放宽上限、也不需要 GIF 转码。
  //
  // 安全阀：
  //  - cfg.socialV2.visionInline.enabled === false 时整体关闭（改动前行为）
  //  - 数量默认 2、硬顶 4，避免一条唤醒塞太多图把 prompt 撑爆
  //  - stickersOnly 默认 true：只内联 sub_type=1 的表情包，普通照片维持原样，
  //    这样 token 增量最小、也最贴近「看不了表情包」这个诉求
  //  - 任何异常一律返回 []，退化成原来的纯文本提示，绝不让取图拖垮唤醒
  // 【视觉内联·熔断状态】带图投递被拒的次数 / 是否已在本次运行内关闭内联。
  // 为什么要熔断：免费模型池里不是每个渠道都吃 image 内容块。若渠道拒绝图片，
  // 唤醒会「被拒 → 重排队 → 再被拒」死循环，表现为Bot-Alpha彻底不说话 ——
  // 那比「看不到表情包」严重得多。所以连续两次被拒就本进程内退回改动前行为。
  let visionInlineFailures = 0;
  let visionInlineDisabled = false;

  



  function deliverPrompt(key, promptText, opts = {}) {
    const slot = sharedSlotFor(key);
    return new Promise((resolve, reject) => {
      let entry = promptQueues.get(slot);
      if (!entry) {
        entry = { queue: [], running: false };
        promptQueues.set(slot, entry);
      }
      entry.queue.push({ key, promptText, opts, resolve, reject });
      processPromptQueue(slot);
    });
  }

  async function processPromptQueue(slot) {
    const entry = promptQueues.get(slot);
    if (!entry || entry.running) return;
    const item = entry.queue.shift();
    if (!item) {
      if (entry.queue.length === 0) promptQueues.delete(slot);
      return;
    }
    entry.running = true;
    try {
      const result = await deliverPromptNow(item.key, item.promptText, item.opts);
      item.resolve(result);
    } catch (error) {
      item.reject(error);
    } finally {
      entry.running = false;
      if (promptQueues.get(slot) === entry) {
        if (entry.queue.length) processPromptQueue(slot);
        else promptQueues.delete(slot);
      }
    }
  }

  function scheduleSocialReply(key, promptText, minDelay, maxDelay, label, farewell = false, media = null) {
    const delay = randInt(minDelay, maxDelay);
    log(`社交模式：${label} ${key}，延迟 ${Math.round(delay / 1000)}s 后投递`);
    const timer = setTimeout(() => {
      const timers = social.pendingTimers.get(key);
      if (timers) {
        timers.delete(timer);
        if (timers.size === 0) social.pendingTimers.delete(key);
      }
      deliverPrompt(key, promptText, { farewell, media: media ?? [] }).catch((error) => log(`社交投递异常 ${key}: ${error?.message ?? error}`));
    }, delay);
    const timers = social.pendingTimers.get(key) ?? new Set();
    timers.add(timer);
    social.pendingTimers.set(key, timers);
  }

  // 全局扫描：驱动观望期主动开话题、活跃期检测、冷场处理、试探回退
  function socialLoopTick() {
    if (!isSocialEnabled()) return;
    const now = Date.now();
    // 所有"发过消息或已有状态"的群都参与状态机（观望中的群也做主动判定）
    const keys = new Set([...social.states.keys(), ...social.recentMessages.keys()]);
    for (const key of keys) {
      const st = socialState(key);
      if (st.phase === 'idle') {
        // ── 观望阶段：第三种触发（主动开话题，仅群聊生效） ─────────────────
        if (cfg.social?.proactiveEnabled !== false && key.startsWith('group:')) {
          const arr = social.recentMessages.get(key) ?? [];
          const lastMsgTime = arr.length ? arr[arr.length - 1].time : 0;
          const idleThreshold = Number(cfg.social?.proactiveIdleThresholdMs ?? 1800000);
          if (now - lastMsgTime >= idleThreshold) {
            if (!st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
            }
            if (now >= st.proactiveNextCheckAt) {
              st.proactiveNextCheckAt = now + randInt(Number(cfg.social?.proactiveCheckMinMs ?? 2700000), Number(cfg.social?.proactiveCheckMaxMs ?? 5400000));
              if (Math.random() < Number(cfg.social?.proactiveProbability ?? 0.2)) {
                enterActive(key);
                const roleHint = currentRoleHint();
                const promptText = buildProactivePrompt(key, roleHint);
                scheduleSocialReply(
                  key, promptText,
                  Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                  Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                  '主动开话题'
                );
                log(`社交模式：${key} 观望期主动开话题，进入活跃`);
              }
            }
          }
        }
      } else if (st.phase === 'active') {
        // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
        if (triggerActiveDurationExit(key, st, now)) continue;
        if (now >= st.nextCheckAt) {
          const newMsgs = (social.recentMessages.get(key) ?? []).filter((m) => m.time > st.lastCheckAt);
          st.lastCheckAt = now;
          st.nextCheckAt = now + randInt(Number(cfg.social?.activeCheckMinMs ?? 20000), Number(cfg.social?.activeCheckMaxMs ?? 40000));
          if (newMsgs.length) {
            st.lastActiveMessageAt = now;
            const mustReply = key.startsWith('private:') || newMsgs.some((m) => m.quoteTargetIsSelf || isMustReplyText(m.plain ?? m.text));

            // 选择性沉默：只对非必须回的普通闲聊生效；直接提问/点名永远走正常回复
            if (!mustReply) {
              // 基准沉默概率；刚发过言后有人快速接话时不沉默，避免“活跃到一半突然不接”
              let skipProb = Math.min(1, Math.max(0, Number(cfg.social?.skipProbability ?? 0.3)));
              const sinceAiReply = now - (st.lastAiReplyAt || 0);
              if (sinceAiReply < 60000) skipProb = 0;
              const pressure = Math.min(0.5, newMsgs.length * 0.1);
              skipProb = Math.max(0, skipProb - pressure);
              if (Math.random() < skipProb) {
                log(`社交模式：活跃期 ${key} 跳过 ${newMsgs.length} 条普通消息（选择性沉默，skip=${skipProb.toFixed(2)}）`);
                // 真人"看到了但没回"：保留到 silentContext，下次投递时一起带给模型
                const silent = social.silentContext.get(key) ?? [];
                silent.push(...newMsgs);
                social.silentContext.set(key, silent.slice(-30));
                for (const m of newMsgs) appendSummary(key, m.sender, m.text, m.plain ?? m.text, m.isOwner, m.media ?? [], m.messageId ?? '');
                continue;
              }
            }

            // 投递时把之前沉默但"已看到未回应"的消息一并带给模型（真人视角：我看到过，只是当时没接）
            const seenMsgs = social.silentContext.get(key) ?? [];
            const promptMsgs = [...seenMsgs, ...newMsgs];
            social.silentContext.delete(key);
            const promptText = buildBatchPrompt(key, promptMsgs, !mustReply);
            const batchMedia = promptMsgs.flatMap((m) => Array.isArray(m.media) ? m.media : []);
            scheduleSocialReply(
              key, promptText,
              Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
              Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
              '活跃期回应',
              false,
              batchMedia
            );
            log(`社交模式：活跃期 ${key} 检测到 ${newMsgs.length} 条新消息${seenMsgs.length ? `（含 ${seenMsgs.length} 条之前沉默的）` : ''}`);
          } else if (now - st.lastActiveMessageAt >= Number(cfg.social?.idleWindowMs ?? 180000)) {
            // 冷场：大概率回观望；小概率让 AI 说一句（试探群友是否还在）
            if (Math.random() < Number(cfg.social?.idleRetryProbability ?? 0.25)) {
              st.phase = 'probing';
              st.probeDeadline = now + Number(cfg.social?.idleRetryWaitMs ?? 120000);
              const promptText = buildProbePrompt(key);
              scheduleSocialReply(
                key, promptText,
                Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
                Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
                '冷场试探'
              );
              log(`社交模式：${key} 冷场，AI 试探性说一句`);
            } else {
              leaveActive(key);
              log(`社交模式：${key} 冷场，回到观望`);
            }
          }
        }
      } else if (st.phase === 'exiting') {
        // 退场中：等待 AI 的收尾发言完成后进入观望。
        // 这里不做任何参与/冷场判定，新消息由 handleIncoming 转入摘要。
        // 极端兜底：超过 60 分钟仍未完成（如 DSH 长时间离线），强制回观望，避免状态卡死。
        if (now - st.activeExitAt > 60 * 60 * 1000) {
          log(`社交模式：${key} 退场等待超时（60 分钟），强制回到观望`);
          st.phase = 'idle';
          st.activeDeadlineAt = 0;
          st.activeExitAt = 0;
          const sid = state.sessions[key];
          if (sid) social.exitingSessions.delete(sid);
        }
      } else if (st.phase === 'probing' && now > st.probeDeadline) {
        // 试探后仍无人说话 → 100% 回观望
        leaveActive(key);
        log(`社交模式：${key} 试探无回应，回到观望`);
      }
    }
  }

  function startSocialLoop() {
    if (social.loopTimer) clearInterval(social.loopTimer);
    social.loopTimer = setInterval(socialLoopTick, 5000);
    social.loopTimer.unref?.();
  }

  async function flushSummaries(key = null) {
    const targets = key ? (social.pendingSummaries.has(key) ? [[key, social.pendingSummaries.get(key)]] : []) : [...social.pendingSummaries.entries()];
    for (const [k, entry] of targets) {
      if (!entry.items.length) continue;
      const lines = entry.items.map((m) => `${m.isOwner ? '【管理员】' : ''}${m.sender}：${m.text}${mediaHintFor(k, m.messageId, m.media)}`).join('\n');
      const summaryMedia = entry.items.flatMap((m) => Array.isArray(m.media) ? m.media : []);
      let sessionId;
      try {
        sessionId = await ensureSession(k);
      } catch (error) {
        log(`摘要投喂创建会话失败 (${k}): ${error?.message ?? error}`);
        continue;
      }
      const roleHint = currentRoleHint();
      const summaryText = `${roleHint ? roleHint + '\n\n' : ''}【群聊摘要】过去一段时间群里发生了这些（你未逐条参与）：\n${lines}\n\n【最近对话】\n${buildContextBlock(k)}\n\n你不需要回复，只需记住这些内容，后续聊天会更自然。`;
      const silentId = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      social.silentTurns.set(sessionId, [...(social.silentTurns.get(sessionId) ?? []), { id: silentId, ts: Date.now() }]);
      const popSilent = () => {
        const arr = social.silentTurns.get(sessionId) ?? [];
        const next = arr.filter((x) => x.id !== silentId);
        if (next.length > 0) social.silentTurns.set(sessionId, next);
        else social.silentTurns.delete(sessionId);
      };
      try {
        const result = await deliverPrompt(k, summaryText, { silent: true, media: summaryMedia });
        if (result.ok) {
          log(`已投喂群聊摘要 (${k}) ${entry.items.length} 条`);
          entry.items = [];
        } else {
          popSilent();
          log(`摘要投喂被拒 (${k}): ${result.error || '未知错误'}`);
        }
      } catch (error) {
        popSilent();
        log(`摘要投喂失败 (${k}): ${error?.message ?? error}`);
      }
    }
    for (const k of [...social.pendingSummaries.keys()]) {
      if (social.pendingSummaries.get(k)?.items?.length === 0) social.pendingSummaries.delete(k);
    }
  }

  // 旧写法是 `isSocialEnabled() || cfg.social?.enabled !== false` —— 恒等于右边那一项
  // （isSocialEnabled() 本身就蕴含 cfg.social?.enabled !== false，左侧永远不可能单独为真），
  // 留着只会让人误以为"reserved 模式下才启动循环"。这里启动的只是一个 5 秒心跳，
  // 每跳自己会用 isSocialEnabled() 判断当前模式（见 socialLoopTick 第一行）；
  // 真正决定启不启动的只有配置里的显式关闭开关。
  if (cfg.social?.enabled !== false) {
    startSocialLoop();
  }

  // 当前角色扮演提示：读 state/current-role.json + roles/<角色>.md，
  // 由桥接注入到 QQ 群消息（群友无法通过对话修改，只能由管理端写该文件）。
  // 缓存 key 为两个文件的 mtime，mtime 未变时直接返回，避免每次同步读文件。
  let roleHintCache = { key: '', raw: '' };
  // 原始人格卡（按 mtime 缓存，不截断）。
  function roleRawContent() {
    try {
      const rs = readRoleState();
      if (!rs.role) return '';
      // 读取点也必须校验人格名：写入点（控制台 /role 命令）都过 sanitizeRoleName，
      // 但 state/current-role.json 是**用户可直接编辑**的文件。没有这道校验时，
      // {"role":"../../../../Users/Public/x"} 会让 roles/ 之外的文件被读进来并注入每一条提示词。
      const safeName = sanitizeRoleName(rs.role);
      if (!safeName || safeName.includes('..')) return '';
      const roleFile = path.join(ROLES_DIR, safeName + '.md');
      const resolved = path.resolve(roleFile);
      if (!resolved.startsWith(path.resolve(ROLES_DIR) + path.sep)) return '';
      if (!fs.existsSync(resolved)) return '';
      const stateStat = fs.statSync(ROLE_STATE_FILE);
      const roleStat = fs.statSync(roleFile);
      // 缓存 key 必须带上**文件名与文件大小**，不能只看 mtime：
      // ① 有些文件系统 mtime 只有秒级粒度（或时钟回拨），同一 tick 内把角色卡重写成新人格，
      //    两个 mtime 完全相同 → 缓存命中 → 注入的还是旧人格，而且是每条提示词都错；
      //    带上名字后，切换角色（例如 a.md → b.md）永远不会误命中。
      // ② 同名的原地重写若长度变了（大多数编辑都会变），size 变化也能击穿缓存。
      // 代价只是多几次 stat，比"热注入路径上一直发旧人格"划算得多。
      const cacheKey = `${safeName}:${stateStat.mtimeMs}:${stateStat.size}:${roleStat.mtimeMs}:${roleStat.size}`;
      if (roleHintCache.key === cacheKey) return roleHintCache.raw;
      const raw = fs.readFileSync(roleFile, 'utf8');
      roleHintCache = { key: cacheKey, raw };
      return raw;
    } catch {
      return '';
    }
  }
  // 按仿真模式取用：先用标题里的 〔一代〕/〔二代〕 标记筛掉另一模式的专属小节，
  // **再**按上限截断——这样另一模式的内容不会白白占掉本次的注入预算。
  function roleHintForMode(mode) {
    const selected = selectRoleText(roleRawContent(), mode);
    if (!selected) return '';
    return selected.length > roleInjectMaxChars ? truncateText(selected, roleInjectMaxChars) : selected;
  }
  function currentRoleHint() {
    return roleHintForMode('v1');
  }

  // 二代仿真模式专用角色提示：去掉一代的 [SILENT] / 空格分句等状态机指令，避免与工具协议冲突。
  // 为了不削减原角色卡内容，示例节不整体删除，而是把“用空格分条”的示范改写成“用逗号表示停顿”，
  // 让二代 AI 既保留原有人格示例，又不会照抄单条消息里的中文空格。
  function isCjkLikeChar(ch) {
    if (!ch) return false;
    const code = ch.codePointAt(0);
    return (
      (code >= 0x4E00 && code <= 0x9FFF) ||
      (code >= 0x3400 && code <= 0x4DBF) ||
      (code >= 0xF900 && code <= 0xFAFF) ||
      (code >= 0x3000 && code <= 0x303F)
    );
  }

  // 仅用于二代角色卡“回复示例”节：把示例里用于分条的中文空格改写成中文逗号。
  // 空格两侧只要有一侧是中文/中文标点，且另一侧不是 / \ ( ) [ ] { } " ' < > | 等符号，就转成逗号。
  // 这样能保留示例内容，同时避免把英文/URL/斜杠周围的空间改坏。
  function convertExampleSpacesToComma(line) {
    const chars = Array.from(String(line ?? ''));
    const NO_REPLACE = new Set(['/', '\\', '(', ')', '[', ']', '{', '}', '"', "'", '<', '>', '|', '&', '=', ':', ';', ',', '.', '。', '，', '、']);
    let out = '';
    for (let i = 0; i < chars.length; i++) {
      const ch = chars[i];
      if (ch === ' ' || ch === '\t') {
        const prev = chars[i - 1];
        const next = chars[i + 1];
        const prevCjk = !!prev && isCjkLikeChar(prev);
        const nextCjk = !!next && isCjkLikeChar(next);
        const prevBlocked = !!prev && NO_REPLACE.has(prev);
        const nextBlocked = !!next && NO_REPLACE.has(next);
        if ((prevCjk || nextCjk) && !prevBlocked && !nextBlocked) {
          out += '，';
          continue;
        }
      }
      out += ch;
    }
    return out;
  }

  // 检测二代发送内容里“中文之间用空格”的不自然写法，用于给 AI 返回软提醒。
  // 只检测空格两侧都是中文/中文标点的情况，避免误伤英文单词间隔（如 DeepSeek V3）。
  function findCjkSpaceWarning(messages) {
    const bad = [];
    for (let i = 0; i < (messages || []).length; i++) {
      const chars = Array.from(String(messages[i] ?? ''));
      for (let j = 0; j < chars.length; j++) {
        const ch = chars[j];
        if (ch !== ' ' && ch !== '\t') continue;
        const prev = chars[j - 1];
        const next = chars[j + 1];
        if (prev && next && isCjkLikeChar(prev) && isCjkLikeChar(next)) {
          bad.push(i + 1);
          break;
        }
      }
    }
    if (!bad.length) return null;
    const list = [...new Set(bad)];
    const label = list.length === 1 ? `第 ${list[0]} 条` : `第 ${list.join('、')} 条`;
    return `${label}消息内部有中文空格，真人一般不这么打；可删掉空格用标点，或拆成数组多条。`;
  }

  // 检测二代发送内容里“分条断点不自然”的情况：某条消息以逗号/顿号等非终止标点结尾，
  // 或以“的/了/吗/呢/吧/是/在/把/被/让/给”等通常需要接后续成分的词结尾，下一条又紧跟中文内容，
  // 说明 AI 很可能把同一句话拆到了两条消息里。这里只做软提醒，不拦截、不改写。
  function findSplitBoundaryWarning(messages) {
    if (!Array.isArray(messages) || messages.length <= 1) return null;
    const INCOMPLETE_TAIL_RE = /(?:的|了|吗|呢|吧|啊|呀|嘛|是|在|把|被|让|给|从|对|向|和|与|或|而|但|然|就|都|还|又|也|很|太|最|更|不|没|有|这|那|哪|啥|什么|怎么|为什么|因为|所以|但是|然后|我|你|他|她|它)$/;
    // 这些是常见“短句但完整”的结尾，不应因为以“的/了”等结尾就被当成半句话。
    const COMPLETE_SHORT = new Set(['好的', '行了', '算了', '知道了', '可以了', '没事了', '走了', '睡了', '来了', '懂了', '明白了', '抱歉', '没事', '好吧', '行吧', '算了吧', '好', '行', '嗯', '哦']);
    const bad = [];
    for (let i = 0; i < messages.length - 1; i++) {
      const prev = String(messages[i] ?? '').trim();
      const next = String(messages[i + 1] ?? '').trim();
      if (!prev || !next || COMPLETE_SHORT.has(prev)) continue;
      const nextStartsCjk = isCjkLikeChar(Array.from(next)[0]);
      const nonTerminalPunct = /[,，、；;:：]$/.test(prev);
      const incompleteTail = nextStartsCjk && prev.length >= 3 && INCOMPLETE_TAIL_RE.test(prev);
      if (nonTerminalPunct || incompleteTail) {
        bad.push(`${i + 1}、${i + 2}`);
      }
    }
    if (!bad.length) return null;
    return `第 ${bad.join('，')} 条之间像是把同一句话拆开了；如果两条拼起来才完整，请合并成一条，或把断点移到完整句子的边界。`;
  }

  

  // QQ 群成员名片/昵称缓存：@ 段解析用，避免每条消息都调一次 OneBot API。
  const groupMemberNameCache = new Map(); // `groupId:userId` -> { name, ts }
  const GROUP_MEMBER_NAME_TTL_MS = 5 * 60 * 1000;
  function pruneGroupMemberNameCache() {
    const now = Date.now();
    for (const [k, v] of groupMemberNameCache) {
      if (now - v.ts > GROUP_MEMBER_NAME_TTL_MS) groupMemberNameCache.delete(k);
    }
    if (groupMemberNameCache.size > 2000) {
      const keys = [...groupMemberNameCache.keys()].slice(0, groupMemberNameCache.size - 2000);
      for (const k of keys) groupMemberNameCache.delete(k);
    }
  }
  // 群成员集合缓存：用于「拍一拍目标必须是本群成员」的校验。
  // 不校验的话，群友只要让 AI 传一个任意 QQ 号，桥接就会向网关发 group_poke，
  // 等于把机器人账号变成任意 QQ 号的探测/骚扰工具（工具描述里承诺了白名单约束）。
  const groupMemberIdsCache = new Map(); // groupId -> { ids:Set<string>, ts }
  const GROUP_MEMBER_IDS_TTL_MS = 60 * 1000;
  async function assertGroupMember(groupId, userId) {
    const gid = String(groupId);
    const uid = String(userId);
    let cached = groupMemberIdsCache.get(gid);
    if (!cached || Date.now() - cached.ts > GROUP_MEMBER_IDS_TTL_MS) {
      let list;
      try {
        list = await bot.getGroupMemberList(Number(gid));
      } catch (error) {
        // 失败即拒绝（fail-closed）：宁可拍不出去，也不要绕过校验。
        return `无法获取群 ${gid} 的成员列表：${error?.message ?? error}`;
      }
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const ids = new Set(members.map((m) => String(m?.user_id ?? '')).filter(Boolean));
      if (!ids.size) return `群 ${gid} 的成员列表为空，无法校验拍一拍目标`;
      cached = { ids, ts: Date.now() };
      groupMemberIdsCache.set(gid, cached);
      if (groupMemberIdsCache.size > 50) {
        for (const [k, v] of groupMemberIdsCache) {
          if (Date.now() - v.ts > 10 * 60 * 1000) groupMemberIdsCache.delete(k);
        }
      }
    }
    return cached.ids.has(uid) ? null : `QQ ${uid} 不是群 ${gid} 的成员，已拒绝拍一拍`;
  }

  async function resolveGroupMemberName(groupId, userId) {
    const key = `${String(groupId)}:${String(userId)}`;
    const hit = groupMemberNameCache.get(key);
    if (hit && Date.now() - hit.ts < GROUP_MEMBER_NAME_TTL_MS) return hit.name;
    try {
      // 优先精确查询单个成员（快，适合单条 @）
      let name = null;
      try {
        const info = await bot.getGroupMemberInfo(Number(groupId), Number(userId));
        name = info?.card || info?.nickname || null;
      } catch {}
      if (name) {
        groupMemberNameCache.set(key, { name, ts: Date.now() });
        pruneGroupMemberNameCache();
        return name;
      }
      // 回退：拉一次整群成员列表并建立整组缓存（兼容未实现 get_group_member_info 的网关）
      const list = await bot.getGroupMemberList(Number(groupId));
      const members = Array.isArray(list) ? list : (list?.data ?? []);
      const now = Date.now();
      for (const m of members) {
        const n = m?.card || m?.nickname || null;
        if (n) groupMemberNameCache.set(`${String(groupId)}:${String(m.user_id)}`, { name: n, ts: now });
      }
      pruneGroupMemberNameCache();
      name = groupMemberNameCache.get(key)?.name ?? null;
      return name;
    } catch {
      return null;
    }
  }

  // QQ 引用/回复解析缓存：messageId -> { sender, text, ts }，避免每条引用都调一次 OneBot API。
  const replyInfoCache = new Map(); // `kind:convId:messageId` -> { info, ts }
  const REPLY_INFO_TTL_MS = 10 * 60 * 1000;
  const REPLY_NEGATIVE_TTL_MS = 5 * 1000; // 失败/归属缺失只短缓存，避免一次瞬时抖动导致长时间解析失败
  function pruneReplyInfoCache() {
    if (replyInfoCache.size <= 1000) return;
    const now = Date.now();
    for (const [k, v] of replyInfoCache) {
      if (now - v.ts > REPLY_INFO_TTL_MS) replyInfoCache.delete(k);
    }
    if (replyInfoCache.size > 1000) {
      const oldestKey = replyInfoCache.keys().next().value;
      if (oldestKey !== undefined) replyInfoCache.delete(oldestKey);
    }
  }
  async function resolveReplyInfo(kind, convId, messageId, selfId = null) {
    pruneReplyInfoCache();
    const cacheKey = `${kind}:${String(convId)}:${String(messageId)}`;
    const hit = replyInfoCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < (hit.info ? REPLY_INFO_TTL_MS : REPLY_NEGATIVE_TTL_MS)) return hit.info;
    try {
      const numericId = Number(messageId);
      if (!Number.isSafeInteger(numericId)) {
        log(`引用消息 id 超出安全整数范围，拒绝解析: ${messageId}`);
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      const raw = await bot.getMessage(numericId);
      if (!raw) {
        replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
        return null;
      }
      // 消息归属校验：防止跨会话读取其他群/私聊消息。
      // 若网关返回的 raw 对象连归属字段都缺失，则视为无法确认归属，拒绝返回内容。
      if (kind === 'group') {
        const rawGroup = raw.group_id ?? raw.groupId;
        if (rawGroup == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawGroup) !== String(convId)) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      } else {
        const rawUser = raw.user_id ?? raw.userId ?? raw.sender?.user_id;
        const rawGroup = raw.group_id ?? raw.groupId;
        // 私聊消息必须同时满足：没有群归属，且发送者匹配。防止用群消息 id 跨会话读取。
        if (rawGroup != null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (rawUser == null) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
        if (String(rawUser) !== String(convId) && !(selfId != null && String(rawUser) === String(selfId))) {
          replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
          return null;
        }
      }
      const sender = raw.sender?.card || raw.sender?.nickname || String(raw.sender?.user_id ?? raw.user_id ?? '未知');
      const text = await segmentsToText(raw.message ?? [], {
        resolveAtName: kind === 'group' ? (qq) => resolveGroupMemberName(convId, qq) : null,
        includeReply: false
      });
      const senderUserId = raw.sender?.user_id ?? raw.user_id ?? null;
      const info = {
        sender: String(sender ?? ''),
        text: String(text ?? '').slice(0, 200),
        userId: senderUserId != null ? String(senderUserId) : null
      };
      replyInfoCache.set(cacheKey, { info, ts: Date.now() });
      return info;
    } catch (error) {
      log('解析引用消息失败:', error?.message ?? error);
      replyInfoCache.set(cacheKey, { info: null, ts: Date.now() });
      return null;
    }
  }



  async function isQuoteTargetUser(message, kind, id, selfId, targetUserId) {
    if (!Array.isArray(message) || targetUserId == null || String(targetUserId) === '') return false;
    for (const seg of message) {
      if (seg?.type === 'reply' && seg.data?.id != null) {
        const info = await resolveReplyInfo(kind, id, String(seg.data.id), selfId);
        if (info?.userId && String(info.userId) === String(targetUserId)) return true;
      }
    }
    return false;
  }

  // 判断当前消息是否“引用/回复了机器人自己”：若是，则桥接层也把它当作直接对 AI 说。
  async function isQuoteTargetSelf(message, kind, id, selfId) {
    return isQuoteTargetUser(message, kind, id, selfId, selfId);
  }

  // ── 心情（2026-11-03，参考 Aurabot 的 mood 模块）─────────────────────────
  //
  // 给她一个连续的内部状态：被夸会真的活泼一点，被凶会蔫一会儿，然后按半衰期回到基线。
  // 详细设计与取舍见 src/mood.js 头部注释。
  //
  // ⚠️ 默认关闭（config.socialV2.mood.enabled !== true 时整个模块退化）。
  //    这是会改变她措辞的东西，得本人显式开；关着的时候行为与改造前逐字相同。
  let moodInst = null;
  const moodCfg = () => cfg.socialV2?.mood ?? {};
  function mood() {
    if (!moodInst) {
      moodInst = createMood({
        file: path.join(STATE_DIR, 'mood.json'),
        cfg: moodCfg,
        log: (m) => log(`[mood] ${m}`),
      });
    }
    return moodInst;
  }





  

  function readFeedbackEntries() {
    const data = readJsonSafe(FEEDBACK_FILE, []);
    return Array.isArray(data) ? data : [];
  }

  function appendFeedbackEntry(entry) {
    const safeEntry = {
      ...entry,
      ...(typeof entry?.message === 'string' ? { message: redactSensitiveText(entry.message) } : {})
    };
    const list = readFeedbackEntries();
    list.push(safeEntry);
    if (list.length > 500) list.splice(0, list.length - 500);
    atomicWriteJson(FEEDBACK_FILE, list);
  }

  function readToolLog(limit = 200) {
    try {
      const raw = fs.readFileSync(TOOL_LOG_FILE, 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const parsed = [];
      for (const line of lines.slice(-Math.max(1, Math.min(1000, Number(limit) || 200)))) {
        try { parsed.push(JSON.parse(line)); } catch {}
      }
      return parsed;
    } catch {
      return [];
    }
  }

  const appendToolLogFile = createCappedLogger(TOOL_LOG_FILE, 2000);

  function appendToolLog(entry) {
    try {
      const safeEntry = { ...entry };
      if (typeof safeEntry.error === 'string') safeEntry.error = redactSensitiveText(safeEntry.error);
      if (typeof safeEntry.args === 'string') {
        let parsed = safeEntry.args;
        let parsedOk = false;
        for (let i = 0; i < 4; i++) {
          try {
            const next = JSON.parse(parsed);
            parsed = next;
            parsedOk = true;
            if (typeof next !== 'string') break;
          } catch {
            break;
          }
        }
        if (parsedOk) {
          safeEntry.args = JSON.stringify(redactSensitive(parsed));
        } else {
          safeEntry.args = redactSensitiveText(safeEntry.args);
        }
      }
      // 用内存计数上限的追加器：不再「append 完再读回整个文件数行数」——
      // 那个写法在 2000 行（约 650KB）时单次要 15ms，而每次工具调用要写两条。
      appendToolLogFile(`${JSON.stringify(safeEntry)}\n`);
    } catch (error) {
      log('写入工具调用日志失败:', error?.message ?? error);
    }
  }

  // O1：只留业务结果的白名单摘要，不把整段工具返回（可能含评论正文/UI 文本）写进日志。
  const PHONE_RESULT_KEYS = ['result', 'visible_in_ui', 'filled', 'sent', 'send_tapped',
    'still_visible', 'pruned', 'need_pair', 'error', 'hint', 'screen', 'node_count', 'bytes',
    'login_hint', 'login_evidence', 'evidence'];
  function summarizeToolResult(block) {
    const raw = block?.text;
    if (typeof raw !== 'string' || !raw.trimStart().startsWith('{')) return null;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return null; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const out = {};
    for (const key of PHONE_RESULT_KEYS) {
      if (!Object.hasOwn(parsed, key)) continue;
      const v = parsed[key];
      if (typeof v === 'string') out[key] = String(redactSensitiveText(v)).slice(0, 120);
      else if (Array.isArray(v)) out[key] = v.slice(0, 6).map((x) => String(redactSensitiveText(String(x))).slice(0, 120));
      else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[key] = v;
    }
    return Object.keys(out).length ? out : null;
  }

  const SENSITIVE_ARG_KEYS = new Set(['token', 'authorization', 'password', 'passwd', 'secret', 'apikey', 'api_key', 'accesskey', 'access_key', 'accesstoken', 'access_token', 'cookie', 'session', 'privatekey', 'private_key', 'clientsecret', 'client_secret', 'refreshtoken', 'refresh_token', 'x-agent-token', 'x_agent_token']);
  function redactSensitive(obj) {
    if (Array.isArray(obj)) return obj.map(redactSensitive);
    if (obj && typeof obj === 'object') {
      // 用无原型对象承接，避免日志脱敏时被 __proto__ 等键触发原型链污染。
      const out = Object.create(null);
      for (const [k, v] of Object.entries(obj)) {
        const key = String(k).toLowerCase();
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        out[k] = SENSITIVE_ARG_KEYS.has(key) ? '***' : redactSensitive(v);
      }
      return out;
    }
    if (typeof obj === 'string') return redactSensitiveText(obj);
    return obj;
  }

  function extractToolTargetKey(rawArgs) {
    if (rawArgs === undefined || rawArgs === null) return '';
    let parsed = rawArgs;
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    if (!parsed || typeof parsed !== 'object') return '';
    const explicitKey = String(parsed.key ?? '').trim();
    if (/^(group|private):\d+$/.test(explicitKey)) return explicitKey;
    const groupId = String(parsed.groupId ?? '').trim();
    if (/^\d+$/.test(groupId)) return `group:${groupId}`;
    const userId = String(parsed.userId ?? '').trim();
    if (/^\d+$/.test(userId)) return `private:${userId}`;
    return '';
  }

  function sanitizeToolArgs(args) {
    if (args === undefined || args === null) return null;
    let parsed = args;
    // DSH 的 tool/call arguments 经常是 JSON 字符串（甚至双层转义），逐层解析后再递归脱敏，避免 token 明文落盘。
    for (let i = 0; i < 4; i++) {
      if (typeof parsed !== 'string') break;
      try {
        const next = JSON.parse(parsed);
        parsed = next;
        if (typeof next !== 'string') break;
      } catch {
        break;
      }
    }
    const safe = redactSensitive(parsed);
    let text;
    try { text = JSON.stringify(safe); } catch { text = String(safe); }
    if (text.length > 2000) text = truncateText(text, 2000) + '…(truncated)';
    return text;
  }

  



  

  

  

  

  

  

  

  

  

  



  

  // [本地防卡死补丁] 幽灵回合兜底。
  //
  // v2TurnStartAt / collectors 只在收到配对的 turn/end 时才清除。一旦那条结束事件
  // 丢失（桥接在回合结束之后才连上事件流、DSH 中途重启、会话带着未结束的回合被
  // 恢复并重放 turn/start…），该会话就会被 isConversationBusyV2 永久判定为“忙”：
  // 所有唤醒被塞进 pendingWakeReasons，而补发只挂在 turn/end 上 —— 死锁。
  // 上游那条 30 分钟“防卡死租约”只管 pendingWakeKeys，完全没覆盖这两项
  // （见 armPendingWakeLease）。实测（2026-10-12）：`session/cancel` 返回
  // accepted=true 但 DSH 侧根本没有在跑的回合，因此不会产生 turn/end，卡死无法自解。
  //
  // 这里加一个上界：超过 TURN_TRACK_MAX_MS 仍未结束的 turn 追踪一律视为过期并清除。
  // 取 15 分钟是刻意的——远长于任何正常回合（睡前观察单次最长 10 分钟，
  // mcp-snowluma 的单次工具调用上限约 12 分钟），所以不可能误伤真实回合。
  const TURN_TRACK_MAX_MS = 15 * 60 * 1000;

  // [本地防卡死补丁 v2] 孤儿 collector 兜底。
  //
  // 实测（2026-10-12，[busy?] 诊断行确认）：卡死时是 collectors=true 而 v2TurnStartAt=false。
  // 原因：下面事件处理里对**任何** session 事件都 `collectors.set(...)`（见 "const collector =
  // collectors.get(...) ?? createTurnCollector()"），而 collectors 只在 turn/end 分支里删除。
  // 于是只要桥接在某个回合**结束之后**才连上事件流（或 DSH 重启后重放残留事件），
  // 就会凭空建出一个永远等不到 turn/end 的 collector → isConversationBusyV2 永久为 true
  // → 所有唤醒被塞进 pendingWakeReasons，而补发只挂在 turn/end 上 → 死锁。
  // 上游 30 分钟租约只覆盖 pendingWakeKeys，v2TurnStartAt 与 collectors 都没有兜底。
  //
  // 判据：collectors 有该会话、但 v2TurnStartAt **没有** —— 桥接自己发起的回合一定会先
  // 设 v2TurnStartAt，所以这种组合不可能是"正在跑的回合"。持续超过阈值即判定为孤儿并清除，
  // 同时把暂存的唤醒补发出去（否则用户那几条消息就白发了）。
  const orphanCollectorSince = new Map();
  const ORPHAN_COLLECTOR_MAX_MS = 45 * 1000;

  

  





  // [本地防卡死补丁 v6] 定时唤醒（闹钟）看门狗 —— 修「睡过头」。
  //
  // 实测（2026-10-14）：Bot-Alpha设了 sleepUntil=13:55（两点课前 5 分钟），
  // 并自行核对过「定时唤醒确认生效了：下一次会在 13:55 醒来」，但 13:55 什么都没发生，
  // 直到 15:33 桥接重启才发现过期、15:56 才发消息说自己睡过头——它为一个不属于它的错道歉。
  //
  // 机制缺陷：setupSleepTimerV2 的「远未来」分支依赖一条**每 100 秒自我续期的内存定时器链**
  // （setTimeout 回调里再调 setupSleepTimerV2）。日志显示该链在 12:39:32 最后一次续期后
  // 静默停止，而**没有任何东西会发现它死了**：sleepUntil 仍在 social-v2.json 里，
  // 但没有任何时钟指向它。进程本身没死（13:55、14:50 的主动机会检查照常打印）。
  //
  // 修法：不再试图修补那条链，而是让「到期必然被兑现」独立于它——
  // 每 10 秒的清扫轮直接复核 sleepUntil 这个**持久化事实**：
  //   · 已过期且不忙 → 立即补发 timeout 唤醒（这才是闹钟真正的语义）
  //   · 未到期但定时器丢了 → 重新武装
  const sleepDeadlineFiredAt = new Map();



  

  

  // [本地防卡死补丁 v2/v4] 独立于消息到达的周期清扫。
  // 每轮做三件事：
  //   1) 问一次 DSH：`session/list` 每个会话都带 `running`，这是**权威**信号；
  //   2) DSH 说某会话没在跑、而桥接仍认为它忙（turn 追踪 / 孤儿 collector / pendingWakeKeys），
  //      且已超过一个很短的安全宽限期 → 立即清除并把暂存的唤醒放出去；
  //   3) 只要"不忙且队列非空"就放一条——这同时充当投递失败的重试循环。
  const DSH_STALE_GRACE_MS = 12 * 1000;
  const BRIDGE_STARTED_AT = Date.now();
  const lastDrainAt = new Map();
  const lastCancelAt = new Map();
  let sweeping = false;
  const stallSweepTimer = setInterval(() => {
    if (sweeping) return; // 上一轮还没跑完（DSH 慢）就跳过，避免叠加
    sweeping = true;
    void (async () => {
      try {
        // [v9] 定期尝试回到主通道（免费优先）。没有这一步，一旦因限流降级到付费通道，
        // 就会一直留在那儿烧余额，哪怕免费通道早就恢复了。
        // 探测方式就是「切回去用一次」：成功则继续用，失败会在投递时再次降级，消息不会丢。
        // 有在途回合时跳过主通道回探，防止在途备用回合把主通道退避误清零或与 8s 重试撞车。
        if (v2TurnStartAt.size === 0 && pendingWakeKeys.size === 0 && collectors.size === 0) {
          probePrimaryChannelV2();
        }
        const keys = Object.keys(state.sessions || {});
        if (keys.length === 0) return;
        // —— 问 DSH：哪些会话在跑、各自多久没更新了 ——
        let runningMeta = null;
        try {
          const list = unwrap(await api.sessions.list({}), 'session.list');
          const items = Array.isArray(list?.items) ? list.items : [];
          runningMeta = new Map(items.map((x) => [x?.sessionId, x]));
        } catch {
          runningMeta = null; // DSH 不可达：退化为纯超时兜底，不刷日志
        }
        const checkedSids = new Set();
        const drainedSidsThisSweep = new Set();
        for (const key of keys) {
          const sid = state.sessions[key];
          if (!sid) continue;
          let cleared = false;
          if (!checkedSids.has(sid)) {
            checkedSids.add(sid);
            cleared = expireStaleTurnTracking(sid);
            const orphanSince = orphanCollectorSince.get(sid);
            const meta = runningMeta?.get(sid);
            const dshRunning = meta ? meta.running === true : null;
            if (dshRunning === false) {
              const startedAt = v2TurnStartAt.get(sid);
              if (startedAt && Date.now() - startedAt >= DSH_STALE_GRACE_MS) {
                v2TurnStartAt.delete(sid);
                collectors.delete(sid);
                orphanCollectorSince.delete(sid);
                sessionTurnRouter.onTurnEnd(sid);
                log(`[stall-guard] DSH 报告该会话未在运行 → 清除陈旧 turn 追踪 sid=${sid}（已 ${Math.round((Date.now() - startedAt) / 1000)}s）`);
                cleared = true;
              } else if (collectors.has(sid) && orphanSince != null && Date.now() - orphanSince >= DSH_STALE_GRACE_MS) {
                collectors.delete(sid);
                orphanCollectorSince.delete(sid);
                sessionTurnRouter.onTurnEnd(sid);
                log(`[stall-guard] DSH 报告该会话未在运行 → 清除孤儿 collector sid=${sid}`);
                cleared = true;
              }
            } else if (dshRunning === true) {
              // [补丁 v5] DSH 自己卡住的情况（实测：DSH 持久化了一个永不结束的 turn，
              // running 永远是 true，session/cancel 能把它结束掉，但不会给桥接发 turn/end）。
              // 判据：DSH 说在跑、但会话很久没有更新、而且我们确实有消息在等回复。
              // 用 session/cancel 让 DSH 自己收尾（非破坏性：只结束回合，不动会话），
              // 下一轮清扫就会走上面的 running=false 快路径清除追踪并补发消息。
              const sharingKeys = cfg.sharedSession ? keysSharingSession(sid) : [key];
              const waiting = sharingKeys.some((k) => {
                const stK = getSocialV2State(k);
                return Array.isArray(stK.pendingWakeReasons) && stK.pendingWakeReasons.length > 0;
              });
              const busyByBridge = sharingKeys.some((k) => pendingWakeKeys.has(k)) || v2TurnStartAt.has(sid) || collectors.has(sid);
              // 刚启动时更激进：开机时被"恢复"的回合几乎必然是死的（那条 updatedAt 来自重启前）；
              // 稳态下若有新消息在队列等（waiting=true），默认 3 分钟（可通过 socialV2.wake.stallCancelMs 配置）卡死即打断。
              const hasActiveWait = sharingKeys.some((k) => activeWaits.has(k));
              const steadyStallMs = Math.max(60 * 1000, Number(cfg.socialV2?.wake?.stallCancelMs) || 3 * 60 * 1000);
              const { cancel, hardCancel, staleMs } = shouldCancelStalledTurn({
                waiting,
                busyByBridge,
                hasActiveWait,
                metaUpdatedAt: meta?.updatedAt,
                turnProgressAt: v2TurnProgressAt.get(sid),
                turnStartAt: v2TurnStartAt.get(sid),
                lastCancelAt: lastCancelAt.get(sid),
                stallCancelMs: steadyStallMs,
                stallCancelCooldownMs: cfg.socialV2?.wake?.stallCancelCooldownMs,
                bridgeStartedAt: BRIDGE_STARTED_AT,
              });
              if (cancel) {
                lastCancelAt.set(sid, Date.now());
                log(`[stall-guard] DSH 自报 running=true 但会话已 ${Math.round(staleMs / 1000)}s 无更新${hardCancel ? '（达到硬上限自愈）' : '，且有消息在等'} → 调用 session/cancel 结束这个死回合`);
                try {
                  await api.sessions.cancel({ sessionId: sid });
                  log(`[stall-guard] session/cancel 已发出，下一轮清扫应能看到 running=false 并补发消息`);
                } catch (error) {
                  log(`[stall-guard] session/cancel 失败: ${error?.message ?? error}`);
                }
              }
            }
          }
          const meta = runningMeta?.get(sid);
          if (meta && meta.running === false && pendingWakeKeys.has(key)) {
            const armedAt = pendingWakeArmedAt.get(key) ?? 0;
            if (Date.now() - armedAt >= DSH_STALE_GRACE_MS) {
              pendingWakeKeys.delete(key);
              disarmPendingWakeLease(key);
              sessionTurnRouter.removeKey(sid, key);
              log(`[stall-guard] DSH 报告该会话未在运行 → 解除陈旧的 pendingWakeKeys ${key}（已 ${Math.round((Date.now() - armedAt) / 1000)}s）`);
              cleared = true;
            }
          }
          const stx = getSocialV2State(key);
          // [补丁 v6] 先兑现「定时唤醒」这个持久化事实——它必须先于 pending 队列的 continue，
          // 因为闹钟到期时 pendingWakeReasons 通常为空（消息早处理完了）。
          enforceSleepDeadlineV2(key, stx);
          if (!Array.isArray(stx.pendingWakeReasons) || stx.pendingWakeReasons.length === 0) continue;
          if (drainedSidsThisSweep.has(sid)) continue;
          if (peerCoordinator.isWaitingForFirst(key)) continue;
          if (isConversationBusyQuietV2(key, stx)) continue;
          const last = lastDrainAt.get(key) ?? 0;
          if (Date.now() - last < 10000) continue; // 退避：最快每 10 秒排一条
          lastDrainAt.set(key, Date.now());
          const item = stx.pendingWakeReasons.shift();
          if (item && typeof item === 'object') {
            drainedSidsThisSweep.add(sid);
            log(`[stall-guard] ${cleared ? '补发卡死期间' : '重试'}暂存的唤醒 ${key}: ${item.reason}@seq${item.seq}（队列剩 ${stx.pendingWakeReasons.length}）`);
            // [v10] 登记「这次唤醒是补发」，让 sendWakePromptV2 的限额检查放行（见 isAlarm）。
            //
            // 为什么不给 reason 加前缀（如 stallRetry:private）：reason 在全仓有 4 处解析——
            //   · wakePriorityV2 取冒号前基名 → "stallRetry" 不在优先级表 = 0，会被合并窗口吃掉
            //   · messageDriven 正则 /^(private|poke|…)/ → 不匹配 = 误判「没人在等」，消息不被重试
            //   · buildWakePromptV2 的 reason === 'private' 分支 → 提示词丢掉原始语义
            //   · pendingWakeReasons 去重按 reason 相等比较 → 同一批消息可能重复入队
            // 改 4 处解析点风险高且将来容易被新代码漏掉；用独立登记表则**零侵入**：
            // reason 原样透传，只有限额检查多问一句「这条是否来自补发」。
            const stallExemptMs = Number(cfg.stallRetryExemptMs);
            markStallRetryExempt(key, Number.isFinite(stallExemptMs) && stallExemptMs >= 0 ? stallExemptMs : STALL_RETRY_EXEMPT_MS);
            scheduleWakeV2(key, item.reason, {
              immediate: true,
              ...(item.cronJob ? { cronJob: item.cronJob } : {}),
              ...(item.proactiveContext ? { proactiveContext: item.proactiveContext } : {})
            });
          }
        }
      } catch (error) {
        log(`[stall-guard] 清扫异常: ${error?.message ?? error}`);
      } finally {
        sweeping = false;
      }
    })();
  }, 10000);
  stallSweepTimer.unref?.();

  const WAKE_PRIORITY = {
    private: 100,
    fallbackRetry: 96,   // [v9] 通道降级后的重试：必须压过其它软件原因，别被合并窗口吃掉
    atMention: 90,
    question: 80,
    speaker: 75,
    nameMention: 70,
    keyword: 60,
    anyMessage: 50,
    // [2026-10-22] 手机任务续摊：高于 replyCheck，因为它的语义是「接替那次
    // 看一眼、回去继续干活」，若被 replyCheck 压过就又会变成"看一眼就收尾"。
    // 但仍低于 anyMessage（50）与所有真实消息类原因 —— 有人说话时优先处理人。
    phoneResume: 45,
    replyCheck: 40,
    cron: 35,
    timeout: 30,
    proactiveCheck: 20
  };



  

  

  

  

  

  

  function drainPromptQueue(key, errorMsg) {
    for (const qKey of new Set([key, sharedSlotFor(key)])) {
      const entry = promptQueues.get(qKey);
      if (!entry) continue;
      if (qKey === key) {
        for (const item of entry.queue) item.reject(new Error(errorMsg));
        entry.queue = [];
        promptQueues.delete(qKey);
      } else {
        const remaining = [];
        for (const item of entry.queue) {
          if (item.key === key) item.reject(new Error(errorMsg));
          else remaining.push(item);
        }
        entry.queue = remaining;
        if (entry.queue.length === 0) promptQueues.delete(qKey);
      }
    }
  }

  function drainAllPromptQueues(errorMsg) {
    for (const [, entry] of promptQueues) {
      for (const item of entry.queue) item.reject(new Error(errorMsg));
    }
    promptQueues.clear();
  }

  // QQ 消息 → DSH prompt
  async function handleIncoming(kind, id, event, cfg) {
    const key = convKey(kind, id);
    if (isDuplicateInbound(event)) {
      log(`↻ 入站去重：跳过重复投递的消息 ${key} message_id=${event.message_id ?? event.msg_id ?? event.message_seq}`);
      return;
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) {
      log(`忽略未授权会话 ${key}（当前模式 ${currentMode}，来自 ${event.user_id}）`);
      return;
    }
    const resolveAtName = async (qq) => {
      // 只有群聊才需要把 @QQ号 解析成群名片/昵称；私聊没有群成员概念
      if (kind !== 'group') return null;
      return resolveGroupMemberName(event.group_id, qq);
    };
    const resolveReply = (messageId) => resolveReplyInfo(kind, id, messageId, event.self_id);
    // textContent 带引用对象信息，供 DSH 判断“这句话在对谁说”；
    // plainContent 只保留当前消息自己的文字，用于命令/指向性判断，避免被引用原文干扰。
    let textContent = await segmentsToText(event.message ?? [], { resolveAtName, resolveReply });
    let plainContent = await segmentsToText(event.message ?? [], { resolveAtName, includeReply: false });
    const mediaList = extractMediaFromSegments(event.message ?? []);
        const messageRef = String(event.message_id ?? event.msg_id ?? event.message_seq ?? '');
    const seqRef = event.message_seq != null ? String(event.message_seq) : '';
    const refsToStore = [...new Set([messageRef, seqRef].filter(Boolean))];
    if (refsToStore.length > 0 && mediaList.length > 0) {
      let mediaByRef = messageMediaStore.get(key);
      if (!mediaByRef) {
        mediaByRef = new Map();
        messageMediaStore.set(key, mediaByRef);
      }
      for (const ref of refsToStore) mediaByRef.set(ref, mediaList);
      // 防止无限增长：超过上限时删除最旧一条（Map 保持插入序）
      while (mediaByRef.size > MAX_MEDIA_STORE_PER_KEY) {
        const oldestKey = mediaByRef.keys().next().value;
        if (oldestKey === undefined) break;
        mediaByRef.delete(oldestKey);
      }
    }
    // 引用对象是机器人自己时，视为直接对 AI 说（即使当前文字没有 @/关键词）。
    // 因此必须先解析 quoteTargetIsSelf 再做空文本过滤，避免“只引用不附文”被漏掉。
    const quoteTargetIsSelf = await isQuoteTargetSelf(event.message ?? [], kind, id, event.self_id);
    if (!isSessionAllowedInCurrentMode(key)) return;
    if (!plainContent && !quoteTargetIsSelf) return;
    const isOwner = String(event.user_id) === String(cfg.ownerQQ ?? '');
    const roleState = readRoleState();

    // 若该会话有挂起的提问/审批，先当作回答处理（用当前消息自己的文字，不含引用原文）。
    // 审批只有管理员消息会被消费；群友消息不能因为“审批挂起”而被吞掉，应继续走正常处理。
    const p = pending.get(key);
    if (p && (p.kind === 'question' || isOwner)) {
      await handlePendingAnswer(p, plainContent, key, isOwner);
      return;
    }

    // 静默模式：群友消息不投递给 agent（只记录）；管理员消息照常
    if (roleState.mode === 'silent' && !isOwner) {
      appendActivity(`${key}（静默模式）群友 ${event.user_id}：${textContent.slice(0, 80)}`);
      log(`静默模式，忽略群友消息 ${key}`);
      return;
    }

    // 控制类话语：仅管理员（ownerQQ）可下达；群友触发直接拦截
    if (!isOwner && /进入角色扮演|退出角色扮演|切换角色|设置角色|改角色|换角色|关闭角色扮演|开启角色扮演/.test(plainContent)) {
      await sendToQQ(key, '角色切换仅管理员可在管理端操作，群内不支持。');
      return;
    }

    // 管理命令：仅管理员（ownerQQ）可用，且由桥接直接执行（硬性，不经过模型）
    if (plainContent.startsWith('/')) {
      if (!isOwner) {
        await sendToQQ(key, '管理命令仅管理员可用。');
        return;
      }
      if (plainContent === '/reset' || plainContent === '/new') {
        const resetInfo = resetSessionMapping(key);
        if (resetInfo) {
          // 与 retireSession 一致：先终止 DSH 侧排队的工作，再归档（归档只隐藏会话）。
          try { await api.stopSessionWork(resetInfo.oldSessionId); }
          catch (error) { log(`⚠️ 停止旧会话失败 ${key}：${error?.message ?? error}；请在 DSH 检查旧任务`); }
          try { await api.workspace.archiveSession({ sessionId: resetInfo.oldSessionId }); } catch (error) { log(`⚠️ 归档旧会话失败 ${key}（${resetInfo.oldSessionId}）：${error?.message ?? error}；请在 DSH 检查`); }
          await sendToQQ(key, '已重置会话，下次消息将开新上下文');
        }
        return;
      }
      if (plainContent === '/status') {
        const rs = readRoleState();
        await sendToQQ(key, `会话 ${state.sessions[key] ?? '未创建'}；白名单 ${allowed(kind, id, cfg) ? '通过' : '拦截'}；角色 ${rs.role ?? '无'}；模式 ${rs.mode}`);
        return;
      }
      if (plainContent === '/role' || plainContent.startsWith('/role ')) {
        const name = sanitizeRoleName(plainContent.slice(5).trim());
        if (!name || name === 'off' || name === 'clear') {
          writeRoleState(null, roleState.mode);
          await sendToQQ(key, '已清除角色，恢复正常人格。');
        } else {
          const roleFile = path.join(ROOT, 'roles', name + '.md');
          if (!fs.existsSync(roleFile)) {
            await sendToQQ(key, `角色「${name}」不存在。角色文件放 peer-fleet/roles/ 目录。`);
          } else {
            writeRoleState(name, roleState.mode);
            await sendToQQ(key, `已切换角色：${name}。`);
          }
        }
        return;
      }
      if (plainContent === '/silent' || plainContent === '/quiet') {
        writeRoleState(roleState.role, 'silent');
        await sendToQQ(key, '已进入静默模式：群友消息不再回复，仅管理员可对话。');
        return;
      }
      if (plainContent === '/active' || plainContent === '/speak') {
        writeRoleState(roleState.role, 'active');
        await sendToQQ(key, '已退出静默模式，恢复正常回复。');
        return;
      }
      // 其余 / 开头内容照常发给 DSH（DSH 的斜杠命令原样执行，如 /model）
    }

    // 二代仿真模式（reserved2）：唤醒调度
    if (currentMode === 'reserved2') {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendSocialV2Message(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, event.message_id ?? event.msg_id ?? null, mediaList, event.user_id ?? null, extractForwardIds(event.message ?? []));
      // 二代同样收集群聊黑话学习素材（过滤对端 Bot 发言，避免双 Bot 自学互聊词）
      if (kind === 'group' && String(event.user_id ?? '') !== String(cfg.socialV2?.peer?.peerQQ ?? '')) {
        feedSlangWindow(key, sender, plainContent);
      }
      if (socialV2.paused) {
        appendActivity(`${key} [reserved2] AI 已暂停，消息仅入库不唤醒：${textContent.slice(0, 80)}`);
        return;
      }
      const st = getSocialV2State(key);
      if (!st.bootstrapSent) {
        st.bootstrapSent = true;
        saveSocialV2State();
        scheduleWakeV2(key, 'bootstrap');
      } else {
        const peerQQ = String(cfg.socialV2?.peer?.peerQQ ?? '').trim();
        const quoteTargetIsPeer = (kind === 'group' && cfg.socialV2?.peer?.enabled && peerQQ)
          ? await isQuoteTargetUser(event.message ?? [], kind, id, event.self_id, peerQQ)
          : false;
        const peerRes = kind === 'group'
          ? await peerCoordinator.handleGroupInbound(key, { event, plainContent, quoteTargetIsSelf, quoteTargetIsPeer, wakeReasonFallback: 'group:human' })
          : { handled: false };
        if (!peerRes.handled) {
          const reason = evaluateWakeTriggerV2(key, st, event, kind, textContent, plainContent, quoteTargetIsSelf);
          if (reason) {
            scheduleWakeV2(key, reason);
          }
        }
      }
      appendActivity(`${key} [reserved2] 消息已入未读：${textContent.slice(0, 80)}`);
      return;
    }

    // 黑话学习素材：只从群聊普通消息进入滚动窗口（命令/角色控制语不学；只学当前消息自己的文字，不学引用原文）
    if (kind === 'group') {
      feedSlangWindow(key, event.sender?.card || event.sender?.nickname || String(event.user_id), plainContent);
    }

    // 角色扮演提示注入（仅注入给 agent，不影响群友之间的正常对话语义）
    const roleHint = currentRoleHint();

    // 群聊里带发送者信息，私聊不用；角色提示注入到消息开头（agent 可见）；
    // 管理员消息带身份标记（供 agent 识别，但其权限仍受工具面硬限制）
    const promptText = (roleHint ? roleHint + '\n\n' : '')
      + (isOwner ? '【管理员】' : '')
      + (kind === 'group'
        ? `${event.sender?.card || event.sender?.nickname || String(event.user_id)}：${textContent}`
        : textContent)
      + mediaHintFor(key, messageRef, mediaList);

    appendActivity(`${key} ${isOwner ? '管理员' : '群友'} ${event.sender?.nickname || event.user_id}：${textContent.slice(0, 80)}`);

    // 仿真群友模式：reserved 走状态机（观望/活跃/试探/退场）
    if (isSocialEnabled()) {
      const sender = kind === 'group' ? (event.sender?.card || event.sender?.nickname || String(event.user_id)) : '私聊';
      appendRecentMessage(key, sender, textContent, plainContent, quoteTargetIsSelf, isOwner, mediaList, messageRef); // AI 始终感知
      const st = socialState(key);

      // 退场中：收尾发言发出前不再接话，新消息进入摘要
      if (st.phase === 'exiting') {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 退场中，新消息转入摘要`);
        return;
      }

      // 活跃超时：即使群里一直有人说话，到达随机上限后也主动收尾退场
      if (st.phase === 'active' && triggerActiveDurationExit(key, st, Date.now())) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：${key} 活跃超时退场中，新消息转入摘要`);
        return;
      }

      // 活跃 / 试探中：有新消息 → 保持活跃（或从试探回到活跃）
      if (st.phase === 'active' || st.phase === 'probing') {
        st.phase = 'active';
        st.lastActiveMessageAt = Date.now();
        st.probeDeadline = 0;
        // 私聊：发给你就是叫你，直接即时投递，不等轮询、不参与沉默
        if (kind === 'private') {
          const promptText = `${roleHint ? roleHint + '\n\n' : ''}${isOwner ? '【管理员】' : ''}${textContent}${mediaHintFor(key, messageRef, mediaList)}`;
          scheduleSocialReply(
            key, promptText,
            Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
            Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
            '私聊即时回应',
            false,
            mediaList
          );
          log(`社交模式：${key} 私聊活跃中收到消息，即时投递`);
          return;
        }
        log(`社交模式：${key} 活跃中收到消息，等待批量检测`);
        return;
      }

      // 启动阶段（观望）：触发条件 ① 明确对 AI 说（含引用机器人自己） ② 普通消息小概率
      // 指向性判断只基于当前消息自己的文字，不把引用原文算作“在叫 AI”
      const direct = isDirectAddress(plainContent, event, kind) || quoteTargetIsSelf;
      const randomTrigger = Math.random() < Number(cfg.social?.triggerProbability ?? 0.15);
      if (!direct && !randomTrigger) {
        appendSummary(key, sender, textContent, plainContent, isOwner, mediaList, messageRef);
        log(`社交模式：观望中未触发 ${key}（${sender}：${plainContent.slice(0, 40)}）`);
        return;
      }

      // 触发成功：进入活跃，贴最近上下文 + 当前消息 + 人格（仅此一次），让 AI 回复
      enterActive(key);
      const roleHint = currentRoleHint();
      const currentLine = (isOwner && kind === 'private') ? `【管理员】${sender}：${textContent}` : `${sender}：${textContent}`;
      const directionHint = textContent.includes('[引用') ? DIRECTION_HINT + '\n' : '';
      const replyInstruction = direct
        ? `请回复消息。\n${directionHint}${SPACE_SPLIT_HINT}`
        : `请根据情况决定是否回复。如果不需要回应、想潜水/不接话，请只输出 ${SILENT_MARKER}；否则正常回复。\n${directionHint}${SPACE_SPLIT_HINT}`;
      const promptText = `${roleHint ? roleHint + '\n\n' : ''}【群聊上下文】\n${buildContextBlock(key)}\n【当前消息】${currentLine}${mediaHintFor(key, messageRef, mediaList)}\n\n${replyInstruction}`;
      if (isOwner && kind === 'private') {
        log(`社交模式：管理员私聊触发，立即投递 ${key}`);
        await deliverPrompt(key, promptText, { media: mediaList });
      } else {
        scheduleSocialReply(
          key, promptText,
          Number(cfg.social?.activeReplyDelayMinMs ?? 2000),
          Number(cfg.social?.activeReplyDelayMaxMs ?? 8000),
          '触发进入活跃',
          false,
          mediaList
        );
      }
      return;
    }

    // DSH 重启容错：DSH 不可用时消息入队（不丢），恢复后自动补投
    if (!dshReady) {
      const items = queued.get(key) ?? [];
      if (items.length >= QUEUE_MAX) {
        items.shift();
        log(`队列满（${QUEUE_MAX}），丢弃最旧消息 (${key})`);
      }
      items.push({ promptText, media: mediaList });
      queued.set(key, items);
      const now = Date.now();
      if ((queuedHintAt.get(key) ?? 0) + QUEUE_HINT_COOLDOWN_MS < now) {
        queuedHintAt.set(key, now);
        await sendToQQ(key, '⏳ 系统服务重启中，消息已排队，恢复后自动处理。');
      }
      log(`DSH 不可用，消息入队 (${key})`);
      return;
    }

    let sessionId;
    try {
      sessionId = await ensureSession(key);
    } catch (error) {
      if (String(error?.message ?? error).includes('会话创建期间已重置')) {
        enqueueForRetry(key, promptText, { media: mediaList });
        return;
      }
      throw error;
    }
    let content = [{ type: 'text', text: withSlangContext(promptText) }];
    if (Array.isArray(mediaList) && mediaList.length > 0) {
      const imageParts = await resolveMediaList(mediaList);
      content = [{ type: 'text', text: withSlangContext(promptText) }, ...imageParts];
    }
    if (!isCurrentSession(key, sessionId)) throw new Error('投递前会话已重置或权限已变化');
    // C3: chat 模式下共享会话同样必须预约 sessionTurnRouter，避免私聊回复回落到旧的 reverse.get(sid) 误发至群聊。
    const turnMeta = {
      trigger: 'chat',
      injected: {
        promptChars: typeof content?.[0]?.text === 'string' ? content[0].text.length : String(promptText ?? '').length,
        personaChars: currentPersonaChars()
      }
    };
    const turnQueueToken = sessionTurnRouter.reserve(sessionId, key, reverse, turnMeta);
    let accepted;
    try {
      accepted = await api.sessions.prompt({
        sessionId,
        mode: 'queue',
        content
      });
    } catch (error) {
      sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
      throw error;
    }
    if (!accepted.result.ok) {
      sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
      const errText = `${accepted.result.error.code}: ${accepted.result.error.message}`;
      const safeErrText = shouldAuditKey(key) && SENSITIVE_RE.test(errText) ? '（含敏感信息，已隐藏）' : errText;
      await sendToQQ(key, `⚠️ 消息未被接受：${safeErrText}`);
      return;
    }
    if (accepted.result.value.command) {
      sessionTurnRouter.cancelReservation(sessionId, turnQueueToken);
      // 斜杠命令直接有结果，不走模型
      if (accepted.result.value.command.text) await auditAndSend(key, mdToPlain(accepted.result.value.command.text));
      return;
    }
    if (cfg.ackMessage && currentMode !== 'reserved2') await sendToQQ(key, cfg.ackMessage);
    log(`已投递 ${key}: ${promptText.slice(0, 80)}${promptText.length > 80 ? '…' : ''}`);
  }

  // 取消/拒绝一个挂起的提问或审批，并给 DSH 回执（超时、被新请求覆盖时使用）
  async function cancelPendingEntry(entry) {
    if (!entry) return;
    try {
      if (entry.kind === 'approval') {
        await withTimeout((signal) => api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: 'rejected' }
        }, signal), 5000, '取消挂起回执');
        log(`已取消挂起审批（拒绝回执）: ${entry.eventId ?? entry.rpcId}`);
      } else if (entry.kind === 'question') {
        await withTimeout((signal) => api.respond({
          clientId: entry.clientId,
          eventId: entry.eventId,
          outcome: { kind: 'result', value: { answers: [] } }
        }, signal), 5000, '取消挂起回执');
        log(`已取消挂起提问（空答案回执）: ${entry.eventId ?? entry.rpcId}`);
      }
    } catch (error) {
      log('取消挂起请求回执失败:', error?.message ?? error);
    }
  }

  // 回答挂起的提问/审批
  async function handlePendingAnswer(p, answerText, key, isOwner = false) {
    if (p.kind === 'question') {
      const answers = [];
      for (const q of p.questions) {
        const opts = q.options ?? [];
        const hit = opts.find((o) => o.label.trim().toLowerCase() === answerText.trim().toLowerCase());
        if (hit) answers.push({ id: q.id, selected: [hit.label] });
        else answers.push({ id: q.id, selected: [], custom: answerText });
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: { answers } }
        });
        log(`已回答提问 (${key}):`, receipt);
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('回答问题失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 回答提交失败，请再回复一次。');
      }
      return;
    }
    if (p.kind === 'approval') {
      if (!isOwner) {
        await sendToQQ(key, '审批仅管理员可操作');
        return;
      }
      const t = answerText.trim().toLowerCase();
      let outcome = null;
      for (const w of APPROVE_WORDS) if (t === w) outcome = 'allowed-once';
      for (const w of REJECT_WORDS) if (t === w) outcome = 'rejected';
      if (!outcome) {
        await sendToQQ(key, '请回复「通过」或「拒绝」来决定这个审批');
        return;
      }
      try {
        const receipt = await api.respond({
          clientId: p.clientId,
          eventId: p.eventId,
          outcome: { kind: 'result', value: outcome }
        });
        log(`已处理审批 (${key}): ${outcome}`, receipt);
        await sendToQQ(key, outcome === 'allowed-once' ? '✅ 已通过审批' : '❌ 已拒绝审批');
        // 只有回执成功才移除挂起，且必须仍是同一个挂起（防止期间被新请求覆盖）
        if (pending.get(key) === p) pending.delete(key);
      } catch (error) {
        log('处理审批失败（保留挂起以便重试）:', error.message);
        await sendToQQ(key, '⚠️ 审批回执提交失败，请再回复一次「通过」或「拒绝」。');
      }
      return;
    }
  }

  // 二代拍一拍（notify/poke）事件处理：写入消息流并按需唤醒。
  async function handlePokeNotice(event) {
    if (!event || event.sub_type !== 'poke') return;
    const selfId = event.self_id;
    const groupId = event.group_id ?? event.groupId ?? null;
    const senderIdRaw = event.sender_id ?? event.user_id ?? event.sender?.user_id ?? null;
    const targetIdRaw = event.target_id ?? event.targetId ?? null;
    const senderId = senderIdRaw != null ? String(senderIdRaw) : '';
    const targetId = targetIdRaw != null ? String(targetIdRaw) : '';
    // 自己发出的拍一拍不回灌给 AI（避免把“我拍了别人”当成群友事件）。
    if (senderId && selfId != null && String(senderId) === String(selfId)) return;
    let key;
    let kind;
    let id;
    if (groupId != null) {
      kind = 'group';
      id = String(groupId);
      key = convKey('group', id);
    } else {
      kind = 'private';
      const peer = event.user_id ?? senderId;
      if (!peer) return;
      id = String(peer);
      key = convKey('private', id);
    }
    if (!modeAllowed(key, kind, id, cfg, currentMode)) return;
    if (currentMode !== 'reserved2') {
      appendActivity(`${key} 收到拍一拍事件（非 reserved2，仅记录）：${senderId} -> ${targetId}`);
      return;
    }
    let sender = senderId;
    if (kind === 'group' && senderId) {
      try {
        sender = await resolveGroupMemberName(Number(id), senderId) || senderId;
      } catch (error) { log(`⚠️ 群成员昵称解析失败 ${id}:${senderId}：${error?.message ?? error}`); }
    }
    const targetIsSelf = !!targetId && selfId != null && String(targetId) === String(selfId);
    const isOwner = String(senderId) === String(cfg.ownerQQ ?? '');
    const msg = appendSocialV2Poke(key, {
      sender,
      userId: senderId || null,
      targetId: targetId || null,
      targetIsSelf,
      isOwner,
      groupId: groupId != null ? String(groupId) : null,
      action: event.action,
      suffix: event.suffix
    });
    appendActivity(`${key} 拍一拍事件：${msg.text.slice(0, 80)}`);
    if (currentMode !== 'reserved2') return;
    if (socialV2.paused) return;
    const st = getSocialV2State(key);
    if (!st.bootstrapSent) {
      st.bootstrapSent = true;
      saveSocialV2State();
      scheduleWakeV2(key, 'bootstrap');
    } else if (st.wakeConfig?.triggers?.poke) {
      scheduleWakeV2(key, 'poke');
    }
  }

  async function registerPending(key, entry) {
    const existing = pending.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      pending.delete(key);
      log(`新挂起请求覆盖旧请求 (${key})`);
      cancelPendingEntry(existing).catch(() => {});
    }
    const timer = setTimeout(() => {
      if (pending.get(key) === entry) {
        pending.delete(key);
        log(`挂起请求超时 (${key})`);
        cancelPendingEntry(entry).catch(() => {});
        sendToQQ(key, '⏰ 等待回答超时，已取消该请求');
      }
    }, cfg.questionTimeoutMs);
    entry.timer = timer;
    pending.set(key, entry);
  }

  // DSH 事件流 → QQ
  //
  // ⚠️ 空闲超时看门狗（2026-10-18 加，code-review Spec 轴指出）
  //
  // 背景：`api.events.mux({})` 不传 signal 时，dsh-client 会自己造一个
  // AbortController，但**没有任何地方能 abort 它**；生成器的唯一等待点是
  //     await new Promise((resolve) => { wake = resolve; });
  // 唤醒来源只有四个：收到 WS 消息 / close / error / sig.abort()。
  //
  // 如果连接**半开**（TCP 还活着，但对端不再推数据、也不发 FIN），这四个
  // 来源一个都不触发 → pumpMux 永久阻塞在那一行：不重连、不进 finally、
  // 所有 turn/end 丢失，而 `dshReady` 仍是 true（HTTP 走独立连接，checkDsh
  // 探活一切正常）。**只能重启进程才能恢复。**
  //
  // 这正是"静默失联"的第三种形态（前两种：装配失败、端口漂移）。
  //
  // 修法：外部持有 AbortController，超过 IDLE_MS 没收到任何帧就 abort，
  // 让 `for await` 抛错退出 → 走 catch → 进 finally 清理 → 3 秒后重连。
  //
  // 【2026-10-31 调整】原来 5 分钟阈值导致**每 5 分钟必断一次**（日志 17:11/17:16/…/18:03
  // 全是「空闲 300s」）。断一次本身的代价是：finally 里 collectors.clear() 会丢掉在飞回合的
  // 已累积文本，且 toolCallNames 被清后随后到达的 tool/result 认不出 callId → chat/reserved 下
  // 自动转发会把同一段话再发一遍（审计里的 C5）。真正该防的是「半开连接」，而空闲本身并不危险。
  // 两处调整：
  //   ① 阈值 5min → 15min：reserved2 的空闲是常态，不需要那么敏感；
  //   ② **有在飞回合时不重连**，等回合结束再说 —— 这是丢回复的直接来源。
  // 注意：不能改成「HTTP 探活成功就不断」，因为半开连接的典型特征正是 HTTP 好好的、事件流不动。
  const MUX_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
  const MUX_WATCHDOG_TICK_MS = 30 * 1000;
  let muxIdleSkippedAt = 0;

  // 重连指数退避（2026-11-11）：固定 3s 硬重试曾在 DSH 宕机时 2 分钟打出 133 次失败。
  // 3s 起步、逐次翻倍、60s 封顶、±20% 抖动；连接只要「活过 60s 或收到过任何帧/pong」
  // 就视为恢复健康，计数清零。纯函数抽出便于单测。
  const MUX_BACKOFF_BASE_MS = 3000;
  const MUX_BACKOFF_CAP_MS = 60_000;
  const MUX_BACKOFF_RESET_MS = 60_000;
  function muxBackoffDelay(failStreak, rand = Math.random) {
    if (failStreak <= 0) return MUX_BACKOFF_BASE_MS;
    const exp = Math.min(MUX_BACKOFF_BASE_MS * 2 ** (failStreak - 1), MUX_BACKOFF_CAP_MS);
    return Math.round(exp * (0.8 + rand() * 0.4));
  }
  let muxFailStreak = 0;

  async function pumpMux() {
    for (;;) {
      let lastFrameAt = Date.now();
      let gotAliveSignal = false;
      const attemptStart = Date.now();
      const idleCtl = new AbortController();
      const watchdog = setInterval(() => {
        const idle = Date.now() - lastFrameAt;
        if (idle < MUX_IDLE_TIMEOUT_MS) return;
        // 有在飞回合时**绝不重连**：finally 里 collectors.clear() 会把该回合已累积的文本丢掉，
        // 且 toolCallNames 被清后，随后到达的 tool/result 认不出 callId → 自动转发把同一段话再发一遍。
        // 堵在这里等回合自然结束，比"为了自愈而丢一轮回复"划算。
        const inflight = (collectors ? collectors.size : 0) + (pendingWakeKeys ? pendingWakeKeys.size : 0);
        if (inflight > 0 && idle < MUX_IDLE_TIMEOUT_MS * 3) {
          if (Date.now() - muxIdleSkippedAt > 5 * 60 * 1000) {
            muxIdleSkippedAt = Date.now();
            log(`[mux] 空闲 ${Math.round(idle / 1000)}s，但仍有 ${inflight} 个在飞回合/待唤醒 → 暂不重连`);
          }
          return;
        }
        log(`⚠️ DSH 事件流空闲 ${Math.round(idle / 1000)}s 无任何帧（疑似半开连接）→ 主动断开重连`);
        try { idleCtl.abort(new Error('mux idle timeout')); } catch {}
      }, MUX_WATCHDOG_TICK_MS);
      if (watchdog.unref) watchdog.unref();

      try {
        log('连接 DSH 事件流…');
        // onAlive：WS pong/任何帧都喂看门狗——空闲但健康的连接不再被 15min 误断。
        for await (const envelope of api.events.mux({}, idleCtl.signal, undefined, {
          onAlive: () => { lastFrameAt = Date.now(); gotAliveSignal = true; }
        })) {
          lastFrameAt = Date.now();
          gotAliveSignal = true;
          const frame = envelope.payload;
          // 会话开场快照：只喂 token 账本。它含**历史** turn/end，绝不能让它们走
          // session/event 通道 —— 否则桥接会把早已结束的回合当成新回合去发 QQ 回复。
          if (frame.type === 'session/snapshot') {
            recordSessionSnapshot(frame.sessionId, frame.snapshot);
            continue;
          }
          if (frame.type === 'session/event') {
            // Token 记账放在最前面：无论会话是否仍属当前模式/是否学习会话，
            // 花掉的钱都是真的，都必须入账（归属由 resolveKey 决定）。
            recordSessionUsage(frame.sessionId, frame.event);
            const key = frame.event.type === 'turn/start'
              ? (sessionTurnRouter.onTurnStart(frame.sessionId, reverse) || resolveSessionKey(frame.sessionId))
              : resolveSessionKey(frame.sessionId);
            if (!key) {
              // 黑话学习会话：只收集 turn，不发送 QQ，并唤醒等待中的学习任务。
              if (learnerSessions.has(frame.sessionId)) {
                const learnerCollector = learnerCollectors.get(frame.sessionId) ?? createTurnCollector();
                learnerCollectors.set(frame.sessionId, learnerCollector);
                const learnerEnded = learnerCollector.push(frame.event);
                if (learnerEnded) {
                  learnerCollectors.delete(frame.sessionId);
                  const waiters = learnerWaiters.get(frame.sessionId) ?? [];
                  const waiter = waiters.shift();
                  if (waiters.length === 0) learnerWaiters.delete(frame.sessionId);
                  if (waiter) {
                    clearTimeout(waiter.timer);
                    if (learnerEnded.reason.kind === 'completed' && learnerEnded.text.trim()) {
                      waiter.resolve(learnerEnded.text);
                    } else {
                      waiter.reject(new Error(`学习会话 turn 未正常完成：${learnerEnded.reason.kind}`));
                    }
                  }
                  // 旧学习会话 turn 结束后从集合移除，避免残留
                  if (frame.sessionId !== slangLearnerSessionId) learnerSessions.delete(frame.sessionId);
                }
              }
              continue;
            }
            // 追踪当前 turn 是否成功调用过 MCP 发送类工具：
            if (!isCurrentSession(key, frame.sessionId)) continue;
            // 只有“发送成功”才跳过自动转发；如果工具调用失败，仍允许 AI 的文本正常发出。
            if (frame.event.type === 'turn/start') {
              sendToolSucceededSessions.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              const nowTurn = Date.now();
              v2TurnStartAt.set(frame.sessionId, nowTurn);
              v2TurnProgressAt.set(frame.sessionId, nowTurn);
              // 新回合已成功开启：清除上一轮取消冷却，避免紧接着的新死回合被迫硬等冷却窗。
              lastCancelAt.delete(frame.sessionId);
              // 记录当前 turn 号：发言配额靠它区分「同轮合法连发」与「跨轮重发」。
              // 只需在 turn/start 覆写，不需要在 turn/end 删除 —— 过期值不会造成漏拦，
              // 因为下一个 turn 一开就会把它覆盖掉。
              v2CurrentTurnBySession.set(frame.sessionId, frame.event.data?.turn);
            }
            if (
              frame.event.type === 'step/start' ||
              frame.event.type === 'tool/call' ||
              frame.event.type === 'tool/result' ||
              frame.event.type === 'assistant/message'
            ) {
              v2TurnProgressAt.set(frame.sessionId, Date.now());
            }
            if (frame.event.type === 'tool/call') {
              const toolName = String(frame.event.data?.name ?? '');
              const callId = frame.event.data?.callId;
              const rawArgs = frame.event.data?.arguments ?? frame.event.data?.input ?? frame.event.data;
              const args = sanitizeToolArgs(rawArgs);
              const targetKey = extractToolTargetKey(rawArgs) || key;
              appendToolLog({
                type: 'call',
                time: new Date().toISOString(),
                key: targetKey,
                ...(targetKey !== key ? { sessionKey: key } : {}),
                sessionId: frame.sessionId,
                tool: toolName,
                args,
              });
              if (callId != null) {
                if (toolCallStartedAt.size > 1000) toolCallStartedAt.clear();
                toolCallStartedAt.set(`${frame.sessionId}:${callId}`, Date.now());
                if (toolCallTargetKeys.size > 1000) toolCallTargetKeys.clear();
                toolCallTargetKeys.set(`${frame.sessionId}:${callId}`, targetKey);
              }
              // 记录「这一轮在玩手机」：手机工具是按名字的固定命名空间（mcp__phone__*）。
              // 两个命名空间都可能出现（snowluma 的拼写别名机制没有涉及 phone），
              // 所以直接按 'phone__' 片段匹配，不依赖前缀是否被改写。
              if (/^mcp__phone__/.test(toolName) || /^phone__/.test(toolName)) {
                phoneActiveSessions.add(frame.sessionId);
                lastPhoneToolAt.set(frame.sessionId, Date.now());
                // 手机任务续摊：只累计「操作型」调用。若本轮从未有过操作型调用，
                // 这个 Map 里就不会出现该 key，续摊自然不触发（纯聊天的隔离点之一）。
                if (isPhoneOpTool(toolName)) {
                  const nowOps = Date.now();
                  const pt = phoneTaskSessions.get(key) ?? {
                    startedAt: nowOps, resumeCount: 0, lastOpsAt: 0, turnOps: 0,
                  };
                  pt.lastOpsAt = nowOps;
                  pt.turnOps = (pt.turnOps || 0) + 1;
                  phoneTaskSessions.set(key, pt);
                }
              }
              if (callId != null) {
                if (isSendToolName(toolName)) {
                  let pending = pendingSendToolCalls.get(frame.sessionId);
                  if (!pending) {
                    pending = new Set();
                    pendingSendToolCalls.set(frame.sessionId, pending);
                  }
                  pending.add(callId);
                }
                let nameMap = toolCallNames.get(frame.sessionId);
                if (!nameMap) {
                  nameMap = new Map();
                  toolCallNames.set(frame.sessionId, nameMap);
                }
                nameMap.set(String(callId), toolName);
              }
            }
            if (frame.event.type === 'tool/result') {
              const callId = frame.event.data?.message?.source?.callId;
              const toolName = callId != null ? (toolCallNames.get(frame.sessionId)?.get(String(callId)) ?? '') : '';
              const resultBlock = frame.event.data?.message?.content?.[0];
              const resultError = frame.event.data?.message?.isError === true || resultBlock?.isError === true;
              const errorText = resultError ? String(resultBlock?.text ?? resultBlock?.error ?? frame.event.data?.message?.error ?? '') : '';
              const timingKey = callId != null ? `${frame.sessionId}:${callId}` : null;
              const startedAt = timingKey ? toolCallStartedAt.get(timingKey) : undefined;
              const targetKey = (timingKey ? toolCallTargetKeys.get(timingKey) : '') || key;
              if (timingKey) {
                toolCallStartedAt.delete(timingKey);
                toolCallTargetKeys.delete(timingKey);
              }
              appendToolLog({
                type: 'result',
                time: new Date().toISOString(),
                key: targetKey,
                ...(targetKey !== key ? { sessionKey: key } : {}),
                sessionId: frame.sessionId,
                tool: toolName,
                ok: !resultError,
                error: errorText ? sanitizeToolArgs(errorText) : null,
                durationMs: Number.isFinite(startedAt) ? Date.now() - startedAt : null,
                outcome: summarizeToolResult(resultBlock)
              });
              if (callId != null) {
                toolCallNames.get(frame.sessionId)?.delete(String(callId));
                const pending = pendingSendToolCalls.get(frame.sessionId);
                if (pending?.has(callId)) {
                  pending.delete(callId);
                  if (pending.size === 0) pendingSendToolCalls.delete(frame.sessionId);
                  if (!resultError) {
                    sendToolSucceededSessions.add(frame.sessionId);
                  }
                }
              }
            }
            const collector = collectors.get(frame.sessionId) ?? createTurnCollector();
            collectors.set(frame.sessionId, collector);
            const ended = collector.push(frame.event);
            if (ended) {
              // 2026-11-01（方案②）：把「动作被 DSH 丢掉」这件事记进日志。
              //
              // 背景：`finish.kind === 'max-tokens'` 时，DSH 会把该步**全部** tool-call 从
              // message.content 里剔除，并在执行工具前直接 return（见
              // dsh-llm/lib/types/assembler.js 的 assembled() 与 dsh-agent-loop 的 max-tokens 分支）。
              // 参数可能已经完整产出、block-end 都发了，却静默作废 —— 模型侧表现为
              // 「动作做到一半被拽走」，而桥接此前**一行日志都没有**，事后无从追查。
              // 这里只在真的发生时记一条，正常回合零开销、零噪音。
              if (ended.droppedToolCalls > 0) {
                log(
                  `⚠️ 动作被丢弃 ${key ?? frame.sessionId}：turn ${ended.turn} 本步产出 ` +
                  `${ended.streamedToolCalls} 个工具调用，只有 ${ended.keptToolCalls} 个被保留，` +
                  `${ended.droppedToolCalls} 个被 DSH 丢弃（finish=${ended.reason?.kind ?? '?'}）。` +
                  `模型会以为「这一步什么都没做」。`
                );
                appendActivity(
                  `${key ?? frame.sessionId} 动作被丢弃 ${ended.droppedToolCalls} 个` +
                  `（finish=${ended.reason?.kind ?? '?'}，turn ${ended.turn}）`
                );
              }
              // 本轮是否会「把发送调用写成正文、由桥接捞回代发」。
              // 用途：turn/end 里的「防遗忘提醒」排在捞回**之前**，它会在同一毫秒再叫醒模型一次；
              // 模型不知道桥接已代发，于是下一轮把同一句重新生成一遍 —— 这就是重复的主因 C1
              // （2026-10-31 审计）。捞回本身就是"发过言"，不该再提醒它收尾。
              // 本轮是否「已经算说过话/收过尾」——两种情况都算：
              //   ① 正文里是可捞回的**发送**调用（桥接会代发）
              //   ② 正文里是**非发送工具**（set_wake_config / mark_read / memory_append），
              //      桥接会代执行 —— 实测 18:43 就是栽在这：它把 set_wake_config 写成正文，
              //      捞回 0 条 → willRecover=false → 提醒照发 → 模型被叫醒又重写一遍同一段 XML。
              const willRecover = currentMode === 'reserved2'
                && ended.reason?.kind === 'completed'
                && typeof ended.text === 'string'
                && (() => {
                  const plain2 = mdToPlain(ended.text);
                  if (previewRecoverableCount(plain2) > 0) return true;
                  const inv = parseTextifiedInvocation(plain2);
                  return !!(inv && TEXTIFIED_REPLAY_PATHS[inv.tool]);
                })();
              // reserved2 无行动兜底：普通唤醒回合若既没发消息、也没 mark_read / set_wake_config，
              // 则累计 noActionCount；达到阈值后自动重置 WakeConfig，避免 AI 卡死。
              const silentQueueNow = social.silentTurns.get(frame.sessionId) ?? [];
              const isSilentTurn = silentQueueNow.length > 0;
              if (currentMode === 'reserved2' && key && !isSilentTurn) {
                const st = getSocialV2State(key);
                const turnStart = v2TurnStartAt.get(frame.sessionId) ?? 0;
                const actionTaken = sendToolSucceededSessions.has(frame.sessionId) || (turnStart > 0 && st.lastActionAt >= turnStart);
                const turnErrMsg = ended?.reason?.kind === 'error' ? String(ended.reason.error?.message ?? '') : '';
                const isChannelError = Boolean(turnErrMsg && looksLikeChannelFailureV2(turnErrMsg));
                if (actionTaken && !isChannelError) {
                  st.wakeConfig.noActionCount = 0;
                  // 只有「有动作/有产出」才算通道健康 —— 显式传入该回合实际通道，避免在途备用回合误清主通道退避。
                  const usedModel = sessionModels.get(frame.sessionId);
                  const usedChannel = usedModel?.provider && usedModel?.model ? `${usedModel.provider}/${usedModel.model}` : '';
                  fallbackController.noteTurnHealthy(usedChannel);
                } else {
                  st.wakeConfig.noActionCount = (st.wakeConfig.noActionCount || 0) + 1;
                  // [v9] **通道不可用的关键信号**：回合结束了，但一个字都没产出、也没做任何动作。
                  //
                  // 为什么必须靠这里判断：实测（2026-10-14）通道限流时，DSH 的 prompt 请求是
                  // "成功"的（prompt 被接受），失败发生在**回合内部**，桥接从投递结果里
                  // 看不到任何异常——投递返回 ok，日志一片安静，只有机器人不说话。
                  // 而一个能工作的模型，哪怕决定不发言，也至少会产出一点文本。
                  // 所以「零输出 + 零动作」是通道坏掉最可靠的可用信号。
                  const isAbortedTurn = ended?.reason?.kind === 'aborted' || ended?.reason?.kind === 'cancelled';
                  const producedText = String(ended?.text ?? '').trim();
                  if (!isAbortedTurn && (!producedText || isChannelError)) {
                    const failDetail = turnErrMsg || `reason=${ended?.reason?.kind ?? '?'}`;
                    const rotated = noteChannelFailureV2(isChannelError ? '回合通道错误' : '回合无任何输出', failDetail, 2);
                    // [v9] 降级了还不够：这一轮是**因为通道坏掉而失败**的，而 DSH 当时
                    // "接受"了投递，所以桥接不会走 requeue 路径 —— 用户那条消息就没人再管了。
                    // 这里显式把它放回队列，等清扫器用**新通道**重试，整条链才闭环。
                    //
                    // 判据不能只看 st.unread：唤醒提示里已经带上了那批消息，unread 可能已空。
                    // 所以再看「这次唤醒本身是不是由消息触发的」——若是（private/poke/@…），
                    // 说明确实有人在等回复，必须重试。
                    const messageDriven = /^(private|poke|atMention|question|speaker|keyword|group|timeout|cron:)/.test(String(st.lastWakeReason ?? ''));
                    const hasPending = (Array.isArray(st.unread) && st.unread.length > 0) || messageDriven;
                    if (rotated && hasPending) {
                      // ⚠️ 不能在这里直接塞进 pendingWakeReasons：紧随其后的「turn/end 补发」
                      // 逻辑会用「消息是否仍未读」判断这条唤醒还有没有意义，而此刻 unread
                      // 往往是空的（消息已经随唤醒提示送进模型了），于是它会被当成
                      // "已由本回合处理"而丢掉 —— 实测日志原文：
                      //   「繁忙期间唤醒 private@seq366 已被当前回合处理，跳过补发」
                      // 所以延后到本回合彻底收尾之后，直接安排一次唤醒（那时集合已清理干净）。
                      setTimeout(() => {
                        try {
                          log(`[fallback] 通道降级后重试未获回复的消息 ${key}（已用新通道 ${cfg.dsh?.provider}/${cfg.dsh?.model}）`);
                          scheduleWakeV2(key, 'fallbackRetry');
                        } catch (error) {
                          log(`[fallback] 降级重试安排失败 ${key}: ${error?.message ?? error}`);
                        }
                      }, 8000)?.unref?.();
                    }
                  }
                  const limit = Number(cfg.socialV2?.wake?.noActionLimit) || 3;
                  if (st.wakeConfig.noActionCount >= limit) {
                    log(`[reserved2] ${key} 连续 ${st.wakeConfig.noActionCount} 次唤醒无行动，重置唤醒配置`);
                    st.wakeConfig = defaultWakeConfigV2();
                    st.bootstrapSent = true;
                    st.wakeConfig.noActionCount = 0;
                  }
                }
                saveSocialV2State();
              }
              v2TurnStartAt.delete(frame.sessionId);
              v2TurnProgressAt.delete(frame.sessionId);
              collectors.delete(frame.sessionId);
              sessionTurnRouter.onTurnEnd(frame.sessionId);
              const sendToolSucceeded = sendToolSucceededSessions.has(frame.sessionId);
              sendToolSucceededSessions.delete(frame.sessionId);
              // 先取本轮「玩过手机」的快照，再清理信号。
              // 快照要活到下面的防遗忘判定（约 30 行后）才用完，所以用局部常量带过去，
              // 不能在拼写清理区就把 Set 清掉。
              const playedPhoneThisTurn = phoneActiveSessions.has(frame.sessionId);
              const lastPhoneAtThisTurn = lastPhoneToolAt.get(frame.sessionId) ?? 0;
              phoneActiveSessions.delete(frame.sessionId);
              lastPhoneToolAt.delete(frame.sessionId);
              pendingSendToolCalls.delete(frame.sessionId);
              toolCallNames.delete(frame.sessionId);
              // 标记本次 turn 是否为“活跃超时退场”发言（用于准确回到观望，避免把旧回复误判为退场）
              const isFarewell = social.exitingSessions.has(frame.sessionId);
              if (isFarewell) social.exitingSessions.delete(frame.sessionId);
              // 摘要投喂触发的 turn：回复静默（不发送到 QQ）。
              // 用 FIFO 时间戳队列 + 超时回收，避免计数残留吞掉后续正常回复。
              const silentQueue = social.silentTurns.get(frame.sessionId) ?? [];
              const silentNow = Date.now();
              while (silentQueue.length && silentNow - silentQueue[0].ts > SILENT_TURN_TIMEOUT_MS) silentQueue.shift();
              if (silentQueue.length > 0) {
                silentQueue.shift();
                if (silentQueue.length > 0) social.silentTurns.set(frame.sessionId, silentQueue);
                else social.silentTurns.delete(frame.sessionId);
                log(`摘要投喂 turn 结束，静默 (${key})`);
                continue;
              }
              // reserved2 防遗忘：每次唤醒回合结束时，若 AI 没有调用 qq_set_wake_config 设置下一次唤醒条件，
              // 则发送提醒；连续未设置达到上限后重置为默认唤醒配置。静默/后台提醒回合已在上方 continue，不触发。
              //
              // [2026-10-20] 「玩手机」也算有效行动。改动前只认 set_wake_config / mark_read，
              // 于是 bot 整轮都在 phone_* 上翻页、截图、点视频时被判定「无行动」，
              // 连续几轮后配置被重置成默认值 —— 这就是用户看到的「莫名沉睡」。
              // 现在只要本轮调过 phone_*，就视为它在正常干活：不发提醒、不累加 miss、不重置配置。
              if (pendingWakeKeys.has(key)) {
                pendingWakeKeys.delete(key);
                disarmPendingWakeLease(key);
                const playedPhone = playedPhoneThisTurn;
                const turnErrored = ended.reason?.kind === 'error';
                const turnAborted = ended.reason?.kind === 'aborted' || ended.reason?.kind === 'cancelled';
                if (wakeConfigUpdatedKeys.has(key) || markReadCalledKeys.has(key) || playedPhone || willRecover || turnErrored || turnAborted) {
                  ensureWakeableV2(getSocialV2State(key), { key });
                  wakeConfigUpdatedKeys.delete(key);
                  markReadCalledKeys.delete(key);
                  wakeConfigMissCount.delete(key);
                  if (turnAborted) {
                    log(`[reserved2] ${key} 回合被中止（reason=aborted），跳过防遗忘提醒，保持安全唤醒并释放后续队列`);
                  } else if (turnErrored) {
                    log(`[reserved2] ${key} 回合异常结束（reason=error），跳过防遗忘提醒，保持安全唤醒`);
                  } else if (playedPhone) {
                    const since = Date.now() - (lastPhoneAtThisTurn || Date.now());
                    log(`[reserved2] ${key} 本轮在玩手机（最近一次 phone_* 工具 ${Math.round(since / 1000)}s 前），视为有效行动，不要求收尾`);
                  }
                } else {
                  const currentMiss = (wakeConfigMissCount.get(key) ?? 0) + 1;
                  const maxReminders = Number(cfg.socialV2?.wake?.maxWakeConfigReminders) || 2;
                  if (currentMiss < maxReminders) {
                    wakeConfigMissCount.set(key, currentMiss);
                    pendingWakeKeys.add(key);
                    armPendingWakeLease(key);
                    deliverPrompt(key, buildWakeReminderPromptV2(key)).then((result) => {
                      if (result && result.ok === false) {
                        pendingWakeKeys.delete(key);
                        disarmPendingWakeLease(key);
                      }
                    }).catch((error) => {
                      pendingWakeKeys.delete(key);
                      disarmPendingWakeLease(key);
                      log(`[reserved2] ${key} 唤醒提醒投递失败: ${error?.message ?? error}`);
                    });
                    log(`[reserved2] ${key} 未设置唤醒条件，发送提醒 (${currentMiss}/${maxReminders})`);
                  } else {
                    const st = getSocialV2State(key);
                    st.wakeConfig = defaultWakeConfigV2();
                    saveSocialV2State();
                    log(`[reserved2] ${key} 连续未设置唤醒条件，已重置为默认唤醒配置`);
                  }
                }
              }
              const hasQueuedHumanWakeForKey = (k) => {
                const pending = getSocialV2State(k)?.pendingWakeReasons;
                if (!Array.isArray(pending) || pending.length === 0) return false;
                return pending.some((item) => {
                  const r = String(item?.reason ?? '');
                  return r === 'group:human' || r === 'atMention' || r === 'nameMention' || r === 'question' || r === 'poke' || r.startsWith('keyword:');
                });
              };
              if (!willRecover) {
                peerCoordinator.notifyTurnEnded(key, { sent: sendToolSucceeded, hasQueuedHumanWake: hasQueuedHumanWakeForKey(key) });
              }
              // ── 手机任务续摊：回合结束后若它刚还在操作手机，就主动排一次「继续刷」 ──
              //
              // 这是本次修复的核心。QQ 桥接是回合制的：一次唤醒 = 一串工具调用 + 必须收尾，
              // 回合一结束 bot 就"下班"，没有任何机制能自己开下一轮，只能干等用户说话。
              // 中午实测（2026-10-22）：12:44:15~12:53:41 共 9 分钟零 phone_* 调用，
              // 每次都得用户回一句才把它推回手机。这里补上"自己叫自己"的能力。
              //
              // 位置刻意放在 turn/end 主流程内、防遗忘判定之后：此刻本轮工具调用已全部
              // 统计完毕；且「是否收尾」不影响续摊决策——刷手机本身就是有效行动。
              //
              // 隔离性：纯聊天时 phoneTaskSessions 里根本没有该 key（因为本轮零操作型调用），
              // 这段整体不会执行，对正常聊天零影响。
              {
                const cfgPT = cfg.socialV2?.phoneTask ?? {};
                const pt = phoneTaskSessions.get(key);
                if (pt) {
                  const nowResume = Date.now();
                  const resumeDelay = Math.max(1000, Number(cfgPT.resumeDelayMs) || 45000);
                  const activeWindow = Math.max(0, Number(cfgPT.activeWindowMs) || 90000);
                  const minOps = Math.max(1, Number(cfgPT.minOpsPerTurn) || 2);
                  const maxCount = Math.max(1, Number(cfgPT.maxResumeCount) || 70);
                  const maxSession = Math.max(0, Number(cfgPT.maxSessionMs) || 2700000);
                  const turnOps = pt.turnOps || 0;
                  pt.turnOps = 0; // 本轮计数已消费，重置留给下一轮

                  if (cfgPT.resumeEnabled === false) {
                    clearPhoneTaskV2(key, '续摊总开关已关闭');
                  } else if (maxSession > 0 && nowResume - (pt.startedAt || nowResume) >= maxSession) {
                    clearPhoneTaskV2(key, `已达单次会话上限 ${Math.round(maxSession / 60000)} 分钟`);
                  } else if (pt.resumeCount >= maxCount) {
                    clearPhoneTaskV2(key, `已达最大续摊次数 ${maxCount}`);
                  } else if (nowResume - (pt.lastOpsAt || 0) > activeWindow) {
                    // ★顺序很关键★：窗口过期必须**先于**「本轮操作不足」判断。
                    //
                    // 若放在后面，纯聊天回合（turnOps=0）会先命中 keep 分支而永远不清除，
                    // 任务将永久残留在 Map 里；此后只要它偶发碰两次手机（lastOpsAt 被刷新），
                    // 就可能误触发一次续摊。仿真（场景7）捕获了这个顺序错误。
                    clearPhoneTaskV2(key, `已超过 ${Math.round(activeWindow / 1000)}s 没有手机操作`);
                  } else if (turnOps < minOps) {
                    // 本轮几乎没碰手机：通常是**被用户插话打断**（它回一句话，没继续翻）。
                    //
                    // 关键：这里**不能**清除任务。中午实测的病症正是「我回一句，它就不刷了」——
                    // 若打断即结束任务，用户每次说话都会把它的手机任务掐掉，等于没修。
                    // 保留任务、本轮不续摊即可：它若在窗口内又操作了手机，续摊会自动恢复；
                    // 若一直不碰，则由上面的窗口过期分支清除（不会永久残留）。
                    // 另外被插话那一轮会排 replyCheck（30~45s），届时 phoneTaskLine 仍会注入，
                    // 提示它「回去接着刷」——两条路都能把它送回去。
                    log(`[reserved2] ${key} 本轮操作 ${turnOps} 次（低于 ${minOps}），本次不续摊；任务保留待窗口过期`);
                  } else {
                    pt.resumeCount = (pt.resumeCount || 0) + 1;
                    const scheduled = schedulePhoneResumeV2(key, resumeDelay);
                    log(`[reserved2] ${key} 手机任务续摊 ${pt.resumeCount}/${maxCount}（本轮操作 ${turnOps} 次）`
                      + (scheduled ? `，${Math.round(resumeDelay / 1000)}s 后继续刷` : '，但已有唤醒在排队，本次跳过'));
                  }
                }
              }
              // 繁忙期间被暂存的唤醒原因：当前 turn 结束后补一次，避免关键 @/提问被漏掉。
              // 共享模式下会一并扫描共用同一 sessionId 的所有入口，按优先级挑一条立即补发。
              {
                const candidateKeys = cfg.sharedSession ? keysSharingSession(frame.sessionId) : [];
                const rawKeys = candidateKeys.includes(key) ? candidateKeys : [key, ...candidateKeys];
                const targetKeys = rawKeys.filter((k) => !peerCoordinator.isWaitingForFirst(k));
                const picked = pickNextPendingWakeCandidate({
                  targetKeys,
                  getSocialV2State,
                  wakePriority: (_k, reason) => wakePriorityV2(reason, cfg)
                });
                if (picked) {
                  log(`[reserved2] ${picked.key} 补发繁忙期间积压的唤醒：${picked.item.reason}@seq${picked.item.seq}`);
                  scheduleWakeV2(picked.key, picked.item.reason, {
                    immediate: true,
                    ...(picked.item.cronJob ? { cronJob: picked.item.cronJob } : {}),
                    ...(picked.item.proactiveContext ? { proactiveContext: picked.item.proactiveContext } : {})
                  });
                }
              }
              if (ended.reason.kind === 'completed' && ended.text.trim()) {
                const plain = mdToPlain(ended.text);
                // 纯 Markdown/空白输出按“无文本”处理，避免后续 planSocialTimeline 拿空串崩溃。
                if (!plain.trim()) {
                  log(`agent 回复为空（仅格式/空白）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 空退场回合，回到观望`);
                    }
                  }
                  continue;
                }
                // 社交模式静默标记：AI 主动选择“潜水/不接话”，不发送到 QQ
                if (isSilentMarker(plain)) {
                  log(`社交模式：AI 选择静默（${SILENT_MARKER}）(${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场选择静默，回到观望`);
                    }
                  }
                  continue;
                }
                // 本回合已经通过 MCP 发送工具成功发出消息：跳过自动转发，避免重复发送。
                if (sendToolSucceeded) {
                  if (willRecover) peerCoordinator.notifyTurnEnded(key, { sent: true, hasQueuedHumanWake: hasQueuedHumanWakeForKey(key) });
                  log(`工具已发送消息，跳过自动转发 (${key})`);
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 工具发送后退场完成，回到观望`);
                    }
                  }
                  continue;
                }
                // 审计（对完整文本执行，避免截断漏判；这里只判断，不发送，避免双重发送）
                //
                // 文本化工具调用（MCP 超时把调用写成正文）一律不进 QQ —— 这条路径后面
                // 是 planSocialTimeline + sendToQQ，绕开了 auditAndSend，所以必须在这里拦。
                // 能捞回 <messages>["…"] 就单独发（那是模型真想说的话）。
                if (currentMode === 'reserved2' && looksLikeTextifiedToolCall(plain)) {
                  const recovered = recoverTextifiedMessages(plain);
                  log(`⚠️ 文本化工具调用已拦截（MCP 未返回）(${key})${recovered.length ? `，捞回 ${recovered.length} 条正文` : ''}`);
                  appendActivity(`${key} 文本化工具调用已拦截${recovered.length ? `（捞回 ${recovered.length} 条）` : ''}`);
                  // 捞回 0 条：可能是把「收尾/记账类工具」写成了正文（等于没执行）→ 代它执行一次
                  if (!recovered.length) {
                    const rp = await replayTextifiedNonSendCall(key, plain);
                    if (rp.ok) {
                      log(`↺ 文本化非发送工具已代执行：${rp.tool} (${key})`);
                      appendActivity(`${key} 文本化非发送工具已代执行：${rp.tool}`);
                    } else if (rp.tool || rp.why !== 'no-tool-name') {
                      log(`↺ 文本化非发送工具未代执行（${rp.why}）：${rp.tool || '未知'} (${key})`);
                    }
                  }
                  let toSend = recovered;
                  let blockedByPolicy = false;
                  if (toSend.length && (shouldBlockSilentReply(key) || socialV2.paused)) {
                    log(`   ↳ 静默或暂停状态，丢弃捞回的 ${toSend.length} 条正文 (${key})`);
                    toSend = [];
                    blockedByPolicy = true;
                  }
                  if (toSend.length) {
                    const stLim = getSocialV2State(key);
                    const sendCfgLim = cfg.socialV2?.send ?? {};
                    const nowLim = Date.now();
                    const maxPerMinute = Number(sendCfgLim.maxSendPerMinute) || 0;
                    const maxPerHour = Number(sendCfgLim.maxSendPerHour) || 0;
                    const recentMin = (stLim.sendTimes || []).filter((t) => nowLim - t < 60000).length;
                    const recentHr = (stLim.sendTimes || []).filter((t) => nowLim - t < 3600000).length;
                    if ((maxPerMinute > 0 && recentMin >= maxPerMinute) || (maxPerHour > 0 && recentHr >= maxPerHour)) {
                      log(`   ↳ 频率上限已满，丢弃捞回的 ${toSend.length} 条正文 (${key})`);
                      toSend = [];
                      blockedByPolicy = true;
                    }
                  }
                  if (toSend.length && key.startsWith('group:') && peerCoordinator?.canSendInGroup) {
                    const pc = peerCoordinator.canSendInGroup(key, toSend.length);
                    if (!pc.allowed) {
                      if ((pc.remaining ?? 0) > 0) toSend = toSend.slice(0, pc.remaining);
                      else {
                        log(`   ↳ 双 Bot 互聊熔断，丢弃捞回的 ${toSend.length} 条正文 (${key})`);
                        toSend = [];
                        blockedByPolicy = true;
                      }
                    }
                  }
                  let recoverActuallySent = false;
                  // 批次级去重：这一整批若判为「重发」，则一条都不发
                  const claim = (!blockedByPolicy && toSend.length) ? trySpeakV2(key, 'recover') : { ok: true };
                  if (!claim.ok) {
                    log(`↻ 抑制整批重发（${claim.why}，${(claim.dt / 1000).toFixed(1)}s，${key}，经 recover）：${String(toSend[0] ?? '').slice(0, 30).replace(/\n/g, ' ')}…`);
                    appendActivity(`${key} 抑制整批重发（${claim.why}，经 recover）`);
                  } else {
                  const sentPieces = [];
                  for (const piece of toSend) {
                    if (shouldAuditKey(key) && (SENSITIVE_RE.test(piece) || containsKnownAgentToken(piece))) {
                      log(`   ↳ 捞回的正文仍含敏感信息，丢弃 (${key})`);
                      continue;
                    }
                    await sendToQQ(key, piece);
                    sentPieces.push(piece);
                  }
                  // 捞回也是「发过言」：必须像工具通道一样登记，否则桥接认为本轮零动作，
                  // 会触发防遗忘提醒再叫醒模型 → 它把同一句重新生成一遍 → 重复。
                  if (sentPieces.length) {
                    // 必须确认真的发出去了才算「发过言」：sendToQQ 的 catch 只置 lastSendFailed，
                    // 发送失败的段也在 sentPieces 里。记错了会让状态机以为说过话 → 真回复被静默吞。
                    if (!lastSendSucceeded(key)) {
                      log(`   ↳ 捞回发送未全部成功，本轮不计入发言 (${key})`);
                    } else {
                      recoverActuallySent = true;
                      recordSentMessagesV2(key, sentPieces);
                      const stSaid = getSocialV2State(key);
                      const nowSaid = Date.now();
                      stSaid.lastAiReplyAt = nowSaid;
                      stSaid.lastActionAt = nowSaid;
                      stSaid.wakeConfig.noActionCount = 0;
                      // 计入限流账本：recover 原本完全不 push sendTimes，
                      // 等于绕过 maxSendPerMinute/PerHour，能把自己刷到网关限流。
                      if (!Array.isArray(stSaid.sendTimes)) stSaid.sendTimes = [];
                      for (let si = 0; si < sentPieces.length; si++) stSaid.sendTimes.push(nowSaid);
                      if (stSaid.sendTimes.length > 500) stSaid.sendTimes = stSaid.sendTimes.slice(-500);
                      // [2026-10-31] 记下「这一轮是用正文冒充调用」的事实，下一次唤醒时当面点破。
                      // 只写日志它看不见（它不会主动去翻 recentMessages），必须进提示词。
                      stSaid.lastTextifiedAt = nowSaid;
                      stSaid.lastTextifiedCount = sentPieces.length;
                      scheduleSocialV2StateSave();
                      log(`   ↳ 捞回 ${sentPieces.length} 条已计入本轮发言（含限流账本），不再触发防遗忘提醒`);
                    }
                  }
                  }
                  if (willRecover) {
                    peerCoordinator.notifyTurnEnded(key, { sent: recoverActuallySent, hasQueuedHumanWake: hasQueuedHumanWakeForKey(key) });
                  }
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场回合为文本化调用，回到观望`);
                    }
                  }
                  continue;
                }
                const hasKnownToken = containsKnownAgentToken(plain);
                if (shouldAuditKey(key) && (SENSITIVE_RE.test(plain) || hasKnownToken)) {
                  log(`⚠️ 回复被安全策略拦截 (${key})，疑似包含敏感信息${hasKnownToken ? '（含会话令牌）' : ''}`);
                  appendActivity(`${key} agent 回复被拦截（疑似敏感信息${hasKnownToken ? '/会话令牌' : ''}）`);
                  if (cfg.security?.interceptNotify !== false) {
                    await sendToQQ(key, interceptNotice(key, hasKnownToken));
                  }
                  if (isFarewell) {
                    const st = socialState(key);
                    if (st.phase === 'exiting') {
                      st.phase = 'idle';
                      st.activeDeadlineAt = 0;
                      st.activeExitAt = 0;
                      log(`社交模式：${key} 退场发言被拦截，回到观望`);
                    }
                  }
                  continue;
                }
                // 仿真群友模式：时间线多段发送（主回复 + 可选二次补刀）
                if (isSocialEnabled()) {
                  if (shouldBlockSilentReply(key)) {
                    log(`静默模式，拦截在途回复 (${key})`);
                    appendActivity(`${key} 静默模式，拦截在途回复`);
                    if (isFarewell) {
                      const st = socialState(key);
                      if (st.phase === 'exiting') {
                        st.phase = 'idle';
                        st.activeDeadlineAt = 0;
                        st.activeExitAt = 0;
                        log(`社交模式：${key} 静默模式下退场回合被拦截，回到观望`);
                      }
                    }
                    continue;
                  }
                  const timeline = planSocialTimeline(plain, cfg.social);
                  const messages = timeline.main;
                  log(`agent 回复 (${key}) ${plain.length} 字 → ${messages.length} 条`);
                  appendActivity(`${key} agent 回复：${messages[0].slice(0, 80)}${messages.length > 1 ? '（分' + messages.length + '条）' : ''}${messages[0].length > 80 ? '…' : ''}`);
                  if (messages.length > 1) {
                    await sendBurstToQQ(key, messages, cfg.social);
                  } else {
                    await sendToQQ(key, messages[0]);
                  }
                  // 发言后刷新活跃时间，并调度可能的二次补刀
                  const st = socialState(key);
                  if (isFarewell) {
                    // 确认为退场发言：不再刷新活跃时间、不调度补刀，直接进入观望
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言完成，进入观望`);
                  } else if (st.phase === 'exiting') {
                    // 退场期间有旧回复恰好完成：照常发出，但不把它当作退场，也不调度补刀
                    log(`社交模式：${key} 退场期间旧回复完成，保持退场状态`);
                  } else {
                    if (lastSendSucceeded(key)) {
                      st.lastActiveMessageAt = Date.now();
                      st.lastAiReplyAt = Date.now();
                      log(`社交模式：发言完成，刷新活跃时间 (${key})`);
                    } else {
                      // 发送其实失败了（网关报错/超时/被限流）。旧代码照样刷新时间戳，
                      // 于是「我说过话了」这个判断被写进状态：主动发言概率被压低、
                      // 活跃调度往前走，而群里根本没收到消息。这里不刷新，让下一轮照常补上。
                      log(`社交模式：${key} 本轮发言未送达（QQ 发送失败），不刷新活跃时间`);
                    }
                  }
                } else if (currentMode === 'reserved2') {
                  log(`[reserved2] AI 内部输出（不自动转发）(${key}): ${plain.slice(0, 80)}`);
                  appendActivity(`${key} [reserved2] AI 内部输出：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                } else {
                  if (shouldBlockSilentReply(key)) {
                    log(`静默模式，拦截在途回复 (${key})`);
                    appendActivity(`${key} 静默模式，拦截在途回复`);
                    continue;
                  }
                  log(`agent 回复 (${key}) ${plain.length} 字`);
                  appendActivity(`${key} agent 回复：${plain.slice(0, 80)}${plain.length > 80 ? '…' : ''}`);
                  await sendToQQ(key, plain);
                }
              } else if (ended.reason.kind === 'error') {
                const msg = ended.reason.error?.message ?? '未知错误';
                const safeMsg = shouldAuditKey(key) && SENSITIVE_RE.test(msg) ? '（含敏感信息，已隐藏）' : msg.slice(0, 500);
                // [v13] reserved2（仿真）模式下，回合的**内部终态**不再作为聊天消息外发。
                //
                // 起因：用户反馈「它经常给我发一个已停止的消息」。查下来是这里——
                // 该分支与 `completed` 是兄弟分支（同层 else-if），**不受模式保护**，
                // 于是在仿真模式里，任何被中止的回合都会把 `⏹️ 已停止` 当成一句话发进 QQ。
                //
                // 为什么这在本模式下是错的：reserved2 的整个设计前提就是「桥接不自动转发，
                // 由 AI 通过工具自主决定说什么」。硬编码一句系统状态，既违背这个前提，
                // 也把内部恢复过程暴露给聊天对象（以及任何能看到这段对话的人）。
                // 而且这些中止**几乎全部由我们自己的 stall-guard 触发**（见日志：
                // `[stall-guard] session/cancel` 紧跟 `reason=aborted`）——那是**恢复动作**，
                // 不是用户需要知道的事件。实测中止后消息会被正常补发
                // （`补发繁忙期间积压的唤醒` → `8s 后发送` → 下一轮唤醒），所以静默是无损的。
                //
                // 想看这些状态时：日志与活动流都保留了原文，控制台也能看到；
                // 或用 socialV2.notifyTurnState=true 强制外发（排查用）。
                if (currentMode === 'reserved2' && cfg.socialV2?.notifyTurnState !== true) {
                  log(`[reserved2] 回合出错（不外发，仅记录）(${key}): ${safeMsg}`);
                  appendActivity(`${key} [reserved2] 回合出错（未外发）：${safeMsg.slice(0, 120)}`);
                } else {
                  await sendToQQ(key, `⚠️ agent 处理出错：${safeMsg}`);
                }
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言出错，回到观望`);
                  }
                }
              } else if (ended.reason.kind === 'aborted') {
                // [v13] 同上：中止是内部恢复动作，仿真模式下不外发（详见 error 分支的长注释）。
                if (currentMode === 'reserved2' && cfg.socialV2?.notifyTurnState !== true) {
                  log(`[reserved2] 回合被中止（不外发，仅记录）(${key})`);
                  appendActivity(`${key} [reserved2] 回合被中止（未外发）`);
                } else {
                  await sendToQQ(key, '⏹️ 已停止');
                }
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场发言中止，回到观望`);
                  }
                }
              } else if (!ended.text.trim()) {
                // completed 但没文本（纯工具调用回合）
                log(`回合完成但无文本 (${key})`);
                if (isFarewell) {
                  const st = socialState(key);
                  if (st.phase === 'exiting') {
                    st.phase = 'idle';
                    st.activeDeadlineAt = 0;
                    st.activeExitAt = 0;
                    log(`社交模式：${key} 退场回合无文本，回到观望`);
                  }
                }
              }
            }
          } else if ((frame.type === 'question/requested' || frame.type === 'approval/requested') && learnerSessions.has(frame.sessionId)) {
            // 黑话学习会话不应向用户提问/请求审批；自动跳过，避免阻塞学习任务。
            try {
              if (frame.type === 'question/requested') {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: { answers: frame.questions.map((q) => ({ id: q.id, selected: [], custom: '' })) } }
                });
              } else {
                await api.respond({
                  clientId: frame.clientId,
                  eventId: frame.eventId,
                  outcome: { kind: 'result', value: 'rejected' }
                });
              }
              log('黑话学习会话自动跳过提问/审批');
            } catch (error) {
              log('自动响应学习会话提问/审批失败:', error?.message ?? error);
            }
          } else if (frame.type === 'question/requested') {
            const key = resolveSessionKey(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'question' }); continue; }
            const lines = frame.questions.map((q, i) => {
              const qText = String(q.question ?? '');
              const sensitive = shouldAuditKey(key) && SENSITIVE_RE.test(qText);
              if (sensitive) log(`⚠️ 提问文本含敏感信息，已隐藏 (${key})`);
              const safeQuestion = sensitive ? '（含敏感信息，已隐藏）' : qText;
              let s = `${i + 1}. ${safeQuestion}`;
              if (q.options?.length) {
                const opts = q.options.map((o) => {
                  const label = String(o.label ?? '');
                  const optSensitive = shouldAuditKey(key) && SENSITIVE_RE.test(label);
                  if (optSensitive) log(`⚠️ 提问选项含敏感信息，已隐藏 (${key})`);
                  return `「${optSensitive ? '（含敏感信息，已隐藏）' : label}」`;
                });
                s += '\n   ' + opts.join(' ');
              }
              return s;
            });
            await sendToQQ(key, '❓ agent 需要你回答：\n' + lines.join('\n') + '\n（直接回复选项文字或输入你的回答）');
            await registerPending(key, { kind: 'question', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, questions: frame.questions });
          } else if (frame.type === 'approval/requested') {
            const key = resolveSessionKey(frame.sessionId);
            if (!key) continue;
            if (!isCurrentSession(key, frame.sessionId)) { await cancelPendingEntry({ ...frame, kind: 'approval' }); continue; }
            const rawReason = frame.reason ?? '';
            const sensitiveReason = shouldAuditKey(key) && SENSITIVE_RE.test(rawReason);
            if (sensitiveReason) log(`⚠️ 审批理由含敏感信息，已隐藏 (${key})`);
            const safeReason = sensitiveReason ? '（含敏感信息，已隐藏）' : rawReason;
            const reason = safeReason ? `\n理由：${safeReason}` : '';
            const rawToolName = frame.toolName ?? '';
            const sensitiveTool = shouldAuditKey(key) && SENSITIVE_RE.test(rawToolName);
            if (sensitiveTool) log(`⚠️ 审批工具名含敏感信息，已隐藏 (${key})`);
            const safeToolName = sensitiveTool ? '（含敏感信息，已隐藏）' : rawToolName;
            await sendToQQ(key, `🔐 agent 请求审批：${safeToolName}${reason}\n回复「通过」或「拒绝」`);
            await registerPending(key, { kind: 'approval', rpcId: envelope.rpcId, sessionId: frame.sessionId, clientId: frame.clientId, eventId: frame.eventId, toolName: frame.toolName });
          } else if (frame.type === 'stream/error') {
            log('事件流错误:', frame.error);
          }
        }
      } catch (error) {
        log('事件流中断:', error?.message ?? error);
      } finally {
        // 看门狗必须在这里清掉：每轮重连都新建一个，漏清就是 setInterval 泄漏。
        clearInterval(watchdog);
        // WebSocket 正常关闭和异常中断都会走到这里；必须清掉旧 turn 相关状态，
        // 否则重连后旧 collector/标记残留会导致回复重复累加或误判。
        collectors.clear(); // 清除旧 turn collector，避免重连后残留导致重复累加
        social.silentTurns.clear(); // 清除未消费的摘要静默名额，避免重连后吞掉正常回复
        // ⚠️ `sendToolSucceededSessions` **刻意不清**（2026-10-18 code-review 指出）。
        // 它是「本回合已经成功发过消息」的证据，重连后依然有效；而重连后到达的
        // tool/result 已找不到 callId→toolName，也不会把该 session 重新标回来（不可重建）。
        // 清掉会让「只调工具不产文本」的正常回合（reserved2 常态）被判成
        // 「零输出/零动作」，连续两次即无谓降级到付费通道。它按 sessionId 记账、
        // turn/end 时会删，留着的最坏影响只是多一条已证实的成功标记，比误降级安全。
        pendingSendToolCalls.clear();
        v2TurnStartAt.clear();
        v2TurnProgressAt.clear();
        sessionTurnRouter.clearAll();
        toolCallNames.clear();
        pendingWakeKeys.clear();
        clearAllPendingWakeLeases();
        social.exitingSessions.clear();
        wakeConfigUpdatedKeys.clear();
        markReadCalledKeys.clear();
        wakeConfigMissCount.clear();
        // 长轮询（qq_wait_for_messages）的租约也要清：它的 res.on('close') 在事件流
        // 断开时不一定触发（DSH 侧 fetch 可能继续挂着连接），残留租约会用 429 卡住该会话最长 15 分钟的等待工具。
        activeWaits.clear();
      }
      // 指数退避：短命连接（鉴权失败/冒充端口/DSH 未起）越失败等越久；
      // 健康连接（活过 60s 或有过帧/pong）断开后仍按 3s 快速重连。
      if (gotAliveSignal || Date.now() - attemptStart >= MUX_BACKOFF_RESET_MS) {
        muxFailStreak = 0;
      } else {
        muxFailStreak += 1;
      }
      const backoff = muxBackoffDelay(muxFailStreak);
      if (backoff > MUX_BACKOFF_BASE_MS) {
        log(`DSH 事件流 ${Math.round(backoff / 1000)}s 后重连（连续第 ${muxFailStreak} 次短命连接）`);
      }
      await sleep(backoff);
    }
  }

  // QQ 侧（SnowLuma OneBot WebSocket 客户端）
  const bot = new SnowLumaWebSocketClient({
    url: cfg.snowluma.wsUrl,
    accessToken: cfg.snowluma.accessToken || undefined,
    reconnect: true
  });

  bot.onPrivateMessage(async (event) => {
    if (event.user_id === event.self_id) return;
    try { await handleIncoming('private', event.user_id, event, cfg); } catch (error) { log('处理私聊消息出错:', error?.message ?? error); }
  });
  bot.onGroupMessage(async (event) => {
    if (event.sender?.user_id === event.self_id || event.user_id === event.self_id) return;
    try { await handleIncoming('group', event.group_id, event, cfg); } catch (error) { log('处理群消息出错:', error?.message ?? error); }
  });
  bot.onNotice('notify', async (event) => {
    try { await handlePokeNotice(event); } catch (error) { log('处理拍一拍事件出错:', error?.message ?? error); }
  });

  // ── 上游健康：任何事件包都算「SnowLuma 还活着」，心跳还额外带接收链路健康度 ──
  // 用 onEvent 挂一个**旁路**订阅（不影响主链路）：
  //   · 任意事件包 → 记账（证明 SnowLuma 进程 + WS 链路还在）；
  //   · `meta_event/heartbeat` → 读载荷里的 `status.good`。**这是主信号**：
  //     SnowLuma 每 30 秒无条件发一次心跳，而 good = online && receiveHealthy 是它对
  //     「QQ → hook → 我」这条接收链路的自评（实测核对过 1.14.9 运行时源码）。
  //     免费、及时，且**不依赖较新的运行时**。
  // 注册失败不影响主链路（不同 SDK 版本的订阅方法可能不同），所以整体包在 try 里。
  try {
    bot.onEvent((event) => {
      const post = event?.post_type;
      noteUpstreamPacket(post
        ? `${post}${event.notice_type ? `/${event.notice_type}` : ''}${event.meta_event_type ? `/${event.meta_event_type}` : ''}${event.message_type ? `/${event.message_type}` : ''}`
        : 'event');
      if (post === 'meta_event' && event?.meta_event_type === 'heartbeat') {
        // status 未在 SDK 类型里声明（OneBotMetaEvent 只声明 meta_event_type），
        // 但 OneBotBaseEvent 是 JsonObject，读取合法。
        noteReceiveHealth(event.status?.good, 'heartbeat');
        if (typeof event.status?.online === 'boolean') snowlumaHealth.accountOnline = event.status.online;
        reportSnowlumaHealth();
      }
    });
  } catch (error) {
    log(`（上游事件旁路订阅不可用，健康检测退化：${error?.message ?? error}）`);
  }

  // SnowLuma 1.14.17 起新增 bot_status（账号会话边沿）。老运行时不会发这个事件，
  // 所以它只是加分项：收到就记下来，收不到不影响其它判断。
  try {
    bot.onBotStatus((event) => {
      noteUpstreamPacket('notice/bot_status');
      const sub = String(event?.sub_type ?? '');
      snowlumaHealth.accountOnline = sub === 'online';
      if (sub === 'offline') {
        log('⚠️ SnowLuma 报告 QQ 账号会话已离线（bot_status: offline）—— QQ 侧掉线或被顶号，'
          + '在重新登录之前群里不会有任何消息进来。');
      } else if (sub === 'online') {
        log('SnowLuma 报告 QQ 账号会话已上线（bot_status: online）');
      }
    });
  } catch (error) {
    log(`（bot_status 订阅不可用（SnowLuma 运行时较旧？）：${error?.message ?? error}）`);
  }

  function stripUrlQuery(rawUrl) {
    try { const u = new URL(rawUrl); u.search = ''; u.hash = ''; return u.toString(); } catch { return String(rawUrl ?? '').split('?')[0]; }
  }

  const OFFLINE_LOG_INTERVAL_MS = 5 * 60 * 1000;
  let offlineLogStreak = 0;
  let lastOfflineLogAt = 0;
  let lastHealFailLogAt = 0;
  let healFailSuppressed = 0;

  bot.on('open', () => {
    // 用实际连接地址（自愈后可能与 config 里的初值不同，别打印过期的那个）
    const connectedUrl = stripUrlQuery(bot.url ?? cfg.snowluma.wsUrl);
    snowlumaHealth.connected = true;
    offlineLogStreak = 0;
    lastOfflineLogAt = 0;
    lastHealFailLogAt = 0;
    healFailSuppressed = 0;
    log(`SnowLuma 已连接：${connectedUrl}`);
    // 「已连接」只说明与 SnowLuma 的 WebSocket 通了，**不说明 QQ 侧收得到消息** ——
    // 这个区别见 startSnowlumaWatch 的说明。这里顺手把上游健康快照刷一次。
    void pollSnowlumaStatus();
    // 读取机器人昵称与真实 QQ 号（用于社交模式"被提到"识别与双 Bot 协同）；重连后也会刷新
    bot.getLoginInfo().then((login) => {
      if (login?.user_id) {
        selfQQId = String(login.user_id).trim();
      }
      if (login?.nickname) {
        selfNickname = String(login.nickname).toLowerCase();
        log(`机器人昵称: ${login.nickname}`);
      }
    }).catch(() => {});
    // 连接成功后顺手确认一下 token 是否已跟当前账号对齐；不一致就写回 config.json，
    // 让 MCP 工具（另一个进程）也能拿到正确的 token。
    void syncTokenToFile();
  });

  /**
   * SnowLuma 恢复连接时自愈 accessToken。
   *
   * 为什么需要：SnowLuma 的 OneBot 配置按账号分文件（config/onebot_<QQ号>.json），
   * 每个账号 token 不同。换账号登录后，config.json 里的旧 token 会 401/连不上，
   * 而 SDK 的重连会一直用**构造时**那个 token 无限重试 —— 表现为"桥接活着但收发全废"。
   * 这里在每次重连失败时重新发现当前账号的 token 并热更新，随后自愈。
   */
  /**
   * 应用自愈结果：**HTTP token 与 WS token 是两个不同的值**。
   *   - cfg.snowluma.accessToken → HTTP 调用（发语音、fetch_ptt_text、get_msg 等）与写回 config.json
   *   - bot.accessToken          → WebSocket 连接（桥接的主链路，端口 3001）
   * 只修其中一个的话，桥接仍会以 1006 反复重连（实测踩过）。
   */
  async function applyHealedTokens(r) {
    const httpToken = r.token;
    const wsToken = r.wsToken || r.token;
    // ⚠️ 端点跟随是可关的（`snowluma.followDiscoveredEndpoint: false`），默认保持原行为。
    //
    // 为什么需要这个开关：自愈会拿 `discoverSnowLumaConnection()` **发现到的** wsUrl
    // 覆盖掉配置里的值，并写回 config.json。这在"换了 QQ 账号所以端口变了"的主场景下
    // 是对的（端口确实是 per-account 的），但它**不区分**「用户写的是一个过期值」和
    // 「用户就是要指向别处」。后果：
    //   · 想跑第二个实例/指向另一份 SnowLuma 安装（多账号、测试、灰度）时，
    //     它会静默把端点改回去、连到发现到的那一份 —— 表现为"消息发到了另一个账号/群"，
    //     或者"我明明指向了 B 却一直在收 A 的消息"，很难归因；
    //   · 实测踩过：把 wsUrl 指向一个死端口想让它"别连"，启动后仍被改回真实端点并连上。
    // 关掉之后**只自愈 token**（换账号仍然能恢复），但绝不动 URL、也不写回 URL。
    // [本地修复] 端点跟随时必须保留 WS access_token，否则握手会被 SnowLuma 拒绝。
    //
    // 实测（2026-10-14）：config.json 的 wsUrl 原本是
    //   ws://127.0.0.1:3001/?access_token=SKVuh…
    // 自愈逻辑拿 discoverSnowLumaConnection() 发现到的
    //   ws://127.0.0.1:3001            ← 不带 query
    // 覆盖了它并写回文件，于是之后每次握手都被 SnowLuma 判为
    //   "rejected unauthorized WebSocket upgrade"
    // 表现为：SnowLuma 明明收到了消息（[Event] 私聊 …），桥接却一条都收不到、
    // 日志也不报错（只有一行 `SnowLuma 错误: {}`）。而且写回后原文里那句
    // "config.json 端点已是最新，无需改写" 说明它**不会**把 token 补回来。
    //
    // 修法：跟随端点时把 token 合并进去 —— 发现到的 URL 若已有 access_token 就用它的，
    // 否则沿用配置里的 query。这样换账号（端口变化）仍能自愈，又不会丢授权。
    function mergeWsToken(discovered, configured, token) {
      const fallback = (() => {
        try { return new URL(configured).searchParams.get('access_token') || ''; } catch { return ''; }
      })();
      const bearer = String(token ?? '') || fallback;
      if (!bearer) return discovered;
      try {
        const u = new URL(discovered);
        if (!u.searchParams.get('access_token')) u.searchParams.set('access_token', bearer);
        return u.toString();
      } catch {
        // 不是合法 URL 就退回原值，别把配置改坏
        return discovered;
      }
    }
    const followEndpoint = cfg.snowluma?.followDiscoveredEndpoint !== false;
    const rawDiscovered = r.wsUrl || cfg.snowluma.wsUrl;
    const wsUrl = followEndpoint
      ? mergeWsToken(rawDiscovered, cfg.snowluma.wsUrl, wsToken)
      : cfg.snowluma.wsUrl;
    const wsChanged = bot.accessToken !== wsToken || bot.url !== wsUrl;
    bot.accessToken = wsToken || undefined;
    // 端口也是 per-account 的（实测：换账号后 WS 从 3001 之类变到别的端口），
    // 只换 token 不换 URL 会一直 1006 重连。
    bot.url = wsUrl;
    if (wsChanged) log(`🔄 SnowLuma WS 连接已更新：${stripUrlQuery(wsUrl)}（token ${String(wsToken).slice(0, 4)}…）`);
    if (cfg.snowluma.accessToken !== httpToken) {
      log(`🔄 SnowLuma HTTP token 已更新（来源 ${r.source}）：${String(cfg.snowluma.accessToken).slice(0, 4)}… → ${String(httpToken).slice(0, 4)}…`);
      cfg.snowluma.accessToken = httpToken;
    }
    if (!followEndpoint && r.wsUrl && r.wsUrl !== cfg.snowluma.wsUrl) {
      log(`   （已按 snowluma.followDiscoveredEndpoint=false 忽略发现到的端点 ${stripUrlQuery(r.wsUrl)}，继续用配置值 ${stripUrlQuery(cfg.snowluma.wsUrl)}）`);
    }
    // 把确认可用的端点写回 config.json：下次启动直接就对了，不用再自愈一遍。
    // ⚠️ 必须在**改 cfg 之前**算出要写什么，但写文件时对照的是**文件里**的旧值 ——
    //    这里显式传 wsUrl，且不依赖 cfg 的内存值来判断"是否需要写"。
    // 关掉端点跟随时不写 URL：否则"我设了别处"这件事会被自愈持久化地抹掉。
    const previousWsUrl = cfg.snowluma.wsUrl;
    cfg.snowluma.wsUrl = wsUrl;
    try {
      const w = persistSnowLumaEndpoint(CONFIG_FILE, {
        accessToken: httpToken,
        ...(followEndpoint ? { wsUrl, httpUrl: r.baseUrl } : {})
      });
      if (w.updated) log(`   已写回 config.json：${Object.keys(w.changed).join(' / ')}`);
      else log('   config.json 端点已是最新，无需改写');
      if (!followEndpoint && previousWsUrl !== wsUrl) cfg.snowluma.wsUrl = previousWsUrl;
    } catch (error) {
      log(`   ⚠️ 写回 config.json 失败：${error?.message ?? error}`);
    }
    // 更新了就让 SDK 立刻用新参数重连（H13: 串行等待旧 socket 关闭并捕获 connect 异常，避免重复双连接与 unhandledRejection）
    if (wsChanged) {
      try { bot.close(1000, 'token-refresh'); } catch (error) { log(`⚠️ token 刷新关闭旧连接失败：${error?.message ?? error}`); }
      await new Promise((r) => setTimeout(r, 250));
      try {
        await Promise.resolve(bot.connect());
      } catch (error) {
        log(`⚠️ token 刷新重连失败：${error?.message ?? error}`);
      }
    }
    return wsChanged;
  }

  /** 只写文件、不动物件（连接已成功时用）。 */
  async function syncTokenToFile() {
    try {
      const r = persistToken(CONFIG_FILE, cfg.snowluma.accessToken ?? '');
      if (r.updated) log(`🔄 已把当前 token 写回 config.json（${String(r.from).slice(0, 4)}… → ${String(r.to).slice(0, 4)}…）`);
    } catch (error) { log(`⚠️ token 写回 config.json 失败：${error?.message ?? error}`); }
  }

  let tokenHealAt = 0;
  async function healTokenIfStale(reason) {
    const now = Date.now();
    if (now - tokenHealAt < 10000) return;   // 节流：close 事件会连续触发
    tokenHealAt = now;
    try {
      const r = await discoverSnowLumaConnection({ cfg, timeoutMs: 4000 });
      if (!r.ok) {
        if (!lastHealFailLogAt || now - lastHealFailLogAt >= OFFLINE_LOG_INTERVAL_MS) {
          const note = healFailSuppressed > 0 ? `（已折叠 ${healFailSuppressed} 次同类失败）` : '';
          log(`⚠️ token 自愈失败（${reason}）：${r.error}${note}`);
          lastHealFailLogAt = now;
          healFailSuppressed = 0;
        } else {
          healFailSuppressed += 1;
        }
        return;
      }
      lastHealFailLogAt = 0;
      healFailSuppressed = 0;
      await applyHealedTokens(r);
      log(`   自愈完成：账号 ${r.self?.user_id ?? '?'}（${reason}）`);
    } catch (error) {
      log(`⚠️ token 自愈异常：${error?.message ?? error}`);
    }
  }

  bot.on('close', (info) => {
    const now = Date.now();
    snowlumaHealth.connected = false;
    offlineLogStreak += 1;
    if (offlineLogStreak === 1 || now - lastOfflineLogAt >= OFFLINE_LOG_INTERVAL_MS) {
      const note = offlineLogStreak > 1 ? `（已折叠 ${offlineLogStreak - 1} 次重复断开）` : '';
      log(`SnowLuma 连接断开（code=${info?.code ?? '?'}），重连中…${note}`);
      lastOfflineLogAt = now;
    }
    // 连不上时最常见的原因就是换了 QQ 账号 → token 变了；顺手自愈。
    // 注意 1006 在**每次启动**都可能出现一次：HTTP token 与 WS token 是两个不同的值，
    // config.json 里存的是前者，WS 需要用自愈发现的那个（详见 bot.connect() 处的说明）。
    void healTokenIfStale(`close code=${info?.code ?? '?'}`);
  });
  bot.on('error', (error) => {
    const now = Date.now();
    if (offlineLogStreak === 0 || now - lastOfflineLogAt >= OFFLINE_LOG_INTERVAL_MS) {
      log('SnowLuma 错误:', error);
    }
  });

  // SnowLuma 尚未就绪时不阻塞桥接启动：SDK 自带后台重连，DSH 侧照常连接。
  bot.connect().catch((error) => {
    // 说明为什么"第一次连不上"在这里几乎是**必然**的，避免用户把它当成故障：
    // SnowLuma 的 **HTTP token（默认 3000）与 WS token（默认 3001）是两个不同的值**
    // （实测：同一个账号，两者不同；config.json 只能存一个，存的是 HTTP 那个）。
    // 所以 WS 首次连接通常会被拒 → close(1006) → 触发 token 自愈（重新发现 WS token）
    // → 重连成功后才是「SnowLuma 已连接」。若 homeDir 没配/被移动/读不到 SnowLuma 的
    // config/onebot_<QQ>.json，自愈就无从下手，这时才会一直连不上 —— 那种情况请查
    // 日志里的「token 自愈失败」与 config.json 的 snowluma.homeDir。
    log(`SnowLuma 首次连接未成功（将在后台自动重连并尝试自愈 WS token）: ${error?.message ?? error}`);
  });
  log('桥接已启动。按 Ctrl+C 退出。');
  // 预热表情库：启动时同步一次 QQ 收藏表情，失败不阻塞（AI 首次调用工具时还会再试）。
  if (cfg.socialV2?.sticker?.enabled !== false) {
    syncStickerLibrary(true).catch((error) => log('启动预热表情库失败:', error?.message ?? error));
  }
  startDshWatch();
  startSnowlumaWatch();
  startConsoleServer();
  activeMemory.startScheduler();
  sessionRollover.startScheduler();
  offlineDiary.startScheduler();
  cronScheduler.startScheduler();

  // Node 内置 WebSocket（undici）没有 ping/pong API，mux 保活无从实现；
  // 升级为 ws 库（支持 headers/ping/terminate）。放在 pumpMux 启动前：
  // vm 审计 harness 在 bot.onPrivateMessage 处提前 return，不会执行到这里。
  // 测试经 globalThis 注入 FakeWebSocket 的路径不经过 bridge，不受影响。
  {
    const { default: WsWebSocket } = await import('ws');
    if (typeof globalThis.WebSocket?.prototype?.ping !== 'function') {
      globalThis.WebSocket = WsWebSocket;
    }
  }
  await pumpMux();
}

process.on('SIGINT', () => {
  log('退出中…');
  try { activeRuntimeClose?.(); } catch {}
  try { flushSocialV2State(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { activeRuntimeClose?.(); } catch {}
  try { flushSocialV2State(); } catch {}
  saveState();
  releaseLock();
  process.exit(0);
});
process.on('unhandledRejection', (error) => {
  // 打出 stack：只记 message 的话，「偶发一次」和「已经坏了六小时」看起来一模一样。
  log('未处理异常:', error?.stack ?? error?.message ?? error);
});
/**
 * 未捕获异常兜底。
 *
 * 为什么必须有：`log()` 是从 SnowLuma SDK 的 socket 事件回调里被调用的，而 SDK 的
 * emitter 逐个调用监听器、不做任何保护。stdout 的读者（守护 cmd 窗口）一旦消失，
 * `console.log` 会抛 EPIPE —— 这个异常会一路穿过 log() → 监听器 → emit → socket 回调，
 * 变成 uncaughtException。没有兜底的话整个 24/7 进程直接死掉且不留堆栈，
 * 在 start.bat 的重启循环里就变成「每 5 秒崩一次」。
 */
process.on('uncaughtException', (error) => {
  // 先把堆栈同步写进独立文件：log() 自己就可能抛（EPIPE / 磁盘满），
  // 之前「桥接无故退出、日志里没有任何堆栈」就是这个原因。
  try {
    fs.appendFileSync(
      path.join(STATE_DIR, 'crash.log'),
      `${new Date().toISOString()} uncaughtException: ${error?.stack ?? error?.message ?? error}\n`,
    );
  } catch {}
  try { log('致命异常（进程即将退出）:', error?.stack ?? error?.message ?? error); } catch {}
  try { saveState(); } catch {}
  // 唤醒配置 / 计数器 / 发送额度都在 social-v2 里；以前这里不存，崩一次丢一次。
  try { flushSocialV2State(); } catch {}
  try { clearAllSocialV2Timers(); } catch {}
  releaseLock();
  process.exit(1);
});
process.on('exit', () => releaseLock());

main().catch((error) => {
  console.error('[bridge] 启动失败:', error);
  process.exit(1);
});
