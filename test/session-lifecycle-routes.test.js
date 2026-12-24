const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const Database = require('better-sqlite3');
const { WorkItemEventBus } = require('../lib/work-item-event-bus');

test('session lifecycle routes invalidate only after a successful transition', async (t) => {
  const fixtureHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-route-'));
  const lifecycleFile = path.join(fixtureHome, 'session-lifecycle.json');
  const sessionId = '01900000-0000-7000-8000-000000000009';
  const sessionDir = path.join(fixtureHome, '.codex', 'sessions', '2026', '01', '13');
  await fsp.mkdir(sessionDir, { recursive: true });
  const fileName = `rollout-2026-01-13T08-00-00-${sessionId}.jsonl`;
  const activeFile = path.join(sessionDir, fileName);
  const archivedFile = path.join(fixtureHome, '.codex', 'archived_sessions', fileName);
  await fsp.writeFile(
    activeFile,
    `${JSON.stringify({
      timestamp: '2026-01-13T08:00:00.000Z',
      type: 'session_meta',
      payload: { id: sessionId, timestamp: '2026-01-13T08:00:00.000Z', cwd: '/fixtures/project' },
    })}\n`
  );
  const staleDb = new Database(path.join(fixtureHome, '.codex', 'state_1.sqlite'));
  staleDb.exec('create table threads (id text primary key, archived integer, archived_at integer, rollout_path text)');
  staleDb
    .prepare('insert into threads (id, archived, archived_at, rollout_path) values (?, ?, ?, ?)')
    .run('different-session', 0, null, activeFile);
  staleDb.close();
  const currentDb = new Database(path.join(fixtureHome, '.codex', 'state_2.sqlite'));
  currentDb.exec(
    'create table threads (id text primary key, archived integer, archived_at integer, rollout_path text)'
  );
  currentDb
    .prepare('insert into threads (id, archived, archived_at, rollout_path) values (?, ?, ?, ?)')
    .run(sessionId, 0, null, activeFile);
  currentDb.close();
  process.env.HOME = fixtureHome;
  process.env.CODEX_DIR = path.join(fixtureHome, '.codex', 'sessions');
  delete process.env.CODEX_STATE_DB;
  process.env.AGENTXRAY_SESSION_LIFECYCLE_FILE = lifecycleFile;
  const mountSessionRoutes = require('../lib/routes/sessions');

  const app = express();
  app.use(express.json());
  const eventBus = new WorkItemEventBus();
  const events = [];
  eventBus.subscribe(({ type, action }) => events.push([type, action]));
  mountSessionRoutes(app, { eventBus });
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.code }));
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fsp.rm(fixtureHome, { recursive: true, force: true });
  });
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const target = `${base}/api/codex/sessions/${sessionId}`;
  const request = (url, init = {}) => fetch(url, { headers: { 'content-type': 'application/json' }, ...init });

  const crossOrigin = await request(`${target}/archive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://example.test' },
    body: '{}',
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await crossOrigin.json()).code, 'origin_mismatch');

  const wrongContentType = await request(`${target}/archive`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{}',
  });
  assert.equal(wrongContentType.status, 415);
  assert.equal((await wrongContentType.json()).code, 'json_required');

  const remoteApp = express();
  remoteApp.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { configurable: true, value: '10.0.0.8' });
    next();
  });
  remoteApp.use(express.json());
  mountSessionRoutes(remoteApp, { eventBus });
  const remoteServer = remoteApp.listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve) => remoteServer.close(resolve));
  });
  await new Promise((resolve) => remoteServer.once('listening', resolve));
  const remoteTarget = `http://127.0.0.1:${remoteServer.address().port}/api/codex/sessions/${sessionId}`;
  const nonLocal = await fetch(`${remoteTarget}/archive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(nonLocal.status, 403);
  assert.equal((await nonLocal.json()).code, 'local_only');
  assert.equal(
    await fsp.access(activeFile).then(
      () => true,
      () => false
    ),
    true
  );
  assert.equal(
    await fsp.access(lifecycleFile).then(
      () => true,
      () => false
    ),
    false
  );

  const archived = await request(`${target}/archive`, { method: 'POST', body: '{}' });
  assert.equal(archived.status, 200);
  assert.equal((await archived.json()).session.lifecycle, 'archived');
  assert.deepEqual(events, [['work_items_changed', 'archive']]);

  const active = await request(`${target}/restore`, { method: 'POST', body: '{}' });
  assert.equal(active.status, 200);
  assert.equal((await active.json()).session.lifecycle, 'active');
  assert.deepEqual(events, [
    ['work_items_changed', 'archive'],
    ['work_items_changed', 'restore'],
  ]);

  // A stale legacy temp directory must not block the unique atomic write path.
  await fsp.mkdir(`${lifecycleFile}.tmp`);
  const rolledBack = await request(`${target}/archive`, { method: 'POST', body: '{}' });
  assert.equal(rolledBack.status, 200);
  assert.equal((await rolledBack.json()).session.lifecycle, 'archived');
  await assert.rejects(fsp.access(activeFile), { code: 'ENOENT' });
  await fsp.access(archivedFile);
  assert.equal(events.length, 3);
  await fsp.rmdir(`${lifecycleFile}.tmp`);

  const deleted = await request(target, { method: 'DELETE', body: '{}' });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).session.lifecycle, 'deleted');

  const restored = await request(`${target}/restore`, { method: 'POST', body: '{}' });
  assert.equal(restored.status, 409);
  assert.equal((await restored.json()).code, 'session_deleted');
  assert.equal((await fsp.readFile(lifecycleFile, 'utf8')).includes(sessionId), true);
  assert.deepEqual(events, [
    ['work_items_changed', 'archive'],
    ['work_items_changed', 'restore'],
    ['work_items_changed', 'archive'],
    ['work_items_changed', 'delete'],
  ]);
  const updatedDb = new Database(path.join(fixtureHome, '.codex', 'state_2.sqlite'), { readonly: true });
  const updated = updatedDb.prepare('select archived from threads where id = ?').get(sessionId);
  updatedDb.close();
  const untouchedDb = new Database(path.join(fixtureHome, '.codex', 'state_1.sqlite'), { readonly: true });
  const untouched = untouchedDb.prepare('select archived from threads where id = ?').get('different-session');
  untouchedDb.close();
  assert.equal(updated.archived, 1);
  assert.equal(untouched.archived, 0);
});
