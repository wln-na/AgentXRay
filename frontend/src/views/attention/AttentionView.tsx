import { type UseQueryResult, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CircleHelp, ExternalLink, Inbox, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import {
  getAttentionInterventionStatus,
  getWorkItemHistory,
  getWorkItemNotificationSettings,
  mergeWorkItems,
  sendAttentionIntervention,
  splitWorkItem,
  updateWorkItemNotificationSettings,
} from '@/api/client';
import type {
  AttentionIntervention,
  AttentionKind,
  AttentionSessionRef,
  AttentionTargetContext,
  WorkItem,
  WorkItemDecisionRecord,
  WorkItemHistoryResponse,
  WorkItemNotificationSettings,
  WorkItemTurnEventRecord,
} from '@/api/types';
import { PLATFORM_LABELS } from '@/api/types';
import { parseTimestampMs } from '@/lib/pure';
import { cn } from '@/lib/utils';
import { formatRelativeTime } from '@/views/sessions/sessionStatus';
import {
  createAttentionHandoff,
  loadAttentionTarget,
  openAttentionSession,
  optimizeAttentionPrompt,
  sessionLifecycleAction,
  useWorkItems,
} from './attention';
import {
  groupInterventionProgress,
  type InterventionProgressEntry,
  type InterventionProgressGroup,
  isMissingIntervention,
  normalizeInterventionIds,
} from './interventionProgress';
import { MemoryArchivePanel } from './MemoryArchivePanel';
import { sessionIdentity } from './sessionIdentity';
import { groupTodoItems } from './todoGroups';

const PROGRESS_STORAGE = 'agentxray:attention-interventions';

const KIND_LABELS: Record<AttentionKind, string> = {
  needs_follow_up: '待跟进',
  unfinished_task: '任务',
  blocked: '阻塞',
  attention_conflict: '注意力冲突',
};

const PRIORITY_LABELS = { critical: '紧急', high: '高', medium: '中', low: '低' } as const;

const WORK_ITEM_PROGRESS_LABELS: Record<WorkItem['progress'], string> = {
  running: '进行中',
  waiting_user: '需要你',
  blocked: '已阻塞',
  completed: '已完成',
};

const ANALYSIS_METHOD_LABELS: Record<string, string> = {
  llm: '模型分析',
  heuristic: '本地切分',
  none: '无内容',
};

function platformLabel(platform: string): string {
  return platform === 'multi' ? '多平台' : PLATFORM_LABELS[platform as keyof typeof PLATFORM_LABELS] || platform;
}

function compactWorkItemTitle(item: WorkItem): string {
  const title = (item.task_analysis?.purpose || item.title || '').replace(/^(跟进|阻塞|注意力冲突)：\s*/, '').trim();
  return title || item.title;
}

function compactWorkItemStatus(item: WorkItem): string {
  if (item.lifecycle === 'archived') return '已归档';
  if (item.lifecycle === 'deleted') return '已删除';
  if (item.kind === 'attention_conflict') return '注意力冲突';
  return WORK_ITEM_PROGRESS_LABELS[item.progress];
}

function uniqueLabels(values: string[], exclusions: string[]): string[] {
  const seen = new Set(exclusions.filter(Boolean));
  return values
    .map((value) => value.trim())
    .filter((value) => {
      if (!value || seen.has(value)) return false;
      seen.add(value);
      return true;
    });
}

function uniqueEvidenceRows(
  item: WorkItem
): { entry: AttentionSessionRef['evidence'][number]; ref: AttentionSessionRef | null }[] {
  const seen = new Set<string>();
  return [
    ...item.evidence.map((entry) => ({ entry, ref: null })),
    ...item.session_refs.flatMap((ref) => ref.evidence.map((entry) => ({ entry, ref }))),
  ].filter(({ entry }) => {
    const key = entry.message_id || `${entry.type}:${entry.label}:${entry.value}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function ConfidenceBadge({ value }: { value: WorkItem['confidence'] }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-[11px]',
        value === 'high'
          ? 'bg-[var(--st-done)]/15 text-[var(--st-done)]'
          : value === 'medium'
            ? 'bg-[var(--st-work)]/15 text-[var(--st-work)]'
            : 'bg-[var(--st-need)]/15 text-[var(--st-need)]'
      )}
      data-testid="attention-confidence"
    >
      {value === 'high' ? '高置信度' : value === 'medium' ? '中置信度' : '低置信度'}
    </span>
  );
}

const PROGRESS_LABELS: Record<AttentionIntervention['status'], string> = {
  created: '等待确认发送',
  sending: '正在发送',
  awaiting_agent: '已收到发送回执，等待代理响应',
  advanced: '已收到助手回复',
  delivery_unknown: '发送结果未知，请先检查目标会话',
  failed: '发送失败，可检查目标后重试',
  expired: '上下文已过期，请重新发起介入并确认',
};

function workItemDeepLink(workItemId: string): string {
  const url = new URL(window.location.href);
  url.searchParams.set('view', 'attention');
  url.searchParams.set('work_item_id', workItemId);
  return url.toString();
}
const DECISION_STATUS_LABELS: Record<WorkItemDecisionRecord['status'], string> = {
  awaiting_approval: '等待人工审批',
  auto_sent: '低风险自动发送',
  approved_sent: '人工批准后发送',
  completed: '决策完成',
  turn_completed: '已观察到 turn 完成',
  failed: '决策或发送失败',
  delivery_unknown: '发送结果未知',
  expired: '决策已过期',
};

const TURN_EVENT_LABELS: Record<WorkItemTurnEventRecord['status'], string> = {
  pending: '等待推进',
  completed: '已触发下一次推进',
  failed: '推进失败',
  stopped: '已停止自动推进',
};

function savedInterventions(): string[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(PROGRESS_STORAGE) || '[]');
    return normalizeInterventionIds(value);
  } catch {
    return [];
  }
}

function rememberIntervention(id: string) {
  try {
    const current = normalizeInterventionIds(JSON.parse(sessionStorage.getItem(PROGRESS_STORAGE) || '[]'));
    sessionStorage.setItem(PROGRESS_STORAGE, JSON.stringify(normalizeInterventionIds([id, ...current])));
  } catch {
    /* Storage is optional. */
  }
}

type ProgressQueryEntry = InterventionProgressEntry & {
  query: UseQueryResult<{ intervention: AttentionIntervention }, Error>;
};

function InterventionProgressList({
  handoffIds,
  onMissing,
  onDismiss,
}: {
  handoffIds: string[];
  onMissing: (id: string) => void;
  onDismiss: (id: string) => void;
}) {
  const queries = useQueries({
    queries: handoffIds.map((handoffId) => ({
      queryKey: ['attention-intervention', handoffId],
      queryFn: () => getAttentionInterventionStatus(handoffId),
      staleTime: 0,
      retry: false,
      refetchOnWindowFocus: 'always' as const,
    })),
  });
  const entries = handoffIds.map((handoffId, index) => ({
    handoffId,
    intervention: queries[index].data?.intervention,
    query: queries[index],
  }));
  useEffect(() => {
    for (const entry of entries) {
      if (!entry.query.isFetching && isMissingIntervention(entry.query.error)) onMissing(entry.handoffId);
    }
  }, [entries, onMissing]);
  const visible = entries.filter((entry) => entry.query.isFetching || !isMissingIntervention(entry.query.error));
  return (
    <section className="space-y-2" aria-label="人工介入进度">
      {groupInterventionProgress(visible).map((group) => (
        <InterventionProgress key={group.current.handoffId} group={group} onDismiss={onDismiss} />
      ))}
    </section>
  );
}

function InterventionProgress({
  group,
  onDismiss,
}: {
  group: InterventionProgressGroup<ProgressQueryEntry>;
  onDismiss: (id: string) => void;
}) {
  const queryClient = useQueryClient();
  const { handoffId, intervention, query } = group.current;
  const needsCheck = group.entries.filter(
    (entry) =>
      entry.query.error ||
      entry.intervention?.error ||
      ['failed', 'expired', 'delivery_unknown'].includes(entry.intervention?.status || '')
  ).length;
  const ref = intervention?.session_refs.find(
    (entry) =>
      entry.platform === intervention.platform &&
      entry.session_id === intervention.session_id &&
      (entry.agent || null) === intervention.agent
  );
  return (
    <article className="rounded-lg border border-border bg-card px-4 py-3 text-xs" data-testid="intervention-progress">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="min-w-0 flex-1 truncate">{intervention?.title || '介入进度'}</strong>
        <button
          type="button"
          disabled={group.entries.some((entry) => entry.query.isFetching)}
          onClick={() => {
            for (const entry of group.entries) void entry.query.refetch();
          }}
          className="text-primary disabled:opacity-50"
        >
          刷新介入状态
        </button>
        {intervention && ref ? (
          <button
            type="button"
            className="text-primary"
            onClick={() =>
              void openAttentionSession(
                queryClient,
                { evidence: [] },
                ref,
                intervention.phase_evidence?.message_id || null
              )
            }
          >
            查看目标会话
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            for (const entry of group.entries) onDismiss(entry.handoffId);
          }}
          className="text-muted-foreground hover:text-foreground"
          aria-label={`移除介入进度提示 ${handoffId}`}
          title="仅移除此进度提示，不会取消已发送的介入"
        >
          移除提示
        </button>
      </div>
      {group.entries.length > 1 ? (
        <details className="mt-2 text-muted-foreground" data-testid="intervention-progress-records">
          <summary className="cursor-pointer">
            已合并 {group.entries.length} 条相同问题的记录
            {needsCheck ? `（${needsCheck} 条需检查）` : ''}
          </summary>
          <ul className="mt-2 space-y-2">
            {group.entries.map((entry) => (
              <li key={entry.handoffId} className="break-all text-[11px]">
                {entry.handoffId} · {entry.intervention ? PROGRESS_LABELS[entry.intervention.status] : '状态未知'}
                {entry.query.error || entry.intervention?.error ? (
                  <p className="text-destructive" role="alert">
                    {entry.query.error?.message || entry.intervention?.error}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <p className="mt-1 break-all text-[11px] text-muted-foreground">介入编号：{handoffId}</p>
      <p className="mt-2 text-muted-foreground">
        {intervention
          ? PROGRESS_LABELS[intervention.status]
          : query.isLoading
            ? '读取介入状态…'
            : '暂时无法读取介入状态，请重试'}
      </p>
      {query.error ? (
        <p className="mt-1 break-words text-destructive" role="alert">
          读取介入状态失败：{query.error.message}
        </p>
      ) : null}
      {intervention ? (
        <p className="mt-1 truncate text-muted-foreground">
          {platformLabel(intervention.platform)} · {intervention.cwd || '目录未知'}
        </p>
      ) : null}
      {intervention?.error ? <p className="mt-1 text-destructive">{intervention.error}</p> : null}
    </article>
  );
}

function WorkItemHistoryPanel({ workItemId }: { workItemId: string }) {
  const pageSize = 20;
  const [decisionStatus, setDecisionStatus] = useState<WorkItemDecisionRecord['status'] | ''>('');
  const [turnStatus, setTurnStatus] = useState<WorkItemTurnEventRecord['status'] | ''>('');
  const [decisionOffset, setDecisionOffset] = useState(0);
  const [turnOffset, setTurnOffset] = useState(0);
  const query = useQuery({
    queryKey: ['work-item-history', workItemId, decisionStatus, turnStatus, decisionOffset, turnOffset],
    queryFn: () =>
      getWorkItemHistory(workItemId, {
        limit: pageSize,
        decisionOffset,
        turnOffset,
        decisionStatus: decisionStatus || undefined,
        turnStatus: turnStatus || undefined,
      }),
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: 'always',
  });
  const history: WorkItemHistoryResponse | undefined = query.data;
  const page = history?.page;
  const failures = (history?.turn_events || []).filter(
    (event) => event.status === 'failed' || event.status === 'stopped'
  );
  return (
    <section className="space-y-3" data-testid="work-item-history">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-xs">推进历史</strong>
        <span className="text-[11px] text-muted-foreground">
          {page
            ? `决策 ${history?.decisions.length || 0}/${page.decision_total} · 事件 ${history?.turn_events.length || 0}/${page.turn_event_total}`
            : '读取中…'}
        </span>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
          className="ml-auto text-[11px] text-primary disabled:opacity-50"
        >
          刷新历史
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-2 text-[11px]">
        <label className="inline-flex items-center gap-1 text-muted-foreground">
          决策状态
          <select
            value={decisionStatus}
            onChange={(event) => {
              setDecisionStatus(event.target.value as WorkItemDecisionRecord['status'] | '');
              setDecisionOffset(0);
            }}
            className="h-7 rounded-md border border-border bg-background px-1.5 text-[11px]"
          >
            <option value="">全部</option>
            {Object.entries(DECISION_STATUS_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="inline-flex items-center gap-1 text-muted-foreground">
          事件状态
          <select
            value={turnStatus}
            onChange={(event) => {
              setTurnStatus(event.target.value as WorkItemTurnEventRecord['status'] | '');
              setTurnOffset(0);
            }}
            className="h-7 rounded-md border border-border bg-background px-1.5 text-[11px]"
          >
            <option value="">全部</option>
            {Object.entries(TURN_EVENT_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {query.error ? (
        <p className="text-xs text-destructive">读取推进历史失败：{(query.error as Error).message}</p>
      ) : null}
      {failures.length ? (
        <div
          className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
          data-testid="work-item-history-failure"
        >
          {failures.length} 个 turn 事件需要处理：
          {failures
            .map((event) => `${TURN_EVENT_LABELS[event.status]}${event.last_error ? `（${event.last_error}）` : ''}`)
            .join('；')}
        </div>
      ) : null}
      {!query.isLoading && history && history.decisions.length === 0 && history.turn_events.length === 0 ? (
        <p className="text-xs text-muted-foreground">还没有自动推进记录。</p>
      ) : null}
      {(history?.decisions || []).length ? (
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-muted-foreground">DecisionRecord</div>
          {history?.decisions.map((decision) => {
            const finalPrompt =
              typeof decision.decision.final_prompt === 'string' ? decision.decision.final_prompt : '';
            const decisionType =
              typeof decision.decision.decision_type === 'string' ? decision.decision.decision_type : '未分类';
            return (
              <article
                key={decision.decision_id}
                className="rounded-md border border-border bg-background px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">{DECISION_STATUS_LABELS[decision.status] || decision.status}</span>
                  <span className="text-muted-foreground">{decisionType}</span>
                  {decision.decision.risk_level ? (
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px]">
                      风险 {String(decision.decision.risk_level)}
                    </span>
                  ) : null}
                  <span className="ml-auto text-[11px] text-muted-foreground">
                    {formatRelativeTime(parseTimestampMs(decision.created_at)) || decision.created_at}
                  </span>
                </div>
                {finalPrompt ? <p className="mt-1 line-clamp-3 text-muted-foreground">{finalPrompt}</p> : null}
                {decision.approval ? (
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    审批：{decision.approval.status}
                    {decision.approval.error ? ` · ${decision.approval.error}` : ''}
                  </p>
                ) : null}
              </article>
            );
          })}
          <div className="flex items-center justify-end gap-2 text-[11px] text-muted-foreground">
            <button
              type="button"
              disabled={decisionOffset === 0 || query.isFetching}
              onClick={() => setDecisionOffset((value) => Math.max(0, value - pageSize))}
              className="text-primary disabled:opacity-40"
              data-testid="work-item-history-decision-prev"
            >
              上一页
            </button>
            <span>第 {Math.floor(decisionOffset / pageSize) + 1} 页</span>
            <button
              type="button"
              disabled={!page?.has_more_decisions || query.isFetching}
              onClick={() => setDecisionOffset((value) => value + pageSize)}
              className="text-primary disabled:opacity-40"
              data-testid="work-item-history-decision-next"
            >
              下一页
            </button>
          </div>
        </div>
      ) : null}
      {(history?.turn_events || []).length ? (
        <div className="space-y-2">
          <div className="text-[11px] font-medium text-muted-foreground">turn 事件</div>
          {history?.turn_events.map((event) => (
            <article
              key={event.event_id}
              className={cn(
                'rounded-md border px-3 py-2 text-xs',
                event.status === 'failed' || event.status === 'stopped'
                  ? 'border-destructive/30 bg-destructive/5 text-destructive'
                  : 'border-border bg-background'
              )}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{TURN_EVENT_LABELS[event.status] || event.status}</span>
                <span className="text-[11px] text-muted-foreground">{event.handoff_id}</span>
                <span className="ml-auto text-[11px] text-muted-foreground">
                  {formatRelativeTime(parseTimestampMs(event.created_at)) || event.created_at}
                </span>
              </div>
              {event.last_error ? <p className="mt-1">{event.last_error}</p> : null}
            </article>
          ))}
          <div className="flex items-center justify-end gap-2 text-[11px] text-muted-foreground">
            <button
              type="button"
              disabled={turnOffset === 0 || query.isFetching}
              onClick={() => setTurnOffset((value) => Math.max(0, value - pageSize))}
              className="text-primary disabled:opacity-40"
              data-testid="work-item-history-turn-prev"
            >
              上一页
            </button>
            <span>第 {Math.floor(turnOffset / pageSize) + 1} 页</span>
            <button
              type="button"
              disabled={!page?.has_more_turn_events || query.isFetching}
              onClick={() => setTurnOffset((value) => value + pageSize)}
              className="text-primary disabled:opacity-40"
              data-testid="work-item-history-turn-next"
            >
              下一页
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function primarySessionRef(item: WorkItem): AttentionSessionRef | null {
  return (
    item.session_refs.find((ref) => ref.lifecycle === 'active' && ref.operable !== false) ||
    item.session_refs[0] ||
    null
  );
}

function sameSessionRef(left: AttentionSessionRef | null | undefined, right: AttentionSessionRef): boolean {
  return Boolean(
    left &&
      left.platform === right.platform &&
      left.session_id === right.session_id &&
      (left.agent || '') === (right.agent || '')
  );
}

function WorkItemBoardCard({
  item,
  selected,
  onSelect,
  onOpen,
  focused,
}: {
  item: WorkItem;
  selected: boolean;
  onSelect: (selected: boolean) => void;
  onOpen: () => void;
  focused: boolean;
}) {
  return (
    <article
      id={`work-item-${item.work_item_id}`}
      className={cn(
        'relative rounded-lg border border-border bg-card transition-colors hover:border-primary/35 hover:bg-primary/[0.025]',
        focused && 'ring-2 ring-primary/60'
      )}
      data-testid="attention-item"
      data-focused={focused || undefined}
    >
      <label
        className="absolute left-2 top-2.5 z-10 inline-flex h-5 w-5 items-center justify-center rounded bg-card/90"
        title="选择工作事项"
      >
        <input
          type="checkbox"
          checked={selected}
          onChange={(event) => onSelect(event.target.checked)}
          aria-label={`选择工作事项 ${item.title}`}
          data-testid="work-item-select"
          className="h-3.5 w-3.5"
        />
      </label>
      <button
        type="button"
        className="block w-full min-w-0 px-3 py-3 pl-8 text-left"
        onClick={onOpen}
        data-testid="todo-card-open"
      >
        <div className="flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
          <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5">{platformLabel(item.platform)}</span>
          <span>{item.session_refs.length} session</span>
          <span className="ml-auto shrink-0">
            {formatRelativeTime(parseTimestampMs(item.last_activity)) || '时间未知'}
          </span>
        </div>
        <div className="mt-1.5 line-clamp-2 text-sm font-medium leading-5 text-foreground" title={item.title}>
          {item.title}
        </div>
        {item.task_analysis ? (
          <div
            className="mt-1 truncate text-[11px] text-muted-foreground"
            data-testid="todo-analysis-meta"
            title={item.task_analysis.generated_at ? `分析于 ${item.task_analysis.generated_at}` : undefined}
          >
            {item.task_analysis.method
              ? `${ANALYSIS_METHOD_LABELS[item.task_analysis.method] || item.task_analysis.method}`
              : '任务分析'}
            {item.task_analysis.model ? ` · ${item.task_analysis.model}` : ''} · 任务 {item.task_analysis.completed}/
            {item.task_analysis.total}
          </div>
        ) : null}
        <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
          <span className="rounded-full bg-secondary px-1.5 py-0.5">{KIND_LABELS[item.kind]}</span>
          <span className="rounded-full bg-secondary px-1.5 py-0.5">优先级 {PRIORITY_LABELS[item.priority]}</span>
          <span
            className={cn(
              'rounded-full px-1.5 py-0.5',
              item.confidence === 'high'
                ? 'bg-[var(--st-done)]/15 text-[var(--st-done)]'
                : item.confidence === 'medium'
                  ? 'bg-[var(--st-work)]/15 text-[var(--st-work)]'
                  : 'bg-[var(--st-need)]/15 text-[var(--st-need)]'
            )}
          >
            {item.confidence === 'high' ? '高置信度' : item.confidence === 'medium' ? '中置信度' : '低置信度'}
          </span>
        </div>
      </button>
    </article>
  );
}

function AttentionCard({
  item,
  onOpen,
  onCreated,
  onChanged,
  selected = false,
  onSelect,
  onSplit,
  focused = false,
  muted = false,
  onToggleMute,
  embedded = false,
  currentRef,
}: {
  item: WorkItem;
  onOpen: (ref: AttentionSessionRef, id?: string) => void;
  onCreated?: (handoffId: string) => void;
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  onChanged: () => void;
  onSplit?: (item: WorkItem) => void;
  focused?: boolean;
  muted?: boolean;
  onToggleMute?: (muted: boolean) => void;
  embedded?: boolean;
  currentRef?: AttentionSessionRef | null;
}) {
  const [expanded, setExpanded] = useState(embedded);
  const [historyOpen, setHistoryOpen] = useState(focused);
  useEffect(() => {
    if (focused) setHistoryOpen(true);
  }, [focused]);
  const [target, setTarget] = useState<AttentionSessionRef | null>(null);
  const [context, setContext] = useState<AttentionTargetContext | null>(null);
  const [request, setRequest] = useState('');
  const [optimizedPrompt, setOptimizedPrompt] = useState('');
  const [optimizedQuestions, setOptimizedQuestions] = useState<string[]>([]);
  const [rationale, setRationale] = useState<string | null>(null);
  const [loadingTarget, setLoadingTarget] = useState(false);
  const [optimizing, setOptimizing] = useState(false);
  const [sending, setSending] = useState(false);
  const [archiveTarget, setArchiveTarget] = useState<AttentionSessionRef | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [intervention, setIntervention] = useState<AttentionIntervention | null>(null);
  const [panelError, setPanelError] = useState<string | null>(null);
  const targetRevision = useRef(0);
  const optimizationRevision = useRef(0);

  function closeTarget() {
    if (sending) return;
    targetRevision.current += 1;
    optimizationRevision.current += 1;
    setTarget(null);
    setContext(null);
    setOptimizing(false);
    setLoadingTarget(false);
    setRequest('');
    setOptimizedPrompt('');
    setOptimizedQuestions([]);
    setConfirmed(false);
    setPanelError(null);
  }

  async function lockTarget(ref: AttentionSessionRef) {
    if (sending || archiving) return;
    setArchiveTarget(null);
    if (ref.operable === false || ref.lifecycle === 'archived' || ref.lifecycle === 'deleted') {
      setPanelError(ref.lifecycle === 'deleted' ? '该 session 已删除，无法介入。' : '该 session 已归档，请先恢复。');
      return;
    }
    const revision = ++targetRevision.current;
    optimizationRevision.current += 1;
    setOptimizing(false);
    setTarget(ref);
    setRequest('');
    setContext(null);
    setIntervention(null);
    setOptimizedPrompt('');
    setOptimizedQuestions([]);
    setRationale(null);
    setConfirmed(false);
    setPanelError(null);
    setLoadingTarget(true);
    try {
      const loaded = await loadAttentionTarget(item, ref);
      if (revision === targetRevision.current) setContext(loaded);
    } catch (error) {
      if (revision === targetRevision.current) setPanelError(`目标不可用：${(error as Error).message}`);
    } finally {
      if (revision === targetRevision.current) setLoadingTarget(false);
    }
  }

  function updateRequest(value: string) {
    optimizationRevision.current += 1;
    setOptimizing(false);
    setRequest(value);
    setOptimizedPrompt('');
    setOptimizedQuestions([]);
    setRationale(null);
    setConfirmed(false);
  }

  async function optimize() {
    if (!context || !request.trim()) return;
    const revision = ++optimizationRevision.current;
    setOptimizing(true);
    setConfirmed(false);
    setPanelError(null);
    try {
      const result = await optimizeAttentionPrompt(context, request.trim());
      if (revision !== optimizationRevision.current) return;
      setConfirmed(false);
      setOptimizedPrompt(result.rewrite);
      setOptimizedQuestions(result.questions || []);
      setRationale(result.rationale);
    } catch (error) {
      if (revision === optimizationRevision.current) setPanelError(`优化失败：${(error as Error).message}`);
    } finally {
      if (revision === optimizationRevision.current) setOptimizing(false);
    }
  }

  async function confirmAndSend() {
    if (!target || !context || !optimizedPrompt.trim() || !confirmed || sending || optimizing) return;
    setSending(true);
    setPanelError(null);
    try {
      const created = await createAttentionHandoff(item, context.target, request.trim(), optimizedPrompt.trim());
      setIntervention(created);
      const sent = await sendAttentionIntervention(created.handoff_id, {
        message: optimizedPrompt.trim(),
        confirmed: true,
        idempotency_key: crypto.randomUUID(),
        target: created.target,
        target_fingerprint: created.target_fingerprint,
        snapshot_version: created.snapshot_version,
      });
      setIntervention(sent.intervention);
      onCreated?.(sent.intervention.handoff_id);
    } catch (error) {
      setPanelError(`发送失败：${(error as Error).message}`);
    } finally {
      setSending(false);
    }
  }

  if (embedded) {
    const focusRef = currentRef || primarySessionRef(item);
    const otherRefs = item.session_refs.filter((ref) => !sameSessionRef(focusRef, ref));
    const evidenceRows = uniqueEvidenceRows(item);
    const title = compactWorkItemTitle(item);
    const blockerItems = uniqueLabels(item.blockers, [item.reason, title, item.recommended_action]).slice(0, 3);
    const pendingItems = uniqueLabels(item.pending, [
      item.reason,
      title,
      item.recommended_action,
      ...blockerItems,
    ]).slice(0, 3);
    const canIntervene = Boolean(focusRef && focusRef.lifecycle === 'active' && focusRef.operable !== false);
    return (
      <article
        id={`work-item-${item.work_item_id}`}
        className="min-w-0 rounded-xl border border-border bg-card p-3"
        data-testid="attention-item"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px] text-muted-foreground">
          <span className="rounded-full bg-secondary px-2 py-0.5 text-foreground">{compactWorkItemStatus(item)}</span>
          {item.priority === 'critical' ? (
            <span className="rounded-full bg-[var(--st-need)]/15 px-2 py-0.5 text-[var(--st-need)]">紧急</span>
          ) : null}
          {item.confidence === 'low' ? (
            <span className="rounded-full bg-[var(--st-need)]/15 px-2 py-0.5 text-[var(--st-need)]">
              低置信度，请核对证据
            </span>
          ) : null}
        </div>
        <h3 className="mt-2 line-clamp-2 text-sm font-semibold leading-5 text-foreground" title={title}>
          {title}
        </h3>
        {item.reason && item.reason !== title ? (
          <p className="mt-1.5 line-clamp-2 text-xs leading-5 text-muted-foreground">{item.reason}</p>
        ) : null}
        {blockerItems.length ? (
          <p className="mt-2 line-clamp-2 rounded-md bg-destructive/5 px-2 py-1.5 text-[11px] text-destructive">
            阻塞：{blockerItems.join('；')}
          </p>
        ) : null}
        {pendingItems.length ? (
          <p className="mt-2 line-clamp-2 text-[11px] text-muted-foreground">待处理：{pendingItems.join('；')}</p>
        ) : null}
        <div className="mt-3 rounded-lg border border-primary/20 bg-primary/5 px-2.5 py-2">
          <div className="text-[10px] font-medium text-primary">下一步</div>
          <p className="mt-1 line-clamp-4 text-xs leading-5 text-foreground">{item.recommended_action}</p>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {canIntervene && focusRef ? (
            <button
              type="button"
              className="rounded-md bg-primary px-2.5 py-1.5 text-[11px] text-primary-foreground disabled:opacity-50"
              disabled={sending || archiving || sameSessionRef(target, focusRef)}
              onClick={() => void lockTarget(focusRef)}
              data-testid="attention-start-intervention"
            >
              {sameSessionRef(target, focusRef) ? '正在处理' : '继续处理'}
            </button>
          ) : null}
        </div>
        {otherRefs.length ? (
          <details
            className="mt-3 rounded-md border border-border/70 px-2.5 py-2"
            data-testid="work-item-other-sessions"
          >
            <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
              其他关联会话 {otherRefs.length}
            </summary>
            <div className="mt-2 space-y-2">
              {otherRefs.map((ref) => {
                const identity = sessionIdentity(item, ref, KIND_LABELS[item.kind]);
                return (
                  <button
                    key={`${ref.platform}:${ref.agent || ''}:${ref.session_id}`}
                    type="button"
                    className="flex w-full min-w-0 items-center gap-2 rounded-md border border-border/60 px-2 py-1.5 text-left text-[11px] hover:bg-secondary/50"
                    onClick={() => onOpen(ref)}
                    data-testid="attention-open-session"
                  >
                    <span className="min-w-0 flex-1 truncate">{identity.title || ref.session_id}</span>
                    <span className="shrink-0 text-primary">切换</span>
                  </button>
                );
              })}
            </div>
          </details>
        ) : null}
        {evidenceRows.length ? (
          <details className="mt-2 rounded-md border border-border/70 px-2.5 py-2" data-testid="attention-evidence">
            <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
              证据 {evidenceRows.length} 条
            </summary>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {evidenceRows.map(({ entry, ref }, index) => {
                const targetRef = ref || focusRef;
                return (
                  <button
                    key={`${entry.type}:${entry.message_id || index}`}
                    type="button"
                    disabled={!targetRef || !entry.message_id}
                    className="max-w-full truncate rounded-md bg-secondary px-2 py-1 text-left text-[10px] text-muted-foreground enabled:hover:text-foreground disabled:cursor-default disabled:opacity-70"
                    title={entry.message_id ? '跳转到支撑消息' : '该依据没有可跳转的消息 ID'}
                    onClick={() => targetRef && entry.message_id && onOpen(targetRef, entry.message_id)}
                    data-testid="attention-open-evidence"
                  >
                    {entry.label}
                    {entry.inferred ? ' · 推断' : ''}
                  </button>
                );
              })}
            </div>
          </details>
        ) : null}
        {panelError ? <div className="mt-2 text-[11px] text-destructive">{panelError}</div> : null}
        {target ? (
          <section className="mt-3 space-y-2 rounded-lg border border-primary/20 bg-primary/[0.03] p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-primary">继续处理当前会话</span>
              <button
                type="button"
                disabled={sending}
                onClick={closeTarget}
                className="text-[11px] text-muted-foreground hover:text-foreground disabled:opacity-50"
              >
                取消
              </button>
            </div>
            {loadingTarget ? <p className="text-[11px] text-muted-foreground">正在读取目标上下文…</p> : null}
            {context ? (
              <details className="rounded-md bg-secondary/60 px-2 py-1.5 text-[11px]">
                <summary className="cursor-pointer font-medium">查看目标上下文</summary>
                <div className="mt-1.5 space-y-1 text-muted-foreground">
                  <p>当前状态：{context.current_state || '未知'}</p>
                  <p>待处理：{context.pending.join('；') || '无'}</p>
                  {context.blockers.length ? (
                    <p className="text-destructive">阻塞：{context.blockers.join('；')}</p>
                  ) : null}
                </div>
              </details>
            ) : null}
            <label className="block text-[11px] font-medium" htmlFor={`intervention-request-${item.work_item_id}`}>
              希望代理继续处理什么
            </label>
            <textarea
              id={`intervention-request-${item.work_item_id}`}
              value={request}
              onChange={(event) => updateRequest(event.target.value)}
              placeholder="写下希望代理继续处理的内容"
              disabled={!context || loadingTarget || sending}
              className="min-h-16 w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
            />
            <button
              type="button"
              disabled={!context || !request.trim() || optimizing || sending}
              onClick={() => void optimize()}
              className="rounded-md border border-primary/40 px-2.5 py-1.5 text-[11px] text-primary disabled:opacity-50"
              data-testid="attention-optimize"
            >
              {optimizing ? '优化中…' : '优化提示词'}
            </button>
            {optimizedPrompt || optimizedQuestions.length ? (
              <div
                className="space-y-2 rounded-md border border-border bg-background p-2"
                data-testid="attention-optimized-panel"
              >
                <div className="text-[11px] font-medium">
                  {optimizedPrompt ? '优化后的提示词（可编辑）' : '需要先补充信息'}
                </div>
                {optimizedPrompt ? (
                  <textarea
                    value={optimizedPrompt}
                    onChange={(event) => {
                      optimizationRevision.current += 1;
                      setOptimizing(false);
                      setOptimizedPrompt(event.target.value);
                      setConfirmed(false);
                    }}
                    disabled={sending}
                    className="min-h-28 w-full rounded-md border border-border bg-background px-2 py-1.5 text-[11px] leading-5"
                    data-testid="attention-optimized-text"
                  />
                ) : null}
                {optimizedQuestions.length ? (
                  <ul className="list-disc space-y-1 rounded-md border border-[#d29922]/40 bg-[#d29922]/10 pl-5 pr-2 py-2 text-[11px] text-[#d29922]">
                    {optimizedQuestions.map((question) => (
                      <li key={question}>{question}</li>
                    ))}
                  </ul>
                ) : null}
                {rationale ? <p className="text-[10px] text-muted-foreground">优化说明：{rationale}</p> : null}
                {optimizedPrompt ? (
                  <label className="flex items-start gap-2 text-[11px]">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(event) => setConfirmed(event.target.checked)}
                      disabled={sending || optimizing}
                      data-testid="attention-confirm"
                    />
                    <span>我已确认目标会话和最终提示词，允许发送。</span>
                  </label>
                ) : null}
              </div>
            ) : null}
            {intervention?.status ? (
              <p className="text-[11px] text-muted-foreground">状态：{PROGRESS_LABELS[intervention.status]}</p>
            ) : null}
            {optimizedPrompt ? (
              <button
                type="button"
                disabled={!context || !optimizedPrompt.trim() || !confirmed || sending || optimizing}
                onClick={() => void confirmAndSend()}
                className="rounded-md bg-primary px-2.5 py-1.5 text-[11px] text-primary-foreground disabled:opacity-50"
                data-testid="attention-confirm-send"
              >
                {sending ? '发送中…' : '确认并发送'}
              </button>
            ) : null}
          </section>
        ) : null}
        {archiveTarget ? (
          <MemoryArchivePanel
            key={`${archiveTarget.platform}:${archiveTarget.agent || ''}:${archiveTarget.session_id}`}
            target={archiveTarget}
            onClose={() => setArchiveTarget(null)}
            onBusyChange={setArchiving}
            onArchived={() => {
              setArchiveTarget(null);
              onChanged();
            }}
          />
        ) : null}
        {focusRef ? (
          <details className="mt-2 text-[11px] text-muted-foreground">
            <summary className="cursor-pointer">更多操作</summary>
            <div className="mt-2 flex flex-wrap gap-3">
              <button
                type="button"
                className="text-primary"
                onClick={() => setHistoryOpen((value) => !value)}
                data-testid="work-item-history-toggle"
              >
                {historyOpen ? '收起推进历史' : '推进历史'}
              </button>
              {onToggleMute ? (
                <button
                  type="button"
                  className={cn('hover:underline', muted ? 'text-muted-foreground' : 'text-primary')}
                  onClick={() => onToggleMute(!muted)}
                  data-testid="work-item-mute-toggle"
                >
                  {muted ? '取消静音' : '静音通知'}
                </button>
              ) : null}
              {onSplit && item.session_refs.length > 1 ? (
                <button
                  type="button"
                  className="text-primary"
                  onClick={() => onSplit(item)}
                  disabled={sending || archiving}
                  data-testid="work-item-split"
                >
                  按 session 拆分
                </button>
              ) : null}
              {focusRef.lifecycle === 'active' ? (
                <button
                  type="button"
                  className="text-muted-foreground hover:text-foreground"
                  disabled={sending || archiving}
                  onClick={() => {
                    closeTarget();
                    setArchiveTarget(focusRef);
                  }}
                  data-testid="work-item-archive-session"
                >
                  提取记忆并归档
                </button>
              ) : null}
              {focusRef.lifecycle === 'archived' ? (
                <button
                  type="button"
                  className="text-primary"
                  disabled={sending || archiving}
                  onClick={() =>
                    void sessionLifecycleAction('restore', focusRef, '用户从会话任务栏恢复 session')
                      .then(onChanged)
                      .catch((error) => setPanelError(`恢复失败：${(error as Error).message}`))
                  }
                  data-testid="work-item-restore-session"
                >
                  恢复会话
                </button>
              ) : null}
              {focusRef.lifecycle !== 'deleted' ? (
                <button
                  type="button"
                  className="text-destructive"
                  disabled={sending || archiving}
                  onClick={() => {
                    if (window.confirm('删除后不可恢复，确认删除此 session 吗？')) {
                      void sessionLifecycleAction('delete', focusRef, '用户从会话任务栏删除 session')
                        .then(onChanged)
                        .catch((error) => setPanelError(`删除失败：${(error as Error).message}`));
                    }
                  }}
                  data-testid="work-item-delete-session"
                >
                  删除会话
                </button>
              ) : null}
            </div>
          </details>
        ) : null}
        {historyOpen ? <WorkItemHistoryPanel workItemId={item.work_item_id} /> : null}
      </article>
    );
  }

  return (
    <article
      id={`work-item-${item.work_item_id}`}
      className={cn(
        'rounded-xl border border-border bg-card shadow-soft-sm',
        embedded && 'rounded-lg bg-transparent shadow-none',
        focused && 'ring-2 ring-primary/60'
      )}
      data-testid="attention-item"
      data-focused={focused || undefined}
    >
      <div className={cn('flex flex-wrap items-start gap-3 px-4 py-4 sm:px-5', embedded && 'px-0 py-0')}>
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--st-need)]/12 text-[var(--st-need)]">
          {item.kind === 'attention_conflict' ? <AlertTriangle className="h-4 w-4" /> : <Inbox className="h-4 w-4" />}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            {onSelect ? (
              <label className="inline-flex items-center gap-1 text-foreground">
                <input
                  type="checkbox"
                  checked={selected}
                  onChange={(event) => onSelect(event.target.checked)}
                  aria-label={`选择工作事项 ${item.title}`}
                  data-testid="work-item-select"
                />
                工作事项
              </label>
            ) : (
              <span className="font-medium text-foreground">关联待办</span>
            )}
            <span className="font-medium text-foreground">{KIND_LABELS[item.kind]}</span>
            <span className="rounded-full bg-secondary px-2 py-0.5">优先级 {PRIORITY_LABELS[item.priority]}</span>
            <ConfidenceBadge value={item.confidence} />
            <span className="rounded-full bg-secondary px-2 py-0.5">
              {item.lifecycle === 'active' ? item.progress : item.lifecycle === 'archived' ? '已归档' : '已删除'}
            </span>
            <span>{platformLabel(item.platform)}</span>
            <span className="ml-auto">{formatRelativeTime(parseTimestampMs(item.last_activity)) || '时间未知'}</span>
          </div>
          <h3 className="text-sm font-semibold text-foreground">{item.title}</h3>
          <p className="text-sm leading-6 text-muted-foreground">{item.reason}</p>
          {item.task_analysis ? (
            <div
              className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground"
              data-testid="todo-analysis-meta"
              title={item.task_analysis.generated_at ? `分析于 ${item.task_analysis.generated_at}` : undefined}
            >
              {item.task_analysis.purpose_detail || item.task_analysis.purpose ? (
                <span
                  className="max-w-full truncate"
                  title={item.task_analysis.purpose_detail || item.task_analysis.purpose || undefined}
                >
                  任务主题：{item.task_analysis.purpose_detail || item.task_analysis.purpose}
                </span>
              ) : null}
              <span className="rounded-full bg-secondary px-2 py-0.5">
                任务 {item.task_analysis.completed}/{item.task_analysis.total}
              </span>
              {item.task_analysis.method ? (
                <span>
                  {ANALYSIS_METHOD_LABELS[item.task_analysis.method] || item.task_analysis.method}
                  {item.task_analysis.model ? ` · ${item.task_analysis.model}` : ''}
                </span>
              ) : null}
              {!item.task_analysis.trustworthy ? <span className="text-[var(--st-need)]">低置信度分析</span> : null}
            </div>
          ) : null}
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {item.project_path ? (
              <span className="max-w-full truncate rounded bg-secondary px-2 py-1">{item.project_path}</span>
            ) : null}
            <span>{item.session_refs.length} 个 session</span>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-primary hover:underline"
              disabled={sending || archiving}
              onClick={() => {
                if (expanded) closeTarget();
                if (expanded) setArchiveTarget(null);
                setExpanded((value) => !value);
              }}
              data-testid="attention-evidence-toggle"
            >
              <CircleHelp className="h-3.5 w-3.5" />
              {expanded ? '收起依据' : '查看依据'}
            </button>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-primary hover:underline"
              onClick={() => setHistoryOpen((value) => !value)}
              data-testid="work-item-history-toggle"
            >
              {historyOpen ? '收起推进历史' : '推进历史'}
            </button>
            {onToggleMute ? (
              <button
                type="button"
                className={cn(
                  'inline-flex items-center gap-1 hover:underline',
                  muted ? 'text-muted-foreground' : 'text-primary'
                )}
                onClick={() => onToggleMute(!muted)}
                data-testid="work-item-mute-toggle"
              >
                {muted ? '取消静音' : '静音通知'}
              </button>
            ) : null}
          </div>
          <div className="rounded-lg bg-secondary/60 px-3 py-2 text-xs text-foreground">
            <span className="font-medium">建议：</span> {item.recommended_action}
          </div>
        </div>
      </div>
      {expanded ? (
        <div className="space-y-3 border-t border-border/70 px-4 py-3 sm:px-5" data-testid="attention-evidence">
          <div className="flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
            {item.priority_reasons.map((reason) => (
              <span key={reason} className="rounded-full border border-border px-2 py-0.5">
                {reason}
              </span>
            ))}
          </div>
          {item.session_refs.map((ref) => {
            const identity = sessionIdentity(item, ref, KIND_LABELS[item.kind]);
            const isTarget =
              !!target &&
              target.platform === ref.platform &&
              target.session_id === ref.session_id &&
              (target.agent || null) === (ref.agent || null);
            const isArchiveTarget =
              !!archiveTarget &&
              archiveTarget.platform === ref.platform &&
              archiveTarget.session_id === ref.session_id &&
              (archiveTarget.agent || null) === (ref.agent || null);
            return (
              <div
                key={`${ref.platform}:${ref.agent || ''}:${ref.session_id}`}
                className={cn(
                  'rounded-lg px-3 py-3',
                  item.session_refs.length > 1 && 'border border-border/70',
                  isTarget && 'bg-primary/5 ring-1 ring-primary/20'
                )}
                data-testid="attention-session"
                data-session-id={ref.session_id}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className="min-w-0 flex-1 break-words text-xs font-medium"
                    data-testid="attention-session-title"
                  >
                    {identity.title || <span className="text-muted-foreground">会话操作</span>}
                  </span>
                  <button
                    type="button"
                    className="inline-flex shrink-0 items-center gap-1 text-xs text-primary hover:underline"
                    onClick={() => onOpen(ref)}
                    data-testid="attention-open-session"
                  >
                    {embedded ? '切换会话' : '打开 session'} <ExternalLink className="h-3 w-3" />
                  </button>
                  {ref.lifecycle === 'active' ? (
                    <button
                      type="button"
                      className="text-xs text-muted-foreground hover:text-foreground"
                      disabled={sending || archiving}
                      onClick={() => {
                        closeTarget();
                        setArchiveTarget(isArchiveTarget ? null : ref);
                      }}
                      data-testid="work-item-archive-session"
                    >
                      {isArchiveTarget ? '关闭记忆预览' : '提取记忆并归档'}
                    </button>
                  ) : null}
                  {ref.lifecycle === 'archived' ? (
                    <button
                      type="button"
                      className="text-xs text-primary hover:underline"
                      disabled={sending || archiving}
                      onClick={() =>
                        void sessionLifecycleAction('restore', ref, '用户从 Work Item 视图恢复 session')
                          .then(onChanged)
                          .catch((error) => setPanelError(`恢复失败：${(error as Error).message}`))
                      }
                      data-testid="work-item-restore-session"
                    >
                      恢复
                    </button>
                  ) : null}
                  {ref.lifecycle !== 'deleted' ? (
                    <button
                      type="button"
                      className="text-xs text-destructive hover:underline"
                      disabled={sending || archiving}
                      onClick={() => {
                        if (window.confirm('删除后不可恢复，确认删除此 session 吗？')) {
                          void sessionLifecycleAction('delete', ref, '用户从 Work Item 视图删除 session')
                            .then(onChanged)
                            .catch((error) => setPanelError(`删除失败：${(error as Error).message}`));
                        }
                      }}
                      data-testid="work-item-delete-session"
                    >
                      删除
                    </button>
                  ) : null}
                </div>
                {identity.platform || identity.directory ? (
                  <div
                    className="mt-1 break-all text-[11px] text-muted-foreground"
                    data-testid="attention-session-location"
                  >
                    {[identity.platform ? platformLabel(identity.platform) : null, identity.directory]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                ) : null}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {ref.evidence.map((entry, index) => (
                    <button
                      key={`${entry.type}:${entry.message_id || index}`}
                      type="button"
                      disabled={!entry.message_id}
                      className="rounded-md bg-secondary px-2 py-1 text-left text-[11px] text-muted-foreground enabled:hover:text-foreground disabled:cursor-default disabled:opacity-70"
                      onClick={() => entry.message_id && onOpen(ref, entry.message_id)}
                      title={entry.message_id ? '跳转到支撑消息' : '该依据没有可跳转的消息 ID'}
                      data-testid="attention-open-evidence"
                    >
                      {entry.label}
                      {entry.inferred ? ' · 推断' : ''}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={isTarget || sending || archiving || ref.operable === false || ref.lifecycle !== 'active'}
                  className="mt-3 rounded-md border border-primary/30 px-2 py-1 text-[11px] text-primary hover:bg-primary/5 disabled:cursor-default disabled:opacity-50"
                  onClick={() => void lockTarget(ref)}
                  data-testid="attention-start-intervention"
                >
                  {isTarget ? '正在介入此会话' : '开始人工介入'}
                </button>
                {isArchiveTarget ? (
                  <MemoryArchivePanel
                    key={`${ref.platform}:${ref.agent || ''}:${ref.session_id}`}
                    target={ref}
                    onClose={() => setArchiveTarget(null)}
                    onBusyChange={setArchiving}
                    onArchived={() => {
                      setArchiveTarget(null);
                      onChanged();
                    }}
                  />
                ) : null}
                {isTarget ? (
                  <section
                    className="mt-3 space-y-3 border-t border-primary/20 pt-4"
                    aria-label="人工介入当前会话"
                    data-testid="attention-intervention"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="text-xs font-semibold text-primary">人工介入</div>
                      <button
                        type="button"
                        disabled={sending}
                        onClick={closeTarget}
                        className="text-xs text-muted-foreground hover:text-foreground disabled:opacity-50"
                      >
                        取消介入
                      </button>
                    </div>
                    {loadingTarget ? (
                      <div className="mt-3 text-xs text-muted-foreground">正在加载目标上下文…</div>
                    ) : null}
                    {context ? (
                      <details className="rounded-md bg-secondary/60 px-3 py-2 text-xs">
                        <summary className="cursor-pointer font-medium">查看目标上下文</summary>
                        <div className="mt-2 space-y-2">
                          <div>
                            <span className="font-medium">当前状态：</span>
                            {context.current_state || '未知'}
                          </div>
                          <div>
                            <span className="font-medium">待处理：</span>
                            {context.pending.join('；') || '无'}
                          </div>
                          {context.blockers.length ? (
                            <div className="text-destructive">
                              <span className="font-medium">阻塞：</span>
                              {context.blockers.join('；')}
                            </div>
                          ) : null}
                        </div>
                      </details>
                    ) : null}
                    <label className="block text-xs font-medium" htmlFor={`intervention-request-${item.work_item_id}`}>
                      希望代理继续处理什么
                    </label>
                    <textarea
                      id={`intervention-request-${item.work_item_id}`}
                      value={request}
                      onChange={(event) => updateRequest(event.target.value)}
                      placeholder="写下希望代理继续处理的内容"
                      disabled={!context || loadingTarget || sending}
                      className="mt-3 min-h-20 w-full rounded-md border border-border bg-background px-2 py-2 text-xs"
                    />
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={!context || !request.trim() || optimizing || sending}
                        onClick={() => void optimize()}
                        className="rounded-md border border-primary/40 px-3 py-1.5 text-xs text-primary disabled:opacity-50"
                        data-testid="attention-optimize"
                      >
                        {optimizing ? '优化中…' : '优化提示词'}
                      </button>
                    </div>
                    {optimizedPrompt || optimizedQuestions.length ? (
                      <div
                        className="mt-3 space-y-2 rounded-md border border-border bg-background px-3 py-3"
                        data-testid="attention-optimized-panel"
                      >
                        <div className="text-xs font-medium">
                          {optimizedPrompt ? '优化后的提示词（可编辑）' : '需要先补充信息'}
                        </div>
                        {optimizedPrompt ? (
                          <textarea
                            value={optimizedPrompt}
                            onChange={(event) => {
                              optimizationRevision.current += 1;
                              setOptimizing(false);
                              setOptimizedPrompt(event.target.value);
                              setConfirmed(false);
                            }}
                            disabled={sending}
                            className="min-h-36 w-full rounded-md border border-border bg-background px-2 py-2 text-xs leading-5"
                            data-testid="attention-optimized-text"
                          />
                        ) : null}
                        {optimizedQuestions.length ? (
                          <ul
                            className="list-disc space-y-1 rounded-md border border-[#d29922]/40 bg-[#d29922]/10 pl-7 pr-2 py-2 text-xs text-[#d29922]"
                            data-testid="attention-optimization-questions"
                          >
                            {optimizedQuestions.map((question) => (
                              <li key={question}>{question}</li>
                            ))}
                          </ul>
                        ) : null}
                        {rationale ? (
                          <div className="text-[11px] text-muted-foreground">优化说明：{rationale}</div>
                        ) : null}
                        {optimizedPrompt ? (
                          <label className="flex items-start gap-2 text-xs text-foreground">
                            <input
                              type="checkbox"
                              checked={confirmed}
                              onChange={(event) => setConfirmed(event.target.checked)}
                              disabled={sending || optimizing}
                              data-testid="attention-confirm"
                            />
                            <span>我已确认目标会话和最终提示词，允许发送。</span>
                          </label>
                        ) : null}
                      </div>
                    ) : null}
                    {panelError ? <div className="mt-2 text-xs text-destructive">{panelError}</div> : null}
                    {intervention?.status ? (
                      <div className="mt-2 text-xs text-muted-foreground">
                        状态：{PROGRESS_LABELS[intervention.status]}
                      </div>
                    ) : null}
                    {optimizedPrompt ? (
                      <div className="mt-2 flex gap-2">
                        <button
                          type="button"
                          disabled={!context || !optimizedPrompt.trim() || !confirmed || sending || optimizing}
                          onClick={() => void confirmAndSend()}
                          className="rounded-md bg-primary px-3 py-1.5 text-xs text-primary-foreground disabled:opacity-50"
                          data-testid="attention-confirm-send"
                        >
                          {sending ? '发送中…' : '确认并发送'}
                        </button>
                      </div>
                    ) : null}
                  </section>
                ) : null}
              </div>
            );
          })}
          {onSplit && item.session_refs.length > 1 ? (
            <button
              type="button"
              className="rounded-md border border-border px-2 py-1 text-[11px] text-primary hover:bg-secondary"
              onClick={() => onSplit(item)}
              disabled={sending || archiving}
              data-testid="work-item-split"
            >
              按 session 拆分
            </button>
          ) : null}
        </div>
      ) : null}
      {historyOpen ? (
        <div className="border-t border-border/70 px-4 py-3 sm:px-5">
          <WorkItemHistoryPanel workItemId={item.work_item_id} />
        </div>
      ) : null}
    </article>
  );
}

export function WorkItemDetailPanel({
  workItemId,
  currentPlatform,
  currentAgent,
  currentSessionId,
  onJump,
  onBack,
}: {
  workItemId: string;
  currentPlatform: string;
  currentAgent?: string | null;
  currentSessionId?: string | null;
  onJump: (messageId: string) => void;
  onBack: () => void;
}) {
  const queryClient = useQueryClient();
  const { items, snapshotVersion, isLoading, error, refetch } = useWorkItems({
    includeLowConfidence: true,
    includeUnavailable: true,
    includeCompleted: true,
  });
  const notificationSettingsQuery = useQuery({
    queryKey: ['work-item-notification-settings'],
    queryFn: getWorkItemNotificationSettings,
    staleTime: 0,
    retry: false,
  });
  const item = items.find((candidate) => candidate.work_item_id === workItemId);
  const currentRef = item?.session_refs.find(
    (ref) =>
      ref.platform === currentPlatform &&
      ref.session_id === currentSessionId &&
      (ref.agent || '') === (currentAgent || '')
  );

  function invalidate() {
    void queryClient.invalidateQueries({ queryKey: ['work-items'] });
    void queryClient.invalidateQueries({ queryKey: ['attention'] });
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['work-item-history', workItemId] });
    void refetch();
  }

  function openSession(ref: AttentionSessionRef, messageId?: string) {
    if (!item) return;
    const sameSession =
      ref.platform === currentPlatform &&
      ref.session_id === currentSessionId &&
      (ref.agent || '') === (currentAgent || '');
    if (sameSession) {
      if (messageId) onJump(messageId);
      return;
    }
    void openAttentionSession(queryClient, item, ref, messageId, item.work_item_id);
  }

  async function toggleWorkItemMute(workItemIdToToggle: string, muted: boolean) {
    const current = notificationSettingsQuery.data?.settings.muted_work_item_ids || [];
    const ids = new Set(current);
    if (muted) ids.add(workItemIdToToggle);
    else ids.delete(workItemIdToToggle);
    try {
      const result = await updateWorkItemNotificationSettings({ muted_work_item_ids: [...ids] });
      queryClient.setQueryData(['work-item-notification-settings'], result);
      toast.success(muted ? '已静音该 Work Item' : '已取消静音');
    } catch (error) {
      toast.error(`更新静音状态失败：${(error as Error).message}`);
    }
  }

  async function splitWorkItemBySession(candidate: WorkItem) {
    if (!snapshotVersion || candidate.session_refs.length < 2) return;
    if (!window.confirm('确认按 session 拆分此工作事项吗？每个 session 将成为一个独立工作事项。')) return;
    const groups = candidate.session_refs.map((ref) => ({
      session_refs: [{ platform: ref.platform, agent: ref.agent || null, session_id: ref.session_id }],
      task_refs: candidate.task_refs
        .filter(
          (task) =>
            task.platform === ref.platform &&
            task.session_id === ref.session_id &&
            (task.agent || null) === (ref.agent || null)
        )
        .map((task) => ({
          platform: String(task.platform),
          agent: typeof task.agent === 'string' ? task.agent : null,
          session_id: String(task.session_id),
          task_id: String(task.task_id || task.key),
        })),
    }));
    try {
      await splitWorkItem(
        candidate.work_item_id,
        { groups, confirmation: snapshotVersion },
        { includeLowConfidence: true, includeUnavailable: true }
      );
      invalidate();
    } catch (error) {
      toast.error(`拆分失败：${(error as Error).message}`);
    }
  }

  if (isLoading) {
    return <p className="py-6 text-center text-xs text-muted-foreground">正在读取关联待办…</p>;
  }

  if (!item) {
    return (
      <section
        className="space-y-3 rounded-lg border border-border bg-card p-3 text-xs"
        data-testid="work-item-sidebar"
      >
        <p className="text-muted-foreground">关联待办已不存在，可能已完成、合并或不再出现在当前快照中。</p>
        {error ? <p className="break-words text-destructive">读取失败：{(error as Error).message}</p> : null}
        <button type="button" onClick={onBack} className="text-primary">
          返回待办看板
        </button>
      </section>
    );
  }

  return (
    <section className="min-w-0 space-y-3" data-testid="work-item-sidebar">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">关联待办</span>
        <button type="button" onClick={onBack} className="text-[11px] text-primary hover:underline">
          返回待办看板
        </button>
      </div>
      <AttentionCard
        key={item.work_item_id}
        item={item}
        embedded
        currentRef={currentRef || (item ? primarySessionRef(item) : null)}
        onOpen={openSession}
        onCreated={(handoffId) => {
          rememberIntervention(handoffId);
          toast.success('已创建人工介入');
          invalidate();
        }}
        onChanged={invalidate}
        onSplit={(candidate) => void splitWorkItemBySession(candidate)}
        muted={Boolean(notificationSettingsQuery.data?.settings.muted_work_item_ids.includes(item.work_item_id))}
        onToggleMute={(muted) => void toggleWorkItemMute(item.work_item_id, muted)}
      />
    </section>
  );
}

export function AttentionView({ section = 'all' }: { section?: 'all' | 'attention' | 'interventions' }) {
  const queryClient = useQueryClient();
  const seenEvents = useRef(new Set<string>());
  const focusWorkItemId = useMemo(() => new URLSearchParams(window.location.search).get('work_item_id'), []);
  const notificationSettingsQuery = useQuery({
    queryKey: ['work-item-notification-settings'],
    queryFn: getWorkItemNotificationSettings,
    staleTime: 0,
    retry: false,
  });
  const notificationSettings = notificationSettingsQuery.data?.settings || null;
  const notificationSettingsRef = useRef<WorkItemNotificationSettings | null>(notificationSettings);
  notificationSettingsRef.current = notificationSettings;
  const [notificationSettingsOpen, setNotificationSettingsOpen] = useState(false);
  const [quietEnabled, setQuietEnabled] = useState(false);
  const [quietStart, setQuietStart] = useState('22:00');
  const [quietEnd, setQuietEnd] = useState('08:00');
  const [quietTimezone, setQuietTimezone] = useState('');
  const notificationsSupported = typeof window !== 'undefined' && 'Notification' in window;
  const [interventions, setInterventions] = useState(savedInterventions);
  const [interventionsOpen, setInterventionsOpen] = useState(section === 'interventions');
  useEffect(() => {
    if (section === 'interventions') setInterventionsOpen(true);
  }, [section]);
  const missingInterventionIds = useRef(new Set<string>());
  const [missingInterventionCount, setMissingInterventionCount] = useState(0);
  useEffect(() => {
    try {
      sessionStorage.setItem(PROGRESS_STORAGE, JSON.stringify(interventions));
    } catch {
      /* Storage is optional. */
    }
  }, [interventions]);
  const dismissIntervention = useCallback((id: string) => {
    setInterventions((current) => current.filter((entry) => entry !== id));
  }, []);
  const removeMissingIntervention = useCallback(
    (id: string) => {
      dismissIntervention(id);
      if (!missingInterventionIds.current.has(id)) {
        missingInterventionIds.current.add(id);
        setMissingInterventionCount((count) => count + 1);
      }
    },
    [dismissIntervention]
  );
  const [kind, setKind] = useState<AttentionKind | ''>('');
  const [platform, setPlatform] = useState('');
  const [includeLowConfidence, setIncludeLowConfidence] = useState(Boolean(focusWorkItemId));
  const [includeUnavailable, setIncludeUnavailable] = useState(Boolean(focusWorkItemId));
  const [selectedWorkItemIds, setSelectedWorkItemIds] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string | null>(null);
  useEffect(() => {
    if (typeof EventSource === 'undefined') return;
    const source = new EventSource('/api/work-items/events');
    const onEvent = (message: MessageEvent<string>) => {
      let event: {
        event_id?: string;
        type?: string;
        work_item_id?: string;
        turn_event_id?: string;
        decision_id?: string;
        message?: string;
        last_error?: string;
        status?: string;
        notification_allowed?: boolean;
        settings?: WorkItemNotificationSettings;
      };
      try {
        event = JSON.parse(message.data);
      } catch {
        return;
      }
      if (event.event_id && seenEvents.current.has(event.event_id)) return;
      if (event.event_id) seenEvents.current.add(event.event_id);
      if (event.type === 'notification_settings_updated' && event.settings) {
        queryClient.setQueryData(['work-item-notification-settings'], { settings: event.settings });
        notificationSettingsRef.current = event.settings;
      }
      const failed =
        event.type === 'turn_watch_error' ||
        (event.type === 'turn_event_updated' && (event.status === 'failed' || event.status === 'stopped')) ||
        (event.type === 'decision_updated' && (event.status === 'failed' || event.status === 'delivery_unknown'));
      if (failed) {
        const body = event.message || event.last_error || event.status || '检查推进历史';
        toast.error(`Work Item 自动推进失败：${body}`);
        const settings = notificationSettingsRef.current;
        const muted = !!event.work_item_id && (settings?.muted_work_item_ids || []).includes(event.work_item_id);
        const notificationAllowed = event.notification_allowed !== false && settings?.enabled === true && !muted;
        if (
          notificationAllowed &&
          document.visibilityState === 'hidden' &&
          typeof Notification !== 'undefined' &&
          Notification.permission === 'granted'
        ) {
          try {
            const notification = new Notification('AgentXRay 自动推进失败', {
              body,
              tag: event.turn_event_id || event.decision_id || event.event_id,
            });
            notification.onclick = () => {
              window.focus();
              if (event.work_item_id) window.location.assign(workItemDeepLink(event.work_item_id));
              notification.close();
            };
          } catch {
            /* Browser notifications are optional. */
          }
        }
      }
      void queryClient.invalidateQueries({ queryKey: ['work-items'] });
      void queryClient.invalidateQueries({ queryKey: ['attention'] });
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      if (event.work_item_id) {
        void queryClient.invalidateQueries({ queryKey: ['work-item-history', event.work_item_id] });
      }
    };
    source.addEventListener('work-item-event', onEvent as EventListener);
    return () => source.close();
  }, [queryClient]);
  const filters = useMemo(
    () => ({ includeLowConfidence, includeUnavailable, includeCompleted: true }),
    [includeLowConfidence, includeUnavailable]
  );
  const { items: workItems, snapshotVersion, isLoading, isFetching, error, refetch } = useWorkItems(filters);
  const items = useMemo(
    () =>
      workItems.filter((item) => {
        if (kind && item.kind !== kind) return false;
        if (platform && item.platform !== platform && !item.session_refs.some((ref) => ref.platform === platform))
          return false;
        return true;
      }),
    [kind, platform, workItems]
  );
  const groups = useMemo(() => groupTodoItems(items, true), [items]);

  useEffect(() => {
    if (!focusWorkItemId) return;
    const timer = window.setTimeout(() => {
      document.getElementById(`work-item-${focusWorkItemId}`)?.scrollIntoView({
        block: 'center',
        behavior: 'smooth',
      });
    }, 50);
    return () => window.clearTimeout(timer);
  }, [focusWorkItemId, items]);

  useEffect(() => {
    const quiet = notificationSettings?.quiet_hours;
    if (!quiet) return;
    setQuietEnabled(quiet.enabled);
    setQuietStart(quiet.start);
    setQuietEnd(quiet.end);
    setQuietTimezone(quiet.timezone);
  }, [notificationSettings]);

  async function saveSharedNotificationSettings(
    patch: Parameters<typeof updateWorkItemNotificationSettings>[0]
  ): Promise<WorkItemNotificationSettings> {
    const result = await updateWorkItemNotificationSettings(patch);
    queryClient.setQueryData(['work-item-notification-settings'], result);
    notificationSettingsRef.current = result.settings;
    return result.settings;
  }

  async function toggleBrowserNotifications() {
    const current = notificationSettingsRef.current;
    if (current?.enabled) {
      try {
        await saveSharedNotificationSettings({ enabled: false });
        toast.message('共享通知已关闭');
      } catch (error) {
        toast.error(`关闭通知失败：${(error as Error).message}`);
      }
      return;
    }
    let browserPermissionGranted = false;
    if (notificationsSupported) {
      try {
        let permission = Notification.permission;
        if (permission !== 'granted') permission = await Notification.requestPermission();
        browserPermissionGranted = permission === 'granted';
      } catch {
        /* The shared setting can still control the desktop pet. */
      }
    }
    try {
      await saveSharedNotificationSettings({ enabled: true });
      if (browserPermissionGranted) toast.success('共享通知已开启');
      else toast.message('共享通知已开启；浏览器权限未授予，桌宠通知仍会生效');
    } catch (error) {
      toast.error(`开启通知失败：${(error as Error).message}`);
    }
  }

  async function saveQuietHours() {
    try {
      const settings = await saveSharedNotificationSettings({
        quiet_hours: {
          enabled: quietEnabled,
          start: quietStart,
          end: quietEnd,
          timezone: quietTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        },
      });
      setQuietTimezone(settings.quiet_hours.timezone);
      toast.success('静默时段已保存');
    } catch (error) {
      toast.error(`保存静默时段失败：${(error as Error).message}`);
    }
  }

  function invalidateWorkItems() {
    setSelectedWorkItemIds([]);
    void queryClient.invalidateQueries({ queryKey: ['work-items'] });
    void queryClient.invalidateQueries({ queryKey: ['attention'] });
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['work-item-history'] });
  }

  function openBoardItem(item: WorkItem) {
    const ref = primarySessionRef(item);
    if (!ref) {
      toast.error('该待办没有可打开的关联会话');
      return;
    }
    void openAttentionSession(queryClient, item, ref, undefined, item.work_item_id);
  }

  async function mergeSelected() {
    if (selectedWorkItemIds.length < 2 || !snapshotVersion) return;
    if (!window.confirm(`确认将 ${selectedWorkItemIds.length} 个工作事项合并吗？`)) return;
    setActionError(null);
    try {
      await mergeWorkItems(
        selectedWorkItemIds[0],
        {
          source_work_item_ids: selectedWorkItemIds,
          confirmation: snapshotVersion,
        },
        filters
      );
      invalidateWorkItems();
    } catch (error) {
      setActionError(`合并失败：${(error as Error).message}`);
    }
  }

  return (
    <div className="app-page min-w-0 space-y-5" data-testid="attention-view">
      <header className="app-page-header work-page-header flex flex-wrap items-start justify-between gap-4">
        <div className="work-page-title">
          <span className="work-page-icon">
            <Inbox className="h-5 w-5" />
          </span>
          <div className="min-w-0 space-y-1.5">
            <span className="work-page-eyebrow">跨 session 待办中心</span>
            <h2 className="text-xl font-semibold tracking-tight">待办事项</h2>
            <p className="text-sm text-muted-foreground">
              把未完成任务、等待处理、阻塞和冲突事项集中到一张按状态分组的看板中。
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button
            type="button"
            onClick={() => void toggleBrowserNotifications()}
            title="该开关保存到服务端，浏览器和桌宠壳共用。浏览器通知还要求浏览器权限，并只在页面切到后台时显示。"
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-border px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            data-testid="work-item-notification-toggle"
          >
            {notificationSettings?.enabled ? '共享通知已开' : '共享通知已关'}
          </button>
          <button
            type="button"
            onClick={() => setNotificationSettingsOpen((value) => !value)}
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-border px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            data-testid="work-item-notification-settings-toggle"
          >
            通知设置
          </button>
          <button
            type="button"
            onClick={() => {
              void refetch();
              void queryClient.invalidateQueries({ queryKey: ['attention-intervention'] });
            }}
            disabled={isFetching}
            className="inline-flex h-9 items-center gap-2 rounded-lg border border-border px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-60"
            data-testid="attention-refresh"
          >
            <RefreshCw className={cn('h-3.5 w-3.5', isFetching && 'animate-spin')} />
            刷新
          </button>
        </div>
      </header>

      {notificationSettingsOpen ? (
        <section
          className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs"
          data-testid="work-item-notification-settings"
        >
          <label className="inline-flex items-center gap-2 text-foreground">
            <input type="checkbox" checked={quietEnabled} onChange={(event) => setQuietEnabled(event.target.checked)} />
            启用静默时段
          </label>
          <label className="inline-flex items-center gap-2 text-muted-foreground">
            从
            <input
              type="time"
              value={quietStart}
              onChange={(event) => setQuietStart(event.target.value)}
              className="h-8 rounded-md border border-border bg-background px-2"
            />
          </label>
          <label className="inline-flex items-center gap-2 text-muted-foreground">
            至
            <input
              type="time"
              value={quietEnd}
              onChange={(event) => setQuietEnd(event.target.value)}
              className="h-8 rounded-md border border-border bg-background px-2"
            />
          </label>
          <label className="inline-flex min-w-52 flex-1 items-center gap-2 text-muted-foreground">
            时区
            <input
              value={quietTimezone}
              onChange={(event) => setQuietTimezone(event.target.value)}
              placeholder="Asia/Shanghai"
              className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2"
            />
          </label>
          <button
            type="button"
            onClick={() => void saveQuietHours()}
            className="h-8 rounded-md bg-primary px-3 text-primary-foreground"
            data-testid="work-item-notification-settings-save"
          >
            保存静默时段
          </button>
          <span className="w-full text-[11px] text-muted-foreground">
            共享通知关闭或处于静默时段时，浏览器和桌宠壳都不会发送系统通知；单个 Work Item 仍可单独静音。
          </span>
        </section>
      ) : null}

      {missingInterventionCount > 0 ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-secondary/40 px-4 py-3 text-xs text-muted-foreground"
          role="status"
          data-testid="intervention-missing-notice"
        >
          <p className="min-w-0 flex-1">
            已清理 {missingInterventionCount} 条不存在的介入进度提示。需要继续时，请先查看目标会话确认执行结果。
          </p>
          <button type="button" onClick={() => setMissingInterventionCount(0)} className="text-primary">
            关闭提示
          </button>
        </div>
      ) : null}
      <details
        open={interventionsOpen}
        onToggle={(event) => setInterventionsOpen(event.currentTarget.open)}
        className="rounded-xl border border-border bg-card px-4 py-3"
        data-testid="intervention-secondary-entry"
      >
        <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium">
          介入记录
          {interventions.length ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-muted-foreground">
              {interventions.length}
            </span>
          ) : null}
          <span className="ml-auto text-xs font-normal text-muted-foreground">查看发送回执和推进状态</span>
        </summary>
        <div className="mt-3 space-y-3">
          {interventionsOpen && interventions.length ? (
            <InterventionProgressList
              handoffIds={interventions}
              onMissing={removeMissingIntervention}
              onDismiss={dismissIntervention}
            />
          ) : interventionsOpen ? (
            <div
              className="app-surface px-4 py-6 text-center text-sm text-muted-foreground"
              data-testid="intervention-records-empty"
            >
              还没有介入记录。打开待办详情并确认发送后，可在这里查看回执。
            </div>
          ) : (
            <p className="pt-2 text-xs text-muted-foreground">展开后读取介入状态。</p>
          )}
        </div>
      </details>

      <div className="space-y-4" data-testid="todo-main-list">
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-4 py-3"
          data-testid="attention-filters"
        >
          <select
            value={kind}
            onChange={(event) => setKind(event.target.value as AttentionKind | '')}
            className="h-8 rounded-md border border-border bg-background px-2 text-xs"
          >
            <option value="">全部类型</option>
            {Object.entries(KIND_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <input
            value={platform}
            onChange={(event) => setPlatform(event.target.value)}
            placeholder="平台过滤"
            className="h-8 w-32 rounded-md border border-border bg-background px-2 text-xs"
          />
          <label className="ml-auto inline-flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={includeLowConfidence}
              onChange={(event) => setIncludeLowConfidence(event.target.checked)}
            />
            查看低置信度事项
          </label>
          <label className="inline-flex items-center gap-2 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={includeUnavailable}
              onChange={(event) => setIncludeUnavailable(event.target.checked)}
            />
            查看不可操作历史
          </label>
          <span className="w-full text-[11px] text-muted-foreground">
            通知开关和静默时段保存到服务端，浏览器与桌宠共用；浏览器通知还要求系统权限，并只在页面后台时显示。
          </span>
        </div>

        {selectedWorkItemIds.length > 1 ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/20 bg-primary/5 px-4 py-3 text-xs">
            <span>已选择 {selectedWorkItemIds.length} 个工作事项</span>
            <button
              type="button"
              className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground"
              onClick={() => void mergeSelected()}
              data-testid="work-item-merge"
            >
              确认合并
            </button>
            <button type="button" className="text-muted-foreground" onClick={() => setSelectedWorkItemIds([])}>
              清除选择
            </button>
          </div>
        ) : null}

        {actionError ? (
          <div className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
            {actionError}
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="rounded-xl border border-destructive/30 bg-destructive/5 px-4 py-4 text-sm text-destructive"
          >
            <p>加载待办事项失败：{(error as Error).message}</p>
            {snapshotVersion || workItems.length > 0 ? (
              <p className="mt-2 text-muted-foreground">保留了上次读取的待办数据，可能已过期。</p>
            ) : null}
          </div>
        ) : null}
        {!isLoading &&
        !isFetching &&
        !error &&
        focusWorkItemId &&
        !workItems.some((item) => item.work_item_id === focusWorkItemId) ? (
          <div
            role="status"
            className="rounded-xl border border-border bg-secondary/40 px-4 py-3 text-sm text-muted-foreground"
            data-testid="todo-focus-missing"
          >
            未找到链接指向的待办事项。它可能已完成、合并或不再出现在当前数据中。
          </div>
        ) : null}
        {isLoading ? (
          <div className="rounded-xl border border-border bg-card px-4 py-8 text-center text-sm text-muted-foreground">
            正在汇聚 session 证据…
          </div>
        ) : null}
        {!isLoading && !error && items.length === 0 ? (
          <div
            className="rounded-xl border border-dashed border-border bg-card px-4 py-12 text-center"
            data-testid="attention-empty"
          >
            <Inbox className="mx-auto h-7 w-7 text-muted-foreground/60" />
            <p className="mt-3 text-sm font-medium">
              {workItems.length > 0 ? '没有符合当前筛选条件的待办事项' : '当前没有待办事项'}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {workItems.length > 0
                ? '清除类型和平台筛选后可查看其他待办。'
                : '待办事项依据可验证的会话状态、任务缓存和关联证据生成。'}
            </p>
            {workItems.length > 0 ? (
              <button
                type="button"
                className="mt-3 text-xs text-primary"
                onClick={() => {
                  setKind('');
                  setPlatform('');
                }}
              >
                清除筛选
              </button>
            ) : null}
          </div>
        ) : null}
        {!isLoading && items.length > 0 ? (
          <div className="overflow-x-auto pb-2" data-testid="attention-list">
            <div className="grid min-w-[1160px] grid-cols-[repeat(5,minmax(220px,1fr))] gap-3" data-testid="todo-board">
              {groups.map((group) => (
                <section
                  key={group.id}
                  className="flex min-h-[280px] max-h-[calc(100vh-17rem)] min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-secondary/20"
                  data-testid={`todo-group-${group.id}`}
                >
                  <header className="shrink-0 border-b border-border/70 bg-card/80 px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <h3 className="text-sm font-semibold text-foreground">{group.label}</h3>
                      <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        {group.items.length}
                      </span>
                    </div>
                    <p className="mt-0.5 line-clamp-1 text-[10px] text-muted-foreground" title={group.description}>
                      {group.description}
                    </p>
                  </header>
                  <div className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain p-2">
                    {group.items.length ? (
                      group.items.map((item) => (
                        <WorkItemBoardCard
                          key={item.work_item_id}
                          item={item}
                          selected={selectedWorkItemIds.includes(item.work_item_id)}
                          onSelect={(selected) =>
                            setSelectedWorkItemIds((current) =>
                              selected
                                ? [...new Set([...current, item.work_item_id])]
                                : current.filter((id) => id !== item.work_item_id)
                            )
                          }
                          onOpen={() => openBoardItem(item)}
                          focused={item.work_item_id === focusWorkItemId}
                        />
                      ))
                    ) : (
                      <p className="px-2 py-8 text-center text-[11px] text-muted-foreground">暂无事项</p>
                    )}
                  </div>
                </section>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
