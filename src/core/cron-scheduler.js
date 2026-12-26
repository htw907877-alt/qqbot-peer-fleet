// 通用 5 段式北京时间（UTC+8）Cron 调度引擎（Phase 2）。
//
// 职责：
//   1. 零依赖解析/匹配标准 5 段式 Cron（分 时 日 月 周），全部按北京时间计算。
//   2. 默认任务列表为空（[]），由用户在总控台通用面板自行添加/启停/试跑。
//   3. 触发前严格执行安全护栏：仅 reserved2、非暂停、非静默、目标允许、
//      23:30–08:00 静默时段（除非任务显式豁免）、非繁忙、最近活跃避让、双 Bot 防回声护栏。
//   4. 分钟级防重（lastFiredMinute）+ 可选抖动（jitterMinutes）+ 原子持久化。

import crypto from 'node:crypto';
import { readJsonSafe, atomicWriteJsonFile } from './file-store.js';
import { hardenFile } from '../state-acl.mjs';

const safeHarden = (p) => { try { hardenFile(p); } catch {} };

export const CRON_DEFAULTS = {
  enabled: true,
  tickIntervalMs: 30_000,
  maxJobs: 50,
  defaultSkipIfActiveWithinMs: 15 * 60 * 1000,
  quietHoursStartMinute: 23 * 60 + 30, // 23:30
  quietHoursEndMinute: 8 * 60 // 08:00
};

const FIELD_RANGES = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dom', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dow', min: 0, max: 7 }
];

const pad2 = (n) => String(n).padStart(2, '0');

/** 计算指定时间戳对应的北京时间（UTC+8）日历字段。 */
export function beijingCalendar(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const d = new Date(ts + 8 * 3600 * 1000);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  const dayOfWeek = d.getUTCDay();
  const minuteOfDay = hour * 60 + minute;
  const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
  const minuteKey = `${dateKey} ${pad2(hour)}:${pad2(minute)}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayOfWeek,
    minuteOfDay,
    dateKey,
    minuteKey
  };
}

/** 判断指定时间是否处于北京时间夜间免打扰时段（23:30–08:00）。 */
export function isBeijingQuietHours(nowMs = Date.now()) {
  const { minuteOfDay } = beijingCalendar(nowMs);
  return minuteOfDay >= CRON_DEFAULTS.quietHoursStartMinute || minuteOfDay < CRON_DEFAULTS.quietHoursEndMinute;
}

function parseCronField(rawToken, min, max, { normalizeSunday = false } = {}) {
  const token = String(rawToken ?? '').trim();
  if (!token) return { ok: false, error: '字段为空' };
  const isWildcard = token === '*';
  const values = new Set();

  for (const part of token.split(',')) {
    const piece = part.trim();
    if (!piece) return { ok: false, error: `包含空逗号片段: ${token}` };

    const slashParts = piece.split('/');
    if (slashParts.length > 2) return { ok: false, error: `非法步长语法: ${piece}` };
    const [rangeRaw, stepRaw] = slashParts;

    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return { ok: false, error: `非法步长值: ${piece}` };
      step = Number(stepRaw);
      if (step <= 0) return { ok: false, error: `步长必须大于 0: ${piece}` };
    }

    const fieldEndMax = normalizeSunday ? max - 1 : max;
    let start;
    let end;
    if (rangeRaw === '*') {
      start = min;
      end = fieldEndMax;
    } else if (rangeRaw.includes('-')) {
      const dash = rangeRaw.split('-');
      if (dash.length !== 2 || !/^\d+$/.test(dash[0]) || !/^\d+$/.test(dash[1])) {
        return { ok: false, error: `非法区间: ${piece}` };
      }
      start = Number(dash[0]);
      end = Number(dash[1]);
      if (start < min || end > max || start > end) {
        return { ok: false, error: `区间越界 (${min}-${max}): ${piece}` };
      }
    } else {
      if (!/^\d+$/.test(rangeRaw)) return { ok: false, error: `非法数值: ${piece}` };
      start = Number(rangeRaw);
      if (start < min || start > max) {
        return { ok: false, error: `数值越界 (${min}-${max}): ${piece}` };
      }
      // 标准 Cron 支持 n/step 从 n 到区间上限（星期字段 0-6，避免 1/2 误带出 7->0 周日）；不带斜杠为单点 n
      end = stepRaw !== undefined ? (normalizeSunday && start === 7 ? 7 : fieldEndMax) : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeSunday && v === 7 ? 0 : v);
    }
  }

  return { ok: true, isWildcard, values };
}

/** 校验并编译标准 5 段式 Cron 表达式（分 时 日 月 周）。 */
export function validateCronExpr(expr) {
  const raw = String(expr ?? '').trim();
  if (!raw) return { ok: false, error: 'Cron 表达式不能为空' };
  const parts = raw.split(/\s+/);
  if (parts.length !== 5) {
    return { ok: false, error: `Cron 必须为 5 段（分 时 日 月 周），当前为 ${parts.length} 段` };
  }

  const parsed = {};
  for (let i = 0; i < FIELD_RANGES.length; i += 1) {
    const spec = FIELD_RANGES[i];
    const res = parseCronField(parts[i], spec.min, spec.max, { normalizeSunday: spec.name === 'dow' });
    if (!res.ok) {
      return { ok: false, error: `${spec.name} 段无效：${res.error}` };
    }
    parsed[spec.name] = res;
  }

  return { ok: true, expr: parts.join(' '), parsed };
}

/** 判断指定毫秒时间戳（按北京时间）是否命中 5 段式 Cron。 */
export function matchesCron(exprOrParsed, nowMs = Date.now()) {
  let parsed = exprOrParsed;
  if (typeof exprOrParsed === 'string') {
    const res = validateCronExpr(exprOrParsed);
    if (!res.ok) return false;
    parsed = res.parsed;
  }
  if (!parsed?.minute || !parsed?.hour || !parsed?.dom || !parsed?.month || !parsed?.dow) {
    return false;
  }

  const cal = beijingCalendar(nowMs);
  if (!parsed.minute.values.has(cal.minute)) return false;
  if (!parsed.hour.values.has(cal.hour)) return false;
  if (!parsed.month.values.has(cal.month)) return false;

  const domMatch = parsed.dom.values.has(cal.day);
  const dowMatch = parsed.dow.values.has(cal.dayOfWeek);
  // Vixie Cron 规则：当 dom 和 dow 同时非通配符时，满足其一即触发；否则同时满足
  if (!parsed.dom.isWildcard && !parsed.dow.isWildcard) {
    return domMatch || dowMatch;
  }
  return domMatch && dowMatch;
}

function clampInt(val, min, max, fallback) {
  const n = Math.floor(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeJobRecord(input, existing = null, nowMs = Date.now()) {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '任务参数必须为对象' };
  }

  let id = String(input.id ?? existing?.id ?? '').trim();
  if (!id) {
    id = `cron-${crypto.randomBytes(3).toString('hex')}`;
  } else if (!/^[a-zA-Z0-9_-]{1,48}$/.test(id)) {
    return { ok: false, error: '任务 ID 仅允许 1-48 位字母、数字、下划线或连字符' };
  }

  const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 60);
  if (!name) return { ok: false, error: '任务名称不能为空' };

  const exprRaw = String(input.expr ?? existing?.expr ?? '').trim();
  const exprRes = validateCronExpr(exprRaw);
  if (!exprRes.ok) return { ok: false, error: exprRes.error };

  const targetKey = String(input.targetKey ?? existing?.targetKey ?? '').trim();
  if (!/^(group|private):\d+$/.test(targetKey)) {
    return { ok: false, error: '目标会话格式必须为 group:群号 或 private:QQ号' };
  }

  const prompt = String(input.prompt ?? existing?.prompt ?? '').trim().slice(0, 500);
  if (!prompt) return { ok: false, error: '触发提示词说明不能为空' };

  const enabled = input.enabled !== undefined ? input.enabled === true : (existing ? existing.enabled === true : true);
  const jitterMinutes = clampInt(
    input.jitterMinutes !== undefined ? input.jitterMinutes : existing?.jitterMinutes,
    0,
    30,
    0
  );
  const skipIfActiveWithinMs = clampInt(
    input.skipIfActiveWithinMs !== undefined ? input.skipIfActiveWithinMs : existing?.skipIfActiveWithinMs,
    0,
    86_400_000,
    CRON_DEFAULTS.defaultSkipIfActiveWithinMs
  );
  const quietHoursExempt = input.quietHoursExempt !== undefined
    ? input.quietHoursExempt === true
    : (existing?.quietHoursExempt === true);

  return {
    ok: true,
    job: {
      id,
      name,
      enabled,
      expr: exprRes.expr,
      targetKey,
      prompt,
      jitterMinutes,
      skipIfActiveWithinMs,
      quietHoursExempt,
      lastFiredMinute: String(existing?.lastFiredMinute ?? ''),
      lastFiredAt: Number(existing?.lastFiredAt) || 0,
      lastStatus: String(existing?.lastStatus ?? ''),
      fireCount: clampInt(existing?.fireCount, 0, 1_000_000_000, 0),
      createdAt: Number(existing?.createdAt) || nowMs,
      updatedAt: nowMs
    }
  };
}

/**
 * 创建每 Bot 独立的 5 段式北京时间 Cron 调度器。
 */
export function createCronScheduler({
  file = '',
  config = {},
  isPaused = () => false,
  isSilentMode = () => false,
  getCurrentMode = () => 'reserved2',
  isTargetAllowed = () => true,
  getTargetActivity = () => 0,
  isTargetBusy = () => false,
  isPeerBlocked = () => false,
  triggerWake = async () => {},
  nowFn = () => Date.now(),
  randomFn = () => Math.random(),
  log = () => {}
} = {}) {
  const opts = {
    ...CRON_DEFAULTS,
    ...(config && typeof config === 'object' ? config : {})
  };
  const enabled = opts.enabled !== false;
  const tickIntervalMs = clampInt(opts.tickIntervalMs, 1000, 300_000, CRON_DEFAULTS.tickIntervalMs);
  const maxJobs = clampInt(opts.maxJobs, 1, 200, CRON_DEFAULTS.maxJobs);

  let jobs = [];
  let tickTimer = null;
  let ticking = null;
  const jitterTimers = new Map();

  function loadJobs() {
    if (!file) {
      jobs = [];
      return;
    }
    const raw = readJsonSafe(file, null);
    const list = Array.isArray(raw?.jobs) ? raw.jobs : (Array.isArray(raw) ? raw : []);
    const loaded = [];
    const seenIds = new Set();
    for (const item of list) {
      const res = normalizeJobRecord(item, item, Number(item?.updatedAt) || nowFn());
      if (!res.ok) continue;
      if (seenIds.has(res.job.id)) continue;
      seenIds.add(res.job.id);
      loaded.push(res.job);
      if (loaded.length >= maxJobs) break;
    }
    jobs = loaded;
  }

  function saveJobs() {
    if (!file) return;
    atomicWriteJsonFile(file, { version: 1, jobs }, { mode: 0o600, beforeRename: safeHarden });
  }

  function clearJitterTimer(id) {
    const t = jitterTimers.get(id);
    if (t) {
      clearTimeout(t);
      jitterTimers.delete(id);
    }
  }

  function evaluateGuards(job, ts) {
    if (typeof getCurrentMode === 'function' && getCurrentMode() !== 'reserved2') {
      return { ok: false, reason: 'mode_not_reserved2' };
    }
    if (typeof isPaused === 'function' && isPaused()) {
      return { ok: false, reason: 'paused' };
    }
    if (typeof isSilentMode === 'function' && isSilentMode(job.targetKey)) {
      return { ok: false, reason: 'silent_mode' };
    }
    if (typeof isTargetAllowed === 'function' && !isTargetAllowed(job.targetKey)) {
      return { ok: false, reason: 'target_not_allowed' };
    }
    if (!job.quietHoursExempt && isBeijingQuietHours(ts)) {
      return { ok: false, reason: 'quiet_hours' };
    }
    if (typeof isTargetBusy === 'function' && isTargetBusy(job.targetKey)) {
      return { ok: false, reason: 'target_busy' };
    }
    if (job.skipIfActiveWithinMs > 0 && typeof getTargetActivity === 'function') {
      const lastAct = Number(getTargetActivity(job.targetKey)) || 0;
      if (lastAct > 0 && ts - lastAct < job.skipIfActiveWithinMs) {
        return { ok: false, reason: 'recently_active' };
      }
    }
    if (typeof isPeerBlocked === 'function' && isPeerBlocked(job.targetKey)) {
      return { ok: false, reason: 'peer_guard' };
    }
    return { ok: true };
  }

  async function executeJobFire(job, { force = false, manual = false, nowMs = nowFn() } = {}) {
    if (!force) {
      const guard = evaluateGuards(job, nowMs);
      if (!guard.ok) {
        job.lastStatus = `skipped:${guard.reason}`;
        job.updatedAt = nowMs;
        saveJobs();
        log(`[cron] 跳过任务 ${job.id}（${job.name}）→ ${guard.reason}`);
        return { id: job.id, fired: false, skipped: true, reason: guard.reason };
      }
    }

    try {
      const wakeRes = await triggerWake(job.targetKey, { ...job });
      if (wakeRes && (wakeRes.ok === false || wakeRes.skipped === true)) {
        const reason = String(wakeRes.reason || wakeRes.error || 'wake_rejected').slice(0, 120);
        const isSkipped = wakeRes.skipped !== false;
        job.lastStatus = `${isSkipped ? 'skipped' : 'error'}:${reason}`;
        job.updatedAt = nowMs;
        saveJobs();
        log(`[cron] 唤醒未计入触发 ${job.id}（${job.name}）→ ${job.lastStatus}`);
        return { id: job.id, fired: false, skipped: isSkipped, reason };
      }
      job.lastFiredAt = nowMs;
      if (manual) job.lastFiredMinute = beijingCalendar(nowMs).minuteKey;
      job.lastStatus = manual ? 'fired_manual' : 'fired';
      job.fireCount = (Number(job.fireCount) || 0) + 1;
      job.updatedAt = nowMs;
      saveJobs();
      log(`[cron] 已触发任务 ${job.id}（${job.name} → ${job.targetKey}）`);
      return { id: job.id, fired: true, skipped: false };
    } catch (error) {
      const msg = String(error?.message ?? error ?? 'unknown').slice(0, 120);
      job.lastStatus = `error:${msg}`;
      job.updatedAt = nowMs;
      saveJobs();
      log(`[cron] 触发任务异常 ${job.id}: ${msg}`);
      return { id: job.id, fired: false, error: msg };
    }
  }

  async function tick({ nowMs } = {}) {
    if (!enabled) return { skipped: true, reason: 'disabled', results: [] };
    if (ticking) return ticking;
    ticking = (async () => {
      const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
      const cal = beijingCalendar(ts);
      const results = [];

      for (const job of jobs) {
        if (!job.enabled) continue;
        if (job.lastFiredMinute === cal.minuteKey) continue;
        if (!matchesCron(job.expr, ts)) continue;

        // 先占住本分钟去重游标，避免同一分钟内 tick 重入或并发重复投递
        job.lastFiredMinute = cal.minuteKey;
        job.updatedAt = ts;

        if (job.jitterMinutes > 0) {
          const r = Math.max(0, Math.min(0.999999, Number(randomFn()) || 0));
          const delayMs = Math.floor(r * job.jitterMinutes * 60 * 1000);
          if (delayMs > 0) {
            clearJitterTimer(job.id);
            job.lastStatus = 'scheduled_jitter';
            saveJobs();
            const jt = setTimeout(() => {
              jitterTimers.delete(job.id);
              const current = jobs.find((j) => j.id === job.id);
              if (!current || !current.enabled) return;
              void executeJobFire(current, { force: false, manual: false, nowMs: nowFn() });
            }, delayMs);
            jt.unref?.();
            jitterTimers.set(job.id, jt);
            results.push({ id: job.id, fired: false, scheduledJitterMs: delayMs });
            continue;
          }
        }

        results.push(await executeJobFire(job, { force: false, manual: false, nowMs: ts }));
      }

      return { skipped: false, minuteKey: cal.minuteKey, results };
    })();
    try {
      return await ticking;
    } finally {
      ticking = null;
    }
  }

  function listJobs() {
    return jobs.map((j) => ({ ...j }));
  }

  function upsertJob(input) {
    const nowMs = nowFn();
    const rawId = String(input?.id ?? '').trim();
    const existingIdx = rawId ? jobs.findIndex((j) => j.id === rawId) : -1;
    const existing = existingIdx >= 0 ? jobs[existingIdx] : null;
    if (!existing && jobs.length >= maxJobs) {
      return { ok: false, error: `每个 Bot 最多保存 ${maxJobs} 条周期任务` };
    }
    const res = normalizeJobRecord(input, existing, nowMs);
    if (!res.ok) return res;
    if (existingIdx >= 0) {
      jobs[existingIdx] = res.job;
    } else {
      jobs.push(res.job);
    }
    if (!res.job.enabled) clearJitterTimer(res.job.id);
    saveJobs();
    return { ok: true, job: { ...res.job }, jobs: listJobs() };
  }

  function deleteJob(id) {
    const targetId = String(id ?? '').trim();
    if (!targetId) return { ok: false, error: '任务 ID 不能为空' };
    const idx = jobs.findIndex((j) => j.id === targetId);
    if (idx < 0) return { ok: false, error: '未找到指定任务' };
    clearJitterTimer(targetId);
    const [removed] = jobs.splice(idx, 1);
    saveJobs();
    return { ok: true, removed: { ...removed }, jobs: listJobs() };
  }

  function toggleJob(id, nextEnabled) {
    const targetId = String(id ?? '').trim();
    if (!targetId) return { ok: false, error: '任务 ID 不能为空' };
    const job = jobs.find((j) => j.id === targetId);
    if (!job) return { ok: false, error: '未找到指定任务' };
    job.enabled = nextEnabled !== undefined ? nextEnabled === true : !job.enabled;
    job.updatedAt = nowFn();
    if (!job.enabled) clearJitterTimer(job.id);
    saveJobs();
    return { ok: true, job: { ...job }, jobs: listJobs() };
  }

  async function runJobNow(id, { dryRun = true, force = false, nowMs } = {}) {
    const targetId = String(id ?? '').trim();
    if (!targetId) return { ok: false, error: '任务 ID 不能为空' };
    const job = jobs.find((j) => j.id === targetId);
    if (!job) return { ok: false, error: '未找到指定任务' };
    const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : nowFn();
    const guard = evaluateGuards(job, ts);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        wouldFire: force || guard.ok,
        reason: guard.ok ? 'ready' : guard.reason,
        quietHours: isBeijingQuietHours(ts),
        beijingTime: beijingCalendar(ts).minuteKey,
        job: { ...job }
      };
    }
    const execRes = await executeJobFire(job, { force, manual: true, nowMs: ts });
    return {
      ok: true,
      dryRun: false,
      fired: execRes.fired === true,
      skipped: execRes.skipped === true,
      reason: execRes.reason || execRes.error || (execRes.fired ? 'fired_manual' : 'failed'),
      job: { ...job }
    };
  }

  function getStatus(nowMs = nowFn()) {
    const cal = beijingCalendar(nowMs);
    return {
      enabled,
      tickIntervalMs,
      quietHours: isBeijingQuietHours(nowMs),
      beijingTime: cal.minuteKey,
      jobs: listJobs()
    };
  }

  function startScheduler() {
    if (!enabled || tickTimer) return;
    tickTimer = setInterval(() => {
      void tick().catch((e) => log(`[cron] 定时轮询异常: ${e?.message ?? e}`));
    }, tickIntervalMs);
    tickTimer.unref?.();
    log(`[cron] 北京时间 Cron 调度器已启动（间隔 ${Math.round(tickIntervalMs / 1000)}s，任务 ${jobs.length} 条）`);
  }

  function stopScheduler() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    for (const t of jitterTimers.values()) clearTimeout(t);
    jitterTimers.clear();
  }

  loadJobs();

  return {
    listJobs,
    getStatus,
    upsertJob,
    deleteJob,
    toggleJob,
    runJobNow,
    evaluateGuards: (idOrJob, ts = nowFn()) => {
      const job = typeof idOrJob === 'string' ? jobs.find((j) => j.id === idOrJob) : idOrJob;
      if (!job) return { ok: false, reason: 'not_found' };
      return evaluateGuards(job, ts);
    },
    tick,
    startScheduler,
    stopScheduler
  };
}
