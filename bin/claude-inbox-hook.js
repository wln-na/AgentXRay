#!/usr/bin/env node
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const registry = path.resolve(
  process.env.AGENTXRAY_CLAUDE_INBOX_REGISTRY || path.join(os.homedir(), '.agentxray', 'feishu', 'claude-sessions.json')
);

function readPayload() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8')) || {};
  } catch {
    return {};
  }
}

function run() {
  const input = readPayload();
  const sessionId = String(input.session_id || '').trim();
  if (!sessionId) return;
  fs.mkdirSync(path.dirname(registry), { recursive: true, mode: 0o700 });
  let data = { version: 1, sessions: {} };
  try {
    data = JSON.parse(fs.readFileSync(registry, 'utf8'));
    if (!data || typeof data !== 'object' || !data.sessions || typeof data.sessions !== 'object')
      data = { version: 1, sessions: {} };
  } catch {
    // Start a new registry on the first session.
  }
  const event = String(process.env.AGENTXRAY_CLAUDE_INBOX_EVENT || '').toLowerCase();
  if (event === 'sessionend') delete data.sessions[sessionId];
  else {
    const socket = String(process.env.CLAUDE_CODE_MESSAGING_SOCKET || '').trim();
    if (socket) {
      data.sessions[sessionId] = {
        session_id: sessionId,
        socket,
        transcript_path: String(input.transcript_path || ''),
        cwd: String(input.cwd || ''),
        updated_at: new Date().toISOString(),
      };
    }
  }
  data.version = 1;
  data.updated_at = new Date().toISOString();
  const temp = `${registry}.${process.pid}.${crypto.randomUUID()}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  fs.renameSync(temp, registry);
}

try {
  run();
} catch {
  // A hook must never block Claude Code.
}
