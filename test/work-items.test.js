const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyWorkItemOperations,
  deriveWorkItems,
  filterWorkItems,
  projectAttentionItem,
} = require('../lib/work-items');

function item(overrides = {}) {
  return {
    attention_id: 'attention-1',
    kind: 'unfinished_task',
    status: 'open',
    title: '补测试',
    reason: '测试尚未完成',
    confidence: 'high',
    inferred: false,
    evidence: [{ type: 'task', label: '任务', value: '补测试', source: 'cache', inferred: false }],
    session_refs: [
      {
        platform: 'codex',
        session_id: 's1',
        title: '开发',
        cwd: '/repo/app',
        project_path: '/repo/app',
        evidence: [],
      },
      {
        platform: 'codex',
        session_id: 's2',
        title: '开发续作',
        cwd: '/repo/app',
        project_path: '/repo/app',
        evidence: [{ type: 'topic', label: '推断关联', value: '相似目标', source: 'aggregation', inferred: true }],
      },
    ],
    task_refs: [{ platform: 'codex', session_id: 's1', task_id: 'task-1', title: '补测试', evidence: [] }],
    ...overrides,
  };
}

test('derives a multi-session Work Item with task refs and progress', () => {
  const [workItem] = deriveWorkItems({ attentionItems: [item()] });
  assert.match(workItem.work_item_id, /^work-item-/);
  assert.equal(workItem.session_refs.length, 2);
  assert.equal(workItem.task_refs[0].task_id, 'task-1');
  assert.equal(workItem.progress, 'running');
  assert.equal(workItem.inferred, true);
  assert.equal(workItem.operable, true);
});

test('preserves task analysis metadata on the unified Work Item', () => {
  const [workItem] = deriveWorkItems({
    attentionItems: [item({ task_analysis: { total: 3, unfinished: 1, completed: 2, trustworthy: true } })],
  });
  assert.equal(workItem.task_analysis.completed, 2);
  assert.equal(projectAttentionItem(workItem).task_analysis.unfinished, 1);
});

test('deleted-only Work Items preserve evidence and leave the default view', () => {
  const [workItem] = deriveWorkItems({
    attentionItems: [item()],
    lifecycleRecords: new Map([
      ['codex\0\0s1', { lifecycle: 'deleted' }],
      ['codex\0\0s2', { lifecycle: 'deleted' }],
    ]),
  });
  assert.equal(workItem.lifecycle, 'deleted');
  assert.equal(workItem.operable, false);
  assert.match(workItem.unavailable_reason, /删除/);
  assert.equal(filterWorkItems([workItem]).length, 0);
  assert.equal(filterWorkItems([workItem], { includeUnavailable: true }).length, 1);
  assert.equal(projectAttentionItem(workItem).evidence.length, 1);
});

test('partial deletion keeps the Work Item visible through an active session', () => {
  const [workItem] = deriveWorkItems({
    attentionItems: [item()],
    lifecycleRecords: new Map([
      ['codex\0\0s1', { lifecycle: 'active' }],
      ['codex\0\0s2', { lifecycle: 'deleted' }],
    ]),
  });
  assert.equal(workItem.lifecycle, 'active');
  assert.equal(workItem.operable, true);
  assert.equal(filterWorkItems([workItem]).length, 1);
});

test('confirmed operations merge and split Work Items without changing lifecycle evidence', () => {
  const first = item({
    attention_id: 'attention-a',
    title: '补测试',
    session_refs: [item().session_refs[0]],
    task_refs: [{ platform: 'codex', session_id: 's1', task_id: 'task-1', title: '补测试', evidence: [] }],
  });
  const second = item({
    attention_id: 'attention-b',
    title: '修复阻塞',
    kind: 'blocked',
    reason: '等待决定',
    session_refs: [item().session_refs[1]],
    task_refs: [{ platform: 'codex', session_id: 's2', task_id: 'task-2', title: '修复阻塞', evidence: [] }],
  });
  const base = deriveWorkItems({ attentionItems: [first, second] });
  const merged = applyWorkItemOperations(base, [
    {
      operation: 'merge',
      source_work_item_ids: base.map((candidate) => candidate.work_item_id),
    },
  ]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].session_refs.length, 2);
  assert.equal(merged[0].task_refs.length, 2);
  assert.equal(merged[0].confirmed, true);
  assert.deepEqual(
    merged[0].source_work_item_ids,
    base.map((candidate) => candidate.work_item_id)
  );

  const split = applyWorkItemOperations(merged, [
    {
      operation: 'split',
      source_work_item_id: merged[0].work_item_id,
      groups: [
        {
          session_refs: [{ platform: 'codex', session_id: 's1' }],
          task_refs: [{ platform: 'codex', session_id: 's1', task_id: 'task-1' }],
        },
        {
          session_refs: [{ platform: 'codex', session_id: 's2' }],
          task_refs: [{ platform: 'codex', session_id: 's2', task_id: 'task-2' }],
        },
      ],
    },
  ]);
  assert.equal(split.length, 2);
  assert.equal(
    split.every((candidate) => candidate.operable),
    true
  );
});
