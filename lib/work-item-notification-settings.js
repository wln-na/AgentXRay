const fs = require('node:fs');
const path = require('node:path');

const SETTINGS_VERSION = 1;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function validTimeZone(value) {
  if (!value) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function currentTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

function defaultSettings() {
  return {
    enabled: true,
    quiet_hours: {
      enabled: false,
      start: '22:00',
      end: '08:00',
      timezone: currentTimeZone(),
    },
    muted_work_item_ids: [],
  };
}

function normalizeQuietHours(value, fallback = defaultSettings().quiet_hours) {
  const raw = value && typeof value === 'object' ? value : {};
  const start = TIME_RE.test(raw.start || '') ? raw.start : fallback.start;
  const end = TIME_RE.test(raw.end || '') ? raw.end : fallback.end;
  const timezone = validTimeZone(raw.timezone) ? raw.timezone : fallback.timezone || currentTimeZone();
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    start,
    end,
    timezone,
  };
}

function normalizeSettings(value, fallback = defaultSettings()) {
  const raw = value && typeof value === 'object' ? value : {};
  const muted = Array.isArray(raw.muted_work_item_ids) ? raw.muted_work_item_ids : fallback.muted_work_item_ids;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : fallback.enabled,
    quiet_hours: normalizeQuietHours(raw.quiet_hours, fallback.quiet_hours),
    muted_work_item_ids: [...new Set(muted.map(clean).filter(Boolean))],
  };
}

function isValidTime(value) {
  return typeof value === 'string' && TIME_RE.test(value);
}

function minutesOfDay(time) {
  const match = TIME_RE.exec(time || '');
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function localMinutes(now, timezone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(now));
  const hour = Number(parts.find((part) => part.type === 'hour')?.value);
  const minute = Number(parts.find((part) => part.type === 'minute')?.value);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return hour * 60 + minute;
}

function quietHoursActive(settings, now = Date.now()) {
  const quiet = settings?.quiet_hours;
  if (!quiet?.enabled) return false;
  const start = minutesOfDay(quiet.start);
  const end = minutesOfDay(quiet.end);
  if (start === null || end === null || start === end) return false;
  const current = localMinutes(now, quiet.timezone);
  if (current === null) return false;
  return start < end ? current >= start && current < end : current >= start || current < end;
}

function shouldNotify(event, settings, now = Date.now()) {
  const normalized = normalizeSettings(settings);
  if (!normalized.enabled) return false;
  if (quietHoursActive(normalized, now)) return false;
  const workItemId = clean(event?.work_item_id);
  if (workItemId && normalized.muted_work_item_ids.includes(workItemId)) return false;
  return true;
}

class WorkItemNotificationSettingsStore {
  constructor({ filePath = null, clock = () => Date.now() } = {}) {
    this.filePath = filePath;
    this.clock = clock;
    this.settings = defaultSettings();
    if (this.filePath) this.load();
  }

  load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      this.settings = normalizeSettings(parsed?.settings, defaultSettings());
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return;
      throw new Error(`Work Item notification settings are unreadable: ${error.message}`);
    }
  }

  persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    const content = JSON.stringify({ version: SETTINGS_VERSION, settings: this.settings }, null, 2);
    fs.writeFileSync(tempPath, `${content}\n`, { mode: 0o600 });
    fs.renameSync(tempPath, this.filePath);
    fs.chmodSync(this.filePath, 0o600);
  }

  get() {
    return structuredClone(this.settings);
  }

  update(patch = {}) {
    const raw = patch && typeof patch === 'object' ? patch : {};
    const merged = {
      ...this.settings,
      ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
      ...(raw.quiet_hours && typeof raw.quiet_hours === 'object'
        ? { quiet_hours: { ...this.settings.quiet_hours, ...raw.quiet_hours } }
        : {}),
      ...(Array.isArray(raw.muted_work_item_ids) ? { muted_work_item_ids: raw.muted_work_item_ids } : {}),
    };
    this.settings = normalizeSettings(merged, defaultSettings());
    this.persist();
    return this.get();
  }

  setMuted(workItemId, muted) {
    const id = clean(workItemId);
    if (!id) return this.get();
    const ids = new Set(this.settings.muted_work_item_ids);
    if (muted) ids.add(id);
    else ids.delete(id);
    return this.update({ muted_work_item_ids: [...ids] });
  }

  shouldNotify(event, now = this.clock()) {
    return shouldNotify(event, this.settings, now);
  }
}

module.exports = {
  SETTINGS_VERSION,
  WorkItemNotificationSettingsStore,
  currentTimeZone,
  defaultSettings,
  normalizeQuietHours,
  isValidTime,
  normalizeSettings,
  quietHoursActive,
  shouldNotify,
  validTimeZone,
};
