const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

const { COMPLETED_TTL_MS, LEASE_TTL_MS, createVoicePlaybackStore, eventIdentity } = require('../lib/voice-playback');
const mountVoiceRoutes = require('../lib/routes/voice');

const event = {
  platform: 'codex',
  agent: 'main',
  sessionId: 'session-1',
  messageId: 'message-1',
  timestamp: '2026-11-17T00:00:00.000Z',
  text: 'secret response text',
};

function claimBody(overrides = {}, owner = 'browser') {
  return { event: { ...event, ...overrides }, owner };
}

test('event identity includes platform, agent, session, and message identity', () => {
  assert.notEqual(eventIdentity(event), eventIdentity({ ...event, platform: 'claude' }));
  assert.notEqual(eventIdentity(event), eventIdentity({ ...event, sessionId: 'session-2' }));
  assert.notEqual(eventIdentity(event), eventIdentity({ ...event, agent: 'child' }));
  assert.notEqual(eventIdentity(event), eventIdentity({ ...event, messageId: 'message-2' }));
  assert.equal(eventIdentity(event), eventIdentity({ ...event, text: 'same text' }));
  assert.equal(eventIdentity(event), eventIdentity({ ...event }));
});

test('aggregate message identity is shared by browser and desktop claims', () => {
  const aggregate = {
    ...event,
    messageId: null,
    messageIds: ['message-1', 'message-2', 'message-3'],
    text: '第一段\n\n第二段\n\n第三段',
  };
  assert.equal(eventIdentity(aggregate), eventIdentity({ ...aggregate, text: '清洗后的播报文本' }));
  assert.notEqual(eventIdentity(aggregate), eventIdentity({ ...aggregate, messageIds: ['message-1', 'message-2'] }));
  assert.notEqual(
    eventIdentity(aggregate),
    eventIdentity({ ...aggregate, messageId: 'message-3', messageIds: undefined })
  );
});

test('concurrent claims for one event grant exactly one lease', async () => {
  const store = createVoicePlaybackStore();
  const results = await Promise.all([store.claim(claimBody({}, 'browser')), store.claim(claimBody({}, 'desktop'))]);

  assert.equal(results.filter((result) => result.claimed).length, 1);
  assert.equal(results.filter((result) => result.reason === 'busy').length, 1);
  assert.ok(results.find((result) => result.claimed).token);
});

test('different events share one active automatic playback lease', () => {
  const store = createVoicePlaybackStore();
  const first = store.claim(claimBody({ messageId: 'message-1' }));
  const second = store.claim(claimBody({ messageId: 'message-2' }, 'desktop'));
  assert.equal(first.claimed, true);
  assert.deepEqual(second, { ok: true, claimed: false, reason: 'global-busy' });
  assert.equal(store.playback({ token: first.token, status: 'ended' }).ok, true);
  assert.equal(store.claim(claimBody({ messageId: 'message-2' }, 'desktop')).claimed, true);
});

test('completed events stay suppressed for the completion TTL', () => {
  let now = 1000;
  const store = createVoicePlaybackStore({ now: () => now });
  const first = store.claim(claimBody());
  assert.equal(store.playback({ token: first.token, status: 'ended' }).ok, true);
  assert.deepEqual(store.claim(claimBody({}, 'desktop')), { ok: true, claimed: false, reason: 'completed' });
  now += COMPLETED_TTL_MS + 1;
  assert.equal(store.claim(claimBody({}, 'desktop')).claimed, true);
});

test('failed and cancelled playback releases the event for retry', () => {
  for (const status of ['failed', 'cancelled']) {
    const store = createVoicePlaybackStore();
    const first = store.claim(claimBody({ messageId: `message-${status}` }));
    assert.equal(store.playback({ token: first.token, status }).ok, true);
    assert.equal(store.claim(claimBody({ messageId: `message-${status}` })).claimed, true);
  }
});

test('expired token cannot complete a replacement lease', () => {
  let now = 1000;
  const store = createVoicePlaybackStore({ now: () => now });
  const old = store.claim(claimBody());
  now += LEASE_TTL_MS + 1;
  const replacement = store.claim(claimBody({}, 'desktop'));
  assert.equal(replacement.claimed, true);
  assert.deepEqual(store.playback({ token: old.token, status: 'ended' }), {
    ok: false,
    reason: 'invalid-token',
  });
  assert.equal(store.playback({ token: replacement.token, status: 'ended' }).ok, true);
});

test('capacity rejection never evicts an active lease', () => {
  const store = createVoicePlaybackStore({ maxEntries: 1 });
  const active = store.claim(claimBody());
  assert.equal(store.playback({ token: active.token, status: 'ended' }).ok, true);
  const rejected = store.claim(claimBody({ messageId: 'message-2' }, 'desktop'));
  assert.deepEqual(rejected, { ok: true, claimed: false, reason: 'overloaded' });
  assert.deepEqual(store.claim(claimBody({}, 'desktop')), { ok: true, claimed: false, reason: 'completed' });
});

test('claim and playback routes expose the bounded protocol without echoing event text', async (t) => {
  const app = express();
  app.use(express.json());
  const store = createVoicePlaybackStore();
  mountVoiceRoutes(app, {
    playback: store,
    service: { list: () => ({}), speak: async () => ({ ok: false, reason: 'generate-error' }) },
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}`;

  const claimResponse = await fetch(`${base}/api/voice/claim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(claimBody()),
  });
  assert.equal(claimResponse.status, 200);
  const claimResult = await claimResponse.json();
  assert.equal(claimResult.ok, true);
  assert.equal(claimResult.claimed, true);
  assert.equal(typeof claimResult.token, 'string');
  assert.equal(JSON.stringify(claimResult).includes(event.text), false);

  const playbackResponse = await fetch(`${base}/api/voice/playback`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: claimResult.token, status: 'ended' }),
  });
  assert.equal(playbackResponse.status, 200);
  assert.deepEqual(await playbackResponse.json(), { ok: true, status: 'ended' });
});

function batch(ids, overrides = {}) {
  return claimBody({ messageId: undefined, messageIds: ids, ...overrides });
}

test('overlapping batches accept only unfinished message IDs in original order', () => {
  const store = createVoicePlaybackStore();
  const first = store.claim(claimBody());
  store.playback({ token: first.token, status: 'ended' });
  const next = store.claim(batch(['message-1', 'message-2', 'message-2']));
  assert.deepEqual(next.acceptedMessageIds, ['message-2']);
  store.playback({ token: next.token, status: 'ended' });
  assert.equal(store.claim(claimBody({ messageId: 'message-2' })).reason, 'completed');
  assert.equal(store.claim(batch(['message-2', 'message-1'])).reason, 'completed');
});

test('reverse overlap and failed partial batches preserve completed members', () => {
  for (const status of ['failed', 'cancelled']) {
    const store = createVoicePlaybackStore();
    const first = store.claim(claimBody({ messageId: 'message-2' }));
    store.playback({ token: first.token, status: 'ended' });
    const next = store.claim(batch(['message-1', 'message-2']));
    assert.deepEqual(next.acceptedMessageIds, ['message-1']);
    assert.equal(store.claim(claimBody()).reason, 'busy');
    store.playback({ token: next.token, status });
    assert.equal(store.claim(claimBody({ messageId: 'message-2' })).reason, 'completed');
    assert.deepEqual(store.claim(batch(['message-2', 'message-1'])).acceptedMessageIds, ['message-1']);
  }
});

test('batch capacity rejection is atomic and active overlap waits', () => {
  const store = createVoicePlaybackStore({ maxEntries: 2 });
  const first = store.claim(batch(['a', 'b']));
  assert.equal(store.claim(batch(['b', 'c'])).reason, 'global-busy');
  store.playback({ token: first.token, status: 'ended' });
  assert.equal(store.claim(batch(['b', 'c', 'd'])).reason, 'overloaded');
  assert.equal(store.claim(batch(['a', 'b'])).reason, 'completed');
  assert.equal(store.claim(claimBody({ messageId: 'c' })).reason, 'overloaded');
});

test('batch keys isolate scope, avoid delimiters, and reject ambiguous IDs', () => {
  const store = createVoicePlaybackStore();
  const first = store.claim(batch(['a|b', 'c']));
  store.playback({ token: first.token, status: 'ended' });
  const next = store.claim(batch(['a', 'b|c']));
  assert.deepEqual(next.acceptedMessageIds, ['a', 'b|c']);
  store.playback({ token: next.token, status: 'ended' });
  for (const overrides of [{ platform: 'claude' }, { agent: 'child' }, { sessionId: 'other' }]) {
    const isolated = store.claim(batch(['a|b'], overrides));
    assert.equal(isolated.claimed, true);
    store.playback({ token: isolated.token, status: 'ended' });
  }
  assert.equal(store.claim(batch(['x'], { messageId: 'y' })).ok, false);
});
