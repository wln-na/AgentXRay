const test = require('node:test');
const assert = require('node:assert/strict');

const { notificationForWorkItemEvent, workItemUrl } = require('../desktop/lib/work-item-notification');

test('work item failure events map to desktop notification text', () => {
  const turn = notificationForWorkItemEvent({
    type: 'turn_event_updated',
    status: 'failed',
    work_item_id: 'work-item-1',
    turn_event_id: 'turn-event-1',
    last_error: 'auto_advance_limit',
  });
  assert.deepEqual(turn, {
    title: 'AgentXRay 自动推进失败',
    body: 'work-item-1：auto_advance_limit',
    tag: 'turn-event-1',
    workItemId: 'work-item-1',
  });
  assert.match(
    notificationForWorkItemEvent({
      type: 'turn_watch_error',
      work_item_id: 'work-item-2',
      message: 'watch failed',
    }).title,
    /监听失败/
  );
});

test('successful and unrelated work item events do not notify', () => {
  assert.equal(
    notificationForWorkItemEvent({
      type: 'turn_event_updated',
      status: 'completed',
      work_item_id: 'work-item-1',
    }),
    null
  );
  assert.equal(notificationForWorkItemEvent({ type: 'decision_recorded' }), null);
});

test('desktop main subscribes to work-item SSE and shows Electron notifications', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.js'), 'utf8');
  for (const marker of [
    "path: '/api/work-items/events'",
    "event.event !== 'work-item-event'",
    'new Notification({ title: spec.title, body: spec.body })',
    'void shell.openExternal(url).catch',
    "label: '自动推进失败通知'",
    "label: '静音 Work Item'",
    "payload.type === 'notification_settings_updated'",
    'createWorkItemNotificationClient',
    'if (workItemEventClient) workItemEventClient.stop();',
  ]) {
    assert.equal(source.includes(marker), true, marker);
  }
});

test('desktop notification click URL opens the exact Work Item', () => {
  assert.equal(
    workItemUrl({ host: '127.0.0.1', port: 3800, workItemId: 'work-item-1' }),
    'http://127.0.0.1:3800/?view=attention&work_item_id=work-item-1'
  );
  assert.match(
    workItemUrl({ host: '0.0.0.0', port: 4000, workItemId: 'work item/1' }),
    /127\.0\.0\.1:4000.*work%20item%2F1/
  );
  assert.equal(workItemUrl({ workItemId: '' }), null);
});
