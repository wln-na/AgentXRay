import { ChevronDown, ChevronUp, Loader2, PanelRight, Search, SlidersHorizontal, X } from 'lucide-react';
import type { KeyboardEvent, ReactElement, ReactNode } from 'react';
import { cn } from '@/lib/utils';
import type { ReaderMode } from './readerTypes';

export interface ReaderToolbarProps {
  mode: ReaderMode;
  onModeChange: (mode: ReaderMode) => void;
  query: string;
  onQueryChange: (query: string) => void;
  hitIndex: number;
  hitCount: number;
  onPreviousHit: () => void;
  onNextHit: () => void;
  outlineOpen: boolean;
  onToggleOutline: () => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  optionsOpen: boolean;
  onToggleOptions: () => void;
  children?: ReactNode;
  disabled?: boolean;
  hasMoreBefore: boolean;
  loadingMore: boolean;
  onLoadOlder: () => void;
  order?: 'oldest-first' | 'newest-first';
  onOrderChange?: (order: 'oldest-first' | 'newest-first') => void;
}

const iconButton =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40';

export function ReaderToolbar({
  mode,
  onModeChange,
  query,
  onQueryChange,
  hitIndex,
  hitCount,
  onPreviousHit,
  onNextHit,
  outlineOpen,
  onToggleOutline,
  searchOpen,
  onToggleSearch,
  optionsOpen,
  onToggleOptions,
  children,
  disabled = false,
  hasMoreBefore,
  loadingMore,
  onLoadOlder,
  order = 'oldest-first',
  onOrderChange,
}: ReaderToolbarProps): ReactElement {
  const hasQuery = query.trim().length > 0;
  const count = hasQuery ? Math.max(0, hitCount) : 0;
  const currentHit = count > 0 && hitIndex >= 0 ? Math.min(hitIndex + 1, count) : 0;

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    // Enter must remain available to the IME while choosing a Chinese candidate.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onQueryChange('');
      onToggleSearch();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      if (count > 0) (event.shiftKey ? onPreviousHit : onNextHit)();
    }
  }

  return (
    <section aria-label="会话阅读工具" className="shrink-0 border-b border-border bg-background">
      <div className="flex min-h-10 min-w-0 items-center gap-1 px-2 sm:px-4">
        {children}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label="查找"
            title="查找已加载内容"
            aria-expanded={searchOpen}
            onClick={onToggleSearch}
            disabled={disabled}
            className={cn(iconButton, searchOpen && 'bg-accent')}
          >
            <Search aria-hidden="true" className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="阅读选项"
            title="阅读选项"
            aria-expanded={optionsOpen}
            onClick={onToggleOptions}
            disabled={disabled}
            className={cn(iconButton, optionsOpen && 'bg-accent')}
          >
            <SlidersHorizontal aria-hidden="true" className="h-4 w-4" />
          </button>
          <button
            id="session-sidebar-trigger"
            type="button"
            aria-label="切换会话侧栏"
            title="概览、任务与目录"
            aria-expanded={outlineOpen}
            onClick={onToggleOutline}
            className={cn(iconButton, outlineOpen && 'bg-accent')}
          >
            <PanelRight aria-hidden="true" className="h-4 w-4" />
          </button>
        </div>
      </div>
      {optionsOpen && !disabled && (
        <fieldset
          aria-label="阅读设置"
          className="flex flex-wrap items-center gap-2 border-t border-border/50 px-3 py-2"
        >
          <fieldset aria-label="阅读模式" className="inline-flex shrink-0 rounded-lg bg-muted p-0.5">
            {(['all', 'conversation'] as const).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={mode === value}
                onClick={() => onModeChange(value)}
                className={cn(
                  'rounded-md px-3 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  mode === value
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {value === 'all' ? '全部' : '仅对话'}
              </button>
            ))}
          </fieldset>
          {onOrderChange && (
            <select
              aria-label="阅读顺序"
              value={order}
              onChange={(event) =>
                onOrderChange(event.target.value === 'newest-first' ? 'newest-first' : 'oldest-first')
              }
              className="h-8 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="oldest-first">从旧到新</option>
              <option value="newest-first">从新到旧</option>
            </select>
          )}
        </fieldset>
      )}
      {searchOpen && !disabled && (
        <div className="border-t border-border/50 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <search aria-label="查找已加载内容" className="flex min-w-0 flex-1 basis-64 items-center gap-0.5">
              <div className="relative min-w-0 flex-1">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2 top-2 h-4 w-4 text-muted-foreground"
                />
                <input
                  type="text"
                  aria-label="查找已加载内容"
                  placeholder="查找已加载内容"
                  title="Enter 下一处 · Shift+Enter 上一处 · Escape 清空"
                  value={query}
                  onChange={(event) => onQueryChange(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  className="h-8 w-full rounded-md border border-input bg-background pl-8 pr-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              </div>
              <output
                aria-label="查找命中数"
                aria-live="polite"
                aria-atomic="true"
                className="shrink-0 px-1 text-xs tabular-nums text-muted-foreground"
              >
                {currentHit}/{count}
              </output>
              <button
                type="button"
                aria-label="上一处"
                title="上一处（Shift+Enter）"
                disabled={count === 0}
                onClick={onPreviousHit}
                className={iconButton}
              >
                <ChevronUp aria-hidden="true" className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="下一处"
                title="下一处（Enter）"
                disabled={count === 0}
                onClick={onNextHit}
                className={iconButton}
              >
                <ChevronDown aria-hidden="true" className="h-4 w-4" />
              </button>
              <button
                type="button"
                aria-label="关闭查找"
                title="关闭查找"
                onClick={onToggleSearch}
                className={iconButton}
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </button>
            </search>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
            <span>查找范围：已加载内容{hasMoreBefore ? ' · 还有更早历史未加载' : ''}</span>
            {hasMoreBefore && (
              <button
                type="button"
                disabled={loadingMore}
                aria-busy={loadingMore}
                onClick={onLoadOlder}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
              >
                {loadingMore && <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />}
                {loadingMore ? '正在加载…' : '加载更早消息'}
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
