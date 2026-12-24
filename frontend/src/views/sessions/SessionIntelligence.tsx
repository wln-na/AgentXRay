import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles } from 'lucide-react';
import { useState } from 'react';
import { fetchJson } from '@/api/client';
import type { IntelligenceReport, SessionIntelligence as Snapshot } from '@/api/schema-types';
import type { Platform, SessionMessage } from '@/api/types';
import { SettingsDialog } from '@/components/SettingsDialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';

interface Props {
  platform: Platform;
  sessionId?: string | null;
  agent?: string;
  dir?: string;
  messages: SessionMessage[];
  total?: number;
  onJump: (index: number, expectedId: string | null) => void;
}

type Action = 'analyze' | 'refresh' | 'ask' | 'clear';
type Request =
  | { action: 'clear' }
  | { action: 'analyze' | 'refresh'; target: string }
  | { action: 'ask'; target: string; question: string };

export function intelligenceUrl({
  platform,
  sessionId,
  agent,
  dir,
}: Pick<Props, 'platform' | 'sessionId' | 'agent' | 'dir'>) {
  const params = new URLSearchParams();
  if (agent) params.set('agent', agent);
  if (dir) params.set('dir', dir);
  const query = params.toString();
  return `/api/${encodeURIComponent(platform)}/sessions/${encodeURIComponent(sessionId || '')}/intelligence${query ? `?${query}` : ''}`;
}

export function requestIntelligence(url: string, request?: Request, signal?: AbortSignal) {
  if (!request) return fetchJson<Snapshot>(url, { signal });
  return fetchJson<Snapshot>(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
}

const labels = { fact: '事实', inference: '推测', unknown: '未知' };

export function IntelligenceEvidence({ report, onJump }: { report: IntelligenceReport; onJump: Props['onJump'] }) {
  return (
    <div className="space-y-2">
      <p className="text-[11px] text-muted-foreground">
        {report.partial ? '仅部分记录 · ' : ''}覆盖至第 {report.covered} 条 ·{' '}
        {new Date(report.createdAt).toLocaleString()}
      </p>
      {report.items.map((item) => (
        <p key={`${item.kind}-${item.refs.join('-')}-${item.text}`} className="whitespace-pre-wrap leading-5">
          <span className="mr-1.5 rounded bg-muted px-1 py-0.5 text-[11px]">{labels[item.kind]}</span>
          {item.text}
          {item.refs.map((index, position) => (
            <button
              type="button"
              key={index}
              className="ml-1 text-primary hover:underline"
              aria-label={`跳转至第 ${index + 1} 条记录`}
              onClick={() => onJump(index, item.refIds?.[position] ?? null)}
            >
              [{index + 1}]
            </button>
          ))}
        </p>
      ))}
    </div>
  );
}

export function IntelligenceConfirmation({
  action,
  data,
  question,
  setQuestion,
  onCancel,
  onConfirm,
}: {
  action: Action;
  data: Snapshot;
  question: string;
  setQuestion: (text: string) => void;
  onCancel: () => void;
  onConfirm: (request: Request) => void;
}) {
  const text = question.trim();
  const allowed =
    action === 'clear' || (data.configured && !!data.target && (action !== 'ask' || (!!text && text.length <= 2000)));
  return (
    <form
      className="space-y-2 rounded-md border border-border p-2 leading-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!allowed) return;
        if (action === 'clear') onConfirm({ action });
        else if (action === 'ask') onConfirm({ action, question: text, target: data.target });
        else onConfirm({ action, target: data.target });
      }}
    >
      {action === 'clear' ? (
        <p>清除此会话的分析缓存和当前回答？原始记录不受影响。</p>
      ) : (
        <>
          <p className="font-medium">模型服务：{data.model}</p>
          {action === 'ask' ? (
            <>
              <Textarea
                aria-label="询问此会话"
                rows={3}
                maxLength={2000}
                placeholder="例如：任务停在哪一步？"
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
              />
              <p>仅向模型发送问题和此会话相关的脱敏摘要。不会发给原 Agent 或飞书。请勿输入密钥。</p>
            </>
          ) : (
            <p>
              {action === 'refresh'
                ? '全量重新分析，成功后替换原结果。'
                : data.analysis
                  ? '优先复用已有分析，更新变化部分。'
                  : '分析当前会话。'}
              仅发送此会话的任务、动作和结果等脱敏摘要。
            </p>
          )}
          <p className="text-muted-foreground">调用模型可能产生费用。</p>
        </>
      )}
      <div className="flex flex-wrap gap-1">
        <Button type="submit" size="sm" disabled={!allowed}>
          {{ analyze: '确认分析', refresh: '确认重新分析', ask: '提交问题', clear: '确认清除' }[action]}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          取消
        </Button>
      </div>
    </form>
  );
}

function IntelligencePanel({ url, total, onJump }: { url: string; total: number; onJump: Props['onJump'] }) {
  const client = useQueryClient();
  const queryKey = ['session-intelligence', url];
  const [settings, setSettings] = useState(false);
  const [action, setAction] = useState<Action | null>(null);
  const [question, setQuestion] = useState('');
  const [answer, setAnswer] = useState<{ text: string; report: IntelligenceReport; target: string } | null>(null);
  const read = useQuery({
    queryKey,
    queryFn: ({ signal }) => requestIntelligence(url, undefined, signal),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const submit = useMutation({
    mutationFn: (request: Request) => requestIntelligence(url, request),
    retry: false,
    networkMode: 'always',
    gcTime: 0,
    onMutate: () => client.cancelQueries({ queryKey }),
    onSuccess: (result, request) => {
      // Never put questions or replies into the shared read cache.
      client.setQueryData(queryKey, { ...result, answer: null });
      if (result.error) return;
      if (request.action === 'ask' && result.answer) {
        setAnswer({ text: request.question, report: result.answer, target: result.target });
        setQuestion('');
      }
      if (request.action === 'clear') {
        setAnswer(null);
        setQuestion('');
      }
    },
  });
  const data = read.data;
  const analysis = data?.analysis;
  const currentAnswer = answer?.target === data?.target ? answer : null;
  const error = submit.error?.message || read.error?.message || data?.error;
  const stale = data?.stale || (analysis && total > analysis.covered);
  return (
    <section
      className="app-surface min-w-0 space-y-3 px-4 py-3 text-xs [overflow-wrap:anywhere]"
      aria-label="会话智能分析"
    >
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        <Sparkles className="size-4 text-muted-foreground" aria-hidden="true" /> 智能分析
      </h3>
      {read.isPending && <p>读取本地分析缓存…</p>}
      {error && (
        <div role="alert" className="text-destructive">
          {error}
          <button
            type="button"
            className="ml-1 underline"
            onClick={() => {
              submit.reset();
              void read.refetch();
            }}
          >
            重新读取
          </button>
        </div>
      )}
      {data && !data.configured && (
        <p>
          未配置可用的 OpenAI 兼容服务，仍可本地阅读。
          <button type="button" className="text-primary hover:underline" onClick={() => setSettings(true)}>
            配置模型
          </button>
        </p>
      )}
      {settings && (
        <SettingsDialog
          open
          onOpenChange={(open) => {
            setSettings(open);
            if (!open) void read.refetch();
          }}
        />
      )}
      {stale && <p className="text-amber-700 dark:text-amber-300">有新记录，已有分析尚未更新。</p>}
      {submit.isPending ? (
        <p role="status">{submit.variables.action === 'clear' ? '正在清除缓存…' : '正在等待模型回复…'}</p>
      ) : data && action && (data.configured || action === 'clear') ? (
        <IntelligenceConfirmation
          action={action}
          data={data}
          question={question}
          setQuestion={setQuestion}
          onCancel={() => setAction(null)}
          onConfirm={(request) => {
            setAction(null);
            submit.mutate(request);
          }}
        />
      ) : data ? (
        <div className="flex flex-wrap gap-1.5">
          {data.configured && (
            <>
              {(!analysis || stale) && (
                <Button type="button" size="sm" onClick={() => setAction('analyze')}>
                  {analysis ? '更新分析' : '智能分析'}
                </Button>
              )}
              <Button type="button" size="sm" variant="outline" onClick={() => setAction('ask')}>
                询问此会话
              </Button>
              {analysis && (
                <Button type="button" size="sm" variant="outline" onClick={() => setAction('refresh')}>
                  重新分析
                </Button>
              )}
            </>
          )}
          {(analysis || currentAnswer) && (
            <Button type="button" size="sm" variant="ghost" onClick={() => setAction('clear')}>
              清除缓存
            </Button>
          )}
        </div>
      ) : null}
      {currentAnswer && (
        <div className="space-y-1 border-t border-border pt-2">
          <p className="font-medium">提问：{currentAnswer.text}</p>
          {total > currentAnswer.report.covered && <p>回答后有新记录，如需最新结论请重新提问。</p>}
          <IntelligenceEvidence report={currentAnswer.report} onJump={onJump} />
        </div>
      )}
      {analysis && (
        <div className="space-y-1 border-t border-border pt-2">
          <p className="font-medium">AI 分析 · {data.model}</p>
          <IntelligenceEvidence report={analysis} onJump={onJump} />
        </div>
      )}
    </section>
  );
}

export function SessionIntelligence(props: Props) {
  if (!props.sessionId) return null;
  const url = intelligenceUrl(props);
  return <IntelligencePanel key={url} url={url} total={props.total ?? props.messages.length} onJump={props.onJump} />;
}
