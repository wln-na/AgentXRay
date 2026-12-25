import { Activity, CircleHelp, List, ListFilter, Moon, Sun, Terminal, Volume2, VolumeX } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Platform } from '@/api/types';
import { PLATFORM_LABELS, PLATFORMS } from '@/api/types';
import { SessionPickerDialog } from '@/components/SessionPickerDialog';
import { SessionSearch } from '@/components/SessionSearch';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { WorkPageNavigation } from '@/components/WorkPageNavigation';
import { DEMO } from '@/demo/flag';
import { usePlatformProbe } from '@/hooks/usePlatformProbe';
import { pickAutoPlatform } from '@/lib/pure';
import { cn } from '@/lib/utils';
import { confirmVoiceDisclosure } from '@/lib/voiceDisclosure';
import { useAppStore } from '@/store';
import { FederationSearch, SessionSourcePicker } from '@/views/federation/SessionSourcePicker';
import { isNativeLocalScope, useSessionBrowser } from '@/views/federation/scope';

const PLATFORM_TIPS: Record<Platform, string> = {
  openclaw: 'OpenClaw 会话（~/.openclaw/agents）',
  codex: 'Codex 会话（~/.codex/sessions）',
  'claude-code': 'Claude Code 会话（~/.claude/projects）',
  'claude-desktop':
    'Claude Desktop Agent/Cowork 会话（~/Library/Application Support/Claude-3p/local-agent-mode-sessions）',
  hermes: 'Hermes 会话（~/.hermes）',
  omp: 'oh-my-pi 会话（~/.omp/agent/sessions）',
  dsh: 'DeepSeek Harness 会话（~/.dsh/sessions）',
  gemini: 'Gemini CLI 会话（~/.gemini/tmp）',
  cursor: 'Cursor Agent 会话（~/.cursor/projects）',
  doubao: 'Doubao 会话（~/.doubao/agent_mode/workspace/.sessions）',
  workbuddy: 'WorkBuddy 会话（~/.workbuddy/projects）',
  trae: 'Trae CN CLI 会话（~/.trae/cli/sessions）',
  copilot: 'GitHub Copilot Agent 会话（~/.copilot/session-state）',
};

export function PlatformBar({
  onOpenSessions,
  onOpenHelp,
  sessionBrowser = false,
}: {
  onOpenSessions: () => void;
  onOpenHelp: () => void;
  sessionBrowser?: boolean;
}) {
  const scope = useSessionBrowser((s) => s.scope);
  const setScope = useSessionBrowser((s) => s.setScope);
  const aggregate = sessionBrowser && !isNativeLocalScope(scope);
  const platform = useAppStore((s) => s.platform);
  const setPlatform = useAppStore((s) => s.setPlatform);
  const theme = useAppStore((s) => s.theme);
  const toggleTheme = useAppStore((s) => s.toggleTheme);
  const voiceEnabled = useAppStore((s) => s.voiceEnabled);
  const setVoiceEnabled = useAppStore((s) => s.setVoiceEnabled);
  const { data: counts } = usePlatformProbe();
  const [sessionPickerOpen, setSessionPickerOpen] = useState(false);

  // First-launch auto-pick (#13): no platform persisted yet → land on the
  // first platform that actually has sessions. SessionList then auto-selects
  // the most recent session. The demo build already defaults to a populated
  // tab, and setPlatform persists the choice so this runs at most once.
  useEffect(() => {
    if (DEMO || !counts || useAppStore.getState().hasStoredPlatform) return;
    const target = pickAutoPlatform(counts, PLATFORMS);
    if (target) {
      setPlatform(target);
      if (scope.source === 'local' && scope.platform !== 'all') setScope({ platform: target });
    }
  }, [counts, setPlatform]);

  return (
    <header className="app-topbar flex-wrap">
      {
        <button
          type="button"
          title="打开会话列表"
          aria-label="打开会话列表"
          onClick={onOpenSessions}
          className="app-mobile-menu min-[700px]:hidden inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary"
        >
          <List className="h-5 w-5" />
        </button>
      }
      <div className="app-brand flex shrink-0 items-center gap-2 font-semibold tracking-tight">
        <Activity className="h-5 w-5 text-primary" />
        <span>AgentXRay</span>
      </div>
      <WorkPageNavigation />
      {sessionBrowser && <SessionSourcePicker />}
      {
        <div className="app-platform min-w-0">
          <Select
            value={sessionBrowser ? scope.platform : platform}
            onValueChange={(value) => {
              if (sessionBrowser) setScope({ platform: value, project: '', q: '' });
              else setPlatform(value as Platform);
            }}
          >
            <SelectTrigger
              className="h-8 w-full gap-2 rounded-md bg-background/50 text-xs"
              aria-label="选择 AI Agent 平台"
              title={aggregate ? '筛选所选服务器上的 AI Agent 平台' : PLATFORM_TIPS[platform]}
            >
              <Terminal className="h-4 w-4 shrink-0 text-primary" />
              <span className="min-w-0 flex-1 truncate text-left">
                <SelectValue />
              </span>
            </SelectTrigger>
            <SelectContent className="max-h-[min(480px,75dvh)] max-w-[calc(100vw-24px)]">
              {sessionBrowser && (
                <SelectItem value="all" className="text-xs">
                  全部平台
                </SelectItem>
              )}
              {PLATFORMS.map((p) => (
                <SelectItem
                  key={p}
                  value={p}
                  title={aggregate ? PLATFORM_LABELS[p] : PLATFORM_TIPS[p]}
                  className="text-xs"
                >
                  {PLATFORM_LABELS[p]}
                  {!aggregate && typeof counts?.[p] === 'number' ? `（${counts[p]}）` : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      }
      {aggregate ? <FederationSearch /> : <SessionSearch />}
      <button
        type="button"
        title="帮助：常见问题排查与数据边界说明"
        aria-label="帮助"
        onClick={onOpenHelp}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        <CircleHelp className="h-4 w-4" />
      </button>
      {!aggregate && (
        <button
          type="button"
          data-testid="session-picker-trigger"
          title="按平台、标题、路径或会话 ID 选择会话"
          aria-label="选择会话"
          onClick={() => setSessionPickerOpen(true)}
          className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-border/60 px-2 text-xs text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
        >
          <ListFilter className="h-3.5 w-3.5" />
          <span className="hidden lg:inline">选择会话</span>
        </button>
      )}
      <button
        type="button"
        title={voiceEnabled ? '语音播报：开（点击关闭）' : '语音播报：关（点击开启）'}
        aria-label={voiceEnabled ? '关闭语音播报' : '开启语音播报'}
        aria-pressed={voiceEnabled}
        data-testid="voice-toggle"
        onClick={() => {
          const next = !voiceEnabled;
          if (next && !confirmVoiceDisclosure()) return;
          setVoiceEnabled(next);
        }}
        className={cn(
          'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition-colors',
          voiceEnabled
            ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
            : 'border-border/60 text-muted-foreground hover:bg-secondary hover:text-foreground'
        )}
      >
        {voiceEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
        <span className="hidden xl:inline">语音</span>
      </button>
      <button
        type="button"
        title={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
        aria-label={theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'}
        onClick={toggleTheme}
        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
      >
        {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
      </button>
      {!aggregate && <SessionPickerDialog open={sessionPickerOpen} onOpenChange={setSessionPickerOpen} />}
    </header>
  );
}
