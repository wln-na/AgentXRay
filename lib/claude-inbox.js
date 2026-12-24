const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const DEFAULT_REGISTRY = path.join(os.homedir(), '.agentxray', 'feishu', 'claude-sessions.json');

const HOOK_MARKER = 'agentxray-feishu-inbox';
const LEGACY_HOOK_MARKERS = ['prompt-sidecar-inbox', 'register_session.py'];

function registryPath() {
  return path.resolve(process.env.AGENTXRAY_CLAUDE_INBOX_REGISTRY || DEFAULT_REGISTRY);
}

function registeredSocket(sessionId, filePath = registryPath()) {
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entry = data?.sessions?.[sessionId];
    const socket = typeof entry?.socket === 'string' ? entry.socket.trim() : '';
    return socket && fs.existsSync(socket) ? socket : '';
  } catch {
    return '';
  }
}

function unavailable(message) {
  const error = new Error(message);
  error.code = 'claude_inbox_unavailable';
  return error;
}

function hookCommand(event) {
  const script = path.resolve(__dirname, '..', 'bin', 'claude-inbox-hook.js');
  return `AGENTXRAY_CLAUDE_INBOX_EVENT=${event} AGENTXRAY_CLAUDE_INBOX_MARKER=${HOOK_MARKER} AGENTXRAY_CLAUDE_INBOX_REGISTRY=${JSON.stringify(registryPath())} ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} 2>/dev/null || true`;
}

function installClaudeInboxHooks(settingsPath = path.join(os.homedir(), '.claude', 'settings.json')) {
  const file = path.resolve(settingsPath);
  let settings = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const next = { ...hooks };
  for (const event of ['SessionStart', 'Stop', 'SessionEnd']) {
    const entries = Array.isArray(next[event]) ? next[event] : [];
    const kept = entries.filter((entry) => {
      const serialized = JSON.stringify(entry);
      return !serialized.includes(HOOK_MARKER) && !LEGACY_HOOK_MARKERS.some((marker) => serialized.includes(marker));
    });
    kept.push({ hooks: [{ type: 'command', command: hookCommand(event) }] });
    next[event] = kept;
  }
  const changed = JSON.stringify(settings.hooks) !== JSON.stringify(next);
  if (!changed) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.agentxray.bak`);
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ ...settings, hooks: next }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, file);
  return true;
}

/** Send to a live Claude Code session through AgentXRay's local inbox. */
async function sendClaudeInboxMessage({ session_id: sessionId, prompt }, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId || typeof prompt !== 'string' || !prompt.trim()) {
    throw unavailable('Claude inbox payload is invalid');
  }
  const socketPath = registeredSocket(sessionId, options.registryPath);
  if (!socketPath) throw unavailable('Claude Code inbox socket is not registered');
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 10000);
  const payload = `${JSON.stringify({ type: 'message', sessionId, message: prompt.trim() })}\n`;

  await new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    const client = net.createConnection(socketPath);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (error) reject(error);
      else resolve();
    };
    timer = setTimeout(() => finish(unavailable('Claude Code inbox socket timed out')), timeoutMs);
    client.once('connect', () =>
      client.write(payload, 'utf8', () => {
        // Older Claude builds may close the socket without returning an ack.
        setTimeout(() => finish(), Math.min(250, timeoutMs));
      })
    );
    client.once('data', () => finish());
    client.once('error', (error) => finish(unavailable(`Claude Code inbox socket failed: ${error.message}`)));
    client.once('close', () => finish());
  });

  return {
    ok: true,
    accepted: true,
    receipt_id: `agentxray-claude-inbox-${crypto.randomUUID()}`,
    transport: 'claude-inbox',
    platform: 'claude-code',
    session_id: sessionId,
  };
}

module.exports = { DEFAULT_REGISTRY, installClaudeInboxHooks, registeredSocket, sendClaudeInboxMessage };
