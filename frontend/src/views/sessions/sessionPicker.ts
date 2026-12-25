import type { Platform, SessionSummary } from '@/api/types';
import { PLATFORM_LABELS } from '@/api/types';
import { ALL_PERIODS, ALL_PROJECTS, sessionPeriodValue, sessionProjectInfo } from './navigationScope';
import { type SessionStatusKind, sessionStatusOf } from './sessionStatus';

export interface SessionPickerItem {
  platform: Platform;
  agent: string | null;
  session: SessionSummary;
}

export type SessionPickerFilter = 'all' | Platform;

export interface SessionPickerScope {
  project: string;
  status: SessionStatusKind | null;
  year: string;
  month: string;
}

export const DEFAULT_SESSION_PICKER_SCOPE: SessionPickerScope = {
  project: ALL_PROJECTS,
  status: null,
  year: ALL_PERIODS,
  month: ALL_PERIODS,
};

const SESSION_ID_QUERY_PREFIX = /^(?:id|session(?:\s+id)?)\s*[:：]\s*(.+)$/i;
const UUID_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function normalizeSessionPickerQuery(query: string): string {
  const trimmed = query.trim();
  const explicitId = trimmed.match(SESSION_ID_QUERY_PREFIX);
  return (explicitId?.[1] || trimmed).trim().toLowerCase();
}

export function sessionPickerExactIdQuery(query: string): string | null {
  const trimmed = query.trim();
  const explicitId = trimmed.match(SESSION_ID_QUERY_PREFIX);
  const candidate = (explicitId?.[1] || trimmed).trim();
  if (!candidate) return null;
  return explicitId || UUID_SESSION_ID.test(candidate) ? candidate.toLowerCase() : null;
}

export function sessionPickerKey(item: SessionPickerItem): string {
  return `${item.platform}:${item.agent || ''}:${item.session.id}`;
}

export function sessionPickerTitle(item: SessionPickerItem): string {
  return item.session.title?.trim() || item.session.firstUserMessage?.trim() || item.session.cwd || item.session.id;
}

export function sessionPickerTime(item: SessionPickerItem): number {
  const value = item.session.lastActivity || item.session.timestamp;
  const time = value ? new Date(value).getTime() : 0;
  return Number.isNaN(time) ? 0 : time;
}

export function sessionPickerSearchText(item: SessionPickerItem): string {
  const session = item.session;
  return [
    sessionPickerTitle(item),
    session.cwd,
    session.id,
    session.slug,
    session.file,
    PLATFORM_LABELS[item.platform],
    item.agent,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

export function sessionPickerProjectKey(item: SessionPickerItem): string {
  return `${item.platform}:${sessionProjectInfo(item.session, item.platform).key}`;
}

export function sessionPickerProjectInfo(item: SessionPickerItem) {
  return sessionProjectInfo(item.session, item.platform);
}

export function sessionPickerStatus(item: SessionPickerItem, now: number = Date.now()): SessionStatusKind {
  return sessionStatusOf(item.session, now).kind;
}

function matchesScope(item: SessionPickerItem, scope: SessionPickerScope, now: number): boolean {
  if (scope.project !== ALL_PROJECTS && sessionPickerProjectKey(item) !== scope.project) return false;
  const period = sessionPeriodValue(item.session);
  if (scope.year !== ALL_PERIODS && period.year !== scope.year) return false;
  if (scope.month !== ALL_PERIODS && period.month !== scope.month) return false;
  return scope.status === null || sessionPickerStatus(item, now) === scope.status;
}

export function filterSessionPickerItems(
  items: readonly SessionPickerItem[],
  platform: SessionPickerFilter,
  query: string,
  scope: SessionPickerScope = DEFAULT_SESSION_PICKER_SCOPE,
  now: number = Date.now()
): SessionPickerItem[] {
  const exactId = sessionPickerExactIdQuery(query);
  const keywords = normalizeSessionPickerQuery(query).split(/\s+/).filter(Boolean);
  return items
    .filter((item) => platform === 'all' || item.platform === platform)
    .filter((item) => {
      if (exactId) return item.session.id.trim().toLowerCase() === exactId;
      if (!keywords.length) return true;
      const haystack = sessionPickerSearchText(item);
      return keywords.every((keyword) => haystack.includes(keyword));
    })
    .filter((item) => matchesScope(item, scope, now))
    .sort((a, b) => {
      const recency = sessionPickerTime(b) - sessionPickerTime(a);
      if (recency !== 0) return recency;
      return sessionPickerTitle(a).localeCompare(sessionPickerTitle(b));
    });
}

export function countSessionPickerStatuses(
  items: readonly SessionPickerItem[],
  platform: SessionPickerFilter,
  query: string,
  scope: SessionPickerScope,
  now: number = Date.now()
): Record<SessionStatusKind, number> & { total: number } {
  const baseScope = { ...scope, status: null };
  const counts = { working: 0, needs_follow_up: 0, done: 0, idle: 0, total: 0 };
  for (const item of filterSessionPickerItems(items, platform, query, baseScope, now)) {
    counts[sessionPickerStatus(item, now)] += 1;
    counts.total += 1;
  }
  return counts;
}

export function sessionPickerProjectOptions(items: readonly SessionPickerItem[], platform: SessionPickerFilter) {
  const projects = new Map<string, ReturnType<typeof sessionPickerProjectInfo> & { key: string; count: number }>();
  for (const item of items) {
    if (platform !== 'all' && item.platform !== platform) continue;
    const key = sessionPickerProjectKey(item);
    const project = sessionPickerProjectInfo(item);
    const previous = projects.get(key);
    projects.set(key, previous ? { ...previous, count: previous.count + 1 } : { ...project, key, count: 1 });
  }
  return [...projects.values()].sort((a, b) => {
    if (a.key.endsWith(':unassigned-project')) return 1;
    if (b.key.endsWith(':unassigned-project')) return -1;
    return a.name.localeCompare(b.name, 'zh-CN') || a.path?.localeCompare(b.path || '', 'zh-CN') || 0;
  });
}

export function sessionPickerPeriodOptions(
  items: readonly SessionPickerItem[],
  platform: SessionPickerFilter,
  project: string
) {
  const scoped = items.filter(
    (item) =>
      (platform === 'all' || item.platform === platform) &&
      (project === ALL_PROJECTS || sessionPickerProjectKey(item) === project)
  );
  const years = [...new Set(scoped.map((item) => sessionPeriodValue(item.session).year))].sort((a, b) => {
    if (a.startsWith('unknown-')) return 1;
    if (b.startsWith('unknown-')) return -1;
    return Number(b) - Number(a);
  });
  const months = [...new Set(scoped.map((item) => sessionPeriodValue(item.session).month))].sort((a, b) => {
    if (a.startsWith('unknown-')) return 1;
    if (b.startsWith('unknown-')) return -1;
    return Number(b) - Number(a);
  });
  return { years, months };
}

export function countSessionPickerItems(items: readonly SessionPickerItem[]): Record<Platform, number> {
  const counts = {} as Record<Platform, number>;
  for (const item of items) counts[item.platform] = (counts[item.platform] || 0) + 1;
  return counts;
}
