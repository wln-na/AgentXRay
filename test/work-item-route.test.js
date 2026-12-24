const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const mountWorkItemRoutes = require('../lib/routes/work-items');
const { WorkItemEventBus } = require('../lib/work-item-event-bus');
const { loadWorkItemStore, recordMerge, recordSplit } = require('../lib/work-item-store');
const { getJson, sendJson } = require('./helpers');

test('GET /api/work-items exposes a read-only Work Item projection and filters deleted-only items', async (t) => {
  const app = express();
  mountWorkItemRoutes(app, {
    listAttentionItems: async () => [
      {
        attention_id: 'attention-1',
        kind: 'blocked',
        status: 'open',
        title: '阻塞事项',
        reason: '等待决定',
        confidence: 'high',
        inferred: false,
        evidence: [],
        blockers: ['等待决定'],
        task_analysis: {
          method: 'llm',
          model: 'fixture-model',
          purpose: '保留任务分析',
          purpose_detail: '在统一待办响应中保留分析来源和进度',
          total: 9,
          unfinished: 8,
          completed: 1,
          trustworthy: true,
          generated_at: '2026-12-01T00:00:00.000Z',
        },
        session_refs: [
          {
            platform: 'codex',
            session_id: 's1',
            title: '阻塞事项',
            cwd: null,
            project_path: null,
            evidence: [],
            lifecycle: 'active',
          },
        ],
      },
      {
        attention_id: 'attention-2',
        kind: 'unfinished_task',
        status: 'open',
        title: '历史事项',
        reason: '已删除 session',
        confidence: 'low',
        inferred: true,
        evidence: [],
        session_refs: [
          {
            platform: 'codex',
            session_id: 's2',
            title: '历史事项',
            cwd: null,
            project_path: null,
            evidence: [],
            lifecycle: 'deleted',
          },
        ],
      },
    ],
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const visible = await getJson(base, '/api/work-items');
  assert.equal(visible.items.length, 1);
  assert.equal(visible.items[0].progress, 'blocked');
  assert.equal(visible.items[0].operable, true);
  assert.deepEqual(visible.items[0].task_analysis, {
    method: 'llm',
    model: 'fixture-model',
    purpose: '保留任务分析',
    purpose_detail: '在统一待办响应中保留分析来源和进度',
    total: 9,
    unfinished: 8,
    completed: 1,
    trustworthy: true,
    generated_at: '2026-12-01T00:00:00.000Z',
  });

  const history = await getJson(base, '/api/work-items?include_unavailable=true&include_low_confidence=true');
  assert.equal(history.items.length, 2);
  assert.equal(history.items.find((item) => item.lifecycle === 'deleted').operable, false);
});

test('GET /api/work-items keeps completed items out of the default pet list', async (t) => {
  const app = express();
  mountWorkItemRoutes(app, {
    loadWorkItemStore: async () => ({ version: 1, operations: [] }),
    listAttentionItems: async () => [
      {
        attention_id: 'attention-running',
        kind: 'unfinished_task',
        status: 'open',
        progress: 'running',
        title: '进行中',
        reason: '继续处理',
        confidence: 'high',
        inferred: false,
        evidence: [],
        session_refs: [{ platform: 'codex', session_id: 'running', evidence: [] }],
        task_refs: [{ platform: 'codex', session_id: 'running', task_id: 'task-1', evidence: [] }],
      },
      {
        attention_id: 'attention-completed',
        kind: 'unfinished_task',
        status: 'completed',
        progress: 'completed',
        title: '已完成',
        reason: '已经完成',
        confidence: 'high',
        inferred: false,
        evidence: [],
        session_refs: [{ platform: 'codex', session_id: 'completed', evidence: [] }],
        task_refs: [{ platform: 'codex', session_id: 'completed', task_id: 'task-2', evidence: [] }],
      },
    ],
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const defaultList = await getJson(base, '/api/work-items');
  assert.deepEqual(
    defaultList.items.map((item) => item.title),
    ['进行中']
  );
  const fullList = await getJson(base, '/api/work-items?include_completed=1');
  assert.deepEqual(
    fullList.items.map((item) => item.title),
    ['进行中', '已完成']
  );
  const completed = await getJson(base, '/api/work-items?progress=completed&include_completed=1');
  assert.deepEqual(
    completed.items.map((item) => item.title),
    ['已完成']
  );
});

async function exerciseMergeAndSplit(t, { failResponseRead = false } = {}) {
  const attentionItems = [
    {
      attention_id: 'attention-a',
      kind: 'unfinished_task',
      status: 'open',
      title: '事项 A',
      reason: 'A',
      confidence: 'high',
      inferred: false,
      evidence: [],
      session_refs: [
        { platform: 'codex', session_id: 's1', title: 'A', cwd: '/repo', project_path: '/repo', evidence: [] },
      ],
      task_refs: [{ platform: 'codex', session_id: 's1', task_id: 't1', title: 'A', evidence: [] }],
    },
    {
      attention_id: 'attention-b',
      kind: 'blocked',
      status: 'open',
      title: '事项 B',
      reason: 'B',
      confidence: 'medium',
      inferred: true,
      evidence: [],
      session_refs: [
        { platform: 'claude-code', session_id: 's2', title: 'B', cwd: '/repo', project_path: '/repo', evidence: [] },
      ],
      task_refs: [{ platform: 'claude-code', session_id: 's2', task_id: 't2', title: 'B', evidence: [] }],
    },
  ];
  const fixtureDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-work-item-route-'));
  t.after(() => fsp.rm(fixtureDir, { recursive: true, force: true }));
  const filePath = path.join(fixtureDir, 'work-items.json');
  const eventBus = new WorkItemEventBus();
  const invalidations = [];
  eventBus.subscribe(({ type, action }) => invalidations.push([type, action]));
  let failNextRead = false;
  let failNextSave = false;
  const save = (recordOperation) => async (args) => {
    if (failNextSave) {
      failNextSave = false;
      const error = new Error('EISDIR: fixture durable save failed');
      error.code = 'EISDIR';
      throw error;
    }
    const store = await recordOperation({ ...args, filePath });
    failNextRead = failResponseRead;
    return store;
  };
  const app = express();
  app.use(express.json());
  mountWorkItemRoutes(app, {
    eventBus,
    listAttentionItems: async () => attentionItems,
    loadWorkItemStore: async () => {
      if (failNextRead) {
        failNextRead = false;
        throw new Error('fixture response re-read failed');
      }
      return loadWorkItemStore(filePath);
    },
    recordMerge: save(recordMerge),
    recordSplit: save(recordSplit),
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const initial = await getJson(base, '/api/work-items?include_low_confidence=true');
  assert.equal(initial.items.length, 2);
  const ids = initial.items.map((candidate) => candidate.work_item_id);
  const stale = await sendJson(
    base,
    'POST',
    `/api/work-items/${ids[0]}/merge?include_low_confidence=1`,
    { source_work_item_ids: ids, confirmation: 'stale' },
    409
  );
  assert.equal(stale.code, 'work_item_conflict');

  assert.deepEqual(invalidations, []);

  async function mutate(action, id, body, expectedActions) {
    const endpoint = `/api/work-items/${id}/${action}?include_low_confidence=1`;
    failNextSave = true;
    const failed = await sendJson(base, 'POST', endpoint, body, 500);
    assert.match(failed.error, /EISDIR/);
    assert.deepEqual(invalidations, expectedActions.slice(0, -1));

    const result = await sendJson(base, 'POST', endpoint, body, failResponseRead ? 500 : 200);
    assert.deepEqual(invalidations, expectedActions);
    if (!failResponseRead) return result;
    assert.equal(result.error, 'fixture response re-read failed');
    return getJson(base, '/api/work-items?include_low_confidence=1');
  }

  const mergeEvent = ['work_items_changed', 'merge'];
  const merged = await mutate(
    'merge',
    ids[0],
    {
      source_work_item_ids: ids,
      confirmation: initial.snapshot_version,
    },
    [mergeEvent]
  );
  assert.equal(merged.items.length, 1);
  assert.equal(merged.items[0].session_refs.length, 2);
  const mergedId = merged.items[0].work_item_id;
  const split = await mutate(
    'split',
    mergedId,
    {
      confirmation: merged.snapshot_version,
      groups: [
        {
          session_refs: [{ platform: 'codex', session_id: 's1' }],
          task_refs: [{ platform: 'codex', session_id: 's1', task_id: 't1' }],
        },
        {
          session_refs: [{ platform: 'claude-code', session_id: 's2' }],
          task_refs: [{ platform: 'claude-code', session_id: 's2', task_id: 't2' }],
        },
      ],
    },
    [mergeEvent, ['work_items_changed', 'split']]
  );
  assert.equal(split.items.length, 2);
}

test('Work Item merge and split emit invalidations for confirmed saves only', (t) => exerciseMergeAndSplit(t));

test('Work Item merge and split invalidate after durable saves even if the response re-read fails', (t) =>
  exerciseMergeAndSplit(t, { failResponseRead: true }));
