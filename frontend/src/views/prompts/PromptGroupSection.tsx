// One directory group: h3 header + session rows (collapse/expand, id link,
// preview, count chip, hover 🗑) + prompt rows.
// 已移除批量选择的三态复选框与组/会话级全选。

import { useEffect, useState } from 'react';

import type { PromptEntry, PromptGroup, PromptSession } from '@/api/types';

import { PromptItemRow } from './PromptItemRow';

interface PromptGroupSectionProps {
  group: PromptGroup;
  /** searching expands every session by default */
  searchActive: boolean;
  onHideSession: (session: PromptSession) => void;
  onHidePrompt: (prompt: PromptEntry) => void;
  hidePending: boolean;
  onStarPrompt: (prompt: PromptEntry) => void;
  onOpenSession: (sessionId: string) => void;
}

export function PromptGroupSection({
  group,
  searchActive,
  onHideSession,
  onHidePrompt,
  hidePending,
  onStarPrompt,
  onOpenSession,
}: PromptGroupSectionProps) {
  // Expansion: per-session override on top of the search-driven default.
  const [openOverrides, setOpenOverrides] = useState<Record<number, boolean>>({});
  useEffect(() => setOpenOverrides({}), [searchActive, group]);

  const groupPromptCount = group.sessions.reduce((m, s) => m + s.promptCount, 0);

  return (
    <section className="app-surface min-w-0 p-4 sm:p-5">
      <h3 className="mb-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm font-semibold">
        <span className="min-w-0 break-all">{group.directory}</span>
        <span className="text-xs font-normal text-muted-foreground">
          — {group.sessions.length} sessions / {groupPromptCount} prompts
        </span>
      </h3>

      <div className="space-y-2">
        {group.sessions.map((s, si) => {
          const expanded = openOverrides[si] ?? searchActive;
          const dateStr = s.timestamp ? new Date(s.timestamp).toLocaleString() : '—';
          return (
            <div key={s.id} className="min-w-0 overflow-hidden rounded-md border border-border">
              <div
                role="treeitem"
                tabIndex={0}
                aria-expanded={expanded}
                className="group/session flex cursor-pointer select-none flex-wrap items-center gap-2 px-2 py-1.5 text-xs hover:bg-accent/40"
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('button, input, a, [data-session-link]')) return;
                  setOpenOverrides((prev) => ({ ...prev, [si]: !expanded }));
                }}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  if ((e.target as HTMLElement).closest('button, input, a, [data-session-link]')) return;
                  e.preventDefault();
                  setOpenOverrides((prev) => ({ ...prev, [si]: !expanded }));
                }}
              >
                <span className="text-muted-foreground">{expanded ? '▼' : '▶'}</span>
                <span className="text-muted-foreground">{dateStr}</span>
                <button
                  type="button"
                  data-session-link
                  className="cursor-pointer bg-transparent p-0 font-mono text-primary hover:underline"
                  title="Open session"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenSession(s.id);
                  }}
                >
                  {s.id.slice(0, 12)}…
                </button>
                <span className="min-w-0 flex-1 truncate text-foreground/80" title={s.prompts[0].text.slice(0, 500)}>
                  {s.prompts[0].text.replace(/\s+/g, ' ').slice(0, 160)}
                </span>
                {s.slug && <span className="max-w-full truncate text-muted-foreground">{s.slug}</span>}
                {s.title && <span className="max-w-full truncate text-muted-foreground">{s.title}</span>}
                <span className="rounded-full border border-border px-2 py-0.5 text-[11px] text-muted-foreground">
                  {s.promptCount} prompt{s.promptCount > 1 ? 's' : ''}
                </span>
                <button
                  type="button"
                  className="rounded px-1.5 py-0.5 transition-opacity hover:bg-destructive/20 focus-visible:opacity-100 sm:opacity-0 sm:group-hover/session:opacity-100"
                  title="隐藏本 session 全部 prompt"
                  disabled={hidePending}
                  onClick={(e) => {
                    e.stopPropagation();
                    onHideSession(s);
                  }}
                >
                  🗑
                </button>
              </div>
              {expanded && (
                <div className="space-y-2 border-t border-border/70 p-2">
                  {s.prompts.map((p, pi) => (
                    <PromptItemRow
                      key={`${s.id}:${pi}`}
                      prompt={p}
                      onHide={() => onHidePrompt(p)}
                      hidePending={hidePending}
                      onStar={() => onStarPrompt(p)}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
