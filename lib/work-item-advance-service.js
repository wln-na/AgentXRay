const {
  errorResult,
  publicRecord,
  readCurrentTarget,
  sameContext,
  sameIdentity,
  snapshotVersion: targetSnapshotVersion,
} = require('./attention-intervention');
const { canSendToSession, getSessionLifecycle } = require('./session-lifecycle');
const { sendViaSession } = require('./session-transport');
const { dispatchIntervention, validateApprovalBody } = require('./intervention-dispatch');
const { sessionKey } = require('./work-items');
const {
  decisionEvidence,
  evaluateApprovalGate,
  normalizeDecisionAgentResult,
  requestDecisionAgent,
} = require('./decision-agent');

function requestTarget(body = {}) {
  return {
    platform: body.platform,
    agent: body.agent || null,
    session_id: body.session_id,
  };
}

function validTarget(target) {
  return (
    typeof target?.platform === 'string' &&
    target.platform.trim() &&
    typeof target?.session_id === 'string' &&
    target.session_id.trim()
  );
}

function hasTarget(item, target) {
  return (item?.session_refs || []).some(
    (ref) =>
      ref.platform === target.platform &&
      ref.session_id === target.session_id &&
      (ref.agent || null) === (target.agent || null)
  );
}

function requiredSnapshot(body) {
  return body?.confirmation || body?.snapshot_version || null;
}

function decisionView(decision) {
  return {
    status: decision.status,
    decision_type: decision.decision_type,
    final_prompt: decision.final_prompt,
    recommended_next_step: decision.recommended_next_step || {},
    recommendation_reason: decision.recommendation_reason || '',
    evidence: decision.evidence || [],
    missing: decision.missing || [],
    conflicts: decision.conflicts || [],
    needs_user_confirmation: decision.needs_user_confirmation || [],
    clarifying_questions: decision.clarifying_questions || [],
    out_of_scope_suggestions: decision.out_of_scope_suggestions || [],
    context_available: decision.context_available === true,
    context_error: decision.context_error || null,
    risk_level: decision.risk_level || 'high',
    approval_required: decision.approval_required === true,
    approval_reasons: decision.approval_reasons || [],
  };
}

function approvalView(record) {
  return {
    handoff_id: record.handoff_id,
    decision_id: record.decision_id || null,
    approval_url: `/api/work-items/${encodeURIComponent(record.work_item_id)}/approvals/${record.handoff_id}/approve`,
    approval_required: true,
    expires_at: record.expires_at,
    message: record.decision?.final_prompt || '',
    message_required: !record.decision?.final_prompt,
    target: record.target,
    target_fingerprint: record.target_fingerprint,
    snapshot_version: record.snapshot_version,
    work_item_snapshot_version: record.work_item_snapshot_version,
    approval_reasons: record.approval_reasons || [],
    required_fields: [
      'confirmed',
      'message',
      'idempotency_key',
      'target',
      'target_fingerprint',
      'snapshot_version',
      'work_item_snapshot_version',
    ],
  };
}

function recordStatus(record) {
  if (record.status === 'expired') return 'failed';
  if (record.status === 'created') return 'awaiting_approval';
  if (['delivery_unknown', 'sending', 'failed'].includes(record.status)) return record.status;
  return 'sent';
}

function advanceResult(record, currentSnapshotVersion, extra = {}) {
  const status = recordStatus(record);
  return {
    ok: true,
    status,
    work_item_id: record.work_item_id,
    snapshot_version: currentSnapshotVersion,
    target: record.target,
    decision_id: record.decision_id || null,
    decision: decisionView(record.decision || {}),
    approval: status === 'awaiting_approval' ? approvalView(record) : null,
    intervention: publicRecord(record),
    ...extra,
  };
}

function decisionRecordResult(record, extra = {}) {
  return {
    ok: true,
    status: 'completed',
    work_item_id: record.work_item_id,
    snapshot_version: record.work_item_snapshot_version,
    target: record.target,
    decision_id: record.decision_id,
    decision: decisionView(record.decision || {}),
    approval: null,
    intervention: null,
    idempotent: true,
    ...extra,
  };
}

function createWorkItemAdvanceService({
  loadWorkItems,
  snapshotVersion,
  interventionStore,
  decisionStore,
  requestDecisionAgent: requestDecision = requestDecisionAgent,
  readTarget = readCurrentTarget,
  transport = sendViaSession,
  readLifecycle = getSessionLifecycle,
  maxAutoTurns = 10,
  eventBus = null,
} = {}) {
  if (typeof loadWorkItems !== 'function') throw new Error('loadWorkItems is required');
  if (typeof snapshotVersion !== 'function') throw new Error('snapshotVersion is required');
  if (!interventionStore) throw new Error('interventionStore is required');
  if (!decisionStore) throw new Error('decisionStore is required');

  async function sendEligibility(target, current = null) {
    const stored = await readLifecycle({
      platform: target.platform,
      sessionId: target.session_id || target.sessionId,
      agent: target.agent || null,
    });
    return canSendToSession(current || target, stored);
  }

  function publish(type, payload) {
    eventBus?.publish(type, payload);
  }

  function validateAdvanceBody(body = {}, requireConfirmation = true) {
    if (requireConfirmation && (typeof requiredSnapshot(body) !== 'string' || !requiredSnapshot(body).trim())) {
      return errorResult('invalid_request', '$.confirmation: current Work Item snapshot is required', 400);
    }
    if (!validTarget(requestTarget(body))) {
      return errorResult('invalid_request', '$.platform and $.session_id are required', 400);
    }
    if (typeof body.idempotency_key !== 'string' || !body.idempotency_key.trim() || body.idempotency_key.length > 256) {
      return errorResult('invalid_request', '$.idempotency_key: a non-empty key is required', 400);
    }
    return null;
  }

  function validateWorkItemApprovalBody(body = {}) {
    const invalid = validateApprovalBody(body);
    if (invalid) return invalid;
    if (typeof body.work_item_snapshot_version !== 'string' || !body.work_item_snapshot_version.trim()) {
      return errorResult(
        'invalid_request',
        '$.work_item_snapshot_version: current Work Item snapshot is required',
        400
      );
    }
    return null;
  }

  function existingDecisionResult(decisionRecord) {
    if (decisionRecord?.approval_id) {
      const intervention = interventionStore.get(decisionRecord.approval_id);
      if (intervention) {
        return advanceResult(intervention, decisionRecord.work_item_snapshot_version, {
          idempotent: true,
          decision_id: decisionRecord.decision_id,
        });
      }
    }
    if (['completed', 'turn_completed'].includes(decisionRecord?.status)) {
      return decisionRecordResult(decisionRecord);
    }
    return errorResult('duplicate_decision', 'Decision already exists for this request', 409, {
      decision_id: decisionRecord?.decision_id || null,
      approval_id: decisionRecord?.approval_id || null,
    });
  }

  // Reserve before the first await. Persistent records handle replays after this
  // request settles, including completed decisions with no intervention record.
  const pendingKeys = new Set();

  async function advance(request = {}) {
    const { body = {}, requireConfirmation = true } = request;
    const invalid = validateAdvanceBody(body, requireConfirmation);
    if (invalid) return invalid;
    const key = body.idempotency_key.trim();
    if (pendingKeys.has(key)) return errorResult('decision_in_progress', 'Decision already in progress', 409);
    pendingKeys.add(key);
    try {
      return await advanceOnce(request, key);
    } finally {
      pendingKeys.delete(key);
    }
  }

  async function advanceOnce(
    { workItemId, body, query = {}, requireConfirmation = true, trigger = null },
    idempotencyKey
  ) {
    const items = await loadWorkItems(query);
    const version = snapshotVersion(items);
    if (requireConfirmation && requiredSnapshot(body) !== version) {
      return errorResult('work_item_conflict', 'Work Item snapshot is stale', 409, {
        snapshot_version: version,
      });
    }
    const item = items.find((candidate) => candidate.work_item_id === workItemId);
    if (!item) return errorResult('target_not_found', 'Work Item not found', 404);
    if (!item.operable || item.lifecycle !== 'active') {
      return errorResult('work_item_unavailable', 'Work Item has no active Executor session', 409);
    }
    const target = requestTarget(body);
    if (!hasTarget(item, target)) {
      return errorResult('target_mismatch', 'Target is not part of this Work Item', 409);
    }

    const autoAdvanceDepth = Math.max(0, Number.isInteger(trigger?.autoAdvanceDepth) ? trigger.autoAdvanceDepth : 0);
    if (autoAdvanceDepth > maxAutoTurns) {
      return {
        ok: false,
        stop: true,
        code: 'auto_advance_limit',
        message: `Automatic advance stopped after ${maxAutoTurns} turns`,
        status: 409,
        work_item_id: workItemId,
      };
    }

    const decisionKey = trigger?.eventId ? `turn:${trigger.eventId}` : `advance:${idempotencyKey}`;
    const priorDecision = decisionStore.findDecisionByKey(decisionKey);
    const matchesRequest = (record) =>
      record.work_item_id === workItemId && sessionKey(record.target) === sessionKey(target);
    if (priorDecision) {
      if (!matchesRequest(priorDecision)) {
        return errorResult('duplicate_decision', 'Idempotency key belongs to another Work Item or session', 409);
      }
      return existingDecisionResult(priorDecision);
    }

    const existing = interventionStore.findByIdempotencyKey(idempotencyKey);
    if (existing) {
      if (!matchesRequest(existing)) {
        return errorResult('duplicate_send', 'Idempotency key belongs to another Work Item or session', 409);
      }
      return advanceResult(existing, version, { idempotent: true });
    }

    let sessionContext = [];
    const current = await readTarget(target, {
      onMessages(messages) {
        sessionContext = decisionEvidence(messages);
      },
    });
    if (!current) return errorResult('target_not_found', 'Session target not found', 404);
    if (sessionKey(current) !== sessionKey(target)) {
      return errorResult('target_mismatch', 'Resolved session differs from the selected Executor', 409);
    }
    const eligibility = await sendEligibility(target, current);
    if (!eligibility.ok) {
      return errorResult(eligibility.code, eligibility.message, eligibility.status);
    }
    if (current.closed) return errorResult('session_closed', 'Session is closed', 409);
    for (const field of ['agent', 'cwd', 'project_path']) {
      if (body[field] !== undefined && (body[field] || null) !== (current[field] || null)) {
        return errorResult('target_mismatch', 'Target identity changed before decision creation', 409);
      }
    }
    if (body.target_fingerprint && body.target_fingerprint !== current.target_fingerprint) {
      return errorResult('stale_context', 'Target snapshot is stale', 409);
    }

    const decisionResult = await requestDecision({ workItem: item, target: current, sessionContext });
    if (!decisionResult?.ok) {
      return errorResult(
        decisionResult?.code || 'decision_agent_failed',
        decisionResult?.message || 'Decision Agent call failed',
        decisionResult?.status || 502
      );
    }
    const normalized = normalizeDecisionAgentResult(decisionResult.decision);
    normalized.context_available = normalized.context_available !== false && decisionResult.context_available !== false;
    normalized.context_error = decisionResult.context_error || normalized.context_error;
    const gate = evaluateApprovalGate(normalized, item);
    const decision = {
      ...normalized,
      risk_level: gate.risk_level,
      approval_required: gate.approval_required,
      approval_reasons: gate.reasons,
    };

    const afterDecisionItems = await loadWorkItems(query);
    const afterDecisionVersion = snapshotVersion(afterDecisionItems);
    if (afterDecisionVersion !== version) {
      return errorResult('work_item_conflict', 'Work Item changed while the Decision Agent was running', 409, {
        snapshot_version: afterDecisionVersion,
      });
    }

    // A delayed answer must not complete a changed session or create a stale approval.
    const latest = await readTarget(target);
    if (!latest || !sameIdentity(latest, current)) {
      return errorResult('target_mismatch', 'Executor changed while deciding', 409);
    }
    if (latest.closed || latest.target_fingerprint !== current.target_fingerprint || !sameContext(latest, current)) {
      return errorResult('stale_context', 'Executor context changed while deciding', 409);
    }
    const latestEligibility = await sendEligibility(target, latest);
    if (!latestEligibility.ok)
      return errorResult(latestEligibility.code, latestEligibility.message, latestEligibility.status);

    if (gate.terminal) {
      const createdDecision = decisionStore.createDecision({
        decision_key: decisionKey,
        work_item_id: item.work_item_id,
        work_item_snapshot_version: version,
        target: current,
        target_fingerprint: current.target_fingerprint,
        snapshot_version: targetSnapshotVersion(current),
        decision,
        policy: gate,
        status: 'completed',
        auto_advance_depth: autoAdvanceDepth,
        trigger_event_id: trigger?.eventId || null,
      });
      if (!createdDecision.ok) return existingDecisionResult(createdDecision.decision);
      publish('decision_recorded', createdDecision.decision);
      return decisionRecordResult(createdDecision.decision);
    }

    const created = interventionStore.create({
      attention_id: item.attention_id,
      target: current,
      session_refs: item.session_refs,
      inferred: item.inferred === true,
      reason: item.reason || '',
      objective: item.objective || item.title || null,
      current_state: item.current_state || '',
      completed: item.completed || [],
      pending: item.pending || [],
      blockers: item.blockers || [],
      recommended_action: item.recommended_action || '',
      confidence: item.confidence || 'medium',
      work_item_id: item.work_item_id,
      work_item_snapshot_version: version,
      auto_advance_depth: autoAdvanceDepth,
      trigger_event_id: trigger?.eventId || null,
      decision,
      approval_kind: decision.final_prompt ? 'send_prompt' : 'review_decision',
      approval_required: gate.approval_required,
      approval_reasons: gate.reasons,
      source_kind: 'work_item_decision',
      user_request: decision.final_prompt || '需要人工决定下一步',
      optimized_prompt: decision.final_prompt,
      idempotency_key: idempotencyKey,
    });
    if (!created.ok) {
      if (created.code === 'duplicate_send' && created.details?.handoff_id) {
        const duplicate = interventionStore.get(created.details.handoff_id);
        if (duplicate && matchesRequest(duplicate)) {
          return advanceResult(duplicate, version, { idempotent: true });
        }
      }
      return created;
    }

    const createdDecision = decisionStore.createDecision({
      decision_key: decisionKey,
      work_item_id: item.work_item_id,
      work_item_snapshot_version: version,
      target: current,
      target_fingerprint: current.target_fingerprint,
      snapshot_version: targetSnapshotVersion(current),
      decision,
      policy: gate,
      approval_id: created.record.handoff_id,
      status: gate.approval_required ? 'awaiting_approval' : 'failed',
      auto_advance_depth: autoAdvanceDepth,
      trigger_event_id: trigger?.eventId || null,
    });
    if (!createdDecision.ok) return existingDecisionResult(createdDecision.decision);
    interventionStore.update(created.record.handoff_id, { decision_id: createdDecision.decision.decision_id });
    publish('decision_recorded', createdDecision.decision);

    if (gate.approval_required) {
      publish('approval_required', {
        work_item_id: item.work_item_id,
        decision_id: createdDecision.decision.decision_id,
        handoff_id: created.record.handoff_id,
        approval_reasons: gate.reasons,
      });
      return advanceResult(interventionStore.get(created.record.handoff_id), version);
    }

    const dispatch = await dispatchIntervention({
      store: interventionStore,
      record: interventionStore.get(created.record.handoff_id),
      body: {
        confirmed: true,
        message: decision.final_prompt,
        idempotency_key: `work-item-auto:${created.record.handoff_id}`,
        target: created.record.target,
        target_fingerprint: created.record.target_fingerprint,
        snapshot_version: created.record.snapshot_version,
      },
      transport,
      readTarget,
      sendEligibility,
    });
    if (!dispatch.ok) {
      const failed = decisionStore.updateDecision(createdDecision.decision.decision_id, {
        status: dispatch.code === 'delivery_unknown' ? 'delivery_unknown' : 'failed',
        error: dispatch.code,
      });
      if (failed) publish('decision_updated', failed);
      return dispatch;
    }
    const sentDecision = decisionStore.updateDecision(createdDecision.decision.decision_id, { status: 'auto_sent' });
    if (sentDecision) publish('decision_updated', sentDecision);
    return advanceResult(interventionStore.get(created.record.handoff_id), version, {
      receipt_id: dispatch.receipt_id,
    });
  }

  async function approve({ workItemId, handoffId, body = {}, query = {} } = {}) {
    const invalid = validateWorkItemApprovalBody(body);
    if (invalid) return invalid;
    const record = interventionStore.get(handoffId);
    if (!record || record.work_item_id !== workItemId) {
      return errorResult('target_not_found', 'Work Item approval not found', 404);
    }
    const items = await loadWorkItems(query);
    const version = snapshotVersion(items);
    if (
      body.work_item_snapshot_version !== record.work_item_snapshot_version ||
      version !== record.work_item_snapshot_version
    ) {
      return errorResult('work_item_conflict', 'Work Item approval context is stale', 409, {
        snapshot_version: version,
      });
    }
    const item = items.find((candidate) => candidate.work_item_id === workItemId);
    if (!item?.operable || item.lifecycle !== 'active' || !hasTarget(item, record.target)) {
      return errorResult('work_item_unavailable', 'Work Item no longer has the approved Executor session', 409);
    }
    const result = await dispatchIntervention({
      store: interventionStore,
      record,
      body,
      transport,
      readTarget,
      sendEligibility,
    });
    if (!result.ok) {
      if (
        record.decision_id &&
        ['failed', 'delivery_unknown'].includes(record.status) &&
        record.error === result.code
      ) {
        decisionStore.updateDecision(record.decision_id, {
          status: result.code === 'delivery_unknown' ? 'delivery_unknown' : 'failed',
          error: result.code,
        });
      }
      return result;
    }
    if (!result.accepted) {
      return errorResult('delivery_unknown', 'Inspect the target session before retrying', 503);
    }
    if (record.decision_id && !result.replay)
      decisionStore.updateDecision(record.decision_id, { status: 'approved_sent', error: null });
    return {
      ok: true,
      status: 'sent',
      work_item_id: record.work_item_id,
      snapshot_version: version,
      decision_id: record.decision_id || null,
      decision: decisionView(record.decision || {}),
      approval: null,
      receipt_id: result.receipt_id,
      intervention: result.intervention,
    };
  }

  return { advance, approve };
}

module.exports = {
  createWorkItemAdvanceService,
  decisionView,
  advanceResult,
  hasTarget,
  requestTarget,
  validTarget,
};
