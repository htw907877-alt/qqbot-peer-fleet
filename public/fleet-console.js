const TOKEN_KEY = 'fleetConsoleToken';
const ALL_EFFORTS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

let overviewData = null;
let catalogData = null;
let currentLogKind = 'bridge';
let currentDiaryPath = '';
let selectedBotForFormInitialized = false;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fmtNum(n) {
  const num = Number(n) || 0;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(num);
}

function fmtTime(ms) {
  if (!ms) return '—';
  return new Date(Number(ms)).toLocaleString('zh-CN', { hour12: false });
}

async function api(path, method = 'GET', body, retried = 0) {
  const headers = body ? { 'content-type': 'application/json' } : {};
  const tok = localStorage.getItem(TOKEN_KEY);
  if (tok) headers['x-console-token'] = tok;
  const res = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401) {
    if (retried >= 2) {
      localStorage.removeItem(TOKEN_KEY);
      throw new Error('未授权：请提供正确的双 Bot 控制台令牌');
    }
    const input = prompt('请输入双 Bot 控制台访问令牌（可在终端运行 npm run token 自动复制，文件位于 peer-fleet/state/fleet-console-token）：');
    if (input && input.trim()) {
      localStorage.setItem(TOKEN_KEY, input.trim());
      return api(path, method, body, retried + 1);
    }
    throw new Error('已取消输入令牌');
  }
  const data = await res.json();
  if (!res.ok && data?.ok === false) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderInfra(infra) {
  const bar = document.getElementById('infraBar');
  if (!bar || !infra) return;
  const isDirectOnly = infra.dsh?.source === 'direct-decoupled';
  const items = isDirectOnly
    ? [{ name: '引擎', ok: true, label: 'Direct（免 DSH）', tip: '全部 Bot 运行在免 DSH 直连模式' }]
    : [{ name: 'DSH', ok: infra.dsh?.online, tip: infra.dsh?.baseUrl || '未探测到' }];
  if (infra.proxy?.configured || infra.proxy?.online) {
    items.push({ name: 'Local Proxy', ok: infra.proxy?.online, tip: infra.proxy?.baseUrl || '' });
  }
  bar.innerHTML = items.map((it) => `
    <span class="pill" title="${esc(it.tip)}">
      <span class="dot ${it.ok ? 'ok' : 'err'}"></span>
      ${esc(it.name)}：${esc(it.label || (it.ok ? '在线' : '离线'))}
    </span>
  `).join('');
}

function renderBotCards(bots) {
  const wrap = document.getElementById('botCards');
  if (!wrap || !Array.isArray(bots)) return;
  wrap.innerHTML = bots.map((b) => {
    const statusCls = b.online ? 'ok' : 'err';
    const isDirect = b.runtimeEngine === 'direct';
    const engineLabel = isDirect ? 'Direct' : 'DSH';
    const dshTxt = b.dshReady === true ? '已就绪' : (b.dshReady === false ? '未就绪' : '离线');
    const slTxt = b.snowlumaOnline === true ? '在线' : (b.snowlumaOnline === false ? '异常' : '未知');
    const tail = (b.logsMeta?.bridgeTail || []).join('\n') || '暂无日志';
    const configuredChan = `${b.dsh.provider}/${b.dsh.model}`;
    const actualChan = (b.dsh.actualProvider && b.dsh.actualModel)
      ? `${b.dsh.actualProvider}/${b.dsh.actualModel}`
      : '';
    let modelAlertHtml = '';
    if (b.dsh.configInvalid) {
      const hint = (b.dsh.suggestedProviders && b.dsh.suggestedProviders.length)
        ? `应改用 Provider：${b.dsh.suggestedProviders.join(' / ')}`
        : '该组合未在 DSH 注册';
      const actualNote = actualChan ? ` · 实际运行 ${actualChan}` : '';
      modelAlertHtml = `<div class="model-alert err" title="${esc(hint + actualNote)}">⚠ 通道无效（${esc(hint)}${esc(actualNote)}）</div>`;
    } else if (b.dsh.selectError) {
      const actualNote = actualChan ? ` · 实际仍跑 ${actualChan}` : '';
      modelAlertHtml = `<div class="model-alert err" title="${esc(b.dsh.selectError)}">⚠ 切换失败${esc(actualNote)}：${esc(b.dsh.selectError)}</div>`;
    } else if (actualChan && actualChan !== configuredChan && b.dsh.lastModelApply?.ok !== true) {
      modelAlertHtml = `<div class="model-alert warn" title="最近一轮实际运行：${esc(actualChan)}">最近一轮实际：${esc(actualChan)}（下条消息应用新通道）</div>`;
    }
    return `
      <div class="card">
        <div class="card-head">
          <div class="card-title">
            <span class="dot ${statusCls}"></span>
            <span>${esc(b.name)}</span>
            <span class="pill mono">QQ ${esc(b.selfQQ || '-')}</span>
          </div>
          <span class="pill">${b.online ? `在线 · PID ${esc(b.pid ?? '?')}` : '离线'}</span>
        </div>

        <div class="meta-grid">
          <div class="kv">
            <div class="k">当前模型通道 / 思考强度</div>
            <div class="v mono" title="${esc(configuredChan)}">${esc(configuredChan)} (${esc(b.dsh.reasoningEffort)})</div>
            ${modelAlertHtml}
          </div>
          <div class="kv">
            <div class="k">${esc(engineLabel)} / SnowLuma / 模式</div>
            <div class="v">${esc(engineLabel)} ${esc(dshTxt)} · SL ${esc(slTxt)} · ${esc(b.mode || b.agentPreset || '-')}</div>
          </div>
          <div class="kv">
            <div class="k">24h 用量 & 最近轮次</div>
            <div class="v">${esc(b.tokenUsage?.turns24h ?? 0)} 轮 · 入 ${esc(fmtNum(b.tokenUsage?.inputTokens24h))} · 出 ${esc(fmtNum(b.tokenUsage?.outputTokens24h))}</div>
          </div>
          <div class="kv">
            <div class="k">日记 & 日志告警</div>
            <div class="v">日记 ${esc(b.logsMeta?.diaryCount ?? 0)} 篇 · 近百行异常 ${esc(b.logsMeta?.bridgeRecentWarnings ?? 0)}</div>
          </div>
        </div>

        <div class="kv">
          <div class="k">降级链 (${esc(b.dsh.fallbackChain?.length || 0)}) · 黑话模型：${esc(b.slangModel || '同主模型')}</div>
          <div class="v mono" title="${esc((b.dsh.fallbackChain || []).join(' → '))}">${esc((b.dsh.fallbackChain || []).join(' → ') || '未配置')}</div>
        </div>

        <div class="mini-log">${esc(tail)}</div>

        <div class="btn-row">
          <button class="ok" data-power="start" data-bot="${esc(b.id)}" ${b.online ? 'disabled' : ''}>启动</button>
          <button class="primary" data-power="restart" data-bot="${esc(b.id)}">重启</button>
          <button class="danger" data-power="stop" data-bot="${esc(b.id)}" ${!b.online ? 'disabled' : ''}>停止</button>
          <button data-pick-model="${esc(b.id)}">带入切换表单</button>
          <button data-pick-log="${esc(b.id)}">查看日志/日记</button>
          ${b.online ? `<a class="pill" href="http://127.0.0.1:${esc(b.consolePort)}/" target="_blank" rel="noreferrer">单机控制台 :${esc(b.consolePort)}</a>` : ''}
        </div>
      </div>
    `;
  }).join('');
}

function findCatalogModel(providerId, modelId) {
  const prov = (catalogData?.providers || []).find((p) => p.id === providerId);
  return prov?.models?.find((m) => m.id === modelId) || null;
}

function updateEffortOptions(preferredEffort) {
  const selEffort = document.getElementById('selEffort');
  const hint = document.getElementById('effortHint');
  const providerId = document.getElementById('selProvider').value.trim();
  const modelId = document.getElementById('inpModel').value.trim();
  const entry = findCatalogModel(providerId, modelId);
  const currentChoice = (preferredEffort ?? selEffort.value ?? '').trim().toLowerCase();

  let options = ALL_EFFORTS;
  let hintText = '';
  if (entry?.supportsReasoning === false) {
    options = ['none', 'off'];
    hintText = '· 该模型无思考开关';
  } else if (entry?.effortsKnown && Array.isArray(entry.efforts) && entry.efforts.length > 0) {
    options = entry.efforts;
    hintText = `· 仅支持：${options.join(' / ')}`;
  } else if (modelId) {
    const otherOwners = (catalogData?.providers || [])
      .filter((p) => p.id !== providerId && (p.models || []).some((m) => m.id === modelId))
      .map((p) => p.id);
    hintText = otherOwners.length
      ? `· ⚠ 此模型归属 ${otherOwners.join(' / ')}，请先切换 Provider`
      : '· 未在当前 Provider 目录声明';
  }

  selEffort.innerHTML = options.map((e) => `<option value="${esc(e)}">${esc(e)}</option>`).join('');
  if (currentChoice && options.includes(currentChoice)) {
    selEffort.value = currentChoice;
  } else {
    const fallback = options.includes('high') ? 'high' : options[0];
    selEffort.value = fallback;
    if (currentChoice && entry && !options.includes(currentChoice)) {
      hintText = `· 原 "${currentChoice}" 不支持，已选 ${fallback}`;
    }
  }
  if (hint) hint.textContent = hintText;
}

function populateProvidersAndModels(preferredProvider, preferredModel) {
  const selProv = document.getElementById('selProvider');
  const selPreset = document.getElementById('selModelPreset');
  const inpModel = document.getElementById('inpModel');
  const providers = catalogData?.providers || [];

  selProv.innerHTML = providers.map((p) => `<option value="${esc(p.id)}">${esc(p.displayName)} (${esc(p.id)})</option>`).join('');
  if (preferredProvider && !providers.some((p) => p.id === preferredProvider)) {
    const opt = document.createElement('option');
    opt.value = preferredProvider;
    opt.textContent = preferredProvider;
    selProv.appendChild(opt);
  }
  if (preferredProvider) selProv.value = preferredProvider;

  const activeProv = providers.find((p) => p.id === selProv.value);
  const models = activeProv?.models || [];
  selPreset.innerHTML = `<option value="">-- 从目录选择模型 (${models.length}) --</option>`
    + models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} (${esc(m.id)})</option>`).join('');
  if (preferredModel) {
    if (models.some((m) => m.id === preferredModel)) selPreset.value = preferredModel;
    inpModel.value = preferredModel;
  }
  updateEffortOptions();
}

function loadBotIntoForm(botId) {
  const bot = (overviewData?.bots || []).find((b) => b.id === botId);
  if (!bot) return;
  document.getElementById('selBot').value = bot.id;
  populateProvidersAndModels(bot.dsh.provider, bot.dsh.model);
  updateEffortOptions(bot.dsh.globalReasoningEffort || bot.dsh.reasoningEffort || 'high');
  document.getElementById('txtFallback').value = (bot.dsh.fallbackChain || []).join('\n');
}

async function refreshOverview() {
  overviewData = await api('/api/fleet/overview');
  renderInfra(overviewData.infra);
  renderBotCards(overviewData.bots);
  document.getElementById('lastUpdated').textContent = `更新于 ${fmtTime(overviewData.now)}`;
  if (!selectedBotForFormInitialized && overviewData.bots?.length) {
    selectedBotForFormInitialized = true;
    loadBotIntoForm('bot2');
  }
}

async function refreshCatalog() {
  catalogData = await api('/api/fleet/catalog');
  const curProv = document.getElementById('selProvider').value;
  const curModel = document.getElementById('inpModel').value;
  populateProvidersAndModels(curProv || catalogData?.providers?.[0]?.id || 'openai', curModel);
}

async function refreshLogs() {
  const botId = document.getElementById('logBot').value;
  const lines = document.getElementById('logLines').value;
  const filter = document.getElementById('logFilter').value.trim();
  const warnOnly = document.getElementById('logWarnOnly').checked ? 'warn' : 'all';
  const logBox = document.getElementById('logContent');
  const diaryView = document.getElementById('diaryView');
  const meta = document.getElementById('logMeta');

  if (currentLogKind === 'diaries') {
    logBox.style.display = 'none';
    diaryView.style.display = 'grid';
    const data = await api(`/api/fleet/bot/logs?botId=${encodeURIComponent(botId)}&kind=diaries&filter=${encodeURIComponent(filter)}`);
    const notes = data.notes || [];
    meta.textContent = `记忆目录共找到 ${notes.length} 篇 Markdown 日记/笔记`;
    const listEl = document.getElementById('diaryList');
    listEl.innerHTML = notes.map((n) => `
      <button class="diary-item ${n.path === currentDiaryPath ? 'active' : ''}" data-diary-path="${esc(n.path)}">
        <div class="name">${esc(n.path)}</div>
        <div class="sub">${esc(fmtTime(n.mtimeMs))} · ${esc(n.bytes)} B</div>
        <div class="sub">${esc(n.excerpt)}</div>
      </button>
    `).join('') || '<div class="pill">暂无记忆日记文件</div>';
    return;
  }

  diaryView.style.display = 'none';
  logBox.style.display = 'block';
  const data = await api(`/api/fleet/bot/logs?botId=${encodeURIComponent(botId)}&kind=${encodeURIComponent(currentLogKind)}&lines=${encodeURIComponent(lines)}&level=${warnOnly}&filter=${encodeURIComponent(filter)}`);
  meta.textContent = data.exists
    ? `总行数 ${data.totalLines} · 匹配 ${data.matchedLines} · 展示 ${data.lines.length} 行 · 最新时间戳 ${data.lastTimestamp || '未知'}`
    : '日志文件尚不存在';
  logBox.innerHTML = (data.lines || []).map((line) => {
    const cls = /429|error|失败|quota|降级|中止/i.test(line) ? 'err' : (/⚠️|warn|退避/i.test(line) ? 'warn' : '');
    return `<div class="log-line ${cls}">${esc(line)}</div>`;
  }).join('') || '<span style="color:var(--muted)">没有匹配内容</span>';
  logBox.scrollTop = logBox.scrollHeight;
}

async function openDiary(relPath) {
  currentDiaryPath = relPath;
  const botId = document.getElementById('logBot').value;
  const res = await api(`/api/fleet/bot/logs?botId=${encodeURIComponent(botId)}&kind=diary&path=${encodeURIComponent(relPath)}`);
  document.getElementById('diaryContent').textContent = res.note?.content || '(空文件)';
  document.querySelectorAll('#diaryList .diary-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.diaryPath === relPath);
  });
}

function setToast(msg, isErr = false) {
  const el = document.getElementById('switchToast');
  el.textContent = msg;
  el.className = isErr ? 'toast err' : 'toast';
}

function setMemToast(msg, isErr = false) {
  const el = document.getElementById('memToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
}

function renderActiveMemoryState(data) {
  const badge = document.getElementById('memBadge');
  const meta = document.getElementById('memMeta');
  const cardLen = document.getElementById('memCardLen');
  const cardView = document.getElementById('memCardView');
  const counts = document.getElementById('memCounts');
  const factsView = document.getElementById('memFactsView');
  const archSel = document.getElementById('selMemArchive');
  if (!badge || !data) return;

  const dotCls = data.running ? 'warn' : (data.enabled ? 'ok' : 'warn');
  const stateLabel = data.running ? '提纯运行中' : (data.enabled ? '自动调度已开启' : '手动/灰度待命');
  badge.innerHTML = `<span class="dot ${dotCls}"></span>${esc(stateLabel)}`;

  const st = data.state || {};
  const pend = data.pending || {};
  meta.textContent = [
    `水位线 seq=${st.lastSeq ?? 0}`,
    `待提纯增量 ${pend.messages ?? 0} 条 (${pend.chars ?? 0} 字)`,
    `累计运行 ${st.runs ?? 0} 次`,
    st.lastModel ? `上次模型 ${st.lastModel}` : '',
    st.lastError ? `最近异常: ${st.lastError}` : '',
  ].filter(Boolean).join(' · ');

  const cardText = data.card?.text || '（暂无近况卡）';
  cardLen.textContent = `(${data.card?.chars ?? 0}/${data.card?.maxChars ?? 600} 字)`;
  cardView.textContent = cardText;

  const ephItems = Array.isArray(data.ephemeral?.items) ? data.ephemeral.items : [];
  const factItems = Array.isArray(data.facts?.items) ? data.facts.items : [];
  counts.textContent = `(eph=${data.ephemeral?.activeCount ?? 0} · facts=${data.facts?.count ?? 0}/${data.facts?.maxItems ?? 120})`;
  const lines = [];
  if (ephItems.length) {
    lines.push('【短期状态 ephemeral】');
    for (const e of ephItems) lines.push(`- (${e.id}|${e.kind}) ${e.text}`);
    lines.push('');
  }
  lines.push(`【长期事实 facts (${factItems.length})】`);
  for (const f of factItems.slice(0, 40)) {
    lines.push(`- (${f.id}|${f.src}|${f.conf}) [${f.tag}] ${f.text}`);
  }
  if (factItems.length > 40) lines.push(`… 其余 ${factItems.length - 40} 条已省略`);
  factsView.textContent = lines.join('\n');

  const archives = Array.isArray(data.archives) ? data.archives : [];
  archSel.innerHTML = archives.length
    ? archives.map((a) => `<option value="${esc(a.id)}">${esc(a.id)} (${esc(a.files?.length || 0)} 文件)</option>`).join('')
    : '<option value="">（暂无备份快照）</option>';
}

async function refreshActiveMemory() {
  const botId = document.getElementById('selMemBot')?.value || 'bot2';
  const [data, roll] = await Promise.all([
    api(`/api/fleet/memory/active?botId=${encodeURIComponent(botId)}`),
    api(`/api/fleet/memory/rollover?botId=${encodeURIComponent(botId)}`).catch(() => null),
  ]);
  renderActiveMemoryState(data);
  renderRolloverMeta(roll);
  return data;
}

function renderRolloverMeta(roll) {
  const el = document.getElementById('memRollMeta');
  if (!el) return;
  if (!roll || !roll.ok) {
    el.textContent = '';
    return;
  }
  const sess = Array.isArray(roll.sessions) ? roll.sessions : [];
  const sessTxt = sess.length
    ? sess.map((s) => `${s.keys.join('+')} 轮=${s.metrics?.turns ?? 0} 入=${fmtNum(s.metrics?.lastInputTokens ?? 0)} 空闲=${s.idleMinutes ?? 0}m [${s.decision?.reason || '-'}]`).join(' | ')
    : '无活跃会话';
  el.textContent = `SESSION_ROLL：${roll.enabled ? '已启用' : '待命'}（累计换新 ${roll.totalRollovers ?? 0} 次）· ${sessTxt}`;
}

async function runRolloverCheck() {
  const botId = document.getElementById('selMemBot')?.value || 'bot2';
  setMemToast('正在检查空闲期会话滚动状态（试运行）…');
  const res = await api('/api/fleet/memory/rollover/run', 'POST', { botId, dryRun: true });
  const roll = await api(`/api/fleet/memory/rollover?botId=${encodeURIComponent(botId)}`).catch(() => null);
  renderRolloverMeta(roll);
  if (res.candidate) {
    setMemToast(`检测到符合滚动条件：${res.candidate.keys?.join('+')} (${res.candidate.matchedReason})`);
  } else {
    setMemToast(`滚动检测完成：暂无需换新 (${res.reason || 'ok'})`);
  }
}

async function runActiveConsolidate(dryRun) {
  const botId = document.getElementById('selMemBot')?.value || 'bot2';
  setMemToast(dryRun ? '正在调用 Utility LLM 试跑提纯（不写盘）…' : '正在调用 Utility LLM 执行增量提纯…');
  const res = await api('/api/fleet/memory/consolidate', 'POST', { botId, force: true, dryRun });
  if (res.skipped) {
    setMemToast(`已跳过：${res.reason || '无新增事件'}`);
    return;
  }
  if (dryRun && res.preview) {
    const a = res.audit || {};
    document.getElementById('memCardLen').textContent = `([试跑预览] ${res.preview.cardChars ?? 0}/600 字)`;
    document.getElementById('memCardView').textContent = res.preview.card || '';
    const prevLines = ['【试跑预览（未写盘）】'];
    for (const e of (res.preview.ephemeral || [])) prevLines.push(`- (${e.id}|${e.kind}) ${e.text}`);
    for (const f of (res.preview.facts || []).slice(0, 40)) prevLines.push(`- (${f.id}|${f.src}|${f.conf}) [${f.tag}] ${f.text}`);
    document.getElementById('memFactsView').textContent = prevLines.join('\n');
    setMemToast(`试跑完成 (${res.model})：+${a.addedFacts ?? 0}/~${a.updatedFacts ?? 0}/-${a.removedFacts ?? 0} facts，拒绝 ${(a.rejected || []).length} 条`);
    return;
  }
  const a = res.audit || {};
  await refreshActiveMemory();
  setMemToast(`提纯落盘成功 (${res.model}, archive=${res.archiveId})：+${a.addedFacts ?? 0}/~${a.updatedFacts ?? 0}/-${a.removedFacts ?? 0} facts`);
}

async function runActiveRollback() {
  const botId = document.getElementById('selMemBot')?.value || 'bot2';
  const archiveId = document.getElementById('selMemArchive')?.value || '';
  if (!archiveId) { setMemToast('没有可选的归档快照', true); return; }
  setMemToast(`正在回滚至 ${archiveId}…`);
  const res = await api('/api/fleet/memory/rollback', 'POST', { botId, archiveId });
  await refreshActiveMemory();
  setMemToast(`已回滚至 ${res.archiveId}（旧态备份为 ${res.preRollbackId}）`);
}

let cachedCronJobs = [];

function setCronToast(msg, isErr = false) {
  const el = document.getElementById('cronToast');
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
}

function resetCronForm() {
  document.getElementById('cronId').value = '';
  document.getElementById('cronName').value = '';
  document.getElementById('cronExpr').value = '';
  document.getElementById('cronTarget').value = '';
  document.getElementById('cronPrompt').value = '';
  document.getElementById('cronJitter').value = '0';
  document.getElementById('cronSkipMin').value = '15';
  document.getElementById('cronEnabled').checked = true;
  document.getElementById('cronQuietExempt').checked = false;
}

function fillCronForm(job) {
  if (!job) return;
  document.getElementById('cronId').value = job.id || '';
  document.getElementById('cronName').value = job.name || '';
  document.getElementById('cronExpr').value = job.expr || '';
  document.getElementById('cronTarget').value = job.targetKey || '';
  document.getElementById('cronPrompt').value = job.prompt || '';
  document.getElementById('cronJitter').value = String(job.jitterMinutes ?? 0);
  document.getElementById('cronSkipMin').value = String(Math.round((Number(job.skipIfActiveWithinMs) || 0) / 60000));
  document.getElementById('cronEnabled').checked = job.enabled === true;
  document.getElementById('cronQuietExempt').checked = job.quietHoursExempt === true;
}

function renderCronJobs(data) {
  const badge = document.getElementById('cronBadge');
  const meta = document.getElementById('cronMeta');
  const list = document.getElementById('cronList');
  if (!badge || !list || !data) return;
  const jobs = Array.isArray(data.jobs) ? data.jobs : [];
  cachedCronJobs = jobs;
  const dotCls = data.enabled ? 'ok' : 'warn';
  badge.innerHTML = `<span class="dot ${dotCls}"></span>${esc(data.enabled ? `运行中 · ${jobs.length} 条` : '调度已禁用')}`;
  meta.textContent = `北京时间 ${data.beijingTime || '—'} · ${data.quietHours ? '夜间静默时段 (23:30–08:00)' : '日间可触发时段'}`;
  if (!jobs.length) {
    list.innerHTML = '<div class="kv" style="font-size:12px;color:var(--muted);">当前暂无周期任务（默认留空）。可在下方表单按需添加 5 段式北京时间日程。</div>';
    return;
  }
  list.innerHTML = jobs.map((j) => `
    <div class="kv" style="display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
      <div style="min-width:0;flex:1;">
        <div style="font-size:13px;font-weight:700;">
          <span class="dot ${j.enabled ? 'ok' : 'warn'}" style="display:inline-block;margin-right:6px;"></span>
          ${esc(j.name)} <span class="mono" style="font-size:11px;color:var(--muted);">[${esc(j.id)}] · ${esc(j.expr)} → ${esc(j.targetKey)}</span>
        </div>
        <div style="font-size:12px;color:var(--muted);margin-top:3px;word-break:break-word;">
          ${esc(j.prompt)}
        </div>
        <div style="font-size:11px;color:var(--muted);margin-top:3px;">
          抖动 ${esc(j.jitterMinutes ?? 0)}m · 活跃避让 ${esc(Math.round((Number(j.skipIfActiveWithinMs) || 0) / 60000))}m · ${j.quietHoursExempt ? '豁免静默' : '遵守静默'} · 累计 ${esc(j.fireCount ?? 0)} 次${j.lastStatus ? ` · 上次 ${esc(j.lastStatus)}` : ''}${j.lastFiredAt ? ` (${esc(fmtTime(j.lastFiredAt))})` : ''}
        </div>
      </div>
      <div class="btn-row">
        <button data-cron-edit="${esc(j.id)}">编辑</button>
        <button data-cron-toggle="${esc(j.id)}" data-cron-next="${j.enabled ? 'false' : 'true'}">${j.enabled ? '停用' : '启用'}</button>
        <button data-cron-dry="${esc(j.id)}">试跑</button>
        <button class="danger" data-cron-del="${esc(j.id)}">删除</button>
      </div>
    </div>
  `).join('');
}

async function refreshCronJobs() {
  const botId = document.getElementById('selCronBot')?.value || 'bot2';
  const data = await api(`/api/fleet/cron/jobs?botId=${encodeURIComponent(botId)}`);
  renderCronJobs(data);
}

async function saveCronJob() {
  const botId = document.getElementById('selCronBot')?.value || 'bot2';
  const payload = {
    botId,
    id: document.getElementById('cronId').value.trim() || undefined,
    name: document.getElementById('cronName').value.trim(),
    expr: document.getElementById('cronExpr').value.trim(),
    targetKey: document.getElementById('cronTarget').value.trim(),
    prompt: document.getElementById('cronPrompt').value.trim(),
    jitterMinutes: Number(document.getElementById('cronJitter').value) || 0,
    skipIfActiveWithinMs: Math.max(0, Number(document.getElementById('cronSkipMin').value) || 0) * 60000,
    enabled: document.getElementById('cronEnabled').checked,
    quietHoursExempt: document.getElementById('cronQuietExempt').checked,
  };
  const res = await api('/api/fleet/cron/jobs', 'POST', payload);
  await refreshCronJobs();
  resetCronForm();
  setCronToast(`已保存任务 ${res.job?.name || ''} (${res.job?.id || ''})`);
}

async function toggleCronJob(id, enabled) {
  const botId = document.getElementById('selCronBot')?.value || 'bot2';
  await api('/api/fleet/cron/jobs/toggle', 'POST', { botId, id, enabled });
  await refreshCronJobs();
  setCronToast(`任务 ${id} 已${enabled ? '启用' : '停用'}`);
}

async function deleteCronJob(id) {
  const botId = document.getElementById('selCronBot')?.value || 'bot2';
  await api('/api/fleet/cron/jobs/delete', 'POST', { botId, id });
  await refreshCronJobs();
  setCronToast(`已删除任务 ${id}`);
}

async function runCronJob(id, dryRun) {
  const botId = document.getElementById('selCronBot')?.value || 'bot2';
  const res = await api('/api/fleet/cron/jobs/run', 'POST', { botId, id, dryRun });
  if (dryRun) {
    setCronToast(`试跑 ${id}（${res.beijingTime}）：${res.wouldFire ? '可执行' : `将被拦截 (${res.reason})`}`);
  } else {
    await refreshCronJobs();
    setCronToast(res.fired ? `已立即触发 ${id}` : `未触发 (${res.reason})`);
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('selMemBot')?.addEventListener('change', () => refreshActiveMemory().catch((e) => setMemToast(e.message, true)));
  document.getElementById('btnMemRefresh')?.addEventListener('click', () => refreshActiveMemory().then(() => setMemToast('已刷新主动记忆预览')).catch((e) => setMemToast(e.message, true)));
  document.getElementById('btnMemDryRun')?.addEventListener('click', () => runActiveConsolidate(true).catch((e) => setMemToast(e.message, true)));
  document.getElementById('btnMemRun')?.addEventListener('click', () => runActiveConsolidate(false).catch((e) => setMemToast(e.message, true)));
  document.getElementById('btnMemRollback')?.addEventListener('click', () => runActiveRollback().catch((e) => setMemToast(e.message, true)));
  document.getElementById('btnMemRollCheck')?.addEventListener('click', () => runRolloverCheck().catch((e) => setMemToast(e.message, true)));
  document.getElementById('selCronBot')?.addEventListener('change', () => refreshCronJobs().catch((e) => setCronToast(e.message, true)));
  document.getElementById('btnCronRefresh')?.addEventListener('click', () => refreshCronJobs().then(() => setCronToast('已刷新周期日程')).catch((e) => setCronToast(e.message, true)));
  document.getElementById('btnCronSave')?.addEventListener('click', () => saveCronJob().catch((e) => setCronToast(e.message, true)));
  document.getElementById('btnCronReset')?.addEventListener('click', () => { resetCronForm(); setCronToast('表单已清空'); });
  document.getElementById('cronList')?.addEventListener('click', (ev) => {
    const btn = ev.target.closest('button');
    if (!btn) return;
    if (btn.dataset.cronEdit) {
      const job = cachedCronJobs.find((j) => j.id === btn.dataset.cronEdit);
      fillCronForm(job);
      setCronToast(`已载入任务 ${btn.dataset.cronEdit} 到编辑表单`);
      return;
    }
    if (btn.dataset.cronToggle) {
      toggleCronJob(btn.dataset.cronToggle, btn.dataset.cronNext === 'true').catch((e) => setCronToast(e.message, true));
      return;
    }
    if (btn.dataset.cronDry) {
      runCronJob(btn.dataset.cronDry, true).catch((e) => setCronToast(e.message, true));
      return;
    }
    if (btn.dataset.cronDel) {
      deleteCronJob(btn.dataset.cronDel).catch((e) => setCronToast(e.message, true));
    }
  });
  document.getElementById('btnRefresh').addEventListener('click', () => Promise.all([refreshOverview(), refreshLogs()]).catch((e) => setToast(e.message, true)));
  document.getElementById('btnSetToken').addEventListener('click', () => {
    const next = prompt('请输入新的双 Bot 控制台访问令牌（留空取消）：', localStorage.getItem(TOKEN_KEY) || '');
    if (next && next.trim()) {
      localStorage.setItem(TOKEN_KEY, next.trim());
      Promise.all([refreshCatalog(), refreshOverview(), refreshLogs()]).catch((e) => setToast(e.message, true));
    }
  });
  document.getElementById('btnReloadCatalog').addEventListener('click', () => refreshCatalog().then(() => setToast('已刷新可用模型目录')).catch((e) => setToast(e.message, true)));
  document.getElementById('selBot').addEventListener('change', (e) => loadBotIntoForm(e.target.value));
  document.getElementById('selProvider').addEventListener('change', (e) => populateProvidersAndModels(e.target.value, ''));
  document.getElementById('selModelPreset').addEventListener('change', (e) => {
    if (e.target.value) {
      document.getElementById('inpModel').value = e.target.value;
      updateEffortOptions();
    }
  });
  document.getElementById('inpModel').addEventListener('input', () => updateEffortOptions());
  document.getElementById('inpModel').addEventListener('change', () => updateEffortOptions());

  document.getElementById('btnApplyModel').addEventListener('click', async () => {
    const botId = document.getElementById('selBot').value;
    const provider = document.getElementById('selProvider').value.trim();
    const model = document.getElementById('inpModel').value.trim();
    const reasoningEffort = document.getElementById('selEffort').value;
    const fallbackChain = document.getElementById('txtFallback').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    try {
      setToast('正在保存模型通道…');
      const res = await api('/api/fleet/bot/model', 'POST', { botId, provider, model, reasoningEffort, fallbackChain });
      setToast(res.appliedLive
        ? `已切换 ${botId} → ${res.dsh.provider}/${res.dsh.model}（在线热更新生效）`
        : `已写入 ${botId} 离线配置 → ${res.dsh.provider}/${res.dsh.model}（启动后生效）`);
      await refreshOverview();
    } catch (e) {
      setToast(`切换失败：${e.message}`, true);
    }
  });

  document.getElementById('botCards').addEventListener('click', async (ev) => {
    const target = ev.target.closest('button');
    if (!target) return;
    if (target.dataset.pickModel) {
      loadBotIntoForm(target.dataset.pickModel);
      setToast(`已将 ${target.dataset.pickModel} 当前通道填入下方表单`);
      return;
    }
    if (target.dataset.pickLog) {
      document.getElementById('logBot').value = target.dataset.pickLog;
      refreshLogs().catch((e) => setToast(e.message, true));
      return;
    }
    if (target.dataset.power && target.dataset.bot) {
      const action = target.dataset.power;
      const botId = target.dataset.bot;
      target.disabled = true;
      try {
        setToast(`正在对 ${botId} 执行 ${action}…`);
        await api('/api/fleet/bot/power', 'POST', { botId, action });
        setToast(`${botId} ${action} 操作已发送`);
        await refreshOverview();
      } catch (e) {
        setToast(`${botId} ${action} 失败：${e.message}`, true);
      } finally {
        target.disabled = false;
      }
    }
  });

  document.getElementById('logTabs').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-kind]');
    if (!btn) return;
    currentLogKind = btn.dataset.kind;
    document.querySelectorAll('#logTabs .tab').forEach((t) => t.classList.toggle('active', t === btn));
    refreshLogs().catch((e) => setToast(e.message, true));
  });

  ['logBot', 'logLines', 'logWarnOnly'].forEach((id) => {
    document.getElementById(id).addEventListener('change', () => refreshLogs().catch((e) => setToast(e.message, true)));
  });
  document.getElementById('logFilter').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') refreshLogs().catch((err) => setToast(err.message, true));
  });
  document.getElementById('btnRefreshLogs').addEventListener('click', () => refreshLogs().catch((e) => setToast(e.message, true)));

  document.getElementById('diaryList').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-diary-path]');
    if (btn) openDiary(btn.dataset.diaryPath).catch((e) => setToast(e.message, true));
  });

  try {
    await refreshCatalog();
    await refreshOverview();
    await refreshLogs();
    refreshActiveMemory().catch(() => {});
    refreshCronJobs().catch(() => {});
  } catch (e) {
    setToast(e.message, true);
  }

  setInterval(() => {
    if (document.getElementById('autoRefresh').checked) {
      refreshOverview().catch(() => {});
    }
  }, 5000);
});
