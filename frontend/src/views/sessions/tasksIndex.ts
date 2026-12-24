// Cross-session task triage data.
//
// Deliberately read-only on the server (GET /api/tasks/index): the index is built
// from the persisted analysis cache, so opening the app never triggers a model
// call. Sessions without a cache entry simply do not appear here.

import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { getTasksIndex } from '@/api/client';
import type { Platform, SessionTaskSummary } from '@/api/types';

export type TaskSummaryMap = ReadonlyMap<string, SessionTaskSummary>;
export type TasksIndexKey = readonly ['tasks-index', boolean];

const EMPTY: TaskSummaryMap = new Map();

export function taskKey(platform: Platform, sessionId: string): string {
  return `${platform}\0${sessionId}`;
}

/**
 * Query key for one variant of the index. Normalising to a boolean keeps the
 * default (`undefined`) and explicit `false` on the same cache entry.
 */
export function tasksIndexKey(includeEmpty?: boolean): TasksIndexKey {
  return ['tasks-index', includeEmpty === true];
}

export function tasksIndexOptions(includeEmpty = false) {
  return {
    queryKey: tasksIndexKey(includeEmpty),
    queryFn: () => getTasksIndex(includeEmpty),
    // The cache only changes when the task panel runs an analysis, which
    // invalidates the ['tasks-index'] prefix explicitly; polling adds nothing.
    staleTime: 30_000,
  };
}

export function useTasksIndex(includeEmpty = false): {
  byKey: TaskSummaryMap;
  hasData: boolean;
  isLoading: boolean;
  isFetching: boolean;
  error: Error | null;
  refetch: () => void;
} {
  const query = useQuery(tasksIndexOptions(includeEmpty));
  const [lastFailure, setLastFailure] = useState<{ includeEmpty: boolean; error: Error } | null>(null);
  // A retry without cached data clears Query's error before it settles. Keep
  // the last failure visible during that request, scoped to the same filter.
  useEffect(() => {
    if (query.error) setLastFailure({ includeEmpty, error: query.error });
    else if (!query.isFetching) setLastFailure(null);
  }, [includeEmpty, query.error, query.isFetching]);
  const error =
    query.error || (query.isFetching && lastFailure?.includeEmpty === includeEmpty ? lastFailure.error : null);
  const byKey = query.data ? new Map(query.data.sessions.map((s) => [taskKey(s.platform, s.sessionId), s])) : EMPTY;
  return {
    byKey,
    hasData: query.data !== undefined,
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error,
    refetch: () => void query.refetch(),
  };
}

/** Cached triage entry for one session, or undefined when never analyzed. */
export function useSessionTaskSummary(platform: Platform, sessionId: string): SessionTaskSummary | undefined {
  const { byKey } = useTasksIndex();
  return sessionId ? byKey.get(taskKey(platform, sessionId)) : undefined;
}
