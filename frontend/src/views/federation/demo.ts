import type { FederationDetail, FederationItem, FederationSearchItem, FederationSource } from '@/api/federation';
import type { SessionMessage } from '@/api/types';

const sources: FederationSource[] = [
  { id: 'local', name: '本机', enabled: true, status: 'online' },
  { id: 'demo-dev', name: '开发服务器', sshAlias: 'demo-dev', port: 3800, enabled: true, status: 'online' },
];
const items: FederationItem[] = [
  {
    sourceId: 'local',
    sourceName: '本机',
    platform: 'codex',
    agent: '',
    session: {
      id: 'demo-shared-id',
      title: '本地：检查会话分页',
      cwd: '/demo/project-alpha',
      lastActivity: '2026-12-01T10:00:00Z',
    },
  },
  {
    sourceId: 'demo-dev',
    sourceName: '开发服务器',
    platform: 'codex',
    agent: '',
    session: {
      id: 'demo-shared-id',
      title: '远程：验证消息同步与重连',
      cwd: '/demo/project-alpha',
      lastActivity: '2026-12-01T11:00:00Z',
    },
  },
  {
    sourceId: 'demo-dev',
    sourceName: '开发服务器',
    platform: 'claude-code',
    agent: '',
    session: {
      id: 'demo-review',
      title: '审查接口与测试结果',
      cwd: '/demo/project-beta',
      lastActivity: '2026-12-01T09:00:00Z',
    },
  },
];
function messages(item: FederationItem): SessionMessage[] {
  const roles = ['user', 'reasoning', 'toolCall', 'toolResult', 'assistant'];
  return Array.from({ length: 230 }, (_, index) => {
    const role = roles[index % roles.length];
    const content =
      role === 'user'
        ? `请核对 ${item.sourceName} 的消息同步，第 ${Math.floor(index / 5) + 1} 轮。`
        : role === 'reasoning'
          ? '检查分页边界，并验证重连时遗漏的消息范围。'
          : role === 'toolCall'
            ? '运行合成验证用例。'
            : role === 'toolResult'
              ? '测试通过：分页、消息去重与来源隔离均符合预期。'
              : `**第 ${Math.floor(index / 5) + 1} 轮结果**\n\n消息同步检查通过。\n\n- 来源：${item.sourceName}\n- 平台：${item.platform}`;
    return {
      id: `demo-message-${index}`,
      role,
      timestamp: new Date(Date.UTC(2026, 11, 1, 9, 0, index)).toISOString(),
      content: [{ type: 'text', text: content }],
      usage: null,
      model: 'demo-model',
      provider: null,
      toolCallId: role === 'toolCall' || role === 'toolResult' ? `demo-call-${Math.floor(index / 5)}` : null,
      toolName: role === 'toolCall' || role === 'toolResult' ? 'verify' : null,
      details: role === 'toolCall' ? { command: 'npm test', fixture: true } : null,
      isError: false,
    };
  });
}
export function federationDemo(url: string, init?: RequestInit): unknown {
  init?.signal?.throwIfAborted();
  if (init?.method && init.method !== 'GET') throw new Error('演示模式只读，不能修改服务器。');
  const parsed = new URL(url, 'http://demo.local');
  const params = parsed.searchParams;
  if (parsed.pathname.endsWith('/sources')) return { sources };
  const source = params.get('source') || 'all';
  const platform = params.get('platform') || 'all';
  const project = params.get('project') || '';
  const q = (params.get('q') || '').toLocaleLowerCase();
  const selected = items.filter(
    (item) =>
      (source === 'all' || source.split(',').includes(item.sourceId)) &&
      (platform === 'all' || platform === item.platform) &&
      (!project || item.session.cwd === project)
  );
  if (parsed.pathname.endsWith('/session')) {
    const item = selected.find(
      (entry) => entry.session.id === params.get('sessionId') && entry.agent === (params.get('agent') || '')
    );
    if (!item) throw new Error('演示会话不存在');
    const all = messages(item);
    const end = params.has('before') ? Math.max(0, Math.min(all.length, Number(params.get('before')))) : all.length;
    const start = Math.max(0, end - (Number(params.get('limit')) || 100));
    const detail: FederationDetail = {
      session: item.session,
      messages: all.slice(start, end),
      messagePage: {
        total: all.length,
        start,
        end,
        nextBefore: start > 0 ? String(start) : null,
        hasMoreBefore: start > 0,
        limit: Number(params.get('limit')) || 100,
        loadedCount: end - start,
      },
    };
    return detail;
  }
  const filtered: Array<FederationItem | FederationSearchItem> = q
    ? selected.flatMap((item) => {
        const matches = messages(item)
          .filter((message) => message.content?.some((part) => part.text?.toLocaleLowerCase().includes(q)))
          .slice(0, 3)
          .map((message) => ({ messageId: message.id, role: message.role, snippet: message.content?.[0]?.text || '' }));
        return matches.length
          ? [
              {
                sourceId: item.sourceId,
                sourceName: item.sourceName,
                platform: item.platform,
                agent: item.agent,
                sessionId: item.session.id,
                title: item.session.title || '',
                cwd: item.session.cwd || '',
                matches,
              },
            ]
          : [];
      })
    : selected;
  return {
    items: filtered,
    nextCursor: null,
    total: filtered.length,
    partial: false,
    statuses: sources
      .filter((entry) => source === 'all' || source.split(',').includes(entry.id))
      .map((entry) => ({ sourceId: entry.id, sourceName: entry.name, status: 'online' })),
  };
}
