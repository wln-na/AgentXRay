// 「待办」：跨会话的任务待办视图。
//
// 解决的问题：会话一多，注意力就被新会话带走，某个会话「还差一半」这件事只留在
// 记忆里。这个视图把每个会话的目的（模型判定的任务主题）和未完成任务摊开，按未完成
// 数量排序，点一下就跳到那个会话并滚到对应消息。
//
// 数据来自 GET /api/tasks/index —— 只读分析缓存，绝不会因为打开这一页而产生模型调用。

import type { QueryClient } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ListTodo, RefreshCw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import type { Platform, SessionTaskSummary } from '@/api/types';
import { parseTimestampMs } from '@/lib/pure';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { sessionsListOptions } from '@/views/sessions/queries';
import { StatusPill } from '@/views/sessions/StatusPill';
import { PLAT_BADGE } from '@/views/sessions/searchHits';
import type { SessionFacts } from '@/views/sessions/sessionFacts';
import { deriveSessionStatus, formatRelativeTime } from '@/views/sessions/sessionStatus';
import { useTasksIndex } from '@/views/sessions/tasksIndex';

type Filter = 'unfinished' | 'all';

const METHOD_LABEL: Record<string, string> = {
  llm: '模型分析',
  heuristic: '本地切分',
  none: '无内容',
};

/** Project just enough of a triage row to reuse the shared status derivation. */
function factsOf(row: SessionTaskSummary): SessionFacts {
  return {
    lastActivityAt: parseTimestampMs(row.lastActivity ?? row.generatedAt ?? null),
    startedAt: null,
    userCount: row.userCount ?? 0,
    assistantCount: row.assistantCount ?? 0,
    archived: row.archived === true,
    lastRole: row.lastRole === 'user' || row.lastRole === 'assistant' ? row.lastRole : null,
    lastTurnOutcome:
      row.lastTurnOutcome === 'delivered' || row.lastTurnOutcome === 'interrupted' || row.lastTurnOutcome === 'empty'
        ? row.lastTurnOutcome
        : null,
  };
}

function statusOf(row: SessionTaskSummary) {
  return deriveSessionStatus(factsOf(row));
}

function projectName(cwd?: string | null): string | null {
  if (!cwd) return null;
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

/** Jump to the session — same plumbing as the nav search, so scroll/flash match. */
async function openTriageRow(
  queryClient: QueryClient,
  row: SessionTaskSummary,
  messageId?: string | null
): Promise<void> {
  const store = useAppStore.getState();
  const plat = row.platform as Platform;
  const agent = row.agent || '';
  if (plat !== store.platform) store.setPlatform(plat);
  if (agent && agent !== useAppStore.getState().selectedAgent) store.setSelectedAgent(agent);
  store.setView('sessions');
  try {
    const list = await queryClient.fetchQuery(
      sessionsListOptions({
        platform: plat,
        agent,
        includeArchived: true,
        settings: useAppStore.getState().settings,
        limit: 500,
      })
    );
    const found = list.sessions.find((session) => session.id === row.sessionId);
    if (!found) {
      toast.error('会话已不在列表里（可能已被清理）');
      return;
    }
    useAppStore.getState().setViewingChildAgent(null);
    useAppStore.getState().setSelectedSessionId(found.id);
    if (messageId) useAppStore.getState().requestScrollToMessage(messageId);
  } catch (error) {
    toast.error(`打开会话失败: ${(error as Error).message}`);
  }
}

function TaskChip({ row }: { row: SessionTaskSummary }) {
  const total = row.total || 0;
  const done = Math.max(0, total - (row.unfinished || 0));
  return (
    <span
      className="inline-flex items-center rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground"
      title={`共 ${total} 个任务，已完成 ${done} 个`}
      data-testid="triage-progress"
    >
      任务 {done}/{total}
    </span>
  );
}

function MethodLine({ row }: { row: SessionTaskSummary }) {
  const method = row.method || (row.source === 'llm' ? 'llm' : 'heuristic');
  return (
    <span
      className="text-[11px] text-muted-foreground/80"
      title={row.generatedAt ? `分析于 ${row.generatedAt}` : undefined}
      data-testid="triage-method"
    >
      {METHOD_LABEL[method] || method}
      {row.llmModel ? ` · ${row.llmModel}` : ''}
    </span>
  );
}

/** Only rendered when the 「含低置信度」 toggle is on: marks rows the default view hides. */
function LowConfidenceChip() {
  return (
    <span
      className="inline-flex shrink-0 items-center rounded-full bg-[var(--st-need)]/15 px-2 py-0.5 text-[11px] text-[var(--st-need)]"
      title="模型未给出可靠的任务分组（低置信度或推断结果），默认不展示"
      data-testid="triage-low-confidence"
    >
      低置信度
    </span>
  );
}

function TriageRow({ row, onOpen }: { row: SessionTaskSummary; onOpen: () => void }) {
  const status = statusOf(row);
  const project = projectName(row.cwd);
  const [badge, tint] = PLAT_BADGE[row.platform] || [row.platform, 'currentColor'];
  const hidden = Math.max(0, row.unfinished - 3);
  return (
    <li className="border-b border-border/60 last:border-b-0">
      <button
        type="button"
        onClick={onOpen}
        className="group flex w-full min-w-0 flex-col gap-2 px-4 py-4 text-left transition-colors hover:bg-secondary/50"
        data-testid="triage-row"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
          <span className="shrink-0 font-medium" style={{ color: tint }}>
            {badge}
          </span>
          {row.agent ? <span className="max-w-40 truncate text-muted-foreground/70">{row.agent}</span> : null}
          {project ? <span className="min-w-0 max-w-48 truncate text-muted-foreground/70">{project}</span> : null}
          <StatusPill tone={status.tone} label={status.label} hint={status.hint} />
          {!row.trustworthy ? <LowConfidenceChip /> : null}
          <span className="ml-auto shrink-0">{formatRelativeTime(parseTimestampMs(row.lastActivity ?? null))}</span>
        </div>
        <div className="flex items-start gap-2">
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">
            {row.purpose || row.title || row.sessionId}
          </span>
          <ArrowRight className="mt-0.5 h-3.5 w-3.5 shrink-0 text-transparent transition-colors group-hover:text-muted-foreground" />
        </div>
        {row.purposeDetail ? (
          <div className="line-clamp-1 text-[12px] text-muted-foreground">{row.purposeDetail}</div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          <TaskChip row={row} />
          {row.unfinishedTasks.slice(0, 3).map((task) => (
            <span
              key={task.key}
              className={cn(
                'inline-flex min-w-0 max-w-full items-center rounded-md px-2 py-0.5 text-[11px] sm:max-w-[22rem]',
                task.status === 'in_progress'
                  ? 'bg-[var(--st-work)]/15 text-[var(--st-work)]'
                  : 'bg-secondary text-muted-foreground'
              )}
              title={task.title}
            >
              <span className="truncate">{task.title}</span>
            </span>
          ))}
          {hidden > 0 ? <span className="text-[11px] text-muted-foreground">还有 {hidden} 个</span> : null}
          <span className="ml-auto">
            <MethodLine row={row} />
          </span>
        </div>
      </button>
    </li>
  );
}

export function TriageView() {
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<Filter>('unfinished');
  const [includeEmpty, setIncludeEmpty] = useState(false);
  const { byKey, hasData, isLoading, isFetching, error, refetch } = useTasksIndex(includeEmpty);

  const all = useMemo(() => [...byKey.values()], [byKey]);
  const rows = useMemo(() => {
    const base = filter === 'unfinished' ? all.filter((row) => row.unfinished > 0) : all;
    return [...base].sort((a, b) => {
      if (b.unfinished !== a.unfinished) return b.unfinished - a.unfinished;
      return String(b.lastActivity || b.generatedAt || '').localeCompare(String(a.lastActivity || a.generatedAt || ''));
    });
  }, [all, filter]);
  const unfinishedTotal = useMemo(() => all.reduce((sum, row) => sum + (row.unfinished || 0), 0), [all]);
  const lowConfidenceTotal = useMemo(() => all.filter((row) => !row.trustworthy).length, [all]);

  return (
    <div className="app-page min-w-0 space-y-5 [[hidden]_&]:!hidden" data-testid="triage-view">
      <header className="app-page-header work-page-header flex flex-wrap items-start justify-between gap-4">
        <div className="work-page-title">
          <span className="work-page-icon">
            <ListTodo className="h-5 w-5" />
          </span>
          <div className="min-w-0 space-y-1.5">
            <span className="work-page-eyebrow">跨会话行动项</span>
            <h2 className="text-xl font-semibold tracking-tight">未完成任务</h2>
            <p className="text-sm text-muted-foreground" data-testid="triage-count">
              {all.length
                ? `${all.length} 个会话有分析缓存，合计 ${unfinishedTotal} 个未完成任务`
                : hasData
                  ? '还没有任何会话被分析过任务'
                  : error
                    ? '任务索引暂不可用'
                    : '正在读取分析缓存…'}
            </p>
          </div>
        </div>
        <div className="work-page-toolbar flex max-w-full flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => setIncludeEmpty((value) => !value)}
            aria-pressed={includeEmpty}
            title="显示分析置信度低或由本地推断得出的会话（模型未给出可靠的任务分组）"
            data-testid="triage-include-empty"
            className={cn(
              'inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs transition-colors',
              includeEmpty
                ? 'border-primary/30 bg-primary/5 text-primary'
                : 'border-border text-muted-foreground hover:text-foreground'
            )}
          >
            含低置信度
            {includeEmpty && lowConfidenceTotal > 0 ? (
              <span className="text-[11px] text-muted-foreground">{lowConfidenceTotal}</span>
            ) : null}
          </button>
          <div className="inline-flex gap-2 border-b border-border text-xs">
            {(
              [
                ['unfinished', '未完成'],
                ['all', '全部'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => setFilter(value)}
                aria-pressed={filter === value}
                className={cn(
                  '-mb-px border-b-2 px-2.5 py-2 transition-colors',
                  filter === value
                    ? 'border-primary font-medium text-primary'
                    : 'border-transparent text-muted-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => refetch()}
            title="重新读取分析缓存"
            aria-label="重新读取分析缓存"
            disabled={isFetching}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
          </button>
        </div>
      </header>

      <div className="min-w-0">
        {error ? (
          <div role="alert" className="mb-4 space-y-2 rounded-md border border-destructive/30 p-4 text-sm">
            <p className="break-words text-destructive">读取任务索引失败：{error.message}</p>
            {hasData ? <p className="text-muted-foreground">下方保留上次读取的缓存，可能不是最新结果。</p> : null}
            <button
              type="button"
              onClick={() => refetch()}
              disabled={isFetching}
              className="text-primary disabled:opacity-50"
            >
              {isFetching ? '重试中…' : '重试'}
            </button>
          </div>
        ) : null}
        {isLoading && !error ? (
          <p role="status" className="py-10 text-center text-sm text-muted-foreground">
            正在读取分析缓存…
          </p>
        ) : rows.length === 0 && hasData ? (
          <div className="space-y-2 py-10 text-center text-sm text-muted-foreground">
            <p>没有需要跟进的任务。</p>
            <p className="text-[12px]">
              这里只展示已分析过的会话：在任一会话的「任务进度」面板点「重新分析」即可写入缓存。
            </p>
          </div>
        ) : rows.length > 0 ? (
          <ul className="app-surface overflow-hidden">
            {rows.map((row) => (
              <TriageRow
                key={`${row.platform}\0${row.sessionId}`}
                row={row}
                onOpen={() => void openTriageRow(queryClient, row, row.unfinishedTasks[0]?.statusMessageId)}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}
