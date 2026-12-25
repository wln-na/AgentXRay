import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowUp, ExternalLink, Gauge, Loader2, MessageSquare, Plus, ShieldCheck, Sparkles } from 'lucide-react';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { type ComposeTarget, getSessionCompose, openSession } from '@/api/client';
import { PLATFORM_LABELS, type SessionDetail } from '@/api/types';
import { DEMO } from '@/demo/flag';
import { dirForPlatform, useAppStore } from '@/store';
import {
  type ComposePhase,
  cancelComposerEnhancement,
  composerEntry,
  composerKey,
  enhanceComposer,
  redoComposerDraft,
  setComposerDraft,
  submitComposer,
  undoComposerDraft,
  useComposerStore,
} from './composerState';

export interface ComposerSurfaceProps {
  value: string;
  onChange: (value: string) => void;
  onSend: () => void;
  canSend: boolean;
  phase: ComposePhase;
  reason: string;
  notice: string;
  platformLabel: string;
  model: string;
  reference: string;
  contextText: string;
  loadedUserCount: number;
  onOpen?: () => void;
  onRetryCapability?: () => void;
  readOnly?: boolean;
  onEnhance?: () => void;
  canEnhance?: boolean;
  enhancing?: boolean;
  enhanceNotice?: string;
  enhanceFailed?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  inputRef?: RefObject<HTMLTextAreaElement>;
}

export function ComposerSurface(props: ComposerSurfaceProps) {
  const { value, onChange, onSend, phase, reason, notice } = props;
  const pending = phase === 'sending';
  return (
    <section
      aria-label="继续当前会话"
      className="shrink-0 bg-background px-3 pb-2 pt-2 sm:px-4"
      data-testid="session-composer"
    >
      <form
        className="rounded-[26px] border border-border bg-card px-3 pb-3 pt-2 shadow-soft-sm transition-shadow focus-within:border-primary/40 focus-within:ring-2 focus-within:ring-primary/10 sm:px-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (props.canSend) onSend();
        }}
      >
        <textarea
          ref={props.inputRef}
          aria-label="发送到当前会话"
          aria-describedby="composer-feedback"
          placeholder={props.readOnly ? '当前为子 Agent 记录，请返回主会话继续' : '继续当前会话，描述接下来要做的事…'}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          disabled={props.readOnly || pending || phase === 'unknown'}
          maxLength={32000}
          rows={3}
          className="block max-h-32 min-h-20 w-full resize-y border-0 bg-transparent px-1 py-2 text-sm leading-6 text-foreground outline-none placeholder:text-muted-foreground/65 disabled:opacity-60"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if ((event.metaKey || event.ctrlKey) && !event.altKey) {
              const key = event.key.toLowerCase();
              const action =
                key === 'z'
                  ? event.shiftKey
                    ? props.onRedo
                    : props.onUndo
                  : key === 'y' && event.ctrlKey
                    ? props.onRedo
                    : undefined;
              if (action) {
                event.preventDefault();
                action();
                return;
              }
            }
            if (event.key !== 'Enter' || event.shiftKey) return;
            event.preventDefault();
            if (props.canSend) onSend();
          }}
        />
        <div className="flex min-w-0 items-center gap-2">
          <details className="relative shrink-0">
            <summary
              aria-label="插入会话引用"
              className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-full bg-muted hover:bg-accent [&::-webkit-details-marker]:hidden"
            >
              <Plus aria-hidden="true" className="h-4 w-4" />
            </summary>
            <div className="absolute bottom-10 left-0 z-20 w-48 rounded-xl border border-border bg-popover p-1 shadow-lg">
              <button
                type="button"
                disabled={props.readOnly || pending || phase === 'unknown'}
                className="w-full rounded-lg px-3 py-2 text-left text-xs hover:bg-accent disabled:opacity-50"
                onClick={(event) => {
                  onChange(`${value}${value ? '\n' : ''}${props.reference}`);
                  event.currentTarget.closest('details')?.removeAttribute('open');
                }}
              >
                插入当前会话信息
              </button>
            </div>
          </details>
          <span
            className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
            title="沿用原生会话的模型与权限设置"
          >
            <ShieldCheck aria-hidden="true" className="h-4 w-4 shrink-0" />
            <span className="truncate">{props.platformLabel} · 原会话</span>
          </span>
          <span
            className="ml-auto max-w-[40%] truncate text-xs text-muted-foreground"
            title={`最近记录的模型：${props.model}；发送沿用会话配置`}
          >
            {props.model}
          </span>
          <button
            type="button"
            aria-label="增强提示词"
            aria-busy={Boolean(props.enhancing)}
            title={props.enhancing ? '正在润色提示词…' : '增强提示词 · 回填后可用 ⌘Z / Ctrl+Z 撤销'}
            disabled={!props.canEnhance || props.enhancing || props.readOnly || pending || phase === 'unknown'}
            onClick={props.onEnhance}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-35"
          >
            {props.enhancing ? (
              <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />
            ) : (
              <Sparkles aria-hidden="true" className="h-5 w-5" />
            )}
          </button>
          <button
            type="submit"
            aria-label={phase === 'unknown' ? '检查发送结果' : '发送消息'}
            title={
              props.canSend ? (phase === 'unknown' ? '使用原请求检查结果' : '发送到当前会话') : reason || '请输入消息'
            }
            disabled={!props.canSend}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:bg-primary/35"
          >
            {pending ? (
              <Loader2 aria-hidden="true" className="h-5 w-5 animate-spin" />
            ) : (
              <ArrowUp aria-hidden="true" className="h-5 w-5" />
            )}
          </button>
        </div>
      </form>
      <div className="mt-2 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-[11px] text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <MessageSquare aria-hidden="true" className="h-3.5 w-3.5" />
          已加载 {props.loadedUserCount} 条用户消息
        </span>
        <span className="inline-flex items-center gap-1">
          <Gauge aria-hidden="true" className="h-3.5 w-3.5" />
          {props.contextText}
        </span>
        <span>Enter 发送 · Shift+Enter 换行</span>
      </div>
      <div
        id="composer-feedback"
        role="status"
        aria-live="polite"
        className="mt-1 flex flex-wrap items-center justify-center gap-x-2 text-xs text-muted-foreground"
      >
        {props.enhanceNotice && (
          <span className={props.enhanceFailed ? 'text-destructive' : ''}>{props.enhanceNotice}</span>
        )}
        {reason && notice && reason !== notice && <span>{reason}</span>}
        {(notice || reason) && (
          <span className={phase === 'failed' || phase === 'unknown' ? 'text-destructive' : ''}>
            {notice || reason}
          </span>
        )}
        {props.onRetryCapability && (
          <button type="button" onClick={props.onRetryCapability} className="underline underline-offset-2">
            重新检查
          </button>
        )}
        {props.onOpen && (
          <button
            type="button"
            onClick={props.onOpen}
            className="inline-flex items-center gap-1 text-primary hover:underline"
          >
            <ExternalLink aria-hidden="true" className="h-3 w-3" />
            在原应用中打开
          </button>
        )}
      </div>
    </section>
  );
}

export function SessionComposer({ detail, onSent }: { detail?: SessionDetail; onSent: () => void }) {
  const platform = useAppStore((s) => s.platform);
  const sessionId = useAppStore((s) => s.selectedSessionId);
  const agent = useAppStore((s) => s.selectedAgent);
  const settings = useAppStore((s) => s.settings);
  const child = useAppStore((s) => s.viewingChildAgent);
  const dir = dirForPlatform(settings, platform) || undefined;
  const target: ComposeTarget = { platform, sessionId, agent: agent || undefined, dir };
  const key = composerKey(target);
  const entry = useComposerStore((s) => s.entries[key]) || composerEntry(key);
  const queryClient = useQueryClient();
  const [openError, setOpenError] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelComposerEnhancement(key);
    };
  }, [key, child]);
  const ready = Boolean(detail && detail.session?.id === sessionId && !child);
  const capability = useQuery({
    queryKey: ['session-compose', key],
    queryFn: () => getSessionCompose(target),
    enabled: ready && !DEMO,
    retry: false,
    refetchInterval: ready && !DEMO ? 5000 : false,
  });
  const reason = child
    ? '子 Agent 记录仅供查看；返回主会话后可继续。'
    : DEMO
      ? '演示模式只读；在本地运行后可继续会话。'
      : !ready
        ? '正在加载当前会话…'
        : capability.isError
          ? '无法检查续聊能力，请重新检查。'
          : !capability.data
            ? '正在检查续聊能力…'
            : capability.data.reason || (capability.data.busy ? '会话正在处理请求，请稍后再发送。' : '');
  const canSend =
    ready &&
    !DEMO &&
    entry.phase !== 'sending' &&
    (entry.phase === 'unknown' ||
      Boolean(!capability.isError && capability.data?.supported && !capability.data.busy && entry.draft.trim()));
  const model =
    detail?.session?.model || [...(detail?.messages || [])].reverse().find((m) => m.model)?.model || '沿用会话模型';
  const usage = detail?.contextUsage || detail?.session?.contextUsage;
  const contextText =
    typeof usage?.used === 'number' ? `上下文 ${usage.used.toLocaleString()} tok` : '上下文用量未记录';
  const send = async () => {
    if (!canSend) return;
    const accepted = await submitComposer(target);
    // Invalidate the captured target even if the user changed sessions while awaiting the receipt.
    void queryClient.invalidateQueries({ queryKey: ['session', platform, sessionId] });
    void queryClient.invalidateQueries({ queryKey: ['sessions', platform] });
    void queryClient.invalidateQueries({ queryKey: ['session-compose', key] });
    const current = useAppStore.getState();
    if (
      accepted &&
      composerKey({
        platform: current.platform,
        sessionId: current.selectedSessionId,
        agent: current.selectedAgent || undefined,
        dir: dirForPlatform(current.settings, current.platform) || undefined,
      }) === key &&
      !current.viewingChildAgent
    )
      onSent();
  };
  return (
    <ComposerSurface
      value={child ? '' : entry.draft}
      onChange={(value) => setComposerDraft(key, value)}
      onSend={() => void send()}
      canSend={canSend}
      phase={child ? 'idle' : entry.phase}
      reason={reason}
      notice={child ? '' : openError || entry.notice}
      platformLabel={PLATFORM_LABELS[platform]}
      model={model}
      contextText={contextText}
      loadedUserCount={detail?.messages.filter((m) => m.role === 'user').length || 0}
      reference={`会话：${sessionId}${detail?.session?.cwd ? `\n项目：${detail.session.cwd}` : ''}`}
      readOnly={Boolean(child)}
      inputRef={inputRef}
      canEnhance={ready && !DEMO && Boolean(entry.draft.trim())}
      enhancing={entry.enhancing}
      enhanceNotice={child ? '' : entry.enhanceNotice}
      enhanceFailed={entry.enhanceFailed}
      onEnhance={() => {
        void enhanceComposer(key).then((applied) => {
          if (applied && mounted.current) inputRef.current?.focus();
        });
      }}
      onUndo={() => undoComposerDraft(key)}
      onRedo={() => redoComposerDraft(key)}
      onRetryCapability={
        capability.isError && !child
          ? () => {
              void capability.refetch();
            }
          : undefined
      }
      onOpen={
        !DEMO && ready && capability.data?.supported === false && platform !== 'hermes'
          ? () => {
              setOpenError('');
              void openSession(platform, sessionId, 'open', { agent: agent || undefined, dir })
                .then((result) => {
                  if (!result.ok) setOpenError(result.error || '打开失败，请使用更多操作中的恢复命令。');
                })
                .catch((error: Error) => setOpenError(error.message));
            }
          : undefined
      }
    />
  );
}
