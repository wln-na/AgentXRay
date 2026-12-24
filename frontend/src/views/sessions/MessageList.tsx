// The parent supplies reading turns. Pagination and sorting never regroup messages here.
import { useMemo } from 'react';
import type { Platform, SessionMessage } from '@/api/types';
import { useAppStore } from '@/store';
import { BotmuxCard, botmuxCards } from './BotmuxCards';
import { botmuxMessages } from './botmuxMessages';
import type { MsgFilter, TimingAnalysis } from './lib';
import { messageAnchorId } from './lib';
import { isEmbeddedToolPart, MessageBubble } from './MessageItem';
import { ReaderAliases, ReaderProcess, type ReaderRowAnchors } from './ReaderProcess';
import { readerAnchorId } from './readerTurns';
import type { ReaderMode, ReaderTurn } from './readerTypes';

export const MSG_BATCH_SIZE = 60;

interface TurnRows {
  turn: ReaderTurn;
  question?: ReaderRowAnchors;
  reply?: ReaderRowAnchors;
  steps: ReaderRowAnchors[];
}

function messageIds(message: SessionMessage, includeTools = false): string[] {
  return Array.from(
    new Set(
      [
        messageAnchorId(message),
        message.id,
        message.toolCallId,
        ...(includeTools ? (message.content || []).filter(isEmbeddedToolPart).map((part) => part.id) : []),
      ].filter((id): id is string => Boolean(id))
    )
  );
}

/** Reserve every exact record anchor before assigning any legacy aliases. */
function buildTurnRows(turns: ReaderTurn[]): TurnRows[] {
  const used = new Set(turns.map((turn) => turn.key));
  const pendingAliases: { anchors: ReaderRowAnchors; ids: string[]; result: boolean }[] = [];
  function claim(preferred: string): string {
    let id = preferred;
    let suffix = 1;
    while (used.has(id)) id = `${preferred}--reader-${suffix++}`;
    used.add(id);
    return id;
  }
  function allocate(turn: ReaderTurn, message: SessionMessage, fallback: string, process = false): ReaderRowAnchors {
    const primary = readerAnchorId(turn, message) || fallback;
    const anchors = {
      rowId: claim(`row-${primary}`),
      bodyId: claim(`message-${primary}`),
      aliases: [],
    };
    pendingAliases.push({
      anchors,
      ids: [primary, ...messageIds(message, process)],
      result: message.role === 'toolResult',
    });
    return anchors;
  }
  const rows: TurnRows[] = turns.map((turn) => ({
    turn,
    question: turn.question ? allocate(turn, turn.question, `${turn.key}-question`) : undefined,
    reply: turn.reply ? allocate(turn, turn.reply, `${turn.key}-reply`) : undefined,
    steps: [],
  }));
  for (const row of rows) {
    row.steps = row.turn.steps.map((message, index) =>
      allocate(row.turn, message, `${row.turn.key}-step-${index}`, true)
    );
  }
  // A legacy alias on an earlier row must never steal a later record's id.
  for (const { anchors, ids, result } of pendingAliases) {
    for (const id of ids.flatMap((id) => [`row-${id}`, `message-${id}`, ...(result ? [`tool-result-${id}`] : [])])) {
      if (!used.has(id)) {
        used.add(id);
        anchors.aliases.push(id);
      }
    }
  }
  return rows;
}

export function MessageList({
  messages,
  turns,
  mode,
  revealMessageId,
  revealRequest = 0,
  platform,
  sessionId,
  dir,
  timing,
  visibleUnitCount,
  onLoadMore,
  onLoadTurnStart,
  hasMoreBefore,
  loadingMore,
  loadingTurnStart = false,
}: {
  messages: SessionMessage[];
  turns: ReaderTurn[];
  mode: ReaderMode;
  revealMessageId: string | null;
  revealRequest?: number;
  platform: Platform;
  sessionId?: string;
  dir?: string;
  /** Kept for callers; filtering/grouping belongs to the parent's reader model. */
  msgFilter: MsgFilter;
  timing: TimingAnalysis;
  visibleUnitCount: number;
  onLoadMore: () => void;
  onLoadTurnStart?: () => void;
  hasMoreBefore?: boolean;
  loadingMore?: boolean;
  loadingTurnStart?: boolean;
}) {
  const msgOrder = useAppStore((state) => state.msgOrder);
  const rows = useMemo(() => buildTurnRows(turns), [turns]);
  const communications = useMemo(() => botmuxMessages(turns), [turns]);
  const contextEnabled =
    (platform === 'codex' || platform === 'claude-code' || platform === 'claude-desktop' || platform === 'dsh') &&
    Boolean(sessionId);
  const revealKey = revealMessageId ? JSON.stringify([revealMessageId, revealRequest]) : undefined;
  // Search all exact record ids globally before considering legacy aliases.
  // Body ids stay distinct from their derived process/thinking records.
  let revealRow: ReaderRowAnchors | undefined;
  if (revealMessageId) {
    for (const row of rows) {
      if (row.turn.question && readerAnchorId(row.turn, row.turn.question) === revealMessageId) {
        revealRow = row.question;
      } else if (row.turn.reply && readerAnchorId(row.turn, row.turn.reply) === revealMessageId) {
        revealRow = row.reply;
      } else {
        const index = row.turn.steps.findIndex((message) => readerAnchorId(row.turn, message) === revealMessageId);
        if (index >= 0) revealRow = row.steps[index];
      }
      if (revealRow) break;
    }
  }
  if (revealMessageId && !revealRow) {
    for (const row of rows) {
      if (row.turn.question && messageIds(row.turn.question).includes(revealMessageId)) revealRow = row.question;
      else if (row.turn.reply && messageIds(row.turn.reply).includes(revealMessageId)) revealRow = row.reply;
      else {
        const index = row.turn.steps.findIndex((message) => messageIds(message, true).includes(revealMessageId));
        if (index >= 0) revealRow = row.steps[index];
        else {
          const derived = row.turn.steps.findIndex(
            (message) => message.id === `${revealMessageId}:process` || message.id === `${revealMessageId}:thinking`
          );
          if (derived >= 0) revealRow = row.steps[derived];
        }
      }
      if (revealRow) break;
    }
  }
  const count = Math.max(0, Math.min(rows.length, visibleUnitCount));
  const visibleRows = rows.slice(rows.length - count);
  if (msgOrder === 'newest-first') visibleRows.reverse();
  const remaining = rows.length - count;
  const loadMore =
    remaining > 0 || hasMoreBefore ? (
      <div className="flex justify-center py-3" id="loadMoreBar">
        <button
          type="button"
          onClick={onLoadMore}
          disabled={loadingMore}
          className="rounded-md border border-border px-3 py-1.5 text-xs text-muted-foreground hover:border-primary/50 hover:text-foreground disabled:opacity-50"
        >
          {loadingMore
            ? '正在加载更早消息…'
            : remaining > 0
              ? `加载更早 ${Math.min(remaining, MSG_BATCH_SIZE)} 轮（还有 ${remaining} 轮）`
              : '加载更早消息'}
        </button>
      </div>
    ) : null;

  if (!messages.length && !turns.length && !hasMoreBefore) {
    return <div className="py-8 text-center text-sm text-muted-foreground">Session messages will appear here.</div>;
  }
  return (
    <div className="mx-auto w-full max-w-[860px] min-w-0" data-testid="message-list">
      {msgOrder !== 'newest-first' ? loadMore : null}
      {visibleRows.map(({ turn, question, reply, steps }) => {
        const info = communications.get(turn);
        const cards = botmuxCards(info);
        const duplicate =
          (info?.forwarded && !info.items.includes(info.forwarded)) || (info?.forwarded && info.forwarded.step >= 0);
        return (
          <section
            key={turn.key}
            id={turn.key}
            data-reader-turn={turn.key}
            className="min-w-0 space-y-5 border-b border-border/60 py-8 last:border-b-0"
          >
            {turn.question && question ? (
              <div id={question.rowId} className="min-w-0 scroll-mt-20">
                <ReaderAliases anchors={question} />
                {info?.wrapped || info?.ambiguous ? (
                  <div className="mb-1 text-right text-xs text-muted-foreground">
                    {info.ambiguous ? '来源未知 · 保留原始输入' : '用户 → Botmux'}
                  </div>
                ) : null}
                <MessageBubble
                  message={turn.question}
                  domId={question.bodyId}
                  timing={timing.timingByMessage.get(turn.question)}
                  revealKey={revealRow === question ? revealKey : undefined}
                  contextEnabled={contextEnabled}
                  contextPlatform={platform}
                  contextSessionId={sessionId}
                  contextDir={dir}
                />
              </div>
            ) : null}
            {mode !== 'conversation' ? (
              <ReaderProcess
                // Each explicit jump resets previous step disclosures; polling keeps their state.
                key={revealKey ?? 'reading'}
                turn={turn}
                afterStep={cards}
                anchors={steps}
                revealStepIndex={revealRow ? steps.indexOf(revealRow) : -1}
                revealKey={revealKey}
                timing={timing}
                contextEnabled={contextEnabled}
                platform={platform}
                sessionId={sessionId}
                dir={dir}
              />
            ) : cards ? (
              Array.from(cards.values())
            ) : null}
            {turn.reply && reply ? (
              <div id={reply.rowId} className="min-w-0 scroll-mt-20">
                <ReaderAliases anchors={reply} />
                {info?.forwarded && !duplicate ? <BotmuxCard item={info.forwarded} /> : null}
                {duplicate && revealRow !== reply ? (
                  <p className="text-xs text-muted-foreground">生成记录已关联至同一条通讯</p>
                ) : (
                  <MessageBubble
                    message={turn.reply}
                    domId={reply.bodyId}
                    timing={timing.timingByMessage.get(turn.reply)}
                    showEmbeddedToolCalls={false}
                    showReasoning={false}
                  />
                )}
              </div>
            ) : turn.partial ? (
              <div className="flex flex-wrap items-center gap-2 py-2 text-sm text-muted-foreground">
                <span>本轮更早记录尚未加载，最终回复可能在更早记录中。</span>
                {onLoadTurnStart ? (
                  <button
                    type="button"
                    disabled={loadingTurnStart || loadingMore}
                    onClick={onLoadTurnStart}
                    className="rounded px-1 py-0.5 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
                  >
                    {loadingTurnStart ? '正在加载本轮…' : '加载到本轮起点'}
                  </button>
                ) : null}
              </div>
            ) : info?.items.some(
                (item) => item.kind === '最终回复' && item.target === '当前会话'
              ) ? null : turn.errorCount > 0 ? (
              <p className="py-2 text-sm text-destructive">本轮执行失败，未生成最终回复。</p>
            ) : (
              <p className="py-2 text-sm text-muted-foreground">尚未记录最终回复</p>
            )}
          </section>
        );
      })}
      {msgOrder === 'newest-first' ? loadMore : null}
    </div>
  );
}
