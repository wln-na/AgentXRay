const assert = require('node:assert/strict');
const test = require('node:test');

const { startServer } = require('./helpers');

test('SPA fallback rate limit rejects requests above the per-minute budget', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());

  for (let index = 0; index < 120; index += 1) {
    const response = await fetch(`${srv.base}/rate-limit-${index}`);
    assert.notEqual(response.status, 429);
  }

  const blocked = await fetch(`${srv.base}/rate-limit-final`);
  assert.equal(blocked.status, 429);
  assert.equal(await blocked.text(), 'Too many requests');
  assert.ok(blocked.headers.get('ratelimit-policy'));
});

test('backup and library routes enforce separate budgets before doing filesystem work', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());

  async function request(path, method = 'GET') {
    const response = await fetch(srv.base + path, { method });
    await response.arrayBuffer();
    return response;
  }

  async function expectBlocked(path, method) {
    const response = await request(path, method);
    assert.equal(response.status, 429, path);
    assert.ok(Number(response.headers.get('retry-after')) > 0);
    assert.match(response.headers.get('content-type'), /application\/json/);
  }

  for (let i = 0; i < 120; i++) {
    assert.equal((await request('/api/library')).status, 200);
  }
  await expectBlocked('/api/library/usage');
  await expectBlocked('/api/library');

  // Invalid writes exercise the limiter without creating files or downloading patterns.
  for (let i = 0; i < 60; i++) {
    assert.equal((await request('/api/library', 'POST')).status, 400);
  }
  await expectBlocked('/api/library/test', 'PUT');
  await expectBlocked('/api/library/test', 'DELETE');
  for (let i = 0; i < 6; i++) {
    assert.equal((await request('/api/library/import-fabric', 'POST')).status, 400);
  }
  await expectBlocked('/api/library/import-fabric', 'POST');

  for (let i = 0; i < 120; i++) {
    assert.equal((await request('/api/backup/status')).status, 200);
  }
  await expectBlocked('/api/backup/status');
  for (let i = 0; i < 6; i++) {
    assert.equal((await request('/api/backup', 'POST')).status, 200);
  }
  await expectBlocked('/api/backup', 'POST');
  assert.equal((await request('/health')).status, 200);
});
