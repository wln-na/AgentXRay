import { useQuery } from '@tanstack/react-query';
import { ChevronDown, ListTodo } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { getSessionTaskAnalysis } from '@/api/client';
import type { Platform, SessionMessage } from '@/api/types';
import { cn } from '@/lib/utils';
import type { ReaderTurn } from './readerTypes';
import { silenceSignal, taskSignals } from './taskSignals';
import { extractTaskTimeline, type SessionTask } from './taskTimeline';

const STATUS = { pending: '待开始', in_progress: '进行中', completed: '已完成', blocked: '受阻', unknown: '未确认' };
const SOURCE = { explicit: '原生计划', inferred: '本地推断', llm: 'AI 分析' };

function TaskRow({ task, active, onJump }: { task: SessionTask; active: boolean; onJump: (id: string) => void }) {
  const target = task.evidence.find((item) => item.label === '执行阶段') ?? task.evidence.at(-1);
  return (
    <div
      aria-current={active ? 'step' : undefined}
      className={cn(
        'rounded-md border-l-2 px-2 py-2 text-xs',
        active ? 'border-primary bg-primary/5' : 'border-transparent'
      )}
    >
      <button
        type="button"
        className="line-clamp-2 w-full text-left font-medium leading-5 hover:text-primary"
        title={`${task.title} · 定位记录`}
        disabled={!target}
        onClick={() => target && onJump(target.id)}
      >
        {task.title}
      </button>
      <div className="flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
        <span>{SOURCE[task.source]}</span> ·{' '}
        <span className={task.status === 'blocked' ? 'text-destructive' : undefined}>
          {task.status === 'completed' ? 'Agent 标记已完成' : STATUS[task.status]}
        </span>
      </div>
      {task.failures.length ? (
        <button
          type="button"
          className="text-left text-[11px] text-destructive hover:underline"
          onClick={() => onJump(task.failures[0])}
        >
          期间有 {task.failures.length} 条失败记录，查看证据
        </button>
      ) : null}
      <details className="mt-1 text-[11px] text-muted-foreground">
        <summary className="cursor-pointer">依据与定位 · {task.evidence.length} 处</summary>
        <p className="py-1">{task.reason}</p>
        <div className="flex flex-wrap gap-1">
          {task.evidence.map((item, index) => (
            <button
              key={`${item.id}-${index}`}
              type="button"
              className="rounded bg-secondary px-1.5 py-1 hover:text-primary"
              onClick={() => onJump(item.id)}
            >
              {index + 1} · {item.label}
            </button>
          ))}
        </div>
      </details>
    </div>
  );
}

export function TaskPanel({
  messages,
  turns,
  platform,
  sessionId,
  agent,
  dir,
  onJump,
  currentAnchor,
  partial,
  liveSince,
}: {
  messages: SessionMessage[];
  turns: ReaderTurn[];
  platform: Platform;
  sessionId?: string | null;
  agent?: string;
  dir?: string;
  onJump: (id: string) => void;
  currentAnchor: string | null;
  partial: boolean;
  liveSince: number | null;
}) {
  const analysisQuery = useQuery({
    queryKey: ['session-tasks', platform, sessionId || '', agent || '', dir || ''],
    queryFn: () => getSessionTaskAnalysis(platform, sessionId || '', { agent, dir }),
    enabled: !!sessionId,
    staleTime: 5 * 60 * 1000,
  });
  const tasks = useMemo(
    () => extractTaskTimeline(messages, platform, sessionId ? analysisQuery.data?.tasks : undefined, turns),
    [messages, platform, sessionId, analysisQuery.data, turns]
  );
  const signals = useMemo(() => taskSignals(turns), [turns]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (liveSince === null) return;
    const clock = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(clock);
  }, [liveSince]);
  const silent = silenceSignal(turns.at(-1), liveSince, now);
  const alerts = silent ? [silent, ...signals] : signals;
  const [collapsed, setCollapsed] = useState(false);
  return (
    <section className="app-surface shrink-0 px-3 py-3" data-testid="task-panel">
      <button
        type="button"
        className="flex w-full items-center gap-2 text-sm font-semibold"
        aria-expanded={!collapsed}
        onClick={() => setCollapsed(!collapsed)}
      >
        <ListTodo className="h-4 w-4 text-muted-foreground" />
        任务进度 <span className="text-xs font-normal text-muted-foreground">{tasks.length} 项</span>
        <ChevronDown className={cn('ml-auto h-4 w-4', collapsed && '-rotate-90')} />
      </button>
      {!collapsed ? (
        <>
          {partial ? <p className="mt-2 text-[11px] text-muted-foreground">计划和异常仅覆盖已加载的记录。</p> : null}
          {alerts.length ? (
            <div className="mt-2 space-y-2 rounded-md bg-amber-500/10 p-2">
              <div className="text-xs font-semibold">需留意的记录</div>
              {alerts.map((event) => (
                <button
                  type="button"
                  key={`${event.kind}:${event.anchor}`}
                  className="block text-left text-xs hover:underline"
                  onClick={() => onJump(event.anchor)}
                >
                  {event.label}
                  <span className="block text-[10px] text-muted-foreground">
                    {event.start !== null ? new Date(event.start).toLocaleString() : '时间未知'} 至{' '}
                    {event.end !== null ? new Date(event.end).toLocaleTimeString() : '时间未知'} · 查看记录
                  </span>
                </button>
              ))}
            </div>
          ) : null}
          {tasks.length ? (
            <div className="mt-2 divide-y divide-border/60">
              {tasks.map((task) => (
                <TaskRow
                  task={task}
                  key={task.key}
                  active={!!currentAnchor && task.activeAt.has(currentAnchor)}
                  onJump={onJump}
                />
              ))}
            </div>
          ) : (
            <p className="py-3 text-xs text-muted-foreground">
              {analysisQuery.isFetching ? '正在读取本地任务…' : '尚无可识别的任务记录。'}
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}
