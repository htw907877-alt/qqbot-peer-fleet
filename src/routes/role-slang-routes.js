/**
 * 人格管理、仿真提示词、控制台黑话库管理及二代黑话查询/提交路由。
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPresetPrefix, presetPromptBlockers, presetPromptWarnings, renderPresetPromptYaml } from '../preset-prompt.js';
import { roleCharStats, roleSectionReport } from '../role-card.js';
import { rebuildAndSyncPatches } from '../preset-patch-sync.js';
import { buildSlangContext, createSlangEntry, mergeEvidence, SLANG_STATUS } from '../slang-learner.js';
import { ensureAgentV2Access } from '../core/http-guard.js';

/**
 * 创建人格、仿真提示词与黑话相关路由处理器。
 * @param {object} ctx - 控制台请求上下文与桥接依赖
 * @returns {(reqCtx: { req: any, url: URL, sendJson: Function, readBody: Function }) => Promise<boolean>}
 */
export function createRoleSlangRouter(ctx) {
  const {
    CONFIG_FILE,
    PRESET_BACKUP_DIR,
    PRESET_NAMES,
    ROLE_CONTENT_MAX_BYTES,
    ROLE_NAME_MAX,
    ROOT,
    agentTokenOk,
    allowSlangSubmit,
    appendActivity,
    applyRoleInjectLimit,
    atomicWriteJson,
    atomicWriteText,
    backupPresetFile,
    cfg,
    confirmedSlangListV2,
    getRoleInjectMaxChars,
    setRoleInjectMaxChars,
    getSlangEntries,
    setSlangEntries,
    installedPresetYaml,
    invalidateSlangLearnerSession,
    listPresetBackups,
    log,
    presetSourceYaml,
    presetStatus,
    publicSlangEntry,
    queueSlangTask,
    readConfigObject,
    readPresetPromptText,
    readRoleContent,
    readRoleState,
    redactKnownTokensOnly,
    resolvePresetName,
    roleFilePath,
    roleSummaries,
    roleWarnings,
    runSlangExtraction,
    runSlangResearch,
    saveSlangStore,
    slangExtractionCooldowns,
    slangResearchingIds,
    slangSubmitTimes,
    slangWindows,
    v2SessionAllowed,
    v2ToolEnabled,
    validateRoleContent,
    validateRoleName,
    writeRoleContent,
    writeRoleState,
  } = ctx;

  return async function handleRoleSlangRoutes({ req, url, sendJson, readBody }) {
    // ── 人格管理 ──────────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/roles') {
      const rs = readRoleState();
      const summaries = roleSummaries();
      sendJson({
        roles: summaries.map((role) => role.name),
        summaries,
        current: rs.role ?? null,
        limits: { nameMax: ROLE_NAME_MAX, contentMaxBytes: ROLE_CONTENT_MAX_BYTES, injectMaxChars: getRoleInjectMaxChars() },
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/roles/content') {
      let name;
      try { name = validateRoleName(url.searchParams.get('name')); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      const content = readRoleContent(name);
      sendJson({
        ok: true,
        name,
        content,
        chars: content.length,
        bytes: Buffer.byteLength(content, 'utf8'),
        warnings: roleWarnings(content),
        limits: { injectMaxChars: getRoleInjectMaxChars() },
        stats: roleCharStats(content),
        sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/roles/limit') {
      const body = await readBody();
      const next = applyRoleInjectLimit(body.maxInjectChars);
      const configFile = CONFIG_FILE || path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      file.role = { ...(file.role ?? {}), maxInjectChars: next };
      atomicWriteJson(configFile, file);
      cfg.role = { ...(cfg.role ?? {}), maxInjectChars: next };
      setRoleInjectMaxChars(next);
      log(`控制台：人格注入上限已设为 ${next} 字符（下一条消息生效）`);
      sendJson({ ok: true, maxInjectChars: next, limits: { injectMaxChars: next } });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/roles/create') {
      const body = await readBody();
      let name; let content;
      try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」已存在` }, 400); return true; }
      writeRoleContent(name, content);
      log(`控制台：创建人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, warnings: roleWarnings(content) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/roles/update') {
      const body = await readBody();
      let name; let content;
      try { name = validateRoleName(body.name); content = validateRoleContent(body.content); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      writeRoleContent(name, content);
      log(`控制台：更新人格「${name}」（${content.length} 字符）`);
      sendJson({ ok: true, role: name, chars: content.length, warnings: roleWarnings(content) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/roles/rename') {
      const body = await readBody();
      let from; let to;
      try { from = validateRoleName(body.from); to = validateRoleName(body.to); }
      catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (from === to) { sendJson({ ok: true, role: to, renamed: false }); return true; }
      if (!fs.existsSync(roleFilePath(from))) { sendJson({ ok: false, error: `人格「${from}」不存在` }, 404); return true; }
      if (fs.existsSync(roleFilePath(to))) { sendJson({ ok: false, error: `人格「${to}」已存在` }, 400); return true; }
      fs.renameSync(roleFilePath(from), roleFilePath(to));
      const rs = readRoleState();
      const switched = rs.role === from;
      if (switched) writeRoleState(to, rs.mode);
      log(`控制台：人格重命名「${from}」→「${to}」${switched ? '（当前启用中，已跟随切换）' : ''}`);
      sendJson({ ok: true, role: to, renamed: true, currentFollowed: switched });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/roles/delete') {
      const body = await readBody();
      let name;
      try { name = validateRoleName(body.name); } catch (error) { sendJson({ ok: false, error: error.message }, 400); return true; }
      if (!fs.existsSync(roleFilePath(name))) { sendJson({ ok: false, error: `人格「${name}」不存在` }, 404); return true; }
      fs.rmSync(roleFilePath(name));
      const rs = readRoleState();
      const cleared = rs.role === name;
      if (cleared) writeRoleState(null, rs.mode);
      log(`控制台：删除人格「${name}」${cleared ? '（该人格正在启用，已同时清除当前人格）' : ''}`);
      sendJson({ ok: true, deleted: name, clearedCurrent: cleared });
      return true;
    }

    // ── 仿真提示词（一代 / 二代各自的预设内置提示词）──────────────────────
    const isSafePresetName = (n) => typeof n === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(n);
    if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt') {
      const preset = resolvePresetName(url.searchParams.get('preset'));
      if (!isSafePresetName(preset)) {
        sendJson({ ok: false, error: '非法的预设名称' }, 400);
        return true;
      }
      try {
        const { prefix } = readPresetPromptText(preset);
        sendJson({
          ok: true,
          content: prefix,
          chars: prefix.length,
          bytes: Buffer.byteLength(prefix, 'utf8'),
          warnings: presetPromptWarnings(prefix),
          status: presetStatus(preset),
          presets: Object.values(PRESET_NAMES).map((n) => presetStatus(n)),
        });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '读取预设失败', status: presetStatus(preset) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt') {
      const body = await readBody();
      const preset = resolvePresetName(body.preset);
      if (!isSafePresetName(preset)) {
        sendJson({ ok: false, error: '非法的预设名称' }, 400);
        return true;
      }
      let nextText;
      try {
        const { text, prefix } = readPresetPromptText(preset);
        const normalized = String(body.content ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '');
        if (normalized === prefix) {
          sendJson({ ok: true, unchanged: true, chars: prefix.length, warnings: presetPromptWarnings(prefix), synced: fs.existsSync(installedPresetYaml(preset)), requiresRestart: false, status: presetStatus(preset) });
          return true;
        }
        nextText = renderPresetPromptYaml(text, body.content, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '校验失败' }, 400);
        return true;
      }
      const warnings = presetPromptWarnings(body.content);
      let sourceBackup = null;
      try {
        sourceBackup = backupPresetFile(preset);
        atomicWriteText(presetSourceYaml(preset), nextText);
        const installed = installedPresetYaml(preset);
        if (fs.existsSync(installed)) {
          fs.copyFileSync(presetSourceYaml(preset), installed);
        }
      } catch (error) {
        if (sourceBackup && fs.existsSync(sourceBackup)) {
          try { fs.copyFileSync(sourceBackup, presetSourceYaml(preset)); } catch (err2) { log(`⚠️ 预设源文件回滚失败 ${preset}：${err2?.message ?? err2}；可能留下半截状态`); }
        }
        sendJson({ ok: false, error: `写入失败：${error?.message ?? error}` }, 500);
        return true;
      }
      log(`控制台：${preset} 仿真提示词已更新（${String(body.content ?? '').length} 字符）${warnings.length ? `，${warnings.length} 条警告` : ''}；需重启 DSH 生效`);
      const patch = rebuildAndSyncPatches();
      if (!patch.ok) log(`⚠️ bundle patch 重建失败（源已保存，DSH 仍用旧 persona）：${patch.error}`);
      sendJson({
        ok: true,
        chars: String(body.content ?? '').length,
        warnings,
        synced: fs.existsSync(installedPresetYaml(preset)),
        requiresRestart: true,
        patchRebuilt: patch.ok,
        patchSynced: patch.synced,
        ...(patch.error ? { patchError: patch.error } : {}),
        status: presetStatus(preset),
      });
      return true;
    }
    if (req.method === 'GET' && url.pathname === '/api/preset/sim-prompt/backups') {
      try {
        sendJson({ ok: true, backups: listPresetBackups(resolvePresetName(url.searchParams.get('preset'))) });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '读取备份失败' }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/preset/sim-prompt/restore') {
      const body = await readBody();
      const preset = resolvePresetName(body.preset);
      try {
        const requested = String(body.file ?? '').trim();
        const candidates = listPresetBackups(preset).map((b) => b.file);
        const target = requested || candidates[0];
        if (!target || !candidates.includes(target)) { sendJson({ ok: false, error: '没有可用的备份' }, 400); return true; }
        const backupPath = path.join(PRESET_BACKUP_DIR, target);
        const restored = fs.readFileSync(backupPath, 'utf8');
        const restoredPrefix = extractPresetPrefix(restored);
        if (restoredPrefix === null) { sendJson({ ok: false, error: '备份内容不是有效的预设文件' }, 400); return true; }
        const blockers = presetPromptBlockers(restoredPrefix, preset === PRESET_NAMES.v1 ? 'v1' : 'v2');
        if (blockers.length) {
          sendJson({ ok: false, error: `该备份不满足当前的安全不变量，拒绝还原：${blockers.join('；')}` }, 400);
          return true;
        }
        backupPresetFile(preset);
        atomicWriteText(presetSourceYaml(preset), restored);
        const installed = installedPresetYaml(preset);
        if (fs.existsSync(installed)) fs.copyFileSync(presetSourceYaml(preset), installed);
        log(`控制台：${preset} 仿真提示词已还原自备份 ${target}；需重启 DSH 生效`);
        const patch = rebuildAndSyncPatches();
        if (!patch.ok) log(`⚠️ bundle patch 重建失败（源已还原，DSH 仍用旧 persona）：${patch.error}`);
        sendJson({ ok: true, restoredFrom: target, requiresRestart: true, patchRebuilt: patch.ok, patchSynced: patch.synced, ...(patch.error ? { patchError: patch.error } : {}) });
      } catch (error) {
        sendJson({ ok: false, error: error?.message ?? '还原失败' }, 500);
      }
      return true;
    }

    // ── 黑话库管理 ──────────────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/slang') {
      const status = url.searchParams.get('status') || '';
      const entries = getSlangEntries();
      const list = status ? entries.filter((e) => e.status === status) : entries;
      sendJson({ entries: list, config: cfg.slang });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang') {
      const body = await readBody();
      const content = String(body.content ?? '').trim();
      if (!content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return true; }
      const entries = getSlangEntries();
      if (entries.some((e) => e.content === content)) { sendJson({ ok: false, error: `黑话「${content}」已存在` }, 400); return true; }
      const entry = createSlangEntry({
        content,
        meaning: String(body.meaning ?? '').trim(),
        usage: String(body.usage ?? '').trim(),
        example: String(body.example ?? '').trim(),
        risk: String(body.risk ?? '').trim(),
        sources: Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean) : [],
        status: body.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
        source: 'manual',
        evidence: Array.isArray(body.evidence) ? body.evidence : []
      });
      entries.push(entry);
      saveSlangStore();
      log(`控制台：新增黑话「${content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/clear') {
      const body = await readBody();
      const status = String(body.status ?? '').trim();
      if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
        sendJson({ ok: false, error: `无效的 status：${status}，仅支持 candidate/confirmed/rejected 或留空全部删除` }, 400);
        return true;
      }
      const entries = getSlangEntries();
      let removedCount = 0;
      if (status) {
        removedCount = entries.filter((e) => e.status === status).length;
        setSlangEntries(entries.filter((e) => e.status !== status));
      } else {
        removedCount = entries.length;
        setSlangEntries([]);
        slangWindows.clear();
        slangExtractionCooldowns.clear();
        slangSubmitTimes.clear();
        slangResearchingIds.clear();
      }
      saveSlangStore();
      log(`控制台：清空黑话 ${removedCount} 条${status ? `（${status}）` : ''}`);
      sendJson({ ok: true, removedCount });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/batch-delete') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      const status = String(body.status ?? '').trim();
      const entries = getSlangEntries();
      if (ids.length) {
        const idSet = new Set(ids);
        const before = entries.length;
        const remaining = entries.filter((e) => !idSet.has(e.id));
        const removedCount = before - remaining.length;
        if (!removedCount) { sendJson({ ok: false, error: '没有匹配到要删除的黑话' }, 404); return true; }
        setSlangEntries(remaining);
        saveSlangStore();
        log(`控制台：批量删除黑话 ${removedCount} 条`);
        sendJson({ ok: true, removedCount });
        return true;
      }
      if (status && ![SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(status)) {
        sendJson({ ok: false, error: `无效的 status：${status}` }, 400);
        return true;
      }
      if (!status) { sendJson({ ok: false, error: '请提供 ids 或 status' }, 400); return true; }
      const remaining = entries.filter((e) => e.status !== status);
      const removedCount = entries.length - remaining.length;
      setSlangEntries(remaining);
      saveSlangStore();
      log(`控制台：批量删除黑话 ${removedCount} 条（${status}）`);
      sendJson({ ok: true, removedCount });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/batch-confirm') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!ids.length) { sendJson({ ok: false, error: '请选择要确认的黑话' }, 400); return true; }
      const entries = getSlangEntries();
      let confirmedCount = 0;
      let skippedCount = 0;
      const skipped = [];
      for (const id of ids) {
        const idx = entries.findIndex((e) => e.id === id);
        if (idx < 0) { skippedCount++; skipped.push({ id, reason: '不存在' }); continue; }
        const entry = entries[idx];
        if (entry.status !== SLANG_STATUS.CANDIDATE) { skippedCount++; skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
        if (!entry.meaning || !String(entry.meaning).trim()) { skippedCount++; skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
        entry.status = SLANG_STATUS.CONFIRMED;
        entry.updatedAt = new Date().toISOString();
        confirmedCount++;
      }
      if (confirmedCount) saveSlangStore();
      log(`控制台：批量确认黑话 ${confirmedCount} 条，跳过 ${skippedCount} 条`);
      sendJson({ ok: true, confirmedCount, skippedCount, skipped: skipped.slice(0, 20) });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/batch-reject') {
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!ids.length) { sendJson({ ok: false, error: '请选择要拒绝的黑话' }, 400); return true; }
      const entries = getSlangEntries();
      let rejectedCount = 0;
      for (const id of ids) {
        const idx = entries.findIndex((e) => e.id === id);
        if (idx < 0) continue;
        const entry = entries[idx];
        if (entry.status === SLANG_STATUS.REJECTED) continue;
        entry.status = SLANG_STATUS.REJECTED;
        entry.updatedAt = new Date().toISOString();
        rejectedCount++;
      }
      if (rejectedCount) saveSlangStore();
      log(`控制台：批量拒绝黑话 ${rejectedCount} 条`);
      sendJson({ ok: true, rejectedCount });
      return true;
    }
    const slangMatch = url.pathname.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
    if (req.method === 'PATCH' && slangMatch && !slangMatch[2]) {
      const id = slangMatch[1];
      const entries = getSlangEntries();
      const idx = entries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const body = await readBody();
      const entry = { ...entries[idx] };
      if (body.content !== undefined) entry.content = String(body.content ?? '').trim();
      if (body.content !== undefined && entries.some((e) => e.id !== id && e.content === entry.content)) {
        sendJson({ ok: false, error: `黑话「${entry.content}」已存在` }, 400);
        return true;
      }
      if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
      if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
      if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
      if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
      if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
      if (body.status !== undefined && [SLANG_STATUS.CANDIDATE, SLANG_STATUS.CONFIRMED, SLANG_STATUS.REJECTED].includes(body.status)) entry.status = body.status;
      if (!entry.content) { sendJson({ ok: false, error: '黑话内容不能为空' }, 400); return true; }
      entry.updatedAt = new Date().toISOString();
      entries[idx] = entry;
      saveSlangStore();
      log(`控制台：更新黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && slangMatch && slangMatch[2] === 'confirm') {
      const id = slangMatch[1];
      const entries = getSlangEntries();
      const idx = entries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const body = await readBody();
      const entry = entries[idx];
      if (body.meaning !== undefined) entry.meaning = String(body.meaning ?? '').trim();
      if (body.usage !== undefined) entry.usage = String(body.usage ?? '').trim();
      if (body.example !== undefined) entry.example = String(body.example ?? '').trim();
      if (body.risk !== undefined) entry.risk = String(body.risk ?? '').trim();
      if (body.sources !== undefined) entry.sources = Array.isArray(body.sources) ? body.sources.map(String).filter(Boolean).slice(0, 10) : [];
      if (!entry.meaning) {
        sendJson({ ok: false, error: '请先填写含义再确认，否则不会注入 AI 上下文' }, 400);
        return true;
      }
      entry.status = SLANG_STATUS.CONFIRMED;
      entry.updatedAt = new Date().toISOString();
      saveSlangStore();
      log(`控制台：确认黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'POST' && slangMatch && slangMatch[2] === 'reject') {
      const id = slangMatch[1];
      const entries = getSlangEntries();
      const idx = entries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const entry = entries[idx];
      entry.status = SLANG_STATUS.REJECTED;
      entry.updatedAt = new Date().toISOString();
      saveSlangStore();
      log(`控制台：拒绝黑话「${entry.content}」`);
      sendJson({ ok: true, entry });
      return true;
    }
    if (req.method === 'DELETE' && slangMatch && !slangMatch[2]) {
      const id = slangMatch[1];
      const entries = getSlangEntries();
      const idx = entries.findIndex((e) => e.id === id);
      if (idx < 0) { sendJson({ ok: false, error: '黑话不存在' }, 404); return true; }
      const [removed] = entries.splice(idx, 1);
      saveSlangStore();
      log(`控制台：删除黑话「${removed.content}」`);
      sendJson({ ok: true, removed });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/extract') {
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return true; }
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      if (key && slangWindows.has(key)) {
        queueSlangTask(() => runSlangExtraction(key));
        sendJson({ ok: true, key });
      } else {
        const firstKey = slangWindows.keys().next().value;
        if (!firstKey) { sendJson({ ok: false, error: '当前没有可学习消息窗口' }, 400); return true; }
        queueSlangTask(() => runSlangExtraction(firstKey));
        sendJson({ ok: true, key: firstKey });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/research') {
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 400); return true; }
      const body = await readBody();
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [];
      const entries = getSlangEntries();
      const candidates = ids.length
        ? entries.filter((e) => ids.includes(e.id) && e.status === SLANG_STATUS.CANDIDATE)
        : entries.filter((e) => e.status === SLANG_STATUS.CANDIDATE);
      if (!candidates.length) { sendJson({ ok: false, error: '没有可研究的候选黑话' }, 400); return true; }
      queueSlangTask(() => runSlangResearch(candidates));
      sendJson({ ok: true, count: candidates.length });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/slang/config') {
      const body = await readBody();
      const oldPreset = cfg.slang?.learnerPreset;
      const oldWorkspaceTitle = cfg.slang?.workspaceTitle;
      const configFile = CONFIG_FILE || path.join(ROOT, 'config.json');
      const file = readConfigObject(configFile);
      const merged = { ...(file.slang ?? {}), ...body };
      if (typeof merged.enabled === 'boolean') merged.enabled = merged.enabled;
      else if (merged.enabled !== undefined) merged.enabled = merged.enabled === true;
      if (merged.extractMinMessages !== undefined) merged.extractMinMessages = Math.max(1, Math.round(Number(merged.extractMinMessages) || 1));
      if (merged.extractCooldownMs !== undefined) merged.extractCooldownMs = Math.max(0, Math.round(Number(merged.extractCooldownMs) || 0));
      if (merged.injectMax !== undefined) merged.injectMax = Math.min(30, Math.max(1, Math.round(Number(merged.injectMax) || 1)));
      if (merged.autoResearch !== undefined) merged.autoResearch = merged.autoResearch === true;
      if (merged.learnerPreset !== undefined) merged.learnerPreset = String(merged.learnerPreset ?? '').trim();
      if (merged.workspaceTitle !== undefined) merged.workspaceTitle = String(merged.workspaceTitle ?? '').trim() || 'QQ 黑话学习';
      if (merged.provider !== undefined) merged.provider = String(merged.provider ?? '').trim();
      if (merged.model !== undefined) merged.model = String(merged.model ?? '').trim();
      if (merged.reasoningEffort !== undefined) merged.reasoningEffort = String(merged.reasoningEffort ?? '').trim();
      if (body.inferenceThresholds !== undefined) {
        const raw = Array.isArray(body.inferenceThresholds)
          ? body.inferenceThresholds
          : String(body.inferenceThresholds).split(/[,，\s]+/);
        merged.inferenceThresholds = [...new Set(raw.map((n) => Math.max(1, Math.round(Number(n) || 1))))].sort((a, b) => a - b);
        if (!merged.inferenceThresholds.length) merged.inferenceThresholds = [2, 4, 8];
      }
      file.slang = merged;
      atomicWriteJson(configFile, file);
      cfg.slang = { ...cfg.slang, ...merged };
      if (body.learnerPreset !== undefined && String(body.learnerPreset ?? '').trim() !== String(oldPreset ?? '')) {
        invalidateSlangLearnerSession();
        log('黑话学习 preset 已变更，已重置学习会话');
      } else if (body.workspaceTitle !== undefined && String(body.workspaceTitle ?? '').trim() !== String(oldWorkspaceTitle ?? '')) {
        invalidateSlangLearnerSession();
        log('黑话学习工作区名已变更，已重置学习会话');
      }
      log('控制台：黑话系统配置已更新');
      sendJson({ ok: true, config: cfg.slang });
      return true;
    }

    // ── 二代黑话学习（reserved2）：AI 查询/提交黑话候选 ─────────────────
    if (req.method === 'GET' && url.pathname === '/api/socialV2/slang/query') {
      const key = String(url.searchParams.get('key') ?? '').trim();
      const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'slangQuery', toolLabel: 'qq_slang_query', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      const list = confirmedSlangListV2().filter((e) => {
        if (!q) return true;
        return e.content.toLowerCase().includes(q)
          || e.meaning.toLowerCase().includes(q)
          || e.usage.toLowerCase().includes(q)
          || e.example.toLowerCase().includes(q);
      });
      sendJson({
        ok: true,
        key,
        total: list.length,
        entries: list,
        block: buildSlangContext(getSlangEntries(), cfg.slang?.injectMax ?? 8)
      });
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/socialV2/slang/submit') {
      const body = await readBody();
      const key = String(body.key ?? '').trim();
      const content = redactKnownTokensOnly(String(body.content ?? '')).trim();
      const context = redactKnownTokensOnly(String(body.context ?? '')).trim();
      if (!key) { sendJson({ ok: false, error: 'key 不能为空' }, 400); return true; }
      if (!ensureAgentV2Access({ req, key, toolFlag: 'slangSubmit', toolLabel: 'qq_slang_submit', sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled })) return true;
      if (cfg.slang?.enabled === false) { sendJson({ ok: false, error: '黑话学习已关闭（slang.enabled=false）' }, 403); return true; }
      if (!content) { sendJson({ ok: false, error: 'content 不能为空' }, 400); return true; }
      if (content.length > 50) { sendJson({ ok: false, error: '黑话词条过长（最多 50 字）' }, 400); return true; }
      if (!allowSlangSubmit(key)) { sendJson({ ok: false, error: '黑话提交过于频繁，请稍后再试' }, 429); return true; }
      const entries = getSlangEntries();
      const existing = entries.find((e) => e.content === content);
      if (existing) {
        if (existing.status === SLANG_STATUS.CONFIRMED) {
          sendJson({ ok: true, duplicate: true, status: 'confirmed', entry: publicSlangEntry(existing) });
          return true;
        }
        if (existing.status === SLANG_STATUS.REJECTED) {
          sendJson({ ok: false, error: '该词已被管理员拒绝，如需重新收录请联系管理员' }, 403);
          return true;
        }
        existing.count = (Number(existing.count) || 0) + 1;
        if (context) {
          existing.evidence = mergeEvidence(existing.evidence, [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }]);
        }
        existing.updatedAt = new Date().toISOString();
        saveSlangStore();
        if (cfg.slang?.autoResearch !== false) {
          const thresholds = Array.isArray(cfg.slang?.inferenceThresholds) ? cfg.slang.inferenceThresholds.map(Number).filter(Boolean) : [2, 4, 8];
          if (thresholds.includes(existing.count) && existing.count > (Number(existing.lastInferenceCount) || 0)) {
            queueSlangTask(() => runSlangResearch([existing]));
          }
        }
        log(`[reserved2] AI 再次提交黑话候选「${content}」(${key})，累计 ${existing.count} 次`);
        sendJson({ ok: true, duplicate: true, status: 'candidate', entry: publicSlangEntry(existing) });
        return true;
      }
      const entry = createSlangEntry({
        content,
        source: 'ai',
        status: SLANG_STATUS.CANDIDATE,
        evidence: context ? [{ key, sender: 'AI提交', text: context.slice(0, 200), time: Date.now() }] : []
      });
      entries.push(entry);
      saveSlangStore();
      if (cfg.slang?.autoResearch !== false) {
        queueSlangTask(() => runSlangResearch([entry]));
      }
      log(`[reserved2] AI 提交黑话候选「${content}」(${key})`);
      appendActivity(`${key} [reserved2] AI 提交黑话候选：${content}${context ? '（附语境）' : ''}`);
      sendJson({ ok: true, entry: publicSlangEntry(entry) });
      return true;
    }

    return false;
  };
}
