const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const esbuild = require(path.join(__dirname, '..', 'frontend', 'node_modules', 'esbuild'));

const root = path.join(__dirname, '..');
const hookEntry = path.join(root, 'frontend', 'src', 'views', 'sessions', 'useSessionSse.ts');

async function loadHook() {
  const result = await esbuild.build({
    absWorkingDir: path.join(root, 'frontend'),
    bundle: true,
    entryPoints: [hookEntry],
    format: 'cjs',
    platform: 'node',
    plugins: [
      {
        name: 'frontend-sse-test-mocks',
        setup(build) {
          const mocks = {
            react: `
              exports.useEffect = (effect, deps) => globalThis.__sseTestRuntime.useEffect(effect, deps);
              exports.useRef = (value) => globalThis.__sseTestRuntime.useRef(value);
              exports.useState = (value) => globalThis.__sseTestRuntime.useState(value);
            `,
            '@tanstack/react-query': `
              exports.useQueryClient = () => globalThis.__sseTestRuntime.queryClient;
            `,
            '@/api/client': `
              exports.watchUrl = (options) => {
                const query = new URLSearchParams();
                for (const [key, value] of Object.entries(options)) {
                  if (value) query.set(key, value);
                }
                return '/api/watch?' + query.toString();
              };
            `,
            '@/demo/flag': 'exports.DEMO = false;',
            '@/lib/mergeDetail': `
              exports.messageMergeKey = (message, platform) =>
                platform + '|' + (message.id || [message.timestamp, message.role, message.toolCallId].join('|'));
            `,
            '@/lib/pure': `
              exports.getTextContent = (content) => (content || [])
                .filter((item) => item.type === 'text')
                .map((item) => item.text || '')
                .join('\\n\\n');
            `,
            '@/lib/voice': `
              exports.enqueueMessage = (text, options) => {
                globalThis.__sseVoiceCalls.push({ text, options });
                options.onConsumed?.(options.event?.messageIds || (options.event?.messageId ? [options.event.messageId] : undefined));
                return Promise.resolve(true);
              };
              exports.clearQueuedMessages = (scope) => {
                globalThis.__sseClearedScopes = globalThis.__sseClearedScopes || [];
                globalThis.__sseClearedScopes.push(scope);
              };
              exports.speakMessage = (text, options) => {
                globalThis.__sseLegacySpeakCalls.push({ text, options });
                return Promise.resolve();
              };
            `,
            '@/store': `
              exports.useAppStore = (selector) => selector(globalThis.__sseTestRuntime.store);
              exports.useSessionViewSelectors = () => {
                const state = globalThis.__sseTestRuntime.store;
                return {
                  platform: state.platform,
                  sessionId: state.selectedSessionId,
                  agent: state.selectedAgent,
                  settings: state.settings,
                };
              };
              exports.dirForPlatform = (settings, platform) => settings[platform + 'Dir'] || '';
            `,
          };

          for (const [specifier, contents] of Object.entries(mocks)) {
            const filter = new RegExp(`^${specifier.replace(/[.*+?^${}()|[\\]\\]/g, '\\\\$&')}$`);
            build.onResolve({ filter }, () => ({ path: specifier, namespace: 'sse-test-mock' }));
            build.onLoad({ filter, namespace: 'sse-test-mock' }, () => ({ contents, loader: 'js' }));
          }
        },
      },
    ],
    write: false,
  });
  const file = path.join(os.tmpdir(), `agentxray-sse-${process.pid}-${Date.now()}.cjs`);
  fs.writeFileSync(file, result.outputFiles[0].text);
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(result.outputFiles[0].text, file);
  return loaded.exports;
}

function makeMessage(id, text, role = 'assistant') {
  return {
    id,
    timestamp: `2026-11-17T00:00:0${id.slice(-1)}.000Z`,
    role,
    content: [{ type: 'text', text }],
    usage: null,
    model: null,
    provider: null,
    toolCallId: null,
    toolName: null,
    details: null,
    isError: false,
  };
}

function makeDetail(messages) {
  return { session: { id: 's1' }, messages };
}

function keyFor(queryKey) {
  return JSON.stringify(queryKey);
}

function makeQueryClient(entries) {
  const invalidations = [];
  return {
    invalidations,
    getQueryData(queryKey) {
      return entries.get(keyFor(queryKey));
    },
    setQueryData(queryKey, value) {
      entries.set(keyFor(queryKey), value);
    },
    invalidateQueries(options) {
      invalidations.push(options);
      return Promise.resolve();
    },
  };
}

function installEventSource() {
  const previous = global.EventSource;
  const instances = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.closed = false;
      this.listeners = new Map();
      instances.push(this);
    }

    addEventListener(name, listener) {
      const listeners = this.listeners.get(name) || [];
      listeners.push(listener);
      this.listeners.set(name, listeners);
    }

    close() {
      this.closed = true;
    }

    emit(name, data) {
      for (const listener of this.listeners.get(name) || []) {
        listener({ data: JSON.stringify(data) });
      }
    }
  }
  global.EventSource = FakeEventSource;
  return {
    instances,
    restore: () => {
      global.EventSource = previous;
    },
  };
}

function installFakeTimers() {
  const previousSetTimeout = global.setTimeout;
  const previousClearTimeout = global.clearTimeout;
  let nextId = 1;
  let now = 0;
  const timers = new Map();
  global.setTimeout = (callback, delay = 0) => {
    const id = nextId++;
    timers.set(id, { at: now + delay, callback });
    return id;
  };
  global.clearTimeout = (id) => timers.delete(id);
  return {
    runAll() {
      while (timers.size > 0) {
        const [id, timer] = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
        timers.delete(id);
        now = timer.at;
        timer.callback();
      }
    },
    pendingCount() {
      return timers.size;
    },
    restore() {
      global.setTimeout = previousSetTimeout;
      global.clearTimeout = previousClearTimeout;
    },
  };
}

function createRuntime(queryClient, initialStore, onNewMessages = () => {}) {
  const refs = [];
  const states = [];
  const effects = [];
  let cursor = 0;
  let hook;

  const runtime = {
    queryClient,
    store: initialStore,
    useRef(value) {
      const index = cursor++;
      if (!refs[index]) refs[index] = { current: value };
      return refs[index];
    },
    useState(value) {
      const index = cursor++;
      if (!states[index]) states[index] = [typeof value === 'function' ? value() : value, () => {}];
      return states[index];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = effects[index];
      const changed =
        !previous || deps.length !== previous.deps.length || deps.some((value, i) => value !== previous.deps[i]);
      if (!changed) return;
      previous?.cleanup?.();
      effects[index] = { deps, cleanup: effect() };
    },
    render() {
      cursor = 0;
      return hook.useSessionSse(onNewMessages);
    },
    unmount() {
      for (const entry of effects) entry?.cleanup?.();
    },
  };
  globalThis.__sseTestRuntime = runtime;
  return {
    mount(loadedHook) {
      hook = loadedHook;
      return runtime.render();
    },
    render: () => runtime.render(),
    unmount: () => runtime.unmount(),
  };
}

function makeStore(overrides = {}) {
  return {
    platform: 'codex',
    selectedSessionId: 's1',
    selectedAgent: 'agent-a',
    settings: {},
    autoRefresh: true,
    viewingChildAgent: null,
    voiceEnabled: true,
    voiceAuto: true,
    voiceName: 'voice-a',
    voiceRate: '+5%',
    voicePitch: '-2Hz',
    voiceFallbackPolicy: 'edge-only',
    ...overrides,
  };
}

function resetGlobals() {
  delete globalThis.__sseTestRuntime;
  delete globalThis.__sseVoiceCalls;
  delete globalThis.__sseLegacySpeakCalls;
}

for (const dimension of ['directory', 'agent']) {
  test(`SSE isolates identical session IDs across ${dimension} changes and ignores a closed stream`, async () => {
    const hook = await getHook();
    const eventSource = installEventSource();
    const clock = installFakeTimers();
    const firstKey = ['session', 'codex', 's1', 'agent-a', '/logs/a'];
    const secondKey =
      dimension === 'directory'
        ? ['session', 'codex', 's1', 'agent-a', '/logs/b']
        : ['session', 'codex', 's1', 'agent-b', '/logs/a'];
    const entries = new Map([
      [keyFor(firstKey), makeDetail([makeMessage('m1', 'first history')])],
      [keyFor(secondKey), makeDetail([makeMessage('m2', 'second history')])],
    ]);
    const queryClient = makeQueryClient(entries);
    const store = makeStore({ settings: { codexDir: '/logs/a' }, voiceEnabled: false });
    const notifications = [];
    const runtime = createRuntime(queryClient, store, (count) => notifications.push(count));
    try {
      runtime.mount(hook);
      eventSource.instances[0].emit('newMessages', { messages: [makeMessage('m3', 'first tail')] });
      if (dimension === 'directory') store.settings = { codexDir: '/logs/b' };
      else store.selectedAgent = 'agent-b';
      runtime.render();
      assert.equal(eventSource.instances[0].closed, true);
      const url = new URL(eventSource.instances[1].url, 'http://localhost');
      assert.equal(url.searchParams.get('dir'), secondKey[4]);
      assert.equal(url.searchParams.get('agent'), secondKey[3]);
      eventSource.instances[0].emit('newMessages', { messages: [makeMessage('m4', 'late old event')] });
      eventSource.instances[1].emit('newMessages', { messages: [makeMessage('m5', 'second tail')] });
      assert.deepEqual(
        queryClient.getQueryData(firstKey).messages.map((m) => m.id),
        ['m1', 'm3']
      );
      assert.deepEqual(
        queryClient.getQueryData(secondKey).messages.map((m) => m.id),
        ['m2', 'm5']
      );
      assert.deepEqual(notifications, [1, 1]);
    } finally {
      runtime.unmount();
      clock.restore();
      eventSource.restore();
      resetGlobals();
    }
  });
}

let hookModulePromise;
function getHook() {
  hookModulePromise ||= loadHook();
  return hookModulePromise;
}

test('does not read a historical assistant message already in the initial cache', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([
    [keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([makeMessage('m1', '历史消息')])],
  ]);
  const queryClient = makeQueryClient(entries);
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore());
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [makeMessage('m1', '历史消息')] });
    clock.runAll();
    assert.deepEqual(globalThis.__sseVoiceCalls, []);
    assert.deepEqual(globalThis.__sseLegacySpeakCalls, []);
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('reads an assistant message when polling adds it before the matching SSE event', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])]]);
  const queryClient = makeQueryClient(entries);
  const message = makeMessage('m2', '第一段\n\n第二段');
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore());
  try {
    runtime.mount(hook);
    queryClient.setQueryData(['session', 'codex', 's1', 'agent-a', ''], makeDetail([message]));
    eventSource.instances[0].emit('newMessages', { messages: [message] });
    clock.runAll();
    assert.equal(globalThis.__sseVoiceCalls.length, 1);
    assert.equal(globalThis.__sseLegacySpeakCalls.length, 0);
    assert.equal(globalThis.__sseVoiceCalls[0].text, '第一段。第二段');
    assert.deepEqual(globalThis.__sseVoiceCalls[0].options, {
      voice: 'voice-a',
      rate: '+5%',
      pitch: '-2Hz',
      fallbackPolicy: 'edge-only',
      scope: 'codex|agent-a|s1',
      priority: 10,
      onConsumed: globalThis.__sseVoiceCalls[0].options.onConsumed,
      event: {
        platform: 'codex',
        agent: 'agent-a',
        sessionId: 's1',
        messageId: 'm2',
        fragments: [{ messageId: 'm2', text: '第一段\n\n第二段', timestamp: message.timestamp }],
        timestamp: message.timestamp,
        text: '第一段\n\n第二段',
      },
    });
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('does not include connection-time assistant history when a later SSE message completes the turn', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const question = makeMessage('m1', '用户提问', 'user');
  const history = makeMessage('m2', '连接前的历史消息');
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([question, history])]]);
  const queryClient = makeQueryClient(entries);
  const fresh = makeMessage('m3', '连接后刚到的消息');
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore());
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [fresh] });
    clock.runAll();
    assert.deepEqual(
      globalThis.__sseVoiceCalls.map((call) => call.text),
      ['连接后刚到的消息']
    );
    assert.deepEqual(globalThis.__sseVoiceCalls[0].options.event.fragments, [
      { messageId: 'm3', text: '连接后刚到的消息', timestamp: fresh.timestamp },
    ]);
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('keeps assistant messages on their side of the latest user turn while polling and SSE overlap', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const queryKey = ['session', 'codex', 's1', 'agent-a', ''];
  const queryClient = makeQueryClient(new Map([[keyFor(queryKey), makeDetail([])]]));
  const earlier = makeMessage('m1', '上一回合尚未朗读');
  const question = makeMessage('m2', '下一回合提问', 'user');
  const latest = makeMessage('m3', '下一回合的回答');
  globalThis.__sseVoiceCalls = [];
  const runtime = createRuntime(queryClient, makeStore());
  try {
    runtime.mount(hook);
    const stream = eventSource.instances[0];
    stream.emit('newMessages', { messages: [earlier] });
    queryClient.setQueryData(queryKey, makeDetail([earlier, question, latest]));
    clock.runAll();
    assert.deepEqual(globalThis.__sseVoiceCalls, []);

    stream.emit('newMessages', { messages: [question, latest, latest] });
    clock.runAll();
    assert.deepEqual(
      globalThis.__sseVoiceCalls.map(({ options }) => options.event.messageId),
      ['m3']
    );
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('deduplicates repeated messages within one SSE batch and summarizes the batch once', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])]]);
  const queryClient = makeQueryClient(entries);
  const key = ['session', 'codex', 's1', 'agent-a', ''];
  queryClient.getQueryData(key).messagePage = { total: 5, start: 5, end: 5 };
  const first = makeMessage('m3', '第一条');
  const second = makeMessage('m4', '第二条');
  const counts = [];
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore(), (count) => counts.push(count));
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [first, first, second] });
    clock.runAll();
    assert.equal(queryClient.getQueryData(key).messagePage.loadedCount, 2);
    assert.deepEqual(counts, [2]);
    assert.deepEqual(
      globalThis.__sseVoiceCalls.map((call) => call.text),
      ['第一条。第二条']
    );
    assert.deepEqual(globalThis.__sseVoiceCalls[0].options.event, {
      platform: 'codex',
      agent: 'agent-a',
      sessionId: 's1',
      messageIds: ['m3', 'm4'],
      fragments: [
        { messageId: 'm3', text: '第一条', timestamp: first.timestamp },
        { messageId: 'm4', text: '第二条', timestamp: second.timestamp },
      ],
      timestamp: second.timestamp,
      text: '第一条\n\n第二条',
    });
    assert.equal(queryClient.getQueryData(['session', 'codex', 's1', 'agent-a', '']).messages.length, 2);
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('does not re-announce an earlier message when a later assistant fragment arrives', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])]]);
  const queryClient = makeQueryClient(entries);
  const first = makeMessage('m8', '第一段已完成。');
  const second = makeMessage('m9', '第二段已完成。');
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore());
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [first] });
    clock.runAll();
    await Promise.resolve();
    queryClient.setQueryData(['session', 'codex', 's1', 'agent-a', ''], makeDetail([first, second]));
    eventSource.instances[0].emit('newMessages', { messages: [second] });
    clock.runAll();
    await Promise.resolve();
    assert.deepEqual(
      globalThis.__sseVoiceCalls.map((call) => call.text),
      ['第一段已完成。', '第二段已完成。']
    );
    assert.deepEqual(globalThis.__sseVoiceCalls[1].options.event, {
      platform: 'codex',
      agent: 'agent-a',
      sessionId: 's1',
      messageId: 'm9',
      fragments: [{ messageId: 'm9', text: '第二段已完成。', timestamp: second.timestamp }],
      timestamp: second.timestamp,
      text: '第二段已完成。',
    });
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('drops queued voice messages when the auto-read switch closes before the burst flushes', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])]]);
  const queryClient = makeQueryClient(entries);
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const store = makeStore();
  const runtime = createRuntime(queryClient, store);
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [makeMessage('m5', '关闭后不应播')] });
    store.voiceEnabled = false;
    store.voiceAuto = false;
    runtime.render();
    clock.runAll();
    assert.deepEqual(globalThis.__sseVoiceCalls, []);
    assert.deepEqual(globalThis.__sseLegacySpeakCalls, []);
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('cleans a pending timer when switching sessions, entering child view, or disabling auto-refresh', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([
    [keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])],
    [keyFor(['session', 'codex', 's2', 'agent-a', '']), makeDetail([])],
  ]);
  const queryClient = makeQueryClient(entries);
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const store = makeStore();
  const runtime = createRuntime(queryClient, store);
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [makeMessage('m6', '旧会话')] });
    store.selectedSessionId = 's2';
    runtime.render();
    clock.runAll();
    assert.deepEqual(globalThis.__sseVoiceCalls, []);
    assert.equal(eventSource.instances[0].closed, true);

    eventSource.instances[1].emit('newMessages', { messages: [makeMessage('m7', '子会话前')] });
    store.viewingChildAgent = 'child-a';
    runtime.render();
    clock.runAll();
    assert.deepEqual(globalThis.__sseVoiceCalls, []);
    assert.equal(eventSource.instances[1].closed, true);

    store.viewingChildAgent = null;
    store.autoRefresh = false;
    runtime.render();
    assert.equal(eventSource.instances.length, 2);
    assert.equal(clock.pendingCount(), 0);
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('keeps child sessions outside the parent-only auto-read boundary', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])]]);
  const queryClient = makeQueryClient(entries);
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore({ viewingChildAgent: 'child-a' }));
  try {
    runtime.mount(hook);
    clock.runAll();
    assert.equal(eventSource.instances.length, 0);
    assert.deepEqual(globalThis.__sseVoiceCalls, []);
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('isolates voice queues and event metadata across concurrently mounted sessions', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([
    [keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])],
    [keyFor(['session', 'codex', 's2', 'agent-b', '']), makeDetail([])],
  ]);
  const queryClient = makeQueryClient(entries);
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const store = makeStore();
  const first = createRuntime(queryClient, store);
  first.mount(hook);
  store.selectedSessionId = 's2';
  store.selectedAgent = 'agent-b';
  const second = createRuntime(queryClient, store);
  try {
    second.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [makeMessage('m8', '会话一')] });
    eventSource.instances[1].emit('newMessages', { messages: [makeMessage('m8', '会话二')] });
    clock.runAll();
    assert.deepEqual(
      globalThis.__sseVoiceCalls.map((call) => [call.text, call.options.event.sessionId, call.options.event.agent]),
      [
        ['会话一', 's1', 'agent-a'],
        ['会话二', 's2', 'agent-b'],
      ]
    );
  } finally {
    first.unmount();
    second.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});

test('mixed ID-less and identified assistant fragments keep shared voice identities', async () => {
  const hook = await getHook();
  const eventSource = installEventSource();
  const clock = installFakeTimers();
  const entries = new Map([[keyFor(['session', 'codex', 's1', 'agent-a', '']), makeDetail([])]]);
  const queryClient = makeQueryClient(entries);
  const first = { ...makeMessage('m1', '匿名结果已完成。'), id: null };
  const second = makeMessage('known', '第二项已完成。');
  globalThis.__sseVoiceCalls = [];
  globalThis.__sseLegacySpeakCalls = [];
  const runtime = createRuntime(queryClient, makeStore());
  try {
    runtime.mount(hook);
    eventSource.instances[0].emit('newMessages', { messages: [first, second] });
    clock.runAll();
    const event = globalThis.__sseVoiceCalls[0].options.event;
    const anonymousId = require('../lib/voice-content').speechMessageId(first);
    assert.deepEqual(event.messageIds, [anonymousId, 'known']);
    assert.deepEqual(
      event.fragments.map((part) => part.messageId),
      [anonymousId, 'known']
    );
  } finally {
    runtime.unmount();
    clock.restore();
    eventSource.restore();
    resetGlobals();
  }
});
