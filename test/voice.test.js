// Voice service unit tests: request validation, cache behaviour, serial queue,
// pruning and the "optional dependency is missing" degradation path.
// No network: every case injects its own `synthesize`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  AUDIO_MIME,
  DEFAULT_VOICE,
  MAX_PITCH,
  MAX_TEXT_CHARS,
  VoiceError,
  buildLocalizedSSML,
  cacheKey,
  createVoiceService,
  edgeAvailable,
  normalizePitch,
  normalizeRate,
  normalizeSpeakRequest,
  normalizeText,
  normalizeVoice,
  pruneCache,
} = require('../lib/voice');

function tmpCacheDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'axr-voice-'));
}

/** Deterministic stand-in for Edge TTS: bytes derived from the text. */
function fakeSynthesize(counter = { calls: 0 }) {
  const fn = async ({ text }) => {
    counter.calls += 1;
    return Buffer.from(`audio:${text}`);
  };
  fn.counter = counter;
  return fn;
}

function service(overrides = {}) {
  return createVoiceService({ cacheDir: tmpCacheDir(), synthesize: fakeSynthesize(), ...overrides });
}

test('normalizeText collapses whitespace, trims and clips', () => {
  assert.equal(normalizeText('  hello\n\n world  '), 'hello world');
  assert.equal(normalizeText(undefined), '');
  assert.equal(normalizeText(42), '');
  const long = 'a'.repeat(MAX_TEXT_CHARS + 50);
  assert.equal(normalizeText(long).length, MAX_TEXT_CHARS);
});

test('normalizeRate accepts ±N% and normalizes -0 to +0', () => {
  assert.equal(normalizeRate(undefined), '+0%');
  assert.equal(normalizeRate(''), '+0%');
  assert.equal(normalizeRate('-0%'), '+0%');
  assert.equal(normalizeRate('+25%'), '+25%');
  // A numeric rate is rounded and clamped into the ±range.
  assert.equal(normalizeRate(10), '+10%');
  assert.equal(normalizeRate(-10), '-10%');
  assert.equal(normalizeRate(500), '+100%');
  assert.equal(normalizeRate(-500), '-50%');
});

test('normalizeRate rejects shapes Edge TTS cannot express', () => {
  assert.throws(() => normalizeRate('fast'), VoiceError);
  assert.throws(() => normalizeRate('25'), VoiceError); // missing sign
  assert.throws(() => normalizeRate('+25'), VoiceError); // missing %
});

test('normalizeVoice defaults and rejects unknown voices', () => {
  assert.equal(normalizeVoice(undefined), DEFAULT_VOICE);
  assert.equal(normalizeVoice('en-US-GuyNeural'), 'en-US-GuyNeural');
  assert.throws(() => normalizeVoice('xx-NotAVoice'), VoiceError);
});

test('normalizeSpeakRequest requires text and fills defaults', () => {
  const req = normalizeSpeakRequest({ text: 'hi' });
  assert.deepEqual(req, { text: 'hi', voice: DEFAULT_VOICE, rate: '+0%', pitch: '+0Hz' });
  assert.throws(() => normalizeSpeakRequest({}), /text is required/);
  assert.throws(() => normalizeSpeakRequest({ text: '   ' }), /text is required/);
});

test('cacheKey is stable per (voice, rate, pitch, text) and differs when any of them changes', () => {
  const base = { voice: DEFAULT_VOICE, rate: '+0%', pitch: '+0Hz', text: 'hi' };
  assert.equal(cacheKey(base), cacheKey({ ...base }));
  assert.notEqual(cacheKey(base), cacheKey({ ...base, rate: '+10%' }));
  assert.notEqual(cacheKey(base), cacheKey({ ...base, text: 'hi!' }));
  // 语调漏进 key 会让「改了语调还是放旧的音」——这条断言就是防回归的那道闸。
  assert.notEqual(cacheKey(base), cacheKey({ ...base, pitch: '-10Hz' }));
});

test('normalizePitch accepts ±Hz, clamps to ±50Hz and rejects anything else', () => {
  assert.equal(normalizePitch('+0Hz'), '+0Hz');
  assert.equal(normalizePitch('-10Hz'), '-10Hz');
  assert.equal(normalizePitch('0Hz'), '+0Hz');
  assert.equal(normalizePitch(0), '+0Hz');
  assert.equal(normalizePitch(10), '+10Hz');
  assert.equal(normalizePitch(-10), '-10Hz');
  assert.equal(normalizePitch(undefined), '+0Hz');
  assert.equal(normalizePitch(`${MAX_PITCH + 40}Hz`), `+${MAX_PITCH}Hz`);
  assert.equal(normalizePitch(`-${MAX_PITCH + 40}Hz`), `-${MAX_PITCH}Hz`);
  for (const bad of ['10', '+10%', 'loud', '+10hz', '+1000Hz', {}]) {
    assert.throws(() => normalizePitch(bad), /pitch/i);
  }
});

test('normalizeSpeakRequest threads pitch through next to voice and rate', () => {
  const req = normalizeSpeakRequest({ text: ' hi ', rate: '+10%', pitch: '-10Hz' });
  assert.equal(req.text, 'hi');
  assert.equal(req.rate, '+10%');
  assert.equal(req.pitch, '-10Hz');
  // 省略时是中性值，不是 undefined——它会进 cacheKey。
  assert.equal(normalizeSpeakRequest({ text: 'hi' }).pitch, '+0Hz');
});

test('buildLocalizedSSML declares the voice locale and sends pitch to prosody', () => {
  const zh = buildLocalizedSSML({ text: '你好', voice: 'zh-CN-XiaoxiaoNeural', pitch: '-10Hz', rate: '+10%' });
  assert.match(zh, /xml:lang="zh-CN"/);
  assert.match(zh, /<prosody pitch="-10Hz" rate="\+10%">/);
  // 免费端点只接受 mstts 的 http 命名空间，https 会被判定为非法 SSML。
  assert.match(zh, /xmlns:mstts="http:\/\/www\.w3\.org\/2001\/mstts"/);
  assert.doesNotMatch(zh, /https:\/\/www\.w3\.org\/2001\/mstts/);
  assert.match(zh, />你好</);

  // 音色换了语言，声明的 locale 必须跟着换：写死 en-US 会让中文音色读错调。
  const en = buildLocalizedSSML({ text: 'hi', voice: 'en-US-AvaMultilingualNeural', pitch: '+0Hz', rate: '+0%' });
  assert.match(en, /xml:lang="en-US"/);

  // 文本里的 XML 元字符必须转义，否则 SSML 直接被拒。
  const escaped = buildLocalizedSSML({ text: 'a < b & c > d', voice: 'zh-CN-XiaoxiaoNeural' });
  assert.match(escaped, /a &lt; b &amp; c &gt; d/);
  assert.doesNotMatch(escaped, />a < b/);
});

test('speak returns audio and reports a miss, then a hit without re-synthesizing', async () => {
  const synthesize = fakeSynthesize();
  const svc = createVoiceService({ cacheDir: tmpCacheDir(), synthesize });

  const first = await svc.speak({ text: 'hello world' });
  assert.equal(first.ok, true);
  assert.equal(first.cached, false);
  assert.equal(first.contentType, AUDIO_MIME);
  assert.equal(first.audio.toString(), 'audio:hello world');

  const second = await svc.speak({ text: 'hello world' });
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(synthesize.counter.calls, 1);
});

test('speak caches per rate so the same text at two speeds is two files', async () => {
  const synthesize = fakeSynthesize();
  const svc = createVoiceService({ cacheDir: tmpCacheDir(), synthesize });

  await svc.speak({ text: 'hello', rate: '+0%' });
  await svc.speak({ text: 'hello', rate: '+20%' });
  assert.equal(synthesize.counter.calls, 2);
});

test('speak never leaves a .part file behind', async () => {
  const dir = tmpCacheDir();
  const svc = createVoiceService({ cacheDir: dir, synthesize: fakeSynthesize() });
  await svc.speak({ text: 'atomic' });
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.endsWith('.part')),
    []
  );
});

test('speak maps bad input to bad-request instead of throwing', async () => {
  const svc = service();
  const result = await svc.speak({ text: '' });
  assert.deepEqual(result.ok, false);
  assert.equal(result.reason, 'bad-request');
});

test('speak maps synthesis failures to generate-error and leaks no upstream detail', async () => {
  const svc = service({
    synthesize: async () => {
      throw new Error('EdgeTTS: Unexpected server response: 429 https://secret.example/token');
    },
  });
  const result = await svc.speak({ text: 'boom' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'generate-error');
  assert.equal(result.message.includes('secret.example'), false);
});

test('an empty buffer from the provider counts as a failure, not a silent success', async () => {
  const svc = service({ synthesize: async () => Buffer.alloc(0) });
  const result = await svc.speak({ text: 'empty' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'generate-error');
});

test('queue overflow is rejected with voice-busy before it waits', async () => {
  let release;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const svc = createVoiceService({
    cacheDir: tmpCacheDir(),
    maxQueue: 1,
    synthesize: async () => {
      entered();
      await gate;
      return Buffer.from('audio');
    },
  });

  const running = svc.speak({ text: 'first' });
  try {
    // Cache reads are asynchronous; wait until the first call owns the slot.
    await started;
    const rejected = await svc.speak({ text: 'second' });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'voice-busy');
  } finally {
    release();
    await running;
  }
  assert.equal((await running).ok, true);
});

test('synthesis is serial so a burst cannot open parallel sockets', async () => {
  const active = { now: 0, max: 0 };
  const svc = createVoiceService({
    cacheDir: tmpCacheDir(),
    maxQueue: 8,
    synthesize: async ({ text }) => {
      active.now += 1;
      active.max = Math.max(active.max, active.now);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active.now -= 1;
      return Buffer.from(`audio:${text}`);
    },
  });

  await Promise.all(['a', 'b', 'c'].map((text) => svc.speak({ text })));
  assert.equal(active.max, 1);
});

test('a queued request is dropped once it goes stale', async () => {
  let clock = 0;
  const svc = createVoiceService({
    cacheDir: tmpCacheDir(),
    maxQueue: 4,
    staleWaitMs: 10,
    now: () => clock,
    synthesize: async ({ text }) => {
      clock += 100; // each synthesis jumps the clock past staleWaitMs
      return Buffer.from(`audio:${text}`);
    },
  });

  // Both are queued at t=0; the first runs at once, the second arrives at the
  // queue after the clock moved on, so it is dropped rather than served late.
  const [first, second] = await Promise.all([svc.speak({ text: 'first' }), svc.speak({ text: 'second' })]);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'voice-busy');
});

test('pruneCache evicts oldest files first to stay under the caps', async () => {
  const dir = tmpCacheDir();
  for (let i = 0; i < 5; i += 1) {
    const file = path.join(dir, `f${i}.mp3`);
    fs.writeFileSync(file, Buffer.alloc(10));
    // Distinct mtimes so the ordering is deterministic.
    const at = new Date(Date.now() - (5 - i) * 1000);
    fs.utimesSync(file, at, at);
  }
  const removed = await pruneCache(dir, { maxFiles: 2, maxBytes: 1024 });
  assert.equal(removed, 3);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['f3.mp3', 'f4.mp3']);
});

test('pruneCache keeps everything when both caps are satisfied', async () => {
  const dir = tmpCacheDir();
  fs.writeFileSync(path.join(dir, 'only.mp3'), Buffer.from('x'));
  assert.equal(await pruneCache(dir, { maxFiles: 10, maxBytes: 1024 }), 0);
  assert.deepEqual(fs.readdirSync(dir), ['only.mp3']);
});

test('list() advertises the catalog and whether the server engine can run', async () => {
  const svc = service();
  const catalog = svc.list();
  assert.ok(catalog.voices.length > 0);
  assert.equal(catalog.defaultVoice, DEFAULT_VOICE);
  assert.equal(catalog.mime, AUDIO_MIME);
  assert.equal(catalog.maxChars, MAX_TEXT_CHARS);
  assert.equal(typeof catalog.engineAvailable, 'boolean');
  assert.ok(catalog.voices.some((voice) => voice.id === DEFAULT_VOICE));
});

test('a provider that cannot load degrades to generate-error instead of rejecting', async () => {
  // Mirrors what happens when the optional package is absent: the provider
  // throws, and speak() still resolves with a reason the client can fall back from.
  const svc = service({
    synthesize: async () => {
      throw new VoiceError('generate-error', '@andresaya/edge-tts is not installed');
    },
  });
  const result = await svc.speak({ text: 'hello' });
  assert.deepEqual({ ok: result.ok, reason: result.reason }, { ok: false, reason: 'generate-error' });
});

test('edgeAvailable reflects whether the optional package can be resolved', () => {
  const available = edgeAvailable();
  assert.equal(typeof available, 'boolean');
  // When it is absent, the catalog must say so — that flag is what tells the
  // client to use window.speechSynthesis instead of posting every message.
  if (!available) assert.equal(service().list().engineAvailable, false);
});
