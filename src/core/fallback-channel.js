/**
 * 模型通道自动降级链与探针失败指数退避管理。
 *
 * 从 bridge.js 拆出的自包含状态机与纯判据函数：
 * - parseChainEntryV2 / looksLikeChannelFailureV2 / buildFallbackChain / formatWaitMs
 * - createFallbackChannelController：封装退避窗口、失败计数、降级旋转与主通道回切探索。
 */

export const PROBE_BACKOFF_DEFAULT_MS = Object.freeze([
  15 * 60 * 1000,   // 1 级：15 分钟
  30 * 60 * 1000,   // 2 级：30 分钟
  60 * 60 * 1000,   // 3 级：1 小时
  120 * 60 * 1000,  // 4 级：2 小时（封顶）
]);

const CHANNEL_FAILURE_RE = /限流|限速|额度|余额|配额|账号.*(不可用|用尽|耗尽)|均在限流|quota|rate.?limit|too many requests|insufficient|exhausted|unavailable|no account|overloaded|429|402/i;
const CHANNEL_FAIL_STREAK_LIMIT = 3;

/** 把毫秒渲染成人读时长：< 60 秒显示秒，否则显示一位小数分钟。 */
export function formatWaitMs(ms) {
  const s = Math.max(0, Math.round(Number(ms) || 0) / 1000);
  return s < 60 ? `${Math.round(s)} 秒` : `${Math.round(s / 60 * 10) / 10} 分钟`;
}

/** 校验并解析退避阶梯数组，不合规则整体回退到默认阶梯。 */
export function resolveProbeBackoffLadder(rawLadder, onInvalid) {
  if (Array.isArray(rawLadder) && rawLadder.length > 0) {
    const ok = rawLadder.every((v) => Number.isFinite(Number(v)) && Number(v) > 0);
    if (ok) return rawLadder.map((v) => Math.round(Number(v)));
    if (typeof onInvalid === 'function') onInvalid();
  }
  return PROBE_BACKOFF_DEFAULT_MS;
}

/** 解析 `"provider/model"` 形态的降级链条目。 */
export function parseChainEntryV2(value) {
  const str = String(value ?? '').trim();
  if (!str) return null;
  const i = str.indexOf('/');
  if (i <= 0 || i === str.length - 1) return null;
  return { provider: str.slice(0, i), model: str.slice(i + 1), raw: str };
}

/** 根据配置组装有序降级链，并确保当前通道始终包含在链中。 */
export function buildFallbackChain(dshCfg) {
  const raw = dshCfg?.fallbackChain;
  const list = Array.isArray(raw) ? raw.map(parseChainEntryV2).filter(Boolean) : [];
  const cur = parseChainEntryV2(`${dshCfg?.provider ?? ''}/${dshCfg?.model ?? ''}`);
  if (cur && !list.some((e) => e.provider === cur.provider && e.model === cur.model)) list.unshift(cur);
  return list;
}

/** 判据：错误文本是否表明通道本身不可用（限流/配额/余额/过载）。 */
export function looksLikeChannelFailureV2(text) {
  return CHANNEL_FAILURE_RE.test(String(text ?? ''));
}

/**
 * 创建绑定配置的通道降级与回探控制器。
 * @param {object} deps
 * @param {object} deps.cfg - 运行期配置对象（读取 dsh.*）
 * @param {(provider: string, model: string) => void} deps.persistDshChannelV2 - 更新并落盘 provider/model
 * @param {() => void} deps.bumpModelSelectionEpoch - 递增模型选择代际并失效会话缓存
 * @param {(...args: any[]) => void} deps.log - 日志输出函数
 */
export function createFallbackChannelController({ cfg, persistDshChannelV2, bumpModelSelectionEpoch, log }) {
  const probeBackoff = new Map();
  let probeTarget = '';
  let probeBackoffLogAt = 0;
  let fallbackProbeAt = Date.now();
  let channelFailStreak = 0;

  function probeBackoffLadder() {
    return resolveProbeBackoffLadder(cfg.dsh?.probeBackoffMs, () => {
      log('[fallback] ⚠️ dsh.probeBackoffMs 配置无效（需为正数数组），已回退默认阶梯');
    });
  }

  function probeBackoffRemainingMs(channelRaw) {
    const e = probeBackoff.get(String(channelRaw));
    if (!e) return 0;
    const left = e.until - Date.now();
    return left > 0 ? left : 0;
  }

  function noteProbeFailureV2(channelRaw) {
    const key = String(channelRaw);
    const ladder = probeBackoffLadder();
    const prev = probeBackoff.get(key);
    const level = Math.min((prev?.level ?? 0) + 1, ladder.length);
    const wait = ladder[level - 1];
    probeBackoff.set(key, { level, until: Date.now() + wait });
    log(`[fallback] 探针失败：${key} 不可用 → 退避 ${formatWaitMs(wait)}（第 ${level} 级，最高 ${formatWaitMs(ladder[ladder.length - 1])}）`);
    return wait;
  }

  function clearProbeBackoffV2(channelRaw) {
    const key = String(channelRaw);
    const e = probeBackoff.get(key);
    if (!e) return false;
    probeBackoff.delete(key);
    log(`[fallback] ${key} 已恢复正常 → 清除探针退避（原第 ${e.level} 级）`);
    return true;
  }

  function fallbackChainV2() {
    return buildFallbackChain(cfg.dsh);
  }

  function rotateFallbackV2(context, detail) {
    const chain = fallbackChainV2();
    if (chain.length < 2) return false;
    const cur = parseChainEntryV2(`${cfg.dsh?.provider}/${cfg.dsh?.model}`);
    const leaving = cur?.raw ?? '';
    let idx = chain.findIndex((e) => cur && e.provider === cur.provider && e.model === cur.model);
    if (idx < 0) idx = 0;
    if (probeTarget && leaving === probeTarget) {
      noteProbeFailureV2(probeTarget);
      probeTarget = '';
    } else if (probeTarget && leaving && leaving !== probeTarget) {
      probeTarget = '';
    }
    if (idx >= chain.length - 1) {
      log(`[fallback] 已在链尾 ${chain[idx].raw}，无法继续降级（${context}：${String(detail).slice(0, 100)}）`);
      return false;
    }
    // 切离主通道时必须刷新探针时间戳，确保至少等待完整 probeMs（默认 15 分钟）再尝试回探，
    // 防止 0–10 秒内的 stallSweepTimer 立刻回切刚刚故障的主通道。
    fallbackProbeAt = Date.now();
    const next = chain[idx + 1];
    persistDshChannelV2(next.provider, next.model);
    bumpModelSelectionEpoch();
    log(`[fallback] ⬇️ 通道降级 ${chain[idx].raw} → ${next.raw}（${context}：${String(detail).slice(0, 120)}）`);
    return true;
  }

  function noteChannelFailureV2(context, detail, limitOverride) {
    const text = String(detail ?? '');
    const limit = Math.max(1, Number(limitOverride) || CHANNEL_FAIL_STREAK_LIMIT);
    if (looksLikeChannelFailureV2(text)) {
      channelFailStreak = 0;
      return rotateFallbackV2(`${context}（通道不可用）`, text);
    }
    channelFailStreak += 1;
    log(`[fallback] 通道失败计数 ${channelFailStreak}/${limit}（${context}：${text.slice(0, 80)}）`);
    if (channelFailStreak >= limit) {
      channelFailStreak = 0;
      return rotateFallbackV2(`${context}（连续 ${limit} 次，疑为通道问题）`, text);
    }
    return false;
  }

  function probePrimaryChannelV2() {
    const chain = fallbackChainV2();
    if (chain.length < 2) return false;
    const primary = chain[0];
    const cur = parseChainEntryV2(`${cfg.dsh?.provider}/${cfg.dsh?.model}`);
    if (cur && cur.provider === primary.provider && cur.model === primary.model) return false;
    const probeMs = Math.max(60000, Number(cfg.dsh?.fallbackProbeMs) || 15 * 60 * 1000);
    const backoffLeft = probeBackoffRemainingMs(primary.raw);
    if (backoffLeft > 0) {
      if (Date.now() - probeBackoffLogAt > 10 * 60 * 1000) {
        probeBackoffLogAt = Date.now();
        log(`[fallback] 跳过回主通道 ${primary.raw}：它在退避中（还剩 ${formatWaitMs(backoffLeft)}）`);
      }
      return false;
    }
    if (Date.now() - fallbackProbeAt < probeMs) return false;
    fallbackProbeAt = Date.now();
    probeTarget = primary.raw;
    persistDshChannelV2(primary.provider, primary.model);
    bumpModelSelectionEpoch();
    log(`[fallback] ⬆️ 尝试回到主通道 ${primary.raw}（若再失败会自动降级，消息不会丢）`);
    return true;
  }

  /** 本回合确认有有效动作/产出且无通道错误时调用：按本回合实际使用的通道重置失败计数与退避。 */
  function noteTurnHealthy(channelRaw = '') {
    const cfgRaw = parseChainEntryV2(`${cfg.dsh?.provider}/${cfg.dsh?.model}`)?.raw ?? '';
    const actualRaw = parseChainEntryV2(channelRaw)?.raw || cfgRaw;
    if (!channelRaw || actualRaw === cfgRaw) {
      if (channelFailStreak > 0) {
        log(`[fallback] 通道恢复正常（本回合有动作），失败计数 ${channelFailStreak} → 0`);
      }
      channelFailStreak = 0;
    }
    if (actualRaw) clearProbeBackoffV2(actualRaw);
    if (probeTarget && (!actualRaw || probeTarget === actualRaw)) {
      probeTarget = '';
    }
  }

  /** 控制台手动切换通道后重置失败计数并清除新通道退避。 */
  function onChannelSwitched(provider, model) {
    channelFailStreak = 0;
    const curRaw = parseChainEntryV2(`${provider}/${model}`)?.raw ?? '';
    if (curRaw) clearProbeBackoffV2(curRaw);
  }

  return {
    probeBackoffRemainingMs,
    noteProbeFailureV2,
    clearProbeBackoffV2,
    fallbackChainV2,
    rotateFallbackV2,
    noteChannelFailureV2,
    probePrimaryChannelV2,
    noteTurnHealthy,
    onChannelSwitched,
  };
}
