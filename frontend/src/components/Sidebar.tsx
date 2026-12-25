// Left sidebar: header/settings, OpenClaw agent nav,
// archived/auto-refresh/auto-scroll toggles, and the (virtualized) session
// list. The search box now lives in the PlatformBar nav bar (SessionSearch),
// which writes searchTerm/searchMatchedIds into the store.

import { useQuery } from '@tanstack/react-query';
import { ChevronDown, Settings, X } from 'lucide-react';
import { lazy, Suspense, useEffect, useId, useState } from 'react';
import { getAgents } from '@/api/client';
import { SettingsDialog } from '@/components/SettingsDialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';
import { isNativeLocalScope, useSessionBrowser } from '@/views/federation/scope';
import { SessionList } from '@/views/sessions/SessionList';

const FederationSessionList = lazy(() =>
  import('@/views/federation/FederationView').then((module) => ({ default: module.FederationSessionList }))
);

function ToggleRow({
  label,
  title,
  checked,
  onChange,
}: {
  label: string;
  title: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  const checkboxId = useId();
  return (
    <label
      htmlFor={checkboxId}
      className="flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground"
      title={title}
    >
      <Checkbox
        id={checkboxId}
        checked={checked}
        onCheckedChange={(v) => onChange(v === true)}
        className="h-3.5 w-3.5"
      />
      {label}
    </label>
  );
}

// OpenClaw stores sessions per agent (~/.openclaw/agents/<name>/sessions)
function AgentNav() {
  const settings = useAppStore((s) => s.settings);
  const selectedAgent = useAppStore((s) => s.selectedAgent);
  const setSelectedAgent = useAppStore((s) => s.setSelectedAgent);
  const { data: agents } = useQuery({
    queryKey: ['agents', settings.openclawDir],
    queryFn: () => getAgents(settings.openclawDir || undefined),
  });

  // Legacy loadAgents: default to the first agent
  useEffect(() => {
    if (agents?.length && !useAppStore.getState().selectedAgent) setSelectedAgent(agents[0]);
  }, [agents, setSelectedAgent]);

  if (!agents?.length) {
    return (
      <div className="text-[11px] text-muted-foreground">
        未检测到 OpenClaw agent（~/.openclaw/agents 不存在或为空）
      </div>
    );
  }
  return (
    <Select value={selectedAgent || undefined} onValueChange={setSelectedAgent}>
      <SelectTrigger className="h-8 text-xs" title="选择要浏览哪个 OpenClaw agent 的会话">
        <SelectValue placeholder="选择 agent" />
      </SelectTrigger>
      <SelectContent>
        {agents.map((agent) => (
          <SelectItem key={agent} value={agent} className="text-xs">
            {agent}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function Sidebar({
  mobileOpen,
  onMobileOpenChange,
  onCollapse,
}: {
  mobileOpen: boolean;
  onMobileOpenChange: (open: boolean) => void;
  onCollapse: () => void;
}) {
  const view = useAppStore((s) => s.view);
  const browserScope = useSessionBrowser((s) => s.scope);
  const aggregate = view === 'sessions' && !isNativeLocalScope(browserScope);
  const platform = useAppStore((s) => s.platform);
  const includeArchived = useAppStore((s) => s.includeArchived);
  const setIncludeArchived = useAppStore((s) => s.setIncludeArchived);
  const autoRefresh = useAppStore((s) => s.autoRefresh);
  const setAutoRefresh = useAppStore((s) => s.setAutoRefresh);
  const autoScroll = useAppStore((s) => s.autoScroll);
  const setAutoScroll = useAppStore((s) => s.setAutoScroll);
  const searchTerm = useAppStore((s) => s.searchTerm);
  const searchMatchedIds = useAppStore((s) => s.searchMatchedIds);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [refreshOpen, setRefreshOpen] = useState(false);
  const refreshId = useId();

  useEffect(() => {
    if (!mobileOpen || settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onMobileOpenChange(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [mobileOpen, onMobileOpenChange, settingsOpen]);

  const sidebarContent = (
    <aside
      id="session-navigation"
      className="app-sidebar flex h-full min-h-0 flex-col gap-2 overflow-hidden border-r border-border bg-panel-alt px-2 py-3"
      aria-label="会话列表与筛选"
    >
      <div className="flex justify-end min-[700px]:hidden">
        <Button variant="ghost" size="icon" aria-label="关闭会话列表" onClick={() => onMobileOpenChange(false)}>
          <X className="h-4 w-4" />
        </Button>
      </div>
      {!aggregate && platform === 'openclaw' && <AgentNav />}
      {aggregate ? (
        <Suspense fallback={<p className="p-2 text-xs">正在加载会话列表…</p>}>
          <FederationSessionList onSessionSelected={() => onMobileOpenChange(false)} onCollapse={onCollapse} />
        </Suspense>
      ) : (
        <SessionList
          filterTerm={searchTerm}
          matchedSessionIds={searchMatchedIds}
          onSessionSelected={() => onMobileOpenChange(false)}
          onCollapse={onCollapse}
        />
      )}
      <div className="app-sidebar-settings shrink-0 border-t border-border pt-2 text-muted-foreground">
        <div className="flex items-center justify-between">
          <Button
            type="button"
            variant="ghost"
            className="h-9 gap-1 px-2 text-xs"
            aria-expanded={refreshOpen}
            aria-controls={refreshId}
            onClick={() => setRefreshOpen((open) => !open)}
          >
            {autoRefresh ? '实时更新' : '手动刷新'}
            <ChevronDown aria-hidden="true" className={cn('h-4 w-4', refreshOpen && 'rotate-180')} />
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="h-9 gap-1 px-2 text-xs"
            aria-haspopup="dialog"
            onClick={() => setSettingsOpen(true)}
          >
            <Settings aria-hidden="true" className="h-4 w-4" />
            设置
          </Button>
        </div>
        <div id={refreshId} className={cn('flex-wrap items-center gap-3 py-2', refreshOpen ? 'flex' : 'hidden')}>
          {!aggregate && platform === 'openclaw' && (
            <ToggleRow
              label="包含归档"
              title="同时列出已归档的会话"
              checked={includeArchived}
              onChange={setIncludeArchived}
            />
          )}
          <ToggleRow
            label="自动刷新"
            title={aggregate ? '每 15 秒刷新列表；远程会话实时更新并每 10 秒核对' : '每 5 秒刷新列表；当前会话实时追加'}
            checked={autoRefresh}
            onChange={setAutoRefresh}
          />
          <ToggleRow label="自动跟随" title="新消息到达时自动滚到最新" checked={autoScroll} onChange={setAutoScroll} />
        </div>
      </div>
    </aside>
  );

  return (
    <>
      <div
        className={cn(
          'min-h-0 min-[700px]:relative min-[700px]:block min-[700px]:h-full',
          mobileOpen ? 'fixed inset-x-0 bottom-0 top-[99px] z-40 min-[700px]:inset-auto min-[700px]:z-auto' : 'hidden'
        )}
      >
        {mobileOpen ? (
          <button
            type="button"
            className="absolute inset-0 bg-black/30 min-[700px]:hidden"
            aria-label="关闭会话列表背景"
            onClick={() => onMobileOpenChange(false)}
          />
        ) : null}
        <div className="relative h-full w-[min(100vw,360px)] min-[700px]:w-full">{sidebarContent}</div>
      </div>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
}
