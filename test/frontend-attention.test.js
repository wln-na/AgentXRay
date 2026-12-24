const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const esbuild = require(path.join(__dirname, '..', 'frontend', 'node_modules', 'esbuild'));

const root = path.join(__dirname, '..');

async function loadAttention(mocks) {
  const result = await esbuild.build({
    absWorkingDir: path.join(root, 'frontend'),
    bundle: true,
    entryPoints: [path.join(root, 'frontend', 'src', 'views', 'attention', 'attention.ts')],
    format: 'cjs',
    platform: 'node',
    write: false,
    plugins: [
      {
        name: 'attention-test-mocks',
        setup(build) {
          for (const [specifier, contents] of Object.entries(mocks)) {
            const filter = new RegExp(`^${specifier.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}$`);
            build.onResolve({ filter }, () => ({ path: specifier, namespace: 'attention-test-mock' }));
            build.onLoad({ filter, namespace: 'attention-test-mock' }, () => ({ contents, loader: 'js' }));
          }
        },
      },
    ],
  });
  const file = path.join(os.tmpdir(), `agentxray-attention-${process.pid}-${Date.now()}.cjs`);
  fs.writeFileSync(file, result.outputFiles[0].text);
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(result.outputFiles[0].text, file);
  return loaded.exports;
}

test('attention optimization uses read-only context and does not send', async () => {
  const calls = [];
  const attention = await loadAttention({
    '@/api/client': `
      exports.getAttention = () => Promise.resolve({ items: [] });
      exports.archiveSession = (...args) => Promise.resolve({ action: 'archive', args });
      exports.restoreSession = (...args) => Promise.resolve({ action: 'restore', args });
      exports.deleteSession = (...args) => Promise.resolve({ action: 'delete', args });
      exports.getAttentionTargetContext = () => Promise.resolve({});
      exports.getWorkItems = () => Promise.resolve({ items: [], snapshot_version: 'snapshot' });
      exports.optimizeAttentionPrompt = (payload) => { globalThis.__optimizeInput = payload; return Promise.resolve({ rewrite: 'optimized', rationale: 'clearer', status: 'ready', questions: [], context_used: true }); };
      exports.createAttentionIntervention = () => { throw new Error('send must not happen during optimize'); };
    `,
    '@/store': 'exports.useAppStore = { getState: () => ({}) };',
    '@/views/sessions/queries': 'exports.sessionsListOptions = () => ({});',
    sonner: 'exports.toast = { error() {} };',
  });
  const context = {
    target: { platform: 'codex', title: 'Task', session_id: 'session-1' },
    current_state: 'waiting',
    completed: ['inspect'],
    pending: ['fix'],
    blockers: [],
    recommended_action: 'continue',
  };
  const result = await attention.optimizeAttentionPrompt(context, '请继续处理');
  assert.equal(result.rewrite, 'optimized');
  assert.equal(globalThis.__optimizeInput.request, '请继续处理');
  assert.equal(globalThis.__optimizeInput.context.target.session_id, 'session-1');
  assert.equal(globalThis.__optimizeInput.text, undefined);
  assert.equal(calls.length, 0);
});

test('Work Item lifecycle helper targets the referenced platform session', async () => {
  const calls = [];
  const attention = await loadAttention({
    '@/api/client': `
      exports.getAttention = () => Promise.resolve({ items: [] });
      exports.getAttentionTargetContext = () => Promise.resolve({});
      exports.getWorkItems = () => Promise.resolve({ items: [], snapshot_version: 'snapshot' });
      exports.optimizeAttentionPrompt = () => Promise.resolve({ rewrite: 'optimized', rationale: null, status: 'ready', questions: [], context_used: false });
      exports.createAttentionIntervention = () => Promise.reject(new Error('not used'));
      exports.archiveSession = (...args) => { globalThis.__lifecycleCalls.push(['archive', args]); return Promise.resolve({}); };
      exports.restoreSession = (...args) => { globalThis.__lifecycleCalls.push(['restore', args]); return Promise.resolve({}); };
      exports.deleteSession = (...args) => { globalThis.__lifecycleCalls.push(['delete', args]); return Promise.resolve({}); };
    `,
    '@/store': 'exports.useAppStore = { getState: () => ({}) };',
    '@/views/sessions/queries': 'exports.sessionsListOptions = () => ({});',
    sonner: 'exports.toast = { error() {} };',
  });
  globalThis.__lifecycleCalls = calls;
  const ref = { platform: 'claude-code', agent: null, session_id: 'session-2' };
  await attention.sessionLifecycleAction('archive', ref, 'archive reason');
  await attention.sessionLifecycleAction('restore', ref, 'restore reason');
  await attention.sessionLifecycleAction('delete', ref, 'delete reason');
  assert.deepEqual(
    calls.map(([action, args]) => [action, args[0], args[1]]),
    [
      ['archive', 'claude-code', 'session-2'],
      ['restore', 'claude-code', 'session-2'],
      ['delete', 'claude-code', 'session-2'],
    ]
  );
});

test('opening a Work Item session remembers it for the session Tasks tab', async () => {
  const calls = [];
  const state = {
    platform: 'codex',
    selectedAgent: '',
    settings: {},
    setPlatform: (value) => calls.push(['platform', value]),
    setSelectedAgent: (value) => calls.push(['agent', value]),
    setView: (value) => calls.push(['view', value]),
    setViewingChildAgent: (value) => calls.push(['child', value]),
    setSelectedSessionId: (value) => calls.push(['session', value]),
    setSelectedWorkItemId: (value) => calls.push(['work-item', value]),
    requestScrollToMessage: (value) => calls.push(['scroll', value]),
  };
  const attention = await loadAttention({
    '@/api/client': `
      exports.getAttention = () => Promise.resolve({ items: [] });
      exports.getAttentionTargetContext = () => Promise.resolve({});
      exports.getWorkItems = () => Promise.resolve({ items: [], snapshot_version: 'snapshot' });
      exports.optimizeAttentionPrompt = () => Promise.resolve({});
      exports.createAttentionIntervention = () => Promise.reject(new Error('not used'));
      exports.archiveSession = exports.restoreSession = exports.deleteSession = () => Promise.resolve({});
    `,
    '@/store': 'exports.useAppStore = { getState: () => globalThis.__openAttentionState };',
    '@/views/sessions/queries': 'exports.sessionsListOptions = () => ({});',
    sonner: 'exports.toast = { error() {} };',
  });
  globalThis.__openAttentionState = state;
  const queryClient = { fetchQuery: async () => ({ sessions: [{ id: 'session-1' }] }) };
  await attention.openAttentionSession(
    queryClient,
    { evidence: [] },
    { platform: 'codex', agent: null, session_id: 'session-1' },
    null,
    'work-item-1'
  );
  delete globalThis.__openAttentionState;
  assert.deepEqual(
    calls.filter(([kind]) => kind === 'session' || kind === 'work-item'),
    [
      ['session', 'session-1'],
      ['work-item', 'work-item-1'],
    ]
  );
});

test('Attention UI exposes Work Item selection, lifecycle, merge and split controls', () => {
  const source = fs.readFileSync(path.join(root, 'frontend', 'src', 'views', 'attention', 'AttentionView.tsx'), 'utf8');
  for (const marker of [
    'data-testid="work-item-select"',
    'data-testid="work-item-merge"',
    'data-testid="work-item-split"',
    'data-testid="work-item-archive-session"',
    'data-testid="work-item-restore-session"',
    'data-testid="work-item-delete-session"',
    'data-testid="work-item-history-toggle"',
    'data-testid="work-item-history"',
    'data-testid="work-item-history-failure"',
    'data-testid="work-item-history-decision-next"',
    'data-testid="work-item-history-turn-next"',
    'data-testid="work-item-notification-toggle"',
    'data-testid="work-item-notification-settings-toggle"',
    'data-testid="work-item-notification-settings"',
    'data-testid="work-item-notification-settings-save"',
    'data-testid="work-item-mute-toggle"',
    "event.type === 'notification_settings_updated'",
    'async function saveQuietHours()',
    'async function toggleWorkItemMute(',
    "new Notification('AgentXRay 自动推进失败'",
    'Notification.requestPermission()',
    'window.location.assign(workItemDeepLink(event.work_item_id))',
    'data-focused={focused || undefined}',
    "new EventSource('/api/work-items/events')",
    'toast.error(`Work Item 自动推进失败',
  ]) {
    assert.equal(source.includes(marker), true, marker);
  }
});

test('Attention UI exposes the unified Todo entry and keeps interventions secondary', () => {
  const source = fs.readFileSync(path.join(root, 'frontend', 'src', 'views', 'attention', 'AttentionView.tsx'), 'utf8');
  const action = fs.readFileSync(path.join(root, 'frontend', 'src', 'views', 'action', 'ActionView.tsx'), 'utf8');
  assert.match(source, /<h2[^>]*>待办事项<\/h2>/);
  assert.match(source, /data-testid="todo-main-list"/);
  assert.match(source, /data-testid=\{`todo-group-\$\{group\.id\}`\}/);
  assert.match(source, /data-testid="intervention-secondary-entry"/);
  assert.match(source, /data-testid="todo-analysis-meta"/);
  assert.match(source, /data-testid="todo-board"/);
  assert.match(source, /data-testid="todo-card-open"/);
  assert.doesNotMatch(action, /需要关注/);
  assert.doesNotMatch(action, /未完成任务/);
  assert.doesNotMatch(action, /介入记录/);
});

test('attention deep links select the target Work Item', () => {
  const source = fs.readFileSync(path.join(root, 'frontend', 'src', 'App.tsx'), 'utf8');
  assert.equal(source.includes("params.get('work_item_id')"), true);
  assert.equal(source.includes("setView('attention')"), true);
});

test('board navigation opens the session Tasks tab with the selected Work Item', () => {
  const sessions = fs.readFileSync(path.join(root, 'frontend', 'src', 'views', 'sessions', 'SessionsView.tsx'), 'utf8');
  const store = fs.readFileSync(path.join(root, 'frontend', 'src', 'store.ts'), 'utf8');
  const attention = fs.readFileSync(path.join(root, 'frontend', 'src', 'views', 'attention', 'attention.ts'), 'utf8');
  assert.match(sessions, /selectedWorkItemId/);
  assert.match(sessions, /setSidebarPreference\(true\)/);
  assert.match(sessions, /setSidebarTab\('tasks'\)/);
  assert.match(sessions, /<WorkItemDetailPanel/);
  assert.match(sessions, /\{!selectedWorkItemId \? \(\s*<TaskPanel/);
  assert.match(store, /setSelectedWorkItemId/);
  assert.match(attention, /setSelectedWorkItemId\(workItemId\)/);
});

test('session task progress keeps actionable rows and omits model and segmentation noise', () => {
  const source = fs.readFileSync(path.join(root, 'frontend', 'src', 'views', 'sessions', 'TaskPanel.tsx'), 'utf8');
  assert.match(source, /任务进度/);
  assert.match(source, /line-clamp-2/);
  assert.doesNotMatch(source, /分段依据|LLM 归类|模型分析：|describeLlmModel|formatDurationCompact/);
});

test.describe('Todo rendering and section transitions', () => {
  const React = require('../frontend/node_modules/react');
  let AttentionView;
  let WorkItemDetailPanel;
  let runtime;

  test.before(async () => {
    const mocks = {
      react: `
        exports.useState = initial => globalThis.__attentionUiFixture.useState(initial);
        exports.useEffect = (fn, deps) => globalThis.__attentionUiFixture.useEffect(fn, deps);
        exports.useMemo = fn => fn();
        exports.useCallback = fn => fn;
        exports.useRef = value => ({ current: value });
      `,
      '@tanstack/react-query': `
        exports.useQuery = () => ({ data: undefined });
        exports.useQueries = () => [];
        exports.useQueryClient = () => ({});
      `,
      './attention': `
        exports.useWorkItems = () => globalThis.__attentionUiFixture.query;
        exports.openAttentionSession = (...args) => { globalThis.__attentionUiFixture.openCalls.push(args); };
        exports.createAttentionHandoff = exports.loadAttentionTarget = exports.optimizeAttentionPrompt =
          exports.sessionLifecycleAction = () => {};
      `,
      '@/api/client': `
        exports.getAttentionInterventionStatus = exports.getWorkItemHistory =
          exports.getWorkItemNotificationSettings = exports.mergeWorkItems =
          exports.sendAttentionIntervention = exports.splitWorkItem =
          exports.updateWorkItemNotificationSettings = () => {};
      `,
      '@/lib/pure': 'exports.parseTimestampMs = () => 0;',
      '@/lib/utils': 'exports.cn = (...values) => values.filter(Boolean).join(" ");',
      '@/views/sessions/sessionStatus': 'exports.formatRelativeTime = () => "";',
      './MemoryArchivePanel': 'exports.MemoryArchivePanel = () => null;',
      'lucide-react': `
        exports.AlertTriangle = exports.CircleHelp = exports.ExternalLink =
          exports.Inbox = exports.RefreshCw = "icon";
      `,
      sonner: 'exports.toast = { error() {} };',
    };
    const result = await esbuild.build({
      absWorkingDir: path.join(root, 'frontend'),
      entryPoints: [path.join(root, 'frontend/src/views/attention/AttentionView.tsx')],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      jsx: 'automatic',
      external: ['react/jsx-runtime'],
      plugins: [
        {
          name: 'todo-render-fixture',
          setup(build) {
            build.onResolve({ filter: /.*/ }, ({ path: specifier }) =>
              Object.hasOwn(mocks, specifier) ? { path: specifier, namespace: 'todo-fixture' } : undefined
            );
            build.onLoad({ filter: /.*/, namespace: 'todo-fixture' }, ({ path: specifier }) => ({
              contents: mocks[specifier],
            }));
          },
        },
      ],
    });
    const filename = path.join(root, 'frontend', 'todo-render-test.cjs');
    const loaded = new Module(filename, module);
    loaded.paths = Module._nodeModulePaths(path.dirname(filename));
    loaded._compile(result.outputFiles[0].text, filename);
    AttentionView = loaded.exports.AttentionView;
    WorkItemDetailPanel = loaded.exports.WorkItemDetailPanel;
  });

  test.beforeEach((t) => {
    runtime = {
      slots: [],
      cursor: 0,
      effects: [],
      openCalls: [],
      query: { items: [], snapshotVersion: 'snapshot', isLoading: false, isFetching: false, error: null },
      useState(initial) {
        const index = this.cursor++;
        if (!(index in this.slots)) this.slots[index] = typeof initial === 'function' ? initial() : initial;
        return [
          this.slots[index],
          (next) => {
            this.slots[index] = typeof next === 'function' ? next(this.slots[index]) : next;
          },
        ];
      },
      useEffect(fn, deps) {
        const index = this.cursor++;
        const previous = this.slots[index];
        if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) this.effects.push(fn);
        this.slots[index] = deps;
      },
    };
    for (const [key, value] of Object.entries({
      __attentionUiFixture: runtime,
      window: { location: { search: '' }, setTimeout: () => 0, clearTimeout() {} },
      sessionStorage: { getItem: () => '[]', setItem() {} },
      EventSource: undefined,
    })) {
      const previous = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
      t.after(() => (previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]));
    }
  });

  function render(section = 'all') {
    runtime.cursor = 0;
    runtime.effects = [];
    const tree = AttentionView({ section });
    for (const effect of runtime.effects) effect();
    return tree;
  }

  function nodes(node) {
    return React.isValidElement(node) ? [node, ...React.Children.toArray(node.props.children).flatMap(nodes)] : [];
  }

  function content(node) {
    if (node == null || typeof node === 'boolean') return '';
    return React.isValidElement(node)
      ? React.Children.toArray(node.props.children).map(content).join('')
      : String(node);
  }

  function item() {
    return {
      work_item_id: 'present',
      kind: 'unfinished_task',
      progress: 'running',
      lifecycle: 'active',
      priority: 'medium',
      priority_score: 10,
      confidence: 'high',
      title: '补测试',
      reason: '尚未完成',
      session_refs: [],
      last_activity: null,
    };
  }

  test('distinguishes empty data from filtered results and clears filters', () => {
    assert.match(content(render()), /当前没有待办事项/);
    runtime.query.items = [item()];
    const tree = render();
    nodes(tree)
      .find((node) => node.type === 'select')
      .props.onChange({ target: { value: 'blocked' } });
    const filtered = render();
    assert.match(content(filtered), /没有符合当前筛选条件/);
    assert.doesNotMatch(content(filtered), /当前没有待办事项/);
    nodes(filtered)
      .find((node) => node.type === 'button' && content(node) === '清除筛选')
      .props.onClick();
    assert.ok(nodes(render()).some((node) => node.props.item?.work_item_id === 'present'));
  });

  test('renders a five-column board and opens work items directly into their session', () => {
    runtime.query.items = [
      {
        ...item(),
        session_refs: [
          {
            platform: 'codex',
            session_id: 'session-1',
            title: '关联会话',
            cwd: null,
            project_path: null,
            lifecycle: 'active',
            operable: true,
            evidence: [],
          },
          {
            platform: 'codex',
            session_id: 'session-2',
            title: '另一个关联会话',
            cwd: null,
            project_path: null,
            lifecycle: 'active',
            operable: true,
            evidence: [],
          },
        ],
      },
    ];
    const tree = render();
    const groupNodes = nodes(tree).filter((node) => String(node.props['data-testid'] || '').startsWith('todo-group-'));
    assert.equal(groupNodes.length, 5);
    assert.ok(nodes(tree).some((node) => node.props['data-testid'] === 'todo-board'));
    assert.match(content(tree), /待办池/);
    assert.match(content(tree), /需要我处理/);
    assert.doesNotMatch(content(tree), /查看依据/);
    const card = nodes(tree).find((node) => node.props.item?.work_item_id === 'present');
    card.props.onOpen();
    assert.equal(runtime.openCalls.length, 1);
    assert.equal(runtime.openCalls[0][4], 'present');
  });

  test('session tasks panel exposes the linked Work Item evidence, recommendation and actions', () => {
    runtime.query.items = [
      {
        ...item(),
        lifecycle: 'active',
        operable: true,
        confidence: 'high',
        progress: 'waiting_user',
        project_path: '/Users/example/private/project',
        evidence: [{ type: 'message', label: '证据消息', value: 'quoted evidence', source: 'log', inferred: false }],
        session_refs: [
          {
            platform: 'codex',
            session_id: 'session-1',
            title: '关联会话',
            cwd: null,
            project_path: null,
            lifecycle: 'active',
            operable: true,
            evidence: [],
          },
          {
            platform: 'codex',
            session_id: 'session-2',
            title: '另一个关联会话',
            cwd: null,
            project_path: null,
            lifecycle: 'active',
            operable: true,
            evidence: [],
          },
        ],
        recommended_action: '继续验证并补充测试',
        priority_reasons: ['证据置信度高'],
        completed: [],
        pending: [],
        blockers: [],
        task_refs: [],
        task_analysis: {
          method: 'llm',
          model: 'deepseek-v4.1-flash',
          total: 1,
          completed: 0,
          trustworthy: false,
          generated_at: '2026-12-02T00:00:00Z',
        },
      },
    ];
    const tree = WorkItemDetailPanel({
      workItemId: 'present',
      currentPlatform: 'codex',
      currentSessionId: 'session-1',
      onJump() {},
      onBack() {},
    });
    assert.match(content(tree), /关联待办/);
    const detailCard = nodes(tree).find((node) => node.props.item?.work_item_id === 'present');
    runtime.slots = [];
    runtime.cursor = 0;
    const detail = detailCard.type(detailCard.props);
    assert.match(content(detail), /继续验证并补充测试/);
    assert.match(content(detail), /需要你/);
    assert.doesNotMatch(
      content(detail),
      /waiting_user|低置信度分析|高置信度|优先级|Claude Code|codex|susan-private|\/Users\/example\/private\/project/
    );
    assert.ok(nodes(detail).some((node) => node.props['data-testid'] === 'attention-evidence'));
    assert.ok(nodes(detail).some((node) => node.props['data-testid'] === 'attention-start-intervention'));
    assert.ok(nodes(detail).some((node) => node.props['data-testid'] === 'work-item-split'));
    assert.ok(nodes(detail).some((node) => node.props['data-testid'] === 'work-item-mute-toggle'));
  });

  test('failed refresh keeps cached rows and explains staleness, including an empty cache', () => {
    runtime.query.items = [item()];
    runtime.query.error = new Error('offline');
    const tree = render();
    assert.match(content(tree), /加载待办事项失败：offline/);
    assert.match(content(tree), /可能已过期/);
    assert.ok(nodes(tree).some((node) => node.props.item?.work_item_id === 'present'));
    runtime.query.items = [];
    assert.match(content(render()), /可能已过期/);
    runtime.query.snapshotVersion = '';
    assert.doesNotMatch(content(render()), /可能已过期|当前没有待办事项/);
  });

  test('missing focus is reported only after successful loading and ignores local filtering', () => {
    window.location.search = '?work_item_id=present';
    runtime.query.isLoading = true;
    assert.doesNotMatch(content(render()), /未找到链接指向/);
    runtime.query.isLoading = false;
    runtime.query.isFetching = true;
    assert.doesNotMatch(content(render()), /未找到链接指向/);
    runtime.query.isFetching = false;
    runtime.query.error = new Error('offline');
    assert.doesNotMatch(content(render()), /未找到链接指向/);
    runtime.query.error = null;
    assert.match(content(render()), /未找到链接指向的待办事项/);
    runtime.query.items = [item()];
    const tree = render();
    nodes(tree)
      .find((node) => node.type === 'select')
      .props.onChange({ target: { value: 'blocked' } });
    assert.doesNotMatch(content(render()), /未找到链接指向/);
  });

  test('section changes open records without overriding a later manual collapse', () => {
    const records = (tree) => nodes(tree).find((node) => node.props['data-testid'] === 'intervention-secondary-entry');
    assert.equal(records(render()).props.open, false);
    render('interventions');
    assert.equal(records(render('interventions')).props.open, true);
    records(render('interventions')).props.onToggle({ currentTarget: { open: false } });
    assert.equal(records(render('interventions')).props.open, false);
  });

  test('analysis metadata uses Chinese labels and retains the analysis timestamp', () => {
    runtime.query.items = [item()];
    const card = nodes(render()).find((node) => node.props.item);
    for (const [method, label] of [
      ['llm', '模型分析'],
      ['heuristic', '本地切分'],
      ['none', '无内容'],
      ['custom', 'custom'],
    ]) {
      runtime.slots = [];
      runtime.cursor = 0;
      const tree = card.type({
        ...card.props,
        item: {
          ...item(),
          task_analysis: {
            method,
            model: 'test-model',
            total: 2,
            completed: 1,
            trustworthy: true,
            generated_at: '2026-12-01T08:00:00Z',
          },
        },
      });
      const meta = nodes(tree).find((node) => node.props['data-testid'] === 'todo-analysis-meta');
      assert.match(content(meta), new RegExp(label));
      assert.match(content(meta), /test-model/);
      assert.equal(meta.props.title, '分析于 2026-12-01T08:00:00Z');
    }
  });
});

test('local intervention creation binds the exact preview and returns its AgentXRay record', async () => {
  const attention = await loadAttention({
    '@/api/client': `
      exports.createAttentionIntervention = (id, body) => Promise.resolve({ intervention: { attention_id: id, ...body } });
    `,
    '@/store': 'exports.useAppStore = { getState: () => ({}) };',
    '@/views/sessions/queries': 'exports.sessionsListOptions = () => ({});',
    sonner: 'exports.toast = { error() {} };',
  });
  const target = {
    platform: 'claude-code',
    agent: null,
    session_id: 'test-session',
    cwd: '/repo',
    project_path: '/repo',
    target_fingerprint: 'locked',
    snapshot: { history_hash: 'initial' },
    activity: { message_count: 3 },
  };
  const record = await attention.createAttentionHandoff({ attention_id: 'attention-1' }, target, 'request', 'approved');
  assert.ok(record.idempotency_key);
  assert.deepEqual(record, {
    attention_id: 'attention-1',
    ...target,
    user_request: 'request',
    optimized_prompt: 'approved',
    idempotency_key: record.idempotency_key,
  });
});
