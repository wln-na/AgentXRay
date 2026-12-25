// Transcript page merging. Lives in lib/ (not in the sessions view) because it
// is pure logic: the SSE tail, the detail queries and the child-transcript
// queries all append into the same cache entry and must agree on identity.

import type { Platform, SessionDetail, SessionMessage } from '@/api/types';
import { getTextContent } from '@/lib/pure';

/**
 * Identity used to de-duplicate a message that appears in both the cached detail
 * and a freshly fetched page.
 *
 * Records WITHOUT an `id` are common (codex emits many). The old key was
 * `timestamp|role|toolCallId`, which collides across genuinely different records —
 * merging a full transcript with a 60-message page silently dropped hundreds of
 * them (measured: 2 675 codex messages collapsed to 1 741). Fold in the fields
 * that actually distinguish two id-less records.
 *
 * Passing `platform` prefixes the key with it, so two platforms' caches can never
 * be confused for one another by a shared id space.
 */
export function messageMergeKey(message: SessionMessage, platform?: Platform): string {
  const scope = platform ? `${platform}|` : '';
  if (message.id) {
    // Some normalizers use the call ID as both the call and result record ID.
    const kind = ['toolCall', 'toolResult'].includes(message.role) ? `|${message.role}` : '';
    return `${scope}id:${message.id}${kind}`;
  }
  const text = getTextContent(message.content) || '';
  return [
    `${scope}noid`,
    message.timestamp || '',
    message.role || '',
    message.toolCallId || '',
    message.toolName || '',
    text.length,
    text.slice(0, 64),
  ].join('|');
}

/**
 * Union of two transcript pages, de-duplicated by (platform, message id).
 *
 * Platform message ids are only unique WITHIN a platform: openclaw emits a
 * 32-hex id whose space overlaps codex's `msg_…` ids, so merging a codex page
 * into an openclaw cache collides and silently drops messages.
 */
export function mergeSessionDetailPages(
  current: SessionDetail | undefined,
  next: SessionDetail,
  platform?: Platform
): SessionDetail {
  if (!current?.messagePage || !next.messagePage) return next;
  const nextIsEarlier = next.messagePage.start < current.messagePage.start;
  const earliest = nextIsEarlier ? next.messagePage : current.messagePage;
  const ordered = nextIsEarlier ? [...next.messages, ...current.messages] : [...current.messages, ...next.messages];
  const seen = new Set<string>();
  const messages = ordered.filter((message) => {
    const key = messageMergeKey(message, platform);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    ...next,
    messages,
    messagePage: {
      ...next.messagePage,
      start: Math.min(current.messagePage.start, next.messagePage.start),
      end: Math.max(current.messagePage.end, next.messagePage.end),
      loadedCount: messages.length,
      hasMoreBefore: earliest.start > 0 && earliest.hasMoreBefore,
      nextBefore: earliest.start > 0 ? earliest.nextBefore : null,
    },
  };
}
