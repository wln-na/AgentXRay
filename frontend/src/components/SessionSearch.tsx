// Nav-bar session search. Replaces the old sidebar 输入过滤 input: typing
// filters session summaries on the server, and a debounced
// full-text query across the current platform refines it and feeds the
// match-reason dropdown. ⌘K still opens the all-platform CmdkDialog.

import { useQueryClient } from '@tanstack/react-query';
import { Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getSessions, searchSessions } from '@/api/client';
import type { SearchResult } from '@/api/types';
import { PLATFORM_LABELS } from '@/api/types';
import { cn } from '@/lib/utils';
import { dirForPlatform, useAppStore } from '@/store';
import { CmdkDialog } from '@/views/sessions/CmdkDialog';
import { ALL_PROJECTS, sessionSearchScopeKey } from '@/views/sessions/navigationScope';
import { sessionScopeRequest } from '@/views/sessions/queries';
import { openSearchHit, SOURCE_LABELS } from '@/views/sessions/searchHits';

const DEBOUNCE_MS = 300;

interface FullTextState {
  scopeKey: string;
  query: string;
  results: SearchResult[];
  error: string;
}

export function SessionSearch({ disabled = false }: { disabled?: boolean }) {
  const platform = useAppStore((s) => s.platform);
  const scope = useAppStore((s) => s.sessionScope);
  const agent = useAppStore((s) => s.selectedAgent);
  const includeArchived = useAppStore((s) => s.includeArchived);
  const settings = useAppStore((s) => s.settings);
  const searchTerm = useAppStore((s) => s.searchTerm);
  const setSearchTerm = useAppStore((s) => s.setSearchTerm);
  const setSearchMatchedIds = useAppStore((s) => s.setSearchMatchedIds);
  const clearSearch = useAppStore((s) => s.clearSearch);
  const queryClient = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const seqRef = useRef(0);
  const [fullText, setFullText] = useState<FullTextState | null>(null);
  const [searching, setSearching] = useState(false);
  // Full-text hits are opt-in: they only constrain the list after the user asks,
  // so a slow/empty full-text pass never makes already-visible rows vanish.
  const [onlyHits, setOnlyHits] = useState(false);
  const [cmdkOpen, setCmdkOpen] = useState(false);
  const [cmdkSeed, setCmdkSeed] = useState('');
  const [open, setOpen] = useState(false);

  const scopeKey = `${sessionSearchScopeKey(platform, agent, scope, searchTerm)}:${includeArchived}`;
  const currentResponse = () => {
    const state = useAppStore.getState();
    return (
      `${sessionSearchScopeKey(state.platform, state.selectedAgent, state.sessionScope, state.searchTerm)}:${state.includeArchived}` ===
        scopeKey && state.settings === settings
    );
  };
  const scopedIds = useMemo(
    () =>
      new Set(
        fullText?.scopeKey === scopeKey
          ? fullText.results.flatMap((result) => (result.sessionId ? [result.sessionId] : []))
          : []
      ),
    [fullText, scopeKey]
  );
  const scopedResults = (fullText?.scopeKey === scopeKey ? fullText.results : []).filter(
    (result) => result.platform === platform && !result.history && !!result.sessionId && scopedIds.has(result.sessionId)
  );

  const runFullText = async (q: string) => {
    const seq = ++seqRef.current;
    if (!q) {
      setFullText(null);
      setSearchMatchedIds(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    try {
      const results = await searchSessions(q, settings, platform);
      if (seq !== seqRef.current || !currentResponse()) return;
      const candidates = results.filter(
        (result) => result.platform === platform && !result.history && !!result.sessionId
      );
      // Check transcript hits against the complete project/status/date scope,
      // including matches on cursor pages that have not been loaded yet.
      const allowed = candidates.length
        ? await getSessions(platform, {
            ...sessionScopeRequest(scope),
            agent: agent || undefined,
            dir: dirForPlatform(settings, platform) || undefined,
            includeArchived,
            ids: JSON.stringify([...new Set(candidates.map((result) => result.sessionId))]),
            limit: 0,
          })
        : null;
      if (seq !== seqRef.current || !currentResponse()) return;
      const allowedIds = new Set(allowed?.sessions.map((session) => session.id));
      setFullText({
        scopeKey,
        query: q,
        results: candidates.filter(
          (result) => result.sessionId !== null && result.sessionId !== undefined && allowedIds.has(result.sessionId)
        ),
        error: '',
      });
    } catch (err) {
      if (seq !== seqRef.current || !currentResponse()) return;
      setFullText({ scopeKey, query: q, results: [], error: (err as Error).message });
      setSearchMatchedIds(null);
    } finally {
      if (seq === seqRef.current && currentResponse()) setSearching(false);
    }
  };

  // Debounced full-text pass. The local substring filter in SessionList keeps
  // working while this is in flight, so the list never blanks on a slow query.
  useEffect(() => {
    window.clearTimeout(timerRef.current);
    seqRef.current++;
    setFullText(null);
    setSearchMatchedIds(null);
    const q = searchTerm.trim();
    if (!q) {
      seqRef.current++;
      setFullText(null);
      setSearching(false);
      return;
    }
    setSearching(true);
    timerRef.current = window.setTimeout(() => void runFullText(q), DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timerRef.current);
      seqRef.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopeKey, settings, disabled]);

  // Platform switch and ⌘K live here now that the sidebar no longer owns them.
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCmdkSeed('');
        setCmdkOpen((value) => !value);
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  const hitIds = scopedResults.flatMap((result) => (result.sessionId ? [result.sessionId] : []));
  const hitIdsKey = JSON.stringify(hitIds);
  const hitCount = new Set(hitIds).size;

  // Apply/unapply the full-text constraint; clearing the term always releases it.
  useEffect(() => {
    if (!onlyHits || !searchTerm.trim() || searching || fullText?.scopeKey !== scopeKey) {
      setSearchMatchedIds(null);
      return;
    }
    setSearchMatchedIds(hitIds);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onlyHits, scopeKey, hitIdsKey, searching]);

  useEffect(() => {
    if (!searchTerm.trim()) setOnlyHits(false);
  }, [searchTerm]);
  const visible = open && !!searchTerm.trim();

  return (
    <div className="app-session-search relative min-w-0" data-testid="session-search">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
        <input
          ref={inputRef}
          type="search"
          value={searchTerm}
          disabled={disabled}
          onChange={(event) => setSearchTerm(event.target.value)}
          onFocus={() => {
            const state = useAppStore.getState();
            if (state.view !== 'sessions') state.setView('sessions');
            setOpen(true);
          }}
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              clearSearch();
              setOpen(false);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              setOpen(false);
            }
          }}
          placeholder={
            disabled ? '切换到会话视图后搜索' : scope.project === ALL_PROJECTS ? '搜索当前平台会话' : '搜索当前项目会话'
          }
          title="按当前平台、项目和状态搜索标题、路径或会话 ID；⌘K：全平台搜索"
          maxLength={500}
          aria-label="搜索会话"
          className={cn(
            'h-[34px] w-full rounded-md border border-border bg-background/60 pl-8 pr-28 text-xs outline-none',
            'placeholder:text-muted-foreground focus:border-primary/40 focus:ring-2 focus:ring-primary/10',
            disabled && 'cursor-not-allowed opacity-60'
          )}
        />
        {searchTerm ? (
          <button
            type="button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={clearSearch}
            title="清除搜索（Esc）"
            aria-label="清除搜索"
            className="absolute right-[84px] top-1/2 -translate-y-1/2 rounded p-0.5 text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        ) : null}
        <span className="pointer-events-none absolute right-10 top-1/2 -translate-y-1/2 rounded bg-secondary px-1.5 py-1 text-[9px] text-muted-foreground">
          {scope.project === ALL_PROJECTS ? '当前平台' : '当前项目'}
        </span>
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            setCmdkSeed('');
            setCmdkOpen(true);
          }}
          title="全平台全局搜索（⌘K / Ctrl+K）"
          className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded border border-border px-1 py-0.5 text-[10px] text-muted-foreground hover:text-foreground"
        >
          ⌘K
        </button>
      </div>

      {visible ? (
        <div
          data-testid="session-search-results"
          className="popover absolute right-0 top-[calc(100%+6px)] z-50 w-[min(92vw,520px)] rounded-lg border border-border bg-popover p-1 shadow-xl"
        >
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-[11px] text-muted-foreground">
            <span className="min-w-0 truncate">
              {searching
                ? '搜索中…'
                : fullText?.error
                  ? `全文搜索失败：${fullText.error}`
                  : fullText
                    ? `${PLATFORM_LABELS[platform]} · 当前范围 ${hitCount} 个会话全文命中`
                    : '正在筛选当前范围的会话'}
            </span>
            {fullText?.error ? (
              <button
                type="button"
                className="shrink-0 text-primary hover:underline"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void runFullText(searchTerm.trim())}
              >
                重试
              </button>
            ) : hitCount > 0 ? (
              <button
                type="button"
                data-testid="session-search-only-hits"
                aria-pressed={onlyHits}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setOnlyHits((value) => !value)}
                className={cn(
                  'shrink-0 rounded border px-1.5 py-0.5 transition-colors',
                  onlyHits
                    ? 'border-primary/40 bg-primary/10 text-primary'
                    : 'border-border text-muted-foreground hover:text-foreground'
                )}
              >
                {onlyHits ? `仅看命中 ${hitCount}` : `只看全文命中 ${hitCount}`}
              </button>
            ) : (
              <span className="shrink-0 opacity-70">⌘K 全平台搜索</span>
            )}
          </div>
          {!searching && fullText && scopedResults.length === 0 ? (
            <div className="px-2 py-3 text-xs text-muted-foreground">
              当前范围没有全文命中「{fullText.query}」。可调整关键词、项目或状态筛选。
            </div>
          ) : null}
          <div className="max-h-[320px] overflow-y-auto">
            {scopedResults.slice(0, 20).map((result) => {
              const match = result.matches[0];
              const clickable = !result.history && !!result.sessionId;
              return (
                <button
                  key={`${result.platform}-${result.sessionId || result.project}-${match?.timestamp || match?.snippet?.slice(0, 12)}`}
                  type="button"
                  disabled={!clickable}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    if (!currentResponse() || !scopedIds.has(result.sessionId || '')) return;
                    setOpen(false);
                    void openSearchHit(queryClient, { result, match, clickable: true }, searchTerm);
                  }}
                  className={cn(
                    'block w-full rounded-md px-2 py-1.5 text-left text-xs',
                    clickable ? 'hover:bg-accent' : 'cursor-default opacity-70'
                  )}
                >
                  <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                    <span>{SOURCE_LABELS[match?.source || ''] || match?.role || '会话'}</span>
                    {match?.toolName ? <span className="font-mono">{match.toolName}</span> : null}
                    {match?.timestamp ? <span>{new Date(match.timestamp).toLocaleString()}</span> : null}
                    {result.history ? <span>已清理</span> : null}
                  </div>
                  <div className="truncate text-foreground/90">{match?.snippet || result.sessionId}</div>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <CmdkDialog open={cmdkOpen} onOpenChange={setCmdkOpen} seedQuery={cmdkSeed} />
    </div>
  );
}
