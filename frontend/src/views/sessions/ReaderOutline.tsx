import { Bot, CircleHelp, Loader2, X } from 'lucide-react';
import type { ReactElement } from 'react';
import { cn } from '@/lib/utils';
import { readerAnchorId } from './readerTurns';
import type { ReaderTurn } from './readerTypes';

export interface ReaderOutlineProps {
  turns: ReaderTurn[];
  activeTurnKey: string | null;
  onJump: (messageId: string) => void;
  hasMoreBefore: boolean;
  onLoadOlder: () => void;
  loadingMore: boolean;
  onClose: () => void;
  embedded?: boolean;
}

const jumpButton =
  'min-w-0 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60';

export function ReaderOutline({
  turns,
  activeTurnKey,
  onJump,
  hasMoreBefore,
  onLoadOlder,
  loadingMore,
  onClose,
  embedded = false,
}: ReaderOutlineProps): ReactElement {
  return (
    <nav
      aria-label="会话目录"
      className={cn(
        'flex h-full min-h-0 w-full shrink-0 flex-col overflow-hidden bg-background',
        !embedded && 'border-l border-border lg:w-[260px]'
      )}
    >
      <div className="shrink-0 border-b border-border px-3 py-3">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-semibold">会话目录</div>
            <div className="mt-0.5 text-[11px] text-muted-foreground">{turns.length} 个对话单元</div>
          </div>
          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-muted px-2 py-1 text-[10px] text-muted-foreground"
            title="按一条用户提问和对应助手回复分组，不代表任务数量"
          >
            <CircleHelp aria-hidden="true" className="h-3 w-3" />
            与任务独立
          </span>
        </div>
        {!embedded && (
          <button
            type="button"
            aria-label="关闭目录"
            title="关闭目录"
            onClick={onClose}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        )}
      </div>
      <div className="shrink-0 border-b border-border px-3 pb-3 pt-2 text-[11px] leading-5 text-muted-foreground">
        <p>按“提问 → 回复”定位历史内容；一个任务可能跨多个对话单元。</p>
        <p>仅列出已加载内容。</p>
        {hasMoreBefore && (
          <div className="mt-1">
            <p>还有更早历史未加载</p>
            <button
              type="button"
              disabled={loadingMore}
              aria-busy={loadingMore}
              onClick={onLoadOlder}
              className="mt-1 inline-flex items-center gap-1 rounded py-1 text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              {loadingMore && <Loader2 aria-hidden="true" className="h-3 w-3 animate-spin" />}
              {loadingMore ? '正在加载…' : '加载更早消息'}
            </button>
          </div>
        )}
      </div>
      <ol
        aria-label="已加载对话轮次"
        className="m-0 min-h-0 flex-1 list-none overflow-y-auto overscroll-contain p-2 [scrollbar-gutter:stable]"
      >
        {turns.length === 0 && <li className="px-2 py-6 text-center text-xs text-muted-foreground">暂无已加载对话</li>}
        {turns.map((turn, index) => {
          const active = turn.key === activeTurnKey;
          const questionId = turn.question ? readerAnchorId(turn, turn.question) : null;
          const replyId = turn.reply ? readerAnchorId(turn, turn.reply) : null;
          const questionSummary = turn.title || (turn.question ? '未提供提问文本' : '未加载提问');
          const replySummary = turn.replyPreview || (turn.reply ? '回复无文本内容' : '暂无最终回复');
          return (
            <li
              key={turn.key}
              aria-current={active ? 'location' : undefined}
              data-turn-key={turn.key}
              className={cn(
                'relative mb-2 flex min-w-0 flex-col gap-2 rounded-lg border bg-card p-2.5 shadow-sm transition-colors',
                active ? 'border-primary bg-accent/60 ring-1 ring-primary/20' : 'border-border/70 hover:bg-accent/30'
              )}
            >
              <div className="flex items-center justify-between gap-2 text-[10px] tabular-nums text-muted-foreground">
                <span>对话单元 {index + 1}</span>
                <span>
                  {turn.partial ? '历史不完整 · ' : ''}
                  {turn.steps.length} 步 · {turn.errorCount} 个错误
                </span>
              </div>
              <button
                type="button"
                aria-label={`跳到提问：${questionSummary}`}
                title={questionSummary}
                disabled={!questionId}
                onClick={() => {
                  if (questionId) onJump(questionId);
                }}
                className={cn(jumpButton, 'group flex min-w-0 max-w-full items-start gap-2 text-left')}
              >
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary/10 text-[10px] font-semibold text-primary">
                  问
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[10px] text-muted-foreground">用户提问</span>
                  <span className="line-clamp-2 break-words text-xs text-foreground group-hover:text-primary">
                    {questionSummary}
                  </span>
                </span>
              </button>
              <button
                type="button"
                aria-label={`跳到回复：${replySummary}`}
                title={replySummary}
                disabled={!replyId}
                onClick={() => {
                  if (replyId) onJump(replyId);
                }}
                className={cn(jumpButton, 'group flex min-w-0 items-start gap-2 text-left')}
              >
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-secondary text-muted-foreground">
                  <Bot aria-hidden="true" className="h-3.5 w-3.5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[10px] text-muted-foreground">助手回复</span>
                  <span className="line-clamp-2 break-words text-xs text-muted-foreground group-hover:text-foreground">
                    {replySummary}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
