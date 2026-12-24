const crypto = require('node:crypto');

const { errorResult, publicRecord, sameContext, sameIdentity } = require('./attention-intervention');

function validateApprovalBody(body = {}) {
  if (
    body.confirmed !== true ||
    typeof body.message !== 'string' ||
    !body.message.trim() ||
    body.message.length > 100000 ||
    typeof body.idempotency_key !== 'string' ||
    !body.idempotency_key.trim() ||
    body.idempotency_key.length > 256
  ) {
    return errorResult('invalid_request', 'An explicitly confirmed prompt and idempotency key are required', 400);
  }
  return null;
}

function hasReceipt(delivery) {
  return (
    delivery?.ok === true &&
    delivery.accepted === true &&
    typeof delivery.receipt_id === 'string' &&
    Boolean(delivery.receipt_id.trim())
  );
}

function replayResult(record) {
  const accepted = hasReceipt(record.delivery);
  return {
    ok: true,
    accepted,
    replay: true,
    receipt_id: accepted ? record.delivery.receipt_id : undefined,
    intervention: publicRecord(record),
  };
}

async function dispatchIntervention({ store, record, body, transport, readTarget, sendEligibility }) {
  const invalid = validateApprovalBody(body);
  if (invalid) return invalid;
  if (
    !body.target ||
    !sameIdentity(body.target, record) ||
    body.target_fingerprint !== record.target_fingerprint ||
    body.target.target_fingerprint !== record.target_fingerprint
  ) {
    return errorResult('target_mismatch', 'Confirmed target does not match the locked session', 409);
  }
  if (body.snapshot_version !== record.snapshot_version || record.status === 'expired') {
    return errorResult('stale_context', 'Intervention context expired or changed', 409);
  }

  const prompt = body.message.trim();
  const attempt = {
    key: body.idempotency_key.trim(),
    hash: crypto.createHash('sha256').update(prompt).digest('hex'),
  };
  if (record.send_attempt && (record.send_attempt.key !== attempt.key || record.send_attempt.hash !== attempt.hash)) {
    return errorResult('duplicate_send', 'This intervention is bound to another confirmed send', 409);
  }
  if (['awaiting_agent', 'advanced', 'delivery_unknown'].includes(record.status)) {
    return replayResult(record);
  }
  if (record.status === 'sending') {
    return errorResult('send_in_progress', 'Intervention send is already in progress', 409);
  }

  store.update(record.handoff_id, { status: 'sending', error: null });
  let dispatched = false;
  function rejectTarget(code, message, status) {
    store.update(record.handoff_id, { status: 'created', error: code });
    return errorResult(code, message, status);
  }

  try {
    const eligibility = await sendEligibility(record.target, record.target);
    if (!eligibility.ok) return rejectTarget(eligibility.code, eligibility.message, eligibility.status);
    const current = await readTarget(record);
    if (!current) return rejectTarget('target_not_found', 'Session target not found', 404);
    const currentEligibility = await sendEligibility(record.target, current);
    if (!currentEligibility.ok) {
      return rejectTarget(currentEligibility.code, currentEligibility.message, currentEligibility.status);
    }
    if (current.closed) return rejectTarget('session_closed', 'Session is closed', 409);
    if (!sameIdentity(current, record)) return rejectTarget('target_mismatch', 'Session identity changed', 409);
    if (current.target_fingerprint !== record.target_fingerprint || !sameContext(current, record)) {
      return rejectTarget('stale_context', 'Session context changed; refresh and confirm a new intervention', 409);
    }
    const clock = typeof store.clock === 'function' ? store.clock() : Date.now();
    if (Date.parse(record.expires_at) <= clock) {
      return rejectTarget('stale_context', 'Intervention expired before dispatch', 409);
    }

    store.update(record.handoff_id, { send_attempt: attempt, optimized_prompt: prompt });
    dispatched = true;
    const delivery = await transport({
      handoff_id: record.handoff_id,
      attention_id: record.attention_id,
      platform: record.platform,
      agent: record.agent,
      session_id: record.session_id,
      cwd: record.cwd,
      prompt,
      target_fingerprint: record.target_fingerprint,
      snapshot_version: record.snapshot_version,
      idempotency_key: attempt.key,
    });
    if (!hasReceipt(delivery)) {
      const code = delivery?.code || 'delivery_unknown';
      store.update(record.handoff_id, {
        status: code === 'delivery_unknown' ? 'delivery_unknown' : 'failed',
        delivery: delivery || null,
        error: code,
      });
      return errorResult(code, delivery?.message || 'Delivery was not acknowledged', delivery?.status || 503);
    }
    const sent = store.update(record.handoff_id, { status: 'awaiting_agent', delivery, error: null });
    return {
      ok: true,
      accepted: true,
      receipt_id: delivery.receipt_id,
      intervention: publicRecord(sent),
    };
  } catch {
    const code = dispatched ? 'delivery_unknown' : 'target_read_failed';
    store.update(record.handoff_id, { status: dispatched ? 'delivery_unknown' : 'failed', error: code });
    return errorResult(
      code,
      dispatched ? 'Inspect the target session before retrying' : 'Could not read target session',
      503
    );
  }
}

module.exports = { dispatchIntervention, validateApprovalBody };
