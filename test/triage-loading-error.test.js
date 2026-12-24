const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { build } = require('../frontend/node_modules/esbuild');
const React = require('../frontend/node_modules/react');
const { QueryClient, QueryObserver } = require('../frontend/node_modules/@tanstack/react-query');

const frontend = path.resolve(__dirname, '../frontend');
let views;
let runtime;
const key = ['tasks-index', false];
const row = { platform: 'codex', sessionId: 'cached-session', unfinished: 1, total: 1, unfinishedTasks: [] };
const index = (sessions = []) => ({ generatedAt: '2026-11-26T00:00:00Z', sessions });

// Keep the real task-index hook, view, and query state transitions; replace I/O
// and hook scheduling so failures/retries can be inspected without a browser.
test.before(async () => {
  const mocks = {
    react: `
      exports.useState = initial => globalThis.__triageLoadingError.useState(initial);
      exports.useMemo = fn => fn();
      exports.useEffect = fn => globalThis.__triageLoadingError.effects.push(fn);
    `,
    '@tanstack/react-query': `
      exports.useQuery = options => globalThis.__triageLoadingError.useQuery(options);
      exports.useQueryClient = () => globalThis.__triageLoadingError.client;
    `,
    '@/api/client': 'exports.getTasksIndex = includeEmpty => globalThis.__triageLoadingError.api(includeEmpty);',
    '@/store': 'exports.useAppStore = { getState: () => ({}) };',
    '@/lib/pure': 'exports.parseTimestampMs = () => 0;',
    '@/lib/utils': 'exports.cn = (...parts) => parts.filter(Boolean).join(" ");',
    '@/views/sessions/queries': 'exports.sessionsListOptions = () => ({});',
    '@/views/sessions/StatusPill': 'exports.StatusPill = "status-pill";',
    '@/views/sessions/searchHits': 'exports.PLAT_BADGE = {};',
    '@/views/sessions/sessionStatus':
      'exports.deriveSessionStatus = () => ({}); exports.formatRelativeTime = () => "";',
    'lucide-react': 'exports.ArrowRight = "icon"; exports.ListTodo = "icon"; exports.RefreshCw = "icon";',
    sonner: 'exports.toast = { error() {} };',
  };
  const result = await build({
    absWorkingDir: frontend,
    stdin: {
      contents: `export { TriageView } from './src/views/triage/TriageView';
        export { tasksIndexOptions } from './src/views/sessions/tasksIndex';`,
      resolveDir: frontend,
      loader: 'tsx',
    },
    alias: { '@': path.join(frontend, 'src') },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react/jsx-runtime'],
    plugins: [
      {
        name: 'triage-loading-error-boundaries',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: 'triage-mock' } : undefined
          );
          builder.onLoad({ filter: /.*/, namespace: 'triage-mock' }, (args) => ({ contents: mocks[args.path] }));
        },
      },
    ],
  });
  const filename = path.join(frontend, 'triage-loading-error-test.cjs');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(frontend);
  loaded._compile(result.outputFiles[0].text, filename);
  views = loaded.exports;
});

test.beforeEach(() => {
  runtime = {
    client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }),
    states: [],
    cursor: 0,
    effects: [],
    pending: [],
    api: async () => index(),
    useState(initial) {
      const position = this.cursor++;
      if (!(position in this.states)) this.states[position] = typeof initial === 'function' ? initial() : initial;
      return [
        this.states[position],
        (next) => {
          this.states[position] = typeof next === 'function' ? next(this.states[position]) : next;
        },
      ];
    },
    useQuery(options) {
      const observer = new QueryObserver(this.client, options);
      return {
        ...observer.getOptimisticResult(options),
        refetch: () => {
          const promise = observer.refetch();
          this.pending.push(promise);
          return promise;
        },
      };
    },
  };
  globalThis.__triageLoadingError = runtime;
});

test.afterEach(() => {
  runtime.client.clear();
  delete globalThis.__triageLoadingError;
});

function render() {
  runtime.cursor = 0;
  runtime.effects = [];
  const tree = views.TriageView();
  for (const effect of runtime.effects) effect();
  return tree;
}

function nodes(node) {
  return React.isValidElement(node) ? [node, ...React.Children.toArray(node.props.children).flatMap(nodes)] : [];
}

function content(node) {
  if (node == null || typeof node === 'boolean') return '';
  return React.isValidElement(node) ? React.Children.toArray(node.props.children).map(content).join('') : String(node);
}

function click(tree, label) {
  const button = nodes(tree).find((node) => node.type === 'button' && content(node) === label);
  assert.ok(button, `Missing button: ${label}`);
  button.props.onClick();
}

function rows(tree) {
  return nodes(tree)
    .filter((node) => node.props.row)
    .map((node) => node.props.row.sessionId);
}

function load(includeEmpty = false) {
  return runtime.client.fetchQuery({ ...views.tasksIndexOptions(includeEmpty), staleTime: 0 }).catch(() => {});
}

function assertNoEmpty(tree) {
  assert.doesNotMatch(content(tree), /没有需要跟进的任务|还没有任何会话被分析过任务/);
}

test('first failure stays visible throughout retry, then a successful empty response shows empty state', async () => {
  runtime.api = async () => {
    throw new Error('index offline');
  };
  await load();
  const failed = render();
  assert.match(content(failed), /index offline/);
  assert.ok(nodes(failed).some((node) => node.props.role === 'alert'));
  assertNoEmpty(failed);
  let finish;
  runtime.api = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  click(failed, '重试');
  const retrying = render();
  assert.match(content(retrying), /index offline/);
  assertNoEmpty(retrying);
  assert.doesNotMatch(content(retrying), /正在读取分析缓存…/);
  assert.ok(
    nodes(retrying).some((node) => node.type === 'button' && content(node) === '重试中…' && node.props.disabled)
  );
  finish(index());
  await Promise.all(runtime.pending);
  const recovered = render();
  assert.match(content(recovered), /没有需要跟进的任务/);
  assert.doesNotMatch(content(recovered), /index offline/);
});

test('first loading does not claim there are no tasks or no analyzed sessions', async () => {
  let finish;
  runtime.api = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const loading = load();
  const tree = render();
  assert.match(content(tree), /正在读取分析缓存…/);
  assertNoEmpty(tree);
  assert.equal(
    nodes(tree).some((node) => node.props.role === 'alert'),
    false
  );
  finish(index([row]));
  await loading;
  assert.deepEqual(rows(render()), [row.sessionId]);
});

test('failed background refresh and retry retain cached rows alongside the error', async () => {
  runtime.client.setQueryData(key, index([row]));
  runtime.api = async () => {
    throw new Error('refresh offline');
  };
  await load();
  const failed = render();
  assert.deepEqual(rows(failed), [row.sessionId]);
  assert.match(content(failed), /refresh offline/);
  assert.match(content(failed), /缓存/);
  let finish;
  runtime.api = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  click(failed, '重试');
  const retrying = render();
  assert.deepEqual(rows(retrying), [row.sessionId]);
  assert.match(content(retrying), /refresh offline/);
  assert.doesNotMatch(content(retrying), /正在读取分析缓存…/);
  finish(index([{ ...row, sessionId: 'fresh-session' }]));
  await Promise.all(runtime.pending);
  const recovered = render();
  assert.deepEqual(rows(recovered), ['fresh-session']);
  assert.doesNotMatch(content(recovered), /refresh offline/);
});

test('an error for the default confidence filter does not leak into another filter', async () => {
  const requests = [];
  runtime.api = async (includeEmpty) => {
    requests.push(includeEmpty);
    if (!includeEmpty) throw new Error('default offline');
    return index([row]);
  };
  await load();
  click(render(), '含低置信度');
  let finish;
  runtime.api = (includeEmpty) => {
    requests.push(includeEmpty);
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const loading = load(true);
  const pending = render();
  assert.doesNotMatch(content(pending), /default offline/);
  assert.match(content(pending), /正在读取分析缓存…/);
  assertNoEmpty(pending);
  finish(index([row]));
  await loading;
  const recovered = render();
  assert.deepEqual(rows(recovered), [row.sessionId]);
  assert.doesNotMatch(content(recovered), /default offline/);
  assert.deepEqual(requests, [false, true]);
});

test('another failed retry replaces the error without flashing an empty result', async () => {
  runtime.api = async () => {
    throw new Error('first failure');
  };
  await load();
  const failed = render();
  runtime.api = async () => {
    throw new Error('second failure');
  };
  click(failed, '重试');
  assert.match(content(render()), /first failure/);
  await Promise.all(runtime.pending);
  const retried = render();
  assert.match(content(retried), /second failure/);
  assert.doesNotMatch(content(retried), /first failure|正在读取分析缓存…/);
  assertNoEmpty(retried);
});

test('a healthy refresh preserves cached rows and marks only the refresh control busy', async () => {
  runtime.client.setQueryData(key, index([row]));
  let finish;
  runtime.api = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const tree = render();
  const refresh = nodes(tree).find((node) => node.props['aria-label'] === '重新读取分析缓存');
  assert.ok(refresh);
  refresh.props.onClick();
  const refreshing = render();
  assert.deepEqual(rows(refreshing), [row.sessionId]);
  assert.doesNotMatch(content(refreshing), /正在读取分析缓存…/);
  assert.equal(
    nodes(refreshing).some((node) => node.props.role === 'alert'),
    false
  );
  assert.equal(nodes(refreshing).find((node) => node.props['aria-label'] === '重新读取分析缓存').props.disabled, true);
  finish(index([row]));
  await Promise.all(runtime.pending);
  assert.equal(nodes(render()).find((node) => node.props['aria-label'] === '重新读取分析缓存').props.disabled, false);
});
