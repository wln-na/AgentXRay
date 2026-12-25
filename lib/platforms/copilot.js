// GitHub Copilot agent 平台适配器：Copilot CLI / VS Code agent-host 的会话状态
// 目录是 <COPILOT_DIR>/<sessionId>/，权威对话记录是同目录的 events.jsonl，
// 元信息在 workspace.yaml（id / name / cwd / created_at / updated_at / client_name）。
//
// 每行是一个事件信封 { type, data, id, timestamp, parentId }。子代理事件额外带
// 顶层 agentId（与主流程混写在同一个文件里）；本适配器只解析主流程，子代理事件
// 一律跳过（v1 不做 children 路由）。
//
// 关键记录：
//   session.start            模型/cwd/版本，一次
//   user.message             真实用户输入（data.content；transformedContent 会
//                            前缀 <current_datetime>，不能用）
//   assistant.message        模型输出：content 恒为字符串（可以是空串=纯工具轮），
//                            toolRequests[] 是工具调用，reasoningText 是思考文本。
//                            content 与工具调用需要扇出成多条消息：前端的
//                            isDisplayableMessage 会丢掉「既无文本又无内嵌
//                            toolCall」的 assistant 记录。
//   tool.execution_start     toolCallId 唯一，用于和 complete 配对算耗时
//   tool.execution_complete  工具结果：result.content 恒为字符串，失败时带 error
//   session.usage_record     每次模型调用的 token 用量，apiCallId 与 assistant
//                            的 apiCallId 一一对应，且总在 assistant.message 之前
//   system.message / hook.end.output.additionalContext / instruction.update /
//   session.compaction_complete.summaryContent → 系统上下文通道（不进消息流）
//
// 注意：会话目录里还有 session.db / checkpoints/ / files/ / detached-shells/ /
// *.lock，本适配器只读 events.jsonl 和 workspace.yaml。

const fsp = require('node:fs/promises');
const path = require('node:path');
const { iterateJsonlLines } = require('../fs-utils');
const { COPILOT_DIR } = require('../config');
const {
  withMetadataCache,
  withPayloadCache,
  withInFlightDedup,
  makeMessage,
  sortSessionsByTimestampDesc,
  topToolsOf,
  noteUserTurn,
  noteAssistantTurn,
  noteInterruptedTurn,
  isSubstantiveAssistantText,
  lastTurnFacts,
} = require('./shared');

const EVENTS_FILE = 'events.jsonl';
const WORKSPACE_FILE = 'workspace.yaml';

// --- workspace.yaml ---------------------------------------------------------
// 只有扁平 `key: value` 一层结构，且 package.json 里没有 yaml 依赖，所以手写
// 一个最小解析器。值可能被引号包裹（`name: "1"`），需要剥掉。
function parseWorkspaceYaml(text) {
  const out = {};
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value === '') continue;
    out[key] = value;
  }
  return out;
}

async function readCopilotWorkspace(sessionDir) {
  try {
    const text = await fsp.readFile(path.join(sessionDir, WORKSPACE_FILE), 'utf8');
    return parseWorkspaceYaml(text);
  } catch {
    return {};
  }
}

// --- normalization ----------------------------------------------------------
// One record → array of normalized messages (Cursor-style fan-out), or [] for
// metadata records and subagent traffic.

function copilotTokenUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const input = num(u.inputTokens);
  const output = num(u.outputTokens);
  const cacheRead = num(u.cacheReadTokens);
  const cacheWrite = num(u.cacheWriteTokens);
  const reasoning = num(u.reasoningTokens);
  const totalTokens = input + output + cacheRead + cacheWrite + reasoning;
  const usage = { input, output, cacheRead, cacheWrite, reasoning, totalTokens };
  const contextWindow = num(u.maxPromptTokens);
  if (contextWindow > 0) usage.contextWindow = contextWindow;
  return usage;
}

function toolResultText(data) {
  const result = data?.result;
  if (result && typeof result === 'object') {
    for (const key of ['content', 'structuredContent', 'detailedContent']) {
      const value = result[key];
      if (typeof value === 'string' && value.trim()) return value;
    }
  }
  if (typeof result === 'string' && result.trim()) return result;
  const errMessage = data?.error?.message;
  if (typeof errMessage === 'string' && errMessage.trim()) return errMessage;
  return '';
}

function normalizeCopilotRecord(rec, ctx = {}) {
  if (!rec || typeof rec !== 'object') return [];
  // Subagent streams are interleaved into the same file; v1 renders main only.
  if (rec.agentId) return [];

  const data = rec.data || {};
  const timestamp = rec.timestamp || null;
  const out = [];

  switch (rec.type) {
    case 'user.message': {
      const text = typeof data.content === 'string' ? data.content : '';
      if (!text.trim()) return [];
      out.push(
        makeMessage({
          id: data.messageId || rec.id || null,
          timestamp,
          role: 'user',
          content: [{ type: 'text', text }],
        })
      );
      return out;
    }

    case 'assistant.message': {
      const text = typeof data.content === 'string' ? data.content : '';
      const reasoning = typeof data.reasoningText === 'string' && data.reasoningText.trim() ? data.reasoningText : null;
      const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
      if (!text.trim() && toolRequests.length === 0) return [];

      // Copilot emits one assistant.message per API call, and an API call that
      // only asks for tools carries no text. Emitting an empty assistant bubble
      // there would split a single turn into two runs of tool records, so the
      // tool-only turns contribute their toolCall records alone.
      if (text.trim()) {
        const usage = data.apiCallId ? ctx.pendingUsage?.get(data.apiCallId) || null : null;
        out.push(
          makeMessage({
            id: data.messageId || rec.id || null,
            timestamp,
            role: 'assistant',
            content: [{ type: 'text', text }],
            reasoning,
            usage,
            model: data.model || ctx.model || null,
            provider: 'copilot',
          })
        );
      }
      for (const req of toolRequests) {
        if (!req || typeof req !== 'object') continue;
        out.push(
          makeMessage({
            id: req.toolCallId || null,
            timestamp,
            role: 'toolCall',
            toolCallId: req.toolCallId || null,
            toolName: req.name || 'unknown',
            details: req.arguments ?? null,
            model: data.model || ctx.model || null,
            provider: 'copilot',
          })
        );
      }
      return out;
    }

    case 'tool.execution_complete': {
      const toolCallId = data.toolCallId || null;
      if (!toolCallId) return [];
      const startedAt = ctx.startTimes?.get(toolCallId);
      const startedMs = startedAt ? Date.parse(startedAt) : Number.NaN;
      const completedMs = timestamp ? Date.parse(timestamp) : Number.NaN;
      const durationMs =
        Number.isFinite(startedMs) && Number.isFinite(completedMs) && completedMs >= startedMs
          ? completedMs - startedMs
          : null;
      const exitCode = data.shellExecution?.exitCode;
      const details = { status: data.success === false ? 'failed' : 'completed' };
      if (durationMs !== null) details.durationMs = durationMs;
      if (typeof exitCode === 'number') details.exitCode = exitCode;
      out.push(
        makeMessage({
          id: `tool-result-${toolCallId}`,
          timestamp,
          role: 'toolResult',
          content: [{ type: 'text', text: toolResultText(data) }],
          toolCallId,
          toolName: ctx.toolNames?.get(toolCallId) || null,
          details,
          isError: data.success === false,
        })
      );
      return out;
    }

    case 'session.error': {
      const text = data.message || data.errorType || 'session error';
      out.push(
        makeMessage({
          id: rec.id || null,
          timestamp,
          role: 'error',
          content: [{ type: 'text', text: String(text) }],
          isError: true,
          details: {
            errorType: data.errorType ?? null,
            errorCode: data.errorCode ?? null,
            statusCode: data.statusCode ?? null,
          },
        })
      );
      return out;
    }

    default:
      return [];
  }
}

// --- system-context channel -------------------------------------------------
// Machine-injected blocks belong in 系统上下文, never in the conversation stream.

function copilotContextMessage(rec, kind, text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  return makeMessage({
    id: rec.id || null,
    timestamp: rec.timestamp || null,
    role: 'context',
    content: [{ type: 'text', text }],
    details: { sourceKind: kind },
  });
}

function contextMessagesOf(rec, seen) {
  const data = rec.data || {};
  const out = [];
  if (rec.type === 'system.message') {
    const msg = copilotContextMessage(rec, 'system-message', data.content);
    if (msg) out.push(msg);
  } else if (rec.type === 'instruction.update') {
    const msg = copilotContextMessage(rec, 'instruction-update', data.content);
    if (msg) out.push(msg);
  } else if (rec.type === 'hook.end') {
    const injected = data.output?.additionalContext;
    // The same hook payload is re-injected verbatim on every session start.
    if (typeof injected === 'string' && injected.trim() && !seen.has(injected)) {
      seen.add(injected);
      const msg = copilotContextMessage(rec, 'hook-context', injected);
      if (msg) out.push(msg);
    }
  } else if (rec.type === 'session.compaction_complete') {
    const msg = copilotContextMessage(rec, 'compaction', data.summaryContent);
    if (msg) out.push(msg);
  }
  return out;
}

// --- parsing ----------------------------------------------------------------

async function _parseCopilotSessionFileRaw(filePath) {
  const seen = new Set();
  const pendingUsage = new Map();
  const startTimes = new Map();
  const toolNames = new Map();

  let session = null;
  let activeModel = null;
  let tokenUsage = null;
  let contextUsage = null;
  let messageCount = 0;
  const models = [];
  const messages = [];
  const contextMessages = [];

  for await (const rec of iterateJsonlLines(filePath)) {
    if (rec.agentId) continue;
    const data = rec.data || {};

    if (rec.type === 'session.start') {
      activeModel = data.selectedModel || activeModel;
      session = {
        id: data.sessionId || path.basename(path.dirname(filePath)),
        cwd: data.context?.cwd || null,
        timestamp: data.startTime || rec.timestamp || null,
        version: data.copilotVersion || null,
        model: activeModel,
        provider: 'copilot',
        producer: data.producer || null,
        filePath,
        archived: false,
      };
      continue;
    }

    if (rec.type === 'session.model_change' && data.newModel) {
      activeModel = data.newModel;
      if (!models.includes(activeModel)) models.push(activeModel);
      continue;
    }

    if (rec.type === 'session.usage_record') {
      const u = data.usage || {};
      const next = copilotTokenUsage(u);
      if (next) {
        const prev = tokenUsage || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 };
        tokenUsage = {
          input: prev.input + next.input,
          output: prev.output + next.output,
          cacheRead: prev.cacheRead + next.cacheRead,
          cacheWrite: prev.cacheWrite + next.cacheWrite,
          reasoning: prev.reasoning + next.reasoning,
          totalTokens: prev.totalTokens + next.totalTokens,
        };
        if (next.contextWindow) tokenUsage.contextWindow = next.contextWindow;
        // Copilot reports only the last request's prompt size, so this is the
        // instantaneous window occupancy, not a cumulative figure.
        const limit = next.contextWindow || null;
        const used = next.input || null;
        contextUsage = {
          used,
          limit,
          percent: used !== null && limit ? (used / limit) * 100 : null,
          source: 'native',
          breakdownStatus: 'unavailable',
          note: 'Copilot 只上报最近一次请求的 prompt token 数，此处为最后一次调用时的上下文占用。',
        };
      }
      if (data.usage?.model && !models.includes(data.usage.model)) models.push(data.usage.model);
      if (data.usage?.apiCallId) pendingUsage.set(data.usage.apiCallId, next);
      continue;
    }

    if (rec.type === 'tool.execution_start') {
      if (data.toolCallId) {
        startTimes.set(data.toolCallId, rec.timestamp || null);
        toolNames.set(data.toolCallId, data.toolName || null);
      }
      continue;
    }

    const contextMsgs = contextMessagesOf(rec, seen);
    if (contextMsgs.length > 0) contextMessages.push(...contextMsgs);

    const normalized = normalizeCopilotRecord(rec, { pendingUsage, startTimes, toolNames, model: activeModel });
    if (normalized.length > 0) {
      messages.push(...normalized);
      messageCount += normalized.length;
    }
  }

  if (session) {
    session.model = activeModel || session.model || null;
    session.models = models;
    session.messageCount = messageCount;
    session.tokenUsage = tokenUsage;
    session.contextUsage = contextUsage;
  }
  return { session, messages, contextMessages, tokenUsage, contextUsage };
}

// In-flight dedup (concurrent readers share one read) plus an mtime+size
// payload cache (successive poll ticks reuse the last parse). events.jsonl is
// append-only, so re-parsing tens of megabytes every 2s only to discard the
// result is pure waste.
const parseCopilotSessionFile = withPayloadCache(
  withInFlightDedup((filePath) => filePath, _parseCopilotSessionFileRaw)
);

async function _parseCopilotSessionMetadataRaw(filePath, fileName, workspace) {
  const ws = workspace || (await readCopilotWorkspace(path.dirname(filePath)));
  const collector = {
    messageCount: 0,
    userCount: 0,
    assistantCount: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    lastTimestamp: null,
    firstUserMessage: null,
    toolNames: {},
    lastRole: null,
    lastAssistantHasText: false,
    turnInterrupted: false,
  };

  let activeModel = null;
  let cwd = ws.cwd || null;
  let startedAt = null;
  let version = null;
  let producer = null;
  const models = [];
  let tokenUsage = null;

  for await (const rec of iterateJsonlLines(filePath)) {
    if (rec.agentId) continue;
    const data = rec.data || {};
    if (rec.timestamp) collector.lastTimestamp = rec.timestamp;

    switch (rec.type) {
      case 'session.start':
        activeModel = data.selectedModel || activeModel;
        cwd = data.context?.cwd || cwd;
        startedAt = data.startTime || rec.timestamp || startedAt;
        version = data.copilotVersion || version;
        producer = data.producer || producer;
        break;
      case 'session.model_change':
        if (data.newModel) {
          activeModel = data.newModel;
          if (!models.includes(activeModel)) models.push(activeModel);
        }
        break;
      case 'user.message': {
        const text = typeof data.content === 'string' ? data.content : '';
        if (!text.trim()) break;
        collector.userCount++;
        collector.messageCount++;
        noteUserTurn(collector);
        if (!collector.firstUserMessage) collector.firstUserMessage = text.trim().slice(0, 120);
        break;
      }
      case 'assistant.message': {
        const text = typeof data.content === 'string' ? data.content : '';
        const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
        if (!text.trim() && toolRequests.length === 0) break;
        collector.assistantCount++;
        collector.messageCount++;
        noteAssistantTurn(collector, isSubstantiveAssistantText(text));
        collector.toolCallCount += toolRequests.length;
        for (const req of toolRequests) {
          const name = req?.name || 'unknown';
          collector.toolNames[name] = (collector.toolNames[name] || 0) + 1;
        }
        break;
      }
      case 'tool.execution_complete':
        collector.toolResultCount++;
        collector.messageCount++;
        break;
      case 'session.error':
        collector.messageCount++;
        noteInterruptedTurn(collector);
        break;
      case 'session.usage_record': {
        const next = copilotTokenUsage(data.usage);
        if (next) {
          const prev = tokenUsage || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0 };
          tokenUsage = {
            input: prev.input + next.input,
            output: prev.output + next.output,
            cacheRead: prev.cacheRead + next.cacheRead,
            cacheWrite: prev.cacheWrite + next.cacheWrite,
            reasoning: prev.reasoning + next.reasoning,
            totalTokens: prev.totalTokens + next.totalTokens,
          };
        }
        if (data.usage?.model && !models.includes(data.usage.model)) models.push(data.usage.model);
        break;
      }
      default:
        break;
    }
  }

  const title = ws.name || (collector.firstUserMessage ? collector.firstUserMessage.slice(0, 120) : null);

  return {
    id: ws.id || path.basename(path.dirname(filePath)),
    timestamp: startedAt || ws.created_at || null,
    lastActivity: collector.lastTimestamp || ws.updated_at || null,
    messageCount: collector.messageCount,
    userCount: collector.userCount,
    assistantCount: collector.assistantCount,
    toolCallCount: collector.toolCallCount,
    toolResultCount: collector.toolResultCount,
    topTools: topToolsOf(collector.toolNames),
    firstUserMessage: collector.firstUserMessage || null,
    bestTitle: title,
    cwd,
    model: activeModel,
    models,
    provider: 'copilot',
    version,
    producer,
    clientName: ws.client_name || null,
    file: fileName,
    tokenUsage,
    ...lastTurnFacts(collector),
  };
}

const parseCopilotSessionMetadata = withMetadataCache(_parseCopilotSessionMetadataRaw);

// --- list / find / get ------------------------------------------------------

async function hasEventsFile(sessionDir) {
  try {
    const stat = await fsp.stat(path.join(sessionDir, EVENTS_FILE));
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

async function listCopilotSessions(dir) {
  const baseDir = dir || COPILOT_DIR;
  const entries = await fsp.readdir(baseDir, { withFileTypes: true }).catch(() => []);
  const sessions = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Bookkeeping dirs (`.session-operation-locks`, dotfiles) are not sessions.
    if (entry.name.startsWith('.')) continue;
    const sessionDir = path.join(baseDir, entry.name);
    const filePath = path.join(sessionDir, EVENTS_FILE);
    if (!(await hasEventsFile(sessionDir))) continue;
    const workspace = await readCopilotWorkspace(sessionDir);
    const meta = await parseCopilotSessionMetadata(filePath, EVENTS_FILE, workspace);
    sessions.push({
      ...meta,
      id: meta.id || entry.name,
      title: meta.bestTitle || null,
      archived: false,
      filePath,
      lastActivity: meta.lastActivity || meta.timestamp || null,
      childCount: 0,
    });
  }
  return sortSessionsByTimestampDesc(sessions);
}

async function findCopilotSessionFile(dir, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  // sessionId is a directory name; reject anything that could escape the root.
  if (sessionId.includes('/') || sessionId.includes('\\') || sessionId === '.' || sessionId === '..') return null;
  const sessionDir = path.join(dir || COPILOT_DIR, sessionId);
  const filePath = path.join(sessionDir, EVENTS_FILE);
  return (await hasEventsFile(sessionDir)) ? filePath : null;
}

async function getCopilotSession(dir, sessionId) {
  const filePath = await findCopilotSessionFile(dir, sessionId);
  if (!filePath) return null;
  const payload = await parseCopilotSessionFile(filePath);
  if (payload.session) {
    payload.session.filePath = filePath;
    const workspace = await readCopilotWorkspace(path.dirname(filePath));
    if (!payload.session.title && workspace.name) payload.session.title = workspace.name;
    if (!payload.session.cwd && workspace.cwd) payload.session.cwd = workspace.cwd;
  }
  return payload;
}

async function collectCopilotFiles(dir) {
  const baseDir = dir || COPILOT_DIR;
  const entries = await fsp.readdir(baseDir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const sessionDir = path.join(baseDir, entry.name);
    if (!(await hasEventsFile(sessionDir))) continue;
    const workspace = await readCopilotWorkspace(sessionDir);
    files.push({
      path: path.join(sessionDir, EVENTS_FILE),
      file: EVENTS_FILE,
      sessionId: workspace.id || entry.name,
      cwd: workspace.cwd || null,
      archived: false,
    });
  }
  return files;
}

// --- watch ------------------------------------------------------------------
// The SSE tail only sees appended lines, so cross-record state (usage pending on
// the next assistant.message, tool start times) is unavailable — the payload is
// still correct, it just carries no usage/duration. Hook context de-dupes within
// the process so a re-injected identical block is not shown twice.
const watchHookContext = new Set();

function watchParseCopilotRecord(rec) {
  if (!rec || rec.agentId) return null;
  const contextMessages = contextMessagesOf(rec, watchHookContext);
  const messages = normalizeCopilotRecord(rec);
  const parsed = {};
  if (messages.length > 0) parsed.messages = messages;
  if (contextMessages.length > 0) parsed.contextMessages = contextMessages;
  return Object.keys(parsed).length > 0 ? parsed : null;
}

module.exports = {
  EVENTS_FILE,
  WORKSPACE_FILE,
  parseWorkspaceYaml,
  readCopilotWorkspace,
  normalizeCopilotRecord,
  copilotTokenUsage,
  listCopilotSessions,
  findCopilotSessionFile,
  parseCopilotSessionFile,
  parseCopilotSessionMetadata,
  getCopilotSession,
  collectCopilotFiles,
  watchParseCopilotRecord,
};
