const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSnapshots } = require('../lib/federation/snapshots');

test('snapshot pages retain every hit and stable order across live updates', async () => {
  const snapshots = createSnapshots();
  const items = Array.from({ length: 237 }, (_, id) => ({ id }));
  const load = async () => ({ items: items.slice(), statuses: [], partial: false });
  let page = await snapshots.page({ scope: 'server/platform/q', load, limit: 50 });
  const found = [...page.items];
  items.unshift({ id: 'new' });
  while (page.nextCursor) {
    page = await snapshots.page({ scope: 'server/platform/q', load, cursor: page.nextCursor, limit: 50 });
    found.push(...page.items);
  }
  assert.equal(found.length, 237);
  assert.equal(new Set(found.map((item) => item.id)).size, 237);
  assert.equal(found[0].id, 0);
});
test('snapshot rejects changed scope, expiry, bad limits and excess memory explicitly', async () => {
  let clock = 0;
  const snapshots = createSnapshots({ ttlMs: 10, now: () => clock, maxEntries: 1, maxBytes: 500 });
  const load = async () => ({ items: [1, 2, 3], partial: true, statuses: [{ status: 'error' }] });
  const first = await snapshots.page({ scope: 'a', limit: 1, load });
  assert.equal(first.partial, true);
  await assert.rejects(snapshots.page({ scope: 'b', cursor: first.nextCursor }), { status: 409 });
  clock = 11;
  await assert.rejects(snapshots.page({ scope: 'a', cursor: first.nextCursor }), { status: 409 });
  await assert.rejects(snapshots.page({ scope: 'a', limit: 0, load }), { status: 400 });
  await assert.rejects(snapshots.page({ scope: 'a', load: async () => ({ items: ['x'.repeat(501)] }) }), {
    status: 413,
  });
});
test('source edits invalidate an in-flight snapshot instead of reviving removed data', async () => {
  const snapshots = createSnapshots();
  let finish;
  const pending = snapshots.page({
    scope: 'all',
    load: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  snapshots.clear();
  finish({ items: [1, 2] });
  await assert.rejects(pending, { status: 409 });
});
