import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Folder, PanelLeftClose, SlidersHorizontal } from 'lucide-react';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import type { FederationItem, FederationSearchItem } from '@/api/federation';
import { FederationError, getFederationPage } from '@/api/federation';
import { PLATFORM_LABELS, PLATFORMS, type Platform } from '@/api/types';
import { Button } from '@/components/ui/button';
import { DEMO } from '@/demo/flag';
import { cn } from '@/lib/utils';
import { dirForPlatform, useAppStore } from '@/store';

const SessionsView = lazy(() =>
  import('@/views/sessions/SessionsView').then((module) => ({ default: module.SessionsView }))
);

import { compactSessionAge } from '@/views/sessions/sessionListGroups';
import { FederationReader } from './FederationReader';
import { sourcesRevisionKey } from './hooks';
import { groupSourceSessions, listKey, targetKey, targetOf } from './model';
import { useSessionBrowser } from './scope';

export function FederationRow({
  item,
  selected,
  onSelect,
}: {
  item: FederationItem | FederationSearchItem;
  selected: boolean;
  onSelect: () => void;
}) {
  const session = 'session' in item ? item.session : item;
  const target = targetOf(item);
  const time = 'lastActivity' in session ? session.lastActivity : null;
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      title={`${session.title || target.sessionId}\n${item.sourceName} · ${item.platform}\n${session.cwd || ''}`}
      className={cn(
        'mb-0.5 w-full min-w-0 rounded-md px-2 py-2 text-left hover:bg-secondary/60',
        selected && 'bg-primary/10 text-primary'
      )}
    >
      <span className="flex min-w-0 items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium">{session.title || target.sessionId}</span>
        {time && (
          <span className="shrink-0 text-[10px] text-muted-foreground">
            {compactSessionAge(new Date(time).getTime(), Date.now())}
          </span>
        )}
      </span>
      <span className="mt-1 flex min-w-0 gap-1 text-[10px] text-muted-foreground">
        <span className="max-w-[50%] truncate rounded bg-primary/10 px-1 text-primary">
          {item.sourceId === 'local' ? '本机' : item.sourceName}
        </span>
        <span className="truncate">
          {PLATFORM_LABELS[item.platform as Platform] || item.platform}
          {item.agent ? ` · ${item.agent}` : ''}
        </span>
      </span>
      {'matches' in item &&
        item.matches.slice(0, 2).map((match, index) => (
          <span
            className="mt-1 block line-clamp-2 break-words text-[11px] text-muted-foreground"
            key={`${match.messageId}:${index}`}
          >
            {match.snippet}
          </span>
        ))}
    </button>
  );
}

/** The same App sidebar owns both local and aggregate navigation. */
export function FederationSessionList({
  onSessionSelected,
  onCollapse,
}: {
  onSessionSelected?: () => void;
  onCollapse?: () => void;
}) {
  const scope = useSessionBrowser((state) => state.scope);
  const selected = useSessionBrowser((state) => state.selected);
  const select = useSessionBrowser((state) => state.select);
  const setScope = useSessionBrowser((state) => state.setScope);
  const settings = useAppStore((state) => state.settings);
  const autoRefresh = useAppStore((state) => state.autoRefresh);
  const localDirs = useMemo(
    () =>
      Object.fromEntries(
        PLATFORMS.flatMap((platform) => {
          const dir = dirForPlatform(settings, platform);
          return dir ? [[platform, dir]] : [];
        })
      ),
    [settings]
  );
  const [project, setProject] = useState(scope.project);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const client = useQueryClient();
  const revision = useQuery({ queryKey: sourcesRevisionKey, queryFn: () => 0, initialData: 0, enabled: false }).data;
  const key = [...listKey(scope), JSON.stringify(localDirs), String(revision)];
  const list = useInfiniteQuery({
    queryKey: key,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => getFederationPage(scope, pageParam, signal, localDirs),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      !DEMO &&
      autoRefresh &&
      !(query.state.error instanceof FederationError && query.state.error.status === 409) &&
      (query.state.data?.pages.length || 0) <= 1
        ? 15_000
        : false,
  });
  const identity = JSON.stringify(key);
  useEffect(() => {
    setCollapsed(new Set());
    setExpanded(new Set());
    setProject(scope.project);
    return () => {
      void client.cancelQueries({ queryKey: JSON.parse(identity) });
    };
  }, [identity, client]);
  const pages = list.data?.pages || [];
  const rows = [
    ...new Map(pages.flatMap((page) => page.items).map((item) => [targetKey(targetOf(item)), item])).values(),
  ];
  const groups = groupSourceSessions(rows);
  const statuses = [
    ...new Map(pages.flatMap((page) => page.statuses).map((status) => [status.sourceId, status])).values(),
  ];
  const partial = pages.some((page) => page.partial);
  const expired = list.error instanceof FederationError && list.error.status === 409;
  useEffect(() => {
    // Scope changes clear selection synchronously in the store. A response for
    // an old scope may never select a session in the new one.
    if (!selected && rows.length && useSessionBrowser.getState().scope === scope) select(rows[0]);
  }, [list.data, selected, scope, select]);
  const restart = () => {
    void client.resetQueries({ queryKey: key });
  };
  return (
    <section aria-label="当前范围的会话" className="flex min-h-0 flex-1 flex-col" data-testid="federation-session-list">
      <div className="flex shrink-0 items-center justify-between gap-1 px-1 pb-2">
        <span className="text-xs text-muted-foreground">工作区</span>
        <div className="flex items-center gap-1">
          <details className="relative">
            <summary aria-label="项目筛选" className="cursor-pointer list-none rounded p-1.5 hover:bg-secondary">
              <SlidersHorizontal className="h-3.5 w-3.5" />
            </summary>
            <form
              className="absolute right-0 z-30 mt-1 w-52 space-y-2 rounded-md border border-border bg-background p-3 shadow-lg"
              onSubmit={(event) => {
                event.preventDefault();
                setScope({ project: project.trim() });
              }}
            >
              <label className="block text-xs">
                项目路径
                <input
                  aria-label="项目路径"
                  className="mt-1 h-8 w-full rounded border border-input bg-background px-2"
                  value={project}
                  onChange={(event) => setProject(event.target.value)}
                  placeholder="全部项目 / 完整路径"
                />
              </label>
              <Button type="submit" size="sm">
                应用
              </Button>
              {scope.project && (
                <Button type="button" variant="ghost" size="sm" onClick={() => setScope({ project: '' })}>
                  清除
                </Button>
              )}
            </form>
          </details>
          <button
            type="button"
            onClick={onCollapse}
            aria-label="收起会话列表"
            className="rounded p-1.5 hover:bg-secondary"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        </div>
      </div>
      {scope.project && (
        <p className="truncate px-1 pb-2 text-xs text-muted-foreground" title={scope.project}>
          {scope.project}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {partial && (
          <p role="status" className="p-2 text-xs text-amber-600">
            部分服务器不可用，其他会话仍可查看。
          </p>
        )}
        {statuses
          .filter((status) => status.status !== 'online')
          .map((status) => (
            <p key={status.sourceId} role="status" className="break-words p-2 text-xs text-destructive">
              {status.sourceName}：{status.error || (status.status === 'unsupported' ? '暂无可用平台' : '连接失败')}
            </p>
          ))}
        {list.error && (
          <div role="alert" className="p-2 text-xs text-destructive">
            {expired ? '列表已过期，请重新加载。' : `读取失败：${list.error.message}`}
            <Button size="sm" variant="outline" onClick={restart}>
              重新加载列表
            </Button>
          </div>
        )}
        {list.isPending && (
          <p role="status" className="p-3 text-xs text-muted-foreground">
            正在读取会话…
          </p>
        )}
        {groups.map((group) => {
          const open = !collapsed.has(group.key);
          const visible = expanded.has(group.key) || scope.q ? group.items : group.items.slice(0, 5);
          return (
            <div key={group.key} className="mb-2">
              <button
                type="button"
                aria-expanded={open}
                title={`${group.sourceName} · ${group.path}`}
                className="flex w-full min-w-0 items-center gap-1 rounded px-1 py-2 text-left text-xs hover:bg-secondary"
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (next.has(group.key)) next.delete(group.key);
                    else next.add(group.key);
                    return next;
                  })
                }
              >
                {open ? <ChevronDown className="h-3 w-3 shrink-0" /> : <ChevronRight className="h-3 w-3 shrink-0" />}
                <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">{group.name}</span>
                <span className="max-w-[40%] truncate text-[10px] text-muted-foreground">{group.sourceName}</span>
              </button>
              {open && (
                <div className="pl-3">
                  {visible.map((item) => (
                    <FederationRow
                      key={targetKey(targetOf(item))}
                      item={item}
                      selected={!!selected && targetKey(targetOf(selected)) === targetKey(targetOf(item))}
                      onSelect={() => {
                        select(item);
                        onSessionSelected?.();
                      }}
                    />
                  ))}
                  {visible.length < group.items.length && (
                    <button
                      type="button"
                      className="px-2 py-1 text-[11px] text-muted-foreground"
                      onClick={() => setExpanded((current) => new Set([...current, group.key]))}
                    >
                      展开其余 {group.items.length - visible.length} 个会话
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
        {!list.isPending && !list.error && !rows.length && (
          <p className="p-3 text-xs text-muted-foreground">没有符合筛选条件的会话。</p>
        )}
        {list.hasNextPage && !expired && (
          <Button
            className="m-2"
            size="sm"
            variant="outline"
            disabled={list.isFetching}
            onClick={() => void list.fetchNextPage()}
          >
            加载更多会话
          </Button>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border px-1 pt-2 text-[10px] text-muted-foreground">
        <span>
          已加载 {rows.length} / {pages[0]?.total || 0}
          {pages.length > 1 ? ' · 展开期间暂停刷新' : ''}
        </span>
        <button type="button" onClick={restart} disabled={list.isFetching}>
          刷新
        </button>
      </div>
    </section>
  );
}

export function FederationView() {
  const selected = useSessionBrowser((state) => state.selected);
  if (!selected) return <div className="p-6 text-sm text-muted-foreground">从左侧选择一个会话。</div>;
  const target = targetOf(selected);
  if (target.sourceId === 'local' && !DEMO)
    return (
      <Suspense fallback={<p className="p-3 text-sm">正在加载会话…</p>}>
        <SessionsView />
      </Suspense>
    );
  const title = 'session' in selected ? selected.session.title || '' : selected.title;
  return (
    <FederationReader
      key={targetKey(target)}
      target={target}
      sourceName={selected.sourceId === 'local' ? '本机' : selected.sourceName}
      title={title}
    />
  );
}
