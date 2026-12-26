// 睡眠定时器「丢失」误报修复回归测试（2026-11-11）。
// 根因：scheduleWakeV2 调度唤醒时有意清掉 sleepTimer（8s 合并窗口），但 sleepUntil
// 仍在未来 —— 10s 清扫把这当断链，反复「重新武装」（日志 65+ 次），还可能双唤醒。
// 钉住：
//   1. 唤醒已计划/排队时不再误报补武装；
//   2. 真断链（无唤醒在途、不忙）仍会被补上；
//   3. 到期闹钟的兑现语义不变；
//   4. 当前模式不允许的会话不空转。
import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';

let failures = 0;
async function test(name, run) {
  const h = await bridgeHarness();
  try { await run(h); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.message); }
  finally { await h.close(); }
}

const KEY = 'group:456';
const futureSleep = (st, ms = 3600000) => {
  st.wakeConfig = { sleepUntil: new Date(Date.now() + ms).toISOString(), infinite: false };
  st.sleepTimer = null;
};

await test('pending wake window is not a lost timer', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  futureSleep(st);
  st.pendingWakeTimer = setTimeout(() => {}, 100000);
  st.pendingWakeTimer.unref?.();
  try {
    h.enforceSleepDeadlineV2(KEY, st);
    assert.equal(st.sleepTimer, null, '唤醒在途时不得误报补武装');
  } finally { clearTimeout(st.pendingWakeTimer); st.pendingWakeTimer = null; }
});

await test('queued wakes are not a lost timer', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  futureSleep(st);
  st.pendingWakeReasons = [{ reason: 'message', seq: 1 }];
  h.enforceSleepDeadlineV2(KEY, st);
  assert.equal(st.sleepTimer, null, '唤醒排队时不得误报补武装');
});

await test('a genuinely lost timer is still re-armed', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  futureSleep(st);
  h.enforceSleepDeadlineV2(KEY, st);
  assert.ok(st.sleepTimer, '真断链（无唤醒在途）必须补武装');
  clearTimeout(st.sleepTimer); st.sleepTimer = null;
});

await test('overdue alarm still fires a timeout wake', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  st.wakeConfig = { sleepUntil: new Date(Date.now() - 10000).toISOString(), infinite: false };
  st.sleepTimer = null;
  h.enforceSleepDeadlineV2(KEY, st);
  assert.ok(st.pendingWakeTimer, '到期闹钟必须兑现为待唤醒');
  assert.equal(st.pendingWakeReason, 'timeout');
  clearTimeout(st.pendingWakeTimer); st.pendingWakeTimer = null;
});

await test('sessions disallowed by mode are skipped', async (h) => {
  h.setMode('closed-agent'); // 仅管理员私聊，群聊不允许
  const st = h.getSocialV2State(KEY);
  futureSleep(st);
  h.enforceSleepDeadlineV2(KEY, st);
  assert.equal(st.sleepTimer, null, '模式不允许的会话不得武装/空转');
});

await test('P0-1: busy session with overdue pendingTask does not re-arm or trigger timeout storm', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  st.wakeConfig = { sleepUntil: null, infinite: true };
  st.pendingTasks = [{ text: '过期未销账任务', dueAt: Date.now() - 10_000, status: 'pending', createdAt: Date.now() - 60_000 }];
  st.pendingWakeTimer = setTimeout(() => {}, 100000);
  st.pendingWakeTimer.unref?.();
  try {
    h.enforceSleepDeadlineV2(KEY, st);
    assert.equal(st.wakeConfig.sleepUntil, null, '繁忙时不得把过期 pendingTask 写入 sleepUntil');
    assert.equal(st.pendingWakeReason ?? null, null, '繁忙时不得立刻触发 timeout');
  } finally {
    clearTimeout(st.pendingWakeTimer);
    st.pendingWakeTimer = null;
  }
});

await test('P0-1: unclosed overdue pendingTask nudges once then respects 120s re-arm cooldown', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  st.wakeConfig = { sleepUntil: null, infinite: true };
  st.pendingTasks = [{ text: '未销账提醒', dueAt: Date.now() - 15_000, status: 'pending', createdAt: Date.now() - 60_000 }];

  h.enforceSleepDeadlineV2(KEY, st);
  assert.ok(st.pendingWakeTimer, '首次空闲过期待办应触发一次补提醒');
  assert.equal(st.pendingWakeReason, 'timeout');
  clearTimeout(st.pendingWakeTimer);
  st.pendingWakeTimer = null;
  st.pendingWakeReason = null;
  st.wakeConfig.sleepUntil = null;
  st.wakeConfig.infinite = true;

  // 立即再次巡检：必须受 120s 冷却拦截，不再重复武装或重发
  h.enforceSleepDeadlineV2(KEY, st);
  assert.equal(st.wakeConfig.sleepUntil, null, '120s 冷却期内不得重新武装过期 sleepUntil');
  assert.equal(st.pendingWakeTimer ?? null, null, '120s 冷却期内不得重发 timeout');
});

await test('P0-1: setupSleepTimerV2 with delay <= 0 respects busy guard and 30s cooldown', async (h) => {
  h.setMode('reserved2');
  const st = h.getSocialV2State(KEY);
  const pastIso = new Date(Date.now() - 10_000).toISOString();
  st.wakeConfig = { sleepUntil: pastIso, infinite: false };
  st.pendingWakeReasons = [{ reason: 'message', seq: 1 }];
  h.setupSleepTimerV2(KEY);
  assert.equal(st.wakeConfig.sleepUntil, pastIso, '有待发唤醒队列时 setupSleepTimerV2 不得直接抢跑 sendWakePromptV2');
  st.pendingWakeReasons = [];
});

if (failures > 0) { console.error(`${failures} 个测试失败`); process.exit(1); }
console.log('\n✅ 睡眠定时器回归测试通过');