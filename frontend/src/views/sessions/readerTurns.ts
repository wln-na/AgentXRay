import type { MessageContentPart, SessionMessage } from '@/api/types';
import { getTextContent, parseTimestampMs } from '@/lib/pure';
import { messageAnchorId, splitUserMessageContext } from './lib';
import type { ReaderSearchHit, ReaderTurn } from './readerTypes';

const CALL_TYPES = new Set(['toolCall', 'tool_use', 'function_call']);
const RESULT_TYPES = new Set(['tool_result', 'toolResult']);

export function isReaderToolCall(part: MessageContentPart): boolean {
  return CALL_TYPES.has(part.type);
}

function isQuestion(message: SessionMessage): boolean {
  if (message.role !== 'user' || message.injected) return false;
  const parts = message.content || [];
  if (parts.some((part) => RESULT_TYPES.has(part.type))) return false;
  const { input } = splitUserMessageContext(getTextContent(parts));
  return Boolean(input || parts.some((part) => /image|attachment/.test(part.type)));
}

export function readerSnippet(text: string, limit = 120): string {
  return text
    .replace(/```[\s\S]*?```/g, ' [代码] ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[#>*`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}

export function readerAnchorId(turn: ReaderTurn, message: SessionMessage): string | null {
  return turn.anchors?.get(message) || messageAnchorId(message);
}

function isContext(message: SessionMessage): boolean {
  return (
    message.injected === true ||
    ['system', 'developer'].includes(message.role) ||
    (message.role === 'user' &&
      !isQuestion(message) &&
      !(message.content || []).some((part) => RESULT_TYPES.has(part.type)))
  );
}

// Count from the tail so prepending a page does not rename existing records.
// Tool calls and results often share a source ID; timestamps alone are not unique either.
function recordAnchors(messages: SessionMessage[]): Map<SessionMessage, string> {
  const anchors = new Map<SessionMessage, string>();
  const counts = new Map<string, number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    const base = `reader-${messageAnchorId(message) || 'anonymous'}-${message.role}`;
    const count = counts.get(base) || 0;
    counts.set(base, count + 1);
    anchors.set(message, `${base}-${count}`);
  }
  return anchors;
}

/** Keep source order: timestamp ties and missing times are common in CLI logs. */
export function buildReaderTurns(messages: SessionMessage[], hasMoreBefore = false): ReaderTurn[] {
  const sourceAnchors = recordAnchors(messages);
  const groups: SessionMessage[][] = [];
  let current: SessionMessage[] = [];
  for (const message of messages) {
    if (isQuestion(message) && current.length) {
      // Context emitted immediately before a question belongs to that question.
      let boundary = current.length;
      while (boundary > 0 && isContext(current[boundary - 1])) boundary--;
      if (boundary > 0) groups.push(current.slice(0, boundary));
      current = current.slice(boundary);
    }
    current.push(message);
  }
  if (current.length) groups.push(current);

  return groups.map((records, index) => {
    const anchors = new Map<SessionMessage, string>();
    for (const record of records) {
      const anchor = sourceAnchors.get(record);
      if (anchor) anchors.set(record, anchor);
    }
    const question = records.find(isQuestion);
    let lastExecution = -1;
    for (let i = 0; i < records.length; i++) {
      const message = records[i];
      if (
        ['toolCall', 'toolResult', 'error'].includes(message.role) ||
        (message.content || []).some((part) => isReaderToolCall(part) || RESULT_TYPES.has(part.type))
      ) {
        lastExecution = i;
      }
    }

    let reply: SessionMessage | undefined;
    let replySource: SessionMessage | undefined;
    let processRemainder: SessionMessage | undefined;
    let replyIndex = -1;
    // Codex goal/queue work can append tools after a final answer without a new
    // user question. An explicit final phase is authoritative, so it must not
    // be hidden behind later execution records.
    for (let i = records.length - 1; i >= 0; i--) {
      const message = records[i];
      const phase =
        message.phase ||
        message.channel ||
        (typeof message.details === 'object' ? message.details?.phase || message.details?.channel : null);
      if (message.role !== 'assistant' || message.injected) continue;
      if (phase !== 'final_answer' && phase !== 'final') continue;
      if (!getTextContent(message.content || []).trim()) continue;
      replyIndex = i;
      break;
    }
    if (replyIndex < 0) {
      for (let i = records.length - 1; i >= Math.max(0, lastExecution); i--) {
        const message = records[i];
        const phase =
          message.phase ||
          message.channel ||
          (typeof message.details === 'object' ? message.details?.phase || message.details?.channel : null);
        if (message.role !== 'assistant' || message.injected || phase === 'commentary' || phase === 'analysis') {
          continue;
        }
        const parts = message.content || [];
        let lastCall = -1;
        parts.forEach((part, position) => {
          if (isReaderToolCall(part)) lastCall = position;
        });
        if (!getTextContent(parts.slice(lastCall + 1)).trim()) continue;
        replyIndex = i;
        break;
      }
    }
    if (replyIndex >= 0) {
      const message = records[replyIndex];
      const parts = message.content || [];
      let lastCall = -1;
      parts.forEach((part, position) => {
        if (isReaderToolCall(part)) lastCall = position;
      });
      const finalParts = parts.slice(lastCall + 1);
      replySource = message;
      reply = { ...message, content: finalParts, reasoning: null };
      anchors.set(reply, sourceAnchors.get(message) || `reader-reply-${index}`);
      if (lastCall >= 0) {
        processRemainder = {
          ...message,
          id: `${messageAnchorId(message) || `record-${index}-${replyIndex}`}:process`,
          content: parts.slice(0, lastCall + 1),
        };
        anchors.set(processRemainder, `${sourceAnchors.get(message)}:process`);
      }
    }

    const steps = records.flatMap((message) => {
      if (message === question) return [];
      if (message === replySource) {
        const extras: SessionMessage[] = processRemainder ? [processRemainder] : [];
        if (message.reasoning && !processRemainder) {
          const thinking: SessionMessage = {
            ...message,
            id: `${messageAnchorId(message)}:thinking`,
            role: 'reasoning',
            content: [{ type: 'text', text: message.reasoning }],
            reasoning: null,
          };
          anchors.set(thinking, `${sourceAnchors.get(message)}:thinking`);
          extras.push(thinking);
        }
        return extras;
      }
      return [message];
    });
    const toolCount = records.reduce(
      (count, message) =>
        count + (message.role === 'toolCall' ? 1 : (message.content || []).filter(isReaderToolCall).length),
      0
    );
    const errorCount = records.filter(
      (message) => message.isError || message.role === 'error' || (message.content || []).some((part) => part.is_error)
    ).length;
    const firstTime = parseTimestampMs(records[0].timestamp);
    const lastTime = parseTimestampMs(records[records.length - 1].timestamp);
    const key = `turn-${sourceAnchors.get(question || records[0])}`;
    return {
      key,
      question,
      reply,
      steps,
      messages: records,
      anchors,
      title: question ? readerSnippet(splitUserMessageContext(getTextContent(question.content)).input) : '前文接续',
      replyPreview: reply ? readerSnippet(getTextContent(reply.content)) : '',
      toolCount,
      errorCount,
      durationMs: firstTime !== null && lastTime !== null && lastTime >= firstTime ? lastTime - firstTime : null,
      partial: index === 0 && hasMoreBefore && !question,
    };
  });
}

/** Search the actual rendered pieces so a reasoning/result hit reveals that exact piece. */
export function searchReaderTurns(turns: ReaderTurn[], query: string): ReaderSearchHit[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  return turns.flatMap((turn) =>
    [turn.question, ...turn.steps, turn.reply].flatMap((message) => {
      if (!message) return [];
      const text = [
        getTextContent(message.content),
        message.reasoning,
        message.toolName,
        message.details ? JSON.stringify(message.details) : '',
        ...(message.content || [])
          .filter((part) => isReaderToolCall(part) || RESULT_TYPES.has(part.type))
          .map((part) => JSON.stringify(part)),
      ]
        .filter(Boolean)
        .join('\n');
      const at = text.toLocaleLowerCase().indexOf(needle);
      const messageId = readerAnchorId(turn, message);
      if (at < 0 || !messageId) return [];
      return [
        {
          messageId,
          turnKey: turn.key,
          preview: readerSnippet(text.slice(Math.max(0, at - 35), at + needle.length + 85)),
        },
      ];
    })
  );
}

export function readerTurnHasAnchor(turn: ReaderTurn, id: string): boolean {
  return (
    Array.from(turn.anchors?.values() || []).includes(id) ||
    turn.messages.some((message) => messageAnchorId(message) === id || message.toolCallId === id)
  );
}
