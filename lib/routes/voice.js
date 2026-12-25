// Voice playback endpoints (TTS).
//
//   GET  /api/voice/voices  → { voices, defaultVoice, engineAvailable, mime, maxChars }
//   POST /api/voice/speak   → audio/mpeg bytes on success, JSON { ok:false, reason } on failure
//
// The failure branch is JSON on purpose: the client distinguishes "server
// cannot speak" (the client's configured policy decides fallback) from "request was wrong"
// without guessing from a status code. Upstream provider detail stays server
// side — a signed URL or an HTTP 429 from Edge is noise to the user.

const { VOICE_CACHE_DIR } = require('../config');
const { createVoiceService } = require('../voice');
const { loadVoiceSettings, patchVoiceSettings } = require('../voice-settings');
const { createVoicePlaybackStore } = require('../voice-playback');

module.exports = function mountVoiceRoutes(app, options = {}) {
  const service =
    options.service || createVoiceService({ cacheDir: VOICE_CACHE_DIR, log: (line) => console.log(`  ${line}`) });
  const playback = options.playback || createVoicePlaybackStore();

  app.post('/api/voice/claim', (req, res) => {
    const result = playback.claim(req.body);
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/api/voice/playback', (req, res) => {
    const result = playback.playback(req.body);
    res.setHeader('Cache-Control', 'no-store');
    res.status(result.ok ? 200 : result.reason === 'invalid-token' ? 409 : 400).json(result);
  });

  // Shared master switch. The browser UI and the desktop pet (file://,
  // Origin: null) cannot share localStorage, so the value lives here.
  app.get('/api/settings/voice', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await loadVoiceSettings());
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.put('/api/settings/voice', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      res.json(await patchVoiceSettings(req.body || {}));
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  });

  app.get('/api/voice/voices', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(service.list());
  });

  app.post('/api/voice/speak', async (req, res) => {
    const result = await service.speak(req.body || {});
    if (!result.ok) {
      // 400 only when the caller can fix it; everything else is a transient
      // engine problem the client reports or falls back from per its policy.
      const status = result.reason === 'bad-request' ? 400 : result.reason === 'voice-busy' ? 429 : 502;
      res.setHeader('Cache-Control', 'no-store');
      res.status(status).json({ ok: false, reason: result.reason, message: result.message });
      return;
    }
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Length', String(result.audio.length));
    // Cache hits are deterministic for (text, voice, rate) — let the browser
    // keep them so a replayed message does not round-trip again.
    res.setHeader('Cache-Control', result.cached ? 'private, max-age=86400' : 'no-store');
    res.setHeader('X-Voice-Cache', result.cached ? 'hit' : 'miss');
    res.end(result.audio);
  });
};
