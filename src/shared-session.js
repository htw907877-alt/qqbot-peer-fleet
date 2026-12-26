/**
 * 共享 DSH 会话（单脑双入口）辅助模块。
 *
 * 将多个被允许的 QQ 会话键（例如 owner 私聊与指定群聊）绑定到同一个 DSH sessionId 时，
 * 负责队列分槽、跨键路由、同会话成员发现，以及繁忙唤醒的跨键仲裁。
 */

/**
 * 计算某个会话键用于建会话与串行投递队列的槽位标识。
 * 仅在显式开启 sharedSession、且不在 closed-agent 模式下生效，否则保持逐键隔离。
 */
export function sharedSlotFor(key, { cfg, currentMode, isAllowed }) {
  if (cfg?.sharedSession === true && currentMode !== 'closed-agent' && isAllowed(key)) {
    return '__shared__';
  }
  return key;
}

/**
 * 列出当前映射到指定 DSH sessionId 的所有会话键。
 */
export function keysSharingSession(sessionsMap, sessionId) {
  if (!sessionId || !sessionsMap || typeof sessionsMap !== 'object') return [];
  return Object.entries(sessionsMap)
    .filter(([, sid]) => sid === sessionId)
    .map(([k]) => k);
}

/**
 * 维护每个 DSH sessionId 上「待启动 turn」的 FIFO 归属队列与「当前运行 turn」的归属键。
 *
 * 为什么不能仅靠 reverse.set(sessionId, key)：多个 QQ 会话共用同一 sessionId 时，
 * 后到达的 prompt 若在 turn/end 前覆盖 reverse，会把前一轮正在收尾的事件或提问误归因给新 key。
 * 借助「提交前预占 + turn/start 认领 + turn/end 释放」，每个 turn 都严格绑定到触发它的 key。
 */
export function createSessionTurnRouter() {
  const pendingBySession = new Map(); // sessionId -> Array<{ key: string, meta?: object|null }>
  const activeBySession = new Map();  // sessionId -> string
  const activeMetaBySession = new Map(); // sessionId -> object|null
  const lastMetaBySession = new Map();   // sessionId -> object|null

  function reserve(sessionId, key, reverse, meta = null) {
    const token = { key, meta: meta && typeof meta === 'object' ? meta : null };
    const list = pendingBySession.get(sessionId) ?? [];
    list.push(token);
    pendingBySession.set(sessionId, list);
    reverse?.set(sessionId, key);
    return token;
  }

  function cancelReservation(sessionId, token) {
    const list = pendingBySession.get(sessionId);
    if (!list) return false;
    const idx = list.indexOf(token);
    if (idx < 0) return false;
    list.splice(idx, 1);
    if (list.length === 0) pendingBySession.delete(sessionId);
    return true;
  }

  function onTurnStart(sessionId, reverse) {
    const list = pendingBySession.get(sessionId);
    const claimed = list?.shift();
    if (list && list.length === 0) pendingBySession.delete(sessionId);
    const turnKey = claimed?.key ?? reverse?.get(sessionId);
    if (turnKey) {
      activeBySession.set(sessionId, turnKey);
      reverse?.set(sessionId, turnKey);
    }
    if (claimed?.meta) {
      activeMetaBySession.set(sessionId, claimed.meta);
      lastMetaBySession.set(sessionId, claimed.meta);
    } else {
      activeMetaBySession.delete(sessionId);
    }
    return turnKey;
  }

  function onTurnEnd(sessionId) {
    activeBySession.delete(sessionId);
    activeMetaBySession.delete(sessionId);
  }

  function resolveKey(sessionId, reverse) {
    if (!sessionId) return undefined;
    const active = activeBySession.get(sessionId);
    if (active) return active;
    const list = pendingBySession.get(sessionId);
    if (list && list.length > 0) return list[0].key;
    return reverse?.get(sessionId);
  }

  function resolveMeta(sessionId) {
    if (!sessionId) return null;
    const active = activeMetaBySession.get(sessionId);
    if (active) return active;
    const list = pendingBySession.get(sessionId);
    if (list && list.length > 0 && list[0]?.meta) return list[0].meta;
    return lastMetaBySession.get(sessionId) ?? null;
  }

  function removeKey(sessionId, key) {
    if (!sessionId || !key) return;
    const list = pendingBySession.get(sessionId);
    if (list) {
      const next = list.filter((item) => item && item.key !== key);
      if (next.length > 0) pendingBySession.set(sessionId, next);
      else pendingBySession.delete(sessionId);
    }
    if (activeBySession.get(sessionId) === key) {
      activeBySession.delete(sessionId);
      activeMetaBySession.delete(sessionId);
    }
  }

  function clearSession(sessionId) {
    if (!sessionId) return;
    pendingBySession.delete(sessionId);
    activeBySession.delete(sessionId);
    activeMetaBySession.delete(sessionId);
    lastMetaBySession.delete(sessionId);
  }

  function clearAll() {
    pendingBySession.clear();
    activeBySession.clear();
    activeMetaBySession.clear();
    lastMetaBySession.clear();
  }

  return {
    reserve,
    cancelReservation,
    onTurnStart,
    onTurnEnd,
    resolveKey,
    resolveMeta,
    removeKey,
    clearSession,
    clearAll,
    pendingBySession,
    activeBySession
  };
}

/**
 * 从同一 sessionId 下的候选会话键里，筛选仍未被消化的待补发唤醒并按优先级选出最高者。
 * 仅移除已过期条目与最终胜出条目的队头；其余会话键的有效积压留在各自队列等待下一轮。
 */
export function pickNextPendingWakeCandidate({ targetKeys, getSocialV2State, wakePriority }) {
  let best = null;
  for (const key of targetKeys) {
    const st = getSocialV2State?.(key);
    const list = st?.pendingWakeReasons;
    if (!Array.isArray(list) || list.length === 0) continue;
    let head = null;
    while (list.length > 0) {
      const candidate = list[0];
      if (!candidate || typeof candidate !== 'object') {
        list.shift();
        continue;
      }
      const reasonStr = String(candidate.reason || '');
      const eventlessWake = reasonStr === 'timeout'
        || reasonStr === 'proactiveCheck'
        || reasonStr === 'fallbackRetry'
        || reasonStr === 'phoneResume'
        || reasonStr.startsWith('cron:');
      const stillRelevant = eventlessWake
        || (Array.isArray(st.unread) && st.unread.some((m) => m && Number(m.seq) >= Number(candidate.seq)));
      if (!stillRelevant) {
        list.shift();
        continue;
      }
      head = candidate;
      break;
    }
    if (!head) continue;
    const priority = Number(wakePriority?.(key, head.reason)) || 0;
    if (!best || priority > best.priority) {
      best = { key, item: head, priority, list };
    }
  }
  if (!best) return null;
  best.list.shift();
  return { key: best.key, item: best.item, priority: best.priority };
}
