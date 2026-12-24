const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const mountAttentionRoutes = require('../lib/routes/attention');
const mountWorkItemRoutes = require('../lib/routes/work-items');
const { InterventionStore, targetFingerprint } = require('../lib/attention-intervention');
const { DecisionRecordStore } = require('../lib/decision-record-store');
const contracts = require('../lib/contracts');
const { getJson, sendJson } = require('./helpers');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectSse(url) {
  const controller = new AbortController();
  const response = await fetch(url, { signal: controller.signal, headers: { accept: 'text/event-stream' } });
  assert.equal(response.status, 200);
  const events = [];
  let buffer = '';
  const decoder = new TextDecoder();
  (async () => {
    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index !== -1) {
          const raw = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          let event = 'message';
          let data = '';
          for (const line of raw.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data += line.slice(6);
          }
          if (data) events.push({ event, data: JSON.parse(data) });
          index = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* aborted by close */
    }
  })();
  return {
    events,
    close: () => controller.abort(),
    async waitFor(name, timeoutMs = 3000, afterIndex = 0) {
      return this.waitForMatching((entry) => entry.event === name, timeoutMs, afterIndex);
    },
    async waitForMatching(predicate, timeoutMs = 3000, afterIndex = 0) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const found = events.slice(afterIndex).find(predicate);
        if (found) return found;
        if (Date.now() > deadline) throw new Error('timed out waiting for SSE event');
        await sleep(20);
      }
    },
  };
}

function attentionItem(overrides = {}) {
  return {
    attention_id: 'attention-aaaaaaaaaaaa',
    kind: 'unfinished_task',
    status: 'open',
    title: '修复测试',
    reason: '测试失败等待继续',
    objective: '完成当前任务',
    current_state: '已有实现，测试失败',
    completed: ['实现基础逻辑'],
    pending: ['修复测试'],
    blockers: [],
    recommended_action: '修复失败测试',
    confidence: 'high',
    inferred: false,
    evidence: [],
    session_refs: [
      {
        platform: 'codex',
        session_id: 'session-1',
        agent: null,
        title: '修复测试',
        cwd: '/tmp/project',
        project_path: '/tmp/project',
        evidence: [],
      },
    ],
    ...overrides,
  };
}

function currentTarget(overrides = {}) {
  const value = {
    platform: 'codex',
    agent: null,
    session_id: 'session-1',
    title: '修复测试',
    cwd: '/tmp/project',
    project_path: '/tmp/project',
    snapshot: {
      message_count: 2,
      history_hash: 'baseline',
      last_activity: '2026-11-23T00:00:00.000Z',
      last_role: 'assistant',
    },
    activity: {
      message_count: 2,
      last_activity: '2026-11-23T00:00:00.000Z',
      modified_at: '2026-11-23T00:00:00.000Z',
    },
    closed: false,
    ...overrides,
  };
  return { ...value, target_fingerprint: targetFingerprint(value) };
}

async function createHarness(
  decision,
  {
    items = [attentionItem()],
    current = currentTarget(),
    readCurrentTarget,
    store = new InterventionStore(),
    decisionStore = new DecisionRecordStore(),
    routeOptions = {},
  } = {}
) {
  const transports = [];
  const decisionCalls = [];
  let itemSource = items;
  const app = express();
  app.use(express.json());
  const options = {
    store,
    listAttentionItems: async () => itemSource,
    readCurrentTarget: readCurrentTarget || (async () => current),
    getSessionLifecycle: async () => ({ lifecycle: 'active' }),
    sessionTransport: async (payload) => {
      transports.push(payload);
      return { ok: true, accepted: true, receipt_id: `receipt-${transports.length}` };
    },
  };
  mountAttentionRoutes(app, options);
  const workItemRoutes = mountWorkItemRoutes(app, {
    ...options,
    interventionStore: store,
    decisionStore,
    requestDecisionAgent: async (payload) => {
      decisionCalls.push(payload);
      return { ok: true, decision };
    },
    ...routeOptions,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    store,
    decisionStore,
    workItemRoutes,
    transports,
    decisionCalls,
    current,
    setItems: (next) => {
      itemSource = next;
    },
    close: () =>
      new Promise((done) => {
        workItemRoutes.stop();
        server.close(done);
        server.closeAllConnections();
      }),
  };
}

function advanceBody(snapshotVersion, idempotencyKey = 'decision-1') {
  return {
    confirmation: snapshotVersion,
    platform: 'codex',
    session_id: 'session-1',
    idempotency_key: idempotencyKey,
  };
}

test('Work Item advance calls Decision Agent and requires approval for protected actions', async (t) => {
  const decision = {
    ok: true,
    status: 'ready',
    decision_type: 'production_or_destructive',
    final_prompt: '部署到生产环境',
    recommended_next_step: { title: '部署到生产环境' },
  };
  const h = await createHarness(decision);
  t.after(h.close);

  const listed = await getJson(h.base, '/api/work-items');
  assert.equal(listed.items.length, 1);
  const item = listed.items[0];

  const first = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version)
  );
  contracts.schemas.WorkItemAdvanceResponse.parse(first);
  assert.equal(first.status, 'awaiting_approval');
  assert.equal(first.approval.message, '部署到生产环境');
  assert.ok(first.approval.approval_reasons.includes('decision_type:production_or_destructive'));
  assert.equal(h.transports.length, 0);
  assert.equal(h.decisionCalls.length, 1);
  const sharedRecord = await getJson(h.base, `/api/attention/interventions/${first.approval.handoff_id}`);
  assert.equal(sharedRecord.intervention.work_item_id, item.work_item_id);
  assert.equal(sharedRecord.intervention.decision.approval_required, true);

  const replay = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version)
  );
  assert.equal(replay.status, 'awaiting_approval');
  assert.equal(replay.idempotent, true);
  assert.equal(h.decisionCalls.length, 1);

  const approvalBody = {
    confirmed: true,
    message: first.approval.message,
    idempotency_key: 'approval-1',
    target: first.approval.target,
    target_fingerprint: first.approval.target_fingerprint,
    snapshot_version: first.approval.snapshot_version,
    work_item_snapshot_version: first.approval.work_item_snapshot_version,
  };
  const bypass = await sendJson(
    h.base,
    'POST',
    `/api/attention/interventions/${first.approval.handoff_id}/send`,
    approvalBody,
    409
  );
  assert.equal(bypass.code, 'work_item_approval_required');
  assert.equal(h.transports.length, 0);
  const approved = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/approvals/${first.approval.handoff_id}/approve`,
    approvalBody
  );
  contracts.schemas.WorkItemApprovalResponse.parse(approved);
  assert.equal(approved.status, 'sent');
  assert.equal(h.transports.length, 1);
  assert.equal(h.transports[0].session_id, 'session-1');
  assert.equal(h.transports[0].prompt, '部署到生产环境');
  assert.equal(approved.intervention.status, 'awaiting_agent');
});

test('low-risk ordinary implementation decision auto-dispatches to the same Executor session', async (t) => {
  const decision = {
    ok: true,
    status: 'ready',
    decision_type: 'ordinary_implementation',
    final_prompt: '运行测试并修复失败',
    recommended_next_step: { title: '修复测试' },
  };
  const h = await createHarness(decision);
  t.after(h.close);

  const listed = await getJson(h.base, '/api/work-items');
  const item = listed.items[0];
  const result = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version, 'decision-low-risk')
  );
  contracts.schemas.WorkItemAdvanceResponse.parse(result);
  assert.equal(result.status, 'sent');
  assert.equal(result.approval, null);
  assert.equal(result.decision.approval_required, false);
  assert.equal(h.transports.length, 1);
  assert.equal(h.transports[0].platform, 'codex');
  assert.equal(h.transports[0].session_id, 'session-1');
  assert.equal(h.transports[0].prompt, '运行测试并修复失败');
  assert.equal(result.intervention.status, 'awaiting_agent');
});

test('approval rejects a Work Item that changed after the Decision Agent call', async (t) => {
  const decision = {
    ok: true,
    status: 'needs_user_decision',
    decision_type: 'explicit_human_gate',
    final_prompt: '继续处理',
    recommended_next_step: { title: '继续处理' },
  };
  const h = await createHarness(decision);
  t.after(h.close);

  const listed = await getJson(h.base, '/api/work-items');
  const item = listed.items[0];
  const pending = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version, 'decision-stale')
  );

  h.setItems([
    {
      ...item,
      work_item_lifecycle: 'active',
      work_item_progress: 'blocked',
    },
  ]);
  const approvalBody = {
    confirmed: true,
    message: pending.approval.message,
    idempotency_key: 'approval-stale',
    target: pending.approval.target,
    target_fingerprint: pending.approval.target_fingerprint,
    snapshot_version: pending.approval.snapshot_version,
    work_item_snapshot_version: pending.approval.work_item_snapshot_version,
  };
  const stale = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/approvals/${pending.approval.handoff_id}/approve`,
    approvalBody,
    409
  );
  assert.equal(stale.code, 'work_item_conflict');
  assert.equal(h.transports.length, 0);
});

test('pending approval and DecisionRecord survive a store reload and can still be approved', async (t) => {
  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-decision-store-'));
  const interventionFile = path.join(tempDir, 'interventions.json');
  const decisionFile = path.join(tempDir, 'decisions.json');
  const items = [attentionItem()];
  const decision = {
    ok: true,
    status: 'needs_user_decision',
    decision_type: 'explicit_human_gate',
    final_prompt: '请人工确认后继续',
    recommended_next_step: { title: '人工确认' },
  };
  t.after(() => fsp.rm(tempDir, { recursive: true, force: true }));

  const firstStore = new InterventionStore({ filePath: interventionFile });
  const firstDecisions = new DecisionRecordStore({ filePath: decisionFile });
  const first = await createHarness(decision, {
    items,
    store: firstStore,
    decisionStore: firstDecisions,
  });
  const listed = await getJson(first.base, '/api/work-items');
  const item = listed.items[0];
  const pending = await sendJson(
    first.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version, 'decision-persisted')
  );
  assert.equal(pending.status, 'awaiting_approval');
  assert.equal(firstDecisions.findDecisionByApprovalId(pending.approval.handoff_id).status, 'awaiting_approval');
  await first.close();

  const reloadedStore = new InterventionStore({ filePath: interventionFile });
  const reloadedDecisions = new DecisionRecordStore({ filePath: decisionFile });
  assert.equal(reloadedStore.get(pending.approval.handoff_id).status, 'created');
  assert.equal(reloadedDecisions.findDecisionByApprovalId(pending.approval.handoff_id).status, 'awaiting_approval');

  const resumed = await createHarness(decision, {
    items,
    store: reloadedStore,
    decisionStore: reloadedDecisions,
  });
  t.after(resumed.close);
  const approvalBody = {
    confirmed: true,
    message: pending.approval.message,
    idempotency_key: 'approval-after-reload',
    target: pending.approval.target,
    target_fingerprint: pending.approval.target_fingerprint,
    snapshot_version: pending.approval.snapshot_version,
    work_item_snapshot_version: pending.approval.work_item_snapshot_version,
  };
  const approved = await sendJson(
    resumed.base,
    'POST',
    `/api/work-items/${item.work_item_id}/approvals/${pending.approval.handoff_id}/approve`,
    approvalBody
  );
  assert.equal(approved.status, 'sent');
  assert.equal(resumed.transports.length, 1);
  assert.equal(reloadedDecisions.findDecisionByApprovalId(pending.approval.handoff_id).status, 'approved_sent');
});

test('turn completion event triggers the next automatic advance', async (t) => {
  const decision = {
    ok: true,
    status: 'ready',
    decision_type: 'ordinary_implementation',
    final_prompt: '继续运行测试',
    recommended_next_step: { title: '继续运行测试' },
  };
  let turnComplete = false;
  let current = currentTarget();
  const h = await createHarness(decision, {
    readCurrentTarget: async (target = {}) => {
      if (turnComplete && target.expected_prompt) {
        return {
          ...current,
          response_evidence: {
            message_id: 'assistant-after-turn',
            timestamp: '2026-11-23T00:01:00.000Z',
            source: 'session_message',
          },
        };
      }
      return current;
    },
  });
  t.after(h.close);

  const listed = await getJson(h.base, '/api/work-items');
  const item = listed.items[0];
  const first = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version, 'decision-turn-1')
  );
  assert.equal(first.status, 'sent');
  assert.equal(h.transports.length, 1);

  turnComplete = true;
  current = {
    ...current,
    snapshot: {
      ...current.snapshot,
      message_count: 4,
      last_activity: '2026-11-23T00:01:00.000Z',
      last_role: 'assistant',
    },
    activity: {
      ...current.activity,
      message_count: 4,
      last_activity: '2026-11-23T00:01:00.000Z',
    },
  };
  const summary = await h.workItemRoutes.turnWatcher.tick();
  assert.equal(summary.completed_turns, 1);
  assert.equal(h.decisionCalls.length, 2);
  assert.equal(h.transports.length, 2);
  assert.equal(h.decisionStore.listTurnEvents().length, 1);
  const turnEvent = h.decisionStore.listTurnEvents()[0];
  assert.equal(turnEvent.status, 'completed');
  assert.match(turnEvent.result.decision_id, /^decision-/);
  assert.deepEqual(
    h.decisionStore
      .listDecisions()
      .map((record) => record.status)
      .sort(),
    ['auto_sent', 'turn_completed']
  );
  turnComplete = false;
  await h.workItemRoutes.turnWatcher.tick();
  assert.equal(h.decisionStore.listTurnEvents().length, 1);

  const history = await getJson(h.base, `/api/work-items/${item.work_item_id}/history`);
  contracts.schemas.WorkItemHistoryResponse.parse(history);
  assert.equal(history.decisions.length, 2);
  assert.equal(history.turn_events.length, 1);
  assert.equal(history.turn_events[0].status, 'completed');

  const firstPage = await getJson(
    h.base,
    `/api/work-items/${item.work_item_id}/history?limit=1&decision_offset=0&turn_offset=0`
  );
  contracts.schemas.WorkItemHistoryResponse.parse(firstPage);
  assert.equal(firstPage.decisions.length, 1);
  assert.equal(firstPage.turn_events.length, 1);
  assert.equal(firstPage.page.decision_total, 2);
  assert.equal(firstPage.page.turn_event_total, 1);
  assert.equal(firstPage.page.has_more_decisions, true);
  assert.equal(firstPage.page.has_more_turn_events, false);

  const filtered = await getJson(
    h.base,
    `/api/work-items/${item.work_item_id}/history?decision_status=auto_sent&turn_status=completed`
  );
  assert.deepEqual(
    filtered.decisions.map((decision) => decision.status),
    ['auto_sent']
  );
  assert.deepEqual(
    filtered.turn_events.map((event) => event.status),
    ['completed']
  );
  const invalidQuery = await getJson(h.base, `/api/work-items/${item.work_item_id}/history?limit=0`, 400);
  assert.match(invalidQuery.error, /limit/);
  const invalidStatus = await getJson(
    h.base,
    `/api/work-items/${item.work_item_id}/history?decision_status=unknown`,
    400
  );
  assert.match(invalidStatus.error, /decision_status/);
});

test('session file watch triggers the next advance without waiting for a reconcile poll', async (t) => {
  const decision = {
    ok: true,
    status: 'ready',
    decision_type: 'ordinary_implementation',
    final_prompt: '继续运行测试',
    recommended_next_step: { title: '继续运行测试' },
  };
  let turnComplete = false;
  let current = currentTarget();
  const watches = [];
  const h = await createHarness(decision, {
    readCurrentTarget: async (target = {}) => {
      if (turnComplete && target.expected_prompt) {
        turnComplete = false;
        return {
          ...current,
          response_evidence: {
            message_id: 'assistant-watch',
            timestamp: '2026-11-23T00:02:00.000Z',
            source: 'session_message',
          },
        };
      }
      return current;
    },
    routeOptions: {
      enableTurnWatcher: true,
      reconcileIntervalMs: 60000,
      turnWatcherIntervalMs: 60000,
      resolveSessionFile: async () => '/tmp/session.jsonl',
      watchSessionFile: (_filePath, onChange) => {
        const entry = { onChange, closed: false };
        watches.push(entry);
        return {
          on() {},
          close() {
            entry.closed = true;
          },
        };
      },
    },
  });
  t.after(h.close);

  const listed = await getJson(h.base, '/api/work-items');
  const item = listed.items[0];
  const first = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version, 'decision-watch-1')
  );
  assert.equal(first.status, 'sent');
  for (let i = 0; i < 100 && watches.length === 0; i++) await sleep(10);
  assert.equal(watches.length, 1);
  assert.equal(watches[0].closed, false);

  turnComplete = true;
  current = {
    ...current,
    snapshot: {
      ...current.snapshot,
      message_count: 4,
      last_activity: '2026-11-23T00:02:00.000Z',
      last_role: 'assistant',
    },
    activity: {
      ...current.activity,
      message_count: 4,
      last_activity: '2026-11-23T00:02:00.000Z',
    },
  };
  watches[0].onChange();
  for (let i = 0; i < 200 && h.transports.length < 2; i++) await sleep(10);
  assert.equal(h.transports.length, 2);
  assert.equal(watches[0].closed, true);
  assert.equal(h.decisionStore.listTurnEvents()[0].status, 'completed');
});

test('Work Item event SSE publishes watcher failure notifications for the page', async (t) => {
  const h = await createHarness(
    {
      ok: true,
      status: 'ready',
      decision_type: 'ordinary_implementation',
      final_prompt: '继续',
      recommended_next_step: { title: '继续' },
    },
    {
      routeOptions: {
        enableTurnWatcher: true,
        reconcileIntervalMs: 60000,
        turnWatcherIntervalMs: 60000,
        resolveSessionFile: async () => '/tmp/session.jsonl',
        watchSessionFile: () => {
          throw new Error('watch failed');
        },
      },
    }
  );
  t.after(h.close);
  const sse = await connectSse(`${h.base}/api/work-items/events`);
  t.after(sse.close);
  await sse.waitFor('connected');
  const listed = await getJson(h.base, '/api/work-items');
  const item = listed.items[0];
  await sendJson(
    h.base,
    'POST',
    `/api/work-items/${item.work_item_id}/advance`,
    advanceBody(listed.snapshot_version, 'decision-watch-failure')
  );
  const event = await sse.waitForMatching(
    (entry) => entry.event === 'work-item-event' && entry.data.type === 'turn_watch_error'
  );
  assert.equal(event.data.type, 'turn_watch_error');
  assert.equal(event.data.message, 'watch failed');
  assert.equal(event.data.work_item_id, item.work_item_id);
});

test('shared notification settings persist quiet hours and mute SSE notifications per Work Item', async (t) => {
  const h = await createHarness({
    ok: true,
    status: 'ready',
    decision_type: 'ordinary_implementation',
    final_prompt: '继续',
    recommended_next_step: { title: '继续' },
  });
  t.after(h.close);

  const initial = await getJson(h.base, '/api/work-items/notification-settings');
  contracts.schemas.WorkItemNotificationSettingsResponse.parse(initial);
  assert.equal(initial.settings.enabled, true);

  const sse = await connectSse(`${h.base}/api/work-items/events`);
  t.after(sse.close);
  await sse.waitFor('connected');

  const updated = await sendJson(h.base, 'PUT', '/api/work-items/notification-settings', {
    enabled: true,
    quiet_hours: {
      enabled: true,
      start: '22:00',
      end: '08:00',
      timezone: 'Asia/Shanghai',
    },
    muted_work_item_ids: ['work-item-muted'],
  });
  contracts.schemas.WorkItemNotificationSettingsResponse.parse(updated);
  assert.equal(updated.settings.quiet_hours.start, '22:00');
  assert.deepEqual(updated.settings.muted_work_item_ids, ['work-item-muted']);
  const settingsEvent = await sse.waitForMatching(
    (entry) => entry.event === 'work-item-event' && entry.data.type === 'notification_settings_updated'
  );
  assert.equal(settingsEvent.data.settings.quiet_hours.timezone, 'Asia/Shanghai');
  h.workItemRoutes.eventBus.publish('turn_event_updated', {
    work_item_id: 'work-item-muted',
    status: 'failed',
    last_error: 'boom',
  });
  const event = await sse.waitForMatching(
    (entry) => entry.event === 'work-item-event' && entry.data.type === 'turn_event_updated'
  );
  assert.equal(event.data.notification_allowed, false);
});

test('a decision cannot close a changed executor or reuse another executor’s key', async (t) => {
  const terminal = { status: 'completed', decision_type: 'ordinary_implementation', final_prompt: '' };
  let current = currentTarget();
  const ref = attentionItem().session_refs[0];
  const h = await createHarness(terminal, {
    items: [attentionItem({ session_refs: [ref, { ...ref, session_id: 'session-2' }] })],
    readCurrentTarget: async () => current,
    routeOptions: {
      requestDecisionAgent: async () => {
        current = currentTarget({ snapshot: { ...current.snapshot, history_hash: 'updated' } });
        return { ok: true, decision: terminal };
      },
    },
  });
  t.after(h.close);
  const listed = await getJson(h.base, '/api/work-items');
  const url = `/api/work-items/${listed.items[0].work_item_id}/advance`;
  const body = advanceBody(listed.snapshot_version);
  assert.equal((await sendJson(h.base, 'POST', url, body, 409)).code, 'stale_context');
  assert.equal(h.decisionStore.listDecisions().length, 0);
  assert.equal((await sendJson(h.base, 'POST', url, body)).status, 'completed');
  const conflict = await sendJson(h.base, 'POST', url, { ...body, session_id: 'session-2' }, 409);
  assert.equal(conflict.code, 'duplicate_decision');
  assert.equal(h.transports.length, 0);
});

test('invalid context and unresolved conflicts require approval even for ordinary implementation', async (t) => {
  const h = await createHarness({
    status: 'ready',
    decision_type: 'ordinary_implementation',
    final_prompt: '继续修复',
    conflicts: ['目标冲突'],
    missing: ['授权'],
    context_available: false,
  });
  t.after(h.close);
  const listed = await getJson(h.base, '/api/work-items');
  const result = await sendJson(
    h.base,
    'POST',
    `/api/work-items/${listed.items[0].work_item_id}/advance`,
    advanceBody(listed.snapshot_version)
  );
  assert.equal(result.status, 'awaiting_approval');
  for (const reason of ['conflicting_evidence', 'missing_evidence', 'decision_context_incomplete']) {
    assert.ok(result.approval.approval_reasons.includes(reason));
  }
  assert.equal(h.transports.length, 0);
});

test('concurrent advances reserve one decision and only replay after dispatch', async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let calls = 0;
  const h = await createHarness(null, {
    routeOptions: {
      requestDecisionAgent: async () => {
        calls++;
        started.resolve();
        await release.promise;
        return {
          ok: true,
          decision: { status: 'ready', decision_type: 'ordinary_implementation', final_prompt: '运行测试' },
        };
      },
    },
  });
  t.after(h.close);
  const listed = await getJson(h.base, '/api/work-items');
  const url = `/api/work-items/${listed.items[0].work_item_id}/advance`;
  const body = advanceBody(listed.snapshot_version);
  const first = sendJson(h.base, 'POST', url, body);
  await started.promise;
  try {
    const pending = await sendJson(h.base, 'POST', url, body, 409);
    assert.equal(pending.code, 'decision_in_progress');
  } finally {
    release.resolve();
  }
  const result = await first;
  assert.equal(result.status, 'sent');
  const replay = await sendJson(h.base, 'POST', url, body);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.decision_id, result.decision_id);
  assert.equal(calls, 1);
  assert.equal(h.transports.length, 1);
});

test('approval without a native receipt remains unknown on replay and never sends twice', async (t) => {
  let sends = 0;
  const h = await createHarness(
    { status: 'needs_user_decision', decision_type: 'explicit_human_gate', final_prompt: '继续' },
    {
      routeOptions: {
        sessionTransport: async () => {
          sends++;
          return { ok: true, accepted: true, receipt_id: ' ' };
        },
      },
    }
  );
  t.after(h.close);
  const listed = await getJson(h.base, '/api/work-items');
  const url = `/api/work-items/${listed.items[0].work_item_id}/advance`;
  const result = await sendJson(h.base, 'POST', url, advanceBody(listed.snapshot_version));
  const { approval } = result;
  const body = {
    confirmed: true,
    message: approval.message,
    idempotency_key: 'approval',
    target: approval.target,
    target_fingerprint: approval.target_fingerprint,
    snapshot_version: approval.snapshot_version,
    work_item_snapshot_version: approval.work_item_snapshot_version,
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await sendJson(h.base, 'POST', approval.approval_url, body, 503);
    assert.equal(response.code, 'delivery_unknown');
    assert.equal(h.decisionStore.getDecision(result.decision_id).status, 'delivery_unknown');
  }
  assert.equal(sends, 1);
});
