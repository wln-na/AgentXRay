const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { createSseParser } = require('../desktop/lib/sse');
const { createWorkItemBubbles } = require('../desktop/lib/work-item-bubbles');
const { createWorkItemNotificationClient } = require('../desktop/lib/work-item-notification-client');
const { startServer, getJson, sendJson } = require('./helpers');

const SESSION_IDS = ['01900000-0000-7000-8000-000000000021', '01900000-0000-7000-8000-000000000022'];

async function seedSessions(home) {
  const dir = path.join(home, '.codex', 'sessions', '2026', '01', '13');
  await fsp.mkdir(dir, { recursive: true });
  await Promise.all(
    SESSION_IDS.map((sessionId, index) => {
      const hour = `0${8 + index}`;
      const timestamp = `2026-01-13T${hour}:00:00.000Z`;
      const rows = [
        {
          timestamp,
          type: 'session_meta',
          payload: { id: sessionId, timestamp, cwd: `/fixtures/work-item-consistency-${index}` },
        },
        {
          timestamp: `2026-01-13T${hour}:00:01.000Z`,
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `处理事项 ${index}` }] },
        },
      ];
      return fsp.writeFile(
        path.join(dir, `rollout-2026-01-13T${hour}-00-00-${sessionId}.jsonl`),
        `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`
      );
    })
  );
}

async function* readEvents(body) {
  const parser = createSseParser();
  const decoder = new TextDecoder();
  for await (const chunk of body) {
    for (const frame of parser.feed(decoder.decode(chunk, { stream: true }))) {
      if (frame.event !== '__ping__') yield [frame.event, JSON.parse(frame.data)];
    }
  }
}

test('pet snapshots follow default Work Items and Attention through mutations on the shared SSE bus', async (t) => {
  const server = await startServer({ AXR_TURN_WATCH: '0', CODEX_STATE_DB: '' }, { prepareHome: seedSessions });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await server.stop();
  });

  const stream = await fetch(`${server.base}/api/work-items/events`, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
  });
  assert.equal(stream.status, 200);
  const events = readEvents(stream.body);
  assert.equal((await events.next()).value?.[0], 'connected');

  const { hostname: host, port } = new URL(server.base);
  const client = createWorkItemNotificationClient({ host, port: Number(port) });
  let lastChange;
  const bubbles = createWorkItemBubbles({
    loadItems: client.listBubbleItems,
    onChange: (state) => {
      lastChange = state;
    },
  });
  t.after(() => bubbles.stop());

  const ids = (items) => items.map((item) => item.work_item_id);
  async function assertParity(action) {
    if (action) {
      const { value } = await events.next();
      assert.equal(value?.[0], 'work-item-event');
      assert.equal(value[1].type, 'work_items_changed');
      assert.equal(value[1].action, action);
    }
    const previous = bubbles.snapshot();
    await bubbles.refresh();
    const snapshot = bubbles.snapshot();
    const [workItems, attention] = await Promise.all([
      getJson(server.base, '/api/work-items'),
      getJson(server.base, '/api/attention'),
    ]);
    assert.deepEqual(ids(snapshot.items), ids(workItems.items));
    assert.deepEqual(ids(snapshot.items), ids(attention.items));
    const expectedCards = workItems.items.map(({ work_item_id, title, platform, kind, priority, reason }) => ({
      work_item_id,
      title,
      platform,
      kind,
      priority,
      reason,
    }));
    assert.deepEqual(snapshot.items, expectedCards);
    if (JSON.stringify(previous.items) !== JSON.stringify(snapshot.items)) {
      assert.equal(snapshot.revision, previous.revision + 1);
    }
    assert.equal(lastChange, snapshot);
    return workItems;
  }

  const initial = await assertParity();
  const initialFixtureItems = initial.items.filter((item) =>
    item.session_refs.some((ref) => SESSION_IDS.includes(ref.session_id))
  );
  assert.deepEqual(
    initialFixtureItems.map((item) => item.session_refs[0].session_id),
    [...SESSION_IDS].reverse()
  );
  const originalIds = ids(initialFixtureItems);
  const sessionUrl = `/api/codex/sessions/${SESSION_IDS[0]}`;
  const targetId = originalIds[1];

  await sendJson(server.base, 'POST', `${sessionUrl}/archive`, {});
  const archived = await assertParity('archive');
  assert.ok(!ids(archived.items).includes(targetId));
  assert.ok(ids(archived.items).includes(originalIds[0]));

  await sendJson(server.base, 'POST', `${sessionUrl}/restore`, {});
  const restored = await assertParity('restore');
  assert.deepEqual(ids(restored.items), ids(initial.items));

  await sendJson(server.base, 'POST', `/api/work-items/${targetId}/merge`, {
    source_work_item_ids: originalIds,
    confirmation: restored.snapshot_version,
  });
  const merged = await assertParity('merge');
  const combined = merged.items.find((item) => originalIds.every((id) => item.source_work_item_ids?.includes(id)));
  assert.ok(combined);
  assert.ok(originalIds.every((id) => !ids(merged.items).includes(id)));

  await sendJson(server.base, 'POST', `${sessionUrl}/archive`, {});
  const partiallyArchived = await assertParity('archive');
  const mixed = partiallyArchived.items.find((item) => item.work_item_id === combined.work_item_id);
  assert.equal(mixed?.lifecycle, 'active');
  assert.deepEqual(mixed.session_refs.map((ref) => ref.lifecycle).sort(), ['active', 'archived']);

  await sendJson(server.base, 'POST', `${sessionUrl}/restore`, {});
  const restoredMerge = await assertParity('restore');
  assert.deepEqual(ids(restoredMerge.items), ids(merged.items));
  await sendJson(server.base, 'POST', `/api/work-items/${combined.work_item_id}/split`, {
    confirmation: restoredMerge.snapshot_version,
    groups: combined.session_refs.map(({ platform, session_id }) => ({ session_refs: [{ platform, session_id }] })),
  });
  const split = await assertParity('split');
  assert.ok(originalIds.every((id) => ids(split.items).includes(id)));
  assert.ok(!ids(split.items).includes(combined.work_item_id));

  await sendJson(server.base, 'DELETE', sessionUrl, {});
  const deleted = await assertParity('delete');
  assert.ok(!ids(deleted.items).includes(targetId));
  assert.ok(ids(deleted.items).includes(originalIds[0]));
});
