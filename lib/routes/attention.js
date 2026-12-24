const { sendViaSession } = require('../session-transport');
const { buildHandoff, listAttentionItems } = require('../attention');
const { canSendToSession, getSessionLifecycle } = require('../session-lifecycle');
const { dispatchIntervention } = require('../intervention-dispatch');
const { optimizeAttentionPrompt } = require('../attention-prompt');
const { validateQuery, validateResponse } = require('../contracts');
const {
  InterventionStore,
  errorResult,
  publicRecord,
  readCurrentTarget,
  sameIdentity,
  sameContext,
} = require('../attention-intervention');

function jsonError(res, result) {
  return res.status(result.status || 500).json({
    ok: false,
    code: result.code,
    message: result.message,
    ...(result.details ? { details: result.details } : {}),
  });
}

function requestTarget(body = {}) {
  return {
    platform: body.platform,
    agent: body.agent || null,
    session_id: body.session_id,
    title: body.title || body.session_id,
    cwd: body.cwd || null,
    project_path: body.project_path || null,
    target_fingerprint: body.target_fingerprint || null,
    snapshot: body.snapshot || null,
    activity: body.activity || null,
  };
}

function queryTarget(query = {}) {
  return {
    platform: query.platform,
    agent: query.agent || null,
    session_id: query.session_id,
  };
}

function validateInterventionBody(body = {}) {
  const required = ['platform', 'session_id', 'user_request', 'idempotency_key'];
  for (const field of required) {
    if (typeof body[field] !== 'string' || !body[field].trim()) return `$.${field}: is required`;
  }
  if (body.target_fingerprint !== undefined && typeof body.target_fingerprint !== 'string') {
    return '$.target_fingerprint: expected string';
  }
  return null;
}

function readAttentionQuery(req, res) {
  try {
    return validateQuery('attention.list', req.query);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return null;
  }
}

function readAttentionTargetQuery(req, res) {
  try {
    return validateQuery('attention.target', req.query);
  } catch (error) {
    res.status(400).json({ error: error.message });
    return null;
  }
}

function filterItems(items, query) {
  return items.filter((item) => {
    if (query.status && item.status !== query.status) return false;
    if (query.kind && item.kind !== query.kind) return false;
    if (
      query.platform &&
      item.platform !== query.platform &&
      !item.session_refs.some((ref) => ref.platform === query.platform)
    ) {
      return false;
    }
    return true;
  });
}

module.exports = function mountAttentionRoutes(app, options = {}) {
  const store = options.store || new InterventionStore();
  const loadItems = options.listAttentionItems || listAttentionItems;
  const readTarget = options.readCurrentTarget || readCurrentTarget;
  const transport = options.sessionTransport || sendViaSession;
  const readLifecycle = options.getSessionLifecycle || getSessionLifecycle;

  async function sendEligibility(target, current = null) {
    const stored = await readLifecycle({
      platform: target.platform,
      sessionId: target.session_id || target.sessionId,
      agent: target.agent || null,
    });
    return canSendToSession(current || target, stored);
  }

  // Writes require a local connection and browser requests must be same-origin.
  app.use('/api/attention', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'POST') return next();
    const remote = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      return jsonError(res, errorResult('local_only', 'Interventions require a local connection', 403));
    }
    if (req.headers.origin && req.headers.origin !== `${req.protocol}://${req.get('host')}`) {
      return jsonError(res, errorResult('origin_mismatch', 'Cross-origin intervention writes are disabled', 403));
    }
    return next();
  });

  app.post('/api/attention/prompt/optimize', async (req, res) => {
    try {
      const result = await optimizeAttentionPrompt({
        request: req.body?.request,
        context: req.body?.context,
      });
      res.json(result);
    } catch (error) {
      if (error.code === 'INVALID_ATTENTION_PROMPT_REQUEST') {
        return res.status(400).json({ error: error.message });
      }
      if (error.code === 'NO_LLM_BACKEND') {
        return res.status(503).json({ error: error.message, code: 'NO_LLM_BACKEND' });
      }
      res.status(500).json({ error: error.message });
    }
  });

  async function attentionItem(attentionId) {
    const items = await loadItems({ includeLowConfidence: true });
    return items.find((candidate) => candidate.attention_id === attentionId) || null;
  }

  app.get('/api/attention', async (req, res) => {
    const query = readAttentionQuery(req, res);
    if (!query) return;
    try {
      const items = await loadItems({
        includeLowConfidence: query.include_low_confidence === true,
        includeUnavailable: query.include_unavailable === true,
      });
      const body = { generated_at: new Date().toISOString(), items: filterItems(items, query) };
      validateResponse('attention.list', body);
      res.json(body);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/attention/:attentionId/handoff', async (req, res) => {
    if (!/^attention-[a-f0-9]{12}$/.test(req.params.attentionId)) {
      return res.status(400).json({ error: 'Invalid attention ID' });
    }
    try {
      const items = await loadItems({ includeLowConfidence: true });
      const item = items.find((candidate) => candidate.attention_id === req.params.attentionId);
      if (!item) return res.status(404).json({ error: 'Attention item not found' });
      const handoff = buildHandoff(item);
      validateResponse('attention.handoff', handoff);
      return res.json(handoff);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/attention/:attentionId/target', async (req, res) => {
    const query = readAttentionTargetQuery(req, res);
    if (!query) return;
    try {
      const items = await loadItems({ includeLowConfidence: true });
      const item = items.find((candidate) => candidate.attention_id === req.params.attentionId);
      if (!item) return res.status(404).json({ error: 'Attention item not found' });
      const target = queryTarget(query);
      const ref = item.session_refs.find(
        (candidate) =>
          candidate.platform === target.platform &&
          candidate.session_id === target.session_id &&
          (candidate.agent || null) === target.agent
      );
      if (!ref) return jsonError(res, errorResult('target_mismatch', 'Target is not part of this attention item', 409));
      const current = await readTarget(target);
      if (!current) return jsonError(res, errorResult('target_not_found', 'Session target not found', 404));
      const eligibility = await sendEligibility(target, current);
      if (!eligibility.ok)
        return jsonError(res, errorResult(eligibility.code, eligibility.message, eligibility.status));
      if (current.closed) return jsonError(res, errorResult('session_closed', 'Session is closed', 409));
      const body = {
        source: 'agentxray',
        attention_id: item.attention_id,
        target: {
          platform: current.platform,
          agent: current.agent || null,
          session_id: current.session_id,
          title: current.title,
          cwd: current.cwd || null,
          project_path: current.project_path || null,
          target_fingerprint: current.target_fingerprint,
          snapshot: current.snapshot || {},
          activity: current.activity || {},
        },
        title: item.title,
        reason: item.reason,
        objective: item.objective || null,
        current_state: item.current_state || '',
        completed: item.completed || [],
        pending: item.pending || [],
        blockers: item.blockers || [],
        recommended_action: item.recommended_action || '',
        acceptance_criteria: buildHandoff(item).acceptance_criteria,
        session_refs: item.session_refs,
        confidence: item.confidence || 'medium',
        inferred: item.inferred === true,
      };
      validateResponse('attention.target', body);
      return res.json(body);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/attention/:attentionId/interventions', async (req, res) => {
    const validationError = validateInterventionBody(req.body || {});
    if (validationError) return res.status(400).json({ ok: false, code: 'invalid_request', message: validationError });
    try {
      const item = await attentionItem(req.params.attentionId);
      if (!item) return jsonError(res, errorResult('target_not_found', 'Attention target not found', 404));
      const target = requestTarget(req.body);
      const ref = item.session_refs.find(
        (candidate) =>
          candidate.platform === target.platform &&
          candidate.session_id === target.session_id &&
          (candidate.agent || null) === target.agent
      );
      if (!ref) return jsonError(res, errorResult('target_mismatch', 'Target is not part of this attention item', 409));
      const current = await readTarget(target);
      if (!current) return jsonError(res, errorResult('target_not_found', 'Session target not found', 404));
      const eligibility = await sendEligibility(target, current);
      if (!eligibility.ok)
        return jsonError(res, errorResult(eligibility.code, eligibility.message, eligibility.status));
      if (current.closed) return jsonError(res, errorResult('session_closed', 'Session is closed', 409));
      for (const field of ['agent', 'cwd', 'project_path']) {
        if (req.body[field] !== undefined && (req.body[field] || null) !== (current[field] || null)) {
          return jsonError(res, errorResult('target_mismatch', 'Target identity changed before handoff creation', 409));
        }
      }
      if (
        (target.target_fingerprint && target.target_fingerprint !== current.target_fingerprint) ||
        ((target.snapshot || target.activity) && !sameContext(target, current))
      ) {
        return jsonError(res, errorResult('stale_context', 'Target snapshot is stale', 409));
      }
      const handoff = buildHandoff(item);
      const result = store.create({
        attention_id: req.params.attentionId,
        target: current,
        session_refs: handoff.session_refs,
        inferred: item.inferred === true,
        reason: handoff.reason || '',
        objective: handoff.objective || null,
        current_state: handoff.current_state || '',
        completed: handoff.completed || [],
        pending: handoff.pending || [],
        blockers: handoff.blockers || [],
        recommended_action: handoff.recommended_action || '',
        confidence: handoff.confidence || 'medium',
        user_request: req.body.user_request.trim(),
        optimized_prompt:
          typeof req.body.optimized_prompt === 'string' && req.body.optimized_prompt.trim()
            ? req.body.optimized_prompt.trim()
            : req.body.user_request.trim(),
        idempotency_key: req.body.idempotency_key.trim(),
      });
      if (!result.ok) return jsonError(res, result);
      const body = { intervention: publicRecord(result.record) };
      validateResponse('attention.intervention', body);
      return res.status(201).json(body);
    } catch (error) {
      return res.status(500).json({ ok: false, code: 'intervention_create_failed', message: error.message });
    }
  });

  app.get('/api/attention/interventions/:handoffId', (req, res) => {
    const record = store.get(req.params.handoffId);
    if (!record) return jsonError(res, errorResult('target_not_found', 'Intervention handoff not found', 404));
    return res.json({ intervention: publicRecord(record) });
  });

  app.get('/api/attention/interventions/:handoffId/status', async (req, res) => {
    const record = store.get(req.params.handoffId);
    if (!record) return jsonError(res, errorResult('target_not_found', 'Intervention handoff not found', 404));
    if (['awaiting_agent', 'delivery_unknown'].includes(record.status)) {
      try {
        const eligibility = await sendEligibility(record.target, record.target);
        if (!eligibility.ok) {
          store.update(record.handoff_id, { error: eligibility.code });
          return res.json({ intervention: publicRecord(record) });
        }
        const current = await readTarget({
          ...record,
          expected_prompt: record.optimized_prompt,
          baseline_count: record.snapshot.message_count,
        });
        if (!current) store.update(record.handoff_id, { error: 'target_not_found' });
        else if (!sameIdentity(current, record)) store.update(record.handoff_id, { error: 'target_mismatch' });
        else if (current.response_evidence) {
          store.update(record.handoff_id, {
            status: 'advanced',
            error: null,
            phase_evidence: current.response_evidence,
          });
        } else if (current.closed) store.update(record.handoff_id, { error: 'session_closed' });
      } catch {
        store.update(record.handoff_id, { error: 'target_read_failed' });
      }
    }
    return res.json({ intervention: publicRecord(record) });
  });

  app.post('/api/attention/interventions/:handoffId/send', async (req, res) => {
    const record = store.get(req.params.handoffId);
    if (!record) return jsonError(res, errorResult('target_not_found', 'Intervention handoff not found', 404));
    if (record.work_item_id || record.source_kind === 'work_item_decision') {
      return jsonError(
        res,
        errorResult('work_item_approval_required', 'Use the Work Item approval URL and snapshot', 409)
      );
    }
    const result = await dispatchIntervention({
      store,
      record,
      body: req.body || {},
      transport,
      readTarget,
      sendEligibility,
    });
    if (!result.ok) return jsonError(res, result);
    return res.json(result);
  });
};
