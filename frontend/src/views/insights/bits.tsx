// Small presentational pieces shared by the two insights variants.

import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** Legacy token compact format: 1.2M / 3.4K / 999 */
export function fmtTokens(total: number): string {
  return total >= 1_000_000
    ? `${(total / 1_000_000).toFixed(1)}M`
    : total >= 1_000
      ? `${(total / 1_000).toFixed(1)}K`
      : total.toString();
}

export function formatNumber(value: unknown): string {
  return typeof value === 'number' ? value.toLocaleString() : '0';
}

/** 📍/🌐 scope chip (legacy .scope-chip) */
export function ScopeChip({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-secondary px-2 py-0.5 align-middle text-xs font-normal tracking-normal text-muted-foreground">
      {children}
    </span>
  );
}

/** Overview stat card (legacy .insight-card) */
export function StatCard({
  value,
  label,
  tone,
}: {
  value: ReactNode;
  label: string;
  tone?: 'error' | 'token' | 'cost';
}) {
  return (
    <div className="app-surface min-w-0 flex-1 basis-36 px-4 py-4">
      <div
        className={cn(
          'break-words text-2xl font-semibold tabular-nums tracking-tight',
          tone === 'error' && 'text-destructive',
          tone === 'token' && 'text-primary',
          tone === 'cost' && 'text-emerald-600'
        )}
      >
        {value}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

/** Horizontal usage bar (legacy .tool-stats-bar) */
export function UsageBar({ pct, error }: { pct: number; error?: boolean }) {
  return (
    <div className="h-1.5 w-full min-w-[80px] overflow-hidden rounded bg-secondary">
      <div className={cn('h-full rounded', error ? 'bg-destructive' : 'bg-primary')} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Section card wrapper (legacy .insight-section) */
export function InsightSection({
  title,
  children,
  className,
}: {
  title?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn('app-surface min-w-0 p-4 sm:p-5', className)}>
      {title != null && <h3 className="mb-4 text-sm font-semibold text-foreground">{title}</h3>}
      {children}
    </section>
  );
}

/**
 * 全局分析 / 本会话分析 segmented control. `active` reflects what is actually
 * rendered; the sticky user choice lives in the store and never morphs
 * implicitly (legacy insightsScopeSegHtml + bindInsightsScopeSeg).
 */
export function InsightsScopeSeg({
  active,
  hasSession,
  onChange,
}: {
  active: 'global' | 'session';
  hasSession: boolean;
  onChange: (scope: 'global' | 'session') => void;
}) {
  const segBtn = (scope: 'global' | 'session', label: string, title: string, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active === scope}
      title={title}
      onClick={() => {
        if (!disabled && scope !== active) onChange(scope);
      }}
      className={cn(
        '-mb-px shrink-0 border-b-2 px-3 py-2.5 text-sm transition-colors',
        active === scope
          ? 'border-primary font-medium text-primary'
          : 'border-transparent text-muted-foreground hover:text-foreground',
        disabled && 'cursor-not-allowed opacity-50 hover:text-muted-foreground'
      )}
    >
      {label}
    </button>
  );
  return (
    <div className="flex min-w-0 items-center gap-3 overflow-x-auto border-b border-border">
      {segBtn('global', '全局分析', '聚合当前平台所有会话的统计')}
      {segBtn('session', '本会话分析', hasSession ? '仅分析当前选中的会话' : '需先选中会话', !hasSession)}
    </div>
  );
}
