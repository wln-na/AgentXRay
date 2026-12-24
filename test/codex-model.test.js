const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SessionDetail, SessionSummary } = require('../lib/contracts/sessions');
const { modelFromCodexRecord, parseCodexSessionFile, parseCodexSessionMetadata } = require('../lib/platforms/codex');

test('Codex model selection accepts strings and structured world-state models without exposing instructions', () => {
  assert.equal(
    modelFromCodexRecord({ type: 'world_state', payload: { state: { model: 'fixture-model' } } }),
    'fixture-model'
  );
  assert.equal(
    modelFromCodexRecord({
      type: 'world_state',
      payload: { state: { model: { model: 'fixture-model', instructions: 'synthetic-instructions-hash' } } },
    }),
    'fixture-model'
  );
  for (const model of [null, {}, { model: {} }, { model: 3 }, ['fixture-model'], 3, '']) {
    assert.equal(modelFromCodexRecord({ type: 'world_state', payload: { state: { model } } }), null);
  }
  assert.equal(
    modelFromCodexRecord({
      type: 'turn_context',
      payload: { model: {}, collaboration_mode: { settings: { model: 'fallback-model' } } },
    }),
    'fallback-model'
  );
});

test('structured model changes produce contract-valid session metadata and assistant messages', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'agentxray-model-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'synthetic-model-session.jsonl');
  const records = [
    { type: 'session_meta', payload: { id: 'synthetic-model-session', timestamp: '2026-12-11T00:00:00Z' } },
    { type: 'turn_context', payload: { model: 'fixture-model' } },
    { type: 'world_state', payload: { state: { model: { model: 'fixture-model', instructions: 'synthetic-hash' } } } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'first answer' }] },
    },
    {
      type: 'world_state',
      payload: { state: { model: { model: 'second-model', instructions: 'another-synthetic-hash' } } },
    },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second answer' }] },
    },
    { type: 'world_state', payload: { state: { model: { instructions: 'unknown-model' } } } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'third answer' }] },
    },
  ];
  await fs.writeFile(file, records.map((record) => JSON.stringify(record)).join('\n'));
  const metadata = await parseCodexSessionMetadata(file, path.basename(file));
  const detail = await parseCodexSessionFile(file, { archivedDir: path.join(directory, 'archive') });
  const count = detail.messages.length;
  assert.doesNotThrow(() => SessionSummary.parse(metadata));
  assert.doesNotThrow(() =>
    SessionDetail.parse({
      ...detail,
      messagePage: {
        total: count,
        limit: 100,
        start: 0,
        end: count,
        loadedCount: count,
        hasMoreBefore: false,
        nextBefore: null,
      },
    })
  );
  assert.deepEqual(metadata.models, ['fixture-model', 'second-model']);
  assert.deepEqual(detail.session.models, metadata.models);
  assert.equal(detail.session.model, 'second-model');
  assert.deepEqual(
    detail.messages.filter((message) => message.role === 'assistant').map((message) => message.model),
    ['fixture-model', 'second-model', 'second-model']
  );
});
