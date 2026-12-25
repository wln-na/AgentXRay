import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { FederationDetail, FederationTarget } from '@/api/federation';
import { federationUrl, getFederationDetail, getFederationSources, targetParams } from '@/api/federation';
import { DEMO } from '@/demo/flag';
import { useAppStore } from '@/store';
import { mergeDetail, messageKey, reconcileHistory, targetKey } from './model';

export const sourcesKey = ['federation', 'sources'] as const;
export const sourcesRevisionKey = ['federation', 'sources-revision'] as const;
export function useFederationSources() {
  return useQuery({ queryKey: sourcesKey, queryFn: ({ signal }) => getFederationSources(signal), staleTime: 15_000 });
}

/** Transcript cache lives only in React Query memory and is removed on unmount. */
export function useFederationReader(target: FederationTarget) {
  const autoRefresh = useAppStore((state) => state.autoRefresh);
  const client = useQueryClient();
  const identity = targetKey(target);
  const key = ['federation', 'detail', identity];
  const query = useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const initial = client.getQueryData<FederationDetail>(key);
      const refreshed = await reconcileHistory(
        initial,
        (before) => getFederationDetail(target, before, signal),
        signal
      );
      const latest = client.getQueryData<FederationDetail>(key);
      // An older-history request can finish while reconciliation is in flight.
      // Retain that newly expanded prefix rather than overwriting it with the snapshot.
      return latest &&
        latest !== initial &&
        refreshed.messages.some((message) =>
          latest.messages.some((existing) => messageKey(existing) === messageKey(message))
        )
        ? mergeDetail(latest, refreshed)
        : refreshed;
    },
    refetchInterval: DEMO || !autoRefresh ? false : 10_000,
    refetchOnWindowFocus: autoRefresh,
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  const [streamStatus, setStreamStatus] = useState(DEMO ? '演示数据' : '正在连接实时更新');
  const [olderBusy, setOlderBusy] = useState(false);
  const [olderError, setOlderError] = useState('');
  const olderController = useRef<AbortController | null>(null);
  useEffect(() => {
    if (DEMO) return;
    if (!autoRefresh) {
      setStreamStatus('自动更新已暂停');
      return;
    }
    setStreamStatus('正在连接实时更新');
    const es = new EventSource(federationUrl('watch', targetParams(target)));
    let disposed = false;
    const reconcile = () => {
      if (!disposed) void client.invalidateQueries({ queryKey: key }, { cancelRefetch: false });
    };
    es.addEventListener('connected', () => {
      if (disposed) return;
      setStreamStatus('实时连接 · 每 10 秒核对消息');
      reconcile();
    });
    // Fetch authoritative pages, including every missed range, instead of blindly
    // appending an SSE tail that might hide a gap after a disconnect.
    es.addEventListener('newMessages', reconcile);
    es.addEventListener('error', () => {
      if (!disposed) setStreamStatus('实时连接中断，继续定时核对');
      reconcile();
    });
    return () => {
      disposed = true;
      es.close();
    };
  }, [identity, client, autoRefresh]);
  useEffect(
    () => () => {
      olderController.current?.abort();
      void client.cancelQueries({ queryKey: ['federation', 'detail', identity] });
    },
    [identity, client]
  );
  const loadOlder = async () => {
    const before = query.data?.messagePage?.nextBefore;
    if (before == null || olderBusy || query.isFetching) return;
    const controller = new AbortController();
    olderController.current = controller;
    setOlderBusy(true);
    setOlderError('');
    try {
      const page = await getFederationDetail(target, before, controller.signal);
      if (controller.signal.aborted) return;
      client.setQueryData<FederationDetail>(key, (current) => (current ? mergeDetail(current, page, true) : page));
    } catch (error) {
      if (!controller.signal.aborted) setOlderError(error instanceof Error ? error.message : String(error));
    } finally {
      if (!controller.signal.aborted) setOlderBusy(false);
    }
  };
  return { ...query, streamStatus, loadOlder, olderBusy, olderError };
}
