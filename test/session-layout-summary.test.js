const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { before, beforeEach, describe, it } = require('node:test');
const { build } = require('../frontend/node_modules/esbuild');
const React = require('../frontend/node_modules/react');

const frontend = path.join(__dirname, '..', 'frontend');
let ui;
before(async () => {
  const compiled = await build({
    absWorkingDir: frontend,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { SessionSummary } from './src/views/sessions/SessionSummary';
        import { SessionHeader } from './src/views/sessions/SessionHeader';
        import { HeaderActions } from './src/views/sessions/HeaderActions';
        export { setFixture } from 'layout-fixture';
        export { SessionSummary };
        export function render(component, props) {
          let tree;
          function Capture() {
            tree = ({ summary: SessionSummary, header: SessionHeader, actions: HeaderActions })[component](props);
            return tree;
          }
          const html = renderToStaticMarkup(createElement(Capture));
          return { html, tree };
        }
      `,
      resolveDir: frontend,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    external: ['react', 'react-dom/server', 'react/jsx-runtime'],
    define: { 'import.meta.env': '{}' },
    plugins: [
      {
        name: 'layout-fixtures',
        setup(builder) {
          builder.onResolve(
            { filter: /^(layout-fixture|@\/store|\.\/queries|@\/api\/client|@\/views\/trace\/ChildAgentsSection)$/ },
            () => ({ path: 'layout-fixture', namespace: 'layout-fixture' })
          );
          builder.onLoad({ filter: /.*/, namespace: 'layout-fixture' }, () => ({
            contents: `
            import { createElement } from 'react';
            let fixture = {};
            export const setFixture = next => { fixture = next; };
            export const useAppStore = select => select(fixture);
            export const useSessionViewSelectors = () => ({
              platform: fixture.platform, sessionId: fixture.selectedSessionId, settings: {}, agent: ''
            });
            export const useSessionSummaries = () => ({ data: fixture.summaries });
            export const dirForPlatform = () => undefined;
            export const ChildAgentsSection = () => createElement('div', { 'data-testid': 'child-agents' }, 'child actions');
            export const openSession = () => { throw new Error('No native calls during render'); };
            export const getOtlp = () => { throw new Error('No export calls during render'); };
            export const exportUrl = () => '';
          `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const filename = path.join(frontend, 'session-layout-summary-test.cjs');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(frontend);
  loaded._compile(compiled.outputFiles[0].text, filename);
  ui = loaded.exports;
});

const selected = {
  id: 'session-1',
  title: '排查任务耗时',
  timestamp: '2026-11-25T01:00:00Z',
  lastActivity: '2026-11-25T01:01:00Z',
  userCount: 2,
  assistantCount: 3,
  model: 'provider/full-model-name',
  projectName: 'AgentXRay',
  projectPath: '/Users/test/projects/very-long-directory/AgentXRay',
  file: '/Users/test/logs/session-1.jsonl',
  archived: true,
};
const detail = {
  session: { id: 'session-1', dataSource: 'jsonl', sourcePath: selected.file, contentAvailable: false },
  messages: [],
  stats: {
    userCount: 2,
    assistantCount: 3,
    toolCallCount: 4,
    toolResultCount: 4,
    errorCount: 1,
    spawnCount: 1,
    toolNames: { Read: 3 },
    skillNames: { review: 1 },
    skillFileReads: { 'review/check.md': 1 },
    mcpServers: { github: 2 },
    totalRetryTools: 1,
    totalRetryAttempts: 2,
  },
  contextUsage: { used: 1000, limit: 10000 },
};
const timing = {
  totalDurationMs: 60000,
  totalToolDurationMs: 15000,
  slowestStep: { deltaMs: 12000, label: '检查工具', anchorId: 'tool-1' },
};
beforeEach(() => ui.setFixture({ platform: 'codex', selectedSessionId: 'session-1', summaries: [selected] }));

function summary(overrides = {}) {
  return ui.render('summary', {
    detail,
    timing,
    msgFilter: null,
    setMsgFilter: () => {},
    onRetryJump: () => {},
    onScrollToMessage: () => {},
    ...overrides,
  });
}
function elements(tree) {
  const found = [];
  function visit(node) {
    if (!React.isValidElement(node)) return;
    found.push(node);
    React.Children.forEach(node.props.children, visit);
  }
  visit(tree);
  return found;
}
function find(tree, predicate) {
  const node = elements(tree).find(predicate);
  assert.ok(node, 'Expected control to exist');
  return node;
}

// Preserve component hook state between event-driven renders without a DOM.
// Child components remain React elements, and effects are not mounted here.
function interactiveSummary(detailOverride) {
  const slots = [];
  const dispatcher = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED.ReactCurrentDispatcher;
  return () => {
    let cursor = 0;
    const previous = dispatcher.current;
    dispatcher.current = {
      useState(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
        return [
          slots[index],
          (value) => {
            slots[index] = typeof value === 'function' ? value(slots[index]) : value;
          },
        ];
      },
      useRef(initial) {
        const index = cursor++;
        if (!(index in slots)) slots[index] = { current: initial };
        return slots[index];
      },
      useMemo: (factory) => factory(),
      useEffect: () => {},
    };
    try {
      return ui.SessionSummary({ detail: detailOverride, timing, msgFilter: null });
    } finally {
      dispatcher.current = previous;
    }
  };
}

function pathButtons(tree) {
  return elements(tree).filter((node) => node.type === 'button' && node.props.title?.startsWith('点击复制本地路径'));
}

function copiedButtons(tree) {
  return pathButtons(tree).filter((button) => elements(button).some((node) => node.props.children === '已复制'));
}

describe('sidebar SessionSummary', () => {
  it('keeps distinct files with matching basenames and preserves basename-only metadata', () => {
    const { tree, html } = summary({
      detail: {
        ...detail,
        session: {
          ...detail.session,
          trajectoryPath: '/Users/test/trajectory/session-1.jsonl',
        },
      },
    });
    assert.equal(pathButtons(tree).length, 2);
    assert.match(html, /执行轨迹文件/);
    ui.setFixture({
      platform: 'codex',
      selectedSessionId: 'session-1',
      summaries: [{ ...selected, file: 'state.db' }],
    });
    const standalone = summary({ detail: { ...detail, session: { id: 'session-1' } } });
    assert.equal(pathButtons(standalone.tree).length, 1);
    assert.match(standalone.html, /文件名/);
    assert.match(standalone.html, /state.db/);
  });

  it('marks only the copied path, keeps its text, and resets the timer on the next copy', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const writes = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (value) => {
            writes.push(value);
          },
        },
      },
    });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else delete globalThis.navigator;
    });
    const trajectory = '/Users/test/trajectory/session-1.jsonl';
    const render = interactiveSummary({ ...detail, session: { ...detail.session, trajectoryPath: trajectory } });
    await pathButtons(render())[0].props.onClick();
    assert.equal(copiedButtons(render()).length, 1);
    assert.equal(copiedButtons(render())[0].props.children[0], selected.file);
    t.mock.timers.tick(1000);
    await pathButtons(render())[1].props.onClick();
    assert.deepEqual(writes, [selected.file, trajectory]);
    assert.equal(copiedButtons(render()).length, 1);
    assert.equal(copiedButtons(render())[0].props.children[0], trajectory);
    t.mock.timers.tick(500);
    assert.equal(copiedButtons(render()).length, 1, 'the first copy timer cannot clear the second badge');
    t.mock.timers.tick(1000);
    assert.equal(copiedButtons(render()).length, 0);
  });

  it('does not repeat a filename already represented by the full session path', () => {
    ui.setFixture({
      platform: 'codex',
      selectedSessionId: 'session-1',
      summaries: [{ ...selected, file: 'session-1.jsonl', filePath: selected.file }],
    });
    const { html } = summary();
    assert.equal((html.match(/title="点击复制本地路径：/g) || []).length, 1);
    assert.match(html, /完整路径/);
  });

  it('shows metadata and statistics immediately without duplicating the title or actions', () => {
    const { html } = summary();
    for (const text of [
      'Codex',
      selected.model,
      selected.projectPath,
      selected.file,
      '会话 ID：session-1',
      '来源：jsonl',
      '开始时间',
      '最近活动',
      '时长',
      '已归档',
      '本地未保留正文',
      'summary-body',
      'User: 2',
      '助手记录：3',
      '助手回复：0',
      '对话消息：5',
      '工具调用：4',
      'Errors: 1',
      'Spawns: 1',
      'Read ×3',
      'review ×1',
      'review/check.md ×1',
      'github ×2',
      'context-usage',
      'child-agents',
    ]) {
      assert.ok(html.includes(text), `Missing ${text}`);
    }
    assert.match(html, /当前会话有 0 条最终回复/);
    assert.doesNotMatch(html, /<h2|排查任务耗时|header-actions|header-open-menu|summary-toggle/);
    assert.doesNotMatch(html, /sm:grid-cols-2 xl:grid-cols-3/);
    const paths = elements(summary().tree).filter(
      (node) => node.type === 'button' && node.props.title?.startsWith('点击复制本地路径')
    );
    assert.equal(paths.length, 1, 'deduplicates identical local paths');
    assert.ok(paths[0].props.className.includes('break-all'));
    assert.ok(!paths[0].props.className.includes('truncate'));
  });

  it('labels loaded reasoning separately from the global transcript total', () => {
    const { html } = summary({
      detail: {
        ...detail,
        messages: [{ role: 'reasoning', content: [], timestamp: null }],
        messagePage: { total: 100, loadedCount: 1, start: 99, end: 100, hasMoreBefore: true },
      },
    });
    assert.ok(html.includes('已加载推理：1'));
    assert.ok(html.includes('时间线记录：100'));
    assert.ok(html.includes('已加载 1 / 100 条'));
  });

  it('does not resurrect stale top tools when the detail reports zero tools', () => {
    ui.setFixture({
      platform: 'codex',
      selectedSessionId: 'session-1',
      summaries: [
        {
          ...selected,
          toolCallCount: 99,
          topTools: [{ name: 'StaleTool', count: 99 }],
        },
      ],
    });
    const { html } = summary({
      detail: {
        ...detail,
        stats: {
          ...detail.stats,
          toolCallCount: 0,
          toolNames: {},
        },
      },
    });
    assert.ok(html.includes('工具调用：0'));
    assert.ok(!html.includes('StaleTool'));
  });

  it('preserves filters, retry navigation and the slowest-turn target', () => {
    const calls = [];
    const { tree } = summary({
      msgFilter: 'toolCall',
      setMsgFilter: (value) => calls.push(value),
      onRetryJump: () => calls.push('retry'),
      onScrollToMessage: (id) => calls.push(id),
    });
    for (const title of [
      'Click to show only user messages',
      '按助手记录筛选；包含执行过程中的中间进度和最终回复',
      'Click to show only tool calls',
      'Click to show only tool results',
      'Click to show only error tool results',
      'Click to show only spawn calls',
    ]) {
      find(tree, (node) => node.props.title === title).props.onClick();
    }
    assert.equal(find(tree, (node) => node.props.title === 'Click to show only tool calls').props.active, true);
    find(tree, (node) => node.props['data-testid'] === 'retry-jump').props.onClick();
    find(tree, (node) => node.props.title?.startsWith('跳转到耗时最长')).props.onClick();
    assert.deepEqual(calls, ['user', 'assistant', 'toolCall', 'toolResult', 'error', 'spawn', 'retry', 'tool-1']);
  });

  it('falls back to detail metadata when the summary is not loaded', () => {
    ui.setFixture({ platform: 'claude-code', selectedSessionId: 'session-1', summaries: [] });
    const { html } = summary({
      detail: {
        ...detail,
        session: {
          id: 'session-1',
          cwd: '/project/detail-only',
          model: 'full/detail-model',
          timestamp: selected.timestamp,
        },
      },
    });
    for (const text of ['Claude Code', '/project/detail-only', 'full/detail-model', 'User: 2', '助手记录：3']) {
      assert.ok(html.includes(text), text);
    }
    assert.doesNotMatch(html, /Invalid Date|undefined|NaN/);
  });
});

describe('compact SessionHeader and actions', () => {
  it('renders one bounded title row with actions and no overview metadata', () => {
    const { html, tree } = ui.render('header', { detail });
    assert.match(html, /排查任务耗时/);
    assert.doesNotMatch(html, /header-open-menu/);
    assert.match(html, /header-more-menu/);
    assert.doesNotMatch(html, /summary-body|context-usage|最近活动|full-model-name/);
    assert.ok(tree.props.className.includes('h-11'));
    assert.ok(find(tree, (node) => node.type === 'h2').props.className.includes('truncate'));
  });

  it('falls back to the detail ID and then the selected ID while escaping titles', () => {
    ui.setFixture({ platform: 'codex', selectedSessionId: 'selected-id', summaries: [] });
    assert.match(ui.render('header', { detail }).html, />session-1<\/h2>/);
    assert.match(ui.render('header', { detail: { session: {}, messages: [] } }).html, />selected-id<\/h2>/);
    ui.setFixture({
      platform: 'codex',
      selectedSessionId: 'session-1',
      summaries: [{ ...selected, title: '<script>bad()</script>' }],
    });
    const { html } = ui.render('header', { detail });
    assert.ok(html.includes('&lt;script&gt;'));
    assert.ok(!html.includes('<script>'));
  });

  it('retains open/locate/resume and exports, with reading and summary toggles removed', () => {
    const { tree } = ui.render('actions', { detail });
    const more = find(tree, (node) => node.props.testId === 'header-more-menu');
    const ids = elements(more.props.children(() => {}))
      .map((node) => node.props.testId)
      .filter(Boolean);
    assert.deepEqual(ids, [
      'open-btn',
      'locate-btn',
      'resume-btn',
      'export-markdown',
      'export-html',
      'export-json',
      'export-clipboard',
      'export-otlp',
    ]);
    assert.ok(!ids.includes('summary-toggle'));
    assert.ok(!ids.includes('msg-order-toggle'));
  });
});
