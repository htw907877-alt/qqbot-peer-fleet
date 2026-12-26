import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeToolMessages, parseTextifiedInvocation, looksLikeTextifiedToolCall } from './text-tool-recovery.js';

test('passes through arrays and normal plain strings unchanged', () => {
  assert.deepEqual(normalizeToolMessages(['你好', '晚安']), ['你好', '晚安']);
  assert.equal(normalizeToolMessages('普通回复喵'), '普通回复喵');
  assert.equal(normalizeToolMessages('带一个正常的 [表情] 标签'), '带一个正常的 [表情] 标签');
});

test('parses complete JSON array and JSON string inputs', () => {
  assert.deepEqual(normalizeToolMessages('["第一句", "第二句"]'), ['第一句', '第二句']);
  assert.equal(normalizeToolMessages('"单句你好"'), '单句你好');
});

test('recovers GLM truncated array missing opening [" with trailing "]', () => {
  assert.deepEqual(
    normalizeToolMessages('九点半叫醒任务三方接单完毕——晚安各位，云上新家第一夜好梦喵"]'),
    ['九点半叫醒任务三方接单完毕——晚安各位，云上新家第一夜好梦喵'],
  );
  assert.deepEqual(
    normalizeToolMessages('感动了，烫手的那种", "五十个的定额纹丝不动喵"]'),
    ['感动了，烫手的那种', '五十个的定额纹丝不动喵'],
  );
});

test('recovers truncated array missing only opening [', () => {
  assert.deepEqual(
    normalizeToolMessages('"狠是本小姐的温柔喵", "想要真奖励也简单"]'),
    ['狠是本小姐的温柔喵', '想要真奖励也简单'],
  );
});

test('recovers truncated multi-message array missing both [" and "]', () => {
  assert.deepEqual(
    normalizeToolMessages('测试回声——记忆零损失喵", "新家第一印象：延迟好像还挺顺'),
    ['测试回声——记忆零损失喵', '新家第一印象：延迟好像还挺顺'],
  );
});

test('falls back safely when inner unescaped quotes break JSON.parse on trailing "]', () => {
  assert.equal(
    normalizeToolMessages('她说了一句"喜欢"还在"]'),
    '她说了一句"喜欢"还在',
  );
});

test('P1-3: parseTextifiedInvocation parses hyphenated server names (snowluma-gemini)', () => {
  const xmlMark = '<mcp__snowluma-gemini__qq_mark_read><key>group:200000001</key><token>tok</token><throughSeq>123</throughSeq></mcp__snowluma-gemini__qq_mark_read>';
  assert.equal(looksLikeTextifiedToolCall(xmlMark), true);
  assert.deepEqual(parseTextifiedInvocation(xmlMark), {
    tool: 'qq_mark_read',
    params: { key: 'group:200000001', token: 'tok', throughSeq: '123' },
  });

  const xmlWake = '<mcp__snowluma-gemini__qq_set_wake_config><parameter name="key">private:100000001</parameter><parameter name="mode">diving</parameter></mcp__snowluma-gemini__qq_set_wake_config>';
  assert.deepEqual(parseTextifiedInvocation(xmlWake), {
    tool: 'qq_set_wake_config',
    params: { key: 'private:100000001', mode: 'diving' },
  });

  const xmlMem = '<mcp__snowluma-gemini__qq_memory_append><key>group:200000001</key><category>activeThread</category></mcp__snowluma-gemini__qq_memory_append>';
  assert.equal(parseTextifiedInvocation(xmlMem)?.tool, 'qq_memory_append');
});
