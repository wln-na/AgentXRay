const test = require('node:test');
const assert = require('node:assert/strict');
const { createWorkItemBubbles } = require('../desktop/lib/work-item-bubbles');

const item = (id, overrides = {}) => ({
  work_item_id: id,
  title: id,
  platform: 'codex',
  kind: 'unfinished_task',
  priority: 'medium',
  reason: '未完成测试',
  ...overrides,
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

test('bubble snapshot preserves endpoint membership and order without applying pet time/state rules', async () => {
  const source = [item('low', { priority: 'low', lifecycle: 'active', last_activity: '2025-01-01' }), item('high')];
  const changes = [];
  const client = createWorkItemBubbles({
    loadItems: async () => ({ items: source }),
    onChange: (s) => changes.push(s),
  });
  await client.refresh();
  assert.deepEqual(
    client.snapshot().items.map((i) => i.work_item_id),
    ['low', 'high']
  );
  assert.deepEqual(Object.keys(client.snapshot().items[0]), [
    'work_item_id',
    'title',
    'platform',
    'kind',
    'priority',
    'reason',
  ]);
  assert.equal(source[0].last_activity, '2025-01-01');
  await client.refresh();
  assert.equal(changes.length, 1, 'unchanged ordered display content does not republish');
});

test('display revisions detect order/text changes with identical server snapshot_version', async () => {
  let items = [item('a'), item('b')];
  const client = createWorkItemBubbles({ loadItems: async () => ({ items, snapshot_version: 'same' }) });
  await client.refresh();
  items = [items[1], items[0]];
  await client.refresh();
  assert.equal(client.snapshot().revision, 2);
  items[0] = { ...items[0], title: '新标题', priority: 'critical', reason: '新原因' };
  await client.refresh();
  assert.equal(client.snapshot().revision, 3);
  assert.equal(client.snapshot().items[0].title, '新标题');
});

test('invalid and failed refreshes retain the last snapshot, authoritative empty clears', async () => {
  let result = { items: [item('a')] };
  const errors = [];
  const client = createWorkItemBubbles({
    loadItems: async () => {
      if (result instanceof Error) throw result;
      return result;
    },
    onError: (e) => errors.push(e),
  });
  await client.refresh();
  for (const bad of [
    { error: 'offline' },
    { ok: false, items: [] },
    { items: [{}] },
    { items: [item('a', { title: {} })] },
    new Error('offline'),
  ]) {
    result = bad;
    await client.refresh();
    assert.equal(client.snapshot().items[0].work_item_id, 'a');
  }
  assert.equal(errors.length, 5);
  result = { items: [] };
  await client.refresh();
  assert.deepEqual(client.snapshot(), { revision: 2, items: [] });
});

test('invalidations during a fetch coalesce and discard the old response before publishing', async () => {
  const pending = [];
  const changes = [];
  const client = createWorkItemBubbles({
    loadItems: () => new Promise((resolve) => pending.push(resolve)),
    onChange: (s) => changes.push(s),
  });
  const first = client.refresh();
  await flush();
  const second = client.refresh();
  client.refresh();
  assert.equal(pending.length, 1);
  pending.shift()({ items: [item('archived-before-fetch-completed')] });
  await flush();
  assert.equal(changes.length, 0);
  assert.equal(pending.length, 1, 'one trailing fetch handles all pending invalidations');
  pending.shift()({ items: [item('current')] });
  await Promise.all([first, second]);
  assert.deepEqual(
    changes.map((s) => s.items[0].work_item_id),
    ['current']
  );
});

test('stop prevents late network responses from publishing or retrying', async () => {
  let resolve;
  const changes = [];
  const client = createWorkItemBubbles({
    loadItems: () =>
      new Promise((r) => {
        resolve = r;
      }),
    onChange: (s) => changes.push(s),
  });
  const pending = client.refresh();
  await flush();
  client.refresh();
  client.stop();
  resolve({ items: [item('late')] });
  await pending;
  await client.refresh();
  assert.equal(changes.length, 0);
});
