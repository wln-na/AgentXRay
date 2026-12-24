const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { build } = require('../frontend/node_modules/esbuild');
const React = require('../frontend/node_modules/react');
const { MutationObserver, QueryClient, QueryObserver } = require('../frontend/node_modules/@tanstack/react-query');

const frontend = path.resolve(__dirname, '../frontend');
let views;
let runtime;
const analysisKey = (platform = 'codex', agent = '', dir = '') => ['prompt-analysis', platform, agent, dir];
const cached = { platform: 'codex', clusters: [{ pattern: 'cached template', count: 3 }], overall: ['cached result'] };
const entry = { text: 'keep this prompt', timestamp: null };
const prompts = {
  platform: 'codex',
  totalPrompts: 1,
  totalSessions: 1,
  groups: [{ directory: '/project', sessions: [{ id: 'session-a', promptCount: 1, prompts: [entry] }] }],
};

// Exercise the real view trees and event handlers with real QueryClient/MutationObserver.
// Only hook scheduling, API I/O, and child component boundaries are replaced.
test.before(async () => {
  const mocks = {
    react: `
      exports.useState = value => globalThis.__promptLifecycle.useState(value);
      exports.useMemo = fn => fn();
      exports.useEffect = fn => globalThis.__promptLifecycle.effects.push(fn);
    `,
    '@tanstack/react-query': `
      exports.useQuery = options => globalThis.__promptLifecycle.useQuery(options);
      exports.useMutation = options => globalThis.__promptLifecycle.useMutation(options);
      exports.useQueryClient = () => globalThis.__promptLifecycle.client;
    `,
    '@/store': `
      exports.useAppStore = selector => selector(globalThis.__promptLifecycle.store);
      exports.dirForPlatform = (settings, platform) => settings[platform];
    `,
    '@/api/client': `
      for (const name of ['getPrompts', 'getHiddenPrompts', 'getPromptAnalysis', 'getLibrary', 'hidePrompts']) {
        exports[name] = (...args) => globalThis.__promptLifecycle.api(name, ...args);
      }
    `,
    sonner: `
      const toast = (...args) => globalThis.__promptLifecycle.notices.push(['info', ...args]);
      toast.success = (...args) => globalThis.__promptLifecycle.notices.push(['success', ...args]);
      toast.error = (...args) => globalThis.__promptLifecycle.notices.push(['error', ...args]);
      exports.toast = toast;
    `,
    'lucide-react': "exports.Sparkles = 'icon'; exports.LibraryBig = 'icon';",
    '@/components/ui/button': "exports.Button = 'button';",
    '@/components/ui/input': "exports.Input = 'input';",
    './PromptGroupSection': "exports.PromptGroupSection = 'prompt-group';",
    './PromptsAnalysis': "exports.PromptsAnalysis = 'prompt-analysis';",
    './PromptsHiddenDialog': "exports.PromptsHiddenDialog = 'hidden-prompts';",
    './LibraryCard': "exports.LibraryCard = 'library-card';",
  };
  const dialog = `
    exports.LibraryFormDialog = 'library-form';
    exports.heuristicLibraryName = () => 'prompt-name';
  `;
  mocks['@/views/library/LibraryFormDialog'] = dialog;
  mocks['./LibraryFormDialog'] = dialog;
  const result = await build({
    absWorkingDir: frontend,
    stdin: {
      contents: `export { PromptsView } from './src/views/prompts/PromptsView';
        export { LibraryView } from './src/views/library/LibraryView';`,
      resolveDir: frontend,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react/jsx-runtime'],
    plugins: [
      {
        name: 'prompt-lifecycle-boundaries',
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) =>
            Object.hasOwn(mocks, args.path) ? { path: args.path, namespace: 'prompt-mock' } : undefined
          );
          builder.onLoad({ filter: /.*/, namespace: 'prompt-mock' }, (args) => ({
            contents: mocks[args.path],
            loader: 'js',
          }));
        },
      },
    ],
  });
  const filename = path.join(frontend, 'prompt-lifecycle-test.cjs');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(frontend);
  loaded._compile(result.outputFiles[0].text, filename);
  views = loaded.exports;
});

test.beforeEach(() => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const states = new Map();
  const mutations = new Map();
  runtime = {
    client,
    states,
    mutations,
    root: '',
    cursor: 0,
    mutationCursor: 0,
    effects: [],
    queries: [],
    calls: [],
    forms: [],
    notices: [],
    pending: [],
    store: {
      view: 'prompt',
      promptTab: 'discover',
      platform: 'codex',
      selectedAgent: '',
      settings: {},
      setPromptTab: (tab) => {
        runtime.store.promptTab = tab;
      },
      setView: (view) => {
        runtime.store.view = view;
      },
      setSelectedSessionId: (id) => {
        runtime.store.selectedSessionId = id;
      },
      openLibraryForm: (...args) => runtime.forms.push(args),
    },
    useState(initial) {
      const index = this.cursor++;
      const values = states.get(this.root);
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [
        values[index],
        (value) => {
          values[index] = typeof value === 'function' ? value(values[index]) : value;
        },
      ];
    },
    useQuery(options) {
      this.queries.push(options);
      return new QueryObserver(client, options).getOptimisticResult(options);
    },
    useMutation(options) {
      const id = `${this.root}:${this.mutationCursor++}`;
      if (!mutations.has(id)) mutations.set(id, new MutationObserver(client, options));
      const observer = mutations.get(id);
      observer.setOptions(options);
      return {
        ...observer.getCurrentResult(),
        mutate: (variables) => {
          this.pending.push(observer.mutate(variables).catch(() => {}));
        },
      };
    },
    async api(name, request) {
      this.calls.push({ name, request });
      if (name === 'getPromptAnalysis') {
        if (this.analysisFailure) throw this.analysisFailure;
        if (this.analysisResponse) return this.analysisResponse;
        return request.cached ? null : cached;
      }
      if (name === 'getPrompts') return prompts;
      if (name === 'getHiddenPrompts') return { hidden: [] };
      if (name === 'getLibrary') return { prompts: [] };
      return {};
    },
  };
  globalThis.__promptLifecycle = runtime;
  client.setQueryData(['prompts', 'codex', '', ''], prompts);
  client.setQueryData(['prompts-hidden'], { hidden: [{ hash: 'hidden-a' }] });
  client.setQueryData(analysisKey(), cached);
});

test.afterEach(() => {
  runtime.client.clear();
  delete globalThis.__promptLifecycle;
});

function render(name = 'PromptsView') {
  runtime.root = name;
  runtime.cursor = 0;
  runtime.mutationCursor = 0;
  runtime.effects = [];
  runtime.queries = [];
  if (!runtime.states.has(name)) runtime.states.set(name, []);
  return views[name]();
}
function nodes(node) {
  if (!React.isValidElement(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
}
function content(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (!React.isValidElement(node)) return String(node);
  return React.Children.toArray(node.props.children).map(content).join('');
}
function find(tree, type) {
  return nodes(tree).filter((node) => node.type === type);
}
function click(tree, label) {
  const button = find(tree, 'button').find((node) => content(node) === label);
  assert.ok(button, `Missing button: ${label}`);
  button.props.onClick();
}
async function settle() {
  await Promise.all(runtime.pending.splice(0));
}
function runEffects() {
  const previousWindow = global.window;
  global.window = { setTimeout: () => 1, clearTimeout() {} };
  try {
    for (const effect of runtime.effects) effect()?.();
  } finally {
    if (previousWindow === undefined) delete global.window;
    else global.window = previousWindow;
  }
}
function setQueryError(key, message) {
  runtime.client
    .getQueryCache()
    .find({ queryKey: key })
    .setState({ status: 'error', error: new Error(message) });
}

test('discover contains extraction actions and navigation never starts LLM analysis', async () => {
  const tree = render();
  runEffects();
  assert.equal(find(tree, 'prompt-group').length, 1);
  assert.equal(find(tree, 'prompt-analysis').length, 0);
  assert.equal(runtime.queries.find((q) => q.queryKey[0] === 'prompt-analysis').enabled, false);
  click(tree, '查看聚类分析');
  assert.equal(runtime.store.promptTab, 'analysis');
  render();
  runEffects();
  const probe = runtime.queries.find((q) => q.queryKey[0] === 'prompt-analysis');
  await probe.queryFn();
  await settle();
  assert.deepEqual(runtime.calls, [
    {
      name: 'getPromptAnalysis',
      request: { platform: 'codex', agent: undefined, dir: undefined, cached: true },
    },
  ]);
  assert.equal(runtime.mutations.get('PromptsView:0').getCurrentResult().isIdle, true);
});

test('analysis cache survives empty, loading, and failed extraction queries', () => {
  runtime.store.promptTab = 'analysis';
  for (const state of [
    { status: 'success', data: { ...prompts, groups: [] } },
    { status: 'pending', data: undefined },
    { status: 'error', data: undefined, error: new Error('extraction unavailable') },
  ]) {
    runtime.client
      .getQueryCache()
      .find({ queryKey: ['prompts', 'codex', '', ''] })
      .setState(state);
    const tree = render();
    assert.deepEqual(find(tree, 'prompt-analysis')[0].props.analysis, cached);
    assert.equal(find(tree, 'prompt-group').length, 0);
    assert.equal(find(tree, 'input').length, 0);
    assert.doesNotMatch(content(tree), /No prompts found|Failed to load prompts|Loading prompts/);
  }
});

test('analysis explicitly shows no cache, cache loading, and cache failure', () => {
  runtime.store.promptTab = 'analysis';
  runtime.client.setQueryData(analysisKey(), null);
  assert.match(content(render()), /暂无已保存的分析/);
  const query = runtime.client.getQueryCache().find({ queryKey: analysisKey() });
  query.setState({ fetchStatus: 'fetching' });
  assert.match(content(render()), /正在读取分析缓存/);
  query.setState({ fetchStatus: 'idle' });
  setQueryError(analysisKey(), 'cache offline');
  assert.match(content(render()), /读取分析缓存失败：cache offline/);
});

test('only the explicit analysis button runs a fresh request; failure retains cached results', async () => {
  runtime.store.promptTab = 'analysis';
  runtime.analysisFailure = new Error('LLM offline');
  click(render(), '重新分析');
  const pending = render();
  assert.equal(find(pending, 'prompt-analysis').filter((n) => n.props.loading).length, 1);
  assert.deepEqual(find(pending, 'prompt-analysis').find((n) => n.props.analysis).props.analysis, cached);
  await settle();
  assert.equal(runtime.calls.length, 1);
  assert.deepEqual(runtime.calls[0].request, {
    platform: 'codex',
    agent: undefined,
    dir: undefined,
    refresh: true,
  });
  assert.deepEqual(runtime.client.getQueryData(analysisKey()), cached);
  const failed = render();
  assert.match(content(failed), /分析失败：LLM offline/);
  assert.deepEqual(find(failed, 'prompt-analysis')[0].props.analysis, cached);
  assert.equal(
    runtime.notices.some(([kind]) => kind === 'success'),
    false
  );
});

test('a slow cache probe cannot overwrite an explicit fresh analysis', async () => {
  runtime.store.promptTab = 'analysis';
  runtime.client.setQueryData(analysisKey(), null);
  let finishProbe;
  const slowProbe = new Promise((resolve) => {
    finishProbe = resolve;
  });
  runtime.api = async (name, request) => {
    assert.equal(name, 'getPromptAnalysis');
    return request.cached ? slowProbe : cached;
  };
  render();
  const probe = runtime.queries.find((q) => q.queryKey[0] === 'prompt-analysis');
  const reading = runtime.client.fetchQuery(probe).catch(() => {});
  click(render(), '开始聚类分析');
  await settle();
  finishProbe({ ...cached, overall: ['stale result'] });
  await reading;
  assert.deepEqual(runtime.client.getQueryData(analysisKey()), cached);
});

test('fresh results write to the initiating platform/agent/directory after navigation', async () => {
  let finish;
  runtime.analysisResponse = new Promise((resolve) => {
    finish = resolve;
  });
  runtime.store.promptTab = 'analysis';
  runtime.store.platform = 'openclaw';
  runtime.store.selectedAgent = 'alpha';
  runtime.store.settings = { openclaw: '/old-dir', codex: '/new-dir' };
  const oldKey = analysisKey('openclaw', 'alpha', '/old-dir');
  runtime.client.setQueryData(oldKey, null);
  click(render(), '开始聚类分析');
  await new Promise((resolve) => setImmediate(resolve));
  runtime.store.platform = 'codex';
  render();
  const result = { ...cached, platform: 'openclaw' };
  finish(result);
  await settle();
  assert.deepEqual(runtime.client.getQueryData(oldKey), result);
  assert.equal(runtime.client.getQueryData(analysisKey('codex', '', '/new-dir')), undefined);
  assert.doesNotMatch(content(render()), /分析中…|分析失败/);
});

test('keepalive views mount one form only in the active prompt subtab', () => {
  for (const tab of ['discover', 'analysis', 'installed']) {
    runtime.store.promptTab = tab;
    assert.equal(find(render(), 'library-form').length + find(render('LibraryView'), 'library-form').length, 1);
  }
  runtime.store.view = 'sessions';
  assert.equal(find(render(), 'library-form').length + find(render('LibraryView'), 'library-form').length, 0);
});

test('favorites, hidden management, and cluster saves keep their original callbacks', async () => {
  const tree = render();
  const group = find(tree, 'prompt-group')[0];
  group.props.onStarPrompt(entry);
  assert.equal(runtime.forms[0][0].content, entry.text);
  assert.equal(runtime.forms[0][0].source, 'codex');
  group.props.onHidePrompt(entry);
  await settle();
  assert.deepEqual(runtime.calls.find((call) => call.name === 'hidePrompts').request, { texts: [entry.text] });
  click(tree, '已隐藏 1 · 管理');
  assert.equal(find(render(), 'hidden-prompts')[0].props.open, true);
  runtime.store.promptTab = 'analysis';
  const analysisTree = render();
  assert.equal(find(analysisTree, 'hidden-prompts')[0].props.open, false);
  const cluster = { pattern: 'cluster-a', samples: ['sample prompt'] };
  find(analysisTree, 'prompt-analysis')[0].props.onSaveCluster(cluster);
  const form = runtime.forms[1][0];
  assert.equal(form.content, 'sample prompt');
  assert.equal(form.source, 'history');
  form.onSaved();
  assert.equal(find(render(), 'prompt-analysis')[0].props.savedPatterns.has(cluster.pattern), true);
});

test('library defaults to installed and can return to all inventory for editing and filtering', () => {
  runtime.store.promptTab = 'installed';
  const assets = [
    { name: 'codex-only', content: 'installed body', installed: { codex: true, claude: false, omp: false } },
    { name: 'omp-only', content: 'other body', installed: { codex: false, claude: false, omp: true } },
    { name: 'stock', content: 'stock body', installed: { codex: false, claude: false, omp: false } },
    { name: 'unknown', content: 'unknown body' },
  ];
  runtime.client.setQueryData(['library'], { prompts: assets });
  const cards = () => find(render('LibraryView'), 'library-card');
  const tree = render('LibraryView');
  assert.deepEqual(
    find(tree, 'library-card').map((n) => n.props.prompt.name),
    ['codex-only', 'omp-only']
  );
  assert.equal(find(tree, 'button').find((n) => content(n) === '已安装 2').props['aria-pressed'], true);
  assert.match(content(tree), /2 已安装 \/ 2 未安装/);
  click(tree, '全部库存 4');
  const inventory = render('LibraryView');
  assert.equal(find(inventory, 'button').find((n) => content(n) === '全部库存 4').props['aria-pressed'], true);
  assert.deepEqual(
    find(inventory, 'library-card').map((n) => n.props.prompt),
    assets
  );
  find(inventory, 'library-card')
    .find((n) => n.props.prompt.name === 'stock')
    .props.onEdit();
  assert.deepEqual(runtime.forms[0], [assets[2], true]);
  click(inventory, '已安装 2');
  assert.deepEqual(
    cards().map((n) => n.props.prompt.name),
    ['codex-only', 'omp-only']
  );
  click(render('LibraryView'), '未安装 2');
  assert.deepEqual(
    cards().map((n) => n.props.prompt.name),
    ['stock', 'unknown']
  );
  assert.equal(cards()[0].props.prompt, assets[2]);
  cards()[0].props.onEdit();
  assert.deepEqual(runtime.forms[1], [assets[2], true]);
  find(render('LibraryView'), 'input')[0].props.onChange({ target: { value: 'stock body' } });
  assert.deepEqual(
    cards().map((n) => n.props.prompt.name),
    ['stock']
  );
  click(render('LibraryView'), '新建 Prompt');
  assert.deepEqual(runtime.forms[2], [null, false]);
});

test('library form remains mounted during loading and fetch failure', () => {
  runtime.store.promptTab = 'installed';
  assert.equal(find(render('LibraryView'), 'library-form').length, 1);
  setQueryError(['library'], 'library offline');
  const tree = render('LibraryView');
  assert.match(content(tree), /library offline/);
  assert.equal(find(tree, 'library-form').length, 1);
  click(tree, '新建 Prompt');
  assert.deepEqual(runtime.forms[0], [null, false]);
});
