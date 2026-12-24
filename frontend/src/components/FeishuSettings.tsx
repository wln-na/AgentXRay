import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { fetchJson, getSessionCompose } from '@/api/client';
import type { FeishuGroupIssue, FeishuStatus as Status } from '@/api/schema-types';
import { DEMO } from '@/demo/flag';
import { dirForPlatform, useAppStore } from '@/store';
import { isNativeLocalScope, useSessionBrowser } from '@/views/federation/scope';
import { composerKey } from '@/views/sessions/composerState';
import { Button } from './ui/button';

type Target = { platform: string; sessionId: string; groupType?: 'topic' | 'group' };
type Operation =
  | { action: 'keepAwake'; minutes: number }
  | { action: 'repairGroup'; issueId: string }
  | (Target & { mode: string })
  | { action: 'check' }
  | { action: 'retry' | 'cancel'; requestId: string };
const routes: Record<string, string> = { 'session-group': '独立群', 'direct-message': '私聊', cockpit: '驾驶舱' };
const checkLabels: Record<string, string> = { ok: '通过', error: '需处理', unknown: '待核实', warning: '提示' };
const localTime = (time: string) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false });
const deliveryLabels: Record<string, string> = {
  received: '已收到',
  listed: '已查询列表',
  checked: '已查询状态',
  accepted: '已提交',
  failed: '提交失败',
  unknown: '送达未知',
  busy: '会话忙',
  queued: '排队中',
  sending: '正在提交',
  cancelled: '已取消',
  expired: '已过期',
  interrupted: '执行中断',
  running: '执行中',
  replied: '已回复',
  delivered: '已送达',
  partial: '投递不完整',
  rejected: '未发送',
};
const queryKey = ['feishu-status'];
export function FeishuSettings() {
  const local = useSessionBrowser((s) => isNativeLocalScope(s.scope));
  const { platform, selectedSessionId: sessionId, settings, viewingChildAgent } = useAppStore();
  const client = useQueryClient();
  const available = !DEMO && location.protocol === 'http:';
  const [groupType, setGroupType] = useState<'topic' | 'group'>('group');
  const [duration, setDuration] = useState(60);
  const [onlyWaiting, setOnlyWaiting] = useState(false);
  const { data, isError, refetch } = useQuery({
    queryKey,
    queryFn: () => fetchJson<Status>('/api/feishu'),
    enabled: available,
    staleTime: 0,
    refetchInterval: 10000,
  });
  const change = useMutation({
    mutationFn: (input: Operation) =>
      fetchJson<Status>('/api/feishu', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      }),
    onSuccess: (result) => client.setQueryData(queryKey, result),
    onError: () => void refetch(),
  });
  const desktop = platform === 'workbuddy' || platform === 'doubao';
  const selected = { platform, sessionId: sessionId || '' };
  const probe = useQuery({
    queryKey: ['session-compose', composerKey(selected)],
    queryFn: () => getSessionCompose(selected),
    enabled: Boolean(
      available &&
        desktop &&
        local &&
        sessionId &&
        !viewingChildAgent &&
        !dirForPlatform(settings, platform) &&
        data?.replies
    ),
    retry: false,
    refetchInterval: 10000,
  });
  const unavailable = desktop && (probe.isError || !probe.data?.supported);
  if (!available) return null;
  const commands = data?.commands ?? [];
  const queued = commands.filter((c) => c.position);
  const runtime = data?.runtime;
  const until = runtime?.awake?.until;
  const report = data?.checks;
  const issues = report?.items.filter((c) => c.state !== 'ok') ?? [];
  const canFollow =
    local &&
    !viewingChildAgent &&
    sessionId &&
    ['codex', 'claude-code', 'dsh', 'workbuddy', 'doubao'].includes(platform) &&
    !dirForPlatform(settings, platform);
  const existing = data?.targets.find((t) => t.platform === platform && t.sessionId === sessionId);
  function repair(issue: FeishuGroupIssue, name: string) {
    const label = issue.rebuild ? '重建群' : '验证原群';
    return (
      <>
        <p className="w-full text-warning">
          {issue.detail} {issue.alertFailed && '私聊提醒未送达。'}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={change.isPending}
          onClick={() => {
            if (window.confirm(`${name} · ${issue.detail}将发送一条群提示，不补发历史内容。确认${label}？`))
              change.mutate({ action: 'repairGroup', issueId: issue.id });
          }}
        >
          {label}
        </Button>
      </>
    );
  }
  function follow(mode: string) {
    if (!sessionId) return;
    if (
      window.confirm(
        `将 ${platform} · ${sessionId} 的新增回复摘要发送到飞书。自动遮蔽可能遗漏敏感信息。${mode === 'reply' ? '你在独立群或对应驾驶舱话题的消息会发给此 Agent。' : ''}确认开启？`
      )
    )
      change.mutate({ platform, sessionId, mode, groupType });
  }
  return (
    <section className="space-y-2 rounded-xl border p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-semibold">飞书通知与续聊</h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={change.isPending}
          onClick={() => change.mutate({ action: 'check' })}
        >
          {change.isPending && 'action' in change.variables && change.variables.action === 'check'
            ? '检查中…'
            : '配置自检'}
        </Button>
      </div>
      {change.error && (
        <p role="alert" className="text-destructive">
          {change.error.message}
        </p>
      )}
      {report && (
        <details
          key={report.at}
          open={report.items.some((i) => i.state === 'error')}
          className="rounded-lg border bg-muted/30 px-3 py-2"
        >
          <summary className="cursor-pointer font-medium">
            自检 · {report.items.length - issues.length} 项通过 · {issues.length} 项待看
            <span className="ml-2 text-muted-foreground">{localTime(report.at)}</span>
          </summary>
          <ul className="mt-2 space-y-2">
            {[...issues, ...report.items.filter((i) => i.state === 'ok')].map((i) => (
              <li key={i.name} className="flex gap-2 leading-5">
                <span
                  className={
                    i.state === 'ok'
                      ? 'text-success shrink-0'
                      : i.state === 'error'
                        ? 'text-destructive shrink-0'
                        : 'text-warning shrink-0'
                  }
                >
                  {checkLabels[i.state]}
                </span>
                <span className="min-w-0 break-words">
                  <strong>{i.name}</strong>　{i.detail}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-2 text-muted-foreground">仅读取配置和连接状态。实际收发可在飞书私聊发送 /check 验证。</p>
        </details>
      )}
      {isError ? (
        '读取配置失败'
      ) : !data ? (
        '正在读取…'
      ) : !data.configured ? (
        <p>
          在项目目录运行 <code>npm run feishu -- setup --replies</code>{' '}
          扫码创建机器人，重启本机服务后点击「配置自检」。只收通知请去掉 --replies。
        </p>
      ) : (
        <>
          <p>只推送关注后的新增回复摘要，不补发历史。忙时自动排队。解绑或改为仅通知会取消待发指令。</p>
          {runtime && (
            <div className="space-y-2 rounded-lg border bg-muted/20 p-2 leading-5">
              <div className="flex flex-wrap items-center justify-between gap-x-2">
                <strong>{runtime.mode === 'always-on' ? '常驻节点' : '本机节点'} · 离开前检查</strong>
                <span className={runtime.heartbeat ? 'text-success' : 'text-warning'}>
                  {runtime.heartbeat ? '监控正常' : '等待恢复'} · {localTime(runtime.lastSeen)}
                </span>
              </div>
              <p>{runtime.detail}</p>
              <div className="flex flex-wrap gap-x-3">
                <span className={data.listener?.state === 'connected' ? 'text-success' : 'text-warning'}>
                  飞书监听 ·{' '}
                  {data.listener?.state === 'connected'
                    ? '已连接'
                    : data.listener?.state === 'disabled'
                      ? '未开启'
                      : data.listener?.state || '待检查'}
                </span>
                <span>
                  日志可读 {data.targets.filter((t) => t.readiness?.readable).length}/{data.targets.length}
                </span>
                <span>
                  原会话确认在线 {runtime.online ?? 0}/{data.targets.length}
                </span>
              </div>
              {runtime.checkedAt && (
                <p className="text-muted-foreground">
                  上次检查 {localTime(runtime.checkedAt)} · 未确认在线的会话仍可同步可读日志中的新结果。
                </p>
              )}
              {runtime.gapSeconds != null && (
                <p>
                  上次监控间隔 {runtime.gapSeconds} 秒。
                  {runtime.recoveredAt && runtime.heartbeat
                    ? `已于 ${new Date(runtime.recoveredAt).toLocaleString('zh-CN')} 恢复。`
                    : '正在核对连接。'}{' '}
                  离线期间的指令请在 /queue 核对。
                </p>
              )}
              {runtime.awake?.supported && (data.targets.length > 0 || until) && (
                <div className="space-y-1 border-t pt-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {until ? (
                      <span className="text-success">
                        保活至{' '}
                        {new Date(until).toLocaleString('zh-CN', {
                          dateStyle: 'short',
                          timeStyle: 'short',
                          hour12: false,
                        })}
                      </span>
                    ) : (
                      <label>
                        离开时长
                        <select
                          className="ml-2 rounded border bg-background p-1"
                          value={duration}
                          disabled={change.isPending}
                          onChange={(event) => setDuration(Number(event.target.value))}
                        >
                          {[30, 60, 120, 240].map((m) => (
                            <option key={m} value={m}>
                              {m < 60 ? '30 分钟' : `${m / 60} 小时`}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant={until ? 'outline' : 'default'}
                      disabled={change.isPending || !local}
                      onClick={() => change.mutate({ action: 'keepAwake', minutes: until ? 0 : duration })}
                    >
                      {until ? '结束保活' : '防止空闲睡眠'}
                    </Button>
                  </div>
                  <p className="text-muted-foreground">
                    允许熄屏，可能增加耗电。合盖或手动睡眠仍会暂停。服务重启或解绑全部会话后结束保活。
                  </p>
                </div>
              )}
            </div>
          )}
          {data.cockpit && (
            <div className="rounded-lg border p-2">
              <strong>驾驶舱</strong> · 每个会话一个话题，汇总结果和待确认事项。
              {data.cockpit.url && !data.cockpit.issue?.rebuild && (
                <a className="ml-2 text-primary underline" href={data.cockpit.url} target="_blank" rel="noreferrer">
                  打开驾驶舱
                </a>
              )}
              {data.cockpit.issue && repair(data.cockpit.issue, '驾驶舱')}
            </div>
          )}
          {data.lastInbound && (
            <p>
              最近入站：{routes[data.lastInbound.route] ?? data.lastInbound.route} ·{' '}
              {deliveryLabels[data.lastInbound.status] ?? data.lastInbound.status} ·{' '}
              {new Date(data.lastInbound.at).toLocaleString()}
            </p>
          )}
          {canFollow ? (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                当前 · {existing?.title && `${existing.title} · `}
                {platform} · {sessionId.slice(-8)}
              </span>
              {!existing && (
                <label className="flex items-center gap-1">
                  群类型
                  <select
                    className="rounded border bg-background px-1 py-1"
                    value={groupType}
                    onChange={(event) => setGroupType(event.target.value as 'topic' | 'group')}
                    disabled={change.isPending}
                  >
                    <option value="topic">话题群</option>
                    <option value="group">普通群</option>
                  </select>
                </label>
              )}
              {(!existing || existing.reply) && (
                <Button disabled={change.isPending} type="button" size="sm" onClick={() => follow('notify')}>
                  仅通知
                </Button>
              )}
              {data.replies && !existing?.reply && (
                <Button
                  disabled={change.isPending || unavailable}
                  type="button"
                  size="sm"
                  onClick={() => follow('reply')}
                >
                  通知并允许回复
                </Button>
              )}
              {data.replies && unavailable && (
                <p className="w-full text-warning">
                  {probe.isPending ? '正在检查原会话…' : probe.data?.reason || '暂时无法验证续聊通道，可先选择仅通知。'}
                </p>
              )}
            </div>
          ) : (
            <p>请先选择默认目录下的本机 Codex、Claude Code、DSH、WorkBuddy 或豆包工作主会话。</p>
          )}
          {data.targets.length > 0 && <h4 className="font-semibold">已绑定会话 · {data.targets.length}</h4>}
          {data.targets.map((t) => (
            <div key={t.handle} className="space-y-1 break-words rounded-lg border p-2">
              <strong title={t.sessionId}>{t.title || '未命名会话'}</strong>
              <p className="flex flex-wrap gap-x-2 text-muted-foreground">
                <span>
                  {t.platform} · {t.sessionId.slice(-8)}
                </span>
                <span>{t.reply ? '可回复' : '仅通知'}</span>
                <span>{t.groupType === 'group' ? '普通群' : '话题群'}</span>
                <span>{t.cockpitTopic ? '话题已绑定' : '等待话题'}</span>
              </p>
              <p>
                最近活动 ·{' '}
                {t.lastActivity
                  ? new Date(t.lastActivity).toLocaleString('zh-CN', {
                      dateStyle: 'short',
                      timeStyle: 'short',
                      hour12: false,
                    })
                  : '时间未知'}
              </p>
              {t.readiness && (
                <p className={t.readiness.online ? 'text-success' : 'text-muted-foreground'}>{t.readiness.detail}</p>
              )}
              {t.error && !t.issue && !data.cockpit?.issue && (
                <p className="text-warning">检查或投递失败，请运行配置自检。</p>
              )}
              {t.lastInbound && (
                <p className="text-muted-foreground">
                  最近入站 · {new Date(t.lastInbound.at).toLocaleTimeString()} ·{' '}
                  {deliveryLabels[t.lastInbound.status] ?? t.lastInbound.status}
                  {t.lastInbound.receipt === 'failed' && ' · 飞书回执失败'}
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                {t.issue && repair(t.issue, t.title || t.handle)}
                {t.url && !t.issue?.rebuild && (
                  <a href={t.url} className="text-primary underline" target="_blank" rel="noreferrer">
                    打开会话群
                  </a>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={change.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        `解绑 ${t.platform} · ${t.sessionId.slice(-8)} 并取消待发指令？已提交的任务继续执行，群聊保留。`
                      )
                    )
                      change.mutate({ platform: t.platform, sessionId: t.sessionId, mode: 'off' });
                  }}
                >
                  解绑
                </Button>
              </div>
            </div>
          ))}
          <div className="space-y-2 border-t pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="font-semibold">指令状态 · {queued.length} 条排队</h4>
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1">
                  <input type="checkbox" checked={onlyWaiting} onChange={(e) => setOnlyWaiting(e.target.checked)} />
                  只看排队
                </label>
                <button className="text-primary hover:underline" type="button" onClick={() => void refetch()}>
                  刷新
                </button>
              </div>
            </div>
            <p className="text-muted-foreground">最近 20 条及待处理指令。每个会话最多排队 10 条，30 分钟后过期。</p>
            <div className="max-h-72 divide-y overflow-y-auto">
              {(onlyWaiting ? queued : commands).map((c) => (
                <div key={c.requestId} className="flex items-center justify-between gap-2 py-2 leading-5">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2">
                      <strong title={c.sessionId}>
                        {c.platform} · {c.sessionId.slice(-8)}
                      </strong>
                      <span
                        className={
                          c.status === 'delivered' ? 'text-success' : c.position ? 'text-primary' : 'text-foreground'
                        }
                      >
                        {c.label}
                        {c.position ? ` · 第 ${c.position} 位` : ''}
                      </span>
                    </div>
                    <div className="text-muted-foreground" title={c.requestId}>
                      {localTime(c.at)} · {routes[c.route] ?? c.route} · {c.requestId.slice(-8)}
                      {c.expiresAt && ` · ${localTime(c.expiresAt)} 到期`}
                    </div>
                    {c.preview && <p className="truncate">「{c.preview}」</p>}
                    {c.sessionSent !== undefined && (
                      <p>
                        独立群 {c.sessionSent ? '已送达' : '待确认'} · 驾驶舱 {c.cockpitSent ? '已送达' : '待确认'}
                      </p>
                    )}
                    {c.detail && <p className="text-warning">{c.detail}</p>}
                    {c.noticeFailed && <p className="text-warning">异常通知未能送达飞书</p>}
                  </div>
                  {(c.position || c.canRetry) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={change.isPending}
                      onClick={() => {
                        const action = c.canRetry ? 'retry' : 'cancel';
                        if (
                          window.confirm(
                            `确认${c.canRetry ? '重新排队' : '取消排队'}？${c.platform} · ${c.sessionId.slice(-8)}${c.preview ? ` ·「${c.preview}」` : ''} · ${localTime(c.at)}`
                          )
                        )
                          change.mutate({ action, requestId: c.requestId });
                      }}
                    >
                      {c.canRetry ? '重试' : '取消排队'}
                    </Button>
                  )}
                </div>
              ))}
              {!(onlyWaiting ? queued : commands).length && (
                <p className="py-2 text-muted-foreground">
                  {onlyWaiting ? '没有排队中的指令' : '暂无指令，在已绑定群中发送第一条消息。'}
                </p>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
