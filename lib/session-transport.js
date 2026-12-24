const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fsp = require('node:fs/promises');
const { promisify } = require('node:util');
const { sendViaCodexAppServer } = require('./codex-app-server');
const { sendClaudeInboxMessage } = require('./claude-inbox');

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 180000;

const NATIVE_COMMANDS = Object.freeze({
  'claude-code': (payload) => ({
    file: 'claude',
    // The inbox socket is preferred for live sessions. This is the fallback
    // for an exited session, where a headless resume can safely write the log.
    args: ['-p', '--resume', payload.session_id, '--output-format', 'json', '--', payload.prompt],
  }),
});

async function runCommand(file, args, { cwd, timeoutMs }) {
  return execFileAsync(file, args, {
    cwd: cwd || undefined,
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
}

async function cwdAvailable(cwd) {
  if (!cwd) return true;
  try {
    return (await fsp.stat(cwd)).isDirectory();
  } catch {
    return false;
  }
}

function validPayload(payload) {
  return (
    payload &&
    typeof payload.platform === 'string' &&
    typeof payload.session_id === 'string' &&
    typeof payload.prompt === 'string' &&
    payload.platform.trim() &&
    payload.session_id.trim() &&
    payload.prompt.trim()
  );
}

async function sendViaSession(
  payload,
  { run = runCommand, timeoutMs = DEFAULT_TIMEOUT_MS, codexAppServerFactory } = {}
) {
  if (!validPayload(payload)) {
    return {
      ok: false,
      code: 'invalid_transport_payload',
      message: 'Native session transport payload is invalid',
      status: 400,
    };
  }

  if (payload.platform === 'codex') {
    return sendViaCodexAppServer(payload, { clientFactory: codexAppServerFactory });
  }

  if (payload.platform === 'claude-code') {
    try {
      return await sendClaudeInboxMessage(payload);
    } catch (error) {
      if (error?.code !== 'claude_inbox_unavailable') throw error;
    }
  }

  const buildCommand = NATIVE_COMMANDS[payload.platform];
  if (!buildCommand) {
    return {
      ok: false,
      code: 'platform_send_unsupported',
      message: `AgentXRay native sending is not supported for platform ${payload.platform}`,
      status: 501,
    };
  }

  const command = buildCommand(payload);
  try {
    await run(command.file, command.args, { cwd: payload.cwd || null, timeoutMs });
  } catch (error) {
    if (error?.code === 'ENOENT') {
      if (!(await cwdAvailable(payload.cwd))) {
        return {
          ok: false,
          code: 'session_cwd_unavailable',
          message: 'The target session working directory no longer exists',
          status: 409,
        };
      }
      return {
        ok: false,
        code: 'session_transport_unavailable',
        message: `Native command ${command.file} is not available`,
        status: 503,
      };
    }
    if (error?.code === 'ETIMEDOUT' || error?.killed === true) {
      return {
        ok: false,
        code: 'delivery_unknown',
        message: 'Native session delivery timed out; inspect the target session',
        status: 503,
      };
    }
    return {
      ok: false,
      code: 'session_delivery_failed',
      message: error?.stderr?.trim() || error?.message || 'Native session command failed',
      status: 502,
    };
  }

  return {
    ok: true,
    accepted: true,
    receipt_id: `agentxray-native-${crypto.randomUUID()}`,
    transport: 'native-session',
    platform: payload.platform,
    session_id: payload.session_id,
  };
}

module.exports = { DEFAULT_TIMEOUT_MS, NATIVE_COMMANDS, sendViaSession };
