import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createNativeMemoryEngine,
  parseMarkdownHeadings,
  applyNoteEditOperation,
  tokenizeForFts,
} from '../src/runtime/native-memory-tools.js';
import { checkProtectedMemoryWrite } from '../src/mcp-basic-memory-slim.js';

function makeTempDir(prefix = 'peer-fleet-native-mem-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('native-memory-tools: write, read, FTS5 CJK bigram search, grep, and optimistic lock edits', async () => {
  const tmp = makeTempDir();
  const engine = createNativeMemoryEngine({ project: 'bot1', dataDir: tmp });
  try {
    const w1 = await engine.execute('write_note', {
      title: '双Bot协作测试记录',
      directory: 'notes',
      tags: ['协同', '测试'],
      content: '## 结论\n泛问抽签机制运行稳定，夜间小记跨年复盘已完成。\n\n## 待办\n检查熔断冷却阈值。\n',
    });
    assert.equal(w1.isError, false);

    // Duplicate write without overwrite must fail
    const dup = await engine.execute('write_note', {
      title: '双Bot协作测试记录',
      directory: 'notes',
      content: 'overwrite attempt',
    });
    assert.equal(dup.isError, true);

    // CJK compound FTS5 search
    const s1 = await engine.execute('search_notes', { query: '夜间小记跨年', output_format: 'json' });
    assert.equal(s1.isError, false);
    const parsed = JSON.parse(s1.content[0].text);
    assert.ok(parsed.results.length >= 1);
    assert.equal(parsed.results[0].title, '双Bot协作测试记录');

    // grep with context_lines
    const g1 = await engine.execute('grep', { pattern: '熔断冷却', context_lines: 1 });
    assert.equal(g1.isError, false);
    assert.ok(g1.content[0].text.includes('## 待办'));

    // read_note via permalink & capture checksum
    const r1 = await engine.execute('read_note', { identifier: parsed.results[0].permalink });
    assert.equal(r1.isError, false);
    const csMatch = /checksum:\s*([0-9a-f]+)/i.exec(r1.content[0].text);
    assert.ok(csMatch);
    const checksum = csMatch[1];

    // Wrong checksum rejected by optimistic lock
    const badEdit = await engine.execute('edit_note', {
      identifier: '双Bot协作测试记录',
      operation: 'append',
      content: 'should fail',
      expected_checksum: '0000000000000000',
    });
    assert.equal(badEdit.isError, true);
    assert.ok(badEdit.content[0].text.includes('乐观锁校验失败'));

    // Matching checksum succeeds across append & replace_section
    const okEdit = await engine.execute('edit_note', {
      identifier: '双Bot协作测试记录',
      operation: 'replace_section',
      section: '## 待办',
      content: '已完成全部检查。\n',
      expected_checksum: checksum,
    });
    assert.equal(okEdit.isError, false);

    const r2 = await engine.execute('read_note', { identifier: 'notes/双Bot协作测试记录.md' });
    assert.ok(r2.content[0].text.includes('已完成全部检查'));
    assert.equal(r2.content[0].text.includes('检查熔断冷却阈值'), false);
  } finally {
    engine.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('applyNoteEditOperation handles CommonMark fences, CRLF find_replace, and all 6 operations', () => {
  const md = '# Title\n\n```markdown\n## FakeHeading\n```\n\n## Real\nold line 1\nold line 2\n\n### Sub\nsub body\n\n## End\nbye\n';
  const parsed = parseMarkdownHeadings(md);
  assert.deepEqual(parsed.headings.map((h) => h.text), ['Title', 'Real', 'Sub', 'End']);

  const appended = applyNoteEditOperation('a\n', { operation: 'append', content: 'b' });
  assert.equal(appended, 'a\n\nb\n');

  const prepended = applyNoteEditOperation('b\n', { operation: 'prepend', content: 'a' });
  assert.equal(prepended, 'a\n\nb\n');

  const crlf = 'line 1\r\nold val\r\nline 3\r\n';
  const replaced = applyNoteEditOperation(crlf, {
    operation: 'find_replace',
    find_text: 'old val\nline 3',
    content: 'new val\nline 3',
    eol: '\r\n',
  });
  assert.equal(replaced, 'line 1\r\nnew val\r\nline 3\r\n');

  const before = applyNoteEditOperation(md, { operation: 'insert_before_section', section: '## End', content: 'inserted before' });
  assert.ok(before.indexOf('inserted before') < before.indexOf('## End'));

  const after = applyNoteEditOperation(md, { operation: 'insert_after_section', section: '## Real', content: 'inserted after' });
  assert.ok(after.indexOf('inserted after') > after.indexOf('sub body'));
  assert.ok(after.indexOf('inserted after') < after.indexOf('## End'));

  const noSub = applyNoteEditOperation(md, { operation: 'replace_section', section: '## Real', content: 'only parent', replace_subsections: false });
  assert.ok(noSub.includes('only parent'));
  assert.ok(noSub.includes('### Sub'));

  assert.ok(tokenizeForFts('双Bot记忆引擎').includes('记忆'));
});

test('checkProtectedMemoryWrite blocks memory/ and inbox bypass attempts', async () => {
  assert.ok(checkProtectedMemoryWrite('write_note', { directory: 'memory', title: 'x' }));
  assert.ok(checkProtectedMemoryWrite('write_note', { directory: 'bot1-inbox', title: 'x' }));
  assert.ok(checkProtectedMemoryWrite('write_note', { directory: 'notes', title: 'continuity-card?' }));
  assert.ok(checkProtectedMemoryWrite('write_note', { directory: ['mem', 'ory'].join(''), title: 'x' }));
  assert.ok(checkProtectedMemoryWrite('edit_note', { identifier: 'memory%2Ffacts.md' }));
  assert.equal(checkProtectedMemoryWrite('write_note', { directory: 'notes', title: 'safe-note' }), null);

  const tmp = makeTempDir();
  const engine = createNativeMemoryEngine({ project: 'bot1', dataDir: tmp });
  try {
    const blocked = await engine.execute('write_note', {
      title: 'continuity-card?',
      directory: 'notes',
      content: 'bypass attempt',
    });
    assert.equal(blocked.isError, true);

    fs.mkdirSync(path.join(tmp, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'memory', 'secret.md'), '# hidden\nsecret keyword xyz\n', 'utf8');
    const searched = await engine.execute('search_notes', { query: 'xyz', output_format: 'json' });
    assert.equal(JSON.parse(searched.content[0].text).total, 0);
  } finally {
    engine.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
