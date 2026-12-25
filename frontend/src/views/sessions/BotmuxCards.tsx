import { type ReactNode, useContext } from 'react';
import type { BotmuxMessage, BotmuxTurn } from './botmuxMessages';
import { formatDate } from './lib';
import { MessageActionsContext } from './MessageItem';
import { redact } from './readerActions';

export function BotmuxCard({ item }: { item: BotmuxMessage }) {
  const { scrollToMessage } = useContext(MessageActionsContext);
  return (
    <article className="min-w-0 rounded-lg border border-border bg-card px-3 py-2" data-testid="botmux-message">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <strong className="text-assistant">Botmux → {item.target}</strong>
        <span>{item.kind}</span>
        {item.timestamp ? <time>{formatDate(item.timestamp)}</time> : null}
        <span className={item.status === '发送失败' ? 'text-destructive' : ''}>{item.status}</span>
      </div>
      {item.step >= 0 ? (
        <div className="mt-2 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
          {redact(item.body) || (!item.media && '未记录可确认的正文')}
          {item.media ? <span className="ml-1 text-muted-foreground">[{item.media}]</span> : null}
        </div>
      ) : null}
      <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted-foreground">
        {item.evidence.map(({ anchor, label }, index) =>
          anchor ? (
            <button
              type="button"
              key={`${anchor}-${index}`}
              onClick={() => scrollToMessage(anchor)}
              className="hover:text-primary hover:underline"
            >
              查看{label}
            </button>
          ) : null
        )}
      </div>
    </article>
  );
}

export function botmuxCards(info?: BotmuxTurn): Map<number, ReactNode> | undefined {
  if (!info?.items.length) return;
  const groups = new Map<number, ReactNode[]>();
  for (const item of info.items) {
    if (item.step < 0) continue;
    const cards = groups.get(item.step) || [];
    cards.push(<BotmuxCard item={item} key={`${item.step}-${cards.length}`} />);
    groups.set(item.step, cards);
  }
  return groups;
}
