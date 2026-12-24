import { Search, Server, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { SettingsDialog } from '@/components/SettingsDialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';
import { useFederationSources } from './hooks';
import { normalizeSources, sourceLabel } from './model';
import { useSessionBrowser } from './scope';

export function SessionSourcePicker() {
  const { data, error } = useFederationSources();
  const source = useSessionBrowser((state) => state.scope.source);
  const setScope = useSessionBrowser((state) => state.setScope);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [multipleOpen, setMultipleOpen] = useState(false);
  const [draft, setDraft] = useState<string[]>([]);
  const sources = data?.sources || [{ id: 'local', name: '本机', enabled: true, status: 'online' }];
  const multiple = source.includes(',');
  const label = sourceLabel(source, sources);
  return (
    <>
      <Select
        value={source}
        onValueChange={(value) => {
          if (value === '__manage') setSettingsOpen(true);
          else if (value === '__multiple') {
            setDraft(
              source === 'all' ? sources.filter((item) => item.enabled).map((item) => item.id) : source.split(',')
            );
            setMultipleOpen(true);
          } else setScope({ source: value, project: '' });
        }}
      >
        <SelectTrigger
          className="h-8 w-[150px] min-w-0 shrink-0 gap-2 text-xs"
          aria-label="选择服务器"
          title={error ? `服务器配置读取失败：${error.message}` : label}
        >
          <Server className="h-3.5 w-3.5 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate text-left">{label}</span>
        </SelectTrigger>
        <SelectContent className="max-h-[min(480px,75dvh)] max-w-[calc(100vw-24px)]">
          {sources.map((item) => (
            <SelectItem key={item.id} value={item.id} disabled={!item.enabled} className="text-xs">
              {item.id === 'local' ? '本机' : item.name}
              {!item.enabled ? '（已停用）' : item.status === 'error' ? '（连接失败）' : ''}
            </SelectItem>
          ))}
          {!multiple && source !== 'all' && !sources.some((item) => item.id === source) && (
            <SelectItem value={source} disabled className="text-xs">
              {label}（不可用）
            </SelectItem>
          )}
          {multiple && (
            <SelectItem value={source} className="text-xs">
              {label}
            </SelectItem>
          )}
          <SelectItem value="all" className="text-xs">
            全部服务器
          </SelectItem>
          <SelectItem value="__multiple" className="text-xs">
            选择多台服务器…
          </SelectItem>
          <SelectItem value="__manage" className="border-t border-border text-xs">
            管理服务器…
          </SelectItem>
        </SelectContent>
      </Select>
      <Dialog open={multipleOpen} onOpenChange={setMultipleOpen}>
        <DialogContent className="max-w-sm">
          <DialogTitle>选择多台服务器</DialogTitle>
          <DialogDescription>汇总所选服务器的会话；平台筛选保持不变。</DialogDescription>
          <div className="space-y-3">
            {sources.map((item) => (
              <label key={item.id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={draft.includes(item.id)}
                  disabled={!item.enabled}
                  onChange={(event) =>
                    setDraft(event.target.checked ? [...draft, item.id] : draft.filter((id) => id !== item.id))
                  }
                />
                {item.id === 'local' ? '本机' : item.name}
                {!item.enabled ? '（已停用）' : ''}
              </label>
            ))}
          </div>
          <Button
            disabled={!draft.length}
            onClick={() => {
              setScope({ source: normalizeSources(draft), project: '' });
              setMultipleOpen(false);
            }}
          >
            查看所选服务器
          </Button>
        </DialogContent>
      </Dialog>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
}

export function FederationSearch() {
  const q = useSessionBrowser((state) => state.scope.q);
  const setScope = useSessionBrowser((state) => state.setScope);
  const [draft, setDraft] = useState(q);
  useEffect(() => setDraft(q), [q]);
  return (
    <form
      className="app-session-search relative flex min-w-[140px] flex-1 items-center"
      onSubmit={(event) => {
        event.preventDefault();
        setScope({ q: draft.trim() });
      }}
    >
      <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
      <input
        type="search"
        aria-label="搜索所选服务器会话"
        placeholder="搜索会话内容，按 Enter"
        value={draft}
        onChange={(event) => {
          setDraft(event.target.value);
          if (!event.target.value) setScope({ q: '' });
        }}
        className="h-8 w-full rounded-md border border-input bg-background/50 pl-7 pr-7 text-xs"
      />
      {q && (
        <button
          type="button"
          aria-label="清除会话搜索"
          className="absolute right-2"
          onClick={() => {
            setDraft('');
            setScope({ q: '' });
          }}
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </form>
  );
}
