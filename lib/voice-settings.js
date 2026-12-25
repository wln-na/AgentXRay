// Shared voice preferences.
//
// The browser UI and the desktop pet are two separate processes with two
// separate storage models: the frontend lives in localStorage (per-origin) and
// the pet runs on file:// (Origin: null), so neither can see the other's
// flags. A single master switch therefore has to live server-side. This module
// owns that file (~/.agentxray/voice.json, env-overridable) and is the only
// writer, so the pet and the browser always converge on the same value.
//
// Writes are atomic (tmp + rename), same idiom as the LLM config store.

const fsp = require('node:fs/promises');
const path = require('node:path');
const { VOICE_SETTINGS_FILE } = require('./config');
const { DEFAULT_VOICE, normalizePitch, normalizeRate, normalizeVoice } = require('./voice');

const EMPTY_SETTINGS = Object.freeze({
  version: 1,
  enabled: false,
  auto: false,
  name: DEFAULT_VOICE,
  rate: '+0%',
  pitch: '+0Hz',
  fallbackPolicy: 'edge-only',
});

// Browser and desktop can update different fields at the same time. Keep the
// read/merge/write sequence in one process-local queue so partial updates do
// not overwrite each other or race on the shared temporary filename.
let writeQueue = Promise.resolve();

// normalizeVoice/normalizeRate throw VoiceError on anything unexpected. On a
// corrupt or hand-edited settings file that would make every surfacing caller
// fail, so degrade to the default instead of rejecting the whole file.
function safeVoice(raw, fallback) {
  try {
    return normalizeVoice(raw) || fallback;
  } catch {
    return fallback;
  }
}

function safeRate(raw, fallback) {
  try {
    return normalizeRate(raw) || fallback;
  } catch {
    return fallback;
  }
}

function safePitch(raw, fallback) {
  try {
    return normalizePitch(raw) || fallback;
  } catch {
    return fallback;
  }
}

// `auto` (read new assistant replies aloud) is meaningless when the master
// switch is off, so it is forced off rather than stored as a latent true.
function normalizeVoiceSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const enabled = source.enabled === true;
  return {
    version: 1,
    enabled,
    auto: enabled && source.auto === true,
    name: safeVoice(source.name, DEFAULT_VOICE),
    rate: safeRate(source.rate, '+0%'),
    pitch: safePitch(source.pitch, '+0Hz'),
    // Missing settings (including pre-policy files) keep the selected Edge voice.
    fallbackPolicy: source.fallbackPolicy === 'allow-browser' ? 'allow-browser' : 'edge-only',
  };
}

async function loadVoiceSettings() {
  let contents;
  try {
    contents = await fsp.readFile(VOICE_SETTINGS_FILE, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    return { ...EMPTY_SETTINGS };
  }
  try {
    return normalizeVoiceSettings(JSON.parse(contents));
  } catch {
    // A hand-edited or interrupted JSON write should recover to defaults;
    // filesystem errors must remain visible to the caller.
    return { ...EMPTY_SETTINGS };
  }
}

async function writeVoiceSettings(raw) {
  const next = normalizeVoiceSettings(raw);
  await fsp.mkdir(path.dirname(VOICE_SETTINGS_FILE), { recursive: true });
  const tmpPath = `${VOICE_SETTINGS_FILE}.tmp`;
  await fsp.writeFile(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  await fsp.rename(tmpPath, VOICE_SETTINGS_FILE);
  return next;
}

function enqueueWrite(task) {
  const result = writeQueue.then(task, task);
  writeQueue = result.catch(() => {});
  return result;
}

async function saveVoiceSettings(raw) {
  return enqueueWrite(() => writeVoiceSettings(raw));
}

// Partial update: unknown keys are ignored and absent keys keep their stored
// value, so the pet can flip `enabled` without clobbering the UI's voice choice.
async function patchVoiceSettings(patch) {
  return enqueueWrite(async () => {
    const current = await loadVoiceSettings();
    const source = patch && typeof patch === 'object' ? patch : {};
    return writeVoiceSettings({
      enabled: typeof source.enabled === 'boolean' ? source.enabled : current.enabled,
      // 关掉总开关时 auto 必须跟着倒：分开写会留下「开关关了但 auto 还是 true」的
      // 潜伏状态，下次打开就会突然开始播报。
      auto:
        typeof source.enabled === 'boolean' && source.enabled === false
          ? false
          : typeof source.auto === 'boolean'
            ? source.auto
            : current.auto,
      name: typeof source.name === 'string' ? source.name : current.name,
      rate: typeof source.rate === 'string' ? source.rate : current.rate,
      pitch: typeof source.pitch === 'string' ? source.pitch : current.pitch,
      fallbackPolicy:
        source.fallbackPolicy === 'allow-browser' || source.fallbackPolicy === 'edge-only'
          ? source.fallbackPolicy
          : current.fallbackPolicy,
    });
  });
}

module.exports = {
  EMPTY_SETTINGS,
  normalizeVoiceSettings,
  loadVoiceSettings,
  saveVoiceSettings,
  patchVoiceSettings,
};
