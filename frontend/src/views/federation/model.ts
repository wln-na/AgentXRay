import type {
  FederationDetail,
  FederationItem,
  FederationScope,
  FederationSearchItem,
  FederationSource,
  FederationTarget,
} from '@/api/federation';
import type { SessionMessage, SessionSummary } from '@/api/types';
import { sessionProjectInfo } from '@/views/sessions/navigationScope';

export function normalizeSources(ids: string[]): string {
  if (ids.includes('all')) return 'all';
  return [...new Set(ids.filter(Boolean))].sort().join(',') || 'local';
}
export function sourceLabel(source: string, sources: FederationSource[]): string {
  if (source === 'all') return '全部服务器';
  const ids = source.split(',');
  if (ids.length > 1) return `${ids.length} 台服务器`;
  if (source === 'local') return '本机';
  return sources.find((item) => item.id === source)?.name || source;
}
export function groupSourceSessions(items: Array<FederationItem | FederationSearchItem>) {
  const groups = new Map<
    string,
    { key: string; name: string; path: string; sourceName: string; items: typeof items }
  >();
  for (const item of items) {
    const session = 'session' in item ? item.session : item;
    const project = sessionProjectInfo(session as SessionSummary, item.platform);
    const path = project.path || '';
    const key = JSON.stringify([item.sourceId, project.key]);
    const group = groups.get(key) || {
      key,
      name: project.name,
      path,
      sourceName: item.sourceId === 'local' ? '本机' : item.sourceName,
      items: [],
    };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}
export function targetOf(item: FederationItem | FederationSearchItem): FederationTarget {
  return {
    sourceId: item.sourceId,
    platform: item.platform,
    agent: item.agent || '',
    sessionId: 'session' in item ? item.session.id : item.sessionId,
  };
}
export function targetKey(target: FederationTarget): string {
  return JSON.stringify([target.sourceId, target.platform, target.agent || '', target.sessionId]);
}
export function listKey(scope: FederationScope): readonly string[] {
  return ['federation', 'list', scope.source, scope.platform, scope.project, scope.q];
}
export function messageKey(message: SessionMessage): string {
  return JSON.stringify(
    message.id
      ? [message.id, message.role, message.toolCallId || '', message.turnId || '']
      : [message.role, message.timestamp, message.toolCallId, message.content, message.reasoning, message.details]
  );
}
/** Incoming versions replace overlapping records, including streaming edits. */
export function mergeMessages(current: SessionMessage[], incoming: SessionMessage[], older = false): SessionMessage[] {
  const fresh = new Map(incoming.map((message) => [messageKey(message), message]));
  const ordered = older ? [...incoming, ...current] : [...current, ...incoming];
  const seen = new Set<string>();
  return ordered.flatMap((message) => {
    const key = messageKey(message);
    if (seen.has(key)) return [];
    seen.add(key);
    return [fresh.get(key) || message];
  });
}
export function mergeDetail(current: FederationDetail, incoming: FederationDetail, older = false): FederationDetail {
  const earliest = older ? incoming.messagePage : current.messagePage;
  const latest = older ? current.messagePage : incoming.messagePage;
  return {
    ...current,
    ...incoming,
    messages: mergeMessages(current.messages, incoming.messages, older),
    contextMessages: mergeMessages(current.contextMessages || [], incoming.contextMessages || [], older),
    messagePage:
      earliest && latest
        ? {
            ...earliest,
            total: latest.total,
            loadedCount: mergeMessages(current.messages, incoming.messages, older).length,
            end: latest.end,
          }
        : incoming.messagePage,
  };
}
/** Fetch every gap on reconnect, stopping only at the last confirmed HTTP boundary.
 * SSE payloads are notifications; they never move this boundary forward. */
export async function reconcileHistory(
  current: FederationDetail | undefined,
  fetchPage: (before?: string) => Promise<FederationDetail>,
  signal?: AbortSignal
): Promise<FederationDetail> {
  let next = await fetchPage();
  signal?.throwIfAborted();
  if (!current?.messages.length) return next;
  const boundary = messageKey(current.messages[current.messages.length - 1]);
  const visited = new Set<string>();
  while (
    next.messagePage?.nextBefore != null &&
    (!next.messages.some((message) => messageKey(message) === boundary) ||
      next.messagePage.start > (current.messagePage?.start ?? 0))
  ) {
    signal?.throwIfAborted();
    const cursor = next.messagePage.nextBefore;
    if (visited.has(cursor)) throw new Error('历史分页未前进，请重新加载会话。');
    visited.add(cursor);
    next = mergeDetail(next, await fetchPage(cursor), true);
  }
  signal?.throwIfAborted();
  // No overlap means the source transcript was replaced/truncated. Discard stale rows.
  if (!next.messages.some((message) => messageKey(message) === boundary)) return next;
  // The fetched range now covers the entire expanded window. It is authoritative,
  // including edits/deletions to messages older than the newest page.
  return next;
}
