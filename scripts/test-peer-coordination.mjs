// 双 Bot 协同、4 句互聊熔断、三路 memosync 隔离与 Gemini 工具白名单回归测试（纯离线）。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPeerCoordinator,
  detectAddressedOrder,
  extractAtQQs,
  normalizePeerAliases,
  isClosingOrShortAckPeerMessage,
  isShortGraceFarewell
} from '../src/peer-coordination.js';
import { foreignRoute } from '../plugins/dsh-memosync/index.mjs';
import { apply as applyRestrict } from '../plugins/qq-agent-presets/qq-tool-restrict.mjs';
import { bridgeHarness } from './audit-bridge-harness.mjs';

test('explicit @ resolution prioritizes single-targeted bot and uses random order otherwise', () => {
  const selfQQ = '100000003';
  const peerQQ = '100000002';
  assert.deepEqual([...extractAtQQs([{ type: 'at', data: { qq: 'all' } }, { type: 'at', data: { qq: selfQQ } }])], [selfQQ]);
  assert.equal(detectAddressedOrder({ event: { message: [{ type: 'at', data: { qq: selfQQ } }] }, selfQQ, peerQQ }), 'self');
  assert.equal(detectAddressedOrder({ event: { message: [{ type: 'at', data: { qq: peerQQ } }] }, selfQQ, peerQQ }), 'peer');
  assert.equal(detectAddressedOrder({ event: { message: [{ type: 'at', data: { qq: selfQQ } }, { type: 'at', data: { qq: peerQQ } }] }, selfQQ, peerQQ }), 'random');
  assert.equal(detectAddressedOrder({ event: { message: [{ type: 'at', data: { qq: '123456' } }] }, selfQQ, peerQQ }), 'random');
  assert.equal(detectAddressedOrder({ event: { message: [] }, selfQQ, peerQQ }), 'random');
});

test('random tie-breaker stays deterministic within a signature and triggers second-after-first', async () => {
  const woken = [];
  let bit = 1; // 1 -> peer first, self second
  const cfg = {
    consolePort: 3100,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ: '100000003',
        selfName: 'Bot-Alpha',
        peerQQ: '100000002',
        peerName: 'Bot-Beta',
        groups: ['200000001'],
        maxBotRepliesPerHumanTurn: 4,
        firstDelayMs: 50,
        secondWaitMs: 5000,
        secondAfterPeerDelayMs: 40,
        banterDelayMs: 40
      }
    }
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => '100000003',
    scheduleWake: (key, reason, opts) => woken.push({ key, reason, opts }),
    randomBit: () => bit
  });

  // 同一签名多次 claim 必须返回同结果
  const first1 = coord.claimFirstSpeaker({ sig: 'abc', selfQQ: '100000003', peerQQ: '100000002' });
  bit = 0;
  const first2 = coord.claimFirstSpeaker({ sig: 'abc', selfQQ: '100000003', peerQQ: '100000002' });
  assert.equal(first1, '100000002');
  assert.equal(first2, '100000002');

  // 真人发言，bit=1 使对端先手、本机后手等待
  bit = 1;
  const res = await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1795449000, message: [] },
    plainContent: '你们两个出来聊'
  });
  assert.equal(res.handled, true);
  assert.equal(res.role, 'second');
  assert.equal(woken.length, 0);

  // 对端无发言结束回合 → 后手立刻唤醒（不必干等 5s 超时）
  coord.handlePeerEvent({ type: 'turnDone', key: 'group:200000001', sent: false });
  assert.equal(woken.length, 1);
  assert.match(woken[0].reason, /^peerSkipped:/);
});

test('4-message banter circuit breaker blocks excess bot banter and resets on next human message', async () => {
  const woken = [];
  const cfg = {
    consolePort: 3100,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ: '100000003',
        peerQQ: '100000002',
        peerName: 'Bot-Beta',
        groups: ['200000001'],
        maxBotRepliesPerHumanTurn: 4,
        firstDelayMs: 20,
        secondWaitMs: 5000,
        banterDelayMs: 20
      }
    }
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => '100000003',
    scheduleWake: (key, reason, opts) => woken.push({ key, reason, opts }),
    randomBit: () => 0
  });

  // 真人发起新一轮（@self 确保 self 先手）
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1795449100, message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '@Bot-Alpha 出来'
  });
  assert.equal(woken.length, 1);
  // 1: self 发 1 句
  coord.noteSelfGroupSend('group:200000001', 1);
  assert.equal(coord.canSendInGroup('group:200000001').allowed, true);
  // 2: peer 回 1 句 → 唤醒 self 互呛
  let p = await coord.handleGroupInbound('group:200000001', { event: { user_id: 100000002 }, plainContent: '吵死了' });
  assert.equal(p.suppressed, undefined);
  assert.equal(woken.length, 2);
  // 3: self 再发 1 句
  coord.noteSelfGroupSend('group:200000001', 1);
  assert.equal(coord.canSendInGroup('group:200000001').allowed, true);
  // 4: peer 再回第 4 句 → 达到 4 句上限，不再唤醒并禁止继续群聊发言
  p = await coord.handleGroupInbound('group:200000001', { event: { user_id: 100000002 }, plainContent: '闭嘴咯' });
  assert.equal(p.suppressed, true);
  assert.equal(woken.length, 2);
  assert.equal(coord.canSendInGroup('group:200000001').allowed, false);

  // 新真人消息重置计数
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1795449200, message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '继续聊'
  });
  assert.equal(coord.canSendInGroup('group:200000001').allowed, true);
  assert.equal(coord.statusForKey('group:200000001').botReplies, 0);
});

test('dsh-memosync 3-way routing keeps desktop, qq-inbox, and gemini-inbox strictly isolated', () => {
  const desktopSess = { cwd: 'C:\\Users\\User\\Documents\\deepseek-harness\\default-workspace' };
  const bot1Sess = { cwd: 'C:\\Users\\User\\Documents\\deepseek-harness\\default-workspace\\qq-bridge\\state\\agents\\group_200000001' };
  const bot2Sess = { cwd: 'C:\\Users\\User\\Documents\\deepseek-harness\\default-workspace\\qq-bridge\\bots\\gemini\\state\\agents\\group_200000001' };

  assert.equal(foreignRoute(desktopSess, 'hello', 'inbox').skip, false);
  assert.equal(foreignRoute(bot1Sess, 'hello', 'inbox').skip, true);
  assert.equal(foreignRoute(bot2Sess, 'hello', 'inbox').skip, true);

  assert.equal(foreignRoute(desktopSess, 'hello', 'qq-inbox').skip, true);
  assert.equal(foreignRoute(bot1Sess, 'hello', 'qq-inbox').skip, false);
  assert.equal(foreignRoute(bot2Sess, 'hello', 'qq-inbox').skip, true);

  const pat = 'bots[\\\\/]gemini[\\\\/]state[\\\\/]agents';
  assert.equal(foreignRoute(desktopSess, 'hello', 'gemini-inbox', pat).skip, true);
  assert.equal(foreignRoute(bot1Sess, 'hello', 'gemini-inbox', pat).skip, true);
  assert.equal(foreignRoute(bot2Sess, 'hello', 'gemini-inbox', pat).skip, false);
});

test('qq-tool-restrict scopes gemini preset to snowluma-gemini + basic-memory-gemini + web-search-safe + bili and blocks phone/bot1/local', () => {
  let guardFn;
  applyRestrict(
    { tools: { restrict: () => {}, guard: (fn) => { guardFn = fn; } } },
    { allowPrefixes: ['mcp__snowluma-gemini__', 'mcp__basic-memory-gemini__', 'mcp__web-search-safe__'], allowPhone: false, allowBili: true }
  );
  assert.equal(guardFn({ name: 'mcp__snowluma-gemini__qq_send_message' }), undefined);
  assert.equal(guardFn({ name: 'mcp__basic-memory-gemini__search_notes' }), undefined);
  assert.equal(guardFn({ name: 'mcp__web-search-safe__web_search' }), undefined);
  assert.equal(guardFn({ name: 'bili_search' }), undefined);
  assert.equal(guardFn({ name: 'bili_subtitle' }), undefined);
  assert.equal(guardFn({ name: 'bili_comments' }), undefined);
  assert.equal(guardFn({ name: 'bili_whoami' }), undefined);
  for (const privBili of ['bili_status', 'bili_reply', 'bili_run', 'bili_config', 'bili_setup', 'bili_login_start', 'bili_login_poll']) {
    assert.equal(typeof guardFn({ name: privBili }), 'string', `${privBili} 默认必须被拦截`);
  }
  assert.equal(guardFn({ name: 'todo_write' }), undefined);
  assert.equal(typeof guardFn({ name: 'mcp__snowluma__qq_send_message' }), 'string');
  assert.equal(typeof guardFn({ name: 'mcp__basic-memory__search_notes' }), 'string');
  assert.equal(typeof guardFn({ name: 'mcp__phone__phone_tap' }), 'string');
  assert.equal(typeof guardFn({ name: 'pwsh' }), 'string');

  let blockedBiliGuard;
  applyRestrict(
    { tools: { restrict: () => {}, guard: (fn) => { blockedBiliGuard = fn; } } },
    { allowPrefixes: ['mcp__snowluma-gemini__'], allowPhone: false, allowBili: false }
  );
  assert.equal(typeof blockedBiliGuard({ name: 'bili_run' }), 'string');
  assert.equal(typeof blockedBiliGuard({ name: 'bili_search' }), 'string');
});

test('quoteTargetIsPeer, plain-text name callouts, and waitingForFirst hooks prevent out-of-turn replies', async () => {
  const bot1QQ = '100000003';
  const bot2QQ = '100000002';
  const bot1Aliases = normalizePeerAliases('Bot-Alpha（Bot-Alpha）', ['Bot-Alpha', '哦鲸鲸', '鲸鲸']);
  const bot2Aliases = normalizePeerAliases('Bot-Beta（Bot-Beta）', ['小猫', '哈基米']);

  // 1. Quote targeting peer vs self is strictly symmetrical
  assert.equal(detectAddressedOrder({
    event: { message: [{ type: 'reply', data: { id: '99' } }] },
    selfQQ: bot1QQ, peerQQ: bot2QQ, quoteTargetIsSelf: true, quoteTargetIsPeer: false,
    plainContent: '哈哈', selfAliases: bot1Aliases, peerAliases: bot2Aliases,
  }), 'self');
  assert.equal(detectAddressedOrder({
    event: { message: [{ type: 'reply', data: { id: '99' } }] },
    selfQQ: bot2QQ, peerQQ: bot1QQ, quoteTargetIsSelf: false, quoteTargetIsPeer: true,
    plainContent: '哈哈', selfAliases: bot2Aliases, peerAliases: bot1Aliases,
  }), 'peer');

  // 2. Plain-text single-bot callout ("诶，小猫，你不是站我这一边的吗") prioritizes Bot 2 on both sides
  assert.equal(detectAddressedOrder({
    event: { message: [] },
    selfQQ: bot1QQ, peerQQ: bot2QQ,
    plainContent: '诶，小猫，你不是站我这一边的吗',
    selfAliases: bot1Aliases, peerAliases: bot2Aliases,
  }), 'peer');
  assert.equal(detectAddressedOrder({
    event: { message: [] },
    selfQQ: bot2QQ, peerQQ: bot1QQ,
    plainContent: '诶，小猫，你不是站我这一边的吗',
    selfAliases: bot2Aliases, peerAliases: bot1Aliases,
  }), 'self');

  // 3. Explicit @ still overrides dual plain-text mention ("Bot-Alpha也不会喊我，可是小猫... @Bot-Beta")
  assert.equal(detectAddressedOrder({
    event: { message: [{ type: 'at', data: { qq: bot2QQ } }] },
    selfQQ: bot1QQ, peerQQ: bot2QQ,
    plainContent: '没事，Bot-Alpha也不会喊我，可是小猫，你却如此无情',
    selfAliases: bot1Aliases, peerAliases: bot2Aliases,
  }), 'peer');
  assert.equal(detectAddressedOrder({
    event: { message: [] },
    selfQQ: bot1QQ, peerQQ: bot2QQ,
    plainContent: 'Bot-Alpha和小猫今晚都在吗',
    selfAliases: bot1Aliases, peerAliases: bot2Aliases,
  }), 'random');

  // 4. Coordinator fires onRoundReset + onWaitForFirst and tracks isWaitingForFirst accurately
  const events = [];
  const coord = createPeerCoordinator({
    getCfg: () => ({
      consolePort: 3100,
      socialV2: {
        peer: {
          enabled: true,
          selfQQ: bot1QQ,
          selfName: 'Bot-Alpha（Bot-Alpha）',
          selfAliases: ['Bot-Alpha'],
          peerQQ: bot2QQ,
          peerName: 'Bot-Beta（Bot-Beta）',
          peerAliases: ['小猫'],
          groups: ['200000001'],
          maxBotRepliesPerHumanTurn: 4,
          firstDelayMs: 20,
          secondWaitMs: 5000,
          secondAfterPeerDelayMs: 30,
        },
      },
    }),
    getSelfId: () => bot1QQ,
    scheduleWake: (k, r) => events.push(`wake:${r}`),
    onRoundReset: (k) => events.push(`reset:${k}`),
    onWaitForFirst: (k) => events.push(`waitFirst:${k}`),
  });

  const r = await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1796395000, message: [] },
    plainContent: '诶，小猫，你不是站我这一边的吗',
  });
  assert.equal(r.role, 'second');
  assert.equal(coord.isWaitingForFirst('group:200000001'), true);
  assert.deepEqual(events, ['reset:group:200000001', 'waitFirst:group:200000001']);

  coord.handlePeerEvent({ type: 'turnDone', key: 'group:200000001', sent: false });
  assert.equal(coord.isWaitingForFirst('group:200000001'), false);
  assert.equal(events.length, 3);
  assert.match(events[2], /^wake:peerSkipped:/);

  // 5. randomSecondWaitMs shortens casual wait timeout below secondWaitMs
  const timedWakes = [];
  const timedCoord = createPeerCoordinator({
    getCfg: () => ({
      consolePort: 3100,
      socialV2: {
        peer: {
          enabled: true,
          selfQQ: bot1QQ,
          peerQQ: bot2QQ,
          groups: ['200000001'],
          secondWaitMs: 60000,
          randomSecondWaitMs: 3000,
        },
      },
    }),
    getSelfId: () => bot1QQ,
    scheduleWake: (k, r) => timedWakes.push(r),
    randomBit: () => 1, // peer first
  });
  const t0 = Date.now();
  const rRand = await timedCoord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1796396000, message: [] },
    plainContent: '随便说一句',
  });
  assert.equal(rRand.role, 'second');
  await new Promise((resolve) => setTimeout(resolve, 3150));
  assert.equal(timedWakes.includes('peerTimeout'), true);
  assert.ok(Date.now() - t0 < 5000);
});

test('grantAlarmBypass exempts exactly 1 due alarm message at 4/4 breaker cap and prevents leakage', async () => {
  const cfg = {
    consolePort: 3101,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ: '100000002',
        selfName: 'Bot-Beta',
        peerQQ: '100000003',
        peerName: 'Bot-Alpha',
        groups: ['200000001'],
        maxBotRepliesPerHumanTurn: 4,
      }
    }
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => '100000002',
    randomBit: () => 0,
  });

  // 推满 4/4 互聊熔断上限
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797310000, message: [{ type: 'at', data: { qq: '100000002' } }] },
    plainContent: '@Bot-Beta 记得13:40喊我'
  });
  coord.noteSelfGroupSend('group:200000001', 4);
  assert.equal(coord.canSendInGroup('group:200000001', 1).allowed, false);

  // 到点闹钟授予 1 条免熔断额度（且不叠加）
  assert.equal(coord.grantAlarmBypass('group:200000001', 1, { reason: 'timeout' }), true);
  assert.equal(coord.grantAlarmBypass('group:200000001', 1, { reason: 'timeout' }), true);
  assert.equal(coord.statusForKey('group:200000001').alarmBypass, 1);
  assert.match(coord.promptStatusLine('group:200000001'), /额外授予 1 条免熔断群发额度/);

  // 2 条超出豁免额度，1 条放行
  assert.equal(coord.canSendInGroup('group:200000001', 2).allowed, false);
  const chk1 = coord.canSendInGroup('group:200000001', 1);
  assert.equal(chk1.allowed, true);
  assert.equal(chk1.viaAlarmBypass, true);

  // 发出 1 条后额度耗尽，botReplies 保持 >= 4（熔断继续生效）
  coord.noteSelfGroupSend('group:200000001', 1);
  assert.equal(coord.statusForKey('group:200000001').alarmBypass, 0);
  assert.equal(coord.canSendInGroup('group:200000001', 1).allowed, false);

  // 未使用的豁免必须在 turn 结束或失败清理时归零，防止泄漏到后续闲聊
  coord.grantAlarmBypass('group:200000001', 1, { reason: 'cron:1' });
  assert.equal(coord.statusForKey('group:200000001').alarmBypass, 1);
  coord.notifyTurnEnded('group:200000001', { sent: false });
  assert.equal(coord.statusForKey('group:200000001').alarmBypass, 0);
  assert.equal(coord.canSendInGroup('group:200000001', 1).allowed, false);

  coord.grantAlarmBypass('group:200000001', 1, { reason: 'timeout' });
  coord.clearAlarmBypass('group:200000001');
  assert.equal(coord.statusForKey('group:200000001').alarmBypass, 0);

  // P2-1: 当 botReplies=3（normalRemaining=1）时授予 1 条 bypass，绝不叠加成 2 条超额到 5/4
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797310900, message: [{ type: 'at', data: { qq: '100000002' } }] },
    plainContent: '@Bot-Beta 新轮次'
  });
  coord.noteSelfGroupSend('group:200000001', 3);
  coord.grantAlarmBypass('group:200000001', 1, { reason: 'timeout' });
  assert.equal(coord.canSendInGroup('group:200000001', 2).allowed, false, '3/4 + 1 bypass 不得叠加到 5/4');
  const chkSingle = coord.canSendInGroup('group:200000001', 1);
  assert.equal(chkSingle.allowed, true);
  assert.equal(chkSingle.viaAlarmBypass, false);
});

test('P1-5: /api/socialV2/send-poke enforces 4/4 peer banter breaker via console-server', async () => {
  const h = await bridgeHarness({
    config: {
      socialV2: {
        peer: {
          enabled: true,
          selfQQ: '100000003',
          selfName: 'Bot-Alpha',
          peerQQ: '100000002',
          peerName: 'Bot-Beta',
          groups: ['456'],
          maxBotRepliesPerHumanTurn: 4,
        },
        tools: { sendPoke: true },
      },
    },
  });
  let server;
  try {
    h.setMode('reserved2');
    h.bot.raw = async () => ({ ok: true });
    h.bot.getGroupMemberList = async () => [{ user_id: 123 }];
    server = h.startConsoleServer();
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    const key = 'group:456';
    const st = h.getSocialV2State(key);
    const token = st.agentToken;
    assert.ok(token, 'agentToken 应已初始化');

    const postPoke = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/socialV2/send-poke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': 'fixture-console-token',
          'x-agent-token': token,
          'x-agent-call': '1',
        },
        body: JSON.stringify({ key, targetUserId: '123' }),
      });
      return { status: res.status, body: await res.json() };
    };

    // 前 4 次合法消耗 4/4 群聊配额
    for (let i = 1; i <= 4; i++) {
      const r = await postPoke();
      assert.equal(r.status, 200, `第 ${i} 次拍一拍应成功: ${JSON.stringify(r.body)}`);
    }

    // 第 5 次必须触发 429 防刷屏熔断
    const blocked = await postPoke();
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.peerBanterCapReached, true);

    // send-message 共用同一 4/4 熔断桶，同样必须被拦截
    const msgRes = await fetch(`http://127.0.0.1:${port}/api/socialV2/send-message`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': 'fixture-console-token',
        'x-agent-token': token,
        'x-agent-call': '1',
      },
      body: JSON.stringify({ key, messages: ['已被 poke 消耗完'] }),
    });
    assert.equal(msgRes.status, 429);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await h.close();
  }
});

test('banterCooldownMs: 30-minute idle cooldown auto-lifts cap symmetrically and can be disabled with 0', async () => {
  let fakeNow = Date.parse('2026-12-20T19:00:00+08:00');
  const woken = [];
  const cfg = {
    consolePort: 3100,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ: '100000003',
        selfName: 'Bot-Alpha',
        peerQQ: '100000002',
        peerName: 'Bot-Beta',
        groups: ['200000001'],
        maxBotRepliesPerHumanTurn: 6,
        banterCooldownMs: 30 * 60 * 1000,
        firstDelayMs: 20,
        banterDelayMs: 20,
      },
    },
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => '100000003',
    scheduleWake: (key, reason, opts) => woken.push({ key, reason, opts }),
    randomBit: () => 0,
    now: () => fakeNow,
  });

  // 1) 打满 6/6 上限后立即熔断
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: Math.floor(fakeNow / 1000), message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '@Bot-Alpha 聊会儿',
  });
  coord.noteSelfGroupSend('group:200000001', 6);
  const blockedNow = coord.canSendInGroup('group:200000001', 1);
  assert.equal(blockedNow.allowed, false);
  assert.match(blockedNow.reason, /无互动冷却约 30 分钟后自动解除/);
  assert.match(coord.promptStatusLine('group:200000001'), /无互动满 30 分钟后自动重置/);

  // 2) 经过 29m59s：仍保持熔断，剩余 1000ms
  fakeNow += 30 * 60 * 1000 - 1000;
  const stillBlocked = coord.canSendInGroup('group:200000001', 1);
  assert.equal(stillBlocked.allowed, false);
  assert.match(stillBlocked.reason, /无互动冷却约 1 分钟后自动解除/);
  assert.equal(coord.statusForKey('group:200000001').cooldownRemainingMs, 1000);

  // 3) 再过 1s（满 30m00s）无真人发言：自动解除限额，状态归零
  fakeNow += 1000;
  const stReset = coord.statusForKey('group:200000001');
  assert.equal(stReset.botReplies, 0);
  assert.equal(stReset.cooldownRemainingMs, 0);
  assert.equal(coord.canSendInGroup('group:200000001', 1).allowed, true);
  assert.match(coord.promptStatusLine('group:200000001'), /已发 0\/6 句/);

  // 4) 对称性：再次打满 6/6 后静默 30m，由对端 Bot 先发言应先清零再计为 1/6（不误判 7/6）
  coord.noteSelfGroupSend('group:200000001', 6);
  assert.equal(coord.canSendInGroup('group:200000001', 1).allowed, false);
  fakeNow += 30 * 60 * 1000;
  const peerRes = await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000002 },
    plainContent: '歇够了吗继续',
  });
  assert.equal(peerRes.suppressed, undefined);
  assert.equal(coord.statusForKey('group:200000001').botReplies, 1);
  assert.equal(coord.canSendInGroup('group:200000001', 5).allowed, true);

  // 5) banterCooldownMs: 0 显式关闭冷却：静默 2 小时仍保持熔断
  cfg.socialV2.peer.banterCooldownMs = 0;
  coord.noteSelfGroupSend('group:200000001', 5); // 1 + 5 = 6/6
  fakeNow += 2 * 60 * 60 * 1000;
  const noCooldown = coord.canSendInGroup('group:200000001', 1);
  assert.equal(noCooldown.allowed, false);
  assert.equal(noCooldown.reason.includes('无互动冷却'), false);
  assert.equal(coord.statusForKey('group:200000001').botReplies, 6);
});

test('isClosingOrShortAckPeerMessage suppresses short acks and tail farewells while preserving questions, @self, and meta mentions', async () => {
  const selfQQ = '100000003';
  assert.equal(isClosingOrShortAckPeerMessage('收到', { selfQQ }), true);
  assert.equal(isClosingOrShortAckPeerMessage('行', { selfQQ }), true);
  assert.equal(isClosingOrShortAckPeerMessage('晚安，笨蛋。这声是专属款，图上那个不外借。', { selfQQ }), true);
  assert.equal(isClosingOrShortAckPeerMessage('行，这顿算我的。晚安，over', { selfQQ }), true);
  assert.equal(isClosingOrShortAckPeerMessage('好了，真散了，晚安。', { selfQQ }), true);

  assert.equal(isClosingOrShortAckPeerMessage('吵死了', { selfQQ }), false);
  assert.equal(isClosingOrShortAckPeerMessage('闭嘴咯', { selfQQ }), false);
  assert.equal(isClosingOrShortAckPeerMessage('没偷。我发的是吐泡泡的Bot-Alpha，晚安笨蛋那张是猫的', { selfQQ }), false);
  assert.equal(isClosingOrShortAckPeerMessage('行行行，本小姐撤回晚安，陪聊服务重新营业', { selfQQ }), false);
  assert.equal(isClosingOrShortAckPeerMessage('晚安，明天几点喊我？', { selfQQ }), false);
  assert.equal(isClosingOrShortAckPeerMessage('收到', { event: { message: [{ type: 'at', data: { qq: selfQQ } }] }, selfQQ }), false);

  // Banter stage suppresses closing message, while waitingForFirst NEVER suppresses second speaker
  const woken = [];
  const cfg = {
    consolePort: 3100,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ,
        peerQQ: '100000002',
        peerName: 'Bot-Beta',
        groups: ['200000001'],
        maxBotRepliesPerHumanTurn: 6,
        firstDelayMs: 20,
        secondWaitMs: 5000,
        secondAfterPeerDelayMs: 20,
        banterDelayMs: 20,
      },
    },
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => selfQQ,
    scheduleWake: (k, r) => woken.push(r),
    randomBit: () => 1, // peer first
  });

  // Human turn -> waitingForFirst -> peer sends goodnight -> MUST still wake second speaker
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797950000, message: [] },
    plainContent: '晚安啦',
  });
  const firstRes = await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000002 },
    plainContent: '好的，晚安，笨蛋。这声是专属款。',
  });
  assert.equal(firstRes.suppressed, undefined);
  await new Promise((r) => setTimeout(r, 360));
  assert.equal(woken.length, 1);

  // Subsequent banter stage -> peer sends closing farewell -> suppressed
  const banterClose = await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000002 },
    plainContent: '行，这顿算我的。晚安，over',
  });
  assert.equal(banterClose.suppressed, true);
  assert.equal(banterClose.suppressReason, 'closing_or_ack');
  assert.equal(woken.length, 1);
});

test('graceFarewell allows exactly one short farewell at limit and locks cross-process via graceUsed event', async () => {
  const woken = [];
  const posted = [];
  const cfg = {
    consolePort: 3100,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ: '100000003',
        peerQQ: '100000002',
        peerName: 'Bot-Beta',
        groups: ['200000001'],
        maxBotRepliesPerHumanTurn: 6,
      },
    },
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => '100000003',
    scheduleWake: (k, r) => woken.push(r),
    fetchFn: async (url, init) => {
      posted.push({ url, body: JSON.parse(init?.body || '{}') });
      return { ok: true, json: async () => ({ ok: true }) };
    },
    randomBit: () => 0,
  });

  // Set peerApiUrl so graceUsed event is sent
  cfg.socialV2.peer.peerApiUrl = 'http://127.0.0.1:3101';

  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797951000, message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '@Bot-Alpha 聊会儿',
  });
  coord.noteSelfGroupSend('group:200000001', 6);

  // Rejects long farewell, multi-message, and question
  assert.equal(isShortGraceFarewell(['晚安，' + '啊'.repeat(40)]), false);
  assert.equal(isShortGraceFarewell(['散了', '晚安']), false);
  assert.equal(isShortGraceFarewell(['晚安，明天几点？']), false);
  assert.equal(isShortGraceFarewell(['晚安，撤回晚安']), false);
  assert.equal(coord.canSendInGroup('group:200000001', 1, { allowGraceFarewell: true, texts: ['晚安，明天几点？'] }).allowed, false);
  assert.equal(coord.canSendInGroup('group:200000001', 2, { allowGraceFarewell: true, texts: ['散了', '晚安'] }).allowed, false);
  assert.equal(coord.canSendInGroup('group:200000001', 1, { allowGraceFarewell: true, texts: ['行，' + '字'.repeat(40) + '晚安'] }).allowed, false);

  // Status line at 6/6 mentions grace farewell
  assert.match(coord.promptStatusLine('group:200000001'), /仅保留 1 次简短告别宽限/);

  // Allows 1 short farewell
  const graceCheck = coord.canSendInGroup('group:200000001', 1, { allowGraceFarewell: true, texts: ['散了，晚安。'] });
  assert.equal(graceCheck.allowed, true);
  assert.equal(graceCheck.viaGraceFarewell, true);
  coord.noteSelfGroupSend('group:200000001', 1); // now 7/6
  coord.markGraceFarewellUsed('group:200000001');
  assert.equal(coord.statusForKey('group:200000001').graceUsed, true);
  assert.equal(posted.some((p) => p.body?.type === 'graceUsed'), true);
  assert.match(coord.promptStatusLine('group:200000001'), /告别宽限已用完/);
  assert.equal(coord.canSendInGroup('group:200000001', 1, { allowGraceFarewell: true, texts: ['再晚安一次'] }).allowed, false);

  // Peer receiving graceUsed event on a fresh 6/6 round locks grace too
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797951100, message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '@Bot-Alpha 新轮次',
  });
  coord.noteSelfGroupSend('group:200000001', 6);
  coord.handlePeerEvent({ type: 'graceUsed', key: 'group:200000001' });
  assert.equal(coord.statusForKey('group:200000001').graceUsed, true);
  assert.equal(coord.canSendInGroup('group:200000001', 1, { allowGraceFarewell: true, texts: ['晚安'] }).allowed, false);
});

test('notifyTurnEnded skips stale turnDone(sent=false) after a newer human round or queued human wake', async () => {
  const posted = [];
  const cfg = {
    consolePort: 3100,
    socialV2: {
      peer: {
        enabled: true,
        selfQQ: '100000003',
        peerQQ: '100000002',
        peerApiUrl: 'http://127.0.0.1:3101',
        groups: ['200000001'],
      },
    },
  };
  const coord = createPeerCoordinator({
    getCfg: () => cfg,
    getSelfId: () => '100000003',
    fetchFn: async (_url, init) => {
      posted.push(JSON.parse(init?.body || '{}'));
      return { ok: true, json: async () => ({ ok: true }) };
    },
    randomBit: () => 0,
  });

  // Start round 1
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797952000, message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '第一轮',
  });
  coord.noteTurnStarted('group:200000001');

  // Round 2 arrives before round 1 ends
  await coord.handleGroupInbound('group:200000001', {
    event: { user_id: 100000001, time: 1797952010, message: [{ type: 'at', data: { qq: '100000003' } }] },
    plainContent: '第二轮',
  });

  // Round 1 ends with sent=false -> must NOT post turnDone for round 2!
  coord.notifyTurnEnded('group:200000001', { sent: false });
  assert.equal(posted.length, 0);

  // Start round 2 and end with hasQueuedHumanWake=true & sent=false -> must NOT post turnDone
  coord.noteTurnStarted('group:200000001');
  coord.notifyTurnEnded('group:200000001', { sent: false, hasQueuedHumanWake: true });
  assert.equal(posted.length, 0);

  // Clean round 2 finish with sent=false -> DOES post turnDone
  coord.noteTurnStarted('group:200000001');
  coord.notifyTurnEnded('group:200000001', { sent: false });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'turnDone');
});

test('/api/socialV2/send-message auto-stashes capped peer_cap_draft on 429 and allows one short grace farewell', async () => {
  const h = await bridgeHarness({
    config: {
      socialV2: {
        peer: {
          enabled: true,
          selfQQ: '100000003',
          selfName: 'Bot-Alpha',
          peerQQ: '100000002',
          peerName: 'Bot-Beta',
          groups: ['456'],
          maxBotRepliesPerHumanTurn: 2,
        },
        tools: { sendMessage: true, sendPoke: true },
      },
    },
  });
  let server;
  try {
    h.setMode('reserved2');
    h.bot.raw = async () => ({ ok: true });
    h.bot.getGroupMemberList = async () => [{ user_id: 123 }];
    h.bot.sendGroupMsg = async () => ({ message_id: 9001 });
    server = h.startConsoleServer();
    await new Promise((r) => server.once('listening', r));
    const port = server.address().port;
    const key = 'group:456';
    const st = h.getSocialV2State(key);
    const token = st.agentToken;

    // Seed a manual pendingThought to ensure auto-stash pruning does not delete manual entries
    st.pendingThoughts = [{ text: '手动备忘', createdAt: Date.now(), expiresAt: Date.now() + 3600_000, motivation: 'manual' }];

    const postSend = async (messages) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/socialV2/send-message`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-console-token': 'fixture-console-token',
          'x-agent-token': token,
          'x-agent-call': '1',
        },
        body: JSON.stringify({ key, messages }),
      });
      return { status: res.status, body: await res.json() };
    };

    const postPoke = async () => fetch(`http://127.0.0.1:${port}/api/socialV2/send-poke`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': 'fixture-console-token',
        'x-agent-token': token,
        'x-agent-call': '1',
      },
      body: JSON.stringify({ key, targetUserId: '123' }),
    });

    // Exhaust 2/2 limit via poke
    assert.equal((await postPoke()).status, 200);
    assert.equal((await postPoke()).status, 200);

    // 3 non-farewell sends -> 429 + auto-stash capped at 2 drafts while keeping manual note
    const b1 = await postSend(['第一条被拦下的长回复内容']);
    assert.equal(b1.status, 429);
    assert.equal(b1.body.draftStashed, true);
    assert.match(b1.body.error, /无需再手动调 qq_memory_append 重复记录/);

    const b2 = await postSend(['第二条被拦下的长回复内容']);
    const b3 = await postSend(['第三条被拦下的长回复内容']);
    assert.equal(b2.status, 429);
    assert.equal(b3.status, 429);

    const drafts = st.pendingThoughts.filter((t) => t.source === 'peer_cap_draft');
    assert.equal(drafts.length, 2, 'auto-stash drafts must be capped at 2');
    assert.match(drafts[0].text, /第二条/);
    assert.match(drafts[1].text, /第三条/);
    assert.ok(drafts.every((d) => d.expiresAt < Date.now() + 25 * 3600_000));
    assert.equal(st.pendingThoughts.some((t) => t.text === '手动备忘'), true);

    // One short farewell passes with 200 & viaGraceFarewell: true
    const g1 = await postSend(['散了吧，晚安。']);
    assert.equal(g1.status, 200, JSON.stringify(g1.body));
    assert.equal(g1.body.viaGraceFarewell, true);

    // Second short farewell is blocked with 429
    const g2 = await postSend(['真的晚安啦。']);
    assert.equal(g2.status, 429);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    await h.close();
  }
});
