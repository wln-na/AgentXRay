// Shared pieces of the two full-text search surfaces: the ⌘K global dialog and
// the nav-bar session search. Keeping the jump logic here means both land on
// the same message with the same fallbacks.

import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { getSessionChild } from '@/api/client';
import type { Platform, SearchMatch, SearchResult, SessionDetail, SessionMessage } from '@/api/types';
import { getTextContent, parseTimestampMs } from '@/lib/pure';
import { dirForPlatform, useAppStore } from '@/store';
import { isDisplayableMessage, messageAnchorId } from './lib';
import { sessionDetailOptions, sessionsListOptions } from './queries';

export const PLAT_BADGE: Record<string, [string, string]> = {
  openclaw: ['OpenClaw', '#3fb950'],
  codex: ['Codex', '#58a6ff'],
  'claude-code': ['Claude Code', '#d2a8ff'],
  'claude-desktop': ['Claude Desktop', '#c690f0'],
  hermes: ['Hermes', '#f78166'],
  omp: ['OMP', '#ffd33d'],
  dsh: ['DeepSeek', '#4d6bfe'],
  gemini: ['Gemini', '#4285f4'],
  doubao: ['Doubao', '#00a870'],
  workbuddy: ['WorkBuddy', '#0052d9'],
  trae: ['Trae CN', '#ff5a1f'],
  copilot: ['Copilot', '#8b949e'],
};

export const SOURCE_LABELS: Record<string, string> = {
  message: '消息正文',
  reasoning: '思考过程',
  tool_arguments: '工具参数',
  command: '执行命令',
  tool_result: '工具结果',
  working_directory: '工作目录',
};

/** One backend match, paired with the session it belongs to. */
export interface SearchHit {
  result: SearchResult;
  match: SearchMatch;
  clickable: boolean;
}

/** Flattens /api/search into one row per match (history-only hits are read-only). */
export function flattenSearchHits(results: SearchResult[]): SearchHit[] {
  return results.flatMap((result) =>
    result.matches.map((match) => ({ result, match, clickable: !result.history && !!result.sessionId }))
  );
}

/** Highlights every whitespace-separated keyword of the query. */
export function Highlighted({ text, q }: { text: string; q: string }) {
  const keywords = q.trim().split(/\s+/).filter(Boolean);
  if (!keywords.length) return <>{text}</>;
  const escaped = keywords.map((kw) => kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'));
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="rounded-sm bg-primary/30 px-0.5 text-foreground">
            {part}
          </mark>
        ) : (
          <span key={i}>{part}</span>
        )
      )}
    </>
  );
}

function messageSearchText(message: SessionMessage): string {
  const parts = [getTextContent(message.content), message.reasoning || ''];
  if (message.details) {
    try {
      parts.push(JSON.stringify(message.details));
    } catch {
      /* ignore unserializable details */
    }
  }
  for (const content of message.content || []) {
    for (const value of [content.arguments, content.input, content.content, content.summary, content.path]) {
      if (typeof value === 'string') parts.push(value);
      else if (value !== null && value !== undefined) {
        try {
          parts.push(JSON.stringify(value));
        } catch {
          /* ignore unserializable content */
        }
      }
    }
  }
  return parts.join('\n').toLowerCase();
}

// Land on a message: prefer the backend-provided record id, then its timestamp,
// else the first displayable message containing the first effective search term.
function locateTargetMessage(messages: SessionMessage[], q: string, match: SearchMatch | null): string | null {
  const visible = messages.filter(isDisplayableMessage);
  if (match?.messageId) {
    const byId = visible.find(
      (message) =>
        messageAnchorId(message) === match.messageId ||
        message.id === match.messageId ||
        message.toolCallId === match.messageId
    );
    if (byId) return messageAnchorId(byId);
  }
  const hitTs = match ? parseTimestampMs(match.timestamp) : null;
  if (hitTs !== null) {
    const byTs = visible.find((m) => parseTimestampMs(m.timestamp) === hitTs);
    if (byTs) return messageAnchorId(byTs);
  }
  const kw = (match?.matchedTerm || q.trim().toLowerCase().split(/\s+/)[0] || '').toLowerCase();
  if (kw) {
    const byText = visible.find((m) => messageSearchText(m).includes(kw));
    if (byText) return messageAnchorId(byText);
  }
  return null;
}

/**
 * Opens a search hit: switches platform/agent when needed, selects the session
 * and asks the message list to scroll to the matched message.
 */
export async function openSearchHit(
  queryClient: QueryClient,
  hit: Pick<SearchHit, 'result' | 'match' | 'clickable'>,
  query: string
): Promise<void> {
  if (hit.clickable === false) return; // history-only hit: original session was cleaned up
  const store = useAppStore.getState();
  const plat = hit.result.platform as Platform;
  const agent = hit.result.agent || '';
  if (plat !== store.platform) store.setPlatform(plat);
  if (agent && agent !== useAppStore.getState().selectedAgent) store.setSelectedAgent(agent);
  store.setView('sessions');
  try {
    // Ask for a large first page: the jump target can be any session, and the
    // list endpoint is paginated now, so an unbounded default page would miss it.
    const scope = {
      platform: plat,
      agent,
      includeArchived: store.includeArchived,
      settings: store.settings,
      limit: 500,
    };
    const list = await queryClient.fetchQuery(sessionsListOptions(scope));
    const found = list.sessions.find((s) => s.id === hit.result.sessionId);
    if (!found) {
      toast.error('会话不在当前列表中（可能已归档或被清理）');
      return;
    }
    store.setSelectedSessionId(found.id);
    let detail: SessionDetail;
    if (hit.result.childSessionId && (plat === 'codex' || plat === 'claude-code' || plat === 'omp' || plat === 'dsh')) {
      store.setViewingChildAgent(hit.result.childSessionId);
      detail = await getSessionChild(
        plat,
        found.id,
        hit.result.childSessionId,
        dirForPlatform(store.settings, plat) || undefined
      );
    } else {
      store.setViewingChildAgent(null);
      detail = await queryClient.fetchQuery(
        sessionDetailOptions({ platform: plat, sessionId: found.id, agent, settings: store.settings })
      );
    }
    const target = locateTargetMessage(detail.messages, query, hit.match);
    if (target) store.requestScrollToMessage(target);
  } catch (err) {
    toast.error(`打开会话失败: ${(err as Error).message}`);
  }
}
