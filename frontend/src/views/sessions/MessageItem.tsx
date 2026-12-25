// Single-message renderers (user/assistant/reasoning/toolCall/toolResult) —
// ported from legacy renderMessage/renderToolCall/renderToolResult/renderGraphLane.
// Collapses are native <details> so DOM-driven jumps (legacy parity) can expand them.

import { Loader2, Volume2 } from 'lucide-react';
import { createContext, memo, useCallback, useContext, useEffect, useState } from 'react';
import type { MessageContentPart, Platform, SessionMessage } from '@/api/types';
import { DshDiffView } from '@/components/DshDiffView';
import { Markdown } from '@/components/Markdown';
import { ToolCallViewer } from '@/components/ToolCallViewer';
import { formatDurationCompact, getTextContent } from '@/lib/pure';
import { cn } from '@/lib/utils';
import { getSpeakPhase, speakMessage, subscribeSpeakPhase } from '@/lib/voice';
import { useAppStore } from '@/store';
import { ContextPanel } from './ContextPanel';
import type { TimingMeta } from './lib';
import { formatDate, formatNumber, messageAnchorId, splitUserMessageContext, truncateId } from './lib';

/** 逐条时间只显示「时:分:秒」；完整日期在 tooltip 与日期分隔线里。 */
export function formatClockTime(timestamp: string | null): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
/** scrollToMessage from SessionsView: expands pagination + clears filter + flashes. */
export const MessageActionsContext = createContext<{ scrollToMessage: (id: string) => void }>({
  scrollToMessage: () => {},
});

function DurationBadge({
  ms,
  warnAt,
  dangerAt,
  prefix,
  title,
}: {
  ms: number | null;
  warnAt: number;
  dangerAt: number;
  prefix: string;
  title?: string;
}) {
  if (!Number.isFinite(ms as number)) return null;
  const v = ms as number;
  return (
    <span
      title={title}
      className={cn(
        'rounded border px-1 py-px text-[10px]',
        v >= dangerAt
          ? 'border-destructive/50 text-destructive'
          : v >= warnAt
            ? 'border-yellow-600/50 text-yellow-500'
            : 'border-border text-muted-foreground'
      )}
    >
      {prefix}
      {formatDurationCompact(v)}
    </span>
  );
}

/**
 * 逐条朗读按钮。只在语音总开关打开时出现：默认静音的用户看不到任何多余图标。
 * 播放中显示 spinner，再次点击即停止（voice.ts 是单槽播放，新的一句会顶掉旧的）。
 */
const SpeakButton = memo(function SpeakButton({ text }: { text: string }) {
  const voiceEnabled = useAppStore((s) => s.voiceEnabled);
  const voiceName = useAppStore((s) => s.voiceName);
  const voiceRate = useAppStore((s) => s.voiceRate);
  const voicePitch = useAppStore((s) => s.voicePitch);
  const voiceFallbackPolicy = useAppStore((s) => s.voiceFallbackPolicy);
  const [phase, setPhase] = useState(() => getSpeakPhase());
  const [owner, setOwner] = useState(false);

  useEffect(() => subscribeSpeakPhase(setPhase), []);
  // The phase is module-global (one audio slot for the whole page), so this
  // button only shows the "speaking" spinner when it started the current clip.
  useEffect(() => {
    if (phase === 'idle' || phase === 'failed') setOwner(false);
  }, [phase]);

  const onClick = useCallback(() => {
    if (owner) {
      void import('@/lib/voice').then((mod) => mod.stopSpeaking());
      setOwner(false);
      return;
    }
    setOwner(true);
    void speakMessage(text, {
      voice: voiceName,
      rate: voiceRate,
      pitch: voicePitch,
      fallbackPolicy: voiceFallbackPolicy,
    });
  }, [owner, text, voiceName, voiceRate, voicePitch, voiceFallbackPolicy]);

  if (!voiceEnabled || !text.trim()) return null;
  const busy = owner && (phase === 'loading' || phase === 'playing');
  return (
    <button
      type="button"
      title={busy ? '停止朗读' : '朗读这条消息'}
      aria-label={busy ? '停止朗读' : '朗读这条消息'}
      data-testid="message-speak"
      onClick={onClick}
      className={cn(
        'inline-flex h-5 w-5 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground',
        busy && 'text-primary'
      )}
    >
      {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Volume2 className="h-3 w-3" />}
    </button>
  );
});

function MessageHead({
  role,
  meta,
  timestamp,
  timing,
  withToolDuration,
  speakText,
}: {
  role: React.ReactNode;
  meta?: React.ReactNode;
  timestamp: string | null;
  timing: TimingMeta | undefined;
  withToolDuration?: boolean;
  /** When set, a speaker button renders in the header. */
  speakText?: string;
}) {
  const deltaMs = timing?.deltaMs ?? null;
  const toolMs = timing?.toolDurationMs ?? null;
  return (
    <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
      <div className="flex items-center gap-2">
        {role}
        {meta}
      </div>
      <div className="flex items-center gap-1.5 text-muted-foreground">
        {speakText ? <SpeakButton text={speakText} /> : null}
        {timestamp ? (
          <span title={formatDate(timestamp)} className="tabular-nums">
            {formatClockTime(timestamp)}
          </span>
        ) : null}
        {/* tool duration ≥200ms on toolResults; delta ≥5s on everything (legacy badges) */}
        {withToolDuration && toolMs !== null && toolMs >= 200 ? (
          <DurationBadge ms={toolMs} warnAt={10000} dangerAt={60000} prefix="⏱ " title="Tool execution time" />
        ) : null}
        {deltaMs !== null && deltaMs >= 5000 ? (
          <DurationBadge ms={deltaMs} warnAt={30000} dangerAt={120000} prefix="+" />
        ) : null}
      </div>
    </div>
  );
}

function Collapse({
  anchorId,
  header,
  error,
  children,
  expanded = false,
}: {
  anchorId: string;
  header: React.ReactNode;
  error?: boolean;
  children: React.ReactNode;
  expanded?: boolean;
}) {
  if (expanded) return <div className="my-2 space-y-2">{children}</div>;
  return (
    <details
      data-link-id={anchorId}
      className={cn(
        'group my-1.5 rounded-xl border',
        error ? 'border-destructive/30 bg-destructive/[0.04]' : 'border-border/60 bg-secondary/50'
      )}
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-xs [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 items-center gap-1.5 truncate">{header}</span>
        <span className="shrink-0 text-[10px] text-muted-foreground transition-transform group-open:rotate-90">▶</span>
      </summary>
      <div className="border-t border-border/50 px-3 py-2.5">{children}</div>
    </details>
  );
}

const PRE_CLASS = 'overflow-x-auto whitespace-pre-wrap break-words rounded bg-muted/60 p-2 font-mono text-[11px]';

/** Some imported logs retain their adapter's embedded tool type. */
export function isEmbeddedToolPart(part: MessageContentPart): boolean {
  return part.type === 'toolCall' || part.type === 'tool_use' || part.type === 'function_call';
}

/** Embedded toolCall content part (OpenClaw/omp assistant messages). */
// memo: the 5s session poll re-renders the list even when nothing changed; the
// message/part objects keep identity under TanStack Query structural sharing,
// so memo turns those polls into no-ops for each tool-call subtree.
export const ToolCallPart = memo(function ToolCallPart({
  part,
  expanded = false,
}: {
  part: MessageContentPart;
  expanded?: boolean;
}) {
  const { scrollToMessage } = useContext(MessageActionsContext);
  const rawArguments = part.arguments ?? part.input;
  const hasArguments = rawArguments !== null && rawArguments !== undefined;
  const args = (hasArguments ? rawArguments : {}) as Record<string, unknown>;
  const summary = typeof part.summary === 'string' ? part.summary : '';
  const path = typeof part.path === 'string' ? part.path : '';
  const content = typeof part.content === 'string' ? part.content : '';
  const status = part.status === null || part.status === undefined ? '' : String(part.status);
  const command = typeof args.command === 'string' ? args.command.toLowerCase() : '';
  const isSpawn = part.name === 'sessions_spawn' && !!args.agentId;
  const isDelegate = part.name === 'delegate_task';
  const isExecSpawn = part.name === 'exec' && (command.includes('codex ') || command.includes('claude '));
  const taskPreview =
    typeof (args.task ?? args.prompt) === 'string' ? String(args.task ?? args.prompt).slice(0, 80) : '';

  return (
    <>
      <Collapse
        anchorId={part.id || ''}
        expanded={expanded}
        header={
          <>
            <span>🔧 {part.name || 'tool'}</span>
            {isSpawn || isDelegate || isExecSpawn ? (
              <span className="rounded bg-[#f0883e]/20 px-1 py-px text-[9px] font-semibold text-[#f0883e]">SPAWN</span>
            ) : null}
            <span className="text-muted-foreground">{truncateId(part.id || '')}</span>
          </>
        }
      >
        <div className="space-y-1.5">
          {summary ? (
            <div className="text-[11px]">
              <span className="text-muted-foreground">操作摘要：</span>
              {summary}
            </div>
          ) : null}
          {path ? (
            <div className="break-all font-mono text-[11px]">
              <span className="font-sans text-muted-foreground">本地路径：</span>
              {path}
            </div>
          ) : null}
          {status ? (
            <div className="text-[11px]">
              <span className="text-muted-foreground">状态：</span>
              {status}
            </div>
          ) : null}
          {hasArguments ? <ToolCallViewer args={rawArguments} /> : null}
          {content ? <pre className={PRE_CLASS}>{content}</pre> : null}
          {!hasArguments && !summary && !path && !content && !status ? (
            <div className="text-[11px] text-muted-foreground">源会话未记录该工具调用的详细内容。</div>
          ) : null}
        </div>
      </Collapse>
      {(isExecSpawn || isDelegate) && part.id ? (
        <button
          type="button"
          onClick={() => scrollToMessage(part.id || '')}
          className="mb-1 block rounded border border-[#f0883e]/40 px-2 py-1 text-left text-[11px] text-[#f0883e] hover:bg-[#f0883e]/10"
        >
          {isExecSpawn
            ? `📋 查看 ${command.includes('codex') ? 'Codex' : 'Claude Code'} 执行输出 ↓`
            : `🔗 Sub-agent delegated${taskPreview ? ` — ${taskPreview}…` : ''}`}
        </button>
      ) : null}
      {isSpawn ? (
        <div className="mb-1 rounded border border-[#f0883e]/40 px-2 py-1 text-[11px] text-[#f0883e]">
          🔗 子 Agent: <strong>{String(args.agentId)}</strong>
          {taskPreview ? <span className="ml-1 text-muted-foreground">{taskPreview}…</span> : null}
        </div>
      ) : null}
    </>
  );
});

function ToolResultBlock({ message, expanded = false }: { message: SessionMessage; expanded?: boolean }) {
  const text = getTextContent(message.content);
  const lines = text.split('\n');
  const truncated = lines.length > 500;
  const details: string[] = [];
  if (typeof message.details === 'object' && message.details?.status) details.push(`status=${message.details.status}`);
  if (typeof message.details === 'object' && typeof message.details?.durationMs === 'number')
    details.push(`duration=${message.details.durationMs}ms`);
  if (typeof message.details === 'object' && typeof message.details?.exitCode === 'number')
    details.push(`exit=${message.details.exitCode}`);
  return (
    <Collapse
      anchorId={message.toolCallId || message.id}
      expanded={expanded}
      error={message.isError}
      header={
        <>
          <span>
            {message.isError ? '❌' : '✅'} {message.toolName || 'tool result'}
          </span>
          <span className="text-muted-foreground">{details.join(' · ')}</span>
        </>
      }
    >
      {message.details ? (
        <div className="mb-1 text-[10px] text-muted-foreground">
          {details.join(' · ') || JSON.stringify(message.details)}
        </div>
      ) : null}
      {truncated ? (
        <details className="group/full">
          <summary className="cursor-pointer list-none [&::-webkit-details-marker]:hidden">
            <pre className={cn(PRE_CLASS, 'group-open/full:hidden')}>{lines.slice(0, 500).join('\n')}</pre>
            <span className="text-[11px] text-primary underline underline-offset-2">
              <span className="group-open/full:hidden">Show all ({lines.length} lines)</span>
              <span className="hidden group-open/full:inline">Show preview</span>
            </span>
          </summary>
          <pre className={PRE_CLASS}>{text}</pre>
        </details>
      ) : (
        <pre className={PRE_CLASS}>{text}</pre>
      )}
      {Array.isArray((message.details as { diffs?: unknown[] } | null)?.diffs) ? (
        <DshDiffView diffs={(message.details as { diffs?: import('@/components/DshDiffView').DshDiff[] }).diffs} />
      ) : null}
    </Collapse>
  );
}

/** Imported records can carry images, embedded results or adapter-specific parts. */
function RemainingContent({ message }: { message: SessionMessage }) {
  const parts = (message.content || []).filter((part) => part.type !== 'text' && !isEmbeddedToolPart(part));
  if (!parts.length) return null;
  return (
    <div className="mt-2 space-y-2">
      {parts.map((part, index) => (
        <section key={part.id || index}>
          <div className="mb-1 text-[10px] text-muted-foreground">原始内容 · {part.type}</div>
          <pre className={PRE_CLASS}>{JSON.stringify(part, null, 2)}</pre>
        </section>
      ))}
    </div>
  );
}

/** Timeline dot + trunk to the left of each row (legacy graph lane). */
// memo: one lane per row and it only depends on the message; skips poll re-renders.
export const GraphLane = memo(function GraphLane({ message }: { message: SessionMessage }) {
  const tip =
    message.role === 'toolResult'
      ? `${message.isError ? '❌' : '✅'} ${message.toolName || 'tool'} · ${formatDate(message.timestamp)}`
      : message.role === 'toolCall'
        ? `🔧 ${message.toolName || 'tool'} · ${formatDate(message.timestamp)}`
        : `${message.role} · ${formatDate(message.timestamp)}`;
  const cls =
    message.role === 'toolResult'
      ? message.isError
        ? 'bg-destructive'
        : 'bg-muted-foreground'
      : message.role === 'user'
        ? 'bg-[hsl(var(--user))]'
        : 'bg-[hsl(var(--assistant))]';
  return (
    <div className="relative flex w-4 shrink-0 justify-center">
      <div className="absolute inset-y-0 w-px bg-border/70" />
      <span title={tip} className={cn('relative mt-3 h-2.5 w-2.5 rounded-full ring-2 ring-card', cls)} />
    </div>
  );
});

// memo: messages are immutable objects from the query cache (structural sharing
// preserves identity across the 5s poll), so unchanged bubbles skip re-rendering
// their whole subtree — including the expensive markdown/tool-call trees.
export const MessageBubble = memo(function MessageBubble({
  message,
  timing,
  showEmbeddedToolCalls = true,
  contextEnabled = false,
  contextPlatform,
  contextSessionId,
  contextDir,
  domId,
  showReasoning = true,
  expandedDetails = false,
  revealKey,
}: {
  message: SessionMessage;
  timing: TimingMeta | undefined;
  showEmbeddedToolCalls?: boolean;
  showReasoning?: boolean;
  /** Reader rows own unique anchors when derived records share a source id. */
  domId?: string;
  /** The reader already supplies the two disclosure levels. */
  expandedDetails?: boolean;
  revealKey?: string;
  /** When true, user messages show a "reconstructed context" panel */
  contextEnabled?: boolean;
  contextPlatform?: Platform;
  contextSessionId?: string;
  contextDir?: string;
}) {
  const text = getTextContent(message.content);
  const anchor = messageAnchorId(message) || '';
  // WHY lazy mount: the "完整上下文（重建）" fold below is closed by default, but
  // React mounts <details> children regardless of `open`. That made every user
  // turn fetch a full /context snapshot on session open (N requests / tens of
  // MB, each re-parsing the session log on the server). Track the fold's real
  // open state and only mount ContextPanel once it is opened.
  const [ctxOpen, setCtxOpen] = useState(false);
  const [inputExpanded, setInputExpanded] = useState(Boolean(revealKey));
  useEffect(() => {
    if (revealKey) setInputExpanded(true);
  }, [revealKey]);

  if (message.role === 'user') {
    const { input, contexts } = splitUserMessageContext(text);
    const longInput = input.length > 1400;
    const preview = longInput && !inputExpanded ? `${input.slice(0, 1400)}…` : input;
    return (
      <article
        id={domId ?? `message-${anchor}`}
        className="ml-auto w-fit min-w-0 max-w-full rounded-2xl rounded-tr-sm bg-primary/[0.06] px-4 py-3 sm:max-w-[90%]"
      >
        <MessageHead
          role={<span className="font-semibold text-primary">User</span>}
          timestamp={message.timestamp}
          timing={timing}
          speakText={input}
        />
        {preview ? (
          <>
            <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">
              用户实际输入
            </div>
            <Markdown text={preview} />
            {longInput ? (
              <button
                type="button"
                aria-expanded={inputExpanded}
                onClick={() => setInputExpanded((value) => !value)}
                className="mt-2 text-xs text-primary underline underline-offset-2"
              >
                {inputExpanded ? '收起长输入' : `展开完整输入（${input.length} 字）`}
              </button>
            ) : null}
          </>
        ) : (
          <div className="text-[11px] font-semibold text-muted-foreground">仅记录附带上下文</div>
        )}
        {contexts.length ? (
          <details
            key={revealKey ?? 'context'}
            open={Boolean(revealKey)}
            className="mt-2 rounded border border-border/70 bg-background/50 px-2 py-1.5"
          >
            <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground">
              附带上下文 · {contexts.length} 组
            </summary>
            <div className="mt-2 space-y-2">
              {contexts.map((context, index) => (
                <section
                  key={`${context.label}:${index}`}
                  className="rounded border border-border/60 bg-secondary/30 p-2"
                >
                  <div className="mb-1 text-[10px] font-semibold text-muted-foreground">{context.label}</div>
                  <pre className={PRE_CLASS}>{context.text}</pre>
                </section>
              ))}
            </div>
          </details>
        ) : null}
        <RemainingContent message={message} />
        {(message.content || []).filter(isEmbeddedToolPart).map((part, index) => (
          <ToolCallPart key={part.id || index} part={part} expanded={expandedDetails} />
        ))}
        {contextEnabled && contextPlatform && contextSessionId ? (
          <details
            className="mt-2 rounded border border-[#9BBBF4]/40 bg-[#9BBBF4]/5 px-2 py-1.5"
            // A programmatic `details.open = true` (revealAndFlash in SessionsView
            // walks ancestors of the jumped-to anchor and sets .open) fires the
            // native `toggle` event too, so the panel also lazy-loads on jumps.
            onToggle={(event) => setCtxOpen(event.currentTarget.open)}
          >
            <summary className="cursor-pointer text-[11px] font-medium text-[#5B7FC9]">完整上下文（重建）</summary>
            <div className="mt-2">
              {ctxOpen ? (
                <ContextPanel
                  platform={contextPlatform}
                  sessionId={contextSessionId}
                  messageId={message.id || undefined}
                  dir={contextDir}
                />
              ) : null}
            </div>
          </details>
        ) : null}
      </article>
    );
  }

  if (message.role === 'reasoning') {
    if (!text.trim()) return null;
    return (
      <article
        id={domId ?? `message-${anchor}`}
        className="rounded-lg border border-border/60 bg-card/60 p-4 opacity-80"
      >
        <MessageHead
          role={<span className="font-semibold text-muted-foreground">Reasoning</span>}
          timestamp={message.timestamp}
          timing={timing}
        />
        <Markdown text={text} />
      </article>
    );
  }

  if (message.role === 'toolCall') {
    return (
      <article
        id={domId ?? `message-${anchor}`}
        className="rounded-lg border border-border/70 bg-card p-4 shadow-soft-sm"
      >
        <MessageHead
          role={<span className="font-semibold">Tool Call</span>}
          meta={<span className="text-muted-foreground">{message.toolName || 'tool'}</span>}
          timestamp={message.timestamp}
          timing={timing}
        />
        <Collapse
          anchorId={message.toolCallId || ''}
          expanded={expandedDetails}
          header={
            <>
              <span>🔧 {message.toolName || 'tool'}</span>
              <span className="text-muted-foreground">{truncateId(message.toolCallId || '')}</span>
            </>
          }
        >
          <ToolCallViewer args={message.details} />
          {text ? <pre className={PRE_CLASS}>{text}</pre> : null}
          <RemainingContent message={message} />
        </Collapse>
      </article>
    );
  }

  if (message.role === 'assistant') {
    const toolCalls = (message.content || []).filter(isEmbeddedToolPart);
    return (
      <article id={domId ?? `message-${anchor}`} className="min-w-0 py-2 [&_.markdown]:leading-7">
        <MessageHead
          role={<span className="font-semibold text-assistant">Assistant</span>}
          meta={
            <>
              <span className="text-muted-foreground">{message.model || 'model not recorded'}</span>
              {message.usage?.totalTokens ? (
                <span className="rounded border border-border px-1 py-px text-[10px] text-muted-foreground">
                  {formatNumber(message.usage.totalTokens)} tokens
                </span>
              ) : null}
            </>
          }
          timestamp={message.timestamp}
          timing={timing}
          speakText={text}
        />
        {showReasoning && message.reasoning ? (
          expandedDetails ? (
            <Markdown text={message.reasoning} className="mb-3 text-muted-foreground" />
          ) : (
            <details className="mb-1 rounded border border-border/60 bg-secondary/30 px-2 py-1 text-xs">
              <summary className="cursor-pointer text-muted-foreground">💭 Reasoning</summary>
              <Markdown text={message.reasoning} />
            </details>
          )
        ) : null}
        {text ? <Markdown text={text} /> : null}
        <RemainingContent message={message} />
        {showEmbeddedToolCalls
          ? toolCalls.map((part, i) => <ToolCallPart key={part.id || i} part={part} expanded={expandedDetails} />)
          : null}
      </article>
    );
  }

  // Session-level failures (quota, auth, interrupted turn) arrive as `error`
  // records with no tool involved. Without this branch they fall through to the
  // toolResult renderer below and get labelled "Tool Error / tool result".
  if (message.role === 'error') {
    const labels: string[] = [];
    if (typeof message.details === 'object' && message.details?.errorType)
      labels.push(String(message.details.errorType));
    if (typeof message.details === 'object' && message.details?.errorCode)
      labels.push(String(message.details.errorCode));
    if (typeof message.details === 'object' && typeof message.details?.statusCode === 'number')
      labels.push(`HTTP ${message.details.statusCode}`);
    return (
      <article
        id={domId ?? `message-${anchor}`}
        className="rounded-lg border border-destructive/30 bg-destructive/[0.05] p-4 shadow-soft-sm"
      >
        <MessageHead
          role={<span className="font-semibold text-destructive">Error</span>}
          meta={labels.length ? <span className="text-muted-foreground">{labels.join(' · ')}</span> : null}
          timestamp={message.timestamp}
          timing={timing}
        />
        <pre className={PRE_CLASS}>{text}</pre>
        {message.details ? <pre className={PRE_CLASS}>{JSON.stringify(message.details, null, 2)}</pre> : null}
        <RemainingContent message={message} />
      </article>
    );
  }

  if (message.role !== 'toolResult') {
    return (
      <article id={domId ?? `message-${anchor}`} className="min-w-0 py-2">
        <MessageHead
          role={
            <span className="font-semibold text-muted-foreground">
              {message.role === 'developer' ? '系统上下文' : message.role}
            </span>
          }
          timestamp={message.timestamp}
          timing={timing}
        />
        {text ? <Markdown text={text} /> : null}
        <RemainingContent message={message} />
        {message.details ? <pre className={PRE_CLASS}>{JSON.stringify(message.details, null, 2)}</pre> : null}
      </article>
    );
  }

  // toolResult (and anything else that reaches here)
  return (
    <article
      id={domId ?? `tool-result-${message.toolCallId || anchor}`}
      className={cn(
        'rounded-lg border p-4 shadow-soft-sm',
        message.isError ? 'border-destructive/30 bg-destructive/[0.05]' : 'border-border/70 bg-card'
      )}
    >
      <MessageHead
        role={
          <span className={cn('font-semibold', message.isError && 'text-destructive')}>
            {message.isError ? 'Tool Error' : 'Tool Result'}
          </span>
        }
        meta={<span className="text-muted-foreground">{message.toolName || 'tool result'}</span>}
        timestamp={message.timestamp}
        timing={timing}
        withToolDuration
      />
      <ToolResultBlock message={message} expanded={expandedDetails} />
      <RemainingContent message={message} />
    </article>
  );
});
