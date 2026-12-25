const test = require('node:test');
const assert = require('node:assert/strict');
const { createCoordinator } = require('../lib/federation/coordinator');

function fixture() {
  const localOptions = [];
  const remoteQueries = [];
  const result = { items: [], statuses: [{ platform: 'codex', status: 'online' }], partial: false };
  const coordinator = createCoordinator(
    {
      list: async () => [{ id: 'remote', name: 'Remote', enabled: true }],
      endpoint: async () => 'http://127.0.0.1:9999',
    },
    {
      localQuery: async (_scope, _kind, options) => {
        localOptions.push(options);
        return result;
      },
      request: async (url) => {
        if (url.pathname.endsWith('/capabilities'))
          return {
            nodeId: 'another-node',
            protocolVersion: 1,
            platforms: ['codex'],
            capabilities: ['sessions', 'search', 'watch'],
          };
        remoteQueries.push(url);
        return { ...result, nextCursor: null, total: 0 };
      },
    }
  );
  return { coordinator, localOptions, remoteQueries };
}

test('local directory settings are used only for the local source, never forwarded remotely', async () => {
  const { coordinator, localOptions, remoteQueries } = fixture();
  await coordinator.page(
    { source: 'local,remote', platform: 'all', localDirs: JSON.stringify({ codex: '/synthetic/custom-codex' }) },
    'sessions'
  );
  assert.deepEqual(localOptions[0].dirs, { codex: '/synthetic/custom-codex' });
  assert.equal(remoteQueries.length, 1);
  assert.equal(remoteQueries[0].searchParams.has('localDirs'), false);
  assert.equal(remoteQueries[0].searchParams.has('dir'), false);
  coordinator.clear();
});

test('invalid directory maps and unbounded source subsets fail before scanning', async () => {
  const { coordinator, localOptions, remoteQueries } = fixture();
  for (const value of ['[]', 'null', '"path"', '{', '{"unknown":"/path"}', '{"codex":42}']) {
    await assert.rejects(coordinator.page({ source: 'all', localDirs: value }, 'sessions'), { status: 400 });
  }
  await assert.rejects(
    coordinator.page({ source: Array.from({ length: 33 }, (_, i) => `s${i}`).join(',') }, 'sessions'),
    { status: 400 }
  );
  assert.equal(localOptions.length, 0);
  assert.equal(remoteQueries.length, 0);
});
