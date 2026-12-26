// 天气与新闻的数据获取层（纯函数，供 MCP tools 调用）。
//
// 设计要点：
// · 全部走 safeFetch，自动继承 SSRF 防护（禁内网、逐跳校验重定向）。
// · 天气用 open-meteo（免费、无需 key、实测可用）；城市名先查本地表消歧。
// · 新闻用 RSS（条目级，有标题/链接/时间），而不是搜索引擎的导航站结果。
// · 所有网络失败都返回结构化错误，不抛到模型面前变成一句"失败了"。
import { safeFetch } from './safe-fetch.js';
import { lookupCity, normalizeCityName, splitProvince, describeWmo } from './weather-cities.js';

const JSON_LIMIT = 512000;

async function fetchJson(url) {
  const r = await safeFetch(url, JSON_LIMIT);
  if (r.statusCode < 200 || r.statusCode >= 300) {
    throw new Error(`HTTP ${r.statusCode}`);
  }
  return JSON.parse(r.body);
}

async function fetchText(url, opts = {}) {
  const r = await safeFetch(url, JSON_LIMIT, opts);
  if (r.statusCode < 200 || r.statusCode >= 300) {
    throw new Error(`HTTP ${r.statusCode}`);
  }
  return r.body;
}

// ═══════════════════════════════════════════════════════════
// 天气
// ═══════════════════════════════════════════════════════════

/**
 * 地理编码：本地表优先，未命中再查 open-meteo。
 * @param {string} raw
 * @returns {Promise<{ok:true, lat:number, lon:number, name:string, admin:string, country:string, source:string,
 *                    alternatives?:Array<{name:string,admin:string,country:string,lat:number,lon:number}>}
 *                  | {ok:false, error:string, alternatives?:Array}>}
 */
export async function geocode(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: false, error: '城市名不能为空' };

  // ① 本地表（已人工校准，重点解决同名城市误判）
  const hit = lookupCity(trimmed);
  if (hit) {
    return {
      ok: true,
      lat: hit.lat,
      lon: hit.lon,
      name: hit.matched,
      admin: hit.admin,
      country: hit.country,
      source: 'local-table',
    };
  }

  // ② 退回 open-meteo（去掉"市/县"后缀再查，能显著提高命中率）
  const { city } = splitProvince(trimmed);
  const probe = normalizeCityName(city) || trimmed;
  try {
    const j = await fetchJson(
      `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(probe)}`
      + `&count=8&language=zh&format=json`
    );
    const list = j.results ?? [];
    if (list.length === 0) {
      return {
        ok: false,
        error: `找不到「${trimmed}」。可以试试只写城市名（如「新余」），或补上省份（如「江西新余」）。`,
      };
    }
    const top = list[0];
    return {
      ok: true,
      lat: top.latitude,
      lon: top.longitude,
      name: top.name,
      admin: top.admin1 ?? '',
      country: top.country ?? '',
      source: 'open-meteo',
      // 有多个候选时一并返回，让模型能提示用户"是哪一个"
      alternatives: list.length > 1
        ? list.slice(1, 4).map((x) => ({
            name: x.name, admin: x.admin1 ?? '', country: x.country ?? '', lat: x.latitude, lon: x.longitude,
          }))
        : undefined,
    };
  } catch (e) {
    return { ok: false, error: `地理编码失败：${e?.message ?? e}` };
  }
}

/**
 * 查天气。
 * @param {string} city
 * @param {{days?: number}} opts days: 预报天数 1~7，默认 3
 */
export async function getWeather(city, opts = {}) {
  const days = Math.min(Math.max(Number(opts.days) || 3, 1), 7);

  const geo = await geocode(city);
  if (!geo.ok) return { ok: false, error: geo.error, city };

  const url = 'https://api.open-meteo.com/v1/forecast'
    + `?latitude=${geo.lat}&longitude=${geo.lon}`
    + '&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation'
    + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,sunrise,sunset'
    + `&timezone=Asia%2FShanghai&forecast_days=${days}`;

  try {
    const j = await fetchJson(url);
    const c = j.current ?? {};
    const d = j.daily ?? {};

    const daily = (d.time ?? []).map((t, i) => ({
      date: t,
      min: d.temperature_2m_min?.[i] ?? null,
      max: d.temperature_2m_max?.[i] ?? null,
      weather: describeWmo(d.weather_code?.[i]),
      weatherCode: d.weather_code?.[i] ?? null,
      rainChance: d.precipitation_probability_max?.[i] ?? null,
      sunrise: d.sunrise?.[i] ?? null,
      sunset: d.sunset?.[i] ?? null,
    }));

    return {
      ok: true,
      city: geo.name,
      admin: geo.admin,
      country: geo.country,
      coord: { lat: geo.lat, lon: geo.lon },
      source: `open-meteo (${geo.source})`,
      updatedAt: c.time ?? null,
      current: {
        temp: c.temperature_2m ?? null,
        feelsLike: c.apparent_temperature ?? null,
        humidity: c.relative_humidity_2m ?? null,
        weather: describeWmo(c.weather_code),
        weatherCode: c.weather_code ?? null,
        windSpeed: c.wind_speed_10m ?? null,
        precipitation: c.precipitation ?? null,
      },
      daily,
      note: '数据来自 open-meteo，每 15 分钟更新一次。温度单位 ℃，风速 km/h。',
    };
  } catch (e) {
    return { ok: false, error: `获取天气失败：${e?.message ?? e}`, city: geo.name };
  }
}

// ═══════════════════════════════════════════════════════════
// 新闻（RSS）
// ═══════════════════════════════════════════════════════════

/**
 * 预置新闻源。
 *
 * ⚠️ 选源原则（2026-10-18 实测教训）：
 * 只收**真的在更新**的源。人民网 / 新华网 的 RSS 看着是官方、有 400 条，
 * 但最新一条是 **501 天前**（2025-06-05）—— 这种"化石源"比没有更糟：
 * 会占满结果位、把「今天有什么新闻」答成一年前的事。
 * 已剔除；保留的都是实测 24 小时内有更新的。
 */
export const NEWS_FEEDS = {
  '科技': [
    { name: 'Solidot', url: 'https://www.solidot.org/index.rss' },
    { name: '少数派', url: 'https://sspai.com/feed' },
    { name: '36氪', url: 'https://36kr.com/feed' },
  ],
  '国际': [
    { name: 'HackerNews', url: 'https://hnrss.org/frontpage' },
    { name: 'BBC中文', url: 'https://feeds.bbci.co.uk/zhongwen/simp/rss.xml' },
  ],
  '综合': [
    { name: 'Solidot', url: 'https://www.solidot.org/index.rss' },
    { name: '少数派', url: 'https://sspai.com/feed' },
    { name: 'HackerNews', url: 'https://hnrss.org/frontpage' },
  ],
};

/** 单源超时（毫秒）—— 慢源不能拖垮整体 */
const FEED_TIMEOUT_MS = 8000;

function stripTags(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 极简 RSS/Atom 解析：不引入 xml 库，够用即可 */
export function parseFeed(xml) {
  const items = [];
  // RSS 2.0 <item>  /  Atom <entry>
  const blocks = [
    ...(xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? []),
    ...(xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? []),
  ];

  for (const b of blocks) {
    const title = stripTags(
      b.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? ''
    );
    if (!title) continue;

    // link: RSS 是 <link>URL</link>，Atom 是 <link href="URL"/>
    let link = b.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1]?.trim()
      ?? b.match(/<link[^>]+href="([^"]+)"/i)?.[1]?.trim()
      ?? '';
    link = stripTags(link);

    const desc = stripTags(
      b.match(/<description[^>]*>([\s\S]*?)<\/description>/i)?.[1]
      ?? b.match(/<summary[^>]*>([\s\S]*?)<\/summary>/i)?.[1]
      ?? b.match(/<content[^>]*>([\s\S]*?)<\/content>/i)?.[1]
      ?? ''
    ).slice(0, 200);

    const pubRaw = b.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i)?.[1]?.trim()
      ?? b.match(/<published[^>]*>([\s\S]*?)<\/published>/i)?.[1]?.trim()
      ?? b.match(/<updated[^>]*>([\s\S]*?)<\/updated>/i)?.[1]?.trim()
      ?? '';
    let pubDate = null;
    let ageHours = null;
    if (pubRaw) {
      const t = Date.parse(pubRaw);
      if (Number.isFinite(t)) {
        pubDate = new Date(t).toISOString();
        ageHours = Math.round((Date.now() - t) / 3600000);
      }
    }

    items.push({ title, link, summary: desc, pubDate, ageHours });
  }
  return items;
}

/**
 * 拉取新闻。
 * @param {{category?: string, limit?: number, maxAgeHours?: number}} opts
 */
export async function getNews(opts = {}) {
  const category = opts.category ?? '综合';
  const limit = Math.min(Math.max(Number(opts.limit) || 10, 1), 30);
  const maxAgeHours = Number(opts.maxAgeHours) || null;

  // 选源：指定分类；「全部/综合」合并所有分类并**按 URL 去重**（否则同一源会被拉两次）
  let feeds = NEWS_FEEDS[category];
  if (!feeds) {
    if (category === '全部' || category === 'all' || category === '综合') {
      const seenUrl = new Set();
      feeds = [];
      for (const arr of Object.values(NEWS_FEEDS)) {
        for (const f of arr) {
          if (seenUrl.has(f.url)) continue;
          seenUrl.add(f.url);
          feeds.push(f);
        }
      }
    } else {
      return {
        ok: false,
        error: `没有「${category}」这个分类。可用：${Object.keys(NEWS_FEEDS).join('、')}、全部`,
      };
    }
  }

  const all = [];
  const sources = [];

  // 并发拉 + 每源超时（透传 AbortSignal 直接毁掉慢源底层 Socket）。
  // （实测：顺序拉 7 个源要 20 秒；并发 + 8 秒超时后 ~1 秒内返回）
  await Promise.all(feeds.map(async (f) => {
    const t0 = Date.now();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error(`超时 ${FEED_TIMEOUT_MS}ms：${f.name}`)), FEED_TIMEOUT_MS);
    try {
      const xml = await fetchText(f.url, { signal: ac.signal });
      const items = parseFeed(xml);
      const ms = Date.now() - t0;
      sources.push({ name: f.name, ok: true, count: items.length, ms });
      for (const it of items) all.push({ ...it, source: f.name });
    } catch (e) {
      sources.push({ name: f.name, ok: false, error: String(e?.message ?? e).slice(0, 80) });
    } finally {
      clearTimeout(timer);
    }
  }));

  // ⚠️ 结构性保护：若所有源的最新条目都超过 30 天，整批视为「源已停更」，
  // 不返回一堆陈年旧闻去冒充「今天的新闻」。实测人民网/新华网就是这个毛病
  // （最新一条 501 天前），这类源必须能被识别出来并告警，而不是静默混进结果。
  const dated = all.filter((x) => x.ageHours !== null);
  const newestAgeHours = dated.length ? Math.min(...dated.map((x) => x.ageHours)) : null;
  const allStale = newestAgeHours !== null && newestAgeHours > 24 * 30;

  // 过滤过期
  let list = all;
  if (maxAgeHours !== null) {
    list = all.filter((x) => x.ageHours === null || x.ageHours <= maxAgeHours);
  }

  // 按时间倒序（无时间的排最后）
  list.sort((a, b) => {
    if (a.ageHours === null && b.ageHours === null) return 0;
    if (a.ageHours === null) return 1;
    if (b.ageHours === null) return -1;
    return a.ageHours - b.ageHours;
  });

  // 去重（同标题）
  const seen = new Set();
  const dedup = [];
  for (const it of list) {
    const k = it.title.slice(0, 30);
    if (seen.has(k)) continue;
    seen.add(k);
    dedup.push(it);
    if (dedup.length >= limit) break;
  }

  const okCount = sources.filter((s) => s.ok).length;
  if (okCount === 0) {
    return {
      ok: false,
      error: '所有新闻源都拉取失败',
      sources,
    };
  }

  // 全批都陈旧 → 明确告警，别让模型拿旧闻当新闻
  if (allStale) {
    return {
      ok: false,
      error: `所有源的最新条目都在 ${Math.round((newestAgeHours ?? 0) / 24)} 天前，疑似这些 RSS 已停更`,
      newestAgeHours,
      sources,
      hint: '换一个分类试试（科技/国际/综合），或改用 web_search 查具体事件。',
    };
  }

  return {
    ok: true,
    category,
    count: dedup.length,
    totalFetched: all.length,
    newestAgeHours,
    sources,
    items: dedup,
    note: maxAgeHours
      ? `已过滤为 ${maxAgeHours} 小时内的条目${maxAgeHours < 24 ? '' : ''}`
      : '按发布时间倒序；pubDate 为 null 表示该源未提供时间',
  };
}
