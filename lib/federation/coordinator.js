const http = require('node:http');
const { createSnapshots, failure } = require('./snapshots');
const { queryNode, scopeQuery, sortRows, nodeCapabilities, targetQuery } = require('./node');
const { assertNodeCapabilities } = require('../contracts/federation');
const { SessionDetail } = require('../contracts/sessions');

const LOCAL_SOURCE = { id: 'local', name: '本机', enabled: true, status: 'online' };
const NODE_PATH = '/api/federation/node/';
// The URL is never taken from a browser request. Only a tunnel endpoint supplied
// by the connection manager and one of these fixed read operations is accepted.
function nodeUrl(endpoint, operation, query = {}) {
  const base = new URL(endpoint);
  if (
    base.protocol !== 'http:' ||
    base.hostname !== '127.0.0.1' ||
    base.username ||
    base.password ||
    !['capabilities', 'sessions', 'search', 'session', 'watch'].includes(operation)
  )
    throw failure('Invalid node endpoint');
  const url = new URL(`${NODE_PATH}${operation}`, base.origin);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  return url;
}
function readJson(url, { signal, timeoutMs = 60000, maxBytes = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { signal, agent: false, headers: { Accept: 'application/json' } }, (response) => {
      const chunks = [];
      let bytes = 0;
      response.on('error', reject);
      response.on('data', (chunk) => {
        bytes += chunk.length;
        if (bytes > maxBytes) response.destroy(failure('Remote response too large; narrow the query', 413));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (response.statusCode !== 200)
            throw failure(body.error || 'Remote query failed', response.statusCode >= 400 ? response.statusCode : 502);
          resolve(body);
        } catch (error) {
          reject(error);
        }
      });
    });
    const timer = setTimeout(() => request.destroy(failure('Remote request timed out', 504)), timeoutMs);
    request.on('error', reject);
    request.once('close', () => clearTimeout(timer));
  });
}
function validateNodeResult(result, kind) {
  if (!result || !Array.isArray(result.items) || !Array.isArray(result.statuses)) {
    throw failure('Invalid remote result', 502);
  }
  const optionalText = (value) => value === undefined || value === null || typeof value === 'string';
  const time = (value) => optionalText(value) || (typeof value === 'number' && Number.isFinite(value));
  for (const row of result.items) {
    if (!row || typeof row !== 'object') throw failure('Invalid remote session', 502);
    const session = kind === 'sessions' ? row.session : row;
    if (!session || typeof session !== 'object') throw failure('Invalid remote session', 502);
    try {
      targetQuery({
        platform: row.platform,
        agent: row.agent || '',
        sessionId: kind === 'sessions' ? session.id : row.sessionId,
      });
    } catch {
      throw failure('Invalid remote session identity', 502);
    }
    if (
      !optionalText(session.title) ||
      !optionalText(session.cwd) ||
      !time(session.lastActivity) ||
      !time(session.timestamp)
    ) {
      throw failure('Invalid remote session metadata', 502);
    }
    if (
      kind === 'search' &&
      (!Array.isArray(row.matches) ||
        row.matches.some(
          (match) =>
            !match ||
            typeof match.snippet !== 'string' ||
            !optionalText(match.role) ||
            !optionalText(match.messageId) ||
            !time(match.timestamp)
        ))
    ) {
      throw failure('Invalid remote search matches', 502);
    }
  }
  for (const status of result.statuses) {
    if (
      !status ||
      typeof status.platform !== 'string' ||
      !['online', 'error', 'unsupported'].includes(status.status) ||
      !optionalText(status.error)
    )
      throw failure('Invalid remote status', 502);
  }
}
function createCoordinator(
  connections,
  { localQuery = queryNode, snapshots = createSnapshots(), request = readJson } = {}
) {
  async function sources() {
    return [LOCAL_SOURCE, ...(await connections.list())];
  }
  async function select(value = 'all') {
    if (typeof value !== 'string' || value.length > 2080) throw failure('Invalid source');
    const ids = [...new Set(value.split(','))].sort();
    if (ids.length > 32 || ids.some((id) => !/^[a-zA-Z0-9_-]{1,64}$/.test(id))) throw failure('Invalid source');
    if (ids.includes('all') && ids.length !== 1) throw failure('Invalid source');
    const available = await sources();
    if (value === 'all') return available.filter((source) => source.enabled);
    return ids.map((id) => {
      const selected = available.find((source) => source.id === id);
      if (!selected) throw failure('Source not found', 404);
      if (!selected.enabled) throw failure('Source disabled', 409);
      return selected;
    });
  }
  async function endpoint(id, signal) {
    signal?.throwIfAborted();
    const address = await connections.endpoint(id);
    signal?.throwIfAborted();
    const capabilities = await request(nodeUrl(address, 'capabilities'), { maxBytes: 65536, timeoutMs: 10000, signal });
    assertNodeCapabilities(capabilities);
    if (capabilities.nodeId === nodeCapabilities().nodeId)
      throw failure('Source points to this AgentXRay instance', 409);
    return address;
  }
  async function remoteQuery(source, scope, kind, signal) {
    const address = await endpoint(source.id, signal);
    const items = [];
    let cursor;
    let statuses = [];
    let partial = false;
    let bytes = 0;
    const seen = new Set();
    const deadline = Date.now() + 60000;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw failure('Remote query timed out', 504);
      const page = await request(nodeUrl(address, kind, { ...scope, limit: 200, cursor }), {
        timeoutMs: remaining,
        signal,
      });
      if (
        !Array.isArray(page.items) ||
        !Array.isArray(page.statuses) ||
        !Number.isSafeInteger(page.total) ||
        !(page.nextCursor === null || typeof page.nextCursor === 'string')
      )
        throw failure('Invalid remote page', 502);
      validateNodeResult(page, kind);
      items.push(...page.items);
      bytes += Buffer.byteLength(JSON.stringify(page));
      if (bytes > 64 * 1024 * 1024) throw failure('Remote query too large; narrow the scope', 413);
      statuses = page.statuses;
      partial ||= Boolean(page.partial);
      cursor = page.nextCursor;
      if (cursor && (seen.has(cursor) || !page.items.length)) throw failure('Invalid remote pagination', 502);
      if (cursor) seen.add(cursor);
      if (!cursor && items.length !== page.total) throw failure('Incomplete remote result', 502);
    } while (cursor);
    return { items, statuses, partial };
  }
  async function page(query, kind, { signal } = {}) {
    signal?.throwIfAborted();
    const scope = scopeQuery(query);
    if (kind === 'search' && !scope.q.trim()) throw failure('Search text is required');
    const selected = await select(query.source);
    // Directory overrides belong only to the local browser. Never forward
    // these paths to another server, whose configuration remains authoritative.
    let localDirs = {};
    if (query.localDirs !== undefined) {
      try {
        if (typeof query.localDirs !== 'string' || query.localDirs.length > 16000) throw new Error();
        localDirs = JSON.parse(query.localDirs);
        if (!localDirs || Array.isArray(localDirs) || typeof localDirs !== 'object') throw new Error();
        const platforms = require('../platforms').PLATFORMS;
        if (Object.entries(localDirs).some(([id, dir]) => !Object.hasOwn(platforms, id) || typeof dir !== 'string'))
          throw new Error();
        localDirs = Object.fromEntries(Object.entries(localDirs).sort(([a], [b]) => a.localeCompare(b)));
      } catch {
        throw failure('Invalid local directories');
      }
    }
    const key = JSON.stringify([kind, selected.map((source) => source.id).sort(), scope, localDirs]);
    return snapshots.page({
      cursor: query.cursor,
      limit: query.limit,
      scope: key,
      load: async () => {
        const responses = await Promise.all(
          selected.map(async (source) => {
            const status = { sourceId: source.id, sourceName: source.name };
            try {
              const result =
                source.id === 'local'
                  ? await localQuery(scope, kind, { signal, dirs: localDirs })
                  : await remoteQuery(source, scope, kind, signal);
              validateNodeResult(result, kind);
              const errors = result.statuses.filter((item) => item.status === 'error');
              return {
                items: result.items.map((item) => ({ ...item, sourceId: source.id, sourceName: source.name })),
                status: {
                  ...status,
                  status:
                    errors.length || result.partial
                      ? 'error'
                      : result.statuses.every((item) => item.status === 'unsupported')
                        ? 'unsupported'
                        : 'online',
                  ...(errors.length
                    ? { error: errors.map((item) => `${item.platform}: ${item.error}`).join('; ') }
                    : {}),
                },
                partial: result.partial || errors.length > 0,
              };
            } catch (error) {
              signal?.throwIfAborted();
              return { items: [], status: { ...status, status: 'error', error: error.message }, partial: true };
            }
          })
        );
        signal?.throwIfAborted();
        return {
          items: sortRows(responses.flatMap((result) => result.items)),
          statuses: responses.map((result) => result.status),
          partial: responses.some((result) => result.partial),
        };
      },
    });
  }
  async function target(query) {
    const target = targetQuery(query);
    if (!query.source || typeof query.source !== 'string' || query.source === 'all' || query.source.includes(','))
      throw failure('A specific source is required');
    const [source] = await select(query.source);
    return { source, target };
  }
  async function detail(query, { signal } = {}) {
    signal?.throwIfAborted();
    const selected = await target(query);
    if (selected.source.id === 'local') return require('./node').nodeDetail(selected.target, { signal });
    const result = await request(nodeUrl(await endpoint(selected.source.id, signal), 'session', selected.target), {
      signal,
    });
    try {
      SessionDetail.parse(result);
    } catch {
      throw failure('Invalid remote session detail', 502);
    }
    return result;
  }
  async function watch(req, res) {
    const selected = await target(req.query);
    if (selected.source.id === 'local') return require('./node').nodeWatch(req, res);
    const address = await endpoint(selected.source.id, req.federationSignal);
    if (res.destroyed) return;
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    await new Promise((resolve, reject) => {
      const upstream = http.get(
        nodeUrl(address, 'watch', selected.target),
        {
          signal: req.federationSignal || controller.signal,
          agent: false,
          headers: { Accept: 'text/event-stream' },
        },
        (response) => {
          if (response.statusCode !== 200 || !response.headers['content-type']?.startsWith('text/event-stream')) {
            response.destroy();
            reject(failure('Remote live stream unavailable', 502));
            return;
          }
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Accel-Buffering', 'no');
          res.flushHeaders();
          response.on('error', () => res.end());
          response.on('close', () => res.end());
          response.pipe(res);
          resolve();
        }
      );
      upstream.setTimeout(30000, () => upstream.destroy(failure('Remote live stream timed out', 504)));
      upstream.on('error', (error) => {
        if (res.headersSent) res.end();
        else reject(error);
      });
    });
  }
  return { sources, page, detail, watch, clear: snapshots.clear };
}
module.exports = { createCoordinator, readJson, nodeUrl };
