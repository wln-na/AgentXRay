import { ArrowDownToLine, LockKeyhole } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FederationTarget } from '@/api/federation';
import { PLATFORM_LABELS, type Platform } from '@/api/types';
import { useAppStore } from '@/store';
import { buildTimingAnalysis } from '@/views/sessions/lib';
import { MessageActionsContext } from '@/views/sessions/MessageItem';
import { MessageList, MSG_BATCH_SIZE } from '@/views/sessions/MessageList';
import { ReaderOutline } from '@/views/sessions/ReaderOutline';
import { ReaderToolbar } from '@/views/sessions/ReaderToolbar';
import { findReaderAnchor } from '@/views/sessions/readerNavigation';
import { buildReaderTurns, readerTurnHasAnchor, searchReaderTurns } from '@/views/sessions/readerTurns';
import type { ReaderMode } from '@/views/sessions/readerTypes';
import { SessionSidebar, type SessionSidebarTab, useWideSessionLayout } from '@/views/sessions/SessionSidebar';
import { SystemContextPanel } from '@/views/sessions/SystemContextPanel';
import { useFederationReader } from './hooks';

/** Shared reading components; no local session ID is passed to local actions. */
export function FederationReader({
  target,
  sourceName,
  title,
}: {
  target: FederationTarget;
  sourceName: string;
  title: string;
}) {
  const reader = useFederationReader(target);
  const detail = reader.data;
  const messages = detail?.messages;
  const turns = useMemo(
    () => buildReaderTurns(messages || [], !!detail?.messagePage?.hasMoreBefore),
    [messages, detail?.messagePage?.hasMoreBefore]
  );
  const timing = useMemo(() => buildTimingAnalysis(messages), [messages]);
  const [mode, setMode] = useState<ReaderMode>('all');
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [hitIndex, setHitIndex] = useState(-1);
  const [visibleCount, setVisibleCount] = useState(MSG_BATCH_SIZE);
  const [revealId, setRevealId] = useState<string | null>(null);
  const [revealRequest, setRevealRequest] = useState(0);
  const [activeTurn, setActiveTurn] = useState<string | null>(null);
  const [sidebarTab, setSidebarTab] = useState<SessionSidebarTab>('overview');
  const wide = useWideSessionLayout();
  const [sidebarPreference, setSidebarPreference] = useState<boolean | null>(null);
  const sidebarOpen = sidebarPreference ?? wide;
  const order = useAppStore((state) => state.msgOrder);
  const setOrder = useAppStore((state) => state.setMsgOrder);
  const autoScroll = useAppStore((state) => state.autoScroll);
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const previousTurns = useRef(0);
  const previousOrder = useRef(order);
  const restore = useRef<{ height: number; top: number } | null>(null);
  const hits = useMemo(() => searchReaderTurns(turns, query), [turns, query]);
  const hasMore = !!detail?.messagePage?.hasMoreBefore;
  const loading = reader.olderBusy || reader.isFetching;
  const jumpLatest = () => {
    const container = scroll.current;
    if (container) container.scrollTop = order === 'newest-first' ? 0 : container.scrollHeight;
    following.current = true;
  };
  const jump = (id: string) => {
    const index = turns.findIndex((turn) => readerTurnHasAnchor(turn, id));
    if (index < 0) return;
    setVisibleCount((count) => Math.max(count, turns.length - index));
    setMode('all');
    setRevealId(id);
    setRevealRequest((value) => value + 1);
    setActiveTurn(turns[index].key);
    following.current = false;
    if (!wide) setSidebarPreference(false);
  };
  useEffect(() => setHitIndex(-1), [query]);
  useLayoutEffect(() => {
    if (!revealId) return;
    const node = findReaderAnchor(document, revealId);
    if (node && scroll.current?.contains(node)) node.scrollIntoView({ block: 'center' });
  }, [revealId, revealRequest]);
  useLayoutEffect(() => {
    const container = scroll.current;
    if (!container || !detail) return;
    if (restore.current && !reader.olderBusy) {
      const saved = restore.current;
      if (order === 'oldest-first') container.scrollTop = saved.top + container.scrollHeight - saved.height;
      else container.scrollTop = saved.top;
      restore.current = null;
    } else if (!previousTurns.current || previousOrder.current !== order || (autoScroll && following.current)) {
      jumpLatest();
    }
    previousTurns.current = turns.length;
    previousOrder.current = order;
  }, [messages, visibleCount, order, reader.olderBusy, autoScroll]);
  const loadOlder = async () => {
    if (loading) return;
    if (scroll.current) restore.current = { height: scroll.current.scrollHeight, top: scroll.current.scrollTop };
    setVisibleCount((count) => count + MSG_BATCH_SIZE);
    if (visibleCount >= turns.length) await reader.loadOlder();
  };
  const moveHit = (direction: number) => {
    if (!hits.length) return;
    const next =
      hitIndex < 0 ? (direction > 0 ? 0 : hits.length - 1) : (hitIndex + direction + hits.length) % hits.length;
    setHitIndex(next);
    jump(hits[next].messageId);
  };
  return (
    <MessageActionsContext.Provider value={{ scrollToMessage: jump }}>
      <div className="flex h-full min-h-0 min-w-0" data-testid="session-layout">
        <section aria-label="会话内容" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <header
            className="flex min-h-11 min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 sm:px-4"
            data-testid="session-header"
          >
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold" title={title}>
              {title || target.sessionId}
            </h2>
            <span
              className="max-w-[35%] truncate rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary"
              title={sourceName}
            >
              {sourceName}
            </span>
            <span className="hidden text-[11px] text-muted-foreground sm:inline">
              {PLATFORM_LABELS[target.platform as Platform] || target.platform}
            </span>
          </header>
          <ReaderToolbar
            mode={mode}
            onModeChange={setMode}
            query={query}
            onQueryChange={setQuery}
            hitIndex={hitIndex}
            hitCount={hits.length}
            onPreviousHit={() => moveHit(-1)}
            onNextHit={() => moveHit(1)}
            outlineOpen={sidebarOpen}
            onToggleOutline={() => setSidebarPreference(!sidebarOpen)}
            searchOpen={searchOpen}
            onToggleSearch={() => {
              setSearchOpen(!searchOpen);
              setQuery('');
            }}
            optionsOpen={optionsOpen}
            onToggleOptions={() => setOptionsOpen(!optionsOpen)}
            hasMoreBefore={hasMore}
            loadingMore={loading}
            onLoadOlder={() => void loadOlder()}
            order={order}
            onOrderChange={setOrder}
          >
            <span
              role="status"
              className="min-w-0 truncate text-[11px] text-muted-foreground"
              title={reader.streamStatus}
            >
              {reader.streamStatus}
            </span>
          </ReaderToolbar>
          {(reader.error || reader.olderError) && (
            <p role="alert" className="shrink-0 break-words px-3 py-2 text-xs text-destructive">
              消息读取失败：{reader.error?.message || reader.olderError}{' '}
              <button type="button" className="underline" onClick={() => void reader.refetch()}>
                重试
              </button>
            </p>
          )}
          <div className="relative flex min-h-0 flex-1 flex-col" data-testid="session-reader">
            <div
              ref={scroll}
              data-testid="messages-scroll"
              className="min-h-0 min-w-0 flex-1 overflow-y-auto px-2 pb-16 pt-3 sm:px-4"
              style={{ overflowAnchor: 'none' }}
              onScroll={() => {
                const container = scroll.current;
                if (!container) return;
                following.current =
                  order === 'newest-first'
                    ? container.scrollTop < 80
                    : container.scrollHeight - container.scrollTop - container.clientHeight < 80;
                const top = container.getBoundingClientRect().top;
                const active = Array.from(container.querySelectorAll<HTMLElement>('[data-reader-turn]')).find(
                  (element) => element.getBoundingClientRect().bottom > top + 40
                );
                setActiveTurn(active?.dataset.readerTurn || null);
              }}
            >
              {reader.isPending && (
                <p role="status" className="py-8 text-center text-sm text-muted-foreground">
                  正在读取会话…
                </p>
              )}
              {detail && (
                <MessageList
                  messages={detail.messages}
                  turns={turns}
                  mode={mode}
                  revealMessageId={revealId}
                  revealRequest={revealRequest}
                  platform={target.platform as Platform}
                  msgFilter={null}
                  timing={timing}
                  visibleUnitCount={visibleCount}
                  onLoadMore={() => void loadOlder()}
                  hasMoreBefore={hasMore}
                  loadingMore={loading}
                />
              )}
            </div>
            <button
              type="button"
              onClick={jumpLatest}
              className="absolute bottom-4 right-4 inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-background px-3 text-xs shadow-md hover:bg-accent"
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              跳到最新
            </button>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-3 py-3 text-xs text-muted-foreground">
            <LockKeyhole className="h-3.5 w-3.5" />
            <span>此会话仅供查看，暂不支持远程发送。</span>
            {detail && (
              <span className="ml-auto">
                已加载 {detail.messages.length} / {detail.messagePage?.total ?? detail.messages.length} 条消息
              </span>
            )}
          </div>
        </section>
        <SessionSidebar
          open={sidebarOpen}
          wide={wide}
          tab={sidebarTab}
          onTabChange={setSidebarTab}
          onClose={() => setSidebarPreference(false)}
          overview={
            <div className="space-y-4 text-xs">
              <dl className="space-y-2">
                <dt className="text-muted-foreground">服务器</dt>
                <dd>{sourceName}</dd>
                <dt className="text-muted-foreground">平台</dt>
                <dd>{PLATFORM_LABELS[target.platform as Platform] || target.platform}</dd>
                {target.agent && (
                  <>
                    <dt className="text-muted-foreground">Agent</dt>
                    <dd>{target.agent}</dd>
                  </>
                )}
                <dt className="text-muted-foreground">项目路径</dt>
                <dd className="break-all">{detail?.session?.cwd || '未提供'}</dd>
                <dt className="text-muted-foreground">会话 ID</dt>
                <dd className="break-all">{target.sessionId}</dd>
              </dl>
              <SystemContextPanel messages={detail?.contextMessages || []} />
            </div>
          }
          outline={
            <ReaderOutline
              embedded
              turns={turns}
              activeTurnKey={activeTurn}
              onJump={jump}
              hasMoreBefore={hasMore}
              onLoadOlder={() => void loadOlder()}
              loadingMore={loading}
              onClose={() => setSidebarPreference(false)}
            />
          }
        />
      </div>
    </MessageActionsContext.Provider>
  );
}
