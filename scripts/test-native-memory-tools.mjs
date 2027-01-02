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

test('native-memory-tools blocks symlink/junction escape and directory cycles', async () => {
  const tmp = makeTempDir('peer-fleet-mem-root-');
  const outside = makeTempDir('peer-fleet-mem-out-');
  const sentinel = 'EXTERNAL_SECRET_SENTINEL_9f3c2a';
  const extFile = path.join(outside, 'secret.md');
  fs.writeFileSync(extFile, `# External\n${sentinel}\n`, 'utf8');

  const projectRoot = path.join(tmp, 'bot1');
  fs.mkdirSync(path.join(projectRoot, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(projectRoot, 'notes', 'inside.md'), '# Inside\nsafe local note\n', 'utf8');

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const escapeLink = path.join(projectRoot, 'escape-link');
  const cycleLink = path.join(projectRoot, 'notes', 'cycle-link');

  const engine = createNativeMemoryEngine({ project: 'bot1', dataDir: tmp });
  try {
    let createdEscape = false;
    try {
      fs.symlinkSync(outside, escapeLink, linkType);
      createdEscape = true;
    } catch {}
    let createdCycle = false;
    try {
      fs.symlinkSync(projectRoot, cycleLink, linkType);
      createdCycle = true;
    } catch {}

    const s = await engine.execute('search_notes', { query: sentinel, output_format: 'json' });
    assert.equal(s.isError, false);
    if (createdEscape) {
      assert.equal(JSON.parse(s.content[0].text).total, 0, 'external junction/symlink must not be indexed');
    }

    const g = await engine.execute('grep', { pattern: sentinel });
    assert.equal(g.isError, false);
    if (createdEscape) {
      assert.equal(g.content[0].text.includes('secret.md'), false, 'external junction/symlink must not appear in grep');
      assert.equal(g.content[0].text.includes('escape-link'), false, 'external junction/symlink path must not appear in grep');
      assert.ok(g.content[0].text.includes('未在项目'), 'grep should report no matches for external sentinel');
    }

    const r = await engine.execute('read_note', { identifier: 'escape-link/secret.md' });
    assert.equal(r.isError, true, 'read_note must reject external escaped path');

    const e = await engine.execute('edit_note', {
      identifier: 'escape-link/secret.md',
      operation: 'append',
      content: 'tamper',
    });
    assert.equal(e.isError, true, 'edit_note must reject external escaped path');
    assert.equal(fs.readFileSync(extFile, 'utf8').includes('tamper'), false);

    if (createdCycle) {
      const ok = await engine.execute('search_notes', { query: 'safe local note', output_format: 'json' });
      assert.equal(ok.isError, false);
      assert.ok(JSON.parse(ok.content[0].text).total >= 1);
    }
  } finally {
    try { if (fs.existsSync(cycleLink)) fs.unlinkSync(cycleLink); } catch {}
    try { if (fs.existsSync(escapeLink)) fs.unlinkSync(escapeLink); } catch {}
    engine.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('edit_note preserves newline after tight frontmatter delimiter', async () => {
  const tmp = makeTempDir('peer-fleet-mem-tight-fm-');
  const notesDir = path.join(tmp, 'bot1', 'notes');
  fs.mkdirSync(notesDir, { recursive: true });
  const fp = path.join(notesDir, 'tight.md');
  fs.writeFileSync(fp, '---\ntitle: Tight\n---', 'utf8');

  const engine = createNativeMemoryEngine({ project: 'bot1', dataDir: tmp });
  try {
    const res = await engine.execute('edit_note', {
      identifier: 'notes/tight.md',
      operation: 'append',
      content: 'hello',
    });
    assert.equal(res.isError, false);
    const updated = fs.readFileSync(fp, 'utf8');
    assert.ok(updated.includes('---\n'), 'frontmatter closing delimiter must keep trailing newline');
    assert.equal(updated.includes('---hello'), false, 'body must not concatenate onto frontmatter delimiter');
    assert.ok(updated.includes('hello'));
  } finally {
    engine.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
