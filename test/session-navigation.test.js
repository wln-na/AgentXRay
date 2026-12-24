const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');

const FRONTEND = path.join(__dirname, '..', 'frontend');
const NOW = new Date(2026, 10, 17, 12).getTime();
const HOUR = 60 * 60 * 1000;

// Bundle the real exports together so store actions and scope helpers share the
// same production module. No source extraction or replacement implementations.
const bundle = buildSync({
  absWorkingDir: FRONTEND,
  stdin: {
    contents: `
            export * from './src/views/sessions/navigationScope';
            export { useAppStore } from './src/store';
        `,
    resolveDir: FRONTEND,
    sourcefile: 'session-navigation-test-entry.ts',
    loader: 'ts',
  },
  alias: { '@': path.join(FRONTEND, 'src') },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  define: { 'import.meta.env.VITE_DEMO': '"0"' },
}).outputFiles[0].text;

function loadNavigation(t) {
  const values = new Map();
  const globals = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
    },
    window: { matchMedia: () => ({ matches: false }) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    });
  }
  // Each test gets a fresh Zustand store without writing a generated module to disk.
  const filename = path.join(__dirname, 'session-navigation.production.cjs');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(__dirname);
  loaded._compile(bundle, filename);
  return loaded.exports;
}

function session(id, overrides = {}) {
  return {
    id,
    cwd: '/work/team-a/app',
    timestamp: new Date(2026, 10, 3, 12).toISOString(),
    lastActivity: new Date(NOW - HOUR).toISOString(),
    messageCount: 2,
    userCount: 1,
    assistantCount: 1,
    toolCallCount: 0,
    toolResultCount: 0,
    topTools: [],
    firstUserMessage: '',
    file: `${id}.jsonl`,
    lastRole: 'assistant',
    lastTurnOutcome: 'delivered',
    ...overrides,
  };
}

function seedNavigation(useAppStore) {
  const actions = useAppStore.getState();
  actions.setSelectedAgent('agent-a');
  actions.setSessionProject('cwd:/work/team-a/app');
  actions.updateSessionScope({ status: 'needs_follow_up', year: '2026', month: '11' });
  actions.setSelectedSessionId('selected-session');
  actions.setViewingChildAgent('child-agent');
  actions.setSessionView('trace');
  actions.setSearchTerm('pending query');
  actions.setSearchMatchedIds(['selected-session']);
}

function currentSearchKey(navigation) {
  const state = navigation.useAppStore.getState();
  return navigation.sessionSearchScopeKey(state.platform, state.selectedAgent, state.sessionScope, state.searchTerm);
}

describe('session navigation project identity', () => {
  it('keeps same-name directories separate by full path with stable short labels', (t) => {
    const { sessionProjectInfo, projectOptions, filterSessionScope, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    const first = session('first');
    const second = session('second', { cwd: '/work/team-b/app' });
    const firstProject = sessionProjectInfo(first, 'codex');
    const secondProject = sessionProjectInfo(second, 'codex');

    assert.deepEqual(firstProject, {
      key: 'cwd:/work/team-a/app',
      name: 'app',
      path: '/work/team-a/app',
    });
    assert.deepEqual(secondProject, {
      key: 'cwd:/work/team-b/app',
      name: 'app',
      path: '/work/team-b/app',
    });
    const options = projectOptions([first, second], 'codex');
    assert.equal(options.length, 2);
    for (const project of [firstProject, secondProject]) {
      assert.deepEqual(
        options.find((option) => option.key === project.key),
        {
          ...project,
          label: 'app',
          duplicateName: true,
          count: 1,
        }
      );
    }
    assert.deepEqual(
      filterSessionScope(
        [first, second],
        'codex',
        {
          ...DEFAULT_SESSION_SCOPE,
          project: firstProject.key,
        },
        NOW
      ),
      [first]
    );
  });

  it('normalizes whitespace and trailing path separators before grouping', (t) => {
    const { sessionProjectInfo, projectOptions } = loadNavigation(t);
    for (const cwd of ['/work/team-a/app/', '/work/team-a/app///', '  /work/team-a/app/  ']) {
      assert.deepEqual(sessionProjectInfo(session('slash', { cwd }), 'codex'), {
        key: 'cwd:/work/team-a/app',
        name: 'app',
        path: '/work/team-a/app',
      });
    }
    const windows = session('windows', { cwd: 'C:\\work\\app\\\\' });
    assert.deepEqual(sessionProjectInfo(windows, 'codex'), {
      key: 'cwd:C:\\work\\app',
      name: 'app',
      path: 'C:\\work\\app',
    });
    const options = projectOptions([session('plain'), session('slash', { cwd: '/work/team-a/app/' })], 'codex');
    assert.equal(options.length, 1);
    assert.equal(options[0].count, 2);
    assert.equal(options[0].duplicateName, false);
  });

  it('keeps root paths assigned and groups missing paths as unassigned', (t) => {
    const { sessionProjectInfo, projectOptions } = loadNavigation(t);
    assert.deepEqual(sessionProjectInfo(session('root', { cwd: '///' }), 'codex'), {
      key: 'cwd:/',
      name: '/',
      path: '/',
    });
    const options = projectOptions(
      [session('blank', { cwd: '  ' }), session('assigned'), session('missing', { cwd: null })],
      'codex'
    );
    assert.equal(options.length, 2);
    assert.deepEqual(options[1], {
      key: 'unassigned-project',
      name: '未归属项目',
      path: null,
      label: '未归属项目',
      duplicateName: false,
      count: 2,
    });
  });

  it('uses Doubao project IDs across renames without merging same-name projects', (t) => {
    const { sessionProjectInfo, projectOptions, filterSessionScope, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    const first = session('first', {
      projectId: ' project-a ',
      projectName: ' app ',
      projectPath: ' /doubao/app ',
    });
    const second = session('second', {
      projectId: 'project-b',
      projectName: 'app',
      projectPath: '/doubao/app',
    });
    const renamed = session('renamed', { projectId: 'project-a', projectName: 'renamed' });
    assert.deepEqual(sessionProjectInfo(first, 'doubao'), {
      key: 'doubao:project-a',
      name: 'app',
      path: '/doubao/app',
    });
    assert.equal(sessionProjectInfo(renamed, 'doubao').key, 'doubao:project-a');
    assert.equal(sessionProjectInfo(second, 'doubao').key, 'doubao:project-b');
    const options = projectOptions([first, second, renamed], 'doubao');
    assert.equal(options.length, 2);
    assert.equal(options.find((project) => project.key === 'doubao:project-a').count, 2);
    assert.ok(options.every((project) => project.duplicateName && project.label === 'app'));
    assert.deepEqual(
      filterSessionScope(
        [first, second, renamed],
        'doubao',
        {
          ...DEFAULT_SESSION_SCOPE,
          project: 'doubao:project-a',
        },
        NOW
      ),
      [first, renamed]
    );
  });

  it('does not infer Doubao identity from cwd when project metadata is incomplete', (t) => {
    const { sessionProjectInfo } = loadNavigation(t);
    for (const fields of [
      {},
      { projectId: 'project-a' },
      { projectName: 'app' },
      { projectId: ' ', projectName: 'app' },
      { projectId: 'project-a', projectName: ' ' },
    ]) {
      assert.deepEqual(sessionProjectInfo(session('incomplete', fields), 'doubao'), {
        key: 'unassigned-project',
        name: '未归属项目',
        path: null,
      });
    }
  });

  it('keeps Doubao IDs separate from directory-based project keys', (t) => {
    const { sessionProjectInfo, filterSessionScope, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    const item = session('shared', { projectId: 'project-a', projectName: 'app' });
    const project = sessionProjectInfo(item, 'doubao').key;
    assert.notEqual(project, sessionProjectInfo(item, 'codex').key);
    assert.deepEqual(
      filterSessionScope(
        [item],
        'codex',
        {
          ...DEFAULT_SESSION_SCOPE,
          project,
        },
        NOW
      ),
      []
    );
  });
});

describe('session navigation scope filtering', () => {
  it('defaults to all projects, statuses and dates without mutating the input', (t) => {
    const { DEFAULT_SESSION_SCOPE, filterSessionScope } = loadNavigation(t);
    assert.deepEqual(DEFAULT_SESSION_SCOPE, {
      project: 'all-projects',
      status: null,
      year: 'all',
      month: 'all',
    });
    const sessions = Object.freeze([
      Object.freeze(session('first')),
      Object.freeze(session('second', { cwd: null, timestamp: '', lastActivity: '' })),
    ]);
    const result = filterSessionScope(sessions, 'codex', DEFAULT_SESSION_SCOPE, NOW);
    assert.deepEqual(result, sessions);
    assert.notEqual(result, sessions);
    assert.equal(result[0], sessions[0]);
  });

  it('intersects project, status, year and month instead of unioning matches', (t) => {
    const { DEFAULT_SESSION_SCOPE, filterSessionScope } = loadNavigation(t);
    const matching = session('matching');
    const sessions = [
      matching,
      session('other-project', { cwd: '/work/team-b/app' }),
      session('other-status', { lastRole: 'user', lastTurnOutcome: null }),
      session('other-year', { timestamp: new Date(2025, 10, 3, 12).toISOString() }),
      session('other-month', { timestamp: new Date(2026, 9, 3, 12).toISOString() }),
    ];
    const scope = {
      ...DEFAULT_SESSION_SCOPE,
      project: 'cwd:/work/team-a/app',
      status: 'done',
      year: '2026',
      month: '11',
    };
    assert.deepEqual(filterSessionScope(sessions, 'codex', scope, NOW), [matching]);
    for (const [field, value, id] of [
      ['project', 'all-projects', 'other-project'],
      ['status', null, 'other-status'],
      ['year', 'all', 'other-year'],
      ['month', 'all', 'other-month'],
    ]) {
      assert.deepEqual(
        filterSessionScope(
          sessions,
          'codex',
          {
            ...scope,
            [field]: value,
          },
          NOW
        ).map((item) => item.id),
        ['matching', id]
      );
    }
  });

  it('filters all four statuses using production status derivation and the supplied clock', (t) => {
    const { DEFAULT_SESSION_SCOPE, filterSessionScope } = loadNavigation(t);
    const sessions = [
      session('working', { lastActivity: new Date(NOW - 60_000).toISOString() }),
      session('needs_follow_up', { lastRole: 'user', lastTurnOutcome: null }),
      session('done'),
      session('idle', { lastActivity: new Date(NOW - 8 * 24 * HOUR).toISOString() }),
    ];
    for (const status of ['working', 'needs_follow_up', 'done', 'idle']) {
      assert.deepEqual(
        filterSessionScope(
          sessions,
          'codex',
          {
            ...DEFAULT_SESSION_SCOPE,
            status,
          },
          NOW
        ).map((item) => item.id),
        [status]
      );
    }
    assert.deepEqual(
      filterSessionScope(
        [sessions[0]],
        'codex',
        {
          ...DEFAULT_SESSION_SCOPE,
          status: 'working',
        },
        NOW + HOUR
      ),
      []
    );
  });

  it('uses creation dates, falls back to activity when absent and supports unknown dates', (t) => {
    const { DEFAULT_SESSION_SCOPE, filterSessionScope } = loadNavigation(t);
    const createdEarlier = session('created-earlier', {
      timestamp: new Date(2026, 9, 3, 12).toISOString(),
    });
    const activityOnly = session('activity-only', { timestamp: '' });
    const unknown = session('unknown', { timestamp: 'invalid', lastActivity: '' });
    const sessions = [createdEarlier, activityOnly, unknown];
    assert.deepEqual(
      filterSessionScope(
        sessions,
        'codex',
        {
          ...DEFAULT_SESSION_SCOPE,
          year: '2026',
          month: '11',
        },
        NOW
      ),
      [activityOnly]
    );
    assert.deepEqual(
      filterSessionScope(
        sessions,
        'codex',
        {
          ...DEFAULT_SESSION_SCOPE,
          year: 'unknown-year',
          month: 'unknown-month',
        },
        NOW
      ),
      [unknown]
    );
  });
});

describe('session navigation store transitions', () => {
  it('starts with a fresh default scope', (t) => {
    const { useAppStore, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    assert.deepEqual(useAppStore.getState().sessionScope, DEFAULT_SESSION_SCOPE);
    assert.notEqual(useAppStore.getState().sessionScope, DEFAULT_SESSION_SCOPE);
  });

  for (const project of ['cwd:/work/team-b/app', 'all-projects']) {
    it(`clears search, filters and selection when switching project to ${project}`, (t) => {
      const { useAppStore, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
      seedNavigation(useAppStore);
      const before = useAppStore.getState();
      before.setSessionProject(project);
      const state = useAppStore.getState();
      assert.deepEqual(state.sessionScope, { ...DEFAULT_SESSION_SCOPE, project });
      assert.equal(state.searchTerm, '');
      assert.equal(state.searchMatchedIds, null);
      assert.equal(state.selectedSessionId, '');
      assert.equal(state.viewingChildAgent, null);
      assert.equal(state.platform, before.platform);
      assert.equal(state.selectedAgent, before.selectedAgent);
      assert.equal(before.sessionScope.status, 'needs_follow_up');
      assert.deepEqual(DEFAULT_SESSION_SCOPE, {
        project: 'all-projects',
        status: null,
        year: 'all',
        month: 'all',
      });
    });
  }

  it('merges partial filters while invalidating full-text hits', (t) => {
    const { useAppStore } = loadNavigation(t);
    seedNavigation(useAppStore);
    const before = useAppStore.getState();
    before.updateSessionScope({ status: 'done', month: '10' });
    const state = useAppStore.getState();
    assert.deepEqual(state.sessionScope, {
      project: 'cwd:/work/team-a/app',
      status: 'done',
      year: '2026',
      month: '10',
    });
    assert.equal(state.searchMatchedIds, null);
    assert.equal(state.searchTerm, 'pending query');
    assert.equal(state.selectedSessionId, 'selected-session');
    assert.equal(state.viewingChildAgent, 'child-agent');
    assert.equal(before.sessionScope.status, 'needs_follow_up');
  });

  it('resets scope, search and session selection when changing agent', (t) => {
    const { useAppStore, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    seedNavigation(useAppStore);
    const platform = useAppStore.getState().platform;
    useAppStore.getState().setSelectedAgent('agent-b');
    const state = useAppStore.getState();
    assert.equal(state.selectedAgent, 'agent-b');
    assert.equal(state.platform, platform);
    assert.deepEqual(state.sessionScope, DEFAULT_SESSION_SCOPE);
    assert.equal(state.searchTerm, '');
    assert.equal(state.searchMatchedIds, null);
    assert.equal(state.selectedSessionId, '');
    assert.equal(state.viewingChildAgent, null);
  });

  it('resets agent, scope, search and detail navigation when changing platform', (t) => {
    const { useAppStore, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    seedNavigation(useAppStore);
    useAppStore.getState().setPlatform('codex');
    const state = useAppStore.getState();
    assert.equal(state.platform, 'codex');
    assert.equal(state.selectedAgent, '');
    assert.deepEqual(state.sessionScope, DEFAULT_SESSION_SCOPE);
    assert.equal(state.searchTerm, '');
    assert.equal(state.searchMatchedIds, null);
    assert.equal(state.selectedSessionId, '');
    assert.equal(state.viewingChildAgent, null);
    assert.equal(state.sessionView, 'messages');
  });

  it('preserves navigation when selecting the already active platform', (t) => {
    const { useAppStore } = loadNavigation(t);
    seedNavigation(useAppStore);
    const before = useAppStore.getState();
    before.setPlatform(before.platform);
    assert.equal(useAppStore.getState(), before);
  });
});

describe('session navigation search scope keys', () => {
  it('isolates identical project and query keys by platform and agent', (t) => {
    const { sessionSearchScopeKey, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    const scope = { ...DEFAULT_SESSION_SCOPE, project: 'cwd:/work/team-a/app' };
    const keys = [
      sessionSearchScopeKey('codex', '', scope, 'query'),
      sessionSearchScopeKey('claude-code', '', scope, 'query'),
      sessionSearchScopeKey('openclaw', 'agent-a', scope, 'query'),
      sessionSearchScopeKey('openclaw', 'agent-b', scope, 'query'),
    ];
    assert.equal(new Set(keys).size, keys.length);
  });

  it('normalizes query whitespace while preserving meaningful query differences', (t) => {
    const { sessionSearchScopeKey, DEFAULT_SESSION_SCOPE } = loadNavigation(t);
    const key = (query) => sessionSearchScopeKey('codex', '', DEFAULT_SESSION_SCOPE, query);
    assert.equal(key('  pending query\n'), key('pending query'));
    assert.equal(key('   '), key(''));
    assert.notEqual(key('pending query'), key('other query'));
    assert.notEqual(key('a b'), key('a  b'));
  });

  for (const [name, change] of [
    ['project', (state) => state.setSessionProject('cwd:/work/team-b/app')],
    ['status', (state) => state.updateSessionScope({ status: 'done' })],
    ['year', (state) => state.updateSessionScope({ year: '2025' })],
    ['month', (state) => state.updateSessionScope({ month: '10' })],
    ['agent', (state) => state.setSelectedAgent('agent-b')],
    ['platform', (state) => state.setPlatform('codex')],
    ['query', (state) => state.setSearchTerm('new query')],
  ]) {
    it(`invalidates an in-flight search key after ${name} changes`, (t) => {
      const navigation = loadNavigation(t);
      seedNavigation(navigation.useAppStore);
      const issuedKey = currentSearchKey(navigation);
      assert.equal(issuedKey, currentSearchKey(navigation));
      change(navigation.useAppStore.getState());
      assert.notEqual(issuedKey, currentSearchKey(navigation));
      assert.equal(navigation.useAppStore.getState().searchMatchedIds, null);
    });
  }
});
