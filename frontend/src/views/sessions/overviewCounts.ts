import type { SessionDetail, SessionStats, SessionSummary } from '@/api/types';

function assistantReplyCount(detail: SessionDetail): number {
  const assistantMessages = detail.messages.filter((message) => message.role === 'assistant');
  const finalAnswers = assistantMessages.filter((message) => {
    const phase =
      message.phase ||
      message.channel ||
      (typeof message.details === 'object' ? message.details?.phase || message.details?.channel : null);
    return phase === 'final_answer' || phase === 'final';
  });

  // Codex records progress/commentary and final answers separately. Platforms
  // without an explicit phase usually emit one assistant record per reply.
  return finalAnswers.length || assistantMessages.length;
}

/** Global server counters and the loaded transcript window must remain distinct. */
export function overviewCounts(detail: SessionDetail, localStats: SessionStats, summary?: SessionSummary) {
  const loadedItems = detail.messages.length;
  return {
    toolCalls: detail.stats?.toolCallCount ?? summary?.toolCallCount ?? localStats.toolCallCount,
    toolResults: detail.stats?.toolResultCount ?? summary?.toolResultCount ?? localStats.toolResultCount,
    loadedReasoning: detail.messages.filter((message) => message.role === 'reasoning').length,
    assistantReplies: assistantReplyCount(detail),
    loadedItems,
    totalItems: Math.max(detail.messagePage?.total ?? loadedItems, loadedItems),
    globalTools: Boolean(detail.stats || summary || !detail.messagePage?.hasMoreBefore),
  };
}
