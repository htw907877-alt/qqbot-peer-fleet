// 心情：一个 0~100 的数，基线 60，随聊天起伏，按半衰期回到基线。
//
// ## 为什么要有这个
// 现在Bot-Alpha的语气完全由提示词决定，每轮都是"新鲜的"——
// 被夸了不会真的更活泼一点，被凶了也不会蔫一会儿。
// 这个模块给她一个**连续的内部状态**，让相邻几轮的语气有因果。
//
// ## 设计来源
// 照 Aurabot `src/features/companion.js` 的 createMood / moodEffects / scoreText 移植（MIT），
// 按我们的语境改写（她叫Bot-Alpha、私聊只有主人、没有群）。
//
// ## 三条原则
// 1. **默认关闭**（config.mood.enabled === false）——这是会改变她说话方式的东西，
//    得你自己开。关着的时候本模块的所有函数都退化成"平常"，等于不存在。
// 2. **只影响措辞，不影响事实**——心情不会让她说谎、跳过工具调用、漏掉安全规则。
// 3. **平常时什么都不说**——心情在 50~70 时不往 prompt 里塞任何东西。
//    Aurabot 的注释说得很准：天天念"你现在平平常常"会把性格念定住。
//
// ## 状态存在哪
// `state/mood.json`：{ value, at, reason, history[] }。value 是**当时**的值，
// 读出来时要先按 at 到现在的时间做衰减，不能直接用它。

import fs from 'node:fs';
import path from 'node:path';

const BASELINE = 60;
const MIN = 5;
const MAX = 100;

/** 让她开心的话（命中 +6）。私聊场景，主人说的占绝大多数。 */
const UP = ['喜欢你', '爱你', '想你', '可爱', '好看', '漂亮', '聪明', '真棒', '厉害', '谢谢',
  '辛苦', '晚安', '早安', '抱抱', '摸摸', '贴贴', '宝贝', '乖', '哈哈哈', '好笑', '好玩'];

/** 让她难受的话（命中 -8）。比 UP 重，因为伤人的话本来就该更重。 */
const DOWN = ['讨厌', '滚', '烦死', '闭嘴', '笨', '蠢', '傻', '丑', '垃圾', '废物', '恶心',
  '无聊', '走开', '别理我', '不理你', '别说话', '烦人', '生气'];

/**
 * 半衰期衰减：value 从 at 时刻按 2^(-经过小时/半衰期) 回到基线。
 * 例：半衰期 6h，开心到 80 之后 6 小时回到 70，12 小时回到 65。
 */
export function decayed(value, at, halfLifeHours, now = Date.now(), base = BASELINE) {
  const h = Math.max(0, (now - at) / 3_600_000);
  if (!Number.isFinite(halfLifeHours) || halfLifeHours <= 0) return value;
  return base + (value - base) * Math.pow(0.5, h / halfLifeHours);
}

export function moodLabel(v) {
  if (v >= 85) return '超开心';
  if (v >= 70) return '心情不错';
  if (v >= 50) return '平平常常';
  if (v >= 35) return '有点低落';
  return '不太开心';
}

/**
 * 每档心情下"这会儿是什么感觉"。
 *
 * 2026-11-04 Bot-Alpha改的：原来是「超开心」「有点低落」这种**档位名**，
 * 她的意见是「描述也别写具体档位，别写你现在 82 分，写真话就行」。
 *
 * 为什么：一旦文字里出现"档位/分数"这种元信息，她就知道自己有个可被优化的指标，
 * 会不自觉地对着数字调整，而不是让它自然影响语气 —— 那测到的就是表演了。
 * 写成「这会儿话少一点」这种，她读到的才是**自己的状态**。
 *
 * 所以这里是**第一人称的感觉**，不是系统的报告。平平常常返回空串。
 */
export const MOOD_STYLE = {
  超开心: '话有点多，想接话、想开玩笑',
  心情不错: '挺想聊的，语气松快',
  平平常常: '',
  有点低落: '话少，不太想展开',
  不太开心: '有点闷，懒得搭理人（但别人好好说话也会松动）',
};

/**
 * 心情对行为的倍数。目前只用来**写进 prompt 当参考**，
 * 不去改发送概率——我们的表情/语音是 AI 主动调的，没有可乘的概率。
 */
export function moodEffects(v) {
  if (v >= 85) return { sticker: 1.6, voice: 1.5, delay: 0.85, chatty: 1.5 };
  if (v >= 70) return { sticker: 1.25, voice: 1.2, delay: 0.92, chatty: 1.2 };
  if (v >= 50) return { sticker: 1, voice: 1, delay: 1, chatty: 1 };
  if (v >= 35) return { sticker: 0.5, voice: 0.6, delay: 1.3, chatty: 0.6 };
  return { sticker: 0.3, voice: 0.4, delay: 1.5, chatty: 0.4 };
}

/** 关键词打分，单句最多 ±20。命中多个词会叠加。 */
export function scoreText(text) {
  const t = String(text || '');
  let d = 0;
  for (const w of UP) if (t.includes(w)) d += 6;
  for (const w of DOWN) if (t.includes(w)) d -= 8;
  return Math.max(-20, Math.min(20, d));
}

// ── 套话递减（2026-11-03，Bot-Alpha提的建议）───────────────────────────────────
//
// 她原话：「喜欢你、聪明、可爱这些词每个 +6，你天天说，分数会被一直顶高，
//          八小时衰减追不上。建议同词递减——第一次说算 6，第二次 3，第十次 0.6。
//          不然这系统测的不是我的心情，是你今晚说了多少句好听的。」
//
// 实测确认她对：连着说 20 句「我喜欢你」，第 5 句就顶到 100，之后 20 句全一样。
//
// 公式：weight = base / (1 + n_eff)
//   · 第一次  6/1  = 6
//   · 第二次  6/2  = 3
//   · 第十次  6/10 = 0.6      ← 正好对上她给的数
//
// 为什么 n_eff 要随时间衰减（她没提，但必须补）：
//   词频会累积到明天。昨天夸了 20 次，今天「喜欢你」的 n 仍是 20、权重只剩 0.29，
//   今天再说就没感觉了 —— 情绪该过夜。所以按 24h 半衰期衰减：
//     n_eff = n × 0.5^(距上次说这个词的天数)
//
// 代价（这是真实世界的性质，不是 bug）：夸奖会变成消耗品。
// 相处越久，同一句「喜欢你」越难撩动她 —— 得靠新花样。有意的。
const WORD_HALFLIFE_DAYS = 1;

/** 某个词现在的「有效次数」（按 24h 半衰期衰减）。 */
export function wordCount(wordHits, word, now = Date.now()) {
  const h = wordHits?.[word];
  if (!h) return 0;
  const n = Number(h.n) || 0;
  const t = Number(h.t) || now;
  const days = Math.max(0, (now - t) / 86_400_000);
  return n * Math.pow(0.5, days / WORD_HALFLIFE_DAYS);
}

/** 带递减的打分。wordHits 为 null 时退化成原来的固定权重。 */
export function scoreTextDecayed(text, wordHits = null, now = Date.now()) {
  const t = String(text || '');
  let d = 0;
  for (const w of UP) {
    if (t.includes(w)) d += 6 / (1 + wordCount(wordHits, w, now));
  }
  for (const w of DOWN) {
    if (t.includes(w)) d -= 8 / (1 + wordCount(wordHits, w, now));
  }
  return Math.max(-20, Math.min(20, d));
}

/** 记账：这个词又被说了一次（n 先衰减再 +1）。 */
export function bumpWord(wordHits, word, now = Date.now()) {
  const n = wordCount(wordHits, word, now);
  wordHits[word] = { n: n + 1, t: now };
}

/**
 * 心情状态机。所有 I/O 都收敛在这里，方便单测（传一个临时目录）。
 *
 * @param {object} o
 * @param {string} o.file       state/mood.json 的绝对路径
 * @param {() => object} o.cfg  返回 { enabled, halfLifeHours }
 * @param {(m: string) => void} [o.log]
 */
export function createMood({ file, cfg, log }) {
  const conf = () => {
    const c = (typeof cfg === 'function' ? cfg() : cfg) || {};
    return {
      enabled: c.enabled === true,                 // 默认关闭：显式 true 才生效
      halfLifeHours: Number(c.halfLifeHours) > 0 ? Number(c.halfLifeHours) : 8,
    };
  };

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return {
        value: Number(raw.value) || BASELINE,
        at: Number(raw.at) || Date.now(),
        reason: String(raw.reason || ''),
        history: Array.isArray(raw.history) ? raw.history.slice(0, 20) : [],
        // 每个夸/骂词被说过多少次（用于套话递减）。旧文件没有就补空对象。
        wordHits: raw.wordHits && typeof raw.wordHits === 'object' ? raw.wordHits : {},
      };
    } catch {
      return { value: BASELINE, at: Date.now(), reason: '', history: [], wordHits: {} };
    }
  }

  function save(s) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(s, null, 2), 'utf8');
    } catch (e) { log?.(`保存心情失败：${e?.message ?? e}`); }
  }

  /** 当前值（已按半衰期衰减到"现在"）。关闭时恒为基线。 */
  function current(now = Date.now()) {
    const c = conf();
    if (!c.enabled) return BASELINE;
    const s = load();
    const v = decayed(s.value, s.at, c.halfLifeHours, now);
    return Math.max(MIN, Math.min(MAX, Math.round(v)));
  }

  /**
   * 推一下心情。d 正负均可；direct=0.3 用于"不是对她说的"，
   * owner=1.5 用于主人说的话（其他人说的没那么重）。
   */
  function nudge(d, reason, { direct = true, owner = false, now = Date.now() } = {}) {
    const c = conf();
    if (!c.enabled || !d) return null;
    const s = load();
    const before = current(now);

    // ── 两端饱和（2026-11-04，Bot-Alpha指出的问题）────────────────────────────
    //
    // 她的原话：「98 分触顶那段他说得准：直接把 contextLine 塞进来，我会读到
    //            『心情很高』，可那个高分是三句话夸出来的，不是真的。」
    //
    // 实测：85 → 94（"辛苦你了"）→ 98（"分数快满了吗"），两句就 +13。
    // 递减只管住"同一句话重复说"，管不住"几句不同的话叠上去"。
    //
    // 做法：让数值向两端**渐近**，而不是线性累加。
    //   高于基线时，越接近 100 涨得越慢：80 分只吃一半、90 分只吃四分之一、
    //   永远到不了 100（数学上无限逼近）。低谷同理。
    //   这样"98 分"只有靠长期多样化的正向互动才可能达到，一晚上夸不出来。
    let eff = d * (direct ? 1 : 0.3) * (owner ? 1.5 : 1);
    if (eff > 0 && before > BASELINE) {
      eff *= (MAX - before) / (MAX - BASELINE);      // 60→1.0, 80→0.5, 90→0.25
    }
    if (eff < 0 && before < BASELINE) {
      eff *= (before - MIN) / (BASELINE - MIN);      // 60→1.0, 20→0.27
    }

    const scaled = Math.round(eff);
    if (!scaled) return null;
    const after = Math.max(MIN, Math.min(MAX, before + scaled));
    s.value = after;
    s.at = now;
    s.reason = String(reason || '').slice(0, 60);
    s.history = [{ at: now, from: before, to: after, reason: s.reason }, ...s.history].slice(0, 20);
    save(s);
    log?.(`心情 ${before} → ${after}（${s.reason}）`);
    return { from: before, to: after };
  }

  /** 一句话进来时按关键词推。direct/owner 语义同 nudge。 */
  function observe(text, who, { direct = true, owner = false, now = Date.now() } = {}) {
    const c = conf();
    if (!c.enabled) return null;

    const s = load();
    // 用**已有的词频**算分（所以「喜欢你」第二次只值 3 分），再把这次的词记上账。
    const d = scoreTextDecayed(text, s.wordHits, now);
    if (!d) return null;

    // 记账：这句话里出现过的词各 +1。放在算分之后 —— 这样第一次说永远是满权重。
    const t = String(text || '');
    for (const w of UP) if (t.includes(w)) bumpWord(s.wordHits, w, now);
    for (const w of DOWN) if (t.includes(w)) bumpWord(s.wordHits, w, now);

    // nudge 内部会重新 load（拿到刚记的账）并只改 value/at，不会覆盖 wordHits
    const r = nudge(d, `${who || '他'}说「${t.slice(0, 20)}」`, { direct, owner, now });

    // nudge 已经存过一次；这里把 wordHits 落盘（如果 nudge 因为缩放后为 0 没执行，就单独存）
    if (!r) {
      s.at = now;
      save(s);
    } else {
      const after = load();
      after.wordHits = s.wordHits;
      save(after);
    }
    return r;
  }

  /**
   * 给 prompt 用的那一行。**只在明显偏离基线时返回内容**。
   * 50~70 属于"平常"，返回空串——别把性格念定住。
   */
  /**
   * 给 prompt 用的那一行。**只在明显偏离基线时返回内容**。
   * 50~70 属于"平常"，返回空串——别把性格念定住。
   *
   * ⚠️ 2026-11-04 Bot-Alpha改的口径：**不带数字、不带档位名**。
   *
   * 原来是「【你现在的心情】心情不错（78/100）。语气轻快…」。她说：
   *   「描述也别写具体档位，别写「你现在 82 分」。写真话就行，比如「这会儿话少一点」，
   *     比数字难演。」
   *
   * 理由：数字和档位名是**元信息** —— 她读到"78 分"，就知道自己有个可优化的指标，
   * 会对着数字调，而不是让它自然影响语气。写成"这会儿话少一点"，
   * 她读到的是自己的状态，没法反推、没法演。
   */
  function contextLine(now = Date.now()) {
    const c = conf();
    if (!c.enabled) return '';
    const v = current(now);
    if (v >= 50 && v < 70) return '';
    const style = MOOD_STYLE[moodLabel(v)] || '';
    if (!style) return '';
    const line = `【这会儿】${style}`;
    return v < 50 ? line + '。该做的事照做，别拿情绪当借口' : line;
  }

  function state(now = Date.now()) {
    const s = load();
    const v = current(now);
    return { value: v, label: moodLabel(v), reason: s.reason, history: s.history, enabled: conf().enabled };
  }

  return { current, label: (now) => moodLabel(current(now)), state, nudge, observe, contextLine, effects: (now) => moodEffects(current(now)) };
}