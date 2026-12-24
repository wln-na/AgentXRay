// Pure helpers for the sessions view — ported from public/js/app.js (algorithms unchanged).

import type {
  MessageContentPart,
  MessageUsage,
  Platform,
  SessionMessage,
  SessionStats,
  SessionSummary,
} from '@/api/types';
import { getTextContent, parseTimestampMs } from '@/lib/pure';

export type MsgFilter = null | 'user' | 'assistant' | 'toolCall' | 'toolResult' | 'error' | 'spawn';

export function formatDate(value: string | number | null | undefined): string {
  if (!value) return 'Unknown time';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export function formatNumber(value: unknown): string {
  return typeof value === 'number' ? value.toLocaleString() : '0';
}

export function truncateId(value: string | null | undefined): string {
  if (!value) return 'unknown';
  return value.length > 14 ? `${value.slice(0, 14)}…` : value;
}

// DOM anchor for a message. Codex records carry id:null — fall back to
// toolCallId, then a timestamp-derived synthetic id so scroll-to-message
// (⌘K / insights jumps) still lands on those platforms.
export function messageAnchorId(msg: SessionMessage): string | null {
  if (msg.id) return msg.id;
  if (msg.toolCallId) return msg.toolCallId;
  const ts = parseTimestampMs(msg.timestamp);
  return ts !== null ? `ts${ts}` : null;
}

export function isDisplayableMessage(msg: SessionMessage | null | undefined): boolean {
  if (!msg || msg.role === 'developer') return false;
  if (msg.role === 'assistant') {
    const hasText = (msg.content || []).some((c) => c.type === 'text' && (c.text || '').trim());
    const hasTools = (msg.content || []).some((c) => c.type === 'toolCall');
    return hasText || hasTools;
  }
  if (msg.role === 'reasoning') {
    return (msg.content || []).some((c) => c.type === 'text' && (c.text || '').trim());
  }
  return true;
}

/** legacy exec/claude spawn detection on a toolCall content part */
export function isSpawnPart(c: MessageContentPart): boolean {
  if (c.type !== 'toolCall') return false;
  if (c.name === 'sessions_spawn' || c.name === 'delegate_task') return true;
  if (c.name === 'exec') {
    const command = (c.arguments as { command?: unknown } | undefined)?.command;
    if (typeof command === 'string') {
      const cmd = command.toLowerCase();
      return cmd.includes('codex ') || cmd.includes('claude ');
    }
  }
  return false;
}

export interface TimingMeta {
  timestampMs: number | null;
  deltaMs: number | null;
  toolDurationMs: number | null;
}

export interface TimingAnalysis {
  visibleMessages: SessionMessage[];
  timingByMessage: Map<SessionMessage, TimingMeta>;
  totalDurationMs: number | null;
  slowestStep: {
    deltaMs: number;
    label: string;
    anchorId: string | null;
    assistantCount: number;
    toolCallCount: number;
  } | null;
  totalToolDurationMs: number | null;
  toolPairCount: number;
}

export function buildTimingAnalysis(messagesData: SessionMessage[] | null | undefined): TimingAnalysis {
  const visibleMessages = (messagesData || []).filter(isDisplayableMessage);
  const timingByMessage = new Map<SessionMessage, TimingMeta>();
  let previousTimed: { timestampMs: number } | null = null;
  let firstTimestamp: number | null = null;
  let lastTimestamp: number | null = null;

  // Per-message delta (for badges)
  visibleMessages.forEach((message) => {
    const timestampMs = parseTimestampMs(message.timestamp);
    const meta: TimingMeta = { timestampMs, deltaMs: null, toolDurationMs: null };
    if (timestampMs !== null) {
      if (firstTimestamp === null) firstTimestamp = timestampMs;
      lastTimestamp = timestampMs;
      if (previousTimed !== null) {
        meta.deltaMs = Math.max(0, timestampMs - previousTimed.timestampMs);
      }
      previousTimed = { timestampMs };
    }
    timingByMessage.set(message, meta);
  });

  // Tool call durations: pair toolCall ↔ toolResult by toolCallId
  const toolCallTsById = new Map<string, { ts: number }>();
  let totalToolDurationMs = 0;
  let toolPairCount = 0;

  for (const msg of visibleMessages) {
    const ts = parseTimestampMs(msg.timestamp);
    if (ts === null) continue;
    if (msg.role === 'toolCall') {
      if (msg.toolCallId) toolCallTsById.set(msg.toolCallId, { ts });
    } else if (msg.role === 'assistant') {
      for (const c of msg.content || []) {
        if (c.type === 'toolCall' && c.id) toolCallTsById.set(c.id, { ts });
      }
    } else if (msg.role === 'toolResult') {
      const id = msg.toolCallId;
      const call = id ? toolCallTsById.get(id) : undefined;
      if (id && call) {
        const duration = Math.max(0, ts - call.ts);
        const meta = timingByMessage.get(msg);
        if (meta) meta.toolDurationMs = duration;
        totalToolDurationMs += duration;
        toolPairCount++;
        toolCallTsById.delete(id);
      }
    }
  }

  // A Codex request can emit several assistant progress messages before the
  // next user message. Treat each assistant response plus its following tool
  // chain as one turn; otherwise one long request is incorrectly reported as
  // a single multi-dozen-minute turn. Tool results are displayed in the chain
  // but are not tool calls themselves.
  let slowestTurn: TimingAnalysis['slowestStep'] = null;
  let activeTurn: {
    startTs: number;
    endTs: number;
    messageId: string | null;
    assistantCount: number;
    toolCount: number;
    hasAssistant: boolean;
  } | null = null;

  const considerTurn = () => {
    if (!activeTurn?.hasAssistant) return;
    const duration = Math.max(0, activeTurn.endTs - activeTurn.startTs);
    if (duration <= 0 || (slowestTurn && duration <= slowestTurn.deltaMs)) return;
    const parts = ['assistant'];
    parts[0] = `assistant ×${activeTurn.assistantCount}`;
    if (activeTurn.toolCount > 0) parts.push(`${activeTurn.toolCount} tool calls`);
    slowestTurn = {
      deltaMs: duration,
      label: parts.join(' + '),
      anchorId: activeTurn.messageId,
      assistantCount: activeTurn.assistantCount,
      toolCallCount: activeTurn.toolCount,
    };
  };

  const finishTurn = () => {
    considerTurn();
    activeTurn = null;
  };

  for (const msg of visibleMessages) {
    const ts = parseTimestampMs(msg.timestamp);
    if (ts === null) continue;

    if (msg.role === 'user') {
      // A user message closes any unfinished agent activity. The user wait
      // before the next request must never be included in the prior turn.
      finishTurn();
      continue;
    }

    const embeddedToolCalls =
      msg.role === 'assistant' ? (msg.content || []).filter((part) => part.type === 'toolCall').length : 0;

    if (!activeTurn) {
      activeTurn = {
        startTs: ts,
        endTs: ts,
        messageId: msg.id || msg.toolCallId || null,
        assistantCount: msg.role === 'assistant' ? 1 : 0,
        toolCount: msg.role === 'toolCall' ? 1 : embeddedToolCalls,
        hasAssistant: msg.role === 'assistant',
      };
      continue;
    }

    if (msg.role === 'assistant' && activeTurn.hasAssistant) {
      // A new assistant response starts a new execution turn. Reasoning and
      // tool records between responses stay with the preceding response.
      finishTurn();
      activeTurn = {
        startTs: ts,
        endTs: ts,
        messageId: msg.id || msg.toolCallId || null,
        assistantCount: 1,
        toolCount: embeddedToolCalls,
        hasAssistant: true,
      };
      continue;
    }

    activeTurn.endTs = ts;
    if (msg.role === 'assistant') {
      // Reasoning/tool activity can precede the first assistant text record;
      // keep that time in the same turn.
      activeTurn.hasAssistant = true;
      activeTurn.messageId = msg.id || msg.toolCallId || activeTurn.messageId;
      activeTurn.assistantCount++;
      activeTurn.toolCount += embeddedToolCalls;
    } else if (msg.role === 'toolCall') {
      activeTurn.toolCount++;
    }
  }
  finishTurn();

  return {
    visibleMessages,
    timingByMessage,
    totalDurationMs:
      firstTimestamp !== null && lastTimestamp !== null ? Math.max(0, lastTimestamp - firstTimestamp) : null,
    slowestStep: slowestTurn,
    totalToolDurationMs: toolPairCount > 0 ? totalToolDurationMs : null,
    toolPairCount,
  };
}

export function summarizeTokens(
  messagesData: SessionMessage[],
  sessionUsage?: MessageUsage | null
): Record<string, number> {
  if (sessionUsage) {
    return Object.entries(sessionUsage).reduce<Record<string, number>>((acc, [key, value]) => {
      if (typeof value === 'number') acc[key] = value;
      return acc;
    }, {});
  }
  return messagesData.reduce<Record<string, number>>((acc, message) => {
    const usage = message.usage || {};
    Object.entries(usage).forEach(([key, value]) => {
      if (typeof value === 'number') acc[key] = (acc[key] || 0) + value;
    });
    return acc;
  }, {});
}

export function sessionCost(messagesData: SessionMessage[]): number {
  return messagesData.reduce((sum, m) => {
    const cost = m.usage?.cost;
    if (typeof cost === 'number') return sum + cost;
    return sum + (typeof cost?.total === 'number' ? cost.total : 0);
  }, 0);
}

// SessionStats type lives in @/api/types (single source, also served by the
// session detail API); re-exported here for the view-layer imports.
export type { SessionStats };

export function compactAssistantFragments(messages: SessionMessage[]): SessionMessage[] {
  const compacted: SessionMessage[] = [];
  for (const message of messages) {
    const previous = compacted.at(-1);
    const sameAssistantFragment =
      previous?.role === 'assistant' &&
      message.role === 'assistant' &&
      previous.timestamp === message.timestamp &&
      previous.model === message.model &&
      previous.provider === message.provider;
    if (!sameAssistantFragment) {
      compacted.push(message);
      continue;
    }
    compacted[compacted.length - 1] = {
      ...previous,
      content: [...(previous.content || []), ...(message.content || [])],
      reasoning: [previous.reasoning, message.reasoning].filter(Boolean).join('\n\n') || null,
      usage: message.usage || previous.usage,
    };
  }
  return compacted;
}

export function compactUserContextFragments(messages: SessionMessage[]): SessionMessage[] {
  const compacted: SessionMessage[] = [];
  for (const message of messages) {
    const previous = compacted.at(-1);
    if (previous?.role !== 'user' || message.role !== 'user') {
      compacted.push(message);
      continue;
    }

    const previousParts = splitUserMessageContext(getTextContent(previous.content));
    const currentParts = splitUserMessageContext(getTextContent(message.content));
    const previousOnlyContext = !previousParts.input && previousParts.contexts.length > 0;
    const currentHasInput = Boolean(currentParts.input);
    const previousTime = parseTimestampMs(previous.timestamp);
    const currentTime = parseTimestampMs(message.timestamp);
    const exactTimestamp = previous.timestamp === message.timestamp;
    const nearbyForwardContext =
      previousOnlyContext &&
      currentHasInput &&
      previousTime !== null &&
      currentTime !== null &&
      currentTime >= previousTime &&
      currentTime - previousTime <= 2000;
    const hasContextFragment = previousParts.contexts.length > 0 || currentParts.contexts.length > 0;
    if ((!exactTimestamp && !nearbyForwardContext) || !hasContextFragment) {
      compacted.push(message);
      continue;
    }

    compacted[compacted.length - 1] = {
      ...previous,
      id: message.id || previous.id,
      timestamp: message.timestamp || previous.timestamp,
      content: [...(previous.content || []), ...(message.content || [])],
      usage: message.usage || previous.usage,
    };
  }
  return compacted;
}

export interface UserMessageParts {
  input: string;
  contexts: { label: string; text: string }[];
}

const USER_CONTEXT_LABELS: Record<string, string> = {
  'system-reminder': '系统附带上下文',
  agents_md: '项目规则',
  'in-app-browser-context': '浏览器上下文',
  environment_context: '运行环境上下文',
  user_instructions: '用户规则上下文',
  information: '附件信息',
  attachments: '附件信息',
  image: '图片附件',
  'current-date': '日期上下文',
  'current-state': 'Agent 状态',
  constraint: '执行约束',
  usage_guide: '行为指南',
  retained_skills: 'Skill 上下文',
  sender: '发送者上下文',
  mentions: '提及对象',
  available_bots: '可用 Agent',
  botmux_reminder: 'Agent 提醒',
  botmux_routing: 'Botmux 路由',
  botmux_skills: 'Skill 上下文',
  botmux_skills_refresh: 'Skill 更新上下文',
  bridge_context: '桥接上下文',
  bridge_instructions: '桥接规则',
  'agent-context': 'Agent 上下文',
  'mcp-context': 'MCP 上下文',
  'skill-context': 'Skill 上下文',
  'task-context': '任务上下文',
  'permissions-context': '权限上下文',
  'date-context': '日期上下文',
  'file-context': '文件上下文',
  'openclaw-context': '会话元数据',
  'subagent-context': '子 Agent 上下文',
};

function extractTaggedContext(remaining: string, contexts: UserMessageParts['contexts']): string {
  const tagNames = Object.keys(USER_CONTEXT_LABELS).join('|');
  const pairedPattern = new RegExp(`<(${tagNames})(?:\\s[^>]*)?>[\\s\\S]*?<\\/\\1>`, 'gi');
  const selfClosingPattern = new RegExp(`<(${tagNames})(?:\\s[^>]*)?\\/\\s*>`, 'gi');
  const extract = (input: string, pattern: RegExp) =>
    input.replace(pattern, (block, tag: string) => {
      const normalizedTag = tag.toLowerCase();
      contexts.push({ label: USER_CONTEXT_LABELS[normalizedTag] || normalizedTag, text: block.trim() });
      return '\n';
    });
  return extract(extract(remaining, pairedPattern), selfClosingPattern);
}

function extractOpenClawContext(remaining: string, contexts: UserMessageParts['contexts']): string {
  const metadataBlock = /^[A-Za-z][^\n]*(?:\([^\n]*\))?:\n```(?:json)?\n[\s\S]*?^```\s*$/gim;
  return remaining.replace(metadataBlock, (block) => {
    contexts.push({ label: '会话元数据', text: `<openclaw-context>\n${block.trim()}\n</openclaw-context>` });
    return '\n';
  });
}

export function splitUserMessageContext(text: string): UserMessageParts {
  const contexts: UserMessageParts['contexts'] = [];
  // A bridge envelope is a data boundary. User-provided examples of system
  // tags inside it must not be reclassified as instructions.
  const envelope = text.match(/<user_message(?:\s[^>]*)?>([\s\S]*?)<\/user_message>/i);
  if (envelope && envelope.index !== undefined) {
    const before = text.slice(0, envelope.index);
    const after = text.slice(envelope.index + envelope[0].length);
    const outside = extractTaggedContext(`${before}\n${after}`, contexts);
    if (!outside.trim()) return { input: envelope[1].trim(), contexts };
    return { input: text, contexts: [] };
  }
  if (/<\/?user_message\b/i.test(text)) return { input: text, contexts: [] };
  // A routing example within free-form prose has no reliable user boundary.
  if (/<\/?botmux_routing\b/i.test(text) && extractTaggedContext(text, []).trim()) {
    return { input: text, contexts: [] };
  }
  let remaining = text;
  const agentsInstructions = /^AGENTS\.md instructions for [^\n]+\n+[\s\S]*$/i;
  if (agentsInstructions.test(remaining.trim())) {
    contexts.push({ label: '项目规则', text: remaining.trim() });
    remaining = '';
  }
  remaining = extractTaggedContext(remaining, contexts);
  remaining = extractOpenClawContext(remaining, contexts);
  const input = remaining.replace(/\n{3,}/g, '\n\n').trim();
  return { input, contexts };
}

const COMMAND_KEYS = ['cmd', 'command'];
const DEFAULT_PATH_KEYS = ['path', 'file_path', 'filename', 'notebook_path'];
const DECODE_KEYS = ['', 'arguments', 'input', 'details'];

/**
 * Depth-first walk of a tool-call payload, dispatching each string leaf by
 * the JSON key it was found under: onCommand for 'cmd'/'command', onPath for
 * keys in pathKeys. Objects/arrays recurse; strings under ''/arguments/
 * input/details that parse as JSON are decoded and walked with the same key
 * (tool args often arrive as stringified JSON). Mirrors the backend walker in
 * lib/session-stats.js — the two extractors below differ only in handlers.
 */
function walkToolValue(
  value: unknown,
  pathKeys: string[],
  onCommand: (command: string) => void,
  onPath: (text: string) => void
): void {
  const scan = (candidate: unknown, key = '') => {
    if (typeof candidate === 'string') {
      if (COMMAND_KEYS.includes(key)) {
        onCommand(candidate);
        return;
      }
      if (pathKeys.includes(key)) {
        onPath(candidate);
        return;
      }
      if (DECODE_KEYS.includes(key)) {
        try {
          scan(JSON.parse(candidate), key);
        } catch {
          // Unstructured prose and tool output are not evidence of a Skill read.
        }
      }
      return;
    }
    if (Array.isArray(candidate)) {
      for (const item of candidate) scan(item, key);
      return;
    }
    if (!candidate || typeof candidate !== 'object') return;
    for (const [childKey, childValue] of Object.entries(candidate as Record<string, unknown>))
      scan(childValue, childKey);
  };
  scan(value);
}

function skillNamesFromValue(value: unknown): string[] {
  const names = new Set<string>();
  const skillPathPattern = /(?:^|[\\/])([^\\/"'\s<>$]+)[\\/]SKILL\.md\b/gi;
  const addPathMatches = (text: string) => {
    for (const match of text.matchAll(skillPathPattern)) {
      const name = match[1];
      if (name && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) names.add(name);
    }
  };
  const stripHeredocs = (command: string) =>
    command.replace(/<<\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\n[\s\S]*?\n\1(?=\n|$)/g, '');
  const scanCommand = (rawCommand: string) => {
    let command = stripHeredocs(rawCommand);
    command = command.replace(
      /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]+);\s*do([\s\S]*?)\bdone\b/g,
      (whole, variable: string, rawItems: string, body: string) => {
        const variablePath = new RegExp(`\\$\\{?${variable}\\}?[\\\\/]SKILL\\.md\\b`);
        const readsSkill = /\b(?:cat|sed|head|tail|less|more|bat|batcat|nl|awk|grep|rg)\b/.test(body);
        if (readsSkill && variablePath.test(body)) {
          for (const item of rawItems.trim().split(/\s+/)) {
            const name = item.replace(/^['"]|['"]$/g, '');
            if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) names.add(name);
          }
        }
        return whole.replace(body, '');
      }
    );
    for (const segment of command.split(/(?:\n|;|&&|\|\|)/)) {
      if (!/\b(?:cat|sed|head|tail|less|more|bat|batcat|nl|awk|grep|rg)\b/.test(segment)) continue;
      addPathMatches(segment);
    }
  };
  walkToolValue(value, DEFAULT_PATH_KEYS, scanCommand, addPathMatches);
  return [...names];
}

function skillFileNamesFromValue(value: unknown): string[] {
  const names = new Set<string>();
  const skillFilePattern = /(?:^|[\\/])(?:\.?skills|skills-archive)[\\/]([^\\/"'\s<>$]+)[\\/]([^"'\s<>$]+)/gi;
  const addPathMatches = (text: string) => {
    for (const match of text.matchAll(skillFilePattern)) {
      const name = match[1];
      const relativePath = match[2] || '';
      if (name && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !/^SKILL\.md(?:\b|$)/i.test(relativePath)) {
        names.add(name);
      }
    }
  };
  const stripHeredocs = (command: string) =>
    command.replace(/<<\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\n[\s\S]*?\n\1(?=\n|$)/g, '');
  const commandToPaths = (rawCommand: string) => {
    const command = stripHeredocs(rawCommand);
    for (const segment of command.split(/(?:\n|;|&&|\|\|)/)) {
      if (!/\b(?:cat|sed|head|tail|less|more|bat|batcat|nl|awk|grep|rg)\b/.test(segment)) continue;
      addPathMatches(segment);
    }
  };
  walkToolValue(value, [...DEFAULT_PATH_KEYS, 'pattern'], commandToPaths, addPathMatches);
  return [...names];
}

function skillUsageFromToolCall(
  toolName: string | null | undefined,
  value: unknown
): { loads: string[]; fileReads: string[] } {
  const loads = new Set<string>(skillNamesFromValue(value));
  const fileReads = new Set<string>(skillFileNamesFromValue(value));
  const normalizedTool = String(toolName || '').toLowerCase();

  if (normalizedTool === 'skill') {
    const record = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    const args =
      record?.arguments && typeof record.arguments === 'object'
        ? (record.arguments as Record<string, unknown>)
        : record?.input && typeof record.input === 'object'
          ? (record.input as Record<string, unknown>)
          : record;
    for (const key of ['skill', 'command', 'skill_name', 'name']) {
      const candidate = args?.[key];
      if (typeof candidate !== 'string') continue;
      const raw = candidate.trim().replace(/^\/+/, '').split(/\s+/)[0] || '';
      const name = raw.split(':').at(-1) || '';
      if (/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) loads.add(name);
    }
  }
  return { loads: [...loads], fileReads: [...fileReads] };
}

function mcpServerFromToolName(toolName: string | null | undefined): string | null {
  const raw = String(toolName || '');
  if (!raw.startsWith('mcp__')) return null;
  return raw.slice('mcp__'.length).split('__')[0] || null;
}

// One tool call → stats counters; shared by the top-level toolCall messages
// and the content-block toolCall parts (mirrors lib/session-stats.js).
function countToolCall(stats: SessionStats, toolName: string | null | undefined, call: unknown): void {
  stats.toolCallCount++;
  const name = toolName || 'unknown';
  stats.toolNames[name] = (stats.toolNames[name] || 0) + 1;
  const usage = skillUsageFromToolCall(toolName, call);
  for (const skill of usage.loads) stats.skillNames[skill] = (stats.skillNames[skill] || 0) + 1;
  for (const skill of usage.fileReads) stats.skillFileReads[skill] = (stats.skillFileReads[skill] || 0) + 1;
  const server = mcpServerFromToolName(name);
  if (server) stats.mcpServers[server] = (stats.mcpServers[server] || 0) + 1;
}

// Stats block of legacy renderSummary (counts + per-turn retry tally)
export function computeSessionStats(msgs: SessionMessage[]): SessionStats {
  const stats: SessionStats = {
    userCount: 0,
    assistantCount: 0,
    toolCallCount: 0,
    toolResultCount: 0,
    errorCount: 0,
    spawnCount: 0,
    toolNames: {},
    skillNames: {},
    skillFileReads: {},
    mcpServers: {},
    totalRetryTools: 0,
    totalRetryAttempts: 0,
  };
  let turnToolErrors: Record<string, number> = {};
  for (const msg of msgs) {
    if (msg.role === 'user') {
      turnToolErrors = {};
      stats.userCount++;
    }
    if (msg.role === 'assistant') stats.assistantCount++;
    if (msg.role === 'toolResult') {
      stats.toolResultCount++;
      const name = msg.toolName || (msg.name as string | undefined) || '?';
      if (msg.isError) {
        stats.errorCount++;
        turnToolErrors[name] = (turnToolErrors[name] || 0) + 1;
      } else if (turnToolErrors[name] > 0) {
        stats.totalRetryTools++;
        stats.totalRetryAttempts += turnToolErrors[name];
        turnToolErrors[name] = 0;
      }
    }
    if (msg.role === 'toolCall') {
      countToolCall(stats, msg.toolName, msg.details);
    }
    for (const c of msg.content || []) {
      if (c.type === 'toolCall') {
        countToolCall(stats, c.name, c);
        if (isSpawnPart(c)) stats.spawnCount++;
      }
    }
  }
  return stats;
}

// Message list stat filter (legacy renderMessages filter block)
export function applyMsgFilter(msgs: SessionMessage[], f: MsgFilter): SessionMessage[] {
  if (!f) return msgs;
  return msgs.filter((msg) => {
    if (f === 'user') return msg.role === 'user';
    if (f === 'assistant') return msg.role === 'assistant';
    if (f === 'toolCall') {
      if (msg.role === 'toolCall') return true;
      return (msg.content || []).some((c) => c.type === 'toolCall');
    }
    if (f === 'toolResult') return msg.role === 'toolResult';
    if (f === 'error') return msg.role === 'error' || (msg.role === 'toolResult' && msg.isError);
    if (f === 'spawn') {
      if (msg.role === 'toolCall' && msg.toolName === 'sessions_spawn') return true;
      return (msg.content || []).some(isSpawnPart);
    }
    return true;
  });
}

/** Why a session matched the nav-bar search — shown as the row's hint line. */
export type SessionSearchField = 'id' | 'title' | 'message' | 'project' | 'file' | 'slug';

export interface SessionSearchHit {
  session: SessionSummary;
  /** First matching field, best first: title > 用户消息 > id > 项目 > slug > 文件。 */
  field: SessionSearchField;
  /** Text around the match, for the hint line. */
  snippet: string;
}

const SEARCH_FIELD_LABEL: Record<SessionSearchField, string> = {
  title: '标题',
  message: '首条消息',
  id: '会话 ID',
  project: '项目',
  slug: '标识',
  file: '文件',
};

export function sessionSearchFieldLabel(field: SessionSearchField): string {
  return SEARCH_FIELD_LABEL[field];
}

function snippetAround(text: string, keyword: string, radius = 30): string {
  const idx = text.toLowerCase().indexOf(keyword);
  if (idx < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + keyword.length + radius);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`.replace(/\s+/g, ' ');
}

/**
 * Ranked local match over the summaries already loaded in the sidebar.
 *
 * Every whitespace-separated keyword must hit at least one field (AND, same as
 * the backend). Results are ordered by where the hit landed — a title or
 * first-message hit is far more likely to be what the user means than a UUID
 * fragment — then by recency, so typing never reorders the list arbitrarily.
 */
export function rankSessionHits(sessions: SessionSummary[], term: string): SessionSearchHit[] | null {
  const keywords = term.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!keywords.length) return null;
  const hits: Array<SessionSearchHit & { rank: number }> = [];
  for (const session of sessions) {
    const fields: Array<[SessionSearchField, string]> = [
      ['title', session.title || ''],
      ['message', session.firstUserMessage || ''],
      ['id', session.id || ''],
      ['project', session.cwd || ''],
      ['slug', session.slug || ''],
      ['file', session.file || ''],
    ];
    let best: { field: SessionSearchField; rank: number; snippet: string } | null = null;
    let matchedAll = true;
    for (const keyword of keywords) {
      let keywordField: { field: SessionSearchField; rank: number; snippet: string } | null = null;
      for (const [field, value] of fields) {
        if (typeof value !== 'string' || !value.toLowerCase().includes(keyword)) continue;
        const rank = ['title', 'message', 'id', 'project', 'slug', 'file'].indexOf(field);
        keywordField = { field, rank, snippet: snippetAround(value, keyword) };
        break;
      }
      if (!keywordField) {
        matchedAll = false;
        break;
      }
      if (!best || keywordField.rank < best.rank) best = keywordField;
    }
    if (!matchedAll || !best) continue;
    hits.push({ session, field: best.field, snippet: best.snippet, rank: best.rank });
  }
  const timeOf = (session: SessionSummary) => {
    const value = session.timestamp || session.lastActivity;
    const ms = value ? new Date(value).getTime() : 0;
    return Number.isNaN(ms) ? 0 : ms;
  };
  hits.sort((a, b) => a.rank - b.rank || timeOf(b.session) - timeOf(a.session));
  return hits.map(({ rank: _rank, ...hit }) => hit);
}

/**
 * Back-compat helper: the sessions matching `term`, ranked.
 * `title`/`cwd`/`slug` are included now, so it is no longer a raw substring filter.
 */
export function filterSessionList(sessions: SessionSummary[], term: string): SessionSummary[] {
  const hits = rankSessionHits(sessions, term);
  return hits ? hits.map((hit) => hit.session) : sessions;
}

/** Terminal command that resumes a session (legacy resumeCmdBtn); null when unsupported. */
export function resumeCommand(platform: Platform, id: string, cwd: string | null | undefined): string | null {
  let cmd = '';
  if (platform === 'codex') cmd = `codex resume ${id} --yolo`;
  else if (platform === 'claude-code') cmd = `claude --dangerously-skip-permissions --resume ${id}`;
  else if (platform === 'omp') cmd = `omp --auto-approve --resume=${id}`;
  else return null;
  return cwd ? `cd ${cwd} && ${cmd}` : cmd;
}

export { getTextContent };
