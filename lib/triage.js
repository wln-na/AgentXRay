// Cross-session triage: the read-only task cache joined with session metadata.
//
// The cache record only knows platform + sessionId. A triage row wants a title,
// a project path and a last-activity time, which live in the platform adapters.
// Listing every platform costs ~1-4s cold (codex/dsh/workbuddy scan their whole
// session dir) and ~30ms warm, so the join is memoised with a short TTL: the
// view polls, but the disk scan happens once per window.
//
// Two invariants:
//   · never call classifySessionTasks — that starts an LLM call on a cache miss
//   · a platform that fails to list must not remove its rows, only its metadata

const { PLATFORMS } = require('./platforms');
const { readAgents } = require('./config');
const { listSessionsForAgent } = require('./platforms/openclaw');
const { listTaskSummaries } = require('./task-index');
const { listLifecycleRecords, keyOf: lifecycleKey } = require('./session-lifecycle');

const META_TTL_MS = 15_000;

let metaGeneration = 0;
let metaCache = null;
let metaInFlight = null;

const META_FIELDS = [
  'title',
  'bestTitle',
  'cwd',
  'projectPath',
  'projectId',
  'projectName',
  'lastActivity',
  'timestamp',
  'messageCount',
  'userCount',
  'assistantCount',
  'toolCallCount',
  'model',
  'lastRole',
  'lastTurnOutcome',
  'status',
  'errorCount',
  'archived',
  'agent',
];

function projectMeta(session, agent) {
  const out = {};
  for (const field of META_FIELDS) {
    if (session[field] !== undefined) out[field] = session[field];
  }
  if (agent && !out.agent) out.agent = agent;
  out.title = out.title || out.bestTitle || null;
  delete out.bestTitle;
  return out;
}

async function listPlatformSessions(platform, dir) {
  if (!platform.list && !platform.needsAgent) return [];
  if (!platform.needsAgent) return platform.list(dir);
  // openclaw has no cross-agent list: enumerate agents and flatten.
  const agents = await readAgents(dir);
  const perAgent = await Promise.all(
    agents.map((agent) =>
      listSessionsForAgent(dir, agent, true)
        .then((rows) => rows.map((row) => ({ row, agent })))
        .catch(() => [])
    )
  );
  return perAgent.flat();
}

async function scanSessionMeta() {
  const entries = new Map();
  await Promise.all(
    Object.values(PLATFORMS).map(async (platform) => {
      let rows = [];
      try {
        rows = await listPlatformSessions(platform, platform.defaultDir());
      } catch {
        return; // unreadable dir / unsupported platform: rows keep no metadata
      }
      for (const item of rows) {
        const row = item.row || item;
        if (!row?.id) continue;
        entries.set(`${platform.id}\0${row.id}`, projectMeta(row, item.agent));
      }
    })
  );
  return entries;
}

/** platform\0sessionId → projected session metadata. Best-effort per platform. */
async function loadSessionMeta() {
  while (true) {
    if (metaCache && Date.now() - metaCache.at < META_TTL_MS) return metaCache.entries;
    const generation = metaGeneration;
    if (!metaInFlight) {
      metaInFlight = scanSessionMeta().then((entries) => {
        if (generation === metaGeneration) metaCache = { at: Date.now(), entries };
        return entries;
      });
    }
    const inFlight = metaInFlight;
    try {
      const entries = await inFlight;
      if (generation === metaGeneration) return entries;
    } catch (error) {
      if (generation === metaGeneration) throw error;
    } finally {
      // An obsolete scan must not clear a newer generation's shared promise.
      if (metaInFlight === inFlight) metaInFlight = null;
    }
    // Invalidation also affects waiting readers: join or start the current scan.
  }
}

function sortRows(rows) {
  return rows.sort((a, b) => {
    if (b.unfinished !== a.unfinished) return b.unfinished - a.unfinished;
    return String(b.lastActivity || b.generatedAt || '').localeCompare(String(a.lastActivity || a.generatedAt || ''));
  });
}

/**
 * Every analyzed session with its metadata joined in. Rows whose session is gone
 * (deleted, archived away, or on a platform that failed to list) stay in the
 * result with null metadata — the analysis is still true, only the label is lost.
 */
async function listTriageRows({ includeEmpty = false } = {}) {
  const [summaries, meta, lifecycleRecords] = await Promise.all([
    listTaskSummaries(),
    loadSessionMeta().catch(() => new Map()),
    listLifecycleRecords(),
  ]);
  const lifecycleMap = new Map(lifecycleRecords.map((record) => [lifecycleKey(record), record]));
  const rows = [];
  for (const summary of summaries) {
    if (!summary.analyzed) continue;
    // Untrustworthy buckets are the 「LLM 未返回可靠的任务分组」 fallback: real
    // work happened, but the model did not describe it, so there is nothing to
    // group by. Keep them out of the default list.
    if (!includeEmpty && !summary.trustworthy) continue;
    const extra = meta.get(`${summary.platform}\0${summary.sessionId}`) || {};
    const lifecycle = lifecycleMap.get(
      lifecycleKey({
        platform: summary.platform,
        sessionId: summary.sessionId,
        agent: extra.agent || summary.agent || null,
      })
    );
    if (lifecycle?.lifecycle === 'deleted') continue;
    rows.push({ ...summary, ...extra, platform: summary.platform, sessionId: summary.sessionId });
  }
  return sortRows(rows);
}

function invalidateSessionMeta() {
  metaGeneration += 1;
  metaCache = null;
  metaInFlight = null;
}

module.exports = { listTriageRows, loadSessionMeta, invalidateSessionMeta };
