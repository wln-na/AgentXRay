const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { normalizeClaudeCodeRecord, parseClaudeCodeSessionFile } = require('../lib/platforms/claude');
const { PLATFORMS } = require('../lib/platforms');
const { parseWatchLines } = require('../lib/watch');
const { schemas } = require('../lib/contracts');

function userRecord(id, content, extra = {}) {
  return {
    type: 'user',
    uuid: id,
    sessionId: 'claude-meta-fixture',
    cwd: '/fixtures/project',
    timestamp: '2026-02-01T10:00:00.000Z',
    message: { role: 'user', content },
    ...extra,
  };
}

test('Claude meta user records retain their content and identity as injected messages', () => {
  for (const content of ['Injected instructions', [{ type: 'text', text: 'Injected instructions' }], undefined]) {
    const record = userRecord('meta', content, { isMeta: true });
    const snapshot = JSON.stringify(record);
    const message = normalizeClaudeCodeRecord(record);
    assert.equal(message.injected, true);
    assert.equal(message.role, 'user');
    assert.equal(message.id, record.uuid);
    assert.equal(message.timestamp, record.timestamp);
    assert.deepEqual(message.content, content === undefined ? [] : [{ type: 'text', text: 'Injected instructions' }]);
    assert.equal(JSON.stringify(record), snapshot);
  }
});

test('Claude injection requires the literal true flag on a user record', () => {
  for (const isMeta of [undefined, false, null, 'true', 1]) {
    const message = normalizeClaudeCodeRecord(userRecord('human', 'Real question', { isMeta }));
    assert.equal(Object.hasOwn(message, 'injected'), false);
    assert.equal(message.role, 'user');
  }
  const assistant = normalizeClaudeCodeRecord({
    type: 'assistant',
    uuid: 'answer',
    isMeta: true,
    message: { role: 'assistant', content: [{ type: 'text', text: 'Answer' }] },
  });
  assert.equal(Object.hasOwn(assistant, 'injected'), false);
  assert.equal(assistant.role, 'assistant');
});

test('Claude meta tool results keep their tool-result role and linkage', () => {
  const message = normalizeClaudeCodeRecord(
    userRecord('result', [{ type: 'tool_result', tool_use_id: 'skill-call', content: 'Skill loaded' }], {
      isMeta: true,
    })
  );
  assert.equal(message.injected, true);
  assert.equal(message.role, 'toolResult');
  assert.equal(message.toolCallId, 'skill-call');
  assert.deepEqual(message.content, [{ type: 'text', text: 'Skill loaded' }]);
});

test('Claude full and live parsing preserve the same meta flags without hiding real users', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-claude-meta-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const records = [
    userRecord('question', 'Real question'),
    userRecord('meta-string', 'Injected instructions', { isMeta: true }),
    userRecord('meta-array', [{ type: 'text', text: 'More injected instructions' }], { isMeta: true }),
    userRecord('follow-up', 'Real follow-up', { isMeta: false }),
  ];
  const lines = records.map((record) => JSON.stringify(record));
  const file = path.join(dir, 'session.jsonl');
  await fsp.writeFile(file, `${lines.join('\n')}\n`);
  const full = await parseClaudeCodeSessionFile(file);
  const live = parseWatchLines(PLATFORMS['claude-code'], lines);
  assert.deepEqual(full.messages, live.messages);
  assert.deepEqual(
    full.messages.filter((message) => message.injected).map((message) => message.id),
    ['meta-string', 'meta-array']
  );
  assert.deepEqual(
    full.messages.map((message) => message.id),
    records.map((record) => record.uuid)
  );
});

test('message contracts accept an optional boolean injection flag and reject other types', () => {
  const message = normalizeClaudeCodeRecord(userRecord('question', 'Real question'));
  assert.doesNotThrow(() => schemas.SessionMessage.parse(message));
  assert.equal(schemas.SessionMessage.parse({ ...message, injected: true }).injected, true);
  assert.equal(schemas.SessionMessage.parse({ ...message, injected: false }).injected, false);
  assert.throws(() => schemas.SessionMessage.parse({ ...message, injected: 'true' }), /injected.*boolean/);
});
