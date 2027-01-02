// 离线单测：验证 mcp-web-search-safe.js 的中英文时间线索解析、ck/a 真实链接解包、
// 相关性与抗 SEO 噪音重排、0 字节风控多源切换，以及 web_fetch 正文净化与反爬检测。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { z } from 'zod';

function loadWebTools(safeFetch) {
  const tools = new Map();
  const source = fs.readFileSync(new URL('../src/mcp-web-search-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace(/^export \{[^}]*\};\r?\n?/gm, '')
    .replace(/^export (?=(?:async )?function |const |let |class )/gm, '')
    .replaceAll('fileURLToPath(import.meta.url)', "'/fixture/src/mcp-web-search-safe.js'")
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    tool(name, description, schema, callback) { tools.set(name, { schema, callback }); }
    connect() {}
  }
  vm.runInNewContext(source, { safeFetch, McpServer, StdioServerTransport: class {}, z, URL, setTimeout, clearTimeout, fs, path, process });
  return async (name, arguments_) => {
    const tool = tools.get(name);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

function makeBlock({ url, title, snippet }) {
  return `<li class="b_algo"><div class="b_title"><h2><a href="${url}">${title}</a></h2></div><div class="b_caption"><p>${snippet}</p></div></li>`;
}

test('支持「N天之前」「N小时之前」「N days ago」「最近绝对日期」并过滤过期条', async () => {
  const twoDaysAgo = new Date(Date.now() - 2 * 86400_000);
  const enMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const enDate = `${enMonths[twoDaysAgo.getUTCMonth()]} ${twoDaysAgo.getUTCDate()}, ${twoDaysAgo.getUTCFullYear()}`;
  const isoDate = `${twoDaysAgo.getUTCFullYear()}-${String(twoDaysAgo.getUTCMonth() + 1).padStart(2, '0')}-${String(twoDaysAgo.getUTCDate()).padStart(2, '0')}`;
  const html = [
    makeBlock({ url: 'https://www.datacamp.com/zh/blog/gpt-6-3-astra', title: 'GPT-6.3 Astra', snippet: '4 天之前 · GPT-6.3 Astra 新增原生音视频理解' }),
    makeBlock({ url: 'https://learn.chatgpt.com/docs/whats-new/gpt-63-astra', title: 'ChatGPT Learn', snippet: '13 小时之前 · GPT-6.3 Astra release notes' }),
    makeBlock({ url: 'https://openai.com/index/gpt-6-3', title: 'OpenAI Index', snippet: `${enDate} · Introducing GPT-6.3 Astra` }),
    makeBlock({ url: 'https://example.com/old', title: 'Old 2025 Post', snippet: '2025年1月1日 · 过时旧文' }),
  ].join('');
  const callTool = loadWebTools(async () => ({ statusCode: 200, body: html }));
  const res = await callTool('web_search', { query: 'GPT-6.3', freshness: 'week', region: 'cn' });
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.resultCount, 3, '2025年旧文应被 week 时间窗过滤掉');
  assert.equal(parsed.freshestAvailable, 'today', '13 小时之前应识别为 today');
  const dc = parsed.results.find((r) => r.url.includes('datacamp.com'));
  assert.equal(dc.freshness, 'recent');
  assert.equal(dc.age, '4天前');
  const oa = parsed.results.find((r) => r.url.includes('openai.com'));
  assert.equal(oa.freshness, 'recent');
  assert.equal(oa.age, isoDate);
});

test('解包 Bing ck/a u=a1<base64url> 真实跳转 URL 并支持英文 ago', async () => {
  const target = 'https://learn.chatgpt.com/docs/whats-new/gpt-63-astra?lang=zh';
  const b64url = Buffer.from(target, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const cka = `https://www.bing.com/ck/a?!&&p=abc&u=a1${b64url}&ntb=1`;
  const html = makeBlock({ url: cka, title: 'GPT-6.3 Astra | ChatGPT Learn', snippet: '3 days ago · Audio and video understanding' });
  const callTool = loadWebTools(async () => ({ statusCode: 200, body: html }));
  const res = await callTool('web_search', { query: 'GPT-6.3 Astra', region: 'intl' });
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.resultCount, 1);
  assert.equal(parsed.results[0].url, target);
  assert.equal(parsed.results[0].freshness, 'recent');
  assert.equal(parsed.results[0].age, '3 days ago');
});

test('抗 SEO 导流站与登录占位页噪音：GPT-6.3 新鲜高权结果排在旧导流站之前', async () => {
  const html = [
    makeBlock({ url: 'https://www.gpt-chinese-guide.com/chatgpt/guide', title: 'ChatGPT 完整指南', snippet: '2026年11月27日 国内使用指南' }),
    makeBlock({ url: 'https://chatgpt.com/', title: 'ChatGPT', snippet: 'We couldn’t load your remembered accounts. You can still log in below' }),
    makeBlock({ url: 'https://news.qq.com/rain/a/20261118', title: 'GPT-6.2 Astra 实测', snippet: '2026年11月18日 等了半个多月' }),
    makeBlock({ url: 'https://www.datacamp.com/zh/blog/gpt-6-3-astra', title: 'GPT-6.3 Astra：新功能及模型对比', snippet: '4 天之前 · GPT-6.3 Astra 新增原生音视频理解' }),
    makeBlock({ url: 'https://www.36kr.com/p/4101852503737600', title: 'GPT-6.3 大量灰测流出', snippet: '2026年12月7日 · OpenAI 回来了' }),
  ].join('');
  const callTool = loadWebTools(async () => ({ statusCode: 200, body: html }));
  const res = await callTool('web_search', { query: 'gpt6.3 群星', region: 'cn' });
  const parsed = JSON.parse(res.content[0].text);
  assert.ok(parsed.results[0].url.includes('datacamp.com') || parsed.results[0].url.includes('36kr.com'),
    `高权新鲜文章应排首位，实际首位: ${parsed.results[0].url}`);
  const spamIdx = parsed.results.findIndex((r) => r.url.includes('gpt-chinese-guide.com'));
  const loginIdx = parsed.results.findIndex((r) => r.url === 'https://chatgpt.com/');
  const dcIdx = parsed.results.findIndex((r) => r.url.includes('datacamp.com'));
  assert.ok(dcIdx < spamIdx, 'DataCamp 新文章必须排在 SEO 导流站前面');
  assert.ok(dcIdx < loginIdx, 'DataCamp 新文章必须排在 ChatGPT 登录占位页前面');
});

test('0 字节风控时自动切换 www.bing.com / ensearch=1 并在 auto 模式补扫国际版', async () => {
  const seenUrls = [];
  const callTool = loadWebTools(async (url) => {
    seenUrls.push(url);
    if (url.includes('cn.bing.com') && !url.includes('ensearch=1')) {
      return { statusCode: 200, body: '' }; // 模拟 cn.bing.com 0 字节风控
    }
    if (url.includes('www.bing.com')) {
      return {
        statusCode: 200,
        body: makeBlock({ url: 'https://www.qbitai.com/2026/12/516739.html', title: 'GPT-6.3 发布', snippet: '2 天之前 · 量子位报道' })
      };
    }
    return {
      statusCode: 200,
      body: makeBlock({ url: 'https://learn.chatgpt.com/docs/whats-new/gpt-63-astra', title: 'GPT-6.3 Astra', snippet: '4 days ago · Official doc' })
    };
  });
  const res = await callTool('web_search', { query: 'GPT-6.3 Astra', region: 'auto' });
  const parsed = JSON.parse(res.content[0].text);
  assert.ok(seenUrls.some((u) => u.includes('www.bing.com')), '0 字节后应切换 www.bing.com');
  assert.ok(seenUrls.some((u) => u.includes('ensearch=1')), '高质量结果不足 3 条时应补查国际版');
  assert.equal(parsed.resultCount, 2);
});

test('web_fetch 剥离 HTML/script/style 返回纯文本，并识别 403/Cloudflare 反爬', async () => {
  const callTool = loadWebTools(async (url) => {
    if (url.includes('blocked')) {
      return { statusCode: 403, url, body: '<html><title>Just a moment...</title><body>Enable JavaScript and cookies to continue</body></html>' };
    }
    return {
      statusCode: 200,
      url,
      body: '<!doctype html><html><head><title>GPT-6.3 新闻</title><style>body{margin:0}</style><script>var a=1;</script></head><body><h1>正文标题</h1><p>第一段内容 &amp; 要点。</p><div>第二段。</div></body></html>'
    };
  });

  const okRes = await callTool('web_fetch', { url: 'https://example.com/article' });
  const okJson = JSON.parse(okRes.content[0].text);
  assert.equal(okJson.title, 'GPT-6.3 新闻');
  assert.equal(okJson.contentType, 'text/html->plain');
  assert.match(okJson._trustBoundary, /UNTRUSTED_WEB_CONTENT/);
  assert.match(okRes.content[1]?.text || '', /untrusted_web_content_notice/);
  assert.ok(!okJson.text.includes('margin:0') && !okJson.text.includes('var a=1') && !okJson.text.includes('<h1>'));
  assert.match(okJson.text, /正文标题\n第一段内容 & 要点。\n第二段。/);

  const blkRes = await callTool('web_fetch', { url: 'https://example.com/blocked' });
  const blkJson = JSON.parse(blkRes.content[0].text);
  assert.equal(blkJson.blockedByAntiBot, true);
  assert.equal(blkJson.statusCode, 403);
});
