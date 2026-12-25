import { DEMO } from '@/demo/flag';
import { apiFetch } from './auth';
import type { SessionDetail, SessionSummary } from './types';

export interface FederationSource {
  id: string;
  name: string;
  sshAlias?: string;
  port?: number;
  enabled: boolean;
  status: string;
  error?: string;
}
export interface FederationTarget {
  sourceId: string;
  platform: string;
  agent: string;
  sessionId: string;
}
export interface FederationItem {
  sourceId: string;
  sourceName: string;
  platform: string;
  agent: string;
  session: Pick<SessionSummary, 'id'> & Partial<SessionSummary>;
}
export interface FederationSearchItem extends Omit<FederationItem, 'session'> {
  sessionId: string;
  title: string;
  cwd?: string;
  matches: Array<{ messageId?: string | null; snippet: string; role?: string }>;
}
export interface FederationStatus {
  sourceId: string;
  sourceName: string;
  status: 'online' | 'error' | 'unsupported';
  error?: string;
}
export interface FederationPage<T> {
  items: T[];
  nextCursor: string | null;
  total: number;
  statuses: FederationStatus[];
  partial: boolean;
}
export interface FederationScope {
  /** A single ID, comma-separated IDs, or all. Detail/watch require one ID. */
  source: string;
  platform: string;
  project: string;
  q: string;
}
export type FederationDetail = SessionDetail;
export class FederationError extends Error {
  constructor(
    message: string,
    public status: number
  ) {
    super(message);
    this.name = 'FederationError';
  }
}
export function federationUrl(path: string, params: Record<string, string | number | undefined> = {}): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, String(value));
  }
  return `/api/federation/${path}${query.size ? `?${query}` : ''}`;
}
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  if (DEMO) {
    const { federationDemo } = await import('@/views/federation/demo');
    return federationDemo(url, init) as T;
  }
  const response = await apiFetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new FederationError(body.error || body.message || response.statusText, response.status);
  }
  return response.json();
}
export function getFederationSources(signal?: AbortSignal): Promise<{ sources: FederationSource[] }> {
  return request(federationUrl('sources'), { signal });
}
export function mutateFederationSource(
  method: 'POST' | 'PATCH' | 'DELETE',
  id?: string,
  body?: Partial<Pick<FederationSource, 'name' | 'sshAlias' | 'port' | 'enabled'>>,
  connect = false
): Promise<{ source?: FederationSource }> {
  return request(federationUrl(`sources${id ? `/${encodeURIComponent(id)}` : ''}${connect ? '/connect' : ''}`), {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}
export function getFederationPage(
  scope: FederationScope,
  cursor: string | undefined,
  signal?: AbortSignal,
  localDirs?: Record<string, string>
): Promise<FederationPage<FederationItem | FederationSearchItem>> {
  return request(
    federationUrl(scope.q ? 'search' : 'sessions', {
      ...scope,
      cursor,
      limit: 50,
      localDirs: localDirs && Object.keys(localDirs).length ? JSON.stringify(localDirs) : undefined,
    }),
    { signal }
  );
}
export function targetParams(target: FederationTarget): Record<string, string> {
  return { source: target.sourceId, platform: target.platform, agent: target.agent, sessionId: target.sessionId };
}
export function getFederationDetail(
  target: FederationTarget,
  before?: string,
  signal?: AbortSignal
): Promise<FederationDetail> {
  return request(federationUrl('session', { ...targetParams(target), before, limit: 100 }), { signal });
}
