import { KeepAlivePanel } from '@/components/KeepAlivePanel';
import { useAppStore } from '@/store';
import { InsightsView } from '@/views/insights/InsightsView';
import { UsageView } from '@/views/usage/UsageView';

export function AnalysisHubView() {
  const tab = useAppStore((state) => state.analysisTab);
  const setTab = useAppStore((state) => state.setAnalysisTab);
  const scope = useAppStore((state) => state.insightsScope);
  const setScope = useAppStore((state) => state.setInsightsScope);
  const hasSession = useAppStore((state) => !!state.selectedSessionId);
  const effectiveScope = scope === 'session' && !hasSession ? 'global' : scope || (hasSession ? 'session' : 'global');

  return (
    <div className="min-w-0 space-y-4" data-testid="analysis-hub">
      <div className="work-page-toolbar flex flex-wrap items-center gap-1.5">
        <span className="mr-2 text-xs font-medium text-muted-foreground">分析</span>
        {(
          [
            ['global', '全局分析'],
            ['session', '会话分析'],
            ['usage', '用量'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-pressed={id === 'usage' ? tab === 'usage' : tab === 'insights' && effectiveScope === id}
            disabled={id === 'session' && !hasSession}
            title={id === 'session' && !hasSession ? '请先选择一个会话' : undefined}
            onClick={() => {
              if (id === 'usage') setTab('usage');
              else {
                setScope(id);
                setTab('insights');
              }
            }}
            className={`rounded-md px-2.5 py-1.5 text-xs transition-colors ${
              (id === 'usage' ? tab === 'usage' : tab === 'insights' && effectiveScope === id)
                ? 'bg-primary/10 font-medium text-primary'
                : 'text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-50'
            }`}
          >
            {label}
          </button>
        ))}
      </div>
      <KeepAlivePanel active={tab === 'usage'}>
        <UsageView />
      </KeepAlivePanel>
      <KeepAlivePanel active={tab === 'insights'}>
        <InsightsView hideScopeControl />
      </KeepAlivePanel>
    </div>
  );
}
