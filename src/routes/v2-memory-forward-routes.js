/**
 * 二代社交引擎的合并转发查询、活跃成员统计与短期记忆管理路由。
 */
import { formatForwardResponse } from '../forward.js';
import { ensureAgentV2Access } from '../core/http-guard.js';
import { normalizePendingThoughtExpiresAtV2 } from '../social-v2.js';

const MEMORY_CATEGORIES = ['activeTopic', 'pendingThought', 'memberImpression', 'pendingTask', 'activeThread'];
const MEMORY_CATEGORY_HINT = 'category 必须是 activeTopic / pendingThought / memberImpression / pendingTask / activeThread';
const UNSAFE_IMPRESSION_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const PAST_DUE_GRACE_MS = 5 * 60 * 1000;

function formatLocalYearMinute(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseAndValidateDueAt(raw, { nowMs = Date.now(), allowPast = false } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, hasValue: false, dueAt: undefined };
  }
  const asNum = Number(raw);
  const dueAt = Number.isFinite(asNum) && asNum > 1e11 ? asNum : Date.parse(String(raw));
  const nowDate = new Date(nowMs);
  if (!Number.isFinite(dueAt)) {
    return {
      ok: false,
      hasValue: true,
      error: `dueAt 无法解析为有效时间（收到：${String(raw).slice(0, 64)}），请使用带完整年份和时区的 ISO 8601 时间（如 ${nowDate.getFullYear() + 1}-01-05T20:00:00+08:00）`,
    };
  }
  if (!allowPast && dueAt < nowMs - PAST_DUE_GRACE_MS) {
    return {
      ok: false,
      hasValue: true,
      dueAt,
      error: `dueAt（${formatLocalYearMinute(dueAt)}）早于当前时间（${formatLocalYearMinute(nowMs)}）超过 5 分钟，已拒绝写入；请核对年份（当前为 ${nowDate.getFullYear()} 年，跨年事项请写 ${nowDate.getFullYear() + 1} 年）`,
    };
  }
  return { ok: true, hasValue: true, dueAt };
}

/**
 * 创建二代转发、活跃成员与记忆管理路由处理器。
 * @param {object} ctx - 控制台请求上下文与桥接依赖
 * @returns {(reqCtx: { req: any, url: URL, sendJson: Function, readBody: Function }) => Promise<boolean>}
 */
export function createV2MemoryForwardRouter(ctx) {
  const {
    agentTokenOk,
    appendMemoryV2,
    bot,
    cfg,
    fetchMediaData,
    formatMemoryV2,
    getCurrentMode,
    getSocialV2State,
    log,
    modeAllowed,
    prunePendingTaskHistory,
    redactKnownTokensOnly,
    saveSocialV2State,
    seenForwardIds,
    v2SessionAllowed,
    v2ToolEnabled,
  } = ctx;

  const seenForwardMedia = new Map();
  const mediaSig = (m) => {
    if (!m || typeof m !== 'object') return '';
    return JSON.stringify([
      String(m.kind ?? ''),
      String(m.url ?? ''),
      String(m.file ?? ''),
      String(m.fileId ?? ''),
      String(m.fileHash ?? ''),
      String(m.faceId ?? ''),
    ]);
  };
  const rememberMediaList = (key, messages) => {
    if (!Array.isArray(messages) || !messages.length) return;
    let set = seenForwardMedia.get(key);
    if (!set) {
      set = new Set();
      seenForwardMedia.set(key, set);
    }
    for (const msg of messages) {
      for (const item of msg?.media || []) {
        const sig = mediaSig(item);
        if (!sig) continue;
        set.add(sig);
        if (set.size > 500) {
          for (const old of set) {
            set.delete(old);
            if (set.size <= 500) break;
          }
        }
      }
    }
  };

  return async function handleV2MemoryForwardRoutes({ req, url, sendJson, readBody }) {
    // ── 合并转发消息查询端点（MCP qq_get_forward_msg 走这里） ────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/forward-message') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const id = String(url.searchParams.get('id') ?? '').trim();
      const agentToken = String(req.headers['x-agent-token'] ?? '').trim();
      const keyMatch = /^(group|private):(\d+)$/.exec(key);
      if (!keyMatch) { sendJson({ ok: false, error: 'key 格式应为 group:群号 或 private:QQ号' }, 400); return true; }
      if (!id) { sendJson({ ok: false, error: 'id 不能为空' }, 400); return true; }
      if (getCurrentMode() !== 'reserved2') {
        sendJson({ ok: false, error: '合并转发查看仅 reserved2 模式可用' }, 403);
        return true;
      }
      if (!agentToken) {
        sendJson({ ok: false, error: 'reserved2 模式读取合并转发必须携带 agent token' }, 403);
        return true;
      }
      if (!agentTokenOk(key, agentToken)) {
        sendJson({ ok: false, error: 'agent token 无效' }, 403);
        return true;
      }
      const kind = keyMatch[1];
      const num = Number(keyMatch[2]);
      if (!Number.isFinite(num) || num <= 0 || !modeAllowed(key, kind, num, cfg, getCurrentMode())) {
        sendJson({ ok: false, error: '当前模式不允许读取该会话' }, 403);
        return true;
      }
      if (!v2ToolEnabled('getForwardMsg')) {
        sendJson({ ok: false, error: '工具未启用：qq_get_forward_msg' }, 403);
        return true;
      }
      const st = getSocialV2State(key);
      const seenInRecent = (st?.recentMessages || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
      const seenInUnread = (st?.unread || []).some((m) => Array.isArray(m?.forwardIds) && m.forwardIds.includes(id));
      const seenInMemory = seenForwardIds.get(key)?.has(id) === true;
      if (!seenInRecent && !seenInUnread && !seenInMemory) {
        sendJson({ ok: false, error: '该转发消息 id 不在当前会话可见范围内，拒绝读取' }, 404);
        return true;
      }
      try {
        const data = await bot.raw('get_forward_msg', { id });
        const formatted = formatForwardResponse(data);
        const remember = (fid) => {
          if (!fid) return;
          let set = seenForwardIds.get(key);
          if (!set) {
            set = new Set();
            seenForwardIds.set(key, set);
          }
          set.add(fid);
          if (set.size > 1000) {
            for (const old of set) {
              set.delete(old);
              if (set.size <= 1000) break;
            }
          }
        };
        rememberMediaList(key, formatted.messages);
        for (const m of formatted.messages || []) {
          for (const fid of m.nestedForwardIds || []) remember(fid);
        }
        const nestedPreviews = [];
        const nestedIds = [];
        const seenNested = new Set();
        for (const m of formatted.messages || []) {
          for (const fid of m.nestedForwardIds || []) {
            if (!seenNested.has(fid) && nestedIds.length < 5) {
              seenNested.add(fid);
              nestedIds.push(fid);
            }
          }
        }
        for (const fid of nestedIds) {
          try {
            const ndata = await bot.raw('get_forward_msg', { id: fid });
            const nfmt = formatForwardResponse(ndata, { maxMessages: 3, maxCharsPerMessage: 120 });
            rememberMediaList(key, nfmt.messages);
            for (const nm of nfmt.messages || []) {
              for (const nfid of nm.nestedForwardIds || []) remember(nfid);
            }
            nestedPreviews.push({ id: fid, ...nfmt });
          } catch (error) {
            log(`嵌套转发预览失败 ${key} ${fid}:`, error?.message ?? error);
            nestedPreviews.push({ id: fid, error: error?.message ?? '嵌套转发读取失败' });
          }
        }
        sendJson({ ok: true, key, id, ...formatted, nestedPreviews });
      } catch (error) {
        log(`合并转发查询失败 ${key} ${id}: ${error?.message ?? error}`);
        sendJson({ ok: false, error: `合并转发查询失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/forward-media') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const media = Array.isArray(body.media) ? body.media : [];
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'getForwardMsg', toolLabel: 'qq_get_forward_msg', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      if (getCurrentMode() !== 'reserved2') { sendJson({ ok: false, error: '转发媒体读取仅 reserved2 模式可用' }, 403); return true; }
      if (!media.length) { sendJson({ ok: true, key, media: [], images: [] }); return true; }
      const allowedMedia = seenForwardMedia.get(key);
      const verifiedMedia = allowedMedia
        ? media.filter((m) => allowedMedia.has(mediaSig(m)))
        : [];
      if (!verifiedMedia.length) {
        sendJson({ ok: false, error: '请求读取的转发媒体不在当前会话已查询的合并转发记录范围内，已拒绝' }, 403);
        return true;
      }
      // M5: 仅允许主人私聊触发 getPrivateFileUrl，群聊/非主人会话剥离 fileId/fileHash 防止越权读主人私聊文件。
      const ownerKey = cfg.ownerQQ ? `private:${String(cfg.ownerQQ).trim()}` : '';
      const safeMedia = key === ownerKey
        ? verifiedMedia
        : verifiedMedia.map((m) => (m && typeof m === 'object' ? { ...m, fileId: undefined, fileHash: undefined } : m));
      try {
        const images = await fetchMediaData(safeMedia);
        sendJson({ ok: true, key, media: safeMedia, images });
      } catch (error) {
        log(`转发媒体读取失败 ${key}:`, error?.message ?? error);
        sendJson({ ok: false, error: `转发媒体读取失败：${error?.message ?? error}` }, 500);
      }
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/socialV2/active-members') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const limit = Math.min(20, Math.max(1, Number(url.searchParams.get('limit')) || 10));
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'getActiveMembers', toolLabel: 'qq_get_active_members', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      const st = getSocialV2State(key);
      const map = new Map();
      for (const m of st.recentMessages) {
        if (!m || m.isSelf) continue;
        const uid = m.userId ? String(m.userId) : '';
        const key2 = uid || String(m.sender || '未知');
        const cur = map.get(key2) || { sender: m.sender || key2, userId: uid || undefined, count: 0, lastTime: 0, isOwner: !!m.isOwner };
        if (!cur.userId && uid) cur.userId = uid;
        cur.count += 1;
        if (m.time > cur.lastTime) cur.lastTime = m.time;
        if (m.isOwner) cur.isOwner = true;
        map.set(key2, cur);
      }
      const members = [...map.values()].sort((a, b) => b.count - a.count || b.lastTime - a.lastTime).slice(0, limit);
      sendJson({ ok: true, key, members });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-append') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      const content = String(body.content ?? '').trim();
      const extra = body.extra && typeof body.extra === 'object' ? body.extra : {};
      if (!key || !category || !content) { sendJson({ ok: false, error: 'key/category/content 不能为空' }, 400); return true; }
      if (!MEMORY_CATEGORIES.includes(category)) { sendJson({ ok: false, error: MEMORY_CATEGORY_HINT }, 400); return true; }
      if (category === 'memberImpression' && !String(extra.target || '').trim()) { sendJson({ ok: false, error: 'memberImpression 需要 extra.target 指定群友名字' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'memory', toolLabel: 'qq_memory_append', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      if (category === 'pendingTask' || category === 'activeThread') {
        const allowPast = category === 'activeThread' && ['done', 'dropped'].includes(String(extra.status || '').trim());
        const dueCheck = parseAndValidateDueAt(extra.dueAt ?? extra.dueAtMs, { allowPast });
        if (!dueCheck.ok) {
          sendJson({ ok: false, error: dueCheck.error }, 400);
          return true;
        }
      }
      const st = getSocialV2State(key);
      appendMemoryV2(st, category, content, extra);
      sendJson({ ok: true, key, category, content, memory: formatMemoryV2(st) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-update') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      const oldContent = String(body.oldContent ?? '').trim();
      const target = redactKnownTokensOnly(String(body.target ?? '').trim());
      const newContent = body.newContent !== undefined && body.newContent !== null ? redactKnownTokensOnly(String(body.newContent).trim()) : undefined;
      const newExtra = body.newExtra && typeof body.newExtra === 'object' && !Array.isArray(body.newExtra) ? body.newExtra : {};
      const redactExtra = (v) => redactKnownTokensOnly(String(v ?? '')).trim();
      const cleanNewExtra = {
        ...newExtra,
        pendingQuestion: newExtra.pendingQuestion !== undefined ? redactExtra(newExtra.pendingQuestion) : undefined,
        participants: Array.isArray(newExtra.participants) ? newExtra.participants.map((p) => redactExtra(p)) : undefined,
        motivation: newExtra.motivation !== undefined ? redactExtra(newExtra.motivation) : undefined,
        target: newExtra.target !== undefined ? redactExtra(newExtra.target) : undefined
      };
      if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return true; }
      if (!MEMORY_CATEGORIES.includes(category)) { sendJson({ ok: false, error: MEMORY_CATEGORY_HINT }, 400); return true; }
      if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定原群友名字' }, 400); return true; }
      if (category !== 'memberImpression' && !oldContent) { sendJson({ ok: false, error: '该类别需要 oldContent 指定要编辑的记忆内容' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'memory', toolLabel: 'qq_memory_*', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      const st = getSocialV2State(key);
      if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
        const idx = st.activeTopics.findIndex((t) => String(t?.text ?? '') === oldContent);
        if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 activeTopic' }, 404); return true; }
        if (newContent !== undefined) st.activeTopics[idx].text = newContent.slice(0, 200);
        if (cleanNewExtra.pendingQuestion !== undefined) st.activeTopics[idx].pendingQuestion = String(cleanNewExtra.pendingQuestion).slice(0, 200);
        if (Array.isArray(cleanNewExtra.participants)) st.activeTopics[idx].participants = cleanNewExtra.participants.map(String).slice(0, 10);
      } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
        const idx = st.pendingThoughts.findIndex((t) => String(t?.text ?? '') === oldContent);
        if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 pendingThought' }, 404); return true; }
        if (newContent !== undefined) st.pendingThoughts[idx].text = newContent.slice(0, 200);
        if (cleanNewExtra.motivation !== undefined) st.pendingThoughts[idx].motivation = String(cleanNewExtra.motivation).slice(0, 50);
        if (cleanNewExtra.expiresAtMs !== undefined) st.pendingThoughts[idx].expiresAt = normalizePendingThoughtExpiresAtV2(cleanNewExtra.expiresAtMs);
      } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
        const oldTarget = target;
        if (UNSAFE_IMPRESSION_KEYS.has(oldTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return true; }
        const im = st.memberImpressions[oldTarget] || {};
        const newTarget = String(cleanNewExtra.target || oldTarget).trim();
        if (!newTarget || UNSAFE_IMPRESSION_KEYS.has(newTarget)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return true; }
        if (newContent !== undefined) {
          im.traits = newContent.split(/[,，、]/).map((s) => s.trim()).filter(Boolean).slice(0, 20);
        }
        if (cleanNewExtra.interactionCount !== undefined) im.interactionCount = Math.max(0, Number(cleanNewExtra.interactionCount) || 0);
        if (newTarget !== oldTarget) delete st.memberImpressions[oldTarget];
        st.memberImpressions[newTarget] = im;
      } else if (category === 'pendingTask' && Array.isArray(st.pendingTasks)) {
        const idx = st.pendingTasks.findIndex((t) => String(t?.text ?? '') === oldContent);
        if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 pendingTask' }, 404); return true; }
        let validatedStatus;
        if (cleanNewExtra.status !== undefined) {
          const s = String(cleanNewExtra.status).trim();
          if (!['pending', 'done', 'cancelled'].includes(s)) { sendJson({ ok: false, error: 'status 必须是 pending / done / cancelled' }, 400); return true; }
          validatedStatus = s;
        }
        const nextStatus = validatedStatus !== undefined ? validatedStatus : String(st.pendingTasks[idx].status || 'pending');
        let validatedDue;
        if (cleanNewExtra.dueAt !== undefined || cleanNewExtra.dueAtMs !== undefined) {
          const dueCheck = parseAndValidateDueAt(cleanNewExtra.dueAt ?? cleanNewExtra.dueAtMs, {
            allowPast: nextStatus === 'done' || nextStatus === 'cancelled',
          });
          if (!dueCheck.ok) { sendJson({ ok: false, error: dueCheck.error }, 400); return true; }
          if (dueCheck.hasValue) validatedDue = dueCheck.dueAt;
        }
        if (newContent !== undefined) st.pendingTasks[idx].text = newContent.slice(0, 200);
        if (validatedDue !== undefined) st.pendingTasks[idx].dueAt = validatedDue;
        if (validatedStatus !== undefined) {
          st.pendingTasks[idx].status = validatedStatus;
          if (validatedStatus === 'done') st.pendingTasks[idx].doneAt = Date.now();
        }
        if (cleanNewExtra.note !== undefined) st.pendingTasks[idx].note = redactExtra(cleanNewExtra.note).slice(0, 200);
        prunePendingTaskHistory(st);
      } else if (category === 'activeThread' && Array.isArray(st.activeThreads)) {
        const idx = st.activeThreads.findIndex((t) => String(t?.id ?? '') === oldContent || String(t?.text ?? '') === oldContent);
        if (idx < 0) { sendJson({ ok: false, error: '找不到要编辑的 activeThread' }, 404); return true; }
        let validatedStatus;
        if (cleanNewExtra.status !== undefined) {
          const s = String(cleanNewExtra.status).trim();
          if (!['open', 'done', 'dropped'].includes(s)) { sendJson({ ok: false, error: 'status 必须是 open / done / dropped' }, 400); return true; }
          validatedStatus = s;
        }
        const nextStatus = validatedStatus !== undefined ? validatedStatus : String(st.activeThreads[idx].status || 'open');
        let validatedDue;
        if (cleanNewExtra.dueAt !== undefined || cleanNewExtra.dueAtMs !== undefined) {
          const dueCheck = parseAndValidateDueAt(cleanNewExtra.dueAt ?? cleanNewExtra.dueAtMs, {
            allowPast: nextStatus !== 'open',
          });
          if (!dueCheck.ok) { sendJson({ ok: false, error: dueCheck.error }, 400); return true; }
          if (dueCheck.hasValue) validatedDue = dueCheck.dueAt;
        }
        if (newContent !== undefined) st.activeThreads[idx].text = newContent.slice(0, 200);
        if (validatedDue !== undefined) st.activeThreads[idx].dueAt = validatedDue;
        if (cleanNewExtra.maxFollowUps !== undefined) {
          st.activeThreads[idx].maxFollowUps = Math.max(1, Math.min(2, Math.floor(Number(cleanNewExtra.maxFollowUps) || 2)));
        }
        if (validatedStatus !== undefined) {
          st.activeThreads[idx].status = validatedStatus;
        }
      }
      saveSocialV2State();
      sendJson({ ok: true, key, category, memory: formatMemoryV2(st) });
      return true;
    }

    if (req.method === 'GET' && url.pathname === '/api/socialV2/memory') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const category = String(url.searchParams.get('category') ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'memory', toolLabel: 'qq_memory_query', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      const st = getSocialV2State(key);
      const raw = {
        activeTopics: Array.isArray(st.activeTopics) ? st.activeTopics.slice(-20) : [],
        pendingThoughts: Array.isArray(st.pendingThoughts) ? st.pendingThoughts.filter((t) => !t.expiresAt || Date.now() < t.expiresAt).slice(-20) : [],
        memberImpressions: st.memberImpressions && typeof st.memberImpressions === 'object' ? st.memberImpressions : {},
        pendingTasks: Array.isArray(st.pendingTasks) ? st.pendingTasks.filter((t) => t && t.status !== 'cancelled') : [],
        activeThreads: Array.isArray(st.activeThreads) ? st.activeThreads.slice(-8) : []
      };
      if (category === 'activeTopic') {
        raw.pendingThoughts = [];
        raw.memberImpressions = {};
        raw.pendingTasks = [];
        raw.activeThreads = [];
      } else if (category === 'pendingThought') {
        raw.activeTopics = [];
        raw.memberImpressions = {};
        raw.pendingTasks = [];
        raw.activeThreads = [];
      } else if (category === 'memberImpression') {
        raw.activeTopics = [];
        raw.pendingThoughts = [];
        raw.pendingTasks = [];
        raw.activeThreads = [];
      } else if (category === 'pendingTask') {
        raw.activeTopics = [];
        raw.pendingThoughts = [];
        raw.memberImpressions = {};
        raw.activeThreads = [];
      } else if (category === 'activeThread') {
        raw.activeTopics = [];
        raw.pendingThoughts = [];
        raw.memberImpressions = {};
        raw.pendingTasks = [];
      }
      sendJson({ ok: true, key, category, formatted: formatMemoryV2({ ...st, ...raw }), raw });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-remove') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      const content = String(body.content ?? '').trim();
      const target = String(body.target ?? '').trim();
      if (!key || !category) { sendJson({ ok: false, error: 'key/category 不能为空' }, 400); return true; }
      if (!MEMORY_CATEGORIES.includes(category)) { sendJson({ ok: false, error: MEMORY_CATEGORY_HINT }, 400); return true; }
      if (category === 'memberImpression' && !target) { sendJson({ ok: false, error: 'memberImpression 需要 target 指定群友名字' }, 400); return true; }
      if (category === 'memberImpression' && UNSAFE_IMPRESSION_KEYS.has(target)) { sendJson({ ok: false, error: '非法的群友名字' }, 400); return true; }
      if (category !== 'memberImpression' && !content) { sendJson({ ok: false, error: '该类别需要 content 指定要删除的记忆内容' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'memoryManage', toolLabel: 'qq_memory_remove', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      const st = getSocialV2State(key);
      if (category === 'activeTopic' && Array.isArray(st.activeTopics)) {
        st.activeTopics = st.activeTopics.filter((t) => String(t?.text ?? '') !== content);
      } else if (category === 'pendingThought' && Array.isArray(st.pendingThoughts)) {
        st.pendingThoughts = st.pendingThoughts.filter((t) => String(t?.text ?? '') !== content);
      } else if (category === 'pendingTask' && Array.isArray(st.pendingTasks)) {
        st.pendingTasks = st.pendingTasks.filter((t) => String(t?.text ?? '') !== content);
      } else if (category === 'activeThread' && Array.isArray(st.activeThreads)) {
        st.activeThreads = st.activeThreads.filter((t) => String(t?.id ?? '') !== content && String(t?.text ?? '') !== content);
      } else if (category === 'memberImpression' && st.memberImpressions && typeof st.memberImpressions === 'object') {
        delete st.memberImpressions[target];
      }
      saveSocialV2State();
      sendJson({ ok: true, key, category, memory: formatMemoryV2(st) });
      return true;
    }

    if (req.method === 'POST' && url.pathname === '/api/socialV2/memory-clear') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const category = String(body.category ?? '').trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (category && !MEMORY_CATEGORIES.includes(category)) { sendJson({ ok: false, error: MEMORY_CATEGORY_HINT }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'memoryManage', toolLabel: 'qq_memory_clear', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      const st = getSocialV2State(key);
      if (!category || category === 'activeTopic') st.activeTopics = [];
      if (!category || category === 'pendingThought') st.pendingThoughts = [];
      if (!category || category === 'memberImpression') st.memberImpressions = {};
      if (!category || category === 'pendingTask') st.pendingTasks = [];
      if (!category || category === 'activeThread') st.activeThreads = [];
      saveSocialV2State();
      sendJson({ ok: true, key, category: category || 'all', memory: formatMemoryV2(st) });
      return true;
    }

    return false;
  };
}
