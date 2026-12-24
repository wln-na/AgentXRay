// Browser integration fixture. Uses the real SessionsView and reader components;
// Data hooks and SSE transport are deterministic; auxiliary panels are stubbed.
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { useAppStore } from '@/store';
import { SessionsView } from '@/views/sessions/SessionsView';
import { appendEvent, queryClient, resetFixture, failNextPage } from './runtime';

useAppStore.setState({
  platform: 'codex',
  selectedSessionId: 'reader-fixture',
  viewingChildAgent: null,
  sessionView: 'messages',
  autoScroll: true,
});
resetFixture();
function Harness() {
  return (
    <QueryClientProvider client={queryClient}>
      <div style={{ display: 'flex', gap: 12, padding: 8, flexWrap: 'wrap' }}>
        <button onClick={() => appendEvent()}>模拟实时新消息</button>
        <button
          onClick={() => {
            const pane = document.querySelector('[data-testid="messages-scroll"]');
            if (pane) pane.scrollTop += 200;
          }}
        >
          阅读下移200px
        </button>
        <button onClick={() => failNextPage()}>下一页模拟失败</button>
        <button onClick={() => useAppStore.setState({ pendingScrollMsgId: 'q1' })}>跨页跳到第1轮</button>
        <button onClick={() => location.reload()}>重置验证</button>
      </div>
      <div style={{ height: 'calc(100vh - 44px)' }}>
        <SessionsView />
      </div>
    </QueryClientProvider>
  );
}
createRoot(document.getElementById('root')!).render(<Harness />);
