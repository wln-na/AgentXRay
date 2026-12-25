import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { useAppStore } from '@/store';
import { SessionsView } from '@/views/sessions/SessionsView';
import { queryClient, resetFixture } from '../session-reader/runtime';
import { setMode } from './api';
useAppStore.setState({platform:'codex',selectedSessionId:'reader-fixture',viewingChildAgent:null,sessionView:'messages',autoScroll:true});
resetFixture();
function Harness() {
  return <QueryClientProvider client={queryClient}>
    <div style={{display:'flex',gap:12,height:44,padding:8,overflowX:'auto',whiteSpace:'nowrap'}}>
      {['ready','busy','unsupported','failed','unknown'].map(mode => <button key={mode} onClick={()=>setMode(mode)}>{mode}</button>)}
      <button onClick={()=>useAppStore.setState({viewingChildAgent:useAppStore.getState().viewingChildAgent ? null : 'child'})}>切换子会话</button>
      <button onClick={()=>document.documentElement.classList.toggle('dark')}>切换主题</button>
    </div>
    <div style={{height:'calc(100dvh - 44px)'}}><SessionsView/></div>
  </QueryClientProvider>;
}
createRoot(document.getElementById('root')!).render(<Harness/>);
