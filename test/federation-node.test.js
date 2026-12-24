const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { startServer } = require('./helpers');
let server;
before(async () => {
  server = await startServer(
    {},
    {
      prepareHome: async (home) => {
        const directory = path.join(home, '.codex/sessions/2026/12/11');
        await fs.mkdir(directory, { recursive: true });
        await Promise.all(
          Array.from({ length: 123 }, (_, index) => {
            const id = `federation-search-${String(index).padStart(3, '0')}`;
            const records = [
              { type: 'session_meta', timestamp: '2026-12-11T00:00:00Z', payload: { id, cwd: '/fixtures/federation' } },
              {
                type: 'response_item',
                timestamp: '2026-12-11T00:01:00Z',
                payload: {
                  type: 'message',
                  role: 'user',
                  content: [{ type: 'input_text', text: `federationneedle ${index}` }],
                },
              },
            ];
            return fs.writeFile(
              path.join(directory, `${id}.jsonl`),
              `${records.map((row) => JSON.stringify(row)).join('\n')}\n`
            );
          })
        );
      },
    }
  );
});
after(async () => server?.stop());
async function get(route) {
  const response = await fetch(`${server.base}/api/federation/${route}`);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}
test('node search scans every matching session and pages beyond one hundred', async () => {
  let page = await get('node/search?platform=codex&q=federationneedle&limit=50');
  const items = [...page.items];
  assert.equal(page.total, 123);
  while (page.nextCursor) {
    page = await get(
      `node/search?platform=codex&q=federationneedle&limit=50&cursor=${encodeURIComponent(page.nextCursor)}`
    );
    items.push(...page.items);
  }
  assert.equal(items.length, 123);
  assert.equal(new Set(items.map((item) => item.sessionId)).size, 123);
  assert.equal(items[0].cwd, '/fixtures/federation');
  assert.ok(items.every((item) => item.matches.every((match) => !Object.hasOwn(match, 'text'))));
  const none = await get('node/search?platform=codex&q=federationneedle&project=/other');
  assert.equal(none.total, 0);
});
test('all-platform listing includes distinct adapters and paged readable details', async () => {
  const page = await get('sessions?source=local&platform=all&limit=200');
  assert.ok(page.items.some((item) => item.platform === 'codex'));
  assert.ok(page.items.some((item) => item.platform === 'claude-code'));
  assert.ok(page.items.every((item) => item.sourceId === 'local'));
  const detail = await get('session?source=local&platform=codex&sessionId=federation-search-000&limit=1');
  assert.equal(detail.messages.length, 1);
  assert.equal(detail.messagePage.total, 1);
});
test('node watch sends changes and reconnect detail recovers the complete history', async () => {
  const target = 'platform=codex&sessionId=federation-search-000';
  const controller = new AbortController();
  const response = await fetch(`${server.base}/api/federation/node/watch?${target}`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const reader = response.body.getReader();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const first = await reader.read();
    assert.match(Buffer.from(first.value).toString(), /event: connected/);
    const record = {
      type: 'response_item',
      timestamp: '2026-12-11T00:02:00Z',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'live-federation-message' }],
      },
    };
    const file = path.join(server.home, '.codex/sessions/2026/12/11/federation-search-000.jsonl');
    await fs.appendFile(file, `${JSON.stringify(record)}\n`);
    let output = '';
    while (!output.includes('live-federation-message')) {
      const next = await reader.read();
      assert.equal(next.done, false);
      output += Buffer.from(next.value).toString();
    }
    assert.match(output, /event: newMessages/);
    controller.abort();
    await fs.appendFile(file, `${JSON.stringify({ ...record, timestamp: '2026-12-11T00:03:00Z' })}\n`);
    const detail = await get(`node/session?${target}`);
    assert.equal(detail.messages.length, 3);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
});
test('node protocol rejects path traversal, unknown platform and write operations', async () => {
  for (const query of [
    'platform=__proto__&sessionId=x',
    'platform=codex&sessionId=../x',
    'platform=codex&sessionId=x&limit=no',
  ]) {
    assert.equal((await fetch(`${server.base}/api/federation/node/session?${query}`)).status, 400);
  }
  assert.equal((await fetch(`${server.base}/api/federation/node/session`, { method: 'POST' })).status, 404);
  assert.equal(
    (await fetch(`${server.base}/api/federation/sources`, { headers: { Origin: 'https://example.com' } })).status,
    403
  );
});
