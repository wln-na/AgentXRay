const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const pickerSource = fs.readFileSync(path.join(ROOT, 'frontend/src/components/SessionPickerDialog.tsx'), 'utf8');
const barSource = fs.readFileSync(path.join(ROOT, 'frontend/src/components/PlatformBar.tsx'), 'utf8');

describe('session picker UI contract', () => {
  it('exposes the top bar entry and refreshable picker dialog', () => {
    assert.match(barSource, /data-testid="session-picker-trigger"/);
    assert.match(barSource, /<SessionPickerDialog open=\{sessionPickerOpen\}/);
    assert.match(pickerSource, /data-testid="session-picker-dialog"/);
    assert.match(pickerSource, /data-testid="session-picker-refresh"/);
  });

  it('supports platform filters, recent sessions and the requested empty state', () => {
    assert.match(pickerSource, /data-testid="session-picker-platform-all"/);
    assert.match(pickerSource, /data-testid="session-picker-platform"/);
    assert.match(pickerSource, /最近使用 · 全平台/);
    assert.match(pickerSource, /没有匹配的会话/);
    assert.match(pickerSource, /未发现会话/);
  });

  it('searches title, path and id while preserving the selected platform and project scope', () => {
    assert.match(pickerSource, /按会话名称、路径或完整会话 ID 搜索/);
    assert.match(pickerSource, /session-picker-id-search-hint/);
    assert.match(pickerSource, /支持输入完整会话 ID 直接定位/);
    assert.match(pickerSource, /ids:\s*JSON\.stringify\(\[exactId\]\)/);
    assert.match(pickerSource, /正在按完整会话 ID 查找/);
    assert.match(pickerSource, /setPlatform\(item\.platform\)/);
    assert.match(pickerSource, /store\.setSelectedAgent\(item\.agent \|\| ['"]{2}\)/);
    assert.match(pickerSource, /next\.setSessionProject\(ALL_PROJECTS\)/);
    assert.match(pickerSource, /next\.updateSessionScope\(\{/);
    assert.match(pickerSource, /next\.setSelectedSessionId\(item\.session\.id\)/);
  });

  it('truncates long text and keeps full values available through title attributes', () => {
    assert.match(pickerSource, /truncateId\(item\.session\.id\)/);
    assert.match(pickerSource, /title=\{item\.session\.cwd \|\| ['"]{2}\}/);
    assert.match(pickerSource, /title=\{sessionRowLabel\(item\)\}/);
  });

  it('exposes the same project, status and date filter dimensions as the session list', () => {
    assert.match(pickerSource, /data-testid="session-picker-project-selector"/);
    assert.match(pickerSource, /data-testid="session-picker-project-option"/);
    assert.match(pickerSource, /data-testid=\{`session-picker-status-\$\{kind\}`\}/);
    assert.match(pickerSource, /aria-label="筛选年份"/);
    assert.match(pickerSource, /aria-label="筛选月份"/);
    assert.match(pickerSource, /countSessionPickerStatuses/);
  });
});
