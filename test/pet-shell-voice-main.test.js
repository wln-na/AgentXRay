const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

// Run the actual main entry without Electron startup; replace only the playback
// boundary with the agreed renderer-ack contract. This does not prove audibility.
function loadMain(speak) {
  const file = path.join(__dirname, '..', 'desktop', 'main.js');
  const localRequire = createRequire(file);
  const context = vm.createContext({
    require: (id) =>
      id === 'electron' ? { app: { requestSingleInstanceLock: () => false, quit() {} } } : localRequire(id),
    process,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log() {}, warn() {}, error() {} },
    __dirname: path.dirname(file),
    __speak: speak,
  });
  let source = fs.readFileSync(file, 'utf8');
  source = source.replace(
    /async function pushUtterance\(text, event, snapshot(?: = voiceProsody)?\) \{[\s\S]*?\n\}\n\n\/\/ 状态变化时/,
    `async function pushUtterance(text, event, snapshot) { return __speak(text, event, snapshot); }\n\n// 状态变化时`
  );
  vm.runInContext(
    `${source}\n
    voiceEnabled = true;
    globalThis.api = { maybeSpeakState, applyVoiceEnabled, updateVoiceProsody };
  `,
    context,
    { filename: file }
  );
  return context.api;
}

function loadMainWithVoiceClient(settings, speak) {
  const file = path.join(__dirname, '..', 'desktop', 'main.js');
  const localRequire = createRequire(file);
  const context = vm.createContext({
    require: (id) =>
      id === 'electron' ? { app: { requestSingleInstanceLock: () => false, quit() {} } } : localRequire(id),
    process,
    Buffer,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console: { log() {}, warn() {}, error() {} },
    __dirname: path.dirname(file),
    __settings: settings,
    __speak: speak,
  });
  const source = fs.readFileSync(file, 'utf8');
  vm.runInContext(
    `${source}
    voiceClient = {
      getSettings: async () => ({ ok: true, settings: __settings }),
      speak: async (text, prosody) => {
        __speak(text, prosody);
        return { ok: false };
      },
    };
    voiceEnabled = true;
    globalThis.api = { pushUtterance, updateVoiceProsody, syncVoice };
  `,
    context,
    { filename: file }
  );
  return context.api;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

// Exercise the real claim, timeout and ack paths with only IPC/HTTP/time replaced.
function loadPlaybackMain(options = {}) {
  const file = path.join(__dirname, '..', 'desktop', 'main.js');
  const localRequire = createRequire(file);
  const timers = new Map();
  const calls = { sends: [], playback: [], claims: [], speak: [], logs: [] };
  let now = 0;
  let timerId = 0;
  const client = {
    claim: async (event, owner) => {
      calls.claims.push({ event, owner, at: now });
      return options.claim ? options.claim(event) : { ok: true, claimed: true, token: 'token-a' };
    },
    speak: async (text, prosody) => {
      calls.speak.push({ text, prosody });
      return options.speak ? options.speak(text, prosody) : { ok: true, audio: 'test.mp3' };
    },
    playback: async (token, status) => {
      calls.playback.push({ token, status });
      return { ok: true };
    },
  };
  const context = vm.createContext({
    require: (id) =>
      id === 'electron' ? { app: { requestSingleInstanceLock: () => false, quit() {} } } : localRequire(id),
    process,
    Buffer,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    setTimeout: (fn, ms) => {
      const id = ++timerId;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval,
    clearInterval,
    console: { log: (...args) => calls.logs.push(args.join(' ')), warn() {}, error() {} },
    __dirname: path.dirname(file),
    __client: client,
    __send: (channel, payload) => calls.sends.push({ channel, payload }),
  });
  vm.runInContext(
    `${fs.readFileSync(file, 'utf8')}
    voiceClient = __client;
    voiceEnabled = true;
    voiceReady = true;
    mainWindow = { isDestroyed: () => false, webContents: { send: __send } };
    globalThis.api = { pushUtterance, handleVoicePlaybackAck, applyVoiceEnabled, updateVoiceProsody };
  `,
    context,
    { filename: file }
  );
  return {
    api: context.api,
    calls,
    async advance(ms) {
      const target = now + ms;
      await tick();
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > target) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await tick();
      }
      now = target;
      await tick();
    },
  };
}

test('desktop policy defaults closed and HTTP failure releases the lease with a notice', async () => {
  for (const fallbackPolicy of [undefined, 'invalid', 'edge-only']) {
    const h = loadPlaybackMain({ speak: async () => ({ ok: false, status: 503 }) });
    h.api.updateVoiceProsody({ name: 'zh-CN-YunxiNeural', fallbackPolicy });
    const pending = h.api.pushUtterance('不得改用系统音色。', session('s', 'm').voice);
    await h.advance(0);
    assert.equal(
      h.calls.sends.some((item) => item.channel === 'pet:voice-speak'),
      false
    );
    assert.equal(h.calls.sends.find((item) => item.channel === 'pet:voice')?.payload.notice?.kind, 'edge-unavailable');
    assert.deepEqual(h.calls.playback, [{ token: 'token-a', status: 'failed' }]);
    assert.equal((await pending).ok, false);
    assert.equal(h.calls.speak[0].prosody.fallbackPolicy, 'edge-only');
    assert.equal(h.calls.speak[0].prosody.voice, 'zh-CN-YunxiNeural');
  }
});

test('allow-browser sends its immutable policy and selected Edge voice through HTTP failure', async () => {
  const h = loadPlaybackMain({ speak: async () => ({ ok: false, status: 502 }) });
  h.api.updateVoiceProsody({ name: 'zh-CN-YunxiNeural', rate: '+10%', fallbackPolicy: 'allow-browser' });
  const pending = h.api.pushUtterance('允许系统降级。', session('s', 'm').voice);
  await h.advance(0);
  const payload = h.calls.sends.find((item) => item.channel === 'pet:voice-speak')?.payload;
  assert.equal(payload.engine, 'browser');
  assert.equal(payload.fallbackPolicy, 'allow-browser');
  assert.equal(payload.voice, 'zh-CN-YunxiNeural');
  assert.equal(Object.isFrozen(h.calls.speak[0].prosody), true);
  assert.deepEqual(h.calls.playback, [], 'the renderer owns the terminal ack after actual fallback');
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'ended' });
  assert.equal((await pending).ok, true);
});

test('cancelled synthesis errors cannot emit notices or fallback for either policy', async () => {
  for (const fallbackPolicy of ['edge-only', 'allow-browser']) {
    for (const throws of [false, true]) {
      const ready = deferred();
      const h = loadPlaybackMain({
        speak: async () => {
          await ready.promise;
          if (throws) throw new Error('late HTTP failure');
          return { ok: false, status: 502 };
        },
      });
      h.api.updateVoiceProsody({ fallbackPolicy });
      const pending = h.api.pushUtterance('已取消。', session('s', 'm').voice);
      await h.advance(0);
      h.api.applyVoiceEnabled(false, { silent: true });
      ready.resolve();
      assert.equal((await pending).stale, true);
      assert.equal(
        h.calls.sends.some((item) => item.channel === 'pet:voice-speak' || item.payload?.notice),
        false
      );
      assert.deepEqual(h.calls.playback, [{ token: 'token-a', status: 'cancelled' }]);
    }
  }
});

test('90s ack timeout stops its token and only releases the lease after cancelled ack', async () => {
  const h = loadPlaybackMain();
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await h.advance(90_000);
  const stop = h.calls.sends.find((item) => item.channel === 'pet:voice-stop');
  assert.equal(stop?.payload.token, 'token-a');
  assert.deepEqual(h.calls.playback, [], 'timeout must not release a still-playing lease');
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'failed' });
  assert.deepEqual(h.calls.playback, [], 'a late error is not a stop confirmation');
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'cancelled' });
  assert.deepEqual(h.calls.playback, [{ token: 'token-a', status: 'cancelled' }]);
  assert.equal((await pending).status, 'cancelled');
});

test('unresponsive renderer fails closed after stop grace without releasing the lease', async () => {
  const h = loadPlaybackMain();
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await h.advance(92_000);
  const result = await pending;
  assert.equal(result.leaseRetained, true);
  assert.equal(result.timeout, true);
  assert.deepEqual(h.calls.playback, []);
  assert.match(h.calls.logs.join('\n'), /lease.*TTL/);
  await h.advance(180_000);
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'ended' });
  assert.deepEqual(h.calls.playback, [], 'an abandoned token must not accept late terminal acks');
});

test('natural ended after stop request completes once instead of losing the completion record', async () => {
  const h = loadPlaybackMain();
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await h.advance(90_000);
  const ended = await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'ended' });
  assert.equal(ended.ok, true);
  assert.deepEqual(h.calls.playback, [{ token: 'token-a', status: 'ended' }]);
  assert.equal((await pending).ended, true);
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'cancelled' });
  assert.equal(h.calls.playback.length, 1, 'a repeated terminal ack must not replace completion');
});

test('late terminal ack after stop grace still converges before the lease retention deadline', async () => {
  const h = loadPlaybackMain();
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await h.advance(92_000);
  assert.equal((await pending).leaseRetained, true);
  assert.deepEqual(h.calls.playback, []);
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'ended' });
  assert.deepEqual(h.calls.playback, [{ token: 'token-a', status: 'ended' }]);
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'cancelled' });
  assert.equal(h.calls.playback.length, 1);
});

test('disabling voice also waits for renderer stop confirmation before lease release', async () => {
  const h = loadPlaybackMain();
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await tick();
  h.api.applyVoiceEnabled(false, { silent: true });
  assert.deepEqual(h.calls.playback, []);
  assert.equal(h.calls.sends.find((item) => item.channel === 'pet:voice-stop')?.payload.token, 'token-a');
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'cancelled' });
  assert.equal((await pending).status, 'cancelled');
});

test('global-busy waits beyond five seconds and plays when the global slot becomes available', async () => {
  let attempts = 0;
  const h = loadPlaybackMain({
    claim: () =>
      ++attempts <= 24
        ? { ok: true, claimed: false, reason: 'global-busy' }
        : { ok: true, claimed: true, token: 'token-a' },
  });
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await h.advance(6_000);
  assert.equal(h.calls.speak.length, 1, 'busy for six seconds must not silently drop the item');
  assert.equal(h.calls.claims.length, 25);
  await h.api.handleVoicePlaybackAck({ token: 'token-a', status: 'ended' });
  assert.equal((await pending).ended, true);
});

test('global-busy stops at 180 seconds and logs the claim failure reason', async () => {
  const h = loadPlaybackMain({ claim: () => ({ ok: true, claimed: false, reason: 'global-busy' }) });
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await h.advance(180_000);
  assert.equal((await pending).reason, 'global-busy-timeout');
  assert.equal(h.calls.claims.at(-1).at, 179_750);
  assert.equal(h.calls.speak.length, 0);
  assert.match(h.calls.logs.join('\n'), /global-busy-timeout/);
});

test('global-busy checks enabled and generation before retry after disable or disable-enable', async () => {
  for (const reenable of [false, true]) {
    const h = loadPlaybackMain({ claim: () => ({ ok: true, claimed: false, reason: 'global-busy' }) });
    const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
    await h.advance(1_000);
    const before = h.calls.claims.length;
    h.api.applyVoiceEnabled(false, { silent: true });
    if (reenable) h.api.applyVoiceEnabled(true, { silent: true });
    await h.advance(250);
    assert.equal(h.calls.claims.length, before, 'cancelled generation must not issue another claim');
    assert.equal((await pending).stale, true);
    assert.match(h.calls.logs.join('\n'), /claim cancelled/);
  }
});

test('claim granted after cancellation is released before synthesis; non-busy failures are logged', async () => {
  const grant = deferred();
  const h = loadPlaybackMain({ claim: () => grant.promise });
  const pending = h.api.pushUtterance('hello', session('s', 'm').voice);
  await tick();
  h.api.applyVoiceEnabled(false, { silent: true });
  grant.resolve({ ok: true, claimed: true, token: 'late-token' });
  assert.equal((await pending).stale, true);
  assert.deepEqual(h.calls.playback, [{ token: 'late-token', status: 'cancelled' }]);
  assert.equal(h.calls.speak.length, 0);
  assert.match(h.calls.logs.join('\n'), /claim cancelled/);

  for (const failure of [
    { ok: false, error: 'offline' },
    { ok: true, claimed: false, reason: 'completed' },
  ]) {
    const failed = loadPlaybackMain({ claim: () => failure });
    assert.equal((await failed.api.pushUtterance('hello', session('s', 'm').voice)).skipped, true);
    assert.match(failed.calls.logs.join('\n'), new RegExp(failure.error || failure.reason));
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function session(sessionId, messageId, state = 'done', text = '## 完整消息\n请继续。') {
  return {
    state,
    sessionId,
    platform: 'codex',
    agent: null,
    bubble: '需要你的输入',
    voice: { platform: 'codex', agent: null, sessionId, messageId, timestamp: '2026-11-17T00:00:00Z', text },
  };
}

test('first utterance waits for voice settings before sending a request', async () => {
  const calls = [];
  const api = loadMain(async (text, event, snapshot) => {
    calls.push({ text, event, snapshot });
    return { ok: true, ended: true };
  });
  await api.maybeSpeakState({ sessions: [session('s', 'm1')] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].snapshot.engine, 'edge');
});

test('direct first utterance uses hydrated prosody when no explicit snapshot is provided', async () => {
  const calls = [];
  const api = loadMainWithVoiceClient(
    {
      enabled: true,
      name: 'zh-CN-YunxiNeural',
      rate: '+18%',
      pitch: '-7Hz',
    },
    (_text, prosody) => calls.push(prosody)
  );

  await api.pushUtterance('首次播报');

  assert.equal(
    JSON.stringify(calls),
    JSON.stringify([
      {
        voice: 'zh-CN-YunxiNeural',
        rate: '+18%',
        pitch: '-7Hz',
        engine: 'edge',
        fallbackPolicy: 'edge-only',
      },
    ])
  );
});

test('direct utterance keeps an explicit queue snapshot after hydrate', async () => {
  const calls = [];
  const api = loadMainWithVoiceClient(
    {
      enabled: true,
      name: 'zh-CN-YunxiNeural',
      rate: '+18%',
      pitch: '-7Hz',
    },
    (_text, prosody) => calls.push(prosody)
  );

  await api.pushUtterance('显式快照', null, {
    voice: 'en-US-AvaMultilingualNeural',
    rate: '-10%',
    pitch: '+4Hz',
    engine: 'browser',
  });

  assert.equal(
    JSON.stringify(calls),
    JSON.stringify([
      {
        voice: 'en-US-AvaMultilingualNeural',
        rate: '-10%',
        pitch: '+4Hz',
        engine: 'browser',
        fallbackPolicy: 'edge-only',
      },
    ])
  );
});

test('all sessions are serialized until playback ack; concurrent frames reserve every message', async () => {
  const calls = [];
  const first = deferred();
  const api = loadMain((text, event) => {
    calls.push({ text, event });
    return calls.length === 1 ? first.promise : Promise.resolve({ ok: true, ended: true });
  });
  const a = session('a', 'a1', 'waiting_input');
  const b = session('b', 'b1');
  const c = session('c', 'c1', 'error');
  const pending = api.maybeSpeakState({ sessions: [a, b] });
  const repeated = api.maybeSpeakState({ sessions: [b, a] });
  await tick();
  assert.equal(calls.length, 1, 'B must wait for actual A completion');
  const later = api.maybeSpeakState({ sessions: [c] });
  first.resolve({ ok: true, ended: true });
  await Promise.all([pending, repeated, later]);
  assert.deepEqual(
    calls.map((c) => c.event?.sessionId),
    ['a', 'c', 'b']
  );
  assert.equal(calls[0].text, '完整消息。请继续。');
  assert.deepEqual(calls[0].event, a.voice, 'claim gets the full original event, not cleaned speech');
  await api.maybeSpeakState({ sessions: [b, { ...a, state: 'done' }, c] });
  assert.equal(calls.length, 3, 'completed messages remain deduped across order/state changes');
});

test('failed, cancelled, and throwing playback can retry, without blocking another session', async () => {
  for (const outcome of [{ ok: false, cancelled: true }, { ok: false }, new Error('failed')]) {
    const calls = [];
    const api = loadMain(async (_text, event) => {
      calls.push(event?.sessionId);
      if (calls.length !== 1) return { ok: true, ended: true };
      if (outcome instanceof Error) throw outcome;
      return outcome;
    });
    const a = session('a', 'a1');
    const b = session('b', 'b1');
    await api.maybeSpeakState({ sessions: [a, b] });
    await api.maybeSpeakState({ sessions: [a, b] });
    assert.deepEqual(calls, ['a', 'b', 'a']);
  }
});

test('closing voice clears queued work, keeps the in-flight reservation until ack, and permits retry', async () => {
  const first = deferred();
  const calls = [];
  const api = loadMain(async (_text, event) => {
    calls.push(event?.sessionId);
    return calls.length === 1 ? first.promise : { ok: true, ended: true };
  });
  const a = session('a', 'a1');
  const b = session('b', 'b1');
  const pending = api.maybeSpeakState({ sessions: [a, b] });
  await tick();
  api.applyVoiceEnabled(false, { silent: true });
  await api.maybeSpeakState({ sessions: [b] });
  api.applyVoiceEnabled(true, { silent: true });
  await tick();
  assert.equal(calls.length, 1);
  first.resolve({ ok: false, cancelled: true });
  await pending;
  assert.deepEqual(calls, ['a'], 'closing must discard B queued before closing');
  await api.maybeSpeakState({ sessions: [a, b] });
  assert.deepEqual(calls, ['a', 'a', 'b']);
});

test('same text with new message identity or different platform/agent is a different event', async () => {
  const calls = [];
  const api = loadMain(async (_text, event) => {
    calls.push(event);
    return { ok: true, ended: true };
  });
  const first = session('s', 'm1');
  const second = session('s', 'm2');
  const otherPlatform = { ...first, voice: { ...first.voice, platform: 'claude' } };
  const otherAgent = { ...first, voice: { ...first.voice, agent: 'worker' } };
  await api.maybeSpeakState({ sessions: [first, second, otherPlatform, otherAgent] });
  assert.equal(calls.length, 4);
});

test('renderer ended ack uses the public status shape and still permanently deduplicates the event', async () => {
  const calls = [];
  const api = loadMain(async (_text, event) => {
    calls.push(event?.messageId);
    return { ok: true, status: 'ended' };
  });
  const item = session('s', 'm1');
  await api.maybeSpeakState({ sessions: [item] });
  await api.maybeSpeakState({ sessions: [item] });
  assert.deepEqual(calls, ['m1']);
});

test('each queued desktop event keeps the voice snapshot from enqueue time', async () => {
  const first = deferred();
  const calls = [];
  const api = loadMain(async (_text, event, snapshot) => {
    calls.push({ event: event?.sessionId, snapshot });
    return calls.length === 1 ? first.promise : { ok: true, ended: true };
  });
  const a = session('a', 'a1');
  const b = session('b', 'b1');
  const pending = api.maybeSpeakState({ sessions: [a] });
  await tick();
  api.updateVoiceProsody({ name: 'zh-CN-YunxiNeural', rate: '+20%', pitch: '-10Hz' });
  first.resolve({ ok: true, ended: true });
  await pending;
  await api.maybeSpeakState({ sessions: [b] });
  assert.equal(calls.length, 2);
  assert.equal(
    JSON.stringify(calls.map((call) => call.snapshot)),
    JSON.stringify([
      { voice: '', rate: '', pitch: '', fallbackPolicy: 'edge-only', engine: 'edge' },
      { voice: 'zh-CN-YunxiNeural', rate: '+20%', pitch: '-10Hz', fallbackPolicy: 'edge-only', engine: 'edge' },
    ])
  );
});

test('hydrated policy updates normalize missing or invalid values without changing the selected voice', async () => {
  const settings = { enabled: true, name: 'zh-CN-YunxiNeural', fallbackPolicy: 'allow-browser' };
  const calls = [];
  const api = loadMainWithVoiceClient(settings, (_text, prosody) => calls.push(prosody));
  await api.pushUtterance('首次 hydrate。');
  for (const policy of ['edge-only', 'allow-browser', 'invalid', undefined]) {
    settings.fallbackPolicy = policy;
    await api.syncVoice();
    await api.pushUtterance('同步后的播报。');
  }
  assert.deepEqual(
    calls.map((call) => call.fallbackPolicy),
    ['allow-browser', 'edge-only', 'allow-browser', 'edge-only', 'edge-only']
  );
  assert.ok(calls.every((call) => call.voice === 'zh-CN-YunxiNeural'));
});

test('queued policies remain frozen when settings change before playback', async () => {
  const first = deferred();
  const calls = [];
  const api = loadMain(async (_text, _event, snapshot) => {
    calls.push(snapshot);
    return calls.length === 1 ? first.promise : { ok: true, ended: true };
  });
  api.updateVoiceProsody({ name: 'zh-CN-YunxiNeural', fallbackPolicy: 'allow-browser' });
  const pending = api.maybeSpeakState({ sessions: [session('a', 'm1'), session('b', 'm2')] });
  await tick();
  api.updateVoiceProsody({ name: 'en-US-AvaMultilingualNeural', fallbackPolicy: 'edge-only' });
  first.resolve({ ok: true, ended: true });
  await pending;
  await api.maybeSpeakState({ sessions: [session('c', 'm3')] });
  assert.deepEqual(
    calls.map((snapshot) => snapshot.fallbackPolicy),
    ['allow-browser', 'allow-browser', 'edge-only']
  );
  assert.equal(calls[1].voice, 'zh-CN-YunxiNeural');
  assert.ok(calls.every(Object.isFrozen));
});

test('desktop partial claim synthesizes only accepted fragments', async () => {
  const h = loadPlaybackMain({
    claim: async () => ({ ok: true, claimed: true, token: 'partial', acceptedMessageIds: ['m2'] }),
  });
  const pending = h.api.pushUtterance('旧结果。新结果。', {
    platform: 'codex',
    sessionId: 's',
    messageIds: ['m1', 'm2'],
    fragments: [
      { messageId: 'm1', text: '旧结果。' },
      { messageId: 'm2', text: '新结果。' },
    ],
  });
  await tick();
  assert.equal(h.calls.speak.length, 1);
  assert.equal(h.calls.speak[0].text, '新结果。');
  await h.api.handleVoicePlaybackAck({ token: 'partial', status: 'ended' });
  assert.equal((await pending).ok, true);
});

test('desktop refuses unmapped partial claim and releases token', async () => {
  const h = loadPlaybackMain({
    claim: async () => ({ ok: true, claimed: true, token: 'partial', acceptedMessageIds: ['m2'] }),
  });
  const result = await h.api.pushUtterance('整个聚合不能重播。', {
    platform: 'codex',
    sessionId: 's',
    messageIds: ['m1', 'm2'],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(h.calls.speak, []);
  assert.deepEqual(h.calls.playback, [{ token: 'partial', status: 'cancelled' }]);
});
