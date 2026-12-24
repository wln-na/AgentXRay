import { Copy, PanelLeftOpen } from 'lucide-react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import { lazy, Suspense, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { FrameworkReferenceDialog } from '@/components/FrameworkReferenceDialog';
import { PlatformBar } from '@/components/PlatformBar';
import { Sidebar } from '@/components/Sidebar';
import { Tabs, TabsContent } from '@/components/ui/tabs';
import { TooltipProvider } from '@/components/ui/tooltip';
import { DEMO } from '@/demo/flag';
import { useVersionPoller } from '@/hooks/useVersionPoller';
import { useVoiceNotices } from '@/hooks/useVoiceNotices';
import { useVoiceSettingsSync } from '@/hooks/useVoiceSettingsSync';
import { loadSidebarCollapsed, saveSidebarCollapsed } from '@/lib/sidebarPreferences';
import { cn } from '@/lib/utils';
import type { MainView } from '@/store';
import { useAppStore } from '@/store';
import { isNativeLocalScope, useLocalSelectionBridge, useSessionBrowser } from '@/views/federation/scope';
import { HelpDialog } from '@/views/help/HelpDialog';

const ActionHubView = lazy(() =>
  import('@/views/action/ActionView').then((module) => ({ default: module.ActionView }))
);
const AnalysisHubView = lazy(() =>
  import('@/views/analysis/AnalysisHubView').then((module) => ({ default: module.AnalysisHubView }))
);
const PromptHubView = lazy(() =>
  import('@/views/prompt/PromptHubView').then((module) => ({ default: module.PromptHubView }))
);
const SessionsView = lazy(() =>
  import('@/views/sessions/SessionsView').then((module) => ({ default: module.SessionsView }))
);

const FederationView = lazy(() =>
  import('@/views/federation/FederationView').then((module) => ({ default: module.FederationView }))
);

const SIDEBAR_WIDTH_KEY = 'agent-xray-sidebar-width';
const SIDEBAR_DEFAULT_WIDTH = 256;
const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_MAX_WIDTH = 520;

function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.round(width)));
}

function loadSidebarWidth(): number {
  try {
    const saved = Number(localStorage.getItem(SIDEBAR_WIDTH_KEY));
    return Number.isFinite(saved) && saved > 0 ? clampSidebarWidth(saved) : SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function saveSidebarWidth(width: number): void {
  try {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
  } catch {
    /* private mode etc. — non-fatal */
  }
}

function ViewFallback() {
  return <div className="p-4 text-sm text-muted-foreground">正在加载视图…</div>;
}

export default function App() {
  useLocalSelectionBridge();
  useVersionPoller();
  useVoiceSettingsSync();
  useVoiceNotices();
  const view = useAppStore((s) => s.view);
  const browserScope = useSessionBrowser((s) => s.scope);
  const aggregate = !isNativeLocalScope(browserScope);
  const setView = useAppStore((s) => s.setView);
  const legacyView = useAppStore((s) => s.legacyView);
  const [referenceOpen, setReferenceOpen] = useState(false);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('work_item_id')) {
      setView('attention');
      return;
    }
    const requested = params.get('view');
    if (
      requested &&
      [
        'sessions',
        'action',
        'analysis',
        'prompt',
        'attention',
        'triage',
        'insights',
        'usage',
        'prompts',
        'library',
        'frameworks',
      ].includes(requested)
    ) {
      setView(requested as MainView);
      const state = useAppStore.getState();
      const section = params.get('section');
      if (requested === 'action' && ['attention', 'triage', 'interventions'].includes(section || '')) {
        state.setActionTab(section as 'attention' | 'triage' | 'interventions');
      } else if (requested === 'analysis' && section === 'usage') {
        state.setAnalysisTab('usage');
      } else if (requested === 'analysis' && (section === 'global' || section === 'session')) {
        state.setInsightsScope(section);
      } else if (requested === 'prompt' && ['discover', 'analysis', 'installed'].includes(section || '')) {
        state.setPromptTab(section as 'discover' | 'analysis' | 'installed');
      }
    }
  }, [setView]);
  useEffect(() => {
    if (legacyView === 'frameworks') setReferenceOpen(true);
  }, [legacyView]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(loadSidebarCollapsed);
  const toggleSidebar = () => {
    setSidebarCollapsed((current) => {
      saveSidebarCollapsed(!current);
      return !current;
    });
  };
  const [sidebarWidth, setSidebarWidth] = useState(loadSidebarWidth);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);

  // Keep-alive: a view that has been visited once stays mounted, and
  // <TabsContent forceMount> merely hides it (Radix sets the `hidden` attribute).
  //
  // Why: views used to be rendered conditionally (`view === 'x' ? <TabsContent/> : null`),
  // so every tab switch unmounted the previous view. Coming back re-ran its queries and
  // re-rendered the transcript from scratch, and returning to 会话 also re-fired one
  // context-reconstruction request per message bubble. Keeping the visited views alive
  // makes switching a pure show/hide.
  // Views still mount lazily on first visit, so the expensive insights/prompts scans do
  // not run at boot.
  const [mountedViews, setMountedViews] = useState<ReadonlySet<MainView>>(() => new Set<MainView>([view]));
  useEffect(() => {
    setMountedViews((prev) => (prev.has(view) ? prev : new Set(prev).add(view)));
  }, [view]);

  const resizeSidebarTo = (width: number) => {
    const next = clampSidebarWidth(width);
    setSidebarWidth(next);
    saveSidebarWidth(next);
  };

  const handleResizeStart = (event: ReactPointerEvent<HTMLHRElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    const handleMove = (moveEvent: PointerEvent) => {
      setSidebarWidth(clampSidebarWidth(startWidth + moveEvent.clientX - startX));
    };
    const handleEnd = (upEvent: PointerEvent) => {
      const next = clampSidebarWidth(startWidth + upEvent.clientX - startX);
      setSidebarWidth(next);
      saveSidebarWidth(next);
      setIsResizingSidebar(false);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
    };
    setIsResizingSidebar(true);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleEnd);
  };

  const handleResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      resizeSidebarTo(sidebarWidth - (event.shiftKey ? 40 : 10));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      resizeSidebarTo(sidebarWidth + (event.shiftKey ? 40 : 10));
    } else if (event.key === 'Home') {
      event.preventDefault();
      resizeSidebarTo(SIDEBAR_MIN_WIDTH);
    } else if (event.key === 'End') {
      event.preventDefault();
      resizeSidebarTo(SIDEBAR_MAX_WIDTH);
    }
  };

  // Close mobile drawer when the user switches top-level tabs
  useEffect(() => {
    if (mobileSidebarOpen) setMobileSidebarOpen(false);
  }, [view]);

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-full flex-col overflow-hidden">
        {DEMO ? (
          <div className="flex items-center justify-center gap-2 border-b border-[#e3b341]/40 bg-[#e3b341]/15 px-3 py-1.5 text-center text-xs text-[#e3b341]">
            <span>🧪 在线 Demo 使用合成数据；查看本机会话请运行</span>
            <button
              type="button"
              title="Copy install command"
              onClick={() => {
                navigator.clipboard?.writeText('npx @alloevil/agent-xray').then(
                  () => toast.success('已复制：npx @alloevil/agent-xray'),
                  () => toast.error('复制失败')
                );
              }}
              className="inline-flex items-center gap-1 rounded border border-[#e3b341]/50 bg-black/20 px-1.5 py-0.5 font-mono text-[11px] hover:border-[#e3b341] hover:text-foreground"
            >
              npx @alloevil/agent-xray
              <Copy className="h-3 w-3" />
            </button>
            <a
              href="https://github.com/alloevil/AgentXRay"
              target="_blank"
              rel="noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              GitHub
            </a>
          </div>
        ) : null}
        <PlatformBar
          onOpenSessions={() => setMobileSidebarOpen(true)}
          onOpenHelp={() => setHelpOpen(true)}
          sessionBrowser={view === 'sessions'}
        />
        <div
          className={cn(
            'grid min-h-0 flex-1 grid-cols-1',
            'min-[700px]:grid-cols-[var(--sidebar-layout-width)_minmax(0,1fr)]'
          )}
          style={{ '--sidebar-layout-width': `${sidebarCollapsed ? 44 : sidebarWidth}px` } as CSSProperties}
        >
          {
            <div className={'contents min-[700px]:relative min-[700px]:block min-[700px]:h-full min-[700px]:min-h-0'}>
              <div
                className={cn(
                  'contents min-[700px]:block min-[700px]:h-full min-[700px]:min-h-0',
                  sidebarCollapsed && 'min-[700px]:hidden'
                )}
              >
                <Sidebar
                  mobileOpen={mobileSidebarOpen}
                  onMobileOpenChange={setMobileSidebarOpen}
                  onCollapse={toggleSidebar}
                />
              </div>
              {sidebarCollapsed ? (
                <div className="hidden h-full border-r border-border bg-panel-alt pt-3 min-[700px]:flex min-[700px]:justify-center">
                  <button
                    type="button"
                    onClick={toggleSidebar}
                    aria-label="展开会话列表"
                    aria-expanded={false}
                    aria-controls="session-navigation"
                    className="h-8 w-8 rounded-md p-2 text-muted-foreground hover:bg-secondary hover:text-foreground"
                    title="展开会话列表"
                  >
                    <PanelLeftOpen className="h-4 w-4" />
                  </button>
                </div>
              ) : null}
              {!sidebarCollapsed ? (
                <hr
                  aria-label="调整会话侧栏宽度"
                  aria-orientation="vertical"
                  aria-valuemin={SIDEBAR_MIN_WIDTH}
                  aria-valuemax={SIDEBAR_MAX_WIDTH}
                  aria-valuenow={sidebarWidth}
                  tabIndex={0}
                  title={`拖动调整侧栏宽度（当前 ${sidebarWidth}px）；方向键微调，双击恢复默认`}
                  onPointerDown={handleResizeStart}
                  onDoubleClick={() => resizeSidebarTo(SIDEBAR_DEFAULT_WIDTH)}
                  onKeyDown={handleResizeKeyDown}
                  className={`absolute inset-y-0 -right-1 z-20 hidden w-2 cursor-col-resize touch-none border-0 bg-transparent outline-none transition-colors after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent hover:after:bg-primary/70 focus-visible:after:bg-primary min-[700px]:block ${isResizingSidebar ? 'after:bg-primary' : ''}`}
                />
              ) : null}
            </div>
          }
          <main className="app-main flex min-h-0 min-w-0 flex-col overflow-hidden">
            <Tabs value={view} onValueChange={(v) => setView(v as MainView)} className="flex min-h-0 flex-1 flex-col">
              {mountedViews.has('sessions') ? (
                <TabsContent
                  value="sessions"
                  forceMount
                  hidden={view !== 'sessions'}
                  className="app-view-content mt-0 min-h-0 flex-1 overflow-hidden"
                >
                  <Suspense fallback={<ViewFallback />}>
                    {aggregate ? view === 'sessions' ? <FederationView /> : null : <SessionsView />}
                  </Suspense>
                </TabsContent>
              ) : null}
              {mountedViews.has('action') ? (
                <TabsContent
                  value="action"
                  forceMount
                  hidden={view !== 'action'}
                  className="app-view-content mt-0 min-h-0 flex-1 overflow-auto p-4 sm:p-6"
                >
                  <Suspense fallback={<ViewFallback />}>
                    <ActionHubView />
                  </Suspense>
                </TabsContent>
              ) : null}
              {mountedViews.has('analysis') ? (
                <TabsContent
                  value="analysis"
                  forceMount
                  hidden={view !== 'analysis'}
                  className="app-view-content mt-0 min-h-0 flex-1 overflow-auto p-4 sm:p-6"
                >
                  <Suspense fallback={<ViewFallback />}>
                    <AnalysisHubView />
                  </Suspense>
                </TabsContent>
              ) : null}
              {mountedViews.has('prompt') ? (
                <TabsContent
                  value="prompt"
                  forceMount
                  hidden={view !== 'prompt'}
                  className="app-view-content mt-0 min-h-0 flex-1 overflow-auto p-4 sm:p-6"
                >
                  <Suspense fallback={<ViewFallback />}>
                    <PromptHubView />
                  </Suspense>
                </TabsContent>
              ) : null}
            </Tabs>
          </main>
        </div>
      </div>
      <HelpDialog open={helpOpen} onOpenChange={setHelpOpen} />
      <FrameworkReferenceDialog
        open={referenceOpen}
        onOpenChange={(open) => {
          setReferenceOpen(open);
          if (!open && legacyView === 'frameworks') setView(view);
        }}
      />
    </TooltipProvider>
  );
}
