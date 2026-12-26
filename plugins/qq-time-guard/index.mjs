/**
 * qq-time-guard —— QQ 时间守卫（探针阶段）
 *
 * 【要解决的问题】
 * 模型在 QQ 里报错时间。根因不是"没有时间"，而是**同一份上下文里有多个互相矛盾的
 * 【当前时间】**：桥接当轮注入的时间是对的（实测偏差 ≤2 秒），但灵枢插件把
 * **历史消息原文 / 记忆节点正文**重放进上下文，而这些文本的开头就带着旧时间戳。
 * 实测：单条消息最多含 5 个不同【当前时间】，295 条消息含 ≥2 个。
 *
 * 【本插件的原理】
 * `@deepseek-ai/dsh-system-prompt` 的 `system-prompt/assemble` 是 **waterfall**
 * （官方类型定义原文："The returned value is authoritative."），且
 * `PromptAssembly.contexts` 是可变数组 —— 灵枢就是往这里 push 注入块。
 * 因此本插件可以在 waterfall 里遍历并**改写**这些块。
 *
 * 【为什么先做探针】
 * 写这个插件的人**没有实测过**改写 `assembly.contexts` 是否真的生效。
 * 所以 v0.1 只观察、不修改：先把事实摸清，确认能看到灵枢的注入块、确认里面有
 * 多个时间戳，再决定是否开启改写。
 *
 * 【顺序无关设计（关键）】
 * 插件间执行顺序不确定。若本插件跑在灵枢**之前**，`contexts` 还是空的。
 * 故一律先 `await next()`（让下游全部注入完），**再**处理结果。
 * 这样无论注册顺序如何都能看到完整的 contexts。
 *
 * 【安全约定】
 * · 只读不写（本阶段）
 * · 任何异常都吞掉并原样返回，绝不破坏模型请求
 * · 结构不符（没有 contexts / 不是数组）时静默放行（fail-open）
 * · 日志写文件（不依赖 DSH 控制台持久化）
 */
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
const TIME_GUARD_WS = resolveDefaultWorkspace();

/** 匹配注入文本里的时间戳，例如 `【当前时间】2026/10/16 23:39:21` */
/**
 * 匹配注入文本里的时间戳标记。
 *
 * 两种前缀都要匹配：
 *   【当前时间】= 桥接在回合开始注入的（bridge.js:2218）
 *   【实时时钟】= 本插件每次装配注入的（见 CLOCK_BLOCK）
 *
 * 为什么必须都匹配：本插件注入的时钟块会**跟随每条 user 消息进入会话历史**，
 * 于是历史窗口回放时会出现多个都自称"此刻"的时钟块。
 * 若正则只认【当前时间】，「历史快照」标注就管不到它们，等于把老问题换个形式重造。
 */
// 秒位**可选**：2026-10-24 起 buildClockText 只输出到分钟（为了让 DSH 的
// runtime-context 去重生效），但历史里仍有大量旧的「HH:mm:ss」条目，
// 这条正则必须两种都认，否则老条目匹配不上、历史降级会漏。
const TIME_RE = /【(?:当前时间|实时时钟)】\s*(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/g;

/**
 * 探针输出落盘路径。
 *
 * 为什么不用 ctx.logger：DSH 的 console logger 未必持久化，而本插件要在**重启后**
 * 才能被加载 —— 那时人不在旁边看控制台。写文件才能事后核对。
 * 放在工作区内（不污染 profile），路径写死以便重启后直接 tail。
 */
const LOG_FILE = path.join(TIME_GUARD_WS, 'logs', 'qq-time-guard.log');

/**
 * 结构化样本（JSONL）：每次「含时间戳的装配」记一条。
 *
 * 为什么单独存一份：阶段 2 要设计改写规则，必须知道**时间戳在正文里的确切上下文**
 * （前面是什么、后面是什么），才能写出安全的正则替换。
 * 纯文本日志看不全这些细节，JSONL 才能被脚本批量分析。
 */
const SAMPLE_FILE = path.join(TIME_GUARD_WS, 'logs', 'qq-time-guard-samples.jsonl');

/**
 * 测试时是否静默文件日志。
 *
 * 为什么需要：测试会调 apply()/钩子，若照常写 fileLog，**生产日志会混进测试数据**
 * （实测：日志里出现 `全域最新=2027/1/1` 这种测试注入的未来时间戳，审计时真假难辨）。
 * 设 QQ_TIME_GUARD_NO_FILELOG=1 即可让测试不碰生产日志。
 */
const NO_FILELOG = process.env.QQ_TIME_GUARD_NO_FILELOG === '1';

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function appendCapped(filePath, line) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try {
      if (fs.statSync(filePath).size > MAX_LOG_BYTES) {
        fs.renameSync(filePath, `${filePath}.1`);
      }
    } catch { /* ignore stat/rename error */ }
    fs.appendFileSync(filePath, line, 'utf8');
  } catch { /* 静默：日志失败绝不能影响请求 */ }
}

/** 追加一行日志（同步、绝不抛错、绝不影响模型请求） */
function fileLog(line) {
  if (NO_FILELOG) return;   // 测试模式：不碰生产日志
  appendCapped(LOG_FILE, `${new Date().toLocaleString('zh-CN', { hour12: false })} ${line}\n`);
}

/** 追加一条结构化样本（同步、绝不抛错） */
function fileSample(obj) {
  if (NO_FILELOG) return;   // 测试模式：不碰生产样本
  appendCapped(SAMPLE_FILE, `${JSON.stringify(obj)}\n`);
}

/** 我们关心的注入块名前缀（灵枢的两块 + 未来可能的同类） */
const WATCH_PREFIXES = ['lingshu:', 'qq-', 'dsh-'];

/**
 * 把 `2026/10/16 23:39:21` 或 `2026/10/16 23:39` 解析成 unix 秒
 * （按 +08:00 解释；失败返回 null）。
 *
 * 秒位可选：2026-10-24 起时钟只输出到分钟，但历史条目仍带秒。
 * 缺秒时按 :00 解析 —— 这只会让"已过去多久"最多多算 59 秒，
 * 而该值只用于 STALE_AFTER_MIN（分钟级）判定，不影响正确性。
 */
function parseStamp(y, mo, d, h, mi, s) {
  const sec = s === undefined || s === null || s === '' ? '00' : String(s).padStart(2, '0');
  const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
    + `T${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}:${sec}+08:00`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** 从一个文本里抽出所有时间戳（去重，按出现顺序） */
export function extractStamps(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const out = [];
  const seen = new Set();
  TIME_RE.lastIndex = 0;
  let m;
  while ((m = TIME_RE.exec(text)) !== null) {
    const raw = m[0];
    const sec = parseStamp(m[1], m[2], m[3], m[4], m[5], m[6]);
    if (sec === null) continue;
    if (seen.has(raw)) continue;
    seen.add(raw);
    out.push({
      raw,
      label: m[6] ? `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}:${m[6]}` : `${m[1]}/${m[2]}/${m[3]} ${m[4]}:${m[5]}`,
      sec,
      index: m.index,
      // 阶段 2 设计改写规则所需的上下文：前后各 60 字符
      // （看时间戳前面是什么标记、后面接什么内容，才能写安全的正则）
      before: text.slice(Math.max(0, m.index - 60), m.index),
      after: text.slice(m.index + raw.length, m.index + raw.length + 60),
    });
  }
  return out;
}

/** 从块名判断是否值得关注 */
function isWatched(name) {
  if (typeof name !== 'string') return false;
  return WATCH_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * 改写阈值：早于「现在」这么多分钟的注入时间戳，视为历史快照。
 *
 * 为什么是 5 分钟：一轮对话从装配到结束可能跑几分钟，
 * 这几分钟内的"当前时间"依然算当下（不该标注）；超过 5 分钟才可能是上一轮遗留。
 * 实测样本里两类污染分别是「21 小时前」与「几分钟前」，5 分钟能清晰分开。
 */
const STALE_AFTER_MIN = 5;

/** 标注前缀：把旧时间戳标成历史快照，而不是删除（保留"这条是什么时候的"信息） */
const STALE_MARK = '【历史快照·非当前】';

/**
 * 从一段文本里改写旧时间戳 —— **纯函数，可独立测试**。
 *
 * ⚠️ 修正过的一个设计缺陷（实测发现）：
 *   最初规则是「在**本块**内部保留最新的一个」。但真实污染形态是：
 *     块A (auto-recall)    只有 1 个时间戳（21 小时前）→ 它是"本块最新" → 永不标注 ✗
 *     块B (session-window) 只有 1 个时间戳（0 分钟前）  → 本来就不旧
 *   → **主污染源恰好是单戳块，被规则完美绕过**。日志里 `✏️ 已标注` 一次都没出现。
 *
 *   正确做法：`newestSecAnywhere` 由调用方**跨块**传入（整轮装配里最新的那个才是"现在"）。
 *   这样单戳的旧块（如那个 21 小时前的）也会被正确标注。
 *
 * 安全约定：
 *   · 只改传入的字符串，不碰库内正文
 *   · 若改写会引入 `{{`（灵枢注释警告：裸 `{{` 会让 assemble 抛错），则放弃改写、原样返回
 *   · 任何异常都不抛，原样返回
 *
 * @param {string} text 注入块文本
 * @param {number} nowSec 当前 unix 秒
 * @param {number|null} newestSecAnywhere 整轮装配里最新的时间戳（跨块基准；null=仅用本块）
 * @returns {{text:string, changed:number, skipped?:string, stamps?:number[]}}
 */
export function markStaleTimestamps(text, nowSec = Math.floor(Date.now() / 1000), newestSecAnywhere = null) {
  const unchanged = { text, changed: 0 };
  try {
    if (typeof text !== 'string' || text.length === 0) return unchanged;

    // 先把所有匹配找出来（含位置），再决定改哪些
    const hits = [];
    TIME_RE.lastIndex = 0;
    let m;
    while ((m = TIME_RE.exec(text)) !== null) {
      const sec = parseStamp(m[1], m[2], m[3], m[4], m[5], m[6]);
      if (sec === null) continue;
      // 幂等护栏：已经标过的跳过。
      // 为什么需要：标记加在【当前时间】**之前**，而正则只匹配【当前时间】本身，
      // 所以二次调用仍会匹配到同一个戳 → 会叠加成
      // 「【历史快照·非当前】【历史快照·非当前】【当前时间】…」。
      // 实测发现的真 bug（test-rewrite.mjs 的 G 组）。
      const already = text.slice(Math.max(0, m.index - STALE_MARK.length), m.index) === STALE_MARK;
      if (already) continue;
      hits.push({ start: m.index, end: m.index + m[0].length, sec, raw: m[0] });
    }
    if (hits.length === 0) return unchanged;

    // 基准：优先用跨块传入的"全域最新"；否则退回本块最新。
    const newestSec = Number.isFinite(newestSecAnywhere)
      ? newestSecAnywhere
      : Math.max(...hits.map((h) => h.sec));

    // 当"全域最新"比本块所有戳都旧时（异常），退回本块最新，避免把整块都标了
    const effectiveNewest = newestSec >= Math.max(...hits.map((h) => h.sec))
      ? newestSec
      : Math.max(...hits.map((h) => h.sec));

    const staleCut = nowSec - STALE_AFTER_MIN * 60;

    const stale = hits.filter((h) => h.sec < staleCut && h.sec !== effectiveNewest);
    if (stale.length === 0) return unchanged;

    // 从后往前替换，避免前面的替换影响后面的下标
    stale.sort((a, b) => b.start - a.start);
    let out = text;
    for (const h of stale) {
      // 只标在时间戳前面加标记，保留原文（含后半的（Asia/Shanghai））
      out = out.slice(0, h.start) + STALE_MARK + out.slice(h.start);
    }

    // 安全检查：改写不得引入裸 `{{`（宿主会对 context 文本做严格插值）
    if (out.includes('{{')) return { ...unchanged, skipped: 'introduced {{' };

    return { text: out, changed: stale.length };
  } catch {
    return unchanged;
  }
}

export const name = 'qq-time-guard';

/**
 * 历史时钟块降级：把回放进来的旧「实时时钟」块改成「历史快照」。
 *
 * 为什么需要（这是我自己引入的隐患，实测发现）：
 *   本插件每次装配都注入一个【实时时钟】块，内容是"这是**此刻**的真实时间"。
 *   但这些块会**跟随每条 user 消息进入会话历史**。实测 11 条消息里有 11 个
 *   不同时刻的时钟块。当 session-window 回放历史消息时，模型会看到
 *   十几个都自称"此刻"的时间 —— **正是我们要消灭的污染形态，换了个马甲**。
 *
 * 处理：把「【实时时钟】<旧时刻>」连同后面几行"这是此刻…"的声明，整体降级为
 *   一行带【历史快照·非当前】的说明，去掉"此刻"这类强断言。
 *
 * 保守策略：
 *   · 只处理**明显过期**（超过 STALE_AFTER_MIN 分钟）的时钟块
 *   · 不删除内容，只替换措辞（保留时刻信息）
 *   · 任何异常都原样返回
 */
export function degradeStaleClocks(text, nowSec = Math.floor(Date.now() / 1000)) {
  const unchanged = { text, changed: 0 };
  try {
    if (typeof text !== 'string' || text.length === 0) return unchanged;

    // 匹配「【实时时钟】时刻（时区）」+ 其后紧邻的声明行（到空行或非声明行为止）
    // 秒位可选：新条目只有 HH:mm，历史条目是 HH:mm:ss，两种都要认。
    const CLOCK_BLOCK_RE = /【实时时钟】\s*(\d{4})\/(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?（[^）]*）(?:\r?\n(?!-- )(?:这是\*\*此刻\*\*|凡文中其它地方|被问到"现在几点")[^\r\n]*)*/g;

    let changed = 0;
    const out = text.replace(CLOCK_BLOCK_RE, (whole, y, mo, d, h, mi, s) => {
      const sec = parseStamp(y, mo, d, h, mi, s);
      if (sec === null) return whole;
      const ageMin = Math.floor((nowSec - sec) / 60);
      if (ageMin <= STALE_AFTER_MIN) return whole;   // 够新，不动
      changed++;
      // 降级：只留一行，明确标成历史。
      // 秒位可选（旧条目有秒、新条目没有），所以这里按有无拼。
      const secPart = s ? `:${s}` : '';
      return `【历史快照·非当前】当时时钟显示 ${y}/${mo}/${d} ${h}:${mi}${secPart}`
        + `（已过去约 ${ageMin >= 60 ? `${Math.floor(ageMin / 60)} 小时` : `${ageMin} 分钟`}，不是现在）`;
    });

    if (changed === 0) return unchanged;
    if (out.includes('{{')) return { ...unchanged, skipped: 'introduced {{' };
    return { text: out, changed };
  } catch {
    return unchanged;
  }
}

/**
 * 每次装配时注入的「实时时钟」块名。
 *
 * 为什么需要这个块 —— 这是本次修复的核心：
 *   实测确认一次唤醒里 `assemble` 会跑几十次（46 次 / 十几秒一次）。
 *   但桥接的【当前时间】只在**回合开始**注入一次（bridge.js:2218 withSlangContext），
 *   之后整轮对话里模型能看到的时间**冻结在唤醒时刻**。
 *   于是：唤醒在 10:14，聊到 10:40 时模型仍认为"现在"是 10:14 ——
 *   用户观察到的「只能看到我唤醒它的时间」正是这个。
 *
 *   解法：在**每次**装配时 push 一个块，内容是"此刻"的时间。
 *   与 lingshu 的块格式一致（{ name, text }），且带 `qq-` 前缀便于识别。
 */
const CLOCK_BLOCK = 'qq-time-guard:clock';

/**
 * 按 sessionId 隔离的时钟状态，避免桌面 / Bot 1 / Bot 2 互相覆盖 wakeAt 导致「本轮已进行 X 分钟」错乱。
 */
const clockStates = new Map();
const MAX_CLOCK_SESSIONS = 64;

function getClockState(sessionId) {
  const sid = String(sessionId || 'default');
  let st = clockStates.get(sid);
  if (!st) {
    st = { wakeAt: Date.now(), lastInjectedAt: 0, injections: 0 };
    clockStates.set(sid, st);
    if (clockStates.size > MAX_CLOCK_SESSIONS) {
      const oldest = clockStates.keys().next().value;
      if (oldest !== undefined) clockStates.delete(oldest);
    }
  }
  return st;
}

/** 超过这个间隔没装配 = 视为新一轮对话（用于重置 wakeAt） */
const IDLE_GAP_MS = 10 * 60 * 1000;   // 10 分钟

/**
 * 生成实时时钟文本。
 * 同时给出：精确时间 + 相对唤醒已过多久（让模型能自行推断"对话已经进行了多久"）。
 */
export function buildClockText(now = new Date(), wakeAt = null) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  const wd = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const dateAnchor = `今天：${now.getMonth() + 1}/${now.getDate()} ${wd[now.getDay()]}，明天：${tomorrow.getMonth() + 1}/${tomorrow.getDate()} ${wd[tomorrow.getDay()]}`;
  // ⚠️ 精度只到**分钟**，这是刻意的（2026-10-24 改）。
  //
  // 原因：本插件的时钟块会进 DSH 的 runtime-context 快照，而 DSH 靠
  // `retained.text === snapshot` 做**逐字精确去重**（agent-loop 里的
  // RuntimeContextProjection.project，见其 L337）。精确到秒 ⇒ 每个 step
  // 的快照都不一样 ⇒ 去重永远失效 ⇒ **每一步**都往会话历史追加一条约
  // 570 token 的 user 消息，且永不回收。
  // 实测：806 step → 806 条 → 458,142 token，占单轮请求 41%。
  //
  // 降到分钟精度后，同一分钟内的连续 step 快照逐字相同，去重生效。
  // 代价：模型只知道"几点几分"，不知道秒。对"现在几点"这个用途完全够用。
  const stamp = `${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()} `
    + `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const lines = [
    `【实时时钟】${stamp}（${tz}；${dateAnchor}）`,
    '这是**此刻**的真实时间，每轮对话开始和每次工具调用后都会刷新。',
    '凡文中其它地方出现的时间戳（尤其是带「历史快照·非当前」标注的）都不是现在。',
    '被问到"现在几点 / 今天星期几 / 明天星期几"时，一律以本行与括注为准，不要自行推算星期。',
  ];
  // 若能拿到本轮的唤醒时刻，补一句"已过去多久" —— 帮助模型理解对话跨度。
  //
  // ⚠️ 但这一句**也必须粗粒度**，否则它会成为新的去重破坏源：
  //   原实现是 `距今已 ${mins} 分钟`，`mins` 每分钟 +1 ⇒ 时钟块每分钟变一次
  //   ⇒ DSH 去重每分钟仍会漏一条（虽然比原来每 step 一条好很多，但没必要留）。
  //
  // 改成：只有跨过**半小时档位**时才更新措辞，且只说到"约 N 小时/M 分钟"的粗档。
  // 这样同一档内快照逐字相同，去重完全命中；跨档时更新一次（半小时一次，可接受）。
  if (wakeAt && Number.isFinite(wakeAt)) {
    const mins = Math.floor((now.getTime() - wakeAt) / 60000);
    // 粗档：30 分钟一档，满 1 小时改用"约 N 小时"
    const bucket = Math.floor(mins / 30);
    if (mins >= 1 && bucket >= 1) {
      const span = bucket >= 2
        ? `约 ${Math.floor(bucket / 2)} 小时`
        : '约半小时';
      const startText = new Date(wakeAt).toLocaleString('zh-CN', { hour12: false });
      lines.push(`本轮对话从 ${startText} 开始，已持续 ${span}。`);
    }
  }
  return lines.join('\n');
}


/**
 * 每个进程只打印一次「已装载」。
 *
 * 为什么需要：Cordis 插件是**按 scope 实例化**的 —— 每个会话 scope 各起一个
 * 插件实例，于是 `apply()` 会被调用多次。实测一次启动出现 4 次「探针已装载」，
 * 把日志刷得很难读。用模块级标记压掉重复（只影响日志，不影响钩子注册）。
 */
let loadLoggedOnce = false;

/**
 * 是否写结构化样本。
 *
 * 为什么需要这个开关：单元测试直接调 `inspectAssembly()`，如果无条件写样本，
 * **测试数据会混进真实样本库**（实测：跑一次测试就往 jsonl 里灌 16 条假样本，
 * 块名是测试用的 `lingshu:x`）。只有插件真正在 DSH 里运行时才开启采样。
 *
 * 两层关闭：
 *   1) 单次调用传 `inspectAssembly(..., { sample: false })`
 *   2) 整个进程用环境变量 `QQ_TIME_GUARD_NO_SAMPLE=1` 关掉
 *      （测试里跑真实的 apply()/钩子时必须用这层，否则钩子内部照样写）
 */
let samplingEnabled = process.env.QQ_TIME_GUARD_NO_SAMPLE !== '1';

/**
 * 探针主逻辑：统计 + 记日志。**不修改任何内容。**
 * 导出出来是为了能被单元测试直接调用（无需启动 DSH）。
 */
export function inspectAssembly(assembly, log, opts = {}) {
  const wantSample = opts.sample !== false && samplingEnabled;
  const report = { blocks: [], totalBlocks: 0, watchedBlocks: 0, blocksWithStamps: 0, maxStamps: 0, staleBlocks: 0 };
  try {
    const contexts = assembly?.contexts;
    if (!Array.isArray(contexts)) {
      log('[qq-time-guard] assembly.contexts 不是数组，放行');
      return report;
    }
    report.totalBlocks = contexts.length;
    const now = Math.floor(Date.now() / 1000);

    for (const c of contexts) {
      const nm = c?.name ?? '(无名)';
      const txt = typeof c?.text === 'string' ? c.text : '';
      const stamps = extractStamps(txt);
      const watched = isWatched(nm);
      if (watched) report.watchedBlocks++;
      if (stamps.length > 0) {
        report.blocksWithStamps++;
        report.maxStamps = Math.max(report.maxStamps, stamps.length);
      }

      // 陈旧判定：最早的时间戳比"现在"早 1 小时以上
      let oldestAgoMin = null;
      let newestAgoMin = null;
      if (stamps.length > 0) {
        const secs = stamps.map((s) => s.sec);
        oldestAgoMin = Math.round((now - Math.min(...secs)) / 60);
        newestAgoMin = Math.round((now - Math.max(...secs)) / 60);
        if (oldestAgoMin > 60) report.staleBlocks++;
      }

      report.blocks.push({
        name: nm,
        watched,
        textLen: txt.length,
        stampCount: stamps.length,
        stamps: stamps.map((s) => s.label),
        oldestAgoMin,
        newestAgoMin,
      });

      // 只对"值得关注"的块打详细日志，避免刷屏
      if (watched && stamps.length > 0) {
        // 区分两类前缀，否则日志会误导（实测踩过）：
        //   · 【实时时钟】是本插件自己注入的时钟块（每轮都会出现，属正常）
        //   · 【当前时间】是桥接/历史注入的（可能陈旧，是我们关注的对象）
        // 早期版本统一打成「含 N 个【当前时间】」，把时钟块也算了进去，
        // 让人误以为 session-window 里堆了多个时间戳。
        const clockN = stamps.filter((s) => s.raw.startsWith('【实时时钟】')).length;
        const currN = stamps.length - clockN;
        const parts = [];
        if (currN > 0) parts.push(`${currN} 个【当前时间】`);
        if (clockN > 0) parts.push(`${clockN} 个【实时时钟】`);
        log(`[qq-time-guard] 块「${nm}」含 ${parts.join(' + ')}`
          + `（最早 ${oldestAgoMin} 分钟前，最新 ${newestAgoMin} 分钟前）`);
        for (const s of stamps) log(`[qq-time-guard]    · ${s.label}`);
        // 只有**当前时间**超过 1 个才算"多时间戳污染"；时钟块只有 1 个属正常
        if (currN >= 2) {
          log('[qq-time-guard]    ⚠️ 该块含多个【当前时间】 —— 这正是模型报错时间的来源');
        }

        // 结构化样本：阶段 2 靠它设计改写规则
        // （测试时传 opts.sample=false，避免假样本混进真实样本库）
        if (wantSample) {
          fileSample({
            at: new Date().toISOString(),
            atLocal: new Date().toLocaleString('zh-CN', { hour12: false }),
            blockName: nm,
            blockTextLen: txt.length,
            stampCount: stamps.length,
            oldestAgoMin,
            newestAgoMin,
            // 每个时间戳的标签 + 前后上下文（改写规则的关键依据）
            stamps: stamps.map((s) => ({
              label: s.label,
              index: s.index,
              before: s.before,
              after: s.after,
            })),
          });
        }
      }
    }

    log(`[qq-time-guard] 本轮装配：块 ${report.totalBlocks} 个`
      + `（受关注 ${report.watchedBlocks}，含时间戳 ${report.blocksWithStamps}，`
      + `最多 ${report.maxStamps} 个，陈旧 ${report.staleBlocks}）`);
  } catch (error) {
    // 探针自身绝不影响请求
    log(`[qq-time-guard] 检查异常（已忽略）：${error?.message ?? error}`);
  }
  return report;
}

/**
 * 是否启用改写（阶段 2）。
 *
 * **开关方式：标志文件**（而不是环境变量）。
 *
 * 为什么不用环境变量：实测确认 —— Cordis 插件的 `config.env` 只设给 **MCP 子进程**，
 * 同进程插件读不到 `process.env`。所以「在 cordis.patch.yml 里配 env」是无效的。
 *
 * 标志文件的好处（实测驱动）：
 *   · 无需重启即可开关（改的是运行时读的**文件**，不是模块代码）
 *   · 与「改代码必须重启」互补：实验时切换成本极低
 *
 * 开启：创建 ${REWRITE_FLAG} 文件（内容随意，如 'on'）
 * 关闭：删除该文件
 *
 * 每轮装配都读一次文件 → 切换最迟下一轮生效（无需重启）。
 * 读文件失败一律视为「关闭」（fail-closed，保守）。
 */
const REWRITE_FLAG = path.join(TIME_GUARD_WS, 'logs', 'qq-time-guard-rewrite.enabled');

/** 读标志文件：存在即开启。绝不抛错。 */
export function isRewriteEnabled() {
  // 环境变量仍保留：便于测试与手动调试（DSH 正常运行时读不到）
  if (process.env.QQ_TIME_GUARD_REWRITE === '1') return true;
  try { return fs.existsSync(REWRITE_FLAG); } catch { return false; }
}


/**
 * 对所有「受关注」的注入块做改写。
 * 返回 { blocks: 改写的块数, stamps: 标注的时间戳数 }。
 */
export function rewriteAssembly(assembly, log) {
  const stat = { blocks: 0, stamps: 0, skipped: 0 };
  try {
    const contexts = assembly?.contexts;
    if (!Array.isArray(contexts)) return stat;
    const nowSec = Math.floor(Date.now() / 1000);

    // ── 关键：先算出「全域最新时间戳」，作为跨块基准 ──
    //
    // 为什么必须跨块：真实污染里，主污染源（21 小时前那条）是**单戳块**。
    // 若按「本块最新」判断，它永远逃过标注（实测确认：日志里一次「已标注」都没有）。
    // 整轮装配里最新的那个才是真正的"现在"，比它旧的都该标注。
    let newestSecAnywhere = null;
    for (const c of contexts) {
      if (!isWatched(c?.name)) continue;
      if (typeof c.text !== 'string') continue;
      for (const s of extractStamps(c.text)) {
        if (newestSecAnywhere === null || s.sec > newestSecAnywhere) newestSecAnywhere = s.sec;
      }
    }

    for (const c of contexts) {
      if (!isWatched(c?.name)) continue;
      if (typeof c.text !== 'string' || c.text.length === 0) continue;

      // ① 先降级历史里回放的旧「实时时钟」块（去掉它们"此刻"的强断言）
      //    必须先做这一步：降级会改变文本结构，但也可能顺带去掉时间戳，
      //    所以放在②之前，让②处理剩下的【当前时间】。
      const dg = degradeStaleClocks(c.text, nowSec);
      if (dg.changed > 0) {
        c.text = dg.text;
        stat.blocks++;
        stat.clocks = (stat.clocks ?? 0) + dg.changed;
      }

      // ② 再把剩余的历史时间戳标注为「历史快照」
      const r = markStaleTimestamps(c.text, nowSec, newestSecAnywhere);
      if (r.skipped) { stat.skipped++; continue; }
      if (r.changed > 0) {
        c.text = r.text;   // 只改注入副本；库内正文不动
        stat.blocks++;
        stat.stamps += r.changed;
      }
    }
    if (stat.stamps > 0 || (stat.clocks ?? 0) > 0) {
      const newestLabel = newestSecAnywhere === null
        ? 'n/a'
        : new Date(newestSecAnywhere * 1000).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
      log(`[qq-time-guard] ✏️ 已标注 ${stat.stamps} 个历史时间戳`
        + `、降级 ${stat.clocks ?? 0} 个历史时钟块`
        + `（${stat.blocks} 个块）；全域最新=${newestLabel}`);
    }
  } catch (error) {
    log(`[qq-time-guard] 改写异常（已忽略，原样放行）：${error?.message ?? error}`);
  }
  return stat;
}

/** Cordis 插件入口 */
export function apply(ctx) {
  const log = (m) => {
    // 双通道：DSH 控制台（若可见）+ 文件（重启后仍可核对）
    try { ctx?.logger?.info?.(m); } catch { /* ignore */ }
    fileLog(m);
  };

  // 「已装载」每进程只打一次（Cordis 按 scope 多次实例化，否则日志被刷屏）
  if (!loadLoggedOnce) {
    loadLoggedOnce = true;
    log('[qq-time-guard] 探针已装载（只观察，不修改）');
    log(`[qq-time-guard] 日志文件：${LOG_FILE}`);
    log(`[qq-time-guard] 改写功能：${isRewriteEnabled() ? '已开启' : '未开启（默认，只观察）'}`);
    log(`[qq-time-guard] 改写开关文件：${REWRITE_FLAG}`);
    log('[qq-time-guard] 开关是「每轮读文件」，所以创建/删除该文件即时生效，无需重启');
  }

  // 防御：注册钩子也包 try/catch。
  // 万一这个 DSH 版本没有 system-prompt/assemble，ctx.on 可能抛错；
  // 绝不能让本插件把 DSH 启动搞挂（宁可插件失效，也不能拖垮宿主）。
  try {
    ctx.on('system-prompt/assemble', async (assembly, _context, next) => {
      // 先让下游（灵枢等）完成注入，再处理 —— 这样与注册顺序无关。
      const result = await next();
      try {
        if (result && Array.isArray(result.contexts)) {
          // ── 1) 注入/刷新「实时时钟」块（核心修复）──
          //     每次装配都刷新，所以哪怕一轮对话跨了半小时，
          //     模型看到的"现在"仍然是最新的。
          //     位置放在**最前面**：时间是最基础的信息，模型通常会先读它。
          try {
            const now = new Date();
            const nowMs = now.getTime();
            const sid = _context?.agent?.session?.id ?? _context?.session?.id ?? _context?.sessionId ?? 'default';
            const clockState = getClockState(sid);
            // 新一轮判定：距上次装配超过 IDLE_GAP_MS 视为新对话，重置起点
            if (clockState.lastInjectedAt === 0
              || nowMs - clockState.lastInjectedAt > IDLE_GAP_MS) {
              clockState.wakeAt = nowMs;
            }
            const text = buildClockText(now, clockState.wakeAt);
            clockState.lastInjectedAt = nowMs;
            clockState.injections++;

            // 先移除本插件上一轮放的时钟块（避免重复堆积）
            const kept = result.contexts.filter((c) => c?.name !== CLOCK_BLOCK);
            if (kept.length !== result.contexts.length) {
              result.contexts.length = 0;
              result.contexts.push(...kept);
            }
            result.contexts.unshift({ name: CLOCK_BLOCK, text });
          } catch { /* 时钟注入失败绝不影响请求 */ }

          // ── 2) （可选）把历史时间戳标注为「历史快照」──
          if (isRewriteEnabled()) rewriteAssembly(result, log);

          // ── 3) 观察（写样本）──
          inspectAssembly(result, log, { sample: true });
        }
      } catch { /* 绝不抛出 */ }
      return result;
    });
  } catch (error) {
    log(`[qq-time-guard] ⚠️ 注册钩子失败（插件将不生效，但宿主不受影响）：${error?.message ?? error}`);
  }
}

export default { name, apply };
