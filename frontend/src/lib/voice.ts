// Speech playback for AgentXRay.
//
// Edge is the default engine. System-voice fallback requires explicit permission:
//   1. the AgentXRay server (`POST /api/voice/speak`, Microsoft Edge neural
//      voices) — consistent across browsers and available offline-ish (cached);
//   2. `window.speechSynthesis` — used only with `allow-browser` fallback policy
//      or an explicit browser-engine override.
//
// Single-slot playback is the whole point: a new utterance stops the previous
// one, so clicking three speaker buttons in a row does not stack audio. Every
// exit path revokes its object URL — a long-lived tab reading hundreds of
// messages would otherwise hold every mp3 in memory.

import { apiFetch } from '@/api/auth';
import { isChineseText, pickBrowserVoice, pitchToMultiplier, rateToMultiplier } from '@/lib/browserVoice';
import { clipSpeechText, MAX_SPEECH_CHARS, selectSpeechContent } from '@/lib/voiceContent';

const SPEAK_URL = '/api/voice/speak';
const VOICES_URL = '/api/voice/voices';
const REQUEST_TIMEOUT_MS = 30_000;
// Edge rate-limits handshakes (HTTP 429) after a few rapid calls. Once the
// server answers without audio, skip it for a while instead of making every
// following message wait out another timeout. The policy controls any fallback.
//
// A flat minute was measured to be far too pessimistic: 8 sequential requests
// produced 7 successes and a single 502, and that one failure then forced the
// worse browser voice on every message for the next 60 s. Retry once first, so
// a transient failure costs one retry instead of a minute of degraded audio.
const SERVER_COOLDOWN_MS = 60_000;
const SERVER_RETRY_DELAY_MS = 250;
const SERVER_MAX_ATTEMPTS = 2;
const DEFAULT_EDGE_VOICE = 'zh-CN-XiaoxiaoNeural';
export type VoiceEngine = 'edge' | 'browser';
export type VoiceFallbackPolicy = 'edge-only' | 'allow-browser';

export interface VoiceOption {
  id: string;
  name: string;
  locale: string;
  gender: string;
}

export interface VoiceCatalog {
  voices: VoiceOption[];
  defaultVoice: string;
  /** false → the server engine cannot run here; only speechSynthesis will work. */
  engineAvailable: boolean;
  mime: string;
  maxChars: number;
}

export interface SpeakRequest {
  text: string;
  voice?: string;
  rate?: string;
  pitch?: string;
  engine?: VoiceEngine;
  fallbackPolicy?: VoiceFallbackPolicy;
}

export interface VoiceEvent {
  platform: string;
  agent?: string;
  sessionId: string;
  messageId?: string;
  /** Stable identity for one spoken burst made from several assistant messages. */
  messageIds?: string[];
  fragments?: { messageId: string; text: string; timestamp?: string }[];
  timestamp?: string;
  text?: string;
}

/** Per-call overrides; absent fields fall back to the request's own value. */
export interface SpeakOptions {
  voice?: string;
  rate?: string;
  pitch?: string;
  /** `edge` uses the fallback policy; `browser` explicitly forces speechSynthesis. */
  engine?: VoiceEngine;
  fallbackPolicy?: VoiceFallbackPolicy;
  /** Automatic queue scope, normally platform/agent/sessionId. */
  scope?: string;
  /** Larger values are spoken first; equal priorities remain FIFO. */
  priority?: number;
  event?: VoiceEvent;
  onPlaybackStart?: (evidence: PlaybackEvidence) => void;
  onConsumed?: (acceptedMessageIds: string[] | undefined) => void;
}

export interface PlaybackEvidence {
  status: 'started' | 'ended' | 'failed' | 'cancelled';
  engine: VoiceEngine;
  voice: string;
  rate: string;
  pitch: string;
}

export interface VoiceNotice {
  kind: 'edge-failed' | 'fallback' | 'playback-failed';
  message: string;
}

function normalizeFallbackPolicy(value: unknown): VoiceFallbackPolicy {
  return value === 'allow-browser' ? 'allow-browser' : 'edge-only';
}

/** Broadcaster for "something is being spoken right now" UI state. */
export type SpeakPhase = 'idle' | 'loading' | 'playing' | 'failed';
type PhaseListener = (phase: SpeakPhase) => void;

let activeAudio: HTMLAudioElement | null = null;
let activeObjectUrl: string | null = null;
let activePlaybackCancel: (() => void) | null = null;
// Generation counter: a late response from a superseded request must not start
// playing over the newer one.
let seq = 0;
let serverCooldownUntil = 0;
const phaseListeners = new Set<PhaseListener>();
let phase: SpeakPhase = 'idle';

function setPhase(next: SpeakPhase) {
  phase = next;
  for (const listener of phaseListeners) listener(next);
}

function emitPlaybackEvidence(evidence: PlaybackEvidence): void {
  if (typeof window === 'undefined') return;
  const EventCtor =
    typeof window.CustomEvent === 'function'
      ? window.CustomEvent
      : typeof CustomEvent === 'function'
        ? CustomEvent
        : null;
  if (typeof window.dispatchEvent !== 'function' || !EventCtor) return;
  try {
    window.dispatchEvent(
      new EventCtor('agentxray:voice-playback', {
        detail: { ...evidence },
      })
    );
  } catch {
    // Observability must never break a playback fallback.
  }
}

function emitVoiceNotice(notice: VoiceNotice): void {
  if (typeof window === 'undefined') return;
  const EventCtor =
    typeof window.CustomEvent === 'function'
      ? window.CustomEvent
      : typeof CustomEvent === 'function'
        ? CustomEvent
        : null;
  if (typeof window.dispatchEvent !== 'function' || !EventCtor) return;
  try {
    window.dispatchEvent(new EventCtor('agentxray:voice-notice', { detail: { ...notice } }));
  } catch {
    // A notification consumer must never interrupt playback or its cleanup.
  }
}

export function getSpeakPhase(): SpeakPhase {
  return phase;
}

/** Replays the current value immediately, like dsh-pet's subscribeVoiceState. */
export function subscribeSpeakPhase(listener: PhaseListener): () => void {
  phaseListeners.add(listener);
  listener(phase);
  return () => phaseListeners.delete(listener);
}

function teardown() {
  if (activePlaybackCancel) {
    const cancel = activePlaybackCancel;
    activePlaybackCancel = null;
    cancel();
  }
  if (activeAudio) {
    activeAudio.onended = null;
    activeAudio.onerror = null;
    activeAudio.pause();
    activeAudio.src = '';
    activeAudio = null;
  }
  if (activeObjectUrl) {
    URL.revokeObjectURL(activeObjectUrl);
    activeObjectUrl = null;
  }
  if (typeof window !== 'undefined' && window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
}

/** Stops whatever is playing or loading. Safe to call at any time. */
export function stopSpeaking(): void {
  seq += 1;
  teardown();
  setPhase('idle');
}

let catalogPromise: Promise<VoiceCatalog | null> | null = null;

/** Cached catalog fetch — the settings panel and auto-speak both need it. */
export function getVoiceCatalog(): Promise<VoiceCatalog | null> {
  if (!catalogPromise) {
    catalogPromise = fetch(VOICES_URL)
      .then((response) => (response.ok ? (response.json() as Promise<VoiceCatalog>) : null))
      .catch(() => null);
  }
  return catalogPromise;
}

// `getVoices()` is empty until the engine has enumerated its voices, which
// happens asynchronously after first use. Waiting once (then caching) avoids
// speaking the first message of a session in the wrong voice.
let voicesPromise: Promise<SpeechSynthesisVoice[]> | null = null;

function loadBrowserVoices(synth: SpeechSynthesis): Promise<SpeechSynthesisVoice[]> {
  if (voicesPromise) return voicesPromise;
  const existing = synth.getVoices();
  if (existing.length > 0) {
    voicesPromise = Promise.resolve(existing);
    return voicesPromise;
  }
  voicesPromise = new Promise<SpeechSynthesisVoice[]>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      synth.removeEventListener?.('voiceschanged', finish);
      resolve(synth.getVoices());
    };
    synth.addEventListener?.('voiceschanged', finish);
    // Never block speech on a browser that never fires the event.
    setTimeout(finish, 1_000);
  });
  return voicesPromise;
}

async function browserSpeak(
  text: string,
  mySeq: number,
  prosody: { rate?: string; pitch?: string } = {},
  onPlaybackStart?: (evidence: PlaybackEvidence) => void
): Promise<boolean> {
  const synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
  if (!synth || typeof window.SpeechSynthesisUtterance !== 'function') {
    throw new Error('speechSynthesis unavailable');
  }
  const utterance = new window.SpeechSynthesisUtterance(text);
  // Without this the OS picks its default zh voice, which on macOS is Tingting —
  // the exact voice this fallback exists to avoid.
  const voiceList = await loadBrowserVoices(synth);
  if (mySeq !== seq) return false;
  const voice = pickBrowserVoice(voiceList, text);
  if (voice) utterance.voice = voice;
  utterance.lang = voice?.lang || (isChineseText(text) ? 'zh-CN' : 'en-US');
  utterance.rate = rateToMultiplier(prosody.rate);
  utterance.pitch = pitchToMultiplier(prosody.pitch);
  return new Promise((resolve, reject) => {
    let settled = false;
    const evidence = {
      engine: 'browser' as const,
      voice: voice?.voiceURI || voice?.name || utterance.lang,
      rate: prosody.rate || '+0%',
      pitch: prosody.pitch || '+0Hz',
    };
    const finish = (result: boolean, error?: Error) => {
      if (settled) return;
      settled = true;
      if (activePlaybackCancel === cancel) activePlaybackCancel = null;
      if (error) reject(error);
      else resolve(result);
    };
    const cancel = () => {
      emitPlaybackEvidence({ ...evidence, status: 'cancelled' });
      finish(false);
    };
    activePlaybackCancel = cancel;
    utterance.onstart = () => {
      if (settled || mySeq !== seq) return;
      setPhase('playing');
      const started = { ...evidence, status: 'started' as const };
      emitPlaybackEvidence(started);
      onPlaybackStart?.(started);
    };
    utterance.onend = () => {
      if (settled) return;
      if (mySeq === seq) setPhase('idle');
      emitPlaybackEvidence({ ...evidence, status: 'ended' });
      finish(true);
    };
    utterance.onerror = (event) => {
      if (settled) return;
      if (event?.error === 'canceled' || event?.error === 'interrupted') {
        if (mySeq === seq) setPhase('idle');
        emitPlaybackEvidence({ ...evidence, status: 'cancelled' });
        finish(false);
        return;
      }
      if (mySeq === seq) setPhase('failed');
      emitPlaybackEvidence({ ...evidence, status: 'failed' });
      finish(false, new Error('speechSynthesis failed'));
    };
    try {
      synth.speak(utterance);
    } catch (error) {
      emitPlaybackEvidence({ ...evidence, status: 'failed' });
      finish(false, error instanceof Error ? error : new Error('speechSynthesis failed'));
    }
  });
}

type ServerAttempt =
  // The engine answered with audio.
  | { kind: 'audio'; blob: Blob }
  // The engine itself is unhappy (429/5xx/empty): one retry is worth it, but
  // staying on the server for the next message is not.
  | { kind: 'unavailable' }
  // The request is wrong (400/404): retrying cannot help, and a cooldown is
  // pointless because the same body will be rejected again.
  | { kind: 'rejected' };

async function attemptServer(request: SpeakRequest): Promise<ServerAttempt> {
  const controller = new AbortController();
  let finishWait: (result: ServerAttempt) => void = () => {};
  const interrupted = new Promise<ServerAttempt>((resolve) => {
    finishWait = resolve;
  });
  const cancel = () => {
    finishWait({ kind: 'unavailable' });
    controller.abort();
  };
  activePlaybackCancel = cancel;
  const timer = setTimeout(cancel, REQUEST_TIMEOUT_MS);
  const synthesis = (async (): Promise<ServerAttempt> => {
    try {
      const response = await apiFetch(SPEAK_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (controller.signal.aborted) return { kind: 'unavailable' };
      if (response.status === 400 || response.status === 404) return { kind: 'rejected' };
      if (!response.ok || response.status === 204) return { kind: 'unavailable' };
      const contentType = response.headers.get('content-type') || '';
      if (!contentType.startsWith('audio/')) return { kind: 'unavailable' };
      const blob = await response.blob();
      if (!blob.size) return { kind: 'unavailable' };
      return { kind: 'audio', blob };
    } catch {
      return { kind: 'unavailable' };
    }
  })();
  try {
    // Abort alone cannot settle a transport that ignores the signal. Bound
    // both headers and body, then remove the deadline before audio playback.
    return await Promise.race([synthesis, interrupted]);
  } finally {
    clearTimeout(timer);
    if (activePlaybackCancel === cancel) activePlaybackCancel = null;
  }
}

async function serverSpeak(
  request: SpeakRequest,
  mySeq: number,
  onPlaybackStart?: (evidence: PlaybackEvidence) => void
): Promise<'ended' | 'unavailable' | 'playback-failed'> {
  if (Date.now() < serverCooldownUntil) return 'unavailable';
  let blob: Blob | null = null;
  for (let attempt = 1; attempt <= SERVER_MAX_ATTEMPTS; attempt += 1) {
    if (mySeq !== seq) return 'unavailable';
    const result = await attemptServer(request);
    if (result.kind === 'audio') {
      blob = result.blob;
      break;
    }
    if (result.kind === 'rejected') return 'unavailable';
    // A superseded request must not keep retrying for the old text.
    if (mySeq !== seq) return 'unavailable';
    if (attempt === SERVER_MAX_ATTEMPTS) {
      serverCooldownUntil = Date.now() + SERVER_COOLDOWN_MS;
      return 'unavailable';
    }
    await new Promise((resolve) => setTimeout(resolve, SERVER_RETRY_DELAY_MS));
  }
  if (!blob) return 'unavailable';
  if (mySeq !== seq) return 'unavailable'; // superseded — another call already won

  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  activeAudio = audio;
  activeObjectUrl = url;
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        if (activePlaybackCancel === cancel) activePlaybackCancel = null;
        if (error) reject(error);
        else resolve();
      };
      const cancel = () => finish();
      activePlaybackCancel = cancel;
      const evidence = {
        engine: 'edge' as const,
        voice: request.voice || DEFAULT_EDGE_VOICE,
        rate: request.rate || '+0%',
        pitch: request.pitch || '+0Hz',
      };
      audio.onended = () => finish();
      audio.onerror = () => finish(new Error('audio playback failed'));
      audio.play().then(
        () => {
          if (settled || mySeq !== seq) return;
          const started = { ...evidence, status: 'started' as const };
          emitPlaybackEvidence(started);
          onPlaybackStart?.(started);
          if (mySeq === seq) setPhase('playing');
        },
        (error) => finish(error instanceof Error ? error : new Error('audio playback failed'))
      );
    });
    const completed = mySeq === seq;
    emitPlaybackEvidence({
      status: completed ? 'ended' : 'cancelled',
      engine: 'edge',
      voice: request.voice || DEFAULT_EDGE_VOICE,
      rate: request.rate || '+0%',
      pitch: request.pitch || '+0Hz',
    });
    return completed ? 'ended' : 'unavailable';
  } catch {
    emitPlaybackEvidence({
      status: 'failed',
      engine: 'edge',
      voice: request.voice || DEFAULT_EDGE_VOICE,
      rate: request.rate || '+0%',
      pitch: request.pitch || '+0Hz',
    });
    if (mySeq === seq) {
      console.warn('voice audio playback failed');
      teardown();
    }
    return 'playback-failed';
  }
}

/**
 * Speak `text` with Edge by default, using system voices only when permitted.
 * Resolves when playback finishes; failures notify the UI and never reject.
 */
export async function speakText(request: SpeakRequest, options: SpeakOptions = {}): Promise<boolean> {
  const text = request.text.trim();
  if (!text) return false;
  teardown();
  seq += 1;
  const mySeq = seq;
  const voice = options.voice ?? request.voice;
  const rate = options.rate ?? request.rate;
  const pitch = options.pitch ?? request.pitch;
  const engine = options.engine ?? request.engine ?? 'edge';
  const fallbackPolicy = normalizeFallbackPolicy(
    options.fallbackPolicy === undefined ? request.fallbackPolicy : options.fallbackPolicy
  );
  let usingBrowser = engine === 'browser';
  setPhase('loading');
  try {
    const fromServer =
      engine === 'browser' ? false : await serverSpeak({ text, voice, rate, pitch }, mySeq, options.onPlaybackStart);
    if (mySeq !== seq) return false;
    if (fromServer === 'ended') return true;
    if (engine !== 'browser' && fallbackPolicy === 'edge-only') {
      setPhase('failed');
      emitVoiceNotice({
        kind: fromServer === 'playback-failed' ? 'playback-failed' : 'edge-failed',
        message:
          fromServer === 'playback-failed'
            ? 'Edge 音频播放失败，已停止播报。当前设置为固定 Edge。'
            : 'Edge 语音暂不可用，已停止播报。可在语音设置中允许降级后重试。',
      });
      return false;
    }
    // The fallback must honour the same prosody, otherwise switching engines
    // silently changes how fast and how flat the agent sounds.
    usingBrowser = true;
    let fallbackNotified = false;
    return (
      (await browserSpeak(text, mySeq, { rate, pitch }, (evidence) => {
        if (mySeq !== seq) return;
        if (engine !== 'browser' && !fallbackNotified) {
          fallbackNotified = true;
          emitVoiceNotice({
            kind: 'fallback',
            message: `Edge 语音暂不可用，已改用系统语音（${evidence.voice}），音色可能变化。`,
          });
        }
        if (mySeq === seq) options.onPlaybackStart?.(evidence);
      })) && mySeq === seq
    );
  } catch {
    if (mySeq === seq) {
      console.warn('voice playback failed');
      setPhase('failed');
      emitVoiceNotice({
        kind: 'playback-failed',
        message: usingBrowser ? '系统语音播放失败，请检查系统语音设置后重试。' : 'Edge 音频播放失败，请稍后重试。',
      });
    }
    return false;
  } finally {
    // A superseded call must not revoke the URL the new utterance is using.
    if (mySeq === seq) {
      teardown();
      if (phase !== 'failed') setPhase('idle');
    }
  }
}

/** Convenience wrapper for "speak this message": long bodies are clipped server side. */
export function speakMessage(text: string, options: SpeakOptions = {}): Promise<boolean> {
  return speakText({ text: clipSpeechText(text, MAX_SPEECH_CHARS) }, options);
}

const AUTO_QUEUE_LIMIT = 8;
const AUTO_OWNER = `web-${typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Math.random().toString(36).slice(2)}`;
type QueueSnapshot = {
  voice: string;
  rate: string;
  pitch: string;
  engine: VoiceEngine;
  fallbackPolicy: VoiceFallbackPolicy;
};
type QueueItem = {
  text: string;
  options: SpeakOptions;
  snapshot: QueueSnapshot;
  scope: string;
  priority: number;
  sequence: number;
  cancelled: boolean;
  cancelClaim?: () => void;
  resolve: (ok: boolean) => void;
};
const autoQueue: QueueItem[] = [];
let autoQueueRunning = false;
let activeQueueItem: QueueItem | null = null;
let queueSequence = 0;
const CLAIM_WAIT_TIMEOUT_MS = 180_000;
const CLAIM_REQUEST_TIMEOUT_MS = 8_000;
const REPORT_REQUEST_TIMEOUT_MS = 8_000;

async function requestPlaybackClaim(event: VoiceEvent, item: QueueItem, deadline: number) {
  const controller = new AbortController();
  let abandoned = false;
  let finishWait: (value: null) => void = () => {};
  const interrupted = new Promise<null>((resolve) => {
    finishWait = resolve;
  });
  const cancel = () => {
    abandoned = true;
    controller.abort();
    finishWait(null);
  };
  item.cancelClaim = cancel;
  const timer = setTimeout(
    () => {
      console.warn('voice playback claim request timed out');
      cancel();
    },
    Math.max(0, Math.min(CLAIM_REQUEST_TIMEOUT_MS, deadline - Date.now()))
  );
  const request = (async () => {
    try {
      const response = await apiFetch('/api/voice/claim', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event, owner: AUTO_OWNER }),
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const result = (await response.json()) as PlaybackClaim;
      if (abandoned || item.cancelled) {
        if (result.claimed && result.token) await reportPlayback(result.token, 'cancelled');
        return null;
      }
      return result;
    } catch {
      return null;
    }
  })();
  try {
    return await Promise.race([request, interrupted]);
  } finally {
    clearTimeout(timer);
    if (item.cancelClaim === cancel) item.cancelClaim = undefined;
  }
}

type PlaybackClaim = {
  claimed?: boolean;
  token?: string;
  reason?: string;
  acceptedMessageIds?: string[];
};

function textForClaim(event: VoiceEvent, accepted: string[] | undefined, fallback: string): string {
  if (accepted === undefined) return fallback; // Compatible with an older coordinator.
  if (!Array.isArray(accepted) || accepted.some((id) => typeof id !== 'string' || !id)) return '';
  const requested = event.messageIds || (event.messageId ? [event.messageId] : []);
  if (!accepted.length || accepted.some((id) => !requested.includes(id))) return '';
  if (event.fragments) {
    if (accepted.some((id) => !event.fragments?.some((part) => part.messageId === id))) return '';
    return selectSpeechContent(event.fragments.filter((part) => accepted.includes(part.messageId)));
  }
  // Legacy single events are safe; an unmapped partial aggregate is not.
  if (accepted.length !== new Set(requested).size) return '';
  return selectSpeechContent(event.text || fallback);
}

async function claimPlayback(event: VoiceEvent, item: QueueItem): Promise<PlaybackClaim | null> {
  const deadline = Date.now() + CLAIM_WAIT_TIMEOUT_MS;
  try {
    while (!item.cancelled && Date.now() < deadline) {
      const result = await requestPlaybackClaim(event, item, deadline);
      if (!result) return null;
      if (result.claimed && result.token) return result;
      if (result.reason !== 'global-busy') return null;
      if (item.cancelled) return null;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!item.cancelled) console.warn('voice playback claim wait timed out');
    return null;
  } catch {
    // Automatic playback is shared with the desktop pet. If the coordinator is
    // unavailable, fail closed so the two clients cannot both announce once
    // the server comes back or a request is retried.
    return null;
  }
}

async function reportPlayback(token: string, status: 'started' | 'ended' | 'failed' | 'cancelled') {
  const controller = new AbortController();
  let finishWait: () => void = () => {};
  const interrupted = new Promise<void>((resolve) => {
    finishWait = resolve;
  });
  const timer = setTimeout(() => {
    finishWait();
    controller.abort();
  }, REPORT_REQUEST_TIMEOUT_MS);
  try {
    await Promise.race([
      apiFetch('/api/voice/playback', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, status }),
        signal: controller.signal,
      }),
      interrupted,
    ]);
  } catch {
    // Best effort. The lease expiry protects against a permanent claim.
  } finally {
    // Reporting cannot hold the local queue or restart an already playing clip.
    clearTimeout(timer);
  }
}

async function drainAutoQueue() {
  if (autoQueueRunning) return;
  autoQueueRunning = true;
  try {
    while (autoQueue.length) {
      const item = autoQueue.shift();
      if (!item) continue;
      activeQueueItem = item;
      let token: string | undefined;
      try {
        const event = item.options.event;
        const claim = event ? await claimPlayback(event, item) : null;
        token = claim?.token;
        if (item.cancelled) {
          if (token) await reportPlayback(token, 'cancelled');
          item.resolve(false);
          continue;
        }
        if (event && !token) {
          item.resolve(false);
          continue;
        }
        const text = event && claim ? textForClaim(event, claim.acceptedMessageIds, item.text) : item.text;
        if (!text) {
          if (token) await reportPlayback(token, 'cancelled');
          console.warn('voice claim has no matching speakable fragments');
          item.resolve(false);
          continue;
        }
        const ok = await speakText(
          { text, ...item.snapshot },
          {
            ...item.options,
            ...item.snapshot,
            onPlaybackStart: (evidence) => {
              if (token) void reportPlayback(token, 'started');
              item.options.onPlaybackStart?.(evidence);
            },
          }
        );
        if (token) await reportPlayback(token, item.cancelled ? 'cancelled' : ok ? 'ended' : 'failed');
        if (ok && !item.cancelled) item.options.onConsumed?.(claim?.acceptedMessageIds);
        item.resolve(ok && !item.cancelled);
      } catch {
        if (token) await reportPlayback(token, item.cancelled ? 'cancelled' : 'failed');
        item.resolve(false);
      } finally {
        activeQueueItem = null;
      }
    }
  } finally {
    autoQueueRunning = false;
  }
}

/** Queue automatic messages so a burst does not cancel the preceding reply. */
export function enqueueMessage(text: string, options: SpeakOptions = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!text.trim() || autoQueue.length >= AUTO_QUEUE_LIMIT) {
      resolve(false);
      return;
    }
    const snapshot: QueueSnapshot = Object.freeze({
      voice: options.voice || DEFAULT_EDGE_VOICE,
      rate: options.rate || '+0%',
      pitch: options.pitch || '+0Hz',
      engine: options.engine || 'edge',
      fallbackPolicy: normalizeFallbackPolicy(options.fallbackPolicy),
    });
    const item: QueueItem = {
      text,
      options: Object.freeze({ ...options }),
      snapshot,
      scope: options.scope || options.event?.sessionId || 'global',
      priority: Number.isFinite(options.priority) ? Number(options.priority) : 0,
      sequence: queueSequence++,
      cancelled: false,
      resolve,
    };
    autoQueue.push(item);
    autoQueue.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence);
    void drainAutoQueue();
  });
}

/** Stop current speech and discard automatic messages waiting behind it. */
export function clearQueuedMessages(scope?: string): void {
  for (let index = autoQueue.length - 1; index >= 0; index -= 1) {
    if (scope && autoQueue[index].scope !== scope) continue;
    autoQueue.splice(index, 1)[0]?.resolve(false);
  }
  if (activeQueueItem && (!scope || activeQueueItem.scope === scope)) {
    activeQueueItem.cancelled = true;
    activeQueueItem.cancelClaim?.();
    stopSpeaking();
  }
}

/** Visible for tests: reset module state without touching the DOM. */
export function resetVoiceClientForTests(): void {
  clearQueuedMessages();
  activeQueueItem = null;
  queueSequence = 0;
  teardown();
  seq += 1;
  phase = 'idle';
  catalogPromise = null;
  voicesPromise = null;
  serverCooldownUntil = 0;
}
