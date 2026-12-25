const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');

const root = path.join(__dirname, '..', 'frontend');
const built = buildSync({
  absWorkingDir: root,
  entryPoints: ['src/views/sessions/readerActions.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
});
const loaded = new Module(__filename, module);
loaded._compile(built.outputFiles[0].text, __filename);
const { buildReaderActions, actionStageTitle, safeEvidence } = loaded.exports;

const timestamp = (s) => new Date(1700000000000 + s * 1000).toISOString();
const call = (id, details, toolName = 'Bash') => ({ role: 'toolCall', toolCallId: id, toolName, details });
const result = (id, text, details) => ({
  role: 'toolResult',
  toolCallId: id,
  content: [{ type: 'text', text }],
  details,
});

test('Chinese action labels distinguish intent from observed results and preserve the original description', () => {
  const [git, file, other, unknown] = buildReaderActions([
    call('a', JSON.stringify({ cmd: 'git log -4 --oneline', description: 'Verify rollout commits' }), 'exec_command'),
    call('b', { file_path: '/home/demo/src/foo.ts' }, 'Read'),
    call('c', { description: 'List open issues' }, 'custom_op'),
    call('d', { command: 'arbitrary --password example' }, 'custom_op'),
  ]);
  assert.equal(git.calls[0].label, '查询最近 4 条 Git 提交');
  assert.equal(git.calls[0].description, 'Verify rollout commits');
  assert.equal(git.calls[0].status, '结果未知');
  assert.equal(file.calls[0].label, '读取 foo.ts');
  assert.equal(other.calls[0].label, 'List open issues');
  assert.equal(unknown.calls[0].label, '调用 custom_op');
});

test('parallel embedded calls match reversed results by id; prefer measured duration', () => {
  const steps = [
    {
      role: 'assistant',
      timestamp: timestamp(0),
      content: [
        { type: 'toolCall', id: 'a', name: 'Bash', arguments: { command: 'npm test' } },
        { type: 'tool_use', id: 'b', name: 'Read', input: { path: 'index.js' } },
      ],
    },
    { ...result('b', 'ok', { durationMs: 43 }), timestamp: timestamp(2) },
    { ...result('a', 'Tests: 2 failed, 128 passed, 130 total', { exitCode: 1 }), timestamp: timestamp(3) },
  ];
  const before = JSON.stringify(steps);
  const [row, firstResult, secondResult] = buildReaderActions(steps);
  assert.equal(row.calls[0].durationMs, 3000);
  assert.match(row.calls[0].summary, /128 通过.*2 失败/);
  assert.equal(row.calls[0].status, '失败');
  assert.equal(row.calls[1].durationMs, 43);
  assert.equal(row.calls[1].status, '已返回');
  assert.equal(firstResult.results[0].label, '读取 index.js');
  assert.equal(secondResult.results[0].label, '运行项目测试');
  assert.equal(JSON.stringify(steps), before);
});

test('missing ids, ambiguous ids and truncated output never invent a result', () => {
  const rows = buildReaderActions([
    call(null, { command: 'npm test' }),
    result(null, 'Tests: 4 passed'),
    call('dup', {}),
    call('dup', {}),
    result('dup', 'ok'),
    call('a', { command: 'npm test' }),
    result('a', 'Tests: 8 passed, 1 failed\n[truncated]'),
  ]);
  for (const index of [0, 2, 3]) assert.equal(rows[index].calls[0].status, '结果未知');
  assert.equal(rows[5].calls[0].summary, '');
});

test('stage titles prefer an explicit active task, then progress, then a local grouping', () => {
  const rows = buildReaderActions([
    call('a', { todos: [{ status: 'in_progress', content: '核对部署清单' }] }, 'TodoWrite'),
    call('b', { file_path: 'test.js' }, 'Read'),
    call('c', { command: 'git status' }),
  ]);
  assert.equal(actionStageTitle(rows, '查询版本'), '核对部署清单');
  assert.equal(actionStageTitle(rows.slice(1), '查询版本'), '查询版本');
  assert.equal(actionStageTitle(rows.slice(1)), '读取 1 次文件，执行 1 条命令');
});

test('DSH harness tools get Chinese labels derived from their args', () => {
  const [tasks, done, fork, message, goal, skill, goalDone] = buildReaderActions([
    call('a', { tasks: [{ id: 't1', title: '定位会话最后一步', status: 'active' }] }, 'timeline_tasks'),
    call('b', { tasks: [{ id: 't2', title: '收尾', status: 'done' }] }, 'timeline_tasks'),
    call('c', { name: 'actions', description: '实现本地中文动作展示', prompt: '...' }, 'subagent_fork'),
    call('d', { agent: 'client', message: '接口约定' }, 'send_message'),
    call('e', { objective: '实现智能会话阅读' }, 'create_goal'),
    call('f', { name: 'using-superpowers' }, 'skill'),
    call('g', { action: 'complete', goal_id: 'goal-x', revision: 1 }, 'update_goal'),
  ]);
  assert.equal(tasks.calls[0].label, '更新任务计划 · 定位会话最后一步');
  assert.equal(done.calls[0].label, '标记任务完成');
  assert.equal(fork.calls[0].label, '启动子代理 · 实现本地中文动作展示');
  assert.equal(message.calls[0].label, '发送协作消息 → client');
  assert.equal(goal.calls[0].label, '设定目标 · 实现智能会话阅读');
  assert.equal(skill.calls[0].label, '加载技能 · using-superpowers');
  assert.equal(goalDone.calls[0].label, '标记目标完成');
});

test('generic tools keep their existing labels alongside the DSH rules', () => {
  const [bash, read, grep, edit] = buildReaderActions([
    call('a', { command: 'git log -4 --oneline' }),
    call('b', { file_path: 'lib/config.js' }, 'read'),
    call('c', { pattern: 'intelligence', path: 'lib' }, 'grep'),
    call('d', { file_path: 'server.js', old_string: 'a', new_string: 'b' }, 'edit'),
  ]);
  assert.equal(bash.calls[0].label, '查询最近 4 条 Git 提交');
  assert.equal(read.calls[0].label, '读取 config.js');
  assert.equal(grep.calls[0].label, '搜索文件内容');
  assert.equal(edit.calls[0].label, '修改 server.js');
});

test('evidence redacts personal directories and credential fields without changing source', () => {
  const raw = call('a', {
    api_key: 'example-sensitive',
    command: 'cat /Users/demo/src/index.ts',
    description: '执行检查',
  });
  const shown = safeEvidence(raw);
  assert.doesNotMatch(JSON.stringify(shown), /example-sensitive|\/Users\/demo/);
  assert.equal(shown.details.description, '执行检查');
  assert.equal(raw.details.api_key, 'example-sensitive');
});

test('a file containing a test report is not a failed action; embedded failures still count', () => {
  const [file, , testRun, , failed] = buildReaderActions([
    call('f', { path: 'sample.log' }, 'Read'),
    result('f', 'Tests: 1 passed, 1 failed'),
    call('run', { command: 'npm test' }),
    result('run', '# pass 42\n# fail 0'),
    { ...call('failed', {}), isError: true },
  ]);
  assert.equal(file.calls[0].status, '已返回');
  assert.equal(file.calls[0].summary, '');
  assert.equal(testRun.calls[0].summary, '42 通过，0 失败');
  assert.equal(failed.calls[0].status, '失败');
});

test('real process component separates delivery and task boundaries, span time, evidence and progress', async () => {
  const source = await require('../frontend/node_modules/esbuild').build({
    absWorkingDir: root,
    stdin: {
      contents: `
        import React from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { ReaderProcess } from './src/views/sessions/ReaderProcess';
        export function render(steps, target) {
          return renderToStaticMarkup(React.createElement(ReaderProcess, {
            turn: { steps }, anchors: steps.map((_,i) => ({ rowId: 'r'+i, bodyId:'b'+i, aliases:[] })),
            timing: { timingByMessage: new Map() }, contextEnabled: false, platform:'codex',
            afterStep: new Map([[4,'DELIVERY']]), revealStepIndex: target, revealKey: 'open',
          }));
        }
      `,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    define: { 'import.meta.env': '{}' },
    plugins: [
      {
        name: 'store',
        setup(build) {
          build.onResolve({ filter: /^@\/store$/ }, () => ({ path: 'store', namespace: 'fake' }));
          build.onLoad({ filter: /.*/, namespace: 'fake' }, () => ({
            contents: 'export const useAppStore = select => select({ voiceEnabled:false });',
          }));
        },
      },
    ],
  });
  const component = new Module(__filename, module);
  component._compile(source.outputFiles[0].text, __filename);
  const steps = [
    { role: 'assistant', phase: 'commentary', content: [{ type: 'text', text: '检查项目' }] },
    {
      ...call('a', { command: 'npm test', description: 'Verify fixtures', token: 'mock-sensitive' }),
      timestamp: timestamp(0),
    },
    { ...call('b', { command: 'git status' }), timestamp: timestamp(1) },
    { ...result('b', 'ok'), timestamp: timestamp(2) },
    { ...result('a', 'ok', { exitCode: 0 }), timestamp: timestamp(3) },
    call('c', { command: 'git log -4' }),
    call('d', { todos: [{ status: 'in_progress', content: '复核清单' }] }, 'TodoWrite'),
  ];
  const { render } = component.exports;
  const collapsed = render(steps, -1);
  assert.equal((collapsed.match(/data-testid="reader-process"/g) || []).length, 3);
  assert.match(collapsed, /检查项目.*2 次工具调用.*3s.*DELIVERY.*查询最近 4 条 Git 提交.*复核清单/);
  assert.doesNotMatch(collapsed, /Verify fixtures|mock-sensitive|data-reader-step-detail/);
  const opened = render(steps, 1);
  assert.match(opened, /运行项目测试.*退出码 0.*原始描述：Verify fixtures/);
  assert.doesNotMatch(opened, /mock-sensitive/);
});
