/**
 * Shared loopback HTTP security guards, constant-time token comparison, and TCP probes.
 */
import net from 'node:net';
import crypto from 'node:crypto';

export const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

/** Constant-time string equality check for API/session tokens; rejects empty or non-strings. */
export function tokenEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Build the allowed loopback Host set for a given bound TCP port. */
export function allowedLoopbackHosts(boundPort) {
  return new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`]);
}

/** Verify an HTTP Host header strictly matches loopback + boundPort. */
export function isAllowedLoopbackHost(hostHeader, boundPort) {
  return allowedLoopbackHosts(boundPort).has(String(hostHeader ?? ''));
}

/** Verify an HTTP Origin header matches loopback + boundPort when present. */
export function isAllowedLoopbackOrigin(originHeader, boundPort) {
  if (!originHeader) return true;
  let originHost = '';
  try { originHost = new URL(String(originHeader)).host; } catch { return false; }
  return allowedLoopbackHosts(boundPort).has(originHost);
}

/** Read and parse a size-bounded JSON object request body with Content-Length precheck and read timeout. */
export async function readJsonBody(req, maxBytes = 64 * 1024, { timeoutMs = 15_000 } = {}) {
  const cl = Number(req?.headers?.['content-length']);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw Object.assign(new Error('请求体过大'), { status: 413 });
  }
  const chunks = [];
  let total = 0;
  let timer = null;
  let timedOut = false;
  const deadlineMs = Math.max(50, Number(timeoutMs) || 15_000);
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      try { req?.destroy?.(); } catch {}
      reject(Object.assign(new Error('读取请求体超时'), { status: 408 }));
    }, deadlineMs);
    timer?.unref?.();
  });
  const readPromise = (async () => {
    for await (const chunk of req) {
      if (timedOut) break;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) throw Object.assign(new Error('请求体过大'), { status: 413 });
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  })();
  let raw;
  try {
    raw = await Promise.race([readPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('请求体必须是合法 JSON'), { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400 });
  }
  return parsed;
}

/** Probe whether host:port accepts a TCP connection within timeoutMs. */
export function checkTcpPort(host, port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!Number.isInteger(p) || p <= 0) { resolve(false); return; }
    const sock = net.createConnection({ host, port: p });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

/**
 * 校验带 x-agent-token 的二代工具请求是否具有对应会话权限及工具开关。
 * 失败时自动调用 sendJson 返回 403 并返回 false；通过或非 agent 调用则返回 true。
 */
export function ensureAgentV2Access({ req, key, toolFlag, toolLabel, sendJson, agentTokenOk, v2SessionAllowed, v2ToolEnabled }) {
  const token = req?.headers?.['x-agent-token'];
  if (!token) return true;
  if (!agentTokenOk(key, token)) {
    sendJson({ ok: false, error: 'agent token 无效' }, 403);
    return false;
  }
  if (!v2SessionAllowed(key)) {
    sendJson({ ok: false, error: '目标不在当前模式允许范围内' }, 403);
    return false;
  }
  if (toolFlag && !v2ToolEnabled(toolFlag)) {
    sendJson({ ok: false, error: `工具未启用：${toolLabel || toolFlag}` }, 403);
    return false;
  }
  return true;
}
