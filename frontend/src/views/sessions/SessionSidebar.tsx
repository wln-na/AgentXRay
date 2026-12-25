import * as Dialog from '@radix-ui/react-dialog';
import { ClipboardList, LayoutDashboard, ListTree, X } from 'lucide-react';
import { type ReactElement, type ReactNode, useEffect, useState } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

export type SessionSidebarTab = 'overview' | 'tasks' | 'outline';

export function useWideSessionLayout(): boolean {
  const [wide, setWide] = useState(
    () => typeof window !== 'undefined' && window.matchMedia('(min-width: 1280px)').matches
  );
  useEffect(() => {
    const media = window.matchMedia('(min-width: 1280px)');
    const update = () => setWide(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  return wide;
}

export interface SessionSidebarProps {
  open: boolean;
  wide: boolean;
  tab: SessionSidebarTab;
  onTabChange: (tab: SessionSidebarTab) => void;
  onClose: () => void;
  overview: ReactNode;
  tasks?: ReactNode;
  outline: ReactNode;
}

export function SessionSidebar({
  open,
  wide,
  tab,
  onTabChange,
  onClose,
  overview,
  tasks,
  outline,
}: SessionSidebarProps): ReactElement | null {
  if (!open) return null;
  const content = (
    <Tabs
      value={tab}
      onValueChange={(value) => onTabChange(value as SessionSidebarTab)}
      className="flex h-full min-h-0 min-w-0 flex-col"
    >
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
        <TabsList aria-label="会话侧栏" className="h-8 gap-0.5 rounded-lg bg-muted/70 p-0.5">
          <TabsTrigger value="overview" className="gap-1.5 px-2.5 text-xs">
            <LayoutDashboard aria-hidden="true" className="h-3.5 w-3.5" />
            概览
          </TabsTrigger>
          {tasks != null && (
            <TabsTrigger value="tasks" className="gap-1.5 px-2.5 text-xs">
              <ClipboardList aria-hidden="true" className="h-3.5 w-3.5" />
              任务
            </TabsTrigger>
          )}
          <TabsTrigger value="outline" className="gap-1.5 px-2.5 text-xs">
            <ListTree aria-hidden="true" className="h-3.5 w-3.5" />
            目录
          </TabsTrigger>
        </TabsList>
        <button
          type="button"
          aria-label="关闭会话侧栏"
          onClick={onClose}
          className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X aria-hidden="true" className="h-4 w-4" />
        </button>
      </div>
      <TabsContent
        value="overview"
        className="m-0 min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 [overflow-wrap:anywhere]"
      >
        {overview}
      </TabsContent>
      {tasks != null && (
        <TabsContent
          value="tasks"
          className="m-0 min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 [overflow-wrap:anywhere]"
        >
          {tasks}
        </TabsContent>
      )}
      <TabsContent value="outline" className="m-0 min-h-0 flex-1 overflow-hidden">
        {outline}
      </TabsContent>
    </Tabs>
  );
  if (wide)
    return (
      <aside
        aria-label="会话详情侧栏"
        data-testid="session-sidebar"
        className="h-full w-[300px] shrink-0 overflow-hidden border-l border-border bg-background"
      >
        {content}
      </aside>
    );
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(value) => {
        if (!value) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/35" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            document.getElementById('session-sidebar-trigger')?.focus();
          }}
          className="fixed inset-y-0 right-0 z-50 w-[340px] max-w-[calc(100vw-24px)] overflow-hidden border-l border-border bg-background shadow-xl"
          data-testid="session-sidebar"
        >
          <Dialog.Title className="sr-only">会话详情侧栏</Dialog.Title>
          {content}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
