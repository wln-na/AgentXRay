const fs = require('node:fs/promises');
const { randomUUID, createHash } = require('node:crypto');
const { PLATFORMS } = require('../platforms');
const { readAgents, sanitizeAgentName, sanitizeSessionId, resolveDir } = require('../config');
const { listSessionsForAgent } = require('../platforms/openclaw');
const { readLifecycleSnapshot, isSessionVisible, lifecycleFor } = require('../session-lifecycle');
const {
  createSessionMatcher,
  buildSearchKeywords,
  extractSearchDocuments,
  mapConcurrentOrdered,
} = require('../search');
const { paginateMessages } = require('../session-pagination');
const { sseInit } = require('../sse');
const { PROTOCOL_VERSION, REQUIRED_CAPABILITIES } = require('../contracts/federation');
const { failure } = require('./snapshots');

const NODE_ID = randomUUID();
function scopeQuery(query) {
  const result = {};
  for (const key of ['platform', 'q', 'project']) {
    const value = query[key] ?? (key === 'platform' ? 'all' : '');
    if (typeof value !== 'string' || value.length > 2000) throw failure(`Invalid ${key}`);
    result[key] = value;
  }
  if (result.platform !== 'all' && !Object.hasOwn(PLATFORMS, result.platform)) throw failure('Unknown platform');
  return result;
}
function identity(row) {
  return JSON.stringify([row.sourceId || '', row.platform, row.agent || '', row.session?.id || row.sessionId || '']);
}
function sortRows(rows) {
  const timestamp = (row) => {
    const session = row.session || row;
    const raw = session.lastActivity || session.timestamp || row.matches?.[0]?.timestamp;
    const value = typeof raw === 'number' ? raw : Date.parse(raw || '');
    return Number.isFinite(value) ? value : 0;
  };
  return rows.sort((a, b) => timestamp(b) - timestamp(a) || identity(a).localeCompare(identity(b)));
}
function nodeCapabilities() {
  return {
    nodeId: NODE_ID,
    protocolVersion: PROTOCOL_VERSION,
    capabilities: REQUIRED_CAPABILITIES,
    platforms: Object.keys(PLATFORMS),
    version: require('../../package.json').version,
  };
}
async function listPlatform(platform, dir, options) {
  if (!platform.needsAgent) return platform.list(dir, options);
  const agents = await readAgents(dir);
  return (
    await Promise.all(
      agents.map(async (agent) =>
        (await listSessionsForAgent(dir, agent, true)).map((session) => ({ ...session, agent }))
      )
    )
  ).flat();
}
// Scan normalized documents with the shared matcher, without the legacy 100-hit
// cap or a persistent remote transcript index. All registered platforms take the
// same path, including adapters whose logs are not JSONL files.
async function searchPlatform(platform, dir, sessions, q, signal) {
  const keywords = buildSearchKeywords(q);
  let errors = 0;
  const hits = await mapConcurrentOrdered(sessions, 4, async (session) => {
    signal?.throwIfAborted();
    try {
      const detail = await platform.getSession(dir, session.id, { agent: session.agent || '' });
      if (!detail) throw new Error('Session disappeared during search');
      const matcher = createSessionMatcher(keywords);
      matcher.consider(session.cwd || session.projectPath || '', 'session', null, { source: 'working_directory' });
      for (const message of [...(detail.messages || []), ...(detail.contextMessages || [])]) {
        if (typeof message.reasoning === 'string') {
          matcher.consider(message.reasoning, 'reasoning', message.timestamp, {
            source: 'reasoning',
            messageId: message.id || null,
          });
        }
        for (const doc of extractSearchDocuments(message)) {
          const { text, ...metadata } = doc;
          matcher.consider(text, doc.role, doc.timestamp, metadata);
        }
      }
      if (!matcher.satisfied) return null;
      return {
        platform: platform.id,
        agent: session.agent || '',
        sessionId: session.id,
        title: session.title || detail.session?.title || session.id,
        cwd: session.cwd || session.projectPath || detail.session?.cwd || '',
        lastActivity: session.lastActivity,
        matches: matcher.matches,
      };
    } catch {
      signal?.throwIfAborted();
      errors++;
      return null;
    }
  });
  return { items: hits.filter(Boolean), errors };
}
async function queryNode(query, kind, { signal, dirs = {} } = {}) {
  signal?.throwIfAborted();
  const scope = scopeQuery(query);
  if (kind === 'search' && !scope.q.trim()) throw failure('Search text is required');
  const wanted = scope.platform === 'all' ? Object.keys(PLATFORMS) : [scope.platform];
  const stored = await readLifecycleSnapshot();
  const results = await mapConcurrentOrdered(wanted, 3, async (platformId) => {
    signal?.throwIfAborted();
    const platform = PLATFORMS[platformId];
    const base = { platform: platformId };
    try {
      const dir = resolveDir(dirs[platformId], platform.defaultDir());
      try {
        await fs.stat(dir);
      } catch (error) {
        if (error.code === 'ENOENT') return { items: [], status: { ...base, status: 'unsupported' } };
        throw error;
      }
      const sessions = ((await listPlatform(platform, dir, { includeSubagents: kind === 'search' })) || []).filter(
        (session) => {
          const state = stored({ platform: platformId, agent: session.agent || '', sessionId: session.id });
          return (
            isSessionVisible(session, state) &&
            (!scope.project || (session.cwd || session.projectPath || '') === scope.project)
          );
        }
      );
      if (kind === 'search') {
        const result = await searchPlatform(platform, dir, sessions, scope.q, signal);
        return {
          items: result.items,
          status: {
            ...base,
            status: result.errors ? 'error' : 'online',
            ...(result.errors ? { error: `${result.errors} sessions could not be searched` } : {}),
          },
        };
      }
      const terms = scope.q.toLowerCase().split(/\s+/).filter(Boolean);
      const items = sessions
        .filter((session) => {
          const text = [session.title, session.id, session.cwd, session.projectName]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return terms.every((term) => text.includes(term));
        })
        .map((session) => ({
          platform: platformId,
          agent: session.agent || '',
          session: {
            ...session,
            lifecycle: lifecycleFor(
              session,
              stored({ platform: platformId, agent: session.agent || '', sessionId: session.id })
            ),
          },
        }));
      return { items, status: { ...base, status: 'online' } };
    } catch (error) {
      signal?.throwIfAborted();
      return { items: [], status: { ...base, status: 'error', error: error.message } };
    }
  });
  signal?.throwIfAborted();
  return {
    items: sortRows(results.flatMap((result) => result.items)),
    statuses: results.map((result) => result.status),
    partial: results.some((result) => result.status.status === 'error'),
  };
}
function targetQuery(query) {
  const { platform, sessionId, agent = '' } = query;
  if (typeof platform !== 'string' || !Object.hasOwn(PLATFORMS, platform)) throw failure('Unknown platform');
  if (typeof sessionId !== 'string' || sessionId.length > 256 || !sanitizeSessionId(sessionId))
    throw failure('Invalid sessionId');
  if (typeof agent !== 'string' || (agent && !sanitizeAgentName(agent))) throw failure('Invalid agent');
  if (PLATFORMS[platform].needsAgent && !agent) throw failure('Agent is required');
  const result = { platform, sessionId, agent };
  for (const key of ['limit', 'before']) {
    if (query[key] === undefined) continue;
    const value = Number(query[key]);
    if (
      typeof query[key] !== 'string' ||
      !/^\d+$/.test(query[key]) ||
      !Number.isSafeInteger(value) ||
      (key === 'limit' && (value < 1 || value > 200))
    )
      throw failure(`Invalid ${key}`);
    result[key] = query[key];
  }
  return result;
}
async function readNodeSession(query) {
  const target = targetQuery(query);
  const platform = PLATFORMS[target.platform];
  const detail = await platform.getSession(platform.defaultDir(), target.sessionId, { agent: target.agent });
  if (!detail) throw failure('Session not found', 404);
  const stored = await readLifecycleSnapshot();
  if (!isSessionVisible(detail.session, stored(target))) throw failure('Session unavailable', 410);
  return detail;
}
async function nodeDetail(query, { signal } = {}) {
  signal?.throwIfAborted();
  const target = targetQuery(query);
  const detail = await readNodeSession(query);
  signal?.throwIfAborted();
  const { messages, page } = paginateMessages(detail.messages, target, { defaultLimit: 100 });
  return { ...detail, messages, messagePage: page };
}
// Poll normalized snapshots to detect both appended messages and revisions to
// existing streamed messages. connected prompts clients to backfill any gap.
async function nodeWatch(req, res, intervalMs = 2000) {
  const target = targetQuery(req.query);
  const initial = await readNodeSession(target);
  if (res.destroyed) return;
  const send = sseInit(res, { cacheControl: 'no-store' });
  const fingerprint = (message) => createHash('sha256').update(JSON.stringify(message)).digest('hex');
  const signatures = (detail) => new Set((detail.messages || []).map(fingerprint));
  let known = signatures(initial);
  let closed = false;
  let checking = false;
  send('connected', { messageCount: initial.messages?.length || 0 });
  const timer = setInterval(async () => {
    if (closed || checking) return;
    checking = true;
    try {
      const detail = await readNodeSession(target);
      if (closed) return;
      const messages = (detail.messages || []).filter((message) => !known.has(fingerprint(message)));
      known = signatures(detail);
      if (res.writableLength > 1024 * 1024) return res.end();
      if (messages.length) send('newMessages', { messages, session: detail.session });
      else res.write(': ping\n\n');
    } catch (error) {
      if (!closed) {
        send('error', { error: error.message });
        res.end();
      }
    } finally {
      checking = false;
    }
  }, intervalMs);
  const cleanup = () => {
    closed = true;
    clearInterval(timer);
  };
  res.once('close', cleanup);
  res.once('finish', cleanup);
}
module.exports = { queryNode, nodeCapabilities, scopeQuery, identity, sortRows, targetQuery, nodeDetail, nodeWatch };
