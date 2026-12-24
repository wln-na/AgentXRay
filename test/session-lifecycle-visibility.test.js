const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, sendJson } = require('./helpers');

const SESSION_ID = '01900000-0000-7000-8000-000000000001';

test('deleted sessions are hidden from search and all export formats', async (t) => {
  const server = await startServer({ CODEX_STATE_DB: '' });
  t.after(() => server.stop());

  await sendJson(server.base, 'DELETE', `/api/codex/sessions/${SESSION_ID}`, {});

  const search = await fetch(`${server.base}/api/search?platform=codex&q=search-needle-alpha`);
  assert.equal(search.status, 200);
  assert.deepEqual(await search.json(), []);

  for (const pathname of [
    `/api/codex/sessions/${SESSION_ID}/export?format=md`,
    `/api/codex/sessions/${SESSION_ID}/export?format=html`,
    `/api/otlp/codex/${SESSION_ID}`,
  ]) {
    const response = await fetch(server.base + pathname);
    assert.equal(response.status, 410, pathname);
    assert.equal((await response.json()).code, 'session_deleted');
  }
});
