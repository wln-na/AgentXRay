import { QueryClient, useQuery } from '@tanstack/react-query';
import { createElement, useEffect, useRef } from 'react';
import { dirForPlatform, useAppStore } from '@/store';
import { sessionQueryKey } from '@/views/sessions/sessionQueryKey';
export { mergeSessionDetailPages } from '@/lib/mergeDetail';
export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
function fixtureKey() {
  const { platform, selectedSessionId, selectedAgent, settings } = useAppStore.getState();
  return sessionQueryKey(platform, selectedSessionId, selectedAgent, dirForPlatform(settings, platform));
}
let failPage = false;
let sequence = 110;
function round(n: number) {
  const timestamp = new Date(Date.UTC(2026, 10, 25, 0, n)).toISOString();
  const m = (id: string, role: string, text: string, extra = {}) => ({
    id,
    role,
    timestamp,
    content: [{ type: 'text', text }],
    ...extra,
  });
  return [
    m(`q${n}`, 'user', `第 ${n} 轮：检查历史阅读。`),
    m(`c${n}`, 'toolCall', `检查命令 ${n}`, { toolName: 'exec' }),
    m(`e${n}`, 'toolResult', `错误详情 ${n}`, { isError: true }),
    m(`f${n}`, 'assistant', `第 ${n} 轮完成。\n\n这是可阅读的最终回复。执行细节只有主动展开后才显示。`),
  ];
}
const all = Array.from({ length: 110 }, (_, i) => round(i + 1)).flat();
function page(end: number, limit: number) {
  const start = Math.max(0, end - limit);
  return {
    messages: all.slice(start, end),
    messagePage: {
      total: all.length,
      start,
      end,
      limit,
      loadedCount: end - start,
      hasMoreBefore: start > 0,
      nextBefore: start > 0 ? String(start) : null,
    },
  };
}
export function resetFixture() {
  queryClient.setQueryData(fixtureKey(), {
    session: { id: 'reader-fixture', platform: 'codex' },
    ...page(all.length, new URLSearchParams(location.search).has('full') ? all.length : 60),
  });
}
export function useSessionDetail() {
  const key = fixtureKey();
  return useQuery({ queryKey: key, queryFn: () => queryClient.getQueryData(key) });
}
export const useActiveSessionDetail = useSessionDetail;
export function failNextPage() {
  failPage = true;
}
export async function getSessionMessages(_platform: string, _id: string, options: { before: string; limit: number }) {
  await new Promise((resolve) => setTimeout(resolve, 800));
  if (failPage) {
    failPage = false;
    throw new Error('模拟分页失败，请重试');
  }
  return page(Number(options.before), options.limit);
}
export const getSessionChild = getSessionMessages;
export function useSessionSse(callback: (count: number) => void) {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    const listener = () => ref.current(4);
    window.addEventListener('reader-fixture-event', listener);
    return () => window.removeEventListener('reader-fixture-event', listener);
  }, []);
  return 'live';
}
export function appendEvent() {
  const messages = round(++sequence);
  queryClient.setQueryData(fixtureKey(), (current: any) => ({ ...current, messages: [...current.messages, ...messages] }));
  window.dispatchEvent(new Event('reader-fixture-event'));
}
export function ChildAgentBanner() {
  return null;
}
export function usePlatformProbe() {
  return { data: { codex: 1 } };
}
export function SessionSummary() {
  return createElement('div', null, '合成会话概览');
}
export function SessionHeader() {
  return createElement('header', {className: 'px-4 py-3'}, '合成会话布局验证');
}
export function TaskPanel({onJump}: {onJump: (id: string) => void}) {
  return createElement('button', {onClick: () => onJump('e100')}, '查看任务记录');
}
export function TraceView() {
  return null;
}
