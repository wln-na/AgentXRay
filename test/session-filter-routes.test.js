const assert = require('node:assert/strict');
const express = require('express');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it, mock } = require('node:test');

const platformId = 'session-filter-test-platform';
const platformSessions = [
  {
    id: 's-1',
    title: 'Alpha migration',
    firstUserMessage: 'repair timeout',
    cwd: '/work/a/app',
    projectName: 'app',
    projectPath: '/work/a/app',
    slug: 'alpha',
    file: 's-1.jsonl',
    timestamp: '2026-11-19T11:00:00Z',
    lastActivity: '2026-11-19T11:59:00Z',
    userCount: 1,
    assistantCount: 1,
    lastRole: 'assistant',
    lastTurnOutcome: 'delivered',
  },
  {
    id: 's-2',
    title: 'Alpha docs',
    firstUserMessage: 'repair docs',
    cwd: '/work/b/app',
    projectName: 'app',
    projectPath: '/work/b/app',
    slug: 'docs',
    file: 's-2.jsonl',
    timestamp: '2026-11-18T11:00:00Z',
    lastActivity: '2026-11-18T11:00:00Z',
    userCount: 1,
    assistantCount: 0,
    lastRole: 'user',
    lastTurnOutcome: null,
  },
  {
    id: 's-3',
    title: 'Beta cleanup',
    firstUserMessage: 'remove old files',
    cwd: '/work/a/app',
    projectName: 'app',
    projectPath: '/work/a/app',
    slug: 'beta',
    file: 's-3.jsonl',
    timestamp: '2026-10-19T11:00:00Z',
    lastActivity: '2026-10-19T11:00:00Z',
    userCount: 1,
    assistantCount: 1,
    lastRole: 'assistant',
    lastTurnOutcome: 'delivered',
  },
  {
    id: 's-4',
    title: 'Gamma old',
    firstUserMessage: 'archive',
    cwd: null,
    projectName: null,
    projectPath: null,
    slug: 'gamma',
    file: 's-4.jsonl',
    timestamp: null,
    lastActivity: null,
    userCount: 0,
    assistantCount: 0,
    lastRole: null,
    lastTurnOutcome: null,
  },
];

let base;
let server;
let home;
let PLATFORMS;

function query(pathname, expectedStatus = 200) {
  return fetch(`${base}${pathname}`).then(async (response) => {
    const body = await response.json();
    assert.equal(response.status, expectedStatus, JSON.stringify(body));
    return body;
  });
}

before(async () => {
  // Status assertions use a fixed fixture clock, independent of the run date.
  mock.method(Date, 'now', () => Date.parse('2026-11-19T12:00:00Z'));
  home = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-session-filter-route-'));
  process.env.HOME = home;
  process.env.AGENTXRAY_SESSION_LIFECYCLE_FILE = path.join(home, 'lifecycle.json');
  process.env.CODEX_DIR = path.join(home, 'codex');
  ({ PLATFORMS } = require('../lib/platforms'));
  PLATFORMS[platformId] = {
    id: platformId,
    label: 'Test Platform',
    defaultDir: () => home,
    list: async () => platformSessions.map((session) => ({ ...session })),
  };
  const app = express();
  require('../lib/routes/sessions')(app);
  app.use((error, _req, res, _next) => res.status(500).json({ error: error.message }));
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  mock.restoreAll();
  delete PLATFORMS[platformId];
  await new Promise((resolve) => server.close(resolve));
  await fsp.rm(home, { recursive: true, force: true });
});

describe('GET /api/:platform/sessions filtering and pagination', () => {
  it('keeps legacy calls working and appends filters while preserving before pagination', async () => {
    const body = await query(`/api/${platformId}/sessions?limit=2`);
    assert.deepEqual(
      body.sessions.map((session) => session.id),
      ['s-3', 's-4']
    );
    assert.deepEqual(body.page, { total: 4, limit: 2, start: 2, end: 4, hasMoreBefore: true, nextBefore: '2' });
    assert.equal(body.filters.total, 4);
    assert.equal(body.filters.projectTotal, 4);
    assert.deepEqual(Object.keys(body).sort(), ['filters', 'page', 'sessions']);
    const next = await query(`/api/${platformId}/sessions?limit=2&before=2`);
    assert.deepEqual(
      next.sessions.map((session) => session.id),
      ['s-1', 's-2']
    );
    assert.deepEqual(next.page, { total: 4, limit: 2, start: 0, end: 2, hasMoreBefore: false, nextBefore: null });
  });

  it('filters before pagination and facets cover the correct project/period scope', async () => {
    const body = await query(
      `/api/${platformId}/sessions?project=cwd%3A%2Fwork%2Fa%2Fapp&year=2026&month=11&q=alpha&limit=1`
    );
    assert.deepEqual(
      body.sessions.map((session) => session.id),
      ['s-1']
    );
    assert.deepEqual(body.page, { total: 1, limit: 1, start: 0, end: 1, hasMoreBefore: false, nextBefore: null });
    assert.equal(body.filters.total, 4);
    assert.equal(body.filters.projectTotal, 2);
    assert.deepEqual(body.filters.years, ['2026']);
    assert.deepEqual(body.filters.months, ['11', '10']);
    assert.deepEqual(body.filters.statuses, { working: 1, needs_follow_up: 0, done: 0, idle: 0, total: 1 });
    assert.equal(body.filters.projects.length, 3);
  });

  it('combines ids, project, period and status with route clock and keeps full-text order', async () => {
    const body = await query(
      `/api/${platformId}/sessions?ids=${encodeURIComponent('["s-3","s-1","s-2"]')}` +
        '&project=cwd%3A%2Fwork%2Fa%2Fapp&year=2026&month=11&status=working'
    );
    assert.deepEqual(
      body.sessions.map((session) => session.id),
      ['s-1']
    );
    assert.deepEqual(body.filters.statuses, { working: 1, needs_follow_up: 0, done: 0, idle: 0, total: 1 });
  });

  it('supports timezone selection through the route', async () => {
    const body = await query(`/api/${platformId}/sessions?year=2026&month=11&time_zone=America%2FLos_Angeles`);
    assert.deepEqual(
      body.sessions.map((session) => session.id),
      ['s-1', 's-2']
    );
    assert.deepEqual(body.filters.years, ['2026', 'unknown-year']);
    assert.deepEqual(body.filters.months, ['11', '10']);
  });
});

describe('GET /api/:platform/sessions query validation', () => {
  it('returns 400 for invalid status, month, repeated limit, malformed ids and invalid timezone', async () => {
    for (const pathname of [
      `/api/${platformId}/sessions?status=unknown`,
      `/api/${platformId}/sessions?month=13`,
      `/api/${platformId}/sessions?limit=1&limit=2`,
      `/api/${platformId}/sessions?ids=${encodeURIComponent('not-json')}`,
      `/api/${platformId}/sessions?ids=${encodeURIComponent(JSON.stringify(Array(101).fill('id')))}`,
      `/api/${platformId}/sessions?time_zone=Invalid%2FZone`,
    ]) {
      const body = await query(pathname, 400);
      assert.match(body.error, /status|month|limit|ids|time_zone/);
    }
  });

  it('returns an empty page and zero scoped counts for a valid query with no matches', async () => {
    const body = await query(`/api/${platformId}/sessions?project=cwd%3A%2Fmissing&q=never`);
    assert.deepEqual(body.sessions, []);
    assert.deepEqual(body.page, { total: 0, limit: 100, start: 0, end: 0, hasMoreBefore: false, nextBefore: null });
    assert.equal(body.filters.total, 4);
    assert.equal(body.filters.projectTotal, 0);
    assert.deepEqual(body.filters.years, []);
    assert.deepEqual(body.filters.months, []);
    assert.deepEqual(body.filters.statuses, { working: 0, needs_follow_up: 0, done: 0, idle: 0, total: 0 });
  });
});

it('returns every visible row to unpaged clients even above the default page size', async (t) => {
  const rows = Array.from({ length: 205 }, (_, i) => ({ ...platformSessions[0], id: `legacy-${i}` }));
  t.mock.method(PLATFORMS[platformId], 'list', async () => rows);
  const list = await query(`/api/${platformId}/sessions`);
  assert.deepEqual(
    list.map((row) => row.id),
    rows.map((row) => row.id)
  );
  const filtered = await query(`/api/${platformId}/sessions?time_zone=UTC`);
  assert.equal(filtered.page.total, 205);
  assert.equal(filtered.sessions.length, 100);
});
