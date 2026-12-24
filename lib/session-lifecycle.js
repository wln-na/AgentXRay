const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');

const config = require('./config');
const { atomicWrite } = require('./fs-utils');

const SESSION_LIFECYCLE_FILE =
  config.SESSION_LIFECYCLE_FILE ||
  path.join(config.HOME || process.env.HOME || os.homedir(), '.agentxray', 'session-lifecycle.json');

const LIFECYCLES = Object.freeze(['active', 'archived', 'deleted']);
const LOCK_RETRY_MS = 15;
const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 30_000;

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function identityOf({ platform, sessionId, session_id, agent = null } = {}) {
  return {
    platform: clean(platform),
    agent: clean(agent),
    session_id: clean(sessionId || session_id),
  };
}

function keyOf(target) {
  const identity = identityOf(target);
  if (!identity.platform || !identity.session_id) return null;
  return [identity.platform, identity.agent || '', identity.session_id].join('\0');
}

function nowIso(clock = () => Date.now()) {
  return new Date(clock()).toISOString();
}

function emptyStore() {
  return { version: 1, sessions: {} };
}

async function readStore(filePath = SESSION_LIFECYCLE_FILE) {
  try {
    const parsed = JSON.parse(await fsp.readFile(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.sessions || typeof parsed.sessions !== 'object') {
      return emptyStore();
    }
    return { version: 1, sessions: parsed.sessions };
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStore();
    throw new Error(`Session lifecycle state is unreadable: ${error.message}`);
  }
}

async function writeStore(store, filePath = SESSION_LIFECYCLE_FILE) {
  await atomicWrite(filePath, `${JSON.stringify(store, null, 2)}\n`);
}

const transitionQueues = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function staleLock(lockPath) {
  const ownerPath = path.join(lockPath, 'owner.json');
  try {
    const owner = JSON.parse(await fsp.readFile(ownerPath, 'utf8'));
    if (processIsAlive(owner.pid)) return false;
  } catch {
    /* An incomplete owner file is handled by the age check below. */
  }
  try {
    const stat = await fsp.stat(lockPath);
    return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

async function acquireFileLock(filePath) {
  const lockPath = `${filePath}.lock`;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      await fsp.mkdir(lockPath);
      try {
        await fsp.writeFile(
          path.join(lockPath, 'owner.json'),
          `${JSON.stringify({ pid: process.pid, acquired_at: new Date().toISOString() })}\n`,
          { encoding: 'utf8', flag: 'wx', mode: 0o600 }
        );
      } catch (error) {
        await fsp.rm(lockPath, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
      return async () => fsp.rm(lockPath, { recursive: true, force: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (await staleLock(lockPath)) {
        await fsp.rm(lockPath, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        const lockError = new Error('Session lifecycle state is busy');
        lockError.code = 'lifecycle_lock_timeout';
        lockError.status = 503;
        throw lockError;
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
}

async function withTransitionLock(filePath, operation) {
  const previous = transitionQueues.get(filePath) || Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      const release = await acquireFileLock(filePath);
      try {
        return await operation();
      } finally {
        await release();
      }
    });
  transitionQueues.set(filePath, current);
  try {
    return await current;
  } finally {
    if (transitionQueues.get(filePath) === current) transitionQueues.delete(filePath);
  }
}

function defaultRecord(target, clock = () => Date.now()) {
  const identity = identityOf(target);
  const timestamp = nowIso(clock);
  return {
    ...identity,
    lifecycle: 'active',
    unavailable_reason: null,
    source_path: null,
    created_at: timestamp,
    updated_at: timestamp,
  };
}

function normalizeRecord(record, target, clock = () => Date.now()) {
  const fallback = defaultRecord(target, clock);
  if (!record || typeof record !== 'object') return fallback;
  const lifecycle = LIFECYCLES.includes(record.lifecycle) ? record.lifecycle : 'active';
  return {
    ...fallback,
    ...record,
    ...identityOf({ ...target, ...record }),
    lifecycle,
    unavailable_reason: record.unavailable_reason || null,
    source_path: record.source_path || null,
  };
}

async function readLifecycleSnapshot(options = {}) {
  const store = await readStore(options.filePath);
  return (target) => {
    const key = keyOf(target);
    const record = key && store.sessions[key];
    return record ? normalizeRecord(record, target, options.clock) : null;
  };
}

async function getStoredSessionLifecycle(target, options = {}) {
  if (!keyOf(target)) return null;
  return (await readLifecycleSnapshot(options))(target);
}

async function getSessionLifecycle(target, options = {}) {
  return (await getStoredSessionLifecycle(target, options)) || defaultRecord(target, options.clock);
}

async function listLifecycleRecords(options = {}) {
  const store = await readStore(options.filePath);
  return Object.values(store.sessions).map((record) => normalizeRecord(record, record, options.clock));
}

async function transition(target, lifecycle, options = {}) {
  const identity = identityOf(target);
  const key = keyOf(identity);
  if (!key) return { ok: false, code: 'invalid_session', message: 'platform and session_id are required', status: 400 };
  if (!LIFECYCLES.includes(lifecycle)) {
    return { ok: false, code: 'invalid_lifecycle', message: 'Unsupported session lifecycle', status: 400 };
  }
  const filePath = path.resolve(options.filePath || SESSION_LIFECYCLE_FILE);
  return withTransitionLock(filePath, async () => {
    const clock = options.clock || (() => Date.now());
    const store = await readStore(filePath);
    const stored = store.sessions[key];
    const previous = normalizeRecord(stored, identity, clock);
    if (previous.lifecycle === 'deleted' && lifecycle !== 'deleted') {
      return {
        ok: false,
        code: 'session_deleted',
        message: 'Deleted sessions cannot be restored',
        status: 409,
        record: previous,
      };
    }
    const prepared = await options.prepare?.(stored ? previous : null);
    if (prepared?.skip) return { ok: true, previous, record: previous, changed: false };
    const record = {
      ...previous,
      ...identity,
      lifecycle,
      source_path:
        lifecycle === 'archived'
          ? prepared?.originalPath || options.sourcePath || previous.source_path || null
          : previous.source_path || null,
      unavailable_reason:
        lifecycle === 'deleted'
          ? options.reason || previous.unavailable_reason || '会话已删除，无法恢复或继续介入。'
          : lifecycle === 'archived'
            ? options.reason || previous.unavailable_reason || '会话已归档，恢复后才允许继续介入。'
            : null,
      updated_at: nowIso(clock),
      ...(lifecycle === 'deleted' ? { deleted_at: nowIso(clock) } : {}),
    };
    store.sessions[key] = record;
    try {
      await writeStore(store, filePath);
    } catch (error) {
      await prepared?.rollback?.();
      throw error;
    }
    return { ok: true, previous, record, changed: true };
  });
}

function archiveSession(target, options) {
  return transition(target, 'archived', options);
}

function restoreSession(target, options) {
  return transition(target, 'active', options);
}

function deleteSession(target, options) {
  return transition(target, 'deleted', options);
}

function lifecycleFor(session, stored) {
  if (stored?.lifecycle) return stored.lifecycle;
  if (session?.archived === true || ['archived', 'closed'].includes(session?.status)) return 'archived';
  return 'active';
}

function canSendToSession(session, stored) {
  const lifecycle = lifecycleFor(session, stored);
  if (lifecycle === 'deleted') {
    return { ok: false, code: 'session_deleted', message: 'Session has been deleted', status: 409, lifecycle };
  }
  if (lifecycle === 'archived') {
    return {
      ok: false,
      code: 'session_archived',
      message: 'Session is archived; restore it before sending',
      status: 409,
      lifecycle,
    };
  }
  return { ok: true, lifecycle: 'active' };
}

function isSessionVisible(session, stored, { includeDeleted = false } = {}) {
  return includeDeleted || lifecycleFor(session, stored) !== 'deleted';
}

module.exports = {
  LIFECYCLES,
  canSendToSession,
  deleteSession,
  getSessionLifecycle,
  getStoredSessionLifecycle,
  identityOf,
  isSessionVisible,
  keyOf,
  lifecycleFor,
  listLifecycleRecords,
  normalizeRecord,
  readStore,
  readLifecycleSnapshot,
  restoreSession,
  archiveSession,
  transition,
};
