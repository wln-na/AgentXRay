// 资产库 view: cards + search + install toggles + CRUD form.
// 已移除：Fabric Patterns 导入（外部 GitHub 依赖）、版本历史对话框、
// 排序选择器、使用次数徽章（额外一次全量扫描）。

import { useQuery } from '@tanstack/react-query';
import { LibraryBig } from 'lucide-react';
import { useState } from 'react';
import { getLibrary } from '@/api/client';
import type { LibraryPrompt } from '@/api/types';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useAppStore } from '@/store';
import { LibraryCard } from './LibraryCard';
import { LibraryFormDialog } from './LibraryFormDialog';

function matchesSearch(p: LibraryPrompt, q: string): boolean {
  if (!q) return true;
  if (p.name.toLowerCase().includes(q)) return true;
  if ((p.description || '').toLowerCase().includes(q)) return true;
  if ((p.tags || []).some((t) => t.toLowerCase().includes(q))) return true;
  return (p.content || '').toLowerCase().includes(q);
}

export function LibraryView() {
  const isActive = useAppStore((s) => s.view === 'prompt' && s.promptTab === 'installed');
  const openLibraryForm = useAppStore((s) => s.openLibraryForm);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<'all' | 'installed' | 'uninstalled'>('installed');

  const library = useQuery({ queryKey: ['library'], queryFn: getLibrary });

  const all = library.data?.prompts || [];
  const isInstalled = (p: LibraryPrompt): boolean => !!(p.installed?.claude || p.installed?.codex || p.installed?.omp);
  const installedCount = all.filter(isInstalled).length;
  const q = search.trim().toLowerCase();
  const prompts = all
    .filter((p) => matchesSearch(p, q))
    .filter((p) => filter === 'all' || (filter === 'installed' ? isInstalled(p) : !isInstalled(p)))
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());

  return (
    <div className="app-page min-w-0 space-y-5 [[hidden]_&]:!hidden">
      <header className="app-page-header work-page-header flex flex-wrap items-start gap-4">
        <div className="work-page-title">
          <span className="work-page-icon">
            <LibraryBig className="h-5 w-5" />
          </span>
          <div className="min-w-0 space-y-1.5">
            <span className="work-page-eyebrow">当前范围的共享资产</span>
            <h2 className="text-xl font-semibold tracking-tight">资产库</h2>
            <p className="text-sm leading-6 text-muted-foreground">
              <span className="mr-2 inline-block rounded-md bg-secondary px-2 py-0.5 text-xs">🌐 全平台</span>
              Prompt 资产库（~/.agentxray/library）— 点亮 Claude / Codex / OMP 开关即安装为该工具的 slash
              command，工具内 <code className="rounded bg-muted px-1 text-xs">/名字</code> 调用 · {all.length} prompt
              {all.length === 1 ? '' : 's'}
              {' · '}
              {installedCount} 已安装 / {all.length - installedCount} 未安装
              {q || filter !== 'all' ? ` — showing ${prompts.length}` : ''}
            </p>
          </div>
        </div>
      </header>
      <div className="work-page-toolbar flex flex-wrap items-center gap-2">
        <Input
          type="search"
          placeholder="按名称 / 标签 / 描述 / 正文过滤"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="h-9 min-w-0 w-full sm:max-w-sm"
        />
        {(
          [
            ['all', `全部库存 ${all.length}`],
            ['installed', `已安装 ${installedCount}`],
            ['uninstalled', `未安装 ${all.length - installedCount}`],
          ] as const
        ).map(([value, label]) => (
          <Button
            key={value}
            variant={filter === value ? 'secondary' : 'outline'}
            size="sm"
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
          </Button>
        ))}
        <Button size="sm" onClick={() => openLibraryForm(null, false)}>
          新建 Prompt
        </Button>
      </div>
      {library.isLoading && (
        <div role="status" className="text-sm text-muted-foreground">
          Loading library…
        </div>
      )}
      {library.isError && (
        <div role="alert" className="break-words text-sm text-destructive">
          Failed to load library: {(library.error as Error).message}
        </div>
      )}
      {prompts.length ? (
        <div className="space-y-4">
          {prompts.map((p) => (
            <LibraryCard key={p.name} prompt={p} onEdit={() => openLibraryForm(p, true)} />
          ))}
        </div>
      ) : !library.isLoading && !library.isError ? (
        <div className="app-surface px-4 py-12 text-center text-sm text-muted-foreground">
          {all.length
            ? '没有匹配的 Prompt，可切换到「全部库存」管理其他资产。'
            : '资产库为空。在「发现」标签点 ⭐ 收藏，或点击「新建 Prompt」。'}
        </div>
      ) : null}
      {isActive && <LibraryFormDialog />}
    </div>
  );
}
