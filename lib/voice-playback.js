// Process-local automatic playback coordination. No event text or owner is retained.
const { createHash, randomBytes } = require('node:crypto');

const LEASE_TTL_MS = 180_000;
const COMPLETED_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 1024;
const MAX_TEXT_CHARS = 65_536;
const TOKEN_RE = /^[a-f0-9]{64}$/;
const STATUSES = new Set(['started', 'ended', 'failed', 'cancelled']);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isString(value, max, required = false) {
  return typeof value === 'string' && value.length <= max && (!required || value.trim().length > 0);
}

/** SHA-256 of the original event identity, never of normalized speech text alone. */
function eventIdentity(event) {
  if (
    !isObject(event) ||
    !isString(event.platform, 64, true) ||
    !isString(event.sessionId, 512, true) ||
    (event.agent != null && !isString(event.agent, 256)) ||
    (event.messageId != null && !isString(event.messageId, 512)) ||
    (event.messageId && event.messageIds != null) ||
    (event.messageIds != null &&
      (!Array.isArray(event.messageIds) ||
        event.messageIds.length < 1 ||
        event.messageIds.length > 128 ||
        event.messageIds.some((id) => !isString(id, 512, true)))) ||
    (event.text != null && !isString(event.text, MAX_TEXT_CHARS)) ||
    (event.timestamp != null &&
      !(isString(event.timestamp, 128) || (typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)))) ||
    (!event.messageId &&
      (!Array.isArray(event.messageIds) || event.messageIds.length === 0) &&
      (event.timestamp == null || event.timestamp === '' || !isString(event.text, MAX_TEXT_CHARS, true)))
  ) {
    throw new TypeError('Invalid voice event');
  }
  const identity = [
    event.platform,
    event.agent || '',
    event.sessionId,
    event.messageId ||
      (Array.isArray(event.messageIds) && event.messageIds.length
        ? `messages:${event.messageIds.join('|')}`
        : `${event.timestamp}|${event.text}`),
  ];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

/**
 * Synchronous mutations make competing requests atomic in one server process.
 * Expiration is lazy and bounded; no timers or persistent storage are needed.
 */
function createVoicePlaybackStore({ now = Date.now, maxEntries = MAX_ENTRIES } = {}) {
  if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_ENTRIES) {
    throw new TypeError('Invalid playback capacity');
  }
  const entries = new Map();
  const tokens = new Map();
  let activeToken = null;

  function prune(at) {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= at) {
        entries.delete(key);
        if (entry.token) tokens.delete(entry.token);
        if (entry.token === activeToken) activeToken = null;
      }
    }
  }

  function claim(body) {
    if (!isObject(body) || !isString(body.owner, 128, true)) {
      return { ok: false, reason: 'bad-request' };
    }
    let identities;
    let messageIds;
    try {
      eventIdentity(body.event); // Validate the complete envelope before reserving anything.
      messageIds = body.event.messageId
        ? [body.event.messageId]
        : Array.isArray(body.event.messageIds)
          ? [...new Set(body.event.messageIds)]
          : null;
      identities = messageIds
        ? messageIds.map((id) => ({
            id,
            key: eventIdentity({ ...body.event, messageId: id, messageIds: undefined }),
          }))
        : [{ key: eventIdentity(body.event) }];
    } catch {
      return { ok: false, reason: 'bad-request' };
    }
    const at = now();
    prune(at);
    const pending = identities.filter(({ key }) => entries.get(key)?.status !== 'ended');
    if (!pending.length) return { ok: true, claimed: false, reason: 'completed' };
    const available = pending.filter(({ key }) => !entries.has(key));
    if (activeToken) {
      return { ok: true, claimed: false, reason: available.length ? 'global-busy' : 'busy' };
    }
    // Reject the whole batch rather than evict or partially reserve it.
    if (entries.size + pending.length > maxEntries) {
      return { ok: true, claimed: false, reason: 'overloaded' };
    }
    const token = randomBytes(32).toString('hex');
    for (const { key } of pending) {
      entries.set(key, { token, status: 'claimed', expiresAt: at + LEASE_TTL_MS });
    }
    tokens.set(
      token,
      pending.map(({ key }) => key)
    );
    activeToken = token;
    return {
      ok: true,
      claimed: true,
      token,
      ...(messageIds ? { acceptedMessageIds: pending.map(({ id }) => id) } : {}),
    };
  }

  function playback(body) {
    if (
      !isObject(body) ||
      !TOKEN_RE.test(typeof body.token === 'string' ? body.token : '') ||
      !STATUSES.has(body.status)
    ) {
      return { ok: false, reason: 'bad-request' };
    }
    const at = now();
    prune(at);
    const keys = tokens.get(body.token);
    if (!keys?.length || keys.some((key) => entries.get(key)?.token !== body.token)) {
      return { ok: false, reason: 'invalid-token' };
    }

    if (body.status === 'started') {
      // The lease remains fixed at claim time, even after repeated starts.
      for (const key of keys) entries.get(key).status = 'started';
    } else {
      tokens.delete(body.token);
      if (activeToken === body.token) activeToken = null;
      for (const key of keys) {
        if (body.status === 'ended') {
          entries.set(key, { status: 'ended', expiresAt: at + COMPLETED_TTL_MS });
        } else {
          entries.delete(key);
        }
      }
    }
    return { ok: true, status: body.status };
  }

  return { claim, playback };
}

module.exports = { COMPLETED_TTL_MS, LEASE_TTL_MS, createVoicePlaybackStore, eventIdentity };
