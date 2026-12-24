// Client for the optional @agentxray/dsh-bridge desktop plugin. Never start
// a new profile, forward a token to a remote origin, or write a transcript.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const origin = 'http://127.0.0.1:18766';
const unavailable = { ok: false, code: 'session_transport_unavailable', status: 503 };

async function authenticate(request, tokenFile) {
  const handle = await fs.promises.open(
    tokenFile,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  let token;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== 64 || stat.mode & 0o077 || stat.uid !== process.getuid()) return null;
    token = await handle.readFile('utf8');
    if (!/^[a-f0-9]{64}$/.test(token)) return null;
  } finally {
    await handle.close();
  }
  const nonce = crypto.randomBytes(16).toString('hex');
  const response = await request(`${origin}/health`, {
    headers: { 'X-AgentXRay-Nonce': nonce },
    signal: AbortSignal.timeout(1500),
    redirect: 'error',
  });
  if (!response.ok) return null;
  const { name, version, profile, proof } = await response.json();
  if (
    name !== '@agentxray/dsh-bridge' ||
    profile !== 'desktop' ||
    typeof version !== 'string' ||
    typeof proof !== 'string' ||
    !/^[a-f0-9]{64}$/.test(proof)
  )
    return null;
  const expected = crypto
    .createHmac('sha256', token)
    .update(JSON.stringify([name, version, profile, nonce]))
    .digest();
  return crypto.timingSafeEqual(expected, Buffer.from(proof, 'hex')) ? token : null;
}

function createDshClient({
  request = fetch,
  tokenFile = path.join(os.homedir(), '.agentxray', 'dsh-desktop.token'),
} = {}) {
  const check = () => authenticate(request, tokenFile).catch(() => null);
  return {
    available: async () => Boolean(await check()),
    async send(payload) {
      const { session_id: sessionId, prompt: message } = payload;
      if (!/^[\w-]{1,180}$/.test(sessionId) || !message?.trim() || message.length > 32000 || message.includes('\0'))
        return { ok: false, code: 'invalid_transport_payload', status: 400 };
      const token = await check();
      if (!token) return unavailable;
      try {
        const response = await request(`${origin}/prompt`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(20000),
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ sessionId, message, mode: 'queue' }),
        });
        if (response.status === 409) return { ok: false, code: 'session_busy', status: 409 };
        if (response.status === 401) return unavailable;
        if (response.status === 404) return { ok: false, code: 'session_not_found', status: 404 };
        const body = await response.json();
        if (
          response.ok &&
          body.ok === true &&
          body.accepted === true &&
          body.sessionId === sessionId &&
          typeof body.requestId === 'string' &&
          /^[\w-]{1,128}$/.test(body.requestId)
        )
          return { ok: true, accepted: true, receipt_id: `agentxray-dsh-${body.requestId}` };
      } catch {
        // The controller may already have queued the prompt. Never retry it.
      }
      return { ok: false, code: 'delivery_unknown', status: 503 };
    },
  };
}

module.exports = { createDshClient };
