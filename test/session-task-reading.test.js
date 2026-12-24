const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { test } = require('node:test');
const { buildSync } = require('../frontend/node_modules/esbuild');

const root = path.join(__dirname, '..', 'frontend');
const source = buildSync({
  stdin: {
    contents: `export * from './taskSignals'; export * from './taskTimeline'; export * from './readerTurns';`,
    resolveDir: path.join(root, 'src/views/sessions'),
  },
  alias: { '@': path.join(root, 'src') },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
}).outputFiles[0].text;
const loaded = new Module(__filename, module);
loaded._compile(source, __filename);
const { buildReaderTurns, taskSignals, silenceSignal, taskAnchorAt, extractTaskTimeline, readerTurnHasAnchor } =
  loaded.exports;
const base = Date.parse('2026-01-01T00:00:00Z');
const msg = (id, role, delta = 0, extra = {}) => ({
  id,
  role,
  timestamp: new Date(base + delta).toISOString(),
  content: [{ type: 'text', text: id }],
  ...extra,
});
const call = (id, command = 'npm test') =>
  msg(id, 'toolCall', 0, { toolCallId: id, toolName: 'Bash', details: { command } });
const result = (id, isError) => msg(`result-${id}`, 'toolResult', 100, { toolCallId: id, isError });
const plan = (id, status) =>
  msg(id, 'assistant', 0, {
    content: [{ type: 'toolCall', name: 'TodoWrite', arguments: { todos: [{ content: '测试', status }] } }],
  });
const signals = (messages) => taskSignals(buildReaderTurns(messages));

test('A5: explicit task declarations stay separate from failed checks and successful partial reruns', () => {
  const messages = [
    msg('q', 'user'),
    plan('p', 'in_progress'),
    plan('p2', 'completed'),
    call('test'),
    result('test', true),
    call('retry', 'npm test -- case'),
    result('retry', false),
  ];
  const [task] = extractTaskTimeline(messages, 'claude-code', [
    { key: 'server', title: '测试', source: 'llm', evidenceMessageIds: ['q'] },
  ]);
  assert.equal(task.source, 'explicit');
  assert.equal(task.status, 'completed');
  assert.equal(task.failures.length, 1);
  const [turn] = buildReaderTurns(messages);
  assert.ok(task.activeAt.has(task.failures[0]));
  for (const item of task.evidence) assert.ok(readerTurnHasAnchor(turn, item.id));
  assert.equal(task.evidence.filter((item) => item.label === '计划变更').length, 2);
});

test('T1/T2: requests without plans stay unconfirmed, ignore injection and preserve earlier evidence by ID', () => {
  const messages = [msg('intro', 'user', 0, { injected: true }), msg('q', 'user'), msg('done', 'assistant')];
  const tasks = extractTaskTimeline(messages, 'claude-code', [
    { key: 'one', title: '题目', source: 'inferred', status: 'completed', evidenceMessageIds: ['early', 'q', 'done'] },
  ]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, 'unknown');
  assert.equal(tasks[0].evidence[0].id, 'early');
  assert.equal(extractTaskTimeline(messages, 'codex').length, 1);
});

test('T3: same title in separate requests never aliases; blocked plan and exact record navigation survive paging', () => {
  const messages = [msg('a', 'user'), plan('first', 'blocked'), msg('b', 'user'), plan('second', 'pending')];
  const tasks = extractTaskTimeline(messages, 'claude-code');
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].status, 'blocked');
  assert.notEqual(tasks[0].key, tasks[1].key);
  assert.notEqual(tasks[0].evidence[0].id, tasks[1].evidence[0].id);
  const page = { messages: messages.slice(2), messagePage: { start: 2, end: 4 } };
  assert.equal(taskAnchorAt(page, 3, 'second'), tasks[1].evidence[0].id);
  assert.equal(taskAnchorAt(page, 1, 'first'), null);
  assert.equal(taskAnchorAt({ ...page, messages: messages.slice(3) }, 3, 'second'), null);
});

test('T3: stale references do not reveal replacements, truncated results or a reused call alias', () => {
  const old = msg('old', 'user');
  const replacement = msg('new', 'user');
  const page = { messages: [old], messagePage: { start: 5, end: 6 } };
  assert.ok(taskAnchorAt(page, 5, 'old'));
  assert.equal(taskAnchorAt(page, 5, null), null);
  assert.equal(taskAnchorAt({ ...page, messages: [replacement] }, 5, 'old'), null);
  assert.equal(taskAnchorAt({ ...page, messagePage: { start: 4, end: 5 } }, 5, 'old'), null);
  const { verifiedTaskAnchor } = loaded.exports;
  const before = buildReaderTurns([old]);
  const after = buildReaderTurns([replacement, result('old', false)]);
  const anchor = taskAnchorAt(page, 5, 'old');
  assert.equal(verifiedTaskAnchor(before, before, anchor), anchor);
  assert.equal(verifiedTaskAnchor(before, after, anchor), null);
  assert.equal(verifiedTaskAnchor([], after, 'old'), null);
  assert.equal(verifiedTaskAnchor([], before, 'old'), anchor);
});

test('A6: duplicate invocation IDs, new requests and known polling do not inflate repeated actions', () => {
  assert.equal(signals([call('a'), call('b'), call('b')]).length, 0);
  assert.equal(signals([call('a'), call('b'), msg('other', 'user'), call('c')]).length, 0);
  assert.equal(signals([call('a', 'sleep 1'), call('b', 'sleep 1'), call('c', 'sleep 1')]).length, 0);
  const alerts = signals([call('a'), call('b'), call('c'), call('d')]);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].count, 4);
  assert.doesNotMatch(JSON.stringify(alerts), /npm test/);
});

test('A6: distinguish failed calls by ID, even when results arrive out of order', () => {
  assert.equal(signals([call('a'), call('b'), result('b', true), result('b', true)]).length, 0);
  assert.equal(signals([call('a'), call('b'), result('b', true), result('a', true)])[0].kind, 'failed');
  assert.equal(signals([call('a'), call('b', 'npm run build'), result('a', true), result('b', true)]).length, 0);
});

test('A6: count unique compaction starts independently of completions within the sliding window', () => {
  const event = (id, time, compactionPhase = 'start') => msg(id, 'system', time, { compactionPhase });
  assert.equal(signals([event('a', 0), event('a', 1), event('c', 2, 'complete')]).length, 0);
  assert.equal(signals([event('a', 0), event('b', 300001)]).length, 0);
  const alerts = signals([event('a', 0), event('d', 500, 'complete'), event('b', 300000), event('c', 300001)]);
  assert.match(alerts[0].label, /开始 2 次 · 完成记录 1 条/);
  assert.match(alerts[1].label, /完成记录 0 条/);
});

test('A6: silence requires a live unfinished operation and clears on a result, wait or disconnect', () => {
  const silence = (messages, since = base, now = base + 300000) =>
    silenceSignal(buildReaderTurns(messages).at(-1), since, now);
  assert.equal(silence([call('a')], base, base + 299999), null);
  assert.equal(silence([call('a')]).kind, 'silent');
  assert.equal(silence([call('a')], null), null);
  assert.equal(silence([call('a')], base + 1), null);
  assert.equal(silence([call('a'), result('a', false)]), null);
  assert.equal(silence([{ ...call('a'), toolName: 'AskUserQuestion' }]), null);
});
