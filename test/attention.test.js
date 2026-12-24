const test = require('node:test');
const assert = require('node:assert/strict');

const { buildHandoff, deriveAttentionItems, topicSimilarity } = require('../lib/attention');
const contracts = require('../lib/contracts');

function session(overrides = {}) {
  return {
    platform: 'codex',
    sessionId: 's1',
    title: '修复搜索',
    purpose: '修复搜索',
    cwd: '/repo/app',
    lastActivity: '2026-11-17T08:00:00.000Z',
    ...overrides,
  };
}

function taskSummary(overrides = {}) {
  return {
    platform: 'codex',
    sessionId: 's1',
    trustworthy: true,
    method: 'llm',
    llmModel: 'gpt-test',
    purpose: '修复搜索',
    purposeDetail: '补齐搜索回归测试',
    total: 3,
    unfinished: 1,
    generatedAt: '2026-11-17T08:00:00.000Z',
    unfinishedTasks: [
      {
        key: 'task-1',
        title: '补搜索测试',
        status: 'pending',
        source: 'llm',
        confidence: 'high',
        reason: '测试尚未完成',
        statusMessageId: 'm-task',
        evidenceMessageIds: ['m-task'],
      },
    ],
    ...overrides,
  };
}

test('derives needs_follow_up from explicit turn facts with evidence', () => {
  const items = deriveAttentionItems({
    sessions: [session({ lastRole: 'user', lastTurnOutcome: null })],
  });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'needs_follow_up');
  assert.equal(items[0].confidence, 'high');
  assert.match(items[0].reason, /最后一条对话/);
  assert.equal(items[0].evidence[0].inferred, false);
  assert.equal(items[0].status, 'open');
});

test('derives unfinished and blocked items without starting analysis', () => {
  const items = deriveAttentionItems({
    sessions: [session({ errorCount: 2, status: 'waiting_for_approval' })],
    taskSummaries: [
      taskSummary({
        unfinishedTasks: [
          {
            key: 'task-1',
            title: '等待用户确认部署',
            status: 'in_progress',
            source: 'llm',
            confidence: 'high',
            reason: '等待用户决定是否继续',
            statusMessageId: 'm-blocked',
            evidenceMessageIds: ['m-blocked'],
          },
        ],
      }),
    ],
  });
  assert.deepEqual(items.map((item) => item.kind).sort(), ['blocked', 'unfinished_task']);
  const blocked = items.find((item) => item.kind === 'blocked');
  assert.equal(blocked.confidence, 'high');
  assert.ok(blocked.evidence.some((entry) => entry.type === 'error_count'));
  assert.ok(blocked.evidence.some((entry) => entry.message_id === 'm-blocked'));
  const unfinished = items.find((item) => item.kind === 'unfinished_task');
  assert.deepEqual(unfinished.task_analysis, {
    method: 'llm',
    model: 'gpt-test',
    purpose: '修复搜索',
    purpose_detail: '补齐搜索回归测试',
    total: 3,
    unfinished: 1,
    completed: 2,
    trustworthy: true,
    generated_at: '2026-11-17T08:00:00.000Z',
  });
});

test('derives every cached task and moves the same task id into completed', () => {
  const baseSummary = taskSummary({
    total: 10,
    unfinished: 1,
    unfinishedTasks: [],
    tasks: Array.from({ length: 10 }, (_, index) => ({
      key: `task-${index + 1}`,
      title: `任务 ${index + 1}`,
      status: index === 9 ? 'pending' : 'completed',
      source: 'llm',
      confidence: 'high',
      reason: '缓存任务',
      evidenceMessageIds: [`m-${index + 1}`],
    })),
  });
  const pending = deriveAttentionItems({ sessions: [session()], taskSummaries: [baseSummary] });
  const pendingTask = pending.find((item) => item.task_refs?.[0]?.task_id === 'task-10');
  assert.ok(pendingTask);
  assert.equal(pendingTask.progress, 'running');
  assert.equal(pending.length, 10);

  const completedSummary = {
    ...baseSummary,
    unfinished: 0,
    tasks: baseSummary.tasks.map((task) => (task.key === 'task-10' ? { ...task, status: 'completed' } : task)),
  };
  const completed = deriveAttentionItems({ sessions: [session()], taskSummaries: [completedSummary] });
  const completedTask = completed.find((item) => item.task_refs?.[0]?.task_id === 'task-10');
  assert.ok(completedTask);
  assert.equal(completedTask.progress, 'completed');
  assert.equal(completedTask.work_item_id, pendingTask.work_item_id);
});

test('hides low-confidence tasks by default and marks them when included', () => {
  const input = {
    sessions: [session()],
    taskSummaries: [
      taskSummary({
        trustworthy: false,
        unfinishedTasks: [
          {
            key: 'inferred-1',
            title: '推断出的任务',
            status: 'pending',
            source: 'inferred',
            confidence: 'low',
            reason: '按时间间隔推断',
            evidenceMessageIds: ['m-inferred'],
          },
        ],
      }),
    ],
  };
  assert.deepEqual(deriveAttentionItems(input), []);
  const items = deriveAttentionItems({ ...input, includeLowConfidence: true });
  assert.equal(items.length, 1);
  assert.equal(items[0].confidence, 'low');
  assert.equal(items[0].inferred, true);
  assert.equal(items[0].evidence[0].inferred, true);
});

test('aggregates exact shared cwd and conservative topic matches as conflicts', () => {
  const items = deriveAttentionItems({
    sessions: [
      session({ sessionId: 'same-a', lastRole: 'user' }),
      session({ sessionId: 'same-b', title: '搜索结果为空', purpose: '搜索结果为空', lastRole: 'user' }),
      session({
        sessionId: 'different',
        cwd: '/repo/other',
        title: '写支付页面',
        purpose: '写支付页面',
        lastRole: 'user',
      }),
    ],
  });
  const conflict = items.find((item) => item.kind === 'attention_conflict');
  assert.ok(conflict);
  assert.equal(conflict.confidence, 'medium');
  assert.equal(conflict.session_refs.length, 2);
  assert.equal(conflict.inferred, true);
  assert.equal(topicSimilarity('修复搜索', '搜索结果为空') > 0, true);

  const unrelated = deriveAttentionItems({
    sessions: [
      session({ sessionId: 'a', cwd: '/repo/a', title: '支付页面', purpose: '支付页面', lastRole: 'user' }),
      session({ sessionId: 'b', cwd: '/repo/b', title: '音频转码', purpose: '音频转码', lastRole: 'user' }),
    ],
  });
  assert.equal(
    unrelated.some((item) => item.kind === 'attention_conflict'),
    false
  );
});

test('priority sorting exposes reasons and handoff keeps stable fields', () => {
  const items = deriveAttentionItems({
    sessions: [session({ sessionId: 'waiting', lastRole: 'user' }), session({ sessionId: 'idle' })],
    taskSummaries: [taskSummary({ sessionId: 'idle' })],
  });
  assert.equal(items[0].kind, 'needs_follow_up');
  assert.ok(items[0].priority_reasons.length > 0);
  const handoff = buildHandoff(items[0]);
  contracts.schemas.AttentionHandoff.parse(handoff);
  assert.equal(handoff.source, 'agentxray');
  assert.equal(handoff.attention_id, items[0].attention_id);
  assert.ok(Array.isArray(handoff.session_refs));
  assert.ok(Array.isArray(handoff.pending));
  assert.equal(Object.hasOwn(handoff, 'acceptance_criteria'), true);
});
