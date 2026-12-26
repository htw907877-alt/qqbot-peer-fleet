import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import http from 'node:http';

let failures = 0;
async function test(name, run) {
  const h = await bridgeHarness();
  try { await run(h); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.message); }
  finally { await h.close(); }
}
await test('closed-agent session is not reused after switching to chat', async (h) => {
  h.setMode('closed-agent');
  const privileged = await h.ensureSession('private:123');
  h.setMode('chat');
  const restricted = await h.ensureSession('private:123');
  assert.notEqual(restricted, privileged);
  assert.equal(h.calls.created.at(-1).agentPreset, 'qq-chat');
  assert.ok(h.calls.cancelled.includes(privileged));
});
await test('unavailable preset catalogue fails closed for QQ and learner sessions', async (h) => {
  h.setPresets([]);
  assert.equal(h.resolvePresetName('missing', { strict: true }), '');
  await assert.rejects(h.ensureSession('group:456'));
  await assert.rejects(h.ensureSlangLearnerSession());
  assert.equal(h.calls.created.length, 0);
});
await test('session creation crossing a mode change never accepts stale permissions', async (h) => {
  h.setMode('closed-agent');
  let release;
  const original = h.api.sessions.create;
  h.api.sessions.create = async (params) => {
    const result = await original(params);
    await new Promise((resolve) => { release = resolve; });
    return result;
  };
  const pending = h.ensureSession('private:123');
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  h.setMode('chat');
  release();
  await assert.rejects(pending);
  assert.equal(h.state.sessions['private:123'], undefined);
});
await test('queued send rechecks allowlist at actual transport time', async (h) => {
  const sending = h.sendToQQ('group:456', 'fixture');
  h.cfg.allow.groups = [];
  await sending;
  assert.equal(h.calls.sent.length, 0);
});
await test('old prompt completion cannot delete replacement queue after reset', async (h) => {
  const release = [];
  h.api.sessions.prompt = async () => {
    await new Promise((resolve) => release.push(resolve));
    return { result: { ok: true, value: {} } };
  };
  const first = h.deliverPrompt('group:456', 'first');
  while (release.length < 1) await new Promise((resolve) => setImmediate(resolve));
  h.drainPromptQueue('group:456', 'reset');
  const second = h.deliverPrompt('group:456', 'second');
  while (release.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const replacement = h.promptQueues.get('group:456');
  release[0](); await first;
  assert.equal(h.promptQueues.get('group:456'), replacement);
  release[1](); await second;
});
await test('same-policy sessions are reused but legacy unlabelled sessions are replaced', async (h) => {
  const first = await h.ensureSession('private:123');
  assert.equal(await h.ensureSession('private:123'), first);
  delete h.state.sessionPolicies['private:123'];
  assert.notEqual(await h.ensureSession('private:123'), first);
});
await test('reset during model selection cannot return a detached session', async (h) => {
  h.api.sessions.selectModel = async () => {
    h.resetEpoch();
    return { result: { ok: true, value: { selected: {} } } };
  };
  await assert.rejects(h.ensureSession('private:123'));
  assert.equal(h.state.sessions['private:123'], undefined);
});
await test('malformed HTTP request targets return 400 without hanging', async (h) => {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: 'http://[', method: 'GET' }, (response) => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.setTimeout(1500, () => request.destroy(new Error('request hung')));
      request.end();
    });
    assert.equal(status, 400);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
{ // 控制台重置路径必须与 retireSession 一样：清掉权限元数据并终止 DSH 侧排队的工作。
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const sessionId = await h.ensureSession('private:123');
    assert.ok(h.state.sessionPolicies['private:123'], 'policy should exist before reset');
    h.calls.cancelled.length = 0;
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/session/reset', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' } }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('reset request hung')));
      request.end(JSON.stringify({ key: 'private:123' }));
    });
    assert.equal(status, 200);
    assert.equal(h.state.sessions['private:123'], undefined);
    assert.equal(h.state.sessionPolicies['private:123'], undefined, 'policy must not be orphaned by reset');
    assert.ok(h.calls.cancelled.includes(sessionId), 'reset must stop the retired DSH session');
    console.log('PASS console reset drops the session policy and stops the retired DSH session');
  } catch (error) { failures++; console.error('FAIL console reset cleanup:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
{
  const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  let body;
  const h = await bridgeHarness({ globals: {
    safeFetchBuffer: async () => ({ buffer: image }),
    validateFetchUrl: async () => { throw new Error('must fetch validated bytes instead of passing a URL'); },
    fetch: async (_url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 1 } }) };
    },
  } });
  try {
    await h.sendStickerV2('group:456', 'fixture-sticker');
    assert.equal(body.message.find((part) => part.type === 'image').data.file, 'base64://' + image.toString('base64'));
    console.log('PASS sticker sending gives OneBot validated bytes, never a URL to refetch');
  } catch (error) { failures++; console.error('FAIL safe sticker sending:', error.message); }
  finally { await h.close(); }
}
// agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
// 因此仅靠控制台令牌挡不住 QQ 群里的 AI。人格/提示词/思考强度/白名单/重启等管理端点
// 必须对 agent token 一律 403，否则 AI 能改写自己的系统提示词或给自己提权。
{
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data }));
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const adminOnly = { 'x-console-token': 'fixture-console-token' };
    const asAgent = { ...adminOnly, 'x-agent-token': 'fixture-agent-token' };
    const mustDeny = [
      ['GET', '/api/roles'], ['GET', '/api/roles/content?name=x'], ['GET', '/api/roles?x=1'],
      ['POST', '/api/roles/create'], ['POST', '/api/roles/update'],
      ['POST', '/api/roles/rename'], ['POST', '/api/roles/delete'],
      ['GET', '/api/preset/sim-prompt'], ['POST', '/api/preset/sim-prompt'],
      ['GET', '/api/preset/sim-prompt/backups'], ['POST', '/api/preset/sim-prompt/restore'],
      ['GET', '/api/dsh/model'], ['POST', '/api/dsh/effort'],
      ['GET', '/api/whitelist'], ['POST', '/api/whitelist'], ['POST', '/api/restart'],
      ['POST', '/api/console/token'], ['GET', '/api/role'], ['POST', '/api/role'],
    ];
    for (const [method, path] of mustDeny) {
      const res = await call(path, method, asAgent, method === 'POST' ? {} : undefined);
      assert.equal(res.status, 403, `${method} ${path} 必须对 agent token 拒绝，实际 HTTP ${res.status}`);
    }
    // 绕过尝试：路径穿越与重复斜杠在 URL 解析后仍需被拒
    for (const path of ['/api/roles/../roles', '/api//roles', '/api/./roles', '/api/roles/']) {
      const res = await call(path, 'GET', asAgent);
      assert.notEqual(res.status, 200, `${path} 不得绕过 agent token 限制（实际 HTTP ${res.status}）`);
    }
    // 允许面：AI 真正需要的只读接口不应被误伤
    const allowed = await call('/api/status', 'GET', asAgent);
    assert.equal(allowed.status, 200, '/api/status 应对 agent token 放行');
    // 同一批管理端点，管理员（仅控制台令牌）应可正常访问
    const adminOk = await call('/api/dsh/model', 'GET', adminOnly);
    assert.equal(adminOk.status, 200, '管理员应能访问 /api/dsh/model');
    console.log('PASS agent token cannot reach persona/prompt/effort/whitelist admin endpoints');
  } catch (error) { failures++; console.error('FAIL agent token admin isolation:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
// ── 控制台入口的传输层防护：Host 头 + 令牌定长比较 + /api/authorize/read 鉴权 ──
// 这三条都是「审计发现 → 加固」的结果，钉住它们以防以后被无意改回去。
{
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data }));
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const admin = { 'x-console-token': 'fixture-console-token' };

    // ① DNS rebinding 硬化：非本机 Host 一律拒绝（即使带着正确的控制台令牌）。
    // 注意 Host 必须走 headers（Node 会用 options.host 覆盖它，那样测不到伪造 Host）。
    for (const host of ['evil.example.com:' + port, '127.0.0.1:1', 'localhost']) {
      const res = await call('/api/status', 'GET', { ...admin, host });
      assert.equal(res.status, 403, `Host=${host} 必须被拒绝，实际 HTTP ${res.status}`);
    }
    // 合法的三个 Host 都要放行（127.0.0.1 / localhost / [::1] 加实际端口）
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const res = await call('/api/status', 'GET', { ...admin, host });
      assert.equal(res.status, 200, `Host=${host} 应被接受，实际 HTTP ${res.status}`);
    }

    // ② 令牌比较必须是定长：错长度/错内容的令牌都不得通过（不能因为"前缀对"就放行）。
    for (const token of ['fixture-console-token-x', 'fixture-console-toke', 'FIXTURE-CONSOLE-TOKEN']) {
      const res = await call('/api/status', 'GET', { 'x-console-token': token });
      assert.equal(res.status, 401, `令牌「${token}」不得通过鉴权，实际 HTTP ${res.status}`);
    }
    // ?token= 入口已移除（2026-11-11，URL 令牌会留在浏览器历史）：即使令牌正确也必须拒绝。
    const urlToken = await call(`/api/status?token=${encodeURIComponent('fixture-console-token')}`, 'GET');
    assert.equal(urlToken.status, 401, 'URL 携带正确令牌也不得通过鉴权');
    const noHeader = await call('/api/status', 'GET');
    assert.equal(noHeader.status, 401, '不带令牌必须被拒绝');

    // ③ /api/authorize/read 不再接受空令牌（它曾对 agent 流量开放 ⇒ 成为免鉴权入口）。
    const noToken = await call('/api/authorize/read', 'POST', { ...admin, 'x-agent-token': 'x' }, { key: 'group:456' });
    assert.equal(noToken.status, 403, '空会话令牌必须被拒绝');
    console.log('PASS console rejects foreign Host headers, non-exact tokens and token-less authorize/read');
  } catch (error) { failures++; console.error('FAIL console transport guards:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
// ── /api/socialV2/memory-update (pendingTask): qq_task_done 端到端链路回归 ──
// 2026-11-23 曾因 bridge.js 漏向 console-server.js 注入 prunePendingTaskHistory 导致 HTTP 500。
{
  const h = await bridgeHarness({ config: { mode: 'reserved2' } });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (reqPath, method = 'POST', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path: reqPath, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => {
            try { resolve({ status: response.statusCode, body: JSON.parse(data) }); }
            catch { resolve({ status: response.statusCode, body: data }); }
          });
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const admin = { 'x-console-token': 'fixture-console-token' };
    const key = 'private:123';
    const rejectedPast = await call('/api/socialV2/memory-append', 'POST', admin, {
      key,
      category: 'pendingTask',
      content: '去年旧闹钟测试',
      extra: { dueAt: '2025-12-25T10:00:00+08:00' },
    });
    assert.equal(rejectedPast.status, 400, `past dueAt 应返回 400，实际: ${JSON.stringify(rejectedPast.body)}`);
    assert.equal(rejectedPast.body.ok, false);

    const taskContent = '下午 14:10 喊他起来背单词';
    const appended = await call('/api/socialV2/memory-append', 'POST', admin, {
      key,
      category: 'pendingTask',
      content: taskContent,
      extra: { dueAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    assert.equal(appended.status, 200);
    assert.equal(appended.body.ok, true);

    const updated = await call('/api/socialV2/memory-update', 'POST', admin, {
      key,
      category: 'pendingTask',
      oldContent: taskContent,
      newExtra: { status: 'done', note: '已准时提醒' },
    });
    assert.equal(updated.status, 200, `memory-update 应返回 200，实际: ${JSON.stringify(updated.body)}`);
    assert.equal(updated.body.ok, true);
    const st = h.getSocialV2State(key);
    assert.equal(st.pendingTasks.length, 1);
    assert.equal(st.pendingTasks[0].status, 'done');
    assert.equal(st.pendingTasks[0].note, '已准时提醒');
    assert.ok(Number.isFinite(st.pendingTasks[0].doneAt));
    console.log('PASS console /api/socialV2/memory-update marks pendingTask done and prunes history');
  } catch (error) { failures++; console.error('FAIL console memory-update pendingTask:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// ── /api/dsh/model：deps.modelCatalogInFlight 读写回归 ────────────────────────
{
  const h = await bridgeHarness({
    config: { mode: 'reserved2', dsh: { authToken: 'fixture-only', provider: 'openai-compat', model: 'auto/deepseek-v4.1-flash', reasoningEffort: 'high' } },
  });
  h.api.callUnary = async (method) => {
    if (method === 'session.modelCatalog') {
      return {
        result: {
          ok: true,
          value: {
            groups: [{
              id: 'openai-compat',
              models: [{
                id: 'auto/deepseek-v4.1-flash',
                reasoning: { defaultEffort: 'high', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
              }],
            }],
          },
        },
      };
    }
    return { result: { ok: true, value: {} } };
  };
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const unhandled = [];
    const onRejection = (err) => unhandled.push(err);
    process.on('unhandledRejection', onRejection);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
        headers: { 'x-console-token': 'fixture-console-token' },
      });
      const body = await res.json();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(res.status, 200);
      assert.equal(body.catalogSource, 'dsh');
      assert.deepEqual(body.options, ['low', 'high']);
      assert.equal(unhandled.length, 0, `unexpected unhandledRejection: ${unhandled[0]?.message}`);
      console.log('PASS console /api/dsh/model reads catalog via deps.modelCatalogInFlight cleanly');
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  } catch (error) { failures++; console.error('FAIL console /api/dsh/model:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

await test('slang learner session uses configured slang model override independently of main chat model', async (h) => {
  const selections = [];
  h.api.sessions.selectModel = async ({ sessionId, provider, model, reasoningEffort }) => {
    selections.push({ sessionId, provider, model, reasoningEffort });
    return { result: { ok: true, value: { selected: { provider, model, reasoningEffort } } } };
  };
  h.cfg.dsh.provider = 'openai-compat';
  h.cfg.dsh.model = 'gemini4/gemini-4-hydrogen-xhigh';
  h.cfg.dsh.reasoningEffort = 'low';
  h.cfg.slang.provider = 'openai-compat';
  h.cfg.slang.model = 'auto/deepseek-v4.1-flash';
  h.cfg.slang.reasoningEffort = 'low';

  const sid = await h.ensureSlangLearnerSession();
  assert.equal(selections.length, 1);
  assert.deepEqual(selections[0], {
    sessionId: sid,
    provider: 'openai-compat',
    model: 'auto/deepseek-v4.1-flash',
    reasoningEffort: 'low',
  });
  // Idempotent when spec unchanged
  assert.equal(await h.ensureSlangLearnerSession(), sid);
  assert.equal(selections.length, 1);
  // Updating slang.reasoningEffort re-applies cleanly without recreating session
  h.cfg.slang.reasoningEffort = 'high';
  assert.equal(await h.ensureSlangLearnerSession(), sid);
  assert.equal(selections.length, 2);
  assert.equal(selections[1].reasoningEffort, 'high');
});

{
  // 回归测试：DSH turn/end 报错（如 429 quota）时必须把 error.message 传给通道失败检测，
  // 即使同回合先前已有工具动作（actionTaken=true）也不得误判通道健康而卡死在冷却模型上。
  const frames = [];
  let notifyFrame = null;
  let muxClosed = false;
  const pushFrame = (frame) => {
    frames.push(frame);
    if (notifyFrame) { const r = notifyFrame; notifyFrame = null; r(); }
  };
  async function* testMux(_filter, signal) {
    signal?.addEventListener('abort', () => {
      muxClosed = true;
      if (notifyFrame) { const r = notifyFrame; notifyFrame = null; r(); }
    }, { once: true });
    while (!muxClosed && !signal?.aborted) {
      if (frames.length > 0) {
        yield frames.shift();
      } else {
        await new Promise((r) => { notifyFrame = r; });
      }
    }
  }
  const h = await bridgeHarness({
    config: {
      mode: 'reserved2',
      dsh: {
        provider: 'openai-compat',
        model: 'ai-studio/gemini-4-hydrogen',
        fallbackChain: [
          'openai-compat/ai-studio/gemini-4-hydrogen',
          'openai-compat/gemini4/gemini-4-hydrogen-xhigh',
          'openai-compat/gemini4/gemini-4-argon-high',
        ],
      },
    },
    apiEventsMux: testMux,
  });
  try {
    h.setMode('reserved2');
    const muxTask = h.pumpMux();
    const sid = await h.ensureSession('private:123');

    // Case 1: 无动作 + 429 quota 错误 → 立即降级到 fallbackChain 下一项（无需等 2 次）
    pushFrame({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/start', data: { turn: 1 } } } });
    await new Promise((r) => setTimeout(r, 15));
    pushFrame({
      payload: {
        type: 'session/event',
        sessionId: sid,
        event: {
          type: 'turn/end',
          data: {
            turn: 1,
            text: '',
            reason: { kind: 'error', error: { message: '429: {"message":"You exceeded your current quota"}' } },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.cfg.dsh.model, 'gemini4/gemini-4-hydrogen-xhigh', '429 turn/end error triggers immediate fallback');

    // Case 2: 本回合先发生过动作（actionTaken=true），随后发生 429 错误 → 仍应降级而非清零失败计数
    const st = h.getSocialV2State('private:123');
    pushFrame({ payload: { type: 'session/event', sessionId: sid, event: { type: 'turn/start', data: { turn: 2 } } } });
    await new Promise((r) => setTimeout(r, 15));
    st.lastActionAt = Date.now() + 5;
    pushFrame({
      payload: {
        type: 'session/event',
        sessionId: sid,
        event: {
          type: 'turn/end',
          data: {
            turn: 2,
            text: '',
            reason: { kind: 'error', error: { message: '429: You exceeded your current quota' } },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.cfg.dsh.model, 'gemini4/gemini-4-argon-high', 'actionTaken=true does not mask channel 429 error');
    console.log('PASS turn/end 429 error triggers immediate fallback even after mid-turn action');
    void muxTask;
  } catch (error) {
    failures++;
    console.error('FAIL turn/end fallback test:', error.message);
  } finally {
    await h.close();
  }
}

await test('console POST /api/dsh/model updates live channel and rejects agent tokens', async (h) => {
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const sid = await h.ensureSession('private:123');
    h.state.activeAgentToken = 'fixture-agent-token-for-dsh-model';
    // Register live agent token if session token exists
    const tokenRes = await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': 'fixture-console-token',
      },
      body: JSON.stringify({
        provider: 'openai-compat',
        model: 'auto/kimi-k3.1-pro',
        reasoningEffort: 'low',
        fallbackChain: ['openai-compat/auto/kimi-k3.1-pro', 'openai-compat/auto/deepseek-v4.1-flash'],
      }),
    });
    const body = await tokenRes.json();
    assert.equal(tokenRes.status, 200);
    assert.equal(body.ok, true);
    assert.equal(h.cfg.dsh.provider, 'openai-compat');
    assert.equal(h.cfg.dsh.model, 'auto/kimi-k3.1-pro');
    assert.equal(h.cfg.dsh.reasoningEffort, 'low');
    assert.deepEqual([...h.cfg.dsh.fallbackChain], ['openai-compat/auto/kimi-k3.1-pro', 'openai-compat/auto/deepseek-v4.1-flash']);
    void sid;

    // Agent token must be rejected 403
    const agentRes = await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-token': 'fixture-console-token',
        'x-agent-token': 'any-agent-token',
      },
      body: JSON.stringify({ provider: 'openai-compat', model: 'auto/deepseek-v4.1-flash' }),
    });
    assert.equal(agentRes.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

await test('console POST /api/dsh/model validates against DSH modelCatalog and reports lastModelApply', async (h) => {
  h.api.callUnary = async (method) => {
    if (method === 'session.modelCatalog') {
      return {
        result: {
          ok: true,
          value: {
            groups: [
              {
                id: 'openai-compat',
                models: [
                  { id: 'provider-a/fast-flash', reasoning: { efforts: [{ id: 'high' }] } },
                ],
              },
              {
                id: 'anthropic-compat',
                models: [
                  { id: 'provider-b/glm-flash', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] } },
                ],
              },
            ],
          },
        },
      };
    }
    return { result: { ok: true, value: {} } };
  };
  const selectCalls = [];
  let failSelect = false;
  h.api.sessions.selectModel = async ({ sessionId, provider, model, reasoningEffort }) => {
    selectCalls.push({ sessionId, provider, model, reasoningEffort });
    if (failSelect) throw new Error('session/model-unavailable: test failure');
    return { result: { ok: true, value: { selected: { provider, model, reasoningEffort } } } };
  };

  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;

    // 1. Mismatched provider/model is rejected 400 and points to anthropic-compat
    const badRes = await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify({ provider: 'openai-compat', model: 'provider-b/glm-flash', reasoningEffort: 'max' }),
    });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.match(badBody.error, /anthropic-compat/);

    // 2. Valid anthropic-compat switch passes catalog check and applies on next ensureSession
    const okRes = await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify({ provider: 'anthropic-compat', model: 'provider-b/glm-flash', reasoningEffort: 'max' }),
    });
    assert.equal(okRes.status, 200);
    await h.ensureSession('private:123');
    assert.equal(selectCalls.at(-1).provider, 'anthropic-compat');
    assert.equal(selectCalls.at(-1).model, 'provider-b/glm-flash');
    assert.equal(selectCalls.at(-1).reasoningEffort, 'max');

    const getOk = await (await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      headers: { 'x-console-token': 'fixture-console-token' },
    })).json();
    assert.equal(getOk.lastModelApply?.ok, true);
    assert.equal(getOk.lastModelApply?.appliedProvider, 'anthropic-compat');
    assert.equal(getOk.lastModelApply?.appliedModel, 'provider-b/glm-flash');

    // 3. If selectModel fails later, lastModelApply exposes the error instead of hiding it
    failSelect = true;
    const sw2 = await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' },
      body: JSON.stringify({ provider: 'openai-compat', model: 'provider-a/fast-flash', reasoningEffort: 'high' }),
    });
    assert.equal(sw2.status, 200);
    await h.ensureSession('private:123');
    const getFail = await (await fetch(`http://127.0.0.1:${port}/api/dsh/model`, {
      headers: { 'x-console-token': 'fixture-console-token' },
    })).json();
    assert.equal(getFail.lastModelApply?.ok, false);
    assert.match(getFail.lastModelApply?.error, /model-unavailable/);
    assert.equal(getFail.lastModelApply?.appliedProvider, 'anthropic-compat');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

if (failures) process.exitCode = 1;
