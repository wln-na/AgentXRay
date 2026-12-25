const fs = require('node:fs');

const { readCurrentTarget, sameIdentity } = require('./attention-intervention');
const { resolveDir } = require('./config');
const { PLATFORMS } = require('./platforms');

const DEFAULT_RECONCILE_INTERVAL_MS = 30000;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_DEBOUNCE_MS = 80;

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

async function defaultResolveSessionFile(record) {
  const platform = PLATFORMS[record.platform];
  if (!platform || typeof platform.find !== 'function') return null;
  const dir = resolveDir(undefined, platform.defaultDir());
  return platform.find(dir, record.session_id, { agent: record.agent || undefined });
}

function defaultWatchSessionFile(filePath, onChange) {
  return fs.watch(filePath, (eventType) => {
    if (eventType === 'change' || eventType === 'rename') onChange();
  });
}

class TurnCompletionWatcher {
  constructor({
    interventionStore,
    decisionStore,
    readTarget = readCurrentTarget,
    resolveSessionFile = defaultResolveSessionFile,
    watchSessionFile = defaultWatchSessionFile,
    onTurnCompleted,
    eventBus = null,
    reconcileIntervalMs = DEFAULT_RECONCILE_INTERVAL_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    clock = () => Date.now(),
    log = console,
  } = {}) {
    if (!interventionStore) throw new Error('interventionStore is required');
    if (!decisionStore) throw new Error('decisionStore is required');
    if (typeof onTurnCompleted !== 'function') throw new Error('onTurnCompleted callback is required');
    this.interventionStore = interventionStore;
    this.decisionStore = decisionStore;
    this.readTarget = readTarget;
    this.resolveSessionFile = resolveSessionFile;
    this.watchSessionFile = watchSessionFile;
    this.onTurnCompleted = onTurnCompleted;
    this.eventBus = eventBus;
    this.reconcileIntervalMs = Math.max(250, Number(reconcileIntervalMs) || DEFAULT_RECONCILE_INTERVAL_MS);
    this.maxAttempts = Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS);
    this.debounceMs = Math.max(0, Number(debounceMs) || DEFAULT_DEBOUNCE_MS);
    this.clock = clock;
    this.log = log;
    this.timer = null;
    this.running = false;
    this.started = false;
    this.unsubscribeStore = null;
    this.watchers = new Map();
  }

  start() {
    if (this.started) return;
    this.started = true;
    if (typeof this.interventionStore.subscribe === 'function') {
      this.unsubscribeStore = this.interventionStore.subscribe(({ record, previousStatus }) => {
        if (
          record?.status === 'awaiting_agent' &&
          previousStatus !== 'awaiting_agent' &&
          record.source_kind === 'work_item_decision' &&
          record.error !== 'turn_watch_unavailable'
        ) {
          void this.watchHandoff(record.handoff_id).then(() => {
            void this.observeHandoff(record.handoff_id);
          });
        }
      });
    }
    this.tick().catch((error) => this.log.warn?.(`[turn-watcher] ${error.message}`));
    this.timer = setInterval(() => {
      this.tick().catch((error) => this.log.warn?.(`[turn-watcher] ${error.message}`));
    }, this.reconcileIntervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
    if (this.unsubscribeStore) this.unsubscribeStore();
    this.unsubscribeStore = null;
    for (const handoffId of [...this.watchers.keys()]) this.closeWatcher(handoffId);
  }

  publish(type, payload) {
    this.eventBus?.publish(type, payload);
  }

  failRecord(record, code) {
    const failed = this.interventionStore.update(record.handoff_id, { status: 'failed', error: code });
    this.publish('turn_watch_error', {
      work_item_id: record.work_item_id,
      handoff_id: record.handoff_id,
      message: code,
      intervention_status: failed?.status || 'failed',
    });
    return failed;
  }

  closeWatcher(handoffId) {
    const entry = this.watchers.get(handoffId);
    if (!entry) return;
    if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
    try {
      entry.watcher?.close?.();
    } catch {
      /* watcher may already be closed */
    }
    this.watchers.delete(handoffId);
  }

  async watchHandoff(handoffId) {
    if (this.watchers.has(handoffId)) return true;
    const record = this.interventionStore.get(handoffId);
    if (record?.status !== 'awaiting_agent' || record.source_kind !== 'work_item_decision') {
      return false;
    }
    let filePath;
    try {
      filePath = await this.resolveSessionFile(record);
    } catch {
      return false;
    }
    if (!filePath) return false;

    const entry = { filePath, watcher: null, debounceTimer: null };
    try {
      entry.watcher = this.watchSessionFile(filePath, () => {
        if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
        entry.debounceTimer = setTimeout(() => {
          entry.debounceTimer = null;
          this.observeHandoff(handoffId).catch((error) => {
            this.publish('turn_watch_error', {
              work_item_id: record.work_item_id,
              handoff_id: handoffId,
              message: error.message,
            });
          });
        }, this.debounceMs);
      });
      if (typeof entry.watcher?.on === 'function') {
        entry.watcher.on('error', (error) => {
          this.interventionStore.update(handoffId, { error: 'turn_watch_unavailable' });
          this.publish('turn_watch_error', {
            work_item_id: record.work_item_id,
            handoff_id: handoffId,
            message: error.message,
          });
          this.closeWatcher(handoffId);
        });
      }
      this.watchers.set(handoffId, entry);
      return true;
    } catch (error) {
      this.interventionStore.update(handoffId, { error: 'turn_watch_unavailable' });
      this.publish('turn_watch_error', {
        work_item_id: record.work_item_id,
        handoff_id: handoffId,
        message: error.message,
      });
      return false;
    }
  }

  async observeHandoff(handoffId) {
    const record = this.interventionStore.get(handoffId);
    if (record?.status !== 'awaiting_agent') {
      this.closeWatcher(handoffId);
      return false;
    }
    const completed = await this.observeRecord(record);
    if (completed) this.closeWatcher(handoffId);
    return completed;
  }

  async tick() {
    if (this.running) return { skipped: true };
    this.running = true;
    const summary = { checked: 0, completed_turns: 0, handled_events: 0, watched: 0 };
    try {
      for (const event of this.decisionStore.listTurnEvents({ status: 'pending' })) {
        if (await this.handleTurnEvent(event)) summary.handled_events += 1;
      }
      const records = this.interventionStore.list({
        status: 'awaiting_agent',
        source_kind: 'work_item_decision',
      });
      const activeIds = new Set(records.map((record) => record.handoff_id));
      for (const handoffId of [...this.watchers.keys()]) {
        if (!activeIds.has(handoffId)) this.closeWatcher(handoffId);
      }
      for (const record of records) {
        summary.checked += 1;
        const watched = await this.watchHandoff(record.handoff_id);
        if (watched) summary.watched += 1;
        if (await this.observeHandoff(record.handoff_id)) summary.completed_turns += 1;
      }
    } finally {
      this.running = false;
    }
    return summary;
  }

  async observeRecord(record) {
    const baselineCount = record.snapshot?.message_count;
    if (!record.optimized_prompt || !Number.isInteger(baselineCount)) {
      this.failRecord(record, 'turn_baseline_missing');
      return false;
    }
    let current;
    try {
      current = await this.readTarget({
        ...record,
        expected_prompt: record.optimized_prompt,
        baseline_count: baselineCount,
      });
    } catch {
      this.interventionStore.update(record.handoff_id, { error: 'target_read_failed' });
      this.publish('turn_watch_error', {
        work_item_id: record.work_item_id,
        handoff_id: record.handoff_id,
        message: 'target_read_failed',
      });
      return false;
    }
    if (!current) {
      this.failRecord(record, 'target_not_found');
      return false;
    }
    if (!sameIdentity(current, record)) {
      this.failRecord(record, 'target_mismatch');
      return false;
    }
    if (current.closed) {
      this.failRecord(record, 'session_closed');
      return false;
    }
    if (!current.response_evidence) return false;

    const completedAt = new Date(this.clock()).toISOString();
    const advanced = this.interventionStore.update(record.handoff_id, {
      status: 'advanced',
      error: null,
      phase_evidence: current.response_evidence,
      turn_completed_at: completedAt,
    });
    if (record.decision_id) {
      this.decisionStore.updateDecision(record.decision_id, {
        status: 'turn_completed',
        turn_completion_evidence: current.response_evidence,
        turn_completed_at: completedAt,
      });
    }
    const appended = this.decisionStore.appendTurnEvent({
      handoff_id: record.handoff_id,
      decision_id: record.decision_id || null,
      work_item_id: advanced?.work_item_id || record.work_item_id,
      evidence: current.response_evidence,
      now: this.clock(),
    });
    this.publish('turn_completed', {
      work_item_id: advanced?.work_item_id || record.work_item_id,
      handoff_id: record.handoff_id,
      turn_event_id: appended.event.event_id,
      evidence: current.response_evidence,
    });
    await this.handleTurnEvent(appended.event);
    return true;
  }

  async handleTurnEvent(event) {
    if (event?.status !== 'pending') return false;
    if (event.next_attempt_at && Date.parse(event.next_attempt_at) > this.clock()) return false;
    if (event.attempts >= this.maxAttempts) {
      const failed = this.decisionStore.updateTurnEvent(event.event_id, {
        status: 'failed',
        last_error: event.last_error || 'max_attempts_exceeded',
      });
      this.publish('turn_event_updated', { ...failed, turn_event_id: failed.event_id });
      return true;
    }

    let result;
    try {
      result = await this.onTurnCompleted(event);
    } catch (error) {
      result = { ok: false, code: 'turn_advance_failed', message: error.message };
    }
    if (result?.ok) {
      const updated = this.decisionStore.updateTurnEvent(event.event_id, {
        status: 'completed',
        result: {
          status: result.status,
          work_item_id: result.work_item_id || null,
          decision_id: result.decision_id || result.decision?.decision_id || null,
          approval_id: result.approval?.handoff_id || null,
        },
        last_error: null,
      });
      this.publish('turn_event_updated', { ...updated, turn_event_id: updated.event_id });
      return true;
    }
    if (result?.stop === true) {
      const stopped = this.decisionStore.updateTurnEvent(event.event_id, {
        status: 'stopped',
        last_error: clean(result.code) || 'turn_advance_stopped',
        result: { status: result.status || 'stopped' },
      });
      this.publish('turn_event_updated', { ...stopped, turn_event_id: stopped.event_id });
      return true;
    }

    const attempts = event.attempts + 1;
    const delayMs = this.reconcileIntervalMs * 2 ** Math.min(attempts, 5);
    const updated = this.decisionStore.updateTurnEvent(event.event_id, {
      attempts,
      last_error: clean(result?.code) || 'turn_advance_failed',
      next_attempt_at: new Date(this.clock() + delayMs).toISOString(),
      status: attempts >= this.maxAttempts ? 'failed' : 'pending',
    });
    if (updated.status === 'failed')
      this.publish('turn_event_updated', { ...updated, turn_event_id: updated.event_id });
    return true;
  }
}

module.exports = {
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  TurnCompletionWatcher,
  defaultResolveSessionFile,
  defaultWatchSessionFile,
};
