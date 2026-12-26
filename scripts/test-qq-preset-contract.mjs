// reserved2 提示词与插件边界的静态契约；不调用模型，不向 QQ 发送消息。
// 这些检查只能防止关键协议/能力被误删，不能证明聊天质量无损。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import yaml from 'js-yaml';
import { QQ_WAKE_STATIC_RULES } from '../src/qq-wake-static-rules.mjs';

const preset = yaml.load(fs.readFileSync(
  new URL('../dsh/agent-presets/qq-chat-v2/agent.cordis.yml', import.meta.url), 'utf8',
));
const persona = preset.find((row) => row.id === 'persona');
const prefix = persona?.config?.prefix ?? '';
const renderedPatch = yaml.load(fs.readFileSync(new URL('../plugins/qq-agent-presets/presets/qq-chat-v2.patch.yml', import.meta.url), 'utf8'));
const deployedPrefix = renderedPatch[0].insert.find((row) => row.id === 'preset-qq-chat-v2')?.config?.plugins?.find((row) => row.id === 'persona')?.config?.prefix ?? '';

test('reserved2 YAML resolves to the expected persona and template variables', () => {
  assert.equal(persona?.name, '@deepseek-ai/dsh-persona');
  assert.match(prefix, /\{\{model\}\}/);
  // 2026-10-17 事故：suffix 的 {{cwd}} 不在 prompt 变量白名单，曾致 96 次连续回合失败。
  // 契约反向守卫：不得再设 suffix，prefix 也不得出现 {{cwd}}。
  assert.equal(Object.hasOwn(persona.config, 'suffix'), false);
  assert.ok(!prefix.includes('{{cwd}}'));
  assert.equal(Object.hasOwn(persona.config, 'text'), false);
});

test('local/admin tool restrictions and existing compaction budgets stay intact', () => {
  assert.deepEqual(preset.map((row) => row.id), [
    'persona', 'tool-web', 'qq-tool-restrict', 'memosync', 'compaction',
  ]);
  assert.deepEqual(preset.find((row) => row.id === 'tool-web').config, { search: false, fetch: false });
  assert.equal(preset.find((row) => row.id === 'qq-tool-restrict').name, './qq-tool-restrict.mjs');
  const compaction = preset.find((row) => row.id === 'compaction');
  assert.deepEqual(compaction.isolate, { compaction: true, toolResultPruner: true });
  assert.deepEqual(compaction.config.find((row) => row.id === 'tool-result-pruner').config, {
    thresholdChars: 16000, headChars: 12000, tailChars: 1500,
  });
  for (const text of ['你没有本地工具', '群友没有管理权限', 'API 令牌', '角色由桥接注入']) {
    assert.ok(prefix.includes(text), `missing safety rule: ${text}`);
  }
});

test('snapshots are optional, partial snapshots require reading, and watermarks are not message IDs', () => {
  assert.match(prefix, /可能附带【本次消息快照】/);
  assert.match(prefix, /partial=true[^。]*继续读取/);
  assert.match(prefix, /readThroughSeq 是桥接本地的 seq，不是 QQ messageId/);
  assert.match(prefix, /没有水位[^。]*省略 throughSeq/);
  assert.match(prefix, /首次进入会话、角色变化[^。]*qq_get_prompt/);
});

test('prompt summary never substitutes for the complete role on entry or role changes', () => {
  for (const rule of [
    '首次用 qq_get_prompt(view="full")', '角色变化用 qq_get_prompt(sections=["role"])',
    '默认 summary 只有角色名与精简状态，不含完整角色卡', '需要其他信息时按需选 sections',
  ]) assert.ok(prefix.includes(rule), 'missing prompt view instruction: ' + rule);
  const source = fs.readFileSync(new URL('../src/social-v2.js', import.meta.url), 'utf8');
  assert.ok(source.includes('请先调用 qq_get_prompt(view="full") 查看完整角色卡'));
  assert.ok(source.includes('完整角色卡：qq_get_prompt(sections=["role"])'));
});

test('P-Opt3 static protocol has one authority and is inlined only in generated output', () => {
  assert.ok(prefix.includes('{{QQ_WAKE_STATIC_RULES}}'), 'source should contain the build-time marker');
  assert.ok(!deployedPrefix.includes('{{QQ_WAKE_STATIC_RULES}}'), 'generated persona must not leak the marker');
  assert.ok(deployedPrefix.includes(QQ_WAKE_STATIC_RULES.trim()));
  for (const text of ['【工具调用格式】', '【参与与表达】', '【首答与收尾】', '【待办承诺】', '不需要先调 qq_wait_for_messages', 'qq_task_done']) {
    assert.ok(QQ_WAKE_STATIC_RULES.includes(text), `missing static rule: ${text}`);
  }
  assert.ok(QQ_WAKE_STATIC_RULES.length < 1500, 'static block must be a concise reference, not another persona');
});

test('quoted inbound messages are explained as readable context, not opaque placeholders', () => {
  for (const text of [
    '【读别人发来的引用消息】', '`[引用 X：Y]`', 'text 字段', 'plain 字段',
    'quoteTargetIsSelf: true', 'qq_get_message_detail', '不要凭空猜',
  ]) assert.ok(prefix.includes(text), `missing quote-reading rule: ${text}`);
});

test('one closing action acknowledges the read watermark without a mandatory wait', () => {
  assert.match(prefix, /qq_mark_read\(throughSeq=/);
  assert.match(prefix, /qq_set_wake_config\(config=[^)]*throughSeq=/);
  assert.match(prefix, /不需先 mark_read/);
  assert.match(prefix, /【收尾只需一个动作】/);
  assert.match(prefix, /回复前短静默与等下文只服务于把话说完，不是收尾前置步骤/);
  assert.doesNotMatch(prefix, /观察超时无人说话/);
  assert.doesNotMatch(prefix, /如果正在对话中，先等观察窗口/);
  assert.match(prefix, /自然告别或直接收尾，不需要先等观察窗口/);
  assert.doesNotMatch(prefix, /preSleepWaitRemainingMs/);
  assert.doesNotMatch(prefix, /若你参与回复[^。]*重新观察/);
  // 旧版要求收尾前 300 秒观察；现版禁止长等待、直接收尾 + replyCheck 自动唤醒兜底。
  assert.match(prefix, /timeoutMs 只许填这两个值/);
  assert.match(prefix, /最长只到 60000/);
  assert.match(prefix, /不要把睡前观察放到首答前/);
});

test('pre-reply quiet checks and waiting for replies are separate from closing', () => {
  assert.match(prefix, /先理解并处理当前消息/);
  assert.match(prefix, /【首答前】[^\n]*qq_wait_for_messages\(purpose="reply", quietMs=10000\)/);
  assert.match(prefix, /读取和思考花掉的时间也算，已安静足够就立即返回/);
  assert.match(prefix, /不要再重开一次普通长等待/);
  assert.match(prefix, /预算到但 quiet=false 不等于对方说完/);
  assert.match(prefix, /【等下文】[^\n]*purpose="messages", timeoutMs=60000, quietMs=10000~15000/);
  // 旧版要求回复后再等；现版禁止干等，交给 replyCheck 自动唤醒。
  assert.match(prefix, /发完消息不要自己调 wait 干等/);
  assert.match(prefix, /replyCheck/);
  assert.match(prefix, /短静默不算沉睡前观察/);
  assert.match(prefix, /不需要先做任何等待/);
});

test('wake sticker context is dynamic only and fixed strategy remains in the persona', () => {
  const socialSource = fs.readFileSync(new URL('../src/social-v2.js', import.meta.url), 'utf8');
  const wakeSource = socialSource.slice(socialSource.indexOf('export function buildWakePromptV2('));
  const stickerLine = wakeSource.slice(wakeSource.indexOf('const stickerLine ='), wakeSource.indexOf('const replyTiming ='));
  assert.ok(stickerLine.includes('stickerCfg.enabled !== false && stickerCfg.includeInPrompt !== false'));
  assert.ok(stickerLine.includes('buildStickerContext(D.stickerEntries, stickerCfg.promptMaxStickers ?? 8)'));
  assert.ok(!stickerLine.includes('buildStickerStrategyHint'));
  for (const text of [
    'desc、localNote/tags', '不确定先 qq_get_sticker_image 看图', '普通闲聊约 3~5 轮一张',
    '别刷屏', '每条只能一张，不能附带文字', '文字先单独 qq_send_message / qq_reply，再单独发表情',
    'replyToMessageId / atUserId（群聊）', '严肃/正式/敏感话题别硬塞',
    '不总用同一张', '别总拿表情作为唯一回复', '先看图再 qq_sticker_note',
  ]) assert.ok(prefix.includes(text), 'missing static sticker rule: ' + text);
});

test('compressed waiting rules keep turns concise without phone rules or mandatory waits', () => {
  const waitRules = prefix.split(String.fromCharCode(10)).find((line) => line.startsWith('【等、回与沉睡前观察】'));
  assert.ok(waitRules && waitRules.length < 1300, 'waiting rules should stay concise');
  for (const text of [
    '只有对方明显没说完', '新消息重算静默', 'timeoutMs 只是最长预算',
    '禁止 300 秒/300000 及其他长 wait',
    '30000（purpose="reply" 的最长预算）', '60000（明显没说完才等 messages）',
  ]) assert.ok(waitRules.includes(text), 'missing waiting rule: ' + text);
  assert.ok(!waitRules.includes('回复 → timeoutMs=30000 短等 → 收尾'));
  assert.ok(!prefix.includes('【手机发帖/评论'), 'obsolete phone block must be removed');
  assert.ok(!prefix.includes('phone_tap'), 'obsolete phone_tap reference must be removed');
  assert.ok(prefix.includes('throughSeq'), '1-step throughSeq closeout hint must be present');
  assert.ok(prefix.length <= 8000, `prefix should stay slim (<= 8000 chars), got ${prefix.length}`);
});

test('social autonomy and visual, forwarding, sticker and web capabilities remain described', () => {
  for (const text of [
    '【反 AI 味：拒绝有求必应】', '【保持主体性】', '【学习群友策略】',
    '【不要当群管家/主持人】', '普通闲聊默认 1 条，最多 2 条', '长篇豁免（v14）', '放开到最多 5~8 条', '不要用空格断句',
    '不会自动发送到 QQ', 'qq_get_message_images', 'qq_get_forward_msg', 'nestedForwardIds',
    'qq_send_poke', 'qq_list_stickers', 'qq_get_sticker_image', 'qq_send_sticker',
    'qq_collect_sticker', 'qq_sticker_note',
    'mcp__web-search-safe__web_search', 'mcp__web-search-safe__web_fetch',
  ]) assert.ok(prefix.includes(text), `missing capability rule: ${text}`);
  for (const stripped of ['qq_list_voices', 'qq_send_voice', 'qq_listen_audio', 'bili_search', 'mcp__basic-memory__']) {
    assert.equal(prefix.includes(stripped), false, `slim preset must not instruct stripped/disabled tool: ${stripped}`);
  }
});

test('autonomy limits and the observation escape hatch stay described', () => {
  // These rules were previously unguarded: deleting any of them left every test green.
  for (const text of [
    // 旧逃生口（结束语跳过 5 分钟等待）随强制观察一起废除；现版靠自动唤醒保证不漏消息。
    '「怕漏消息」是靠系统的自动唤醒解决的',
    // [SILENT] 是桥接的退出标记，误用会静默吞掉回复。
    '不要用 [SILENT]',
    // 记忆面
    '【记忆卫生】', 'qq_memory_append', 'qq_memory_query',
    // 黑话面
    '已确认黑话会随唤醒上下文注入', '不硬塞术语',
    // 频率上限
    '普通闲聊约 3~5 轮一张', '别刷屏', '每条只能一张，不能附带文字', '不要频繁拍',
    // 会话令牌是硬前置，漏传会被拒绝。
    '作为 token 参数传入',
    // 指定成员唤醒
    'triggers.speakerIds', '不凭记忆乱填',
  ]) assert.ok(prefix.includes(text), `missing rule: ${text}`);
});

test('Batch 1 P1-6: both preset prompts document Memory V2 auto-consolidation and zero disabled/blocked tools', () => {
  assert.ok(prefix.includes('后台 Memory V2'), 'qq-chat-v2 should explain background Memory V2 division');

  const geminiPreset = yaml.load(fs.readFileSync(
    new URL('../dsh/agent-presets/qq-chat-gemini/agent.cordis.yml', import.meta.url), 'utf8',
  ));
  const geminiPrefix = geminiPreset.find((row) => row.id === 'persona')?.config?.prefix ?? '';
  assert.ok(geminiPrefix.includes('后台 Memory V2'), 'qq-chat-gemini should explain background Memory V2 division');
  for (const forbidden of [
    'bili_search', 'bili_subtitle', 'bili_comments', 'bili_whoami',
    'bili_status', 'bili_reply', 'bili_run', 'bili_config', 'bili_login_start', 'bili_login_poll', 'bili_setup',
    'mcp__basic-memory-gemini__', 'mcp__basic-memory__', 'qq_listen_audio', 'qq_send_voice',
  ]) {
    assert.equal(geminiPrefix.includes(forbidden), false, `qq-chat-gemini must not instruct stripped/disabled tool ${forbidden}`);
    assert.equal(prefix.includes(forbidden), false, `qq-chat-v2 must not instruct stripped/disabled tool ${forbidden}`);
  }
  assert.equal(geminiPreset.some((r) => r.id === 'mcp-basic-memory-gemini'), false, 'qq-chat-gemini must drop disabled cmd.exe basic-memory entry');
  assert.equal(preset.some((r) => r.id === 'mcp-basic-memory-qq'), false, 'qq-chat-v2 must drop disabled cmd.exe basic-memory entry');
  assert.equal(geminiPrefix.includes('真女孩'), false, 'qq-chat-gemini should stay persona-neutral');
});

test('Batch 2 P1-2/P0-3/P2-2/P2-3: both preset memosync configs disable inbox writes, set facts suppression, and remove dead keys', () => {
  const bot1Memo = preset.find((row) => row.id === 'memosync')?.config ?? {};
  const geminiPreset = yaml.load(fs.readFileSync(
    new URL('../dsh/agent-presets/qq-chat-gemini/agent.cordis.yml', import.meta.url), 'utf8',
  ));
  const bot2Memo = geminiPreset.find((row) => row.id === 'memosync')?.config ?? {};
  for (const [name, memo] of [['qq-chat-v2', bot1Memo], ['qq-chat-gemini', bot2Memo]]) {
    assert.equal(memo.writeInbox, false, `${name} should disable inbox writes`);
    assert.equal(memo.longTermFactsSuppressScore, 4, `${name} should suppress redundant longterm on strong facts hit`);
    assert.equal(memo.longTermCountWhenFactsHit, 1, `${name} should cap longterm when weak facts hit`);
    assert.equal(Object.hasOwn(memo, 'recallLines'), false, `${name} should remove dead recallLines`);
    assert.equal(Object.hasOwn(memo, 'maxChars'), false, `${name} should remove dead maxChars`);
  }
  assert.equal(bot2Memo.longTermNotes, 'gemini-bond,gemini-diary', 'qq-chat-gemini should scan both gemini-bond and gemini-diary');
});

test('Batch 3: qq-chat-v2 keeps allowBili=false and scans qq-diary', () => {
  assert.equal(preset.find((row) => row.id === 'qq-tool-restrict')?.config?.allowBili, false);
  const bot1Memo = preset.find((row) => row.id === 'memosync')?.config ?? {};
  assert.equal(bot1Memo.longTermNotes, 'qq-bond,qq-diary', 'qq-chat-v2 should scan both qq-bond and qq-diary');
});

console.log(`reserved2 persona prefix: ${prefix.length} characters (not a model-token estimate)`);
