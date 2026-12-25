import { Activity, BarChart3, ChevronDown, Menu, MessageSquare, Sparkles } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { useAppStore } from '@/store';

const WORK_PAGES = [
  {
    view: 'sessions' as const,
    label: '会话',
    title: '浏览与回放会话：消息、工具调用、耗时与 token',
    Icon: MessageSquare,
  },
  { view: 'action' as const, label: '待办', title: '查看待办事项、阻塞、证据和介入记录', Icon: Activity },
  { view: 'analysis' as const, label: '分析', title: '查看全局分析、会话分析和用量', Icon: BarChart3 },
  { view: 'prompt' as const, label: 'Prompt', title: '发现、分析和管理已安装的 Prompt 资产', Icon: Sparkles },
];

export function WorkPageNavigation() {
  const view = useAppStore((state) => state.view);
  const setView = useAppStore((state) => state.setView);
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const currentPage = WORK_PAGES.find((page) => page.view === view) || WORK_PAGES[0];

  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', closeOnOutsidePointer);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePointer);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [open]);

  const navigate = (target: (typeof WORK_PAGES)[number]['view']) => {
    setView(target);
    setOpen(false);
  };

  return (
    <div ref={menuRef} className="relative inline-flex shrink-0 items-center" data-testid="work-page-navigation">
      <button
        type="button"
        aria-label="打开产品导航"
        aria-haspopup="menu"
        aria-expanded={open}
        title="切换工作区"
        onClick={() => setOpen((value) => !value)}
        className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border/60 bg-background/50 px-2 text-xs font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Menu aria-hidden="true" className="h-4 w-4 text-primary" />
        <span>{currentPage.label}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn('h-3.5 w-3.5 text-muted-foreground transition-transform', open && 'rotate-180')}
        />
      </button>
      {open ? (
        <div
          aria-label="产品导航"
          role="menu"
          className="absolute left-0 top-[calc(100%+0.4rem)] z-50 min-w-44 rounded-lg border border-border bg-popover p-1 shadow-soft-lg"
        >
          {WORK_PAGES.map(({ view: target, label, title, Icon }) => (
            <button
              key={target}
              type="button"
              role="menuitem"
              title={title}
              aria-current={view === target ? 'page' : undefined}
              onClick={() => navigate(target)}
              className={cn(
                'flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-xs font-medium transition-colors',
                view === target
                  ? 'bg-accent text-accent-foreground'
                  : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
              )}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
