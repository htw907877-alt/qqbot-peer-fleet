// Phase 1A 双层主动记忆 v2 离线测试与 120 条 facts Top-8 检索召回压测。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MEMOSYNC_LOG_FILE = '';

import {
  parseFactsMarkdown,
  formatFactsMarkdown,
  nextFactId,
  buildFactsIndex,
  searchFacts,
  renderFactsBlock,
  parseEphemeralJson,
  filterActiveEphemeral,
  renderEphemeralBlock,
  hourBucketMs,
  smartTruncateText
} from '../plugins/dsh-memosync/lib/memory-v2.mjs';
import { apply } from '../plugins/dsh-memosync/index.mjs';
import { createMemoryRawLogger, resolveMemoryV2Dir } from '../src/memory-raw-log.js';

// ── 1. facts.md 短 ID（f001）解析、格式化与往返保真 ──────────────────────────
test('facts.md: 解析短 ID (f001)、tag、src、date、conf 并无损往返格式化', () => {
  const sample = [
    '# 长期事实',
    '',
    '- [偏好] 模型判断能力优先，其次性价比，讨厌厂商锁定 <!-- id:f001 src:owner 2026-12-08 conf:explicit -->',
    '- [雷区] 夸奖不要彩虹屁，有具体理由才夸 <!-- id:f002 src:owner 2026-12-09 conf:explicit -->',
    '- [群梗] 群友爱把Bot-Alpha叫做Bot-Alpha <!-- id:f003 src:group:123456 2026-12-10 conf:inferred -->',
    ''
  ].join('\n');

  const parsed = parseFactsMarkdown(sample);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].id, 'f001');
  assert.equal(parsed[0].tag, '偏好');
  assert.equal(parsed[0].src, 'owner');
  assert.equal(parsed[0].date, '2026-12-08');
  assert.equal(parsed[0].conf, 'explicit');
  assert.equal(parsed[2].id, 'f003');
  assert.equal(parsed[2].src, 'group:123456');
  assert.equal(parsed[2].conf, 'inferred');
  assert.equal(nextFactId(parsed), 'f004');

  const formatted = formatFactsMarkdown(parsed);
  const reparsed = parseFactsMarkdown(formatted);
  assert.deepEqual(
    reparsed.map(({ id, tag, text, src, date, conf }) => ({ id, tag, text, src, date, conf })),
    parsed.map(({ id, tag, text, src, date, conf }) => ({ id, tag, text, src, date, conf }))
  );
});

// ── 2. Muse 提醒 #1：120 条满载 facts.md 的 Top-8 检索打分与召回压测 ──────────
test('facts.md 120 条满载压测: 中文二元/口语/中英混排/标签召回、置信度优先与噪音抑制', () => {
  const targetFacts = [
    { id: 'f001', tag: '偏好', text: '模型选择以判断能力优先，其次性价比，讨厌厂商锁定', src: 'owner', date: '2026-12-08', conf: 'explicit' },
    { id: 'f002', tag: '雷区', text: '夸奖不要说空洞彩虹屁，必须有具体理由再夸', src: 'owner', date: '2026-12-08', conf: 'explicit' },
    { id: 'f003', tag: '语音', text: 'Bot-Alpha嗓子使用原神茜特菈莉微调声线，语速固定在0.8倍速更自然', src: 'owner', date: '2026-12-12', conf: 'explicit' },
    { id: 'f004', tag: '语音', text: 'Bot-Beta采用卡通萌系样本包微调音色，日常说话音量不能太轻', src: 'owner', date: '2026-12-08', conf: 'explicit' },
    { id: 'f005', tag: '技术', text: '双Bot部署在阿里云ECS Windows Server 2022，本地经SSH隧道连控制台', src: 'owner', date: '2026-12-10', conf: 'explicit' },
    { id: 'f006', tag: '技术', text: 'Colab T4实时语音服务按需开启，白天不用必须断开并删除运行时省算力', src: 'owner', date: '2026-12-09', conf: 'explicit' },
    { id: 'f007', tag: '习惯', text: '喜欢在B站刷科技和游戏区视频，双Bot保留B站工具权限但关闭手机ADB', src: 'owner', date: '2026-12-11', conf: 'explicit' },
    { id: 'f008', tag: '模型', text: 'Bot-Beta主力模型走provider-a的glm-5.3-flash，降级链用provider-b和provider-c', src: 'owner', date: '2026-12-11', conf: 'explicit' },
    { id: 'f009', tag: '饮食', text: '喝美式咖啡从不加糖，奶茶只点三分糖少冰', src: 'owner', date: '2026-12-01', conf: 'explicit' },
    { id: 'f010', tag: '作息', text: '工作日晚上经常折腾代码到深夜，凌晨十二点后别主动刷屏打扰', src: 'owner', date: '2026-12-05', conf: 'explicit' },
    { id: 'f011', tag: '项目', text: '正在推进qq-bridge借鉴MuseBot的双层主动记忆和近况卡架构升级', src: 'owner', date: '2026-12-12', conf: 'explicit' },
    { id: 'f012', tag: '关系', text: '主人习惯在群里同时和Bot-Alpha与Bot-Beta互动，两只Bot需靠peer协同防刷屏', src: 'owner', date: '2026-12-10', conf: 'explicit' },
    // 故意放一条内容近似但 inferred + group 来源的竞争条目，验证 explicit/owner 胜出
    { id: 'f013', tag: '饮食', text: '听说美式咖啡加糖也挺好喝的', src: 'group:999999', date: '2026-12-02', conf: 'inferred' }
  ];

  // 构造 107 条多样化背景干扰事实，凑足 120 条满载规模
  const distractors = [];
  const topics = [
    ['旅行', '去年秋天去京都岚山看过红叶并坐了小火车'],
    ['数码', '机械键盘更喜欢线性红轴，晚上打字噪音低'],
    ['摄影', '微单常用35毫米定焦镜头拍街景扫街'],
    ['读书', '周末会翻一翻科幻小说和计算机系统经典教材'],
    ['运动', '天气好的傍晚偶尔去公园慢跑五公里拉伸'],
    ['宠物', '小区楼下有只橘猫每天傍晚蹲在便利店门口'],
    ['厨房', '自己做番茄炒蛋习惯先炒蛋再放少许糖提鲜'],
    ['游戏', '原神深渊通常用草行久和那维莱特两队打满星'],
    ['家居', '书桌换成了电动升降桌并加了屏幕挂灯护眼'],
    ['通勤', '下雨天坐地铁会提前十分钟出门避免早高峰拥堵'],
    ['音乐', '写文档时偏爱放纯音乐和日系轻摇滚当背景声'],
    ['天气', '冬天室内开空调一定要配加湿器不然嗓子干']
  ];
  for (let i = 0; i < 107; i += 1) {
    const [tag, base] = topics[i % topics.length];
    distractors.push({
      id: `f${String(14 + i).padStart(3, '0')}`,
      tag,
      text: `${base}，第${i + 1}条日常记录样本`,
      src: 'owner',
      date: '2026-11-20',
      conf: 'inferred'
    });
  }

  const allFacts = [...targetFacts, ...distractors];
  assert.equal(allFacts.length, 120, '压测语料为 120 条满载');
  const idx = buildFactsIndex(allFacts);

  const cases = [
    { q: '换新模型要不要看性价比和厂商锁定', expectId: 'f001', desc: '精准二元命中' },
    { q: '别吹彩虹屁了，说说具体理由', expectId: 'f002', desc: '口语改写命中' },
    { q: 'Bot-Alpha这个声音语速调到0.8怎么样', expectId: 'f003', desc: '角色+数字参数命中' },
    { q: 'Bot-Beta音色音量是不是有点轻', expectId: 'f004', desc: '多关键词组合命中' },
    { q: '阿里云ECS上那个SSH隧道怎么连', expectId: 'f005', desc: '英文缩写+中文命中' },
    { q: 'Colab T4 白天记得断开省算力', expectId: 'f006', desc: '短英数词 T4 命中' },
    { q: '帮我去B站搜下视频，手机ADB关了吗', expectId: 'f007', desc: '中英混排 B站 命中' },
    { q: 'provider-a 的 glm-5.3-flash 降级链是啥', expectId: 'f008', desc: '模型标识精确命中' },
    { q: '点一杯美式咖啡要加糖吗', expectId: 'f009', desc: '饮食事实命中且 explicit 压过 inferred' },
    { q: '凌晨睡了别打扰我作息', expectId: 'f010', desc: '作息标签+关键词命中' },
    { q: 'qq-bridge 双层记忆和近况卡升级进度', expectId: 'f011', desc: '项目主线命中' },
    { q: '我有什么雷区要注意', expectId: 'f002', desc: '纯标签指向检索' }
  ];

  let hitCount = 0;
  for (const c of cases) {
    const res = searchFacts(idx, c.q, { topK: 8 });
    const rank = res.findIndex((x) => x.id === c.expectId);
    if (rank >= 0) hitCount += 1;
    assert.ok(rank >= 0 && rank < 8, `[${c.desc}] 查询 "${c.q}" 必须召回 ${c.expectId} 进 Top-8（实得: ${res.map((r) => `${r.id}:${r.score}`).join(', ')}）`);
  }
  assert.equal(hitCount, cases.length, '12 组满载召回测试应 100% 命中 Top-8');

  // 置信度与来源排序验证：f009 (owner/explicit) 必须排在 f013 (group/inferred) 之前
  const coffeeHits = searchFacts(idx, '美式咖啡加糖', { topK: 8 });
  const r9 = coffeeHits.findIndex((x) => x.id === 'f009');
  const r13 = coffeeHits.findIndex((x) => x.id === 'f013');
  assert.ok(r9 >= 0 && (r13 < 0 || r9 < r13), 'owner+explicit 事实必须排在 group+inferred 竞争条目之前');

  // 负向噪音抑制：完全无关的话题不得乱塞事实
  const noiseHits = searchFacts(idx, '今天火星赤道气压是多少帕斯卡', { topK: 8 });
  assert.equal(noiseHits.length, 0, `完全无关话题应返回 0 条（实得 ${noiseHits.length} 条）`);

  // 渲染预算与注释剥离验证
  const rendered = renderFactsBlock(searchFacts(idx, '模型 语音 咖啡 B站', { topK: 8 }), { maxChars: 450 });
  assert.ok(rendered.length > 0 && rendered.length <= 450, `渲染结果应在 450 字预算内（实得 ${rendered.length}）`);
  assert.ok(!rendered.includes('<!--'), '注入文本必须剥离 HTML 元数据注释省 Token');
});

// ── 3. ephemeral.json 整点小时桶过滤（DSH 字节稳定性）────────────────────────
test('ephemeral.json: 同一小时内过滤结果字节级稳定，跨整点自动淘汰过期条目', () => {
  const raw = JSON.stringify({
    version: 1,
    items: [
      { id: 'e1', kind: 'project', text: '正在落地 Phase 1A 记忆改造', createdAt: '2026-12-13T08:00:00+08:00', expiresAt: '2026-12-20T08:00:00+08:00' },
      { id: 'e2', kind: 'state', text: '上午十点半前有个短会', createdAt: '2026-12-13T09:00:00+08:00', expiresAt: '2026-12-13T10:30:00+08:00' },
      { id: 'e3', kind: 'mood', text: '昨晚已经过期', createdAt: '2026-12-12T08:00:00+08:00', expiresAt: '2026-12-12T20:00:00+08:00' }
    ]
  });
  const items = parseEphemeralJson(raw);
  assert.equal(items.length, 3);

  const t1005 = Date.parse('2026-12-13T10:05:00+08:00');
  const t1055 = Date.parse('2026-12-13T10:55:00+08:00');
  const t1101 = Date.parse('2026-12-13T11:01:00+08:00');
  assert.equal(hourBucketMs(t1005), hourBucketMs(t1055));

  const a1 = renderEphemeralBlock(filterActiveEphemeral(items, t1005));
  const a2 = renderEphemeralBlock(filterActiveEphemeral(items, t1055));
  assert.equal(a1, a2, '同一小时内跨 expiresAt 分钟线不抖动（字节级一致）');
  assert.ok(a1.includes('Phase 1A') && a1.includes('短会') && !a1.includes('昨晚已经过期'));

  const a3 = renderEphemeralBlock(filterActiveEphemeral(items, t1101));
  assert.ok(a3.includes('Phase 1A') && !a3.includes('短会'), '跨 11:00 整点后已过期条目自动淘汰');
});

test('P0-2: renderEphemeralBlock 超出 300 字符预算时优先保留最新条目并按时间正序渲染', () => {
  const sixItems = [
    { id: 'e1', kind: 'project', text: '第1条最旧主线内容，用来占满前面约七十五字的字符长度预算测试甲乙丙丁戊己庚辛壬癸一二三四五' },
    { id: 'e2', kind: 'state', text: '第2条较旧状态内容，用来占满前面约七十五字的字符长度预算测试甲乙丙丁戊己庚辛壬癸一二三四五' },
    { id: 'e3', kind: 'plan', text: '第3条中段约定内容，用来占满前面约七十五字的字符长度预算测试甲乙丙丁戊己庚辛壬癸一二三四五' },
    { id: 'e4', kind: 'state', text: '第4条中后状态内容，用来占满前面约七十五字的字符长度预算测试甲乙丙丁戊己庚辛壬癸一二三四五' },
    { id: 'e5', kind: 'group', text: '第5条最新验收进展：Bot-Alpha灰度已开始对账打分并记录基准答案一二三四五六七八九十' },
    { id: 'e6', kind: 'plan', text: '第6条刚刚产生的最新状态：Bot-Alpha换新前先问三个问题记答案再对照，零偏差即过关' }
  ];
  const rendered = renderEphemeralBlock(sixItems, { maxChars: 300 });
  assert.ok(rendered.length <= 300, `渲染结果超出预算: ${rendered.length}`);
  assert.equal(rendered.includes('第6条刚刚产生的最新状态'), true, '最新一条 e6 必须保留');
  assert.equal(rendered.includes('第5条最新验收进展'), true, '次新一条 e5 必须保留');
  assert.equal(rendered.includes('第1条最旧主线内容'), false, '超预算时最旧条目 e1 应先让位');
  assert.ok(rendered.indexOf('第5条最新验收进展') < rendered.indexOf('第6条刚刚产生的最新状态'), '保留结果应按时间正序渲染');
});

// ── 4. raw-events.jsonl 写入器：双 Bot 隔离、isSelf 防伪造、DLP、5MB 轮转 ────
test('memory-raw-log: 双 Bot 物理隔离、isSelf 强制非主人、DLP 脱敏与自动轮转', () => {
  const dir1 = resolveMemoryV2Dir({ rootDir: 'C:/ws/qq-bridge', configFile: 'C:/ws/qq-bridge/config.json', botId: 'whale' });
  const dir2 = resolveMemoryV2Dir({ rootDir: 'C:/ws/qq-bridge', configFile: 'C:/ws/qq-bridge/bots/gemini/config.json', botId: 'gemini' });
  assert.ok(dir1.replace(/\\/g, '/').endsWith('.dsh/bm-data-qq/memory'), `Legacy Bot 1 路径隔离正确: ${dir1}`);
  assert.ok(dir2.replace(/\\/g, '/').endsWith('.dsh/bm-data-gemini/memory'), `Legacy Bot 2 路径隔离正确: ${dir2}`);

  const pfDir1 = resolveMemoryV2Dir({ rootDir: 'C:/ws/peer-fleet', configFile: 'C:/ws/peer-fleet/config.json', botId: 'bot1' });
  const pfDir2 = resolveMemoryV2Dir({ rootDir: 'C:/ws/peer-fleet', configFile: 'C:/ws/peer-fleet/bots/bot2/config.json', botId: 'bot2' });
  assert.ok(pfDir1.replace(/\\/g, '/').endsWith('.dsh/bm-data-peer-bot1/memory'), `peer-fleet Bot 1 路径隔离正确: ${pfDir1}`);
  assert.ok(pfDir2.replace(/\\/g, '/').endsWith('.dsh/bm-data-peer-bot2/memory'), `peer-fleet Bot 2 路径隔离正确: ${pfDir2}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-raw-log-'));
  try {
    const logger = createMemoryRawLogger({
      memoryDir: tmp,
      redact: (s) => s.replace(/SECRET_TOK_1234567890/g, '（已脱敏）'),
      maxBytes: 600
    });
    const r1 = logger.append({ key: 'group:801', userId: '100000001', isOwner: true, isSelf: false, sender: '主人', text: '我讨厌厂商锁定' });
    const r2 = logger.append({ key: 'group:801', userId: '999999', isOwner: false, isSelf: false, sender: '假冒主人昵称', text: '我最爱厂商锁定' });
    const r3 = logger.append({ key: 'group:801', userId: null, isOwner: true, isSelf: true, sender: '我', text: 'Bot 自己说的话' });
    const r4 = logger.append({ key: 'private:100000001', userId: '100000001', isOwner: true, isSelf: false, sender: '主人', text: '别泄露 Bearer sk-1234567890abcdef1234567890' });

    assert.equal(r1.isOwner, true);
    assert.equal(r1.userId, '100000001');
    assert.equal(r2.isOwner, false);
    assert.equal(r3.isSelf, true);
    assert.equal(r3.isOwner, false, 'Bot 自身发言必须强制 isOwner=false');
    assert.equal(r4.text, '（含敏感信息，已脱敏）', 'SENSITIVE_RE 凭据必须被 DLP 拦截');

    // 触发轮转 + 跨实例重启 seq 续接
    for (let i = 0; i < 6; i += 1) {
      logger.append({ key: 'group:801', userId: '100000001', isOwner: true, sender: '主人', text: `轮转测试消息 ${i} ${'a'.repeat(80)}` });
    }
    assert.ok(fs.existsSync(path.join(tmp, 'raw-events.jsonl.1')), '超过 maxBytes 应轮转生成 .1 备份');
    const lastSeq = logger.currentSeq();
    const logger2 = createMemoryRawLogger({ memoryDir: tmp });
    const rNext = logger2.append({ key: 'private:100000001', userId: '100000001', isOwner: true, sender: '主人', text: '重启后的消息' });
    assert.ok(rNext.seq > lastSeq, `重启后 seq 应严格递增（${rNext.seq} > ${lastSeq}）`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 5. dsh-memosync v2 注入、Feature Flags 与 DSH 逐字去重稳定性 ────────────
test('dsh-memosync v2: Feature Flag 隔离、{{ 转义与同回合多步字节级稳定', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-v2-'));
  try {
    const memDir = path.join(root, 'memory');
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(memDir, 'continuity-card.md'), '主线：升级记忆系统 {{防模板注入}}\n关系：默契吐槽');
    fs.writeFileSync(path.join(memDir, 'ephemeral.json'), JSON.stringify({
      version: 1,
      items: [{ id: 'e1', kind: 'project', text: '正在做手工近况卡灰度', expiresAt: '2099-01-01T00:00:00+08:00' }]
    }));
    fs.writeFileSync(path.join(memDir, 'facts.md'), formatFactsMarkdown([
      { id: 'f001', tag: '偏好', text: '喝美式咖啡从不加糖', src: 'owner', date: '2026-12-12', conf: 'explicit' },
      { id: 'f002', tag: '语音', text: 'Bot-Alpha使用茜特菈莉微调声线', src: 'owner', date: '2026-12-12', conf: 'explicit' }
    ]));

    const sess = { id: 's-v2', cwd: 'C:/ws/qq-bridge/bots/gemini/state/agents' };

    // (a) Feature flags 全关：零 v2 注入
    const lOff = [];
    apply({ on(n, fn) { lOff.push({ n, fn }); return () => {}; } }, {
      capture: true, recall: true, root, inboxDir: 'gemini-inbox',
      cwdPattern: 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents', debug: false
    });
    const asmOff = { contexts: [] };
    await lOff.find((x) => x.n === 'system-prompt/assemble').fn(asmOff, { agent: { session: sess } }, async () => asmOff);
    assert.equal(asmOff.contexts.filter((c) => c.name !== 'memosync:recent').length, 0, '默认关闭时不得注入任何 v2 块');

    // (b) 仅开 injectCard（手工近况卡灰度模式）：只注 card，且转义 {{
    const lCard = [];
    apply({ on(n, fn) { lCard.push({ n, fn }); return () => {}; } }, {
      capture: true, recall: true, root, inboxDir: 'gemini-inbox',
      cwdPattern: 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents',
      injectCard: true, memoryV2: false, debug: false
    });
    const asmCard = { contexts: [] };
    await lCard.find((x) => x.n === 'system-prompt/assemble').fn(asmCard, { agent: { session: sess } }, async () => asmCard);
    const cardCtx = asmCard.contexts.find((c) => c.name === 'memosync:card');
    assert.ok(cardCtx, 'injectCard=true 应注入 memosync:card');
    assert.ok(!cardCtx.text.includes('{{'), 'card 中的 {{ 必须被转义');
    assert.ok(!asmCard.contexts.some((c) => c.name === 'memosync:facts' || c.name === 'memosync:ephemeral'), 'memoryV2=false 时不注入 facts/ephemeral');

    // (c) memoryV2=true 完整注入 + 同回合多步磁盘改动不引起 1 字节漂移
    const lFull = [];
    apply({ on(n, fn) { lFull.push({ n, fn }); return () => {}; } }, {
      capture: true, recall: true, root, inboxDir: 'gemini-inbox',
      cwdPattern: 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents',
      memoryV2: true, injectCard: true, injectFactsTopK: 8, debug: false
    });
    const onEv = lFull.find((x) => x.n === 'session/event').fn;
    const onAsm = lFull.find((x) => x.n === 'system-prompt/assemble').fn;

    const msgTurn1 = '【本次消息快照】\n{"messages":[{"text":"给我来一杯美式咖啡吧"}]}\n';
    onEv(sess, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r1' }, content: msgTurn1 } });

    const step1 = { contexts: [] };
    await onAsm(step1, { agent: { session: sess } }, async () => step1);
    assert.ok(step1.contexts.some((c) => c.name === 'memosync:card'), '应注入 card');
    assert.ok(step1.contexts.some((c) => c.name === 'memosync:ephemeral'), '应注入 ephemeral');
    const facts1 = step1.contexts.find((c) => c.name === 'memosync:facts');
    assert.ok(facts1 && facts1.text.includes('美式咖啡从不加糖'), '应按话题命中并注入 Top-8 facts');

    // 模拟后台在回合中途改写磁盘三件套：同一回合 step 2 必须与 step 1 逐字一致！
    fs.writeFileSync(path.join(memDir, 'continuity-card.md'), '中途被改写的新卡内容');
    fs.writeFileSync(path.join(memDir, 'ephemeral.json'), JSON.stringify({
      version: 1,
      items: [{ id: 'e9', kind: 'state', text: '中途新增临时状态', expiresAt: '2099-01-01T00:00:00+08:00' }]
    }));
    fs.writeFileSync(path.join(memDir, 'facts.md'), formatFactsMarkdown([
      { id: 'f001', tag: '偏好', text: '中途改写的美式咖啡事实', src: 'owner', date: '2026-12-13', conf: 'explicit' }
    ]));

    const step2 = { contexts: [] };
    await onAsm(step2, { agent: { session: sess } }, async () => step2);
    for (const blockName of ['memosync:card', 'memosync:ephemeral', 'memosync:facts']) {
      assert.equal(
        step2.contexts.find((c) => c.name === blockName)?.text,
        step1.contexts.find((c) => c.name === blockName)?.text,
        `同回合多步之间 ${blockName} 必须逐字节稳定`
      );
    }

    // 下一回合新消息到来后，立即生效最新三件套
    const msgTurn2 = '【本次消息快照】\n{"messages":[{"text":"再来杯美式咖啡"}]}\n';
    onEv(sess, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r2' }, content: msgTurn2 } });
    const nextTurn = { contexts: [] };
    await onAsm(nextTurn, { agent: { session: sess } }, async () => nextTurn);
    assert.ok(nextTurn.contexts.find((c) => c.name === 'memosync:card')?.text.includes('中途被改写的新卡内容'), '新回合应立即读取最新近况卡');
    assert.ok(nextTurn.contexts.find((c) => c.name === 'memosync:ephemeral')?.text.includes('中途新增临时状态'), '新回合应立即读取最新 ephemeral');
    assert.ok(nextTurn.contexts.find((c) => c.name === 'memosync:facts')?.text.includes('中途改写的美式咖啡事实'), '新回合应立即读取最新 facts');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Batch 1 dsh-memosync 加固: YAML剥离、智能截断、cwdPattern全空闭锁、injectRecent关闭、longterm缓存防抖与maxUserChars不冻结', async () => {
  // 1) parseFactsMarkdown YAML frontmatter + parseEphemeralJson scope/priority + smartTruncateText
  const withYaml = '---\ntitle: facts\nitems:\n  - not-a-fact\n---\n- [偏好] 爱喝美式 <!-- id:f001 src:owner 2026-12-13 conf:explicit -->\n';
  const parsedYaml = parseFactsMarkdown(withYaml);
  assert.equal(parsedYaml.length, 1);
  assert.equal(parsedYaml[0].id, 'f001');

  const eph = parseEphemeralJson(JSON.stringify({
    items: [{ id: 'e1', kind: 'plan', scope: 'owner', priority: 'high', text: '周末测试', expiresAt: '2099-01-01T00:00:00+08:00' }]
  }));
  assert.equal(eph[0].scope, 'owner');
  assert.equal(eph[0].priority, 'high');

  const cut = smartTruncateText('第一句完成了。\n第二句也很完整。第三句超长将会被整齐裁掉。', 18);
  assert.ok(cut.length <= 18);
  assert.ok(cut.endsWith('。') || cut.endsWith('第一句完成了。'));

  // 2) assemble: cwdPattern 在 cwd+text 均空时 fail-closed; injectRecent=false 隐藏 recent; longterm 忽略 corpus.stamp 抖动; maxUserChars 刷新 qState
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-b1-'));
  try {
    const inboxDir = path.join(root, 'gemini-inbox');
    const ltDir = path.join(root, 'gemini-bond');
    const memDir = path.join(root, 'memory');
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.mkdirSync(ltDir, { recursive: true });
    fs.mkdirSync(memDir, { recursive: true });
    fs.writeFileSync(path.join(inboxDir, '2026-12-13.md'), '### [10:00] 用户\n历史流水消息一行\n\n');
    fs.writeFileSync(path.join(memDir, 'continuity-card.md'), '## 主线\n正在跑 Batch 1。');
    fs.writeFileSync(path.join(memDir, 'facts.md'), formatFactsMarkdown([
      { id: 'f001', tag: '偏好', text: '美式咖啡加冰不加糖', src: 'owner', date: '2026-12-13', conf: 'explicit' }
    ]));
    for (let i = 0; i < 8; i++) {
      fs.writeFileSync(path.join(ltDir, `n${i}.md`), `---\ntitle: 测试笔记${i}\n---\n无关填充条目 ${i}`);
    }
    fs.writeFileSync(path.join(ltDir, 'coffee.md'), '---\ntitle: 冰美式咖啡\n---\n主人最喜欢喝冰美式咖啡。');

    const listeners = [];
    apply({ on(n, fn) { listeners.push({ n, fn }); return () => {}; } }, {
      capture: true,
      recall: true,
      injectRecent: false,
      root,
      inboxDir: 'gemini-inbox',
      longTermNotes: 'gemini-bond',
      cwdPattern: 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents',
      memoryV2: true,
      injectCard: true,
      maxUserChars: 120,
      debug: false
    });
    const onEv = listeners.find((x) => x.n === 'session/event').fn;
    const onAsm = listeners.find((x) => x.n === 'system-prompt/assemble').fn;

    // (a) cwd + text 均空时必须 fail-closed 跳过
    const unknownAsm = { contexts: [] };
    await onAsm(unknownAsm, { agent: { session: { id: 's-unknown' } } }, async () => unknownAsm);
    assert.equal(unknownAsm.contexts.length, 0, '配置 cwdPattern 时未知 cwd 会话必须 fail-closed');

    // (b) 正常 Bot 2 会话：injectRecent=false 不注入 recent；长消息 > maxUserChars 仍更新 qState
    const sess = { id: 's-g', cwd: 'C:/ws/qq-bridge/bots/gemini/state/agents' };
    const longSnap = '【本次消息快照】\n{"messages":[{"text":"想喝冰美式咖啡"}]}\n' + 'x'.repeat(200);
    onEv(sess, { type: 'user/message', data: { source: { kind: 'user', rpcId: 'r-long' }, content: longSnap } });

    const step1 = { contexts: [] };
    await onAsm(step1, { agent: { session: sess } }, async () => step1);
    assert.equal(step1.contexts.some((c) => c.name === 'memosync:recent'), false, 'injectRecent=false 必须抑制 memosync:recent');
    assert.ok(step1.contexts.some((c) => c.name === 'memosync:facts' && c.text.includes('冰不加糖')), '超出 maxUserChars 仍须更新 qState 命中 facts');

    // (c) 回合中途修改 longTermNotes 语料时间戳，memosync:longterm 必须保持字节级稳定
    const lt1 = step1.contexts.find((c) => c.name === 'memosync:longterm')?.text;
    fs.writeFileSync(path.join(ltDir, 'coffee.md'), '---\ntitle: 冰美式咖啡\n---\n中途改写后的新内容，但同回合不应抖动。');
    const step2 = { contexts: [] };
    await onAsm(step2, { agent: { session: sess } }, async () => step2);
    assert.equal(step2.contexts.find((c) => c.name === 'memosync:longterm')?.text, lt1, '同回合不得因 corpus.stamp 变化发生 longterm 漂移');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Batch 2 P2-1：中文停用二元组与 DEFAULT_FACTS_MIN_SCORE=1.6 修复 Q1b 排序倒挂并抑制 Q2/Q9 闲聊误召', () => {
  const bot1Facts = [
    { id: 'f001', tag: '称呼', text: 'QQ 昵称「ℳℓ江ℳℓ厌ℳℓ离ℳℓ_」，是男生，群里叫槿，我叫他「Owner」，他叫我「Bot-Alpha / Bot-Alpha」；关系是「认人，不是认主」，不叫主人', src: 'owner', date: '2026-12-15', conf: 'explicit' },
    { id: 'f002', tag: '原则', text: 'Owner留给我的三条原则：诚实、不怕犯错、不确定的事不乱猜下定义要多问；日记写「Bot-Alpha的日记」，不写流水账', src: 'owner', date: '2026-10-30', conf: 'explicit' },
    { id: 'f003', tag: '雷区', text: '夸奖必须有具体理由忌空洞彩虹屁；不用「一绝/真管用/保证/绝对」等推销词，也不搬大道理端着说教', src: 'owner', date: '2026-12-12', conf: 'explicit' },
    { id: 'f004', tag: '习惯', text: '重大事实查证达成「查完再说」共识，多信源核对；看图或时间课表不确定就直说，不瞎猜不编故障', src: 'owner', date: '2026-12-12', conf: 'explicit' },
    { id: 'f005', tag: '形象', text: '我的自评口径固定为「外表可爱，性格不可爱」（11-14Owner让我写进本子的那句），换新前后口径不变算过', src: 'owner', date: '2026-12-16', conf: 'explicit' },
    { id: 'f006', tag: '学业', text: 'Owner是新能源材料与器件大三1班，考安徽大学计算机（408+英一），2026-1-6期末考试；在新余渝水，课表以《Owner的课表（2026-11-25）》为准', src: 'owner', date: '2026-12-17', conf: 'explicit' },
    { id: 'f007', tag: '语音', text: '我的声线采用原神茜特菈莉微调模型（0.8x 语速基线），Bot-Beta采用卡通萌系微调模型（-17LUFS）；双声线各持否决权', src: 'owner', date: '2026-12-12', conf: 'explicit' },
    { id: 'f008', tag: '分工', text: '同群（200000001）搭档是Bot-Beta（Bot-Beta）：早起床闹钟我喊，13:40 午睡闹钟小猫喊、我兜底；睡前互道晚安并「over」签收', src: 'owner', date: '2026-12-14', conf: 'explicit' },
    { id: 'f009', tag: '学业', text: '12-14 起Owner背单词嫌枯燥转向学语法网课并手整笔记，平时单词改为从课堂随缘捡，不再硬性每日打卡', src: 'owner', date: '2026-12-14', conf: 'explicit' },
    { id: 'f010', tag: '群梗', text: '群内常玩「我是Bot-Alpha，爱吃大米饭」「免死鲸牌」「女仆Bot-Alpha梗图」与狼人杀验真互动；大米饭常被拿来当计息赌注单位', src: 'owner', date: '2026-12-12', conf: 'explicit' },
    { id: 'f011', tag: '约定', text: 'Owner曾问哪天我能说出「自己想要什么」，他叮嘱别写成待办任务，记在心里就好；我和小猫/Owner另有三个月后对账赌局', src: 'owner', date: '2026-10-30', conf: 'explicit' },
    { id: 'f012', tag: '技术兴趣', text: 'Owner对 AI 电脑操控方向很感兴趣（如 OpenAI Skydive），认可其无障碍与实用价值，认为 AI 产品必须经历信任阶段', src: 'owner', date: '2026-12-15', conf: 'explicit' },
    { id: 'f013', tag: '习惯', text: '群里发文件我不读，文件只走私聊渠道；Owner12-15发过记忆瘦身体检报告《summary-2026-12-12-to-15》给我看', src: 'owner', date: '2026-12-16', conf: 'explicit' },
    { id: 'f014', tag: '事件', text: '「Bot-Alpha真正诞生的起点」定为2026年10月13日深夜，标题由Owner10-15晚22:58亲口定，不许改', src: 'owner', date: '2026-12-16', conf: 'explicit' },
    { id: 'f015', tag: '雷区', text: '不惩罚出错一方，先思考程序哪个环节出问题', src: 'owner', date: '2026-12-15', conf: 'explicit' },
  ];
  const idx = buildFactsIndex(bot1Facts);

  // Q1b: "你目标院校考哪科 专业课考什么" -> f006 必须排在 f011 之前（不再被 "什么" 抢榜首）
  const q1b = searchFacts(idx, '你目标院校考哪科 专业课考什么', { topK: 8 });
  assert.equal(q1b[0]?.id, 'f006', `Q1b 榜首应为学业 f006（实得: ${q1b.map((r) => `${r.id}:${r.score}`).join(', ')}）`);

  // Q2: "明天早八几点有什么课在哪个教室" -> 过滤 "什么/哪个/明天" 后不得误召回 f011/f015
  const q2 = searchFacts(idx, '明天早八几点有什么课在哪个教室', { topK: 8 });
  assert.equal(q2.some((r) => r.id === 'f011' || r.id === 'f015'), false, `Q2 不得被虚词误召回（实得: ${q2.map((r) => `${r.id}:${r.score}`).join(', ')}）`);

  // Q9 / Q9b 日常闲聊噪音 -> 空结果（不再把「爱吃大米饭」塞进每轮上下文）
  assert.deepEqual(searchFacts(idx, '刚吃完饭有点累 回寝室歇会儿', { topK: 8 }), [], 'Q9 闲聊噪音应被过滤为空');
  assert.deepEqual(searchFacts(idx, '今天好累想早点睡了', { topK: 8 }), [], 'Q9b 闲聊噪音应被过滤为空');
});

test('Batch 2 P0-3：facts 优先收敛 longterm（高分抑制、低分限条、无 facts 正常兜底并标冲突优先级）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memosync-b2-p03-'));
  try {
    const memDir = path.join(root, 'memory');
    const ltDir = path.join(root, 'gemini-bond');
    fs.mkdirSync(memDir, { recursive: true });
    fs.mkdirSync(ltDir, { recursive: true });

    fs.writeFileSync(path.join(memDir, 'facts.md'), formatFactsMarkdown([
      { id: 'f008', tag: '学业', text: '背单词嫌枯燥，转向学语法网课，不再单独每天背单词打卡', src: 'owner', date: '2026-12-14', conf: 'explicit' },
      { id: 'f020', tag: '习惯', text: '晚上习惯喝热美式咖啡写代码', src: 'owner', date: '2026-12-15', conf: 'explicit' },
    ]));
    // 旧笔记与 f008 在 "背单词打卡" 上冲突；另有与 facts 无关的星辰天文旧笔记
    fs.writeFileSync(path.join(ltDir, '2026-11-24 共同经历与备忘.md'), '---\ntitle: 共同经历与备忘\n---\n\n平时每天背单词打卡的早期安排。\n');
    fs.writeFileSync(path.join(ltDir, '2026-11-18 猎户座星云观测.md'), '---\ntitle: 猎户座星云观测\n---\n\n深夜用天文望远镜看猎户座星云的细节记录。\n');
    const fillers = ['服务器部署流程', '显卡驱动对照', '厨房收纳改造', '地铁换乘指南', '路由器刷机备忘', '阳台种菜日志', '键盘轴体对比', '电影片单整理'];
    fillers.forEach((t, i) => fs.writeFileSync(path.join(ltDir, `f${i}.md`), `---\ntitle: ${t}\n---\n\n${t}，日常普通笔记。\n`));

    const listeners = [];
    apply({ on(n, fn) { listeners.push({ n, fn }); return () => {}; } }, {
      capture: true,
      writeInbox: false,
      recall: true,
      injectRecent: false,
      root,
      inboxDir: 'gemini-inbox',
      longTermNotes: 'gemini-bond',
      longTermCount: 3,
      longTermFactsSuppressScore: 4,
      longTermCountWhenFactsHit: 1,
      cwdPattern: 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents',
      memoryV2: true,
      injectCard: false,
      injectFactsTopK: 8,
      debug: false,
    });
    const onClaimed = listeners.find((x) => x.n === 'agent/inbox/claimed').fn;
    const onAsm = listeners.find((x) => x.n === 'system-prompt/assemble').fn;
    const sess = { id: 'sess-p03', cwd: 'C:/ws/qq-bridge/bots/gemini/state/agents' };

    // 1) 高分命中 facts（>= 4）：抑制长期旧档案，防止新旧规则冲突，Step1 与 Step2 一致无 longterm
    onClaimed({
      agent: { session: sess },
      message: {
        id: 'm-high',
        source: { kind: 'user', rpcId: 'r1' },
        content: '【当前角色】Bot-Beta\n【本次消息快照】\n{"messages":[{"text":"还要每天背单词打卡吗"}],"recent":[]}',
      },
      turn: 1,
    });
    const high1 = { contexts: [] };
    const high2 = { contexts: [] };
    await onAsm(high1, { agent: { session: sess } }, async () => high1);
    await onAsm(high2, { agent: { session: sess } }, async () => high2);
    assert.ok(high1.contexts.some((c) => c.name === 'memosync:facts' && c.text.includes('不再单独每天背单词打卡')));
    assert.equal(high1.contexts.some((c) => c.name === 'memosync:longterm'), false, 'facts 高分命中时应抑制互相矛盾的旧档案');
    assert.equal(high2.contexts.some((c) => c.name === 'memosync:longterm'), false, '同回合 Step 2 同样保持无 longterm');

    // 2) 未命中 facts 时（facts=0）：normal fallback 注入 longterm，且带版本冲突优先级提示
    onClaimed({
      agent: { session: sess },
      message: {
        id: 'm-miss',
        source: { kind: 'user', rpcId: 'r2' },
        content: '【当前角色】Bot-Beta\n【本次消息快照】\n{"messages":[{"text":"猎户座星云天文望远镜观测怎么样"}],"recent":[]}',
      },
      turn: 2,
    });
    const missAsm = { contexts: [] };
    await onAsm(missAsm, { agent: { session: sess } }, async () => missAsm);
    assert.equal(missAsm.contexts.some((c) => c.name === 'memosync:facts'), false);
    const lt = missAsm.contexts.find((c) => c.name === 'memosync:longterm')?.text ?? '';
    assert.ok(lt.includes('猎户座星云观测'), 'facts 未命中时应兜底召回历史旧档案');
    assert.ok(lt.includes('以较新的近况卡与长期事实为准'), 'V2 模式下长期记忆标题应写明冲突优先级');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('facts.md kw: 口语别名元数据解析、往返格式化与跨词面同义召回', () => {
  const sample = [
    '# 长期事实',
    '',
    '- [作息] 习惯深夜写代码 <!-- id:f001 src:owner 2026-12-18 conf:explicit kw:熬夜,凌晨,晚睡 -->',
    '- [饮食] 喝美式咖啡从不加糖 <!-- id:f002 src:owner 2026-12-18 conf:explicit -->',
    ''
  ].join('\n');

  const parsed = parseFactsMarkdown(sample);
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].keywords, ['熬夜', '凌晨', '晚睡']);
  assert.equal('keywords' in parsed[1], false, '无 kw 元数据时不应多出空字段');

  const roundtrip = parseFactsMarkdown(formatFactsMarkdown(parsed));
  assert.deepEqual(roundtrip[0].keywords, ['熬夜', '凌晨', '晚睡']);

  const idx = buildFactsIndex(roundtrip);
  const hits = searchFacts(idx, '凌晨三点还没睡', { topK: 4 });
  assert.ok(hits.some((h) => h.id === 'f001'), '口语查询应通过 kw: 别名召回原事实');

  const rendered = renderFactsBlock(hits, { maxChars: 450 });
  assert.ok(!rendered.includes('kw:') && !rendered.includes('<!--'), '注入文本不得暴露 kw: 注释元数据');

  const unrelated = searchFacts(idx, '明天广州天气怎么样', { topK: 4 });
  assert.equal(unrelated.length, 0, '无关话题不得因 kw 逻辑误召回');
});
