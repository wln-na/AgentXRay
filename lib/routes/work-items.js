const crypto = require('node:crypto');

const { listAttentionItems } = require('../attention');
const { applyWorkItemOperations, deriveWorkItems, combineWorkItems, sessionKey, taskKey } = require('../work-items');
const { loadWorkItemStore, recordMerge, recordSplit } = require('../work-item-store');
const { InterventionStore, errorResult, readCurrentTarget } = require('../attention-intervention');
const { DECISION_STATUSES, DecisionRecordStore, TURN_EVENT_STATUSES } = require('../decision-record-store');
const { createWorkItemAdvanceService } = require('../work-item-advance-service');
const { TurnCompletionWatcher } = require('../turn-completion-watcher');
const { WorkItemEventBus } = require('../work-item-event-bus');
const { WorkItemNotificationSettingsStore, isValidTime, validTimeZone } = require('../work-item-notification-settings');
const { sseInit } = require('../sse');
const { validateQuery, validateResponse } = require('../contracts');

function asBoolean(value) {
  return value === '1' || value === 'true';
}

function jsonError(res, result) {
  return res.status(result.status || 500).json({
    ok: false,
    code: result.code,
    message: result.message,
    ...(result.details ? { details: result.details } : {}),
  });
}

function publicWorkItem(item) {
  const { attention: _attention, ...publicItem } = item;
  return publicItem;
}

function snapshotVersion(items) {
  const identity = items
    .map((item) => ({
      id: item.work_item_id,
      lifecycle: item.lifecycle,
      progress: item.progress,
      sessions: (item.session_refs || []).map(sessionKey).sort(),
      tasks: (item.task_refs || []).map(taskKey).sort(),
    }))
    .sort((left, right) => left.id.localeCompare(right.id));
  return `work-items-${crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 16)}`;
}

function isProjectedWorkItem(item) {
  return typeof item?.work_item_id === 'string' && typeof item?.work_item_lifecycle === 'string';
}

function asWorkItems(items, operations = []) {
  let workItems;
  if (items.every(isProjectedWorkItem)) {
    workItems = items.map((item) => ({
      ...item,
      lifecycle: item.work_item_lifecycle,
      progress: item.work_item_progress || 'running',
      attention: item,
    }));
  } else {
    workItems = deriveWorkItems({ attentionItems: items });
  }
  return applyWorkItemOperations(workItems, operations);
}

function requiredSnapshot(body) {
  return body?.confirmation || body?.snapshot_version || null;
}

function cleanIds(values) {
  return [
    ...new Set((Array.isArray(values) ? values : []).filter((value) => typeof value === 'string' && value.trim())),
  ];
}

function groupKeys(groups, keyOf) {
  return groups.flatMap((group) => (Array.isArray(group) ? group.map(keyOf) : []));
}

module.exports = function mountWorkItemRoutes(app, options = {}) {
  const loadAttentionItems = options.listAttentionItems || listAttentionItems;
  const loadStore = options.loadWorkItemStore || loadWorkItemStore;
  const saveMerge = options.recordMerge || recordMerge;
  const saveSplit = options.recordSplit || recordSplit;
  const interventionStore = options.interventionStore || new InterventionStore();
  const decisionStore = options.decisionStore || new DecisionRecordStore();
  const eventBus = options.eventBus || new WorkItemEventBus();
  const notificationSettingsStore = options.notificationSettingsStore || new WorkItemNotificationSettingsStore();
  const readTarget = options.readCurrentTarget || readCurrentTarget;

  app.use('/api/work-items', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!['POST', 'PUT'].includes(req.method)) return next();
    const remote = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      return jsonError(res, errorResult('local_only', 'Work Item writes require a local connection', 403));
    }
    if (req.headers.origin && req.headers.origin !== `${req.protocol}://${req.get('host')}`) {
      return jsonError(res, errorResult('origin_mismatch', 'Cross-origin Work Item writes are disabled', 403));
    }
    return next();
  });

  async function loadWorkItemsForQuery(
    query = {},
    {
      includeUnavailable = asBoolean(query.include_unavailable),
      includeLowConfidence = asBoolean(query.include_low_confidence),
      includeCompleted = asBoolean(query.include_completed),
    } = {}
  ) {
    const attentionItems = await loadAttentionItems({ includeLowConfidence, includeUnavailable, includeCompleted });
    const store = await loadStore();
    let items = asWorkItems(attentionItems, store.operations);
    if (!includeUnavailable) items = items.filter((item) => item.operable || item.lifecycle !== 'deleted');
    if (!includeCompleted) items = items.filter((item) => item.progress !== 'completed');
    if (query.lifecycle) items = items.filter((item) => item.lifecycle === query.lifecycle);
    if (query.progress) items = items.filter((item) => item.progress === query.progress);
    return items;
  }

  async function loadWorkItems(req, options = {}) {
    return loadWorkItemsForQuery(req.query || {}, options);
  }

  async function currentItems(req) {
    return loadWorkItems(req, { includeUnavailable: true, includeCompleted: true });
  }

  const advanceService = createWorkItemAdvanceService({
    loadWorkItems: loadWorkItemsForQuery,
    snapshotVersion,
    interventionStore,
    decisionStore,
    requestDecisionAgent: options.requestDecisionAgent,
    readTarget,
    transport: options.sessionTransport,
    readLifecycle: options.getSessionLifecycle,
    maxAutoTurns: options.maxAutoTurns,
    eventBus,
  });

  const turnWatcher = new TurnCompletionWatcher({
    interventionStore,
    decisionStore,
    readTarget,
    resolveSessionFile: options.resolveSessionFile,
    watchSessionFile: options.watchSessionFile,
    reconcileIntervalMs: options.turnWatcherIntervalMs,
    maxAttempts: options.turnWatcherMaxAttempts,
    eventBus,
    clock: options.clock,
    onTurnCompleted: async (event) => {
      const record = interventionStore.get(event.handoff_id);
      const decision =
        (event.decision_id && decisionStore.getDecision(event.decision_id)) ||
        decisionStore.findDecisionByApprovalId(event.handoff_id);
      if (!record || !decision) {
        return { ok: false, code: 'turn_context_missing', message: 'Turn completion context was not found' };
      }
      return advanceService.advance({
        workItemId: event.work_item_id,
        body: {
          platform: record.platform,
          agent: record.agent,
          session_id: record.session_id,
          cwd: record.cwd,
          project_path: record.project_path,
          target_fingerprint: record.target_fingerprint,
          idempotency_key: `turn-event:${event.event_id}`,
        },
        query: {},
        requireConfirmation: false,
        trigger: {
          eventId: event.event_id,
          autoAdvanceDepth: (decision.auto_advance_depth || 0) + 1,
        },
      });
    },
  });
  if (options.enableTurnWatcher === true) turnWatcher.start();

  function validateNotificationSettingsPatch(body = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'request body must be an object';
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') return '$.enabled must be boolean';
    if (body.quiet_hours !== undefined) {
      if (!body.quiet_hours || typeof body.quiet_hours !== 'object' || Array.isArray(body.quiet_hours)) {
        return '$.quiet_hours must be an object';
      }
      if (body.quiet_hours.enabled !== undefined && typeof body.quiet_hours.enabled !== 'boolean') {
        return '$.quiet_hours.enabled must be boolean';
      }
      if (body.quiet_hours.start !== undefined && !isValidTime(body.quiet_hours.start)) {
        return '$.quiet_hours.start must be HH:MM';
      }
      if (body.quiet_hours.end !== undefined && !isValidTime(body.quiet_hours.end)) {
        return '$.quiet_hours.end must be HH:MM';
      }
      if (body.quiet_hours.timezone !== undefined && !validTimeZone(body.quiet_hours.timezone)) {
        return '$.quiet_hours.timezone must be a valid IANA timezone';
      }
    }
    if (body.muted_work_item_ids !== undefined) {
      if (
        !Array.isArray(body.muted_work_item_ids) ||
        body.muted_work_item_ids.length > 500 ||
        body.muted_work_item_ids.some((id) => typeof id !== 'string' || !id.trim())
      ) {
        return '$.muted_work_item_ids must be an array of non-empty strings';
      }
    }
    return null;
  }

  function conflict(res, message, details) {
    return res.status(409).json({ error: message, code: 'work_item_conflict', ...(details ? { details } : {}) });
  }

  function sendActionResult(res, routeName, result) {
    if (!result.ok) return jsonError(res, result);
    validateResponse(routeName, result);
    return res.json(result);
  }

  app.get('/api/work-items/notification-settings', (_req, res) => {
    const body = { settings: notificationSettingsStore.get() };
    validateResponse('work-items.notificationSettings', body);
    return res.json(body);
  });

  app.put('/api/work-items/notification-settings', (req, res) => {
    const invalid = validateNotificationSettingsPatch(req.body || {});
    if (invalid) return res.status(400).json({ error: invalid });
    const settings = notificationSettingsStore.update(req.body || {});
    eventBus.publish('notification_settings_updated', { settings });
    const body = { settings };
    validateResponse('work-items.notificationSettings', body);
    return res.json(body);
  });

  app.get('/api/work-items/events', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const send = sseInit(res);
    send('connected', { generated_at: new Date().toISOString() });
    const unsubscribe = eventBus.subscribe((event) => {
      const payload =
        event.type === 'notification_settings_updated'
          ? event
          : { ...event, notification_allowed: notificationSettingsStore.shouldNotify(event) };
      send('work-item-event', payload);
    });
    const pingTimer = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => {
      clearInterval(pingTimer);
      unsubscribe();
    });
  });

  app.get('/api/work-items/:workItemId/history', (req, res) => {
    let query;
    try {
      query = validateQuery('work-items.history', req.query || {});
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    if (query.decision_status && !DECISION_STATUSES.includes(query.decision_status)) {
      return res.status(400).json({ error: '$.decision_status: unsupported decision status' });
    }
    if (query.turn_status && !TURN_EVENT_STATUSES.includes(query.turn_status)) {
      return res.status(400).json({ error: '$.turn_status: unsupported turn status' });
    }
    try {
      const limit = query.limit ?? 20;
      const decisionOffset = query.decision_offset ?? 0;
      const turnEventOffset = query.turn_offset ?? 0;
      const allDecisions = decisionStore
        .listDecisions({
          workItemId: req.params.workItemId,
          status: query.decision_status || null,
        })
        .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
      const allTurnEvents = decisionStore
        .listTurnEvents({
          workItemId: req.params.workItemId,
          status: query.turn_status || null,
        })
        .sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
      const decisions = allDecisions.slice(decisionOffset, decisionOffset + limit).map((decision) => {
        const approval = decision.approval_id ? interventionStore.get(decision.approval_id) : null;
        return {
          ...decision,
          approval: approval
            ? {
                handoff_id: approval.handoff_id,
                status: approval.status,
                expires_at: approval.expires_at,
                error: approval.error,
                approval_reasons: approval.approval_reasons || [],
                message: approval.optimized_prompt || '',
              }
            : null,
        };
      });
      const turnEvents = allTurnEvents.slice(turnEventOffset, turnEventOffset + limit);
      const body = {
        generated_at: new Date().toISOString(),
        work_item_id: req.params.workItemId,
        decisions,
        turn_events: turnEvents,
        page: {
          limit,
          decision_offset: decisionOffset,
          turn_event_offset: turnEventOffset,
          decision_total: allDecisions.length,
          turn_event_total: allTurnEvents.length,
          has_more_decisions: decisionOffset + decisions.length < allDecisions.length,
          has_more_turn_events: turnEventOffset + turnEvents.length < allTurnEvents.length,
        },
      };
      validateResponse('work-items.history', body);
      return res.json(body);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/work-items', async (req, res) => {
    try {
      const items = await loadWorkItems(req);
      const body = {
        generated_at: new Date().toISOString(),
        snapshot_version: snapshotVersion(items),
        items: items.map(publicWorkItem),
      };
      validateResponse('work-items.list', body);
      return res.json(body);
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/work-items/:workItemId', async (req, res) => {
    try {
      const item = (await loadWorkItems(req)).find((candidate) => candidate.work_item_id === req.params.workItemId);
      if (!item) return res.status(404).json({ error: 'Work Item not found' });
      return res.json({ item: publicWorkItem(item) });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/work-items/:workItemId/advance', async (req, res) => {
    try {
      const result = await advanceService.advance({
        workItemId: req.params.workItemId,
        body: req.body || {},
        query: req.query || {},
        requireConfirmation: true,
      });
      return sendActionResult(res, 'work-items.advance', result);
    } catch (error) {
      return res.status(500).json({ ok: false, code: 'work_item_advance_failed', message: error.message });
    }
  });

  app.post('/api/work-items/:workItemId/approvals/:handoffId/approve', async (req, res) => {
    try {
      const result = await advanceService.approve({
        workItemId: req.params.workItemId,
        handoffId: req.params.handoffId,
        body: req.body || {},
        query: req.query || {},
      });
      return sendActionResult(res, 'work-items.approval', result);
    } catch (error) {
      return res.status(500).json({ ok: false, code: 'work_item_approval_failed', message: error.message });
    }
  });

  app.post('/api/work-items/:workItemId/merge', async (req, res) => {
    try {
      const items = await currentItems(req);
      const version = snapshotVersion(items);
      if (requiredSnapshot(req.body) !== version)
        return conflict(res, 'Work Item snapshot is stale', { snapshot_version: version });
      const sourceIds = cleanIds(req.body?.source_work_item_ids);
      if (!sourceIds.includes(req.params.workItemId) || sourceIds.length < 2) {
        return res.status(400).json({ error: 'merge requires the target and at least one other Work Item' });
      }
      const selected = sourceIds.map((id) => items.find((item) => item.work_item_id === id));
      if (selected.some((item) => !item)) return res.status(404).json({ error: 'Work Item not found' });
      if (selected.every((item) => !item.operable)) return conflict(res, 'deleted-only Work Items cannot be merged');
      const merged = combineWorkItems(selected);
      const store = await saveMerge({
        sourceWorkItemIds: sourceIds,
        resultWorkItemId: merged.work_item_id,
        confirmation: version,
      });
      // The mutation is already durable even if the response snapshot cannot be loaded.
      eventBus.publish('work_items_changed', { action: 'merge' });
      const updated = await loadWorkItems(req, { includeUnavailable: true });
      return res.json({
        confirmed_at: store.operations.at(-1)?.confirmed_at || null,
        snapshot_version: snapshotVersion(updated),
        items: updated.map(publicWorkItem),
      });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  app.post('/api/work-items/:workItemId/split', async (req, res) => {
    try {
      const items = await currentItems(req);
      const version = snapshotVersion(items);
      if (requiredSnapshot(req.body) !== version)
        return conflict(res, 'Work Item snapshot is stale', { snapshot_version: version });
      const source = items.find((item) => item.work_item_id === req.params.workItemId);
      if (!source) return res.status(404).json({ error: 'Work Item not found' });
      const groups = Array.isArray(req.body?.groups) ? req.body.groups : [];
      if (groups.length < 2) return res.status(400).json({ error: 'split requires at least two groups' });
      const sessionGroupKeys = groupKeys(
        groups.map((group) => group.session_refs || []),
        sessionKey
      );
      const taskGroupKeys = groupKeys(
        groups.map((group) => group.task_refs || []),
        taskKey
      );
      const sourceSessionKeys = (source.session_refs || []).map(sessionKey).sort();
      const sourceTaskKeys = (source.task_refs || []).map(taskKey).sort();
      const allSessionKeys = [...sessionGroupKeys].sort();
      const allTaskKeys = [...taskGroupKeys].sort();
      if (
        new Set(sessionGroupKeys).size !== sessionGroupKeys.length ||
        new Set(taskGroupKeys).size !== taskGroupKeys.length ||
        JSON.stringify(allSessionKeys) !== JSON.stringify(sourceSessionKeys) ||
        JSON.stringify(allTaskKeys) !== JSON.stringify(sourceTaskKeys)
      ) {
        return res
          .status(400)
          .json({ error: 'split groups must partition every session and task reference exactly once' });
      }
      const store = await saveSplit({ sourceWorkItemId: source.work_item_id, groups, confirmation: version });
      eventBus.publish('work_items_changed', { action: 'split' });
      const updated = await loadWorkItems(req, { includeUnavailable: true });
      return res.json({
        confirmed_at: store.operations.at(-1)?.confirmed_at || null,
        snapshot_version: snapshotVersion(updated),
        items: updated.map(publicWorkItem),
      });
    } catch (error) {
      return res.status(500).json({ error: error.message });
    }
  });

  return {
    advanceService,
    eventBus,
    turnWatcher,
    stop: () => turnWatcher.stop(),
  };
};

module.exports.snapshotVersion = snapshotVersion;
