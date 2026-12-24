const http = require('node:http');

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3800;

function createWorkItemNotificationClient({
  host = DEFAULT_HOST,
  port = DEFAULT_PORT,
  httpRequest = http.request,
  timeoutMs = 5000,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  function request(pathname, method = 'GET', body = null) {
    return new Promise((resolve) => {
      let settled = false;
      let req;
      let deadline;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeoutFn(deadline);
        resolve(value);
      };
      const timeout = () => {
        finish({ ok: false, error: 'request timed out' });
        req?.destroy?.();
      };
      deadline = setTimeoutFn(timeout, timeoutMs);
      try {
        req = httpRequest(
          {
            host,
            port,
            path: pathname,
            method,
            headers: body ? { 'Content-Type': 'application/json' } : {},
            timeout: timeoutMs,
          },
          (res) => {
            let text = '';
            let ended = false;
            if (!res || typeof res.on !== 'function') return finish({ ok: false, error: 'no response' });
            res.on('data', (chunk) => {
              text += chunk;
            });
            res.on('end', () => {
              ended = true;
              if (res.statusCode && (res.statusCode < 200 || res.statusCode >= 300)) {
                return finish({ ok: false, error: `HTTP ${res.statusCode}` });
              }
              try {
                const parsed = text ? JSON.parse(text) : {};
                finish(parsed && typeof parsed === 'object' ? parsed : { ok: false, error: 'invalid response' });
              } catch (error) {
                finish({ ok: false, error: `response parse failed: ${error.message}` });
              }
            });
            res.on('error', (error) => finish({ ok: false, error: error.message }));
            res.on('aborted', () => finish({ ok: false, error: 'response aborted' }));
            res.on('close', () => {
              if (!ended) finish({ ok: false, error: 'response closed before end' });
            });
          }
        );
        if (req && typeof req.on === 'function')
          req.on('error', (error) => finish({ ok: false, error: error.message }));
        if (req && typeof req.on === 'function') req.on('timeout', timeout);
        if (body && typeof req.write === 'function') req.write(JSON.stringify(body));
        if (typeof req.end === 'function') req.end();
      } catch (error) {
        finish({ ok: false, error: error.message });
      }
    });
  }

  return {
    getSettings: () => request('/api/work-items/notification-settings'),
    updateSettings: (patch) => request('/api/work-items/notification-settings', 'PUT', patch),
    listWorkItems: () => request('/api/work-items?include_low_confidence=1'),
    listBubbleItems: () => request('/api/work-items'),
  };
}

module.exports = { createWorkItemNotificationClient };
