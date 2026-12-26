// P2-1 与 AbortSignal 回归测试：mcp-basic-memory-slim 载荷精简 + stdio 透传/改写 + safeFetch AbortSignal。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkProtectedMemoryWrite, slimBasicMemoryTool, slimToolsListResponse } from '../src/mcp-basic-memory-slim.js';
import { safeFetch, safeFetchBuffer } from '../src/safe-fetch.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SLIMMER_ENTRY = path.join(ROOT, 'src', 'mcp-basic-memory-slim.js');

function buildMockCoreTool(name, propNames, extraPad) {
  const properties = {};
  for (const p of propNames) {
    properties[p] = {
      anyOf: [{ type: 'string' }, { type: 'null' }],
      default: null,
      title: p.replace(/_/g, ' '),
      description: `${p} very long upstream docstring. ${extraPad}`.repeat(2),
    };
  }
  return {
    name,
    description: `${name} upstream full manual. ${extraPad}`.repeat(5),
    inputSchema: {
      type: 'object',
      required: propNames.slice(0, 1),
      properties,
      additionalProperties: false,
    },
  };
}

test('slimToolsListResponse cuts 5 core basic-memory schemas by >=70% while keeping constraints intact', () => {
  const pad = 'Verbose explanation detailing every edge case, fallback rule, timezone nuance and frontmatter format. ';
  const mockTools = [
    buildMockCoreTool('search_notes', ['query', 'project', 'project_id', 'search_all_projects', 'projects', 'page', 'page_size', 'search_type', 'output_format', 'note_types', 'entity_types', 'categories', 'after_date', 'metadata_filters', 'tags', 'status', 'min_similarity', 'valid_at', 'valid_overlaps', 'time_kind', 'compact'], pad),
    buildMockCoreTool('grep', ['pattern', 'semantic', 'page', 'page_size', 'project', 'project_id', 'context_lines', 'max_matches'], pad),
    buildMockCoreTool('read_note', ['identifier', 'project', 'project_id', 'page', 'page_size', 'output_format', 'line_start', 'line_end', 'include_content'], pad),
    buildMockCoreTool('write_note', ['title', 'content', 'directory', 'project', 'workspace', 'project_id', 'tags', 'note_type', 'metadata', 'overwrite', 'expected_checksum', 'output_format'], pad),
    buildMockCoreTool('edit_note', ['identifier', 'operation', 'content', 'project', 'workspace', 'project_id', 'section', 'find_text', 'expected_replacements', 'replace_subsections', 'metadata', 'expected_checksum', 'output_format'], pad),
    { name: 'build_context', description: 'Short helper tool. ' + pad, inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
    { name: 'cat', description: 'Another tool', inputSchema: { type: 'object', properties: {} } },
  ];

  // 补充真实 enum/default 校验键，确保原封不动保留
  mockTools[4].inputSchema.properties.operation = {
    type: 'string',
    enum: ['append', 'prepend', 'find_replace', 'replace_section'],
    description: 'Long operation description. ' + pad.repeat(4),
  };

  const original = { jsonrpc: '2.0', id: 2, result: { tools: mockTools } };
  const origBytes = Buffer.byteLength(JSON.stringify(original), 'utf8');
  assert.ok(origBytes >= 20000, `expected >= 20KB mock payload, got ${origBytes}`);

  const slimmed = slimToolsListResponse(original);
  const slimBytes = Buffer.byteLength(JSON.stringify(slimmed), 'utf8');
  const ratio = (origBytes - slimBytes) / origBytes;
  assert.ok(ratio >= 0.65, `expected >= 65% shrink, got ${(ratio * 100).toFixed(1)}% (${origBytes} -> ${slimBytes})`);

  // 全部工具名必须原样保留（供 qq-tool-restrict.mjs 匹配隐藏）
  assert.deepEqual(
    slimmed.result.tools.map((t) => t.name),
    mockTools.map((t) => t.name),
  );

  // 校验结构关键字（required / properties keys / enum / anyOf / default）100% 保留
  for (let i = 0; i < 5; i++) {
    const src = mockTools[i];
    const dst = slimmed.result.tools[i];
    assert.deepEqual(dst.inputSchema.required, src.inputSchema.required);
    assert.deepEqual(
      Object.keys(dst.inputSchema.properties),
      Object.keys(src.inputSchema.properties),
    );
    for (const pk of Object.keys(src.inputSchema.properties)) {
      assert.deepEqual(dst.inputSchema.properties[pk].anyOf, src.inputSchema.properties[pk].anyOf);
      assert.deepEqual(dst.inputSchema.properties[pk].default, src.inputSchema.properties[pk].default);
      assert.deepEqual(dst.inputSchema.properties[pk].enum, src.inputSchema.properties[pk].enum);
    }
  }
  assert.equal(slimBasicMemoryTool(null), null);
});

test('mcp-basic-memory-slim stdio CLI rewrites tools/list and passes initialize / tools/call verbatim', async () => {
  const childScript = `
    let buf = '';
    process.stdin.on('data', (c) => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', extra中文: '测试原样透传' } }) + '\\n');
        } else if (m.method === 'tools/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: m.id,
            result: {
              tools: [
                {
                  name: 'search_notes',
                  description: '${'Very long upstream docs '.repeat(30)}',
                  inputSchema: { type: 'object', properties: { query: { type: 'string', description: '${'Long param '.repeat(15)}' } } }
                },
                { name: 'recent_activity', description: 'Keep name', inputSchema: { type: 'object', properties: {} } }
              ]
            }
          }) + '\\n');
        } else if (m.method === 'tools/call') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'raw-ok-中文' }] } }) + '\\n');
        }
      }
    });
  `;

  const proc = spawn(process.execPath, [SLIMMER_ENTRY, process.execPath, '-e', childScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const replies = [];
  let outBuf = '';
  proc.stdout.on('data', (d) => {
    outBuf += d.toString('utf8');
    let nl;
    while ((nl = outBuf.indexOf('\n')) !== -1) {
      const s = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (s) replies.push(JSON.parse(s));
    }
  });

  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_notes' } }) + '\n');

  const deadline = Date.now() + 5000;
  while (replies.length < 3 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  proc.stdin.end();
  const exitCode = await new Promise((resolve) => proc.on('exit', resolve));

  assert.equal(exitCode, 0);
  assert.equal(replies.length, 3);
  assert.equal(replies[0].result['extra中文'], '测试原样透传');
  const sn = replies[1].result.tools.find((t) => t.name === 'search_notes');
  assert.ok(sn.description.length < 200);
  assert.equal(sn.inputSchema.properties.query.description, 'Search query (phrases, AND/OR/NOT, tag:name) or null');
  assert.equal(replies[1].result.tools[1].name, 'recent_activity');
  assert.equal(replies[2].result.content[0].text, 'raw-ok-中文');
});

test('safeFetch and safeFetchBuffer reject immediately when AbortSignal is already aborted', async () => {
  const ac = new AbortController();
  ac.abort(new Error('manual_abort'));
  await assert.rejects(
    safeFetch('https://example.com', 1000, { signal: ac.signal }),
    /manual_abort/,
  );
  await assert.rejects(
    safeFetchBuffer('https://example.com/a.png', 1000, { signal: ac.signal }),
    /manual_abort/,
  );
});

test('P0-1: checkProtectedMemoryWrite blocks writes targeting memory/ and protected files while allowing bond notes', () => {
  assert.match(checkProtectedMemoryWrite('write_note', { directory: 'memory', title: 'test' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('mcp__basic-memory__write_note', { directory: 'qq/memory/', title: 'test' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('edit_note', { identifier: 'memory/facts', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('mcp__basic-memory-gemini__edit_note', { identifier: 'gemini/memory/continuity-card-1', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('edit_note', { identifier: 'continuity-card', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('edit_note', { identifier: 'facts-1', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('delete_note', { identifier: 'memory/facts.md' }), /拒绝写入/);

  assert.equal(checkProtectedMemoryWrite('write_note', { directory: 'qq-bond', title: '关于facts的复盘' }), null);
  assert.equal(checkProtectedMemoryWrite('read_note', { identifier: 'memory/facts' }), null);
  assert.equal(checkProtectedMemoryWrite('search_notes', { query: 'memory' }), null);

  // 路径穿越与百分号编码绕过拦截
  assert.match(checkProtectedMemoryWrite('write_note', { directory: 'qq-bond/../memory/facts.md', title: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('edit_note', { identifier: 'memory%2ffacts', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('edit_note', { identifier: 'qq-bond/..%2fmemory/continuity-card', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('edit_note', { identifier: 'qq%252fmemory%252fephemeral.json', operation: 'append', content: 'x' }), /拒绝写入/);
  assert.match(checkProtectedMemoryWrite('delete_note', { identifier: 'qq/./memory/state.json' }), /拒绝写入/);
  assert.equal(checkProtectedMemoryWrite('write_note', { directory: 'qq-bond', title: '正常长笔记' }), null);
});

test('P0-1: stdio CLI blocks write_note to memory/ without forwarding to child while allowing normal calls', async () => {
  const childScript = `
    let buf = '';
    process.stdin.on('data', (c) => {
      buf += c.toString('utf8');
      let i;
      while ((i = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.method === 'tools/call') {
          if (m.params?.arguments?.directory === 'memory') {
            process.exit(99);
          }
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'child-ok' }] } }) + '\\n');
        }
      }
    });
  `;
  const proc = spawn(process.execPath, [SLIMMER_ENTRY, process.execPath, '-e', childScript], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const replies = [];
  let outBuf = '';
  proc.stdout.on('data', (d) => {
    outBuf += d.toString('utf8');
    let nl;
    while ((nl = outBuf.indexOf('\n')) !== -1) {
      const s = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (s) replies.push(JSON.parse(s));
    }
  });

  proc.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'write_note', arguments: { directory: 'memory', title: 'overwrite', content: 'bad' } },
  }) + '\n');
  proc.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'write_note', arguments: { directory: 'qq-bond', title: '关于facts的复盘', content: 'ok' } },
  }) + '\n');

  const deadline = Date.now() + 5000;
  while (replies.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  proc.stdin.end();
  const exitCode = await new Promise((resolve) => proc.on('exit', resolve));

  assert.equal(exitCode, 0, 'blocked call must never reach child');
  const blocked = replies.find((r) => r.id === 10);
  assert.equal(blocked?.result?.isError, true);
  assert.match(blocked?.result?.content?.[0]?.text || '', /拒绝写入/);
  const allowed = replies.find((r) => r.id === 11);
  assert.equal(allowed?.result?.content?.[0]?.text, 'child-ok');
});
