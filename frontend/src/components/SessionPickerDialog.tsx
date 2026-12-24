import {
  CalendarRange,
  Check,
  ChevronDown,
  RefreshCw,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getAgents, getSessions, type SessionListRequest } from '@/api/client';
import { PLATFORM_LABELS, PLATFORMS, type Platform, type SessionSummary } from '@/api/types';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useSharedClock } from '@/hooks/useSharedClock';
import { cn } from '@/lib/utils';
import { dirForPlatform, useAppStore } from '@/store';
import { formatDate, truncateId } from '@/views/sessions/lib';
import { ALL_PERIODS, ALL_PROJECTS } from '@/views/sessions/navigationScope';
import {
  countSessionPickerStatuses,
  DEFAULT_SESSION_PICKER_SCOPE,
  filterSessionPickerItems,
  type SessionPickerFilter,
  type SessionPickerItem,
  type SessionPickerScope,
  sessionPickerExactIdQuery,
  sessionPickerKey,
  sessionPickerPeriodOptions,
  sessionPickerProjectOptions,
  sessionPickerTitle,
} from '@/views/sessions/sessionPicker';
import { SESSION_STATUS_KINDS, type SessionStatusKind, STATUS_META } from '@/views/sessions/sessionStatus';

const PAGE_SIZE = 200;
const MAX_PAGES_PER_SOURCE = 100;

async function loadAllSessionPages(
  platform: Platform,
  options: Omit<SessionListRequest, 'before' | 'limit'>
): Promise<SessionSummary[]> {
  const sessions: SessionSummary[] = [];
  let before: string | null = null;
  for (let page = 0; page < MAX_PAGES_PER_SOURCE; page += 1) {
    const response = await getSessions(platform, {
      ...options,
      limit: PAGE_SIZE,
      before: before || undefined,
    });
    sessions.push(...response.sessions);
    if (!response.page.hasMoreBefore || !response.page.nextBefore || response.sessions.length === 0) break;
    before = response.page.nextBefore;
  }
  return sessions;
}

function sessionRowLabel(item: SessionPickerItem): string {
  return `${sessionPickerTitle(item)} · ${PLATFORM_LABELS[item.platform]}`;
}

function platformInitial(platform: Platform): string {
  return PLATFORM_LABELS[platform].slice(0, 1).toUpperCase();
}

function platformTone(platform: Platform): string {
  const tones: Partial<Record<Platform, string>> = {
    codex: 'bg-blue-500/10 text-blue-600 dark:text-blue-300',
    'claude-code': 'bg-orange-500/10 text-orange-600 dark:text-orange-300',
    dsh: 'bg-slate-500/10 text-slate-600 dark:text-slate-300',
    workbuddy: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-300',
  };
  return tones[platform] || 'bg-secondary text-muted-foreground';
}

function periodLabel(value: string, kind: 'year' | 'month'): string {
  if (value.startsWith('unknown-')) return kind === 'year' ? '未知年份' : '未知月份';
  return kind === 'year' ? `${value} 年` : `${Number(value)} 月`;
}

const STATUS_TONES: Record<SessionStatusKind, string> = {
  working: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  needs_follow_up: 'bg-amber-500/10 text-amber-700 dark:text-amber-300',
  done: 'bg-blue-500/10 text-blue-700 dark:text-blue-300',
  idle: 'bg-slate-500/10 text-slate-600 dark:text-slate-300',
};

export function SessionPickerDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const settings = useAppStore((state) => state.settings);
  const includeArchived = useAppStore((state) => state.includeArchived);
  const currentPlatform = useAppStore((state) => state.platform);
  const currentAgent = useAppStore((state) => state.selectedAgent);
  const selectedSessionId = useAppStore((state) => state.selectedSessionId);
  const [items, setItems] = useState<SessionPickerItem[]>([]);
  const [query, setQuery] = useState('');
  const [platformFilter, setPlatformFilter] = useState<SessionPickerFilter>('all');
  const [scope, setScope] = useState<SessionPickerScope>(DEFAULT_SESSION_PICKER_SCOPE);
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const [projectQuery, setProjectQuery] = useState('');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const projectMenuRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  const [idLookupItems, setIdLookupItems] = useState<SessionPickerItem[]>([]);
  const [idLookupLoading, setIdLookupLoading] = useState(false);
  const loadSequence = useRef(0);
  const idLookupSequence = useRef(0);
  const now = useSharedClock();

  const loadSessions = async () => {
    const sequence = ++loadSequence.current;
    setLoading(true);
    setError('');
    setPartialErrors([]);
    try {
      const baseOptions = {
        dir: undefined as string | undefined,
        includeArchived,
      };
      const results = await Promise.allSettled(
        PLATFORMS.map(async (platform) => {
          const dir = dirForPlatform(settings, platform) || undefined;
          if (platform !== 'openclaw') {
            const sessions = await loadAllSessionPages(platform, {
              ...baseOptions,
              dir,
            });
            return sessions.map((session) => ({
              platform,
              agent: null,
              session,
            }));
          }
          const agents = await getAgents(settings.openclawDir || undefined);
          const agentResults = await Promise.allSettled(
            agents.map(async (agent) => {
              const sessions = await loadAllSessionPages(platform, {
                ...baseOptions,
                dir,
                agent,
              });
              return sessions.map((session) => ({ platform, agent, session }));
            })
          );
          return agentResults.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
        })
      );
      if (sequence !== loadSequence.current) return;
      const nextItems: SessionPickerItem[] = [];
      const failures: string[] = [];
      for (const [index, result] of results.entries()) {
        if (result.status === 'fulfilled') nextItems.push(...result.value);
        else failures.push(PLATFORM_LABELS[PLATFORMS[index]]);
      }
      const unique = new Map<string, SessionPickerItem>();
      for (const item of nextItems) unique.set(sessionPickerKey(item), item);
      setItems([...unique.values()]);
      setPartialErrors(failures);
    } catch (err) {
      if (sequence === loadSequence.current) setError((err as Error).message || '无法加载会话列表');
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setPlatformFilter('all');
    setScope(DEFAULT_SESSION_PICKER_SCOPE);
    setProjectMenuOpen(false);
    setProjectQuery('');
    setAdvancedOpen(false);
    void loadSessions();
    return () => {
      loadSequence.current += 1;
    };
    // The dialog opens against the settings and archive scope visible at that time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, settings, includeArchived]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!projectMenuRef.current?.contains(event.target as Node)) setProjectMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    return () => document.removeEventListener('pointerdown', closeOnOutsidePointer);
  }, [projectMenuOpen]);

  const exactId = useMemo(() => sessionPickerExactIdQuery(query), [query]);

  useEffect(() => {
    if (!open || !exactId) {
      idLookupSequence.current += 1;
      setIdLookupItems([]);
      setIdLookupLoading(false);
      return;
    }
    const sequence = ++idLookupSequence.current;
    setIdLookupLoading(true);
    const lookup = async () => {
      const baseOptions = {
        dir: undefined as string | undefined,
        includeArchived,
        ids: JSON.stringify([exactId]),
      };
      const results = await Promise.allSettled(
        PLATFORMS.map(async (platform) => {
          const dir = dirForPlatform(settings, platform) || undefined;
          if (platform !== 'openclaw') {
            const response = await getSessions(platform, { ...baseOptions, dir, limit: PAGE_SIZE });
            return response.sessions.map((session) => ({ platform, agent: null, session }));
          }
          const agents = await getAgents(settings.openclawDir || undefined);
          const agentResults = await Promise.allSettled(
            agents.map(async (agent) => {
              const response = await getSessions(platform, { ...baseOptions, dir, agent, limit: PAGE_SIZE });
              return response.sessions.map((session) => ({ platform, agent, session }));
            })
          );
          return agentResults.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
        })
      );
      if (sequence !== idLookupSequence.current) return;
      const unique = new Map<string, SessionPickerItem>();
      for (const result of results) {
        if (result.status !== 'fulfilled') continue;
        for (const item of result.value) unique.set(sessionPickerKey(item), item);
      }
      setIdLookupItems([...unique.values()]);
      setIdLookupLoading(false);
    };
    void lookup().catch(() => {
      if (sequence !== idLookupSequence.current) return;
      setIdLookupItems([]);
      setIdLookupLoading(false);
    });
    return () => {
      idLookupSequence.current += 1;
    };
  }, [exactId, includeArchived, open, settings]);

  const searchableItems = useMemo(() => {
    if (!idLookupItems.length) return items;
    const unique = new Map<string, SessionPickerItem>();
    for (const item of items) unique.set(sessionPickerKey(item), item);
    for (const item of idLookupItems) unique.set(sessionPickerKey(item), item);
    return [...unique.values()];
  }, [idLookupItems, items]);

  const projectOptions = useMemo(
    () => sessionPickerProjectOptions(searchableItems, platformFilter),
    [platformFilter, searchableItems]
  );
  const periodOptions = useMemo(
    () => sessionPickerPeriodOptions(searchableItems, platformFilter, scope.project),
    [platformFilter, scope.project, searchableItems]
  );
  const baseScope = useMemo<SessionPickerScope>(() => ({ ...scope, status: null }), [scope]);
  const baseItems = useMemo(
    () => filterSessionPickerItems(searchableItems, platformFilter, query, baseScope, now),
    [baseScope, now, platformFilter, query, searchableItems]
  );
  const visibleItems = useMemo(
    () => filterSessionPickerItems(searchableItems, platformFilter, query, scope, now),
    [now, platformFilter, query, scope, searchableItems]
  );
  const counts = useMemo(() => {
    const result = {} as Record<Platform, number>;
    for (const item of items) result[item.platform] = (result[item.platform] || 0) + 1;
    return result;
  }, [items]);
  const statusCounts = useMemo(
    () => countSessionPickerStatuses(searchableItems, platformFilter, query, baseScope, now),
    [baseScope, now, platformFilter, query, searchableItems]
  );
  const activeProject = useMemo(
    () =>
      scope.project === ALL_PROJECTS
        ? {
            name: '全部项目',
            path: null as string | null,
            count: baseItems.length,
          }
        : (projectOptions.find((project) => project.key === scope.project) ?? {
            name: '当前项目',
            path: null as string | null,
            count: 0,
          }),
    [baseItems.length, projectOptions, scope.project]
  );
  const visibleProjects = useMemo(() => {
    const value = projectQuery.trim().toLowerCase();
    if (!value) return projectOptions;
    return projectOptions.filter((project) => `${project.name} ${project.path || ''}`.toLowerCase().includes(value));
  }, [projectOptions, projectQuery]);
  const structuredFilterActive =
    scope.project !== ALL_PROJECTS ||
    scope.status !== null ||
    scope.year !== ALL_PERIODS ||
    scope.month !== ALL_PERIODS;
  const visiblePlatforms = useMemo(
    () => PLATFORMS.filter((platform) => counts[platform] > 0 || platform === currentPlatform),
    [counts, currentPlatform]
  );
  const grouped = useMemo(() => {
    const groups = new Map<Platform, SessionPickerItem[]>();
    for (const item of visibleItems) {
      const rows = groups.get(item.platform) || [];
      rows.push(item);
      groups.set(item.platform, rows);
    }
    return groups;
  }, [visibleItems]);
  const showRecent = platformFilter === 'all' && !query.trim() && !structuredFilterActive && visibleItems.length > 0;

  useEffect(() => {
    if (scope.project !== ALL_PROJECTS && !projectOptions.some((project) => project.key === scope.project)) {
      setScope((current) => ({
        ...current,
        project: ALL_PROJECTS,
        year: ALL_PERIODS,
        month: ALL_PERIODS,
      }));
      return;
    }
    if (scope.year !== ALL_PERIODS && !periodOptions.years.includes(scope.year)) {
      setScope((current) => ({
        ...current,
        year: ALL_PERIODS,
        month: ALL_PERIODS,
      }));
      return;
    }
    if (scope.month !== ALL_PERIODS && !periodOptions.months.includes(scope.month)) {
      setScope((current) => ({ ...current, month: ALL_PERIODS }));
    }
  }, [periodOptions.months, periodOptions.years, projectOptions, scope.month, scope.project, scope.year]);

  const updateScope = (patch: Partial<SessionPickerScope>) => setScope((current) => ({ ...current, ...patch }));

  const resetStructuredFilters = () => {
    setScope(DEFAULT_SESSION_PICKER_SCOPE);
    setProjectQuery('');
  };

  const selectPlatformFilter = (nextPlatform: SessionPickerFilter) => {
    setPlatformFilter(nextPlatform);
    setScope((current) => ({ ...current, project: ALL_PROJECTS, year: ALL_PERIODS, month: ALL_PERIODS }));
    setProjectMenuOpen(false);
    setProjectQuery('');
  };

  const selectItem = (item: SessionPickerItem) => {
    const store = useAppStore.getState();
    if (store.platform !== item.platform) store.setPlatform(item.platform);
    if (item.platform === 'openclaw' && store.selectedAgent !== item.agent) {
      store.setSelectedAgent(item.agent || '');
    }
    const next = useAppStore.getState();
    next.setSessionProject(ALL_PROJECTS);
    next.updateSessionScope({
      status: null,
      year: ALL_PERIODS,
      month: ALL_PERIODS,
    });
    next.clearSearch();
    next.setView('sessions');
    next.setSelectedSessionId(item.session.id);
    onOpenChange(false);
  };

  const renderRow = (item: SessionPickerItem) => {
    const active =
      item.platform === currentPlatform &&
      item.session.id === selectedSessionId &&
      (item.platform !== 'openclaw' || item.agent === currentAgent);
    return (
      <button
        key={sessionPickerKey(item)}
        type="button"
        role="option"
        aria-selected={active}
        data-testid="session-picker-row"
        onClick={() => selectItem(item)}
        className={cn(
          'group flex w-full items-start gap-3 rounded-lg border border-transparent px-3 py-2.5 text-left transition-colors',
          active ? 'border-primary/30 bg-primary/10' : 'hover:bg-accent'
        )}
        title={sessionRowLabel(item)}
      >
        <span
          className={cn(
            'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-[10px] font-semibold',
            active
              ? 'border-primary bg-primary text-primary-foreground'
              : 'border-border text-transparent group-hover:text-muted-foreground'
          )}
        >
          {active ? '✓' : ''}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-semibold text-foreground">{sessionPickerTitle(item)}</span>
            <span
              className={cn('shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold', platformTone(item.platform))}
            >
              {PLATFORM_LABELS[item.platform]}
            </span>
          </span>
          <span
            className="mt-1 block truncate font-mono text-[11px] text-muted-foreground"
            title={item.session.cwd || ''}
          >
            {item.session.cwd || '路径未知'}
          </span>
          <span className="mt-1 flex min-w-0 gap-2 truncate text-[10px] text-muted-foreground">
            <span className="font-mono" title={item.session.id}>
              {truncateId(item.session.id)}
            </span>
            <span>·</span>
            <span>{formatDate(item.session.lastActivity || item.session.timestamp)}</span>
            {item.agent ? <span className="truncate">· agent: {item.agent}</span> : null}
          </span>
        </span>
      </button>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="session-picker-dialog"
        className="top-[5%] max-h-[90dvh] max-w-4xl translate-y-0 gap-0 overflow-hidden p-0"
      >
        <div className="flex min-h-0 flex-col">
          <div className="border-b border-border px-5 py-4 pr-16">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-[10px] font-semibold tracking-[0.18em] text-primary">SESSIONS</div>
                <DialogTitle className="mt-1 text-xl">选择会话</DialogTitle>
                <DialogDescription className="mt-1 text-xs">按 Agent 平台快速定位目标会话</DialogDescription>
              </div>
              <button
                type="button"
                data-testid="session-picker-refresh"
                onClick={() => void loadSessions()}
                disabled={loading}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50"
                title="刷新会话列表"
              >
                <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} />
                刷新列表
              </button>
            </div>
            <div className="relative mt-4">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                autoFocus
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="按会话名称、路径或完整会话 ID 搜索..."
                aria-label="按会话名称、路径或完整会话 ID 搜索会话"
                data-testid="session-picker-search"
                className="h-10 pl-9 text-sm"
              />
            </div>
            <div data-testid="session-picker-id-search-hint" className="mt-1.5 text-[11px] text-muted-foreground">
              支持输入完整会话 ID 直接定位，例如 01a1f32c-04b9-76f3-bf79-78fe7c2d7ab5
            </div>
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[220px_minmax(0,1fr)]">
            <nav className="border-b border-border p-3 md:border-b-0 md:border-r" aria-label="Agent 平台筛选">
              <div className="grid max-h-40 grid-cols-2 gap-1 overflow-y-auto md:flex md:max-h-none md:flex-col">
                <button
                  type="button"
                  data-testid="session-picker-platform-all"
                  aria-pressed={platformFilter === 'all'}
                  onClick={() => selectPlatformFilter('all')}
                  className={cn(
                    'flex items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs',
                    platformFilter === 'all'
                      ? 'border-primary/25 bg-primary/10 font-semibold text-primary'
                      : 'border-transparent text-muted-foreground hover:bg-secondary hover:text-foreground'
                  )}
                >
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-gradient-to-br from-primary to-violet-500 text-[11px] text-white">
                    <Sparkles className="h-3 w-3" />
                  </span>
                  <span className="min-w-0 flex-1 truncate">全部平台</span>
                  <span className="tabular-nums">{items.length}</span>
                </button>
                {visiblePlatforms.map((platform) => (
                  <button
                    key={platform}
                    type="button"
                    data-testid="session-picker-platform"
                    aria-pressed={platformFilter === platform}
                    onClick={() => selectPlatformFilter(platform)}
                    className={cn(
                      'flex min-w-0 items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs',
                      platformFilter === platform
                        ? 'border-primary/25 bg-primary/10 font-semibold text-primary'
                        : 'border-transparent text-muted-foreground hover:bg-secondary hover:text-foreground'
                    )}
                    title={PLATFORM_LABELS[platform]}
                  >
                    <span
                      className={cn(
                        'flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[10px] font-bold',
                        platformTone(platform)
                      )}
                    >
                      {platformInitial(platform)}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{PLATFORM_LABELS[platform]}</span>
                    <span className="tabular-nums">{counts[platform] || 0}</span>
                  </button>
                ))}
              </div>
            </nav>

            <div
              className="min-h-0 overflow-y-auto p-3"
              data-testid="session-picker-results"
              role="listbox"
              aria-label="会话列表"
            >
              <div className="sticky top-0 z-10 mb-3 space-y-2 bg-background/95 pb-2 backdrop-blur-sm">
                <div className="flex min-w-0 items-center gap-2">
                  <div ref={projectMenuRef} className="relative min-w-0 flex-1">
                    <button
                      type="button"
                      data-testid="session-picker-project-selector"
                      aria-label="按项目筛选会话"
                      aria-expanded={projectMenuOpen}
                      onClick={() => setProjectMenuOpen((open) => !open)}
                      className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md border border-border bg-card px-2.5 text-left text-xs hover:border-primary/40"
                    >
                      <span className="flex min-w-0 flex-1 items-center gap-1 whitespace-nowrap">
                        <span className="min-w-0 truncate font-medium text-foreground" title={activeProject.name}>
                          {activeProject.name}
                        </span>
                        <span className="shrink-0 text-[10px] text-muted-foreground">
                          {activeProject.count} 个会话 ·{' '}
                          {platformFilter === 'all' ? '全部平台' : PLATFORM_LABELS[platformFilter]}
                        </span>
                      </span>
                      <ChevronDown
                        className={cn(
                          'h-3.5 w-3.5 shrink-0 text-primary transition-transform',
                          projectMenuOpen && 'rotate-180'
                        )}
                      />
                    </button>
                    {projectMenuOpen ? (
                      <div
                        role="dialog"
                        aria-label="选择项目"
                        className="absolute left-0 right-0 top-[calc(100%+6px)] z-20 overflow-hidden rounded-lg border border-border bg-popover p-2 shadow-soft-lg"
                      >
                        <div className="relative mb-2">
                          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                          <input
                            autoFocus
                            value={projectQuery}
                            onChange={(event) => setProjectQuery(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Escape') setProjectMenuOpen(false);
                            }}
                            placeholder="搜索项目名称或路径"
                            aria-label="搜索项目名称或路径"
                            className="h-8 w-full rounded-md border border-border/70 bg-secondary/50 pl-8 pr-2 text-xs outline-none focus:border-primary/50 focus:ring-2 focus:ring-primary/15"
                          />
                        </div>
                        <div className="max-h-56 space-y-1 overflow-y-auto">
                          <button
                            type="button"
                            data-testid="session-picker-project-all"
                            onClick={() => {
                              updateScope({
                                project: ALL_PROJECTS,
                                year: ALL_PERIODS,
                                month: ALL_PERIODS,
                              });
                              setProjectMenuOpen(false);
                              setProjectQuery('');
                            }}
                            className={cn(
                              'flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-xs',
                              scope.project === ALL_PROJECTS ? 'bg-primary/10 text-primary' : 'hover:bg-secondary/70'
                            )}
                          >
                            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-primary text-[10px] font-semibold text-primary-foreground">
                              A
                            </span>
                            <span className="min-w-0 flex-1 truncate">全部项目</span>
                            <span className="tabular-nums text-muted-foreground">
                              {projectOptions.reduce((sum, project) => sum + project.count, 0)}
                            </span>
                            {scope.project === ALL_PROJECTS ? <Check className="h-3.5 w-3.5 text-primary" /> : null}
                          </button>
                          {visibleProjects.length ? (
                            visibleProjects.map((project) => (
                              <button
                                key={project.key}
                                type="button"
                                data-testid="session-picker-project-option"
                                onClick={() => {
                                  updateScope({
                                    project: project.key,
                                    year: ALL_PERIODS,
                                    month: ALL_PERIODS,
                                  });
                                  setProjectMenuOpen(false);
                                  setProjectQuery('');
                                }}
                                title={project.path || project.name}
                                className={cn(
                                  'flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-xs',
                                  scope.project === project.key ? 'bg-primary/10 text-primary' : 'hover:bg-secondary/70'
                                )}
                              >
                                <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-secondary text-[10px] font-semibold text-foreground">
                                  {project.name.slice(0, 1).toUpperCase()}
                                </span>
                                <span className="min-w-0 flex-1">
                                  <span className="block truncate font-medium">{project.name}</span>
                                  <span className="block truncate text-[10px] text-muted-foreground">
                                    {project.path || '未设置路径'} · {project.count} 个会话
                                  </span>
                                </span>
                                {scope.project === project.key ? (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-primary" />
                                ) : null}
                              </button>
                            ))
                          ) : (
                            <div className="px-2 py-3 text-xs text-muted-foreground">没有匹配的项目。</div>
                          )}
                        </div>
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    aria-expanded={advancedOpen}
                    aria-label="日期筛选"
                    title="日期筛选"
                    onClick={() => setAdvancedOpen((open) => !open)}
                    className={cn(
                      'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-secondary hover:text-foreground',
                      advancedOpen && 'border-primary/40 bg-primary/10 text-primary'
                    )}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                  </button>
                  {structuredFilterActive ? (
                    <button
                      type="button"
                      aria-label="清除会话筛选"
                      title="清除项目、状态和日期筛选"
                      onClick={resetStructuredFilters}
                      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-secondary hover:text-foreground"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="按状态筛选会话">
                  <button
                    type="button"
                    data-testid="session-picker-status-all"
                    aria-pressed={scope.status === null}
                    onClick={() => updateScope({ status: null })}
                    className={cn(
                      'inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium tabular-nums',
                      scope.status === null
                        ? 'border-primary/40 bg-primary/10 text-primary'
                        : 'border-border/70 bg-card/70 text-muted-foreground hover:border-border hover:text-foreground'
                    )}
                  >
                    全部 <span className="text-foreground/80">{statusCounts.total}</span>
                  </button>
                  {SESSION_STATUS_KINDS.map((kind) => {
                    const active = scope.status === kind;
                    return (
                      <button
                        key={kind}
                        type="button"
                        data-testid={`session-picker-status-${kind}`}
                        aria-pressed={active}
                        title={STATUS_META[kind].hint}
                        onClick={() => updateScope({ status: active ? null : kind })}
                        className={cn(
                          'inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] font-medium tabular-nums',
                          active
                            ? `${STATUS_TONES[kind]} border-current`
                            : 'border-border/70 bg-card/70 text-muted-foreground hover:border-border hover:text-foreground'
                        )}
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 rounded-full',
                            kind === 'working'
                              ? 'bg-emerald-500'
                              : kind === 'needs_follow_up'
                                ? 'bg-amber-500'
                                : kind === 'done'
                                  ? 'bg-blue-500'
                                  : 'bg-slate-400'
                          )}
                        />
                        {STATUS_META[kind].label} <span className="text-foreground/80">{statusCounts[kind]}</span>
                      </button>
                    );
                  })}
                </div>
                {advancedOpen ? (
                  <div className="flex items-center gap-1.5 rounded-md border border-border/70 bg-card/70 p-2">
                    <CalendarRange className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    <Select
                      value={scope.year}
                      onValueChange={(value) => updateScope({ year: value, month: ALL_PERIODS })}
                    >
                      <SelectTrigger className="h-7 min-w-0 flex-1 text-xs" aria-label="筛选年份">
                        <SelectValue placeholder="全部年份" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={ALL_PERIODS}>全部年份</SelectItem>
                        {periodOptions.years.map((year) => (
                          <SelectItem key={year} value={year}>
                            {periodLabel(year, 'year')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Select value={scope.month} onValueChange={(value) => updateScope({ month: value })}>
                      <SelectTrigger className="h-7 min-w-0 flex-1 text-xs" aria-label="筛选月份">
                        <SelectValue placeholder="全部月份" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={ALL_PERIODS}>全部月份</SelectItem>
                        {periodOptions.months.map((month) => (
                          <SelectItem key={month} value={month}>
                            {periodLabel(month, 'month')}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                ) : null}
                <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                  <span>
                    {query.trim() ? `${visibleItems.length} / ${items.length} 个会话` : `${visibleItems.length} 个会话`}
                  </span>
                  <span>{scope.project === ALL_PROJECTS ? '项目筛选作用于全部结果' : '已限定当前项目'}</span>
                </div>
              </div>
              {loading ? (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">正在加载会话...</div>
              ) : null}
              {!loading && error ? (
                <div className="px-3 py-8 text-center text-sm text-destructive">加载失败：{error}</div>
              ) : null}
              {!loading && !idLookupLoading && !error && !visibleItems.length ? (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">
                  {items.length || idLookupItems.length ? '没有匹配的会话' : '未发现会话'}
                </div>
              ) : null}
              {!loading && idLookupLoading ? (
                <div className="px-3 py-8 text-center text-sm text-muted-foreground">正在按完整会话 ID 查找...</div>
              ) : null}
              {!loading && !error && visibleItems.length ? (
                <div className="space-y-3">
                  {showRecent ? (
                    <section className="overflow-hidden rounded-lg border border-primary/20 bg-primary/[0.02]">
                      <div className="flex items-center gap-2 border-b border-border bg-secondary/40 px-3 py-2 text-xs">
                        <span className="h-2 w-2 rounded-full bg-emerald-500" />
                        <strong>最近使用 · 全平台</strong>
                        <span className="text-muted-foreground">{Math.min(3, visibleItems.length)} 个</span>
                      </div>
                      <div className="p-1">{visibleItems.slice(0, 3).map(renderRow)}</div>
                    </section>
                  ) : null}
                  {[...grouped.entries()].map(([platform, rows]) => (
                    <section key={platform} className="overflow-hidden rounded-lg border border-border">
                      <div className="flex items-center gap-2 border-b border-border bg-secondary/35 px-3 py-2 text-xs">
                        <span className={cn('rounded px-1.5 py-0.5 text-[10px] font-semibold', platformTone(platform))}>
                          {PLATFORM_LABELS[platform]}
                        </span>
                        <strong className="truncate">{PLATFORM_LABELS[platform]}</strong>
                        <span className="text-muted-foreground">{rows.length} 个会话</span>
                      </div>
                      <div className="p-1">{rows.map(renderRow)}</div>
                    </section>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border px-5 py-2.5 text-[11px] text-muted-foreground">
            <span>{loading ? '正在读取各平台会话' : `${visibleItems.length} / ${items.length} 个会话`}</span>
            {partialErrors.length ? (
              <span title={partialErrors.join('、')}>部分平台加载失败：{partialErrors.join('、')}</span>
            ) : null}
            <span className="ml-auto">完整路径悬浮查看</span>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
