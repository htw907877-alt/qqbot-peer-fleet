// 长期记忆检索（BM25）—— 从 Basic Memory 的笔记里按当前话题挑相关条目。
//
// ## 为什么需要它
// 改造前 memosync 的召回只有一种：`readRecentInbox()` 读**最近 N 条流水**。
// 那是"最近聊了什么"，不是"跟这件事有关的旧事"。
//
// Bot-Alpha的长期记忆在 `qq-bond/` 那 66 篇笔记里，但它只能靠主动调
// `mcp__basic-memory__search_notes` 才看得到 —— 而模型往往想不起来去搜。
// 结果：写了 66 篇，平时一条都不出现在眼前。
//
// 这个模块做的就是"把相关的旧事自动推到它眼前"。
//
// ## 算法（照 Aurabot 的 features/memory.js 移植，MIT）
// · 中文按**二元字组**切词（"主人的爱好" → 主人/人的/的愛/爱好），英文数字按整词；
// · 倒排索引 + BM25 打分（k1=1.2, b=0.75）；
// · 标题命中额外加权（标题比正文更能代表这篇讲什么）。
//
// 为什么不用向量：66 条笔记，BM25 毫秒级就够；向量要模型/依赖，成本不成比例。
// 真要语义检索，模型自己还有 `search_notes` 可用，这里只负责"够不着的自动够到"。

import fs from 'node:fs';
import path from 'node:path';

// 只缓存语料快照的基础分；命中加成和时间衰减仍在每次检索时重算。
const queryScoreCaches = new WeakMap();
const MAX_CACHED_QUERIES = 64;

// 高频虚词，切词后丢掉，避免"的了是我"这类二元组污染打分
const STOP = new Set('的了是我你他她它们在有和就不也都很吗吧呢啊呀哦嗯这那个一上下来去说要会能着过把被让给对向从到'.split(''));

/**
 * 切词：英文/数字整词；中文连续段拆成二元字组；单字保留（去停用字）。
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  const out = [];
  const s = String(text || '').toLowerCase();
  for (const m of s.matchAll(/[a-z0-9_]{2,}|[一-鿿]+/g)) {
    const w = m[0];
    if (/^[a-z0-9_]+$/.test(w)) { out.push(w); continue; }
    if (w.length === 1) { if (!STOP.has(w)) out.push(w); continue; }
    for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2));
  }
  return out;
}

/** 从文件名或标题中提取日期锚点（YYYY-MM-DD 优先，否则句首 MM-DD）。 */
export function extractDateFromText(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const full = /(?:^|[^\d])(20\d{2})-(\d{1,2})-(\d{1,2})(?!\d)/.exec(s);
  if (full) {
    return `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`;
  }
  const md = /^(0?[1-9]|1[0-2])-(0?[1-9]|[12]\d|3[01])(?:[^\d]|$)/.exec(s);
  if (md) {
    return `${md[1].padStart(2, '0')}-${md[2].padStart(2, '0')}`;
  }
  return '';
}

/** 极简 frontmatter 解析：只取 title/created/tags，够用就行。 */
function parseNote(raw, fallbackTitle) {
  let title = fallbackTitle;
  let created = '';
  let body = raw;
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(raw);
  if (m) {
    body = raw.slice(m[0].length);
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^(\w+)\s*:\s*(.*)$/.exec(line.trim());
      if (!kv) continue;
      if (kv[1] === 'title') title = kv[2].trim().replace(/^["']|["']$/g, '');
      if (kv[1] === 'created') created = kv[2].trim();
    }
  }
  if (!created) {
    created = extractDateFromText(fallbackTitle) || extractDateFromText(title);
  }
  // ⚠️ 不要像最初那样 `body.replace(/^#+\s.*$/gm, '')` 把所有标题行删光。
  //    这批旧灵枢笔记的**整个正文就是 `# 键：值` 格式**：
  //        # 功能名：记住主人的爱好
  //        # 子功能：主人是 AI 技术爱好者，喜欢折腾模型、记忆系统、插件
  //    全删之后只剩一行"迁移自…"，索引里 66 篇几乎全是空的 —— 检索必然落空。
  //    实测（2026-11-03）踩过这个坑：查"你喜欢什么"检不到"记住主人的爱好"。
  //    现在只去掉**与 frontmatter title 完全重复**的那一行，其余保留。
  const titleLine = new RegExp('^#+\\s*' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'm');
  body = body.replace(titleLine, '').trim();
  return { title, created, body };
}

/**
 * 「流水型」笔记不参与长期记忆检索。
 *
 * 为什么：日记／临时档案是**按时间铺开的流水**，动辄一两千字，词元数远超结构化记忆。
 * BM25 是按命中累积打分的，长文天然占便宜 —— 实测（2026-11-03）拿"今天天气不错"
 * 这种完全无关的话去查，榜首全是日记（4.63/4.06/3.81 分），真正该被想起来的短笔记被挤掉。
 *
 * 这些内容本来就已经通过「最近 N 条流水」那条通道进上下文了（inbox 召回），
 * 在长期记忆里再掺一遍只会挤占位置。所以这里按文件名排除。
 */
/**
 * 「流水型 / 技术运维型」笔记：**降权，而不是排除**。
 *
 * 早期版本是直接 `continue` 跳过（等于从检索里删掉）。2026-11-03 改成降权，理由：
 *  · 硬排除会把"其实很相关但名字碰巧像技术笔记"的真记忆永久埋掉；
 *  · 降权保留了"真的很相关时仍能被想起来"的可能，只是不再霸榜。
 *
 * 这两类为什么需要被压：
 *  · FLOW（日记/临时档案）：按时间铺开的流水，动辄上千字，BM25 按命中累积打分，长文天然占便宜。
 *    实测用"今天天气不错"查，榜首全是日记（4.63/4.06/3.81）。
 *  · OPS（根因/修复/上线/观察器…）：我写的调试记录，本该在 knowledge/。
 *    实测（2026-11-03 23:07）查"接龙机器"时榜首是《长期记忆检索 A2 上线》——
 *    因为那篇笔记引用了"接龙机器"做例子，**文档描述的现象反过来污染了检索**。
 *
 * 权重 0.35 是拍的：乘完之后，一条流水要拿到约 3 倍的原始分才能挤进阈值。
 */
const FLOW_LIKE = /(日记|临时档案|观察器|压缩前|档案|交接|接手清单)/;
const OPS_LIKE = /(根因|修复|上线|观察器|配额|死锁|compress-watch|memosync|bridge|补丁|运维|扫描|定案)/;
const DEMOTE = 0.35;

/** 这条笔记要不要降权。 */
export function demoteFactor(file) {
  if (!file) return 1;
  return (FLOW_LIKE.test(file) || OPS_LIKE.test(file)) ? DEMOTE : 1;
}

/** 低于这个分数不返回。用于滤掉"沾一点边"的噪音命中（实测噪音在 3~5 分）。 */
export const MIN_SCORE = 6.0;

function listMarkdownFilesRecursive(rootDir, relPrefix = '') {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry || entry.name.startsWith('.')) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMarkdownFilesRecursive(full, rel));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * 读一个或多个目录下的 .md 建语料（支持子目录递归）。带 mtime 缓存：目录没变就不重建。
 * @param {string|string[]} dirs
 * @param {{ cache: { stamp: string, docs: any[], df: Map<string,number>, avgLen: number } | null }} holder
 */
export function loadCorpus(dirs, holder) {
  const dirList = (Array.isArray(dirs) ? dirs : [dirs]).filter((d) => typeof d === 'string' && d.trim());
  if (dirList.length === 0) return null;

  const entries = [];
  for (let i = 0; i < dirList.length; i += 1) {
    const dir = dirList[i];
    const dirPrefix = path.basename(dir);
    for (const rel of listMarkdownFilesRecursive(dir)) {
      const fileKey = (dirList.length === 1 || i === 0) ? rel : `${dirPrefix}/${rel}`;
      entries.push({ dir, rel, fileKey });
    }
  }
  if (entries.length === 0) return null;

  // 用"文件名+大小+mtime"做指纹，任何一篇改动都会重建
  entries.sort((a, b) => a.fileKey.localeCompare(b.fileKey));
  const stamp = entries
    .map(({ dir, rel, fileKey }) => {
      try {
        const st = fs.statSync(path.join(dir, rel));
        return `${fileKey}:${st.size}:${st.mtimeMs}`;
      } catch { return fileKey; }
    })
    .join('|');

  if (holder.cache && holder.cache.stamp === stamp) return holder.cache;

  const docs = [];
  for (const { dir, rel, fileKey } of entries) {
    try {
      const raw = fs.readFileSync(path.join(dir, rel), 'utf8');
      const baseTitle = path.basename(rel).replace(/\.md$/i, '');
      const { title, created, body } = parseNote(raw, baseTitle);
      if (!body) continue;
      docs.push({
        file: fileKey,
        title,
        created,
        body,
        // 标题重复一次提升权重（比在打分函数里特判更简单）
        tokens: tokenize(title).concat(tokenize(title), tokenize(body)),
      });
    } catch { /* 单篇读失败不影响整体 */ }
  }
  if (docs.length === 0) return null;

  const df = new Map();
  let totalLen = 0;
  for (const d of docs) {
    totalLen += d.tokens.length;
    for (const t of new Set(d.tokens)) df.set(t, (df.get(t) || 0) + 1);
  }

  holder.cache = { stamp, docs, df, avgLen: totalLen / docs.length };
  queryScoreCaches.set(holder.cache, new Map());
  return holder.cache;
}

/**
 * BM25 检索。
 * @param {ReturnType<typeof loadCorpus>} corpus
 * @param {string} query
 * @param {number} k 取几条
 * @returns {{title:string, body:string, created:string, score:number}[]}
 */
export function searchNotes(corpus, query, k = 3, hits = null, now = Date.now()) {
  if (!corpus) return [];
  const q = [...new Set(tokenize(query))];
  if (q.length === 0) return [];

  // 仅 loadCorpus 产生的快照可缓存；外部手工构造的可变语料照常计算。
  const cache = queryScoreCaches.get(corpus);
  const key = JSON.stringify(q);
  let base = cache?.get(key);
  if (base) {
    cache.delete(key);
    cache.set(key, base);
  } else {
    base = scoreNotes(corpus, q);
    if (cache) {
      cache.set(key, base);
      if (cache.size > MAX_CACHED_QUERIES) cache.delete(cache.keys().next().value);
    }
  }
  const scored = base.map((h) => ({
    ...h,
    score: h.raw * demoteFactor(h.file) * hitBoost(hits, h.file) * freshness(hits, h.file, now),
  }));
  scored.sort((x, y) => y.score - x.score);
  // 阈值用**降权/加成之后**的分：降权的笔记要拿到约 3 倍原始分才挤得进来，
  // 这正是"降权"该有的效果（不是删掉，而是"要非常相关才配出现"）。
  return scored.filter((h) => h.score >= MIN_SCORE).slice(0, k);
}

function scoreNotes(corpus, q) {
  const N = corpus.docs.length;
  const k1 = 1.2;
  const b = 0.75;
  const scored = [];

  for (const d of corpus.docs) {
    const tf = new Map();
    for (const t of d.tokens) tf.set(t, (tf.get(t) || 0) + 1);
    let score = 0;
    for (const t of q) {
      const f = tf.get(t);
      if (!f) continue;
      const n = corpus.df.get(t) || 0;
      if (n === 0) continue;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      const denom = f + k1 * (1 - b + b * (d.tokens.length / corpus.avgLen));
      score += idf * ((f * (k1 + 1)) / denom);
    }
    if (score > 0) {
      scored.push({ title: d.title, body: d.body, created: d.created, file: d.file, raw: score });
    }
  }
  return scored;
}

// ── 常用度：被检索到过越多的，越容易被再端出来 ─────────────────────────────
//
// 为什么要有：66 篇笔记里，有些是"经常用得上"的（她的自我认知、跟主人的约定），
// 有些是一次性的（某天的吵架复盘）。纯 BM25 只看字面相关性，区分不出这种差别。
//
// 为什么**不是遗忘曲线**：那套要 importance 字段和"自动整理"流程，我们都没有；
// 而且我们的笔记是手写/迁移的长期记忆，本来就不该随时间消失。这里只做**排序加权**，一个字都不删。
//
// 为什么压住幅度：命中越多 → 越容易被选中 → 更容易再命中，这是正反馈。
// 所以加成封顶 +20%，且用 log2 —— 第 1 次和第 100 次不能差出一个数量级。
// 参考 Aurabot 的 retention（把"被想起过"折算成衰减变慢），思路相同，我们退化成排序加成。

/** 单条记忆的加成系数（1.0 ~ 1.2）。 */
export function hitBoost(hits, file) {
  if (!hits || !file) return 1;
  const n = Number(hits[file]?.n) || 0;
  if (n <= 0) return 1;
  return 1 + Math.min(0.2, 0.04 * Math.log2(1 + n));
}

/** 读命中统计。文件不存在/损坏都返回空对象（绝不因为统计坏了影响检索）。 */
export function loadHits(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

/** 记一笔命中。只增不减，永不删除条目。 */
export function recordHits(file, names, now = Date.now()) {
  if (!file || !Array.isArray(names) || names.length === 0) return;
  try {
    const hits = loadHits(file);
    for (const n of names) {
      if (!n) continue;
      const cur = hits[n] || { n: 0, t: 0 };
      hits[n] = { n: (Number(cur.n) || 0) + 1, t: now };
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(hits, null, 2), 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch {}
      throw err;
    }
  } catch { /* 统计写失败不影响检索结果 */ }
}

// ── 新鲜度：久没被想起的，慢慢往后退一点 ───────────────────────────────────
//
// 这是「遗忘曲线」的**降权版**：Aurabot 用 e^(-Δt/τ) 算完就**删除**，
// 我们用同一条曲线，但只用来排序，一个字都不删。
//
// 公式：freshness = 0.75 + 0.25 × e^(-days/60)
//   · 今天想起过  → 1.00
//   · 60 天没碰   → 0.84
//   · 一年没碰    → 0.75（封底，永不更低）
//
// 为什么封底 25%：不想让时间盖过内容。一条三个月没被想起、但**真的相关**的记忆，
// 仍应能挤过一条天天被翻、只是沾边的。
//
// 为什么没命中过的不惩罚（返回 1.0）：没有数据就不该定罪。
// 新写的笔记只是"还没遇上合适的话题"，不是"过气了"。
//
// 和 hitBoost 的关系：两者是一件事的两面，合起来自带平衡 ——
// 常被想起的 hitBoost 高（1.2），能抵消时间衰减；从不被想起的两头都低，自然沉下去。
// **所以不需要 importance 字段**也能做到"越常被想起的忘得越慢"。
const FRESH_FLOOR = 0.75;
const FRESH_HALFLIFE_DAYS = 60;

/** 新鲜度系数（0.75 ~ 1.0）。从未命中过返回 1.0（不惩罚）。 */
export function freshness(hits, file, now = Date.now()) {
  if (!hits || !file) return 1;
  const t = Number(hits[file]?.t) || 0;
  if (!t) return 1;                       // 没被想起过：没有数据，不判刑
  const days = Math.max(0, (now - t) / 86_400_000);
  return FRESH_FLOOR + (1 - FRESH_FLOOR) * Math.exp(-days / FRESH_HALFLIFE_DAYS);
}

/** 渲染成给模型看的一小段（标题 + 摘要，带日期）。 */
export function renderHits(hits, maxBody = 160) {
  if (!hits || hits.length === 0) return '';
  const seen = new Set();
  return hits
    .map((h) => ({
      ...h,
      resolvedCreated: h.created || extractDateFromText(h.file ? path.basename(h.file) : '') || extractDateFromText(h.title || ''),
    }))
    // 只合并标题、日期、全文都相同的条目；摘要恰好相同的不同笔记仍保留。
    .filter((h) => {
      const key = JSON.stringify([h.title, h.resolvedCreated || '', h.body]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((h) => {
      // 正文里 "## 这一天他做了什么" 这类标记对模型没意义，压成空格
      const body = h.body.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim().slice(0, maxBody);
      const when = h.resolvedCreated ? `（${h.resolvedCreated}）` : '';
      return `- ${h.title}${when}：${body}${h.body.length > maxBody ? '…' : ''}`;
    })
    .join('\n');
}