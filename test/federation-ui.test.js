const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('../frontend/node_modules/esbuild');

let subject;
test.before(async () => {
  const root = path.join(__dirname, '..', 'frontend');
  const built = await esbuild.build({
    absWorkingDir: root,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
        import { FederationReader } from './src/views/federation/FederationReader';
        import { FederationView, FederationRow, FederationSessionList } from './src/views/federation/FederationView';
        import { ServerManagement } from './src/views/federation/ServerManagement';
        import { PlatformBar } from './src/components/PlatformBar';
        export * from './src/views/federation/model';
        export * from './src/views/federation/demo';
        export * from './src/api/federation';
        export { useSessionBrowser, isNativeLocalScope } from './src/views/federation/scope';
        export { setTestLocal, getTestLocal } from '@/store';
        const components = { FederationReader, FederationView, FederationRow, FederationSessionList, ServerManagement, PlatformBar };
        export function render(name, props = {}, cache = []) {
          const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
          for (const [key, value] of cache) client.setQueryData(key, value);
          try { return renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(components[name], props))); }
          finally { client.clear(); }
        }
      `,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    jsx: 'automatic',
    define: { 'import.meta.env': '{}' },
    plugins: [
      {
        name: 'federation-test-boundaries',
        setup(build) {
          // SSR normally reads Zustand's initial snapshot. Render current state
          // here while retaining the real vanilla store and its transitions.
          build.onResolve({ filter: /^zustand$/ }, () => ({ path: 'store-hook', namespace: 'ssr-store' }));
          build.onLoad({ filter: /.*/, namespace: 'ssr-store' }, () => ({
            contents: `import { createStore } from 'zustand/vanilla'; export const create = init => { const api = createStore(init); return Object.assign(selector => selector(api.getState()), api); };`,
            resolveDir: root,
            loader: 'js',
          }));
          const stubs = {
            '@/store': `import { create } from 'zustand';
              export const EMPTY_SETTINGS = {};
              export const useAppStore = create((set) => ({ settings: {}, platform: 'codex', selectedAgent: '', selectedSessionId: '', view: 'sessions', theme: 'dark', voiceEnabled: false, msgOrder: 'oldest-first', autoRefresh: true, autoScroll: false,
                setPlatform: platform => set({ platform }), setSelectedAgent: selectedAgent => set({ selectedAgent }), setSelectedSessionId: selectedSessionId => set({ selectedSessionId }) }));
              export const dirForPlatform = () => '';
              export const setTestLocal = patch => useAppStore.setState(patch);
              export const getTestLocal = () => useAppStore.getState();`,
            '@/views/sessions/SessionsView': `export const SessionsView = () => 'LOCAL_NATIVE_READER';`,
            '@/hooks/usePlatformProbe': `export const usePlatformProbe = () => ({ data: { codex: 3 } });`,
            '@/components/SessionSearch': `export const SessionSearch = () => 'LOCAL_SEARCH';`,
            '@/components/SessionPickerDialog': `export const SessionPickerDialog = () => 'LOCAL_PICKER';`,
          };
          build.onResolve({ filter: /^@\// }, (args) =>
            stubs[args.path] ? { path: args.path, namespace: 'test-stubs' } : null
          );
          build.onLoad({ filter: /.*/, namespace: 'test-stubs' }, (args) => ({
            contents: stubs[args.path],
            resolveDir: root,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const loaded = new Module(__filename, module);
  loaded.filename = __filename;
  loaded.paths = module.paths;
  loaded._compile(built.outputFiles[0].text, __filename);
  subject = loaded.exports;
});

function message(id, text = `body ${id}`, extra = {}) {
  return {
    id,
    role: 'assistant',
    timestamp: null,
    content: [{ type: 'text', text }],
    usage: null,
    model: null,
    provider: null,
    toolCallId: null,
    toolName: null,
    details: null,
    isError: false,
    ...extra,
  };
}
function page(start, end, total = end, transform = (value) => value) {
  return {
    session: { id: 'shared' },
    messages: Array.from({ length: end - start }, (_, index) => transform(message(String(start + index)))),
    messagePage: {
      total,
      start,
      end,
      loadedCount: end - start,
      limit: 100,
      hasMoreBefore: start > 0,
      nextBefore: start ? String(start) : null,
    },
  };
}
const sources = [
  { id: 'local', name: '本机', enabled: true, status: 'online' },
  { id: 'remote', name: '开发服务器', enabled: true, sshAlias: 'demo-dev', port: 3800, status: 'online' },
];
const target = { sourceId: 'local', platform: 'codex', agent: '', sessionId: 'shared' };

test('identity includes server, platform, agent and session without delimiter collisions', () => {
  const identities = [
    target,
    { ...target, sourceId: 'remote' },
    { ...target, platform: 'claude-code' },
    { ...target, agent: 'worker' },
    { ...target, sessionId: 'other' },
    { ...target, sourceId: 'a|b', platform: 'c' },
    { ...target, sourceId: 'a', platform: 'b|c' },
  ];
  assert.equal(new Set(identities.map(subject.targetKey)).size, identities.length);
  const scope = { source: 'all', platform: 'all', project: '', q: '' };
  assert.notDeepEqual(subject.listKey(scope), subject.listKey({ ...scope, source: 'local' }));
  assert.notDeepEqual(subject.listKey(scope), subject.listKey({ ...scope, platform: 'codex' }));
  assert.notDeepEqual(subject.listKey(scope), subject.listKey({ ...scope, project: '/demo' }));
  assert.notDeepEqual(subject.listKey(scope), subject.listKey({ ...scope, q: 'search' }));
});

test('fresh sessions default to local and server/platform filters remain independent', () => {
  assert.equal(subject.useSessionBrowser.getState().scope.source, 'local');
  const browser = subject.useSessionBrowser.getState();
  browser.setScope({ source: 'remote', platform: 'all', q: 'needle' });
  browser.setScope({ source: 'local,remote' });
  assert.equal(subject.useSessionBrowser.getState().scope.platform, 'all');
  assert.equal(subject.useSessionBrowser.getState().scope.q, 'needle');
  browser.setScope({ platform: 'claude-code' });
  assert.equal(subject.useSessionBrowser.getState().scope.source, 'local,remote');
  assert.equal(subject.normalizeSources(['remote', 'local', 'remote']), 'local,remote');
  assert.equal(subject.normalizeSources([]), 'local');
  assert.equal(subject.sourceLabel('local,remote', sources), '2 台服务器');
  browser.setScope({ source: 'local', platform: 'codex', q: '' });
});

test('remote selections never mutate local action identity; scope changes clear old reader', () => {
  subject.setTestLocal({ platform: 'codex', selectedSessionId: 'local-session', selectedAgent: '' });
  const browser = subject.useSessionBrowser.getState();
  const remote = {
    sourceId: 'remote',
    sourceName: '开发服务器',
    platform: 'claude-code',
    agent: 'worker',
    session: { id: 'same-id' },
  };
  browser.setScope({ source: 'all', platform: 'all' });
  browser.select(remote);
  assert.equal(subject.getTestLocal().selectedSessionId, 'local-session');
  assert.equal(subject.getTestLocal().platform, 'codex');
  browser.setScope({ source: 'local,remote' });
  assert.equal(subject.useSessionBrowser.getState().selected, null);
  browser.select({ ...remote, sourceId: 'local' });
  assert.equal(subject.getTestLocal().selectedSessionId, 'same-id');
  assert.equal(subject.getTestLocal().platform, 'claude-code');
  assert.equal(subject.getTestLocal().selectedAgent, 'worker');
  assert.equal(subject.useSessionBrowser.getState().scope.source, 'local,remote');
  browser.setScope({ source: 'local', platform: 'codex' });
});

test('project groups keep same paths on different servers and same basenames separate', () => {
  const item = {
    sourceId: 'local',
    sourceName: '本机',
    platform: 'codex',
    agent: '',
    session: { id: 'shared', cwd: '/one/project' },
  };
  const groups = subject.groupSourceSessions([
    item,
    { ...item, sourceId: 'remote', sourceName: '开发服务器' },
    { ...item, session: { id: 'another', cwd: '/two/project' } },
    { ...item, platform: 'claude-code' },
  ]);
  assert.equal(groups.length, 3);
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[0].name, 'project');
  assert.notEqual(groups[0].key, groups[1].key);
});

test('merge updates streaming content without collapsing tool call/result or distinct idless messages', () => {
  const call = message('shared', 'call', { role: 'toolCall' });
  const result = message('shared', 'result', { role: 'toolResult' });
  const old = message('stream', 'in progress');
  const updated = message('stream', 'completed');
  const noidA = message('', 'prefix shared A');
  const noidB = message('', 'prefix shared B');
  const merged = subject.mergeMessages([call, old, noidA], [call, result, updated, noidB]);
  assert.equal(merged.length, 5);
  assert.equal(merged.find((entry) => entry.id === 'stream').content[0].text, 'completed');
  assert.equal(merged.filter((entry) => entry.id === 'shared').length, 2);
});

test('reconnect fetches every missing page until confirmed boundary; repeat is idempotent', async () => {
  const calls = [];
  const fetchPage = async (before) => {
    calls.push(before);
    const end = before == null ? 450 : Number(before);
    return page(Math.max(0, end - 100), end, 450);
  };
  const result = await subject.reconcileHistory(page(0, 100), fetchPage);
  assert.deepEqual(calls, [undefined, '350', '250', '150', '50']);
  assert.equal(result.messages.length, 450);
  assert.deepEqual(
    result.messages.map((entry) => entry.id),
    Array.from({ length: 450 }, (_, i) => String(i))
  );
  assert.equal(result.messagePage.start, 0);
  assert.equal(result.messagePage.end, 450);
  assert.equal(result.messagePage.nextBefore, null);
  calls.length = 0;
  const repeated = await subject.reconcileHistory(result, fetchPage);
  assert.deepEqual(calls, [undefined, '350', '250', '150', '50']);
  assert.equal(repeated.messages.length, 450);
});

test('loading older history keeps newer tail and reconciling retains expanded prefix', async () => {
  const current = subject.mergeDetail(page(100, 200, 200), page(0, 100, 200), true);
  const refreshed = await subject.reconcileHistory(current, async (before) => {
    const end = before == null ? 250 : Number(before);
    return page(Math.max(0, end - 100), end, 250);
  });
  assert.equal(refreshed.messages.length, 250);
  assert.equal(refreshed.messages[0].id, '0');
  assert.equal(refreshed.messages[249].id, '249');
  assert.equal(refreshed.messagePage.total, 250);
  assert.equal(refreshed.messagePage.loadedCount, 250);
});

test('gaps fail honestly and preserve previous data; repeated cursors cannot loop forever', async () => {
  const current = page(0, 100);
  await assert.rejects(
    subject.reconcileHistory(current, async (before) => {
      if (before) throw new Error('remote disconnected');
      return page(300, 400);
    }),
    /remote disconnected/
  );
  assert.equal(current.messages.length, 100);
  let attempts = 0;
  await assert.rejects(
    subject.reconcileHistory(current, async () => {
      attempts++;
      return page(300, 400);
    }),
    /分页未前进/
  );
  assert.equal(attempts, 2);
});

test('poll refreshes older expanded pages even when newest-page boundary already overlaps', async () => {
  const calls = [];
  const refreshed = await subject.reconcileHistory(page(0, 200), async (before) => {
    calls.push(before);
    const end = before == null ? 200 : Number(before);
    return page(Math.max(0, end - 100), end, 200, (entry) =>
      entry.id === '50' ? { ...entry, content: [{ type: 'text', text: 'CORRECTED_OLDER_REPLY' }] } : entry
    );
  });
  assert.deepEqual(calls, [undefined, '100']);
  assert.equal(refreshed.messages.find((entry) => entry.id === '50').content[0].text, 'CORRECTED_OLDER_REPLY');
});

test('scope cancellation aborts reconciliation before any older fetch or commit', async () => {
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(
    subject.reconcileHistory(
      page(0, 100),
      async () => {
        count++;
        controller.abort();
        return page(300, 400);
      },
      controller.signal
    ),
    { name: 'AbortError' }
  );
  assert.equal(count, 1);
});

test('truncated or replaced source transcript resets instead of retaining stale records', async () => {
  const result = await subject.reconcileHistory(page(0, 100), async () =>
    page(0, 5, 5, (entry) => ({ ...entry, id: `replaced-${entry.id}` }))
  );
  assert.equal(result.messages.length, 5);
  assert.equal(result.messages[0].id, 'replaced-0');
});

test('synthetic federation uses deterministic local and remote identities, filtering and progressive history', () => {
  const all = subject.federationDemo('/api/federation/sessions?source=all&platform=all');
  assert.equal(all.total, 3);
  assert.equal(new Set(all.items.map((item) => subject.targetKey(subject.targetOf(item)))).size, 3);
  const remote = subject.federationDemo(
    '/api/federation/sessions?source=demo-dev&platform=codex&project=/demo/project-alpha'
  );
  assert.equal(remote.total, 1);
  assert.equal(remote.items[0].sourceId, 'demo-dev');
  const url = '/api/federation/session?source=demo-dev&platform=codex&agent=&sessionId=demo-shared-id';
  const tail = subject.federationDemo(url);
  const older = subject.federationDemo(`${url}&before=${tail.messagePage.nextBefore}`);
  assert.equal(tail.messages.length, 100);
  assert.equal(older.messagePage.end, tail.messagePage.start);
  assert.equal(tail.messagePage.total, 230);
  assert.equal(subject.federationDemo('/api/federation/search?source=all&platform=all&q=消息同步').total, 3);
  assert.throws(() => subject.federationDemo('/api/federation/sources', { method: 'POST' }), /只读/);
});

test('one source selector replaces mode buttons and retains independent platform choice', () => {
  const browser = subject.useSessionBrowser.getState();
  browser.setScope({ source: 'remote', platform: 'all', project: '', q: '' });
  const unified = subject.render('PlatformBar', { sessionBrowser: true }, [[['federation', 'sources'], { sources }]]);
  assert.match(unified, /选择服务器/);
  assert.match(unified, /选择 AI Agent 平台/);
  assert.equal(subject.useSessionBrowser.getState().scope.platform, 'all');
  assert.match(unified, /搜索所选服务器会话/);
  assert.doesNotMatch(unified, /会话模式|多服务器会话|LOCAL_SEARCH|LOCAL_PICKER/);
  browser.setScope({ source: 'local', platform: 'codex' });
  const local = subject.render('PlatformBar', { sessionBrowser: true });
  assert.match(local, /LOCAL_SEARCH/);
  assert.match(local, /LOCAL_PICKER/);
  assert.match(local, /选择服务器/);
});

test('remote reader uses the shared conversation, process, search and outline UI without local actions', () => {
  const remoteTarget = { ...target, sourceId: 'remote' };
  const messages = [
    message('question', 'USER_QUESTION', { role: 'user' }),
    message('step', 'TOOL_ARGUMENT', {
      role: 'toolCall',
      toolName: 'verify',
      toolCallId: 'call-1',
      details: '{"command":"verify"}',
    }),
    message('result', 'TOOL_RESULT', { role: 'toolResult', toolCallId: 'call-1' }),
    message('answer', '**VISIBLE_REPLY** <script>unsafe()</script>'),
  ];
  const html = subject.render(
    'FederationReader',
    { target: remoteTarget, sourceName: '开发服务器', title: '会话标题' },
    [[['federation', 'detail', subject.targetKey(remoteTarget)], { session: { id: 'shared' }, messages }]]
  );
  assert.match(html, /data-testid="message-list"/);
  assert.match(html, /USER_QUESTION/);
  assert.match(html, /<strong>VISIBLE_REPLY<\/strong>/);
  assert.match(html, /执行过程/);
  assert.match(html, /会话阅读工具/);
  assert.match(html, /切换会话侧栏/);
  assert.match(html, /开发服务器/);
  assert.match(html, /暂不支持远程发送/);
  assert.doesNotMatch(html, /<script\b|发送到当前会话|完整上下文（重建）|更多操作/i);
});

test('aggregate sidebar preserves healthy results and source labels during partial errors', () => {
  const scope = { source: 'all', platform: 'all', project: '', q: '' };
  subject.useSessionBrowser.getState().setScope(scope);
  const payload = {
    items: [
      {
        sourceId: 'local',
        sourceName: '本机',
        platform: 'codex',
        agent: '',
        session: { id: 'shared', title: 'AVAILABLE_SESSION' },
      },
    ],
    total: 1,
    nextCursor: null,
    partial: true,
    statuses: [
      { sourceId: 'local', sourceName: '本机', status: 'online' },
      { sourceId: 'remote', sourceName: '开发服务器', status: 'error', error: 'SSH_UNAVAILABLE' },
    ],
  };
  const html = subject.render('FederationSessionList', {}, [
    [[...subject.listKey(scope), '{}', '0'], { pages: [payload], pageParams: [undefined] }],
  ]);
  assert.match(html, /AVAILABLE_SESSION/);
  assert.match(html, /SSH_UNAVAILABLE/);
  assert.match(html, /部分服务器不可用/);
  assert.match(html, /工作区/);
  assert.match(html, /本机/);
  assert.doesNotMatch(html, /应用筛选|多服务器会话/);
  subject.useSessionBrowser.getState().setScope({ source: 'local', platform: 'codex' });
});

test('server form exposes alias, default remote port and create/test/toggle/remove actions', () => {
  const html = subject.render('ServerManagement', {}, [[['federation', 'sources'], { sources }]]);
  for (const label of ['SSH 别名', '3800', '添加服务器', '测试连接', '停用', '移除'])
    assert.ok(html.includes(label), label);
});

test('API encodes full source identity and retains HTTP 409 for explicit restart', async () => {
  const original = global.fetch;
  const controller = new AbortController();
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: false, status: 409, json: async () => ({ error: 'snapshot expired' }) };
  };
  try {
    await assert.rejects(
      subject.getFederationPage(
        { source: 'remote/a', platform: 'all', project: '/project a', q: 'needle' },
        'cursor&1',
        controller.signal
      ),
      (error) => error.status === 409 && /snapshot expired/.test(error.message)
    );
    const parsed = new URL(calls[0].url, 'http://localhost');
    assert.equal(parsed.pathname, '/api/federation/search');
    assert.equal(parsed.searchParams.get('source'), 'remote/a');
    assert.equal(parsed.searchParams.get('project'), '/project a');
    assert.equal(parsed.searchParams.get('cursor'), 'cursor&1');
    assert.equal(calls[0].init.signal, controller.signal);
    assert.deepEqual(subject.targetParams(target), {
      source: 'local',
      platform: 'codex',
      agent: '',
      sessionId: 'shared',
    });
  } finally {
    global.fetch = original;
  }
});
