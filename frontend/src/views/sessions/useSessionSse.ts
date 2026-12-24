// Real-time tail: EventSource on /api/watch appending into the shared
// parent session query cache, scoped by platform, id, agent and directory.

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { watchUrl } from '@/api/client';
import type { SessionDetail, SessionMessage, SessionMeta } from '@/api/types';
import { DEMO } from '@/demo/flag';
import { messageMergeKey } from '@/lib/mergeDetail';
import { getTextContent } from '@/lib/pure';
import { clearQueuedMessages, enqueueMessage } from '@/lib/voice';
import { selectSpeechContent, speechMessageId } from '@/lib/voiceContent';
import { dirForPlatform, useAppStore, useSessionViewSelectors } from '@/store';
import { sessionQueryKey } from './sessionQueryKey';

export type SseStatus = 'off' | 'connecting' | 'live' | 'error';

// Tool events often arrive in bursts. Wait until the burst settles before
// asking the server to re-cluster the session's semantic tasks.
const TASK_ANALYSIS_DEBOUNCE_MS = 2500;
// A tool-heavy turn can emit a dozen assistant chunks in a row. Reading each
// one out would be gibberish, so auto-speak only reads the text that arrived
// in the last quiet window of a burst.
const VOICE_BURST_MS = 900;

/**
 * Watches the selected parent session while auto-refresh is on (suppressed when
 * a child transcript is being viewed). New messages are appended to the query
 * cache; `onNewMessages(count)` lets the caller expand pagination / auto-scroll.
 */
export function useSessionSse(onNewMessages: (count: number) => void): SseStatus {
  const { platform, sessionId, agent, settings } = useSessionViewSelectors();
  const autoRefresh = useAppStore((s) => s.autoRefresh);
  const viewingChildAgent = useAppStore((s) => s.viewingChildAgent);
  const voiceEnabled = useAppStore((s) => s.voiceEnabled);
  const voiceAuto = useAppStore((s) => s.voiceAuto);
  const voiceName = useAppStore((s) => s.voiceName);
  const voiceRate = useAppStore((s) => s.voiceRate);
  const voicePitch = useAppStore((s) => s.voicePitch);
  const voiceFallbackPolicy = useAppStore((s) => s.voiceFallbackPolicy);
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<SseStatus>('off');
  const onNewRef = useRef(onNewMessages);
  const taskAnalysisTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const voiceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Messages held back for the current burst. `enqueueMessage` keeps their
  // order without interrupting an utterance already in progress.
  const pendingVoiceRef = useRef<SessionMessage[]>([]);
  const spokenVoiceMessageKeysRef = useRef<Set<string>>(new Set());
  const reservedVoiceMessageKeysRef = useRef<Set<string>>(new Set());
  onNewRef.current = onNewMessages;
  // Read through refs so the EventSource handler (created once per session)
  // always sees the current preference without reconnecting.
  const voicePrefsRef = useRef({
    enabled: voiceEnabled,
    auto: voiceAuto,
    name: voiceName,
    rate: voiceRate,
    pitch: voicePitch,
    fallbackPolicy: voiceFallbackPolicy,
  });
  voicePrefsRef.current = {
    enabled: voiceEnabled,
    auto: voiceAuto,
    name: voiceName,
    rate: voiceRate,
    pitch: voicePitch,
    fallbackPolicy: voiceFallbackPolicy,
  };

  const dir = dirForPlatform(settings, platform);
  // Demo mode has no backend to stream from — the toggle stays visibly off.
  const enabled = !DEMO && autoRefresh && !!sessionId && !viewingChildAgent;
  const voiceScope = `${platform}|${agent || ''}|${sessionId || ''}`;

  useEffect(() => {
    if (!enabled) {
      setStatus('off');
      return;
    }
    setStatus('connecting');
    const queryKey = sessionQueryKey(platform, sessionId, agent, dir);
    let disposed = false;
    const es = new EventSource(watchUrl({ platform, sessionId, agent: agent || undefined, dir: dir || undefined }));
    const keyOf = (m: SessionMessage) => messageMergeKey(m, platform);
    const contextKeyOf = (m: SessionMessage) =>
      `${platform}|ctx|${m.id || `${(typeof m.details === 'object' && m.details?.sourceKind) || m.role || ''}|${getTextContent(m.content)}`}`;
    const currentAtConnect = queryClient.getQueryData<SessionDetail>(queryKey);
    // Exclude initial history while allowing live SSE messages a poll added first.
    const initialMessageKeys = new Set((currentAtConnect?.messages || []).map(keyOf));
    const liveMessageKeys = new Set<string>();
    es.addEventListener('connected', () => {
      if (!disposed) setStatus('live');
    });
    es.addEventListener('newMessages', (e) => {
      if (disposed) return;
      const payload = JSON.parse((e as MessageEvent).data || '{}') as {
        messages?: SessionMessage[];
        contextMessages?: SessionMessage[];
        session?: Partial<SessionMeta>;
      };
      const newMsgs = Array.isArray(payload.messages) ? payload.messages : [];
      const newContext = Array.isArray(payload.contextMessages) ? payload.contextMessages : [];
      if (newMsgs.length === 0 && newContext.length === 0) return;
      // Idempotent append: dedupe against messages already in the cache so a
      // concurrent detail poll (full refetch) can never be double-counted.
      // Same identity key as the transcript merge (platform-scoped): the two
      // paths append into the same cache entry, so they must agree on identity.
      // Context records have no id on some platforms (codex turn_context), so
      // their key falls back to kind + text — identical re-injections collapse.
      // No cache yet → skip; the next detail fetch reconciles from the file.
      const current = queryClient.getQueryData<SessionDetail>(queryKey);
      if (!current) return;
      const existing = new Set(current.messages.map(keyOf));
      const freshKeys = new Set(existing);
      const uniqueFresh = newMsgs.filter((m) => {
        const key = keyOf(m);
        if (freshKeys.has(key)) return false;
        freshKeys.add(key);
        return true;
      });
      const existingContext = new Set((current.contextMessages || []).map(contextKeyOf));
      const freshContextKeys = new Set(existingContext);
      const freshContext = newContext.filter((m) => {
        const key = contextKeyOf(m);
        if (freshContextKeys.has(key)) return false;
        freshContextKeys.add(key);
        return true;
      });
      const voiceFresh = newMsgs.filter((m) => {
        const key = keyOf(m);
        if (initialMessageKeys.has(key) || liveMessageKeys.has(key)) return false;
        liveMessageKeys.add(key);
        return true;
      });
      if (uniqueFresh.length === 0 && freshContext.length === 0) {
        if (voiceFresh.length === 0) return;
      }
      queryClient.setQueryData<SessionDetail>(queryKey, {
        session: { ...current.session, ...(payload.session || {}) },
        messages: uniqueFresh.length ? [...current.messages, ...uniqueFresh] : current.messages,
        ...(current.messagePage && uniqueFresh.length
          ? {
              messagePage: {
                ...current.messagePage,
                total: current.messagePage.total + uniqueFresh.length,
                end: current.messagePage.end + uniqueFresh.length,
                loadedCount: (current.messagePage.loadedCount ?? current.messages.length) + uniqueFresh.length,
              },
            }
          : current.messagePage
            ? { messagePage: current.messagePage }
            : {}),
        // Keep the detail shape intact when the session had no context channel.
        ...(current.contextMessages || freshContext.length
          ? { contextMessages: [...(current.contextMessages || []), ...freshContext] }
          : {}),
      });
      if (uniqueFresh.length > 0) onNewRef.current(uniqueFresh.length);

      // Auto-speak: only assistant prose, only while the feature is on, and
      // only for messages that just arrived (history is never replayed).
      const prefs = voicePrefsRef.current;
      if (prefs.enabled && prefs.auto) {
        const spoken = voiceFresh.filter((m) => m.role === 'assistant' && getTextContent(m.content).trim());
        if (spoken.length) {
          pendingVoiceRef.current.push(...spoken);
          if (voiceTimerRef.current) clearTimeout(voiceTimerRef.current);
          voiceTimerRef.current = setTimeout(() => {
            voiceTimerRef.current = null;
            const messages = pendingVoiceRef.current;
            pendingVoiceRef.current = [];
            const current = voicePrefsRef.current;
            if (!current.enabled || !current.auto) return;
            const detail = queryClient.getQueryData<SessionDetail>(queryKey);
            const chronological = detail?.messages || messages;
            const lastUser = chronological.map((message) => message.role).lastIndexOf('user');
            const turnMessages = chronological
              .slice(lastUser + 1)
              .filter((message) => message.role === 'assistant' && getTextContent(message.content).trim());
            const aggregate = turnMessages.length ? turnMessages : messages;
            const unseen = aggregate.filter((item) => {
              const key = keyOf(item);
              return (
                liveMessageKeys.has(key) &&
                !spokenVoiceMessageKeysRef.current.has(key) &&
                !reservedVoiceMessageKeysRef.current.has(key)
              );
            });
            if (unseen.length === 0) return;
            const text = selectSpeechContent(unseen);
            if (!text) return;
            const message = unseen.at(-1);
            const messageKeys = unseen.map(keyOf);
            const messageIds = unseen.map(speechMessageId);
            for (const key of messageKeys) reservedVoiceMessageKeysRef.current.add(key);
            const queued = enqueueMessage(text, {
              voice: current.name,
              rate: current.rate,
              pitch: current.pitch,
              fallbackPolicy: current.fallbackPolicy,
              scope: voiceScope,
              priority: 10,
              onConsumed: (acceptedIds) => {
                for (const item of unseen) {
                  if (acceptedIds === undefined || acceptedIds.includes(speechMessageId(item))) {
                    spokenVoiceMessageKeysRef.current.add(keyOf(item));
                  }
                }
              },
              event: {
                fragments: unseen.map((item) => ({
                  messageId: speechMessageId(item),
                  text: getTextContent(item.content),
                  timestamp: item.timestamp || undefined,
                })),
                platform,
                agent: agent || undefined,
                sessionId,
                ...(messageIds.length <= 1 ? { messageId: messageIds[0] } : {}),
                ...(messageIds.length > 1 ? { messageIds } : {}),
                timestamp: message?.timestamp || undefined,
                // Keep the original aggregate text in the event. The server
                // keys multi-message bursts by messageIds, while this text
                // keeps the desktop and browser diagnostics comparable.
                text: unseen.map((item) => getTextContent(item.content)).join('\n\n') || text,
              },
            });
            void queued.then(() => {
              for (const key of messageKeys) {
                reservedVoiceMessageKeysRef.current.delete(key);
              }
            });
          }, VOICE_BURST_MS);
        }
      }
      // Refresh sidebar counters (legacy loadSessions(true) on newMessages)
      queryClient.invalidateQueries({ queryKey: ['sessions', platform] });

      // Keep the existing task result visible while the new transcript is
      // classified in the background. The backend fingerprint prevents an
      // unnecessary LLM call when the normalized execution units are unchanged.
      if (taskAnalysisTimerRef.current) clearTimeout(taskAnalysisTimerRef.current);
      taskAnalysisTimerRef.current = setTimeout(() => {
        taskAnalysisTimerRef.current = null;
        void queryClient.invalidateQueries({ queryKey: ['session-tasks', platform, sessionId] });
      }, TASK_ANALYSIS_DEBOUNCE_MS);
    });
    // EventSource auto-reconnects on error — just reflect the state (🔴 Live)
    es.addEventListener('error', () => {
      if (!disposed) setStatus('error');
    });
    return () => {
      disposed = true;
      es.close();
      clearQueuedMessages(voiceScope);
      pendingVoiceRef.current = [];
      spokenVoiceMessageKeysRef.current.clear();
      reservedVoiceMessageKeysRef.current.clear();
      if (voiceTimerRef.current) {
        clearTimeout(voiceTimerRef.current);
        voiceTimerRef.current = null;
      }
      if (taskAnalysisTimerRef.current) {
        clearTimeout(taskAnalysisTimerRef.current);
        taskAnalysisTimerRef.current = null;
      }
      setStatus('off');
    };
  }, [enabled, platform, sessionId, agent, dir, queryClient]);

  useEffect(() => {
    if (voiceEnabled && voiceAuto) return;
    pendingVoiceRef.current = [];
    if (voiceTimerRef.current) {
      clearTimeout(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
  }, [voiceEnabled, voiceAuto]);

  return status;
}
