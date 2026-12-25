// Sidebar overview. SessionHeader owns the title and session-level actions.

import { useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { PLATFORM_LABELS, type SessionDetail } from '@/api/types';
import { useSharedClock } from '@/hooks/useSharedClock';
import { formatDurationCompact } from '@/lib/pure';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { ChildAgentsSection } from '@/views/trace/ChildAgentsSection';
import { ContextUsageCard } from './ContextUsageCard';
import type { MsgFilter, TimingAnalysis } from './lib';
import { computeSessionStats, sessionCost, summarizeTokens } from './lib';
import { overviewCounts } from './overviewCounts';
import { useSessionSummaries } from './queries';
import { StatusPill } from './StatusPill';
import { detailFacts, messageCount } from './sessionFacts';
import { deriveSessionStatus, formatRelativeTime } from './sessionStatus';

function FilterBadge({
  active,
  onClick,
  title,
  className,
  children,
}: {
  active: boolean;
  onClick: () => void;
  title: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={cn(
        'rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors',
        active
          ? 'bg-primary/10 text-primary ring-1 ring-primary/20'
          : 'bg-secondary/70 text-muted-foreground hover:text-foreground',
        className
      )}
    >
      {children}
    </button>
  );
}

export function SessionSummary({
  detail,
  timing,
  msgFilter,
  setMsgFilter,
  onScrollToMessage,
  onRetryJump,
}: {
  detail: SessionDetail;
  timing: TimingAnalysis;
  msgFilter: MsgFilter;
  setMsgFilter: (f: MsgFilter) => void;
  onScrollToMessage: (id: string) => void;
  onRetryJump: () => void;
}) {
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const { data: sessions } = useSessionSummaries();
  const platform = useAppStore((s) => s.platform);
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const copyRequest = useRef(0);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setCopiedPath(null);
    return () => {
      copyRequest.current += 1;
      if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    };
  }, [platform, selectedSessionId, detail.session?.id]);
  const clockNow = useSharedClock();

  const selectedSummary = sessions?.find((s) => s.id === selectedSessionId);
  const sessionFile = selectedSummary?.file;
  const pathCandidates = Array.from(
    new Set(
      [
        detail.session?.sourcePath,
        detail.session?.trajectoryPath,
        detail.session?.filePath,
        selectedSummary?.sourcePath,
        selectedSummary?.trajectoryPath,
        selectedSummary?.filePath,
        sessionFile,
      ].filter((value): value is string => typeof value === 'string' && Boolean(value))
    )
  );
  // `file` is often only the basename of filePath. Keep distinct paths, but
  // avoid presenting the same file twice as if it were two different sources.
  const localPaths = pathCandidates.filter(
    (value) =>
      /[\\/]/.test(value) ||
      !pathCandidates.some((candidate) => /[\\/]/.test(candidate) && candidate.split(/[\\/]/).pop() === value)
  );

  const copyLocalPath = async (localPath: string): Promise<void> => {
    const request = ++copyRequest.current;
    if (copyTimer.current !== null) clearTimeout(copyTimer.current);
    setCopiedPath(null);
    try {
      await navigator.clipboard.writeText(localPath);
      if (request !== copyRequest.current) return;
      setCopiedPath(localPath);
      copyTimer.current = setTimeout(() => setCopiedPath(null), 1500);
    } catch (error) {
      if (request === copyRequest.current) toast.error(`复制失败: ${(error as Error).message}`);
    }
  };

  const msgs = detail.messages;
  // Prefer server-computed stats (shipped by the session detail API) to skip
  // the O(n) client-side scan for large sessions; fall back when absent.
  const stats = useMemo(() => detail.stats || computeSessionStats(msgs), [detail.stats, msgs]);
  const tokenUsage = detail.tokenUsage || detail.session?.tokenUsage;
  const contextUsage = detail.contextUsage || detail.session?.contextUsage;
  const tokenSummary = useMemo(() => summarizeTokens(msgs, tokenUsage), [msgs, tokenUsage]);
  const cost = useMemo(() => sessionCost(msgs), [msgs]);
  const listModel = selectedSummary?.model || detail.session?.model;
  // 同一组事实喂给状态与计数：侧栏卡片、看板、这里取的是同一份数据。
  const facts = useMemo(() => detailFacts(detail, selectedSummary), [detail, selectedSummary]);
  const projectPath = selectedSummary?.projectPath || detail.session?.projectPath || detail.session?.cwd || null;
  const explicitProjectName = selectedSummary?.projectName || detail.session?.projectName || null;
  // Keep both the short project name and the full path readable in the sidebar.
  const projectName =
    explicitProjectName ||
    (projectPath
      ? projectPath
          .replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .pop() || projectPath
      : null);
  const isArchived = facts.archived;
  const lastActivityAt = facts.lastActivityAt;
  const lastActivityTitle = lastActivityAt === null ? undefined : new Date(lastActivityAt).toLocaleString();
  const sessionDurationMs = timing.totalDurationMs;
  // 相对时间统一走 sessionStatus 的词表（秒/分钟/小时/天/月），不再混用绝对日期串。
  const activityLabel = lastActivityAt === null ? null : formatRelativeTime(lastActivityAt, clockNow);

  const status = useMemo(() => deriveSessionStatus(facts, clockNow), [facts, clockNow]);

  const total = timing.totalDurationMs;
  const toolMs = timing.totalToolDurationMs || 0;
  const modelMs = total !== null ? Math.max(0, total - toolMs) : 0;
  const topTools =
    detail.stats || Object.entries(stats.toolNames).length
      ? Object.entries(stats.toolNames)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
      : (selectedSummary?.topTools || []).map((tool) => [tool.name, tool.count] as [string, number]).slice(0, 8);
  const topSkills = Object.entries(stats.skillNames)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  const topSkillFileReads = Object.entries(stats.skillFileReads)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  const topMcpServers = Object.entries(stats.mcpServers)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8);
  const counts = overviewCounts(detail, stats, selectedSummary);
  const toolCallCount = counts.toolCalls;
  const toolResultCount = counts.toolResults;
  const userCount = facts.userCount;
  const assistantCount = facts.assistantCount;
  const conversationCount = messageCount(facts);

  return (
    <div className="min-w-0 space-y-3 break-words text-xs [overflow-wrap:anywhere]" data-testid="session-summary">
      <div className="flex flex-wrap items-center gap-2">
        <span data-testid="session-summary-status" title={status.hint} className="inline-flex">
          <StatusPill tone={status.tone} label={status.label} hint={status.hint} pulse={status.kind === 'working'} />
        </span>
        {isArchived ? <span className="text-amber-700 dark:text-amber-300">已归档</span> : null}
        {detail.session?.contentAvailable === false ? (
          <span className="text-amber-700 dark:text-amber-300" title="日志里没有保留正文，只能看到元信息与计数">
            本地未保留正文
          </span>
        ) : null}
      </div>
      <dl className="space-y-3" data-testid="session-overview-metadata">
        <div>
          <dt className="text-[11px] text-muted-foreground">平台</dt>
          <dd className="mt-0.5">{PLATFORM_LABELS[platform] || platform}</dd>
        </div>
        {listModel ? (
          <div>
            <dt className="text-[11px] text-muted-foreground">模型</dt>
            <dd className="mt-0.5 break-all">{listModel}</dd>
          </div>
        ) : null}
        {projectName || projectPath ? (
          <div>
            <dt className="text-[11px] text-muted-foreground">项目</dt>
            {projectName ? <dd className="mt-0.5">{projectName}</dd> : null}
            {projectPath ? <dd className="mt-1 break-all text-[11px] text-muted-foreground">{projectPath}</dd> : null}
          </div>
        ) : null}
        {facts.startedAt !== null ? (
          <div>
            <dt className="text-[11px] text-muted-foreground">开始时间</dt>
            <dd className="mt-0.5">{new Date(facts.startedAt).toLocaleString()}</dd>
          </div>
        ) : null}
        {activityLabel ? (
          <div>
            <dt className="text-[11px] text-muted-foreground">最近活动</dt>
            <dd className="mt-0.5" title={lastActivityTitle}>
              {activityLabel}
            </dd>
            <dd className="mt-0.5 text-[11px] text-muted-foreground">{lastActivityTitle}</dd>
          </div>
        ) : null}
        {sessionDurationMs !== null ? (
          <div title="按首条至末条有效消息的时间跨度计算，不包含末次活动后的空闲时间">
            <dt className="text-[11px] text-muted-foreground">时长</dt>
            <dd className="mt-0.5">{formatDurationCompact(sessionDurationMs)}</dd>
          </div>
        ) : null}
      </dl>
      <div className="space-y-3" data-testid="summary-body">
        <div className="break-words rounded-md border border-border/70 p-2.5 text-[11px] text-muted-foreground">
          <div className="flex flex-col items-start gap-2">
            <span>会话 ID：{detail.session?.id || selectedSessionId}</span>
            {detail.session?.dataSource ? <span>来源：{detail.session.dataSource}</span> : null}
            {total !== null && timing.totalToolDurationMs !== null && total > 0 ? (
              <span>
                工具执行：{formatDurationCompact(toolMs)}（{Math.round((toolMs / total) * 100)}%） · 模型：
                {formatDurationCompact(modelMs)}（{Math.round((modelMs / total) * 100)}%）
              </span>
            ) : null}
            {timing.slowestStep ? (
              <button
                type="button"
                className="text-[#b7791f] hover:underline"
                title={
                  timing.slowestStep.anchorId
                    ? `跳转到耗时最长的一轮（锚点：message-${timing.slowestStep.anchorId}）`
                    : '跳转到耗时最长的一轮'
                }
                onClick={() => timing.slowestStep?.anchorId && onScrollToMessage(timing.slowestStep.anchorId)}
              >
                最慢一轮：{formatDurationCompact(timing.slowestStep.deltaMs)}（{timing.slowestStep.label}）
              </button>
            ) : null}
          </div>
          {localPaths.length ? (
            <div className="mt-2 space-y-1 border-t border-border/60 pt-2">
              <div className="font-medium text-foreground">本地路径</div>
              {localPaths.map((localPath) => (
                <div key={localPath} className="space-y-0.5">
                  <div className="text-[10px]">
                    {localPath === detail.session?.trajectoryPath || localPath === selectedSummary?.trajectoryPath
                      ? '执行轨迹文件'
                      : /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(localPath)
                        ? '完整路径'
                        : /[\\/]/.test(localPath)
                          ? '相对路径'
                          : '文件名'}
                  </div>
                  <button
                    type="button"
                    className="block max-w-full break-all text-left hover:text-foreground hover:underline"
                    title={`点击复制本地路径：${localPath}`}
                    onClick={() => copyLocalPath(localPath)}
                  >
                    {localPath}
                    <span aria-live="polite" className="ml-1 text-primary">
                      {copiedPath === localPath ? '已复制' : ''}
                    </span>
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-3">
          <div className="rounded-md border border-border/70 p-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Messages</div>
            <div className="flex flex-wrap gap-1">
              <FilterBadge
                active={msgFilter === 'user'}
                onClick={() => setMsgFilter('user')}
                title="Click to show only user messages"
              >
                👤 User: {userCount}
              </FilterBadge>
              <FilterBadge
                active={msgFilter === 'assistant'}
                onClick={() => setMsgFilter('assistant')}
                title="按助手记录筛选；包含执行过程中的中间进度和最终回复"
              >
                🤖 助手记录：{assistantCount}
              </FilterBadge>
              <span
                className="rounded-full bg-secondary/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
                title={`优先按 final_answer 记录统计；当前会话有 ${counts.assistantReplies} 条最终回复。没有明确回复阶段的平台会回退为助手记录数`}
              >
                ✅ 助手回复：{counts.assistantReplies}
              </span>
              <span
                className="rounded-full bg-secondary/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
                title="用户请求和助手记录的合计，不含工具调用、工具结果和单独保存的系统上下文"
              >
                💬 对话消息：{conversationCount}
              </span>
            </div>
          </div>
          <div className="rounded-md border border-border/70 p-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Activity</div>
            <div className="flex flex-wrap gap-1">
              <span
                className="rounded-full bg-secondary/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
                title="仅统计当前已加载记录中的推理，加载更早记录后会增加"
              >
                🧠 已加载推理：{counts.loadedReasoning}
              </span>
              <span
                className="rounded-full bg-secondary/70 px-2.5 py-1 text-[11px] font-medium text-muted-foreground"
                title="当前时间线中的规范化记录，包括用户、助手进度/回复、工具调用和工具结果；不含单独保存的系统上下文"
              >
                📊 时间线记录：{counts.totalItems}
              </span>
              <span className="px-2.5 py-1 text-[11px] text-muted-foreground">
                已加载 {counts.loadedItems} / {counts.totalItems} 条
              </span>
            </div>
          </div>
          <div className="rounded-md border border-border/70 p-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Tools</div>
            <div className="flex flex-wrap gap-1">
              <FilterBadge
                active={msgFilter === 'toolCall'}
                onClick={() => setMsgFilter('toolCall')}
                title="Click to show only tool calls"
              >
                🔧 {counts.globalTools ? '工具调用' : '已加载工具调用'}：{toolCallCount}
              </FilterBadge>
              <FilterBadge
                active={msgFilter === 'toolResult'}
                onClick={() => setMsgFilter('toolResult')}
                title="Click to show only tool results"
              >
                📋 {counts.globalTools ? '工具结果' : '已加载工具结果'}：{toolResultCount}
              </FilterBadge>
              {stats.errorCount ? (
                <FilterBadge
                  active={msgFilter === 'error'}
                  onClick={() => setMsgFilter('error')}
                  title="Click to show only error tool results"
                  className="text-[#ff7b72]"
                >
                  ❌ Errors: {stats.errorCount}
                </FilterBadge>
              ) : null}
              {stats.totalRetryTools > 0 ? (
                <button
                  type="button"
                  className="rounded border border-border px-1.5 py-0.5 text-[11px] text-[#a5d6ff]"
                  title={`Click to jump to first retry · ${stats.totalRetryTools} tool${stats.totalRetryTools > 1 ? 's' : ''} retried (${stats.totalRetryAttempts} extra attempt${stats.totalRetryAttempts > 1 ? 's' : ''})`}
                  onClick={onRetryJump}
                  data-testid="retry-jump"
                >
                  🔄 Retried: {stats.totalRetryTools} tool{stats.totalRetryTools > 1 ? 's' : ''} ·{' '}
                  {stats.totalRetryAttempts} extra attempt{stats.totalRetryAttempts > 1 ? 's' : ''}
                </button>
              ) : null}
              {stats.spawnCount ? (
                <FilterBadge
                  active={msgFilter === 'spawn'}
                  onClick={() => setMsgFilter('spawn')}
                  title="Click to show only spawn calls"
                  className="text-[#f0883e]"
                >
                  🔗 Spawns: {stats.spawnCount}
                </FilterBadge>
              ) : null}
            </div>
          </div>
          <div className="rounded-md border border-border/70 p-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              Top Tools
            </div>
            {topTools.length ? (
              <div className="flex flex-wrap gap-1.5">
                {topTools.map(([name, count]) => (
                  <span
                    key={name}
                    className="rounded border border-border bg-secondary/30 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {name} ×{count}
                  </span>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground">本会话没有记录到工具调用</div>
            )}
          </div>
          <div className="rounded-md border border-border/70 p-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              MCP 使用（按 Server）
            </div>
            {topMcpServers.length ? (
              <div className="flex flex-wrap gap-1.5">
                {topMcpServers.map(([name, count]) => (
                  <span
                    key={name}
                    className="rounded border border-sky-500/30 bg-sky-500/5 px-1.5 py-0.5 text-[11px] text-foreground"
                  >
                    {name} ×{count}
                  </span>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground">本会话没有记录到 MCP 工具调用</div>
            )}
            <div className="mt-1 text-[10px] text-muted-foreground">按 mcp__server__tool 原生工具名汇总</div>
          </div>
          <div className="rounded-md border border-border/70 p-2.5">
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              Skill 使用
            </div>
            {topSkills.length ? (
              <div className="flex flex-wrap gap-1.5">
                {topSkills.map(([name, count]) => (
                  <span
                    key={name}
                    className="rounded border border-primary/30 bg-primary/5 px-1.5 py-0.5 text-[11px] text-foreground"
                  >
                    {name} ×{count}
                  </span>
                ))}
              </div>
            ) : (
              <div className="text-[11px] text-muted-foreground">本会话没有记录到 Skill 加载</div>
            )}
            <div className="mt-1 text-[10px] text-muted-foreground">按原生 Skill 工具调用及实际读取 SKILL.md 统计</div>
            <div className="mt-2 border-t border-border/60 pt-2 text-[10px] font-medium text-muted-foreground">
              Skill 目录文件读取
            </div>
            {topSkillFileReads.length ? (
              <div className="mt-1 flex flex-wrap gap-1.5">
                {topSkillFileReads.map(([name, count]) => (
                  <span
                    key={name}
                    className="rounded border border-border bg-secondary/30 px-1.5 py-0.5 text-[11px] text-muted-foreground"
                  >
                    {name} ×{count}
                  </span>
                ))}
              </div>
            ) : (
              <div className="mt-1 text-[11px] text-muted-foreground">本会话没有记录到 Skill 从属文件读取</div>
            )}
          </div>
          <ContextUsageCard
            usage={contextUsage}
            cumulative={{ tokens: tokenSummary, cost }}
            unavailableNote={
              detail.session?.dataSource === 'indexeddb'
                ? 'Doubao 的 trajectory 与 IndexedDB 本地记录未提供 Token usage，无法计算上下文用量。'
                : undefined
            }
          />
        </div>
        <ChildAgentsSection />
      </div>
    </div>
  );
}
