// qq-health-guard —— 检测「回合静默失败」并在日志里主动报警。
//
// ## 为什么需要它
// 2026-10-17 事故：preset 有个未知 prompt 变量，**每个回合在装配阶段就失败**，
// 机器人在 QQ 里完全不出声。但：
//   · dshReady 一直 true
//   · 三个端口一直通
//   · 没有任何用户可见的错误
// 故障存活 18 分钟、107 次连续失败，**直到用户主动反馈**才发现。
//
// 这个插件的职责：把「桥接日志里的回合级失败」变成「显眼的告警」，
// 让静默故障在 2 分钟内就被看见，而不是等人问「它怎么不说话了」。
//
// ## 做法
// 挂 `system-prompt/assemble`（每轮必过），节流后扫描桥接日志：
//   · 找最近的「回合出错」「unknown prompt variable」「通道失败」
//   · 连续 N 次无任何成功产出 → 判定「静默故障」，写显眼告警
//   · 恢复正常时写一条「已恢复」
//
// 只读日志，不写业务数据；失败也只是少一条告警，不影响主流程。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function resolveDefaultWorkspace() {
  if (process.env.DSH_WORKSPACE_DIR) return path.resolve(process.env.DSH_WORKSPACE_DIR);
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, '..', '..', '..');
    if (fs.existsSync(path.join(candidate, 'qqbot-peer-fleet')) || fs.existsSync(path.join(candidate, 'peer-fleet')) || fs.existsSync(path.join(candidate, 'qq-bridge'))) {
      return candidate;
    }
  } catch {}
  return path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace');
}

const WS = resolveDefaultWorkspace();
function resolveRepoRoot() {
  try {
    const candidate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    if (fs.existsSync(path.join(candidate, 'src', 'bridge.js'))) return candidate;
  } catch {}
  for (const name of ['qqbot-peer-fleet', 'peer-fleet', 'qq-bridge']) {
    const dir = path.join(WS, name);
    if (fs.existsSync(dir)) return dir;
  }
  return path.join(WS, 'qqbot-peer-fleet');
}
const REPO_ROOT = resolveRepoRoot();
const BRIDGE_LOGS = [
  { label: 'bot1', path: path.join(REPO_ROOT, 'state', 'bridge.log') },
  { label: 'bot2', path: path.join(REPO_ROOT, 'bots', 'bot2', 'state', 'bridge.log') },
];
const GUARD_LOG = path.join(WS, 'logs', 'qq-health-guard.log');
const MAX_GUARD_LOG_BYTES = 2 * 1024 * 1024;
const TAIL_READ_BYTES = 256 * 1024;

/** 检查间隔：太快会重复告警，太慢会让故障多活几分钟 */
const MIN_INTERVAL_MS = 90 * 1000;
/** 连续多少次「回合失败且无产出」就报警 */
const ALERT_AFTER = 3;
/** 每多少次检查打一条心跳日志（历史日志即每 10 次一条）。
 *  2026-11-11 事故：此常量曾丢失定义，runs>1 时取模抛 ReferenceError，
 *  定时器回调无兜底，直接崩掉整个 DSH host。 */
const HEARTBEAT_EVERY = 10;
/** 只统计最近这么久的日志 */
const WINDOW_MS = 10 * 60 * 1000;

const state = {
  lastRunAt: 0,
  lastAlertAt: 0,
  lastOkAt: 0,
  alerted: false,
  runs: 0,
  baseline: 0,
};

function log(msg) {
  // ⚠️ 时区坑（2026-10-17 实测）：这里原来用 `new Date().toISOString()`，
  // 那是 **UTC**，于是日志里写「15:18:57」而实际本地时间是 23:18:57 ——
  // 差了 8 小时，排查时会以为「插件 8 小时没动静」。
  // 其它两个 guard 用的是 toLocaleString，只有这里不一致，现已统一为本地时间。
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const ts = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  const line = `${ts} [qq-health-guard] ${msg}`;
  console.log(line);
  if (process.env.QQ_HEALTH_GUARD_NO_FILELOG) return;
  try {
    fs.mkdirSync(path.dirname(GUARD_LOG), { recursive: true });
    try {
      if (fs.statSync(GUARD_LOG).size >= MAX_GUARD_LOG_BYTES) {
        try { fs.unlinkSync(`${GUARD_LOG}.1`); } catch {}
        fs.renameSync(GUARD_LOG, `${GUARD_LOG}.1`);
      }
    } catch {}
    fs.appendFileSync(GUARD_LOG, line + '\n', 'utf8');
  } catch { /* 日志写不了不影响主流程 */ }
}

/** 找到「本次桥接启动」在日志里的行号（基线） */
function findBaseline(lines) {
  let b = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/桥接已启动/.test(lines[i])) b = i;
  }
  return b;
}

/** 异步仅读取日志文件尾部 256 KB，避免在 DSH 宿主主线程同步读入数 MB 全量日志。 */
async function readTailUtf8(filePath, maxBytes = TAIL_READ_BYTES) {
  let fh = null;
  try {
    fh = await fs.promises.open(filePath, 'r');
    const st = await fh.stat();
    if (!st.size) return '';
    const size = Math.min(st.size, maxBytes);
    const start = st.size - size;
    const buf = Buffer.allocUnsafe(size);
    const { bytesRead } = await fh.read(buf, 0, size, start);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/**
 * 扫描双 Bot 桥接日志尾部最近 WINDOW_MS 内的健康状况。
 * @returns {Promise<{fatal:number, success:number, degraded:number, lastFatal:string}|null>}
 */
async function scanHealth() {
  const d = new Date();
  const nowSec = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  let fatal = 0;
  let success = 0;
  let degraded = 0;
  let lastFatal = '';
  let anyRead = false;

  for (const target of BRIDGE_LOGS) {
    const text = await readTailUtf8(target.path);
    if (text == null) continue;
    anyRead = true;
    const lines = text.split('\n');
    const base = findBaseline(lines);
    if (target.label === 'bot1' || target.label === 'whale') state.baseline = base;
    const sinceStart = base > 0 ? lines.slice(base) : lines.slice(-2000);
    const scope = sinceStart.filter((l) => {
      const m = /^(\d{2}):(\d{2}):(\d{2})\b/.exec(l);
      if (!m) return false;
      const lineSec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      return ((nowSec - lineSec + 86400) % 86400) * 1000 <= WINDOW_MS;
    });
    for (const l of scope) {
      if (/unknown prompt variable|回合出错/.test(l)) {
        fatal += 1;
        lastFatal = `[${target.label}] ${l}`;
      }
      if (/工具统一发送.*成功\s*\d+\/\d+|回合完成/.test(l)) success += 1;
      if (/无法继续降级|通道失败计数/.test(l)) degraded += 1;
    }
  }
  return anyRead ? { fatal, success, degraded, lastFatal } : null;
}

let runningCheck = false;

/** 节流异步执行一次检查 */
async function runThrottled(force = false) {
  const now = Date.now();
  if (runningCheck) return;
  if (!force && state.lastRunAt && now - state.lastRunAt < MIN_INTERVAL_MS) return;
  runningCheck = true;
  state.lastRunAt = now;
  state.runs += 1;
  try {
    const h = await scanHealth();
    if (!h) return;
    const isBroken = h.fatal >= ALERT_AFTER && h.fatal > h.success * 2;
    if (isBroken) {
      if (!state.alerted || now - state.lastAlertAt > 30 * 60 * 1000) {
        state.alerted = true;
        state.lastAlertAt = now;
        log(`🚨 静默故障！本次启动以来：失败 ${h.fatal} 次 / 成功 ${h.success} 次`);
        log(`   最近一条失败：${String(h.lastFatal).slice(0, 140)}`);
        log('   → 机器人很可能在 QQ 里完全不回消息。请运行 npm run doctor 排查');
      }
    } else if (state.alerted && h.success > 0) {
      state.alerted = false;
      state.lastOkAt = now;
      log(`✅ 已恢复：失败 ${h.fatal} / 成功 ${h.success}`);
    } else if (state.runs === 1 || state.runs % HEARTBEAT_EVERY === 0) {
      log(`💓 心跳 #${state.runs}：失败 ${h.fatal} / 成功 ${h.success} / 降级 ${h.degraded}`);
    }
  } finally {
    runningCheck = false;
  }
}

/**
 * Cordis 插件入口。
 * 挂 assemble 钩子（每轮必过），节流后执行检查。
 */
export function apply(ctx) {
  log('插件已加载（v1）');

  // 主驱动：每次装配时检查
  // system-prompt/assemble 是 waterfall：必须 await next() 并原样返回其结果，
  // 否则下游（灵枢等）注入的内容全丢，整轮提示词装配被破坏。
  ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
    const result = await next();
    void runThrottled().catch(() => {});
    return result;
  });

  // 备份：定时器（有些路径可能不走 assemble）
  // 守护插件自身绝不能成为 host 的崩溃源：定时器回调没有 assemble 那层
  // try/catch，任何异常都会变成 uncaughtException 杀掉整个 DSH host。
  const timer = setInterval(() => { try { runThrottled(); } catch { /* 守护失败不影响 host */ } }, 3 * 60 * 1000);
  if (timer.unref) timer.unref();

  // 启动 20 秒后先跑一次，尽早发现「一启动就是坏的」
  const t = setTimeout(() => { try { runThrottled(true); } catch { /* 同上 */ } }, 20 * 1000);
  if (t.unref) t.unref();

  ctx.on('dispose', () => {
    clearInterval(timer);
    clearTimeout(t);
    log('插件已卸载');
  });
}
