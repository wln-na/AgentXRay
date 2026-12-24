const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { before, beforeEach, describe, it } = require('node:test');
const { build } = require('../frontend/node_modules/esbuild');

const frontend = path.resolve(__dirname, '../frontend');
let ui;
before(async () => {
  const built = await build({
    absWorkingDir: frontend,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { SessionList } from './src/views/sessions/SessionList';
        export { setState } from '@/store';
        export { setQuery } from './src/views/sessions/queries';
        export const render = props => renderToStaticMarkup(createElement(SessionList, props));
      `,
      resolveDir: frontend,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    plugins: [
      {
        name: 'session-list-fixtures',
        setup(builder) {
          builder.onResolve({ filter: /(^@\/store$|\/queries$|^\.\/queries$|useSharedClock$)/ }, ({ path: name }) => ({
            path: name.endsWith('queries') ? 'query' : name.endsWith('useSharedClock') ? 'clock' : 'store',
            namespace: 'fixture',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, ({ path: name }) => ({
            contents:
              name === 'query'
                ? `
            let query;
            export const setQuery = value => { query = value; };
            export const useSessionsInfinite = () => query;
          `
                : name === 'clock'
                  ? `
            export const useSharedClock = () => Date.parse('2026-11-30T12:00:00Z');
          `
                  : `
            let state;
            export const setState = value => { state = value; };
            export const useAppStore = selector => selector(state);
            export const dirForPlatform = (settings, platform) => settings[platform];
            useAppStore.getState = () => state;
          `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const loaded = new Module(__filename, module);
  loaded._compile(built.outputFiles[0].text, __filename);
  ui = loaded.exports;
});

const scope = { project: 'all-projects', status: null, year: 'all', month: 'all' };
function state(extra = {}) {
  ui.setState({
    settings: { codex: '/logs' },
    includeArchived: false,
    platform: 'codex',
    selectedAgent: '',
    selectedSessionId: 's0',
    sessionScope: scope,
    setSelectedSessionId() {},
    setSessionProject() {},
    updateSessionScope() {},
    ...extra,
  });
}
function sessions(count = 8, extra = {}) {
  return Array.from({ length: count }, (_, i) => ({
    id: `s${i}`,
    title: `Session ${i}`,
    cwd: '/work/app',
    timestamp: '2026-10-01T12:00:00Z',
    lastActivity: '2026-11-21T12:00:00Z',
    firstUserMessage: 'PREVIEW_SECRET needle',
    userCount: 2,
    assistantCount: 1,
    toolCallCount: 47,
    model: 'MODEL_SECRET',
    spawnCount: 3,
    taskSummary: { trustworthy: true, purpose: 'PURPOSE_SECRET', unfinished: 2, total: 3 },
    ...extra,
  }));
}
function query(rows, extra = {}) {
  ui.setQuery({
    data: { pages: [{ sessions: rows, page: { total: 120, nextBefore: 'older' } }] },
    isLoading: false,
    error: null,
    hasNextPage: true,
    isFetchingNextPage: false,
    refetch() {},
    fetchNextPage() {},
    ...extra,
  });
}
beforeEach(() => {
  state();
  query(sessions());
});
const render = (props = {}) => ui.render({ filterTerm: '', ...props });

describe('compact workspace session list', () => {
  it('offers an accessible desktop collapse control beside the workspace heading when supported', () => {
    const html = render({ onCollapse() {} });
    const button = html.match(/<button[^>]*aria-label="收起会话列表"[^>]*>.*?<\/button>/s)?.[0];
    assert.ok(button);
    assert.match(button, /aria-expanded="true"/);
    assert.match(button, /aria-controls="session-navigation"/);
    assert.match(button, /hidden[^"]*min-\[700px\]:inline-flex/);
    assert.match(button, /lucide-panel-left/);
    assert.doesNotMatch(button, /lucide-panel-left-close/);
    assert.ok(html.indexOf('工作区') < html.indexOf(button));
    assert.ok(html.indexOf(button) < html.indexOf('data-testid="session-group-toggle"'));
    assert.doesNotMatch(render(), /aria-label="收起会话列表"/);
  });

  it('renders five indented single-line rows with muted ages and soft selection', () => {
    const html = render();
    assert.match(html, /工作区/);
    assert.equal((html.match(/data-session-id=/g) || []).length, 5);
    assert.match(html, /展开其余 3 个会话/);
    assert.match(html, /title="\/work\/app[^"\n]*已加载 8 个会话"/);
    assert.match(html, /9天/);
    assert.match(html, /aria-label="app，已加载 8 个会话"/);
    const header = html.match(/<button[^>]*data-testid="session-group-toggle"[^>]*>(.*?)<\/button>/s)?.[1];
    assert.doesNotMatch(header, />8</);
    assert.match(html, /data-session-id="s0"[^>]*aria-current="true"/);
    assert.match(html, /bg-primary\/\[0\.08\]/);
    assert.doesNotMatch(html, /PREVIEW_SECRET|PURPOSE_SECRET|MODEL_SECRET|status-pill|session-card-purpose/);
    assert.match(html, /data-testid="session-row-title" class="[^"]*truncate/);
  });

  it('keeps every project, status and date control behind one collapsed filter toggle', () => {
    const html = render();
    assert.match(html, /aria-label="会话筛选"[^>]*aria-expanded="false"/);
    assert.doesNotMatch(html, /data-testid="project-selector"|status-chip-|筛选年份|筛选月份/);
    const source = fs.readFileSync(path.join(frontend, 'src/views/sessions/SessionList.tsx'), 'utf8');
    const panel = source.slice(source.indexOf('{filtersOpen ? ('), source.indexOf('{/* Workspace rows */}'));
    for (const control of ['project-selector', 'status-chip-all', '筛选年份', '筛选月份']) {
      assert.ok(panel.includes(control), `filter panel must contain ${control}`);
    }
  });

  it('reveals a selected session beyond the default limit on first render', () => {
    state({ selectedSessionId: 's7' });
    const html = render();
    assert.match(html, /data-session-id="s7"[^>]*aria-current="true"/);
    assert.doesNotMatch(html, /展开其余/);
  });

  it('exposes local and full-text search hints without expanding card heights', () => {
    const local = render({ filterTerm: 'needle' });
    assert.equal((local.match(/data-session-id=/g) || []).length, 8);
    assert.match(local, /title="命中[^"\n]*needle/);
    assert.doesNotMatch(local, /session-card-search-hint/);
    const fullText = render({ filterTerm: 'transcript-only', matchedSessionIds: ['s7'] });
    assert.equal((fullText.match(/data-session-id=/g) || []).length, 1);
    assert.match(fullText, /title="命中会话全文/);
    assert.match(fullText, /data-session-id="s7"/);
  });

  it('labels unknown projects and keeps equal folder names in distinct groups', () => {
    query([
      ...sessions(1),
      ...sessions(1, { id: 'other', cwd: '/other/app' }),
      ...sessions(1, { id: 'unknown', cwd: null }),
    ]);
    const html = render();
    assert.equal((html.match(/data-testid="session-group-toggle"/g) || []).length, 3);
    assert.match(html, /title="\/other\/app[^"\n]*已加载 1 个会话"/);
    assert.match(html, /未归属项目/);
  });

  it('reports loaded and total counts independently of collapsed or capped rows', () => {
    const html = render();
    assert.match(html, /已加载 8 \/ 总计 120/);
    assert.match(html, /加载更多会话/);
    assert.doesNotMatch(html, /更早/);
    query(sessions(2), { hasNextPage: false });
    assert.match(render(), /已加载 2 \/ 总计 120/);
  });

  it('keeps scoped search empty, loading and retry states', () => {
    assert.match(render({ filterTerm: 'nonexistent' }), /没有符合/);
    query([], { isLoading: true });
    assert.match(render(), /正在加载会话/);
    query([], { error: new Error('offline') });
    assert.match(render(), /offline/);
    assert.match(render(), /重新加载/);
  });

  it('keeps the workspace collapse available while loading, empty or failed', () => {
    for (const extra of [{ isLoading: true }, { error: new Error('offline') }, { hasNextPage: false }]) {
      query([], extra);
      const html = render({ onCollapse() {} });
      assert.match(html, /工作区/);
      assert.match(html, /aria-label="收起会话列表"/);
    }
  });

  it('uses flattened rows for virtualization and attaches keyboard navigation only to the list', () => {
    const source = fs.readFileSync(path.join(frontend, 'src/views/sessions/SessionList.tsx'), 'utf8');
    assert.doesNotMatch(source, /document\.addEventListener\(['"]keydown/);
    assert.match(source, /onKeyDown=\{handleListKeyDown\}/);
    assert.match(source, /count: rows\.length/);
    assert.match(source, /getItemKey:.*rows\[index\]\.key/);
    assert.match(source, /renderRow\(rows\[row\.index\]\)/);
    assert.match(source, /nextSessionRow\(rows,/);
    assert.match(source, /useSessionsInfinite\(\)/);
    const scopeSource = source.slice(source.indexOf('const scopeKey'), source.indexOf('// Result updates'));
    assert.match(scopeSource, /dirForPlatform\(settings, platform\)/);
    assert.match(scopeSource, /includeArchived/);
    assert.match(source, /fetchNextPage\(\)/);
  });
});

// Exercise the production effect callback with query/store boundaries mocked.
// React scheduling and browser scrolling remain covered by the browser checks.
function selectionEffectHarness() {
  const ts = require('../frontend/node_modules/typescript');
  const source = fs.readFileSync(path.join(frontend, 'src/views/sessions/SessionList.tsx'), 'utf8');
  const ast = ts.createSourceFile('SessionList.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let effect;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === 'useEffect' &&
      node.arguments[0]?.name?.text === 'reconcileSelection'
    )
      effect = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(effect, 'SessionList must register the selection reconciliation effect');
  const dependencies = effect.arguments[1].getText(ast);
  for (const dependency of ['selectedSessionId', 'selectionScopeKey', 'isFetchingNextPage', 'error', 'nextCursor']) {
    assert.ok(dependencies.includes(dependency), `effect must react to ${dependency}`);
  }
  const built = require('../frontend/node_modules/esbuild').buildSync({
    absWorkingDir: frontend,
    stdin: {
      contents: `export { reconcileSessionSelection } from './src/views/sessions/sessionListGroups';`,
      resolveDir: frontend,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const loaded = new Module(__filename, module);
  loaded._compile(built.outputFiles[0].text, __filename);
  let selected = 'new';
  let snapshotId = selected;
  const selections = [];
  const requests = [];
  const selectionRef = { current: null };
  const fetchNextPage = (options) => {
    requests.push(options);
    return Promise.resolve();
  };
  const defaults = {
    selectionRef,
    reconcileSessionSelection: loaded.exports.reconcileSessionSelection,
    useAppStore: { getState: () => ({ selectedSessionId: selected }) },
    setSelectedSessionId: (id) => {
      selections.push(id);
      selected = id;
    },
    fetchNextPage,
    selectionScopeKey: 'codex:/logs:all',
    sessions: [{ id: 'new' }],
    filtered: [{ id: 'new' }],
    data: {},
    isLoading: false,
    error: null,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: true,
    nextCursor: 'page-2',
  };
  const callback = ts
    .transpileModule(`(${effect.arguments[0].getText(ast)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2021 },
    })
    .outputText.trim()
    .replace(/;$/, '');
  return {
    selections,
    requests,
    choose(id) {
      selected = id;
    },
    get selected() {
      return selected;
    },
    run(extra = {}) {
      snapshotId = extra.selectedSessionId ?? selected;
      const values = { ...defaults, selectedSessionId: snapshotId, ...extra };
      // Only test-owned names are injected; the body is the actual production effect.
      const run = new Function(...Object.keys(values), `return ${callback};`)(...Object.values(values));
      run();
    },
  };
}

describe('selection effect integration with mocked store and query callbacks', () => {
  it('retains a missing first-page picker jump through sequential pages and duplicate effect replays', () => {
    const harness = selectionEffectHarness();
    const first100 = sessions(100);
    harness.choose('s0');
    harness.run({ sessions: first100, filtered: first100 });
    const targetId = '25685539-3ddf-40fc-ba0c-3db6d82bbf0f';
    harness.choose(targetId);
    harness.run({ sessions: first100, filtered: first100 });
    assert.equal(harness.selected, targetId);
    assert.equal(harness.requests.length, 1);
    assert.deepEqual(harness.requests[0], { cancelRefetch: false });
    harness.run({ sessions: first100, filtered: first100 });
    harness.run({ sessions: first100, filtered: first100, isFetchingNextPage: true });
    assert.equal(harness.requests.length, 1);
    harness.run({ sessions: first100, filtered: first100, nextCursor: 'page-3' });
    assert.equal(harness.requests.length, 2);
    const all149 = sessions(149);
    all149[120] = { ...all149[120], id: targetId };
    harness.run({ sessions: all149, filtered: all149, hasNextPage: false, nextCursor: null });
    assert.equal(harness.selected, targetId);
    assert.equal(harness.selections.length, 0, 'the external selection must never be replaced');
    assert.equal(harness.requests.length, 2);
  });

  it('distinguishes carried filter selection from a picker changing ID and scope in one render', () => {
    const harness = selectionEffectHarness();
    harness.run();
    harness.choose('older');
    harness.run({ selectionScopeKey: 'project:b', data: undefined, isLoading: true });
    assert.equal(harness.requests.length, 0);
    assert.equal(harness.selected, 'older');
    harness.run({ selectionScopeKey: 'project:b' });
    assert.equal(harness.requests.length, 1);
    harness.run({ selectionScopeKey: 'project:c', data: undefined, isLoading: true });
    harness.run({ selectionScopeKey: 'project:c' });
    assert.equal(harness.requests.length, 1, 'filter switch must not continue the older-ID chase');
    assert.equal(harness.selected, 'new');
  });

  it('does not fetch or reset on errors, and falls back only after the last page', () => {
    const harness = selectionEffectHarness();
    harness.choose('older');
    harness.run({ error: new Error('offline') });
    assert.deepEqual(harness.requests, []);
    assert.deepEqual(harness.selections, []);
    harness.run();
    assert.equal(harness.requests.length, 1);
    harness.run({ hasNextPage: false, nextCursor: null });
    assert.deepEqual(harness.selections, ['new']);
  });

  it('ignores an effect snapshot superseded by another external selection before commit', () => {
    const harness = selectionEffectHarness();
    harness.run();
    harness.choose('newer-jump');
    harness.run({ selectedSessionId: 'stale-id', hasNextPage: false });
    assert.equal(harness.selected, 'newer-jump');
    assert.deepEqual(harness.selections, []);
    assert.deepEqual(harness.requests, []);
  });
});
