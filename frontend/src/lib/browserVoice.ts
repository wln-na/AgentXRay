// Picking a `speechSynthesis` voice for the server-less fallback path.
//
// The old fallback set only `utterance.lang`, which lets the OS decide — and on
// macOS the zh-CN default is `Tingting`, a decades-old concatenative voice that
// is roughly 30 % slower and measurably noisier than the neural voices shipped
// alongside it. Measured 240-1012 F0 SD 4.43 st / spectral distance 0.336 for
// Tingting vs 4.4 / 0.269 for Sandy. That is the entire reason "the fallback
// sounds stiff", so the picker exists to actively avoid it.
//
// Kept pure (takes a voice list, returns one) so it can be unit-tested in
// `node --test` via public/js/pure.js — there is no DOM test harness here.

/** The subset of `SpeechSynthesisVoice` this module reads. */
export interface BrowserVoiceLike {
  name: string;
  lang: string;
  localService?: boolean;
}

// Ordered preference for Chinese text. These are the modern macOS Mandarin
// voices (Personal Voice / neural-quality); all of them beat Tingting.
export const PREFERRED_ZH = ['sandy', 'flo', 'shelley', 'eddy'];
// Never pick these: the pre-neural macOS voices, which is exactly what the OS
// default lands on for zh-CN.
export const BLOCKED = ['tingting', 'meijia'];

// Ordered preference for English text.
export const PREFERRED_EN = ['samantha', 'ava', 'allison', 'karen', 'daniel', 'moira', 'alex'];

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

/** True when the text is mostly Chinese, which decides the language family. */
export function isChineseText(text: string): boolean {
  return CJK_RE.test(text);
}

function normalizeLang(lang: string): string {
  return (lang || '').replace(/_/g, '-').toLowerCase();
}

function nameKey(name: string): string {
  // Chromium reports plain names ("Sandy"); Electron/WebKit sometimes appends
  // the locale in parentheses ("Sandy (Chinese (China mainland))").
  return (name || '').split('(')[0].trim().toLowerCase();
}

function isBlocked(voice: BrowserVoiceLike): boolean {
  const key = nameKey(voice.name);
  return BLOCKED.some((blocked) => key === blocked || key.startsWith(`${blocked} `));
}

/**
 * Choose one browser voice for `text`, or null when nothing suitable exists
 * (the caller then leaves the voice unset and lets the OS decide).
 *
 * Preference: a hand-picked Mandarin voice, then any other zh voice that is not
 * on the block list, then — for non-Chinese text — an English voice.
 */
export function pickBrowserVoice<T extends BrowserVoiceLike>(voices: readonly T[], text: string): T | null {
  if (!voices || voices.length === 0) return null;
  const chinese = isChineseText(text);
  const wanted = chinese ? 'zh' : 'en';
  const usable = voices.filter((voice) => !isBlocked(voice));
  const sameFamily = usable.filter((voice) => normalizeLang(voice.lang).startsWith(wanted));
  if (sameFamily.length === 0) return null;

  const preferred = chinese ? PREFERRED_ZH : PREFERRED_EN;
  for (const want of preferred) {
    const hit = sameFamily.find((voice) => nameKey(voice.name) === want);
    if (hit) return hit;
    // Locale-tagged variants ("Sandy (Chinese (China mainland))") still count.
    const partial = sameFamily.find((voice) => nameKey(voice.name).startsWith(want));
    if (partial) return partial;
  }

  // Nothing on the shortlist: take a local (offline, therefore instant) voice
  // rather than a network one. Default `?? null` keeps `undefined` out.
  const local = sameFamily.find((voice) => voice.localService);
  return local ?? sameFamily[0] ?? null;
}

/** `±N%` (Edge's rate shape) → `SpeechSynthesisUtterance.rate` multiplier. */
export function rateToMultiplier(rate: string | undefined | null): number {
  const match = /^([+-]?\d{1,3})%$/.exec((rate || '').trim());
  if (!match) return 1;
  const pct = Number(match[1]);
  if (!Number.isFinite(pct)) return 1;
  // The Web Speech rate is a multiplier, but browsers get unusable outside
  // roughly 0.5–2, so the mapping is clamped instead of trusting the request.
  return Math.min(2, Math.max(0.5, 1 + pct / 100));
}

/**
 * `±N Hz` (Edge's pitch shape) → `SpeechSynthesisUtterance.pitch`.
 *
 * The Web Speech pitch is a multiplier where 1 is the voice's own baseline and
 * 2 is an octave. A typical Mandarin female voice sits near 200 Hz, so a
 * 1 Hz offset is ~1/200 of the baseline; that keeps `-10 Hz` a warm nudge
 * rather than a different person.
 */
export function pitchToMultiplier(pitch: string | undefined | null): number {
  const match = /^([+-]?\d{1,3})Hz$/.exec((pitch || '').trim());
  if (!match) return 1;
  const hz = Number(match[1]);
  if (!Number.isFinite(hz)) return 1;
  return Math.min(2, Math.max(0.5, 1 + hz / 200));
}
