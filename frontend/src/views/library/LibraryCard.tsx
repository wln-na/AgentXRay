// Library card: name/source/date head, per-target install toggles, description,
// tags, clamped content, Copy/编辑/删除 actions.
// Legacy reference: public/js/app.js renderLibrary card template (~2133-2284).

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { deleteLibraryPrompt, installLibraryPrompt, uninstallLibraryPrompt } from '@/api/client';
import type { InstallTarget, LibraryPrompt } from '@/api/types';
import { CopyButton } from '@/components/CopyButton';
import { Markdown } from '@/components/Markdown';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const TARGETS: { target: InstallTarget; label: string }[] = [
  { target: 'claude', label: 'Claude' },
  { target: 'codex', label: 'Codex' },
  { target: 'omp', label: 'OMP' },
];

export function LibraryCard({ prompt, onEdit }: { prompt: LibraryPrompt; onEdit: () => void }) {
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const content = prompt.content || '';
  const long = content.length > 500;
  const dateStr = prompt.createdAt ? new Date(prompt.createdAt).toLocaleString() : '—';

  const toggleInstall = useMutation({
    mutationFn: ({ target, installed }: { target: InstallTarget; installed: boolean }) =>
      installed ? uninstallLibraryPrompt(prompt.name, [target]) : installLibraryPrompt(prompt.name, [target]),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['library'] }),
    onError: (err: Error, { installed }) => toast.error((installed ? '卸载失败: ' : '安装失败: ') + err.message),
  });

  const remove = useMutation({
    mutationFn: () => deleteLibraryPrompt(prompt.name),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['library'] }),
    onError: (err: Error) => toast.error(`删除失败: ${err.message}`),
  });

  return (
    <div className="app-surface min-w-0 p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-all font-mono text-sm font-semibold text-primary">/{prompt.name}</span>
        <span className="rounded-full bg-muted px-2 py-px text-[0.7rem] text-muted-foreground">
          {prompt.source || 'manual'}
        </span>
        <span className="text-xs text-muted-foreground">{dateStr}</span>
        <span className="flex w-full flex-wrap gap-1 sm:ml-auto sm:w-auto">
          {TARGETS.map(({ target, label }) => {
            const installed = !!prompt.installed?.[target];
            return (
              <button
                key={target}
                type="button"
                disabled={toggleInstall.isPending}
                title={installed ? '点击卸载' : `安装为 /${prompt.name}`}
                onClick={() => toggleInstall.mutate({ target, installed })}
                className={cn(
                  'rounded-md border px-2.5 py-1 text-[0.7rem] transition-colors disabled:opacity-50',
                  installed
                    ? 'border-primary/30 bg-primary/5 text-primary'
                    : 'border-border text-muted-foreground hover:border-primary/50'
                )}
              >
                {label}
              </button>
            );
          })}
        </span>
      </div>
      {prompt.description && <div className="mt-2 break-words text-sm text-muted-foreground">{prompt.description}</div>}
      {prompt.tags?.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1">
          {prompt.tags.map((tag) => (
            <span key={tag} className="rounded bg-muted px-1.5 py-px text-[0.7rem] text-muted-foreground">
              {tag}
            </span>
          ))}
        </div>
      )}
      <div className={cn('mt-3 min-w-0 overflow-x-auto break-words', long && !expanded && 'max-h-40 overflow-hidden')}>
        <Markdown text={content} />
      </div>
      {long && (
        <button
          type="button"
          className="mt-1 text-xs text-primary hover:underline"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
      <div className="mt-4 flex flex-wrap gap-2 border-t border-border pt-3">
        <CopyButton text={content} />
        <Button variant="outline" size="sm" onClick={onEdit}>
          编辑
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={remove.isPending}
          onClick={() => {
            if (confirm(`删除 "${prompt.name}"？已安装的 slash command 副本也会一并移除。`)) {
              remove.mutate();
            }
          }}
        >
          删除
        </Button>
      </div>
    </div>
  );
}
