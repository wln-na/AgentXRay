const test = require('node:test');
const assert = require('node:assert/strict');

const { WorkItemEventBus } = require('../lib/work-item-event-bus');

test('WorkItemEventBus preserves the notification type and supplies a unique event id', () => {
  const bus = new WorkItemEventBus({ clock: () => Date.parse('2026-11-23T00:00:00Z') });
  const events = [];
  const unsubscribe = bus.subscribe((event) => events.push(event));
  bus.publish('turn_event_updated', {
    event_id: 'turn-event-1',
    type: 'turn_completed',
    status: 'failed',
    work_item_id: 'work-item-1',
    turn_event_id: 'turn-event-1',
  });
  unsubscribe();
  bus.publish('ignored', {});
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'turn_event_updated');
  assert.match(events[0].event_id, /^work-item-event-/);
  assert.equal(events[0].turn_event_id, 'turn-event-1');
  assert.equal(events[0].created_at, '2026-11-23T00:00:00.000Z');
});
