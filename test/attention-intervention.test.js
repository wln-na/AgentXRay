const test = require('node:test');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const express = require('express');

const mountAttentionRoutes = require('../lib/routes/attention');
const {
  InterventionStore,
  sameContext,
  sameIdentity,
  snapshotVersion,
  targetFingerprint,
  findResponseEvidence,
  isClosed,
  publicRecord,
} = require('../lib/attention-intervention');
const contracts = require('../lib/contracts');
const { sendJson } = require('./helpers');

function target(overrides = {}) {
  const value = {
    platform: 'codex',
    agent: null,
    session_id: 'session-1',
    title: 'Fix task',
    cwd: '/tmp/project',
    project_path: '/tmp/project',
    snapshot: { message_count: 2, history_hash: 'baseline', last_activity: '2026-11-18T00:00:00.000Z' },
    activity: { message_count: 2, last_activity: '2026-11-18T00:00:00.000Z', modified_at: '2026-11-18T00:00:00.000Z' },
    ...overrides,
  };
  return { ...value, target_fingerprint: targetFingerprint(value) };
}

function createApp(options = {}) {
  const app = express();
  app.use(express.json());
  mountAttentionRoutes(app, {
    listAttentionItems: async () => [
      {
        attention_id: 'attention-aaaaaaaaaaaa',
        title: 'Fix task',
        reason: 'Waiting for a choice',
        pending: ['Choose a plan'],
        confidence: 'high',
        session_refs: [
          {
            platform: 'codex',
            session_id: 'session-1',
            agent: null,
            title: 'Fix task',
            cwd: '/tmp/project',
            project_path: '/tmp/project',
            evidence: [],
          },
        ],
      },
    ],
    ...options,
  });
  const server = app.listen(0, '127.0.0.1');
  return new Promise((resolve) =>
    server.once('listening', () =>
      resolve({
        base: `http://127.0.0.1:${server.address().port}`,
        close: () =>
          new Promise((done) => {
            server.close(done);
            server.closeAllConnections();
          }),
      })
    )
  );
}

async function create(base, overrides = {}) {
  const result = await sendJson(
    base,
    'POST',
    '/api/attention/attention-aaaaaaaaaaaa/interventions',
    {
      ...target(),
      user_request: 'Original rough draft',
      idempotency_key: crypto.randomUUID(),
      ...overrides,
    },
    201
  );
  contracts.schemas.AttentionInterventionResponse.parse(result);
  return result.intervention;
}
function approved(record, overrides = {}) {
  return {
    message: 'Final edited and confirmed prompt',
    confirmed: true,
    idempotency_key: 'send-key',
    target: record.target,
    target_fingerprint: record.target_fingerprint,
    snapshot_version: record.snapshot_version,
    ...overrides,
  };
}
function send(base, record, body, status = 200) {
  return sendJson(base, 'POST', `/api/attention/interventions/${record.handoff_id}/send`, body, status);
}
const receipt = { ok: true, accepted: true, receipt_id: 'receipt-1' };

test('identity excludes cosmetic title; context version detects same-count edits', () => {
  const current = target();
  const renamed = target({ title: 'New label' });
  assert.equal(sameIdentity(current, renamed), true);
  assert.equal(targetFingerprint(current), targetFingerprint(renamed));
  const changed = target({ snapshot: { ...current.snapshot, history_hash: 'edited' } });
  assert.equal(sameContext(current, changed), false);
  assert.notEqual(snapshotVersion(current), snapshotVersion(changed));
  assert.equal(isClosed({ status: 'completed' }), false);
  assert.equal(isClosed({ archived: true }), true);
});

test('store expiry does not erase accepted or ambiguous delivery receipts', () => {
  let now = Date.parse('2026-11-18T00:00:00Z');
  const store = new InterventionStore({ ttlMs: 1000, clock: () => now, maxRecords: 4 });
  const records = ['created', 'sending', 'awaiting_agent', 'delivery_unknown'].map((status, index) => {
    const result = store.create({
      attention_id: 'a',
      target: target(),
      user_request: 'draft',
      idempotency_key: `key-${index}`,
    });
    store.update(result.record.handoff_id, { status, delivery: receipt, send_attempt: { key: 'private' } });
    return result.record;
  });
  assert.equal(store.create({}).code, 'capacity_exceeded');
  now += 1001;
  assert.deepEqual(
    records.map((record) => store.get(record.handoff_id).status),
    ['expired', 'sending', 'awaiting_agent', 'delivery_unknown']
  );
  assert.equal(records[2].delivery.receipt_id, 'receipt-1');
  assert.equal(publicRecord(records[2]).send_attempt, undefined);
});

test('only the final approved text is sent; same request replays one receipt', async (t) => {
  const sends = [];
  const app = await createApp({
    readCurrentTarget: async () => target(),
    sessionTransport: async (payload) => {
      sends.push(payload);
      return receipt;
    },
  });
  t.after(app.close);
  const record = await create(app.base);
  assert.deepEqual(record.pending, ['Choose a plan']);
  assert.equal(record.reason, 'Waiting for a choice');
  await send(app.base, record, {}, 400);
  const result = await send(app.base, record, approved(record));
  assert.equal(result.intervention.status, 'awaiting_agent');
  contracts.schemas.AttentionInterventionResponse.parse(result);
  assert.equal(sends[0].prompt, 'Final edited and confirmed prompt');
  assert.equal(sends[0].session_id, 'session-1');
  assert.equal((await send(app.base, record, approved(record))).intervention.delivery.receipt_id, 'receipt-1');
  assert.equal(sends.length, 1);
  assert.equal(
    (await send(app.base, record, approved(record, { message: 'Changed later' }), 409)).code,
    'duplicate_send'
  );
});

test('default intervention transport is AgentXRay native session transport', async (t) => {
  const sends = [];
  const app = await createApp({
    readCurrentTarget: async () => target(),
    sessionTransport: async (payload) => {
      sends.push(payload);
      return { ok: true, accepted: true, receipt_id: 'native-receipt', transport: 'native-session' };
    },
  });
  t.after(app.close);
  const record = await create(app.base);
  const result = await send(app.base, record, approved(record));
  assert.equal(result.intervention.status, 'awaiting_agent');
  assert.equal(result.intervention.delivery.transport, 'native-session');
  assert.equal(sends[0].platform, 'codex');
  assert.equal(sends[0].session_id, 'session-1');
  assert.equal(sends[0].prompt, 'Final edited and confirmed prompt');
});

test('unsupported native platforms fail without an acceptance receipt', async (t) => {
  const app = await createApp({
    listAttentionItems: async () => [
      {
        attention_id: 'attention-aaaaaaaaaaaa',
        title: 'Fix task',
        reason: 'Waiting for a choice',
        pending: ['Choose a plan'],
        confidence: 'high',
        session_refs: [
          {
            platform: 'cursor',
            session_id: 'session-1',
            agent: null,
            title: 'Fix task',
            cwd: '/tmp/project',
            project_path: '/tmp/project',
            evidence: [],
          },
        ],
      },
    ],
    readCurrentTarget: async () => target({ platform: 'cursor' }),
    sessionTransport: async () => ({
      ok: false,
      code: 'platform_send_unsupported',
      message: 'AgentXRay native sending is not supported for platform cursor',
      status: 501,
    }),
  });
  t.after(app.close);
  const record = await create(app.base, target({ platform: 'cursor' }));
  const result = await send(app.base, record, approved(record), 501);
  assert.equal(result.code, 'platform_send_unsupported');
  assert.equal(result.message, 'AgentXRay native sending is not supported for platform cursor');
});

test('target, agent, fingerprint, context and explicit confirmation are mandatory', async (t) => {
  let sent = 0;
  const app = await createApp({
    readCurrentTarget: async () => target(),
    sessionTransport: async () => {
      sent++;
      return receipt;
    },
  });
  t.after(app.close);
  const record = await create(app.base);
  for (const patch of [
    { target: { ...record.target, session_id: 'other' } },
    { target: { ...record.target, agent: 'other-agent' } },
    { target_fingerprint: 'wrong' },
  ])
    assert.equal((await send(app.base, record, approved(record, patch), 409)).code, 'target_mismatch');
  assert.equal(
    (await send(app.base, record, approved(record, { snapshot_version: 'old' }), 409)).code,
    'stale_context'
  );
  await send(app.base, record, approved(record, { confirmed: false }), 400);
  assert.equal(sent, 0);
});

test('current session is reread and rejects missing, closed, relocated or edited targets', async (t) => {
  let current = target();
  let sent = 0;
  const app = await createApp({
    readCurrentTarget: async () => current,
    sessionTransport: async () => {
      sent++;
      return receipt;
    },
  });
  t.after(app.close);
  const record = await create(app.base);
  for (const [next, code, status] of [
    [null, 'target_not_found', 404],
    [target({ closed: true }), 'session_closed', 409],
    [target({ cwd: '/wrong/project' }), 'target_mismatch', 409],
    [target({ snapshot: { ...current.snapshot, history_hash: 'edited' } }), 'stale_context', 409],
  ]) {
    current = next;
    assert.equal((await send(app.base, record, approved(record), status)).code, code);
  }
  assert.equal(sent, 0);
});

test('concurrent sends reserve before asynchronous target validation', async (t) => {
  let unblock;
  let hold = false;
  let sends = 0;
  const app = await createApp({
    readCurrentTarget: async () => {
      if (hold)
        await new Promise((resolve) => {
          unblock = resolve;
        });
      return target();
    },
    sessionTransport: async () => {
      sends++;
      return receipt;
    },
  });
  t.after(app.close);
  const record = await create(app.base);
  hold = true;
  const first = send(app.base, record, approved(record));
  while (!unblock) await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await send(app.base, record, approved(record), 409)).code, 'send_in_progress');
  unblock();
  await first;
  assert.equal(sends, 1);
});

test('unknown delivery blocks resending and never pretends to advance', async (t) => {
  let sends = 0;
  const app = await createApp({
    readCurrentTarget: async () => target(),
    sessionTransport: async () => {
      sends++;
      throw new Error('timeout');
    },
  });
  t.after(app.close);
  const record = await create(app.base);
  assert.equal((await send(app.base, record, approved(record), 503)).code, 'delivery_unknown');
  const replay = await send(app.base, record, approved(record));
  assert.equal(replay.intervention.status, 'delivery_unknown');
  assert.equal(replay.accepted, false);
  assert.equal(replay.receipt_id, undefined);
  assert.equal(sends, 1);
});

test('accepted receipts survive expiry and advance only with matching request/reply evidence', async (t) => {
  let now = Date.now();
  const store = new InterventionStore({ ttlMs: 1000, clock: () => now });
  let current = target();
  const app = await createApp({ store, readCurrentTarget: async () => current, sessionTransport: async () => receipt });
  t.after(app.close);
  const record = await create(app.base);
  await send(app.base, record, approved(record));
  now += 2000;
  const status = () =>
    sendJson(app.base, 'GET', `/api/attention/interventions/${record.handoff_id}/status`, undefined, 200);
  assert.equal((await status()).intervention.status, 'awaiting_agent');
  current = { ...target(), response_evidence: { message_id: 'reply-3', timestamp: null, source: 'session_message' } };
  const advanced = (await status()).intervention;
  assert.equal(advanced.status, 'advanced');
  assert.equal(advanced.phase_evidence.message_id, 'reply-3');
});

test('phase evidence requires the approved user text followed by a substantive assistant reply', () => {
  const message = (role, text, id) => ({ role, content: [{ text }], id });
  const baseline = [message('user', 'old'), message('assistant', 'old reply')];
  assert.equal(findResponseEvidence([...baseline, message('assistant', 'unrelated')], 'final', 2), null);
  assert.equal(
    findResponseEvidence([...baseline, message('user', 'final'), message('toolResult', 'done')], 'final', 2),
    null
  );
  assert.equal(
    findResponseEvidence([...baseline, message('user', 'final'), message('assistant', 'reply', 'evidence')], 'final', 2)
      .message_id,
    'evidence'
  );
});

test('cross-origin writes and attention membership with wrong agent are rejected', async (t) => {
  const app = await createApp({ readCurrentTarget: async () => target() });
  t.after(app.close);
  const response = await fetch(`${app.base}/api/attention/attention-aaaaaaaaaaaa/interventions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://external.example' },
    body: '{}',
  });
  assert.equal(response.status, 403);
  const mismatch = await sendJson(
    app.base,
    'POST',
    '/api/attention/attention-aaaaaaaaaaaa/interventions',
    {
      ...target({ agent: 'other-agent' }),
      user_request: 'draft',
      idempotency_key: 'membership',
    },
    409
  );
  assert.equal(mismatch.code, 'target_mismatch');
});

test('lifecycle state blocks archived and deleted intervention targets before transport', async (t) => {
  let lifecycle = 'archived';
  let sends = 0;
  const app = await createApp({
    readCurrentTarget: async () => target(),
    getSessionLifecycle: async () => ({ lifecycle }),
    sessionTransport: async () => {
      sends++;
      return receipt;
    },
  });
  t.after(app.close);
  const archived = await sendJson(
    app.base,
    'POST',
    '/api/attention/attention-aaaaaaaaaaaa/interventions',
    { ...target(), user_request: 'draft', idempotency_key: 'archived' },
    409
  );
  assert.equal(archived.code, 'session_archived');
  lifecycle = 'deleted';
  const deleted = await sendJson(
    app.base,
    'POST',
    '/api/attention/attention-aaaaaaaaaaaa/interventions',
    { ...target(), user_request: 'draft', idempotency_key: 'deleted' },
    409
  );
  assert.equal(deleted.code, 'session_deleted');
  assert.equal(sends, 0);
});

test('a preview cannot silently rebind to a changed session when creating an intervention', async (t) => {
  const app = await createApp({ readCurrentTarget: async () => target() });
  t.after(app.close);
  const changed = await sendJson(
    app.base,
    'POST',
    '/api/attention/attention-aaaaaaaaaaaa/interventions',
    {
      ...target(),
      snapshot: { ...target().snapshot, history_hash: 'old' },
      user_request: 'Inspect',
      idempotency_key: 'stale-preview',
    },
    409
  );
  assert.equal(changed.code, 'stale_context');
});
