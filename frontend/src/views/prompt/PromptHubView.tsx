import { KeepAlivePanel } from '@/components/KeepAlivePanel';
import { useAppStore } from '@/store';
import { LibraryView } from '@/views/library/LibraryView';
import { PromptsView } from '@/views/prompts/PromptsView';

export function PromptHubView() {
  const tab = useAppStore((state) => state.promptTab);
  const setTab = useAppStore((state) => state.setPromptTab);

  return (
    <div className="min-w-0 space-y-4" data-testid="prompt-hub">
      <div className="work-page-toolbar flex flex-wrap items-center gap-1.5">
        <span className="mr-2 text-xs font-medium text-muted-foreground">Prompt</span>
        {[
          ['discover', '发现'],
          ['analysis', '分析'],
          ['installed', '已安装资产'],
        ].map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={tab === id}
            onClick={() => setTab(id as 'discover' | 'analysis' | 'installed')}
            className={`rounded-md px-2.5 py-1.5 text-xs transition-colors ${
              tab === id
                ? 'bg-primary/10 font-medium text-primary'
                : 'text-muted-foreground hover:bg-secondary hover:text-foreground'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <KeepAlivePanel active={tab === 'installed'}>
        <LibraryView />
      </KeepAlivePanel>
      <KeepAlivePanel active={tab !== 'installed'}>
        <PromptsView />
      </KeepAlivePanel>
    </div>
  );
}
