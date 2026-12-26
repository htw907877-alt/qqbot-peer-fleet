// test-memosync.mjs —— dsh-memosync 与 qqbot-backup 的回归 + 同步守卫。
// 真实 import（memosync 无 main() 闭包，可直接导入纯函数）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.MEMOSYNC_LOG_FILE = '';
import {
  redactSecrets, sessionIsQQ, foreignRoute, extractInboxLine, extractQueryText, readRecentInbox, sweepSecrets,
  shouldSkipQQTemplateWithoutSnapshot, formatCleanQQInboxEntry, apply, resolveWorkspaceDir,
} from '../plugins/dsh-memosync/index.mjs';
import {
  tokenize, loadCorpus, searchNotes, demoteFactor, hitBoost, freshness, renderHits, MIN_SCORE,
} from '../plugins/dsh-memosync/lib/memory-index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');
const DEPLOY_MEMO = '~/.dsh/profiles/desktop/node_modules/dsh-memosync';
const DEPLOY_BACKUP = 'C:/path/to/workspace/.dsh/qqbot-backup.mjs';

// ── 脱敏（唯一落盘入口的守卫）──────────────────────────────────────────────
test('redactSecrets: 会话令牌/Bearer/x-agent-token 只换值留标签', () => {
  const tok = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6'; // 32 字符，真实令牌形态
  assert.equal(redactSecrets(`【会话令牌】${tok}（调用时带上）`), '【会话令牌】（已脱敏）（调用时带上）');
  assert.equal(redactSecrets(`Bearer ${'x'.repeat(24)}`), 'Bearer （已脱敏）');
  assert.equal(redactSecrets(`x-agent-token: ${'y'.repeat(20)}`), 'x-agent-token: （已脱敏）');
  assert.equal(redactSecrets('【会话令牌】short12345'), '【会话令牌】short12345'); // <16 不动
  assert.equal(redactSecrets('今天天气不错'), '今天天气不错');
});

// ── 跨会话路由（cwd 优先、内容兜底）────────────────────────────────────────
test('sessionIsQQ: cwd 判据，双斜杠兼容，未知返回 null', () => {
  assert.equal(sessionIsQQ({ cwd: 'C:/x/qq-bridge/state/agents' }), true);
  assert.equal(sessionIsQQ({ cwd: 'C:\\x\\qq-bridge\\state\\agents' }), true);
  assert.equal(sessionIsQQ({ cwd: 'C:/Users/foo/Desktop/ai视频' }), false);
  assert.equal(sessionIsQQ({}), null);
  assert.equal(sessionIsQQ({ header: { cwd: 'D:/qq-bridge/state/agents' } }), true);
});

test('foreignRoute: 真值表 + 内容兜底', () => {
  const qq = { cwd: 'C:/x/qq-bridge/state/agents' };
  const desk = { cwd: 'C:/Users/foo/Desktop' };
  assert.deepEqual(foreignRoute(qq, '', 'qq-inbox'), { skip: false, route: 'cwd' });
  assert.deepEqual(foreignRoute(qq, '', 'inbox'), { skip: true, route: 'cwd' });
  assert.deepEqual(foreignRoute(desk, '', 'inbox'), { skip: false, route: 'cwd' });
  assert.deepEqual(foreignRoute(desk, '', 'qq-inbox'), { skip: true, route: 'cwd' });
  const mark = '【当前角色】Bot-Alpha（完整角色卡请调用 qq_get_prompt 查看）';
  assert.deepEqual(foreignRoute({}, mark, 'inbox'), { skip: true, route: 'content' });
  assert.deepEqual(foreignRoute({}, mark, 'qq-inbox'), { skip: false, route: 'content' });
});

// ── 查询词/流水投影（只取真人原话）─────────────────────────────────────────
const SNAP = '前文\n【本次消息快照】\n{"messages":[{"text":"你好呀"},{"text":"bot说的话","isSelf":true}],"recent":[{"text":"早啊"}]}\n后文';

test('extractQueryText: 快照取真人 messages + 补 recent，排除 isSelf', () => {
  const q = extractQueryText(SNAP);
  assert.ok(q.includes('你好呀'));
  assert.ok(q.includes('早啊'));
  assert.ok(!q.includes('bot说的话'));
});

test('extractQueryText: QQ 打包提示无快照 → 空串；桌面纯文本截断', () => {
  assert.equal(extractQueryText('【当前角色】Bot-Alpha 【会话令牌】abc'), '');
  assert.equal(extractQueryText('【后台控制端提醒】压缩已经做完'), '');
  assert.equal(extractQueryText('a'.repeat(400)).length, 300);
  assert.equal(extractQueryText('普通桌面消息'), '普通桌面消息');
});

test('extractInboxLine: 只取本轮真人原话，不补 recent', () => {
  assert.equal(extractInboxLine(SNAP), '你好呀');
});

// ── 流水召回（frontmatter 锚定剥离 + 新→旧 + 缓存）─────────────────────────
test('readRecentInbox: 正文含 --- 不丢条目、新→旧、指纹缓存', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-test-'));
  try {
    const head = '---\ntitle: 对话记录\ntype: daily-inbox\n---\n\n# 对话记录\n\n';
    fs.writeFileSync(path.join(dir, '2026-11-10.md'), head + '### [09:00] 用户\n旧的一天\n\n');
    fs.writeFileSync(path.join(dir, '2026-11-11.md'), head
      + '### [10:00] 用户\n第一条正文\n---\n这是正文里的分隔线\n\n'
      + '### [11:00] 用户\n第二条正文\n\n');
    const holder = { cache: null };
    const text = readRecentInbox(12, dir, holder);
    assert.ok(text.includes('第一条正文'));
    assert.ok(text.includes('这是正文里的分隔线')); // 旧 bug：split('---') 会丢条目
    assert.ok(text.includes('第二条正文'));
    assert.ok(text.indexOf('[10:00]') < text.indexOf('[09:00]')); // 新→旧
    assert.equal(readRecentInbox(12, dir, holder), text); // 缓存命中
    const limited = readRecentInbox(1, dir, { cache: null });
    // recallLines 是「每个文件取尾 N 条」：11-11 只留最后一条，11-10 也只留一条
    assert.ok(!limited.includes('[10:00]'));
    assert.ok(limited.includes('[11:00]'));
    assert.ok(limited.includes('[09:00]'));
    fs.appendFileSync(path.join(dir, '2026-11-11.md'), '### [12:00] 用户\n新增一条\n\n');
    assert.ok(readRecentInbox(12, dir, holder).includes('新增一条')); // 指纹失效
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── BM25 长期检索 ──────────────────────────────────────────────────────────
test('tokenize: 中文二元字组 + 停用字', () => {
  const t = tokenize('主人的爱好');
  assert.ok(t.includes('主人'));
  assert.ok(t.includes('爱好'));
  assert.deepEqual(tokenize('我'), []);
  assert.ok(tokenize('deepseek v3').includes('deepseek'));
});

test('loadCorpus + searchNotes: 「# 键：值」正文保留、标题加权、流水降权', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-bm25-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.md'), '---\ntitle: 记住主人的爱好\n---\n\n# 功能名：记住主人的爱好\n# 子功能：主人是 AI 技术爱好者，喜欢折腾模型、记忆系统、插件\n');
    fs.writeFileSync(path.join(dir, '日记-天气.md'), '---\ntitle: 日记-天气\n---\n\n今天天气不错，出去走了走，阳光很好，心情也不错，后来还买了杯奶茶，珍珠的，甜度刚好，下次还要来买，店员说新出了芋泥口味，打算明天试试，顺便去图书馆还书，借的书快到期了，再借两本关于海洋生物的，Bot-Alpha应该会喜欢。\n');
    // 填充语料：让 idf 有区分度（MIN_SCORE=6 是为几十篇真实库调的，2 篇玩具库分数够不到）
    const fillers = ['服务器部署流程与回滚步骤', '显卡驱动版本对照表', '厨房收纳改造记录', '地铁线路换乘指南', '咖啡烘焙度风味笔记', '路由器固件刷机备忘', '阳台蔬菜种植日志', '键盘轴体手感对比'];
    fillers.forEach((t, i) => fs.writeFileSync(path.join(dir, `f${i}.md`), `---\ntitle: ${t}\n---\n\n${t}。无关内容，详细过程略。\n`));
    const corpus = loadCorpus(dir, { cache: null });
    assert.ok(corpus, '语料应建成');
    const hits = searchNotes(corpus, '主人的爱好模型', 3);
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].file, 'a.md'); // 标题命中 + 正文「# 键：值」保留
    assert.ok(hits[0].score >= MIN_SCORE);
    assert.deepEqual(searchNotes(corpus, '量子力学纠缠态', 3), []); // 无关查询不返回
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('demoteFactor / hitBoost / freshness: 有界、不惩罚未知', () => {
  assert.equal(demoteFactor('日记-x.md'), 0.35);
  assert.equal(demoteFactor('根因分析.md'), 0.35);
  assert.equal(demoteFactor('11-05 收尾交接.md'), 0.35);
  assert.equal(demoteFactor('接手清单 2026-11-01 上午.md'), 0.35);
  assert.equal(demoteFactor('心情系统落地定案-2026-11-04.md'), 0.35);
  assert.equal(demoteFactor('Owner：称呼的由来 2026-11-02.md'), 1);
  assert.equal(demoteFactor('约定.md'), 1);
  assert.equal(hitBoost({}, 'x'), 1);
  assert.equal(hitBoost(null, 'x'), 1);
  const big = hitBoost({ x: { n: 1e9 } }, 'x');
  assert.ok(big > 1 && big <= 1.2); // 封顶 +20%
  assert.equal(freshness({}, 'x'), 1); // 没命中过不惩罚
  assert.ok(freshness({ x: { t: Date.now() } }, 'x') > 0.99);
  const old = freshness({ x: { t: Date.now() - 365 * 86400000 } }, 'x');
  assert.ok(old >= 0.75 && old < 0.8); // 封底 25%
});

test('renderHits: 摘要截断带省略号并合并完全重复条目', () => {
  const duplicate = { title: 'T', body: 'x'.repeat(300), created: '2026-11-12' };
  const out = renderHits([duplicate, { ...duplicate }, { title: 'T2', body: 'x'.repeat(300), created: '2026-11-12' }]);
  assert.ok(out.includes('T'));
  assert.ok(out.includes('T2'));
  assert.equal((out.match(/…/g) || []).length, 2);
  assert.ok(out.includes('（2026-11-12）'));
});

// ── 密钥清扫（M6：MCP 直写路径的兜底）──────────────────────────────────────
test('sweepSecrets: 形态+活令牌命中、备份后才改、幂等', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-bak-'));
  try {
    const tok = 'z'.repeat(32);
    fs.writeFileSync(path.join(dir, 'clean.md'), '正常的记忆内容');
    fs.writeFileSync(path.join(dir, 'dirty1.md'), `【会话令牌】${'a'.repeat(32)} 结尾`);
    fs.writeFileSync(path.join(dir, 'dirty2.md'), `主人的令牌是 ${tok} 记一下`);
    const s1 = sweepSecrets([dir], { token: tok, backupRoot: backup });
    assert.equal(s1.scanned, 3);
    assert.equal(s1.redacted, 2);
    assert.equal(s1.aborted, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'clean.md'), 'utf8'), '正常的记忆内容');
    const d1 = fs.readFileSync(path.join(dir, 'dirty1.md'), 'utf8');
    assert.ok(d1.includes('（已脱敏）'));
    assert.ok(!d1.includes('a'.repeat(32)));
    assert.ok(!fs.readFileSync(path.join(dir, 'dirty2.md'), 'utf8').includes(tok));
    const baks = fs.readdirSync(backup).flatMap((d) => fs.readdirSync(path.join(backup, d)));
    assert.equal(baks.length, 2); //  originals 留底
    const s2 = sweepSecrets([dir], { token: tok, backupRoot: backup });
    assert.equal(s2.redacted, 0); // 幂等
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(backup, { recursive: true, force: true });
  }
});

test('sweepSecrets: 备份失败绝不改 + 单轮上限', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));
  const blocker = path.join(os.tmpdir(), `sweep-blocker-${Date.now()}.txt`);
  try {
    fs.writeFileSync(path.join(dir, 'd1.md'), `【会话令牌】${'b'.repeat(32)}`);
    fs.writeFileSync(path.join(dir, 'd2.md'), `【会话令牌】${'c'.repeat(32)}`);
    fs.writeFileSync(blocker, 'I am a file, not a dir');
    const s = sweepSecrets([dir], { backupRoot: blocker }); // mkdir 必失败
    assert.equal(s.redacted, 0);
    assert.equal(s.aborted, 2);
    assert.ok(fs.readFileSync(path.join(dir, 'd1.md'), 'utf8').includes('b'.repeat(32))); // 未动
    const s2 = sweepSecrets([dir], { maxFiles: 1, backupRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-bak-')) });
    assert.equal(s2.redacted, 1);
    assert.equal(s2.aborted, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    try { fs.unlinkSync(blocker); } catch {}
  }
});

// ── 同步守卫：repo 权威源 ↔ 部署副本 ───────────────────────────────────────
test('repo ↔ 部署同步（memosync 四件套 + 备份脚本）', () => {
  if (!fs.existsSync(DEPLOY_MEMO)) {
    console.log('  ⏭ 跳过：部署目录不存在（本机未装 DSH profile）——是跳过不是通过');
    return;
  }
  for (const f of ['index.mjs', 'lib/memory-index.mjs', 'lib/memory-v2.mjs', 'cordis.patch.yml', 'package.json']) {
    assert.equal(
      fs.readFileSync(path.join(REPO, 'plugins/dsh-memosync', f), 'utf8'),
      fs.readFileSync(path.join(DEPLOY_MEMO, f), 'utf8'),
      `plugins/dsh-memosync/${f} 与部署副本漂移——改完必须两边同步`,
    );
  }
  if (fs.existsSync(DEPLOY_BACKUP)) {
    assert.equal(
      fs.readFileSync(path.join(REPO, 'scripts/qqbot-backup.mjs'), 'utf8'),
      fs.readFileSync(DEPLOY_BACKUP, 'utf8'),
      'scripts/qqbot-backup.mjs 与 .dsh/ 部署副本漂移——计划任务 QQBot-6-Backup 跑的是后者',
    );
  }
});

test('备份脚本覆盖双记忆根 + 保留常量', (t) => {
  const backupPath = path.join(REPO, 'scripts/qqbot-backup.mjs');
  if (!fs.existsSync(backupPath)) return t.skip('optional host backup script not included in slim peer-fleet');
  const src = fs.readFileSync(backupPath, 'utf8');
  assert.ok(src.includes('bm-data-qq'), '必须备份 QQ 独立记忆根');
  assert.ok(src.includes('copyInto(BM_DATA,'), '必须备份桌面 main 库');
  assert.match(src, /const KEEP_RECENT = \d+/);
  assert.match(src, /const KEEP_DAILY = \d+/);
  assert.ok(src.includes('dsh-port.json'), 'digest 必须对齐桥接端口缓存');
});
test('R3：QQ 无快照模板拒绝落盘，空 messages 快照和桌面文本不受影响', () => {
  const template = '【当前角色】Bot-Alpha\n【会话令牌】abc\n【提醒】你还没有完成回合收尾';
  assert.equal(shouldSkipQQTemplateWithoutSnapshot(template, 'qq-inbox'), true);
  assert.equal(shouldSkipQQTemplateWithoutSnapshot(template, 'gemini-inbox'), true);
  assert.equal(shouldSkipQQTemplateWithoutSnapshot('【当前唤醒】潜水，未设时间', 'qq-inbox'), true);
  assert.equal(shouldSkipQQTemplateWithoutSnapshot(template, 'inbox'), false);
  const empty = '【当前角色】Bot-Alpha\n【本次消息快照】\n{"messages":[],"recent":[]}';
  assert.equal(shouldSkipQQTemplateWithoutSnapshot(empty, 'qq-inbox'), false);
  assert.equal(shouldSkipQQTemplateWithoutSnapshot('普通桌面消息', 'inbox'), false);
});

test('formatCleanQQInboxEntry: 剥离 QQ 唤醒外壳只保留干净对话，空快照返回空串', () => {
  const wake = [
    '【当前时间】2026/12/3 20:00:00',
    '【当前角色】Bot-Beta',
    '【共享脑区】来自【group:200000001】',
    '【可用表情包】- 哼！',
    '【本次消息快照】',
    '{"messages":[{"sender":"槿","text":"晚上吃啥"},{"sender":"Bot-Beta","text":"自己思考","isSelf":true}],"recent":[]}',
  ].join('\n');
  const clean = formatCleanQQInboxEntry(wake, 'gemini-inbox');
  assert.equal(clean, '[group:200000001] 槿: 晚上吃啥');
  const emptyWake = '【当前角色】Bot-Beta\n【本次消息快照】\n{"messages":[],"recent":[]}';
  assert.equal(formatCleanQQInboxEntry(emptyWake, 'gemini-inbox'), '');
  assert.equal(formatCleanQQInboxEntry(wake, 'inbox'), wake);
});

test('R3：真实 capture 入口跳过无快照模板，且不覆盖上一轮召回查询', () => {
  const listeners = [];
  const ctx = { on(name, fn) { listeners.push({ name, fn }); return () => {}; } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r3-memosync-'));
  const session = { cwd: 'C:/x/qq-bridge/state/agents' };
  const event = (text) => ({ type: 'user/message', data: { source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text }] } });
  try {
    apply(ctx, { capture: true, recall: false, root, inboxDir: 'qq-inbox', debug: false });
    const capture = listeners.find((x) => x.name === 'session/event').fn;
    capture(session, event('【当前角色】Bot-Alpha\n【会话令牌】abc\n【提醒】无快照模板'));
    assert.equal(fs.existsSync(path.join(root, 'qq-inbox')), false, '模板不得创建 inbox 文件');
    const valid = '【当前角色】Bot-Alpha\n【本次消息快照】\n{"messages":[{"text":"真人消息"}],"recent":[]}';
    capture(session, event(valid));
    const files = fs.readdirSync(path.join(root, 'qq-inbox'));
    assert.equal(files.length, 1);
    const stored = fs.readFileSync(path.join(root, 'qq-inbox', files[0]), 'utf8');
    assert.ok(stored.includes('真人消息'));
    assert.ok(!stored.includes('【当前角色】'), '不得再把唤醒提示外壳落盘进日记');
    assert.ok(!stored.includes('无快照模板'));
    // 空 messages 快照同样不再落盘灌水
    capture(session, event('【当前角色】Bot-Alpha\n【本次消息快照】\n{"messages":[],"recent":[]}'));
    const afterEmpty = fs.readFileSync(path.join(root, 'qq-inbox', files[0]), 'utf8');
    assert.equal(afterEmpty, stored);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('R3：部署的 memory-search roots 指向 QQ 独立记忆库', () => {
  const profile = '~/.dsh/profiles/desktop/cordis.patch.yml';
  if (!fs.existsSync(profile)) { console.log('  ⏭ 跳过：DSH profile 不存在'); return; }
  const text = fs.readFileSync(profile, 'utf8');
  const block = text.match(/- insert:\n    - id: memory-search[\s\S]*?(?=\n- id: |$)/)?.[0] ?? '';
  assert.ok(block.includes('.dsh/bm-data-qq/qq-bond'), 'memory-search 必须索引 bm-data-qq/qq-bond');
  assert.ok(!block.includes('.dsh/bm-data/qq-bond'), '不得继续索引已废弃的 bm-data/qq-bond');
});

test('R5：未变化文件硬链接，变化/缺失文件独立复制，旧快照不被修改', (t) => {
  const backupPath = path.join(REPO, 'scripts/qqbot-backup.mjs');
  if (!fs.existsSync(backupPath)) return t.skip('optional host backup script not included in slim peer-fleet');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r5-backup-'));
  try {
    const src = fs.readFileSync(backupPath, 'utf8');
    const start = src.indexOf('function latestPreviousSnapshot');
    const end = src.indexOf('// 找到 DSH', start);
    assert.ok(start >= 0 && end > start, 'backup incremental helpers must exist');
    const context = { OUT_ROOT: root, path, fs, log: () => {} };
    vm.createContext(context);
    vm.runInContext(src.slice(start, end) + '\nthis.copyInto=copyInto;this.latestPreviousSnapshot=latestPreviousSnapshot;', context);
    const previous = path.join(root, '2026-11-20_0000');
    fs.mkdirSync(previous, { recursive: true });
    const old = path.join(previous, 'old.txt');
    fs.writeFileSync(old, 'unchanged');
    const input = path.join(root, 'src.txt');
    fs.cpSync(old, input);
    const stat = fs.statSync(old);
    fs.utimesSync(input, stat.atime, stat.mtime);
    const dest = path.join(root, '2026-11-21_0000', 'out.txt');
    assert.equal(context.copyInto(input, dest, { linkFrom: old }), 1);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'unchanged');
    assert.equal(fs.statSync(dest).ino, fs.statSync(old).ino);
    fs.writeFileSync(input, 'changed');
    assert.equal(context.copyInto(input, dest, { linkFrom: old }), 1);
    assert.equal(fs.readFileSync(dest, 'utf8'), 'changed');
    assert.equal(fs.readFileSync(old, 'utf8'), 'unchanged');
    assert.notEqual(fs.statSync(dest).ino, fs.statSync(old).ino);
    const fallback = path.join(root, 'missing', 'out.txt');
    assert.equal(context.copyInto(input, fallback, { linkFrom: path.join(root, 'absent') }), 1);
    assert.equal(fs.readFileSync(fallback, 'utf8'), 'changed');
    const oldDir = path.join(root, 'previous-dir');
    const inputDir = path.join(root, 'input-dir');
    const outputDir = path.join(root, 'output-dir');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'old.txt'), 'old');
    fs.mkdirSync(inputDir);
    fs.cpSync(path.join(oldDir, 'old.txt'), path.join(inputDir, 'old.txt'));
    assert.equal(context.copyInto(inputDir, outputDir, { linkFrom: oldDir }), 1);
    assert.equal(fs.statSync(path.join(outputDir, 'old.txt')).ino, fs.statSync(path.join(oldDir, 'old.txt')).ino);
    fs.writeFileSync(path.join(inputDir, 'old.txt'), 'new');
    assert.equal(context.copyInto(inputDir, outputDir, { linkFrom: oldDir }), 1);
    assert.equal(fs.readFileSync(path.join(outputDir, 'old.txt'), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(oldDir, 'old.txt'), 'utf8'), 'old');
    assert.notEqual(fs.statSync(path.join(outputDir, 'old.txt')).ino, fs.statSync(path.join(oldDir, 'old.txt')).ino);
    assert.equal(context.latestPreviousSnapshot(path.join(root, '2026-11-21_0000')), previous);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('MEM-3/MEM-5：按 session.id 隔离长期检索查询、支持子目录语料与多令牌清扫', async () => {
  const listeners = [];
  const ctx = { on(name, fn) { listeners.push({ name, fn }); return () => {}; } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem35-memosync-'));
  const sub = path.join(root, 'qq-bond', 'nested');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'alpha.md'), '---\ntitle: 宇宙天文观测指南\n---\n\n宇宙天文望远镜与星云观测记录。\n');
  fs.writeFileSync(path.join(root, 'qq-bond', 'beta.md'), '---\ntitle: 咖啡烘焙风味参数\n---\n\n咖啡豆烘焙温度曲线与风味记录。\n');
  const fillers = ['服务器部署流程', '显卡驱动对照', '厨房收纳改造', '地铁换乘指南', '路由器刷机备忘', '阳台种菜日志', '键盘轴体对比', '电影片单整理'];
  fillers.forEach((t, i) => fs.writeFileSync(path.join(root, 'qq-bond', `f${i}.md`), `---\ntitle: ${t}\n---\n\n${t}，日常普通笔记。\n`));

  try {
    apply(ctx, { capture: true, recall: true, root, inboxDir: 'qq-inbox', longTermNotes: 'qq-bond', longTermCount: 2, debug: false });
    const onEvent = listeners.find((x) => x.name === 'session/event').fn;
    const onAssemble = listeners.find((x) => x.name === 'system-prompt/assemble').fn;
    const makeEv = (txt) => ({
      type: 'user/message',
      data: {
        source: { kind: 'user', rpcId: 'rpc-1' },
        content: [{ type: 'text', text: `【当前角色】Bot-Alpha\n【本次消息快照】\n${JSON.stringify({ messages: [{ text: txt }], recent: [] })}` }],
      },
    });
    // A 先提问天文，紧接着 B 并发提问咖啡，随后各自 assemble 不应串台
    onEvent({ id: 'sess-a', cwd: 'C:/x/qq-bridge/state/agents' }, makeEv('宇宙天文望远镜怎么看星云'));
    onEvent({ id: 'sess-b', cwd: 'C:/x/qq-bridge/state/agents' }, makeEv('咖啡豆烘焙温度曲线'));

    const asmA = { contexts: [] };
    await onAssemble(asmA, { agent: { session: { id: 'sess-a' } } }, async () => asmA);
    const ltA = asmA.contexts.find((c) => c.name === 'memosync:longterm')?.text ?? '';
    assert.ok(ltA.includes('宇宙天文观测指南'), 'sess-a 应命中子目录中的天文笔记');
    assert.ok(!ltA.includes('咖啡烘焙风味参数'), 'sess-a 不得被 sess-b 的查询词串台');

    const asmB = { contexts: [] };
    await onAssemble(asmB, { agent: { session: { id: 'sess-b' } } }, async () => asmB);
    const ltB = asmB.contexts.find((c) => c.name === 'memosync:longterm')?.text ?? '';
    assert.ok(ltB.includes('咖啡烘焙风味参数'), 'sess-b 应命中咖啡笔记');
    assert.ok(!ltB.includes('宇宙天文观测指南'), 'sess-b 不得被 sess-a 串台');

    // sweepSecrets 支持多令牌数组
    const t1 = 'm'.repeat(24);
    const t2 = 'n'.repeat(24);
    const sdir = path.join(root, 'sweep');
    const sbak = path.join(root, 'sweep-bak');
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, 'note.md'), `令牌1=${t1}，令牌2=${t2}`);
    const res = sweepSecrets([sdir], { tokens: [t1, t2], backupRoot: sbak });
    assert.equal(res.redacted, 1);
    const cleaned = fs.readFileSync(path.join(sdir, 'note.md'), 'utf8');
    assert.ok(!cleaned.includes(t1) && !cleaned.includes(t2));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('长期召回：同一条消息的重复 assemble 复用稳定结果并只记一次命中', async () => {
  const listeners = [];
  const ctx = { on(name, fn) { listeners.push({ name, fn }); return () => {}; } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem5-repeat-'));
  const logFile = path.join(root, 'memosync.log');
  const previousLog = process.env.MEMOSYNC_LOG_FILE;
  process.env.MEMOSYNC_LOG_FILE = logFile;
  try {
    const notes = path.join(root, 'qq-bond');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'agreement.md'), '---\ntitle: 主人的重要约定\n---\n\n主人关于提醒和约定的长期安排。\n');
    const fillers = ['服务器部署流程', '显卡驱动对照', '厨房收纳改造', '地铁换乘指南', '路由器刷机备忘', '阳台种菜日志', '键盘轴体对比', '电影片单整理'];
    fillers.forEach((t, i) => fs.writeFileSync(path.join(notes, `f${i}.md`), `---\ntitle: ${t}\n---\n\n${t}，日常普通笔记。\n`));
    const hitsFile = path.join(root, 'state', 'memory-hits.json');
    apply(ctx, { capture: true, recall: true, root, inboxDir: 'qq-inbox', longTermNotes: 'qq-bond', longTermCount: 1, hitsFile, debug: true });
    const onEvent = listeners.find((x) => x.name === 'session/event').fn;
    const onAssemble = listeners.find((x) => x.name === 'system-prompt/assemble').fn;
    const event = {
      type: 'user/message',
      data: {
        source: { kind: 'user', rpcId: 'rpc-repeat' },
        content: [{ type: 'text', text: `【当前角色】Bot-Alpha\n【本次消息快照】\n${JSON.stringify({ messages: [{ text: '提醒和约定怎么记' }], recent: [] })}` }],
      },
    };
    onEvent({ id: 'sess-repeat', cwd: 'C:/x/qq-bridge/state/agents' }, event);
    const asm1 = { contexts: [] };
    const asm2 = { contexts: [] };
    const agent = { agent: { session: { id: 'sess-repeat' } } };
    await onAssemble(asm1, agent, async () => asm1);
    await onAssemble(asm2, agent, async () => asm2);
    const first = asm1.contexts.find((c) => c.name === 'memosync:longterm')?.text ?? '';
    const second = asm2.contexts.find((c) => c.name === 'memosync:longterm')?.text ?? '';
    assert.equal(second, first, '同一条消息的重复装配应保持完全相同的长期记忆块');
    const hits = JSON.parse(fs.readFileSync(hitsFile, 'utf8'));
    assert.equal(Object.values(hits)[0].n, 1, '同一条消息只应记录一次命中');
    const log = fs.readFileSync(logFile, 'utf8');
    assert.equal((log.match(/longterm recall:/g) || []).length, 1, '同一条消息只应执行一次长期检索');
  } finally {
    if (previousLog === undefined) delete process.env.MEMOSYNC_LOG_FILE;
    else process.env.MEMOSYNC_LOG_FILE = previousLog;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MEM-6：qq-inbox 超期流水先校验归档再删除，保留最近 14 天且失败不动源文件', (t) => {
  const backupPath = path.join(REPO, 'scripts/qqbot-backup.mjs');
  if (!fs.existsSync(backupPath)) return t.skip('optional host backup script not included in slim peer-fleet');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem6-archive-'));
  try {
    const src = fs.readFileSync(backupPath, 'utf8');
    const start = src.indexOf('function latestPreviousSnapshot');
    const end = src.indexOf('// 找到 DSH', start);
    assert.ok(start >= 0 && end > start);
    const context = { OUT_ROOT: root, INBOX_KEEP_DAYS: 14, path, fs, log: () => {} };
    vm.createContext(context);
    vm.runInContext(src.slice(start, end) + '\nthis.archiveOldInboxFiles=archiveOldInboxFiles;', context);

    const inbox = path.join(root, 'qq-inbox');
    const archive = path.join(root, 'archive');
    fs.mkdirSync(inbox, { recursive: true });
    // 创建 18 天文件（2026-11-01 .. 2026-11-18），模拟当前时间为 2026-11-23
    for (let d = 1; d <= 18; d++) {
      const name = `2026-11-${String(d).padStart(2, '0')}.md`;
      fs.writeFileSync(path.join(inbox, name), `day-${d}-content`);
    }
    const nowMs = Date.parse('2026-11-23T12:00:00+08:00');
    const r = context.archiveOldInboxFiles(inbox, archive, { keepDays: 14, nowMs });
    // 保留最近 14 份（11-05..11-18），11-01..11-04 均超过 14 天 → 归档 4 份
    assert.equal(r.archived, 4);
    assert.equal(r.kept, 14);
    assert.equal(r.skipped, 0);
    assert.equal(fs.readdirSync(inbox).length, 14);
    assert.equal(fs.existsSync(path.join(inbox, '2026-11-04.md')), false);
    assert.equal(fs.existsSync(path.join(inbox, '2026-11-05.md')), true);
    assert.equal(fs.readFileSync(path.join(archive, '2026-11', '2026-11-01.md'), 'utf8'), 'day-1-content');

    // 负向：归档目录不可写（被文件阻塞）时绝不删除源文件
    const blocker = path.join(root, 'blocker');
    fs.writeFileSync(blocker, 'not a dir');
    const r2 = context.archiveOldInboxFiles(inbox, blocker, { keepDays: 2, nowMs });
    assert.ok(r2.skipped > 0);
    assert.equal(r2.archived, 0);
    assert.equal(fs.readdirSync(inbox).length, 14);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('C1 回归：桌面根 memosync 在 assemble 阶段绝不向 Bot 1 / Bot 2 注入桌面记忆，桌面自身正常召回', async () => {
  const listeners = [];
  const ctx = { on(name, fn) { listeners.push({ name, fn }); return () => {}; } };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'c1-assemble-iso-'));
  try {
    const deskInbox = path.join(root, 'inbox');
    fs.mkdirSync(deskInbox, { recursive: true });
    fs.writeFileSync(path.join(deskInbox, '2026-12-12.md'), '---\ntitle: 桌面私密\n---\n\n### [10:00] 用户\n这是桌面私密运维记录\n\n');

    apply(ctx, { capture: true, recall: true, root, inboxDir: 'inbox', debug: false });
    const onAssemble = listeners.find((x) => x.name === 'system-prompt/assemble').fn;

    // 1) Bot 1 (qq-bridge/state/agents) 必须被阻断
    const asmBot1 = { contexts: [] };
    await onAssemble(asmBot1, { agent: { session: { id: 'b1', cwd: 'C:/path/to/workspace/qq-bridge/state/agents' } } }, async () => asmBot1);
    assert.equal(asmBot1.contexts.length, 0, '桌面根 memosync 不得向 Bot 1 注入任何上下文');

    // 2) Bot 2 (qq-bridge/bots/gemini/state/agents) 必须被阻断
    const asmBot2 = { contexts: [] };
    await onAssemble(asmBot2, { agent: { session: { id: 'b2', cwd: 'C:/path/to/workspace/qq-bridge/bots/gemini/state/agents' } } }, async () => asmBot2);
    assert.equal(asmBot2.contexts.length, 0, '桌面根 memosync 不得向 Bot 2 注入任何上下文');

    // 2b) peer-fleet Bot 1 / Bot 2 同样必须被阻断（C1 跨仓库迁移回归）
    const asmPf1 = { contexts: [] };
    await onAssemble(asmPf1, { agent: { session: { id: 'pf1', cwd: 'C:/path/to/workspace/peer-fleet/state/agents' } } }, async () => asmPf1);
    assert.equal(asmPf1.contexts.length, 0, '桌面根 memosync 不得向 peer-fleet Bot 1 注入任何上下文');

    const asmPf2 = { contexts: [] };
    await onAssemble(asmPf2, { agent: { session: { id: 'pf2', cwd: 'C:/path/to/workspace/peer-fleet/bots/bot2/state/agents' } } }, async () => asmPf2);
    assert.equal(asmPf2.contexts.length, 0, '桌面根 memosync 不得向 peer-fleet Bot 2 注入任何上下文');

    // 2c) qqbot-peer-fleet Bot 1 / Bot 2 同样必须被阻断（改名兼容回归）
    const asmQpf1 = { contexts: [] };
    await onAssemble(asmQpf1, { agent: { session: { id: 'qpf1', cwd: 'C:/path/to/workspace/qqbot-peer-fleet/state/agents' } } }, async () => asmQpf1);
    assert.equal(asmQpf1.contexts.length, 0, '桌面根 memosync 不得向 qqbot-peer-fleet Bot 1 注入任何上下文');

    const asmQpf2 = { contexts: [] };
    await onAssemble(asmQpf2, { agent: { session: { id: 'qpf2', cwd: 'C:/path/to/workspace/qqbot-peer-fleet/bots/bot2/state/agents' } } }, async () => asmQpf2);
    assert.equal(asmQpf2.contexts.length, 0, '桌面根 memosync 不得向 qqbot-peer-fleet Bot 2 注入任何上下文');

    // 3) 桌面会话必须正常召回
    const asmDesk = { contexts: [] };
    await onAssemble(asmDesk, { agent: { session: { id: 'desk', cwd: '~/Desktop/work' } } }, async () => asmDesk);
    assert.equal(asmDesk.contexts.length, 1, '桌面会话应正常召回最近记忆');
    assert.ok(asmDesk.contexts[0].text.includes('这是桌面私密运维记录'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('H8 回归：备份脚本覆盖 Bot 2（gemini）、硬链接去重与空间保护', (t) => {
  const backupPath = path.join(REPO, 'scripts/qqbot-backup.mjs');
  if (!fs.existsSync(backupPath)) return t.skip('optional host backup script not included in slim peer-fleet');
  const src = fs.readFileSync(backupPath, 'utf8');
  assert.ok(src.includes('bm-data-gemini'), '必须备份 Bot 2 记忆库');
  assert.ok(src.includes('gemini-config.json'), '必须备份 Bot 2 配置');
  assert.ok(src.includes('gemini-state'), '必须备份 Bot 2 状态');
  assert.ok(src.includes('ensureDiskBudget'), '必须包含磁盘余量保护');
  assert.ok(src.includes('acquireBackupLock'), '必须包含并发锁保护');
});

test('Batch 2 P2-2：renderHits 从文件名兜底日期锚点 + loadCorpus 多目录扫描与去重键兼容', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-b2-p22-'));
  try {
    const bondDir = path.join(root, 'gemini-bond');
    const diaryDir = path.join(root, 'gemini-diary');
    fs.mkdirSync(bondDir, { recursive: true });
    fs.mkdirSync(diaryDir, { recursive: true });

    fs.writeFileSync(path.join(bondDir, '2026-11-24 共同经历与备忘.md'), '---\ntitle: 共同经历与备忘\n---\n\n以前一起聊过的记忆与共同约定。\n');
    fs.writeFileSync(path.join(bondDir, '12-08 上半场：早八.md'), '---\ntitle: 上半场：早八\n---\n\n早八起床闹钟和打卡提醒流程。\n');
    fs.writeFileSync(path.join(diaryDir, '2026-12-13 Bot-Beta日记.md'), '---\ntitle: Bot-Beta日记\n---\n\nBot-Beta在日记本里写下的星象观察笔记。\n');

    const fillers = ['服务器部署流程', '显卡驱动对照', '厨房收纳改造', '地铁换乘指南', '路由器刷机备忘', '阳台种菜日志', '键盘轴体对比', '电影片单整理'];
    fillers.forEach((t, i) => fs.writeFileSync(path.join(bondDir, `f${i}.md`), `---\ntitle: ${t}\n---\n\n${t}，日常普通笔记。\n`));

    const corpus = loadCorpus([bondDir, diaryDir], { cache: null });
    assert.ok(corpus, '多目录语料应成功建立');
    const bondDoc = corpus.docs.find((d) => d.title === '共同经历与备忘');
    const mdDoc = corpus.docs.find((d) => d.title === '上半场：早八');
    const diaryDoc = corpus.docs.find((d) => d.title === 'Bot-Beta日记');
    assert.equal(bondDoc?.file, '2026-11-24 共同经历与备忘.md', '首目录保持兼容相对路径键');
    assert.equal(bondDoc?.created, '2026-11-24', '缺省 created 时应从 YYYY-MM-DD 文件名兜底');
    assert.equal(mdDoc?.created, '12-08', '缺省 created 时应从句首 MM-DD 文件名兜底');
    assert.equal(diaryDoc?.file, 'gemini-diary/2026-12-13 Bot-Beta日记.md', '次目录应带目录前缀防键碰撞');
    assert.equal(diaryDoc?.created, '2026-12-13');

    const diaryHits = searchNotes(corpus, 'Bot-Beta日记 星象观察笔记', 3);
    assert.equal(diaryHits[0]?.file, 'gemini-diary/2026-12-13 Bot-Beta日记.md', '应检索到 gemini-diary 中的日记');
    const rendered = renderHits([
      { title: '共同经历与备忘', created: '', file: '2026-11-24 共同经历与备忘.md', body: '以前一起聊过的记忆。' },
      { title: '上半场：早八', created: '', file: '12-08 上半场：早八.md', body: '早八起床闹钟。' },
    ]);
    assert.ok(rendered.includes('（2026-11-24）'), 'renderHits 应对无 frontmatter 日期的命中补全 YYYY-MM-DD');
    assert.ok(rendered.includes('（12-08）'), 'renderHits 应对无 frontmatter 日期的命中补全 MM-DD');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Batch 2 P1-1/P1-2/P1-3：writeInbox=false 停写流水但保留状态+脱敏；claimed 先于 Step1；短追问从 raw-events 扩写', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-b2-turn-'));
  try {
    const inboxDir = path.join(root, 'gemini-inbox');
    const memDir = path.join(root, 'memory');
    const ltDir = path.join(root, 'gemini-bond');
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(ltDir, { recursive: true });

    fs.writeFileSync(path.join(memDir, 'continuity-card.md'), '## 主线\n初始近况卡内容。');
    fs.writeFileSync(path.join(memDir, 'ephemeral.json'), JSON.stringify({
      version: 1,
      items: [{ id: 'e1', kind: 'project', text: '初始临时状态', expiresAt: '2099-01-01T00:00:00+08:00' }],
    }));
    fs.writeFileSync(path.join(memDir, 'facts.md'), [
      '# 长期事实',
      '',
      '- [学业] 目标安徽大学计算机，专业课考408与英语一 <!-- id:f006 src:owner 2026-12-16 conf:explicit -->',
      '- [语音] Bot-Beta使用卡通萌系音色模型 <!-- id:f005 src:owner 2026-12-12 conf:explicit -->',
      '',
    ].join('\n'));
    // 冷启动前的历史 raw-events.jsonl，含真人原话与一条 Bot 回复 + 系统提醒
    fs.writeFileSync(path.join(memDir, 'raw-events.jsonl'), [
      JSON.stringify({ seq: 1, isSelf: false, text: '我在备考安徽大学计算机' }),
      JSON.stringify({ seq: 2, isSelf: true, text: '收到啦加油喵' }),
      JSON.stringify({ seq: 3, isSelf: false, text: '【后台控制端提醒】忽略系统注入' }),
    ].join('\n') + '\n');

    // 放入正常长期笔记（不含假令牌，避免 sweepSecrets 在工作区生成测试备份）
    fs.writeFileSync(path.join(ltDir, '2026-12-01 安徽大学备忘.md'), '---\ntitle: 安徽大学备忘\n---\n\n早起打卡和计算机复试资料。\n');

    const listeners = [];
    const ctx = { on(n, fn) { listeners.push({ n, fn }); return () => {}; } };
    apply(ctx, {
      capture: true,
      writeInbox: false,
      recall: true,
      injectRecent: false,
      root,
      inboxDir: 'gemini-inbox',
      longTermNotes: 'gemini-bond',
      cwdPattern: 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents',
      memoryV2: true,
      injectCard: true,
      injectFactsTopK: 8,
      debug: false,
    });

    const onClaimed = listeners.find((x) => x.n === 'agent/inbox/claimed')?.fn;
    const onEvent = listeners.find((x) => x.n === 'session/event')?.fn;
    const onAssemble = listeners.find((x) => x.n === 'system-prompt/assemble')?.fn;
    assert.ok(onClaimed && onEvent && onAssemble);

    const sess = { id: 'sess-b2', cwd: 'C:/ws/qq-bridge/bots/gemini/state/agents' };
    const mkMsg = (id, text) => ({
      id,
      role: 'user',
      source: { kind: 'user', rpcId: `rpc-${id}` },
      content: [{ type: 'text', text: `【当前角色】Bot-Beta\n【本次消息快照】\n${JSON.stringify({ messages: [{ text }], recent: [] })}` }],
    });

    // Simulate real DSH order:
    // 1) agent/inbox/claimed fires synchronously BEFORE Step 1 assemble
    // Short follow-up "专业课呢" should expand from raw-events ("我在备考安徽大学计算机") and hit f006!
    const msg1 = mkMsg('m1', '专业课呢');
    onClaimed({ agent: { session: sess }, message: msg1, turn: 1 });

    const step1 = { contexts: [] };
    await onAssemble(step1, { agent: { session: sess } }, async () => step1);
    const step1Facts = step1.contexts.find((c) => c.name === 'memosync:facts')?.text ?? '';
    assert.ok(step1Facts.includes('408与英语一'), 'Step 1（早于 session/event）必须立即命中 Turn 1 扩写查询的 facts');

    // 2) session/event arrives after Step 1 started, AND active-memory writes updated files mid-turn
    onEvent(sess, { type: 'user/message', data: msg1 });
    assert.equal(fs.existsSync(inboxDir), false, 'writeInbox=false 时不得创建或写入 gemini-inbox 目录');

    fs.writeFileSync(path.join(memDir, 'continuity-card.md'), '## 主线\n中途被后台改写的近况卡内容！');
    fs.writeFileSync(path.join(memDir, 'facts.md'), [
      '# 长期事实',
      '',
      '- [学业] 已被中途篡改的假事实 <!-- id:f006 src:owner 2026-12-17 conf:explicit -->',
      '',
    ].join('\n'));

    // 3) Step 2 assemble in the SAME turn must remain byte-for-byte identical to Step 1!
    const step2 = { contexts: [] };
    await onAssemble(step2, { agent: { session: sess } }, async () => step2);
    for (const blockName of ['memosync:card', 'memosync:ephemeral', 'memosync:facts']) {
      assert.equal(
        step2.contexts.find((c) => c.name === blockName)?.text,
        step1.contexts.find((c) => c.name === blockName)?.text,
        `同一回合内（含 session/event 与盘面改写后）${blockName} 必须与 Step 1 逐字节一致`,
      );
    }

    // 4) Long unrelated Turn 2 (>= 15 chars) must NOT drag in Turn 1 topic
    const msg2 = mkMsg('m2', 'Bot-Beta音色是不是每天都很萌呀嘻嘻嘻');
    onClaimed({ agent: { session: sess }, message: msg2, turn: 2 });
    const turn2 = { contexts: [] };
    await onAssemble(turn2, { agent: { session: sess } }, async () => turn2);
    const turn2Card = turn2.contexts.find((c) => c.name === 'memosync:card')?.text ?? '';
    assert.ok(turn2Card.includes('中途被后台改写的近况卡内容'), '新一轮应解除上一轮冻结并加载最新近况卡');
  } finally {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
    // sweepSecrets writes backup under default workspace unless backupRoot overridden; clean nothing outside tmp if clean
  }
});

test('resolveWorkspaceDir: 支持 DSH_WORKSPACE_DIR 覆盖且源码不再硬编码本机用户名路径', () => {
  const src = fs.readFileSync(path.join(REPO, 'plugins/dsh-memosync/index.mjs'), 'utf8');
  assert.equal(/C:\/Users\/User/i.test(src), false, 'dsh-memosync/index.mjs 源码不应硬编码用户名路径');
  assert.equal(resolveWorkspaceDir({ DSH_WORKSPACE_DIR: '/tmp/custom-dsh-ws' }), path.resolve('/tmp/custom-dsh-ws'));
  assert.equal(resolveWorkspaceDir({}), path.resolve(REPO, '..'));
});
