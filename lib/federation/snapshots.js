const { randomUUID } = require('node:crypto');

function failure(message, status = 400) {
  return Object.assign(new Error(message), { status, statusCode: status });
}

// Stable query snapshots stay in memory only. Expiry is explicit, never a
// silent fall-through to another query or an earlier offset.
function createSnapshots({ ttlMs = 300000, maxEntries = 32, maxBytes = 64 * 1024 * 1024, now = Date.now } = {}) {
  if (![ttlMs, maxEntries, maxBytes].every((value) => Number.isSafeInteger(value) && value > 0)) {
    throw new TypeError('Snapshot bounds must be positive integers');
  }
  const entries = new Map();
  let generation = 0;
  let bytes = 0;
  function remove(id) {
    bytes -= entries.get(id)?.bytes || 0;
    entries.delete(id);
  }
  function clear() {
    generation++;
    entries.clear();
    bytes = 0;
  }
  async function page({ cursor, limit = 50, scope, load }) {
    const size = Number(limit);
    if (!Number.isInteger(size) || size < 1 || size > 200) throw failure('limit must be between 1 and 200');
    for (const [id, entry] of entries) if (entry.expires <= now()) remove(id);
    let id;
    let offset = 0;
    let entry;
    if (cursor) {
      if (typeof cursor !== 'string' || cursor.length > 150) throw failure('Invalid cursor');
      const match = /^([a-f0-9-]{36}):(\d+)$/.exec(cursor);
      if (!match) throw failure('Invalid cursor');
      id = match[1];
      offset = Number(match[2]);
      entry = entries.get(id);
      if (!entry || entry.scope !== scope) throw failure('Query expired or changed; refresh to start again', 409);
      if (!Number.isSafeInteger(offset) || offset >= entry.items.length) throw failure('Invalid cursor offset');
    } else {
      const started = generation;
      const result = await load();
      if (generation !== started) throw failure('Sources changed during query; refresh to start again', 409);
      const weight = Buffer.byteLength(JSON.stringify(result));
      if (weight > maxBytes) throw failure('Query too large; narrow the server, platform or search scope', 413);
      while (entries.size >= maxEntries || bytes + weight > maxBytes) remove(entries.keys().next().value);
      id = randomUUID();
      entry = { ...result, bytes: weight, scope, expires: now() + ttlMs };
      entries.set(id, entry);
      bytes += weight;
    }
    const end = Math.min(offset + size, entry.items.length);
    return {
      items: entry.items.slice(offset, end),
      total: entry.items.length,
      nextCursor: end < entry.items.length ? `${id}:${end}` : null,
      statuses: entry.statuses || [],
      partial: Boolean(entry.partial),
    };
  }
  return { page, clear };
}

module.exports = { createSnapshots, failure };
