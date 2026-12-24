const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const { createRuntime, inspectAgents, supervise, createAwake } = require('../lib/feishu-runtime');
const { createBridge } = require('../lib/feishu');
const { transport } = require('../lib/feishu-channel');
const { validateResponse } = require('../lib/contracts');
const { setImmediate: flush } = require('node:timers/promises');

const credentials = { appId: 'cli_fixture', appSecret: 'fixture', owner: 'ou_owner', replies: true };
const target = {
  id: 'a',
  platform: 'codex',
  sessionId: 'one',
  reply: true,
  chatId: 'group',
  rootMessageId: 'root',
  groupType: 'group',
  cockpitTopic: { chatId: 'cockpit', rootMessageId: 'topic' },
  cursor: 1,
};
const up = { state: 'connected' };

test('sleep readiness requires live heartbeat, bot identity, current scans and exact agents for every binding', async () => {
  let now = 0,
    bot = true,
    online = true;
  const clock = () => now;
  const monitor = createRuntime({
    mode: 'always-on',
    clock,
    replies: true,
    identity: () => bot,
    probe: () => new Map([['a', online ? 'online' : 'unloaded']]),
  });
  const view = () => monitor.snapshot([target], up, false);
  assert.equal(view().sleepSafe, false);
  monitor.pulse('connected');
  await monitor.refresh([target]);
  assert.equal(view().sleepSafe, false);
  monitor.observe(target, true);
  assert.equal(view().sleepSafe, true);
  assert.equal(monitor.snapshot([target], up, true).sleepSafe, false);
  assert.equal(monitor.snapshot([target, { ...target, id: 'b' }], up, false).sleepSafe, false);
  assert.equal(monitor.snapshot([], up, false).sleepSafe, false);
  assert.equal(monitor.snapshot([target], { state: 'reconnecting' }, false).sleepSafe, false);
  const heartbeat = view().lastSeen;
  now += 31000;
  assert.equal(view().lastSeen, heartbeat);
  assert.equal(view().sleepSafe, false);
  assert.equal(monitor.pulse('connected'), true);
  assert.equal(view().gapSeconds, 31);
  now += 5000;
  monitor.pulse('connected');
  monitor.observe(target, true);
  assert.equal(view().sleepSafe, false);
  await monitor.refresh([target]);
  assert.equal(view().sleepSafe, true);
  assert.equal(view().recoveredAt, new Date(now).toISOString());
  bot = false;
  await monitor.refresh([target], true);
  assert.equal(view().sleepSafe, false);
  bot = true;
  online = false;
  await monitor.refresh([target], true);
  assert.match(monitor.targetStatus(target).detail, /未加载/);
  assert.equal(view().sleepSafe, false);
});

test('Codex inspection only reads exact thread metadata and never resumes the session', async () => {
  const methods = [];
  let closed = 0;
  const codex = () => ({
    connect: async () => {},
    close: () => closed++,
    request: async (method, params) => {
      methods.push([method, params.includeTurns]);
      const id = params.threadId;
      return { thread: { id: id === 'wrong' ? 'other' : id, status: { type: id } } };
    },
  });
  const results = await inspectAgents(
    ['active', 'idle', 'notLoaded', 'wrong'].map((id) => ({ platform: 'codex', id, sessionId: id })),
    { codex }
  );
  assert.deepEqual(
    [...results],
    [
      ['active', 'busy'],
      ['idle', 'online'],
      ['notLoaded', 'unloaded'],
    ]
  );
  assert.deepEqual(methods, Array(4).fill(['thread/read', false]));
  assert.equal(closed, 1);
});

test('recovery fences old SDK handlers, defers to normal retry, backs off and stops permanently', async () => {
  let now = 0,
    state = 'connected',
    opened = 0,
    closed = 0;
  const handlers = [],
    messages = [];
  class WSClient {
    start() {
      opened++;
      return Promise.resolve();
    }
    getConnectionStatus() {
      return { state };
    }
    close() {
      closed++;
    }
  }
  class EventDispatcher {
    register(h) {
      handlers.push(h);
      return this;
    }
  }
  const channel = transport(credentials, { Client: class {}, WSClient, EventDispatcher, LoggerLevel: { fatal: 1 } });
  const monitor = supervise({
    clock: () => now,
    listen: () => channel.listen((m) => messages.push(m)),
    state: () => channel.listenerStatus().state,
  });
  monitor.pulse();
  state = 'reconnecting';
  monitor.pulse();
  now += 120000;
  monitor.pulse();
  assert.equal(opened, 1);
  state = 'connected';
  monitor.pulse();
  monitor.pulse(true);
  assert.equal(opened, 2);
  assert.equal(closed, 1);
  await handlers[0]['im.message.receive_v1']('stale');
  await handlers[1]['im.message.receive_v1']('new');
  assert.deepEqual(messages, ['new']);
  state = 'failed';
  monitor.pulse();
  now += 5000;
  monitor.pulse();
  assert.equal(opened, 3);
  monitor.pulse();
  now += 5000;
  monitor.pulse();
  assert.equal(opened, 3);
  now += 5000;
  monitor.pulse();
  assert.equal(opened, 4);
  monitor.stop();
  monitor.pulse(true);
  assert.equal(closed, 4);
  assert.equal(opened, 4);
});

test('awake lease limits arguments, releases on expiry, unexpected exit and service stop', async () => {
  let now = 0;
  const children = [];
  const awake = createAwake({
    platform: 'darwin',
    clock: () => now,
    launch: (bin, args) => {
      assert.equal(bin, '/usr/bin/caffeinate');
      assert.deepEqual(args, ['-i', '-t', '1800', '-w', String(process.pid)]);
      const child = new EventEmitter();
      child.kill = () => {
        child.killed = true;
      };
      children.push(child);
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });
  await assert.rejects(awake.set('30'));
  await assert.rejects(awake.set(20));
  await awake.set(30);
  await assert.rejects(awake.set(60));
  assert.equal(awake.status().until, new Date(1800000).toISOString());
  now = 1800000;
  assert.equal(awake.status().until, undefined);
  assert.equal(children[0].killed, true);
  await awake.set(30);
  children[0].emit('exit');
  assert.ok(awake.status().until);
  children[1].emit('exit');
  assert.equal(awake.status().until, undefined);
  await awake.set(30);
  awake.stop();
  assert.equal(children[2].killed, true);
  await assert.rejects(awake.set(30));
  await assert.rejects(createAwake({ platform: 'linux' }).set(60));
});

test('actual bridge handles a time jump and duplicate recovery without replaying delivered notices', async () => {
  let now = 1000,
    listener = 'connected',
    fail = true;
  const ids = [];
  const data = {
    targets: [{ ...target }],
    cockpit: { chatId: 'cockpit', rootMessageId: 'intro' },
    links: [],
    seen: [],
  };
  const bridge = createBridge({
    credentials,
    database: { load: () => data, save() {} },
    clock: () => now,
    listenerStatus: () => ({ state: listener }),
    inspectAgents: async () => new Map([['a', 'online']]),
    botIdentity: async () => 'ou_bot',
    scan: async (_, prev) =>
      prev === 1 ? { cursor: 2, notice: { text: 'work done', status: 'completed' } } : { cursor: prev },
    createTopic: assert.fail,
    compose: { send: assert.fail },
    sendToChat: async () => {
      ids.push('session');
      return 'receipt';
    },
    replyTo: async (_, __, id) => {
      ids.push(id);
      if (fail) throw Error('offline');
      return 'receipt2';
    },
  });
  bridge.pulse();
  await bridge.tick();
  await flush();
  assert.equal(bridge.status().targets[0].error, true);
  now += 100000;
  listener = 'reconnecting';
  assert.equal(bridge.pulse(), true);
  listener = 'connected';
  now += 5000;
  bridge.pulse();
  fail = false;
  await bridge.tick();
  await bridge.tick();
  await flush();
  const status = bridge.status();
  validateResponse('feishu.status', status);
  assert.equal(status.runtime.sleepSafe, false);
  assert.equal(status.runtime.online, 1);
  assert.equal(status.runtime.gapSeconds, 100);
  assert.equal(status.targets[0].error, false);
  assert.deepEqual(ids, ['session', ids[1], ids[1]]);
  bridge.stop();
});
