import { useAppStore } from '@/store';
import { AttentionView } from '@/views/attention/AttentionView';

export function ActionView() {
  const tab = useAppStore((state) => state.actionTab);

  return (
    <div className="min-w-0" data-testid="action-hub">
      <AttentionView section={tab === 'interventions' ? 'interventions' : 'all'} />
    </div>
  );
}
