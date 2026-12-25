const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildSync } = require('../frontend/node_modules/esbuild');
const { SessionMessage } = require('../lib/contracts/sessions');
const { normalizeCodexRecord, parseCodexSessionFile } = require('../lib/platforms/codex');

const root = path.join(__dirname, '..', 'frontend');
const compiled = buildSync({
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
loaded._compile(compiled, __filename);
const { buildReaderTurns } = loaded.exports;

function record(role, text, metadata = {}) {
  return {
    type: 'response_item',
    timestamp: '2026-11-25T00:00:00Z',
    payload: {
      type: 'message',
      role,
      id: `${role}-${text}`,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
      ...metadata,
    },
  };
}

test('Codex normalization preserves independent phase and channel without changing source records', () => {
  const source = record('assistant', 'done', { phase: 'final', channel: 'final', turn_id: 'turn-1' });
  const snapshot = JSON.stringify(source);
  const message = normalizeCodexRecord(source, { model: 'fixture-model', provider: 'fixture-provider' });
  assert.equal(message.phase, 'final');
  assert.equal(message.channel, 'final');
  assert.equal(message.turnId, 'turn-1');
  assert.equal(message.model, 'fixture-model');
  assert.equal(message.provider, 'fixture-provider');
  assert.deepEqual(message.content, [{ type: 'text', text: 'done' }]);
  assert.equal(JSON.stringify(source), snapshot);
  assert.deepEqual(SessionMessage.parse(message), message);
});

test('Codex normalization leaves absent or malformed phase/channel unset and retains future string values', () => {
  for (const metadata of [{}, { phase: null, channel: null }, { phase: 1, channel: {} }]) {
    const message = normalizeCodexRecord(record('assistant', 'legacy', metadata));
    assert.equal(Object.hasOwn(message, 'phase'), false);
    assert.equal(Object.hasOwn(message, 'channel'), false);
  }
  const message = normalizeCodexRecord(record('assistant', 'future', { phase: 'future-phase', channel: 'other' }));
  assert.equal(message.phase, 'future-phase');
  assert.equal(message.channel, 'other');
  assert.throws(() => SessionMessage.parse({ ...message, phase: 42 }), /phase/);
  assert.throws(() => SessionMessage.parse({ ...message, channel: {} }), /channel/);
});

for (const metadata of [
  { phase: 'commentary' },
  { phase: 'analysis' },
  { channel: 'commentary' },
  { channel: 'analysis' },
]) {
  test(`real Codex normalizer keeps ${JSON.stringify(metadata)} after tools out of the final reply`, () => {
    const messages = [
      record('user', 'inspect'),
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'ok' } },
      record('assistant', 'still working', metadata),
    ].map((source) => normalizeCodexRecord(source));
    const [pending] = buildReaderTurns(messages);
    assert.equal(pending.reply, undefined);
    assert.ok(pending.steps.some((message) => message.content?.[0]?.text === 'still working'));
    messages.push(normalizeCodexRecord(record('assistant', 'finished', { phase: 'final', channel: 'final' })));
    const [complete] = buildReaderTurns(messages);
    assert.equal(complete.reply.id, 'assistant-finished');
    assert.deepEqual(complete.reply.content, [{ type: 'text', text: 'finished' }]);
  });
}

test('explicit final answer stays visible after later goal/queue tool work', () => {
  const messages = [
    record('user', 'finish the task'),
    record('assistant', 'working', { phase: 'commentary', channel: 'commentary' }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'ok' } },
    record('assistant', 'FINAL_ANSWER', { phase: 'final_answer', channel: 'final' }),
    record('assistant', 'goal continued later', { phase: 'commentary', channel: 'commentary' }),
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-2', output: 'ok' } },
  ].map((source) => normalizeCodexRecord(source));
  const [turn] = buildReaderTurns(messages);
  assert.equal(turn.reply.id, 'assistant-FINAL_ANSWER');
  assert.equal(turn.reply.content[0].text, 'FINAL_ANSWER');
  assert.ok(turn.steps.some((message) => message.content?.[0]?.text === 'goal continued later'));
});

test('Codex task errors are visible as failed-turn records', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentxray-codex-error-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  const records = [
    record('user', 'continue'),
    {
      type: 'event_msg',
      timestamp: '2026-11-30T00:00:01Z',
      payload: {
        type: 'task_complete',
        turn_id: 'turn-429',
        last_agent_message: null,
        error: {
          message: 'exceeded retry limit, last status: 429 Too Many Requests',
          codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } },
        },
      },
    },
  ];
  await fs.writeFile(file, records.map((item) => JSON.stringify(item)).join('\n'));
  const payload = await parseCodexSessionFile(file, { archivedDir: path.join(dir, 'archive') });
  const error = payload.messages.find((message) => message.role === 'error');
  assert.equal(error.id, 'turn-429:task-complete-error');
  assert.equal(error.content[0].text, 'exceeded retry limit, last status: 429 Too Many Requests');
  assert.equal(error.isError, true);
  const [turn] = buildReaderTurns(payload.messages);
  assert.equal(turn.reply, undefined);
  assert.equal(turn.errorCount, 1);
});

test('Codex JSONL parser retains phase/channel through the session payload', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentxray-codex-phase-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'rollout.jsonl');
  const records = [
    record('user', 'inspect'),
    record('assistant', 'working', { phase: 'commentary', channel: 'commentary' }),
    record('assistant', 'finished', { phase: 'final', channel: 'final' }),
  ];
  await fs.writeFile(file, records.map((item) => JSON.stringify(item)).join('\n'));
  const payload = await parseCodexSessionFile(file, { archivedDir: path.join(dir, 'archive') });
  assert.deepEqual(
    payload.messages.map((message) => [message.phase, message.channel]),
    [
      [undefined, undefined],
      ['commentary', 'commentary'],
      ['final', 'final'],
    ]
  );
  assert.equal(buildReaderTurns(payload.messages)[0].reply.id, 'assistant-finished');
});
