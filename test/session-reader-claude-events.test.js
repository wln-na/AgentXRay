const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseClaudeCodeSessionFile, extractClaudeCodeUserPromptText } = require('../lib/platforms/claude');
const { buildExecutionUnits } = require('../lib/session-tasks');

test('parallel Claude results keep independent call IDs, errors and real user text', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-results-'));
  const file = path.join(dir, 'demo.jsonl');
  const results = [
    { type: 'tool_result', tool_use_id: 'b', content: 'failure', is_error: true },
    { type: 'tool_result', tool_use_id: 'a', content: 'success' },
  ];
  const records = [
    { type: 'user', uuid: 'parallel', message: { content: results } },
    { type: 'user', uuid: 'mixed', message: { content: [results[1], { type: 'text', text: '继续' }] } },
    { type: 'progress', uuid: 'p', data: { type: 'hook_progress', hookEvent: 'PreCompact' } },
    { type: 'system', uuid: 'c', subtype: 'compact_boundary' },
    { type: 'user', uuid: 's', isCompactSummary: true, message: { content: '自动生成的摘要' } },
  ];
  await fs.writeFile(file, records.map((record) => JSON.stringify({ sessionId: 'demo', ...record })).join('\n'));
  const { messages } = await parseClaudeCodeSessionFile(file);
  assert.deepEqual(
    messages.filter((m) => m.role === 'toolResult').map((m) => [m.toolCallId, m.content[0].text, m.isError]),
    [
      ['b', 'failure', true],
      ['a', 'success', false],
      ['a', 'success', false],
    ]
  );
  assert.equal(new Set(messages.map((m) => m.id)).size, messages.length);
  assert.deepEqual(messages.map((m) => m.compactionPhase).filter(Boolean), ['start', 'complete']);
  assert.equal(messages.at(-1).injected, true);
  assert.equal(extractClaudeCodeUserPromptText(records.at(-1)), null);
  assert.deepEqual(
    buildExecutionUnits(messages).map((u) => u.intent),
    ['继续']
  );
});
