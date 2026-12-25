const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { build } = require('../frontend/node_modules/esbuild');
const { QueryClient } = require('../frontend/node_modules/@tanstack/react-query');

const frontend = path.join(__dirname, '..', 'frontend');
let modulePromise;
function loadQueries() {
  modulePromise ||= build({
    absWorkingDir: frontend,
    stdin: {
      contents: `export { sessionDetailOptions, useSessionDetail, useSessionSummaries, sessionsInfiniteOptions } from './src/views/sessions/queries';
        export { useSessionDetailQuery } from './src/views/trace/childAgents';`,
      resolveDir: frontend,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    plugins: [
      {
        name: 'session-query-runtime',
        setup(builder) {
          const mocks = {
            '@tanstack/react-query': `
            exports.useQuery = (options) => options;
            exports.useInfiniteQuery = (options) => { globalThis.__sessionIdentity.infiniteOptions = options; return globalThis.__sessionIdentity.infiniteResult || options; };
            exports.useQueryClient = () => globalThis.__sessionIdentity.client;`,
            '@/store': `
            exports.useSessionViewSelectors = () => globalThis.__sessionIdentity.scope;
            exports.useAppStore = (selector) => selector({autoRefresh: true, ...(globalThis.__sessionIdentity.store || {})});
            exports.dirForPlatform = (settings, platform) => settings[platform + 'Dir'] || '';`,
            '@/api/client': `
            exports.getSessionDetail = (...args) => globalThis.__sessionIdentity.fetch(...args);
            exports.getSessions = () => Promise.resolve({sessions: []});
            exports.getSessionChildren = () => Promise.resolve([]);
            exports.getSessionChild = () => Promise.resolve(null);`,
          };
          builder.onResolve({ filter: /^(?:@tanstack\/react-query|@\/store|@\/api\/client)$/ }, (args) => ({
            path: args.path,
            namespace: 'identity-mock',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'identity-mock' }, (args) => ({
            contents: mocks[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  }).then((result) => {
    const loaded = new Module(__filename, module);
    loaded._compile(result.outputFiles[0].text, __filename);
    return loaded.exports;
  });
  return modulePromise;
}

for (const dimension of ['directory', 'agent']) {
  test(`parent queries isolate the same session ID across ${dimension} changes`, async (t) => {
    const queries = await loadQueries();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const first = { platform: 'openclaw', sessionId: 'same-id', agent: 'a', settings: { openclawDir: '/logs/a' } };
    const second =
      dimension === 'directory' ? { ...first, settings: { openclawDir: '/logs/b' } } : { ...first, agent: 'b' };
    const calls = [];
    const detail = (id) => ({ session: { id: 'same-id' }, messages: [{ id, role: 'user', content: [] }] });
    globalThis.__sessionIdentity = {
      client,
      scope: first,
      fetch: (platform, id, options) => {
        calls.push({ platform, id, ...options });
        return Promise.resolve(detail(`${options.agent}:${options.dir}`));
      },
    };
    t.after(() => {
      client.clear();
      delete globalThis.__sessionIdentity;
    });
    const firstOptions = queries.sessionDetailOptions(first);
    await client.fetchQuery(firstOptions);
    globalThis.__sessionIdentity.scope = second;
    const secondOptions = queries.useSessionDetail();
    assert.notDeepEqual(secondOptions.queryKey, firstOptions.queryKey);
    assert.deepEqual(queries.useSessionDetailQuery().queryKey, secondOptions.queryKey);
    assert.equal(client.getQueryData(secondOptions.queryKey), undefined);
    const result = await client.fetchQuery(secondOptions);
    assert.deepEqual(
      result.messages.map((message) => message.id),
      [`${second.agent}:${second.settings.openclawDir}`]
    );
    assert.equal(calls.length, 2);
    assert.deepEqual(client.getQueryData(firstOptions.queryKey), detail('a:/logs/a'));
    // Prefix invalidation used by the composer must still reach scoped entries.
    await client.invalidateQueries({ queryKey: ['session', 'openclaw', 'same-id'] });
    assert.equal(client.getQueryState(firstOptions.queryKey).isInvalidated, true);
    assert.equal(client.getQueryState(secondOptions.queryKey).isInvalidated, true);
  });
}

test('an in-flight parent refetch merges only into its captured directory', async (t) => {
  const queries = await loadQueries();
  const client = new QueryClient();
  let finish;
  const first = { platform: 'codex', sessionId: 'same-id', agent: '', settings: { codexDir: '/logs/a' } };
  const second = { ...first, settings: { codexDir: '/logs/b' } };
  const message = (id) => ({ id, role: 'user', content: [] });
  const detail = (id) => ({
    session: { id: 'same-id' },
    messages: [message(id)],
    messagePage: { start: 0, end: 1, total: 1, loadedCount: 1, hasMoreBefore: false, nextBefore: null },
  });
  globalThis.__sessionIdentity = {
    client,
    scope: first,
    fetch: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  };
  t.after(() => {
    client.clear();
    delete globalThis.__sessionIdentity;
  });
  const oldOptions = queries.useSessionDetailQuery();
  client.setQueryData(oldOptions.queryKey, detail('a-history'));
  const pending = client.fetchQuery(oldOptions);
  globalThis.__sessionIdentity.scope = second;
  const newOptions = queries.useSessionDetail();
  client.setQueryData(newOptions.queryKey, detail('b-history'));
  finish(detail('a-tail'));
  await pending;
  assert.deepEqual(
    client.getQueryData(oldOptions.queryKey).messages.map((m) => m.id),
    ['a-history', 'a-tail']
  );
  assert.deepEqual(
    client.getQueryData(newOptions.queryKey).messages.map((m) => m.id),
    ['b-history']
  );
});

test('overview summaries reuse filtered infinite cache including selected older pages', async (t) => {
  const queries = await loadQueries();
  const scope = { platform: 'codex', agent: '', settings: {} };
  const filter = { project: '/project', status: null, year: 'all', month: 'all' };
  globalThis.__sessionIdentity = {
    scope,
    store: { settings: {}, includeArchived: false, sessionScope: filter, searchTerm: '', searchMatchedIds: null },
    infiniteResult: {
      data: { pages: [{ sessions: [{ id: 'new' }] }, { sessions: [{ id: 'old', userCount: 7 }] }] },
      isLoading: false,
    },
  };
  t.after(() => {
    delete globalThis.__sessionIdentity;
  });
  const result = queries.useSessionSummaries();
  assert.deepEqual(
    result.data.map((session) => session.id),
    ['new', 'old']
  );
  assert.equal(result.data.find((session) => session.id === 'old').userCount, 7);
  assert.equal(globalThis.__sessionIdentity.infiniteOptions.queryKey[4], 'infinite');
  assert.equal(globalThis.__sessionIdentity.infiniteOptions.queryKey[6].project, '/project');
});
