import type { SessionSummary } from '@/api/types';
import { sessionProjectInfo } from './navigationScope';

export const DEFAULT_PROJECT_LIMIT = 5;

export interface SessionGroup {
  key: string;
  name: string;
  path: string | null;
  sessions: SessionSummary[];
}

export type SessionListRow =
  | { kind: 'group'; key: string; group: SessionGroup; collapsed: boolean }
  | { kind: 'session'; key: string; group: SessionGroup; session: SessionSummary }
  | { kind: 'more'; key: string; group: SessionGroup; remaining: number };

export interface SessionGroupState {
  scopeKey: string | null;
  searchKey: string;
  revealedSelection: string | null;
  selectedId: string;
  collapsed: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
}

/** Keep the API/search order, using the same full identity as the project selector. */
export function groupSessions(sessions: readonly SessionSummary[], platform: string): SessionGroup[] {
  const groups = new Map<string, SessionGroup>();
  for (const session of sessions) {
    const project = sessionProjectInfo(session, platform);
    let group = groups.get(project.key);
    if (!group) {
      group = { ...project, sessions: [] };
      groups.set(project.key, group);
    }
    group.sessions.push(session);
  }
  return [...groups.values()];
}

export function initialGroupState(): SessionGroupState {
  return {
    scopeKey: null,
    searchKey: '',
    revealedSelection: null,
    selectedId: '',
    collapsed: new Set(),
    expanded: new Set(),
  };
}

/** Reveal only on a new selection/search/scope, never on polling or manual collapse. */
export function syncGroupState(
  state: SessionGroupState,
  groups: readonly SessionGroup[],
  selectedId: string,
  scopeKey: string,
  searchKey: string
): SessionGroupState {
  let next = state.scopeKey === scopeKey ? state : { ...initialGroupState(), scopeKey };
  if (next.searchKey !== searchKey) {
    next = { ...next, searchKey, collapsed: new Set() };
  }
  const selectedGroup = selectedId
    ? groups.find((group) => group.sessions.some((session) => session.id === selectedId))
    : undefined;
  // A jump may arrive before its page. Wait until the selected row is available.
  const selection = selectedGroup
    ? JSON.stringify([selectedGroup.key, selectedId])
    : next.selectedId === selectedId
      ? next.revealedSelection
      : null;
  if (next.revealedSelection !== selection) {
    const collapsed = new Set(next.collapsed);
    const expanded = new Set(next.expanded);
    if (selectedGroup) {
      collapsed.delete(selectedGroup.key);
      if (selectedGroup.sessions.findIndex((session) => session.id === selectedId) >= DEFAULT_PROJECT_LIMIT) {
        expanded.add(selectedGroup.key);
      }
    }
    next = { ...next, revealedSelection: selection, collapsed, expanded };
  }
  if (next.selectedId !== selectedId) next = { ...next, selectedId };
  // Polling may insert newer rows ahead of the selected one. Expand its cap,
  // while leaving an explicitly collapsed folder untouched.
  if (
    selectedGroup &&
    !next.collapsed.has(selectedGroup.key) &&
    !next.expanded.has(selectedGroup.key) &&
    selectedGroup.sessions.findIndex((session) => session.id === selectedId) >= DEFAULT_PROJECT_LIMIT
  ) {
    next = expandGroup(next, selectedGroup.key);
  }
  return next;
}

export function toggleGroup(state: SessionGroupState, key: string): SessionGroupState {
  const collapsed = new Set(state.collapsed);
  if (collapsed.has(key)) collapsed.delete(key);
  else collapsed.add(key);
  return { ...state, collapsed };
}

export function expandGroup(state: SessionGroupState, key: string): SessionGroupState {
  return { ...state, expanded: new Set([...state.expanded, key]) };
}

export function flattenSessionGroups(
  groups: readonly SessionGroup[],
  state: SessionGroupState,
  searching: boolean
): SessionListRow[] {
  const rows: SessionListRow[] = [];
  for (const group of groups) {
    const collapsed = state.collapsed.has(group.key);
    rows.push({ kind: 'group', key: JSON.stringify(['group', group.key]), group, collapsed });
    if (collapsed) continue;
    const visible =
      searching || state.expanded.has(group.key) ? group.sessions : group.sessions.slice(0, DEFAULT_PROJECT_LIMIT);
    for (const session of visible) {
      rows.push({ kind: 'session', key: JSON.stringify(['session', group.key, session.id]), group, session });
    }
    if (visible.length < group.sessions.length) {
      rows.push({
        kind: 'more',
        key: JSON.stringify(['more', group.key]),
        group,
        remaining: group.sessions.length - visible.length,
      });
    }
  }
  return rows;
}

/** Return a flattened index, skipping headers, collapsed children and more buttons. */
export function nextSessionRow(
  rows: readonly SessionListRow[],
  currentId: string,
  key: 'ArrowDown' | 'ArrowUp'
): number {
  const indexes = rows.flatMap((row, index) => (row.kind === 'session' ? [index] : []));
  if (!indexes.length) return -1;
  const current = indexes.findIndex((index) => {
    const row = rows[index];
    return row.kind === 'session' && row.session.id === currentId;
  });
  if (current < 0) return indexes[0];
  const next = Math.max(0, Math.min(indexes.length - 1, current + (key === 'ArrowDown' ? 1 : -1)));
  return indexes[next];
}

export function compactSessionAge(at: number | null, now: number): string {
  if (at === null || !Number.isFinite(at)) return '时间未知';
  const age = Math.max(0, now - at);
  if (age < 60_000) return '刚刚';
  if (age < 3_600_000) return `${Math.floor(age / 60_000)}分钟`;
  if (age < 86_400_000) return `${Math.floor(age / 3_600_000)}小时`;
  if (age < 30 * 86_400_000) return `${Math.floor(age / 86_400_000)}天`;
  if (age < 365 * 86_400_000) return `${Math.floor(age / (30 * 86_400_000))}个月`;
  return `${Math.floor(age / (365 * 86_400_000))}年`;
}

export interface SessionSelectionState {
  scopeKey: string;
  selectedId: string;
  pendingId: string | null;
  requestedCursors: ReadonlySet<string>;
  failed: boolean;
}

interface SessionSelectionInput {
  scopeKey: string;
  selectedId: string;
  loaded: readonly Pick<SessionSummary, 'id'>[];
  visible: readonly Pick<SessionSummary, 'id'>[];
  ready: boolean;
  error: boolean;
  fetching: boolean;
  hasNextPage: boolean;
  nextCursor: string | null;
}

type SessionSelectionAction = { kind: 'wait' } | { kind: 'load' } | { kind: 'select'; id: string };

/**
 * A changed ID is an explicit navigation intent, even alongside a scope change.
 * An unchanged ID carried into different filters is not a request to scan them.
 * Remember issued cursors before the effect calls fetchNextPage: query flags can
 * lag an effect replay, and a server returning the same cursor must not loop.
 */
export function reconcileSessionSelection(
  previous: SessionSelectionState | null,
  input: SessionSelectionInput
): { state: SessionSelectionState; action: SessionSelectionAction } {
  const changedId = !previous || previous.selectedId !== input.selectedId;
  let state: SessionSelectionState =
    !previous || changedId || previous.scopeKey !== input.scopeKey
      ? {
          scopeKey: input.scopeKey,
          selectedId: input.selectedId,
          pendingId: changedId && input.selectedId ? input.selectedId : null,
          requestedCursors: new Set(),
          failed: false,
        }
      : previous;
  const wait = (): { state: SessionSelectionState; action: SessionSelectionAction } => ({
    state,
    action: { kind: 'wait' },
  });
  if (input.error) {
    state = { ...state, failed: true };
    return wait();
  }
  if (!input.ready || input.fetching) return wait();
  if (state.failed) state = { ...state, failed: false, requestedCursors: new Set() };
  if (input.visible.some((session) => session.id === input.selectedId)) {
    state = { ...state, pendingId: null };
    return wait();
  }
  // A loaded ID hidden by the active filters cannot be found on a later page.
  if (state.pendingId && !input.loaded.some((session) => session.id === input.selectedId) && input.hasNextPage) {
    if (!input.nextCursor || state.requestedCursors.has(input.nextCursor)) return wait();
    state = { ...state, requestedCursors: new Set([...state.requestedCursors, input.nextCursor]) };
    return { state, action: { kind: 'load' } };
  }
  const id = input.visible[0]?.id || '';
  state = { ...state, selectedId: id, pendingId: null };
  return { state, action: id === input.selectedId ? { kind: 'wait' } : { kind: 'select', id } };
}
