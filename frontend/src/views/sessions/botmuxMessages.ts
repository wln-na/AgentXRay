import type { SessionMessage } from '@/api/types';
import { getTextContent } from '@/lib/pure';
import { type BotmuxSend, parseBotmuxSend } from './botmuxSend';
import { splitUserMessageContext } from './lib';
import { isReaderToolCall, readerAnchorId } from './readerTurns';
import type { ReaderTurn } from './readerTypes';

type Status = '已送达' | '已提交' | '发送状态未知' | '发送失败' | '发送中';
type Fields = Record<string, unknown>;
interface Receipt {
  status: Status;
  id: string;
  source: string;
}
export interface BotmuxMessage extends BotmuxSend {
  status: Status;
  timestamp: string | null;
  evidence: { anchor: string; label: string }[];
  step: number;
}
export interface BotmuxTurn {
  items: BotmuxMessage[];
  forwarded?: BotmuxMessage;
  wrapped: boolean;
  ambiguous: boolean;
}

function fields(value: unknown): Fields {
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      value = JSON.parse(value);
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
}

function receipt(value: unknown, source: string, error = false): Receipt {
  const data = fields(value);
  const states = [data.deliveryStatus, data.delivery_status, data.status].map((value) =>
    typeof value === 'string' ? value.trim().toLowerCase() : ''
  );
  const failed = error || data.success === false || states.some((s) => ['error', 'failed', 'rejected'].includes(s));
  const delivered = states.includes('delivered') || data.delivered === true;
  const accepted = data.success === true || states.some((s) => ['submitted', 'accepted', 'sent', 'queued'].includes(s));
  const pending = states.includes('sending') || states.includes('pending');
  const messageId = data.messageId ?? data.message_id;
  let status: Status = '发送状态未知';
  if (failed) status = delivered || accepted || pending ? '发送状态未知' : '发送失败';
  else if (delivered) status = data.delivered === false || pending ? '发送状态未知' : '已送达';
  else if (accepted) status = '已提交';
  else if (pending) status = '发送中';
  return { status, id: typeof messageId === 'string' ? messageId.trim() : '', source };
}

function commandOf(args: unknown): string {
  const data = fields(args);
  const command = data.command ?? data.cmd;
  if (
    Array.isArray(command) &&
    command.length === 3 &&
    /^(?:\/[^\s]+\/)?(?:ba|z)?sh$/.test(command[0]) &&
    ['-c', '-lc'].includes(command[1])
  ) {
    return typeof command[2] === 'string' ? command[2] : '';
  }
  return typeof command === 'string' ? command : typeof args === 'string' ? args : '';
}

/** Associate by explicit identifiers only. No positional pairing and no text similarity. */
export function botmuxMessages(turns: ReaderTurn[]): Map<ReaderTurn, BotmuxTurn> {
  const output = new Map<ReaderTurn, BotmuxTurn>();
  const receipts = new Map<string, (() => Receipt)[]>();
  const seen = new Map<string, BotmuxMessage>();
  let transcript = false;
  for (const turn of turns) {
    for (const msg of turn.steps) {
      const append = (id: string | null | undefined, item: () => Receipt) => {
        if (!id) return;
        const items = receipts.get(id) || [];
        items.push(item);
        receipts.set(id, items);
      };
      if (msg.role === 'toolResult') {
        append(msg.toolCallId, () => {
          const text = getTextContent(msg.content).trim();
          const details = fields(msg.details);
          return receipt(text || details.stdout || details, readerAnchorId(turn, msg) || '', msg.isError);
        });
      } else {
        for (const part of msg.content || []) {
          if (part.type === 'tool_result' || part.type === 'toolResult') {
            append(part.tool_use_id || part.id, () =>
              receipt(part.content ?? part.text, readerAnchorId(turn, msg) || '', part.is_error)
            );
          }
        }
      }
    }
  }
  for (const turn of turns) {
    const text = turn.question ? getTextContent(turn.question.content) : '';
    const maybeWrapper = /<\/?botmux_routing\b/i;
    const routing = [turn.question, ...turn.steps]
      .flatMap((msg) => {
        if (!msg || !(msg.role === 'user' || msg.role === 'system' || msg.injected)) return [];
        const raw = getTextContent(msg.content);
        return maybeWrapper.test(raw) ? splitUserMessageContext(raw).contexts.map((entry) => entry.text) : [];
      })
      .join('\n')
      .match(/<botmux_routing\b[^>]*>([\s\S]*?)<\/botmux_routing>/i);
    if (routing) transcript = /replyDelivery["']?\s*[:=]\s*["']?transcript\b/i.test(routing[1]);
    const info: BotmuxTurn = {
      items: [],
      wrapped: Boolean(routing),
      ambiguous: maybeWrapper.test(text) && !routing && splitUserMessageContext(text).input === text,
    };
    const register = (send: BotmuxSend, id: string, step: number, source: SessionMessage, results: Receipt[]) => {
      const anchor = readerAnchorId(turn, source) || '';
      const evidence = [
        { anchor, label: step < 0 ? '生成记录' : '发送调用' },
        ...results.filter((r) => r.source && r.source !== anchor).map((r) => ({ anchor: r.source, label: '回执' })),
      ];
      const ids = new Set(results.map((r) => r.id).filter(Boolean));
      const states = new Set(results.map((r) => r.status));
      const status = states.size === 1 && ids.size <= 1 ? results[0].status : '发送状态未知';
      const keys = id ? [`call:${id}`] : [];
      if (ids.size === 1 && status !== '发送失败') keys.push(`message:${results.find((r) => r.id)?.id}`);
      const prior = keys.map((key) => seen.get(key)).find(Boolean);
      if (prior) {
        prior.evidence.push(...evidence);
        if (results.length && prior.status !== status) {
          prior.status = [prior.status, status].every((s) => ['已提交', '已送达'].includes(s))
            ? '已送达'
            : '发送状态未知';
        }
        for (const key of keys) seen.set(key, prior);
        return prior;
      }
      const item = { ...send, status, timestamp: source.timestamp, evidence, step };
      for (const key of keys) seen.set(key, item);
      info.items.push(item);
      return item;
    };
    turn.steps.forEach((msg, step) => {
      if (msg.role !== 'assistant' && msg.role !== 'toolCall') return;
      const add = (name: string | undefined | null, args: unknown, id?: string | null) => {
        if (
          !name ||
          !/^(bash|shell|exec|exec_command|local_shell_call|run_terminal_cmd|run_shell_command)$/i.test(name)
        )
          return;
        const send = parseBotmuxSend(commandOf(args));
        if (!send) return;
        const results = id ? receipts.get(id)?.map((read) => read()) || [] : [];
        if (!results.length && (msg.isError || ['running', 'in_progress'].includes(String(msg.status)))) {
          results.push(receipt(msg.isError ? {} : { status: 'sending' }, '', msg.isError));
        }
        register(send, id || '', step, msg, results);
      };
      const parts = (msg.content || []).filter(isReaderToolCall);
      if (msg.role === 'toolCall' && !parts.length) add(msg.toolName, msg.details, msg.toolCallId);
      for (const part of parts) add(part.name, part.arguments ?? part.input, part.id);
    });
    const meta = fields(fields(turn.reply?.details).botmux);
    if (
      turn.reply &&
      (meta.forwarded === true ||
        (transcript && !info.items.some((item) => item.kind === '最终回复' && item.target === '当前会话')))
    ) {
      const id = typeof meta.toolCallId === 'string' ? meta.toolCallId : '';
      const results =
        id && receipts.has(id)
          ? receipts.get(id)?.map((read) => read()) || []
          : Object.keys(meta).length
            ? [receipt(meta, '')]
            : [];
      info.forwarded = register(
        { kind: '最终回复', target: '自动转发', body: '', media: '' },
        id,
        -1,
        turn.reply,
        results
      );
    }
    if (info.items.length || info.forwarded || info.wrapped || info.ambiguous) output.set(turn, info);
  }
  return output;
}
