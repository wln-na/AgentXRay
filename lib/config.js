const path = require('node:path');
const fsp = require('node:fs/promises');
const { createCache } = require('./cache');

const HOME = process.env.HOME || '/root';
const DATA_DIR = process.env.OPENCLAW_DIR || path.join(HOME, '.openclaw', 'agents');
const CODEX_DIR = process.env.CODEX_DIR || path.join(HOME, '.codex', 'sessions');
const CODEX_ARCHIVED_DIR = process.env.CODEX_ARCHIVED_DIR || path.join(HOME, '.codex', 'archived_sessions');
const CLAUDE_CODE_DIR = process.env.CLAUDE_CODE_DIR || path.join(HOME, '.claude', 'projects');
const CLAUDE_DESKTOP_DIR =
  process.env.CLAUDE_DESKTOP_DIR ||
  path.join(HOME, 'Library', 'Application Support', 'Claude-3p', 'local-agent-mode-sessions');
const HERMES_DIR = process.env.HERMES_DIR || path.join(HOME, '.hermes');
const OMP_DIR = process.env.OMP_DIR || path.join(HOME, '.omp', 'agent', 'sessions');
// dsh itself resolves its home via DSH_HOME; honor both, DSH_DIR wins.
const DSH_DIR =
  process.env.DSH_DIR ||
  (process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'sessions') : path.join(HOME, '.dsh', 'sessions'));
// Gemini CLI project temp dirs: <GEMINI_DIR>/<projectHash>/chats/session-*.jsonl
const GEMINI_DIR = process.env.GEMINI_DIR || path.join(HOME, '.gemini', 'tmp');
// Cursor agent transcripts: <CURSOR_DIR>/<project-slug>/agent-transcripts/<id>/<id>.jsonl
const CURSOR_DIR = process.env.CURSOR_DIR || path.join(HOME, '.cursor', 'projects');
// Doubao (豆包) agent mode sessions: <DOUBAO_DIR>/<sessionId>/agents/<agentId>/system/trajectory.jsonl
function doubaoDirectory(home) {
  const root = path.join(home, 'Library', 'Application Support');
  try {
    const work = path.join(root, 'DoubaoWork');
    const state = JSON.parse(require('node:fs').readFileSync(path.join(work, 'Local State'), 'utf8'));
    const profile = state.profile?.last_used;
    if (typeof profile === 'string' && /^(Default|Profile [0-9]+)$/.test(profile)) {
      return path.join(work, profile, '.doubaowork', 'agent_mode', 'workspace', '.sessions');
    }
  } catch {
    // Legacy client only.
  }
  return path.join(root, 'Doubao', 'Profile 2', '.doubao', 'agent_mode', 'workspace', '.sessions');
}
const DOUBAO_DIR = process.env.DOUBAO_DIR || doubaoDirectory(HOME);
// WorkBuddy (腾讯 WorkBuddy) 会话记录：<WORKBUDDY_DIR>/<project-slug>/<sessionId>.jsonl
// （布局同 Claude Code；子代理在 <sessionId>/subagents/agent-*.jsonl）
const WORKBUDDY_DIR = process.env.WORKBUDDY_DIR || path.join(HOME, '.workbuddy', 'projects');
// Trae (CN) CLI 会话 rollout：<TRAE_DIR>/<YYYY>/<MM>/<DD>/rollout-<ts>-<uuid>.jsonl
// （trae-cli 是 Codex fork，rollout 格式同构；Trae CN IDE 的 AI 会话库是加密 DB，不在监控范围）
const TRAE_DIR = process.env.TRAE_DIR || path.join(HOME, '.trae', 'cli', 'sessions');
// GitHub Copilot agent 会话状态：<COPILOT_DIR>/<sessionId>/{events.jsonl,workspace.yaml}
// （Copilot CLI 与 VS Code agent-host 共用同一个 session-state 目录）
const COPILOT_DIR = process.env.COPILOT_DIR || path.join(HOME, '.copilot', 'session-state');
// Persisted analysis results live here (prompt analysis + tool audit)
const ANALYSIS_DIR = path.join(HOME, '.agentxray', 'analysis');
const LIBRARY_DIR = process.env.AGENTXRAY_LIBRARY_DIR || path.join(HOME, '.agentxray', 'library');
const ARCHIVE_DIR = process.env.AGENTXRAY_ARCHIVE_DIR || path.join(HOME, '.agentxray', 'archive');
const SESSION_LIFECYCLE_FILE =
  process.env.AGENTXRAY_SESSION_LIFECYCLE_FILE || path.join(HOME, '.agentxray', 'session-lifecycle.json');
const WORK_ITEM_STATE_FILE =
  process.env.AGENTXRAY_WORK_ITEM_STATE_FILE || path.join(HOME, '.agentxray', 'work-items.json');
const WORK_ITEM_DECISION_STATE_FILE =
  process.env.AGENTXRAY_WORK_ITEM_DECISION_STATE_FILE || path.join(HOME, '.agentxray', 'work-item-decisions.json');
const INTERVENTION_STATE_FILE =
  process.env.AGENTXRAY_INTERVENTION_STATE_FILE || path.join(HOME, '.agentxray', 'interventions.json');
const WORK_ITEM_NOTIFICATION_SETTINGS_FILE =
  process.env.AGENTXRAY_WORK_ITEM_NOTIFICATION_SETTINGS_FILE ||
  path.join(HOME, '.agentxray', 'work-item-notifications.json');
// Persistent "don't remind me in the pet" session ignores (dismissed sessions).
const PET_IGNORE_FILE = process.env.AGENTXRAY_PET_IGNORE_FILE || path.join(HOME, '.agentxray', 'pet-ignore.json');
// Persistent daily-usage rollups. Deliberately outside the platform log roots:
// session backups copy source logs, not AgentXRay's derived index.
const USAGE_INDEX_FILE = process.env.AGENTXRAY_USAGE_INDEX_FILE || path.join(HOME, '.agentxray', 'usage-index.sqlite');
// Synthesized speech mp3s. Disposable: deleting this directory only costs a
// re-synthesis, never data.
const VOICE_CACHE_DIR = process.env.AGENTXRAY_VOICE_CACHE_DIR || path.join(HOME, '.agentxray', 'voice-cache');
// Shared voice preferences (master switch). Server-side because the browser UI
// and the file:// pet have incompatible local storage; see lib/voice-settings.js.
const VOICE_SETTINGS_FILE = process.env.AGENTXRAY_VOICE_SETTINGS_FILE || path.join(HOME, '.agentxray', 'voice.json');

const SESSION_ID_RE = /^[0-9a-zA-Z._:-]+$/;
const AGENT_NAME_RE = /^[A-Za-z0-9._-]+$/;

// ========= Session Metadata Cache =========
// Key: absolute file path  →  { mtime: number, data: sessionMetadataObject }
// LRU-bounded to prevent unbounded memory growth in long-running servers.
const sessionMetaCache = createCache({ max: 2000, ttl: 10 * 60 * 1000 });

function isPathWithin(parent, child) {
  const p = path.resolve(parent);
  const c = path.resolve(child);
  return c === p || c.startsWith(p + path.sep);
}

function resolveDir(queryDir, defaultDir) {
  if (!queryDir || typeof queryDir !== 'string') return defaultDir;
  if (!path.isAbsolute(queryDir)) return defaultDir;
  if (queryDir.includes('..')) return defaultDir;
  const resolved = path.resolve(queryDir);
  // User-supplied directories must stay within HOME to prevent path traversal.
  if (!isPathWithin(HOME, resolved)) return defaultDir;
  return resolved;
}

// Assert that a resolved absolute path stays within allowedRoot (default HOME).
// Performs a prefix check first, then — for paths that already exist — resolves
// symlinks via realpath() and re-verifies the real target is still in scope.
// Non-existent paths (e.g. a to-be-created archive dir) only get the prefix
// check because realpath requires the target to exist.
async function assertSafePath(resolvedPath, allowedRoot = HOME) {
  const root = path.resolve(allowedRoot);
  if (!isPathWithin(root, resolvedPath)) {
    throw new Error('Path escapes allowed scope');
  }
  try {
    const real = await fsp.realpath(resolvedPath);
    // Resolve the root through symlinks too (e.g. macOS /tmp -> /private/tmp)
    // so both sides are compared in realpath space. If the root itself does
    // not yet exist, fall back to its resolved path.
    let realRoot;
    try {
      realRoot = await fsp.realpath(root);
    } catch {
      realRoot = root;
    }
    if (!isPathWithin(realRoot, real)) {
      throw new Error('Path escapes allowed scope via symlink');
    }
  } catch (err) {
    if (err.code === 'ENOENT') return; // not yet created — prefix check suffices
    throw err;
  }
}

function isArchivedFile(fileName) {
  return fileName.includes('.jsonl.reset.') || fileName.includes('.jsonl.deleted.');
}

function isSessionLogFile(fileName) {
  return fileName.endsWith('.jsonl') || isArchivedFile(fileName);
}

function sanitizeAgentName(name) {
  return AGENT_NAME_RE.test(name) ? name : null;
}

function sanitizeSessionId(id) {
  return SESSION_ID_RE.test(id) ? id : null;
}

async function ensureDirectory(dirPath) {
  // Validate caller-supplied roots before using them as filesystem sinks. The
  // platform adapters may use custom roots outside HOME in tests, so the
  // invariant here is an absolute, normalized path with no traversal segments;
  // callers that accept HTTP paths additionally apply assertSafePath(root).
  if (typeof dirPath !== 'string' || !path.isAbsolute(dirPath) || dirPath.includes('\0')) {
    throw new Error('Invalid directory path');
  }
  if (dirPath.split(path.sep).includes('..')) throw new Error('Invalid directory path');
  const normalized = path.resolve(dirPath);
  // The absolute-path and segment checks above make this a local, normalized
  // directory reference rather than an attacker-controlled traversal path.
  // lgtm[js/path-injection]
  const stat = await fsp.stat(normalized);
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${dirPath}`);
  }
}

async function readAgents(baseDir) {
  const dir = baseDir || DATA_DIR;
  await ensureDirectory(dir);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

module.exports = {
  HOME,
  DATA_DIR,
  CODEX_DIR,
  CODEX_ARCHIVED_DIR,
  CLAUDE_CODE_DIR,
  CLAUDE_DESKTOP_DIR,
  HERMES_DIR,
  OMP_DIR,
  DSH_DIR,
  GEMINI_DIR,
  CURSOR_DIR,
  DOUBAO_DIR,
  doubaoDirectory,
  WORKBUDDY_DIR,
  TRAE_DIR,
  COPILOT_DIR,
  ANALYSIS_DIR,
  LIBRARY_DIR,
  ARCHIVE_DIR,
  SESSION_LIFECYCLE_FILE,
  WORK_ITEM_STATE_FILE,
  WORK_ITEM_DECISION_STATE_FILE,
  INTERVENTION_STATE_FILE,
  WORK_ITEM_NOTIFICATION_SETTINGS_FILE,
  PET_IGNORE_FILE,
  USAGE_INDEX_FILE,
  VOICE_CACHE_DIR,
  VOICE_SETTINGS_FILE,
  SESSION_ID_RE,
  AGENT_NAME_RE,
  sessionMetaCache,
  resolveDir,
  assertSafePath,
  isPathWithin,
  isArchivedFile,
  isSessionLogFile,
  sanitizeAgentName,
  sanitizeSessionId,
  ensureDirectory,
  readAgents,
};
