const { iterateJsonlLines } = require('../fs-utils');
const {
  createSessionStatsCollector,
  isSubstantiveAssistantText,
  lastTurnFacts,
  noteAssistantTurn,
  noteUserTurn,
  textFromContentBlocks,
} = require('./shared');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { DOUBAO_DIR } = require('../config');
const { createCache } = require('../cache');
const {
  withMetadataCache,
  sortSessionsByTimestampDesc,
  topToolsOf,
  makeMessage,
  estimateToolDurationMs,
} = require('./shared');
const {
  indexedDbSourceFor,
  trajectoryRootFor,
  listCachedSessions,
  getCachedSession,
  searchCachedSessions,
  refreshDoubaoIndex,
  startDoubaoRefreshTimer,
  stopDoubaoRefreshTimer,
} = require('./doubao-store');

// --- Doubao (豆包) agent session adapter ---
// Session layout:
//   <DOUBAO_DIR>/<sessionId>/agents/<agentId>/system/trajectory.jsonl
// Each line is an OpenAI-style chat record:
//   { role: "user"|"assistant"|"tool", content: string, tool_calls?: [...] }

// Doubao injects system context blocks into user messages. Cached (IndexedDB)
// copies carry them; trajectory copies usually do not. They are noise for
// display and must NOT participate in merge keys — otherwise the same message
// from the two sources produces different keys and dedup fails (visible as
// duplicated "用户实际输入" turns). Keep in sync with USER_CONTEXT_LABELS in
// frontend/src/views/sessions/lib.ts.
const DOUBAO_INJECTED_TAGS = [
  'system-reminder',
  'current-state',
  'agents_md',
  'in-app-browser-context',
  'environment_context',
  'user_instructions',
  'information',
  'attachments',
  'image',
  'current-date',
  'constraint',
  'usage_guide',
  'retained_skills',
  'sender',
];

function stripDoubaoNoise(text) {
  if (!text) return '';
  let cleaned = text;
  for (const tag of DOUBAO_INJECTED_TAGS) {
    cleaned = cleaned.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g'), '');
  }
  // Remove leading/trailing whitespace
  return cleaned.trim();
}

function extractFirstUserMessage(content) {
  if (typeof content !== 'string') return null;
  const cleaned = stripDoubaoNoise(content);
  if (!cleaned) return null;
  // Take first line, truncated
  const firstLine = cleaned.split('\n').find((l) => l.trim());
  return firstLine ? firstLine.trim().slice(0, 120) : cleaned.slice(0, 120);
}

// Find the main agent's trajectory.jsonl inside a session directory.
// A session may have multiple agents (main + subagents); we pick the first
// agent directory that contains a trajectory.jsonl.
async function findTrajectoryInSession(sessionDir) {
  const agentsDir = path.join(sessionDir, 'agents');
  let entries;
  try {
    entries = await fsp.readdir(agentsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const agentDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);
  for (const agentId of agentDirs) {
    const traj = path.join(agentsDir, agentId, 'system', 'trajectory.jsonl');
    try {
      await fsp.access(traj);
      return traj;
    } catch {
      // try next agent
    }
  }
  return null;
}

const parseSessionMetadata = withMetadataCache(_parseSessionMetadataRaw);

async function _parseSessionMetadataRaw(filePath, sessionId) {
  const stats = createSessionStatsCollector();
  let firstTimestamp = null;

  for await (const record of iterateJsonlLines(filePath)) {
    const role = record.role;
    if (!role) continue;

    stats.messageCount++;

    // Timestamps: Doubao trajectory doesn't carry per-message timestamps in
    // the record itself. We infer from file mtime for start/end.
    if (record.timestamp) {
      if (!firstTimestamp) firstTimestamp = record.timestamp;
      stats.lastTimestamp = record.timestamp;
    }

    if (role === 'user') {
      stats.userCount++;
      noteUserTurn(stats);
      if (!stats.firstUserMessage) {
        const msg = extractFirstUserMessage(record.content);
        if (msg) stats.firstUserMessage = msg;
      }
    } else if (role === 'assistant') {
      stats.assistantCount++;
      noteAssistantTurn(stats, isSubstantiveAssistantText(textFromContentBlocks(record.content)));
      const toolCalls = record.tool_calls || [];
      for (const tc of toolCalls) {
        stats.toolCallCount++;
        const name = tc.function?.name || tc.name || 'unknown';
        stats.toolNames[name] = (stats.toolNames[name] || 0) + 1;
      }
    } else if (role === 'tool') {
      stats.toolResultCount++;
    }
  }

  // Fallback timestamps from file mtime
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    stat = null;
  }
  const fileMtime = stat ? stat.mtime.toISOString() : null;
  if (!firstTimestamp) firstTimestamp = fileMtime;
  if (!stats.lastTimestamp) stats.lastTimestamp = fileMtime;

  return {
    id: sessionId,
    timestamp: firstTimestamp,
    lastActivity: stats.lastTimestamp,
    ...lastTurnFacts(stats),
    messageCount: stats.messageCount,
    userCount: stats.userCount,
    assistantCount: stats.assistantCount,
    toolCallCount: stats.toolCallCount,
    toolResultCount: stats.toolResultCount,
    spawnCount: 0,
    topTools: topToolsOf(stats.toolNames),
    model: null,
    firstUserMessage: stats.firstUserMessage || null,
    status: 'active',
    file: filePath,
  };
}

async function listTrajectorySessions(baseDir) {
  const dir = baseDir || DOUBAO_DIR;
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const sessionDirs = entries.filter((e) => e.isDirectory()).map((e) => e.name);

  const sessions = [];
  for (const sessionId of sessionDirs) {
    const sessionDir = path.join(dir, sessionId);
    const trajPath = await findTrajectoryInSession(sessionDir);
    if (!trajPath) continue;
    const meta = await parseSessionMetadata(trajPath, sessionId);
    sessions.push(meta);
  }

  return sortSessionsByTimestampDesc(sessions);
}

async function listDoubaoSessions(baseDir) {
  const inputDir = baseDir || DOUBAO_DIR;
  const trajectoryDir = trajectoryRootFor(inputDir);
  const [cached, trajectory] = await Promise.all([
    listCachedSessions(inputDir).catch(() => []),
    listTrajectorySessions(trajectoryDir),
  ]);
  const byId = new Map(trajectory.map((item) => [item.id, { ...item, dataSource: 'trajectory' }]));
  for (const item of cached) {
    const historical = byId.get(item.id);
    byId.set(item.id, {
      ...(historical || {}),
      ...item,
      messageCount: Math.max(item.messageCount || 0, historical?.messageCount || 0),
      userCount: Math.max(item.userCount || 0, historical?.userCount || 0),
      assistantCount: Math.max(item.assistantCount || 0, historical?.assistantCount || 0),
      toolCallCount: historical?.toolCallCount ?? item.toolCallCount ?? 0,
      toolResultCount: historical?.toolResultCount ?? item.toolResultCount ?? 0,
      topTools: historical?.topTools?.length ? historical.topTools : item.topTools || [],
      firstUserMessage: item.firstUserMessage || historical?.firstUserMessage || null,
      timestamp: item.timestamp || historical?.timestamp || null,
      lastActivity: item.lastActivity || historical?.lastActivity || item.timestamp || historical?.timestamp || null,
      trajectoryPath: historical?.file || null,
      sourcePath: item.file || null,
      dataSource: historical ? 'indexeddb+trajectory' : 'indexeddb',
    });
  }
  return sortSessionsByTimestampDesc([...byId.values()]);
}

async function findDoubaoSessionFile(baseDir, sessionId) {
  const dir = trajectoryRootFor(baseDir || DOUBAO_DIR);
  const sessionDir = path.join(dir, sessionId);
  try {
    await fsp.access(sessionDir);
  } catch {
    return null;
  }
  return findTrajectoryInSession(sessionDir);
}

function normalizeDoubaoRecord(record) {
  const role = record.role;
  if (!role) return null;

  const content = [];

  // Text content
  if (typeof record.content === 'string' && record.content) {
    content.push({ type: 'text', text: record.content });
  } else if (Array.isArray(record.content)) {
    for (const c of record.content) {
      if (c.type === 'text' && c.text) {
        content.push({ type: 'text', text: c.text });
      }
    }
  }

  // Tool calls (assistant messages)
  if (role === 'assistant' && Array.isArray(record.tool_calls)) {
    for (const tc of record.tool_calls) {
      const fn = tc.function || {};
      let args = fn.arguments;
      if (typeof args === 'string') {
        try {
          args = JSON.parse(args);
        } catch {
          // keep as string
        }
      }
      content.push({
        type: 'toolCall',
        id: tc.id || null,
        name: fn.name || tc.name || 'unknown',
        arguments: args || {},
      });
    }
  }

  // Tool results map to toolResult role
  const normalizedRole = role === 'tool' ? 'toolResult' : role;

  return makeMessage({
    id: record.id || null,
    timestamp: record.timestamp || null,
    role: normalizedRole,
    content,
    toolCallId: record.tool_call_id || null,
    toolName: role === 'tool' ? record.name || null : null,
    isError: Boolean(record.is_error || record.isError),
  });
}

// Estimate token count from text character length.
// Chinese ~1.5 chars/token, English ~4 chars/token; use /3 as a reasonable blend.
function estimateTokens(charCount) {
  if (!charCount || typeof charCount !== 'number') return 0;
  return Math.ceil(charCount / 3);
}

function messageTextLength(msg) {
  if (!msg || !Array.isArray(msg.content)) return 0;
  return msg.content.reduce((sum, c) => sum + (c.type === 'text' && c.text ? c.text.length : 0), 0);
}

// Module-level memo cache for deterministic assistant-duration estimates.
// LRU-bounded (key space is text-length integers, but bounded is safer).
const assistantDurationCache = createCache({ max: 500 });

// Estimate assistant message duration in ms based on output text length.
// Simulates ~30 chars/sec generation speed, minimum 500ms.
function estimateAssistantDurationMs(textLen) {
  const key = textLen || 0;
  const cached = assistantDurationCache.get(key);
  if (cached !== undefined) return cached;
  const result = !textLen ? 500 : Math.max(Math.round((textLen / 30) * 1000), 500);
  assistantDurationCache.set(key, result);
  return result;
}

// Module-level cache for parsed trajectory files, keyed by absolute path with
// mtime+size invalidation. Independent of the metadata cache in shared.js.
// LRU-bounded because parsed sessions can be large (MBs each).
const doubaoSessionCache = createCache({ max: 100, ttl: 5 * 60 * 1000 });

function clearDoubaoSessionCache() {
  doubaoSessionCache.clear();
}

async function parseDoubaoSessionFile(filePath) {
  // Cache lookup: skip re-parse if mtime and size are unchanged.
  try {
    const stat = await fsp.stat(filePath);
    const cached = doubaoSessionCache.get(filePath);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.result;
    }
  } catch {
    // If stat fails, fall through to parse.
  }

  const rawMessages = [];

  for await (const record of iterateJsonlLines(filePath)) {
    const normalized = normalizeDoubaoRecord(record);
    if (normalized) rawMessages.push(normalized);
  }

  // Session metadata: derive from file
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    stat = null;
  }

  // Assign synthetic timestamps with realistic durations.
  // Doubao trajectory has no per-message timestamps, so we estimate:
  //   - assistant messages: duration based on output text length (~30 chars/sec)
  //   - tool calls: duration based on tool type (Bash 3s, Read 0.5s, etc.)
  //   - user / toolResult messages: instantaneous
  // Forward pass: accumulate durations from 0, then offset so last msg = file mtime.
  const baseTime = stat ? stat.mtime.getTime() : Date.now();
  const count = rawMessages.length;

  // First pass: compute duration for each message
  const durations = new Array(count).fill(0);
  for (let i = 0; i < count; i++) {
    const msg = rawMessages[i];
    if (msg.role === 'assistant') {
      const textLen = messageTextLength(msg);
      durations[i] = estimateAssistantDurationMs(textLen);
    }
  }

  // Tool call → tool result pairing: add tool duration to the toolCall message.
  // buildTraceTurns pairs toolCall (in assistant content) with toolResult by id.
  // We add the tool duration to the assistant message that contains the toolCall,
  // so the span from assistant-start to toolResult-end covers the full execution.
  const pendingToolCalls = new Map(); // toolCallId → index of assistant message
  for (let i = 0; i < count; i++) {
    const msg = rawMessages[i];
    if (msg.role === 'assistant') {
      for (const c of msg.content || []) {
        if (c.type === 'toolCall' && c.id) {
          pendingToolCalls.set(c.id, { idx: i, name: c.name });
        }
      }
    }
    if (msg.role === 'toolResult' && msg.toolCallId) {
      const pending = pendingToolCalls.get(msg.toolCallId);
      if (pending) {
        durations[pending.idx] += estimateToolDurationMs(pending.name);
        pendingToolCalls.delete(msg.toolCallId);
      }
    }
  }

  // Second pass: assign timestamps by accumulating durations
  let currentTime = 0;
  const timestamps = new Array(count);
  for (let i = 0; i < count; i++) {
    timestamps[i] = currentTime;
    currentTime += durations[i];
  }
  const totalDuration = currentTime;

  // Offset so the last message ends at file mtime
  const timeOffset = baseTime - totalDuration;

  const messages = rawMessages.map((msg, idx) => {
    const ts = new Date(timeOffset + timestamps[idx]).toISOString();
    const textLen = messageTextLength(msg);
    const tokens = estimateTokens(textLen);
    const usage =
      msg.role === 'assistant'
        ? { output: tokens, input: 0, totalTokens: tokens }
        : { input: tokens, output: 0, totalTokens: tokens };
    return {
      ...msg,
      timestamp: ts,
      usage,
      model: null,
      provider: null,
      details: {
        ...(msg.details || {}),
        dataSource: 'trajectory',
        sourceSequence: idx,
        timestampEstimated: true,
      },
    };
  });

  // Extract sessionId from path: .../.sessions/<sessionId>/agents/<agentId>/system/trajectory.jsonl
  const parts = filePath.split(path.sep);
  const sessionsIdx = parts.lastIndexOf('.sessions');
  const sessionId = sessionsIdx >= 0 && sessionsIdx + 1 < parts.length ? parts[sessionsIdx + 1] : null;

  const firstTimestamp = messages.length > 0 ? messages[0].timestamp : null;

  const session = {
    id: sessionId,
    cwd: null,
    timestamp: firstTimestamp || (stat ? stat.mtime.toISOString() : null),
    version: null,
  };

  const result = { session, messages };

  // Write cache entry with current mtime+size.
  try {
    const cacheStat = await fsp.stat(filePath);
    doubaoSessionCache.set(filePath, { mtimeMs: cacheStat.mtimeMs, size: cacheStat.size, result });
  } catch {
    // Non-critical — skip caching.
  }

  return result;
}

function messageMergeKey(message) {
  const text = (message.content || [])
    .map((item) => {
      if (item.type === 'text') return stripDoubaoNoise(item.text || '');
      if (item.type === 'toolCall') return `${item.name || ''}:${JSON.stringify(item.arguments || {})}`;
      return item.summary || '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
  return text ? `${message.role || ''}|${text}` : null;
}

function mergeDoubaoMessages(trajectoryMessages, cachedMessages) {
  // One cached occurrence may replace only one matching local message.
  // Repeated follow-ups such as “继续” are separate turns.
  const cachedKeys = new Map();
  for (const item of cachedMessages) {
    const key = messageMergeKey(item);
    if (key) cachedKeys.set(key, (cachedKeys.get(key) || 0) + 1);
  }
  const historical = trajectoryMessages.filter((message) => {
    const key = messageMergeKey(message);
    if (!cachedKeys.get(key)) return true;
    cachedKeys.set(key, cachedKeys.get(key) - 1);
    return false;
  });
  return [...historical, ...cachedMessages].sort((a, b) => {
    const at = a.timestamp ? Date.parse(a.timestamp) : 0;
    const bt = b.timestamp ? Date.parse(b.timestamp) : 0;
    return at - bt;
  });
}

async function getLocalDoubaoSession(baseDir, sessionId) {
  const inputDir = baseDir || DOUBAO_DIR;
  const trajectoryPath = await findDoubaoSessionFile(inputDir, sessionId);
  const [cached, trajectory] = await Promise.all([
    getCachedSession(inputDir, sessionId).catch(() => null),
    trajectoryPath ? parseDoubaoSessionFile(trajectoryPath).catch(() => null) : Promise.resolve(null),
  ]);
  if (!cached && !trajectory) return null;
  if (!cached) return trajectory;
  const messages = mergeDoubaoMessages(trajectory?.messages || [], cached.messages || []);
  const session = {
    ...(trajectory?.session || {}),
    ...cached.session,
    id: sessionId,
    trajectoryPath: trajectoryPath || null,
    sourcePath: cached.session.sourcePath || indexedDbSourceFor(inputDir),
    dataSource: trajectory ? 'indexeddb+trajectory' : 'indexeddb',
    historyAvailable: Boolean(trajectory),
    contentAvailable: messages.length > 0,
  };
  return { session, messages };
}

async function getDoubaoSession(baseDir, sessionId) {
  const local = await getLocalDoubaoSession(baseDir, sessionId);
  if (!local || path.resolve(baseDir || DOUBAO_DIR) !== path.resolve(DOUBAO_DIR)) return local;
  const turns = require('../doubao-session').doubao.latest(sessionId);
  if (!turns) return local;
  const messages = [...local.messages];
  for (const turn of turns) {
    if (messages.length === turn.baseline) {
      const user = normalizeDoubaoRecord({ role: 'user', content: turn.query, timestamp: turn.at });
      user.details = { ...(user.details || {}), dataSource: 'sidecar' };
      messages.push(user);
    }
    const last = messages.at(-1);
    if (
      messages.length === turn.baseline + 1 &&
      last?.role === 'user' &&
      stripDoubaoNoise(textFromContentBlocks(last.content)) === turn.query.trim()
    ) {
      const assistant = normalizeDoubaoRecord({
        role: 'assistant',
        content: turn.response,
        timestamp: turn.at,
      });
      assistant.details = { ...(assistant.details || {}), dataSource: 'sidecar' };
      messages.push(assistant);
    }
  }
  return { ...local, messages };
}

module.exports = {
  stripDoubaoNoise,
  extractFirstUserMessage,
  parseSessionMetadata,
  listDoubaoSessions,
  listTrajectorySessions,
  findDoubaoSessionFile,
  getDoubaoSession,
  mergeDoubaoMessages,
  searchCachedSessions,
  // Index maintenance is explicit: read paths (list/getSession/search) only read
  // the last cache; the background timer (or a caller wanting fresh data) owns
  // the python import.
  refreshDoubaoIndex,
  startDoubaoRefreshTimer,
  stopDoubaoRefreshTimer,
  normalizeDoubaoRecord,
  estimateAssistantDurationMs,
  assistantDurationCache,
  parseDoubaoSessionFile,
  doubaoSessionCache,
  clearDoubaoSessionCache,
};
