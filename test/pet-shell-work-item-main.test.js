const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { workItemUrl } = require('../desktop/lib/work-item-notification');
const { createWorkItemBubbles } = require('../desktop/lib/work-item-bubbles');
const source = fs.readFileSync(path.join(__dirname, '../desktop/main.js'), 'utf8');
function functionSource(name, next) {
  return source.slice(
    source.indexOf(`async function ${name}(`),
    source.indexOf(next, source.indexOf(`async function ${name}(`))
  );
}

test('main opens only a known item through the fixed Attention URL and reports failures', async () => {
  const calls = [];
  const events = [];
  let reject = false;
  const context = vm.createContext({
    workItemBubbles: { snapshot: () => ({ items: [{ work_item_id: 'work-item-a' }] }) },
    config: { HOST: '127.0.0.1', PORT: 3800 },
    workItemUrl,
    shell: {
      openExternal: async (url) => {
        calls.push(url);
        if (reject) throw new Error('failed');
      },
    },
    send: (channel, result) => events.push({ channel, result }),
  });
  vm.runInContext(functionSource('handleOpenWorkItem', '// ---------- 忽略会话'), context);
  for (const payload of [
    null,
    { workItemId: 'http://evil.invalid' },
    { workItemId: 'removed' },
    { workItemId: { toString: () => 'work-item-a' } },
  ]) {
    assert.equal((await context.handleOpenWorkItem(payload)).ok, false);
  }
  assert.equal(calls.length, 0);
  assert.equal((await context.handleOpenWorkItem({ workItemId: 'work-item-a', url: 'http://evil.invalid' })).ok, true);
  assert.equal(calls[0], 'http://127.0.0.1:3800/?view=attention&work_item_id=work-item-a');
  reject = true;
  assert.equal((await context.handleOpenWorkItem({ workItemId: 'work-item-a' })).ok, false);
  assert.equal(events.at(-1).channel, 'pet:open-result');
});

test('main periodic/event refresh shares in-flight requests and publishes only bubble snapshots', async () => {
  const waits = [];
  const changes = [];
  let settingsCalls = 0;
  let trayCalls = 0;
  const bubbles = createWorkItemBubbles({
    loadItems: () => new Promise((resolve) => waits.push(resolve)),
    onChange: (s) => changes.push(s),
  });
  const context = vm.createContext({
    workItemNotificationClient: {
      getSettings: async () => {
        settingsCalls++;
        return { settings: { enabled: true } };
      },
      listWorkItems: async () => {
        trayCalls++;
        return { items: ['tray-only'] };
      },
    },
    workItemBubbles: bubbles,
    refreshTrayMenu: () => {},
    watchdogStopped: false,
  });
  vm.runInContext(
    `let workItemRefreshInFlight = null; let workItemRefreshAgain = false; let workItemNotificationSettings = null; let trayWorkItems = [];\n${functionSource('refreshWorkItemNotificationState', '\nfunction scheduleWorkItemNotificationRefresh')}`,
    context
  );
  const a = context.refreshWorkItemNotificationState();
  await new Promise((resolve) => setImmediate(resolve));
  const b = context.refreshWorkItemNotificationState();
  assert.equal(settingsCalls, 1);
  assert.equal(trayCalls, 1);
  waits.shift()({
    items: [{ work_item_id: 'a', title: 'A', platform: 'codex', kind: 'blocked', priority: 'high', reason: 'test' }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settingsCalls, 2);
  assert.equal(trayCalls, 2);
  waits.shift()({ items: [] });
  await Promise.all([a, b]);
  assert.deepEqual(changes.at(-1).items, []);
  assert.equal(vm.runInContext('trayWorkItems[0]', context), 'tray-only');
});
