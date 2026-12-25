const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DECISION_STORE_VERSION = 1;
const DECISION_STATUSES = Object.freeze([
  'awaiting_approval',
  'auto_sent',
  'approved_sent',
  'completed',
  'turn_completed',
  'failed',
  'delivery_unknown',
  'expired',
]);
const TURN_EVENT_STATUSES = Object.freeze(['pending', 'completed', 'failed', 'stopped']);

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function emptyStore() {
  return { version: DECISION_STORE_VERSION, decisions: [], turn_events: [] };
}

function normalizeDecision(value) {
  if (!value || typeof value !== 'object' || typeof value.decision_id !== 'string') return null;
  return {
    ...value,
    status: DECISION_STATUSES.includes(value.status) ? value.status : 'failed',
    created_at: clean(value.created_at) || nowIso(),
    updated_at: clean(value.updated_at) || clean(value.created_at) || nowIso(),
  };
}

function normalizeTurnEvent(value) {
  if (!value || typeof value !== 'object' || typeof value.event_id !== 'string') return null;
  return {
    ...value,
    status: TURN_EVENT_STATUSES.includes(value.status) ? value.status : 'pending',
    attempts: Number.isInteger(value.attempts) && value.attempts >= 0 ? value.attempts : 0,
    created_at: clean(value.created_at) || nowIso(),
    updated_at: clean(value.updated_at) || clean(value.created_at) || nowIso(),
  };
}

class DecisionRecordStore {
  constructor({ filePath = null, clock = () => Date.now() } = {}) {
    this.filePath = filePath;
    this.clock = clock;
    this.store = emptyStore();
    if (this.filePath) this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.store = {
        version: DECISION_STORE_VERSION,
        decisions: Array.isArray(parsed?.decisions) ? parsed.decisions.map(normalizeDecision).filter(Boolean) : [],
        turn_events: Array.isArray(parsed?.turn_events)
          ? parsed.turn_events.map(normalizeTurnEvent).filter(Boolean)
          : [],
      };
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return;
      throw new Error(`Decision state is unreadable: ${error.message}`);
    }
  }

  persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    const content = JSON.stringify(this.store, null, 2);
    fs.writeFileSync(tempPath, `${content}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }

  createDecision({
    decision_key,
    work_item_id,
    work_item_snapshot_version,
    target,
    target_fingerprint,
    snapshot_version,
    decision,
    policy,
    approval_id = null,
    status,
    auto_advance_depth = 0,
    trigger_event_id = null,
    now = this.clock(),
  }) {
    const existing = this.store.decisions.find((record) => record.decision_key === decision_key);
    if (existing) return { ok: false, code: 'duplicate_decision', decision: structuredClone(existing) };
    const timestamp = nowIso(now);
    const record = {
      decision_id: `decision-${crypto.randomUUID()}`,
      decision_key,
      work_item_id,
      work_item_snapshot_version,
      target,
      target_fingerprint,
      snapshot_version,
      decision,
      policy,
      approval_id,
      status: DECISION_STATUSES.includes(status) ? status : 'failed',
      auto_advance_depth,
      trigger_event_id,
      created_at: timestamp,
      updated_at: timestamp,
    };
    this.store.decisions.push(record);
    this.persist();
    return { ok: true, decision: structuredClone(record) };
  }

  getDecision(decisionId) {
    const decision = this.store.decisions.find((record) => record.decision_id === decisionId);
    return decision ? structuredClone(decision) : null;
  }

  findDecisionByKey(decisionKey) {
    const decision = this.store.decisions.find((record) => record.decision_key === decisionKey);
    return decision ? structuredClone(decision) : null;
  }

  findDecisionByApprovalId(approvalId) {
    const decision = this.store.decisions.find((record) => record.approval_id === approvalId);
    return decision ? structuredClone(decision) : null;
  }

  updateDecision(decisionId, patch) {
    const decision = this.store.decisions.find((record) => record.decision_id === decisionId);
    if (!decision) return null;
    Object.assign(decision, patch, { updated_at: nowIso(this.clock()) });
    this.persist();
    return structuredClone(decision);
  }

  listDecisions({ workItemId = null, status = null } = {}) {
    return this.store.decisions
      .filter((record) => (!workItemId || record.work_item_id === workItemId) && (!status || record.status === status))
      .map((record) => structuredClone(record));
  }

  appendTurnEvent({ handoff_id, decision_id, work_item_id, evidence, now = this.clock() }) {
    const existing = this.store.turn_events.find((event) => event.handoff_id === handoff_id);
    if (existing) return { ok: true, duplicate: true, event: structuredClone(existing) };
    const timestamp = nowIso(now);
    const event = {
      event_id: `turn-event-${crypto.randomUUID()}`,
      type: 'turn_completed',
      handoff_id,
      decision_id,
      work_item_id,
      evidence,
      status: 'pending',
      attempts: 0,
      last_error: null,
      next_attempt_at: null,
      result: null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    this.store.turn_events.push(event);
    this.persist();
    return { ok: true, duplicate: false, event: structuredClone(event) };
  }

  getTurnEvent(eventId) {
    const event = this.store.turn_events.find((entry) => entry.event_id === eventId);
    return event ? structuredClone(event) : null;
  }

  updateTurnEvent(eventId, patch) {
    const event = this.store.turn_events.find((entry) => entry.event_id === eventId);
    if (!event) return null;
    Object.assign(event, patch, { updated_at: nowIso(this.clock()) });
    this.persist();
    return structuredClone(event);
  }

  listTurnEvents({ status = null, workItemId = null } = {}) {
    return this.store.turn_events
      .filter((event) => (!status || event.status === status) && (!workItemId || event.work_item_id === workItemId))
      .map((event) => structuredClone(event));
  }
}

module.exports = {
  DECISION_STATUSES,
  DECISION_STORE_VERSION,
  DecisionRecordStore,
  TURN_EVENT_STATUSES,
  emptyStore,
  normalizeDecision,
  normalizeTurnEvent,
};
