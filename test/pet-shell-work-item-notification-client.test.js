const test = require('node:test');
const assert = require('node:assert/strict');

const { createWorkItemNotificationClient } = require('../desktop/lib/work-item-notification-client');

function fakeHttp(responses) {
  const calls = [];
  function httpRequest(options, callback) {
    const body = {
      text: '',
      on() {
        return this;
      },
      write(value) {
        this.text += value;
      },
      end() {},
    };
    const req = {
      on() {
        return this;
      },
      destroy() {},
      write(value) {
        body.text += value;
      },
      end() {
        const response = responses.shift() || {};
        const res = {
          on(event, listener) {
            if (event === 'data') listener(JSON.stringify(response));
            if (event === 'end') listener();
            return res;
          },
        };
        callback(res);
      },
    };
    calls.push({ options, body, req });
    return req;
  }
  return { calls, httpRequest };
}

test('desktop notification client reads settings, updates them and lists Work Items', async () => {
  const h = fakeHttp([
    { settings: { enabled: true, quiet_hours: {}, muted_work_item_ids: [] } },
    { settings: { enabled: false, quiet_hours: {}, muted_work_item_ids: ['w1'] } },
    { items: [{ work_item_id: 'w1', title: '任务一' }] },
  ]);
  const client = createWorkItemNotificationClient({ httpRequest: h.httpRequest });
  assert.equal((await client.getSettings()).settings.enabled, true);
  assert.equal((await client.updateSettings({ enabled: false })).settings.enabled, false);
  assert.equal((await client.listWorkItems()).items[0].work_item_id, 'w1');
  assert.equal(h.calls[0].options.path, '/api/work-items/notification-settings');
  assert.equal(h.calls[1].options.method, 'PUT');
  assert.match(h.calls[1].body.text, /"enabled":false/);
  assert.equal(h.calls[2].options.path, '/api/work-items?include_low_confidence=1');
});

test('bubble query uses the same default Work Items URL as Attention, tray query stays unchanged', async () => {
  const h = fakeHttp([{ items: [] }, { items: [] }]);
  const client = createWorkItemNotificationClient({ httpRequest: h.httpRequest });
  await client.listBubbleItems();
  await client.listWorkItems();
  assert.equal(h.calls[0].options.path, '/api/work-items');
  assert.equal(h.calls[0].options.method, 'GET');
  assert.equal(h.calls[1].options.path, '/api/work-items?include_low_confidence=1');
});

test('HTTP failures, partial bodies and timeouts always settle bubble requests', async () => {
  const { EventEmitter } = require('node:events');
  for (const mode of ['http', 'aborted', 'close', 'timeout', 'deadline', 'parse', 'request-error']) {
    let deadline;
    let cleared = false;
    const response = new EventEmitter();
    response.statusCode = mode === 'http' ? 500 : 200;
    const req = new EventEmitter();
    let destroyed = false;
    req.destroy = () => {
      destroyed = true;
    };
    req.end = () => {
      if (mode === 'deadline') {
        deadline();
        return;
      }
      if (mode === 'timeout') {
        req.emit('timeout');
        return;
      }
      if (mode === 'request-error') {
        req.emit('error', new Error('offline'));
        return;
      }
      response.emit('data', mode === 'parse' ? '{' : '{"items":[]}');
      response.emit(mode === 'aborted' ? 'aborted' : mode === 'close' ? 'close' : 'end');
    };
    const client = createWorkItemNotificationClient({
      httpRequest: (_options, callback) => {
        callback(response);
        return req;
      },
      setTimeoutFn: (fn) => {
        deadline = fn;
        return 1;
      },
      clearTimeoutFn: () => {
        cleared = true;
      },
    });
    const result = await client.listBubbleItems();
    assert.equal(result.ok, false, mode);
    assert.equal(cleared, true, mode);
    if (['timeout', 'deadline'].includes(mode)) assert.equal(destroyed, true);
    response.emit('end'); // a late end cannot change the already settled error
    assert.equal(result.ok, false);
  }
});
