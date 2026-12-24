const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const express = require('express');
const { startServer } = require('./helpers');

const PREFIX = '/api/federation';
const NEEDLE = 'federation-integration-needle';
const PROJECT = '/synthetic/federation-project';
const COUNT = 205;
const sessionId = (index) => `02900000-0000-7000-8000-${String(index).padStart(12, '0')}`;

function sessionFile(home, index) {
  return path.join(
    home,
    '.codex',
    'sessions',
    '2026',
    '12',
    '01',
    `rollout-2026-12-01T10-00-00-${sessionId(index)}.jsonl`
  );
}

async function prepareNode(home, label) {
  await fs.mkdir(path.dirname(sessionFile(home, 0)), { recursive: true });
  await Promise.all(
    Array.from({ length: COUNT }, async (_, index) => {
      const timestamp = '2026-12-01T10:00:00Z';
      const records = [
        { type: 'session_meta', timestamp, payload: { id: sessionId(index), cwd: PROJECT } },
        {
          type: 'response_item',
          timestamp,
          payload: {
            type: 'message',
            role: 'user',
            id: 'user-message',
            content: [{ type: 'input_text', text: `${NEEDLE} ${label} ${index}` }],
          },
        },
        {
          type: 'response_item',
          timestamp,
          payload: {
            type: 'message',
            role: 'assistant',
            id: 'assistant-message',
            content: [{ type: 'output_text', text: `Synthetic answer from ${label}` }],
          },
        },
      ];
      if (index === 0) {
        records.splice(1, 0, {
          type: 'world_state',
          payload: { state: { model: { model: 'fixture-model', instructions: 'synthetic-instructions-hash' } } },
        });
        records.splice(2, 0, {
          type: 'response_item',
          timestamp,
          payload: {
            type: 'custom_tool_call',
            call_id: 'raw-tool',
            name: 'apply_patch',
            input: '*** Begin Patch\n*** End Patch',
          },
        });
      }
      await fs.writeFile(sessionFile(home, index), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
    })
  );
}

/** Exercise actual HTTP routing, including caller-supplied Host and Origin headers. */
function request(base, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      new URL(pathname, base),
      {
        method,
        agent: false,
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) });
          } catch {
            reject(new Error(`Non-JSON response from ${pathname}: ${text.slice(0, 200)}`));
          }
        });
      }
    );
    req.setTimeout(10000, () => req.destroy(new Error(`Request timed out: ${pathname}`)));
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function collectPages(base, pathname, query, size = 73) {
  const items = [];
  const pages = [];
  let cursor;
  do {
    const params = new URLSearchParams({ ...query, limit: String(size), ...(cursor ? { cursor } : {}) });
    const response = await request(base, `${pathname}?${params}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.ok(Array.isArray(response.body.items));
    pages.push(response.body);
    items.push(...response.body.items);
    cursor = response.body.nextCursor;
    assert.ok(pages.length < 20, 'pagination must terminate');
  } while (cursor);
  return { items, pages };
}

function localResult(scope, kind) {
  const identities = [
    { platform: 'codex', agent: '' },
    { platform: 'openclaw', agent: 'alpha' },
    { platform: 'openclaw', agent: 'beta' },
  ].filter((row) => scope.platform === 'all' || row.platform === scope.platform);
  return {
    items: identities.map((row) =>
      kind === 'search'
        ? {
            ...row,
            sessionId: sessionId(0),
            title: `${NEEDLE} local`,
            cwd: PROJECT,
            lastActivity: '2026-12-01T10:00:00Z',
            matches: [{ snippet: NEEDLE, role: 'user' }],
          }
        : {
            ...row,
            session: { id: sessionId(0), title: `${NEEDLE} local`, cwd: PROJECT, lastActivity: '2026-12-01T10:00:00Z' },
          }
    ),
    statuses: [{ platform: 'codex', status: 'online' }],
    partial: false,
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function within(promise, description, timeoutMs = 1500) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out: ${description}`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('federation routes integrate real node pagination, isolated identities, proxying and access guards', {
  timeout: 45000,
}, async (t) => {
  // Set HOME before loading the routes so module-level configuration can never read real sessions.
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-federation-http-'));
  const environment = {
    HOME: home,
    CODEX_DIR: path.join(home, '.codex', 'sessions'),
    AGENTXRAY_FEDERATION_DIR: path.join(home, '.agentxray', 'federation'),
    AGENTXRAY_SESSION_LIFECYCLE_FILE: path.join(home, '.agentxray', 'session-lifecycle.json'),
  };
  const saved = new Map(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(async () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  });

  const remotes = [];
  t.after(async () => Promise.all(remotes.map((remote) => remote.stop())));
  // Each server has an isolated fixture HOME and a unique process/nodeId.
  for (const label of ['east', 'west']) {
    remotes.push(
      await startServer(
        {
          AGENTXRAY_FEDERATION_DIR: path.join(home, `${label}-federation`),
          AGENTXRAY_SESSION_LIFECYCLE_FILE: path.join(home, `${label}-lifecycle.json`),
        },
        { prepareHome: (nodeHome) => prepareNode(nodeHome, label) }
      )
    );
  }
  const mountFederationRoutes = require('../lib/routes/federation');
  const { nodeUrl } = require('../lib/federation/coordinator');
  const { nodeCapabilities } = require('../lib/federation/node');
  const records = ['east', 'west'].map((id) => ({
    id,
    name: `Node ${id}`,
    sshAlias: `synthetic-${id}`,
    port: 3800,
    enabled: true,
    status: 'online',
  }));
  const unavailable = new Set();
  const calls = [];
  let closes = 0;
  const connections = {
    list: async () => {
      calls.push('list');
      return records.map((record) => ({ ...record }));
    },
    endpoint: async (id) => {
      calls.push(`endpoint:${id}`);
      if (unavailable.has(id)) throw new Error(`Synthetic ${id} node is offline`);
      const index = records.findIndex((record) => record.id === id);
      assert.ok(index >= 0, 'only known sources reach the endpoint provider');
      return remotes[index].base;
    },
    create: async (input) => {
      calls.push('create');
      return { ...input, status: 'offline' };
    },
    update: async (id, patch) => {
      calls.push('update');
      return { ...records.find((record) => record.id === id), ...patch };
    },
    remove: async () => {
      calls.push('remove');
    },
    connect: async (id) => {
      calls.push('connect');
      return records.find((record) => record.id === id);
    },
    close: async () => {
      closes++;
    },
  };
  const app = express();
  app.use(express.json());
  const mounted = mountFederationRoutes(app, {
    connections,
    coordinatorOptions: { localQuery: async (scope, kind) => localResult(scope, kind) },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await mounted.close();
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    assert.equal(closes, 1);
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function regressionServer(context, responder) {
    const upstream = http.createServer(responder);
    upstream.listen(0, '127.0.0.1');
    await new Promise((resolve) => upstream.once('listening', resolve));
    const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;
    const regressionApp = express();
    const regressionRoutes = mountFederationRoutes(regressionApp, {
      connections: {
        list: async () => [{ id: 'remote', name: 'Synthetic remote', enabled: true, status: 'online' }],
        endpoint: async () => upstreamBase,
        close: async () => {},
      },
      coordinatorOptions: { localQuery: async (scope, kind) => localResult(scope, kind) },
    });
    const local = regressionApp.listen(0, '127.0.0.1');
    await new Promise((resolve) => local.once('listening', resolve));
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await regressionRoutes.close();
    };
    context.after(async () => {
      await close();
      await Promise.all(
        [local, upstream].map(
          (instance) =>
            new Promise((resolve) => {
              instance.close(resolve);
              instance.closeAllConnections();
            })
        )
      );
    });
    return { base: `http://127.0.0.1:${local.address().port}`, close };
  }

  function sendCapabilities(res) {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ...nodeCapabilities(), nodeId: 'synthetic-regression-node' }));
  }

  await t.test('node protocol exposes compatible capabilities and returns all 205 matches across pages', async () => {
    const ids = [];
    for (const remote of remotes) {
      const capabilities = await request(remote.base, `${PREFIX}/node/capabilities`);
      assert.equal(capabilities.status, 200);
      assert.equal(capabilities.body.protocolVersion, 1);
      assert.ok(['sessions', 'search', 'watch'].every((name) => capabilities.body.capabilities.includes(name)));
      ids.push(capabilities.body.nodeId);
      for (const kind of ['sessions', 'search']) {
        const result = await collectPages(remote.base, `${PREFIX}/node/${kind}`, {
          platform: 'codex',
          q: NEEDLE,
          project: PROJECT,
        });
        assert.equal(result.items.length, COUNT);
        assert.equal(result.pages.length, 3);
        assert.ok(result.pages.every((page) => page.total === COUNT && !page.partial));
        assert.equal(new Set(result.items.map((item) => item.sessionId || item.session.id)).size, COUNT);
      }
    }
    assert.equal(new Set([...ids, nodeCapabilities().nodeId]).size, 3);
  });

  await t.test(
    'aggregates over 100 results without truncation and keeps duplicate ids isolated by source',
    async () => {
      const sourceList = await request(base, `${PREFIX}/sources`);
      assert.deepEqual(
        sourceList.body.sources.map((record) => record.id),
        ['local', 'east', 'west']
      );
      for (const kind of ['sessions', 'search']) {
        const result = await collectPages(base, `${PREFIX}/${kind}`, {
          source: 'all',
          platform: 'codex',
          q: NEEDLE,
          project: PROJECT,
        });
        assert.equal(result.items.length, COUNT * 2 + 1);
        assert.equal(result.pages.length, 6);
        assert.ok(result.pages.every((page) => page.total === COUNT * 2 + 1 && !page.partial));
        const identities = result.items.map((item) =>
          JSON.stringify([item.sourceId, item.platform, item.agent, item.sessionId || item.session.id])
        );
        assert.equal(new Set(identities).size, COUNT * 2 + 1);
        for (const id of ['east', 'west'])
          assert.equal(result.items.filter((item) => item.sourceId === id).length, COUNT);
        assert.deepEqual(
          result.pages[0].statuses.map((status) => [status.sourceId, status.status]),
          [
            ['local', 'online'],
            ['east', 'online'],
            ['west', 'online'],
          ]
        );
        assert.equal(result.pages.at(-1).nextCursor, null);
      }
    }
  );

  await t.test('explicit server subsets paginate and search without querying excluded sources', async () => {
    for (const kind of ['sessions', 'search']) {
      calls.length = 0;
      const result = await collectPages(base, `${PREFIX}/${kind}`, {
        source: 'east,local',
        platform: 'codex',
        q: NEEDLE,
        project: PROJECT,
      });
      assert.equal(result.items.length, COUNT + 1);
      assert.deepEqual([...new Set(result.items.map((item) => item.sourceId))].sort(), ['east', 'local']);
      assert.ok(!calls.includes('endpoint:west'));
      assert.deepEqual(result.pages[0].statuses.map((status) => status.sourceId).sort(), ['east', 'local']);
    }
    const first = await request(base, `${PREFIX}/sessions?source=local,east&platform=codex&limit=1`);
    const next = await request(
      base,
      `${PREFIX}/sessions?source=east,local,east&platform=codex&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`
    );
    assert.equal(next.status, 200, 'source order and duplicate selections share one snapshot identity');
    const changed = await request(
      base,
      `${PREFIX}/sessions?source=east,west&platform=codex&limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`
    );
    assert.equal(changed.status, 409);
    for (const source of ['all,east', 'east,', 'east,,west', '../east']) {
      assert.equal((await request(base, `${PREFIX}/sessions?source=${encodeURIComponent(source)}`)).status, 400);
    }
    for (const kind of ['session', 'watch']) {
      assert.equal(
        (await request(base, `${PREFIX}/${kind}?source=east,local&platform=codex&sessionId=${sessionId(0)}`)).status,
        400
      );
    }
  });

  await t.test('preserves platform and agent identity and rejects cursors reused for another source', async () => {
    const all = await collectPages(base, `${PREFIX}/sessions`, { source: 'local', platform: 'all', q: NEEDLE });
    assert.equal(all.items.length, 3);
    assert.equal(
      new Set(all.items.map((item) => JSON.stringify([item.sourceId, item.platform, item.agent, item.session.id])))
        .size,
      3
    );
    const first = await request(base, `${PREFIX}/sessions?source=east&platform=codex&q=${NEEDLE}&limit=1`);
    const wrongSource = await request(
      base,
      `${PREFIX}/sessions?source=west&platform=codex&q=${NEEDLE}&cursor=${encodeURIComponent(first.body.nextCursor)}`
    );
    assert.equal(wrongSource.status, 409);
    assert.match(wrongSource.body.error, /expired|changed/i);
  });

  await t.test('reports partial failures and still returns every healthy source result', async () => {
    unavailable.add('west');
    try {
      for (const kind of ['sessions', 'search']) {
        const result = await collectPages(base, `${PREFIX}/${kind}`, { source: 'all', platform: 'codex', q: NEEDLE });
        assert.equal(result.items.length, COUNT + 1);
        assert.ok(result.pages.every((page) => page.partial));
        assert.equal(
          result.items.some((item) => item.sourceId === 'west'),
          false
        );
        assert.deepEqual(
          result.pages[0].statuses.find((status) => status.sourceId === 'west'),
          { sourceId: 'west', sourceName: 'Node west', status: 'error', error: 'Synthetic west node is offline' }
        );
        assert.equal(result.pages[0].statuses.find((status) => status.sourceId === 'east').status, 'online');
      }
    } finally {
      unavailable.delete('west');
    }
  });

  await t.test('detail proxy selects the exact source and forwards message pagination', async () => {
    for (const id of ['east', 'west']) {
      const query = new URLSearchParams({ source: id, platform: 'codex', sessionId: sessionId(0), limit: '1' });
      const detail = await request(base, `${PREFIX}/session?${query}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert.equal(detail.body.session.id, sessionId(0));
      assert.equal(detail.body.messages.length, 1);
      assert.ok(detail.body.messagePage);
      assert.match(JSON.stringify(detail.body.messages), new RegExp(`Synthetic answer from ${id}`));
      query.set('limit', '100');
      const complete = await request(base, `${PREFIX}/session?${query}`);
      assert.equal(complete.status, 200, JSON.stringify(complete.body));
      assert.deepEqual(complete.body.session.models, ['fixture-model']);
      assert.equal(complete.body.messages.find((message) => message.role === 'assistant').model, 'fixture-model');
      assert.equal(
        complete.body.messages.find((message) => message.toolCallId === 'raw-tool').details,
        '*** Begin Patch\n*** End Patch'
      );
    }
    for (const source of ['', 'all', 'unknown']) {
      const response = await request(
        base,
        `${PREFIX}/session?source=${source}&platform=codex&sessionId=${sessionId(0)}`
      );
      assert.equal(response.status, source === 'unknown' ? 404 : 400);
    }
  });

  await t.test(
    'watch proxy streams connection and new messages from the selected node',
    { timeout: 12000 },
    async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 9000);
      let reader;
      try {
        const query = new URLSearchParams({ source: 'east', platform: 'codex', sessionId: sessionId(0) });
        const response = await fetch(`${base}${PREFIX}/watch?${query}`, { signal: controller.signal });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type'), /^text\/event-stream/);
        assert.equal(response.headers.get('cache-control'), 'no-store');
        reader = response.body.getReader();
        let received = '';
        const readUntil = async (pattern) => {
          while (!pattern.test(received)) {
            const part = await reader.read();
            assert.equal(part.done, false, 'stream must stay open until the expected event');
            received += new TextDecoder().decode(part.value);
          }
        };
        await readUntil(/event: connected/);
        const appended = {
          type: 'response_item',
          timestamp: '2026-12-01T10:01:00Z',
          payload: {
            type: 'message',
            role: 'assistant',
            id: 'live-message',
            content: [{ type: 'output_text', text: 'east-only-live-message' }],
          },
        };
        await fs.appendFile(sessionFile(remotes[0].home, 0), `${JSON.stringify(appended)}\n`);
        await readUntil(/event: newMessages/);
        assert.match(received, /east-only-live-message/);
        const west = await request(base, `${PREFIX}/session?source=west&platform=codex&sessionId=${sessionId(0)}`);
        assert.doesNotMatch(JSON.stringify(west.body), /east-only-live-message/);
      } finally {
        clearTimeout(timeout);
        controller.abort();
        await reader?.cancel().catch(() => {});
      }
    }
  );

  await t.test('read-only operations cannot become arbitrary proxy URLs or mutation requests', async () => {
    const before = calls.length;
    for (const pathname of [
      '/proxy',
      '/send',
      '/session/archive',
      '/node/send',
      '/node/export',
      '/node/session/archive',
    ]) {
      const response = await request(base, `${PREFIX}${pathname}`, {
        method: 'POST',
        body: { source: 'east', url: 'http://example.test', operation: 'send' },
      });
      assert.equal(response.status, 404);
    }
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      for (const operation of [
        'sessions',
        'search',
        'session',
        'watch',
        'node/sessions',
        'node/search',
        'node/session',
        'node/watch',
      ]) {
        const response = await request(base, `${PREFIX}/${operation}?source=east`, { method, body: {} });
        assert.equal(response.status, 404);
      }
    }
    assert.equal(calls.length, before, 'rejected operations never reach the connection manager');
    for (const operation of ['send', 'export', '../sources', 'http://example.test']) {
      assert.throws(() => nodeUrl(remotes[0].base, operation), /Invalid node endpoint/);
    }
    for (const endpoint of ['https://127.0.0.1:3800', 'http://example.test', 'http://user:secret@127.0.0.1:3800']) {
      assert.throws(() => nodeUrl(endpoint, 'sessions'), /Invalid node endpoint/);
    }
    const query = new URLSearchParams({
      source: 'east',
      platform: 'codex',
      sessionId: sessionId(0),
      url: 'http://example.test',
      path: '/api/send',
      operation: 'send',
    });
    const detail = await request(base, `${PREFIX}/session?${query}`);
    assert.equal(detail.status, 200, 'unknown URL/operation parameters cannot alter the fixed detail endpoint');
  });

  await t.test('origin, host and fetch metadata guards reject reads and writes before connection access', async () => {
    const badHeaders = [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: 'http://127.0.0.1:1' },
      // Same host and port, different scheme; no Fetch Metadata fallback.
      { origin: base.replace('http:', 'https:') },
      { origin: base.replace('http:', 'ftp:') },
      { origin: base.replace('http:', 'https:'), 'sec-fetch-site': 'same-origin' },
      { host: 'evil.example' },
      { host: '127.0.0.1.evil.example' },
      { 'sec-fetch-site': 'cross-site' },
    ];
    const before = calls.length;
    for (const headers of badHeaders) {
      assert.equal((await request(base, `${PREFIX}/sources`, { headers })).status, 403);
      assert.equal((await request(base, `${PREFIX}/sources`, { method: 'POST', headers, body: {} })).status, 403);
      assert.equal((await request(base, `${PREFIX}/node/capabilities`, { headers })).status, 403);
    }
    assert.equal(calls.length, before);
    const allowed = await request(base, `${PREFIX}/sources`, {
      headers: { origin: base, 'sec-fetch-site': 'same-origin' },
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.headers['cache-control'], 'no-store');
    const nodeRead = await request(remotes[0].base, `${PREFIX}/node/capabilities`, {
      headers: { origin: 'https://evil.example' },
    });
    assert.equal(nodeRead.status, 403);
  });

  await t.test('source CRUD and connect responses use only the injected connection manager', async () => {
    const created = await request(base, `${PREFIX}/sources`, {
      method: 'POST',
      body: { id: 'new', name: 'New', sshAlias: 'synthetic-new' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.source.status, 'offline');
    const updated = await request(base, `${PREFIX}/sources/east`, { method: 'PATCH', body: { name: 'Renamed' } });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.source.name, 'Renamed');
    const connected = await request(base, `${PREFIX}/sources/east/connect`, { method: 'POST' });
    assert.equal(connected.status, 200);
    assert.equal(connected.body.source.id, 'east');
    assert.deepEqual((await request(base, `${PREFIX}/sources/east`, { method: 'DELETE' })).body, { ok: true });
    assert.ok(['create', 'update', 'connect', 'remove'].every((method) => calls.includes(method)));
  });

  await t.test(
    'malformed remote rows become per-source failures without losing healthy local results',
    async (context) => {
      let badRow;
      const fixture = await regressionServer(context, (req, res) => {
        if (req.url.includes('/capabilities')) return sendCapabilities(res);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            items: [badRow],
            total: 1,
            nextCursor: null,
            statuses: [{ platform: 'codex', status: 'online' }],
            partial: false,
          })
        );
      });
      const cases = [
        ['sessions', {}],
        ['sessions', { platform: 'codex', agent: '', session: { id: 'bad', timestamp: { toString: 'invalid' } } }],
        ['search', {}],
        [
          'search',
          {
            platform: 'codex',
            agent: '',
            sessionId: 'bad',
            title: 'Bad',
            lastActivity: { toString: 'invalid' },
            matches: [],
          },
        ],
      ];
      for (const [kind, row] of cases) {
        badRow = row;
        const result = await request(fixture.base, `${PREFIX}/${kind}?source=all&platform=codex&q=${NEEDLE}`);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(result.body.partial, true, `${kind}: malformed row must mark the source failed`);
        assert.equal(result.body.total, 1);
        assert.deepEqual(
          result.body.items.map((item) => item.sourceId),
          ['local']
        );
        assert.equal(result.body.statuses.find((status) => status.sourceId === 'local').status, 'online');
        const remoteStatus = result.body.statuses.find((status) => status.sourceId === 'remote');
        assert.equal(remoteStatus.status, 'error');
        assert.equal(typeof remoteStatus.error, 'string');
      }
    }
  );

  await t.test('remote detail rejects malformed nested fields and accepts a valid paged response', async (context) => {
    const valid = {
      session: { id: sessionId(0) },
      messages: [],
      messagePage: { total: 0, limit: 100, start: 0, end: 0, loadedCount: 0, hasMoreBefore: false, nextBefore: null },
    };
    let payload;
    const fixture = await regressionServer(context, (req, res) => {
      if (req.url.includes('/capabilities')) return sendCapabilities(res);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    });
    const url = `${PREFIX}/session?source=remote&platform=codex&sessionId=${sessionId(0)}`;
    for (const invalid of [
      null,
      {},
      { ...valid, session: { id: 42 } },
      { ...valid, messages: [{}] },
      { ...valid, messagePage: { ...valid.messagePage, total: '0' } },
      { ...valid, contextMessages: [{}] },
    ]) {
      payload = invalid;
      const response = await request(fixture.base, url);
      assert.equal(response.status, 502, JSON.stringify(invalid));
      assert.deepEqual(response.body, { error: 'Invalid remote session detail' });
    }
    payload = valid;
    const accepted = await request(fixture.base, url);
    assert.equal(accepted.status, 200);
    assert.deepEqual(accepted.body, valid);
  });

  await t.test('shared SSE helper retains no-cache by default and permits an explicit no-store override', () => {
    const { sseInit } = require('../lib/sse');
    for (const [options, expected] of [
      [undefined, 'no-cache'],
      [{ cacheControl: 'no-store' }, 'no-store'],
    ]) {
      const headers = new Map();
      const events = [];
      const send = sseInit(
        {
          setHeader: (name, value) => headers.set(name, value),
          flushHeaders: () => {},
          write: (event) => events.push(event),
        },
        options
      );
      send('connected', { messageCount: 0 });
      assert.equal(headers.get('Cache-Control'), expected);
      assert.equal(headers.get('Content-Type'), 'text/event-stream');
      assert.deepEqual(events, ['event: connected\ndata: {"messageCount":0}\n\n']);
    }
  });

  for (const phase of ['capabilities', 'session', 'sessions', 'search']) {
    await t.test(`disconnect cancels the upstream ${phase} request`, async (context) => {
      const started = deferred();
      const aborted = deferred();
      let pageRequests = 0;
      const fixture = await regressionServer(context, (req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const operation = url.pathname.split('/').at(-1);
        if (operation === 'capabilities' && phase !== 'capabilities') return sendCapabilities(res);
        if (['sessions', 'search'].includes(operation)) {
          pageRequests++;
          if (!url.searchParams.has('cursor')) {
            const items = localResult({ platform: 'codex' }, operation).items;
            res.setHeader('Content-Type', 'application/json');
            res.end(
              JSON.stringify({
                items,
                total: 2,
                nextCursor: 'synthetic-second-page',
                statuses: [{ platform: 'codex', status: 'online' }],
                partial: false,
              })
            );
            return;
          }
        }
        // Leave the selected response pending; only cancellation should close it.
        res.once('close', () => aborted.resolve());
        started.resolve();
      });
      const operation = phase === 'capabilities' ? 'session' : phase;
      const query = new URLSearchParams({ source: 'remote', platform: 'codex', sessionId: sessionId(0), q: NEEDLE });
      const client = http.get(`${fixture.base}${PREFIX}/${operation}?${query}`, { agent: false });
      client.on('error', () => {});
      context.after(() => client.destroy());
      await within(started.promise, `${phase} upstream starts`);
      client.destroy();
      await within(aborted.promise, `${phase} upstream closes on client disconnect`);
      if (['sessions', 'search'].includes(phase)) assert.equal(pageRequests, 2, 'cancellation reaches later pages');
    });
  }

  await t.test(
    'closing mounted routes ends node and local watch streams and stops their poll timers',
    async (context) => {
      const { PLATFORMS } = require('../lib/platforms');
      let polls = 0;
      context.mock.method(PLATFORMS.codex, 'getSession', async () => {
        polls++;
        return {
          session: { id: sessionId(0) },
          messages: [{ id: 'synthetic-message', role: 'assistant', content: [] }],
        };
      });
      const fixture = await regressionServer(context, (_req, res) => sendCapabilities(res));
      const streams = [];
      for (const operation of ['node/watch', 'watch']) {
        const connected = deferred();
        const ended = deferred();
        const query = new URLSearchParams({ source: 'local', platform: 'codex', sessionId: sessionId(0) });
        const client = http.get(`${fixture.base}${PREFIX}/${operation}?${query}`, { agent: false }, (response) => {
          let text = '';
          response.on('data', (chunk) => {
            text += chunk.toString();
            if (text.includes('event: connected')) connected.resolve(response.headers);
          });
          response.once('end', () => ended.resolve());
          response.on('error', () => {});
        });
        client.on('error', () => {});
        context.after(() => client.destroy());
        streams.push({ connected, ended });
      }
      const headers = await within(
        Promise.all(streams.map((stream) => stream.connected.promise)),
        'watch streams connect'
      );
      for (const header of headers) {
        assert.equal(header['cache-control'], 'no-store');
        assert.match(header['content-type'], /^text\/event-stream/);
      }
      assert.equal(polls, 2);
      await fixture.close();
      await within(Promise.all(streams.map((stream) => stream.ended.promise)), 'watch streams end on close');
      const pollsAtClose = polls;
      await new Promise((resolve) => setTimeout(resolve, 2200));
      assert.equal(polls, pollsAtClose, 'no polling after one full watch interval following close');
    }
  );
});
