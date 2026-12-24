// 桌宠语音：共享开关 + 服务端合成。
//
// 开关不存本地：浏览器 UI 和桌宠（file://，Origin: null）的 localStorage 互不
// 可见，唯一能共享的地方是服务端（lib/voice-settings.js）。这里只做 HTTP 客户端。
//
// 合成出来的 mp3 不能留在主进程——主进程没有 DOM，播放只能在渲染层。所以这里
// 把字节转成 data URL 交给渲染层，由 <audio> 播放；渲染层再没有声音时退回
// speechSynthesis。纯模块：httpRequest 可注入，测试绝不真连 3800。

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3800;
const REQUEST_TIMEOUT_MS = 8000;
// The server permits 25 seconds queued plus 25 seconds generating. Settings
// and claims stay responsive; only synthesis gets this larger budget.
const SYNTHESIS_TIMEOUT_MS = 55_000;
const { clipSpeechText, MAX_SPEECH_CHARS } = require('../../lib/voice-content');
const MAX_SPEAK_CHARS = MAX_SPEECH_CHARS;

function buildSettingsPath() {
  return '/api/settings/voice';
}

/**
 * 只转发调用方明确给出的字段：服务端对未知值会抛 bad-request，而桌宠的默认
 * 值应该由服务端决定（DEFAULT_VOICE / +0% / +0Hz），不该抄一份到客户端。
 */
function buildSpeakRequest(text, prosody = {}) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  const body = { text: clipSpeechText(trimmed, MAX_SPEAK_CHARS) };
  for (const key of ['voice', 'rate', 'pitch']) {
    const value = prosody?.[key];
    if (typeof value === 'string' && value.trim()) body[key] = value.trim();
  }
  return { path: '/api/voice/speak', body };
}

/**
 * 可注入 transport 的客户端。
 *
 * @param {object} [opts]
 * @param {string} [opts.host]
 * @param {number} [opts.port]
 * @param {Function} [opts.httpRequest] 与 http.request 兼容
 * @param {Function} [opts.log] (line) => void
 * @returns {{getSettings: Function, setEnabled: Function, speak: Function}}
 */
function createVoiceClient(opts = {}) {
  const host = opts.host || process.env.AGENTXRAY_PET_HOST || DEFAULT_HOST;
  const port = opts.port || Number(process.env.AGENTXRAY_PET_PORT) || DEFAULT_PORT;
  const httpRequest = opts.httpRequest || require('node:http').request;
  const log = opts.log || (() => {});

  function request({ path: reqPath, method = 'GET', body = null, binary = false, timeoutMs = REQUEST_TIMEOUT_MS }) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (result) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };
      const payload = body === null ? '' : JSON.stringify(body);
      let req;
      try {
        req = httpRequest(
          {
            host,
            port,
            path: reqPath,
            method,
            timeout: timeoutMs,
            headers: {
              'Content-Type': 'application/json',
              ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
            },
          },
          (res) => {
            if (!res || typeof res.on !== 'function') return done({ ok: false, error: '无响应' });
            const chunks = [];
            res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            res.on('end', () => {
              const buffer = Buffer.concat(chunks);
              const status = res.statusCode || 0;
              if (binary) {
                if (status !== 200) {
                  return done({ ok: false, status, error: `HTTP ${status}` });
                }
                return done({
                  ok: true,
                  buffer,
                  mime: res.headers?.['content-type'] || 'audio/mpeg',
                });
              }
              try {
                const parsed = buffer.length ? JSON.parse(buffer.toString('utf8')) : {};
                if (status < 200 || status >= 300) {
                  return done({ ok: false, status, error: parsed?.error || parsed?.message || `HTTP ${status}` });
                }
                done({ ok: true, data: parsed && typeof parsed === 'object' ? parsed : {} });
              } catch (err) {
                done({ ok: false, status, error: `响应解析失败：${err?.message ? err.message : err}` });
              }
            });
            res.on('error', (err) => done({ ok: false, error: err?.message || String(err) }));
          }
        );
        if (req && typeof req.on === 'function') {
          req.on('error', (err) => done({ ok: false, error: err?.message || String(err) }));
          req.on('timeout', () => {
            try {
              req.destroy();
            } catch {
              // 忽略。
            }
            done({ ok: false, error: '请求超时' });
          });
        }
        if (payload && req && typeof req.write === 'function') req.write(payload);
        if (req && typeof req.end === 'function') req.end();
      } catch (err) {
        done({ ok: false, error: err?.message || String(err) });
      }
    });
  }

  return {
    async getSettings() {
      const res = await request({ path: buildSettingsPath() });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, settings: res.data };
    },

    async setEnabled(enabled) {
      const res = await request({
        path: buildSettingsPath(),
        method: 'PUT',
        body: { enabled: !!enabled },
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, settings: res.data };
    },

    async claim(event, owner) {
      const res = await request({
        path: '/api/voice/claim',
        method: 'POST',
        body: { event, owner },
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, ...res.data };
    },

    async playback(token, status) {
      const res = await request({
        path: '/api/voice/playback',
        method: 'POST',
        body: { token, status },
      });
      if (!res.ok) return { ok: false, error: res.error };
      return { ok: true, ...res.data };
    },

    // 返回 data URL：主进程不碰音频设备，渲染层拿它直接喂 <audio>。
    async speak(text, prosody) {
      const { path: reqPath, body } = buildSpeakRequest(text, prosody);
      if (!body.text) return { ok: false, reason: 'empty' };
      const res = await request({
        path: reqPath,
        method: 'POST',
        body,
        binary: true,
        timeoutMs: SYNTHESIS_TIMEOUT_MS,
      });
      if (!res.ok) {
        log(`voice 合成失败：${res.error}`);
        return { ok: false, reason: 'engine' };
      }
      return {
        ok: true,
        audio: `data:${res.mime};base64,${res.buffer.toString('base64')}`,
        mime: res.mime,
      };
    },
  };
}

module.exports = {
  MAX_SPEAK_CHARS,
  buildSettingsPath,
  buildSpeakRequest,
  createVoiceClient,
};
