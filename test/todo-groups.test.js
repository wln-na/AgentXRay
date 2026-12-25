const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const { build } = require('../frontend/node_modules/esbuild');

function item(overrides = {}) {
  return {
    work_item_id: 'item-1',
    kind: 'unfinished_task',
    priority: 'medium',
    priority_score: 10,
    title: '待办',
    last_activity: '2026-12-01T00:00:00.000Z',
    progress: 'running',
    ...overrides,
  };
}

async function loadGroups() {
  const result = await build({
    absWorkingDir: path.join(__dirname, '..', 'frontend'),
    entryPoints: [path.join(__dirname, '..', 'frontend/src/views/attention/todoGroups.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    plugins: [
      {
        name: 'todo-groups-types',
        setup(buildApi) {
          buildApi.onResolve({ filter: /^@\/api\/types$/ }, () => ({ path: 'types', namespace: 'fixture' }));
          buildApi.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export {};', loader: 'js' }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function('module', 'exports', result.outputFiles[0].text)(module, module.exports);
  return module.exports.groupTodoItems;
}

test('todo groups merge progress states into one ordered list', async () => {
  const groupTodoItems = await loadGroups();
  const groups = groupTodoItems([
    item({ work_item_id: 'running', priority_score: 20 }),
    item({ work_item_id: 'waiting', progress: 'waiting_user', priority_score: 20 }),
    item({ work_item_id: 'blocked', progress: 'blocked' }),
    item({ work_item_id: 'conflict', kind: 'attention_conflict', progress: 'running' }),
    item({ work_item_id: 'done', progress: 'completed' }),
  ]);

  assert.deepEqual(
    groups.map((group) => [group.id, group.items.map((entry) => entry.work_item_id)]),
    [
      ['needs_action', ['waiting', 'conflict']],
      ['in_progress', ['running']],
      ['blocked', ['blocked']],
      ['completed', ['done']],
    ]
  );
});

test('todo groups omit empty sections and sort by priority then activity', async () => {
  const groupTodoItems = await loadGroups();
  const groups = groupTodoItems([
    item({ work_item_id: 'older', priority_score: 10, last_activity: '2026-11-30T00:00:00.000Z' }),
    item({ work_item_id: 'higher', priority_score: 20, last_activity: null }),
    item({ work_item_id: 'same-score-newer', priority_score: 10, last_activity: '2026-12-01T00:00:00.000Z' }),
  ]);

  assert.deepEqual(
    groups.map((group) => group.id),
    ['in_progress']
  );
  assert.deepEqual(
    groups[0].items.map((entry) => entry.work_item_id),
    ['higher', 'same-score-newer', 'older']
  );
});

test('completed conflicts belong only to the completed group', async () => {
  const groupTodoItems = await loadGroups();
  const completedConflict = item({ kind: 'attention_conflict', progress: 'completed' });
  const groups = groupTodoItems([completedConflict]);

  assert.deepEqual(
    groups.map((group) => group.id),
    ['completed']
  );
  assert.deepEqual(groups[0].items, [completedConflict]);
});

test('in-progress description includes pending tasks without claiming live execution', async () => {
  const groupTodoItems = await loadGroups();
  const [group] = groupTodoItems([item()]);

  assert.equal(group.label, '进行中');
  assert.equal(group.description, '尚未完成的事项，包含待处理任务；不表示代理此刻正在执行。');
});

test('low-confidence and unavailable work items enter the inbox', async () => {
  const groupTodoItems = await loadGroups();
  const groups = groupTodoItems([
    item({ work_item_id: 'low', confidence: 'low' }),
    item({ work_item_id: 'unavailable', operable: false }),
    item({ work_item_id: 'action', progress: 'waiting_user' }),
  ]);

  assert.deepEqual(
    groups.map((group) => [group.id, group.items.map((entry) => entry.work_item_id)]),
    [
      ['inbox', ['low', 'unavailable']],
      ['needs_action', ['action']],
    ]
  );
});

test('board grouping can retain all five columns even when empty', async () => {
  const groupTodoItems = await loadGroups();
  const groups = groupTodoItems([], true);
  assert.deepEqual(
    groups.map((group) => group.id),
    ['inbox', 'needs_action', 'in_progress', 'blocked', 'completed']
  );
  assert.ok(groups.every((group) => group.items.length === 0));
});

test('invalid and missing activity dates sort as zero', async () => {
  const groupTodoItems = await loadGroups();
  const [group] = groupTodoItems([
    item({ work_item_id: 'b-invalid', last_activity: 'not-a-date' }),
    item({ work_item_id: 'd-before-epoch', last_activity: '1969-12-31T23:59:59.000Z' }),
    item({ work_item_id: 'c-missing', last_activity: null }),
    item({ work_item_id: 'recent' }),
    item({ work_item_id: 'a-epoch', last_activity: '1970-01-01T00:00:00.000Z' }),
  ]);

  assert.deepEqual(
    group.items.map((entry) => entry.work_item_id),
    ['recent', 'a-epoch', 'b-invalid', 'c-missing', 'd-before-epoch']
  );
});

test('equal priorities sort by activity then ID regardless of input order without mutation', async () => {
  const groupTodoItems = await loadGroups();
  const first = Object.freeze(item({ work_item_id: 'a' }));
  const second = Object.freeze(item({ work_item_id: 'b' }));
  const older = Object.freeze(item({ work_item_id: 'older', last_activity: '2026-11-30T00:00:00.000Z' }));
  const inputs = [Object.freeze([second, older, first]), Object.freeze([first, older, second])];

  for (const input of inputs) {
    const [group] = groupTodoItems(input);
    assert.deepEqual(
      group.items.map((entry) => entry.work_item_id),
      ['a', 'b', 'older']
    );
    assert.equal(group.items[0], first);
    assert.equal(group.items[1], second);
    assert.equal(group.items[2], older);
  }
});

test('empty input produces no groups', async () => {
  const groupTodoItems = await loadGroups();
  assert.deepEqual(groupTodoItems([]), []);
});
