const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { emptyStore, loadWorkItemStore, normalizeStore, recordMerge, recordSplit } = require('../lib/work-item-store');

test('Work Item store normalizes missing and malformed state to an empty versioned store', () => {
  assert.deepEqual(normalizeStore(null), emptyStore());
  assert.deepEqual(normalizeStore({ version: 99, operations: [{ operation: 'unknown' }] }), emptyStore());
});

test('Work Item store records confirmed merge and split operations atomically', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-work-item-store-'));
  const filePath = path.join(dir, 'work-items.json');
  try {
    const merged = await recordMerge({
      filePath,
      sourceWorkItemIds: ['work-item-a', 'work-item-b'],
      resultWorkItemId: 'work-item-merged',
      confirmation: 'snapshot-1',
      clock: () => Date.parse('2026-11-19T00:00:00.000Z'),
    });
    assert.equal(merged.operations.length, 1);
    assert.deepEqual(merged.operations[0].source_work_item_ids, ['work-item-a', 'work-item-b']);
    assert.equal(merged.operations[0].result_work_item_id, 'work-item-merged');
    assert.equal(merged.operations[0].confirmation, 'snapshot-1');

    const split = await recordSplit({
      filePath,
      sourceWorkItemId: 'work-item-merged',
      groups: [
        { session_refs: [{ platform: 'codex', session_id: 's1' }] },
        { session_refs: [{ platform: 'claude-code', session_id: 's2' }] },
      ],
      confirmation: 'snapshot-2',
      clock: () => Date.parse('2026-11-19T00:01:00.000Z'),
    });
    assert.equal(split.operations.length, 2);
    assert.equal(split.operations[1].source_work_item_id, 'work-item-merged');
    assert.equal(split.operations[1].groups.length, 2);
    assert.equal((await loadWorkItemStore(filePath)).version, 1);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('Work Item store ignores corrupt JSON without touching source data', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-work-item-store-'));
  const filePath = path.join(dir, 'work-items.json');
  try {
    await fsp.writeFile(filePath, '{invalid');
    assert.deepEqual(await loadWorkItemStore(filePath), emptyStore());
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
