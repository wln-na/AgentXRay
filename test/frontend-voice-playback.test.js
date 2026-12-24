const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const esbuild = require(path.join(__dirname, '..', 'frontend', 'node_modules', 'esbuild'));

const root = path.join(__dirname, '..');
const source = path.join(root, 'frontend', 'src', 'lib', 'voice.ts');

function loadVoiceModule() {
  const result = esbuild.buildSync({
    absWorkingDir: path.join(root, 'frontend'),
    bundle: true,
    entryPoints: [source],
    format: 'cjs',
    platform: 'node',
    sourcemap: false,
    write: false,
  });
  const file = path.join(os.tmpdir(), `agentxray-voice-${process.pid}-${Date.now()}.cjs`);
  fs.writeFileSync(file, result.outputFiles[0].text);
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(result.outputFiles[0].text, file);
  return loaded.exports;
}

function setupBrowser({ playReject = true, delayedVoices = false } = {}) {
  const previous = {
    fetch: global.fetch,
    Audio: global.Audio,
    URL: global.URL,
    window: global.window,
    warn: console.warn,
  };
  const spoken = [];
  const warnings = [];
  const notices = [];
  const playbackEvents = [];
  let voices = delayedVoices ? [] : [{ name: 'Sandy', lang: 'zh-CN', localService: true }];
  let voicesChanged = null;
  const audios = [];
  let resolveVoicesRequest;
  const voicesRequest = new Promise((resolve) => {
    resolveVoicesRequest = resolve;
  });
  const synth = {
    spoken,
    canceled: 0,
    getVoices: () => voices,
    addEventListener: (event, listener) => {
      if (event === 'voiceschanged') {
        voicesChanged = listener;
        resolveVoicesRequest();
      }
    },
    removeEventListener: () => {},
    cancel: () => {
      synth.canceled += 1;
    },
    speak: (utterance) => {
      spoken.push(utterance.text);
      queueMicrotask(() => {
        utterance.onstart?.();
        utterance.onend?.();
      });
    },
  };
  class FakeUtterance {
    constructor(text) {
      this.text = text;
      this.onend = null;
      this.onerror = null;
    }
  }
  class FakeAudio {
    constructor(url) {
      this.url = url;
      this.onended = null;
      this.onerror = null;
      this.paused = false;
      this.src = url;
      audios.push(this);
    }

    pause() {
      this.paused = true;
    }

    play() {
      if (playReject === 'pending') {
        return new Promise((resolve) => {
          this.resolvePlay = resolve;
        });
      }
      if (playReject === 'both') queueMicrotask(() => this.onerror?.());
      if (playReject) return Promise.reject(new Error('audio rejected'));
      queueMicrotask(() => this.onended?.());
      return Promise.resolve();
    }
  }
  global.fetch = async () =>
    new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  global.Audio = FakeAudio;
  global.URL = {
    ...previous.URL,
    createObjectURL: () => 'blob:voice-test',
    revokeObjectURL: () => {},
  };
  global.window = {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: FakeUtterance,
    CustomEvent: class {
      constructor(type, { detail }) {
        this.type = type;
        this.detail = detail;
      }
    },
    dispatchEvent: (event) => {
      if (event.type === 'agentxray:voice-notice') notices.push(event.detail);
      if (event.type === 'agentxray:voice-playback') playbackEvents.push(event.detail);
      return true;
    },
  };
  console.warn = (...args) => warnings.push(args);
  return {
    synth,
    audios,
    spoken,
    warnings,
    notices,
    playbackEvents,
    voicesRequest,
    releaseVoices() {
      voices = [{ name: 'Sandy', lang: 'zh-CN', localService: true }];
      voicesChanged?.();
    },
    restore() {
      global.fetch = previous.fetch;
      global.Audio = previous.Audio;
      global.URL = previous.URL;
      global.window = previous.window;
      console.warn = previous.warn;
    },
  };
}

test('Audio.play rejection falls back to browser synthesis and exposes a warning', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  try {
    await voice.speakText({ text: '服务器音频失败后仍要播报', fallbackPolicy: 'allow-browser' });
    assert.deepEqual(browser.spoken, ['服务器音频失败后仍要播报']);
    assert.equal(browser.warnings.length, 1);
    assert.equal(browser.warnings.flat().includes('服务器音频失败后仍要播报'), false);
    assert.equal(voice.getSpeakPhase(), 'idle');
    assert.equal(browser.notices.length, 1);
    assert.equal(browser.notices[0].kind, 'fallback');
    assert.match(browser.notices[0].message, /系统语音.*Sandy.*音色.*变化/);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('media error and Audio.play rejection share one browser fallback', async () => {
  const browser = setupBrowser({ playReject: 'both' });
  const voice = loadVoiceModule();
  try {
    await voice.speakText({ text: '降级只应播报一次', fallbackPolicy: 'allow-browser' });
    assert.deepEqual(browser.spoken, ['降级只应播报一次']);
    assert.deepEqual(
      browser.notices.map((notice) => notice.kind),
      ['fallback']
    );
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('cancelling while claim is pending prevents the late claim from starting audio', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  let releaseClaim;
  const claimPending = new Promise((resolve) => {
    releaseClaim = resolve;
  });
  global.fetch = async (url) => {
    if (url === '/api/voice/claim') return claimPending;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const queued = voice.enqueueMessage('取消后不能播', {
      scope: 'session-a',
      event: { platform: 'codex', sessionId: 'session-a', messageId: 'm-cancel' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    voice.clearQueuedMessages('session-a');
    releaseClaim(
      new Response(JSON.stringify({ claimed: true, token: 'a'.repeat(64) }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    assert.equal(await queued, false);
    assert.deepEqual(browser.spoken, []);
    assert.deepEqual(browser.audios, []);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('automatic playback fails closed when the cross-client claim service is unavailable', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  global.fetch = async (url) => {
    if (url === '/api/voice/claim') throw new Error('claim unavailable');
    return new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  try {
    const result = await voice.enqueueMessage('协调服务不可用时不应重复播报', {
      scope: 'session-a',
      event: { platform: 'codex', sessionId: 'session-a', messageId: 'm-fail-closed' },
    });
    assert.equal(result, false);
    assert.deepEqual(browser.spoken, []);
    assert.deepEqual(browser.audios, []);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('stop during browser voice loading prevents the superseded request from speaking', async () => {
  const browser = setupBrowser({ delayedVoices: true });
  const voice = loadVoiceModule();
  try {
    const pending = voice.speakText({ text: '这段文字已经被停止', fallbackPolicy: 'allow-browser' });
    await browser.voicesRequest;
    voice.stopSpeaking();
    browser.releaseVoices();
    await pending;
    assert.deepEqual(browser.notices, []);
    await voice.speakText({ text: '停止后新请求可以播', fallbackPolicy: 'allow-browser' });
    assert.deepEqual(browser.spoken, ['停止后新请求可以播']);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('a newer request wins after shared browser voices finish loading', async () => {
  const browser = setupBrowser({ delayedVoices: true });
  const voice = loadVoiceModule();
  try {
    const oldRequest = voice.speakText({ text: '旧请求不能播', fallbackPolicy: 'allow-browser' });
    await browser.voicesRequest;
    const newRequest = voice.speakText({ text: '新请求应该播', fallbackPolicy: 'allow-browser' });
    browser.releaseVoices();
    await Promise.all([oldRequest, newRequest]);
    assert.deepEqual(browser.spoken, ['新请求应该播']);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('stop settles a pending play operation and ignores its late playing callback', async () => {
  const browser = setupBrowser({ playReject: 'pending' });
  const voice = loadVoiceModule();
  let started = 0;
  try {
    const pending = voice.speakText(
      { text: '停止后不得继续等待' },
      {
        onPlaybackStart: () => {
          started += 1;
        },
      }
    );
    while (!browser.audios.length) await new Promise((resolve) => setImmediate(resolve));
    voice.stopSpeaking();
    const settled = await Promise.race([
      pending.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100)),
    ]);
    assert.equal(settled, true, 'stop must settle the caller even if Audio.play never settles');
    assert.equal(voice.getSpeakPhase(), 'idle');
    assert.equal(browser.audios[0].paused, true);
    browser.audios[0].resolvePlay();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(started, 0, 'a late play promise must not report a cancelled clip as started');
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('response body failure falls back to browser synthesis', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  global.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'audio/mpeg' },
    blob: async () => {
      throw new Error('body interrupted');
    },
  });
  try {
    await voice.speakText({ text: '响应中断仍需回退', fallbackPolicy: 'allow-browser' });
    assert.deepEqual(browser.spoken, ['响应中断仍需回退']);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('synthesis deadline covers a stalled body and ignores late audio after fallback', async (t) => {
  const browser = setupBrowser({ playReject: false });
  const voice = loadVoiceModule();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const releases = [];
  const signals = [];
  global.fetch = async (_url, init) => {
    signals.push(init.signal);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'audio/mpeg' },
      blob: () => new Promise((resolve) => releases.push(resolve)),
    };
  };
  let pending;
  try {
    pending = voice.speakText({ text: '响应超时后仅回退一次。', fallbackPolicy: 'allow-browser' });
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(250);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(signals.length, 2, 'a stalled body must time out and permit the bounded retry');
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    const result = await Promise.race([pending, new Promise((resolve) => setImmediate(() => resolve('blocked')))]);
    assert.equal(result, true);
    assert.ok(signals.every((signal) => signal.aborted));
    for (const release of releases) release(new Blob(['late audio']));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(browser.spoken, ['响应超时后仅回退一次。']);
    assert.equal(browser.audios.length, 0);
  } finally {
    voice.stopSpeaking();
    for (const release of releases) release(new Blob(['late audio']));
    await pending;
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

for (const hangBody of [false, true]) {
  test(`cancel settles hung synthesis ${hangBody ? 'body' : 'fetch'} and advances the next session`, async () => {
    const browser = setupBrowser({ playReject: false });
    const voice = loadVoiceModule();
    let release;
    let reached;
    let signal;
    const hung = new Promise((resolve) => {
      release = resolve;
    });
    const requested = new Promise((resolve) => {
      reached = resolve;
    });
    const reports = [];
    const syntheses = [];
    const audioResponse = () =>
      new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === '/api/voice/claim') return Response.json({ claimed: true, token: body.event.sessionId });
      if (url === '/api/voice/playback') {
        reports.push(body);
        return Response.json({ ok: true });
      }
      syntheses.push(body.text);
      if (syntheses.length > 1) return audioResponse();
      signal = init.signal;
      if (!hangBody) {
        reached();
        return hung; // Deliberately ignores AbortSignal.
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/mpeg' },
        blob: () => {
          reached();
          return hung; // Deliberately ignores AbortSignal.
        },
      };
    };
    let first;
    let second;
    try {
      first = voice.enqueueMessage('旧会话取消。', {
        event: { platform: 'codex', sessionId: 'old', messageId: 'm1' },
      });
      await requested;
      second = voice.enqueueMessage('新会话继续。', {
        event: { platform: 'codex', sessionId: 'next', messageId: 'm2' },
      });
      voice.clearQueuedMessages('old');
      const result = await Promise.race([
        Promise.all([first, second]),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 100)),
      ]);
      assert.deepEqual(result, [false, true], 'cancellation must settle even when the transport ignores abort');
      assert.equal(signal.aborted, true);
      assert.ok(reports.some((report) => report.token === 'old' && report.status === 'cancelled'));
      release(hangBody ? new Blob(['late']) : audioResponse());
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(syntheses, ['旧会话取消。', '新会话继续。']);
      assert.equal(browser.audios.length, 1, 'late synthesis must not start cancelled audio');
      assert.deepEqual(browser.spoken, []);
      assert.deepEqual(browser.notices, []);
    } finally {
      voice.clearQueuedMessages();
      release(hangBody ? new Blob(['late']) : audioResponse());
      await Promise.all([first, second]);
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

for (const status of ['ended', 'cancelled', 'failed']) {
  test(`hung ${status} report has a bounded wait and does not block the next session`, async (t) => {
    const browser = setupBrowser({ playReject: status === 'cancelled' ? 'pending' : false });
    const voice = loadVoiceModule();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release;
    let reportSignal;
    let firstResult = 'pending';
    const hung = new Promise((resolve) => {
      release = resolve;
    });
    const reports = [];
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      if (url === '/api/voice/claim') return Response.json({ claimed: true, token: body.event.sessionId });
      if (url === '/api/voice/playback') {
        reports.push(body);
        if (body.token === 'old' && body.status === status) {
          reportSignal = init.signal;
          return hung; // A disconnected transport may ignore abort.
        }
        return Response.json({ ok: true });
      }
      if (status === 'failed' && body.text === '旧会话。') return new Response('', { status: 400 });
      return new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    };
    if (status === 'failed') {
      browser.synth.speak = () => {
        throw new Error('browser engine unavailable');
      };
    }
    let first;
    let second;
    try {
      first = voice.enqueueMessage('旧会话。', {
        fallbackPolicy: 'allow-browser',
        event: { platform: 'codex', sessionId: 'old', messageId: 'm1' },
      });
      first.then((result) => {
        firstResult = result;
      });
      second = voice.enqueueMessage('下个会话。', {
        event: { platform: 'codex', sessionId: 'next', messageId: 'm2' },
      });
      await new Promise((resolve) => setImmediate(resolve));
      if (status === 'cancelled') voice.clearQueuedMessages('old');
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(reports.some((report) => report.token === 'old' && report.status === status));
      const audioCount = browser.audios.length;
      t.mock.timers.tick(7_999);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(firstResult, 'pending');
      assert.equal(browser.audios.length, audioCount);
      t.mock.timers.tick(1);
      await new Promise((resolve) => setImmediate(resolve));
      // The cancelled case uses pending Audio.play for both clips.
      if (status === 'cancelled' && browser.audios.length > audioCount) browser.audios.at(-1).onended();
      const result = await Promise.race([
        Promise.all([first, second]),
        new Promise((resolve) => setImmediate(() => resolve('blocked'))),
      ]);
      assert.deepEqual(result, [status === 'ended', true]);
      assert.equal(reportSignal.aborted, true);
      release(Response.json({ ok: true }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(browser.audios.length, audioCount + 1, 'late report must never replay the old message');
      assert.equal(reports.filter((report) => report.token === 'old' && report.status === status).length, 1);
    } finally {
      voice.clearQueuedMessages();
      release(Response.json({ ok: true }));
      await Promise.all([first, second]);
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

test('report and synthesis deadlines cannot restart or release audio that is still playing', async (t) => {
  const browser = setupBrowser({ playReject: 'pending' });
  const voice = loadVoiceModule();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let rejectReport;
  let reportSignal;
  let claims = 0;
  const synthesisSignals = [];
  const reports = [];
  const hungReport = new Promise((_resolve, reject) => {
    rejectReport = reject;
  });
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === '/api/voice/claim') {
      claims += 1;
      return Response.json({ claimed: true, token: body.event.sessionId });
    }
    if (url === '/api/voice/playback') {
      reports.push(body);
      if (body.token === 'long' && body.status === 'started') {
        reportSignal = init.signal;
        return hungReport;
      }
      return Response.json({ ok: true });
    }
    synthesisSignals.push(init.signal);
    return new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  let first;
  let second;
  let firstResult = 'pending';
  try {
    first = voice.enqueueMessage('长音频继续播放。', {
      event: { platform: 'codex', sessionId: 'long', messageId: 'm1' },
    });
    first.then((result) => {
      firstResult = result;
    });
    second = voice.enqueueMessage('后续音频。', {
      event: { platform: 'codex', sessionId: 'next', messageId: 'm2' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    browser.audios[0].resolvePlay();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(voice.getSpeakPhase(), 'playing');
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reportSignal.aborted, true);
    assert.equal(synthesisSignals[0].aborted, false, 'the body deadline must be cleared before playback');
    assert.equal(firstResult, 'pending');
    assert.equal(voice.getSpeakPhase(), 'playing');
    assert.equal(claims, 1, 'the next lease must wait for actual playback completion');
    assert.equal(browser.audios.length, 1);
    assert.deepEqual(browser.spoken, []);
    assert.deepEqual(reports, [{ token: 'long', status: 'started' }]);
    rejectReport(new Error('late report failure'));
    browser.audios[0].onended();
    await new Promise((resolve) => setImmediate(resolve));
    browser.audios[1].resolvePlay();
    await new Promise((resolve) => setImmediate(resolve));
    browser.audios[1].onended();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(browser.audios.length, 2);
    assert.deepEqual(reports, [
      { token: 'long', status: 'started' },
      { token: 'long', status: 'ended' },
      { token: 'next', status: 'started' },
      { token: 'next', status: 'ended' },
    ]);
  } finally {
    voice.clearQueuedMessages();
    rejectReport(new Error('report disconnected'));
    await Promise.all([first, second]);
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('playback report network errors do not block the local queue or repeat completed audio', async () => {
  const browser = setupBrowser({ playReject: false });
  const voice = loadVoiceModule();
  const reports = [];
  global.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === '/api/voice/claim') return Response.json({ claimed: true, token: body.event.sessionId });
    if (url === '/api/voice/playback') {
      reports.push(body);
      throw new Error('network offline');
    }
    return new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  try {
    const results = await Promise.all(
      ['a', 'b'].map((sessionId) =>
        voice.enqueueMessage('网络异常仍能继续。', {
          event: { platform: 'codex', sessionId, messageId: sessionId },
        })
      )
    );
    assert.deepEqual(results, [true, true]);
    assert.equal(browser.audios.length, 2);
    assert.deepEqual(reports, [
      { token: 'a', status: 'ended' },
      { token: 'b', status: 'ended' },
    ]);
    assert.deepEqual(browser.spoken, []);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('automatic playback waits beyond twenty global-busy replies without losing the message', async () => {
  const browser = setupBrowser({ playReject: false });
  const voice = loadVoiceModule();
  const previousTimeout = global.setTimeout;
  let claims = 0;
  global.setTimeout = (callback, delay, ...args) => previousTimeout(callback, delay === 250 ? 0 : delay, ...args);
  global.fetch = async (url) => {
    if (url === '/api/voice/claim') {
      claims += 1;
      return new Response(
        JSON.stringify(
          claims <= 24 ? { claimed: false, reason: 'global-busy' } : { claimed: true, token: 'b'.repeat(64) }
        ),
        { status: 200 }
      );
    }
    if (url === '/api/voice/playback') return new Response('{}', { status: 200 });
    return new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
  };
  try {
    assert.equal(
      await voice.enqueueMessage('另一个会话播放结束后继续播报。', {
        scope: 'session-b',
        event: { platform: 'codex', sessionId: 'session-b', messageId: 'm-wait' },
      }),
      true
    );
    assert.equal(claims, 25);
    assert.equal(browser.audios.length, 1);
  } finally {
    global.setTimeout = previousTimeout;
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('cancelling during global-busy wait stops further claim retries', async () => {
  const browser = setupBrowser({ playReject: false });
  const voice = loadVoiceModule();
  const previousTimeout = global.setTimeout;
  let claims = 0;
  global.setTimeout = (callback, delay, ...args) => previousTimeout(callback, delay === 250 ? 0 : delay, ...args);
  global.fetch = async (url) => {
    if (url === '/api/voice/claim') {
      claims += 1;
      queueMicrotask(() => voice.clearQueuedMessages('session-cancel-wait'));
      return new Response(JSON.stringify({ claimed: false, reason: 'global-busy' }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  };
  try {
    assert.equal(
      await voice.enqueueMessage('取消等待后不再争抢播放权。', {
        scope: 'session-cancel-wait',
        event: { platform: 'codex', sessionId: 'session-cancel-wait', messageId: 'm-wait-cancel' },
      }),
      false
    );
    assert.equal(claims, 1);
    assert.equal(browser.audios.length, 0);
  } finally {
    global.setTimeout = previousTimeout;
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('cancel settles a hung claim or body and releases a late token without blocking another session', async () => {
  for (const hangBody of [false, true]) {
    const browser = setupBrowser({ playReject: false });
    const voice = loadVoiceModule();
    let release;
    const hung = new Promise((resolve) => {
      release = resolve;
    });
    let claims = 0;
    const acks = [];
    global.fetch = async (url, options) => {
      if (url === '/api/voice/claim') {
        claims += 1;
        if (claims === 1) return hangBody ? { ok: true, json: () => hung } : hung;
        return new Response(JSON.stringify({ claimed: true, token: 'b'.repeat(64) }), { status: 200 });
      }
      if (url === '/api/voice/playback') {
        acks.push(JSON.parse(options.body));
        return new Response('{}', { status: 200 });
      }
      return new Response(Buffer.from('mp3'), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    };
    try {
      const first = voice.enqueueMessage('旧会话应取消。', {
        scope: 'hung-a',
        event: { platform: 'codex', sessionId: 'hung-a', messageId: 'm-a' },
      });
      await new Promise((resolve) => setImmediate(resolve));
      voice.clearQueuedMessages('hung-a');
      const second = voice.enqueueMessage('新会话可以继续。', {
        scope: 'ready-b',
        event: { platform: 'codex', sessionId: 'ready-b', messageId: 'm-b' },
      });
      const result = await Promise.race([
        Promise.all([first, second]),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 100)),
      ]);
      const late = { claimed: true, token: 'a'.repeat(64) };
      release(hangBody ? late : new Response(JSON.stringify(late), { status: 200 }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(result, [false, true]);
      assert.equal(claims, 2);
      assert.equal(browser.audios.length, 1);
      assert.ok(acks.some((ack) => ack.token === 'a'.repeat(64) && ack.status === 'cancelled'));
    } finally {
      release(hangBody ? {} : new Response('{}', { status: 200 }));
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  }
});

test('partial claim speaks and consumes only accepted fragments', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  const consumed = [];
  const reports = [];
  global.fetch = async (url, init) => {
    if (url === '/api/voice/claim')
      return Response.json({ claimed: true, token: 'a'.repeat(64), acceptedMessageIds: ['m2'] });
    if (url === '/api/voice/playback') reports.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  try {
    const ok = await voice.enqueueMessage('旧结论。新结论。', {
      engine: 'browser',
      event: {
        platform: 'codex',
        sessionId: 'partial',
        messageIds: ['m1', 'm2'],
        fragments: [
          { messageId: 'm1', text: '旧结论。' },
          { messageId: 'm2', text: '新结论。' },
        ],
      },
      onConsumed: (ids) => consumed.push(ids),
    });
    assert.equal(ok, true);
    assert.deepEqual(browser.spoken, ['新结论。']);
    assert.deepEqual(consumed, [['m2']]);
    assert.equal(reports.at(-1).status, 'ended');
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('unmapped partial claim releases lease without synthesizing or consuming', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  const reports = [];
  global.fetch = async (url, init) => {
    if (url === '/api/voice/claim')
      return Response.json({ claimed: true, token: 'b'.repeat(64), acceptedMessageIds: ['m2'] });
    if (url === '/api/voice/playback') reports.push(JSON.parse(init.body));
    return Response.json({ ok: true });
  };
  try {
    const ok = await voice.enqueueMessage('不能重读整个聚合。', {
      engine: 'browser',
      event: { platform: 'codex', sessionId: 'partial', messageIds: ['m1', 'm2'] },
      onConsumed: () => assert.fail('unmapped claim was consumed'),
    });
    assert.equal(ok, false);
    assert.deepEqual(browser.spoken, []);
    assert.deepEqual(browser.audios, []);
    assert.equal(reports.at(-1).status, 'cancelled');
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

for (const fallbackPolicy of [undefined, 'edge-only', 'invalid', null]) {
  test(`missing, fixed or invalid fallback policy stays on Edge: ${fallbackPolicy}`, async () => {
    const browser = setupBrowser();
    const voice = loadVoiceModule();
    global.fetch = async () => new Response('', { status: 400 });
    try {
      assert.equal(await voice.speakText({ text: '固定音色请求。', fallbackPolicy }), false);
      assert.deepEqual(browser.spoken, []);
      assert.equal(voice.getSpeakPhase(), 'failed');
      assert.deepEqual(
        browser.notices.map((notice) => notice.kind),
        ['edge-failed']
      );
      assert.match(browser.notices[0].message, /Edge.*失败|Edge.*不可用/);
    } finally {
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

test('per-call fixed or invalid policy overrides a request that allows fallback', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  global.fetch = async () => new Response('', { status: 400 });
  try {
    for (const fallbackPolicy of ['edge-only', 'invalid', null]) {
      assert.equal(
        await voice.speakText({ text: '按单次策略播放。', fallbackPolicy: 'allow-browser' }, { fallbackPolicy }),
        false
      );
    }
    assert.deepEqual(browser.spoken, []);
    assert.deepEqual(
      browser.notices.map((notice) => notice.kind),
      ['edge-failed', 'edge-failed', 'edge-failed']
    );
    assert.equal(await voice.speakText({ text: '默认固定。' }, { fallbackPolicy: 'allow-browser' }), true);
    assert.deepEqual(browser.spoken, ['默认固定。']);
    assert.equal(browser.notices.at(-1).kind, 'fallback');
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

for (const playReject of [true, 'both']) {
  test(`fixed Edge does not fallback after audio playback failure: ${playReject}`, async () => {
    const browser = setupBrowser({ playReject });
    const voice = loadVoiceModule();
    try {
      assert.equal(await voice.speakText({ text: '音频失败也应保持音色。', fallbackPolicy: 'edge-only' }), false);
      assert.deepEqual(browser.spoken, []);
      assert.equal(voice.getSpeakPhase(), 'failed');
      assert.deepEqual(
        browser.notices.map((notice) => notice.kind),
        ['playback-failed']
      );
    } finally {
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

for (const failure of ['http-502', 'network']) {
  test(`fixed Edge fails visibly during server failure and cooldown: ${failure}`, async () => {
    const browser = setupBrowser();
    const voice = loadVoiceModule();
    let requests = 0;
    global.fetch = async () => {
      requests += 1;
      if (failure === 'network') throw new Error('offline');
      return new Response('', { status: 502 });
    };
    try {
      assert.equal(await voice.speakText({ text: '固定 Edge 不自动换音色。' }), false);
      assert.equal(requests, 2, 'the existing bounded Edge retry must remain intact');
      assert.equal(await voice.speakText({ text: '冷却期同样不应换音色。' }), false);
      assert.equal(requests, 2);
      assert.deepEqual(browser.spoken, []);
      assert.deepEqual(
        browser.notices.map((notice) => notice.kind),
        ['edge-failed', 'edge-failed']
      );
      assert.equal(await voice.speakText({ text: '允许时冷却期可降级。', fallbackPolicy: 'allow-browser' }), true);
      assert.equal(requests, 2);
      assert.deepEqual(browser.spoken, ['允许时冷却期可降级。']);
      assert.equal(browser.notices.at(-1).kind, 'fallback');
      assert.match(browser.notices.at(-1).message, /系统语音.*Sandy.*音色.*变化/);
    } finally {
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

test('failed system playback emits one failure notice after an actual fallback starts', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  global.fetch = async () => new Response('', { status: 400 });
  browser.synth.speak = (utterance) => {
    browser.spoken.push(utterance.text);
    queueMicrotask(() => {
      utterance.onstart?.();
      utterance.onerror?.({ error: 'synthesis-failed' });
      utterance.onend?.();
    });
  };
  try {
    assert.equal(await voice.speakText({ text: '系统语音也失败。', fallbackPolicy: 'allow-browser' }), false);
    assert.deepEqual(
      browser.notices.map((notice) => notice.kind),
      ['fallback', 'playback-failed']
    );
    assert.match(browser.notices[1].message, /系统语音.*失败/);
    assert.equal(voice.getSpeakPhase(), 'failed');
    assert.deepEqual(
      browser.playbackEvents.map((event) => event.status),
      ['started', 'failed']
    );
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('a system engine that throws before starting reports failure without claiming a fallback played', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  global.fetch = async () => new Response('', { status: 400 });
  browser.synth.speak = () => {
    throw new Error('system engine unavailable');
  };
  try {
    assert.equal(await voice.speakText({ text: '系统语音无法启动。', fallbackPolicy: 'allow-browser' }), false);
    assert.deepEqual(
      browser.notices.map((notice) => notice.kind),
      ['playback-failed']
    );
    assert.match(browser.notices[0].message, /系统语音.*失败/);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

for (const unavailable of ['speechSynthesis', 'SpeechSynthesisUtterance']) {
  test(`unavailable ${unavailable} reports visible failure without a switched notice`, async () => {
    const browser = setupBrowser();
    const voice = loadVoiceModule();
    global.fetch = async () => new Response('', { status: 400 });
    global.window[unavailable] = undefined;
    try {
      assert.equal(await voice.speakText({ text: '系统语音不可用。', fallbackPolicy: 'allow-browser' }), false);
      assert.deepEqual(
        browser.notices.map((notice) => notice.kind),
        ['playback-failed']
      );
      assert.match(browser.notices[0].message, /系统语音.*失败/);
      assert.deepEqual(browser.spoken, []);
      assert.equal(voice.getSpeakPhase(), 'failed');
    } finally {
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

for (const cancelBeforeStart of [false, true]) {
  test(`fallback notice waits for native system playback start; cancel=${cancelBeforeStart}`, async () => {
    const browser = setupBrowser();
    const voice = loadVoiceModule();
    global.fetch = async () => new Response('', { status: 400 });
    let utterance;
    browser.synth.speak = (value) => {
      utterance = value;
    };
    let pending;
    try {
      pending = voice.speakText({ text: '原生开始后才能显示切换。', fallbackPolicy: 'allow-browser' });
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(utterance);
      assert.deepEqual(browser.notices, []);
      if (cancelBeforeStart) voice.stopSpeaking();
      utterance.onstart();
      utterance.onend();
      if (cancelBeforeStart) utterance.onerror({ error: 'canceled' });
      assert.equal(await pending, !cancelBeforeStart);
      assert.deepEqual(
        browser.notices.map((notice) => notice.kind),
        cancelBeforeStart ? [] : ['fallback']
      );
      assert.deepEqual(
        browser.playbackEvents.map((event) => event.status),
        cancelBeforeStart ? ['cancelled'] : ['started', 'ended']
      );
      assert.equal(voice.getSpeakPhase(), 'idle');
    } finally {
      voice.stopSpeaking();
      await pending;
      voice.resetVoiceClientForTests();
      browser.restore();
    }
  });
}

for (const error of ['canceled', 'interrupted']) {
  for (const started of [false, true]) {
    test(`native browser ${error} ${started ? 'after' : 'before'} onstart is cancellation without failure`, async () => {
      const browser = setupBrowser();
      const voice = loadVoiceModule();
      global.fetch = async () => new Response('', { status: 400 });
      let utterance;
      let playbackStarts = 0;
      browser.synth.speak = (value) => {
        utterance = value;
      };
      let pending;
      try {
        pending = voice.speakText(
          { text: '原生取消不应显示失败。', fallbackPolicy: 'allow-browser' },
          { onPlaybackStart: () => playbackStarts++ }
        );
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(utterance);
        if (started) utterance.onstart();
        utterance.onerror({ error });
        // Native engines may deliver callbacks after the terminal event.
        utterance.onstart();
        utterance.onend();
        utterance.onerror({ error: 'synthesis-failed' });
        assert.equal(await pending, false);
        assert.equal(playbackStarts, started ? 1 : 0);
        assert.deepEqual(
          browser.playbackEvents.map((event) => event.status),
          started ? ['started', 'cancelled'] : ['cancelled']
        );
        assert.deepEqual(
          browser.notices.map((notice) => notice.kind),
          started ? ['fallback'] : []
        );
        assert.deepEqual(browser.warnings, []);
        assert.equal(voice.getSpeakPhase(), 'idle');
      } finally {
        voice.stopSpeaking();
        await pending;
        voice.resetVoiceClientForTests();
        browser.restore();
      }
    });
  }
}

test('explicit browser engine remains available with fixed policy and cancellation emits no notice', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  global.fetch = () => assert.fail('explicit browser override must not call Edge');
  let utterance;
  try {
    assert.equal(
      await voice.speakText({ text: '显式系统语音。', engine: 'browser', fallbackPolicy: 'edge-only' }),
      true
    );
    assert.deepEqual(browser.notices, []);
    browser.synth.speak = (value) => {
      utterance = value;
    };
    const pending = voice.speakText({ text: '取消不应报错。', engine: 'browser' });
    await new Promise((resolve) => setImmediate(resolve));
    voice.stopSpeaking();
    utterance.onerror?.();
    utterance.onstart?.();
    assert.equal(await pending, false);
    assert.deepEqual(browser.notices, []);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('successful fixed Edge playback emits no fallback or error notice', async () => {
  const browser = setupBrowser({ playReject: false });
  const voice = loadVoiceModule();
  try {
    assert.equal(await voice.speakText({ text: 'Edge 正常播放。' }), true);
    assert.deepEqual(browser.spoken, []);
    assert.deepEqual(browser.notices, []);
  } finally {
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});

test('queued fallback policy is immutable and each message retains its own setting', async () => {
  const browser = setupBrowser();
  const voice = loadVoiceModule();
  let releaseClaim;
  const claimPending = new Promise((resolve) => {
    releaseClaim = resolve;
  });
  let claims = 0;
  const reports = [];
  global.fetch = async (url, init) => {
    if (url === '/api/voice/claim') {
      claims += 1;
      if (claims === 1) return claimPending;
      return Response.json({ claimed: true, token: String(claims) });
    }
    if (url === '/api/voice/playback') {
      reports.push(JSON.parse(init.body));
      return Response.json({ ok: true });
    }
    return new Response('', { status: 400 });
  };
  const event = (messageId) => ({ platform: 'cursor', sessionId: 'policy-queue', messageId });
  const allowed = { fallbackPolicy: 'allow-browser', event: event('allowed') };
  const fixed = { fallbackPolicy: 'edge-only', event: event('fixed') };
  const invalid = { fallbackPolicy: 'invalid', event: event('invalid') };
  let pending = [];
  try {
    pending = [
      voice.enqueueMessage('等待中的队首。', { engine: 'browser', event: event('gate') }),
      voice.enqueueMessage('这一条允许降级。', allowed),
      voice.enqueueMessage('这一条固定音色。', fixed),
      voice.enqueueMessage('无效策略固定音色。', invalid),
    ];
    allowed.fallbackPolicy = 'edge-only';
    fixed.fallbackPolicy = 'allow-browser';
    invalid.fallbackPolicy = 'allow-browser';
    releaseClaim(Response.json({ claimed: true, token: '1' }));
    assert.deepEqual(await Promise.all(pending), [true, true, false, false]);
    assert.deepEqual(browser.spoken, ['等待中的队首。', '这一条允许降级。']);
    assert.deepEqual(
      browser.notices.map((notice) => notice.kind),
      ['fallback', 'edge-failed', 'edge-failed']
    );
    assert.deepEqual(
      reports.filter((report) => report.status !== 'started'),
      [
        { token: '1', status: 'ended' },
        { token: '2', status: 'ended' },
        { token: '3', status: 'failed' },
        { token: '4', status: 'failed' },
      ]
    );
  } finally {
    voice.clearQueuedMessages();
    releaseClaim(Response.json({ claimed: false }));
    await Promise.all(pending);
    voice.resetVoiceClientForTests();
    browser.restore();
  }
});
