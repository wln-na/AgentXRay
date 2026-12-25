export type SessionStatusKind = 'working' | 'needs_follow_up' | 'done' | 'idle';
export interface FilterableSession {
  id: string;
  cwd?: string | null;
  title?: string | null;
  timestamp?: string | null;
  lastActivity?: string | null;
  firstUserMessage?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  projectPath?: string | null;
  slug?: string | null;
  file?: string;
  userCount?: number;
  assistantCount?: number;
  archived?: boolean;
  lastRole?: string | null;
  lastTurnOutcome?: string | null;
}
export interface SessionProject {
  key: string;
  name: string;
  path: string | null;
}
export interface SessionProjectOption extends SessionProject {
  count: number;
  label: string;
  duplicateName: boolean;
}
export interface SessionListQuery {
  project?: string;
  status?: SessionStatusKind | null;
  year?: string;
  month?: string;
  q?: string;
  ids?: string;
  time_zone?: string;
}
export interface SessionListFilters {
  total: number;
  projectTotal: number;
  projects: SessionProjectOption[];
  years: string[];
  months: string[];
  statuses: Record<SessionStatusKind, number> & { total: number };
}
export const ALL_PROJECTS: 'all-projects';
export const ALL_PERIODS: 'all';
export const UNKNOWN_YEAR: 'unknown-year';
export const UNKNOWN_MONTH: 'unknown-month';
export const ACTIVE_WINDOW_MS: number;
export const IDLE_AFTER_MS: number;
export function sessionProjectInfo(session: FilterableSession, platform: string): SessionProject;
export function projectOptions(sessions: readonly FilterableSession[], platform: string): SessionProjectOption[];
export function sessionPeriodValue(session: FilterableSession, timeZone?: string): { year: string; month: string };
export function sessionStatusKind(session: FilterableSession, now?: number): SessionStatusKind;
export function statusKindOfFacts(
  facts: {
    lastActivityAt: number | null;
    startedAt: number | null;
    archived: boolean;
    userCount: number;
    assistantCount: number;
    lastRole: string | null;
    lastTurnOutcome: string | null;
  },
  now?: number
): SessionStatusKind;
export function sessionMatchesQuery(session: FilterableSession, query: string, platformLabel?: string): boolean;
export function filterSessionList<T extends FilterableSession>(
  sessions: readonly T[],
  platform: string,
  query?: SessionListQuery,
  now?: number,
  platformLabel?: string
): { sessions: T[]; filters: SessionListFilters };
