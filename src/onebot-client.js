// Universal OneBot v11 WebSocket client built on pure `ws`.
// Compatible with NapCat, Lagrange, LLOneBot, SnowLuma, and any standard OneBot v11 server.
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import WebSocket from 'ws';

/**
 * Create a standard OneBot v11 text message segment.
 * @param {string} str
 */
export function text(str) {
  return { type: 'text', data: { text: String(str ?? '') } };
}

/**
 * Lightweight OneBot v11 forward WebSocket client with auto-reconnect and echo RPC.
 */
export class OneBotWebSocketClient extends EventEmitter {
  constructor({
    url,
    accessToken = undefined,
    reconnect = true,
    reconnectDelayMs = 3000,
    maxReconnectDelayMs = 30000,
    requestTimeoutMs = 15000,
  } = {}) {
    super();
    this.url = String(url ?? '');
    this.accessToken = accessToken ? String(accessToken) : undefined;
    this._reconnect = reconnect !== false;
    this._reconnectDelayMs = Math.max(200, Number(reconnectDelayMs) || 3000);
    this._maxReconnectDelayMs = Math.max(this._reconnectDelayMs, Number(maxReconnectDelayMs) || 30000);
    this._requestTimeoutMs = Math.max(1000, Number(requestTimeoutMs) || 15000);

    this._ws = null;
    this._closedManually = false;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._pending = new Map();

    this._eventListeners = new Set();
    this._privateMsgListeners = new Set();
    this._groupMsgListeners = new Set();
    this._noticeListeners = new Set();
    this._botStatusListeners = new Set();
  }

  onEvent(fn) {
    if (typeof fn === 'function') this._eventListeners.add(fn);
    return () => this._eventListeners.delete(fn);
  }

  onPrivateMessage(fn) {
    if (typeof fn === 'function') this._privateMsgListeners.add(fn);
    return () => this._privateMsgListeners.delete(fn);
  }

  onGroupMessage(fn) {
    if (typeof fn === 'function') this._groupMsgListeners.add(fn);
    return () => this._groupMsgListeners.delete(fn);
  }

  onNotice(typeOrFn, maybeFn) {
    if (typeof typeOrFn === 'function') {
      const entry = { noticeType: null, fn: typeOrFn };
      this._noticeListeners.add(entry);
      return () => this._noticeListeners.delete(entry);
    }
    if (typeof maybeFn === 'function') {
      const entry = { noticeType: String(typeOrFn), fn: maybeFn };
      this._noticeListeners.add(entry);
      return () => this._noticeListeners.delete(entry);
    }
    return () => {};
  }

  onBotStatus(fn) {
    if (typeof fn === 'function') this._botStatusListeners.add(fn);
    return () => this._botStatusListeners.delete(fn);
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _rejectAllPending(reason) {
    const err = reason instanceof Error ? reason : new Error(String(reason || 'OneBot WebSocket closed'));
    for (const [echo, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this._pending.delete(echo);
    }
  }

  _scheduleReconnect() {
    if (this._closedManually || !this._reconnect) return;
    this._clearReconnectTimer();
    const delay = Math.min(
      this._maxReconnectDelayMs,
      Math.round(this._reconnectDelayMs * Math.pow(1.5, Math.min(this._reconnectAttempts, 8))),
    );
    this._reconnectAttempts += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._closedManually) this.connect().catch(() => {});
    }, delay);
    if (typeof this._reconnectTimer.unref === 'function') this._reconnectTimer.unref();
  }

  _dispatchEvent(frame) {
    for (const fn of this._eventListeners) {
      try { fn(frame); } catch {}
    }
    const postType = frame?.post_type;
    if (postType === 'message') {
      if (frame.message_type === 'private') {
        for (const fn of this._privateMsgListeners) {
          try { Promise.resolve(fn(frame)).catch(() => {}); } catch {}
        }
      } else if (frame.message_type === 'group') {
        for (const fn of this._groupMsgListeners) {
          try { Promise.resolve(fn(frame)).catch(() => {}); } catch {}
        }
      }
    } else if (postType === 'notice') {
      const nt = frame.notice_type;
      for (const entry of this._noticeListeners) {
        if (entry.noticeType === null || entry.noticeType === nt) {
          try { Promise.resolve(entry.fn(frame)).catch(() => {}); } catch {}
        }
      }
      if (nt === 'bot_status') {
        for (const fn of this._botStatusListeners) {
          try { Promise.resolve(fn(frame)).catch(() => {}); } catch {}
        }
      }
    }
  }

  connect() {
    this._closedManually = false;
    this._clearReconnectTimer();
    if (this._ws) {
      const old = this._ws;
      this._ws = null;
      try { old.removeAllListeners(); } catch {}
      try { old.close(); } catch {}
    }
    if (!this.url) {
      const err = new Error('OneBot WebSocket url is empty');
      if (this.listenerCount('error') > 0) this.emit('error', err);
      return Promise.reject(err);
    }

    const headers = {};
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const settleResolve = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      const settleReject = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      let ws;
      try {
        ws = new WebSocket(this.url, { headers });
      } catch (err) {
        if (this.listenerCount('error') > 0) this.emit('error', err);
        this._scheduleReconnect();
        settleReject(err);
        return;
      }
      this._ws = ws;

      ws.on('open', () => {
        if (this._ws !== ws) return;
        this._reconnectAttempts = 0;
        settleResolve();
        this.emit('open');
      });

      ws.on('message', (raw) => {
        if (this._ws !== ws) return;
        let frame;
        try {
          frame = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (frame && frame.echo !== undefined && this._pending.has(String(frame.echo))) {
          const echoKey = String(frame.echo);
          const entry = this._pending.get(echoKey);
          this._pending.delete(echoKey);
          clearTimeout(entry.timer);
          if (frame.status === 'failed' || (typeof frame.retcode === 'number' && frame.retcode !== 0)) {
            const msg = frame.wording || frame.message || `OneBot action failed (retcode=${frame.retcode})`;
            const err = new Error(msg);
            err.retcode = frame.retcode;
            err.response = frame;
            entry.reject(err);
          } else {
            entry.resolve(frame.data);
          }
          return;
        }
        this._dispatchEvent(frame);
      });

      ws.on('error', (err) => {
        if (this._ws !== ws) return;
        if (this.listenerCount('error') > 0) this.emit('error', err);
        settleReject(err);
      });

      ws.on('close', (code, reason) => {
        if (this._ws !== ws) return;
        this._ws = null;
        this._rejectAllPending(new Error(`OneBot WebSocket closed (${code})`));
        const reasonStr = reason ? reason.toString('utf8') : '';
        this.emit('close', { code, reason: reasonStr });
        settleReject(new Error(`OneBot WebSocket closed before open (${code})`));
        this._scheduleReconnect();
      });
    });
  }

  close(code, reason) {
    this._closedManually = true;
    this._clearReconnectTimer();
    this._rejectAllPending(new Error('OneBot WebSocket closed by client'));
    const ws = this._ws;
    this._ws = null;
    if (ws) {
      try {
        if (code !== undefined) ws.close(code, reason);
        else ws.close();
      } catch {}
    }
  }

  request(action, params = {}, timeoutMs = this._requestTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`OneBot WebSocket is not open (action=${action})`));
        return;
      }
      const echo = crypto.randomUUID();
      const ms = Math.max(500, Number(timeoutMs) || this._requestTimeoutMs);
      const timer = setTimeout(() => {
        if (!this._pending.has(echo)) return;
        this._pending.delete(echo);
        reject(new Error(`OneBot request timed out after ${ms}ms (action=${action})`));
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
      this._pending.set(echo, { resolve, reject, timer });
      try {
        this._ws.send(JSON.stringify({ action, params, echo }));
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(echo);
        reject(err);
      }
    });
  }

  getLoginInfo() {
    return this.request('get_login_info');
  }

  sendPrivateMessage(userId, message) {
    return this.request('send_private_msg', { user_id: Number(userId), message });
  }

  sendGroupMessage(groupId, message) {
    return this.request('send_group_msg', { group_id: Number(groupId), message });
  }

  getMessage(messageId) {
    return this.request('get_msg', { message_id: Number(messageId) || messageId });
  }

  getGroupMemberInfo(groupId, userId, noCache = false) {
    return this.request('get_group_member_info', {
      group_id: Number(groupId),
      user_id: Number(userId),
      no_cache: Boolean(noCache),
    });
  }

  getGroupMemberList(groupId) {
    return this.request('get_group_member_list', { group_id: Number(groupId) });
  }

  getRecord(params) {
    const payload = typeof params === 'object' && params !== null
      ? params
      : { file: String(params), out_format: 'wav' };
    return this.request('get_record', payload);
  }

  getImage(params) {
    const payload = typeof params === 'object' && params !== null
      ? params
      : { file: String(params ?? '') };
    return this.request('get_image', payload);
  }

  fetchFaceEntity(faceId) {
    const payload = typeof faceId === 'object' && faceId !== null
      ? faceId
      : { face_id: Number(faceId) };
    return this.request('fetch_face_entity', payload);
  }

  getGroupFileUrl(groupId, fileId, busid) {
    return this.request('get_group_file_url', {
      group_id: Number(groupId),
      file_id: String(fileId),
      ...(busid !== undefined ? { busid } : {}),
    });
  }

  getPrivateFileUrl(userId, fileId, fileHash) {
    return this.request('get_private_file_url', {
      user_id: Number(userId),
      file_id: String(fileId),
      ...(fileHash ? { file_hash: String(fileHash) } : {}),
    });
  }
}

// Drop-in alias for existing bridge imports.
export const SnowLumaWebSocketClient = OneBotWebSocketClient;
export default OneBotWebSocketClient;
