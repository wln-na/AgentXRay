const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const DEFAULT_WRITER_RELEASE_TIMEOUT_MS = 5000;
const DEFAULT_MESSAGE_SEEN_TIMEOUT_MS = 5000;
const ACTIVE_WRITER_PATTERN = /already has an active writer/i;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function codexAppServerSocketPath(env = process.env) {
  if (env.CODEX_APP_SERVER_SOCKET) return path.resolve(env.CODEX_APP_SERVER_SOCKET);
  const home = env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex');
  return path.join(home, 'app-server-control', 'app-server-control.sock');
}

async function codexAppServerAvailable({ socketPath = codexAppServerSocketPath() } = {}) {
  if (process.platform === 'win32') return false;
  try {
    return (await fsp.stat(socketPath)).isSocket();
  } catch {
    return false;
  }
}

function isActiveWriterError(error) {
  return ACTIVE_WRITER_PATTERN.test(String(error?.message || error || ''));
}

function isTurnListUnsupported(error) {
  return /list_turns is not supported yet/i.test(String(error?.message || error || ''));
}

function resultError(code, message, status = 503) {
  return { ok: false, accepted: false, code, message, status };
}

function sessionBusy() {
  return resultError('session_busy', '目标会话正在执行中，请稍后再试', 409);
}

class CodexAppServerClient {
  constructor({ socketPath = codexAppServerSocketPath(), url, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    this.socketPath = socketPath;
    this.url = url;
    this.requestTimeoutMs = requestTimeoutMs;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
  }

  async connect() {
    if (this.ws?.readyState === WebSocket.OPEN) return this;
    await new Promise((resolve, reject) => {
      const options = this.url
        ? {}
        : {
            createConnection: () => net.createConnection(this.socketPath),
          };
      const ws = new WebSocket(this.url || 'ws://localhost/', options);
      this.ws = ws;
      ws.once('open', resolve);
      ws.once('error', reject);
      ws.on('message', (data) => this.handleMessage(data));
      ws.on('error', (error) => this.rejectPending(error));
      ws.on('close', () => this.rejectPending(new Error('Codex app-server connection closed')));
    });
    await this.request('initialize', {
      clientInfo: { name: 'agentxray', version: '1.0' },
      capabilities: { experimentalApi: true },
    });
    this.ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    return this;
  }

  handleMessage(data) {
    let message;
    try {
      message = JSON.parse(String(data));
    } catch {
      return;
    }
    if (!message?.id || !this.pending.has(message.id)) return;
    const pending = this.pending.get(message.id);
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(message.error.message || JSON.stringify(message.error));
      error.rpc = message.error;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
  }

  rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(method, params = {}) {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Codex app-server is not connected'));
    }
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    this.rejectPending(new Error('Codex app-server client closed'));
    this.ws?.close();
    this.ws = null;
  }
}

function latestTurn(thread) {
  const turns = Array.isArray(thread?.turns) ? thread.turns : [];
  return turns[turns.length - 1] || null;
}

function hasConfirmedStaleTurn(payload, latest) {
  return (
    payload.stale_turn === true &&
    typeof latest?.id === 'string' &&
    latest.id.trim() !== '' &&
    latest.id === payload.stale_turn_id
  );
}

async function readThreadWithTurns(client, threadId) {
  return (await client.request('thread/read', { threadId, includeTurns: true }))?.thread;
}

async function interruptWriter(client, threadId, turnId) {
  if (!turnId) return false;
  try {
    await client.request('turn/interrupt', { threadId, turnId });
    return true;
  } catch {
    return false;
  }
}

async function resumeThread(client, threadId, { writerTimeoutMs }) {
  const deadline = Date.now() + writerTimeoutMs;
  while (true) {
    try {
      return await client.request('thread/resume', { threadId, excludeTurns: true });
    } catch (error) {
      if (isTurnListUnsupported(error)) return null;
      if (!isActiveWriterError(error) || Date.now() >= deadline) throw error;
      await delay(250);
    }
  }
}

function recordContainsUserText(record, text) {
  if (record?.type === 'response_item' && record.payload?.type === 'message') {
    if (record.payload.role !== 'user') return false;
    return (record.payload.content || []).some((content) => content?.type === 'input_text' && content.text === text);
  }
  if (record?.type === 'event_msg' && record.payload?.type === 'item_completed') {
    const item = record.payload.item || {};
    if (item.type !== 'UserMessage') return false;
    return (item.content || []).some((content) => content?.type === 'text' && content.text === text);
  }
  return false;
}

async function readAppendedText(filePath, startOffset) {
  const chunks = [];
  const stream = fs.createReadStream(filePath, { start: startOffset, encoding: 'utf8' });
  for await (const chunk of stream) chunks.push(chunk);
  return chunks.join('');
}

async function waitForTurnMessage(filePath, startOffset, text, timeoutMs) {
  if (!filePath || !Number.isInteger(startOffset)) return true;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const appended = await readAppendedText(filePath, startOffset);
      for (const line of appended.split('\n')) {
        if (!line.trim()) continue;
        try {
          if (recordContainsUserText(JSON.parse(line), text)) return true;
        } catch {
          // Ignore a partially written final line and poll again.
        }
      }
    } catch {
      // The session log may not exist yet on a brand-new thread.
    }
    if (Date.now() >= deadline) return false;
    await delay(200);
  }
}

async function sendViaCodexAppServer(
  payload,
  {
    client,
    clientFactory,
    writerReleaseTimeoutMs = DEFAULT_WRITER_RELEASE_TIMEOUT_MS,
    messageSeenTimeoutMs = DEFAULT_MESSAGE_SEEN_TIMEOUT_MS,
  } = {}
) {
  let appServer = client || null;
  let owned = false;
  try {
    if (!appServer) {
      appServer = clientFactory ? await clientFactory() : await new CodexAppServerClient().connect();
      owned = true;
    }
    if (typeof appServer.connect === 'function' && !client) await appServer.connect();

    let thread;
    let readWithTurns = true;
    try {
      thread = await readThreadWithTurns(appServer, payload.session_id);
    } catch (error) {
      if (isActiveWriterError(error)) return sessionBusy();
      if (/ephemeral threads do not support includeTurns/.test(error.message) || isTurnListUnsupported(error)) {
        readWithTurns = false;
        thread = (await appServer.request('thread/read', { threadId: payload.session_id }))?.thread;
      } else {
        return resultError('codex_app_server_unavailable', 'Codex 本机控制通道不可用，请先打开 Codex 后重试');
      }
    }

    const latest = latestTurn(thread);
    const confirmedStaleTurn = readWithTurns && hasConfirmedStaleTurn(payload, latest);
    const wasInProgress = latest?.status === 'inProgress';
    if (wasInProgress) {
      if (!confirmedStaleTurn || !(await interruptWriter(appServer, payload.session_id, latest.id))) {
        return sessionBusy();
      }
    }

    try {
      await appServer.request('thread/resume', {
        threadId: payload.session_id,
        excludeTurns: true,
      });
    } catch (error) {
      if (isTurnListUnsupported(error)) {
        // Fresh threads on some app-server builds cannot paginate turns, but
        // turn/start can still load and run the thread.
      } else if (!isActiveWriterError(error)) {
        return resultError('codex_thread_resume_failed', `无法恢复 Codex 线程：${error.message}`, 502);
      } else {
        if (!confirmedStaleTurn) return sessionBusy();
        let current;
        try {
          // A different writer may have advanced the thread since the initial read.
          current = latestTurn(await readThreadWithTurns(appServer, payload.session_id));
        } catch {
          return sessionBusy();
        }
        if (!hasConfirmedStaleTurn(payload, current)) return sessionBusy();
        if (!wasInProgress && !(await interruptWriter(appServer, payload.session_id, current.id))) {
          return sessionBusy();
        }
        try {
          await resumeThread(appServer, payload.session_id, { writerTimeoutMs: writerReleaseTimeoutMs });
        } catch (retryError) {
          if (isTurnListUnsupported(retryError)) {
            // A confirmed stale turn may continue through this protocol downgrade.
          } else if (isActiveWriterError(retryError)) {
            return resultError('codex_writer_release_timeout', '旧执行权未释放，已停止发送；请重试', 503);
          } else {
            return resultError('codex_thread_resume_failed', `无法恢复 Codex 线程：${retryError.message}`, 502);
          }
        }
      }
    }

    const logOffset = thread?.path ? (await fsp.stat(thread.path)).size : null;
    let started;
    try {
      const turnParams = {
        threadId: payload.session_id,
        input: [{ type: 'text', text: payload.prompt }],
      };
      if (payload.request_id) turnParams.clientUserMessageId = payload.request_id;
      started = await appServer.request('turn/start', turnParams);
    } catch (error) {
      if (isActiveWriterError(error)) return sessionBusy();
      if (/timed out|connection closed/i.test(error.message)) {
        return resultError('delivery_unknown', 'Codex 回合启动结果暂时无法确认，请检查目标会话', 503);
      }
      return resultError('codex_turn_start_failed', `Codex 新回合启动失败：${error.message}`, 502);
    }

    const turnId = started?.turn?.id;
    if (!turnId) {
      return resultError('delivery_unknown', 'Codex 已返回启动响应，但缺少回合 ID', 503);
    }
    if (
      thread?.ephemeral !== true &&
      !(await waitForTurnMessage(thread?.path, logOffset, payload.prompt, messageSeenTimeoutMs))
    ) {
      return resultError('delivery_unknown', 'Codex 回合已启动，但消息尚未出现在会话日志中', 503);
    }

    return {
      ok: true,
      accepted: true,
      started: true,
      receipt_id: `agentxray-app-server-${crypto.randomUUID()}`,
      transport: 'codex-app-server',
      platform: 'codex',
      session_id: payload.session_id,
      thread_id: payload.session_id,
      turn_id: turnId,
    };
  } catch (error) {
    if (isActiveWriterError(error)) return sessionBusy();
    return resultError('codex_app_server_unavailable', error.message || 'Codex 控制通道不可用', 503);
  } finally {
    if (owned) appServer?.close?.();
  }
}

module.exports = {
  CodexAppServerClient,
  codexAppServerAvailable,
  codexAppServerSocketPath,
  sendViaCodexAppServer,
};
