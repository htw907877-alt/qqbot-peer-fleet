import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import { OneBotWebSocketClient, SnowLumaWebSocketClient, text } from '../src/onebot-client.js';

test('text() produces standard OneBot v11 text segment', () => {
  assert.deepEqual(text('hello'), { type: 'text', data: { text: 'hello' } });
  assert.deepEqual(text(null), { type: 'text', data: { text: '' } });
  assert.equal(SnowLumaWebSocketClient, OneBotWebSocketClient);
});

test('OneBotWebSocketClient authenticates with Bearer token, sends RPC actions, handles errors, and dispatches events', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();

  let seenAuth = '';
  const receivedActions = [];

  wss.on('connection', (ws, req) => {
    seenAuth = req.headers.authorization || '';
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'));
      receivedActions.push(msg.action);
      if (msg.action === 'get_login_info') {
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 100000002, nickname: 'Bot-Alpha' }, echo: msg.echo }));
      } else if (msg.action === 'send_group_msg') {
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 42 }, echo: msg.echo }));
      } else if (msg.action === 'send_private_msg') {
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 43 }, echo: msg.echo }));
      } else if (msg.action === 'get_image') {
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { url: 'https://example.com/a.png', file: 'abc.png' }, echo: msg.echo }));
      } else if (msg.action === 'fetch_face_entity') {
        ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { q_des: '微笑', url: 'https://example.com/face.png' }, echo: msg.echo }));
      } else if (msg.action === 'fail_action') {
        ws.send(JSON.stringify({ status: 'failed', retcode: 1400, wording: 'bad params', data: null, echo: msg.echo }));
      }
    });

    setTimeout(() => {
      ws.send(JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 100000001, self_id: 100000002, message: [text('hi')] }));
      ws.send(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 200000001, user_id: 100000001, self_id: 100000002, message: [text('yo')] }));
      ws.send(JSON.stringify({ post_type: 'notice', notice_type: 'notify', sub_type: 'poke' }));
      ws.send(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', status: { online: true, good: true } }));
      ws.send(JSON.stringify({ post_type: 'notice', notice_type: 'bot_status', sub_type: 'online' }));
    }, 20);
  });

  const client = new OneBotWebSocketClient({
    url: `ws://127.0.0.1:${port}`,
    accessToken: 'test-token-123',
    reconnect: false,
  });

  const seen = { priv: 0, grp: 0, notify: 0, status: 0, heartbeat: 0 };
  client.onPrivateMessage(() => { seen.priv += 1; });
  client.onGroupMessage(() => { seen.grp += 1; });
  client.onNotice('notify', () => { seen.notify += 1; });
  client.onBotStatus(() => { seen.status += 1; });
  client.onEvent((ev) => {
    if (ev.post_type === 'meta_event' && ev.meta_event_type === 'heartbeat') seen.heartbeat += 1;
  });

  try {
    await client.connect();
    await assert.rejects(
      () => new OneBotWebSocketClient({ url: '', reconnect: false }).connect(),
      /url is empty/i,
    );

    assert.equal(seenAuth, 'Bearer test-token-123');
    const login = await client.getLoginInfo();
    assert.equal(login.user_id, 100000002);
    assert.equal(login.nickname, 'Bot-Alpha');

    const gRes = await client.sendGroupMessage(200000001, [text('hello group')]);
    assert.equal(gRes.message_id, 42);

    const pRes = await client.sendPrivateMessage(100000001, [text('hello private')]);
    assert.equal(pRes.message_id, 43);

    const imgRes = await client.getImage({ file: 'abc.png' });
    assert.equal(imgRes.url, 'https://example.com/a.png');
    assert.equal(imgRes.file, 'abc.png');

    const faceRes = await client.fetchFaceEntity(14);
    assert.equal(faceRes.q_des, '微笑');
    assert.equal(faceRes.url, 'https://example.com/face.png');

    await assert.rejects(() => client.request('fail_action'), /bad params/);

    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(seen, { priv: 1, grp: 1, notify: 1, status: 1, heartbeat: 1 });
    assert.deepEqual(receivedActions, ['get_login_info', 'send_group_msg', 'send_private_msg', 'get_image', 'fetch_face_entity', 'fail_action']);
  } finally {
    client.close();
    await new Promise((resolve) => wss.close(resolve));
  }
});
