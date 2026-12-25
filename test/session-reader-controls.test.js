const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { describe, it } = require('node:test');
const { buildSync } = require('../frontend/node_modules/esbuild');
const React = require('../frontend/node_modules/react');
const { renderToStaticMarkup } = require('../frontend/node_modules/react-dom/server');

const frontend = path.join(__dirname, '..', 'frontend');
const compiled = buildSync({
  absWorkingDir: frontend,
  stdin: {
    contents: `
      export { ReaderToolbar } from './src/views/sessions/ReaderToolbar';
      export { ReaderOutline } from './src/views/sessions/ReaderOutline';
      export { SessionSidebar } from './src/views/sessions/SessionSidebar';
    `,
    resolveDir: frontend,
    loader: 'tsx',
  },
  bundle: true,
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  write: false,
});
const filename = path.join(frontend, 'reader-controls-test.cjs');
const loaded = new Module(filename, module);
loaded.filename = filename;
loaded.paths = Module._nodeModulePaths(frontend);
loaded._compile(compiled.outputFiles[0].text, filename);
const { ReaderToolbar, ReaderOutline, SessionSidebar } = loaded.exports;

function elements(tree) {
  const result = [];
  function visit(node) {
    if (!React.isValidElement(node)) return;
    result.push(node);
    React.Children.forEach(node.props.children, visit);
  }
  visit(tree);
  return result;
}

function find(tree, predicate) {
  const node = elements(tree).find(predicate);
  assert.ok(node, 'Expected rendered control to exist');
  return node;
}

function labelled(tree, label) {
  return find(tree, (node) => node.props['aria-label'] === label);
}

function textContent(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(textContent).join('');
  return React.isValidElement(tree) ? textContent(tree.props.children) : '';
}

function button(tree, text) {
  return find(tree, (node) => node.type === 'button' && textContent(node) === text);
}

const noop = () => {};
function toolbar(overrides = {}) {
  return ReaderToolbar({
    mode: 'all',
    onModeChange: noop,
    query: '',
    onQueryChange: noop,
    hitIndex: 0,
    hitCount: 0,
    onPreviousHit: noop,
    onNextHit: noop,
    outlineOpen: false,
    onToggleOutline: noop,
    searchOpen: true,
    onToggleSearch: noop,
    optionsOpen: true,
    onToggleOptions: noop,
    hasMoreBefore: false,
    loadingMore: false,
    onLoadOlder: noop,
    ...overrides,
  });
}

function message(id, overrides = {}) {
  return { id, timestamp: null, toolCallId: null, ...overrides };
}

function turn(overrides = {}) {
  return {
    key: 'turn-1',
    question: message('q-1'),
    reply: message('a-1'),
    steps: [message('step-1'), message('step-2')],
    messages: [],
    title: '如何修复 foo_bar？',
    replyPreview: '检查日志并修复配置。',
    toolCount: 1,
    errorCount: 1,
    durationMs: 3000,
    partial: false,
    ...overrides,
  };
}

function outline(overrides = {}) {
  return ReaderOutline({
    turns: [turn()],
    activeTurnKey: 'turn-1',
    onJump: noop,
    hasMoreBefore: false,
    onLoadOlder: noop,
    loadingMore: false,
    onClose: noop,
    ...overrides,
  });
}

function keyEvent(key, overrides = {}) {
  return {
    key,
    shiftKey: false,
    nativeEvent: { isComposing: false },
    prevented: false,
    stopped: false,
    preventDefault() {
      this.prevented = true;
    },
    stopPropagation() {
      this.stopped = true;
    },
    ...overrides,
  };
}

describe('ReaderToolbar controlled rendering and actions', () => {
  it('keeps search and reading settings hidden until explicitly opened', () => {
    const html = renderToStaticMarkup(toolbar({ searchOpen: false, optionsOpen: false }));
    assert.doesNotMatch(html, /<input|<select|<fieldset/);
    assert.match(html, /aria-label="查找"/);
    assert.match(html, /aria-label="阅读选项"/);
    assert.doesNotMatch(html, /跳到最新/);
  });

  it('renders the loaded search scope and converts the zero-based hit index for SSR', () => {
    const html = renderToStaticMarkup(toolbar({ query: '修复', hitIndex: 1, hitCount: 3, hasMoreBefore: true }));
    assert.match(html, /查找范围：已加载内容/);
    assert.match(html, /还有更早历史未加载/);
    assert.match(html, /加载更早消息/);
    assert.match(html, />2\/3<\/output>/);
    assert.match(html, /value="修复"/);
  });

  it('delegates mode, query, hit navigation, sidebar and search actions without changing props', () => {
    const calls = [];
    const tree = toolbar({
      query: 'before',
      hitCount: 2,
      onModeChange: (value) => calls.push(value),
      onQueryChange: (value) => calls.push(value),
      onPreviousHit: () => calls.push('previous'),
      onNextHit: () => calls.push('next'),
      onToggleOutline: () => calls.push('outline'),
      onToggleSearch: () => calls.push('close-search'),
    });
    button(tree, '仅对话').props.onClick();
    find(tree, (node) => node.type === 'input').props.onChange({ target: { value: 'after' } });
    labelled(tree, '上一处').props.onClick();
    labelled(tree, '下一处').props.onClick();
    labelled(tree, '关闭查找').props.onClick();
    labelled(tree, '切换会话侧栏').props.onClick();
    assert.deepEqual(calls, ['conversation', 'after', 'previous', 'next', 'close-search', 'outline']);
    assert.equal(button(tree, '全部').props['aria-pressed'], true);
    assert.equal(find(tree, (node) => node.type === 'input').props.value, 'before');
    assert.equal(labelled(toolbar({ outlineOpen: true }), '切换会话侧栏').props['aria-expanded'], true);
  });

  it('handles Enter, Shift+Enter and Escape only on the input', () => {
    const calls = [];
    const tree = toolbar({
      query: 'query',
      hitCount: 3,
      onNextHit: () => calls.push('next'),
      onPreviousHit: () => calls.push('previous'),
      onQueryChange: (value) => calls.push(value),
    });
    const input = find(tree, (node) => node.type === 'input');
    assert.deepEqual(
      elements(tree).filter((node) => node.props.onKeyDown),
      [input]
    );
    for (const event of [keyEvent('Enter'), keyEvent('Enter', { shiftKey: true }), keyEvent('Escape')]) {
      input.props.onKeyDown(event);
      assert.equal(event.prevented, true);
      assert.equal(event.stopped, true);
    }
    assert.deepEqual(calls, ['next', 'previous', '']);
    for (const event of [
      keyEvent('Enter', { nativeEvent: { isComposing: true } }),
      keyEvent('Enter', { keyCode: 229 }),
      keyEvent('a'),
    ]) {
      input.props.onKeyDown(event);
      assert.equal(event.prevented, false);
    }
    assert.equal(calls.length, 3);
  });

  it('disables navigation for empty queries or no hits and does not navigate on Enter', () => {
    for (const props of [
      { query: '', hitCount: 4 },
      { query: '   ', hitCount: 4 },
      { query: 'absent', hitCount: 0 },
    ]) {
      const tree = toolbar({ ...props, onNextHit: () => assert.fail('Must not jump without hits') });
      assert.equal(labelled(tree, '上一处').props.disabled, true);
      assert.equal(labelled(tree, '下一处').props.disabled, true);
      assert.equal(textContent(labelled(tree, '查找命中数')), '0/0');
      find(tree, (node) => node.type === 'input').props.onKeyDown(keyEvent('Enter'));
    }
    assert.equal(textContent(labelled(toolbar({ query: 'x', hitCount: 2, hitIndex: -1 }), '查找命中数')), '0/2');
    assert.equal(textContent(labelled(toolbar({ query: 'x', hitCount: 2, hitIndex: 9 }), '查找命中数')), '2/2');
    assert.equal(labelled(toolbar(), '关闭查找').props.disabled, undefined);
  });

  it('exposes optional controlled ordering only when a change handler is provided', () => {
    assert.equal(
      elements(toolbar()).some((node) => node.type === 'select'),
      false
    );
    const calls = [];
    const tree = toolbar({ order: 'newest-first', onOrderChange: (value) => calls.push(value) });
    const select = labelled(tree, '阅读顺序');
    assert.equal(select.props.value, 'newest-first');
    select.props.onChange({ target: { value: 'oldest-first' } });
    assert.deepEqual(calls, ['oldest-first']);
    assert.equal(select.props.value, 'newest-first');
  });
});

describe('ReaderOutline', () => {
  it('SSR renders summaries, step and error counts, partial history and current turn', () => {
    const tree = outline({ turns: [turn({ partial: true }), turn({ key: 'turn-2', errorCount: 0 })] });
    const html = renderToStaticMarkup(tree);
    for (const text of [
      '如何修复 foo_bar？',
      '检查日志并修复配置。',
      '2 步',
      '1 个错误',
      '0 个错误',
      '历史不完整',
      '仅列出已加载内容',
    ]) {
      assert.ok(html.includes(text), text);
    }
    const current = elements(tree).filter((node) => node.props['aria-current'] === 'location');
    assert.equal(current.length, 1);
    assert.equal(current[0].props['data-turn-key'], 'turn-1');
    assert.ok(current[0].props.className.includes('border-primary'));
  });

  it('jumps to separate question and reply anchors including timestamp and toolCallId fallbacks', () => {
    for (const [question, reply, expected] of [
      [message('q'), message('a'), ['q', 'a']],
      [
        message(null, { timestamp: '2026-11-25T00:00:00Z' }),
        message(null, { toolCallId: 'call-1' }),
        [`ts${Date.parse('2026-11-25T00:00:00Z')}`, 'call-1'],
      ],
    ]) {
      const calls = [];
      const tree = outline({ turns: [turn({ question, reply })], onJump: (id) => calls.push(id) });
      labelled(tree, '跳到提问：如何修复 foo_bar？').props.onClick();
      labelled(tree, '跳到回复：检查日志并修复配置。').props.onClick();
      assert.deepEqual(calls, expected);
    }
  });

  it('does not invent anchors for missing messages or unanchored records', () => {
    for (const records of [
      { question: undefined, reply: undefined },
      { question: message(null), reply: message(null) },
    ]) {
      const tree = outline({
        turns: [turn({ ...records, title: '', replyPreview: '' })],
        onJump: () => assert.fail('Missing anchor'),
      });
      const jumpButtons = elements(tree).filter(
        (node) => node.type === 'button' && node.props['aria-label']?.startsWith('跳到')
      );
      assert.equal(jumpButtons.length, 2);
      for (const node of jumpButtons) {
        assert.equal(node.props.disabled, true);
        node.props.onClick();
      }
      assert.doesNotThrow(() => renderToStaticMarkup(tree));
    }
  });

  it('renders an empty state and delegates the close action', () => {
    let closed = false;
    const tree = outline({
      turns: [],
      activeTurnKey: null,
      onClose: () => {
        closed = true;
      },
    });
    assert.match(renderToStaticMarkup(tree), /暂无已加载对话/);
    labelled(tree, '关闭目录').props.onClick();
    assert.equal(closed, true);
  });

  it('keeps narrow layouts visible and contains scrolling inside the outline list', () => {
    const tree = outline();
    const navClasses = tree.props.className.split(' ');
    assert.ok(navClasses.includes('lg:w-[260px]'));
    assert.equal(
      navClasses.some((value) => /(^|:)hidden$/.test(value)),
      false
    );
    const listClasses = labelled(tree, '已加载对话轮次').props.className.split(' ');
    assert.ok(listClasses.includes('min-h-0'));
    assert.ok(listClasses.includes('overflow-y-auto'));
    assert.ok(listClasses.includes('overscroll-contain'));
  });

  it('escapes user-controlled summaries during SSR', () => {
    const html = renderToStaticMarkup(outline({ turns: [turn({ title: '<script>bad()</script>' })] }));
    assert.equal(html.includes('<script>'), false);
    assert.ok(html.includes('&lt;script&gt;'));
  });
});

describe('loaded history entry points', () => {
  for (const [name, render] of [
    ['toolbar', toolbar],
    ['outline', outline],
  ]) {
    it(`${name} delegates loading, disables it while pending, and hides it when history is complete`, () => {
      let calls = 0;
      const tree = render({
        hasMoreBefore: true,
        onLoadOlder: () => {
          calls += 1;
        },
      });
      button(tree, '加载更早消息').props.onClick();
      assert.equal(calls, 1);
      const busy = button(render({ hasMoreBefore: true, loadingMore: true }), '正在加载…');
      assert.equal(busy.props.disabled, true);
      assert.equal(busy.props['aria-busy'], true);
      assert.equal(textContent(render()).includes('加载更早消息'), false);
      assert.equal(textContent(render()).includes('还有更早历史未加载'), false);
    });
  }
});

describe('SessionSidebar layout and lazy panels', () => {
  function sidebar(overrides = {}) {
    return SessionSidebar({
      open: true,
      wide: true,
      tab: 'overview',
      onTabChange: noop,
      onClose: noop,
      overview: React.createElement('div', null, 'overview-content'),
      tasks: React.createElement('div', null, 'task-content'),
      outline: React.createElement('div', null, 'outline-content'),
      ...overrides,
    });
  }
  it('mounts only the selected panel, avoiding task requests before it is opened', () => {
    for (const [tab, expected] of [
      ['overview', 'overview-content'],
      ['tasks', 'task-content'],
      ['outline', 'outline-content'],
    ]) {
      const html = renderToStaticMarkup(sidebar({ tab }));
      assert.match(html, /<aside/);
      assert.match(html, /w-\[300px\]/);
      assert.ok(html.includes(expected));
      for (const other of ['overview-content', 'task-content', 'outline-content'].filter(
        (value) => value !== expected
      )) {
        assert.ok(!html.includes(other), other);
      }
    }
  });
  it('unmounts hidden panels and delegates close without touching message state', () => {
    assert.equal(sidebar({ open: false }), null);
    let closed = false;
    labelled(
      sidebar({
        onClose: () => {
          closed = true;
        },
      }),
      '关闭会话侧栏'
    ).props.onClick();
    assert.equal(closed, true);
  });
  it('uses the existing outline without a redundant close button in embedded mode', () => {
    const html = renderToStaticMarkup(outline({ embedded: true }));
    assert.doesNotMatch(html, /关闭目录|lg:w-\[260px\]/);
    assert.match(html, /会话目录/);
  });
});
