import type { SessionMessage } from '@/api/types';
import { parseTimestampMs, parseToolArguments } from '@/lib/pure';
import { isReaderToolCall, readerAnchorId } from './readerTurns';
import type { ReaderTurn } from './readerTypes';

export const SIGNAL_LIMITS = { repeated: 3, failed: 2, compact: 2, window: 300_000, silent: 300_000 };
export interface TaskSignal {
  kind: 'repeated' | 'failed' | 'compact' | 'silent';
  label: string;
  count: number;
  start: number | null;
  end: number | null;
  anchor: string;
}

interface Call {
  id: string | null;
  name: string;
  args: unknown;
}

function callsOf(message: SessionMessage): Call[] {
  if (message.role === 'toolCall') {
    return [{ id: message.toolCallId || message.id, name: message.toolName || '', args: message.details }];
  }
  return (message.content || []).filter(isReaderToolCall).map((part) => ({
    id: part.id ?? null,
    name: part.name || '',
    args: part.arguments ?? part.input,
  }));
}

// Comparison keys stay local. Neither command arguments nor output enter an alert.
function signature(call: Call): string | null {
  const args = typeof call.args === 'string' ? (parseToolArguments(call.args).object ?? call.args) : call.args;
  if (
    !call.name ||
    args == null ||
    /^(?:wait(?:_agent)?|poll|askuserquestion|request_user_input|todowrite|update_plan|taskoutput)$/i.test(call.name)
  )
    return null;
  if (typeof args === 'object' && 'command' in args && /^(?:sleep|watch)\b/.test(String(args.command).trim()))
    return null;
  return JSON.stringify([call.name, args], (_key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key]])
    );
  });
}

export function taskSignals(turns: ReaderTurn[]): TaskSignal[] {
  const alerts: TaskSignal[] = [];
  const starts: number[] = [];
  const completions: number[] = [];
  const seenStarts = new Set<string>();
  let compact: TaskSignal | undefined;
  for (const turn of turns) {
    const calls: {
      key: string | null;
      anchor: string;
      at: number | null;
      failed?: boolean;
      result?: string;
      ended?: number | null;
    }[] = [];
    const byId = new Map<string, (typeof calls)[number]>();
    for (const message of turn.messages) {
      const anchor = readerAnchorId(turn, message);
      if (!anchor) continue;
      const at = parseTimestampMs(message.timestamp);
      if (message.compactionPhase === 'start' && at !== null) {
        const key = message.id || String(at);
        if (seenStarts.has(key)) continue;
        seenStarts.add(key);
        while (starts.length && (at - starts[0] > SIGNAL_LIMITS.window || at < starts[0])) starts.shift();
        starts.push(at);
        while (completions.length && completions[0] < starts[0]) completions.shift();
        if (starts.length === 1) compact = undefined;
        if (starts.length >= SIGNAL_LIMITS.compact) {
          if (!compact || compact.start !== starts[0]) {
            compact = { kind: 'compact', label: '', count: 0, start: starts[0], end: at, anchor };
            alerts.push(compact);
          }
          compact.end = at;
          compact.anchor = anchor;
          compact.count = starts.length;
          compact.label = `压缩开始 ${starts.length} 次 · 完成记录 ${completions.length} 条`;
        }
      } else if (message.compactionPhase === 'complete' && at !== null && starts.length) {
        completions.push(at);
        if (compact && compact.start !== null && at - compact.start <= SIGNAL_LIMITS.window) {
          compact.label = `压缩开始 ${compact.count} 次 · 完成记录 ${completions.length} 条`;
          compact.end = at;
          compact.anchor = anchor;
        }
      }
      for (const call of callsOf(message)) {
        if (call.id && byId.has(call.id)) continue;
        const entry = { key: signature(call), anchor, at };
        calls.push(entry);
        if (call.id) byId.set(call.id, entry);
      }
      if (message.role === 'toolResult') {
        const entry = byId.get(message.toolCallId || message.id);
        if (entry && !entry.result) {
          entry.failed = message.isError || message.content?.some((part) => part.is_error);
          entry.result = anchor;
          entry.ended = at;
        }
      }
    }
    // Pair by ID first, then count in invocation order: parallel tools can finish out of order.
    for (const kind of ['repeated', 'failed'] as const) {
      let run = 0;
      for (const [i, call] of calls.entries()) {
        if (!call.key || (kind === 'failed' && !call.failed)) {
          run = 0;
          continue;
        }
        run = call.key === calls[i - 1]?.key ? run + 1 : 1;
        if (run < SIGNAL_LIMITS[kind]) continue;
        const signal = {
          kind,
          label: kind === 'failed' ? `同一动作连续失败 ${run} 次` : `连续相同调用 ${run} 次`,
          count: run,
          start: calls[i - run + 1].at,
          end: kind === 'failed' ? (call.ended ?? call.at) : call.at,
          anchor: kind === 'failed' ? call.result || call.anchor : call.anchor,
        };
        if (run === SIGNAL_LIMITS[kind]) alerts.push(signal);
        else alerts[alerts.length - 1] = signal;
      }
    }
  }
  return alerts;
}

/** Only warn about an unfinished action observed during a continuous live connection.
 * Opening an old transcript is not evidence that its worker is still running. */
export function silenceSignal(turn: ReaderTurn | undefined, liveSince: number | null, now: number): TaskSignal | null {
  const last = turn?.messages.at(-1);
  if (!turn || !last || liveSince === null || last.isError || last.waitingForUser || last.phase === 'final_answer')
    return null;
  const start = parseTimestampMs(last.timestamp);
  const anchor = readerAnchorId(turn, last);
  if (start === null || start < liveSince || now - start < SIGNAL_LIMITS.silent || !anchor) return null;
  if (last.compactionPhase !== 'start' && !callsOf(last).some(signature)) return null;
  return {
    kind: 'silent',
    label: `最近 ${Math.floor((now - start) / 60_000)} 分钟无新记录`,
    count: 1,
    start,
    end: now,
    anchor,
  };
}
