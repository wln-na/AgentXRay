import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { FederationSource } from '@/api/federation';
import { mutateFederationSource } from '@/api/federation';
import { Button } from '@/components/ui/button';
import { DEMO } from '@/demo/flag';
import { sourcesKey, sourcesRevisionKey, useFederationSources } from './hooks';

const inputClass = 'h-9 w-full rounded-md border border-input bg-background px-2 text-sm';

function ServerRow({
  source,
  busy,
  run,
}: {
  source: FederationSource;
  busy: boolean;
  run: (method: 'POST' | 'PATCH' | 'DELETE', id: string, body?: Partial<FederationSource>, connect?: boolean) => void;
}) {
  const [name, setName] = useState(source.name);
  const [alias, setAlias] = useState(source.sshAlias || '');
  const [port, setPort] = useState(source.port || 3800);
  return (
    <div className="space-y-2 rounded-md border border-border p-3">
      {source.id === 'local' ? (
        <strong className="text-sm">{source.name} · 本机</strong>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            run('PATCH', source.id, { name: name.trim(), sshAlias: alias.trim(), port });
          }}
          className="space-y-2"
        >
          <label className="block text-xs">
            服务器名称
            <input
              aria-label={`服务器名称 ${source.name}`}
              className={inputClass}
              value={name}
              onChange={(event) => setName(event.target.value)}
              required
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="text-xs">
              SSH 别名
              <input className={inputClass} value={alias} onChange={(event) => setAlias(event.target.value)} required />
            </label>
            <label className="text-xs">
              远程端口
              <input
                type="number"
                className={inputClass}
                value={port}
                min={1}
                max={65535}
                onChange={(event) => setPort(Number(event.target.value))}
                required
              />
            </label>
          </div>
          <Button size="sm" variant="outline" disabled={busy || DEMO || !name.trim() || !alias.trim()} type="submit">
            保存服务器
          </Button>
        </form>
      )}
      <p className="break-words text-xs text-muted-foreground">
        {source.enabled ? '已启用' : '已停用'} · {source.status}
        {source.error ? `：${source.error}` : ''}
      </p>
      {source.id !== 'local' && (
        <div className="flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={busy || DEMO}
            onClick={() => run('POST', source.id, undefined, true)}
          >
            测试连接
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || DEMO}
            onClick={() => run('PATCH', source.id, { enabled: !source.enabled })}
          >
            {source.enabled ? '停用' : '启用'}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy || DEMO} onClick={() => run('DELETE', source.id)}>
            移除
          </Button>
        </div>
      )}
    </div>
  );
}
export function ServerManagement() {
  const sources = useFederationSources();
  const client = useQueryClient();
  const [name, setName] = useState('');
  const [alias, setAlias] = useState('');
  const [port, setPort] = useState(3800);
  const [notice, setNotice] = useState('');
  const clearRemoteCaches = async () => {
    await Promise.all([
      client.cancelQueries({ queryKey: ['federation', 'detail'] }),
      client.cancelQueries({ queryKey: ['federation', 'list'] }),
    ]);
    client.removeQueries({ queryKey: ['federation', 'detail'] });
    client.removeQueries({ queryKey: ['federation', 'list'] });
  };
  const mutation = useMutation({
    mutationFn: (args: {
      method: 'POST' | 'PATCH' | 'DELETE';
      id?: string;
      body?: Partial<FederationSource>;
      connect?: boolean;
    }) => mutateFederationSource(args.method, args.id, args.body, args.connect),
    onMutate: async () => {
      await clearRemoteCaches();
    },
    onSuccess: (result, args) => {
      if (args.connect)
        setNotice(result.source?.error || `连接测试结果：${result.source?.status || '请求完成，请查看服务器状态'}`);
      else setNotice('服务器设置已保存');
      if (!args.id) {
        setName('');
        setAlias('');
      }
    },
    onSettled: async () => {
      await clearRemoteCaches();
      client.setQueryData<number>(sourcesRevisionKey, (revision = 0) => revision + 1);
      await client.invalidateQueries({ queryKey: sourcesKey });
    },
  });
  const run = (
    method: 'POST' | 'PATCH' | 'DELETE',
    id?: string,
    body?: Partial<FederationSource>,
    connect?: boolean
  ) => {
    setNotice('');
    mutation.mutate({ method, id, body, connect });
  };
  return (
    <section aria-label="服务器管理" className="space-y-3 rounded-lg border border-border p-3">
      <h2 className="text-sm font-semibold">服务器管理</h2>
      <p className="text-xs text-muted-foreground">
        SSH 别名是本机 SSH 配置中的服务器名称；远程端口是该服务器上 AgentXRay 的端口，默认 3800。设置即时保存。
      </p>
      {DEMO && <p className="text-xs text-muted-foreground">合成演示数据，服务器设置只读。</p>}
      {sources.isPending && <p role="status">正在读取服务器…</p>}
      {sources.error && (
        <p role="alert" className="text-sm text-destructive">
          读取失败：{sources.error.message}{' '}
          <button type="button" onClick={() => void sources.refetch()}>
            重试
          </button>
        </p>
      )}
      {sources.data?.sources.map((source) => (
        <ServerRow
          key={`${source.id}:${source.name}:${source.sshAlias}:${source.port}`}
          source={source}
          busy={mutation.isPending}
          run={run}
        />
      ))}
      <form
        className="space-y-2 border-t border-border pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          run('POST', undefined, { name: name.trim(), sshAlias: alias.trim(), port, enabled: true });
        }}
      >
        <label className="block text-xs">
          新服务器名称
          <input
            className={inputClass}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="开发服务器"
            required
          />
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs">
            SSH 别名
            <input
              className={inputClass}
              value={alias}
              onChange={(event) => setAlias(event.target.value)}
              placeholder="dev-server"
              required
            />
          </label>
          <label className="text-xs">
            远程端口
            <input
              type="number"
              className={inputClass}
              value={port}
              min={1}
              max={65535}
              onChange={(event) => setPort(Number(event.target.value))}
              required
            />
          </label>
        </div>
        <Button type="submit" size="sm" disabled={DEMO || mutation.isPending || !name.trim() || !alias.trim()}>
          添加服务器
        </Button>
      </form>
      {mutation.error && (
        <p role="alert" className="break-words text-sm text-destructive">
          {mutation.error.message}
        </p>
      )}
      {notice && (
        <p role="status" className="break-words text-xs">
          {notice}
        </p>
      )}
    </section>
  );
}
