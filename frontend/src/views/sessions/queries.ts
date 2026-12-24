// Shared TanStack Query option builders for the sessions view. CmdkDialog
// reuses these with queryClient.fetchQuery so jump-to-session shares the cache.

import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import type { DirSettings, SessionListRequest } from '@/api/client';
import { getSessionDetail, getSessions } from '@/api/client';
import type { Platform, SessionDetail, SessionSummary, SessionsPage } from '@/api/types';
import { mergeSessionDetailPages } from '@/lib/mergeDetail';
import { dirForPlatform, useAppStore, useSessionViewSelectors } from '@/store';
import { ALL_PERIODS, ALL_PROJECTS, type SessionScope } from './navigationScope';
import { sessionQueryKey } from './sessionQueryKey';

// Existing importers (SessionsView, views/trace/childAgents) keep importing the
// merge from here; the implementation moved to lib/ so the SSE tail and the
// node tests share it.
export { mergeSessionDetailPages };

export interface ListScope {
  platform: Platform;
  agent: string;
  includeArchived: boolean;
  settings: DirSettings;
  /** Page size; the sidebar loads the first page lazily and appends older pages. */
  limit?: number;
  before?: string | null;
}

export function sessionsListOptions(scope: ListScope) {
  const { platform, agent, includeArchived, settings, limit, before, ...filters } = scope;
  const dir = dirForPlatform(settings, platform) || undefined;
  return {
    // Prefix ['sessions', platform] per contract; agent/includeArchived affect the result set.
    queryKey: ['sessions', platform, agent, includeArchived, dir] as const,
    // One cursor page (see SessionsPage). The sidebar keeps the accumulated list
    // in local state and appends `before` pages to it.
    queryFn: (): Promise<SessionsPage> =>
      getSessions(platform, {
        ...filters,
        agent: agent || undefined,
        includeArchived,
        dir: dirForPlatform(settings, platform) || undefined,
        limit,
        before,
      }),
    enabled: platform !== 'openclaw' || !!agent,
  };
}

export function useSessionsList() {
  const { platform, agent } = useSessionViewSelectors();
  const includeArchived = useAppStore((s) => s.includeArchived);
  const settings = useAppStore((s) => s.settings);
  const autoRefresh = useAppStore((s) => s.autoRefresh);
  return useQuery({
    ...sessionsListOptions({ platform, agent, includeArchived, settings }),
    // Legacy restartRefreshLoop: poll the list every 5s while auto-refresh is on
    refetchInterval: autoRefresh ? 5000 : false,
  });
}

/** Reuse the sidebar's exact scope and all loaded pages, including older selections. */
export function useSessionSummaries(): { data: SessionSummary[]; isLoading: boolean } {
  const query = useSessionsInfinite();
  return {
    data: query.data?.pages.flatMap((page) => page.sessions) ?? EMPTY_SUMMARIES,
    isLoading: query.isLoading,
  };
}

const EMPTY_SUMMARIES: SessionSummary[] = [];

/**
 * Sidebar session list with cursor pagination: the first (newest) page plus
 * "load older" pages appended via `page.nextBefore`.
 *
 * Uses its own key (trailing `'infinite'`) because a single key cannot be shared
 * between `useQuery` and `useInfiniteQuery`: the cached shapes differ
 * (`SessionsPage` vs `{ pages, pageParams }`) and the two observers would
 * overwrite each other. The key still shares the
 * `['sessions', platform, agent, includeArchived]` prefix, so a prefix
 * invalidation reaches both caches.
 */
export function sessionScopeRequest(scope: SessionScope): SessionListRequest {
  return {
    project: scope.project === ALL_PROJECTS ? undefined : scope.project,
    status: scope.status || undefined,
    year: scope.year === ALL_PERIODS ? undefined : scope.year,
    month: scope.month === ALL_PERIODS ? undefined : scope.month,
    time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

export function sessionsInfiniteOptions(scope: ListScope, filters: SessionListRequest = {}) {
  const { platform, agent, includeArchived, settings } = scope;
  const dir = dirForPlatform(settings, platform) || undefined;
  return {
    // Keep the existing prefix for invalidation, with a separate cache for each
    // directory and complete filter combination. A new scope starts at page 1.
    queryKey: ['sessions', platform, agent, includeArchived, 'infinite', dir, filters] as const,
    queryFn: ({ pageParam, signal }: { pageParam: string | null; signal: AbortSignal }) =>
      getSessions(platform, {
        ...filters,
        agent: agent || undefined,
        includeArchived,
        dir,
        limit: scope.limit,
        before: pageParam ?? undefined,
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: SessionsPage) => lastPage.page.nextBefore ?? undefined,
    enabled: platform !== 'openclaw' || !!agent,
  };
}

export function useSessionsInfinite() {
  const { platform, agent } = useSessionViewSelectors();
  const includeArchived = useAppStore((s) => s.includeArchived);
  const settings = useAppStore((s) => s.settings);
  const autoRefresh = useAppStore((s) => s.autoRefresh);
  const scope = useAppStore((s) => s.sessionScope);
  const searchTerm = useAppStore((s) => s.searchTerm);
  const searchMatchedIds = useAppStore((s) => s.searchMatchedIds);
  return useInfiniteQuery({
    ...sessionsInfiniteOptions(
      { platform, agent, includeArchived, settings },
      {
        ...sessionScopeRequest(scope),
        q: searchMatchedIds === null ? searchTerm.trim() || undefined : undefined,
        ids: searchMatchedIds === null ? undefined : JSON.stringify(searchMatchedIds),
      }
    ),
    refetchInterval: autoRefresh ? 5000 : false,
  });
}

export function sessionDetailOptions(scope: {
  platform: Platform;
  sessionId: string;
  agent: string;
  settings: DirSettings;
}) {
  const { platform, sessionId, agent, settings } = scope;
  return {
    queryKey: sessionQueryKey(platform, sessionId, agent, dirForPlatform(settings, platform)),
    queryFn: (): Promise<SessionDetail> =>
      getSessionDetail(platform, sessionId, {
        agent: agent || undefined,
        dir: dirForPlatform(settings, platform) || undefined,
        limit: 60,
      }),
    enabled: !!sessionId,
  };
}

/** Parent-session detail (summary always shows the parent, even while viewing a child). */
export function useSessionDetail() {
  const { platform, sessionId, agent, settings } = useSessionViewSelectors();
  const autoRefresh = useAppStore((s) => s.autoRefresh);
  const queryClient = useQueryClient();
  const queryKey = sessionQueryKey(platform, sessionId, agent, dirForPlatform(settings, platform));
  return useQuery({
    ...sessionDetailOptions({ platform, sessionId, agent, settings }),
    queryKey,
    queryFn: async () => {
      const next = await getSessionDetail(platform, sessionId, {
        agent: agent || undefined,
        dir: dirForPlatform(settings, platform) || undefined,
        limit: 60,
      });
      // Always merge against the LIVE cache, never the snapshot captured when
      // this query was created. A session switch used to merge a new platform's
      // transcript into the previous platform's cached one, and a page fetched
      // for the new session into an old snapshot — both corrupt the cache
      // permanently, because the merge result gets stored under the new key.
      return mergeSessionDetailPages(queryClient.getQueryData<SessionDetail>(queryKey), next, platform);
    },
    // Poll alongside the SSE tail while auto-refresh is on: the transcript
    // self-heals (re-syncs full state, replaces the cache) even if the
    // EventSource drops, the tab is background-throttled, or a session file
    // is rewritten rather than appended. The SSE remains the low-latency
    // path; the poll is the reconciliation path (backend parse is ~30-150ms
    // even for multi-MB rollouts).
    refetchInterval: autoRefresh ? 5000 : false,
  });
}
