import { Activity, MessageSquare } from 'lucide-react';
import type { SessionDetail } from '@/api/types';
import { useAppStore } from '@/store';
import { HeaderActions } from './HeaderActions';
import { useSessionSummaries } from './queries';
import type { SseStatus } from './useSessionSse';

/** One compact row above the reader; descriptive metadata lives in the sidebar. */
export function SessionHeader({
  detail,
  sessionView = 'messages',
  onSessionViewChange,
  sseStatus = 'off',
}: {
  detail: SessionDetail;
  sessionView?: 'messages' | 'trace';
  onSessionViewChange?: (view: 'messages' | 'trace') => void;
  sseStatus?: SseStatus;
}) {
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const { data: sessions } = useSessionSummaries();
  const selectedSummary = sessions?.find((session) => session.id === selectedSessionId);
  const title =
    selectedSummary?.title ||
    (typeof detail.session?.title === 'string' ? detail.session.title : '') ||
    detail.session?.id ||
    selectedSessionId;

  return (
    <header
      className="flex min-h-11 min-w-0 shrink-0 items-center gap-3 border-b border-border px-3 sm:px-4"
      data-testid="session-header"
    >
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={title}>
        {title}
      </h2>
      <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">本机</span>
      <nav aria-label="会话视图" className="flex shrink-0 items-center gap-0.5 rounded-md bg-muted/70 p-0.5">
        {(['messages', 'trace'] as const).map((view) => (
          <button
            key={view}
            type="button"
            aria-current={sessionView === view ? 'page' : undefined}
            aria-pressed={sessionView === view}
            onClick={() => onSessionViewChange?.(view)}
            className="inline-flex h-7 items-center gap-1.5 rounded px-2 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {view === 'messages' ? (
              <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
            ) : (
              <Activity aria-hidden="true" className="h-3.5 w-3.5" />
            )}
            {view === 'messages' ? '对话' : '轨迹'}
          </button>
        ))}
      </nav>
      {sseStatus === 'live' ? (
        <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline" title="实时连接正常">
          实时更新中
        </span>
      ) : sseStatus === 'error' ? (
        <span className="shrink-0 text-[11px] text-destructive" title="实时连接中断，将自动重试">
          实时连接中断
        </span>
      ) : null}
      <HeaderActions detail={detail} />
    </header>
  );
}
