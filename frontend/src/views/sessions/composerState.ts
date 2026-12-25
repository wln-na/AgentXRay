import { create } from 'zustand';
import { ApiError, type ComposeTarget, getSessionCompose, rewritePrompt, sendSessionMessage } from '@/api/client';

export type ComposePhase = 'idle' | 'sending' | 'accepted' | 'failed' | 'unknown';
export interface ComposerEntry {
  draft: string;
  phase: ComposePhase;
  notice: string;
  request?: { id: string; prompt: string };
  past?: string[];
  future?: string[];
  revision?: number;
  enhancing?: boolean;
  enhancementId?: string;
  enhanceNotice?: string;
  enhanceFailed?: boolean;
}
const EMPTY: ComposerEntry = { draft: '', phase: 'idle', notice: '' };
export const composerKey = (target: ComposeTarget): string =>
  JSON.stringify([target.platform, target.agent || '', target.dir || '', target.sessionId]);

export const useComposerStore = create<{ entries: Record<string, ComposerEntry> }>(() => ({ entries: {} }));
export const composerEntry = (key: string): ComposerEntry => useComposerStore.getState().entries[key] || EMPTY;
function update(key: string, value: Partial<ComposerEntry>): void {
  useComposerStore.setState(({ entries }) => ({
    entries: { ...entries, [key]: { ...(entries[key] || EMPTY), ...value } },
  }));
}
export function setComposerDraft(key: string, draft: string): void {
  const current = composerEntry(key);
  if (current.draft === draft) return;
  update(key, {
    draft,
    past: [...(current.past || []), current.draft].slice(-100),
    future: [],
    revision: (current.revision || 0) + 1,
    enhancing: false,
    enhancementId: undefined,
    enhanceNotice: '',
    enhanceFailed: false,
  });
}

export function cancelComposerEnhancement(key: string): void {
  if (composerEntry(key).enhancing) update(key, { enhancing: false, enhancementId: undefined, enhanceNotice: '' });
}

function travelDraft(key: string, redo: boolean): void {
  const current = composerEntry(key);
  if (current.phase === 'sending' || current.phase === 'unknown') return;
  const source = (redo ? current.future : current.past) || [];
  if (!source.length) return;
  update(key, {
    draft: source[source.length - 1],
    past: redo ? [...(current.past || []), current.draft].slice(-100) : source.slice(0, -1),
    future: redo ? source.slice(0, -1) : [...(current.future || []), current.draft].slice(-100),
    revision: (current.revision || 0) + 1,
    enhancing: false,
    enhancementId: undefined,
    enhanceNotice: '',
    enhanceFailed: false,
  });
}

export function undoComposerDraft(key: string): void {
  travelDraft(key, false);
}
export function redoComposerDraft(key: string): void {
  travelDraft(key, true);
}

/** Rewrites only the captured draft. Editing, navigation or delivery invalidates the result. */
export async function enhanceComposer(key: string, rewrite: typeof rewritePrompt = rewritePrompt): Promise<boolean> {
  const current = composerEntry(key);
  if (current.enhancing || current.phase === 'sending' || current.phase === 'unknown' || !current.draft.trim())
    return false;
  if (current.draft.length > 8000) {
    update(key, { enhanceFailed: true, enhanceNotice: '提示词增强最多支持 8000 字，请缩短后再试；原文已保留。' });
    return false;
  }
  const id = crypto.randomUUID();
  update(key, { enhancing: true, enhancementId: id, enhanceFailed: false, enhanceNotice: '正在润色提示词…' });
  try {
    const result = await rewrite(current.draft);
    const latest = composerEntry(key);
    if (latest.enhancementId !== id || latest.revision !== current.revision) return false;
    if (result.raw || typeof result.rewrite !== 'string' || !result.rewrite.trim() || result.rewrite.length > 32000) {
      throw new Error('润色结果格式或长度无效，请重试');
    }
    setComposerDraft(key, result.rewrite);
    update(key, {
      enhancing: false,
      enhancementId: undefined,
      enhanceNotice:
        result.rewrite === current.draft ? '原文已足够清晰，保持不变。' : '已润色，⌘Z / Ctrl+Z 可恢复原文。',
    });
    return true;
  } catch (error) {
    if (composerEntry(key).enhancementId !== id) return false;
    update(key, {
      enhancing: false,
      enhancementId: undefined,
      enhanceFailed: true,
      enhanceNotice: `润色失败，原文已保留：${error instanceof Error ? error.message : '请稍后重试'}`,
    });
    return false;
  }
}

/** Keep request identity outside the mounted view: switching sessions cannot redirect delivery. */
export async function submitComposer(
  target: ComposeTarget,
  send: typeof sendSessionMessage = sendSessionMessage,
  check: typeof getSessionCompose = getSessionCompose
): Promise<boolean> {
  const key = composerKey(target);
  const current = composerEntry(key);
  if (current.phase === 'sending') return false;
  // Unknown requests are queried by receipt only; recovery never dispatches a message.
  const request =
    current.phase === 'unknown' && current.request
      ? current.request
      : { id: crypto.randomUUID(), prompt: current.draft };
  if (!request.prompt.trim()) return false;
  cancelComposerEnhancement(key);
  update(key, { phase: 'sending', request, notice: '正在发送到当前会话…' });
  try {
    const recovering = current.phase === 'unknown';
    const result = recovering
      ? (await check(target, request.id)).request
      : await send(target, request.prompt, request.id);
    if (recovering && result && 'state' in result && result.state === 'failed') {
      update(key, { phase: 'failed', notice: result.message || '发送失败，草稿已保留。' });
      return false;
    }
    if (!result?.accepted) throw new Error(result?.message || '尚未确认接收，请核对会话记录。');
    const latest = composerEntry(key);
    update(key, {
      phase: 'accepted',
      draft: latest.draft === request.prompt ? '' : latest.draft,
      notice: '已接收，回复将在会话记录中更新。',
      request: undefined,
      ...(latest.draft === request.prompt ? { past: [], future: [], enhanceNotice: '' } : {}),
    });
    return true;
  } catch (error) {
    const uncertain =
      current.phase === 'unknown' ||
      !(error instanceof ApiError) ||
      ['delivery_unknown', 'send_in_progress', 'compose_unavailable'].includes(error.code || '');
    update(key, {
      phase: uncertain ? 'unknown' : 'failed',
      notice: uncertain ? '发送结果尚未确认。请先查看会话记录；检查发送结果不会重复发送。' : (error as Error).message,
    });
    return false;
  }
}
