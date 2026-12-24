const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');
const { normalizeClaudeCodeRecord } = require('../lib/platforms/claude');

const root = path.join(__dirname, '..', 'frontend');
const source = buildSync({
  absWorkingDir: root,
  entryPoints: ['src/views/sessions/readerTurns.ts'],
  alias: { '@': path.join(root, 'src') },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
}).outputFiles[0].text;
const loaded = new Module(__filename, module);
loaded._compile(source, __filename);
const { buildReaderTurns, searchReaderTurns, readerTurnHasAnchor } = loaded.exports;
function msg(id, role, text, extra = {}) {
  return { id, role, timestamp: null, content: [{ type: 'text', text }], ...extra };
}

test('groups full question/process/reply rounds without changing source records', () => {
  const records = [
    msg('q1', 'user', '修复登录'),
    msg('n', 'assistant', '检查代码'),
    msg('c', 'toolCall', '', { toolName: 'exec' }),
    msg('r', 'toolResult', 'ok'),
    msg('f', 'assistant', '修复完成'),
    msg('q2', 'user', '再测试一次'),
    msg('f2', 'assistant', '通过'),
  ];
  const snapshot = JSON.stringify(records);
  const turns = buildReaderTurns(records);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].question.id, 'q1');
  assert.equal(turns[0].reply.id, 'f');
  assert.deepEqual(
    turns[0].steps.map((m) => m.id),
    ['n', 'c', 'r']
  );
  assert.equal(turns[0].toolCount, 1);
  assert.equal(JSON.stringify(records), snapshot);
});

test('failed and interrupted work has no invented final reply', () => {
  const [turn] = buildReaderTurns([
    msg('q', 'user', 'run'),
    msg('a', 'assistant', 'will try'),
    msg('e', 'error', 'quota exceeded', { isError: true }),
  ]);
  assert.equal(turn.reply, undefined);
  assert.equal(turn.errorCount, 1);
  assert.equal(turn.steps.length, 2);
});

test('explicit commentary is process even when it is the last record', () => {
  const [turn] = buildReaderTurns([msg('q', 'user', 'run'), msg('a', 'assistant', 'working', { phase: 'commentary' })]);
  assert.equal(turn.reply, undefined);
  assert.equal(turn.steps.length, 1);
});

test('embedded tool call before final text is split without losing parts', () => {
  const assistant = msg('a', 'assistant', '', {
    content: [
      { type: 'text', text: 'checking' },
      { type: 'toolCall', id: 'c', name: 'Read', arguments: { path: 'x' } },
      { type: 'text', text: 'done' },
    ],
  });
  const [turn] = buildReaderTurns([msg('q', 'user', 'run'), assistant]);
  assert.deepEqual(turn.reply.content, [{ type: 'text', text: 'done' }]);
  assert.equal(turn.steps[0].content.length, 2);
  assert.notEqual(turn.steps[0].id, turn.reply.id);
  assert.equal(turn.toolCount, 1);
});

test('text before an embedded tool call is not a final reply', () => {
  const [turn] = buildReaderTurns([
    msg('q', 'user', 'run'),
    msg('a', 'assistant', '', {
      content: [
        { type: 'text', text: 'checking' },
        { type: 'toolCall', name: 'Read' },
      ],
    }),
  ]);
  assert.equal(turn.reply, undefined);
  assert.equal(turn.steps.length, 1);
});

test('injected context and user tool results do not start a question', () => {
  const [turn] = buildReaderTurns([
    msg('q', 'user', 'run'),
    msg('ctx', 'user', '<environment_context>cwd</environment_context>'),
    msg('tr', 'user', '', { content: [{ type: 'tool_result', tool_use_id: 'call', text: 'ok' }] }),
    msg('f', 'assistant', 'done'),
  ]);
  assert.equal(turn.question.id, 'q');
  assert.equal(turn.steps.length, 2);
});

test('normalized Claude meta records stay inside a turn while real user records start the next', () => {
  const raw = (id, type, text, extra = {}) => ({
    uuid: id,
    type,
    message: { role: type, content: [{ type: 'text', text }] },
    ...extra,
  });
  const records = [
    raw('q1', 'user', 'First question'),
    raw('meta1', 'user', 'Injected instructions', { isMeta: true }),
    raw('meta2', 'user', 'More injected instructions', { isMeta: true }),
    raw('a1', 'assistant', 'First answer'),
    raw('q2', 'user', 'Next question', { isMeta: false }),
    raw('a2', 'assistant', 'Next answer'),
    raw('q3', 'user', 'Question without a meta flag'),
    raw('a3', 'assistant', 'Last answer'),
  ];
  const messages = records.map(normalizeClaudeCodeRecord);
  const snapshot = JSON.stringify(messages);
  const turns = buildReaderTurns(messages);
  assert.equal(turns.length, 3);
  assert.deepEqual(
    turns.map((turn) => turn.question.id),
    ['q1', 'q2', 'q3']
  );
  assert.deepEqual(
    turns.map((turn) => turn.reply.id),
    ['a1', 'a2', 'a3']
  );
  assert.deepEqual(
    turns[0].steps.map((message) => message.id),
    ['meta1', 'meta2']
  );
  assert.equal(JSON.stringify(messages), snapshot);
});

test('partial first page remains readable and joins its question after prepend', () => {
  const tail = [msg('call', 'toolCall', ''), msg('reply', 'assistant', 'done')];
  assert.equal(buildReaderTurns(tail, true)[0].partial, true);
  const [complete] = buildReaderTurns([msg('q', 'user', 'run'), ...tail], false);
  assert.equal(complete.partial, false);
  assert.equal(complete.question.id, 'q');
  assert.equal(complete.reply.id, 'reply');
});

test('search finds hidden process, arguments and long answers with source anchors', () => {
  const turns = buildReaderTurns([
    msg('q', 'user', '寻找登录故障'),
    msg('call', 'toolCall', '', { details: { command: 'cat login.ts' } }),
    msg('f', 'assistant', `${'答案'.repeat(1600)}唯一关键词`),
  ]);
  assert.equal(searchReaderTurns(turns, 'LOGIN.TS')[0].messageId, 'reader-call-toolCall-0');
  assert.equal(searchReaderTurns(turns, '唯一关键词')[0].messageId, 'reader-f-assistant-0');
  assert.equal(searchReaderTurns(turns, '   ').length, 0);
  assert.equal(readerTurnHasAnchor(turns[0], 'call'), true);
});

test('question-only and anonymous timestamp records retain usable anchors', () => {
  const [turn] = buildReaderTurns([msg('', 'user', '你好', { timestamp: '2026-11-25T00:00:00Z' })]);
  assert.equal(turn.steps.length, 0);
  assert.equal(turn.reply, undefined);
  assert.match(searchReaderTurns([turn], '你好')[0].messageId, /^reader-ts/);
});

test('context before a question belongs to the next turn without an empty leading round', () => {
  const ctx = (id) => msg(id, 'user', '<environment_context>cwd</environment_context>');
  const turns = buildReaderTurns([
    ctx('c1'),
    msg('q1', 'user', 'one'),
    msg('f1', 'assistant', 'done'),
    ctx('c2'),
    msg('q2', 'user', 'two'),
  ]);
  assert.equal(turns.length, 2);
  assert.deepEqual(
    turns[0].steps.map((m) => m.id),
    ['c1']
  );
  assert.deepEqual(
    turns[1].steps.map((m) => m.id),
    ['c2']
  );
});

test('search distinguishes a tool result from its shared call ID and indexes nested content', () => {
  const turns = buildReaderTurns([
    msg('q', 'user', 'run'),
    msg('same', 'toolCall', 'input', { toolCallId: 'same' }),
    msg('same', 'toolResult', '', {
      toolCallId: 'same',
      content: [{ type: 'tool_result', content: [{ type: 'text', text: 'nested-keyword' }] }],
    }),
  ]);
  assert.equal(searchReaderTurns(turns, 'input')[0].messageId, 'reader-same-toolCall-0');
  assert.equal(searchReaderTurns(turns, 'nested-keyword')[0].messageId, 'reader-same-toolResult-0');
});

test('search locates final reasoning separately from the visible reply', () => {
  const turns = buildReaderTurns([
    msg('q', 'user', 'run'),
    msg('f', 'assistant', 'answer', { reasoning: 'hidden-thought' }),
  ]);
  assert.equal(searchReaderTurns(turns, 'answer')[0].messageId, 'reader-f-assistant-0');
  assert.equal(searchReaderTurns(turns, 'hidden-thought')[0].messageId, 'reader-f-assistant-0:thinking');
});

test('same-timestamp anonymous questions have distinct keys and preserve anchors when prepended', () => {
  const timestamp = '2026-11-25T00:00:00Z';
  const later = msg(null, 'user', 'later', { timestamp });
  const earlier = msg(null, 'user', 'earlier', { timestamp });
  const tail = buildReaderTurns([later], true);
  const full = buildReaderTurns([earlier, later]);
  assert.notEqual(full[0].key, full[1].key);
  assert.equal(full[1].key, tail[0].key);
  assert.notEqual(searchReaderTurns(full, 'earlier')[0].messageId, searchReaderTurns(full, 'later')[0].messageId);
});
