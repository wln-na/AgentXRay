// API response types for the AgentXRay backend (server.js on :3800).
// Typed from real responses sampled via curl. Open/evolving shapes carry index
// signatures. (The legacy vanilla UI that originally anchored these field names
// has been retired; the React app is now the only consumer.)

import platformCapabilities from '../../../lib/platforms/capabilities.json';

export type Platform =
  | 'openclaw'
  | 'codex'
  | 'claude-code'
  | 'claude-desktop'
  | 'hermes'
  | 'omp'
  | 'dsh'
  | 'gemini'
  | 'cursor'
  | 'doubao'
  | 'workbuddy'
  | 'trae';

export type PlatformCapability = 'search' | 'context' | 'backup' | 'spawn' | 'watch';

export type PlatformCapabilities = Record<PlatformCapability, boolean>;

export const PLATFORM_CAPABILITIES = platformCapabilities satisfies Record<Platform, PlatformCapabilities>;

export const PLATFORMS: Platform[] = [
  'openclaw',
  'codex',
  'claude-code',
  'claude-desktop',
  'hermes',
  'omp',
  'dsh',
  'gemini',
  'cursor',
  'doubao',
  'workbuddy',
  'trae',
];

export const PLATFORM_LABELS: Record<Platform, string> = {
  openclaw: 'OpenClaw',
  codex: 'Codex',
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  hermes: 'Hermes',
  omp: 'OMP',
  dsh: 'DeepSeek Harness',
  gemini: 'Gemini CLI',
  cursor: 'Cursor',
  doubao: 'Doubao',
  workbuddy: 'WorkBuddy',
  trae: 'Trae CN',
};

// ---------- Sessions ----------

export interface TopTool {
  name: string;
  count: number;
}

/** Item of GET /api/{codex,claude-code,hermes,omp}/sessions and /api/agents/:name/sessions */
export interface SessionSummary {
  id: string;
  timestamp: string;
  lastActivity: string;
  messageCount: number;
  userCount: number;
  assistantCount: number;
  toolCallCount: number;
  toolResultCount: number;
  topTools: TopTool[];
  firstUserMessage: string;
  file: string;
  title?: string | null;
  cwd?: string | null;
  slug?: string | null;
  /** openclaw extras (legacy sessionCardHtml): status badge, spawn chip, source chip, model chip */
  status?: string | null;
  model?: string | null;
  source?: string | null;
  spawnCount?: number | null;
  projectId?: string | null;
  projectName?: string | null;
  projectPath?: string | null;
  sectionId?: string | null;
  dataSource?: string | null;
  sourcePath?: string | null;
  trajectoryPath?: string | null;
  filePath?: string | null;
  archived?: boolean;
  /** 轮边界事实（A）：最后一条对话记录的 role；缺失＝该平台无法判断，前端回退计数推断。 */
  lastRole?: 'user' | 'assistant' | null;
  /** 轮边界事实（A）：最后一轮的产出/中断；缺失＝未知。 */
  lastTurnOutcome?: 'delivered' | 'interrupted' | 'empty' | null;
  parentThreadId?: string | null;
  childCount?: number;
  agentRole?: string | null;
  agentNickname?: string | null;
  [key: string]: unknown;
}

/** One entry of a normalized message's `content` array. */
export interface MessageContentPart {
  type: string; // 'text' | 'toolCall' | 'tool_use' | 'tool_result' | …
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  /** toolCall parts carry parsed arguments (legacy renderToolCall reads item.arguments) */
  arguments?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  [key: string]: unknown;
}

export interface ContextUsageBreakdownItem {
  key: 'conversation' | 'system' | 'tools' | 'skills' | string;
  label: string;
  tokens?: number | null;
  percent?: number | null;
  estimated?: boolean;
}

export interface ContextUsage {
  used?: number | null;
  limit?: number | null;
  percent?: number | null;
  source?: 'native' | 'estimated' | 'unavailable' | string;
  input?: number | null;
  cacheRead?: number | null;
  cacheWrite?: number | null;
  output?: number | null;
  breakdownStatus?: 'native' | 'estimated' | 'unavailable' | string;
  breakdown?: ContextUsageBreakdownItem[];
  note?: string | null;
}

export interface MessageUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  contextWindow?: number;
  /** number on some platforms; omp emits an object with per-bucket dollars + total */
  cost?: number | { total?: number; [key: string]: unknown } | null;
  totalTokens?: number;
  [key: string]: unknown;
}

/** Normalized message (all platforms are normalized server-side to this shape). */
export interface SessionMessage {
  id: string;
  timestamp: string | null;
  role: string; // 'user' | 'assistant' | 'reasoning' | 'toolCall' | 'toolResult' | 'developer' | …
  content: MessageContentPart[] | null;
  usage: MessageUsage | null;
  model: string | null;
  provider: string | null;
  toolCallId: string | null;
  toolName: string | null;
  details: Record<string, unknown> | null;
  isError: boolean;
  /** Machine-injected context that must not start a new user turn. */
  injected?: boolean;
  /** Codex response-item turn identifier, when the source log provides one. */
  turnId?: string | null;
  /** some platforms attach reasoning text directly on the assistant record */
  reasoning?: string | null;
  [key: string]: unknown;
}

export interface SessionMeta {
  id: string;
  cwd?: string | null;
  timestamp?: string | null;
  version?: number;
  model?: string | null;
  source?: string | null;
  provider?: string | null;
  models?: string[];
  projectId?: string | null;
  projectName?: string | null;
  projectPath?: string | null;
  sectionId?: string | null;
  dataSource?: string | null;
  sourcePath?: string | null;
  trajectoryPath?: string | null;
  filePath?: string | null;
  archived?: boolean;
  parentThreadId?: string | null;
  agentRole?: string | null;
  agentNickname?: string | null;
  historyAvailable?: boolean;
  contentAvailable?: boolean;
  tokenUsage?: MessageUsage | null;
  contextUsage?: ContextUsage | null;
  [key: string]: unknown;
}

/** Server-computed session stats (shipped by the session detail API). */
export interface SessionStats {
  userCount: number;
  assistantCount: number;
  toolCallCount: number;
  toolResultCount: number;
  errorCount: number;
  spawnCount: number;
  toolNames: Record<string, number>;
  skillNames: Record<string, number>;
  skillFileReads: Record<string, number>;
  mcpServers: Record<string, number>;
  totalRetryTools: number;
  totalRetryAttempts: number;
}

/** GET /api/<platform>/sessions/:id (and children/:name) */

export interface DshDiff {
  path?: string | null;
  oldText?: string | null;
  newText?: string | null;
}

export type DshActivityEvent =
  | {
      type: 'job';
      id: string | null;
      label?: string | null;
      status?: string | null;
      startedAt?: number | null;
      finishedAt?: number | null;
      toolCallId?: string | null;
      cause?: string | null;
      timestamp?: number | null;
    }
  | {
      type: 'approval';
      action: 'asked' | 'decided';
      id?: string | null;
      toolName?: string | null;
      callId?: string | null;
      reason?: string | null;
      decision?: string | null;
      timestamp?: number | null;
    }
  | {
      type: 'retry';
      id?: string | null;
      turn?: number | null;
      step?: number | null;
      provider?: string | null;
      attempt?: number | null;
      maxRetries?: number | null;
      failure?: { message?: string | null; code?: string | null } | null;
      timestamp?: number | null;
    };

export interface SessionDetail {
  session: SessionMeta;
  messages: SessionMessage[];
  /**
   * Pagination metadata. Always present on the paged detail endpoint: one URL
   * (`/api/:platform/sessions/:id`) can only ever return ONE payload shape, so
   * the transcript is always a window and the complete transcript lives at
   * `/api/:platform/sessions/:id/full` (`SessionFull`).
   */
  messagePage?: SessionMessagePage | null;
  /**
   * Machine-injected system context: dsh v4 runtime/time/skill/instruction
   * events, Claude Code attachment reminders (rec.rendered) and Codex developer
   * context blocks. Kept out of `messages` so the conversation flow stays
   * clean; the UI renders it in a collapsed, version-folded panel.
   */
  contextMessages?: SessionMessage[] | null;
  /** dsh task/approval/retry timeline (P2). */
  activityEvents?: DshActivityEvent[] | null;
  tokenUsage?: MessageUsage | null;
  contextUsage?: ContextUsage | null;
  stats?: SessionStats | null;
}

/** The complete transcript (`/api/:platform/sessions/:id/full`). */
export interface SessionFull extends Omit<SessionDetail, 'messagePage'> {
  messagePage?: null;
  /** Discriminator: this payload contains every message, not a window. */
  complete: true;
}

/** One cursor page of the session list (`/api/:platform/sessions`). */
export interface SessionsPage {
  sessions: SessionSummary[];
  page: ListPage;
}

export interface ListPage {
  total: number;
  limit: number;
  start: number;
  end: number;
  hasMore: boolean;
  nextBefore: string | null;
}

/** Batch context reconstruction (`?messageIds=a,b,c`). */
export interface ContextBatch {
  snapshots: ContextSnapshot[];
  errors: { messageId: string; error: string }[];
}

export interface SessionMessagePage {
  total: number;
  limit: number;
  start: number;
  end: number;
  loadedCount: number;
  hasMoreBefore: boolean;
  nextBefore: string | null;
}

export interface SessionTaskRecord {
  key: string;
  title: string;
  summary?: string | null;
  status: 'pending' | 'in_progress' | 'completed';
  source: 'explicit' | 'llm' | 'inferred' | 'unavailable';
  confidence: 'high' | 'medium' | 'low';
  createdAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  statusMessageId: string | null;
  unitIds?: string[];
  evidenceMessageIds?: string[];
}

export interface SessionTaskAnalysis {
  version: number;
  platform: string;
  sessionId: string;
  generatedAt: string;
  source: 'llm' | 'inferred' | 'unavailable';
  tasks: SessionTaskRecord[];
  llmError?: string | null;
  classificationPending?: boolean;
}

/** POST /api/<platform>/sessions/:id/open — one-click locate/open a session. */
export interface OpenSessionResult {
  ok: boolean;
  action?: 'locate' | 'open';
  detail?: string;
  error?: string;
  fallback?: {
    type: 'copy-path' | 'copy-command';
    path?: string;
    command?: string;
  } | null;
  /**
   * Advisory "active elsewhere" signal: another process is currently holding
   * the session log open (e.g. the ChatGPT app writing a codex rollout), so
   * the session is in active use elsewhere and may not refresh in this view.
   */
  hint?: {
    pid: string;
    process: string | null;
  } | null;
}

/** Item of GET /api/{omp,claude-code}/sessions/:id/children */
export interface ChildAgentSummary {
  name: string;
  messageCount: number;
  toolCallCount: number;
  timestamp?: string | null;
  lastActivity?: string | null;
  file?: string | null;
  title?: string | null;
  agentType?: string | null;
  description?: string | null;
  [key: string]: unknown;
}

// ---------- Spawn map / tree ----------

/** Item of GET /api/spawn-map (openclaw spawn relationships) */
export interface SpawnLink {
  parentAgent: string;
  parentSession: string;
  toolCallId?: string;
  toolName: string;
  childAgent: string;
  childLabel: string | null;
  task: string;
  timestamp?: string;
  isExecSpawn?: boolean;
  [key: string]: unknown;
}

export interface SpawnTreeNode {
  id: string;
  children?: SpawnTreeNode[];
  [key: string]: unknown;
}

/** GET /api/spawn-tree/:sessionId */
export interface SpawnTreeResult {
  node: SpawnTreeNode | null;
  parent: SpawnTreeNode | null;
  totalSessions?: number;
  totalSpawnCalls?: number;
  matchedLinks?: number;
  [key: string]: unknown;
}

// ---------- Insights ----------

export interface ToolStat {
  name: string;
  calls: number;
  errors: number;
  errorRate: number;
  avgDurationMs: number | null;
}

export interface ErrorClusterExample {
  sessionId: string;
  toolName: string | null;
  snippet: string;
  messageId: string | null;
  timestamp: string | null;
}

export interface ErrorCluster {
  pattern: string;
  count: number;
  examples: ErrorClusterExample[];
}

export interface TrendPoint {
  date: string;
  sessions: number;
  errors: number;
  toolCalls: number;
  cost: number;
}

/** GET /api/insights */
export interface Insights {
  totalSessions: number;
  totalMessages: number;
  totalToolCalls: number;
  totalCost: number;
  errorRate: number;
  tokenUsage: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    reasoning?: number;
    totalTokens?: number;
    [key: string]: number | undefined;
  };
  toolStats: ToolStat[];
  errorClusters: ErrorCluster[];
  trend: TrendPoint[];
  [key: string]: unknown;
}

// ---------- Prompts ----------

export interface PromptEntry {
  text: string;
  timestamp: string | null;
}

export interface PromptSession {
  id: string;
  file: string;
  slug?: string | null;
  title?: string | null;
  timestamp: string;
  lastActivity: string;
  promptCount: number;
  prompts: PromptEntry[];
}

export interface PromptGroup {
  directory: string;
  promptCount: number;
  sessionCount: number;
  sessions: PromptSession[];
}

/** GET /api/prompts */
export interface PromptsData {
  platform: string;
  totalPrompts: number;
  totalSessions: number;
  groups: PromptGroup[];
}

export interface ClusterSuggestion {
  assessment?: string;
  issues?: string[];
  rationale?: string;
  rewrite?: string;
  [key: string]: unknown;
}

export interface PromptCluster {
  pattern: string;
  count: number;
  avgLength: number;
  topic?: string | null;
  directories: string[];
  sessionIds: string[];
  samples: string[];
  errorSamples?: string[];
  attribution?: {
    sampledSessions?: number;
    avgMessages?: number;
    avgToolCalls?: number;
    errorRate?: number;
    avgOutputTokens?: number;
    [key: string]: number | undefined;
  } | null;
  suggestion?: ClusterSuggestion | null;
  [key: string]: unknown;
}

export interface TopicStat {
  topic: string;
  clusters: number;
  prompts: number;
}

export interface WeeklyTrendPoint {
  week: string;
  total: number;
  topics: Record<string, number>;
}

/** GET /api/prompts/analyze */
export interface PromptAnalysis {
  platform: string;
  clusters: PromptCluster[];
  overall: string[];
  topics?: TopicStat[];
  weeklyTrend?: WeeklyTrendPoint[];
  totalClusters?: number;
  totalPrompts?: number;
  generatedAt?: string;
  persisted?: boolean;
  llmError?: string | null;
  [key: string]: unknown;
}

/** POST /api/prompts/rewrite */
export interface RewriteResult {
  rewrite: string;
  rationale: string | null;
  /** true when the CLI output could not be parsed as JSON and is passed through raw */
  raw?: boolean;
}

export interface HiddenPrompt {
  hash: string;
  preview: string;
  hiddenAt: string;
}

/** GET /api/prompts/hidden */
export interface HiddenPromptsData {
  hidden: HiddenPrompt[];
}

/** POST /api/prompts/hidden */
export interface HidePromptsResult {
  hash: string;
  hashes: string[];
  added: number;
  hidden: number;
}

// ---------- Tools audit ----------

export interface ToolAuditEntry {
  name: string;
  platforms: string[];
  calls: number;
  errors: number;
  errorRate: number;
  avgMs: number | null;
  lastUsed: string | null;
  sessions: number;
  [key: string]: unknown;
}

/** GET /api/tools/audit (204 → null: no persisted audit yet) */
export interface ToolsAudit {
  generatedAt: string;
  persisted: boolean;
  tools: ToolAuditEntry[];
  configuredUnused: { name: string; source?: string | null }[];
  [key: string]: unknown;
}

// ---------- Search ----------

export interface SearchMatch {
  role: string;
  snippet: string;
  timestamp: string | null;
  messageId?: string | null;
  source?: 'message' | 'reasoning' | 'tool_arguments' | 'command' | 'tool_result' | 'working_directory' | string;
  toolName?: string | null;
  matchedTerm?: string;
  score?: number;
  evidenceType?: 'mutation' | string;
  action?: string;
}

/** Item of GET /api/search */
export interface SearchResult {
  sessionId: string | null;
  childSessionId?: string;
  file: string;
  platform: string;
  matches: SearchMatch[];
  agent?: string;
  /** true → a Claude-cleaned history entry: display-only, not clickable */
  history?: boolean;
  project?: string;
  cwd?: string;
  originator?: string;
  agentRole?: string;
  agentNickname?: string;
  [key: string]: unknown;
}

// ---------- Library ----------

export type InstallTarget = 'claude' | 'codex' | 'omp';

export interface LibraryPrompt {
  name: string;
  description: string;
  tags: string[];
  content: string;
  createdAt: string;
  source?: string;
  installed: Record<InstallTarget, boolean>;
  [key: string]: unknown;
}

/** GET /api/library */
export interface LibraryData {
  prompts: LibraryPrompt[];
}

export interface LibraryUsageEntry {
  uses: number;
  avgMessages: number | null;
  errorRate: number | null;
  lastUsed: string | null;
}

/** GET /api/library/usage */
export interface LibraryUsageData {
  usage: Record<string, LibraryUsageEntry>;
}

/** POST /api/library/suggest-name */
export interface SuggestNameResult {
  name: string | null;
}

export interface FabricPattern {
  name: string;
  imported: boolean;
}

/** GET /api/library/fabric-patterns */
export interface FabricPatternsData {
  patterns: FabricPattern[];
}

/** POST /api/library/import-fabric */
export interface ImportFabricResult {
  imported: string[];
  skipped: string[];
  failed: string[];
}

export interface LibraryCommit {
  hash: string;
  date: string;
  message: string;
}

/** GET /api/library/:name/history */
export interface LibraryHistoryData {
  commits: LibraryCommit[];
}

/** GET /api/library/:name/history/:hash */
export interface LibraryHistoryEntry {
  content: string;
  description?: string | null;
  tags?: string[];
}

// ---------- Backup / misc ----------

/** GET /api/backup/status */
export interface BackupStatus {
  archiveDir: string;
  files: number;
  bytes: number;
  lastBackup: string | null;
}

/** POST /api/backup */
export interface BackupResult {
  copied: number;
  skipped: number;
  [key: string]: unknown;
}

/** GET /api/version */
export interface VersionInfo {
  bootId: string;
}

/** GET /api/otlp/:platform/:sessionId — OTLP/JSON export */
export interface OtlpExport {
  resourceSpans: unknown[];
}

// ---------- Context reconstruction ----------

/** One decomposed component of a reconstructed system prompt. */
export interface ContextPromptComponent {
  type: string; // 'builtin' | 'environment' | 'user-instructions' | 'base-instructions' | 'project-instructions' | 'dynamic-injection' | …
  label: string;
  present: boolean;
  content: string | null;
  source: string | null;
  note: string | null;
}

/** Reconstructed system prompt with decomposed components. */
export interface ContextSystemPrompt {
  source: string; // 'trajectory' | 'indexeddb' | 'reconstructed' | 'partial'
  content: string;
  components: ContextPromptComponent[];
}

/** Recoverable message history included in the reconstructed request. */
export interface ContextHistorySummary {
  total: number;
  turns: number;
  user: number;
  assistant: number;
  toolCall: number;
  toolResult: number;
  reasoning: number;
  other: number;
}

export interface ContextHistory {
  summary: ContextHistorySummary;
  included: boolean;
  items?: SessionMessage[];
  target?: SessionMessage | null;
  compaction?: {
    applied: boolean;
    timestamp: string | null;
    source: string;
  } | null;
}

/** Available tool definitions (only some platforms can recover these). */
export interface ContextTools {
  available: boolean;
  count: number;
  source: string | null;
  definitions: unknown[] | null;
}

/** Reconstruction metadata — transparent about confidence and gaps. */
export interface ContextMetadata {
  confidence: 'high' | 'medium' | 'low';
  reconstructedAt: string;
  sources: string[];
  missingItems: string[];
  note: string;
  platform: string;
}

/** GET /api/:platform/sessions/:sessionId/context?messageIndex=N */
export interface ContextSnapshot {
  platform: string;
  sessionId: string;
  messageIndex: number;
  targetMessageId: string | null;
  systemPrompt: ContextSystemPrompt;
  messages: ContextHistory;
  tools: ContextTools;
  metadata: ContextMetadata;
}

// ---------- Pet (desktop status companion, PRD §5.2) ----------

/** Canonical pet states, ranked per PRD §4.1 (waiting_input > error > working > thinking > done > idle). */
export type PetStateName = 'idle' | 'thinking' | 'working' | 'done' | 'waiting_input' | 'error';

/**
 * Top-1 agent state pushed by GET /api/pet/state (SSE event `state`, or the
 * `?once=1` JSON snapshot). Mirrors lib/pet-aggregator.js aggregatePetState().
 */
export interface PetState {
  state: PetStateName;
  /** platform id of the top-priority session, or null when idle */
  platform: Platform | null;
  sessionId: string | null;
  /** openclaw agent name when the session belongs to one, else null */
  agent: string | null;
  /** human-readable bubble text (zh) produced by deriveState() */
  bubble: string;
  /** epoch ms when this snapshot was computed */
  updatedAt: number;
  /** optional server-side platform label; absent on older builds (use PLATFORM_LABELS) */
  platformLabel?: string | null;
}

// ---------- Daily token usage ----------

export interface DailyUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number;
  sessions: number;
}

export interface DailyUsageDay {
  date: string;
  total: DailyUsageTotals;
  byPlatform: Record<string, DailyUsageTotals>;
}

/** GET /api/usage/daily — per-day total + per-application breakdown. */
export interface DailyUsage {
  generatedAt: number;
  days: number;
  /** Distinct transcripts in the selected window, including subagent transcripts. */
  totalSessions: number;
  platforms: string[];
  series: DailyUsageDay[];
}

// ---------- Eval loop (annotations / LLM-as-judge / regression set) ----------

/** Manual annotation for one session (PUT /api/evals/annotation). */
export interface EvalAnnotation {
  thumb: 'up' | 'down' | null;
  note: string;
  updatedAt: string;
}

/** LLM-as-judge result — same shape as the rule-based AgentHealthScore. */
export interface EvalJudgement {
  overall: number;
  dimensions: {
    completion: number;
    efficiency: number;
    toolQuality: number;
    errorResilience: number;
  };
  summary: string;
  issues: string[];
  model: string;
  backend: string;
  contentHash: string;
  judgedAt: string;
  /** Audit trail: the exact transcript the judge received. */
  transcript?: string | null;
  /** The model's thinking, when the endpoint exposes it. */
  reasoning?: string | null;
}

/**
 * One judge attempt in a session's history (newest first). Successful runs
 * carry the score shape without the transcript/reasoning audit bulk (which
 * stays only on the latest judgement); parse failures carry the raw model
 * output instead.
 */
export type EvalHistoryEntry =
  | (Omit<EvalJudgement, 'transcript' | 'reasoning'> & { ok: true })
  | {
      ok: false;
      /** Raw model output that failed to parse into the score shape. */
      raw: string;
      model: string;
      backend: string;
      contentHash: string;
      judgedAt: string;
    };

/** One curated bad case in the regression set. */
export interface RegressionCase {
  id: string;
  platform: string;
  sessionId: string;
  source: string;
  tags: string[];
  note: string;
  createdAt: string;
}

/** GET /api/evals — the whole eval store. */
export interface EvalStoreData {
  annotations: Record<string, EvalAnnotation>;
  judgements: Record<string, EvalJudgement>;
  /** Per-session judge attempts, newest first. Omitted by older servers. */
  history?: Record<string, EvalHistoryEntry[]>;
  regression: RegressionCase[];
}
