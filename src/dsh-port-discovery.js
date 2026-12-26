// DSH 端口自动发现：桥接启动时用，替代写死 baseUrl。
//
// ## 为什么需要
// DSH 桌面版的 Web 端口是**随机分配**的（实测：15:08 重启后从 19387 变成 59174），
// 而桥接的 config.dsh.baseUrl 是写死的。后果：DSH 一重启，桥接就永久连不上，
// 机器人静默失联 —— 而且**不会报错**，只是不停重试「连接 DSH 事件流…」。
// 实测踩过：我重启桥接后才发现，期间机器人一直不回消息。
//
// ## 怎么发现
// 1. 先读「上次成功用过的端口」（缓存文件），验证它是否仍有 DSH 服务
// 2. 否则扫描候选端口段，用 `GET /` 或 `/api/...` 探测是否是 DSH
// 3. 命中后写入缓存文件，供下次优先尝
//
// ## 判定「这是 DSH」的依据
// DSH 的 Web 服务有特征响应：
//   · 无 token 访问 /api/* → 401 且 body 含 "未授权" 或 JSON 错误
//   · 访问 / → 200 且含 HTML（DSH 的 Web GUI）
// 两者都试，任一命中即认为是 DSH。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkTcpPort } from './core/http-guard.js';
import { atomicWriteText } from './core/file-store.js';

// ⚠️ 路径必须相对**模块自身**推导，不能写死绝对路径（2026-10-18 code-review 指出）。
// 原写法 `const WS = '~/...'` 换机器/换用户名即失效，且违反
// FOLDER_MAP §1（src/ 是内核，运行时数据放 state/）。本文件其余 src/ 模块
// 一律用 fileURLToPath(import.meta.url)，这里对齐。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');          // → qq-bridge/
const STATE_DIR = path.join(ROOT, 'state');
const CACHE = path.join(STATE_DIR, 'dsh-port.json');

/**
 * 端口是否有服务在监听（TCP connect）。
 */
export function isListening(port, host = '127.0.0.1', timeoutMs = 600) {
  return checkTcpPort(host, port, timeoutMs);
}

/**
 * 这个端口上跑的**是不是 DSH 主 Web API**。
 *
 * ⚠️ 实测教训（2026-10-17）：第一版只判 `401/403` 就算命中，结果**误判了 18326**——
 * 那端口也是 DSH 进程（PID 10636）开的，但它是**模型中转服务**，对
 * /api/session/list 也返回 401，只是 body 是
 * `{"error":{"message":"missing or invalid relay key",...}}`；
 * 而真 DSH API 返回的是**纯文本 `unauthorized`**。
 *
 * ⚠️ 第二版教训（2026-10-18 code-review 发现）：兜底分支写的是
 * `probe.status === 200 && /session/i.test(probe.body)` —— **任意本机 200 服务，
 * 只要 body 里含 "session" 就会被认成 DSH**。后果不是"发现失败"，而是
 * **放行**：bridge.js 会无条件 `api.baseUrl = found.baseUrl` 并把 token 发过去
 * （违反 SECURITY_BASELINE §五.1「不确定不能变放行」/§2.5「令牌只发回环」）。
 *
 * 现在的原则：**只认 DSH 的专属指纹，认不出就返回 false（fail-closed）**。
 * 宁可发现失败退化为「按配置地址重试」，也不能把凭据发给来路不明的服务。
 */
const MAX_PROBE_BODY_BYTES = 16 * 1024;

async function readBoundedText(response, maxBytes = MAX_PROBE_BODY_BYTES) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    const t = await response.text();
    return t.length > maxBytes ? t.slice(0, maxBytes) : t;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remain = maxBytes - total;
      if (value.byteLength >= remain) {
        chunks.push(Buffer.from(value.buffer, value.byteOffset, remain));
        total += remain;
        try { await reader.cancel(); } catch {}
        break;
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      total += value.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

export async function looksLikeDsh(port, host = '127.0.0.1', timeoutMs = 1500) {
  const base = `http://${host}:${port}`;

  const hit = async (reqPath, init) => {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(`${base}${reqPath}`, { ...init, redirect: 'error', signal: ac.signal });
      const body = await readBoundedText(r, MAX_PROBE_BODY_BYTES);
      return { status: r.status, body, ctype: r.headers.get('content-type') ?? '' };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  // ① 先排除「模型中转」这类冒充者，并确认 /api/session/list 符合 DSH API 鉴权/正常形态
  const probe = await hit('/api/session/list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (!probe) return false;
  if (/relay key|invalid_request_error/i.test(probe.body)) return false;

  const compact = probe.body.trim();
  const apiLooksAuthGated = (
    (probe.status === 401 && (
      /^unauthorized\s*$/.test(compact)
      || (compact.length <= 32 && /^unauthor/.test(compact))
    ))
    || (probe.status === 403 && /^forbidden\s*$/.test(compact))
  );
  if (!apiLooksAuthGated && probe.status !== 200) return false;

  // ② 二次指纹（2026-11-23 防本机其它 401 服务误认）：
  //    实测本机 Antigravity language_server 对任意未知路径均返回 401 "unauthorized\n"，
  //    仅靠 POST /api/session/list 会误将其当成 DSH 并污染端口缓存（导致桥接卡死 401）。
  //    真 DSH 的 GET / 必定是以下二者之一：
  //      · Cookie 鉴权提示：401 + "dsh web authentication required..."
  //      · Web GUI 页面：200 text/html 且含 DSH 专属标识
  const root = await hit('/', { method: 'GET' });
  if (!root) return false;
  if (root.status === 401 && /dsh web authentication required/i.test(root.body)) return true;
  if (root.status === 200 && /text\/html/i.test(root.ctype)) {
    const hits = ['__DSH_BOOT__', 'deepseek-harness', 'dsh-web', 'DeepSeek Harness']
      .filter((sig) => root.body.includes(sig)).length;
    if (hits >= 1) return true;
  }

  // ③ **已移除**「200 + body 含 session」以及「仅凭 /api 401 unauthorized 放行」的兜底。
  //    宁可 fail-closed，也不能把其它本机服务的端口写入缓存并向其发送凭据。

  return false;
}

/**
 * 发现 DSH 端口。
 * @param {object} opts
 * @param {number[]} [opts.extra] 额外优先尝试的端口
 * @param {number} [opts.rangeStart] 扫描起点（默认 18000）
 * @param {number} [opts.rangeEnd] 扫描终点（默认 65536）
 * @param {number} [opts.maxScan] 最多扫多少个「有监听」的端口（默认 40）
 * @returns {Promise<{port:number|null, baseUrl:string|null, source:string}>}
 */
export async function discoverDshPort(opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const extra = opts.extra ?? [];
  const rangeStart = opts.rangeStart ?? 18000;
  const rangeEnd = opts.rangeEnd ?? 65536; // Windows 临时端口段是 49152–65535，DSH 随机端口可能落在 60000 以上
  const maxScan = opts.maxScan ?? 40;
  const cacheFile = opts.stateDir ? path.join(String(opts.stateDir), 'dsh-port.json') : CACHE;

  try {
    // ── 1) 缓存优先 ──
  try {
    if (fs.existsSync(cacheFile)) {
      const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (Number.isFinite(c.port) && await looksLikeDsh(c.port, host)) {
        return { port: c.port, baseUrl: `http://${host}:${c.port}`, source: 'cache' };
      }
    }
  } catch { /* 缓存坏了就走全扫 */ }

  // ── 2) 额外优先端口 ──
  for (const p of extra) {
    if (!Number.isFinite(p)) continue;
    if (await looksLikeDsh(p, host)) {
      writeCache(cacheFile, p, host, 'extra');
      return { port: p, baseUrl: `http://${host}:${p}`, source: 'extra' };
    }
  }

  // ── 3) 扫端口段：先找「有监听」的，再确认是不是 DSH ──
  const listening = [];
  const step = Math.max(16, Math.min(200, Number(opts.step) || 80));
  for (let base = rangeStart; base < rangeEnd && listening.length < maxScan * 3; base += step) {
    const batch = [];
    for (let p = base; p < Math.min(base + step, rangeEnd); p++) batch.push(isListening(p, host, 120));
    const res = await Promise.all(batch);
    for (let i = 0; i < res.length; i++) {
      if (res[i]) listening.push(base + i);
      if (listening.length >= maxScan * 3) break;
    }
  }

  // 对「有监听」的逐个确认（并发 8 个一批，避免打爆）
  for (let i = 0; i < listening.length; i += 8) {
    const chunk = listening.slice(i, i + 8);
    const checks = await Promise.all(chunk.map((p) => looksLikeDsh(p, host)));
    for (let j = 0; j < checks.length; j++) {
      if (checks[j]) {
        writeCache(cacheFile, chunk[j], host, 'scan');
        return { port: chunk[j], baseUrl: `http://${host}:${chunk[j]}`, source: 'scan' };
      }
    }
  }

  // 没找到 / 出错。**区分两种情况**（2026-10-18 code-review 指出「没找到」与
  // 「抛异常」原先无法分辨，调用方只能笼统说一句“未命中”）：
  //   · 扫描正常跑完但没命中 → source='not-found'
  //   · 扫描过程中出现意外异常 → source='error' + error 字段
  // 二者都返回 baseUrl:null，调用方仍按「没找到」处理，只是日志能说清是哪种。
  // 有了这个内层 catch，bridge.js 外层的 try/catch 才是真正的兜底（而非唯一防线）。
  return { port: null, baseUrl: null, source: 'not-found' };
  } catch (error) {
    return {
      port: null,
      baseUrl: null,
      source: 'error',
      error: String(error?.message ?? error),
    };
  }
}

function writeCache(cacheFile, port, host, source) {
  try {
    atomicWriteText(cacheFile, JSON.stringify({
      port, host, source, at: new Date().toISOString(),
    }, null, 2) + '\n', { mode: 0o600 });
  } catch { /* 缓存写失败不影响主流程 */ }
}

// 注意：本文件是 **src/ 内核模块**，只导出纯函数（isListening / looksLikeDsh /
// discoverDshPort）。原先这里还挂了一段 `if (import.meta.url === argv[1])` 的
// 调试 CLI，既违反 FOLDER_MAP §2（调试脚本应放 scripts/、用 probe-/check- 前缀），
// 又把 CACHE/路径常量在文件里重复定义了一遍。
// 已于 2026-10-18 code-review 移到 `scripts/check-dsh-port.mjs`。
