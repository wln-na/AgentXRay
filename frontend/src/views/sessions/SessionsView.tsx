// 会话 view: session detail (summary + messages/trace toggle), pagination,
// scroll-to-message (local + cross-view via pendingScrollMsgId), SSE tail.

import { useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getSessionChild, getSessionMessages } from '@/api/client';
import type { SessionDetail } from '@/api/types';
import { usePlatformProbe } from '@/hooks/usePlatformProbe';
import { pageUntilAnchor } from '@/lib/jumpPaging';
import { dirForPlatform, useAppStore } from '@/store';
import { WorkItemDetailPanel } from '@/views/attention/AttentionView';
import { ChildAgentBanner } from '@/views/trace/ChildAgentsSection';
import { useActiveSessionDetail } from '@/views/trace/childAgents';
import { TraceView } from '@/views/trace/TraceView';
import { DshActivityPanel } from './DshActivityPanel';
import type { MsgFilter } from './lib';
import { applyMsgFilter, buildTimingAnalysis, messageAnchorId } from './lib';
import { MessageActionsContext } from './MessageItem';
import { MessageList, MSG_BATCH_SIZE } from './MessageList';
import { mergeSessionDetailPages, useSessionDetail } from './queries';
import { ReaderOutline } from './ReaderOutline';
import { ReaderToolbar } from './ReaderToolbar';
import { findReaderAnchor } from './readerNavigation';
import { buildReaderTurns, readerTurnHasAnchor, searchReaderTurns } from './readerTurns';
import type { ReaderMode } from './readerTypes';
import { SessionComposer } from './SessionComposer';
import { SessionHeader } from './SessionHeader';
import { SessionIntelligence } from './SessionIntelligence';
import { SessionSidebar, type SessionSidebarTab, useWideSessionLayout } from './SessionSidebar';
import { SessionSummary } from './SessionSummary';
import { SystemContextPanel } from './SystemContextPanel';
import { sessionQueryKey } from './sessionQueryKey';
import { TaskPanel } from './TaskPanel';
import { taskAnchorAt, verifiedTaskAnchor } from './taskTimeline';
import { useSessionSse } from './useSessionSse';

// Every platform probed empty (#13): guide the user to where logs are
// expected instead of showing feature marketing over a blank list.
const PLATFORM_DEFAULT_PATHS: [string, string][] = [
  ['OpenClaw', '~/.openclaw/agents'],
  ['Codex', '~/.codex/sessions'],
  ['Claude Code', '~/.claude/projects'],
  ['Claude Desktop', '~/Library/Application Support/Claude-3p/local-agent-mode-sessions'],
  ['Hermes', '~/.hermes'],
  ['OMP', '~/.omp/agent/sessions'],
  ['DeepSeek Harness', '~/.dsh/sessions'],
  ['Gemini CLI', '~/.gemini/tmp'],
];

function AllEmptyState() {
  return (
    <div className="mx-auto max-w-3xl space-y-4 py-8" data-testid="all-empty-state">
      <h3 className="text-base font-semibold">没有找到任何会话日志</h3>
      <div className="space-y-3 text-sm leading-6 text-muted-foreground">
        <p>
          AgentXRay 直接读取各 CLI agent 落盘的会话日志，无需任何集成。当前在以下默认路径都没有发现日志 ——
          用过其中某个工具后刷新页面即可,或在 <b className="text-foreground">⚙ 设置</b>
          里指向自定义目录：
        </p>
        <table className="w-full text-left">
          <tbody>
            {PLATFORM_DEFAULT_PATHS.map(([name, dir]) => (
              <tr key={name} className="border-b border-border/50">
                <td className="py-1 pr-4 text-foreground">{name}</td>
                <td className="py-1">
                  <code className="rounded bg-secondary px-1">{dir}</code>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <p>
          日志目录不在默认位置？打开左上角 <b className="text-foreground">⚙ 设置</b>
          为每个平台单独指定目录，保存后立即生效。
        </p>
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="mx-auto max-w-3xl space-y-4 py-8">
      <h3 className="text-base font-semibold">从左侧选择一个会话 — AgentXRay 能做什么</h3>
      <div className="space-y-3 text-sm leading-6 text-muted-foreground">
        <p>
          <b className="text-foreground">会话</b> — 跨工具浏览与回放 AI agent
          会话：每条消息、每次工具调用的参数与结果、耗时拆分、token 成本。左侧搜索框
          <b className="text-foreground">直接输入</b>过滤列表，<b className="text-foreground">按回车</b>
          全文搜索会话内容（含已被 Claude 清理的历史输入）。
        </p>
        <p>
          <b className="text-foreground">分析</b> — 聚合分析：哪些工具用得最多、哪里报错、token
          花在哪、每天用量趋势。顶部可在「全局分析 / 本会话分析」之间切换（本会话分析需先选中会话）。
        </p>
        <p>
          <b className="text-foreground">Prompts</b> — 自动提取你在所有会话里输入过的真人
          prompt（滤掉工具输出和系统注入），按目录分组。每条可 <b className="text-foreground">⭐ 收藏</b>入库、
          <b className="text-foreground">优化</b>（LLM 改写）、<b className="text-foreground">🗑 隐藏</b>
          （可恢复）；「🧮 聚类分析」把相似 prompt 聚成模板并统计效果。
        </p>
        <p>
          <b className="text-foreground">资产库</b> — prompt 资产库：标签分类、编辑、搜索。每条有{' '}
          <b className="text-foreground">Claude / Codex / OMP</b> 三个开关，点亮即安装为该工具的 slash
          command——之后在工具里输 <code className="rounded bg-secondary px-1">/名字</code> 直接调用，
          <code className="rounded bg-secondary px-1">$ARGUMENTS</code> 传参。
        </p>
        <p>
          <b className="text-foreground">⚙ 设置</b> — 自定义各平台的日志目录（默认已指向本机标准路径）。
        </p>
      </div>
    </div>
  );
}

function findAnchorEl(msgId: string): HTMLElement | null {
  return findReaderAnchor(document, msgId);
}

// requestAnimationFrame is suspended while the document is hidden (background
// window, occluded pane, headless probe), so a reveal scheduled only on rAF can
// silently never run. Race it against a timer: whichever fires first wins.
function afterPaint(fn: () => void, delay: number): void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    fn();
  };
  requestAnimationFrame(() => requestAnimationFrame(run));
  window.setTimeout(run, delay);
}

const REVEAL_ATTEMPTS = 25;

// The target may still be unrendered right after a session switch (transcript
// commits a frame or two later), so retry instead of giving up on one miss.
// `isStale` lets a newer jump / session switch cancel the previous loop.
function revealAnchor(msgId: string, attempt = 0, isStale?: () => boolean): void {
  if (isStale?.()) return;
  afterPaint(
    () => {
      if (isStale?.()) return;
      const el = findAnchorEl(msgId);
      if (el) {
        revealAndFlash(el);
        return;
      }
      if (attempt < REVEAL_ATTEMPTS) revealAnchor(msgId, attempt + 1, isStale);
    },
    attempt === 0 ? 32 : 64
  );
}

function revealAndFlash(el: HTMLElement, color = '#58a6ff') {
  // Expand every ancestor fold plus the element's own collapse
  let d = el.closest('details');
  while (d) {
    d.open = true;
    d = d.parentElement?.closest('details') ?? null;
  }
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.style.outline = `2px solid ${color}`;
  el.style.outlineOffset = '2px';
  window.setTimeout(() => {
    el.style.outline = '';
    el.style.outlineOffset = '';
  }, 2000);
}

export function SessionsView() {
  const platform = useAppStore((s) => s.platform);
  const selectedSessionId = useAppStore((s) => s.selectedSessionId);
  const selectedWorkItemId = useAppStore((s) => s.selectedWorkItemId);
  const selectedAgent = useAppStore((s) => s.selectedAgent);
  const settings = useAppStore((s) => s.settings);
  const sessionView = useAppStore((s) => s.sessionView);
  const setSessionView = useAppStore((s) => s.setSessionView);
  const viewingChildAgent = useAppStore((s) => s.viewingChildAgent);
  const pendingScrollMsgId = useAppStore((s) => s.pendingScrollMsgId);
  const clearPendingScrollMsgId = useAppStore((s) => s.clearPendingScrollMsgId);
  const msgOrder = useAppStore((s) => s.msgOrder);
  const setMsgOrder = useAppStore((s) => s.setMsgOrder);

  const parentQuery = useSessionDetail(); // summary always shows the parent
  const activeQuery = useActiveSessionDetail(); // messages area: parent or child transcript
  const queryClient = useQueryClient();
  const probe = usePlatformProbe(); // all-empty guided state (#13); cache shared with PlatformBar

  const [msgFilter, setMsgFilter] = useState<MsgFilter>(null);
  const [visibleUnitCount, setVisibleUnitCount] = useState<number>(MSG_BATCH_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadingTurnStart, setLoadingTurnStart] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [readerMode, setReaderMode] = useState<ReaderMode>('all');
  const [findQuery, setFindQuery] = useState('');
  const [hitIndex, setHitIndex] = useState(-1);
  const wideLayout = useWideSessionLayout();
  const [sidebarPreference, setSidebarPreference] = useState<boolean | null>(null);
  const sidebarOpen = sidebarPreference ?? wideLayout;
  const [sidebarTab, setSidebarTab] = useState<SessionSidebarTab>('overview');
  const [searchOpen, setSearchOpen] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [activeTurnKey, setActiveTurnKey] = useState<string | null>(null);
  const [readingAnchor, setReadingAnchor] = useState<string | null>(null);
  const [liveSince, setLiveSince] = useState<number | null>(null);
  const [revealMessageId, setRevealMessageId] = useState<string | null>(null);
  const [revealRequest, setRevealRequest] = useState(0);
  const messagesRef = useRef<HTMLDivElement>(null);
  const messagesScrollTopRef = useRef<number | null>(null);
  const activeKeyRef = useRef('');
  const followLatestRef = useRef(true);
  const renderedTurnCountRef = useRef(0);
  const restoreScrollRef = useRef<{
    key: string;
    anchor: string | null;
    offset: number;
    top: number;
    height: number;
  } | null>(null);

  useEffect(() => {
    if (!selectedWorkItemId) return;
    setSidebarPreference(true);
    setSidebarTab('tasks');
  }, [selectedWorkItemId]);

  useLayoutEffect(() => {
    if (sessionView !== 'messages' || messagesScrollTopRef.current === null) return;
    const top = messagesScrollTopRef.current;
    messagesScrollTopRef.current = null;
    messagesRef.current?.scrollTo({ top });
  }, [sessionView]);
  const paginatedKeyRef = useRef('');
  // Full transcript identity whose pagination a jump has pinned open.
  const jumpOpenKeyRef = useRef<string | null>(null);
  // Identity of the jump in flight. Store writes and session switches bump it,
  // which cancels the previous paging loop and its reveal retries.
  const jumpTokenRef = useRef(0);

  const parentQueryKey = useMemo(
    () => sessionQueryKey(platform, selectedSessionId, selectedAgent, dirForPlatform(settings, platform)),
    [platform, selectedSessionId, selectedAgent, settings]
  );
  const activeKey = JSON.stringify([parentQueryKey, viewingChildAgent ?? '']);
  activeKeyRef.current = activeKey;
  const activeDetail = activeQuery.data;
  // Keyed on the messages ARRAY, not on the detail object: the detail object is a
  // new identity after every poll (and after every metadata-only change), while
  // TanStack Query's structural sharing keeps the messages array identical when
  // nothing changed. Hanging the memo off the detail object made `timing` — and
  // therefore every message unit and bubble — rebuild on every 5 s poll.
  const timing = useMemo(() => buildTimingAnalysis(activeDetail?.messages), [activeDetail?.messages]);
  const parentTiming = useMemo(
    () => (viewingChildAgent ? buildTimingAnalysis(parentQuery.data?.messages) : timing),
    [viewingChildAgent, parentQuery.data?.messages, timing]
  );
  const turns = useMemo(
    () => buildReaderTurns(activeDetail?.messages || [], Boolean(activeDetail?.messagePage?.hasMoreBefore)),
    [activeDetail?.messages, activeDetail?.messagePage?.hasMoreBefore]
  );
  const filteredTurns = useMemo(() => {
    if (!msgFilter) return turns;
    const matches = new Set(applyMsgFilter(activeDetail?.messages || [], msgFilter));
    return turns.filter((turn) => turn.messages.some((message) => matches.has(message)));
  }, [turns, msgFilter, activeDetail?.messages]);
  const searchHits = useMemo(() => searchReaderTurns(turns, findQuery), [turns, findQuery]);

  // A prepended page must not dislodge the sentence currently being read.
  useLayoutEffect(() => {
    const saved = restoreScrollRef.current;
    const container = messagesRef.current;
    if (!saved || !container || saved.key !== activeKey) return;
    if (loadingMore) return;
    restoreScrollRef.current = null;
    const anchor = saved.anchor ? document.getElementById(saved.anchor) : null;
    if (anchor && container.contains(anchor)) {
      container.scrollTop += anchor.getBoundingClientRect().top - container.getBoundingClientRect().top - saved.offset;
    } else if (msgOrder === 'oldest-first') {
      container.scrollTop = saved.top + container.scrollHeight - saved.height;
    } else {
      container.scrollTop = saved.top;
    }
  }, [activeKey, activeDetail?.messages, visibleUnitCount, loadingMore, msgOrder]);

  const rememberScroll = useCallback(() => {
    const container = messagesRef.current;
    if (!container) return;
    const top = container.getBoundingClientRect().top;
    const anchor = Array.from(container.querySelectorAll<HTMLElement>('[data-reader-turn]')).find(
      (element) => element.getBoundingClientRect().bottom > top + 8
    );
    restoreScrollRef.current = {
      key: activeKey,
      anchor: anchor?.id || null,
      offset: anchor ? anchor.getBoundingClientRect().top - top : 0,
      top: container.scrollTop,
      height: container.scrollHeight,
    };
  }, [activeKey]);

  const trackReadingPosition = useCallback(() => {
    if (loadingMore && restoreScrollRef.current) rememberScroll();
    const container = messagesRef.current;
    if (!container) return;
    followLatestRef.current =
      msgOrder === 'oldest-first'
        ? container.scrollHeight - container.scrollTop - container.clientHeight < 80
        : container.scrollTop < 80;
    const top = container.getBoundingClientRect().top;
    const row = Array.from(container.querySelectorAll<HTMLElement>('[data-reader-turn]')).find(
      (element) => element.getBoundingClientRect().bottom > top + 40
    );
    setActiveTurnKey(row?.dataset.readerTurn || null);
    const center = top + container.clientHeight / 2;
    const step =
      row &&
      Array.from(row.querySelectorAll<HTMLElement>('[data-reader-step]')).find(
        (element) => element.getBoundingClientRect().bottom > center
      );
    setReadingAnchor(step?.id.replace(/^row-/, '') || row?.dataset.readerTurn?.replace(/^turn-/, '') || null);
  }, [msgOrder, loadingMore, rememberScroll]);

  // New transcript loaded → legacy loadSession: batch the render at MSG_BATCH_SIZE
  // units. This used to gate on `messagePage` (the server always returns one), which
  // set the count to Infinity and rendered every loaded message in a single commit —
  // so a large payload produced tens of thousands of DOM nodes with no batching.
  // Gate on the actual message count instead.
  useEffect(() => {
    if (!activeDetail || paginatedKeyRef.current === activeKey) return;
    paginatedKeyRef.current = activeKey;
    // A jump in flight owns the pagination window: shrinking it back to one
    // batch would hide the message the user is being taken to.
    if (jumpOpenKeyRef.current === activeKey) {
      setVisibleUnitCount(Number.POSITIVE_INFINITY);
    } else {
      setVisibleUnitCount(activeDetail.messages.length <= 200 ? Number.POSITIVE_INFINITY : MSG_BATCH_SIZE);
    }
    setMsgFilter(null);
    messagesRef.current?.scrollTo({ top: 0 });
    setReaderMode('all');
    setFindQuery('');
    setHitIndex(-1);
    setRevealMessageId(null);
    setSearchOpen(false);
    setOptionsOpen(false);
    setLoadError(null);
    setLoadingMore(false);
    setLoadingTurnStart(false);
    restoreScrollRef.current = null;
    followLatestRef.current = false;
  }, [activeKey, activeDetail]);

  // Selecting a different session (or child transcript) aborts any jump still
  // paging backwards — otherwise the loop keeps fetching old pages for a
  // transcript the user already navigated away from.
  useEffect(() => {
    jumpTokenRef.current += 1;
  }, [activeKey]);

  // One backward step of the transcript. Returns the message count actually
  // appended, so a caller looping until a target appears can tell "this page
  // didn't contain it" from "there are no more pages".
  const loadOneOlderPage = useCallback(
    async (current: SessionDetail, limit = MSG_BATCH_SIZE): Promise<number> => {
      const page = current.messagePage;
      if (!page?.hasMoreBefore || !page.nextBefore || !selectedSessionId) return 0;
      const dir = dirForPlatform(settings, platform) || undefined;
      if (viewingChildAgent) {
        const next = await getSessionChild(
          platform as 'omp' | 'claude-code' | 'codex' | 'dsh',
          selectedSessionId,
          viewingChildAgent,
          dir,
          { limit, before: page.nextBefore }
        );
        queryClient.setQueryData<SessionDetail>(
          ['session-child', platform, selectedSessionId, viewingChildAgent],
          (existing) => (existing ? mergeSessionDetailPages(existing, next, platform) : next)
        );
        return next.messages.length;
      }
      // The paging endpoint returns only {messages, messagePage}; borrow the
      // session metadata off the entry we are merging into.
      const page2 = await getSessionMessages(platform, selectedSessionId, {
        agent: selectedAgent || undefined,
        dir,
        limit,
        before: page.nextBefore,
      });
      const next: SessionDetail = { ...current, messages: page2.messages, messagePage: page2.messagePage };
      queryClient.setQueryData<SessionDetail>(parentQueryKey, (existing) =>
        existing ? mergeSessionDetailPages(existing, next, platform) : next
      );
      return page2.messages.length;
    },
    [selectedSessionId, platform, settings, viewingChildAgent, selectedAgent, queryClient, parentQueryKey]
  );

  const loadOlderMessages = useCallback(async () => {
    const current = activeQuery.data;
    const page = current?.messagePage;
    if (!current || loadingMore || loadingTurnStart || !selectedSessionId) return;
    if (filteredTurns.length <= visibleUnitCount && (!page?.hasMoreBefore || !page.nextBefore)) return;
    rememberScroll();
    const requestKey = activeKey;
    if (filteredTurns.length > visibleUnitCount) {
      setVisibleUnitCount((count) => count + MSG_BATCH_SIZE);
      return;
    }
    if (!page?.hasMoreBefore || !page.nextBefore) return;
    setLoadingMore(true);
    setLoadError(null);
    try {
      await loadOneOlderPage(current);
      if (activeKeyRef.current === requestKey) setVisibleUnitCount((count) => count + MSG_BATCH_SIZE);
    } catch (error) {
      if (activeKeyRef.current === requestKey)
        setLoadError(error instanceof Error ? error.message : '加载历史失败，请重试');
    } finally {
      if (activeKeyRef.current === requestKey) setLoadingMore(false);
    }
  }, [
    activeQuery.data,
    loadingMore,
    loadingTurnStart,
    selectedSessionId,
    loadOneOlderPage,
    rememberScroll,
    activeKey,
    filteredTurns.length,
    visibleUnitCount,
  ]);

  // The initial page is sliced by record count, so its oldest turn can start in
  // the middle of a turn. Load until that turn has a question or an explicit
  // final answer, instead of claiming the reply does not exist.
  const loadTurnStart = useCallback(async () => {
    const initial = activeQuery.data;
    if (!initial || loadingMore || loadingTurnStart) return;
    const requestKey = activeKey;
    setLoadingTurnStart(true);
    setLoadError(null);
    setVisibleUnitCount(Number.POSITIVE_INFINITY);
    try {
      let detail = initial;
      for (let page = 0; page < 10; page++) {
        const [firstTurn] = buildReaderTurns(detail.messages, Boolean(detail.messagePage?.hasMoreBefore));
        if (!firstTurn?.partial || firstTurn.reply) break;
        if (!detail.messagePage?.hasMoreBefore || !detail.messagePage.nextBefore) break;
        const added = await loadOneOlderPage(detail);
        if (!added || activeKeyRef.current !== requestKey) break;
        const queryKey = viewingChildAgent
          ? ['session-child', platform, selectedSessionId, viewingChildAgent]
          : parentQueryKey;
        const next = queryClient.getQueryData<SessionDetail>(queryKey);
        if (!next || next === detail) break;
        detail = next;
      }
    } catch (error) {
      if (activeKeyRef.current === requestKey) {
        setLoadError(error instanceof Error ? error.message : '加载本轮起点失败，请重试');
      }
    } finally {
      if (activeKeyRef.current === requestKey) setLoadingTurnStart(false);
    }
  }, [
    activeQuery.data,
    loadingMore,
    loadingTurnStart,
    activeKey,
    loadOneOlderPage,
    viewingChildAgent,
    platform,
    selectedSessionId,
    parentQueryKey,
    queryClient,
  ]);

  /**
   * A task's statusMessageId is often far older than the newest 60 messages the
   * detail endpoint returns, so the anchor element can never mount and the
   * reveal loop just burns its retries. Page backwards until the target is in
   * the cache, the caller aborts, or the transcript runs out.
   *
   * The loop itself is pure (lib/jumpPaging) so its exact semantics are
   * unit-tested; this adapter only supplies the DOM probe, the live cache entry
   * and the page fetch. A triage row can request the jump before its own session
   * detail has even been fetched, so a missing cache entry means "not yet" —
   * keep polling for it instead of giving up on a transcript that is loading.
   */
  const ensureAnchorLoaded = useCallback(
    (msgId: string, isStale: () => boolean) =>
      pageUntilAnchor({
        msgId,
        isStale,
        hasAnchor: () => findAnchorEl(msgId) !== null,
        readCache: () => {
          // Read the LIVE cache on every probe: each fetched page replaces the entry.
          const current = queryClient.getQueryData<SessionDetail>(
            viewingChildAgent ? ['session-child', platform, selectedSessionId, viewingChildAgent] : parentQueryKey
          );
          if (!current) return null;
          return {
            hasMessage: (id: string) =>
              buildReaderTurns(current.messages).some((turn) => readerTurnHasAnchor(turn, id)),
            hasMoreBefore: () => !!current.messagePage?.hasMoreBefore,
          };
        },
        loadOlder: (limit: number) => {
          const current = queryClient.getQueryData<SessionDetail>(
            viewingChildAgent ? ['session-child', platform, selectedSessionId, viewingChildAgent] : parentQueryKey
          );
          if (!current) return Promise.resolve(0);
          return loadOneOlderPage(current, limit);
        },
      }),
    [queryClient, viewingChildAgent, platform, selectedSessionId, loadOneOlderPage, parentQueryKey]
  );

  // scrollToMessage: expand pagination + clear filter, load older pages if the
  // target is outside the loaded window, then reveal + flash after paint.
  const scrollToMessage = useCallback(
    (msgId: string) => {
      if (!msgId) return;
      if (useAppStore.getState().sessionView !== 'messages') useAppStore.getState().setSessionView('messages');
      setVisibleUnitCount(Number.POSITIVE_INFINITY);
      setMsgFilter(null);
      setReaderMode('all');
      setRevealMessageId(msgId);
      setRevealRequest((request) => request + 1);
      followLatestRef.current = false;
      // The transcript clears the pagination window when a new session loads,
      // which would hide a jumped-to message ~90 rows into the transcript.
      // Pin it open for the session this jump targets.
      jumpOpenKeyRef.current = activeKey;
      // Guard against a session switch mid-loop: a newer jump (or a different
      // session) invalidates this one.
      setLoadError(null);
      const token = ++jumpTokenRef.current;
      const isStale = () => jumpTokenRef.current !== token;
      // Returning users and search hits normally target an already-loaded
      // message, so the reveal starts on the next paint and only pages
      // backwards when the anchor is genuinely outside the loaded window.
      revealAnchor(msgId, 0, isStale);
      void ensureAnchorLoaded(msgId, isStale)
        .then((result) => {
          if (isStale()) return;
          if (result !== 'anchored') {
            jumpOpenKeyRef.current = null;
            setLoadError('未找到目标消息，已保留当前加载的历史');
            return;
          }
          // The loop stopped the moment the id entered the cache; the DOM may not
          // have committed that page yet, so re-reveal now that it exists.
          revealAnchor(msgId, 0, isStale);
          // The pin has done its job once the target is reachable; the next
          // session load should batch again.
          jumpOpenKeyRef.current = null;
        })
        .catch((error) => {
          if (!isStale()) setLoadError(error instanceof Error ? error.message : '无法定位这条消息');
        });
    },
    [ensureAnchorLoaded, activeKey]
  );

  // Cross-view jump: consume pendingScrollMsgId once the transcript is loaded.
  // The store update that switches session and the one that sets the pending id
  // can land in the same commit, so `activeDetail` may still be the previous
  // session here; the reveal retries until the new transcript renders.
  useEffect(() => {
    if (!pendingScrollMsgId || !activeDetail) return;
    scrollToMessage(pendingScrollMsgId);
    clearPendingScrollMsgId();
  }, [pendingScrollMsgId, activeDetail, scrollToMessage, clearPendingScrollMsgId]);

  // Retry jump (legacy retryJumpBtn): expand all, scroll to first retry annotation
  const onRetryJump = useCallback(() => {
    const failure = activeDetail?.messages.find((message) => message.isError || message.role === 'error');
    const id = failure ? messageAnchorId(failure) : null;
    if (id) scrollToMessage(id);
  }, [activeDetail?.messages, scrollToMessage]);

  const jumpLatest = useCallback(() => {
    setVisibleUnitCount(Number.POSITIVE_INFINITY);
    followLatestRef.current = true;
    afterPaint(() => {
      const container = messagesRef.current;
      container?.scrollTo({ top: msgOrder === 'oldest-first' ? container.scrollHeight : 0, behavior: 'smooth' });
    }, 32);
  }, [msgOrder]);

  const moveSearchHit = useCallback(
    (delta: number) => {
      if (!searchHits.length) return;
      const next =
        hitIndex < 0
          ? delta > 0
            ? 0
            : searchHits.length - 1
          : (hitIndex + delta + searchHits.length) % searchHits.length;
      setHitIndex(next);
      scrollToMessage(searchHits[next].messageId);
    },
    [hitIndex, searchHits, scrollToMessage]
  );

  useEffect(() => {
    setHitIndex(-1);
  }, [findQuery]);

  useEffect(() => {
    afterPaint(trackReadingPosition, 32);
  }, [turns, msgOrder, sessionView, trackReadingPosition]);

  useLayoutEffect(() => {
    renderedTurnCountRef.current = turns.length;
  }, [turns]);

  // Count new turns, not messages. Tool bursts must not reveal older rounds.
  const sseStatus = useSessionSse(
    useCallback(
      (newMessageCount) => {
        const cached = queryClient.getQueryData<SessionDetail>(parentQueryKey);
        const nextCount = cached ? buildReaderTurns(cached.messages).length : renderedTurnCountRef.current;
        const added = Math.max(0, nextCount - renderedTurnCountRef.current);
        renderedTurnCountRef.current = nextCount;
        const follow = useAppStore.getState().autoScroll && followLatestRef.current;
        if (!follow) rememberScroll();
        setVisibleUnitCount((c) => (Number.isFinite(c) ? c + added : c));
        // A phase message can arrive inside the current turn, so the turn count
        // stays unchanged even though the reader gained visible content.
        if (follow && newMessageCount > 0) {
          const key = activeKeyRef.current;
          afterPaint(() => {
            if (key !== activeKeyRef.current) return;
            const container = messagesRef.current;
            container?.scrollTo({
              top: useAppStore.getState().msgOrder === 'oldest-first' ? container.scrollHeight : 0,
            });
          }, 32);
        }
      },
      [queryClient, parentQueryKey, rememberScroll]
    )
  );

  useEffect(() => {
    setLiveSince(sseStatus === 'live' ? Date.now() : null);
  }, [sseStatus, activeKey]);

  async function jumpToTask(id: string) {
    if (!wideLayout) setSidebarPreference(false);
    const token = ++jumpTokenRef.current;
    const stale = () => token !== jumpTokenRef.current;
    setLoadError(null);
    setSessionView('messages');
    try {
      await ensureAnchorLoaded(id, stale);
      if (stale()) return;
      const current = queryClient.getQueryData<SessionDetail>(
        viewingChildAgent ? ['session-child', platform, selectedSessionId, viewingChildAgent] : parentQueryKey
      );
      const anchor = current && verifiedTaskAnchor(turns, buildReaderTurns(current.messages), id);
      if (anchor) scrollToMessage(anchor);
      else setLoadError('任务记录已变化或无法确认，请刷新会话后再定位。');
    } catch {
      if (!stale()) setLoadError('无法加载任务记录，请刷新会话后重试。');
    }
  }

  async function jumpToEvidence(index: number, expectedId: string | null) {
    if (!wideLayout) setSidebarPreference(false);
    const token = ++jumpTokenRef.current;
    const stale = () => token !== jumpTokenRef.current;
    setLoadError(null);
    setSessionView('messages');
    try {
      const current = () => queryClient.getQueryData<SessionDetail>(parentQueryKey);
      const snapshot = current();
      const mismatch = '记录与最新会话不一致，请刷新会话并重新分析后再跳转。';
      if (!selectedSessionId || !snapshot || !expectedId || !Number.isSafeInteger(index) || index < 0) {
        setLoadError(mismatch);
        return;
      }
      if (index >= (snapshot.messagePage?.start || 0)) {
        const anchor = taskAnchorAt(snapshot, index, expectedId);
        if (anchor) scrollToMessage(anchor);
        else setLoadError(mismatch);
        return;
      }
      // Check the single record before loading earlier pages. Check again after merging them.
      const probe = await getSessionMessages(platform, selectedSessionId, {
        agent: selectedAgent || undefined,
        dir: dirForPlatform(settings, platform) || undefined,
        before: String(index + 1),
        limit: 1,
      });
      if (stale()) return;
      if (!taskAnchorAt(probe, index, expectedId)) {
        setLoadError(mismatch);
        return;
      }
      const result = await pageUntilAnchor({
        msgId: String(index),
        isStale: stale,
        hasAnchor: () => false,
        readCache: () => {
          const detail = current();
          return detail
            ? {
                hasMessage: () => index >= (detail.messagePage?.start || 0),
                hasMoreBefore: () => Boolean(detail.messagePage?.hasMoreBefore),
              }
            : null;
        },
        loadOlder: (limit) => {
          const detail = current();
          return detail ? loadOneOlderPage(detail, limit) : Promise.resolve(0);
        },
      });
      if (stale()) return;
      const detail = current();
      const id = result === 'anchored' && detail ? taskAnchorAt(detail, index, expectedId) : null;
      if (id) scrollToMessage(id);
      else setLoadError(mismatch);
    } catch {
      if (!stale()) setLoadError('无法加载这条证据，请重试。');
    }
  }

  if (!selectedSessionId) {
    const counts = probe.data;
    const allEmpty = !!counts && Object.values(counts).every((n) => n === 0);
    return allEmpty ? <AllEmptyState /> : <EmptyState />;
  }

  return (
    <MessageActionsContext.Provider value={{ scrollToMessage }}>
      <div className="flex h-full min-h-0 min-w-0" data-testid="session-layout">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {parentQuery.data ? (
            <SessionHeader
              detail={parentQuery.data}
              sessionView={sessionView}
              sseStatus={sseStatus}
              onSessionViewChange={(nextView) => {
                if (sessionView === 'messages' && nextView !== 'messages') {
                  messagesScrollTopRef.current = messagesRef.current?.scrollTop ?? 0;
                }
                setSessionView(nextView);
              }}
            />
          ) : (
            <div className="px-4 py-3 text-sm text-muted-foreground">
              {parentQuery.isError ? (parentQuery.error as Error).message : '正在加载会话…'}
            </div>
          )}
          <ReaderToolbar
            mode={readerMode}
            onModeChange={setReaderMode}
            query={findQuery}
            onQueryChange={setFindQuery}
            hitIndex={hitIndex}
            hitCount={searchHits.length}
            onPreviousHit={() => moveSearchHit(-1)}
            onNextHit={() => moveSearchHit(1)}
            outlineOpen={sidebarOpen}
            onToggleOutline={() => setSidebarPreference(!sidebarOpen)}
            searchOpen={searchOpen}
            onToggleSearch={() => {
              setSearchOpen(!searchOpen);
              setFindQuery('');
            }}
            optionsOpen={optionsOpen}
            onToggleOptions={() => setOptionsOpen(!optionsOpen)}
            disabled={sessionView !== 'messages'}
            hasMoreBefore={Boolean(activeDetail?.messagePage?.hasMoreBefore)}
            loadingMore={loadingMore || loadingTurnStart}
            onLoadOlder={() => void loadOlderMessages()}
            order={msgOrder}
            onOrderChange={setMsgOrder}
          />
          {sessionView === 'trace' ? (
            <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3" data-testid="trace-scroll">
              <DshActivityPanel events={activeDetail?.activityEvents} />
              <TraceView />
            </div>
          ) : (
            <div className="relative flex min-h-0 flex-1 flex-col" data-testid="session-reader">
              {searchOpen && findQuery.trim() && searchHits.length ? (
                <button
                  type="button"
                  className="shrink-0 truncate px-3 py-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
                  onClick={() =>
                    scrollToMessage(searchHits[Math.max(0, Math.min(hitIndex, searchHits.length - 1))].messageId)
                  }
                >
                  定位结果：{searchHits[Math.max(0, Math.min(hitIndex, searchHits.length - 1))].preview}
                </button>
              ) : null}
              {msgFilter ? (
                <button type="button" className="shrink-0 py-1 text-xs text-primary" onClick={() => setMsgFilter(null)}>
                  正在筛选包含 {msgFilter} 的问答 · 清除筛选
                </button>
              ) : null}
              {loadError ? (
                <div role="alert" className="shrink-0 px-3 py-2 text-xs text-destructive">
                  {loadError}
                </div>
              ) : null}
              <div className="relative flex min-h-0 flex-1">
                <div
                  ref={messagesRef}
                  onScroll={trackReadingPosition}
                  className="min-h-0 min-w-0 flex-1 overflow-y-auto px-2 pb-16 pt-3 sm:px-4"
                  style={{ overflowAnchor: 'none' }}
                  data-testid="messages-scroll"
                >
                  <ChildAgentBanner />
                  {activeDetail ? (
                    <MessageList
                      key={activeKey}
                      messages={activeDetail.messages}
                      turns={filteredTurns}
                      mode={readerMode}
                      revealMessageId={revealMessageId}
                      revealRequest={revealRequest}
                      platform={platform}
                      sessionId={activeDetail.session?.id}
                      dir={dirForPlatform(settings, platform) || undefined}
                      msgFilter={msgFilter}
                      timing={timing}
                      visibleUnitCount={visibleUnitCount}
                      onLoadMore={() => void loadOlderMessages()}
                      onLoadTurnStart={() => void loadTurnStart()}
                      hasMoreBefore={activeDetail.messagePage?.hasMoreBefore}
                      loadingMore={loadingMore}
                      loadingTurnStart={loadingTurnStart}
                    />
                  ) : activeQuery.isError ? (
                    <div className="py-8 text-center text-sm text-destructive">
                      {(activeQuery.error as Error).message}
                    </div>
                  ) : (
                    <div className="py-8 text-center text-sm text-muted-foreground">正在加载消息…</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={jumpLatest}
                  className="absolute bottom-4 right-4 inline-flex h-9 items-center gap-1.5 rounded-full border border-border bg-background px-3 text-xs shadow-md hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ArrowDownToLine aria-hidden="true" className="h-3.5 w-3.5" />
                  跳到最新
                </button>
              </div>
            </div>
          )}
          {sessionView === 'messages' && (
            <SessionComposer
              key={activeKey}
              detail={activeDetail}
              onSent={() => {
                setMsgFilter(null);
                setFindQuery('');
                jumpLatest();
              }}
            />
          )}
        </div>
        <SessionSidebar
          open={sidebarOpen}
          wide={wideLayout}
          tab={sidebarTab}
          onTabChange={setSidebarTab}
          onClose={() => setSidebarPreference(false)}
          overview={
            <>
              {parentQuery.data && (
                <SessionSummary
                  detail={parentQuery.data}
                  timing={parentTiming}
                  msgFilter={msgFilter}
                  setMsgFilter={(filter) => {
                    setMsgFilter(filter);
                    setSessionView('messages');
                    if (!wideLayout) setSidebarPreference(false);
                  }}
                  onScrollToMessage={(id) => {
                    scrollToMessage(id);
                    if (!wideLayout) setSidebarPreference(false);
                  }}
                  onRetryJump={() => {
                    onRetryJump();
                    if (!wideLayout) setSidebarPreference(false);
                  }}
                />
              )}
              <SystemContextPanel key={activeKey} messages={activeDetail?.contextMessages} />
              {activeDetail?.activityEvents?.length ? (
                <details className="mt-3 rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground">
                  <summary className="cursor-pointer">运行事件</summary>
                  <DshActivityPanel events={activeDetail.activityEvents} />
                </details>
              ) : null}
            </>
          }
          tasks={
            activeDetail && (
              <div className="space-y-4">
                {selectedWorkItemId ? (
                  <WorkItemDetailPanel
                    key={selectedWorkItemId}
                    workItemId={selectedWorkItemId}
                    currentPlatform={platform}
                    currentAgent={selectedAgent}
                    currentSessionId={activeDetail.session?.id || selectedSessionId}
                    onJump={(id) => {
                      scrollToMessage(id);
                      if (!wideLayout) setSidebarPreference(false);
                    }}
                    onBack={() => useAppStore.getState().setView('attention')}
                  />
                ) : null}
                {!selectedWorkItemId ? (
                  <TaskPanel
                    key={activeKey}
                    messages={activeDetail.messages}
                    turns={turns}
                    currentAnchor={readingAnchor}
                    partial={Boolean(activeDetail.messagePage?.hasMoreBefore)}
                    liveSince={
                      activeDetail.session.archived ||
                      ['waiting', 'closed', 'ended', 'completed'].includes(String(activeDetail.session.status)) ||
                      activeDetail.activityEvents?.at(-1)?.type === 'approval'
                        ? null
                        : liveSince
                    }
                    platform={platform}
                    sessionId={viewingChildAgent ? null : selectedSessionId}
                    agent={selectedAgent}
                    dir={dirForPlatform(settings, platform) || undefined}
                    onJump={(id) => void jumpToTask(id)}
                  />
                ) : null}
                {!selectedWorkItemId && !viewingChildAgent ? (
                  <SessionIntelligence
                    key={`analysis-${activeKey}`}
                    messages={activeDetail.messages}
                    total={activeDetail.messagePage?.total}
                    platform={platform}
                    agent={selectedAgent}
                    sessionId={selectedSessionId}
                    dir={dirForPlatform(settings, platform) || undefined}
                    onJump={(index, expectedId) => void jumpToEvidence(index, expectedId)}
                  />
                ) : null}
              </div>
            )
          }
          outline={
            <ReaderOutline
              embedded
              turns={filteredTurns}
              activeTurnKey={activeTurnKey}
              onJump={(id) => {
                scrollToMessage(id);
                if (!wideLayout) setSidebarPreference(false);
              }}
              hasMoreBefore={Boolean(activeDetail?.messagePage?.hasMoreBefore)}
              onLoadOlder={() => void loadOlderMessages()}
              loadingMore={loadingMore}
              onClose={() => setSidebarPreference(false)}
            />
          }
        />
      </div>
    </MessageActionsContext.Provider>
  );
}
