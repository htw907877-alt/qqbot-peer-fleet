#!/usr/bin/env node
// 只读 Token 基线画像分析脚本（Step 0：先量再改）。
//
// 用法：
//   node scripts/analyze-token-baseline.mjs --file state/token-usage.jsonl [--days 7] [--json]
//   node scripts/analyze-token-baseline.mjs --file state/token-usage.jsonl --file bots/gemini/state/token-usage.jsonl
//
// 口径与 src/token-ledger.js 保持一致：
// - 按 (sid, turn, step, retry) 折叠，只保留 seq 最大的一条最终采样（幂等去重）；
// - 支持历史旧日志（无 trigger/bot/injected 字段自动归为 untagged）与 Step 0 新埋点无缝混算。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PRICE_TABLE,
  beijingParts,
  normalizeUsage,
  priceUsage,
  totalTokensOf
} from '../src/model-prices.js';

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

function beijingDateKey(ms) {
  return beijingParts(ms).date;
}

function fmtNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtPct(ratio) {
  return `${((Number(ratio) || 0) * 100).toFixed(1)}%`;
}

export function analyzeLedgerText(rawText, {
  label = 'ledger',
  days = 0,
  nowMs = Date.now(),
  priceTable = DEFAULT_PRICE_TABLE
} = {}) {
  const lines = String(rawText ?? '').split('\n');
  const samples = new Map();
  let totalLines = 0;
  let droppedLines = 0;
  let baseLines = 0;
  let evictLines = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    totalLines += 1;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      droppedLines += 1;
      continue;
    }
    if (!rec || typeof rec !== 'object') continue;
    if (rec.k === 'base') { baseLines += 1; continue; }
    if (rec.k === 'evict') { evictLines += 1; continue; }
    if (rec.k !== 'turn') continue;
    const sid = String(rec.sid ?? '');
    const turn = Number(rec.turn);
    const step = Number(rec.step);
    const retry = Number.isFinite(Number(rec.retry)) ? Number(rec.retry) : 0;
    const seq = Number.isFinite(Number(rec.seq)) ? Number(rec.seq) : -1;
    const t = Number.isFinite(Number(rec.t)) ? Number(rec.t) : 0;
    if (!sid || !Number.isFinite(turn) || !Number.isFinite(step)) continue;
    const sk = `${sid}|${turn}|${step}|${retry}`;
    const prev = samples.get(sk);
    if (prev && seq >= 0 && prev.seq >= seq) continue;
    samples.set(sk, {
      sid,
      key: rec.key ?? prev?.key ?? 'unknown',
      seq,
      t,
      turn,
      step,
      retry,
      model: rec.model ?? prev?.model ?? 'unknown',
      provider: rec.provider ?? prev?.provider ?? 'unknown',
      bot: rec.bot ?? prev?.bot ?? null,
      trigger: rec.trigger ?? prev?.trigger ?? 'untagged',
      injected: rec.injected ?? prev?.injected ?? null,
      buckets: normalizeUsage(rec.b)
    });
  }

  let list = [...samples.values()];
  const maxSampleTs = list.reduce((m, s) => (s.t > m ? s.t : m), 0);
  const cutoff = days > 0 ? ((maxSampleTs || nowMs) - days * 24 * 3600 * 1000) : 0;
  if (cutoff > 0) {
    list = list.filter((s) => s.t >= cutoff);
  }
  list.sort((a, b) => a.t - b.t);

  const turnsMap = new Map();
  const byTrigger = new Map();
  const byModel = new Map();
  const byKey = new Map();
  const byDay = new Map();
  const inputList = [];
  const injectedVals = {
    promptChars: [],
    personaChars: [],
    memoryRawChars: [],
    cardChars: [],
    ephemeralChars: [],
    factsChars: []
  };

  let totalTokens = 0;
  let totalInput = 0;
  let totalCacheHit = 0;
  let totalCacheMiss = 0;
  let totalCacheWrite = 0;
  let totalOutput = 0;
  let totalCost = 0;
  let step1Tokens = 0;
  let toolLoopTokens = 0;
  let toolLoopSteps = 0;
  let stepsGe40k = 0;
  let stepsGe100k = 0;

  function ensureAgg(map, k) {
    let a = map.get(k);
    if (!a) {
      a = {
        steps: 0,
        turnsSet: new Set(),
        tokens: 0,
        inputTokens: 0,
        cacheHit: 0,
        output: 0,
        cost: 0,
        inputs: []
      };
      map.set(k, a);
    }
    return a;
  }

  for (const s of list) {
    const tok = totalTokensOf(s.buckets);
    const inputTok = s.buckets.cacheMiss + s.buckets.cacheHit + s.buckets.cacheWrite;
    const p = priceUsage(s.buckets, { model: s.model, at: s.t || nowMs, table: priceTable });
    const cost = p.cost.total;
    const turnId = `${s.sid}|${s.turn}`;

    totalTokens += tok;
    totalInput += inputTok;
    totalCacheHit += s.buckets.cacheHit;
    totalCacheMiss += s.buckets.cacheMiss;
    totalCacheWrite += s.buckets.cacheWrite;
    totalOutput += s.buckets.output;
    totalCost += cost;
    inputList.push(inputTok);

    if (s.step > 1) {
      toolLoopTokens += tok;
      toolLoopSteps += 1;
    } else {
      step1Tokens += tok;
    }
    if (inputTok >= 40_000) stepsGe40k += 1;
    if (inputTok >= 100_000) stepsGe100k += 1;

    let tRow = turnsMap.get(turnId);
    if (!tRow) {
      tRow = { steps: 0, tokens: 0, trigger: s.trigger };
      turnsMap.set(turnId, tRow);
    }
    tRow.steps += 1;
    tRow.tokens += tok;

    for (const [map, k] of [
      [byTrigger, s.trigger || 'untagged'],
      [byModel, s.model || 'unknown'],
      [byKey, s.key || 'unknown'],
      [byDay, s.t > 0 ? beijingDateKey(s.t) : 'unknown']
    ]) {
      const agg = ensureAgg(map, k);
      agg.steps += 1;
      agg.turnsSet.add(turnId);
      agg.tokens += tok;
      agg.inputTokens += inputTok;
      agg.cacheHit += s.buckets.cacheHit;
      agg.output += s.buckets.output;
      agg.cost += cost;
      agg.inputs.push(inputTok);
    }

    if (s.injected && typeof s.injected === 'object') {
      for (const field of Object.keys(injectedVals)) {
        const v = Number(s.injected[field]);
        if (Number.isFinite(v) && v >= 0) injectedVals[field].push(v);
      }
    }
  }

  inputList.sort((a, b) => a - b);

  const stepBuckets = { '1': 0, '2': 0, '3': 0, '4-5': 0, '6+': 0 };
  let maxStepsInTurn = 0;
  for (const row of turnsMap.values()) {
    if (row.steps > maxStepsInTurn) maxStepsInTurn = row.steps;
    if (row.steps === 1) stepBuckets['1'] += 1;
    else if (row.steps === 2) stepBuckets['2'] += 1;
    else if (row.steps === 3) stepBuckets['3'] += 1;
    else if (row.steps <= 5) stepBuckets['4-5'] += 1;
    else stepBuckets['6+'] += 1;
  }

  const totalTurns = turnsMap.size;
  const totalSteps = list.length;
  const activeDays = [...byDay.keys()].filter((d) => d !== 'unknown').sort();
  const dayCount = Math.max(1, activeDays.length);

  function finalizeMap(map, sortBy = 'tokens') {
    const rows = [...map.entries()].map(([name, a]) => {
      a.inputs.sort((x, y) => x - y);
      return {
        name,
        turns: a.turnsSet.size,
        steps: a.steps,
        avgStepsPerTurn: a.turnsSet.size > 0 ? Number((a.steps / a.turnsSet.size).toFixed(2)) : 0,
        tokens: a.tokens,
        tokenShare: totalTokens > 0 ? a.tokens / totalTokens : 0,
        inputTokens: a.inputTokens,
        cacheHitRate: a.inputTokens > 0 ? a.cacheHit / a.inputTokens : 0,
        avgInputPerStep: a.steps > 0 ? Math.round(a.inputTokens / a.steps) : 0,
        p95Input: percentile(a.inputs, 95),
        output: a.output,
        cost: Number(a.cost.toFixed(4))
      };
    });
    if (sortBy === 'name') rows.sort((a, b) => a.name.localeCompare(b.name));
    else rows.sort((a, b) => b.tokens - a.tokens);
    return rows;
  }

  const injectedSummary = {};
  for (const [field, arr] of Object.entries(injectedVals)) {
    if (!arr.length) continue;
    arr.sort((a, b) => a - b);
    injectedSummary[field] = {
      count: arr.length,
      p50: percentile(arr, 50),
      p95: percentile(arr, 95),
      max: arr[arr.length - 1]
    };
  }

  return {
    label,
    windowDays: days > 0 ? days : null,
    journal: { totalLines, droppedLines, baseLines, evictLines, dedupSamples: samples.size },
    dateRange: activeDays.length ? { from: activeDays[0], to: activeDays[activeDays.length - 1], activeDays: activeDays.length } : null,
    totals: {
      turns: totalTurns,
      steps: totalSteps,
      avgStepsPerTurn: totalTurns > 0 ? Number((totalSteps / totalTurns).toFixed(2)) : 0,
      maxStepsInTurn,
      tokens: totalTokens,
      inputTokens: totalInput,
      cacheHit: totalCacheHit,
      cacheMiss: totalCacheMiss,
      cacheWrite: totalCacheWrite,
      output: totalOutput,
      cacheHitRate: totalInput > 0 ? totalCacheHit / totalInput : 0,
      cost: Number(totalCost.toFixed(4)),
      dailyAvgTokens: Math.round(totalTokens / dayCount),
      dailyAvgTurns: Number((totalTurns / dayCount).toFixed(1)),
      dailyAvgCost: Number((totalCost / dayCount).toFixed(4)),
      step1TokenShare: totalTokens > 0 ? step1Tokens / totalTokens : 0,
      toolLoopStepShare: totalSteps > 0 ? toolLoopSteps / totalSteps : 0,
      toolLoopTokenShare: totalTokens > 0 ? toolLoopTokens / totalTokens : 0,
      stepsGe40k,
      stepsGe40kShare: totalSteps > 0 ? stepsGe40k / totalSteps : 0,
      stepsGe100k,
      stepsGe100kShare: totalSteps > 0 ? stepsGe100k / totalSteps : 0
    },
    inputPercentiles: {
      p50: percentile(inputList, 50),
      p75: percentile(inputList, 75),
      p90: percentile(inputList, 90),
      p95: percentile(inputList, 95),
      p99: percentile(inputList, 99),
      max: inputList.length ? inputList[inputList.length - 1] : 0
    },
    stepsPerTurnDist: stepBuckets,
    byTrigger: finalizeMap(byTrigger, 'tokens'),
    byModel: finalizeMap(byModel, 'tokens'),
    byConversation: finalizeMap(byKey, 'tokens'),
    byDay: finalizeMap(byDay, 'name'),
    injectedSummary
  };
}

export function analyzeLedgerFile(filePath, opts = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  return analyzeLedgerText(raw, { label: opts.label ?? path.basename(filePath), ...opts });
}

export function formatBaselineReport(r) {
  const lines = [];
  const range = r.dateRange ? `${r.dateRange.from} ~ ${r.dateRange.to} (${r.dateRange.activeDays} 天)` : '无有效采样';
  lines.push(`=== Token 基线画像: ${r.label} ===`);
  lines.push(`时间跨度: ${range}${r.windowDays ? ` [近 ${r.windowDays} 天窗口]` : ''} | 去重采样: ${r.totals.steps} 步 / ${r.totals.turns} 轮 (损坏行 ${r.journal.droppedLines})`);
  lines.push(`总量统计: 总计 ${fmtNum(r.totals.tokens)} tok (输入 ${fmtNum(r.totals.inputTokens)}, 输出 ${fmtNum(r.totals.output)}) | 缓存命中率 ${fmtPct(r.totals.cacheHitRate)} | 估算花费 ¥${r.totals.cost.toFixed(2)}`);
  lines.push(`日均负荷: ${fmtNum(r.totals.dailyAvgTokens)} tok/天 | ${r.totals.dailyAvgTurns} 轮/天 | ¥${r.totals.dailyAvgCost.toFixed(2)}/天 | 轮均步数 ${r.totals.avgStepsPerTurn} (单轮最高 ${r.totals.maxStepsInTurn} 步)`);
  lines.push(`多步工具循环 (step>=2): 占总步数 ${fmtPct(r.totals.toolLoopStepShare)}, 占总 Token ${fmtPct(r.totals.toolLoopTokenShare)}`);
  lines.push(`单步输入分布: p50=${fmtNum(r.inputPercentiles.p50)} | p75=${fmtNum(r.inputPercentiles.p75)} | p90=${fmtNum(r.inputPercentiles.p90)} | p95=${fmtNum(r.inputPercentiles.p95)} | p99=${fmtNum(r.inputPercentiles.p99)} | max=${fmtNum(r.inputPercentiles.max)}`);
  lines.push(`长会话压力: >=40K 输入占 ${fmtPct(r.totals.stepsGe40kShare)} (${r.totals.stepsGe40k} 步) | >=100K 输入占 ${fmtPct(r.totals.stepsGe100kShare)} (${r.totals.stepsGe100k} 步)`);
  const d = r.stepsPerTurnDist;
  lines.push(`单轮步数分布: 1步=${d['1']} | 2步=${d['2']} | 3步=${d['3']} | 4-5步=${d['4-5']} | 6+步=${d['6+']}`);

  lines.push('\n[按 Trigger 分类]');
  for (const row of r.byTrigger) {
    lines.push(`  - ${row.name.padEnd(15)} turns=${String(row.turns).padStart(5)} steps=${String(row.steps).padStart(5)} (${row.avgStepsPerTurn}/轮) tok=${fmtNum(row.tokens).padStart(7)} (${fmtPct(row.tokenShare).padStart(5)}) avgIn=${fmtNum(row.avgInputPerStep).padStart(6)} p95In=${fmtNum(row.p95Input).padStart(6)} ¥${row.cost.toFixed(2)}`);
  }

  lines.push('\n[按 Model 分类 (Top 6)]');
  for (const row of r.byModel.slice(0, 6)) {
    lines.push(`  - ${row.name.padEnd(28)} steps=${String(row.steps).padStart(5)} tok=${fmtNum(row.tokens).padStart(7)} (${fmtPct(row.tokenShare).padStart(5)}) hit=${fmtPct(row.cacheHitRate).padStart(5)} ¥${row.cost.toFixed(2)}`);
  }

  lines.push('\n[按会话 Key 分类 (Top 6)]');
  for (const row of r.byConversation.slice(0, 6)) {
    lines.push(`  - ${row.name.padEnd(22)} turns=${String(row.turns).padStart(5)} steps=${String(row.steps).padStart(5)} tok=${fmtNum(row.tokens).padStart(7)} (${fmtPct(row.tokenShare).padStart(5)}) p95In=${fmtNum(row.p95Input).padStart(6)}`);
  }

  if (Object.keys(r.injectedSummary).length > 0) {
    lines.push('\n[注入块体积 (Chars)]');
    for (const [k, s] of Object.entries(r.injectedSummary)) {
      lines.push(`  - ${k.padEnd(16)} n=${s.count} p50=${s.p50} p95=${s.p95} max=${s.max}`);
    }
  }

  if (r.byDay.length > 0) {
    lines.push('\n[按日趋势 (最近 10 天)]');
    for (const row of r.byDay.slice(-10)) {
      lines.push(`  - ${row.name} turns=${String(row.turns).padStart(4)} steps=${String(row.steps).padStart(4)} (${String(row.avgStepsPerTurn).padStart(4)}/轮) tok=${fmtNum(row.tokens).padStart(7)} hit=${fmtPct(row.cacheHitRate).padStart(5)} p95In=${fmtNum(row.p95Input).padStart(6)} ¥${row.cost.toFixed(2)}`);
    }
  }

  return lines.join('\n');
}

function main() {
  const args = process.argv.slice(2);
  const files = [];
  let days = 0;
  let asJson = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--file' && args[i + 1]) {
      files.push(args[i + 1]);
      i += 1;
    } else if (a === '--days' && args[i + 1]) {
      days = Number(args[i + 1]) || 0;
      i += 1;
    } else if (a === '--json') {
      asJson = true;
    }
  }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const targets = files.length ? files : [
    path.join(root, 'state', 'token-usage.jsonl'),
    path.join(root, 'bots', 'gemini', 'state', 'token-usage.jsonl')
  ].filter((p) => fs.existsSync(p));

  if (!targets.length) {
    console.error('未找到 token-usage.jsonl，请用 --file <path> 指定。');
    process.exit(1);
  }

  const reports = targets.map((f) => {
    const abs = path.isAbsolute(f) ? f : path.resolve(process.cwd(), f);
    const label = /bots[/\\]gemini/i.test(abs) ? 'Bot2-gemini' : (/[\\/]state[\\/]token-usage\.jsonl$/i.test(abs) ? 'Bot1-whale' : abs);
    return analyzeLedgerFile(abs, { label, days });
  });

  if (asJson) {
    console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
  } else {
    console.log(reports.map(formatBaselineReport).join('\n\n'));
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = path.resolve(fileURLToPath(import.meta.url));
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
})();

if (isDirectRun) {
  main();
}
