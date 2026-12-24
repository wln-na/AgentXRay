import { queryClient } from '../session-reader/runtime';
import { sessionQueryKey } from '@/views/sessions/sessionQueryKey';
export { ApiError } from '../../../frontend/src/api/client';
import { ApiError } from '../../../frontend/src/api/client';
let mode = 'ready';
const requests = new Map<string, unknown>();
export function setMode(next: string) {
  mode = next;
  void queryClient.invalidateQueries({queryKey: ['session-compose']});
}
export async function getSessionCompose(_target?: unknown, requestId?: string) {
  return { supported: mode !== 'unsupported', busy: mode === 'busy', request: requestId && requests.has(requestId) ? {...requests.get(requestId) as object, request_id: requestId, state: 'accepted'} : null, reason: mode === 'busy' ? '会话正在运行，请等待当前请求结束。' : mode === 'unsupported' ? '当前平台暂不支持直接续聊。' : '' };
}
export async function sendSessionMessage(target: {sessionId: string; agent?: string; dir?: string}, prompt: string, requestId: string) {
  if (requests.has(requestId)) return requests.get(requestId);
  await new Promise(resolve => setTimeout(resolve, 900));
  if (mode === 'failed') throw new ApiError('原生命令不可用，请检查安装后重试。', 503, 'session_transport_unavailable');
  if (mode === 'unknown') {
    mode = 'ready';
    requests.set(requestId, {ok: true, accepted: true});
    throw new TypeError('Network interrupted after acceptance');
  }
  const now = Date.now();
  const messages = [
    {id: `sent-${requestId}`,role:'user',timestamp:new Date(now).toISOString(),content:[{type:'text',text:prompt}]},
    {id: `reply-${requestId}`,role:'assistant',timestamp:new Date(now+1000).toISOString(),content:[{type:'text',text:'模拟回复：已收到当前会话消息。'}]},
  ];
  queryClient.setQueryData(sessionQueryKey('codex',target.sessionId,target.agent,target.dir), (current: any) => ({...current,messages:[...current.messages,...messages]}));
  window.dispatchEvent(new Event('reader-fixture-event'));
  const result = {ok:true,accepted:true}; requests.set(requestId,result); return result;
}
export async function openSession() { return {ok:true}; }
// Synthetic rewrite for browser interaction checks; never calls a model.
export async function rewritePrompt(text: string) {
  await new Promise(resolve => setTimeout(resolve, 600));
  if (mode === 'failed') throw new Error('模拟润色服务不可用');
  return { rewrite: `请完成以下任务：\n${text}\n请保留原有约束。`, rationale: '模拟润色结果' };
}
