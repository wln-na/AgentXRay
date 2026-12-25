const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { buildSync } = require('../frontend/node_modules/esbuild');
const loaded = new Module(__filename, module);
loaded._compile(
  buildSync({
    entryPoints: ['frontend/src/views/sessions/overviewCounts.ts'],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  }).outputFiles[0].text,
  __filename
);
const { overviewCounts } = loaded.exports;
const stats = { toolCallCount: 2, toolResultCount: 1 };

test('real server zero counters never fall back to stale nonzero summary', () => {
  const result = overviewCounts({ messages: [], stats: { toolCallCount: 0, toolResultCount: 0 } }, stats, {
    toolCallCount: 99,
    toolResultCount: 88,
  });
  assert.equal(result.toolCalls, 0);
  assert.equal(result.toolResults, 0);
});

test('global transcript total remains stable as older records load', () => {
  const page = { total: 100, hasMoreBefore: true };
  const first = overviewCounts({ messages: [{ role: 'reasoning' }], messagePage: page, stats }, stats);
  const next = overviewCounts(
    { messages: [{ role: 'reasoning' }, { role: 'reasoning' }], messagePage: page, stats },
    stats
  );
  assert.equal(first.totalItems, 100);
  assert.equal(next.totalItems, 100);
  assert.equal(first.loadedItems, 1);
  assert.equal(next.loadedItems, 2);
  assert.equal(next.loadedReasoning, 2);
  assert.equal(next.assistantReplies, 0);
  assert.equal(first.globalTools, true);
});

test('assistant records distinguish progress messages from final replies', () => {
  const detail = {
    messages: [
      { role: 'user' },
      { role: 'assistant', phase: 'commentary' },
      { role: 'assistant', phase: 'commentary' },
      { role: 'assistant', phase: 'final_answer' },
      { role: 'user' },
      { role: 'assistant', phase: 'final_answer' },
    ],
  };
  const result = overviewCounts(detail, stats);
  assert.equal(result.assistantReplies, 2);
  assert.equal(result.loadedItems, 6);
});

test('legacy responses distinguish page counts from known global summary', () => {
  const detail = { messages: [], messagePage: { total: 100, hasMoreBefore: true } };
  assert.equal(overviewCounts(detail, stats).globalTools, false);
  const fromSummary = overviewCounts(detail, stats, { toolCallCount: 0, toolResultCount: 0 });
  assert.equal(fromSummary.toolCalls, 0);
  assert.equal(fromSummary.globalTools, true);
});
