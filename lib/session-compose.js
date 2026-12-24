const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { HOME, assertSafePath, resolveDir, sanitizeAgentName, sanitizeSessionId } = require('./config');
const { iterateJsonlLines } = require('./fs-utils');
const { PLATFORMS } = require('./platforms');
const { canSendToSession, getStoredSessionLifecycle } = require('./session-lifecycle');
const { NATIVE_COMMANDS, sendViaSession } = require('./session-transport');
const { codexAppServerAvailable } = require('./codex-app-server');

const { createDshClient } = require('./dsh-session');
const { clients, isDesktop, mainSession, desktopTurn, dispatchDesktop } = require('./desktop-session');
const stores = new Map();
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const OPEN_TURN_STALE_AFTER_MS = 30 * 60 * 1000;
const ACCEPTED_REQUEST_RELEASE_AFTER_MS = 5 * 60 * 1000;
const MESSAGES = Object.freeze({
  platform_not_found: '未找到目标平台',
  platform_send_unsupported: '该平台暂不支持原生会话发送',
  session_not_found: '未找到目标会话',
  session_deleted: '会话已删除，无法继续发送',
  session_archived: '会话已归档，请先恢复后再发送',
  session_cwd_unavailable: '原会话的工作目录已不存在，无法恢复该会话；请先恢复工作目录或原应用',
  session_transport_unavailable: '本机找不到对应的原生命令',
  session_busy: '目标会话正在执行中，请稍后再试',
  send_in_progress: '已有一条发送请求正在处理中',
  delivery_unknown: '发送结果暂时无法确认，请检查目标会话',
  request_id_conflict: 'request_id 已绑定其他提示词',
});
const failure = (code, message = MESSAGES[code] || '会话发送失败', status = 409) => ({
  status,
  body: { ok: false, code, message },
});
const unknown = () => failure('delivery_unknown', undefined, 503);
const pending = () => failure('send_in_progress');

// Write the intent before invoking a native command. Never evict receipts: an old
// request ID must not silently become permission to send again. Fail closed at
// capacity instead. This store is shared by route instances in one server process.
class ComposeStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.records = new Map();
    try {
      const fileMtimeMs = fs.statSync(filePath).mtimeMs;
      const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (data.version !== 1 || !Array.isArray(data.records)) throw new Error('Invalid compose receipt store');
      for (const [key, record] of data.records) {
        if (!record || !['pending', 'accepted', 'unknown', 'failed'].includes(record.state)) {
          throw new Error('Invalid compose receipt');
        }
        if (record.state === 'pending') {
          record.state = 'unknown';
          record.result = unknown();
        }
        if (!Number.isFinite(record.createdAt)) record.createdAt = fileMtimeMs;
        if (record.baseline != null && !Number.isFinite(record.dispatchedAt)) {
          record.dispatchedAt = record.createdAt;
        }
        this.records.set(key, record);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temp = `${this.filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ version: 1, records: [...this.records] }));
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      fs.renameSync(temp, this.filePath);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }
}

function defaultStore() {
  const file = process.env.AGENTXRAY_COMPOSE_FILE || path.join(HOME, '.agentxray', 'session-compose.json');
  if (!stores.has(file)) stores.set(file, new ComposeStore(file));
  return stores.get(file);
}

// No --version / --help subprocess: capability probes must never launch agents.
async function nativeExecutableAvailable(platform) {
  const command = platform === 'codex' ? 'codex' : 'claude';
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    for (const extension of extensions) {
      const file = path.join(dir, command + extension);
      try {
        await fsp.access(file, fs.constants.X_OK);
        if ((await fsp.stat(file)).isFile()) return true;
      } catch {
        // Continue searching PATH.
      }
    }
  }
  return false;
}

function contentText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map((part) => part.text || '').join('\n') : '';
}

function isClaudeUserPromptRecord(record) {
  if (record.isMeta === true) return false;
  const text = contentText(record.message?.content).trim();
  if (!text) return false;
  return !(
    text.startsWith('<local-command-') ||
    text.startsWith('<command-name>') ||
    text.startsWith('<local-command-stdout>')
  );
}

// Read native turn markers, not recency or the UI's inferred task status.
// The adapters deliberately omit some of these markers from normalized messages.
async function readNativeTurn({ platform, session, dir, sessionId, agent, records, messages, ends }) {
  if (isDesktop(platform.id)) return desktopTurn(platform.id, { messages, ends });
  if (platform.id === 'dsh') {
    // The adapter already decoded compressed logs. The desktop controller
    // also checks for outstanding input, queued work and an active writer.
    if (!Array.isArray(records) || records.find((r) => r.type === 'session')?.id !== sessionId)
      throw failure('target_mismatch');
    const completedPrompts = new Map();
    let busy = false;
    let prompt;
    for (const [index, record] of records.entries()) {
      if (record.type === 'turn/start') busy = true;
      if (record.type === 'user/message' && (!record.data?.source?.kind || record.data.source.kind === 'user')) {
        prompt = { digest: hash(contentText(record.data?.content).trim()), position: index + 1 };
      }
      if (record.type === 'turn/end') {
        busy = false;
        if (prompt) completedPrompts.set(prompt.digest, prompt.position);
        prompt = null;
      }
    }
    return { busy, position: records.length, completedPrompts };
  }
  const file = session.filePath || session.sourcePath || (await platform.find?.(dir, sessionId, { agent }));
  if (!file) throw new Error('Native session log is unavailable');
  const fileStat = await fsp.stat(file);
  await fsp.access(file, fs.constants.R_OK);
  const state = {
    busy: false,
    position: 0,
    completedPrompts: new Map(),
    staleOpenTurn: false,
    openTurnId: null,
    lastActivityMs: fileStat.mtimeMs,
  };
  let lastTimestampMs = fileStat.mtimeMs;
  let promptHash = null;
  let promptPosition = 0;
  let turnId = null;
  let explicitTurnOpen = false;
  const finish = () => {
    state.busy = false;
    explicitTurnOpen = false;
    state.openTurnId = null;
    if (promptHash) state.completedPrompts.set(promptHash, promptPosition);
  };
  for await (const record of iterateJsonlLines(file)) {
    state.position++;
    const recordTimestampMs = Date.parse(record.timestamp || '');
    if (Number.isFinite(recordTimestampMs)) lastTimestampMs = Math.max(lastTimestampMs, recordTimestampMs);
    if (platform.id === 'codex') {
      const payload = record.payload || {};
      if (record.type === 'event_msg') {
        if (payload.type === 'task_started') {
          turnId = payload.turn_id || null;
          state.openTurnId = turnId;
          explicitTurnOpen = true;
          state.busy = true;
        } else if (['task_complete', 'task_completed', 'turn_aborted'].includes(payload.type)) {
          if (!turnId || !payload.turn_id || turnId === payload.turn_id) finish();
        }
      }
      if (record.type === 'response_item' && payload.type === 'message') {
        const text = contentText(payload.content);
        if (payload.role === 'user' && text.startsWith('<turn_aborted>')) finish();
        else if (payload.role === 'user') {
          promptHash = hash(text);
          promptPosition = state.position;
        } else if (payload.role === 'assistant' && payload.phase === 'final_answer' && !explicitTurnOpen) finish();
      }
    } else if (!record.sessionId || record.sessionId === sessionId) {
      if (record.type === 'user') {
        const text = contentText(record.message?.content);
        if (text.startsWith('[Request interrupted by user')) finish();
        else if (isClaudeUserPromptRecord(record)) {
          state.busy = true;
          if (text) {
            promptHash = hash(text);
            promptPosition = state.position;
          }
        }
      } else if (record.type === 'assistant') {
        state.busy = true;
        if (['end_turn', 'stop_sequence', 'max_tokens'].includes(record.message?.stop_reason)) finish();
      } else if (record.type === 'system' && record.subtype === 'turn_duration') finish();
    }
  }
  if (['running', 'executing', 'in_progress'].includes(session.status)) state.busy = true;
  else if (state.busy && Date.now() - lastTimestampMs > OPEN_TURN_STALE_AFTER_MS) {
    // Native logs can end mid-turn when the host client is interrupted. Without
    // an explicit running status, a half-hour-old open marker is stale rather
    // than a reason to make native continuation permanently unavailable.
    state.busy = false;
    state.staleOpenTurn = true;
  }
  state.lastActivityMs = lastTimestampMs;
  return state;
}

function createSessionComposeService({
  platforms = PLATFORMS,
  store,
  dshClient = createDshClient(),
  desktopClients = clients,
  transport = (payload) => (payload.platform === 'dsh' ? dshClient.send(payload) : sendViaSession(payload)),
  executableAvailable = nativeExecutableAvailable,
  codexAppServerReady = codexAppServerAvailable,
  readLifecycle = getStoredSessionLifecycle,
  readTurn = readNativeTurn,
} = {}) {
  const receipts = () => store || defaultStore();

  async function scope(input) {
    if (typeof input.platform !== 'string' || !Object.hasOwn(platforms, input.platform)) {
      throw failure('platform_not_found', '未找到目标平台', 404);
    }
    const platform = platforms[input.platform];
    if (typeof input.sessionId !== 'string' || !sanitizeSessionId(input.sessionId)) {
      throw failure('invalid_session', '会话 ID 无效', 400);
    }
    if (input.agent != null && (typeof input.agent !== 'string' || !sanitizeAgentName(input.agent))) {
      throw failure('invalid_agent', 'agent 参数无效', 400);
    }
    if (input.dir != null && typeof input.dir !== 'string') throw failure('invalid_dir', '日志目录参数无效', 400);
    const agent = platform.needsAgent ? input.agent : null;
    if (platform.needsAgent && !agent) throw failure('invalid_agent', '请指定 agent', 400);
    const resolved = resolveDir(input.dir, platform.defaultDir());
    if (input.dir && resolved !== platform.defaultDir()) await assertSafePath(resolved);
    const dir = await fsp.realpath(resolved).catch((error) => {
      if (error.code === 'ENOENT') return path.resolve(resolved);
      throw error;
    });
    const lockKey = JSON.stringify([platform.id, agent, input.sessionId]);
    return { platform, agent, dir, sessionId: input.sessionId, lockKey, key: JSON.stringify([lockKey, dir]) };
  }

  async function inspect(target) {
    if (
      !isDesktop(target.platform.id) &&
      !['codex', 'dsh'].includes(target.platform.id) &&
      !Object.hasOwn(NATIVE_COMMANDS, target.platform.id)
    ) {
      throw failure('platform_send_unsupported', undefined, 501);
    }
    const identity = { platform: target.platform.id, sessionId: target.sessionId, agent: target.agent };
    const checkLifecycle = (session, stored) => {
      const result = canSendToSession(session, stored);
      if (!result.ok) throw failure(result.code, MESSAGES[result.code] || result.message, result.status);
      if (session?.lifecycle === 'deleted' || session?.status === 'deleted') {
        throw failure('session_deleted');
      }
      if (session?.lifecycle === 'archived') {
        throw failure('session_archived');
      }
    };
    checkLifecycle(null, await readLifecycle(identity));
    const payload = await target.platform
      .getSession(target.dir, target.sessionId, { agent: target.agent })
      .catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
    if (!payload?.session) throw failure('session_not_found', undefined, 404);
    const session = payload.session;
    if (session.id !== target.sessionId) throw failure('target_mismatch', '解析出的会话身份与请求不一致');
    checkLifecycle(session, await readLifecycle(identity));
    if (isDesktop(target.platform.id)) {
      const id = target.platform.id;
      if (!(await mainSession(target.platform, target.dir, payload)))
        throw failure('target_mismatch', '仅支持默认目录下的完整主会话');
      if (!(await desktopClients[id].available(session.id))) {
        throw failure(
          'session_transport_unavailable',
          id === 'workbuddy'
            ? 'WorkBuddy 原会话发送通道不可用，当前仅支持通知。请在 WorkBuddy 中继续对话。'
            : '请用同一账号登录豆包 CLI，并确认该会话可导出。桌面端可单独接收通知。',
          503
        );
      }
      if (
        id === 'doubao' &&
        session.cwd &&
        (!path.isAbsolute(session.cwd) || !(await fsp.stat(session.cwd).catch(() => null))?.isDirectory())
      )
        throw failure('session_cwd_unavailable');
      const turn = await readTurn({ ...target, session, messages: payload.messages, ends: payload.ends });
      checkLifecycle(session, await readLifecycle(identity));
      return { session, turn };
    }
    if (typeof session.cwd !== 'string' || !path.isAbsolute(session.cwd) || session.cwd.includes('\0')) {
      throw failure('session_cwd_unavailable');
    }
    try {
      if (!(await fsp.stat(session.cwd)).isDirectory()) throw failure('session_cwd_unavailable');
    } catch (error) {
      if (error.body) throw error;
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw failure('session_cwd_unavailable');
      throw error;
    }
    if (target.platform.id === 'dsh') {
      const root = await fsp.realpath(path.join(require('node:os').homedir(), '.dsh', 'sessions')).catch(() => null);
      if (
        target.dir !== root ||
        session.parentSession ||
        session.origin === 'subagent' ||
        !/^[\w-]{1,180}$/.test(session.id)
      )
        throw failure('target_mismatch', '仅支持 DSH 桌面默认目录下的主会话');
      if (!(await dshClient.available()))
        throw failure('session_transport_unavailable', '请打开安装了 AgentXRay 桥接插件的 DSH 桌面应用', 503);
    }
    const transportReady =
      target.platform.id === 'codex'
        ? await codexAppServerReady()
        : target.platform.id === 'dsh' || (await executableAvailable(target.platform.id));
    if (!transportReady) {
      throw failure('session_transport_unavailable', undefined, 503);
    }
    const turn = await readTurn({ ...target, session, records: payload.records });
    checkLifecycle(session, await readLifecycle(identity));
    return { session, turn };
  }

  function busyRecord(target, turn, except = null) {
    let changed = false;
    let blocking = null;
    for (const record of receipts().records.values()) {
      if (record === except || record.lockKey !== target.lockKey || record.released || record.state === 'failed')
        continue;
      const completedPosition = turn.completedPrompts.get(record.promptHash);
      if (record.scope === target.key && Number.isInteger(record.baseline) && completedPosition > record.baseline) {
        if (record.state === 'unknown') {
          record.state = 'accepted';
          record.result = {
            status: 200,
            body: {
              ok: true,
              accepted: true,
              receipt_id: `agentxray-transcript-recovery-${crypto.randomUUID()}`,
            },
          };
        }
        record.released = true;
        changed = true;
        continue;
      }
      const dispatchedAt = Number(record.dispatchedAt || record.createdAt || 0);
      if (
        record.state === 'accepted' &&
        Number.isInteger(record.baseline) &&
        turn.position <= record.baseline &&
        !turn.busy &&
        dispatchedAt > 0 &&
        Date.now() - dispatchedAt > ACCEPTED_REQUEST_RELEASE_AFTER_MS
      ) {
        // Codex can acknowledge a queued prompt for an interrupted thread that
        // never resumes. If the transcript has not advanced at all, retaining
        // the lock forever prevents every later send attempt.
        record.released = true;
        record.releaseReason = 'not_started';
        changed = true;
        continue;
      }
      if (!blocking) blocking = record;
    }
    if (changed) receipts().save();
    return blocking;
  }

  function requestKey(target, requestId) {
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256 || requestId.includes('\0')) {
      throw failure('invalid_request_id', 'request_id 不能为空且不能超过 256 个字符', 400);
    }
    return JSON.stringify([target.key, requestId]);
  }

  async function capability(input) {
    const target = await scope(input);
    let capabilityBody;
    try {
      const { turn } = await inspect(target);
      const active = busyRecord(target, turn);
      const busy = !!active || turn.busy;
      const code =
        active?.state === 'pending'
          ? 'send_in_progress'
          : active?.state === 'unknown'
            ? 'delivery_unknown'
            : 'session_busy';
      capabilityBody = { supported: true, busy, ...(busy ? { code, reason: MESSAGES[code] } : {}) };
    } catch (error) {
      const result = error.body ? error : failure('target_read_failed', '无法安全读取目标会话', 503);
      capabilityBody = { supported: false, code: result.body.code, reason: result.body.message };
    }
    const record = input.request_id == null ? null : receipts().records.get(requestKey(target, input.request_id));
    const recovery =
      input.request_id == null
        ? {}
        : {
            request: record ? { request_id: record.requestId, state: record.state, ...record.result.body } : null,
          };
    return { status: 200, body: { ...capabilityBody, ...recovery } };
  }

  async function send(input) {
    if (
      typeof input.prompt !== 'string' ||
      !input.prompt.trim() ||
      input.prompt.length > 100000 ||
      input.prompt.includes('\0')
    ) {
      return failure('invalid_prompt', '请输入有效提示词，最多 100000 个字符，不能包含 NUL', 400);
    }
    const target = await scope(input);
    const key = requestKey(target, input.request_id);
    const database = receipts();
    const promptHash = hash(isDesktop(target.platform.id) ? input.prompt.trim() : input.prompt);
    const previous = database.records.get(key);
    if (previous) {
      return previous.promptHash === promptHash ? previous.result : failure('request_id_conflict');
    }
    if (database.records.size >= 10000)
      return failure('compose_store_full', '发送记录存储已满，暂时无法接受新的请求', 503);
    // Reserve synchronously before any target I/O, including concurrent HTTP requests.
    const record = {
      scope: target.key,
      lockKey: target.lockKey,
      requestId: input.request_id,
      promptHash,
      baseline: null,
      createdAt: Date.now(),
      dispatchedAt: null,
      state: 'pending',
      result: pending(),
    };
    if ([...database.records.values()].some((item) => item.lockKey === target.lockKey && item.state === 'pending'))
      return pending();
    database.records.set(key, record);
    let dispatched = false;
    try {
      const { session, turn } = await inspect(target);
      if (busyRecord(target, turn, record) || turn.busy) {
        throw failure('session_busy');
      }
      record.baseline = turn.position;
      record.dispatchedAt = Date.now();
      database.save();
      dispatched = true;
      const payload = {
        platform: target.platform.id,
        agent: target.agent,
        session_id: session.id,
        cwd: session.cwd,
        prompt: input.prompt,
        request_id: input.request_id,
        stale_turn: turn.staleOpenTurn,
        stale_turn_id: turn.openTurnId,
      };
      const delivery = isDesktop(target.platform.id)
        ? await dispatchDesktop(target, desktopClients[target.platform.id], payload, turn.position)
        : await transport(payload);
      if (delivery?.ok === true && delivery.accepted === true && delivery.receipt_id) {
        record.state = 'accepted';
        record.result = { status: 200, body: { ok: true, accepted: true, receipt_id: delivery.receipt_id } };
      } else {
        const definite = [
          'session_not_found',
          'session_transport_unavailable',
          'platform_send_unsupported',
          'invalid_transport_payload',
          'session_cwd_unavailable',
          'session_busy',
          'codex_app_server_unavailable',
          'codex_thread_resume_failed',
          'codex_writer_release_timeout',
          'codex_turn_start_failed',
        ].includes(delivery?.code);
        record.state = definite ? 'failed' : 'unknown';
        record.result = definite
          ? failure(delivery.code, MESSAGES[delivery.code] || delivery.message, delivery.status || 503)
          : unknown();
      }
      database.save();
      return record.result;
    } catch (error) {
      if (!dispatched) {
        database.records.delete(key);
        return error.body ? error : failure('target_read_failed', '无法安全读取目标会话', 503);
      }
      record.state = 'unknown';
      record.result = unknown();
      try {
        database.save();
      } catch {
        /* The persisted pending intent also recovers as unknown. */
      }
      return record.result;
    }
  }

  return { capability, send };
}

module.exports = { ComposeStore, createSessionComposeService, nativeExecutableAvailable, readNativeTurn };
