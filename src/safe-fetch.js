// 只读 HTTP(S) 安全抓取工具：供 qq-bridge / MCP 共用。
// 设计目标与 mcp-web-search-safe 一致：
// - 仅 http/https
// - 禁止 localhost / .local / 私有 IP / 环回 / 链路本地 / CGNAT 等内网地址
// - 域名先 DNS 解析并检查全部解析结果，避免 DNS rebinding
// - 手动跟随重定向，每一跳重新校验
// - 响应体限量读取，每次请求有包含响应体的总时限
import dns from 'node:dns';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { StringDecoder } from 'node:string_decoder';

const dnsLookup = dns.promises.lookup;

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`操作超时(${ms}ms)：${label}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function ipv4FromLast32(lower) {
  const parts = String(lower || '').split(':');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const secondLast = parts[parts.length - 2];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(last)) return last;
  if (/^[0-9a-f]{1,4}$/.test(secondLast) && /^[0-9a-f]{1,4}$/.test(last)) {
    const num = (parseInt(secondLast, 16) << 16) + parseInt(last, 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function parseEmbeddedIpv4(h) {
  const lower = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!lower.includes(':')) return null;
  const dotted = lower.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return dotted[1];
  const m = lower.match(/^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const num = (parseInt(m[1], 16) << 16) + parseInt(m[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  // 兼容 ::ffff:0:7f00:1、::ffff:0:c0a8:101、::c0a8:101 等非规范 IPv4-mapped/compatible 写法。
  if (lower.startsWith('::ffff:') || lower.startsWith('::')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  // NAT64 前缀（64:ff9b::/96 与 64:ff9b:1::/48）内嵌 IPv4，例如 64:ff9b::c0a8:101 -> 192.168.1.1
  if (lower.startsWith('64:ff9b')) {
    const embedded = ipv4FromLast32(lower);
    if (embedded) return embedded;
  }
  const nat64 = lower.match(/^64:ff9b:(?:::)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/i);
  if (nat64) {
    if (nat64[3]) return nat64[3];
    const num = (parseInt(nat64[1], 16) << 16) + parseInt(nat64[2], 16);
    return `${(num >>> 24) & 255}.${(num >>> 16) & 255}.${(num >>> 8) & 255}.${num & 255}`;
  }
  return null;
}

function expandIpv6Hextets(raw) {
  let s = String(raw || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!s.includes(':')) return null;
  // 处理结尾内嵌点分十进制 IPv4，如 ::ffff:127.0.0.1 或 64:ff9b::192.168.1.1
  const v4Tail = s.match(/:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Tail && net.isIP(v4Tail[1]) === 4) {
    const p = v4Tail[1].split('.').map(Number);
    const hi = ((p[0] << 8) | p[1]).toString(16);
    const lo = ((p[2] << 8) | p[3]).toString(16);
    s = `${s.slice(0, v4Tail.index)}:${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const full = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (full.length !== 8) return null;
  const out = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    out.push(parseInt(part, 16));
  }
  return out;
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >>> 8) & 255}.${hi & 255}.${(lo >>> 8) & 255}.${lo & 255}`;
}

export function isPrivateIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  const family = net.isIP(h);
  // DNS 返回值也必须是有效 IP；不能把非法地址当成公网地址。
  if (!family || h.includes('%')) return true;
  if (family === 6) h = new URL(`http://[${h}]/`).hostname.slice(1, -1);

  if (net.isIP(h) === 4) {
    const parts = h.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    if (parts[0] === 198 && parts[1] >= 18 && parts[1] <= 19) return true;
    // TEST-NET 文档段（RFC 5737）：不应出现在真实抓取目标里。
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 2) return true;
    if (parts[0] === 198 && parts[1] === 51 && parts[2] === 100) return true;
    if (parts[0] === 203 && parts[1] === 0 && parts[2] === 113) return true;
    if (parts[0] === 192 && parts[1] === 0 && parts[2] === 0) return true;
    if (parts[0] >= 224) return true;
    return false;
  }

  if (net.isIP(h) === 6) {
    const hex = expandIpv6Hextets(h);
    if (!hex) return true;
    // :: 与 ::1
    const firstSixZero = hex[0] === 0 && hex[1] === 0 && hex[2] === 0 && hex[3] === 0 && hex[4] === 0 && hex[5] === 0;
    if (firstSixZero && hex[6] === 0 && (hex[7] === 0 || hex[7] === 1)) return true;
    // IPv4-compatible (::a.b.c.d) / IPv4-mapped (::ffff:a.b.c.d) / IPv4-translated (::ffff:0:a.b.c.d)
    if (firstSixZero) return isPrivateIp(hextetsToIpv4(hex[6], hex[7]));
    if (hex[0] === 0 && hex[1] === 0 && hex[2] === 0 && hex[3] === 0 && hex[4] === 0 && hex[5] === 0xffff) {
      return isPrivateIp(hextetsToIpv4(hex[6], hex[7]));
    }
    if (hex[0] === 0 && hex[1] === 0 && hex[2] === 0 && hex[3] === 0 && hex[4] === 0xffff && hex[5] === 0) {
      return isPrivateIp(hextetsToIpv4(hex[6], hex[7]));
    }
    // ULA fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
    if ((hex[0] & 0xfe00) === 0xfc00) return true;
    if ((hex[0] & 0xffc0) === 0xfe80) return true;
    if ((hex[0] & 0xffc0) === 0xfec0) return true;
    if ((hex[0] & 0xff00) === 0xff00) return true;
    // Discard-only 100::/64 (RFC 6666)
    if (hex[0] === 0x0100 && hex[1] === 0 && hex[2] === 0 && hex[3] === 0) return true;
    // NAT64: 64:ff9b:1::/48 (local) & 64:ff9b::/96 (well-known)
    if (hex[0] === 0x0064 && hex[1] === 0xff9b && hex[2] === 0x0001) return true;
    if (hex[0] === 0x0064 && hex[1] === 0xff9b && hex[2] === 0 && hex[3] === 0 && hex[4] === 0 && hex[5] === 0) {
      return isPrivateIp(hextetsToIpv4(hex[6], hex[7]));
    }
    // Teredo 2001::/32, BMWG 2001:2::/48, ORCHID 2001:10::/28 & 2001:20::/28, Documentation 2001:db8::/32
    if (hex[0] === 0x2001 && hex[1] === 0x0000) return true;
    if (hex[0] === 0x2001 && hex[1] === 0x0db8) return true;
    if (hex[0] === 0x2001 && hex[1] === 0x0002 && hex[2] === 0x0000) return true;
    if (hex[0] === 0x2001 && (hex[1] & 0xfff0) === 0x0010) return true;
    if (hex[0] === 0x2001 && (hex[1] & 0xfff0) === 0x0020) return true;
    // 6to4 2002::/16：展开后从 hex[1], hex[2] 提取内嵌 IPv4，覆盖压缩表示（如 2002:7f00::1）
    if (hex[0] === 0x2002) {
      if (isPrivateIp(hextetsToIpv4(hex[1], hex[2]))) return true;
    }
    const embedded = parseEmbeddedIpv4(h);
    if (embedded) return isPrivateIp(embedded);
    return false;
  }

  return true;
}

// Clash / Mihomo TUN 默认 Fake-IP 段（RFC 2544 198.18.0.0/15）。
// 注意：isPrivateIp 仍将其视为保留地址拦截（字面量 IP 永不放行），
// 仅当域名经系统 DNS 全部落入该段时，才触发可信 DoH 查询真实公网 IP 并再次过 isPrivateIp 校验。
export function isClashFakeIp(ip) {
  let h = String(ip || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h) === 6) {
    const embedded = parseEmbeddedIpv4(h);
    if (!embedded) return false;
    h = embedded;
  }
  if (net.isIP(h) !== 4) return false;
  const parts = h.split('.').map(Number);
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

const DOH_ENDPOINTS = [
  { ip: '223.5.5.5', host: 'dns.alidns.com', path: '/resolve' },
  { ip: '223.6.6.6', host: 'dns.alidns.com', path: '/resolve' },
];
const DOH_TIMEOUT_MS = 2000;
const DOH_MAX_BYTES = 64 * 1024;
const DOH_CACHE_MAX = 256;
const DOH_FAIL_TTL_MS = 120_000;
const DOH_GLOBAL_CIRCUIT_MS = 60_000;
const dohCache = new Map();
const dohFailCache = new Map();
let dohGlobalBlockedUntil = 0;

export function clearDohCache() {
  dohCache.clear();
  dohFailCache.clear();
  dohGlobalBlockedUntil = 0;
}

function queryDohEndpoint(endpoint, hostname, rrtype) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result);
    };
    const timer = setTimeout(() => {
      const error = new Error(`DoH 解析超时：${hostname}`);
      finish(error);
      req?.destroy(error);
      response?.destroy();
    }, DOH_TIMEOUT_MS);
    try {
      req = https.request({
        hostname: endpoint.ip,
        port: 443,
        path: `${endpoint.path}?name=${encodeURIComponent(hostname)}&type=${rrtype}`,
        method: 'GET',
        headers: {
          host: endpoint.host,
          accept: 'application/dns-json',
        },
        servername: endpoint.host,
        rejectUnauthorized: true,
        timeout: DOH_TIMEOUT_MS,
      }, (res) => {
        response = res;
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('DoH 响应中断')));
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (statusCode !== 200) {
          res.destroy();
          finish(new Error(`DoH HTTP ${statusCode}`));
          return;
        }
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > DOH_MAX_BYTES) {
            finish(new Error('DoH 响应过大'));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          try {
            const json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            finish(null, json);
          } catch (error) {
            finish(new Error(`DoH JSON 解析失败：${error?.message ?? error}`));
          }
        });
      });
      req.on('timeout', () => {
        const error = new Error(`DoH 解析超时：${hostname}`);
        finish(error);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end();
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

async function queryDohRecordType(hostname, rrtype) {
  const expectedType = rrtype === 'AAAA' ? 28 : 1;
  const expectedFamily = rrtype === 'AAAA' ? 6 : 4;
  let lastError = null;
  for (const endpoint of DOH_ENDPOINTS) {
    let json;
    try {
      json = await queryDohEndpoint(endpoint, hostname, rrtype);
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!json || typeof json !== 'object') {
      lastError = new Error('DoH 返回格式无效');
      continue;
    }
    if (json.Status !== undefined && json.Status !== 0 && json.Status !== 3) {
      lastError = new Error(`DoH Status=${json.Status}`);
      continue;
    }
    const answers = Array.isArray(json.Answer) ? json.Answer : [];
    const ips = [];
    let minTtl = Infinity;
    for (const ans of answers) {
      if (!ans || ans.type !== expectedType || typeof ans.data !== 'string') continue;
      const ip = ans.data.trim();
      if (net.isIP(ip) !== expectedFamily) continue;
      if (isPrivateIp(ip)) {
        throw new Error('域名解析到内网/本机地址，已阻止');
      }
      ips.push(ip);
      if (Number.isFinite(ans.TTL) && ans.TTL > 0 && ans.TTL < minTtl) {
        minTtl = ans.TTL;
      }
    }
    return { ips, minTtl: Number.isFinite(minTtl) ? minTtl : 0 };
  }
  dohGlobalBlockedUntil = Date.now() + DOH_GLOBAL_CIRCUIT_MS;
  throw new Error(`Fake-IP 回落 DoH 解析失败：${lastError?.message ?? '未知错误'}`);
}

async function resolveViaDoh(hostname) {
  const now = Date.now();
  const cached = dohCache.get(hostname);
  if (cached && cached.expiresAt > now && !isPrivateIp(cached.ip)) {
    return cached.ip;
  }
  if (cached) dohCache.delete(hostname);

  const failed = dohFailCache.get(hostname);
  if (failed && failed.expiresAt > now) {
    throw new Error(failed.message);
  }
  if (failed) dohFailCache.delete(hostname);

  if (dohGlobalBlockedUntil > now) {
    throw new Error('Fake-IP 回落 DoH 解析失败：DoH 暂不可达（短时冷却中）');
  }

  let res;
  try {
    res = await queryDohRecordType(hostname, 'A');
    if (!res.ips.length) {
      res = await queryDohRecordType(hostname, 'AAAA');
    }
  } catch (error) {
    if (dohFailCache.size >= DOH_CACHE_MAX) {
      const oldest = dohFailCache.keys().next().value;
      if (oldest !== undefined) dohFailCache.delete(oldest);
    }
    const msg = error?.message ?? 'Fake-IP 回落 DoH 解析失败';
    dohFailCache.set(hostname, { message: msg, expiresAt: Date.now() + DOH_FAIL_TTL_MS });
    throw error;
  }
  dohGlobalBlockedUntil = 0;
  if (!res.ips.length) {
    throw new Error('域名没有解析结果');
  }
  const chosen = res.ips[0];
  if (res.minTtl > 0) {
    if (dohCache.size >= DOH_CACHE_MAX) {
      const oldest = dohCache.keys().next().value;
      if (oldest !== undefined) dohCache.delete(oldest);
    }
    const ttlMs = Math.min(Math.max(res.minTtl, 5), 60) * 1000;
    dohCache.set(hostname, { ip: chosen, expiresAt: now + ttlMs });
  }
  return chosen;
}

export async function resolveSafeHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) throw new Error('主机名为空');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) {
    throw new Error('禁止访问内网/本机地址');
  }
  if (net.isIP(h)) {
    if (isPrivateIp(h)) throw new Error('禁止访问内网/本机地址');
    return h;
  }
  let addresses;
  try {
    addresses = await withTimeout(dnsLookup(h, { all: true, verbatim: true }), 5000, `DNS 解析 ${h}`);
  } catch (error) {
    throw new Error(`域名解析失败：${error?.message ?? error}`);
  }
  if (!addresses.length) throw new Error('域名没有解析结果');
  let sawFakeIp = false;
  let sawNonFake = false;
  for (const { address } of addresses) {
    if (isPrivateIp(address)) {
      if (isClashFakeIp(address)) {
        sawFakeIp = true;
      } else {
        throw new Error('域名解析到内网/本机地址，已阻止');
      }
    } else {
      sawNonFake = true;
    }
  }
  if (sawFakeIp && !sawNonFake) {
    return await resolveViaDoh(h);
  }
  if (sawFakeIp && sawNonFake) {
    throw new Error('域名解析到内网/本机地址，已阻止');
  }
  return addresses[0].address;
}

export async function validateFetchUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new Error('URL 无效');
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('仅允许 http/https');
  if (url.username || url.password) throw new Error('URL 不能包含凭据');
  const ip = await resolveSafeHost(url.hostname);
  return { url, ip };
}

const REQUEST_TIMEOUT_MS = 20000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function validateLimit(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} 必须为正整数`);
}

function abortReasonError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return new Error(reason ? String(reason) : '请求已中止');
}

// 使用已校验的 IP 发起请求，保留原始 Host/SNI，禁止重新解析 DNS。
// 总时限包含 TCP/TLS、响应头和响应体；仅 socket idle timeout 无法阻止慢速滴流。
function requestOnce(url, ip, limit, binary = false, signal = null) {
  if (signal?.aborted) {
    return Promise.reject(abortReasonError(signal));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    const onAbort = () => {
      const error = abortReasonError(signal);
      finish(error);
      req?.destroy(error);
      response?.destroy();
    };
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error) reject(error);
      else resolve(result);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => {
      const error = new Error(`请求超时：${url.hostname}`);
      finish(error);
      req?.destroy(error);
      response?.destroy();
    }, REQUEST_TIMEOUT_MS);
    const mod = url.protocol === 'https:' ? https : http;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    try {
      req = mod.request({
        hostname: ip,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'GET',
        headers: {
          host: url.host,
          // ⚠️ 不要写 `'Mozilla/5.0'` 这种残缺 UA（2026-10-18 实测踩坑）。
          // Bing 对残缺 UA 会返回**不含结果块的壳页**：HTTP 200、~84KB、
          // 结尾是 `ranParachuteScript = true;}</script></div>` 就没了，
          // 但 `truncated=false`、没有任何错误 —— 表现为"搜索时好时坏、经常 0 条"。
          // 完整浏览器 UA 返回 ~104KB、带 10 个 b_algo。
          // 这不是伪装爬虫，是让服务端把请求当普通浏览器处理；
          // SSRF 防护（内网/重定向/DNS rebinding 校验）完全不受影响。
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          accept: binary ? 'image/*,*/*;q=0.8' : 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9',
        },
        servername: url.protocol === 'https:' && !net.isIP(hostname) ? hostname : undefined,
        rejectUnauthorized: url.protocol === 'https:',
        timeout: REQUEST_TIMEOUT_MS,
      }, (res) => {
        response = res;
        res.on('error', (error) => finish(error));
        res.on('aborted', () => finish(new Error('响应体读取中断')));
        res.on('close', () => {
          if (!res.complete) finish(new Error('响应体读取中断'));
        });
        if (settled) { res.destroy(); return; }
        const statusCode = res.statusCode || 0;
        if (REDIRECT_STATUSES.has(statusCode)) {
          finish(null, { statusCode, redirect: String(res.headers.location || '') });
          // 不下载重定向正文：攻击者可以发送无限正文消耗连接和带宽。
          res.destroy();
          return;
        }
        const chunks = [];
        const decoder = binary ? null : new StringDecoder('utf8');
        let size = 0;
        const appendText = (text) => {
          const points = Array.from(text);
          const remaining = limit - size;
          chunks.push(points.slice(0, remaining).join(''));
          size += Math.min(points.length, remaining);
          if (size >= limit) {
            finish(null, { statusCode, body: chunks.join(''), truncated: true });
            res.destroy();
          }
        };
        res.on('data', (chunk) => {
          if (settled) return;
          if (!binary) { appendText(decoder.write(chunk)); return; }
          size += chunk.length;
          if (size > limit) {
            finish(new Error(`图片超过大小限制（${limit} 字节）`));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (settled) return;
          if (binary) finish(null, { statusCode, buffer: Buffer.concat(chunks) });
          else {
            appendText(decoder.end());
            finish(null, { statusCode, body: chunks.join(''), truncated: false });
          }
        });
      });
      req.on('timeout', () => {
        const error = new Error(`请求超时：${url.hostname}`);
        finish(error);
        req.destroy(error);
        response?.destroy();
      });
      req.on('error', (error) => finish(error));
      req.end();
    } catch (error) {
      finish(error);
      req?.destroy();
    }
  });
}

export async function safeFetch(urlString, maxChars = 50000, opts = {}) {
  validateLimit(maxChars, 'maxChars');
  const signal = opts?.signal || null;
  if (signal?.aborted) throw abortReasonError(signal);
  const MAX_REDIRECTS = 5;
  let { url, ip } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (signal?.aborted) throw abortReasonError(signal);
    const result = await requestOnce(url, ip, maxChars, false, signal);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      if (signal?.aborted) throw abortReasonError(signal);
      ({ url, ip } = await validateFetchUrl(next));
      continue;
    }
    const body = result.body || '';
    return {
      url: url.toString(),
      statusCode: result.statusCode,
      truncated: result.truncated,
      body,
    };
  }
  throw new Error('重定向次数过多，已停止');
}

/** 仅接受 DSH 支持的四种图片格式：PNG/JPEG/GIF/WebP。 */
export function looksLikeImageBuffer(buf) {
  if (!buf || buf.length < 12) return false;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
  if (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a') return true;
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true;
  return false;
}

/**
 * 抓取图片字节并返回 Buffer（带 SSRF 防护，且校验确实为图片）。
 *
 * opts.anyType = true 时**跳过图片格式校验**，用于下载非图片的普通文件
 * （如 QQ 文件消息里的 .md/.txt）。默认 false —— 保持既有调用方语义不变：
 * 图片路径必须继续受"确实是图片"这一层约束，否则会把任意内容当图片塞给模型。
 * SSRF 防护（内网 IP 拦截、重定向逐跳校验、大小上限）在两种模式下都生效。
 */
export async function safeFetchBuffer(urlString, maxBytes = 4 * 1024 * 1024, opts = {}) {
  validateLimit(maxBytes, 'maxBytes');
  const anyType = opts?.anyType === true;
  const signal = opts?.signal || null;
  if (signal?.aborted) throw abortReasonError(signal);
  const MAX_REDIRECTS = 5;
  let { url, ip } = await validateFetchUrl(urlString);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (signal?.aborted) throw abortReasonError(signal);
    const result = await requestOnce(url, ip, maxBytes, true, signal);
    if ([301, 302, 303, 307, 308].includes(result.statusCode)) {
      if (!result.redirect) throw new Error(`重定向缺少 Location: ${result.statusCode}`);
      const next = new URL(result.redirect, url).toString();
      if (signal?.aborted) throw abortReasonError(signal);
      ({ url, ip } = await validateFetchUrl(next));
      continue;
    }
    if (result.statusCode < 200 || result.statusCode >= 300) {
      throw new Error(`${anyType ? '文件' : '图片'}抓取失败：HTTP ${result.statusCode}`);
    }
    if (!anyType && !looksLikeImageBuffer(result.buffer)) {
      throw new Error(`抓取内容不是有效图片（PNG/JPEG/GIF/WebP）`);
    }
    return { url: url.toString(), statusCode: result.statusCode, buffer: result.buffer };
  }
  throw new Error('重定向次数过多，已停止');
}
