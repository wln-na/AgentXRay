// Pure failure-to-notification mapping for the desktop pet shell. Electron owns
// the actual Notification object; this module only decides whether an SSE event
// is user-visible and what text/tag it should carry.

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function notificationForWorkItemEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const type = clean(event.type);
  const status = clean(event.status);
  const isTurnFailure = type === 'turn_watch_error';
  const isTurnEventFailure = type === 'turn_event_updated' && (status === 'failed' || status === 'stopped');
  const isDecisionFailure = type === 'decision_updated' && (status === 'failed' || status === 'delivery_unknown');
  if (!isTurnFailure && !isTurnEventFailure && !isDecisionFailure) return null;

  const reason =
    clean(event.message) ||
    clean(event.last_error) ||
    clean(event.error) ||
    (isDecisionFailure ? 'decision delivery failed' : 'turn advance failed');
  const workItemId = clean(event.work_item_id);
  const tag =
    clean(event.turn_event_id) ||
    clean(event.decision_id) ||
    clean(event.event_id) ||
    `${type}:${workItemId || reason}`;
  return {
    title:
      type === 'turn_watch_error'
        ? 'AgentXRay 推进会话监听失败'
        : type === 'decision_updated'
          ? 'AgentXRay 决策发送失败'
          : 'AgentXRay 自动推进失败',
    body: workItemId ? `${workItemId}：${reason}` : reason,
    tag,
    workItemId,
  };
}

function workItemUrl({ host = '127.0.0.1', port = 3800, workItemId } = {}) {
  if (!workItemId) return null;
  const normalizedHost = ['0.0.0.0', '::', '[::]'].includes(host) ? '127.0.0.1' : host;
  return `http://${normalizedHost}:${port}/?view=attention&work_item_id=${encodeURIComponent(workItemId)}`;
}

module.exports = { notificationForWorkItemEvent, workItemUrl };
