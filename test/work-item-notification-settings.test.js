const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  WorkItemNotificationSettingsStore,
  quietHoursActive,
  shouldNotify,
} = require('../lib/work-item-notification-settings');

test('quiet hours handle daytime, overnight and timezone boundaries', () => {
  const daytime = {
    quiet_hours: { enabled: true, start: '09:00', end: '17:00', timezone: 'Asia/Shanghai' },
  };
  assert.equal(quietHoursActive(daytime, Date.parse('2026-11-23T10:00:00+08:00')), true);
  assert.equal(quietHoursActive(daytime, Date.parse('2026-11-23T18:00:00+08:00')), false);
  const overnight = {
    quiet_hours: { enabled: true, start: '22:00', end: '08:00', timezone: 'Asia/Shanghai' },
  };
  assert.equal(quietHoursActive(overnight, Date.parse('2026-11-23T23:30:00+08:00')), true);
  assert.equal(quietHoursActive(overnight, Date.parse('2026-11-24T07:30:00+08:00')), true);
  assert.equal(quietHoursActive(overnight, Date.parse('2026-11-24T08:00:00+08:00')), false);
});

test('notification settings disable events during quiet hours and for muted Work Items', () => {
  const settings = {
    enabled: true,
    quiet_hours: { enabled: true, start: '22:00', end: '08:00', timezone: 'Asia/Shanghai' },
    muted_work_item_ids: ['work-item-muted'],
  };
  assert.equal(shouldNotify({ work_item_id: 'work-item-1' }, settings, Date.parse('2026-11-23T23:30:00+08:00')), false);
  assert.equal(shouldNotify({ work_item_id: 'work-item-1' }, settings, Date.parse('2026-11-23T12:00:00+08:00')), true);
  assert.equal(
    shouldNotify({ work_item_id: 'work-item-muted' }, settings, Date.parse('2026-11-23T12:00:00+08:00')),
    false
  );
});

test('notification settings persist and mute/unmute exact Work Items', async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-notification-settings-'));
  const filePath = path.join(dir, 'settings.json');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const store = new WorkItemNotificationSettingsStore({ filePath });
  store.update({
    enabled: false,
    quiet_hours: { enabled: true, start: '21:30', end: '07:15', timezone: 'Asia/Tokyo' },
  });
  store.setMuted('work-item-1', true);
  store.setMuted('work-item-2', true);
  store.setMuted('work-item-1', false);
  const reloaded = new WorkItemNotificationSettingsStore({ filePath });
  const settings = reloaded.get();
  assert.equal(settings.enabled, false);
  assert.equal(settings.quiet_hours.start, '21:30');
  assert.deepEqual(settings.muted_work_item_ids, ['work-item-2']);
});
