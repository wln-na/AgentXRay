// Text-to-speech synthesis behind the voice-playback feature.
//
// The page speaks through two engines: this server-side one (Microsoft Edge
// neural voices via the optional `@andresaya/edge-tts` package) and, as a
// fallback, the browser's own `speechSynthesis`. The server stays optional on
// purpose — the package is imported lazily at synthesis time, so a machine
// without it still boots and the client silently degrades.
//
// Layering follows lib/pet-ignore.js: pure validators + a small stateful
// factory (`createVoiceService`) that the route mounts. Nothing here knows
// about express, and `synthesize` is injectable so tests never hit the network.

const crypto = require('node:crypto');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { clipSpeechText, MAX_SPEECH_CHARS } = require('./voice-content');

// Long messages would be minutes of audio nobody wants; the shared 280-char
// policy keeps a single announcement to roughly one short paragraph.
const MAX_TEXT_CHARS = MAX_SPEECH_CHARS;
// Concurrent synths are serialized; this caps how many waiters are allowed.
const MAX_QUEUE = 3;
// A queued request is dropped rather than served once the caller is long gone.
const DEFAULT_STALE_WAIT_MS = 25_000;
const EDGE_TIMEOUT_MS = 25_000;
const RATE_RE = /^[+-]\d{1,3}%$/;
const MIN_RATE = -50;
const MAX_RATE = 100;
// Edge takes pitch as a Hz offset from the voice's own baseline. ±50 Hz is
// already about ±4 semitones, well past "expressive" and into "chipmunk".
// 允许省略正号：手工改 voice.json 时写 `0Hz` 不该被判非法。
const PITCH_RE = /^[+-]?\d{1,3}Hz$/;
const MIN_PITCH = -50;
const MAX_PITCH = 50;
const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';
const CACHE_MAX_BYTES = 20 * 1024 * 1024;
const CACHE_MAX_FILES = 200;
const AUDIO_EXT = '.mp3';
const AUDIO_MIME = 'audio/mpeg';
const EDGE_PACKAGE = '@andresaya/edge-tts';

// Curated subset of Edge's neural voices. Keeping a fixed list means the voice
// picker works offline and never shows the 300+ voices that sound wrong in a
// Chinese-language UI.
//
// The Multilingual group is the notable addition: those voices read Chinese
// with a native-sounding prosody model instead of a zh-CN-specific one, and
// they were measured to sound markedly less flat than the zh-CN set while
// remaining clearly intelligible. They are listed first among the alternates
// because they are the practical answer to "听起来很僵硬".
const VOICES = [
  { id: 'zh-CN-XiaoxiaoNeural', name: '晓晓', locale: 'zh-CN', gender: 'female' },
  { id: 'zh-CN-XiaoyiNeural', name: '晓伊', locale: 'zh-CN', gender: 'female' },
  { id: 'zh-CN-YunxiNeural', name: '云希', locale: 'zh-CN', gender: 'male' },
  { id: 'zh-CN-YunyangNeural', name: '云扬', locale: 'zh-CN', gender: 'male' },
  { id: 'zh-CN-YunjianNeural', name: '云健', locale: 'zh-CN', gender: 'male' },
  { id: 'zh-CN-YunxiaNeural', name: '云夏', locale: 'zh-CN', gender: 'male' },
  { id: 'zh-CN-liaoning-XiaobeiNeural', name: '晓北（东北）', locale: 'zh-CN', gender: 'female' },
  { id: 'zh-CN-shaanxi-XiaoniNeural', name: '晓妮（陕西）', locale: 'zh-CN', gender: 'female' },
  { id: 'zh-HK-HiuMaanNeural', name: '曉曼（粤语）', locale: 'zh-HK', gender: 'female' },
  { id: 'zh-HK-HiuGaaiNeural', name: '曉佳（粤语）', locale: 'zh-HK', gender: 'female' },
  { id: 'zh-TW-HsiaoChenNeural', name: '曉臻（台湾）', locale: 'zh-TW', gender: 'female' },
  { id: 'zh-TW-YunJheNeural', name: '雲哲（台湾）', locale: 'zh-TW', gender: 'male' },
  { id: 'en-US-AvaMultilingualNeural', name: 'Ava（多语种·自然）', locale: 'en-US', gender: 'female' },
  { id: 'en-US-EmmaMultilingualNeural', name: 'Emma（多语种·自然）', locale: 'en-US', gender: 'female' },
  { id: 'en-US-AndrewMultilingualNeural', name: 'Andrew（多语种）', locale: 'en-US', gender: 'male' },
  { id: 'en-US-BrianMultilingualNeural', name: 'Brian（多语种）', locale: 'en-US', gender: 'male' },
  { id: 'en-US-AriaNeural', name: 'Aria', locale: 'en-US', gender: 'female' },
  { id: 'en-US-GuyNeural', name: 'Guy', locale: 'en-US', gender: 'male' },
];

const VOICE_IDS = new Set(VOICES.map((voice) => voice.id));
const VOICE_LOCALES = new Map(VOICES.map((voice) => [voice.id, voice.locale]));

/** Reasons a speak request can fail. The client falls back to the browser on any of them. */
const FAIL_REASONS = ['bad-request', 'voice-busy', 'generate-error'];

class VoiceError extends Error {
  constructor(reason, message, options = {}) {
    super(message || reason);
    this.name = 'VoiceError';
    this.reason = FAIL_REASONS.includes(reason) ? reason : 'generate-error';
    this.cause = options.cause;
  }
}

/** Speech text: collapse whitespace and clip, because TTS reads newlines as long pauses. */
function normalizeText(raw) {
  return clipSpeechText(raw, MAX_TEXT_CHARS);
}

/**
 * Rate strings stay in Edge's `±N%` shape so the value is meaningful to both
 * engines (`speechSynthesis` maps it onto its own rate multiplier). Invalid
 * input is rejected instead of silently clamped, so a broken client is loud.
 */
function normalizeRate(raw) {
  if (raw === undefined || raw === null || raw === '') return '+0%';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const pct = Math.round(raw);
    if (pct === 0) return '+0%';
    return `${pct > 0 ? '+' : '-'}${Math.min(Math.abs(pct), Math.abs(pct > 0 ? MAX_RATE : MIN_RATE))}%`;
  }
  if (typeof raw !== 'string' || !RATE_RE.test(raw)) {
    throw new VoiceError('bad-request', `rate must look like +0% or -25%: ${String(raw)}`);
  }
  const value = Number(raw.slice(0, -1));
  const clamped = Math.min(MAX_RATE, Math.max(MIN_RATE, value));
  if (clamped === 0) return '+0%';
  return `${clamped > 0 ? '+' : '-'}${Math.abs(clamped)}%`;
}

function normalizeVoice(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_VOICE;
  if (typeof raw !== 'string' || !VOICE_IDS.has(raw)) {
    throw new VoiceError('bad-request', `unknown voice: ${String(raw)}`);
  }
  return raw;
}

/**
 * Pitch is a Hz offset, same `±N Hz` shape Edge's SSML `<prosody pitch>` takes.
 * A small negative offset is the cheapest fix for a voice that reads flat:
 * `en-US-AvaMultilingualNeural` at -8 Hz is noticeably warmer than at 0.
 */
function normalizePitch(raw) {
  if (raw === undefined || raw === null || raw === '') return '+0Hz';
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const hz = Math.round(raw);
    if (hz === 0) return '+0Hz';
    return `${hz > 0 ? '+' : '-'}${Math.min(Math.abs(hz), hz > 0 ? MAX_PITCH : Math.abs(MIN_PITCH))}Hz`;
  }
  if (typeof raw !== 'string' || !PITCH_RE.test(raw)) {
    throw new VoiceError('bad-request', `pitch must look like +0Hz or -10Hz: ${String(raw)}`);
  }
  const value = Number(raw.slice(0, -2));
  const clamped = Math.min(MAX_PITCH, Math.max(MIN_PITCH, value));
  if (clamped === 0) return '+0Hz';
  return `${clamped > 0 ? '+' : '-'}${Math.abs(clamped)}Hz`;
}

/**
 * Validate one `/api/voice/speak` body. Exported so the route and the tests
 * agree on the error contract without duplicating the checks.
 */
function normalizeSpeakRequest(body) {
  const text = normalizeText(body?.text);
  if (!text) throw new VoiceError('bad-request', 'text is required');
  return {
    text,
    voice: normalizeVoice(body?.voice),
    rate: normalizeRate(body?.rate),
    pitch: normalizePitch(body?.pitch),
  };
}

/**
 * Cache key covers everything that changes the audio. Rate and pitch are part
 * of the key on purpose: the same sentence at two speeds or two pitches is
 * three different files. Forgetting a new prosody field here means the cache
 * serves audio that no longer matches the settings.
 */
function cacheKey({ voice, rate, pitch, text }) {
  return crypto.createHash('sha1').update(`${voice}\n${rate}\n${pitch}\n${text}`).digest('hex');
}

/** True when the optional synthesis package can be resolved (never imported here). */
function edgeAvailable() {
  try {
    require.resolve(EDGE_PACKAGE);
    return true;
  } catch {
    return false;
  }
}

let edgeModulePromise = null;

async function loadEdge() {
  // The import lives behind a promise so a missing package costs one failed
  // synthesis, not a broken startup, and a successful import is reused.
  if (!edgeModulePromise) {
    edgeModulePromise = import(EDGE_PACKAGE).then(
      (mod) => mod.EdgeTTS || mod.default?.EdgeTTS || null,
      (error) => {
        edgeModulePromise = null;
        throw new VoiceError('generate-error', `${EDGE_PACKAGE} is not installed`, { cause: error });
      }
    );
  }
  const EdgeTTS = await edgeModulePromise;
  if (typeof EdgeTTS !== 'function') {
    edgeModulePromise = null;
    throw new VoiceError('generate-error', `${EDGE_PACKAGE} does not export EdgeTTS`);
  }
  return EdgeTTS;
}

/**
 * The bundled SSML builder hardcodes `xml:lang="en-US"` for every voice. Edge
 * mostly ignores it, but a zh voice announced as en-US gets the wrong
 * normalisation rules for digits and punctuation, so we re-declare the voice's
 * own locale. `mstts` is also corrected to the `http://` scheme the spec uses
 * (the package ships `https://`, which is what makes every styled request get
 * rejected as "SSML is invalid").
 */
function buildLocalizedSSML({ text, voice, pitch, rate }) {
  const locale = VOICE_LOCALES.get(voice) || 'zh-CN';
  const escaped = String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
    `xmlns:mstts="http://www.w3.org/2001/mstts" xml:lang="${locale}">` +
    `<voice name="${voice}"><prosody pitch="${pitch}" rate="${rate}">${escaped}</prosody></voice>` +
    `</speak>`
  );
}

/** Default provider: Microsoft Edge online neural TTS. Free, no API key. */
async function synthesizeEdge({ text, voice, rate, pitch }) {
  const EdgeTTS = await loadEdge();
  const tts = new EdgeTTS();
  const options = { rate, pitch, timeout: EDGE_TIMEOUT_MS };
  // `buildSSML` is an instance method, so overriding it is supported surface.
  tts.buildSSML = (ssmlText, ssmlVoice, ssmlOptions = {}) =>
    buildLocalizedSSML({
      text: ssmlText,
      voice: ssmlVoice,
      pitch: ssmlOptions.pitch || '+0Hz',
      rate: ssmlOptions.rate || '+0%',
    });
  const result = await tts.generate(text, voice, options);
  const audio = result?.audio;
  const buffer = Buffer.isBuffer(audio) ? audio : audio instanceof Uint8Array ? Buffer.from(audio) : null;
  if (!buffer || buffer.length === 0) {
    throw new VoiceError('generate-error', 'synthesis returned no audio');
  }
  return buffer;
}

function withTimeout(promise, ms, message) {
  let timer = null;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new VoiceError('generate-error', message)), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function listCacheEntries(cacheDir) {
  let names;
  try {
    names = await fsp.readdir(cacheDir);
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    // `.part` files are in-flight writes; they are not cache entries yet.
    if (!name.endsWith(AUDIO_EXT)) continue;
    const full = path.join(cacheDir, name);
    try {
      const stat = await fsp.stat(full);
      if (stat.isFile()) entries.push({ file: full, name, size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      /* raced with a prune — ignore */
    }
  }
  return entries;
}

/** Oldest-first eviction so the cache stays under both the byte and file caps. */
async function pruneCache(cacheDir, { maxBytes = CACHE_MAX_BYTES, maxFiles = CACHE_MAX_FILES } = {}) {
  const entries = await listCacheEntries(cacheDir);
  if (entries.length <= maxFiles) {
    const total = entries.reduce((sum, entry) => sum + entry.size, 0);
    if (total <= maxBytes) return 0;
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let total = entries.reduce((sum, entry) => sum + entry.size, 0);
  let removed = 0;
  for (const entry of entries) {
    if (total <= maxBytes && entries.length - removed <= maxFiles) break;
    try {
      await fsp.unlink(entry.file);
      total -= entry.size;
      removed += 1;
    } catch {
      /* already gone */
    }
  }
  return removed;
}

/** Write via `.part` + rename: a killed process must never leave a truncated mp3 to be served. */
async function writeAtomically(file, buffer) {
  const part = `${file}.part`;
  await fsp.writeFile(part, buffer);
  await fsp.rename(part, file);
}

/**
 * Build the synthesis service.
 *
 * `speak(body)` returns either `{ ok: true, audio, cached }` or
 * `{ ok: false, reason, message }` — failures never throw, because the route
 * turns every one of them into a JSON body the client can fall back from.
 */
function createVoiceService({
  cacheDir,
  synthesize = synthesizeEdge,
  log = null,
  maxQueue = MAX_QUEUE,
  staleWaitMs = DEFAULT_STALE_WAIT_MS,
  maxBytes = CACHE_MAX_BYTES,
  maxFiles = CACHE_MAX_FILES,
  now = () => Date.now(),
} = {}) {
  if (!cacheDir) throw new Error('createVoiceService requires a cacheDir');

  let queueUsed = 0;
  // A single promise chain keeps synthesis serial: Edge drops handshakes when a
  // burst of parallel sockets opens, and audio quality does not improve with
  // concurrency anyway.
  let chain = Promise.resolve();

  async function runExclusive(task) {
    queueUsed += 1;
    const waitStartedAt = now();
    const run = chain.then(async () => {
      const waited = now() - waitStartedAt;
      if (waited > staleWaitMs) {
        throw new VoiceError('voice-busy', 'request expired while queued');
      }
      return task();
    });
    // Never carry a rejection into the next waiter.
    chain = run.then(
      () => undefined,
      () => undefined
    );
    try {
      return await run;
    } finally {
      queueUsed -= 1;
    }
  }

  async function synthesizeToCache({ text, voice, rate, pitch }) {
    const key = cacheKey({ voice, rate, pitch, text });
    const file = path.join(cacheDir, `${key}${AUDIO_EXT}`);

    const hit = await fsp.readFile(file).catch(() => null);
    if (hit && hit.length > 0) return { audio: hit, cached: true };

    if (queueUsed >= maxQueue) {
      throw new VoiceError('voice-busy', 'too many pending speech requests');
    }

    return runExclusive(async () => {
      // A previous waiter may have produced this exact file.
      const again = await fsp.readFile(file).catch(() => null);
      if (again && again.length > 0) return { audio: again, cached: true };

      const startedAt = now();
      const audio = await withTimeout(synthesize({ text, voice, rate, pitch }), staleWaitMs, 'synthesis timed out');
      if (!audio || audio.length === 0) {
        throw new VoiceError('generate-error', 'synthesis returned no audio');
      }
      await fsp.mkdir(cacheDir, { recursive: true });
      await writeAtomically(file, audio);
      await pruneCache(cacheDir, { maxBytes, maxFiles }).catch(() => 0);
      if (log) {
        // Length + voice + timing only: the spoken text never reaches the log.
        log(`voice: ${text.length} chars voice=${voice} rate=${rate} pitch=${pitch} in ${now() - startedAt}ms`);
      }
      return { audio, cached: false };
    });
  }

  return {
    async speak(body) {
      let request;
      try {
        request = normalizeSpeakRequest(body);
      } catch (error) {
        return failResult(error, 'invalid speech request');
      }
      try {
        const { audio, cached } = await synthesizeToCache(request);
        return { ok: true, audio, cached, contentType: AUDIO_MIME };
      } catch (error) {
        return failResult(error, 'speech synthesis failed');
      }
    },
    list() {
      return {
        voices: VOICES,
        defaultVoice: DEFAULT_VOICE,
        /* Whether the server engine can run at all; false → client uses speechSynthesis. */
        engineAvailable: edgeAvailable(),
        mime: AUDIO_MIME,
        maxChars: MAX_TEXT_CHARS,
      };
    },
  };
}

/**
 * Upstream failures (HTTP status, signed URL, provider text) stay in the log —
 * the client only ever sees a stable reason it can act on. Only our own
 * validation/queue messages are echoed back, because a provider error is
 * exactly the kind of string that carries a token or an Edge status code.
 */
function failResult(error, fallbackMessage) {
  const reason = FAIL_REASONS.includes(error?.reason) ? error.reason : 'generate-error';
  const echoable = reason !== 'generate-error' && typeof error?.message === 'string' && error.message;
  return {
    ok: false,
    reason,
    message: echoable ? error.message.slice(0, 200) : fallbackMessage,
  };
}

module.exports = {
  VOICES,
  DEFAULT_VOICE,
  MAX_TEXT_CHARS,
  MIN_PITCH,
  MAX_PITCH,
  MAX_QUEUE,
  CACHE_MAX_BYTES,
  CACHE_MAX_FILES,
  AUDIO_EXT,
  AUDIO_MIME,
  FAIL_REASONS,
  VoiceError,
  normalizeText,
  normalizeRate,
  normalizePitch,
  normalizeVoice,
  normalizeSpeakRequest,
  cacheKey,
  buildLocalizedSSML,
  edgeAvailable,
  synthesizeEdge,
  pruneCache,
  createVoiceService,
};
