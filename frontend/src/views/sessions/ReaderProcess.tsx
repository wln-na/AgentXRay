import { Fragment, memo, type ReactNode, useMemo, useState } from 'react';
import type { Platform, SessionMessage } from '@/api/types';
import { formatDurationCompact, getTextContent, parseTimestampMs } from '@/lib/pure';
import { cn } from '@/lib/utils';
import type { TimingAnalysis } from './lib';
import { isEmbeddedToolPart, MessageBubble } from './MessageItem';
import { actionStageTitle, buildReaderActions, type ReaderActionRow, safeEvidence } from './readerActions';
import type { ReaderTurn } from './readerTypes';

export interface ReaderRowAnchors {
  rowId: string;
  bodyId: string;
  aliases: string[];
}

/** Each source alias is owned by exactly one row, even for split assistant records. */
export function ReaderAliases({ anchors }: { anchors: ReaderRowAnchors }) {
  return anchors.aliases.map((id) => <span key={id} id={id} aria-hidden="true" />);
}

/** A new explicit request reopens this disclosure; polling and errors never do. */
function useReaderDisclosure(revealKey?: string): [boolean, (open: boolean) => void] {
  const [state, setState] = useState({ revealKey, open: Boolean(revealKey) });
  if (state.revealKey !== revealKey) {
    const next = { revealKey, open: revealKey ? true : state.open };
    setState(next);
    return [next.open, (open) => setState({ revealKey, open })];
  }
  return [state.open, (open) => setState({ revealKey, open })];
}

function stepLabel(message: SessionMessage): string {
  if (message.role === 'error') return '错误记录';
  if (message.role === 'reasoning') return '思考';
  if (message.role === 'toolCall') return `调用 ${message.toolName || '工具'}`;
  if (message.role === 'toolResult') return `${message.toolName || '工具'} · 结果`;
  const tools = (message.content || []).filter(isEmbeddedToolPart);
  if (tools.length) return tools.map((part) => part.name || '工具').join(' · ');
  if (message.role === 'assistant') return '过程说明';
  if (message.role === 'user') return '附带上下文';
  return message.role === 'developer' ? '系统上下文' : message.role;
}

export function isLiveAssistantPhase(message: SessionMessage): boolean {
  const phase =
    message.phase ||
    message.channel ||
    (typeof message.details === 'object' ? message.details?.phase || message.details?.channel : null);
  return message.role === 'assistant' && (phase === 'commentary' || phase === 'analysis');
}

interface IndexedStep {
  message: SessionMessage;
  actions: ReaderActionRow;
  index: number;
  anchor: ReaderRowAnchors;
}

type ReaderStepSegment =
  | { kind: 'communication'; index: number; content: ReactNode }
  | { kind: 'live'; step: IndexedStep }
  | {
      kind: 'process';
      title: string;
      steps: IndexedStep[];
      toolCount: number;
      errorCount: number;
      durationMs: number | null;
    };

function isErrorStep(message: SessionMessage): boolean {
  return message.role === 'error' || message.isError || (message.content || []).some((part) => part.is_error);
}

function stepErrors({ message, actions }: IndexedStep): number {
  return actions.results.filter((result) => result.status === '失败').length || Number(isErrorStep(message));
}

function segmentDurationMs(steps: IndexedStep[]): number | null {
  let first: number | null = null;
  let last: number | null = null;
  for (const { message } of steps) {
    const timestamp = parseTimestampMs(message.timestamp);
    if (timestamp === null) continue;
    first = first === null ? timestamp : Math.min(first, timestamp);
    last = last === null ? timestamp : Math.max(last, timestamp);
  }
  return first !== null && last !== null && last > first ? last - first : null;
}

/** Keep adjacent execution records together, but never move a phase reply across them. */
function buildStepSegments(steps: IndexedStep[], afterStep?: ReadonlyMap<number, ReactNode>): ReaderStepSegment[] {
  const segments: ReaderStepSegment[] = [];
  let processSteps: IndexedStep[] = [];
  let progress = '';
  const flushProcess = () => {
    if (!processSteps.length) return;
    segments.push({
      kind: 'process',
      title: actionStageTitle(
        processSteps.map((step) => step.actions),
        progress
      ),
      steps: processSteps,
      toolCount: processSteps.reduce((count, step) => count + step.actions.calls.length, 0),
      errorCount: processSteps.reduce((count, step) => count + stepErrors(step), 0),
      durationMs: segmentDurationMs(processSteps),
    });
    processSteps = [];
    progress = '';
  };

  for (const step of steps) {
    if (isLiveAssistantPhase(step.message) && !step.actions.calls.length) {
      flushProcess();
      segments.push({ kind: 'live', step });
      progress = step.actions.progress;
    } else {
      if (step.actions.task || step.actions.progress) flushProcess();
      processSteps.push(step);
    }
    if (afterStep?.has(step.index)) {
      flushProcess();
      progress = '';
      segments.push({ kind: 'communication', index: step.index, content: afterStep.get(step.index) });
    }
  }
  flushProcess();
  return segments;
}

interface ProcessContext {
  timing: TimingAnalysis;
  contextEnabled: boolean;
  platform: Platform;
  sessionId?: string;
  dir?: string;
}

const ReaderStep = memo(function ReaderStep({
  message,
  actions,
  anchors,
  revealKey,
  context,
}: {
  message: SessionMessage;
  actions: ReaderActionRow;
  anchors: ReaderRowAnchors;
  revealKey?: string;
  context: ProcessContext;
}) {
  const [open, setOpen] = useReaderDisclosure(revealKey);
  const error = isErrorStep(message);
  const textLength = getTextContent(message.content).length;
  const items = [...actions.calls, ...actions.results];
  const descriptions = actions.calls.map((action) => action.description).filter(Boolean);
  return (
    <div id={anchors.rowId} data-reader-step="true" className="min-w-0 scroll-mt-20">
      <ReaderAliases anchors={anchors} />
      <details
        open={open}
        onToggle={(event) => {
          if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
        }}
        className="group/step"
      >
        <summary className="flex min-w-0 cursor-pointer list-none items-center gap-2 rounded px-2 py-2 text-xs hover:bg-secondary/50 [&::-webkit-details-marker]:hidden">
          <span aria-hidden="true" className="text-muted-foreground transition-transform group-open/step:rotate-90">
            ›
          </span>
          {items.length ? (
            <span className="min-w-0 flex-1 space-y-1">
              {items.map((item, position) => (
                <span key={`${item.id}-${position}`} className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="min-w-0 truncate text-foreground">
                    {position >= actions.calls.length ? '返回 · ' : ''}
                    {item.label}
                  </span>
                  {item.summary ? <span>{item.summary}</span> : null}
                  <span className={cn('ml-auto', item.status === '失败' && 'text-destructive')}>{item.status}</span>
                  {item.durationMs != null ? <span>{formatDurationCompact(item.durationMs)}</span> : null}
                </span>
              ))}
            </span>
          ) : (
            <>
              <span className={cn('min-w-0 truncate', error && 'text-destructive')}>{stepLabel(message)}</span>
              <span className="ml-auto flex shrink-0 items-center gap-2 text-[11px] text-muted-foreground">
                {textLength ? <span>{textLength.toLocaleString()} 字</span> : null}
                {error ? <span className="text-destructive">失败</span> : null}
              </span>
            </>
          )}
        </summary>
        {open ? (
          <div data-reader-step-detail="true" className="min-w-0 pb-3 pl-4">
            {descriptions.length ? (
              <p className="mb-1 break-words text-xs">原始描述：{descriptions.join(' · ')}</p>
            ) : null}
            <MessageBubble
              message={items.length ? safeEvidence(message) : message}
              domId={anchors.bodyId}
              timing={context.timing.timingByMessage.get(message)}
              expandedDetails
              revealKey={revealKey}
              contextEnabled={context.contextEnabled}
              contextPlatform={context.platform}
              contextSessionId={context.sessionId}
              contextDir={context.dir}
            />
          </div>
        ) : null}
      </details>
    </div>
  );
});

const ReaderProcessBlock = memo(function ReaderProcessBlock({
  segment,
  revealStepIndex,
  revealKey,
  context,
}: {
  segment: Extract<ReaderStepSegment, { kind: 'process' }>;
  revealStepIndex: number;
  revealKey?: string;
  context: ProcessContext;
}) {
  const containsReveal = revealStepIndex >= 0 && segment.steps.some(({ index }) => index === revealStepIndex);
  const [open, setOpen] = useReaderDisclosure(containsReveal ? revealKey : undefined);
  return (
    <details
      open={open}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
      data-testid="reader-process"
      data-reader-process-segment={segment.steps[0]?.index}
      className="group/process min-w-0"
    >
      <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 py-2 text-xs text-muted-foreground [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="transition-transform group-open/process:rotate-90">
          ›
        </span>
        {segment.title ? <span className="min-w-0 truncate font-medium text-foreground">{segment.title}</span> : null}
        <span>执行过程 · {segment.steps.length} 步</span>
        <span>{segment.toolCount} 次工具调用</span>
        {segment.durationMs !== null ? <span>{formatDurationCompact(segment.durationMs)}</span> : null}
        {segment.errorCount ? <span className="text-destructive">{segment.errorCount} 个错误</span> : null}
      </summary>
      {open ? (
        <div data-reader-process-steps="true" className="ml-1 min-w-0 border-l border-border/70 py-1 pl-3">
          {segment.steps.map(({ message, index, anchor, actions }) => (
            <ReaderStep
              key={anchor.rowId}
              message={message}
              actions={actions}
              anchors={anchor}
              revealKey={index === revealStepIndex ? revealKey : undefined}
              context={context}
            />
          ))}
        </div>
      ) : null}
    </details>
  );
});

export const ReaderProcess = memo(function ReaderProcess({
  turn,
  anchors,
  afterStep,
  revealStepIndex,
  revealKey,
  ...context
}: ProcessContext & {
  turn: ReaderTurn;
  anchors: ReaderRowAnchors[];
  afterStep?: ReadonlyMap<number, ReactNode>;
  revealStepIndex: number;
  revealKey?: string;
}) {
  const actions = useMemo(() => buildReaderActions(turn.steps), [turn.steps]);
  const indexedSteps = turn.steps.map((message, index) => ({
    message,
    index,
    anchor: anchors[index],
    actions: actions[index],
  }));
  const segments = buildStepSegments(indexedSteps, afterStep);
  if (!turn.steps.length) return null;
  return (
    <div className="min-w-0 space-y-3">
      {segments.map((segment) =>
        segment.kind === 'communication' ? (
          <Fragment key={`communication-${segment.index}`}>{segment.content}</Fragment>
        ) : segment.kind === 'live' ? (
          <div
            key={segment.step.anchor.rowId}
            id={segment.step.anchor.rowId}
            data-testid="live-assistant-phase"
            className="min-w-0 rounded-lg border border-[hsl(var(--assistant))]/20 bg-[hsl(var(--assistant))]/[0.03] px-3 py-2"
          >
            <ReaderAliases anchors={segment.step.anchor} />
            <div className="mb-1 text-[11px] font-medium text-muted-foreground">阶段性回复</div>
            <MessageBubble
              message={segment.step.message}
              domId={segment.step.anchor.bodyId}
              timing={context.timing.timingByMessage.get(segment.step.message)}
              showReasoning={false}
              contextEnabled={context.contextEnabled}
              contextPlatform={context.platform}
              contextSessionId={context.sessionId}
              contextDir={context.dir}
            />
          </div>
        ) : (
          <ReaderProcessBlock
            key={`process-${segment.steps[0]?.anchor.rowId ?? 'empty'}`}
            segment={segment}
            revealStepIndex={revealStepIndex}
            revealKey={revealKey}
            context={context}
          />
        )
      )}
    </div>
  );
});
