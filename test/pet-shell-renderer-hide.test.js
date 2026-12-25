// 桌面宠物壳 renderer 的**无头**冒烟测试：用假的 document/canvas/rAF 跑真实 pet.js。
//
// 目的：隐藏按钮（新功能）与「点宠物跳回」的**控制流**在纯 Node 下就能验证——
// 不必装 Electron、不必有人机环境。canvas 2D 上下文是 Proxy 打桩，像素内容不做断言，
// 只断言「点击命中 → 调了哪个 window.pet.*」。
//
// 覆盖：
//   · getInfo 后画布按 geom 尺寸初始化，帧循环不抛错
//   · 鼠标进入窗口 → 隐藏按钮淡入 → 请求可交互（setInteractive(true)）
//   · 点隐藏按钮 → toggleVisible(false)（且不再触发「跳回会话」）
//   · 点宠物本体 → openSession（回归：按钮不能把宠物本身的可点区吃掉）
//   · 收到 pet:visible(false) → 停掉 rAF；恢复可见 → 循环重启
//   · 语音按钮：淡入 → 命中 → 点一下切共享总开关（不触发「跳回会话」）
//   · 语音播放：收到 pet:voice-speak 才会出声，关着时一声不吭

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rendererDir = path.join(__dirname, '..', 'desktop', 'renderer');
const libDir = path.join(__dirname, '..', 'desktop', 'lib');

const loadLayout = () => require(path.join(libDir, 'bubble-layout.js'));

function makeCtx2d() {
  const ops = [];
  // 挂在 target 上：测试要用它断言「画了哪些路径」（同一次 beginPath 之后到下一次
  // beginPath 之前的 moveTo/lineTo 会被归成一条子路径）。
  const target = { __ops: ops };
  return new Proxy(target, {
    get(obj, prop) {
      if (prop in obj) return obj[prop];
      if (prop === 'measureText') return (text) => ({ width: String(text).length * 7 });
      return (...args) => {
        ops.push([prop, args, { fillStyle: obj.fillStyle, strokeStyle: obj.strokeStyle }]);
        return undefined;
      };
    },
    set(obj, prop, value) {
      obj[prop] = value;
      return true;
    },
  });
}

function createHarness(options = {}) {
  const calls = {
    utterances: [],
    toggleVisible: [],
    openSession: [],
    openWorkItem: [],
    setInteractive: [],
    setExpanded: [],
    drag: [],
    setVoice: [],
    playAudio: [],
    audioPauses: [],
    audioInstances: [],
    playbackAcks: [],
    spoken: [],
    errors: [],
    synthCancels: 0,
    getVoice: 0,
    images: [],
  };
  const ctx2d = makeCtx2d();
  const canvasListeners = {};
  const windowListeners = {};
  const rafQueue = [];
  let now = 0;

  const canvas = {
    width: 0,
    height: 0,
    style: {},
    getContext: () => ctx2d,
    addEventListener(type, fn) {
      (canvasListeners[type] ||= []).push(fn);
    },
  };

  let onStateCb = null;
  let onWorkItemsCb = null;
  let itemRevision = 0;
  let onVisibleCb = null;
  let onVoiceCb = null;
  let onVoiceSpeakCb = null;
  let onVoiceStopCb = null;

  const voiceListeners = [];
  const pet = {
    getInfo: async () =>
      options.getInfo
        ? options.getInfo()
        : {
            host: '127.0.0.1',
            port: 3800,
            geom: { w: 300, h: options.height || 128, cell: 6, petH: 128, bubbleBelow: options.bubbleBelow === true },
            grid: 16,
            states: ['idle', 'thinking', 'working', 'done', 'waiting_input', 'error'],
            skin: { manifest: null, frames: {}, source: 'builtin', name: null },
            debug: false,
            workItems: { revision: 0, items: [] },
          },
    getVoice: async () => {
      calls.getVoice += 1;
      if (options.getVoice) return options.getVoice();
      return { enabled: options.initialVoiceEnabled === true };
    },
    openSession: (payload) => {
      calls.openSession.push(payload);
      return Promise.resolve({ ok: true, detail: '已跳转' });
    },
    onWorkItems: (cb) => {
      onWorkItemsCb = cb;
      return () => {};
    },
    openWorkItem: (payload) => {
      calls.openWorkItem.push(payload);
      return Promise.resolve({ ok: true });
    },
    ignoreSession: () => Promise.resolve({ ok: true }),
    setInteractive: (value) => {
      calls.setInteractive.push(value);
      return Promise.resolve(true);
    },
    drag: (payload) => {
      calls.drag.push(payload);
      return Promise.resolve(true);
    },
    setExpanded: (value) => {
      calls.setExpanded.push(value);
      return Promise.resolve(true);
    },
    toggleVisible: (value) => {
      calls.toggleVisible.push(value);
      return Promise.resolve({ visible: false, userHidden: true });
    },
    onState: (cb) => {
      onStateCb = cb;
      return () => {};
    },
    onGeom: () => () => {},
    onDragCancel: () => () => {},
    onStatus: () => () => {},
    onFullscreen: () => () => {},
    onVisible: (cb) => {
      onVisibleCb = cb;
      return () => {};
    },
    onOpenResult: () => () => {},
    setVoice: (value) => {
      calls.setVoice.push(value);
      if (options.setVoice) return options.setVoice(value);
      return Promise.resolve({ enabled: value });
    },
    onVoice: (cb) => {
      onVoiceCb = cb;
      return () => {};
    },
    onVoiceSpeak: (cb) => {
      onVoiceSpeakCb = cb;
      return () => {};
    },
    onVoiceStop: (cb) => {
      onVoiceStopCb = cb;
      return () => {};
    },
    reportVoicePlayback: (payload) => {
      calls.playbackAcks.push({ ...payload, pauses: calls.audioPauses.length, cancels: calls.synthCancels });
      return Promise.resolve({ ok: true });
    },
  };

  // 渲染层只用 `new Audio(dataUrl)` + play()；这里记下播放了几次。
  class FakeAudio {
    constructor(src) {
      this.src = src;
      calls.audioInstances.push(this);
    }
    play() {
      calls.playAudio.push(this.src);
      if (options.deferAudioPlay) {
        return new Promise((resolve, reject) => {
          this.resolvePlay = resolve;
          this.rejectPlay = reject;
        });
      }
      if (options.audioPlayError) return Promise.reject(options.audioPlayError);
      return Promise.resolve();
    }
    pause() {
      calls.audioPauses.push(this.src);
    }
  }

  const synthVoices = options.voiceVoices || [
    { name: 'Tingting (Chinese (China mainland))', lang: 'zh-CN', localService: true },
    { name: 'Sandy (Chinese (China mainland))', lang: 'zh-CN', localService: true },
  ];

  const sandbox = {
    console: {
      ...console,
      error: (...args) => calls.errors.push(args),
    },
    document: { getElementById: () => canvas },
    performance: { now: () => now },
    devicePixelRatio: 2,
    innerWidth: 300,
    innerHeight: options.height || 128,
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    addEventListener(type, fn) {
      (windowListeners[type] ||= []).push(fn);
    },
    focus() {},
    pet,
    Image: class {
      constructor() {
        this.complete = !options.deferIcons;
        this.naturalWidth = options.brokenIcons ? 0 : 24;
        calls.images.push(this);
      }
    },
    Audio: FakeAudio,
    speechSynthesis: {
      cancel() {
        calls.synthCancels += 1;
      },
      // 音色枚举是异步的，真实实现里首次调用常返回空数组；这里给一组，
      // 顺便让「兜底也要挑音色」这条断言有东西可挑。
      getVoices() {
        return options.deferVoices ? [] : synthVoices;
      },
      addEventListener(type, fn) {
        if (type === 'voiceschanged') voiceListeners.push(fn);
      },
      removeEventListener(type, fn) {
        if (type !== 'voiceschanged') return;
        const index = voiceListeners.indexOf(fn);
        if (index >= 0) voiceListeners.splice(index, 1);
      },
      speak(utter) {
        if (options.speechError) throw options.speechError;
        calls.spoken.push(utter.text);
        calls.utterances.push(utter);
      },
    },
    SpeechSynthesisUtterance: class {
      constructor(text) {
        this.text = text;
      }
    },
    setTimeout,
    clearTimeout,
  };
  if (options.noSpeechSynthesis) sandbox.speechSynthesis = undefined;
  const context = vm.createContext(sandbox);
  vm.runInContext('globalThis.window = globalThis;', context);

  // 模拟主进程在 renderer 注册 pet:voice 前发送的启动状态：事件会丢失，
  // renderer 只能依靠后续 getVoice() 对账恢复本地开关。
  if (options.initialVoiceEvent) {
    onVoiceCb?.(options.initialVoiceEvent);
  }

  const load = (file) => {
    const code = fs.readFileSync(file, 'utf8');
    vm.runInContext(code, context, { filename: file });
  };
  // 与 renderer/index.html 完全一致的加载顺序。
  load(path.join(libDir, 'bubble-layout.js'));
  load(path.join(libDir, 'browser-voice.js'));
  load(path.join(libDir, 'pixel.js'));
  load(path.join(rendererDir, 'codex-pet.js'));
  load(path.join(rendererDir, 'sprite-render.js'));
  load(path.join(rendererDir, 'pet.js'));

  const step = (frames = 1) => {
    for (let i = 0; i < frames; i += 1) {
      now += 16;
      const cb = rafQueue.shift();
      if (!cb) return false;
      cb(now);
    }
    return true;
  };
  const emit = (type, event) => {
    for (const fn of windowListeners[type] || []) fn(event);
  };

  return {
    calls,
    canvas,
    canvasListeners,
    rafQueue,
    pet,
    step,
    emit,
    ctx2d,
    // 清空画布操作记录，便于断言「下一帧画了什么」。
    resetOps: () => {
      ctx2d.__ops.length = 0;
    },
    ops: () => ctx2d.__ops,
    movePointer: (x, y) => emit('mousemove', { clientX: x, clientY: y }),
    click: () => (canvasListeners.click || []).forEach((fn) => fn({ button: 0 })),
    pushState: (payload) => onStateCb?.(payload),
    pushItems: (items) => onWorkItemsCb?.({ revision: ++itemRevision, items }),
    pushItemSnapshot: (snapshot) => onWorkItemsCb?.(snapshot),
    pushVisible: (payload) => onVisibleCb?.(payload),
    pushVoice: (payload) => onVoiceCb?.(payload),
    pushSpeak: (payload) => onVoiceSpeakCb?.(payload),
    pushStop: (payload) => onVoiceStopCb?.(payload),
    releaseVoices: () => voiceListeners.splice(0).forEach((fn) => fn()),
    // 让 getInfo 的 promise 链先跑完（renderer 用它来初始化几何与首个 rAF）。
    flush: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

function bubbleItem(id, overrides = {}) {
  return {
    work_item_id: id,
    title: `title-${id}`,
    platform: 'codex',
    kind: 'unfinished_task',
    priority: 'medium',
    reason: '提示文字',
    ...overrides,
  };
}

function renderedText(h) {
  h.resetOps();
  h.step();
  return h
    .ops()
    .filter(([method]) => method === 'fillText')
    .map(([, args]) => args[0])
    .join('\n');
}

test('edge-only rejects absent audio and media failure with a visible notice alongside message cards', async () => {
  for (const fallbackPolicy of [undefined, 'invalid', 'edge-only']) {
    for (const mediaFailure of [false, true]) {
      const h = createHarness({
        initialVoiceEnabled: true,
        height: 430,
        audioPlayError: mediaFailure ? new Error('media blocked') : null,
      });
      await h.flush();
      h.pushState({ state: 'done', bubble: '原始结论。' });
      h.pushItems([bubbleItem('original', { reason: '原始结论。' })]);
      h.pushSpeak({
        text: '播报内容。',
        audio: mediaFailure ? 'test.mp3' : undefined,
        playbackToken: 'policy-token',
        fallbackPolicy,
      });
      await h.flush();
      assert.deepEqual(h.calls.spoken, [], 'the default policy must never use the system voice');
      assert.equal(h.calls.playbackAcks.at(-1)?.status, 'failed');
      const text = renderedText(h);
      assert.match(text, /Edge/);
      assert.match(text, /原始结论。/, 'the notice must preserve the message card');
    }
  }
});

test('allow-browser falls back on synthesis or media failure and visibly identifies the system voice', async () => {
  for (const mediaFailure of [false, true]) {
    const h = createHarness({
      initialVoiceEnabled: true,
      height: 430,
      audioPlayError: mediaFailure ? new Error('media blocked') : null,
    });
    await h.flush();
    h.pushState({ state: 'done', bubble: '原始结论。' });
    h.pushItems([bubbleItem('original', { reason: '原始结论。' })]);
    h.pushSpeak({
      text: '播报内容。',
      audio: mediaFailure ? 'test.mp3' : undefined,
      playbackToken: 'fallback',
      fallbackPolicy: 'allow-browser',
      voice: 'zh-CN-YunxiNeural',
      rate: '+10%',
      pitch: '-10Hz',
    });
    await h.flush();
    assert.deepEqual(h.calls.spoken, ['播报内容。'], 'the notice itself must never be spoken');
    assert.doesNotMatch(renderedText(h), /系统音色/, 'fallback notice waits for actual speech start');
    assert.match(renderedText(h), /原始结论。/);
    const utter = h.calls.utterances[0];
    assert.equal(utter.rate, 1.1);
    assert.equal(utter.pitch, 0.95);
    utter.onstart();
    assert.match(renderedText(h), /系统音色/);
    assert.equal(h.calls.playbackAcks.at(-1).engine, 'browser');
    utter.onend();
    assert.equal(h.calls.playbackAcks.at(-1).status, 'ended');
    assert.deepEqual(h.calls.setVoice, [], 'fallback must never change the selected Edge voice');
  }
});

test('system speech failure is visible and releases its token once', async () => {
  for (const failure of ['event', 'throw', 'unavailable']) {
    const h = createHarness({
      initialVoiceEnabled: true,
      height: 430,
      speechError: failure === 'throw' ? new Error('speech failed') : null,
      noSpeechSynthesis: failure === 'unavailable',
    });
    await h.flush();
    h.pushSpeak({ text: '系统失败。', playbackToken: 'failed', fallbackPolicy: 'allow-browser' });
    await h.flush();
    if (failure === 'event') {
      h.calls.utterances[0].onerror({ error: 'synthesis-failed' });
      h.calls.utterances[0].onerror({ error: 'synthesis-failed' });
    }
    assert.match(renderedText(h), /系统语音播放失败/);
    assert.doesNotMatch(renderedText(h), /系统音色/, 'failed speech must not announce a successful fallback');
    assert.deepEqual(
      h.calls.playbackAcks.map((ack) => ack.status),
      ['failed']
    );
  }
});

test('unstarted or cancelled browser speech cannot show a fallback notice through a late onstart', async () => {
  for (const outcome of ['stopped', 'disabled', 'superseded', 'ended']) {
    const h = createHarness({ initialVoiceEnabled: true, height: 430 });
    await h.flush();
    h.pushSpeak({ text: '尚未开始。', playbackToken: 'pending', fallbackPolicy: 'allow-browser' });
    await h.flush();
    assert.doesNotMatch(renderedText(h), /系统音色/, 'calling speak is not evidence that speech started');
    assert.equal(h.calls.playbackAcks.length, 0);
    const utter = h.calls.utterances[0];
    if (outcome === 'stopped') h.pushStop({ token: 'pending' });
    if (outcome === 'disabled') h.pushVoice({ enabled: false });
    if (outcome === 'superseded') {
      h.pushSpeak({ text: '新的 Edge 请求。', audio: 'new.mp3', playbackToken: 'new' });
    }
    if (outcome === 'ended') utter.onend();
    await h.flush();
    const ackCount = h.calls.playbackAcks.length;
    utter.onstart();
    assert.doesNotMatch(renderedText(h), /系统音色/);
    assert.equal(h.calls.playbackAcks.length, ackCount, 'late onstart must not report a cancelled request');
  }
});

test('cancelled media callbacks never show notices, log errors, or fallback under either policy', async () => {
  for (const fallbackPolicy of ['edge-only', 'allow-browser']) {
    const h = createHarness({ initialVoiceEnabled: true, height: 430, deferAudioPlay: true });
    await h.flush();
    h.pushSpeak({ text: '旧请求。', audio: 'old.mp3', playbackToken: 'old', fallbackPolicy });
    const old = h.calls.audioInstances[0];
    const lateError = old.onerror;
    h.pushStop({ token: 'old' });
    h.pushSpeak({ text: '新请求。', audio: 'new.mp3', playbackToken: 'new', fallbackPolicy });
    h.calls.audioInstances[1].resolvePlay();
    old.rejectPlay(new Error('late playback rejection'));
    lateError();
    await h.flush();
    assert.equal(renderedText(h), '');
    assert.deepEqual(h.calls.spoken, []);
    assert.deepEqual(h.calls.errors, []);
    assert.deepEqual(
      h.calls.playbackAcks.map((ack) => [ack.token, ack.status]),
      [
        ['old', 'cancelled'],
        ['new', 'started'],
      ]
    );
  }
});

test('cancelled browser enumeration and stale speech errors cannot replace notices', async () => {
  const h = createHarness({ initialVoiceEnabled: true, height: 430, deferVoices: true });
  await h.flush();
  h.pushSpeak({ text: '等待音色。', playbackToken: 'waiting', fallbackPolicy: 'allow-browser' });
  h.pushStop({ token: 'waiting' });
  h.releaseVoices();
  await h.flush();
  assert.equal(renderedText(h), '');
  assert.deepEqual(h.calls.spoken, []);

  const current = createHarness({ initialVoiceEnabled: true, height: 430 });
  await current.flush();
  current.pushSpeak({ text: '系统播报。', playbackToken: 'old', fallbackPolicy: 'allow-browser' });
  await current.flush();
  const utter = current.calls.utterances[0];
  current.pushStop({ token: 'old' });
  current.pushSpeak({ text: '当前 Edge。', audio: 'new.mp3', playbackToken: 'new' });
  utter.onerror({ error: 'synthesis-failed' });
  await current.flush();
  assert.equal(renderedText(current), '');
  assert.equal(current.calls.playbackAcks.filter((ack) => ack.status === 'failed').length, 0);
});

test('browser cancelled and interrupted errors are terminal cancellation without a failure notice', async () => {
  for (const error of ['canceled', 'interrupted']) {
    const h = createHarness({ initialVoiceEnabled: true, height: 430 });
    await h.flush();
    h.pushSpeak({ text: '取消的系统语音。', playbackToken: 'cancelled', fallbackPolicy: 'allow-browser' });
    await h.flush();
    h.calls.utterances[0].onerror({ error });
    assert.equal(renderedText(h), '');
    assert.equal(h.calls.playbackAcks.at(-1).status, 'cancelled');
  }
});

test('main synthesis notice is visible without voicing or replacing a message, and expires', async () => {
  const h = createHarness({ initialVoiceEnabled: true, height: 430 });
  await h.flush();
  h.pushState({ state: 'done', bubble: '原始结论。' });
  h.pushItems([bubbleItem('original', { reason: '原始结论。' })]);
  h.pushVoice({ enabled: true, notice: { kind: 'edge-unavailable' } });
  assert.match(renderedText(h), /Edge/);
  assert.match(renderedText(h), /原始结论。/);
  assert.deepEqual(h.calls.spoken, []);
  h.step(501);
  assert.doesNotMatch(renderedText(h), /Edge/);
  assert.match(renderedText(h), /原始结论。/);
  h.pushVoice({ enabled: false });
  h.pushVoice({ enabled: false, notice: { kind: 'edge-unavailable' } });
  assert.doesNotMatch(renderedText(h), /Edge/);
});

test('late old audio callbacks cannot acknowledge or interrupt the new token', async () => {
  const h = createHarness({ initialVoiceEnabled: true });
  await h.flush();
  h.pushSpeak({ text: 'old', audio: 'old.mp3', playbackToken: 'old-token' });
  await h.flush();
  const oldEnded = h.calls.audioInstances[0].onended;
  const oldError = h.calls.audioInstances[0].onerror;
  h.pushSpeak({ text: 'new', audio: 'new.mp3', playbackToken: 'new-token' });
  await h.flush();
  const before = h.calls.playbackAcks.length;
  oldEnded();
  oldError();
  await h.flush();
  assert.equal(h.calls.playbackAcks.length, before, 'old callbacks must not report a terminal ack for the new token');
  assert.deepEqual(h.calls.audioPauses, ['old.mp3']);
  assert.deepEqual(h.calls.spoken, []);
  h.calls.audioInstances[1].onended();
  assert.equal(h.calls.playbackAcks.at(-1).token, 'new-token');
  assert.equal(h.calls.playbackAcks.at(-1).status, 'ended');
});

test('token stop pauses audio and cancels speech before ack; stale stops cannot touch new audio', async () => {
  const h = createHarness({ initialVoiceEnabled: true });
  await h.flush();
  h.pushSpeak({ text: 'new', audio: 'new.mp3', playbackToken: 'new-token' });
  await h.flush();
  const lateEnded = h.calls.audioInstances[0].onended;
  const cancels = h.calls.synthCancels;
  h.pushStop({ token: 'old-token' });
  assert.equal(h.calls.synthCancels, cancels);
  assert.deepEqual(h.calls.audioPauses, []);
  h.pushStop({ token: 'new-token' });
  assert.deepEqual(h.calls.audioPauses, ['new.mp3']);
  const ack = h.calls.playbackAcks.at(-1);
  assert.equal(ack.token, 'new-token');
  assert.equal(ack.status, 'cancelled');
  assert.equal(ack.pauses, 1, 'audio must already be paused when cancellation is reported');
  assert.ok(ack.cancels > cancels, 'speech must already be cancelled when cancellation is reported');
  const count = h.calls.playbackAcks.length;
  lateEnded();
  h.pushStop({ token: 'new-token' });
  assert.equal(h.calls.playbackAcks.length, count);
});

test('token stop invalidates pending voice enumeration and late speech callbacks', async () => {
  const h = createHarness({ initialVoiceEnabled: true, deferVoices: true });
  await h.flush();
  h.pushSpeak({ text: 'pending', playbackToken: 'pending-token', fallbackPolicy: 'allow-browser' });
  h.pushStop({ token: 'pending-token' });
  h.releaseVoices();
  await h.flush();
  assert.deepEqual(h.calls.spoken, [], 'a stopped pending request must never start speaking');
  assert.equal(h.calls.playbackAcks.at(-1)?.status, 'cancelled');

  const h2 = createHarness({ initialVoiceEnabled: true });
  await h2.flush();
  h2.pushSpeak({ text: 'old', playbackToken: 'old-token', fallbackPolicy: 'allow-browser' });
  await h2.flush();
  const old = h2.calls.utterances[0];
  h2.pushSpeak({ text: 'new', playbackToken: 'new-token', fallbackPolicy: 'allow-browser' });
  await h2.flush();
  const before = h2.calls.playbackAcks.length;
  old.onstart();
  old.onend();
  old.onerror();
  assert.equal(h2.calls.playbackAcks.length, before, 'cancelled speech must not send late acks');
  h2.calls.utterances[1].onend();
  assert.equal(h2.calls.playbackAcks.at(-1).token, 'new-token');
  assert.equal(h2.calls.playbackAcks.at(-1).status, 'ended');
});

test('preload forwards only the token stop channel and supports unsubscribe', () => {
  const file = path.join(__dirname, '..', 'desktop', 'preload.js');
  const handlers = new Map();
  let bridge;
  const context = vm.createContext({
    require: () => ({
      contextBridge: { exposeInMainWorld: (_name, api) => (bridge = api) },
      ipcRenderer: {
        on: (channel, fn) => handlers.set(channel, fn),
        removeListener: (channel, fn) => {
          if (handlers.get(channel) === fn) handlers.delete(channel);
        },
      },
    }),
  });
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  assert.equal(typeof bridge.onVoiceStop, 'function');
  let stopped;
  const off = bridge.onVoiceStop((payload) => {
    stopped = payload;
  });
  handlers.get('pet:voice-stop')({}, { token: 'token-a' });
  assert.deepEqual(stopped, { token: 'token-a' });
  off();
  assert.equal(handlers.size, 0);
  let notice;
  const offNotice = bridge.onVoice((payload) => {
    notice = payload.notice;
  });
  handlers.get('pet:voice')({}, { enabled: true, notice: { kind: 'edge-unavailable' } });
  assert.deepEqual(notice, { kind: 'edge-unavailable' });
  offNotice();
  assert.equal(handlers.size, 0);
});

test('renderer 启动后按 geom 初始化画布，帧循环可跑且不抛错', async () => {
  const h = createHarness();
  await h.flush();
  assert.equal(h.canvas.width, 600, '300 × dpr(2)');
  assert.equal(h.canvas.height, 256);
  assert.ok(h.rafQueue.length >= 1, '启动后应排入首个 rAF');
  h.step(3); // 帧循环内部若有异常，这里会直接抛出来
});

test('隐藏按钮只在自身命中区内请求可交互（透明区仍然穿透）', async () => {
  const h = createHarness();
  await h.flush();

  // 窗口左上透明区：按钮会淡入，但不能因此把整个窗口变成可交互（那会挡住下层应用）。
  h.movePointer(20, 20);
  h.step(6);
  assert.ok(!h.calls.setInteractive.includes(true), '透明区域不应请求可交互');

  // 移到隐藏按钮中心：必须请求可交互，否则按钮点不到。
  const center = loadLayout().hideButtonCenter({ width: 300, height: 128, petHeight: 128 });
  h.movePointer(center.x, center.y);
  h.step(6); // 0.18/帧 → 6 帧后超过命中阈值
  assert.equal(h.calls.setInteractive.at(-1), true, '悬停隐藏按钮时应请求可交互');
});

test('点隐藏按钮 → toggleVisible(false)，且不触发「跳回会话」', async () => {
  const h = createHarness();
  await h.flush();
  h.pushState({ state: 'working', platform: 'codex', sessionId: 's1', bubble: '工作中', activeCount: 1, sessions: [] });
  const center = loadLayout().hideButtonCenter({ width: 300, height: 128, petHeight: 128 });
  h.movePointer(center.x, center.y);
  h.step(6);
  h.click();
  assert.deepEqual(h.calls.toggleVisible, [false]);
  assert.deepEqual(h.calls.openSession, [], '隐藏按钮不能穿透成「打开会话」');
});

test('点宠物本体仍然跳回会话（隐藏按钮没有吃掉宠物可点区）', async () => {
  const h = createHarness();
  await h.flush();
  h.pushState({ state: 'working', platform: 'codex', sessionId: 's1', bubble: '工作中', activeCount: 1, sessions: [] });
  h.movePointer(150, 70); // 宠物身体中间
  h.step(6);
  h.click();
  assert.equal(h.calls.openSession.length, 1);
  assert.equal(h.calls.openSession[0].sessionId, 's1');
  assert.deepEqual(h.calls.toggleVisible, [], '点身体不该收起宠物');
});

test('收起后停掉 rAF 循环，恢复可见后重新启动', async () => {
  const h = createHarness();
  await h.flush();
  h.step(2);
  h.pushVisible({ visible: false, reason: 'user' });
  // 已排队的那一帧会立刻返回且不再续排
  while (h.rafQueue.length) h.step(1);
  assert.equal(h.rafQueue.length, 0, '收起后不应再有动画帧');
  h.pushVisible({ visible: true, reason: 'user' });
  assert.equal(h.rafQueue.length, 1, '恢复可见应重启循环');
  h.step(2);
  assert.equal(h.rafQueue.length, 1, '循环保持单条链，不叠加');
});

test('点语音按钮 → setVoice(取反)，且不触发「跳回会话」', async () => {
  const h = createHarness();
  await h.flush();
  h.pushState({ state: 'working', platform: 'codex', sessionId: 's1', bubble: '工作中', activeCount: 1, sessions: [] });

  // 位置由布局模块统一给出，避免测试里手抄坐标后与实现漂移。
  const center = loadLayout().voiceButtonCenter({ width: 300, petHeight: 128, height: 128 });
  h.movePointer(center.x, center.y);
  h.step(6);
  assert.equal(h.calls.setInteractive.at(-1), true, '悬停语音按钮时应请求可交互');

  h.click();
  assert.deepEqual(h.calls.setVoice, [true], '关闭状态点一下应开启');
  assert.deepEqual(h.calls.openSession, [], '语音按钮不能吃掉点击去跳回会话');

  // 保存结束后，第二下基于已同步的状态取反。
  await h.flush();
  h.movePointer(center.x, center.y);
  h.step(2);
  h.click();
  assert.deepEqual(h.calls.setVoice, [true, false], '再点一下应关闭');
});

test('语音播放：关着时不吭声，开启后 mp3 优先、无 mp3 用 speechSynthesis 兜底', async () => {
  const h = createHarness();
  await h.flush();

  h.pushSpeak({ text: '开始干活了', audio: 'data:audio/mpeg;base64,AAA' });
  assert.equal(h.calls.playAudio.length, 0, '默认关闭时不应播放');

  h.pushVoice({ enabled: true });
  h.pushSpeak({ text: '开始干活了', audio: 'data:audio/mpeg;base64,AAA' });
  assert.equal(h.calls.playAudio.length, 1, '开启后应播放主进程合成的 mp3');

  h.pushSpeak({ text: '搞定了', rate: '+10%', pitch: '-10Hz', fallbackPolicy: 'allow-browser' });
  // 兜底路径现在是异步的（要等一次音色枚举），让 promise 链跑完再断言。
  await h.flush();
  await h.flush();
  assert.deepEqual(h.calls.spoken, ['搞定了'], '没有音频时退回浏览器合成');
  const utter = h.calls.utterances[0];
  assert.match(utter.voice?.name || '', /Sandy/, '兜底必须挑音色，不能交给系统默认的 Tingting');
  assert.equal(utter.lang, 'zh-CN', 'lang 跟着选中音色走');
  assert.equal(utter.rate, 1.1, '语速按 +10% 换算');
  assert.equal(utter.pitch, 0.95, '语调按 -10Hz 换算');

  h.pushVoice({ enabled: false });
  h.pushSpeak({ text: '不该出声', audio: 'data:audio/mpeg;base64,BBB' });
  assert.equal(h.calls.playAudio.length, 1, '关掉后立刻静音');
  assert.deepEqual(h.calls.spoken, ['搞定了']);
});

test('renderer 启动从 getVoice 对账，且后续 pet:voice 仍能停止播放', async () => {
  const h = createHarness({
    initialVoiceEnabled: true,
    initialVoiceEvent: { enabled: true },
  });
  await h.flush();
  await h.flush();

  assert.equal(h.calls.getVoice, 1, '启动后应读取主进程当前语音开关');
  h.pushSpeak({ text: '启动时应可播放', audio: 'data:audio/mpeg;base64,AAA' });
  assert.equal(h.calls.playAudio.length, 1, '漏掉初始 pet:voice 后仍应能播放');

  h.pushVoice({ enabled: false });
  assert.deepEqual(h.calls.audioPauses, ['data:audio/mpeg;base64,AAA']);
  h.pushSpeak({ text: '关闭后不应播放', audio: 'data:audio/mpeg;base64,BBB' });
  assert.equal(h.calls.playAudio.length, 1);
  h.pushVoice({ enabled: true });
  h.pushSpeak({ text: '重新开启后播放', audio: 'data:audio/mpeg;base64,CCC' });
  assert.equal(h.calls.playAudio.length, 2);
});

test('初始化读取的旧结果不能覆盖读取期间的 pet:voice 推送', async () => {
  for (const enabled of [false, true]) {
    let resolveVoice;
    const pending = new Promise((resolve) => {
      resolveVoice = resolve;
    });
    const h = createHarness({ getVoice: () => pending });
    await h.flush();
    assert.equal(h.calls.getVoice, 1);

    h.pushVoice({ enabled });
    resolveVoice({ enabled: !enabled });
    await h.flush();
    h.pushSpeak({ text: '以最新推送为准', audio: 'data:audio/mpeg;base64,AAA' });
    assert.equal(h.calls.playAudio.length, enabled ? 1 : 0);
  }
});

test('初始化读取失败不影响启动和后续语音开关推送', async () => {
  const h = createHarness({
    getVoice: () => Promise.reject(new Error('voice settings unavailable')),
  });
  await h.flush();
  assert.equal(h.calls.getVoice, 1);
  assert.ok(h.rafQueue.length >= 1);
  h.pushSpeak({ text: '默认静音', audio: 'data:audio/mpeg;base64,AAA' });
  assert.equal(h.calls.playAudio.length, 0);
  h.pushVoice({ enabled: true });
  h.pushSpeak({ text: '开启后播放', audio: 'data:audio/mpeg;base64,BBB' });
  assert.equal(h.calls.playAudio.length, 1);
  h.pushVoice({ enabled: false });
  assert.deepEqual(h.calls.audioPauses, ['data:audio/mpeg;base64,BBB']);
});

test('CSP 允许桌宠实际音频媒体源', () => {
  const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  assert.match(html, /media-src\s+[^;]*\bdata:/);
  assert.match(html, /media-src\s+[^;]*\bblob:/);
  assert.match(html, /media-src\s+[^;]*\bfile:/);
});

test('关闭语音立即暂停当前 mp3，并取消待执行的浏览器 fallback', async () => {
  const h = createHarness({ deferVoices: true });
  await h.flush();
  h.pushVoice({ enabled: true });
  h.pushSpeak({ text: '旧文本', fallbackPolicy: 'allow-browser' });
  h.pushVoice({ enabled: false });
  h.releaseVoices();
  await h.flush();
  assert.deepEqual(h.calls.audioPauses, [], '没有 mp3 时不应留下可播放音频');
  assert.deepEqual(h.calls.spoken, [], '关闭后旧的异步 fallback 不应出声');

  const h2 = createHarness();
  await h2.flush();
  h2.pushVoice({ enabled: true });
  h2.pushSpeak({ text: '正在播放', audio: 'data:audio/mpeg;base64,AAA' });
  h2.pushVoice({ enabled: false });
  assert.deepEqual(h2.calls.audioPauses, ['data:audio/mpeg;base64,AAA']);
});

test('旧的异步 fallback 请求不能越过新请求播放', async () => {
  const h = createHarness({ deferVoices: true });
  await h.flush();
  h.pushVoice({ enabled: true });
  h.pushSpeak({ text: '旧文本', fallbackPolicy: 'allow-browser' });
  h.pushSpeak({ text: '新文本', fallbackPolicy: 'allow-browser' });
  h.releaseVoices();
  await h.flush();
  assert.deepEqual(h.calls.spoken, ['新文本']);
});

test('Audio.play 失败时写可见错误日志，但不写入播报文本或音频 URL', async () => {
  const h = createHarness({ audioPlayError: new DOMException('blocked', 'NotAllowedError') });
  await h.flush();
  h.pushVoice({ enabled: true });
  h.pushSpeak({ text: '绝不能进日志', audio: 'data:audio/mpeg;base64,SECRET', fallbackPolicy: 'allow-browser' });
  await h.flush();
  assert.equal(h.calls.errors.length, 1);
  const logged = JSON.stringify(h.calls.errors[0]);
  assert.match(logged, /Audio\.play/);
  assert.doesNotMatch(logged, /绝不能进日志|SECRET|data:audio/);
  assert.deepEqual(h.calls.spoken, ['绝不能进日志'], '当前请求仍应允许 fallback');
});

test('主进程异步合成响应具备失效保护', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
  assert.match(main, /voiceSpeakGeneration/);
  assert.match(main, /generation\s*!==\s*voiceSpeakGeneration/);
});

test('语音按钮不需要悬停就能点到（总开关必须能被找到）', async () => {
  const h = createHarness();
  await h.flush();
  h.pushState({ state: 'working', platform: 'codex', sessionId: 's1', bubble: '工作中', activeCount: 1, sessions: [] });

  const center = loadLayout().voiceButtonCenter({ width: 300, petHeight: 128, height: 128 });
  h.movePointer(center.x, center.y);
  h.step(1); // 只跑一帧：淡入式按钮此时还没到命中阈值
  assert.equal(h.calls.setInteractive.at(-1), true, '首帧悬停就应请求可交互，而不是等淡入');

  h.click();
  assert.deepEqual(h.calls.setVoice, [true]);
});

test('指针在窗口外时语音按钮仍然画出来（常驻，不随悬停消失）', async () => {
  const h = createHarness();
  await h.flush();
  // 指针留在窗口外：隐藏按钮会淡出，语音按钮不应跟着消失。
  h.step(8);
  const center = loadLayout().voiceButtonCenter({ width: 300, petHeight: 128, height: 128 });
  // 命中区在帧循环里写入，只要这一帧画过就应存在；点它必须生效。
  h.movePointer(center.x, center.y);
  h.step(1);
  h.click();
  assert.deepEqual(h.calls.setVoice.length, 1, '语音按钮必须常驻可点');
});

function renderedIcons(h) {
  return h
    .ops()
    .filter(([op, args]) => op === 'drawImage' && args[0]?.src?.startsWith('icons/'))
    .map(([, args]) => args[0].src);
}

test('语音开启使用声波 SVG，不显示静音图标', async () => {
  const h = createHarness();
  await h.flush();
  h.pushVoice({ enabled: true });
  h.resetOps();
  h.step(1);
  assert.deepEqual(renderedIcons(h), ['icons/sound-on.svg']);
});

test('语音关闭使用静音 SVG，不显示声波图标', async () => {
  const h = createHarness();
  await h.flush();
  h.pushVoice({ enabled: false });
  h.resetOps();
  h.step(1);
  assert.deepEqual(renderedIcons(h), ['icons/sound-off.svg']);
});

test('SVG 图标只加载一次，两枚图标绘制在各自圆形背景中央', async () => {
  const h = createHarness();
  await h.flush();
  const geom = { width: 300, height: 128, petHeight: 128 };
  const hide = loadLayout().hideButtonCenter(geom);
  const voice = loadLayout().voiceButtonCenter(geom);
  h.movePointer(hide.x, hide.y);
  h.step(8);
  h.resetOps();
  h.step();
  assert.deepEqual(renderedIcons(h), ['icons/pet-hide.svg', 'icons/sound-off.svg']);
  for (const [name, center] of [
    ['pet-hide', hide],
    ['sound-off', voice],
  ]) {
    const draw = h.ops().find(([op, args]) => op === 'drawImage' && args[0]?.src === `icons/${name}.svg`);
    assert.deepEqual(draw[1].slice(1), [center.x - 10, center.y - 10, 20, 20]);
  }
  h.pushVoice({ enabled: true });
  h.step(20);
  assert.equal(h.calls.images.length, 3, '状态切换和逐帧绘制应复用图片');
  for (const image of h.calls.images) {
    assert.ok(fs.existsSync(path.join(rendererDir, image.src)), '实际 SVG 资源必须随 renderer 提供');
  }
});

test('SVG 未加载或加载失败时不绘制破损图片，控件仍可交互', async () => {
  for (const options of [{ deferIcons: true }, { brokenIcons: true }]) {
    const h = createHarness(options);
    await h.flush();
    const center = loadLayout().voiceButtonCenter({ width: 300, height: 128, petHeight: 128 });
    h.movePointer(center.x, center.y);
    h.step();
    assert.deepEqual(renderedIcons(h), []);
    h.click();
    assert.deepEqual(h.calls.setVoice, [true]);
    await h.flush();
    for (const image of h.calls.images) {
      image.complete = true;
      image.naturalWidth = 24;
    }
    h.resetOps();
    h.step();
    assert.ok(renderedIcons(h).includes('icons/sound-on.svg'), '资源就绪后的下一帧应绘制图标');
  }
});

test('气泡分别显示平台、状态、标题，长提示换成两行', async () => {
  const h = createHarness({ height: 562 });
  await h.flush();
  const bubble = '这是一条较长的提示文字，用来确认气泡能显示两行消息，并且平台名称不会挤占消息空间。';
  h.pushItems([bubbleItem('needs-input', { title: '需要确认下一步', reason: bubble })]);
  const text = renderedText(h);
  assert.match(text, /未完成 · codex\n中\n需要确认下一步\n/);
  const lines = text.split('\n').slice(3);
  assert.equal(lines.length, 3); // two message lines, then item-count badge
  assert.equal(lines.slice(0, 2).join(''), bubble);
});

test('圆形声音按钮不绘制文字，保存中阻止连点并显示悬停提示', async () => {
  let finish;
  const h = createHarness({
    setVoice: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await h.flush();
  assert.equal(renderedText(h), '');
  const rect = loadLayout().voiceControlRect({ width: 300, height: 128, petHeight: 128 });
  h.movePointer(rect.x + 10, rect.cy);
  h.step();
  h.click();
  assert.equal(renderedText(h), '');
  assert.equal(h.canvas.title, '正在保存声音设置');
  assert.equal(h.canvas.style.cursor, 'wait');
  h.click();
  assert.deepEqual(h.calls.setVoice, [true]);
  assert.deepEqual(h.calls.openSession, []);
  finish({ enabled: true });
  await h.flush();
  assert.equal(renderedText(h), '');
  assert.equal(h.canvas.title, '关闭声音播报');
});

test('隐藏和声音图标共用圆形彩色背景，悬停提示随指针更新', async () => {
  const h = createHarness();
  await h.flush();
  const layout = loadLayout();
  const geom = { width: 300, height: 128, petHeight: 128 };
  const hide = layout.hideButtonCenter(geom);
  const voice = layout.voiceButtonCenter(geom);
  h.movePointer(hide.x, hide.y);
  h.step(6);
  h.resetOps();
  h.step();
  const background = (center) => {
    const ops = h.ops();
    const index = ops.findIndex(
      ([method, args]) => method === 'arc' && args[0] === center.x && args[1] === center.y && args[2] === 14
    );
    assert.ok(index >= 0, '按钮背景应为半径14的圆形');
    return ops.slice(index).find(([method]) => method === 'fill')[2].fillStyle;
  };
  assert.equal(background(hide), '#d1fae5', '隐藏按钮悬停使用绿色背景');
  assert.equal(background(voice), '#f1f5f9', '静音按钮使用灰色背景');
  assert.equal(h.canvas.title, '隐藏宠物');
  h.pushVoice({ enabled: true });
  h.movePointer(20, 20);
  h.resetOps();
  h.step();
  assert.equal(background(hide), '#ecfdf5');
  assert.equal(background(voice), '#ecfdf5', '开启声音与隐藏按钮使用同一配色');
  assert.equal(h.canvas.title, '', '离开按钮后清除悬停提示');
});

test('四枚控件共用圆形底板，展开按钮悬停和边缘点击正常', async () => {
  for (const bubbleBelow of [false, true]) {
    const h = createHarness({ height: 562, bubbleBelow, initialVoiceEnabled: true });
    await h.flush();
    h.pushItems([bubbleItem('a'), bubbleItem('b')]);
    const layout = loadLayout();
    const geom = { width: 300, height: 562, petHeight: 128, bubbleBelow };
    const badge = layout.badgeCenter(geom);
    const expand = layout.expandButtonCenter({ badgeCenter: badge });
    h.movePointer(20, 20);
    h.step(8);
    h.resetOps();
    h.step();
    for (const center of [layout.hideButtonCenter(geom), layout.voiceButtonCenter(geom), badge, expand]) {
      const ops = h.ops();
      const index = ops.findIndex(
        ([method, args]) => method === 'arc' && args[0] === center.x && args[1] === center.y && args[2] === 14
      );
      assert.ok(index >= 0, '四枚控件均为直径 28px 的圆形');
      assert.equal(ops.slice(index).find(([method]) => method === 'fill')[2].fillStyle, '#ecfdf5');
      assert.equal(ops.slice(index).find(([method]) => method === 'stroke')[2].strokeStyle, '#6ee7b7');
    }
    // 点击新圆形的边缘，确保扩大后的视觉区域与命中区域同步。
    h.movePointer(expand.x + 13, expand.y);
    h.resetOps();
    h.step();
    assert.equal(h.canvas.title, '展开事项');
    assert.equal(h.canvas.style.cursor, 'pointer');
    assert.ok(h.ops().some(([method, , style]) => method === 'fill' && style.fillStyle === '#d1fae5'));
    h.click();
    h.step();
    assert.equal(h.canvas.title, '收起事项');
    h.click();
    h.step();
    assert.equal(h.canvas.title, '展开事项');
    assert.deepEqual(h.calls.openSession, []);
    assert.deepEqual(h.calls.openWorkItem, []);
  }
});

test('事项数字保留空态、上限和只读行为，展开控件仅在至少两项时显示', async () => {
  const h = createHarness({ height: 562 });
  await h.flush();
  const layout = loadLayout();
  const badge = layout.badgeCenter({ width: 300, height: 562, petHeight: 128 });
  const expand = layout.expandButtonCenter({ badgeCenter: badge });
  for (const count of [0, 1, 2, 12, 99, 100, 1, 0]) {
    h.pushItems(Array.from({ length: count }, (_, i) => bubbleItem(String(i))));
    h.movePointer(badge.x, badge.y);
    h.resetOps();
    h.step();
    const labels = h.ops().filter(([method, args]) => method === 'fillText' && args[1] === badge.x);
    assert.deepEqual(
      labels.map(([, args]) => args[0]),
      count ? [count > 99 ? '99+' : String(count)] : []
    );
    if (count) assert.equal(labels[0][2].fillStyle, '#047857');
    const hasExpand = h
      .ops()
      .some(([method, args]) => method === 'arc' && args[0] === expand.x && args[1] === expand.y);
    assert.equal(hasExpand, count >= 2);
    h.click();
    assert.deepEqual(h.calls.openWorkItem, [], '数字徽标保持只读');
    assert.deepEqual(h.calls.openSession, []);
  }
});

test('声音设置返回失败或请求拒绝时恢复原状态并提示重试', async () => {
  for (const failure of ['response', 'rejection']) {
    const h = createHarness({
      height: 562,
      setVoice: () =>
        failure === 'response'
          ? Promise.resolve({ enabled: false, error: 'unavailable' })
          : Promise.reject(new Error('offline')),
    });
    await h.flush();
    const rect = loadLayout().voiceControlRect({ width: 300, height: 562, petHeight: 128 });
    h.movePointer(rect.cx, rect.cy);
    h.step();
    h.click();
    await h.flush();
    const text = renderedText(h);
    assert.equal(h.canvas.title, '开启声音播报');
    assert.match(text, /声音设置未保存，请重试/);
    assert.doesNotMatch(text, /设置中/);
  }
});

test('保存期间新的共享状态不会被旧的请求响应覆盖', async () => {
  let finish;
  const h = createHarness({
    setVoice: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  await h.flush();
  const rect = loadLayout().voiceControlRect({ width: 300, height: 128, petHeight: 128 });
  h.movePointer(rect.cx, rect.cy);
  h.step();
  h.click();
  h.pushVoice({ enabled: false });
  finish({ enabled: true });
  await h.flush();
  assert.equal(renderedText(h), '');
});

test('点击关闭声音立即停止播放，无需等待保存完成', async () => {
  const h = createHarness({ initialVoiceEnabled: true, setVoice: () => new Promise(() => {}) });
  await h.flush();
  h.pushSpeak({ text: '正在播放', audio: 'playing.mp3', playbackToken: 'playing' });
  await h.flush();
  const rect = loadLayout().voiceControlRect({ width: 300, height: 128, petHeight: 128 });
  h.movePointer(rect.cx, rect.cy);
  h.step();
  h.click();
  assert.deepEqual(h.calls.audioPauses, ['playing.mp3']);
  assert.equal(h.calls.playbackAcks.at(-1).status, 'cancelled');
  assert.equal(renderedText(h), '');
  assert.equal(h.canvas.title, '正在保存声音设置');
});

test('向下叠层后台元信息可见且第一事项完整显示在最前', async () => {
  const h = createHarness({ height: 562, bubbleBelow: true });
  await h.flush();
  h.pushItems(['first', 'second', 'third'].map((id) => bubbleItem(id, { platform: id })));
  const text = renderedText(h);
  const metadata = h.ops().filter(([method, args]) => method === 'fillText' && args[0].startsWith('未完成 · '));
  assert.equal(metadata.length, 3);
  for (const [, args] of metadata.slice(0, 2)) {
    assert.ok(args[2] > 122 + loadLayout().BUBBLE_LAYOUT.cardHeight);
  }
  assert.match(text, /first/);
  assert.doesNotMatch(text, /title-second|title-third/);
});

test('较矮屏幕展开时减少可见卡片，卡片之间保留完整间距', async () => {
  for (const bubbleBelow of [false, true]) {
    const h = createHarness({ height: 480, bubbleBelow });
    await h.flush();
    const sessions = Array.from({ length: 5 }, (_, index) => ({
      platform: 'codex',
      platformLabel: 'Codex',
      sessionId: `s-${index}`,
      title: `会话${index}`,
      state: 'working',
      bubble: '提示文字',
    }));
    h.pushItems(sessions.map((session) => bubbleItem(session.sessionId, { title: session.title })));
    h.step();
    const center = loadLayout().expandButtonCenter({
      badgeCenter: loadLayout().badgeCenter({ width: 300, height: 480, petHeight: 128, bubbleBelow }),
    });
    h.movePointer(center.x, center.y);
    h.step();
    h.click();
    renderedText(h);
    const titles = h
      .ops()
      .filter(([method, args]) => method === 'fillText' && /^会话\d$/.test(args[0]))
      .map(([, args]) => args[2])
      .sort((a, b) => a - b);
    assert.equal(titles.length, 4);
    for (let index = 1; index < titles.length; index += 1) {
      assert.ok(titles[index] - titles[index - 1] >= 86, '卡片不可相互重叠');
    }
    assert.ok(titles[0] >= 0 && titles.at(-1) + 44 <= 480);
  }
});

test('idle pets show Attention items; empty snapshots clear height, count and stale hit areas', async () => {
  const h = createHarness({ height: 562 });
  await h.flush();
  h.pushState({ state: 'idle', sessions: [], activeCount: 0 });
  h.pushItems([bubbleItem('a'), bubbleItem('b')]);
  assert.match(renderedText(h), /title-a/);
  assert.equal(h.calls.setExpanded.at(-1), true);
  assert.ok(
    h.ops().some(([method]) => method === 'fillRect'),
    'idle sprite still draws'
  );
  h.pushItems([]);
  assert.equal(renderedText(h), '');
  assert.equal(h.calls.setExpanded.at(-1), false);
  h.pushState({
    state: 'working',
    platform: 'codex',
    sessionId: 'live',
    bubble: 'raw session must not appear',
    sessions: [{ title: 'raw' }],
    activeCount: 99,
  });
  assert.equal(renderedText(h), '', 'execution/session state cannot repopulate the authoritative empty item list');
});

test('highest endpoint item stays foreground in both directions; expanded cards follow endpoint top-down', async () => {
  for (const bubbleBelow of [false, true]) {
    const h = createHarness({ height: 562, bubbleBelow });
    await h.flush();
    const items = Array.from({ length: 7 }, (_, i) =>
      bubbleItem(`item-${i}`, { title: `事项${i}`, priority: i === 0 ? 'critical' : 'low' })
    );
    h.pushItems(items);
    const text = renderedText(h);
    assert.match(text, /事项0/);
    assert.doesNotMatch(text, /事项[1-6]/);
    assert.match(text, /紧急/);
    const center = loadLayout().expandButtonCenter({
      badgeCenter: loadLayout().badgeCenter({ width: 300, height: 562, petHeight: 128, bubbleBelow }),
    });
    h.movePointer(center.x, center.y);
    h.step();
    h.click();
    renderedText(h);
    const titles = h
      .ops()
      .filter(([method, args]) => method === 'fillText' && /^事项\d$/.test(args[0]))
      .map(([, args]) => ({ text: args[0], y: args[2] }))
      .sort((a, b) => a.y - b.y);
    assert.deepEqual(
      titles.map((t) => t.text),
      ['事项0', '事项1', '事项2', '事项3', '事项4']
    );
    assert.ok(titles.at(-1).y + 44 <= 562);
  }
});

test('cards with identical titles open the drawn Work Item id; reorder and archive clear stale targets', async () => {
  for (const bubbleBelow of [false, true]) {
    const h = createHarness({ height: 562, bubbleBelow });
    await h.flush();
    const items = [bubbleItem('a', { title: '相同标题' }), bubbleItem('b', { title: '相同标题' })];
    h.pushItems(items);
    renderedText(h);
    const titleLine = h.ops().find(([method, args]) => method === 'fillText' && args[0] === '相同标题');
    h.movePointer(titleLine[1][1] + 10, titleLine[1][2]);
    h.step();
    h.click();
    assert.equal(h.calls.openWorkItem.length, 0, 'collapsed click expands only');
    renderedText(h);
    const titleLines = h
      .ops()
      .filter(([method, args]) => method === 'fillText' && args[0] === '相同标题')
      .sort((a, b) => a[1][2] - b[1][2]);
    h.movePointer(30, titleLines[0][1][2]);
    h.step();
    h.click();
    assert.equal(h.calls.openWorkItem.at(-1).workItemId, 'a');
    h.pushItems([items[1], items[0]]);
    h.step();
    h.click();
    assert.equal(h.calls.openWorkItem.at(-1).workItemId, 'b');
    h.pushItems([]);
    const count = h.calls.openWorkItem.length;
    h.click();
    h.step();
    h.click();
    assert.equal(h.calls.openWorkItem.length, count, 'removed item never remains a card hit target');
  }
});

test('late startup snapshot and old pushes cannot replace newer item revision', async () => {
  let resolveInfo;
  const h = createHarness({
    height: 562,
    getInfo: () =>
      new Promise((resolve) => {
        resolveInfo = resolve;
      }),
  });
  h.pushItemSnapshot({ revision: 4, items: [bubbleItem('new')] });
  resolveInfo({ geom: { w: 300, h: 562, cell: 6, petH: 128 }, workItems: { revision: 2, items: [bubbleItem('old')] } });
  await h.flush();
  assert.match(renderedText(h), /title-new/);
  h.pushItemSnapshot({ revision: 3, items: [] });
  assert.match(renderedText(h), /title-new/);
});

test('removed card clicks before and after repaint never fall through to a live session', async () => {
  for (const bubbleBelow of [false, true]) {
    const h = createHarness({ height: 562, bubbleBelow });
    await h.flush();
    h.pushState({ state: 'working', platform: 'codex', sessionId: 'live' });
    h.pushItems([bubbleItem('removed')]);
    renderedText(h);
    const line = h.ops().find(([method, args]) => method === 'fillText' && args[0] === 'title-removed');
    h.movePointer(30, line[1][2]);
    h.pushItems([]);
    h.click();
    assert.deepEqual(h.calls.openSession, [], 'a snapshot invalidation clears the old card target immediately');
    h.step();
    h.click();
    assert.deepEqual(h.calls.openSession, [], 'transparent areas cannot open the live session');
    assert.deepEqual(h.calls.openWorkItem, []);
  }
});
