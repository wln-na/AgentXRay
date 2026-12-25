// Read-only index over the persisted task-analysis cache
// (~/.agentxray/analysis/session-tasks-*.json).
//
// Why not just call classifySessionTasks: that function *starts* an LLM call
// whenever the cache misses, which is the right behaviour for the task panel
// (the user is looking at one session and expects analysis) but wrong for a
// cross-session overview — it would fan out dozens of model calls just to render
// a list. This module only ever reads what is already on disk.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { ANALYSIS_DIR } = require('./config');

const PREFIX = 'session-tasks-';
const UNFINISHED = new Set(['pending', 'in_progress']);

function reasonOf(task) {
  return (task?.reason || task?.summary || '').toString().trim();
}

/**
 * Low-confidence inferred tasks (the "LLM 未返回可靠的任务分组" fallback) are not
 * a real model answer, so they must not be presented as a session's purpose.
 */
function isTrustworthy(task) {
  if (!task || task.source === 'inferred' || task.source === 'unavailable') return false;
  return (task.confidence || 'low') !== 'low';
}

function summarize(record, { includeTasks = false } = {}) {
  const tasks = Array.isArray(record?.tasks) ? record.tasks : [];
  if (!tasks.length) {
    const summary = {
      analyzed: !!record,
      trustworthy: false,
      method: record?.method || null,
      total: 0,
      unfinished: 0,
      unfinishedTasks: [],
    };
    if (includeTasks) summary.tasks = [];
    return summary;
  }
  const trustworthyTasks = tasks.filter(isTrustworthy);
  const first = trustworthyTasks[0] || null;
  const unfinishedTasks = tasks.filter((task) => UNFINISHED.has(task?.status));
  const summary = {
    analyzed: true,
    trustworthy: !!first,
    method: record?.method || (record?.source === 'llm' ? 'llm' : null),
    source: record?.source || null,
    llmModel: record?.llm?.model || null,
    generatedAt: record?.generatedAt || null,
    purpose: first ? first.title : null,
    purposeDetail: first ? reasonOf(first) || null : null,
    total: tasks.length,
    unfinished: unfinishedTasks.length,
    unfinishedTasks: unfinishedTasks.map((task) => ({
      key: task.key,
      title: task.title,
      summary: task.summary || null,
      reason: reasonOf(task) || null,
      status: task.status,
      source: task.source || null,
      confidence: task.confidence || 'low',
      statusMessageId: task.statusMessageId || null,
      unitIds: Array.isArray(task.unitIds) ? task.unitIds : [],
      evidenceMessageIds: Array.isArray(task.evidenceMessageIds) ? task.evidenceMessageIds : [],
    })),
  };
  if (includeTasks) {
    summary.tasks = tasks.map((task) => ({
      key: task.key,
      title: task.title,
      summary: task.summary || null,
      reason: reasonOf(task) || null,
      status: task.status,
      source: task.source || null,
      confidence: task.confidence || 'low',
      statusMessageId: task.statusMessageId || null,
      unitIds: Array.isArray(task.unitIds) ? task.unitIds : [],
      evidenceMessageIds: Array.isArray(task.evidenceMessageIds) ? task.evidenceMessageIds : [],
    }));
  }
  return summary;
}

let cache = { at: 0, directoryMtimeMs: null, entries: new Map() };
const TTL_MS = 3000;

/** File mtime-based cache: the directory is small, but the list view polls. */
async function loadEntries() {
  let directoryMtimeMs = null;
  try {
    directoryMtimeMs = (await fsp.stat(ANALYSIS_DIR)).mtimeMs;
  } catch {
    /* The empty result below is the cache for a missing analysis directory. */
  }
  if (Date.now() - cache.at < TTL_MS && cache.directoryMtimeMs === directoryMtimeMs) return cache.entries;
  const entries = new Map();
  let names = [];
  try {
    names = await fsp.readdir(ANALYSIS_DIR);
  } catch {
    cache = { at: Date.now(), directoryMtimeMs, entries };
    return entries;
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith(PREFIX) && name.endsWith('.json'))
      .map(async (name) => {
        try {
          const record = JSON.parse(await fsp.readFile(path.join(ANALYSIS_DIR, name), 'utf8'));
          if (!record?.platform || !record?.sessionId) return;
          const key = `${record.platform}\0${record.sessionId}`;
          // A session can have one cache file per source path; keep the newest.
          const prev = entries.get(key);
          if (prev && String(prev.generatedAt) >= String(record.generatedAt)) return;
          entries.set(key, record);
        } catch {
          /* corrupt or half-written file: ignore it */
        }
      })
  );
  cache = { at: Date.now(), directoryMtimeMs, entries };
  return entries;
}

function keyOf(platform, sessionId) {
  return `${platform}\0${sessionId}`;
}

/**
 * Cached task summaries for many sessions at once.
 * @param {{platform: string, sessionId: string}[]} refs
 * @returns {Promise<Map<string, object>>} keyed by `platform\0sessionId`
 */
async function taskSummariesFor(refs) {
  const entries = await loadEntries();
  const out = new Map();
  for (const ref of refs || []) {
    const record = entries.get(keyOf(ref.platform, ref.sessionId));
    if (!record) continue;
    out.set(keyOf(ref.platform, ref.sessionId), summarize(record));
  }
  return out;
}

/** Every analyzed session, newest analysis first. */
async function listTaskSummaries(options = {}) {
  const entries = await loadEntries();
  return [...entries.values()]
    .map((record) => ({
      platform: record.platform,
      sessionId: record.sessionId,
      ...summarize(record, options),
    }))
    .sort((a, b) => String(b.generatedAt || '').localeCompare(String(a.generatedAt || '')));
}

module.exports = { taskSummariesFor, listTaskSummaries, UNFINISHED };
