// Compact workspace list. Headers, sessions and more controls share one virtual row model.
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  CalendarRange,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  MoreHorizontal,
  PanelLeft,
  RotateCcw,
  Search,
  SlidersHorizontal,
} from 'lucide-react';
import { type KeyboardEvent, memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { SessionSummary } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useSharedClock } from '@/hooks/useSharedClock';
import { cn } from '@/lib/utils';
import { dirForPlatform, useAppStore } from '@/store';
import { formatDate, rankSessionHits, type SessionSearchHit, sessionSearchFieldLabel } from './lib';
import {
  ALL_PERIODS,
  ALL_PROJECTS,
  projectOptions,
  sessionPeriodValue,
  sessionProjectInfo,
  UNKNOWN_MONTH,
  UNKNOWN_YEAR,
} from './navigationScope';
import { useSessionsInfinite } from './queries';
import { StatusDot } from './StatusPill';
import {
  compactSessionAge,
  expandGroup,
  flattenSessionGroups,
  groupSessions,
  initialGroupState,
  nextSessionRow,
  reconcileSessionSelection,
  type SessionListRow,
  type SessionSelectionState,
  syncGroupState,
  toggleGroup,
} from './sessionListGroups';
import { countSessionStatuses, SESSION_STATUS_KINDS, STATUS_META, sessionStatusOf } from './sessionStatus';

const VIRT_THRESHOLD = 200;
const VIRT_OVERSCAN = 10;
const EMPTY_SESSIONS: SessionSummary[] = [];

const SessionRow = memo(function SessionRow({
  session,
  active,
  now,
  searchHint,
  fullTextMatch,
  onSelect,
}: {
  session: SessionSummary;
  active: boolean;
  now: number;
  searchHint?: SessionSearchHit;
  fullTextMatch: boolean;
  onSelect: (id: string) => void;
}) {
  const status = sessionStatusOf(session, now);
  const hint = searchHint
    ? `命中${sessionSearchFieldLabel(searchHint.field)}：${searchHint.snippet}`
    : fullTextMatch
      ? '命中会话全文'
      : '';
  return (
    <button
      type="button"
      data-session-id={session.id}
      aria-current={active ? 'true' : undefined}
      onClick={() => onSelect(session.id)}
      title={[session.title || session.id, status.hint, session.archived ? '已归档' : '', hint]
        .filter(Boolean)
        .join('\n')}
      className={cn(
        'flex h-8 w-full min-w-0 items-center gap-2 rounded-md py-1 pl-8 pr-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        active ? 'bg-primary/[0.08] text-foreground' : 'text-foreground/85 hover:bg-secondary/70'
      )}
    >
      <span className="shrink-0" title={status.hint}>
        <StatusDot tone={status.tone} />
      </span>
      <span data-testid="session-row-title" className="min-w-0 flex-1 truncate">
        {session.title || session.id}
      </span>
      {hint ? (
        <span data-testid="session-row-search-hint" title={hint} className="shrink-0 text-muted-foreground">
          <Search className="h-3 w-3" aria-hidden="true" />
          <span className="sr-only">{hint}</span>
        </span>
      ) : null}
      <span
        data-testid="session-row-age"
        title={formatDate(status.at)}
        className="shrink-0 whitespace-nowrap text-[10px] tabular-nums text-muted-foreground"
      >
        {compactSessionAge(status.at, now)}
      </span>
    </button>
  );
});

function periodLabel(value: string, unit: 'year' | 'month'): string {
  if (value === ALL_PERIODS) return unit === 'year' ? '全部年份' : '全部月份';
  if (value === UNKNOWN_YEAR) return '时间未知';
  if (value === UNKNOWN_MONTH) return '月份未知';
  return unit === 'year' ? `${value}年` : `${value}月`;
}

export function SessionList({
  filterTerm,
  matchedSessionIds,
  onSessionSelected,
  onCollapse,
}: {
  /** Local filter term; also drives the match-reason hint on each row. */
  filterTerm: string;
  /** Full-text hits from the nav-bar search; null = no full-text constraint. */
  matchedSessionIds?: string[] | null;
  onSessionSelected?: () => void;
  onCollapse?: () => void;
}) {
  const matchedIdSet = useMemo(() => (matchedSessionIds ? new Set(matchedSessionIds) : null), [matchedSessionIds]);
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const platform = useAppStore((s) => s.platform);
  const selectedAgent = useAppStore((s) => s.selectedAgent);
  const settings = useAppStore((s) => s.settings);
  const includeArchived = useAppStore((s) => s.includeArchived);
  const setSelectedSessionId = useAppStore((s) => s.setSelectedSessionId);
  const selectSession = (id: string) => {
    setSelectedSessionId(id);
    onSessionSelected?.();
  };

  const now = useSharedClock();
  const { data, isLoading, error, refetch, fetchNextPage, hasNextPage, isFetching, isFetchingNextPage } =
    useSessionsInfinite();
  // Preserve API page and session ordering; cursor pages do not guarantee
  // chronological direction. Grouping preserves that order within each project.
  const sessions = useMemo(() => data?.pages.flatMap((page) => page.sessions) ?? EMPTY_SESSIONS, [data]);
  const totalCount = data?.pages[0]?.page.total ?? sessions.length;
  /** null = 不过滤状态；否则只看该状态（与看板时代的四列语义一致，但只有一列）。 */
  const {
    project: selectedProject,
    status: selectedStatus,
    year: selectedYear,
    month: selectedMonth,
  } = useAppStore((s) => s.sessionScope);
  const setSelectedProject = useAppStore((s) => s.setSessionProject);
  const updateScope = useAppStore((s) => s.updateSessionScope);
  const setSelectedStatus = (status: typeof selectedStatus) => updateScope({ status });
  const setSelectedYear = (year: string) => updateScope({ year });
  const setSelectedMonth = (month: string) => updateScope({ month });
  const [pathOpen, setPathOpen] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filterPanelId = useId();
  const [pathCopied, setPathCopied] = useState(false);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState('');
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const projectSearchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (projectMenuOpen) projectSearchRef.current?.focus();
  }, [projectMenuOpen]);

  useEffect(() => {
    setProjectMenuOpen(false);
    setProjectQuery('');
  }, [platform, selectedAgent]);

  const serverFilters = data?.pages[0]?.filters;
  const availableProjects = useMemo(
    () => serverFilters?.projects ?? projectOptions(sessions, platform),
    [serverFilters?.projects, sessions, platform]
  );
  const activeProject = useMemo(
    () =>
      selectedProject === ALL_PROJECTS
        ? { name: '全部项目', path: null as string | null, count: serverFilters?.total ?? sessions.length }
        : (availableProjects.find((project) => project.key === selectedProject) ?? {
            name: '当前项目',
            path: null as string | null,
            count: 0,
          }),
    [availableProjects, selectedProject, sessions.length, serverFilters?.total]
  );
  const visibleProjects = useMemo(() => {
    const query = projectQuery.trim().toLowerCase();
    if (!query) return availableProjects;
    return availableProjects.filter((project) => `${project.name} ${project.path || ''}`.toLowerCase().includes(query));
  }, [availableProjects, projectQuery]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!projectMenuRef.current?.contains(event.target as Node)) setProjectMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [projectMenuOpen]);

  const projectScopedSessions = useMemo(
    () =>
      sessions.filter(
        (session) => selectedProject === ALL_PROJECTS || sessionProjectInfo(session, platform).key === selectedProject
      ),
    [sessions, selectedProject, platform]
  );

  const yearOptions = useMemo(() => {
    if (serverFilters?.years) return serverFilters.years;
    const values = new Set(projectScopedSessions.map((session) => sessionPeriodValue(session).year));
    return [...values].sort((a, b) => {
      if (a === UNKNOWN_YEAR) return 1;
      if (b === UNKNOWN_YEAR) return -1;
      return Number(b) - Number(a);
    });
  }, [projectScopedSessions, serverFilters?.years]);

  const monthOptions = useMemo(() => {
    if (serverFilters?.months) return serverFilters.months;
    const values = new Set(
      projectScopedSessions
        .filter((session) => selectedYear === ALL_PERIODS || sessionPeriodValue(session).year === selectedYear)
        .map((session) => sessionPeriodValue(session).month)
    );
    return [...values].sort((a, b) => {
      if (a === UNKNOWN_MONTH) return 1;
      if (b === UNKNOWN_MONTH) return -1;
      return Number(b) - Number(a);
    });
  }, [projectScopedSessions, selectedYear, serverFilters?.months]);

  // Two stages: the ranked local match runs immediately (so the list narrows as
  // the user types), then full-text hits land ~300ms later and intersect it.
  const localHits = useMemo(() => rankSessionHits(sessions, filterTerm), [sessions, filterTerm]);
  const matchHints = useMemo(() => {
    const hints = new Map<string, SessionSearchHit>();
    for (const hit of localHits ?? []) hints.set(hit.session.id, hit);
    return hints;
  }, [localHits]);
  const baseFiltered = matchedIdSet ? sessions : localHits ? localHits.map((hit) => hit.session) : sessions;
  const searchFiltered = useMemo(
    () => (matchedIdSet ? baseFiltered.filter((session) => matchedIdSet.has(session.id)) : baseFiltered),
    [baseFiltered, matchedIdSet]
  );
  const projectFiltered = useMemo(
    () =>
      searchFiltered.filter(
        (session) => selectedProject === ALL_PROJECTS || sessionProjectInfo(session, platform).key === selectedProject
      ),
    [searchFiltered, selectedProject, platform]
  );
  const periodFiltered = useMemo(
    () =>
      projectFiltered.filter((session) => {
        const period = sessionPeriodValue(session);
        return (
          (selectedYear === ALL_PERIODS || period.year === selectedYear) &&
          (selectedMonth === ALL_PERIODS || period.month === selectedMonth)
        );
      }),
    [projectFiltered, selectedYear, selectedMonth]
  );
  // 计数基于「搜索 + 项目 + 年月」之后的结果：切换状态 chip 时数字不会乱跳。
  const statusCounts = useMemo(
    () => serverFilters?.statuses ?? countSessionStatuses(periodFiltered, now),
    [serverFilters?.statuses, periodFiltered, now]
  );
  const filtered = useMemo(
    () =>
      selectedStatus === null
        ? periodFiltered
        : periodFiltered.filter((session) => sessionStatusOf(session, now).kind === selectedStatus),
    [periodFiltered, selectedStatus, now]
  );
  const projectFilterActive = selectedProject !== ALL_PROJECTS;
  const periodFilterActive = selectedYear !== ALL_PERIODS || selectedMonth !== ALL_PERIODS;
  const structuredFilterActive = projectFilterActive || periodFilterActive || selectedStatus !== null;
  const groups = useMemo(() => groupSessions(filtered, platform), [filtered, platform]);
  const searching = !!filterTerm.trim() || matchedIdSet !== null;
  const scopeKey = JSON.stringify([
    platform,
    selectedAgent,
    dirForPlatform(settings, platform),
    includeArchived,
    selectedProject,
    selectedStatus,
    selectedYear,
    selectedMonth,
  ]);
  // Result updates for the same query must not undo a user's manual collapse.
  const searchKey =
    filterTerm.trim() ||
    (matchedSessionIds === null || matchedSessionIds === undefined ? '' : JSON.stringify(matchedSessionIds));
  const [groupState, setGroupState] = useState(initialGroupState);
  const syncedGroupState = syncGroupState(groupState, groups, selectedSessionId, scopeKey, searchKey);
  if (syncedGroupState !== groupState) setGroupState(syncedGroupState);
  const rows = useMemo(
    () => flattenSessionGroups(groups, syncedGroupState, searching),
    [groups, syncedGroupState, searching]
  );
  const virtualized = filtered.length > VIRT_THRESHOLD || rows.length > VIRT_THRESHOLD;

  // Selection reconciliation includes search constraints as well as the root,
  // archive setting and structured filters used by the server query.
  const selectionScopeKey = JSON.stringify([
    scopeKey,
    filterTerm.trim(),
    matchedSessionIds ? [...matchedSessionIds].sort() : null,
  ]);
  const nextCursor = data?.pages[data.pages.length - 1]?.page.nextBefore ?? null;
  const selectionRef = useRef<SessionSelectionState | null>(null);
  useEffect(
    function reconcileSelection() {
      // Another effect/picker can update the store before this render commits.
      if (useAppStore.getState().selectedSessionId !== selectedSessionId) return;
      const result = reconcileSessionSelection(selectionRef.current, {
        scopeKey: selectionScopeKey,
        selectedId: selectedSessionId,
        loaded: sessions,
        visible: filtered,
        ready: !!data && !isLoading,
        error: !!error,
        fetching: isFetching || isFetchingNextPage,
        hasNextPage: !!hasNextPage,
        nextCursor,
      });
      selectionRef.current = result.state;
      if (result.action.kind === 'select') setSelectedSessionId(result.action.id);
      if (result.action.kind === 'load') {
        // Query owns error state and cancellation. Never let an old request's
        // completion select a row after the user has changed navigation scope.
        void fetchNextPage({ cancelRefetch: false }).catch(() => {});
      }
    },
    [
      selectionScopeKey,
      selectedSessionId,
      sessions,
      filtered,
      data,
      isLoading,
      error,
      isFetching,
      isFetchingNextPage,
      hasNextPage,
      nextCursor,
      setSelectedSessionId,
      fetchNextPage,
    ]
  );

  const parentRef = useRef<HTMLElement>(null);
  const pendingFocusId = useRef<string | null>(null);
  const virtualizer = useVirtualizer({
    count: rows.length,
    getItemKey: (index) => rows[index].key,
    getScrollElement: () => parentRef.current,
    estimateSize: (index) => (rows[index].kind === 'group' ? 36 : 32),
    overscan: VIRT_OVERSCAN,
    enabled: virtualized,
    useAnimationFrameWithResizeObserver: true,
  });

  const handleListKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const target = event.target as HTMLElement;
    // Group/more buttons keep native keyboard behavior; filters and the reader
    // never reach this handler. Session rows use native Enter/Space activation.
    const focusedRow = target.closest<HTMLElement>('[data-session-id]');
    if (target !== event.currentTarget && !focusedRow) return;
    const index = nextSessionRow(rows, focusedRow?.dataset.sessionId || selectedSessionId, event.key);
    const next = rows[index];
    if (next?.kind !== 'session') return;
    event.preventDefault();
    event.stopPropagation();
    pendingFocusId.current = next.session.id;
    if (next.session.id === selectedSessionId) {
      parentRef.current?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(next.session.id)}"]`)?.focus();
      pendingFocusId.current = null;
    } else {
      setSelectedSessionId(next.session.id);
    }
  };

  const selectedRowIndex = rows.findIndex((row) => row.kind === 'session' && row.session.id === selectedSessionId);
  useEffect(() => {
    if (selectedRowIndex < 0) return;
    let focusFrame = 0;
    const frame = requestAnimationFrame(() => {
      if (virtualized) virtualizer.scrollToIndex(selectedRowIndex, { align: 'auto' });
      else
        parentRef.current
          ?.querySelector(`[data-session-id="${CSS.escape(selectedSessionId)}"]`)
          ?.scrollIntoView({ block: 'nearest' });
      // Wait for the virtual window to mount before moving keyboard focus.
      if (pendingFocusId.current === selectedSessionId) {
        focusFrame = requestAnimationFrame(() => {
          parentRef.current
            ?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(selectedSessionId)}"]`)
            ?.focus({ preventScroll: true });
          pendingFocusId.current = null;
        });
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      cancelAnimationFrame(focusFrame);
    };
  }, [selectedSessionId, selectedRowIndex, virtualized, virtualizer]);

  const renderRow = (row: SessionListRow): React.ReactNode => {
    if (row.kind === 'group') {
      return (
        <button
          type="button"
          data-testid="session-group-toggle"
          aria-expanded={!row.collapsed}
          aria-label={`${row.group.name}，已加载 ${row.group.sessions.length} 个会话`}
          title={`${row.group.path || row.group.name} · 已加载 ${row.group.sessions.length} 个会话`}
          onClick={() => setGroupState((state) => toggleGroup(state, row.group.key))}
          className="flex h-9 w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-left text-xs hover:bg-secondary/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <ChevronRight className={cn('h-3 w-3 shrink-0 text-muted-foreground', !row.collapsed && 'rotate-90')} />
          <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium">{row.group.name}</span>
        </button>
      );
    }
    if (row.kind === 'more') {
      return (
        <button
          type="button"
          onClick={() => setGroupState((state) => expandGroup(state, row.group.key))}
          className="flex h-8 w-full items-center rounded-md pl-8 pr-2 text-left text-[11px] text-muted-foreground hover:bg-secondary/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          展开其余 {row.remaining} 个会话
        </button>
      );
    }
    return (
      <SessionRow
        session={row.session}
        active={row.session.id === selectedSessionId}
        now={now}
        searchHint={matchHints.get(row.session.id)}
        fullTextMatch={matchedIdSet?.has(row.session.id) ?? false}
        onSelect={selectSession}
      />
    );
  };

  const workspaceHeader = (
    <div className="flex h-8 shrink-0 items-center justify-between gap-2 px-2 text-xs text-muted-foreground">
      <span className="flex-1 font-medium">工作区</span>
      <button
        type="button"
        disabled={isLoading || Boolean(error)}
        aria-label="会话筛选"
        aria-expanded={filtersOpen}
        aria-controls={filterPanelId}
        title={structuredFilterActive ? '项目、状态和日期筛选（已启用）' : '项目、状态和日期筛选'}
        onClick={() => {
          setFiltersOpen((open) => !open);
          setProjectMenuOpen(false);
        }}
        className={cn('relative rounded-md p-1.5 hover:bg-secondary', structuredFilterActive && 'text-primary')}
      >
        <SlidersHorizontal className="h-3.5 w-3.5" />
        {structuredFilterActive ? <span className="absolute right-1 top-1 h-1 w-1 rounded-full bg-primary" /> : null}
      </button>
      {onCollapse ? (
        <button
          type="button"
          onClick={onCollapse}
          aria-label="收起会话列表"
          aria-expanded={true}
          aria-controls="session-navigation"
          title="收起会话列表"
          className="hidden h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring min-[700px]:inline-flex"
        >
          <PanelLeft className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );

  if (isLoading) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-1">
        {workspaceHeader}
        <div className="p-2 text-xs text-muted-foreground">正在加载会话…</div>
      </div>
    );
  }
  if (error) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-1">
        {workspaceHeader}
        <div className="space-y-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
          <div>会话加载失败：{(error as Error).message}</div>
          <Button variant="outline" size="sm" className="h-7 text-xs" onClick={() => void refetch()}>
            重新加载
          </Button>
        </div>
      </div>
    );
  }

  const resetStructuredFilters = () => {
    setSelectedProject(ALL_PROJECTS);
    setSelectedStatus(null);
    setSelectedYear(ALL_PERIODS);
    setSelectedMonth(ALL_PERIODS);
  };

  // More pages are opt-in, except when resolving an explicit picker jump.
  // Do not describe their chronology: the API cursor determines page order.
  const loadMoreBar = hasNextPage ? (
    <div className="flex justify-center py-2" id="sessionLoadMoreBar">
      <button
        type="button"
        onClick={() => void fetchNextPage()}
        disabled={isFetchingNextPage}
        title={`已加载 ${sessions.length} / 共 ${totalCount} 个会话`}
        className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:border-primary/50 hover:text-foreground disabled:cursor-default disabled:opacity-60"
      >
        {isFetchingNextPage ? '正在加载更多会话…' : '▼ 加载更多会话'}
      </button>
    </div>
  ) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1">
      {workspaceHeader}
      {filtersOpen ? (
        <fieldset
          id={filterPanelId}
          className="shrink-0 space-y-2 rounded-md border border-border p-2"
          aria-label="项目、状态和日期筛选"
        >
          <div ref={projectMenuRef} className="relative z-30">
            <button
              type="button"
              data-testid="project-selector"
              aria-label="选择项目"
              aria-expanded={projectMenuOpen}
              aria-controls="project-menu"
              aria-haspopup="dialog"
              onClick={() => setProjectMenuOpen((open) => !open)}
              className="app-project-selector group flex w-full items-center gap-3 text-left"
            >
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-primary">
                <FolderOpen className="h-5 w-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold text-foreground" title={activeProject.name}>
                  {activeProject.name}
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">
                  {activeProject.count} 个会话 · {selectedProject === ALL_PROJECTS ? '当前平台' : '当前项目'}
                </span>
              </span>
              <ChevronDown
                className={cn('h-4 w-4 shrink-0 text-primary transition-transform', projectMenuOpen && 'rotate-180')}
              />
            </button>
            {projectMenuOpen ? (
              <div
                id="project-menu"
                role="dialog"
                aria-label="选择当前平台项目"
                className="app-project-menu absolute left-0 right-0 top-[calc(100%+8px)] overflow-hidden rounded-xl border border-border bg-popover p-2 shadow-soft-lg"
              >
                <div className="relative mb-2">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input
                    ref={projectSearchRef}
                    onKeyDown={(event) => {
                      if (event.key === 'Escape') setProjectMenuOpen(false);
                    }}
                    value={projectQuery}
                    onChange={(event) => setProjectQuery(event.target.value)}
                    placeholder="搜索项目名称或路径"
                    aria-label="搜索项目名称或路径"
                    className="h-8 w-full rounded-lg border border-border/70 bg-secondary/50 pl-8 pr-2 text-xs outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary/50 focus:ring-2 focus:ring-primary/15"
                  />
                </div>
                <div className="mb-1 px-2 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
                  当前平台的项目
                </div>
                <div className="max-h-56 space-y-1 overflow-y-auto">
                  <button
                    type="button"
                    data-testid="project-option-all"
                    onClick={() => {
                      setSelectedProject(ALL_PROJECTS);
                      setSelectedYear(ALL_PERIODS);
                      setSelectedMonth(ALL_PERIODS);
                      setProjectMenuOpen(false);
                      setProjectQuery('');
                    }}
                    className={cn(
                      'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors',
                      selectedProject === ALL_PROJECTS ? 'bg-primary/10' : 'hover:bg-secondary/70'
                    )}
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-primary text-[11px] font-semibold text-primary-foreground">
                      A
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs font-medium text-foreground">全部项目</span>
                      <span className="block truncate text-[10px] text-muted-foreground">
                        {serverFilters?.total ?? sessions.length} 个会话
                      </span>
                    </span>
                    {selectedProject === ALL_PROJECTS ? <Check className="h-3.5 w-3.5 text-primary" /> : null}
                  </button>
                  {visibleProjects.length ? (
                    visibleProjects.map((project) => (
                      <button
                        type="button"
                        key={project.key}
                        data-testid="project-option"
                        onClick={() => {
                          setSelectedProject(project.key);
                          setSelectedYear(ALL_PERIODS);
                          setSelectedMonth(ALL_PERIODS);
                          setProjectMenuOpen(false);
                          setProjectQuery('');
                        }}
                        className={cn(
                          'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors',
                          selectedProject === project.key ? 'bg-primary/10' : 'hover:bg-secondary/70'
                        )}
                        title={project.path || project.name}
                      >
                        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-secondary text-[11px] font-semibold text-foreground">
                          {project.name.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-xs font-medium text-foreground">{project.label}</span>
                          <span className="block truncate text-[10px] text-muted-foreground">
                            {project.path || '未设置路径'} · {project.count} 个会话
                          </span>
                        </span>
                        {selectedProject === project.key ? <Check className="h-3.5 w-3.5 text-primary" /> : null}
                      </button>
                    ))
                  ) : (
                    <div className="px-2.5 py-3 text-xs text-muted-foreground">没有匹配的项目。</div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
          <div className="mt-1 flex min-w-0 items-center gap-1 text-[10px] text-muted-foreground">
            <span className="min-w-0 flex-1 truncate" title={activeProject.path || '当前平台所有项目'}>
              {activeProject.path ? `…/${activeProject.name}` : '当前平台所有项目'}
            </span>
            {activeProject.path ? (
              <button
                type="button"
                aria-label="查看完整项目路径"
                title="查看完整路径"
                onClick={() => {
                  setPathCopied(false);
                  setPathOpen(true);
                }}
                className="shrink-0 rounded p-1 hover:bg-secondary"
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
          <Dialog open={pathOpen} onOpenChange={setPathOpen}>
            <DialogContent className="max-w-lg">
              <DialogHeader>
                <DialogTitle className="break-all">{activeProject.name}</DialogTitle>
                <DialogDescription>当前项目的完整本地路径</DialogDescription>
              </DialogHeader>
              <p className="select-text break-all rounded-md border border-border bg-secondary/50 p-3 font-mono text-xs">
                {activeProject.path}
              </p>
              <Button
                variant="outline"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(activeProject.path || '');
                    setPathCopied(true);
                  } catch {
                    setPathCopied(false);
                  }
                }}
              >
                <Copy className="mr-2 h-4 w-4" />
                {pathCopied ? '已复制路径' : '复制路径'}
              </Button>
            </DialogContent>
          </Dialog>
          <div className="mt-2 flex items-center gap-1.5">
            <CalendarRange className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <Select
              value={selectedYear}
              onValueChange={(value) => {
                setSelectedYear(value);
                setSelectedMonth(ALL_PERIODS);
              }}
            >
              <SelectTrigger className="h-8 min-w-0 flex-1 text-xs" aria-label="筛选年份">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_PERIODS}>全部年份</SelectItem>
                {yearOptions.map((year) => (
                  <SelectItem key={year} value={year}>
                    {periodLabel(year, 'year')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={selectedMonth} onValueChange={setSelectedMonth}>
              <SelectTrigger className="h-8 min-w-0 flex-1 text-xs" aria-label="筛选月份">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL_PERIODS}>全部月份</SelectItem>
                {monthOptions.map((month) => (
                  <SelectItem key={month} value={month}>
                    {periodLabel(month, 'month')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {structuredFilterActive ? (
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 shrink-0"
                onClick={resetStructuredFilters}
                title="清除筛选"
                aria-label="清除筛选"
              >
                <RotateCcw className="h-3.5 w-3.5" />
              </Button>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="按状态筛选会话">
            <button
              type="button"
              data-testid="status-chip-all"
              aria-pressed={selectedStatus === null}
              title="显示全部状态的会话"
              onClick={() => setSelectedStatus(null)}
              className={cn(
                'inline-flex h-6 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors',
                selectedStatus === null
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border/70 bg-card/70 text-muted-foreground hover:border-border hover:text-foreground'
              )}
            >
              全部
              <span className="text-foreground/80">{statusCounts.total}</span>
            </button>
            {SESSION_STATUS_KINDS.map((kind) => {
              const meta = STATUS_META[kind];
              const count = statusCounts[kind];
              const active = selectedStatus === kind;
              return (
                <button
                  key={kind}
                  type="button"
                  data-tone={meta.tone}
                  data-testid={`status-chip-${kind}`}
                  aria-pressed={active}
                  title={active ? `取消筛选，显示全部状态（${meta.hint}）` : `${meta.hint} — 只看该状态`}
                  onClick={() => setSelectedStatus(active ? null : kind)}
                  className={cn(
                    'inline-flex h-6 items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium tabular-nums transition-colors',
                    active
                      ? 'border-[color:var(--tone)] bg-[color:var(--tone-soft)] text-[color:var(--tone)]'
                      : 'border-border/70 bg-card/70 text-muted-foreground hover:border-border hover:text-foreground'
                  )}
                >
                  <StatusDot tone={meta.tone} pulse={kind === 'working' && count > 0} />
                  {meta.label}
                  <span className="text-foreground/80">{count}</span>
                </button>
              );
            })}
          </div>
        </fieldset>
      ) : null}
      {/* Workspace rows */}
      {!sessions.length ? (
        <div className="p-2 text-xs text-muted-foreground">当前范围暂无会话。</div>
      ) : !filtered.length ? (
        <div className="space-y-2 p-2 text-xs text-muted-foreground">
          <div>没有符合当前搜索、状态、项目或年月条件的会话。</div>
          {structuredFilterActive ? (
            <button type="button" onClick={resetStructuredFilters} className="text-primary hover:underline">
              清除筛选
            </button>
          ) : null}
          {loadMoreBar}
        </div>
      ) : (
        <section
          ref={parentRef}
          className="min-h-0 flex-1 overflow-y-auto px-1"
          aria-label="当前范围的会话"
          data-testid="session-list"
          onKeyDown={handleListKeyDown}
        >
          {virtualized ? (
            <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
              {virtualizer.getVirtualItems().map((row) => (
                <div
                  key={row.key}
                  ref={virtualizer.measureElement}
                  data-index={row.index}
                  className="absolute left-0 top-0 w-full"
                  style={{ transform: `translateY(${row.start}px)` }}
                >
                  {renderRow(rows[row.index])}
                </div>
              ))}
            </div>
          ) : (
            rows.map((row) => <div key={row.key}>{renderRow(row)}</div>)
          )}
          {loadMoreBar}
        </section>
      )}
      <div
        className="shrink-0 px-2 py-1 text-[10px] tabular-nums text-muted-foreground"
        data-testid="session-list-count"
      >
        已加载 {sessions.length} / 总计 {totalCount}
      </div>
    </div>
  );
}
