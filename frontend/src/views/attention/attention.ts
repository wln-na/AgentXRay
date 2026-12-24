import type { QueryClient } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  archiveSession,
  createAttentionIntervention,
  deleteSession,
  getAttention,
  getAttentionTargetContext,
  getWorkItems,
  optimizeAttentionPrompt as requestAttentionPromptOptimization,
  restoreSession,
} from '@/api/client';
import type { AttentionItem, AttentionKind, AttentionSessionRef, AttentionTargetContext, Platform } from '@/api/types';
import { useAppStore } from '@/store';
import { sessionsListOptions } from '@/views/sessions/queries';

export interface AttentionFilters {
  kind?: AttentionKind;
  platform?: string;
  includeLowConfidence: boolean;
}

export function attentionQueryKey(filters: AttentionFilters) {
  return ['attention', filters.kind || null, filters.platform || null, filters.includeLowConfidence] as const;
}

export function useAttention(filters: AttentionFilters) {
  const query = useQuery({
    queryKey: attentionQueryKey(filters),
    queryFn: () => getAttention(filters),
    staleTime: 5_000,
  });
  return {
    items: query.data?.items || [],
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}

export interface WorkItemFilters {
  includeLowConfidence: boolean;
  includeUnavailable: boolean;
  includeCompleted: boolean;
}

export function workItemQueryKey(filters: WorkItemFilters) {
  return ['work-items', filters.includeLowConfidence, filters.includeUnavailable, filters.includeCompleted] as const;
}

export function useWorkItems(filters: WorkItemFilters) {
  const query = useQuery({
    queryKey: workItemQueryKey(filters),
    queryFn: () => getWorkItems(filters),
    staleTime: 5_000,
  });
  return {
    items: query.data?.items || [],
    snapshotVersion: query.data?.snapshot_version || '',
    isLoading: query.isLoading,
    isFetching: query.isFetching,
    error: query.error,
    refetch: query.refetch,
  };
}

export function sessionLifecycleAction(
  action: 'archive' | 'restore' | 'delete',
  ref: AttentionSessionRef,
  reason: string
) {
  const options = { agent: ref.agent || null, reason };
  if (action === 'archive') return archiveSession(ref.platform, ref.session_id, options);
  if (action === 'restore') return restoreSession(ref.platform, ref.session_id, options);
  return deleteSession(ref.platform, ref.session_id, options);
}

export async function createAttentionHandoff(
  item: AttentionItem,
  target: AttentionTargetContext['target'],
  userRequest: string,
  optimizedPrompt?: string
) {
  const idempotencyKey = crypto.randomUUID();
  const created = await createAttentionIntervention(item.attention_id, {
    platform: target.platform,
    agent: target.agent,
    session_id: target.session_id,
    cwd: target.cwd,
    project_path: target.project_path,
    target_fingerprint: target.target_fingerprint,
    snapshot: target.snapshot,
    activity: target.activity,
    user_request: userRequest,
    optimized_prompt: optimizedPrompt,
    idempotency_key: idempotencyKey,
  });
  return created.intervention;
}

export async function loadAttentionTarget(item: AttentionItem, ref: AttentionSessionRef) {
  return getAttentionTargetContext(item.attention_id, ref);
}

export async function optimizeAttentionPrompt(context: AttentionTargetContext, userRequest: string) {
  return requestAttentionPromptOptimization({ request: userRequest, context });
}

function firstEvidenceMessageId(item: Pick<AttentionItem, 'evidence'>, ref: AttentionSessionRef): string | null {
  return [...item.evidence, ...ref.evidence].find((entry) => entry.message_id)?.message_id || null;
}

export async function openAttentionSession(
  queryClient: QueryClient,
  item: Pick<AttentionItem, 'evidence'>,
  ref: AttentionSessionRef,
  messageId = firstEvidenceMessageId(item, ref),
  workItemId?: string
): Promise<void> {
  const platform = ref.platform as Platform;
  const agent = ref.agent || '';
  const store = useAppStore.getState();
  if (platform !== store.platform) store.setPlatform(platform);
  if (agent !== store.selectedAgent) store.setSelectedAgent(agent);
  store.setView('sessions');
  try {
    const list = await queryClient.fetchQuery(
      sessionsListOptions({
        platform,
        agent,
        includeArchived: true,
        settings: useAppStore.getState().settings,
        limit: 500,
      })
    );
    const found = list.sessions.find((session) => session.id === ref.session_id);
    if (!found) {
      toast.error('会话已不在列表里（可能已被清理）');
      return;
    }
    useAppStore.getState().setViewingChildAgent(null);
    useAppStore.getState().setSelectedSessionId(found.id);
    if (workItemId) useAppStore.getState().setSelectedWorkItemId(workItemId);
    if (messageId) useAppStore.getState().requestScrollToMessage(messageId);
  } catch (error) {
    toast.error(`打开会话失败: ${(error as Error).message}`);
  }
}
