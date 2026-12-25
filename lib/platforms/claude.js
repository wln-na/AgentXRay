const { iterateJsonlLines } = require('../fs-utils');
const { createSessionStatsCollector } = require('./shared');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { CLAUDE_CODE_DIR, resolveDir, assertSafePath } = require('../config');
const {
  withMetadataCache,
  withInFlightDedup,
  makeMessage,
  sortSessionsByTimestampDesc,
  topToolsOf,
  noteUserTurn,
  noteAssistantTurn,
  noteInterruptedTurn,
  textFromContentBlocks,
  isSubstantiveAssistantText,
  lastTurnFacts,
} = require('./shared');

/** Literal user-role records Claude Code writes when a turn was aborted. */
const CLAUDE_ABORT_MARKERS = new Set(['[Request interrupted by user]', '[Request interrupted by user for tool use]']);

function normalizeClaudeUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null;
  const number = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
  const usage = {
    input: number(rawUsage.input_tokens ?? rawUsage.input),
    output: number(rawUsage.output_tokens ?? rawUsage.output),
    cacheRead: number(rawUsage.cache_read_input_tokens ?? rawUsage.cache_read ?? rawUsage.cacheRead),
    cacheWrite: number(rawUsage.cache_creation_input_tokens ?? rawUsage.cache_write ?? rawUsage.cacheWrite),
  };
  const contextWindow = number(
    rawUsage.model_context_window ?? rawUsage.context_window ?? rawUsage.contextWindow ?? rawUsage.context_window_size
  );
  if (contextWindow > 0) usage.contextWindow = contextWindow;
  const componentSum = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  const rawTotal = number(rawUsage.total_tokens);
  // Prefer raw total_tokens when present and positive; fall back to component
  // sum. Take the larger value to guard against incomplete raw data.
  usage.totalTokens = rawTotal > 0 ? Math.max(rawTotal, componentSum) : componentSum;
  return usage;
}

function summarizeClaudeRequestUsage(requestUsage, latestUsage) {
  if (!requestUsage.size || !latestUsage) return { tokenUsage: null, contextUsage: null };
  // Claude API input_tokens and cache_*_input_tokens are cumulative per request
  // (each request includes the full conversation history up to that point), so
  // session-level input/cache values must come from the latest request rather
  // than being summed. Output is per-response and is summed across requests.
  let outputSum = 0;
  for (const usage of requestUsage.values()) {
    outputSum += usage.output;
  }
  const tokenUsage = {
    input: latestUsage.input,
    output: outputSum,
    cacheRead: latestUsage.cacheRead,
    cacheWrite: latestUsage.cacheWrite,
    totalTokens: latestUsage.input + latestUsage.cacheRead + latestUsage.cacheWrite + outputSum,
  };
  const used = latestUsage.input + latestUsage.cacheRead + latestUsage.cacheWrite;
  const limit = latestUsage.contextWindow > 0 ? latestUsage.contextWindow : null;
  return {
    tokenUsage,
    contextUsage: {
      used,
      limit,
      percent: limit ? (used / limit) * 100 : null,
      source: 'native',
      input: latestUsage.input,
      cacheRead: latestUsage.cacheRead,
      cacheWrite: latestUsage.cacheWrite,
      output: latestUsage.output,
      breakdownStatus: 'unavailable',
      note: 'Claude Code 日志记录了本次输入与缓存 Token，但未记录上下文窗口上限及分类 Token。',
    },
  };
}

async function listClaudeCodeProjects(baseDir) {
  const dir = resolveDir(baseDir, CLAUDE_CODE_DIR);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
}

async function findClaudeCodeSessionFile(baseDir, sessionId) {
  const dir = resolveDir(baseDir, CLAUDE_CODE_DIR);
  const projects = await listClaudeCodeProjects(dir);
  const sessionFiles = [];
  const subagentFiles = [];
  for (const project of projects) {
    const dirPath = path.join(dir, project);
    const files = await fsp.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const base = f.name.replace(/\.jsonl$/, '');
      if (base === sessionId || base.endsWith(sessionId)) {
        sessionFiles.push(path.join(dirPath, f.name));
      }
    }
    // Check subagents subdirectory — guard against symlink escape.
    const subDir = path.join(dirPath, 'subagents');
    let subFiles = [];
    try {
      const subLstat = await fsp.lstat(subDir);
      if (subLstat.isSymbolicLink()) {
        await assertSafePath(subDir, dirPath);
      }
      subFiles = await fsp.readdir(subDir, { withFileTypes: true });
    } catch {
      // no subagents dir or unsafe symlink — skip
    }
    for (const f of subFiles) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      const base = f.name.replace(/\.jsonl$/, '');
      if (base === sessionId || base.endsWith(sessionId)) {
        subagentFiles.push(path.join(subDir, f.name));
      }
    }
  }
  const files = sessionFiles.length ? sessionFiles : subagentFiles;
  if (files.length < 2) return files[0] || null;
  const copies = await Promise.all(files.map(readClaudeCodeSessionCopy));
  return copies.sort(compareClaudeCodeSessionCopies)[0].filePath;
}

function parseClaudeCodeSessionIdFromFilename(fileName) {
  return fileName.replace(/\.jsonl$/, '');
}

// Returns the real human prompt text from a Claude Code user record, or null if
// the record is noise (tool results, slash commands, injected reminders, etc.)
function extractClaudeCodeUserPromptText(rec) {
  if (rec.isMeta === true || rec.isCompactSummary === true) return null;
  const content = rec.message?.content;
  let text = null;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    const textBlocks = content.filter((b) => b.type === 'text' && (b.text || '').trim());
    const hasToolResult = content.some((b) => b.type === 'tool_result');
    if (hasToolResult && textBlocks.length === 0) return null;
    text = textBlocks.map((b) => b.text).join('\n');
  }
  if (!text) return null;
  if (text.includes('<command-name>') || text.includes('<command-message>') || text.includes('<local-command-stdout>'))
    return null;
  if (text.includes('<task-notification>')) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith('Caveat:')) return null;
  if (trimmed === '[Request interrupted by user]' || trimmed === '[Request interrupted by user for tool use]')
    return null;
  // System reminders are appended to real prompts — strip them rather than drop the message
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  return text || null;
}

const parseClaudeCodeSessionMetadata = withMetadataCache(_parseClaudeCodeSessionMetadataRaw);

async function readClaudeCodeSessionCopy(filePath) {
  const session = await parseClaudeCodeSessionMetadata(filePath, path.basename(filePath));
  return { filePath, session };
}

// Claude can mirror a session into multiple project directories. Keep list and
// detail selection aligned: newest activity, then fullest copy, then stable path.
function compareClaudeCodeSessionCopies(a, b) {
  const activity = (copy) => Date.parse(copy.session.lastActivity) || 0;
  return (
    activity(b) - activity(a) || b.session.messageCount - a.session.messageCount || a.filePath.localeCompare(b.filePath)
  );
}

async function _parseClaudeCodeSessionMetadataRaw(filePath, fileName) {
  let sessionId = null;
  let sessionTimestamp = null;
  let sessionCwd = null;
  let sessionSlug = null;
  let sessionModel = null;
  const stats = createSessionStatsCollector();

  for await (const rec of iterateJsonlLines(filePath)) {
    const t = rec.type;

    if (t === 'user') {
      stats.messageCount++;
      stats.userCount++;
      const content = rec.message?.content;
      // Claude Code writes aborts as a user-role record carrying a literal
      // marker. They are turn-level events, not conversation records: count
      // them as an interrupted turn instead of a fresh user turn.
      const userText = textFromContentBlocks(content);
      if (CLAUDE_ABORT_MARKERS.has(userText.trim())) {
        noteInterruptedTurn(stats);
      } else if (extractClaudeCodeUserPromptText(rec) !== null) {
        noteUserTurn(stats);
      }
      // Extract first real user prompt text (filters tool results / injected noise)
      if (!stats.firstUserMessage) {
        const t = extractClaudeCodeUserPromptText(rec);
        if (t) stats.firstUserMessage = t.slice(0, 120);
      }
      // Check if this user message contains tool_result blocks
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_result') stats.toolResultCount++;
        }
      }
      if (!sessionId && rec.sessionId) sessionId = rec.sessionId;
      if (!sessionCwd && rec.cwd) sessionCwd = rec.cwd;
      if (!sessionSlug && rec.slug) sessionSlug = rec.slug;
    } else if (t === 'assistant') {
      stats.messageCount++;
      stats.assistantCount++;
      noteAssistantTurn(stats, isSubstantiveAssistantText(textFromContentBlocks(rec.message?.content)));
      const model = rec.message?.model;
      if (model && model !== '<synthetic>') sessionModel = model;
      const content = rec.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_use') {
            stats.toolCallCount++;
            const name = block.name || 'unknown';
            stats.toolNames[name] = (stats.toolNames[name] || 0) + 1;
          }
        }
      }
    } else if (t === 'system' && rec.subtype === 'turn_duration') {
      // Skip system turn_duration records for message counting
    }

    if (rec.timestamp) stats.lastTimestamp = rec.timestamp;
    if (!sessionTimestamp && rec.timestamp && (t === 'user' || t === 'assistant')) {
      sessionTimestamp = rec.timestamp;
    }
  }

  const topTools = topToolsOf(stats.toolNames);

  // Title for session list display: first user message > slug (human-readable
  // session name generated by Claude Code) > null (falls back to session.id).
  // Without this, the frontend shows the raw UUID which is not human-readable.
  const title = stats.firstUserMessage || sessionSlug || null;

  return {
    id: sessionId || parseClaudeCodeSessionIdFromFilename(fileName),
    timestamp: sessionTimestamp,
    lastActivity: stats.lastTimestamp,
    ...lastTurnFacts(stats),
    messageCount: stats.messageCount,
    userCount: stats.userCount,
    assistantCount: stats.assistantCount,
    toolCallCount: stats.toolCallCount,
    toolResultCount: stats.toolResultCount,
    topTools,
    firstUserMessage: stats.firstUserMessage || null,
    title,
    cwd: sessionCwd,
    slug: sessionSlug,
    model: sessionModel,
    file: fileName,
  };
}

async function listClaudeCodeSessions(baseDir) {
  const dir = resolveDir(baseDir, CLAUDE_CODE_DIR);
  const sessions = [];
  const projects = await listClaudeCodeProjects(dir);

  for (const project of projects) {
    const dirPath = path.join(dir, project);
    const files = await fsp.readdir(dirPath, { withFileTypes: true }).catch(() => []);
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.jsonl')) continue;
      sessions.push(readClaudeCodeSessionCopy(path.join(dirPath, f.name)));
    }
  }

  const resolved = await Promise.all(sessions);
  const unique = new Map();
  for (const copy of resolved) {
    const previous = unique.get(copy.session.id);
    if (!previous || compareClaudeCodeSessionCopies(copy, previous) < 0) {
      unique.set(copy.session.id, copy);
    }
  }
  return sortSessionsByTimestampDesc([...unique.values()].map((copy) => copy.session));
}

function normalizeClaudeAttachmentContext(attachment) {
  if (!attachment || typeof attachment !== 'object') return null;
  const fieldsByType = {
    task_reminder: ['content', 'itemCount'],
    skill_listing: ['skillCount', 'names', 'content', 'isInitial'],
    agent_listing_delta: ['addedTypes', 'removedTypes', 'addedLines', 'showConcurrencyNote', 'isInitial'],
    mcp_instructions_delta: ['addedNames', 'removedNames', 'addedBlocks'],
    command_permissions: ['allowedTools'],
    date_change: ['newDate'],
    deferred_tools_delta: ['addedNames', 'removedNames', 'readdedNames', 'addedLines', 'pendingMcpServers'],
  };
  const tagByType = {
    task_reminder: 'task-context',
    skill_listing: 'skill-context',
    agent_listing_delta: 'agent-context',
    mcp_instructions_delta: 'mcp-context',
    command_permissions: 'permissions-context',
    date_change: 'date-context',
    deferred_tools_delta: 'mcp-context',
  };
  const fields = fieldsByType[attachment.type];
  const tag = tagByType[attachment.type];
  if (!fields || !tag) return null;
  const safe = { type: attachment.type };
  for (const field of fields) {
    const value = attachment[field];
    if (value !== undefined && value !== null) safe[field] = value;
  }
  return `<${tag}>\n${JSON.stringify(safe, null, 2)}\n</${tag}>`;
}

// Attachment records carry the blocks Claude Code injects into the prompt. The
// client pre-renders them into rec.rendered[].content — exactly the
// <system-reminder> text the model receives — so no tag guessing is needed:
// attachment.type is the kind and rendered is the payload. Surfaced as a
// session-level context channel (like dsh's contextMessages) so the UI can fold
// repeated injections into versions instead of listing every occurrence.
function claudeAttachmentContext(rec) {
  if (!Array.isArray(rec.rendered)) return null;
  const text = rec.rendered
    .map((block) => (typeof block === 'string' ? block : typeof block?.content === 'string' ? block.content : ''))
    .filter(Boolean)
    .join('\n\n')
    .trim();
  if (!text) return null;
  const kind = rec.attachment?.type;
  return {
    text,
    kind: typeof kind === 'string' && kind.trim() ? kind : 'attachment',
  };
}

function normalizeClaudeCodeRecord(rec) {
  const t = rec.type;
  const base = {
    id: rec.uuid || null,
    timestamp: rec.timestamp || null,
    ...(t === 'user' && (rec.isMeta === true || rec.isCompactSummary === true) ? { injected: true } : {}),
  };

  if (t === 'user') {
    const msg = rec.message || {};
    const content = msg.content;

    if (typeof content === 'string') {
      // Plain user text message
      return makeMessage({ ...base, role: 'user', content: [{ type: 'text', text: content }] });
    }

    if (Array.isArray(content)) {
      // Check if this is purely tool_result blocks
      const hasToolResult = content.some((b) => b.type === 'tool_result');
      const hasText = content.some((b) => b.type === 'text');

      if (hasToolResult && !hasText) {
        // This is a tool result message — return as toolResult
        const textParts = content
          .filter((b) => b.type === 'tool_result')
          .map((b) => {
            const inner = b.content;
            if (typeof inner === 'string') return inner;
            if (Array.isArray(inner))
              return inner
                .filter((ib) => ib.type === 'text')
                .map((ib) => ib.text || '')
                .join('\n');
            return JSON.stringify(inner);
          });
        const toolResultBlock = content.find((b) => b.type === 'tool_result');
        const isError = toolResultBlock?.is_error || false;
        return makeMessage({
          ...base,
          role: 'toolResult',
          content: [{ type: 'text', text: textParts.join('\n\n') }],
          toolCallId: toolResultBlock?.tool_use_id || null,
          details:
            rec.toolUseResult && typeof rec.toolUseResult === 'object'
              ? {
                  stdout: rec.toolUseResult.stdout ? String(rec.toolUseResult.stdout).slice(0, 200) : null,
                  stderr: rec.toolUseResult.stderr ? String(rec.toolUseResult.stderr).slice(0, 200) : null,
                }
              : typeof rec.toolUseResult === 'string'
                ? { error: rec.toolUseResult }
                : null,
          isError,
        });
      }

      // Mixed content or text-only array — extract text
      const textParts = content.filter((b) => b.type === 'text').map((b) => b.text || '');
      return makeMessage({ ...base, role: 'user', content: [{ type: 'text', text: textParts.join('\n\n') }] });
    }

    // Fallback: no content
    return makeMessage({ ...base, role: 'user' });
  }

  if (t === 'assistant') {
    const msg = rec.message || {};
    const content = Array.isArray(msg.content) ? msg.content : [];

    const textParts = content.filter((b) => b.type === 'text').map((b) => b.text || '');
    const toolUseBlocks = content.filter((b) => b.type === 'tool_use');

    // Build content array matching our unified format
    const unifiedContent = textParts.map((text) => ({ type: 'text', text }));
    // Add toolUse blocks as 'toolCall' type (matching OpenClaw format)
    for (const block of toolUseBlocks) {
      unifiedContent.push({
        type: 'toolCall',
        id: block.id,
        name: block.name,
        arguments: block.input || {},
      });
    }

    return makeMessage({
      ...base,
      role: 'assistant',
      content: unifiedContent,
      usage: normalizeClaudeUsage(msg.usage),
      model: msg.model || null,
    });
  }

  return null;
}

// Claude can batch independent replies into one user envelope. Keep the envelope
// ID on the real prompt (or first reply) so attachment and search anchors survive.
function splitClaudeResults(rec) {
  const content = rec.message?.content;
  if (rec.type !== 'user' || !Array.isArray(content)) return [rec];
  const results = content.filter((part) => part.type === 'tool_result');
  const text = content.filter((part) => part.type === 'text');
  if (!results.length || (results.length === 1 && !text.length)) return [rec];
  const records = results.map((block, index) => ({
    ...rec,
    uuid: rec.uuid && (index || text.length) ? `${rec.uuid}:result:${index}` : rec.uuid,
    toolUseResult: results.length === 1 ? rec.toolUseResult : undefined,
    message: { ...rec.message, content: [block] },
  }));
  if (text.length) records.push({ ...rec, message: { ...rec.message, content: text } });
  return records;
}

async function _parseClaudeCodeSessionFileRaw(filePath) {
  let session = null;
  const messages = [];
  const contextMessages = [];
  const userMessagesByUuid = new Map();
  const requestUsage = new Map();
  let latestRequestUsage = null;

  let compacting = false;
  for await (const rec of iterateJsonlLines(filePath)) {
    const t = rec.type;

    if (!session && rec.sessionId) {
      session = {
        id: rec.sessionId,
        cwd: rec.cwd || null,
        timestamp: null,
        version: rec.version || null,
      };
    }

    // Update session cwd if we find it on a later record
    if (session && !session.cwd && rec.cwd) {
      session.cwd = rec.cwd;
    }

    if (session && !session.timestamp && rec.timestamp && (t === 'user' || t === 'assistant')) {
      session.timestamp = rec.timestamp;
    }

    if (t === 'user' || t === 'assistant') {
      compacting = false;
      for (const record of splitClaudeResults(rec)) {
        const msg = normalizeClaudeCodeRecord(record);
        if (!msg) continue;
        messages.push(msg);
        if (t === 'user' && rec.uuid && msg.role === 'user') userMessagesByUuid.set(rec.uuid, msg);
      }
      if (t === 'assistant') {
        const normalizedUsage = normalizeClaudeUsage(rec.message?.usage);
        if (normalizedUsage) {
          const requestKey = String(rec.message?.id || rec.requestId || rec.uuid || messages.length);
          requestUsage.set(requestKey, normalizedUsage);
          latestRequestUsage = normalizedUsage;
        }
      }
    } else if (
      (t === 'system' && rec.subtype === 'compact_boundary') ||
      (t === 'progress' && rec.data?.hookEvent === 'PreCompact' && !compacting)
    ) {
      // Several hooks may run for one compression. A boundary alone proves
      // completion but gives no evidence of when compression began.
      compacting = t === 'progress';
      messages.push(
        makeMessage({
          role: 'system',
          id: rec.uuid || `compact:${rec.timestamp}:${messages.length}`,
          timestamp: rec.timestamp || null,
          compactionPhase: compacting ? 'start' : 'complete',
          content: [{ type: 'text', text: compacting ? '开始压缩上下文' : '上下文压缩完成' }],
        })
      );
    } else if (t === 'attachment') {
      const injected = claudeAttachmentContext(rec);
      if (injected) {
        contextMessages.push(
          makeMessage({
            id: rec.uuid || null,
            timestamp: rec.timestamp || null,
            role: 'context',
            content: [{ type: 'text', text: injected.text }],
            details: { sourceKind: injected.kind },
          })
        );
      }
      const context = normalizeClaudeAttachmentContext(rec.attachment);
      const parent = rec.parentUuid ? userMessagesByUuid.get(rec.parentUuid) : null;
      if (context && parent) {
        parent.content = [...(parent.content || []), { type: 'text', text: context }];
      }
    }
  }

  const usageSummary = summarizeClaudeRequestUsage(requestUsage, latestRequestUsage);
  if (session) {
    session.tokenUsage = usageSummary.tokenUsage;
    session.contextUsage = usageSummary.contextUsage;
    session.sourcePath = filePath;
  }
  return {
    session,
    messages,
    contextMessages,
    tokenUsage: usageSummary.tokenUsage,
    contextUsage: usageSummary.contextUsage,
  };
}

// In-flight dedup: concurrent parses of the same file share one read.
const parseClaudeCodeSessionFile = withInFlightDedup((filePath) => filePath, _parseClaudeCodeSessionFileRaw);

// Claude Code subagents: a session that spawns children keeps them as
// <slug>/<sessionId>/subagents/agent-<id>.jsonl next to its own file, with
// an optional sibling agent-<id>.meta.json ({agentType, description, ...}).
async function findClaudeSpawnDir(baseDir, sessionId) {
  if (typeof sessionId !== 'string' || !/^[\w-][\w.:-]*$/.test(sessionId)) return null;
  const filePath = await findClaudeCodeSessionFile(baseDir, sessionId);
  if (!filePath) return null;
  const projects = resolveDir(baseDir, CLAUDE_CODE_DIR);
  const project = path.basename(path.dirname(filePath));
  const dir = path.join(projects, project);
  if (dir !== path.dirname(filePath)) return null;
  const sessionDir = path.join(dir, path.basename(sessionId));
  const spawnDir = path.join(sessionDir, 'subagents');
  try {
    await assertSafePath(dir, projects);
    if (!(await fsp.lstat(sessionDir)).isDirectory()) return null;
    return (await fsp.lstat(spawnDir)).isDirectory() ? spawnDir : null;
  } catch {
    return null;
  }
}

module.exports = {
  claudeAttachmentContext,
  normalizeClaudeUsage,
  summarizeClaudeRequestUsage,
  listClaudeCodeProjects,
  findClaudeCodeSessionFile,
  parseClaudeCodeSessionIdFromFilename,
  extractClaudeCodeUserPromptText,
  parseClaudeCodeSessionMetadata,
  listClaudeCodeSessions,
  normalizeClaudeCodeRecord,
  normalizeClaudeAttachmentContext,
  parseClaudeCodeSessionFile,
  findClaudeSpawnDir,
};
