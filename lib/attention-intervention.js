const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { resolveDir } = require('./config');
const { PLATFORMS } = require('./platforms');

const DEFAULT_TTL_MS = 15 * 60 * 1000;
const INTERVENTION_STORE_VERSION = 1;
const DEFAULT_RETENTION_MS = 24 * 60 * 60 * 1000;
const WORK_ITEM_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const INTERVENTION_STATUSES = Object.freeze([
  'created',
  'sending',
  'awaiting_agent',
  'advanced',
  'delivery_unknown',
  'failed',
  'expired',
]);

function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((out, key) => {
        out[key] = stableJson(value[key]);
        return out;
      }, {});
  }
  return value;
}

function targetFingerprint(target) {
  const identity = stableJson({
    platform: target.platform,
    agent: target.agent || null,
    session_id: target.session_id,
    cwd: target.cwd || null,
    project_path: target.project_path || null,
  });
  return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 32);
}

function snapshotVersion(target) {
  const snapshot = stableJson({ snapshot: target.snapshot || null, activity: target.activity || null });
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex').slice(0, 32);
}

function targetIdentity(target) {
  return {
    platform: target.platform,
    agent: target.agent || null,
    session_id: target.session_id,
    cwd: target.cwd || null,
    project_path: target.project_path || null,
  };
}

function sameIdentity(left, right) {
  return JSON.stringify(stableJson(targetIdentity(left))) === JSON.stringify(stableJson(targetIdentity(right)));
}

function sameContext(left, right) {
  return (
    JSON.stringify(stableJson({ snapshot: left.snapshot, activity: left.activity })) ===
    JSON.stringify(stableJson({ snapshot: right.snapshot, activity: right.activity }))
  );
}

function isClosed(session) {
  return session?.archived === true || ['closed', 'archived'].includes(session?.status);
}

async function readCurrentTarget(
  { platform: platformId, session_id: sessionId, agent = null, expected_prompt, baseline_count } = {},
  { onMessages } = {}
) {
  const platform = PLATFORMS[platformId];
  if (!platform || !sessionId || typeof platform.getSession !== 'function') return null;
  const dir = resolveDir(undefined, platform.defaultDir());
  const payload = await platform.getSession(dir, sessionId, agent ? { agent } : {});
  if (!payload?.session) return null;
  const session = payload.session;
  if (session.id && session.id !== sessionId) return null;
  const stat = session.filePath ? await fsp.stat(session.filePath).catch(() => null) : null;
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const last = messages.at(-1);
  const lastActivity = last?.timestamp || session.lastActivity || session.timestamp || null;
  const messageCount = messages.length;
  const snapshot = {
    last_activity: lastActivity,
    message_count: messageCount,
    history_hash: crypto.createHash('sha256').update(JSON.stringify(messages)).digest('hex'),
    last_role: last?.role || session.lastRole || null,
    last_turn_outcome: session.lastTurnOutcome || null,
    status: session.status || null,
    archived: session.archived === true,
  };
  const activity = {
    last_activity: lastActivity,
    message_count: messageCount,
    modified_at: stat?.mtime?.toISOString() || null,
  };
  // Project evidence from the exact messages hashed above, never from a second session lookup.
  onMessages?.(messages);
  const responseEvidence = findResponseEvidence(messages, expected_prompt, baseline_count);
  const target = {
    platform: platformId,
    agent: agent || session.agent || null,
    session_id: sessionId,
    title: clean(session.title || session.bestTitle || session.firstUserMessage) || sessionId,
    cwd: clean(session.cwd),
    project_path: clean(session.projectPath || session.project_path || session.cwd),
    snapshot,
    activity,
  };
  return {
    ...target,
    target_fingerprint: targetFingerprint(target),
    closed: isClosed(session),
    response_evidence: responseEvidence,
  };
}

// A changed timestamp alone cannot prove the approved request was handled.
function findResponseEvidence(messages, prompt, baselineCount) {
  if (!prompt || !Number.isInteger(baselineCount)) return null;
  const text = (message) =>
    (message.content || [])
      .map((part) => part.text || '')
      .join('\n')
      .trim();
  const tail = messages.slice(baselineCount);
  const userIndex = tail.findIndex((message) => message.role === 'user' && text(message) === prompt.trim());
  if (userIndex < 0) return null;
  const reply = tail.slice(userIndex + 1).find((message) => message.role === 'assistant' && text(message));
  return reply ? { message_id: reply.id || null, timestamp: reply.timestamp || null, source: 'session_message' } : null;
}

function errorResult(code, message, status, details = undefined) {
  return { ok: false, code, message, status, ...(details ? { details } : {}) };
}

class InterventionStore {
  constructor({ ttlMs = DEFAULT_TTL_MS, clock = () => Date.now(), maxRecords = 1000, filePath = null } = {}) {
    this.ttlMs = ttlMs;
    this.maxRecords = maxRecords;
    this.clock = clock;
    this.filePath = filePath;
    this.records = new Map();
    this.listeners = new Set();
    if (this.filePath) this.load();
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notify(record, change, meta = {}) {
    for (const listener of this.listeners) {
      try {
        Promise.resolve(listener({ type: change, ...meta, record: structuredClone(record) })).catch(() => {});
      } catch {
        /* Store observers must not break persistence or delivery. */
      }
    }
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const records = Array.isArray(parsed?.records) ? parsed.records : [];
      for (const record of records) {
        if (record && typeof record === 'object' && typeof record.handoff_id === 'string') {
          this.records.set(record.handoff_id, record);
        }
      }
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return;
      throw new Error(`Intervention state is unreadable: ${error.message}`);
    }
  }

  persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    const content = JSON.stringify(
      { version: INTERVENTION_STORE_VERSION, records: [...this.records.values()] },
      null,
      2
    );
    fs.writeFileSync(tempPath, `${content}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }

  sweep() {
    const now = this.clock();
    let changed = false;
    for (const [id, record] of this.records) {
      if (
        ['created', 'failed'].includes(record.status) &&
        Number.isFinite(Date.parse(record.expires_at)) &&
        Date.parse(record.expires_at) <= now
      ) {
        record.status = 'expired';
        record.delivery = { ok: false, code: 'expired', message: 'Intervention handoff expired' };
        record.error = 'expired';
        record.updated_at = nowIso(now);
        changed = true;
      }
      const retention =
        record.source_kind === 'work_item_decision' || record.work_item_id
          ? WORK_ITEM_RETENTION_MS
          : DEFAULT_RETENTION_MS;
      const createdAt = Date.parse(record.created_at);
      if (record.status !== 'sending' && Number.isFinite(createdAt) && createdAt + retention <= now) {
        this.records.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  create({
    attention_id,
    target,
    session_refs = [],
    reason = '',
    objective = null,
    current_state = '',
    completed = [],
    pending = [],
    blockers = [],
    recommended_action = '',
    confidence = 'medium',
    inferred = false,
    work_item_id = null,
    work_item_snapshot_version = null,
    decision_id = null,
    auto_advance_depth = 0,
    trigger_event_id = null,
    decision = null,
    approval_kind = 'send_prompt',
    approval_required = false,
    approval_reasons = [],
    source_kind = 'attention',
    user_request,
    optimized_prompt,
    idempotency_key,
    now = this.clock(),
  }) {
    this.sweep();
    const existing = this.findByIdempotencyKey(idempotency_key);
    if (existing)
      return errorResult('duplicate_send', 'Idempotency key has already been used', 409, {
        handoff_id: existing.handoff_id,
      });
    if (this.records.size >= this.maxRecords) return errorResult('capacity_exceeded', 'Too many interventions', 429);
    const handoffId = `handoff-${crypto.randomUUID()}`;
    const record = {
      source: 'agentxray',
      schema_version: 1,
      acceptance_criteria: [],
      inferred,
      handoff_id: handoffId,
      attention_id,
      platform: target.platform,
      agent: target.agent || null,
      session_id: target.session_id,
      title: target.title,
      cwd: target.cwd || null,
      project_path: target.project_path || null,
      target: {
        platform: target.platform,
        agent: target.agent || null,
        session_id: target.session_id,
        title: target.title,
        cwd: target.cwd || null,
        project_path: target.project_path || null,
        target_fingerprint: target.target_fingerprint || targetFingerprint(target),
        snapshot: target.snapshot,
        activity: target.activity,
      },
      target_fingerprint: target.target_fingerprint || targetFingerprint(target),
      snapshot_version: target.snapshot_version || snapshotVersion(target),
      snapshot: target.snapshot,
      activity: target.activity,
      session_refs,
      reason,
      objective,
      current_state,
      completed,
      pending,
      blockers,
      recommended_action,
      confidence,
      work_item_id,
      work_item_snapshot_version,
      decision_id,
      auto_advance_depth,
      trigger_event_id,
      decision,
      approval_kind,
      approval_required,
      approval_reasons,
      source_kind,
      expires_at: nowIso(now + this.ttlMs),
      user_request,
      optimized_prompt: typeof optimized_prompt === 'string' ? optimized_prompt : user_request,
      idempotency_key,
      status: 'created',
      delivery: null,
      error: null,
      created_at: nowIso(now),
      updated_at: nowIso(now),
    };
    this.records.set(handoffId, record);
    this.persist();
    this.notify(record, 'created');
    return { ok: true, record };
  }

  get(handoffId) {
    this.sweep();
    return this.records.get(handoffId) || null;
  }

  findByIdempotencyKey(idempotencyKey) {
    this.sweep();
    return [...this.records.values()].find((record) => record.idempotency_key === idempotencyKey) || null;
  }

  list({ status = null, source_kind = null, work_item_id = null } = {}) {
    this.sweep();
    return [...this.records.values()].filter(
      (record) =>
        (!status || record.status === status) &&
        (!source_kind || record.source_kind === source_kind) &&
        (!work_item_id || record.work_item_id === work_item_id)
    );
  }

  update(handoffId, patch) {
    const record = this.get(handoffId);
    if (!record) return null;
    const previousStatus = record.status;
    Object.assign(record, patch, { updated_at: nowIso(this.clock()) });
    this.persist();
    this.notify(record, 'updated', { previousStatus });
    return record;
  }
}

function publicRecord(record) {
  if (!record) return null;
  const { send_attempt: _attempt, ...result } = record;
  return structuredClone(result);
}

module.exports = {
  DEFAULT_RETENTION_MS,
  DEFAULT_TTL_MS,
  INTERVENTION_STATUSES,
  INTERVENTION_STORE_VERSION,
  WORK_ITEM_RETENTION_MS,
  InterventionStore,
  errorResult,
  findResponseEvidence,
  isClosed,
  publicRecord,
  readCurrentTarget,
  sameContext,
  sameIdentity,
  targetFingerprint,
  snapshotVersion,
};
