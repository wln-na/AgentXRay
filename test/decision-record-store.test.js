const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { DecisionRecordStore } = require('../lib/decision-record-store');

test('DecisionRecordStore persists decisions and deduplicates turn completion events', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-decisions-'));
  const filePath = path.join(dir, 'decisions.json');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const store = new DecisionRecordStore({ filePath });
  const decision = store.createDecision({
    decision_key: 'advance:key-1',
    work_item_id: 'work-item-1',
    work_item_snapshot_version: 'work-items-1',
    target: { platform: 'codex', agent: null, session_id: 's1' },
    target_fingerprint: 'target-1',
    snapshot_version: 'snapshot-1',
    decision: { status: 'ready', decision_type: 'ordinary_implementation', final_prompt: '继续' },
    policy: { approval_required: false },
    approval_id: 'handoff-1',
    status: 'auto_sent',
  });
  const event = store.appendTurnEvent({
    handoff_id: 'handoff-1',
    decision_id: decision.decision.decision_id,
    work_item_id: 'work-item-1',
    evidence: { message_id: 'm1' },
  });
  const duplicate = store.appendTurnEvent({
    handoff_id: 'handoff-1',
    decision_id: decision.decision.decision_id,
    work_item_id: 'work-item-1',
    evidence: { message_id: 'm1' },
  });
  assert.equal(event.ok, true);
  assert.equal(duplicate.duplicate, true);

  const reloaded = new DecisionRecordStore({ filePath });
  assert.equal(reloaded.findDecisionByKey('advance:key-1').status, 'auto_sent');
  assert.equal(reloaded.listTurnEvents({ status: 'pending' }).length, 1);
  assert.equal(reloaded.getTurnEvent(event.event.event_id).handoff_id, 'handoff-1');
});

test('DecisionRecordStore ignores malformed JSON and rewrites a valid store', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-decisions-corrupt-'));
  const filePath = path.join(dir, 'decisions.json');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  await fsp.writeFile(filePath, '{broken');
  const store = new DecisionRecordStore({ filePath });
  assert.deepEqual(store.listDecisions(), []);
  store.createDecision({
    decision_key: 'advance:key-2',
    work_item_id: 'work-item-2',
    work_item_snapshot_version: 'work-items-2',
    target: { platform: 'codex', agent: null, session_id: 's2' },
    target_fingerprint: 'target-2',
    snapshot_version: 'snapshot-2',
    decision: { status: 'completed', decision_type: 'ordinary_implementation', final_prompt: '' },
    policy: { approval_required: false },
    status: 'completed',
  });
  assert.equal(new DecisionRecordStore({ filePath }).listDecisions().length, 1);
});
