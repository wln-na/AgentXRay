const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { buildSync } = require('../frontend/node_modules/esbuild');
const React = require('../frontend/node_modules/react');
const { renderToStaticMarkup } = require('../frontend/node_modules/react-dom/server');

const root = path.resolve(__dirname, '../frontend');
const bundle = buildSync({
  absWorkingDir: root,
  stdin: {
    contents: `export * from './src/views/sessions/SessionIntelligence';
      export {QueryClient, QueryClientProvider} from '@tanstack/react-query';`,
    resolveDir: root,
    loader: 'tsx',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  jsx: 'automatic',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: { 'import.meta.env.VITE_DEMO': '"0"' },
}).outputFiles[0].text;
const filename = path.join(root, 'intelligence-ui.cjs');
const loaded = new Module(filename, module);
loaded.filename = filename;
loaded.paths = Module._nodeModulePaths(root);
const original = global.window;
try {
  global.window = { matchMedia: () => ({ matches: false }) };
  loaded._compile(bundle, filename);
} finally {
  if (original) global.window = original;
  else delete global.window;
}
const {
  IntelligenceConfirmation,
  IntelligenceEvidence,
  SessionIntelligence,
  QueryClient,
  QueryClientProvider,
  requestIntelligence,
  intelligenceUrl,
} = loaded.exports;
const props = {
  platform: 'claude-code',
  sessionId: 'test/a',
  agent: 'x y',
  dir: '/synthetic?a=b',
  messages: [],
  total: 8,
};
const data = { target: 'bound-service', configured: true, model: 'Example / test', total: 8 };
const report = {
  items: [
    { kind: 'fact', text: '收到测试结果', refs: [0, 4] },
    { kind: 'inference', text: '可能被中断', refs: [2] },
    { kind: 'unknown', text: '<script>未知</script>', refs: [] },
  ],
  covered: 5,
  partial: true,
  createdAt: '2026-01-01T00:00:00Z',
};

function render(snapshot) {
  const client = new QueryClient();
  client.setQueryData(['session-intelligence', intelligenceUrl(props)], snapshot);
  try {
    return renderToStaticMarkup(
      React.createElement(QueryClientProvider, { client }, React.createElement(SessionIntelligence, props))
    );
  } finally {
    client.clear();
  }
}

function controls(node) {
  if (!React.isValidElement(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(controls)];
}

test('local cache read uses only GET, isolates session scope and keeps questions out of URLs', async (t) => {
  const url = intelligenceUrl(props);
  assert.equal(url, '/api/claude-code/sessions/test%2Fa/intelligence?agent=x+y&dir=%2Fsynthetic%3Fa%3Db');
  assert.notEqual(url, intelligenceUrl({ ...props, dir: '/other' }));
  const calls = [];
  t.mock.method(global, 'fetch', async (path, init) => {
    calls.push([path, init.method || 'GET', init.body]);
    return Response.json(data);
  });
  assert.deepEqual(await requestIntelligence(url), data);
  assert.deepEqual(calls, [[url, 'GET', undefined]]);
  const post = { action: 'ask', target: data.target, question: '是否已完成？' };
  await requestIntelligence(url, post);
  assert.deepEqual(calls[1], [url, 'POST', JSON.stringify(post)]);
});

test('requires explicit confirmation and the displayed target; cancellation, empty questions and oversized text cannot send', () => {
  const sent = [];
  let cancelled = false;
  const form = (action, question = '', snapshot = data) =>
    IntelligenceConfirmation({
      action,
      question,
      data: snapshot,
      onConfirm: (request) => sent.push(request),
      onCancel: () => {
        cancelled = true;
      },
    });
  const confirm = (node) => node.props.onSubmit({ preventDefault() {} });
  const ask = form('ask', '  什么结果？  ');
  const html = renderToStaticMarkup(ask);
  assert.match(html, /Example \/ test/);
  assert.match(html, /脱敏摘要/);
  assert.match(html, /不会发给原 Agent 或飞书/);
  controls(ask)
    .find((node) => node.props.children === '取消')
    .props.onClick();
  assert.ok(cancelled);
  confirm(form('ask', '  '));
  confirm(form('ask', 'x'.repeat(2001)));
  confirm(form('analyze', '', { ...data, target: '' }));
  confirm(form('refresh', '', { ...data, configured: false }));
  assert.deepEqual(sent, []);
  confirm(form('analyze'));
  confirm(form('refresh'));
  confirm(form('ask', '  什么结果？  '));
  confirm(form('clear', '', { ...data, configured: false }));
  assert.deepEqual(sent, [
    { action: 'analyze', target: data.target },
    { action: 'refresh', target: data.target },
    { action: 'ask', question: '什么结果？', target: data.target },
    { action: 'clear' },
  ]);
});

test('cached results show coverage, stale update, manual refresh, fallback state and escaped text', () => {
  const html = render({ ...data, analysis: report });
  for (const term of [
    '仅部分记录',
    '覆盖至第 5 条',
    '更新分析',
    '重新分析',
    '询问此会话',
    '清除缓存',
    '事实',
    '推测',
    '未知',
  ]) {
    assert.ok(html.includes(term), term);
  }
  assert.doesNotMatch(html, /<script\b/i);
  const disabled = render({ ...data, analysis: report, configured: false, error: '上次分析失败' });
  assert.match(disabled, /上次分析失败/);
  assert.match(disabled, /配置模型/);
  assert.match(disabled, /收到测试结果/);
  assert.doesNotMatch(disabled, /询问此会话/);
});

test('evidence links show one-based labels and pass absolute indices with the original per-item IDs', () => {
  const jumps = [];
  const node = IntelligenceEvidence({
    report: { ...report, items: [{ ...report.items[0], refIds: ['msg-0', 'msg-4'] }, report.items[1]] },
    onJump: (index, expectedId) => jumps.push([index, expectedId]),
  });
  const links = controls(node).filter((child) => child.type === 'button');
  assert.equal(links[0].props['aria-label'], '跳转至第 1 条记录');
  for (const link of links) link.props.onClick();
  assert.deepEqual(jumps, [
    [0, 'msg-0'],
    [4, 'msg-4'],
    [2, null],
  ]);
});
