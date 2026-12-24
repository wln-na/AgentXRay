import type { SessionSummary } from '@/api/types';
import {
  ALL_PERIODS,
  ALL_PROJECTS,
  sessionPeriodValue,
  sessionProjectInfo,
  projectOptions as sharedProjectOptions,
} from '../../../../lib/session-list-filter.mjs';
import { type SessionStatusKind, sessionStatusOf } from './sessionStatus';

export {
  ALL_PERIODS,
  ALL_PROJECTS,
  sessionPeriodValue,
  sessionProjectInfo,
  UNKNOWN_MONTH,
  UNKNOWN_YEAR,
} from '../../../../lib/session-list-filter.mjs';

export function projectOptions(sessions: readonly SessionSummary[], platform: string) {
  return sharedProjectOptions(sessions, platform).map((project) => ({ ...project, label: project.name }));
}

export interface SessionScope {
  project: string;
  status: SessionStatusKind | null;
  year: string;
  month: string;
}

export const DEFAULT_SESSION_SCOPE: SessionScope = {
  project: ALL_PROJECTS,
  status: null,
  year: ALL_PERIODS,
  month: ALL_PERIODS,
};

/** Always match stable project identity, never the displayed directory basename. */
export function filterSessionScope(
  sessions: readonly SessionSummary[],
  platform: string,
  scope: SessionScope,
  now: number
): SessionSummary[] {
  return sessions.filter((session) => {
    if (scope.project !== ALL_PROJECTS && sessionProjectInfo(session, platform).key !== scope.project) return false;
    const period = sessionPeriodValue(session);
    if (scope.year !== ALL_PERIODS && period.year !== scope.year) return false;
    if (scope.month !== ALL_PERIODS && period.month !== scope.month) return false;
    return scope.status === null || sessionStatusOf(session, now).kind === scope.status;
  });
}

/** A response may only update the navigation that issued it. */
export function sessionSearchScopeKey(platform: string, agent: string, scope: SessionScope, query: string): string {
  return JSON.stringify([platform, agent, scope.project, scope.status, scope.year, scope.month, query.trim()]);
}
