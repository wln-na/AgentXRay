const fsp = require('node:fs/promises');
const path = require('node:path');
const {
  DATA_DIR,
  CODEX_DIR,
  CLAUDE_CODE_DIR,
  CLAUDE_DESKTOP_DIR,
  HERMES_DIR,
  OMP_DIR,
  DSH_DIR,
  GEMINI_DIR,
  CURSOR_DIR,
  DOUBAO_DIR,
  WORKBUDDY_DIR,
  TRAE_DIR,
  COPILOT_DIR,
  resolveDir,
  isArchivedFile,
  readAgents,
} = require('../config');
const {
  codexSessionIdFromFile,
  archiveCodexSessionFile,
  collectCodexSessionEntries,
  findCodexSessionFile,
  getCodexSession,
  listCodexSessions,
  restoreCodexSessionFile,
  codexTurnContextText,
  normalizeCodexRecord,
  parseCodexSessionFile,
} = require('./codex');
const {
  claudeAttachmentContext,
  findClaudeCodeSessionFile,
  listClaudeCodeSessions,
  normalizeClaudeCodeRecord,
  parseClaudeCodeSessionFile,
} = require('./claude');
const {
  collectClaudeDesktopEntries,
  findClaudeDesktopSessionFile,
  getClaudeDesktopSession,
  listClaudeDesktopSessions,
  normalizeClaudeDesktopRecord,
  parseClaudeDesktopSessionFile,
} = require('./claude-desktop');
const {
  ompSessionIdFromFile,
  findOmpSessionFile,
  listOmpSessions,
  normalizeOmpRecord,
  parseOmpSessionFile,
} = require('./omp');
const {
  collectDshContextMessages,
  collectDshFiles,
  findDshSessionFile,
  listDshSessions,
  normalizeDshEvents,
  parseDshSessionFile,
} = require('./dsh');
const {
  findGeminiSessionFile,
  readGeminiMetadataLine,
  listGeminiSessions,
  normalizeGeminiRecord,
  parseGeminiSessionFile,
} = require('./gemini');
const { listHermesSessions, getHermesSession } = require('./hermes');
const {
  collectCursorSessionEntries,
  findCursorSessionFile,
  listCursorSessions,
  normalizeCursorRecord,
  parseCursorSessionFile,
} = require('./cursor');
const { isOpenClawSessionLogFile, resolveSessionFile, normalizeMessage, parseSessionFile } = require('./openclaw');
const {
  listDoubaoSessions,
  findDoubaoSessionFile,
  getDoubaoSession,
  searchCachedSessions,
  normalizeDoubaoRecord,
  parseDoubaoSessionFile,
} = require('./doubao');
const {
  listWorkbuddySessions,
  findWorkbuddySessionFile,
  parseWorkbuddySessionFile,
  getWorkbuddySession,
  collectWorkbuddyFiles,
  watchParseWorkbuddyRecord,
} = require('./workbuddy');
const {
  listTraeSessions,
  findTraeSessionFile,
  parseTraeSessionFile,
  getTraeSession,
  normalizeTraeRecord,
} = require('./trae');
const {
  listCopilotSessions,
  findCopilotSessionFile,
  parseCopilotSessionFile,
  getCopilotSession,
  collectCopilotFiles,
  watchParseCopilotRecord,
} = require('./copilot');
const { buildCodexContext, buildClaudeCodeContext, buildClaudeDesktopContext, buildDshContext } = require('../context');
const PLATFORM_CAPABILITIES = require('./capabilities.json');

// --- The platform registry: single source of platform truth ---
// Adding a platform = write one adapter file in lib/platforms/ + register it
// here. Every generic surface (session routes, search, watch, insights,
// prompts, tool audit, OTLP and Markdown/HTML export) resolves platforms
// through this table.
//
// Entry shape:
//   id            registry key, used in URLs (/api/<id>/sessions)
//   label         human-readable name (boot log)
//   defaultDir()  platform's session root (env-overridable via lib/config)
//   list(dir)                       → session summaries, newest first
//   find(dir, sessionId, opts?)     → session file path | null (null entry: not file-based)
//   parse(filePath)                 → { session, messages } (normalized)
//   getSession(dir, sessionId, opts?) → { session, messages } | null
//   collectFiles(dir, opts?)        → [{ path, file, sessionId, agent? }] for bulk scans
//   watchParse(rec, line)           → { messages?, session? } | null for the SSE tail
//   capabilities  boolean feature flags: search/context/backup/spawn/watch/open
//   needsAgent    true when find/getSession require opts.agent (openclaw)

function fileBasedGetSession(find, parse) {
  return async (dir, sessionId, opts = {}) => {
    const filePath = await find(dir, sessionId, opts);
    return filePath ? parse(filePath) : null;
  };
}

// --- watch-side context channel -------------------------------------------
// The 系统上下文 panel renders contextMessages; the SSE tail must feed the same
// channel or the panel only refreshes on a full detail refetch. Each adapter's
// watchParse returns contextMessages for the records it appends.

// Codex: developer blocks (tagged in normalizeCodexRecord) plus the per-turn
// runtime snapshot rebuilt from the stable turn_context field set.
function watchParseCodexContext(rec) {
  if (rec?.type === 'turn_context') {
    const text = codexTurnContextText(rec.payload || {});
    if (!text) return [];
    return [
      {
        id: null,
        timestamp: rec.timestamp || null,
        role: 'context',
        content: [{ type: 'text', text }],
        details: { sourceKind: 'runtime-context' },
      },
    ];
  }
  const msg = normalizeCodexRecord(rec);
  if (msg?.role !== 'developer' || typeof msg.details?.sourceKind !== 'string') return [];
  return [
    {
      id: msg.id || null,
      timestamp: msg.timestamp || null,
      role: 'context',
      content: msg.content,
      details: msg.details,
    },
  ];
}

// Claude Code: attachment records carry the pre-rendered reminder text.
function watchParseClaudeContext(rec) {
  if (rec?.type !== 'attachment') return [];
  const injected = claudeAttachmentContext(rec);
  if (!injected) return [];
  return [
    {
      id: rec.uuid || null,
      timestamp: rec.timestamp || null,
      role: 'context',
      content: [{ type: 'text', text: injected.text }],
      details: { sourceKind: injected.kind },
    },
  ];
}

const CAPABILITY_DEFAULTS = Object.freeze({
  search: false,
  context: false,
  backup: false,
  spawn: false,
  watch: false,
  open: false,
  send: false,
});

function capabilities(platformId) {
  return Object.freeze({ ...CAPABILITY_DEFAULTS, ...(PLATFORM_CAPABILITIES[platformId] || {}) });
}

const PLATFORMS = {
  openclaw: {
    id: 'openclaw',
    label: 'OpenClaw',
    capabilities: capabilities('openclaw'),
    needsAgent: true,
    defaultDir: () => DATA_DIR,
    list: null, // per-agent listing: listSessionsForAgent(dir, agent) via /api/agents/:name/sessions
    find: (dir, sessionId, opts = {}) => (opts.agent ? resolveSessionFile(dir, opts.agent, sessionId) : null),
    parse: parseSessionFile,
    getSession: async (dir, sessionId, opts = {}) => {
      if (!opts.agent) return null;
      const filePath = await resolveSessionFile(dir, opts.agent, sessionId);
      return filePath ? parseSessionFile(filePath) : null;
    },
    collectFiles: async (dir, opts = {}) => {
      const files = [];
      const agents = opts.agent ? [opts.agent] : await readAgents(dir).catch(() => []);
      for (const agent of agents) {
        const agentDir = path.join(dir, agent, 'sessions');
        let entries;
        try {
          entries = await fsp.readdir(agentDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of entries) {
          if (e.isFile() && isOpenClawSessionLogFile(e.name) && !isArchivedFile(e.name)) {
            files.push({
              path: path.join(agentDir, e.name),
              file: e.name,
              sessionId: e.name.replace(/\.jsonl$/, ''),
              agent,
            });
          }
        }
      }
      return files;
    },
    watchParse: (rec) => {
      if (rec.type === 'session') return { session: { id: rec.id, cwd: rec.cwd, timestamp: rec.timestamp } };
      if (rec.type === 'message') return { messages: [normalizeMessage(rec)] };
      return null;
    },
  },

  codex: {
    id: 'codex',
    label: 'Codex',
    capabilities: capabilities('codex'),
    defaultDir: () => CODEX_DIR,
    list: listCodexSessions,
    find: findCodexSessionFile,
    parse: parseCodexSessionFile,
    getSession: getCodexSession,
    archiveSessionFile: archiveCodexSessionFile,
    restoreSessionFile: restoreCodexSessionFile,
    contextBuilder: buildCodexContext,
    collectFiles: async (dir, opts = {}) => {
      const entries = await collectCodexSessionEntries(dir, { includeChildren: opts.subagents !== false });
      const parentById = new Map(entries.map((entry) => [entry.meta.id, entry.meta.parentThreadId || null]));
      const rootSessionId = (id) => {
        let current = id;
        const seen = new Set();
        while (parentById.get(current) && !seen.has(current)) {
          seen.add(current);
          current = parentById.get(current);
        }
        return current;
      };
      return entries.map((entry) => ({
        path: entry.filePath,
        file: entry.fileName,
        sessionId: entry.meta.id || codexSessionIdFromFile(entry.fileName),
        rootSessionId: rootSessionId(entry.meta.id),
        cwd: entry.meta.cwd || null,
        originator: entry.meta.originator || entry.meta.source || null,
        agentRole: entry.meta.agentRole || null,
        agentNickname: entry.meta.agentNickname || null,
        archived: entry.archived,
        parentThreadId: entry.meta.parentThreadId || null,
      }));
    },
    watchParse: (rec) => {
      const contextMessages = watchParseCodexContext(rec);
      const normalized = rec?.type === 'turn_context' ? null : normalizeCodexRecord(rec);
      const messages = normalized && normalized.role !== 'developer' ? [normalized] : [];
      if (messages.length === 0 && contextMessages.length === 0) return null;
      return { messages, contextMessages };
    },
  },

  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    capabilities: capabilities('claude-code'),
    defaultDir: () => CLAUDE_CODE_DIR,
    list: listClaudeCodeSessions,
    find: findClaudeCodeSessionFile,
    parse: parseClaudeCodeSessionFile,
    getSession: fileBasedGetSession(findClaudeCodeSessionFile, parseClaudeCodeSessionFile),
    contextBuilder: buildClaudeCodeContext,
    collectFiles: async (dir, opts = {}) => {
      const files = [];
      // Claude Code sessions live at <dir>/<project-slug>/*.jsonl
      const projects = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const p of projects) {
        if (!p.isDirectory()) continue;
        const projDir = path.join(dir, p.name);
        const entries = await fsp.readdir(projDir, { withFileTypes: true }).catch(() => []);
        for (const f of entries) {
          if (f.isFile() && f.name.endsWith('.jsonl')) {
            files.push({ path: path.join(projDir, f.name), file: f.name, sessionId: f.name.replace(/\.jsonl$/, '') });
          }
        }
        if (opts.subagents === false) continue;
        const subDir = path.join(projDir, 'subagents');
        const subEntries = await fsp.readdir(subDir, { withFileTypes: true }).catch(() => []);
        for (const f of subEntries) {
          if (f.isFile() && f.name.endsWith('.jsonl')) {
            files.push({ path: path.join(subDir, f.name), file: f.name, sessionId: f.name.replace(/\.jsonl$/, '') });
          }
        }
      }
      return files;
    },
    watchParse: (rec) => {
      const contextMessages = watchParseClaudeContext(rec);
      const normalized = normalizeClaudeCodeRecord(rec);
      const messages = normalized ? [normalized] : [];
      if (messages.length === 0 && contextMessages.length === 0) return null;
      return { messages, contextMessages };
    },
  },

  'claude-desktop': {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    capabilities: capabilities('claude-desktop'),
    defaultDir: () => CLAUDE_DESKTOP_DIR,
    list: listClaudeDesktopSessions,
    find: findClaudeDesktopSessionFile,
    parse: parseClaudeDesktopSessionFile,
    getSession: getClaudeDesktopSession,
    contextBuilder: buildClaudeDesktopContext,
    collectFiles: async (dir) =>
      (await collectClaudeDesktopEntries(dir)).map((entry) => ({
        path: entry.filePath,
        file: entry.file,
        sessionId: entry.id,
        rootSessionId: entry.id,
        cliSessionId: entry.cliSessionId,
      })),
    watchParse: (rec) => {
      const normalized = normalizeClaudeDesktopRecord(rec);
      return normalized ? { messages: [normalized] } : null;
    },
  },

  omp: {
    id: 'omp',
    label: 'OMP',
    capabilities: capabilities('omp'),
    defaultDir: () => OMP_DIR,
    list: listOmpSessions,
    find: findOmpSessionFile,
    parse: parseOmpSessionFile,
    getSession: fileBasedGetSession(findOmpSessionFile, parseOmpSessionFile),
    collectFiles: async (dir) => {
      const files = [];
      const slugs = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const s of slugs) {
        if (!s.isDirectory()) continue;
        const slugDir = path.join(dir, s.name);
        const entries = await fsp.readdir(slugDir, { withFileTypes: true }).catch(() => []);
        for (const f of entries) {
          if (f.isFile() && f.name.endsWith('.jsonl')) {
            files.push({ path: path.join(slugDir, f.name), file: f.name, sessionId: ompSessionIdFromFile(f.name) });
          }
        }
      }
      return files;
    },
    watchParse: (rec) => {
      if (rec.type === 'session') return { session: { id: rec.id, cwd: rec.cwd, timestamp: rec.timestamp } };
      const normalized = normalizeOmpRecord(rec);
      return normalized?.length ? { messages: normalized } : null;
    },
  },

  dsh: {
    id: 'dsh',
    label: 'DeepSeek Harness',
    capabilities: capabilities('dsh'),
    defaultDir: () => DSH_DIR,
    list: listDshSessions,
    find: findDshSessionFile,
    parse: parseDshSessionFile,
    getSession: fileBasedGetSession(findDshSessionFile, parseDshSessionFile),
    contextBuilder: buildDshContext,
    // dsh sessions live at <dir>/<projectKey>/<sessionId>/session[.vN].jsonl[.zstd].
    // Discovery (highest generation, one file per session) lives in the adapter
    // so list/find/collectFiles/watch always agree on the same canonical path.
    // Downstream scanners (search/prompts/usage/insights/tool audit) cannot
    // interpret historical generations; keep them visible in `list` via the
    // adapter's error cards, but do not feed their bodies to bulk scanners.
    collectFiles: async (dir) =>
      (await collectDshFiles(dir)).filter((entry) => entry.formatVersion === 0 || entry.formatVersion === 4),
    watchParse: (rec, line) => {
      if (rec.type === 'session') {
        return {
          session: {
            id: rec.id,
            cwd: rec.cwd || null,
            timestamp: typeof rec.createdAt === 'number' ? new Date(rec.createdAt).toISOString() : null,
          },
        };
      }
      const normalized = normalizeDshEvents([line]);
      const contextMessages = collectDshContextMessages([line], rec.version);
      if (normalized.length === 0 && contextMessages.length === 0) return null;
      return { messages: normalized, contextMessages };
    },
  },

  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    capabilities: capabilities('gemini'),
    defaultDir: () => GEMINI_DIR,
    list: listGeminiSessions,
    find: findGeminiSessionFile,
    parse: parseGeminiSessionFile,
    getSession: fileBasedGetSession(findGeminiSessionFile, parseGeminiSessionFile),
    collectFiles: async (dir, opts = {}) => {
      const files = [];
      // gemini sessions live at <dir>/<projectHash>/chats/session-*.jsonl
      const projects = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const p of projects) {
        if (!p.isDirectory()) continue;
        const chatsDir = path.join(dir, p.name, 'chats');
        const entries = await fsp.readdir(chatsDir, { withFileTypes: true }).catch(() => []);
        for (const f of entries) {
          if (f.isFile() && /^session-.*\.jsonl$/.test(f.name)) {
            const filePath = path.join(chatsDir, f.name);
            const stem = f.name.replace(/\.jsonl$/, '');
            let sessionId = stem;
            if (opts.resolveIds !== false) {
              const meta = await readGeminiMetadataLine(filePath);
              sessionId = meta?.sessionId || stem;
            }
            files.push({ path: filePath, file: f.name, sessionId });
          }
        }
      }
      return files;
    },
    watchParse: (rec) => {
      // Appended records carry an id; a re-appended id supersedes the
      // earlier one, which the client-side reload handles. Metadata lines
      // ({sessionId, …}) and $set/$rewindTo folds carry no new messages.
      if (typeof rec.id === 'string') {
        const normalized = normalizeGeminiRecord(rec);
        return normalized.length ? { messages: normalized } : null;
      }
      if (typeof rec.sessionId === 'string') {
        return { session: { id: rec.sessionId, cwd: null, timestamp: rec.startTime || null } };
      }
      return null;
    },
  },

  cursor: {
    id: 'cursor',
    label: 'Cursor',
    capabilities: capabilities('cursor'),
    defaultDir: () => CURSOR_DIR,
    list: listCursorSessions,
    find: findCursorSessionFile,
    parse: parseCursorSessionFile,
    getSession: fileBasedGetSession(findCursorSessionFile, parseCursorSessionFile),
    collectFiles: async (dir, opts = {}) =>
      (await collectCursorSessionEntries(dir, { includeSubagents: opts.subagents !== false })).map((entry) => ({
        path: entry.filePath,
        file: entry.fileName,
        sessionId: entry.sessionId,
        project: entry.projectSlug,
      })),
    watchParse: (rec, _line, sourceRecordIndex) => {
      const normalized = normalizeCursorRecord(rec, sourceRecordIndex);
      return normalized.length ? { messages: normalized } : null;
    },
  },

  hermes: {
    id: 'hermes',
    label: 'Hermes',
    capabilities: capabilities('hermes'),
    defaultDir: () => HERMES_DIR,
    // SQLite-backed: no session files to find/collect/tail; the watch route
    // has a dedicated WAL-watch branch.
    list: (dir) => listHermesSessions(dir),
    find: null,
    parse: null,
    getSession: (dir, sessionId) => getHermesSession(dir, sessionId),
    collectFiles: null,
    watchParse: null,
  },

  doubao: {
    id: 'doubao',
    label: 'Doubao',
    capabilities: capabilities('doubao'),
    defaultDir: () => DOUBAO_DIR,
    list: listDoubaoSessions,
    find: findDoubaoSessionFile,
    parse: parseDoubaoSessionFile,
    getSession: getDoubaoSession,
    search: searchCachedSessions,
    collectFiles: async (dir) => {
      const files = [];
      // Doubao sessions live at <dir>/<sessionId>/agents/<agentId>/system/trajectory.jsonl
      const sessions = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const s of sessions) {
        if (!s.isDirectory()) continue;
        const sessionDir = path.join(dir, s.name);
        const agentsDir = path.join(sessionDir, 'agents');
        const agents = await fsp.readdir(agentsDir, { withFileTypes: true }).catch(() => []);
        for (const a of agents) {
          if (!a.isDirectory()) continue;
          const traj = path.join(agentsDir, a.name, 'system', 'trajectory.jsonl');
          try {
            await fsp.access(traj);
            files.push({
              path: traj,
              file: 'trajectory.jsonl',
              sessionId: s.name,
              agent: a.name,
              dataSource: 'trajectory',
            });
            break; // one trajectory per session is enough
          } catch {
            // next agent
          }
        }
      }
      return files;
    },
    watchParse: (rec) => {
      const normalized = normalizeDoubaoRecord(rec);
      return normalized ? { messages: [normalized] } : null;
    },
  },

  workbuddy: {
    id: 'workbuddy',
    label: 'WorkBuddy',
    capabilities: capabilities('workbuddy'),
    defaultDir: () => WORKBUDDY_DIR,
    list: listWorkbuddySessions,
    find: findWorkbuddySessionFile,
    parse: parseWorkbuddySessionFile,
    getSession: (dir, sessionId) => getWorkbuddySession(dir, sessionId),
    collectFiles: async (dir) => collectWorkbuddyFiles(dir),
    watchParse: (rec) => watchParseWorkbuddyRecord(rec),
  },

  trae: {
    id: 'trae',
    label: 'Trae CN',
    capabilities: capabilities('trae'),
    defaultDir: () => TRAE_DIR,
    list: listTraeSessions,
    find: findTraeSessionFile,
    parse: parseTraeSessionFile,
    getSession: getTraeSession,
    collectFiles: async (dir, opts = {}) => {
      const entries = await collectCodexSessionEntries(dir, { includeChildren: opts.subagents !== false });
      return entries.map((entry) => ({
        path: entry.filePath,
        file: entry.fileName,
        sessionId: entry.meta.id || codexSessionIdFromFile(entry.fileName),
        cwd: entry.meta.cwd || null,
        archived: entry.archived,
      }));
    },
    watchParse: (rec) => {
      const normalized = normalizeTraeRecord(rec);
      return normalized ? { messages: [normalized] } : null;
    },
  },

  copilot: {
    id: 'copilot',
    label: 'GitHub Copilot',
    capabilities: capabilities('copilot'),
    defaultDir: () => COPILOT_DIR,
    list: listCopilotSessions,
    find: findCopilotSessionFile,
    parse: parseCopilotSessionFile,
    getSession: getCopilotSession,
    collectFiles: async (dir) => collectCopilotFiles(dir),
    watchParse: (rec) => watchParseCopilotRecord(rec),
  },
};

function platformSupports(platformId, capability) {
  const platform = PLATFORMS[platformId];
  return !!platform?.capabilities?.[capability];
}

// Collect all session file paths for a platform, resolving the dir override.
// Non-file platforms (hermes) yield [].
async function collectSessionFiles(platform, agentName, dirOverride, opts = {}) {
  const p = PLATFORMS[platform];
  if (!p?.collectFiles) return [];
  const dir = resolveDir(dirOverride, p.defaultDir());
  return p.collectFiles(dir, { agent: agentName || '', ...opts });
}

module.exports = {
  PLATFORMS,
  platformSupports,
  collectSessionFiles,
};
