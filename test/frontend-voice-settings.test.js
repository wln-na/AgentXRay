const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const esbuild = require(path.join(__dirname, '..', 'frontend', 'node_modules', 'esbuild'));

const root = path.join(__dirname, '..');

async function loadBundle(entry, mocks) {
  const result = await esbuild.build({
    absWorkingDir: path.join(root, 'frontend'),
    bundle: true,
    entryPoints: [entry],
    format: 'cjs',
    platform: 'node',
    plugins: [
      {
        name: 'frontend-test-mocks',
        setup(build) {
          for (const [specifier, contents] of Object.entries(mocks)) {
            build.onResolve({ filter: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}$`) }, () => ({
              path: specifier,
              namespace: 'frontend-test-mock',
            }));
            build.onLoad(
              {
                filter: new RegExp(`^${specifier.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}$`),
                namespace: 'frontend-test-mock',
              },
              () => ({
                contents,
                loader: 'js',
              })
            );
          }
        },
      },
    ],
    write: false,
  });
  const file = path.join(os.tmpdir(), `agentxray-settings-${process.pid}-${Date.now()}.cjs`);
  fs.writeFileSync(file, result.outputFiles[0].text);
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(result.outputFiles[0].text, file);
  return loaded.exports;
}

function installBrowserGlobals() {
  const previous = { localStorage: global.localStorage, window: global.window, document: global.document };
  const values = new Map();
  global.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
  };
  global.window = { matchMedia: () => ({ matches: false }) };
  global.document = { documentElement: { classList: { add() {}, remove() {} } } };
  return () => {
    global.localStorage = previous.localStorage;
    global.window = previous.window;
    global.document = previous.document;
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const serverSettings = {
  version: 1,
  enabled: false,
  auto: false,
  name: 'zh-CN-XiaoxiaoNeural',
  rate: '+0%',
  pitch: '+0Hz',
};

const flush = () => new Promise((resolve) => setImmediate(resolve));

function loadVoiceSettingsClient() {
  return loadBundle(path.join(root, 'frontend', 'src', 'api', 'client.ts'), {
    '@/demo/flag': 'exports.DEMO = false;',
    '@/demo/router': 'exports.demoJson = () => { throw new Error("unexpected demo request"); };',
  });
}

async function withVoiceSync(run, saveSettings) {
  const restore = installBrowserGlobals();
  const previousSetInterval = global.setInterval;
  const previousClearInterval = global.clearInterval;
  const reads = [];
  const writes = [];
  const listeners = new Map();
  let effect;
  let poll;
  let cleanup;
  global.setInterval = (callback) => {
    poll = callback;
    return 1;
  };
  global.clearInterval = () => {
    poll = undefined;
  };
  global.window.addEventListener = (event, callback) => listeners.set(event, callback);
  global.window.removeEventListener = (event, callback) => {
    if (listeners.get(event) === callback) listeners.delete(event);
  };
  globalThis.__voiceTestEffect = (callback) => {
    effect = callback;
  };
  globalThis.__voiceTestGet = () => {
    const request = deferred();
    reads.push(request);
    return request.promise;
  };
  globalThis.__voiceTestSave = (patch) => {
    if (saveSettings) return saveSettings(patch);
    const request = { ...deferred(), patch };
    writes.push(request);
    return request.promise;
  };
  try {
    const store = await loadBundle(path.join(root, 'frontend', 'src', 'store.ts'), {
      '@/api/client': 'exports.saveVoiceSettings = (patch) => globalThis.__voiceTestSave(patch);',
      '@/api/types': 'exports.PLATFORMS = ["codex"];',
      '@/demo/flag': 'exports.DEMO = false;',
      '@/lib/voice': 'exports.stopSpeaking = () => {}; exports.clearQueuedMessages = () => {};',
    });
    globalThis.__voiceTestStore = store;
    const hook = await loadBundle(path.join(root, 'frontend', 'src', 'hooks', 'useVoiceSettingsSync.ts'), {
      react: 'exports.useEffect = (fn) => globalThis.__voiceTestEffect(fn);',
      '@/api/client': 'exports.getVoiceSettings = () => globalThis.__voiceTestGet();',
      '@/store': 'module.exports = globalThis.__voiceTestStore;',
    });
    hook.useVoiceSettingsSync();
    cleanup = effect();
    await run({
      store: store.useAppStore,
      getSyncRevision: store.getVoiceSettingsSyncRevision,
      reads,
      writes,
      focus: () => listeners.get('focus')(),
      poll: () => poll(),
      unmount: () => cleanup(),
      listeners,
    });
  } finally {
    cleanup?.();
    delete globalThis.__voiceTestEffect;
    delete globalThis.__voiceTestGet;
    delete globalThis.__voiceTestSave;
    delete globalThis.__voiceTestStore;
    global.setInterval = previousSetInterval;
    global.clearInterval = previousClearInterval;
    restore();
  }
}

test('an old GET cannot overwrite a newer local voice selection or enabled state', async () => {
  await withVoiceSync(async ({ store, reads, writes }) => {
    store.getState().setVoiceName('zh-CN-YunxiNeural');
    store.getState().setVoiceEnabled(true);
    await flush();
    writes[0].resolve({ ...serverSettings, name: 'zh-CN-YunxiNeural' });
    await flush();
    writes[1].resolve({ ...serverSettings, name: 'zh-CN-YunxiNeural', enabled: true });
    await flush();
    reads[0].resolve(serverSettings);
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunxiNeural');
    assert.equal(store.getState().voiceEnabled, true);
    assert.equal(localStorage.getItem('axr-voice-name'), 'zh-CN-YunxiNeural');
    assert.equal(localStorage.getItem('axr-voice-enabled'), '1');
  });
});

test('out-of-order GET responses only apply the newest sync request', async () => {
  await withVoiceSync(async ({ store, reads, focus }) => {
    focus();
    assert.equal(reads.length, 2);
    reads[1].resolve({ ...serverSettings, name: 'zh-CN-YunxiNeural' });
    await flush();
    reads[0].resolve({ ...serverSettings, name: 'zh-CN-XiaoxiaoNeural' });
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunxiNeural');
  });
});

test('a GET cannot hydrate during a local save and save failure does not block later syncs', async () => {
  await withVoiceSync(async ({ store, reads, writes, focus }) => {
    store.getState().setVoiceName('zh-CN-YunxiNeural');
    focus();
    assert.equal(reads.length, 2);
    reads[1].resolve(serverSettings);
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunxiNeural');

    writes[0].reject(new Error('network unavailable'));
    await flush();
    focus();
    reads[2].resolve({ ...serverSettings, name: 'zh-CN-YunyangNeural' });
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunyangNeural');
  });
});

for (const outcome of ['resolve', 'reject']) {
  test(`a GET started during a save stays stale after the save ${outcome}s`, async () => {
    await withVoiceSync(async ({ store, reads, writes, focus }) => {
      store.getState().setVoiceEnabled(true);
      focus();
      await flush();
      writes[0][outcome](outcome === 'resolve' ? { ...serverSettings, enabled: true } : new Error('offline'));
      await flush();
      reads[1].resolve(serverSettings);
      await flush();
      assert.equal(store.getState().voiceEnabled, true);
      assert.equal(localStorage.getItem('axr-voice-enabled'), '1');

      focus();
      reads[2].resolve({ ...serverSettings, enabled: true, name: 'zh-CN-YunxiNeural' });
      await flush();
      assert.equal(store.getState().voiceName, 'zh-CN-YunxiNeural');
    });
  });
}

test('sync waits for active and queued saves and continues the queue after a rejected write', async () => {
  await withVoiceSync(async ({ store, reads, writes, focus, poll, getSyncRevision }) => {
    store.getState().setVoiceName('zh-CN-YunxiNeural');
    store.getState().setVoiceRate('+20%');
    assert.equal(getSyncRevision(), null);
    await flush();
    assert.equal(writes.length, 1, 'the rate update must wait until the name update settles');
    poll();
    reads[1].resolve(serverSettings);
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunxiNeural');
    assert.equal(store.getState().voiceRate, '+20%');

    writes[0].reject(new Error('offline'));
    await flush();
    assert.equal(writes.length, 2);
    assert.equal(getSyncRevision(), null, 'the queued update must keep sync suspended');
    focus();
    writes[1].resolve({ ...serverSettings, rate: '+20%' });
    await flush();
    reads[2].resolve(serverSettings);
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunxiNeural', 'a read started during the queued save stays stale');
    assert.notEqual(getSyncRevision(), null);
    focus();
    reads[3].resolve({ ...serverSettings, name: 'zh-CN-YunyangNeural', rate: '+20%' });
    await flush();
    assert.equal(store.getState().voiceName, 'zh-CN-YunyangNeural');
    assert.equal(writes.length, 2, 'hydration must not send an echo PUT');
  });
});

test('voice policy requests arrive in selection order and the final persisted policy stays fixed Edge', async () => {
  const client = await loadVoiceSettingsClient();
  const previousFetch = global.fetch;
  const firstResponse = deferred();
  const arrivals = [];
  let remote = { ...serverSettings, fallbackPolicy: 'edge-only' };
  global.fetch = async (url, init) => {
    assert.equal(url, '/api/settings/voice');
    assert.equal(init.method, 'PUT');
    const patch = JSON.parse(init.body);
    arrivals.push(patch.fallbackPolicy);
    if (arrivals.length === 1) await firstResponse.promise;
    remote = { ...remote, ...patch };
    return Response.json(remote);
  };
  try {
    await withVoiceSync(async ({ store, reads, poll, getSyncRevision }) => {
      reads[0].resolve(remote);
      await flush();
      store.getState().setVoiceFallbackPolicy('allow-browser');
      store.getState().setVoiceFallbackPolicy('edge-only');
      assert.equal(getSyncRevision(), null, 'queued saves count before their transport starts');
      await flush();
      assert.deepEqual(arrivals, ['allow-browser'], 'a slow earlier request must hold back the later request');
      poll();
      reads[1].resolve({ ...remote, fallbackPolicy: 'allow-browser' });
      await flush();
      assert.equal(store.getState().voiceFallbackPolicy, 'edge-only');
      firstResponse.resolve();
      await flush();
      assert.deepEqual(arrivals, ['allow-browser', 'edge-only']);
      assert.equal(remote.fallbackPolicy, 'edge-only');
      assert.notEqual(getSyncRevision(), null);
      poll();
      reads[2].resolve(remote);
      await flush();
      assert.equal(store.getState().voiceFallbackPolicy, 'edge-only');
      assert.equal(localStorage.getItem('axr-voice-fallback-policy'), 'edge-only');
    }, client.saveVoiceSettings);
  } finally {
    firstResponse.resolve();
    await flush();
    global.fetch = previousFetch;
  }
});

for (const stalled of ['headers', 'success-body', 'error-body']) {
  test(`voice settings save deadline covers stalled ${stalled} even when fetch ignores abort`, async (t) => {
    const client = await loadVoiceSettingsClient();
    const previousFetch = global.fetch;
    const hung = deferred();
    let signal;
    global.fetch = (_url, init) => {
      signal = init.signal;
      if (stalled === 'headers') return hung.promise;
      return Promise.resolve({
        ok: stalled === 'success-body',
        statusText: 'Service Unavailable',
        json: () => hung.promise,
      });
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = client.saveVoiceSettings({ fallbackPolicy: 'allow-browser' });
    let outcome = 'pending';
    pending.then(
      (settings) => {
        outcome = settings;
      },
      (error) => {
        outcome = error;
      }
    );
    try {
      await flush();
      t.mock.timers.tick(7_999);
      await flush();
      assert.equal(outcome, 'pending');
      assert.equal(signal?.aborted ?? false, false);
      t.mock.timers.tick(1);
      await flush();
      assert.ok(outcome instanceof Error, 'the caller must reject at 8s without cooperation from the transport');
      assert.match(outcome.message, /timed out|超时/);
      assert.equal(signal.aborted, true);
      const timeoutError = outcome;
      hung.resolve(stalled === 'headers' ? Response.json(serverSettings) : serverSettings);
      await flush();
      assert.equal(outcome, timeoutError, 'a late response must not change the timed-out result');
    } finally {
      hung.resolve(stalled === 'headers' ? Response.json(serverSettings) : serverSettings);
      await pending.catch(() => {});
      global.fetch = previousFetch;
    }
  });
}

for (const outcome of ['success', 'http-error', 'network-error', 'json-error']) {
  test(`voice settings ${outcome} keeps its result and clears the save deadline`, async (t) => {
    const client = await loadVoiceSettingsClient();
    const previousFetch = global.fetch;
    const expected = { ...serverSettings, fallbackPolicy: 'edge-only' };
    const networkError = new Error('offline');
    const jsonError = new SyntaxError('invalid JSON');
    let signal;
    global.fetch = async (_url, init) => {
      signal = init.signal;
      if (outcome === 'network-error') throw networkError;
      if (outcome === 'http-error') return Response.json({ error: 'disk unavailable' }, { status: 500 });
      if (outcome === 'json-error') return { ok: true, json: () => Promise.reject(jsonError) };
      return Response.json(expected);
    };
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const pending = client.saveVoiceSettings({ fallbackPolicy: 'edge-only' });
      if (outcome === 'success') assert.deepEqual(await pending, expected);
      else
        await assert.rejects(
          pending,
          outcome === 'http-error' ? /disk unavailable/ : outcome === 'network-error' ? networkError : jsonError
        );
      t.mock.timers.tick(8_000);
      await flush();
      assert.equal(signal.aborted, false, 'a completed save must not be aborted by a leftover deadline');
    } finally {
      global.fetch = previousFetch;
    }
  });
}

test('the save deadline does not change voice settings GET behavior', async (t) => {
  const client = await loadVoiceSettingsClient();
  const previousFetch = global.fetch;
  const response = deferred();
  let init;
  global.fetch = (_url, options) => {
    init = options;
    return response.promise;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = client.getVoiceSettings();
  let settled = false;
  pending.then(() => {
    settled = true;
  });
  try {
    t.mock.timers.tick(8_000);
    await flush();
    assert.equal(settled, false);
    assert.equal(init?.signal, undefined);
    response.resolve(Response.json(serverSettings));
    assert.deepEqual(await pending, serverSettings);
  } finally {
    response.resolve(Response.json(serverSettings));
    await pending;
    global.fetch = previousFetch;
  }
});

for (const stalled of ['headers', 'body']) {
  test(`a stuck save ${stalled} times out, releases the next policy write and restores sync`, async (t) => {
    const client = await loadVoiceSettingsClient();
    const previousFetch = global.fetch;
    const previousCustomEvent = global.CustomEvent;
    const hung = deferred();
    const nextResponse = deferred();
    const signals = [];
    const arrivals = [];
    const notices = [];
    let remote = { ...serverSettings, fallbackPolicy: 'edge-only' };
    global.CustomEvent = class {
      constructor(type, options) {
        this.type = type;
        this.detail = options.detail;
      }
    };
    global.fetch = (_url, init) => {
      signals.push(init.signal);
      const patch = JSON.parse(init.body);
      arrivals.push(patch.fallbackPolicy);
      if (arrivals.length === 1) {
        if (stalled === 'headers') return hung.promise;
        remote = { ...remote, ...patch };
        return Promise.resolve({ ok: true, json: () => hung.promise });
      }
      remote = { ...remote, ...patch };
      return nextResponse.promise;
    };
    try {
      await withVoiceSync(async ({ store, reads, poll, getSyncRevision }) => {
        window.dispatchEvent = (event) => notices.push(event.detail);
        reads[0].resolve(remote);
        await flush();
        t.mock.timers.enable({ apis: ['setTimeout'] });
        try {
          store.getState().setVoiceFallbackPolicy('allow-browser');
          store.getState().setVoiceFallbackPolicy('edge-only');
          await flush();
          assert.deepEqual(arrivals, ['allow-browser']);
          assert.equal(getSyncRevision(), null);
          poll(); // This GET must remain stale even after both saves settle.
          t.mock.timers.tick(7_999);
          await flush();
          assert.deepEqual(arrivals, ['allow-browser']);
          t.mock.timers.tick(1);
          await flush();
          assert.deepEqual(arrivals, ['allow-browser', 'edge-only']);
          assert.equal(signals[0].aborted, true);
          assert.equal(getSyncRevision(), null, 'the next queued save still suspends hydration');
          assert.equal(notices.length, 1);
          assert.equal(notices[0].kind, 'settings-failed');
          nextResponse.resolve(Response.json(remote));
          await flush();
          assert.notEqual(getSyncRevision(), null, 'the timeout and the queued save must both release their counts');
          assert.equal(remote.fallbackPolicy, 'edge-only');
          reads[1].resolve({ ...serverSettings, fallbackPolicy: 'allow-browser' });
          await flush();
          assert.equal(store.getState().voiceFallbackPolicy, 'edge-only');
          poll();
          reads[2].resolve({ ...remote, name: 'zh-CN-YunxiNeural' });
          await flush();
          assert.equal(
            store.getState().voiceName,
            'zh-CN-YunxiNeural',
            'a fresh poll must hydrate after the queue drains'
          );
          hung.resolve(stalled === 'headers' ? Response.json({ ...remote, fallbackPolicy: 'allow-browser' }) : remote);
          await flush();
          t.mock.timers.tick(8_000);
          await flush();
          assert.equal(signals[1].aborted, false, 'a successful save must clear its deadline');
          assert.equal(notices.length, 1, 'late completion must not report a second result');
          assert.deepEqual(arrivals, ['allow-browser', 'edge-only']);
          assert.equal(store.getState().voiceFallbackPolicy, 'edge-only');
        } finally {
          hung.resolve(stalled === 'headers' ? Response.json(remote) : remote);
          nextResponse.resolve(Response.json({ ...remote, fallbackPolicy: 'edge-only' }));
          await flush();
        }
      }, client.saveVoiceSettings);
    } finally {
      hung.resolve(stalled === 'headers' ? Response.json(remote) : remote);
      nextResponse.resolve(Response.json(remote));
      await flush();
      global.fetch = previousFetch;
      global.CustomEvent = previousCustomEvent;
    }
  });
}

for (const [setter, value, field, expected] of [
  ['setVoiceEnabled', false, 'voiceEnabled', false],
  ['setVoiceAuto', false, 'voiceAuto', false],
  ['setVoiceAuto', true, 'voiceAuto', true],
  ['setVoiceRate', '+20%', 'voiceRate', '+20%'],
  ['setVoicePitch', '-10Hz', 'voicePitch', '-10Hz'],
  ['setVoiceFallbackPolicy', 'allow-browser', 'voiceFallbackPolicy', 'allow-browser'],
]) {
  test(`${setter} invalidates a GET even after its save has finished`, async () => {
    await withVoiceSync(async ({ store, reads, writes }) => {
      const stale = { ...serverSettings, enabled: value === false, auto: value === false };
      store.getState().hydrateVoiceSettings(stale);
      store.getState()[setter](value);
      await flush();
      writes[0].resolve({ ...stale, ...writes[0].patch });
      await flush();
      reads[0].resolve(stale);
      await flush();
      assert.equal(store.getState()[field], expected);
      if (setter === 'setVoiceEnabled') assert.equal(store.getState().voiceAuto, false);
      if (setter === 'setVoiceAuto' && value) assert.equal(store.getState().voiceEnabled, true);
    });
  });
}

test('fallback policy defaults safely and synchronizes server changes without echo saves', async () => {
  await withVoiceSync(async ({ store, reads, writes }) => {
    assert.equal(store.getState().voiceFallbackPolicy, 'edge-only');
    reads[0].resolve({ ...serverSettings, fallbackPolicy: 'allow-browser' });
    await flush();
    assert.equal(store.getState().voiceFallbackPolicy, 'allow-browser');
    assert.equal(localStorage.getItem('axr-voice-fallback-policy'), 'allow-browser');
    assert.equal(writes.length, 0);
    store.getState().setVoiceFallbackPolicy('edge-only');
    await flush();
    assert.deepEqual(writes[0].patch, { fallbackPolicy: 'edge-only' });
    writes[0].resolve({ ...serverSettings, fallbackPolicy: 'edge-only' });
    await flush();
    store.getState().hydrateVoiceSettings(serverSettings);
    assert.equal(store.getState().voiceFallbackPolicy, 'edge-only');
  });
});

for (const failure of ['network', 'old-server']) {
  test(`${failure} policy persistence surfaces a notice instead of claiming the setting is shared`, async () => {
    const previousCustomEvent = global.CustomEvent;
    global.CustomEvent = class {
      constructor(type, options) {
        this.type = type;
        this.detail = options.detail;
      }
    };
    try {
      await withVoiceSync(async ({ store, writes, getSyncRevision }) => {
        const events = [];
        window.dispatchEvent = (event) => events.push(event);
        store.getState().setVoiceFallbackPolicy('allow-browser');
        await flush();
        if (failure === 'network') writes[0].reject(new Error('offline'));
        else writes[0].resolve(serverSettings);
        await flush();
        assert.equal(events.length, 1);
        assert.equal(events[0].type, 'agentxray:voice-notice');
        assert.equal(events[0].detail.kind, 'settings-failed');
        assert.match(events[0].detail.message, failure === 'network' ? /保存失败/ : /重启服务/);
        assert.notEqual(getSyncRevision(), null, 'failed acknowledgement must release the pending-save counter');
      });
    } finally {
      global.CustomEvent = previousCustomEvent;
    }
  });
}

test('voice notices reach the app toast outside settings and remove the listener on unmount', async () => {
  const restore = installBrowserGlobals();
  const notices = [];
  const listeners = new Map();
  let cleanup;
  window.addEventListener = (type, fn) => listeners.set(type, fn);
  window.removeEventListener = (type, fn) => {
    if (listeners.get(type) === fn) listeners.delete(type);
  };
  globalThis.__voiceNoticeEffect = (fn) => {
    cleanup = fn();
  };
  globalThis.__voiceNoticeToast = (kind, message, options) => notices.push({ kind, message, options });
  try {
    const hook = await loadBundle(path.join(root, 'frontend', 'src', 'hooks', 'useVoiceNotices.ts'), {
      react: 'exports.useEffect = (fn) => globalThis.__voiceNoticeEffect(fn);',
      sonner: `exports.toast = {
        warning: (message, options) => globalThis.__voiceNoticeToast('warning', message, options),
        error: (message, options) => globalThis.__voiceNoticeToast('error', message, options),
      };`,
    });
    hook.useVoiceNotices();
    const emit = listeners.get('agentxray:voice-notice');
    emit({ detail: { kind: 'fallback', message: '正在尝试系统语音，音色可能变化。' } });
    emit({ detail: { kind: 'edge-failed', message: 'Edge 播放失败。' } });
    assert.deepEqual(
      notices.map((notice) => notice.kind),
      ['warning', 'error']
    );
    assert.equal(notices[0].options.id, 'voice-fallback');
    emit({ detail: { kind: 'fallback' } });
    assert.equal(notices.length, 2);
    cleanup();
    assert.equal(listeners.has('agentxray:voice-notice'), false);
  } finally {
    cleanup?.();
    delete globalThis.__voiceNoticeEffect;
    delete globalThis.__voiceNoticeToast;
    restore();
  }
});

test('returning a local value to its original value still invalidates old GETs', async () => {
  await withVoiceSync(async ({ store, reads, writes }) => {
    store.getState().setVoiceName('zh-CN-YunxiNeural');
    store.getState().setVoiceName(serverSettings.name);
    await flush();
    writes[0].resolve({ ...serverSettings, ...writes[0].patch });
    await flush();
    writes[1].resolve({ ...serverSettings, ...writes[1].patch });
    await flush();
    reads[0].resolve({ ...serverSettings, name: 'zh-CN-YunyangNeural' });
    await flush();
    assert.equal(store.getState().voiceName, serverSettings.name);
  });
});

test('unmount discards pending GETs and removes the focus listener', async () => {
  await withVoiceSync(async ({ store, reads, listeners, unmount }) => {
    unmount();
    reads[0].resolve({ ...serverSettings, enabled: true, name: 'zh-CN-YunxiNeural' });
    await flush();
    assert.equal(store.getState().voiceEnabled, false);
    assert.equal(store.getState().voiceName, serverSettings.name);
    assert.equal(listeners.has('focus'), false);
  });
});

test('setVoiceAuto(true) sends enabled:true and auto:true to the server', async () => {
  const restore = installBrowserGlobals();
  const patches = [];
  globalThis.__voiceTestPatches = patches;
  try {
    const store = await loadBundle(path.join(root, 'frontend', 'src', 'store.ts'), {
      '@/api/client':
        'exports.saveVoiceSettings = (patch) => { globalThis.__voiceTestPatches.push(patch); return Promise.resolve(patch); };',
      '@/api/types': 'exports.PLATFORMS = ["codex"];',
      '@/demo/flag': 'exports.DEMO = false;',
      '@/lib/voice': 'exports.stopSpeaking = () => {};',
    });
    store.useAppStore.getState().setVoiceAuto(true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(patches, [{ enabled: true, auto: true }]);
    assert.equal(store.useAppStore.getState().voiceEnabled, true);
    assert.equal(store.useAppStore.getState().voiceAuto, true);
  } finally {
    delete globalThis.__voiceTestPatches;
    restore();
  }
});

test('voice settings sync exposes a warning when the server read fails', async () => {
  const restore = installBrowserGlobals();
  const previousWarn = console.warn;
  const warnings = [];
  let effect;
  globalThis.__voiceTestEffect = (fn) => {
    effect = fn;
  };
  let nextTimer = 1;
  const previousSetInterval = global.setInterval;
  const previousClearInterval = global.clearInterval;
  global.window.setInterval = () => nextTimer++;
  global.window.clearInterval = () => {};
  global.setInterval = () => nextTimer++;
  global.clearInterval = () => {};
  global.window.addEventListener = () => {};
  global.window.removeEventListener = () => {};
  console.warn = (...args) => warnings.push(args);
  try {
    const hook = await loadBundle(path.join(root, 'frontend', 'src', 'hooks', 'useVoiceSettingsSync.ts'), {
      react: 'exports.useEffect = (fn) => { globalThis.__voiceTestEffect(fn); };',
      '@/api/client': 'exports.getVoiceSettings = () => Promise.reject(new Error("private settings text"));',
      '@/store': `
        exports.getVoiceSettingsSyncRevision = () => 0;
        exports.useAppStore = { getState: () => ({ hydrateVoiceSettings: () => {} }) };
      `,
    });
    hook.useVoiceSettingsSync();
    effect();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(typeof effect, 'function');
    assert.equal(warnings.length, 1);
    assert.equal(warnings.flat().includes('private settings text'), false);
  } finally {
    delete globalThis.__voiceTestEffect;
    global.setInterval = previousSetInterval;
    global.clearInterval = previousClearInterval;
    console.warn = previousWarn;
    restore();
  }
});
