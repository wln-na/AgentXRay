const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setup } = require('../bin/feishu');
const { createBridge, store } = require('../lib/feishu');
const { transport } = require('../lib/feishu-channel');
const { startServer } = require('./helpers');

const credentials = { appId: 'cli_test', appSecret: 'fixture-only', owner: 'ou_owner', replies: true };
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-feishu-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, database: store(dir) };
}
test('registration creates only, fails closed on missing owner, never overwrites', async (t) => {
  const { dir, database } = scratch(t);
  const register = async (opts) => {
    assert.equal(opts.createOnly, true);
    assert.equal(opts.addons.preset, false);
    assert.deepEqual(opts.addons.scopes.tenant, ['im:message:send_as_bot']);
    return { client_id: 'cli_test', client_secret: 'fixture-only', user_info: { open_id: 'ou_owner' } };
  };
  await assert.rejects(setup({ database, register: async () => ({ client_id: 'cli_test', client_secret: 'fake' }) }));
  await setup({ database, register });
  assert.equal(database.credentials().replies, false);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'bot.json')).mode & 0o777, 0o600);
  await assert.rejects(setup({ database, register }));
});

test('SDK sends only to the registered owner; fails on missing receipt', async () => {
  let payload;
  class Client {
    im = {
      message: {
        create: async (req) => {
          payload = req;
          return { code: 0, data: { message_id: 'om_1' } };
        },
      },
    };
  }
  const sdk = { Client, Domain: { Feishu: 'feishu' }, LoggerLevel: { fatal: 0 } };
  const channel = transport(credentials, sdk);
  assert.equal(await channel.send('hello', 'uuid'), 'om_1');
  assert.equal(payload.params.receive_id_type, 'open_id');
  assert.equal(payload.data.receive_id, credentials.owner);
  assert.equal(payload.data.msg_type, 'interactive');
  assert.equal(JSON.parse(payload.data.content).body.elements[0].content, 'hello');
  sdk.Client = class {
    im = { message: { create: async () => ({ code: 123 }) } };
  };
  await assert.rejects(transport(credentials, sdk).send('hello', 'uuid'));
});

test('Feishu card status updates patch the original message', async () => {
  let payload;
  class Client {
    im = {
      message: {
        patch: async (request) => {
          payload = request;
          return { code: 0, data: { message_id: request.path.message_id } };
        },
      },
    };
  }
  const channel = transport(credentials, { Client, Domain: { Feishu: 'feishu' }, LoggerLevel: { fatal: 0 } });
  assert.equal(await channel.updateCard('om_status', { schema: '2.0', body: { elements: [] } }), 'om_status');
  assert.equal(payload.path.message_id, 'om_status');
  assert.deepEqual(JSON.parse(payload.data.content), { schema: '2.0', body: { elements: [] } });
});

test('Feishu listener registers message events and forwards the received payload', async () => {
  let handlers;
  let started = false;
  class Client {
    im = { message: { create: async () => ({ code: 0, data: { message_id: 'om_1' } }) } };
  }
  class EventDispatcher {
    register(value) {
      handlers = value;
      return this;
    }
  }
  class WSClient {
    start() {
      started = true;
      return Promise.resolve();
    }
    close() {}
  }
  const sdk = {
    Client,
    EventDispatcher,
    WSClient,
    Domain: { Feishu: 'feishu' },
    LoggerLevel: { fatal: 0 },
  };
  const received = [];
  const channel = transport(credentials, sdk);
  const close = channel.listen(async (event) => received.push(event));
  const event = { sender: { sender_id: { open_id: credentials.owner } }, message: { message_id: 'm1' } };
  await handlers['im.message.receive_v1'](event);
  assert.equal(started, true);
  assert.equal(channel.listenerStatus().state, 'connected');
  assert.deepEqual(received, [event]);
  assert.equal(typeof handlers['card.action.trigger'], 'function');
  close();
  assert.equal(channel.listenerStatus().state, 'stopped');
});

function fixture(t) {
  const { dir, database } = scratch(t);
  const sent = [],
    submitted = [];
  let now = 100000000,
    fail = false;
  const deps = {
    credentials,
    database,
    clock: () => now,
    scan: async (_, prev) =>
      prev === 1
        ? { cursor: 2, notice: { status: 'completed', text: 'token=private-example\nfinal reply' } }
        : { cursor: prev ?? 1 },
    send: async (text, uuid) => {
      sent.push({ text, uuid });
      if (fail) throw new Error('offline');
      return `om_${sent.length}`;
    },
    compose: {
      send: async (input) => {
        submitted.push(input);
        return { body: { accepted: true } };
      },
    },
  };
  const event = (id, parent = 'om_1', text = '继续') => ({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: id,
      parent_id: parent,
      create_time: String(now),
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  });
  return {
    bridge: createBridge(deps),
    restart: () => createBridge(deps),
    sent,
    submitted,
    dir,
    event,
    expire: () => {
      now += 86400001;
    },
    offline: (value) => {
      fail = value;
    },
  };
}
const target = { platform: 'codex', sessionId: 'fixture-1', mode: 'reply' };

test('multiple targets keep independent generations and unbinding one target preserves the other', async (t) => {
  const { database } = scratch(t);
  const scans = [];
  const bridge = createBridge({
    credentials,
    database,
    scan: async (target, previous) => {
      scans.push({ ...target, previous });
      return { cursor: previous ? previous + 1 : 1 };
    },
    send: async () => 'om_unused',
    compose: { send: async () => ({ body: { accepted: true } }) },
  });
  await bridge.follow({ platform: 'codex', sessionId: 'session-a', mode: 'reply' });
  await bridge.follow({ platform: 'claude-code', sessionId: 'session-b', mode: 'reply' });
  assert.deepEqual(
    bridge.status().targets.map(({ platform, sessionId, reply }) => ({ platform, sessionId, reply })),
    [
      { platform: 'codex', sessionId: 'session-a', reply: true },
      { platform: 'claude-code', sessionId: 'session-b', reply: true },
    ]
  );
  const firstIds = bridge.status().targets.map((target) => target.sessionId);
  await bridge.follow({ platform: 'codex', sessionId: 'session-a', mode: 'off' });
  assert.deepEqual(
    bridge.status().targets.map((target) => target.sessionId),
    ['session-b']
  );
  await bridge.follow({ platform: 'codex', sessionId: 'session-a', mode: 'reply' });
  const nextIds = bridge.status().targets.map((target) => target.sessionId);
  assert.deepEqual(nextIds.sort(), firstIds.sort());
  assert.equal(new Set(scans.map(({ platform, sessionId }) => `${platform}:${sessionId}`)).size, 2);
  t.diagnostic(
    'This is the current multi-target storage baseline; chat-scoped adopt/group tests require the new interface.'
  );
});

test('no history replay, redacted retries, no raw content persisted', async (t) => {
  const f = fixture(t);
  await f.bridge.follow(target);
  assert.equal(f.sent.length, 0);
  f.offline(true);
  await f.bridge.tick();
  assert.equal(f.bridge.status().targets[0].error, true);
  f.offline(false);
  await f.bridge.tick();
  await f.restart().tick();
  assert.equal(f.sent.length, 2);
  assert.equal(f.sent[0].uuid, f.sent[1].uuid);
  assert.doesNotMatch(f.sent[0].text, /private-example/);
  assert.equal(f.sent[0].text, '[已隐藏敏感行]\nfinal reply');
  assert.doesNotMatch(
    fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'),
    /final reply|private-example|fixture-only/
  );
});

test('owner DM can dispatch the single reply target and deduplicates repeated message ids', async (t) => {
  const f = fixture(t);
  await f.bridge.follow(target);
  await f.bridge.tick();
  const group = f.event('group');
  group.message.chat_type = 'group';
  const foreign = f.event('foreign');
  foreign.sender.sender_id.open_id = 'ou_other';
  const stale = f.event('stale');
  stale.message.create_time = '1';
  for (const msg of [group, foreign, stale]) await f.bridge.receive(msg);
  assert.equal(f.sent.length, 1);
  await f.bridge.receive(f.event('wrong', 'om_unknown'));
  assert.equal(f.submitted.length, 0);
  await f.bridge.receive(f.event('direct', null));
  assert.equal(f.submitted.length, 1);
  await f.bridge.receive(f.event('list', null, '/sessions'));
  assert.match(f.sent.at(-1).text, /codex/);
  assert.equal(f.submitted.length, 1);
  await f.bridge.receive(f.event('valid'));
  await f.restart().receive(f.event('valid'));
  assert.equal(f.submitted.length, 2);
  assert.equal(f.submitted[1].sessionId, target.sessionId);
  await f.bridge.follow({ ...target, mode: 'off' });
  await f.bridge.receive(f.event('removed'));
  assert.equal(f.submitted.length, 2);
  await f.bridge.follow(target);
  await f.bridge.tick();
  const id = `om_${f.sent.length}`;
  f.expire();
  const expired = f.event('expired', id);
  await f.bridge.receive(expired);
  assert.equal(f.submitted.length, 2);
  await assert.rejects(f.bridge.follow({ ...target, platform: 'dsh' }));
});

test('adopt creates an isolated topic group and routes group text to its target', async (t) => {
  const { database } = scratch(t);
  const groups = [];
  const messages = [];
  const bridge = createBridge({
    credentials,
    database,
    scan: async (_target, previous) => ({ cursor: previous || 1 }),
    discover: async () => [{ platform: 'codex', sessionId: 'group-session', label: 'Codex · group' }],
    send: async (text) => {
      messages.push({ to: 'owner', text });
      return `dm-${messages.length}`;
    },
    createTopicGroup: async (name, uuid) => {
      groups.push({ name, uuid });
      return { chatId: 'oc_group' };
    },
    sendToChat: async (chatId, text, uuid) => {
      messages.push({ to: chatId, text, uuid });
      return `om-${messages.length}`;
    },
    compose: {
      send: async (input) => {
        messages.push({ to: 'compose', input });
        return { body: { accepted: true } };
      },
    },
  });
  await bridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'm1',
      chat_id: 'p2p',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: '/adopt' }),
    },
  });
  const candidate = messages.at(-1).text.match(/([a-f0-9]{12})/)[1];
  await bridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'm2',
      chat_id: 'p2p',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: `/adopt ${candidate}` }),
    },
  });
  assert.equal(groups.length, 1);
  assert.equal(bridge.status().targets[0].chatId, 'oc_group');
  await bridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'm3',
      chat_id: 'oc_group',
      chat_type: 'group',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: '继续当前任务' }),
    },
  });
  assert.equal(messages.find((item) => item.to === 'compose').input.sessionId, 'group-session');
});

test('tracked reply session creates one session group and one cockpit group', async (t) => {
  const { database } = scratch(t);
  const groups = [];
  const messages = [];
  const submitted = [];
  const bridge = createBridge({
    credentials,
    database,
    scan: async () => ({ cursor: 1 }),
    send: async (text, uuid) => {
      messages.push({ to: 'owner', text, uuid });
      return `dm-${messages.length}`;
    },
    sendToChat: async (chatId, text, uuid) => {
      messages.push({ to: chatId, text, uuid });
      return `om-${messages.length}`;
    },
    createTopicGroup: async (name, uuid) => {
      groups.push({ kind: 'session', name, uuid });
      return { chatId: 'oc_session' };
    },
    createCockpitGroup: async (uuid) => {
      groups.push({ kind: 'cockpit', uuid });
      return { chatId: 'oc_cockpit' };
    },
    botIdentity: async () => 'ou_bot',
    runtimeMode: 'always-on',
    compose: {
      send: async (input) => {
        submitted.push(input);
        return { body: { accepted: true } };
      },
    },
  });
  await bridge.follow({ platform: 'codex', sessionId: 'sleep-safe-session', mode: 'reply' });
  assert.deepEqual(
    groups.map(({ kind }) => kind),
    ['session', 'cockpit']
  );
  assert.deepEqual(bridge.status().runtime.mode, 'always-on');
  assert.equal(bridge.status().runtime.sleepSafe, false); // Mode alone is insufficient.
  assert.equal(bridge.status().cockpit.chatId, 'oc_cockpit');
  assert.equal(bridge.status().targets[0].chatId, 'oc_session');

  const event = (id, chatId, chatType, text) => ({
    sender: { sender_type: 'user', sender_id: { open_id: credentials.owner } },
    message: {
      message_id: id,
      chat_id: chatId,
      chat_type: chatType,
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text }),
    },
  });
  await bridge.receive(event('dm', 'oc_dm', 'p2p', '直接继续'));
  await bridge.receive(
    event('dm-send', 'oc_dm', 'p2p', `/send ${bridge.status().targets[0].sessionId.slice(-8)} 私聊指定继续`)
  );
  await bridge.receive(event('mention', 'oc_session', 'group', '<at user_id="ou_bot">AgentXRay</at> 群内继续'));
  await bridge.receive(
    event(
      'cockpit',
      'oc_cockpit',
      'group',
      `<at user_id="ou_bot">AgentXRay</at> /send ${bridge.status().targets[0].sessionId.slice(-8)} 驾驶舱继续`
    )
  );
  assert.deepEqual(
    submitted.map(({ prompt }) => prompt),
    ['直接继续', '私聊指定继续', '群内继续', '驾驶舱继续']
  );
  assert.equal(bridge.status().lastInbound.route, 'cockpit');
  assert.equal(bridge.status().lastInbound.status, 'accepted');
});

test('an ordinary group is recreated only after confirmation of a disbanded group', async (t) => {
  const { database } = scratch(t);
  const created = [];
  let replyAttempts = 0;
  let noticePending = true;
  const bridge = createBridge({
    credentials,
    database,
    scan: async (_target, previous) => {
      if (previous && noticePending) {
        noticePending = false;
        return { cursor: 2, notice: { status: 'completed', text: 'result' } };
      }
      return { cursor: previous || 1 };
    },
    createTopicGroup: async (name, uuid, groupType) => {
      created.push({ name, uuid, groupType });
      return { chatId: `oc_group_${created.length}` };
    },
    replyTo: async () => assert.fail('ordinary chats must receive top-level messages'),
    sendToChat: async (_, text) => {
      if (text !== 'result') return `root_${created.length}`;
      replyAttempts++;
      if (replyAttempts === 1) throw Object.assign(new Error('chat disbanded'), { code: 232009 });
      return 'reply';
    },
    send: async () => 'dm',
  });
  await bridge.follow({ platform: 'codex', sessionId: 'ordinary-session', mode: 'notify', groupType: 'group' });
  assert.equal(created[0].groupType, 'group');
  assert.equal(bridge.status().targets[0].groupType, 'group');
  await bridge.tick();
  assert.equal(created.length, 1);
  const issue = bridge.status().targets[0].issue;
  assert.equal(issue.rebuild, true);
  await bridge.repairGroup(issue.id);
  await assert.rejects(bridge.repairGroup(issue.id));
  assert.equal(created.length, 2);
  assert.equal(bridge.status().targets[0].chatId, 'oc_group_2');
});

test('unbind accepts a pasted /sessions row as well as the short handle', async (t) => {
  const { database } = scratch(t);
  database.save({
    appId: credentials.appId,
    links: [],
    seen: [],
    targets: [
      {
        id: '12345678-0000-4000-8000-000000000001',
        platform: 'codex',
        sessionId: 'session-a1b2c3d4',
        reply: true,
        cursor: 1,
      },
    ],
  });
  const bridge = createBridge({
    credentials,
    database,
    send: async () => 'dm-receipt',
    scan: async (_target, cursor) => ({ cursor: cursor || 1 }),
  });
  await bridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: credentials.owner } },
    message: {
      message_id: 'unbind-pasted-row',
      chat_id: 'dm',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: '/unbind 12345678 · codex · a1b2c3d4 · 可回复' }),
    },
  });
  assert.equal(bridge.status().targets.length, 0);
});

test('sessions uses a stable session-id card with a confirmed unbind action', async (t) => {
  const { database } = scratch(t);
  const cards = [];
  database.save({
    appId: credentials.appId,
    links: [],
    seen: [],
    targets: [
      {
        id: 'random-binding-id',
        platform: 'codex',
        sessionId: 'stable-session-id',
        reply: true,
        groupType: 'group',
        cursor: 1,
      },
    ],
  });
  const bridge = createBridge({
    credentials,
    database,
    send: async () => 'dm-receipt',
    sendCard: async (_chatId, card) => {
      cards.push(card);
      return 'card-receipt';
    },
  });
  await bridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: credentials.owner } },
    message: {
      message_id: 'sessions-card',
      chat_id: 'dm',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: '/sessions' }),
    },
  });
  const button = cards[0].body.elements[0].columns[1].elements[0];
  assert.deepEqual(button.behaviors[0].value, {
    action: 'unbind',
    platform: 'codex',
    sessionId: 'stable-session-id',
  });
  await bridge.receiveCardAction({
    operator: { open_id: credentials.owner },
    context: { open_chat_id: 'dm', open_message_id: 'card-receipt' },
    action: { value: button.behaviors[0].value },
  });
  assert.equal(bridge.status().targets.length, 0);
});

test('unbind notifies both the session group and its cockpit topic', async (t) => {
  const { database } = scratch(t);
  const replies = [];
  database.save({
    appId: credentials.appId,
    links: [],
    seen: [],
    targets: [
      {
        id: 'random-binding-id',
        platform: 'codex',
        sessionId: 'notify-session',
        reply: true,
        chatId: 'session-chat',
        rootMessageId: 'session-root',
        cockpitTopic: { chatId: 'cockpit-chat', rootMessageId: 'cockpit-root', threadId: 'thread' },
        cursor: 1,
      },
    ],
  });
  const bridge = createBridge({
    credentials,
    database,
    send: async () => 'dm-receipt',
    replyTo: async (root, text) => {
      replies.push({ root, text });
      return `reply-${replies.length}`;
    },
  });
  await bridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: credentials.owner } },
    message: {
      message_id: 'unbind-notify',
      chat_id: 'dm',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: '/unbind codex:notify-session' }),
    },
  });
  assert.deepEqual(
    replies.map((item) => item.root),
    ['session-root', 'cockpit-root']
  );
  assert.ok(replies.every((item) => item.text.includes('已解除绑定')));
  assert.equal(bridge.status().targets.length, 0);
});

test('successful notifications remain deduplicated after a bridge restart', async (t) => {
  const { database } = scratch(t);
  const sent = [];
  const deps = {
    credentials,
    database,
    scan: async (_target, previous) =>
      previous === 1 ? { cursor: 2, notice: { status: 'completed', text: 'done' } } : { cursor: previous ?? 1 },
    send: async (text, uuid) => {
      sent.push({ text, uuid });
      return `om-${sent.length}`;
    },
    compose: { send: async () => ({ body: { accepted: true } }) },
  };
  const first = createBridge(deps);
  await first.follow({ platform: 'codex', sessionId: 'dedupe-session', mode: 'reply' });
  await first.tick();
  assert.equal(sent.length, 1);
  await createBridge(deps).tick();
  assert.equal(sent.length, 1);
});

test('startup reconciliation upgrades legacy bindings without duplicating existing session groups', async (t) => {
  const { database } = scratch(t);
  database.save({
    appId: credentials.appId,
    targets: [
      { platform: 'codex', sessionId: 'legacy-no-group', reply: true, id: 'legacy-a', cursor: 1 },
      {
        platform: 'claude-code',
        sessionId: 'legacy-existing-group',
        reply: true,
        id: 'legacy-b',
        cursor: 1,
        chatId: 'oc_existing',
        rootMessageId: 'om_existing',
      },
    ],
    links: [],
    seen: [],
  });
  const created = [];
  const messages = [];
  const bridge = createBridge({
    credentials,
    database,
    createTopicGroup: async (name) => {
      created.push({ kind: 'session', name });
      return { chatId: 'oc_legacy' };
    },
    createCockpitGroup: async () => {
      created.push({ kind: 'cockpit' });
      return { chatId: 'oc_cockpit' };
    },
    sendToChat: async (chatId, text) => {
      messages.push({ chatId, text });
      return `om_${messages.length}`;
    },
    send: async () => 'dm',
    compose: { send: async () => ({ body: { accepted: true } }) },
  });
  await bridge.reconcileGroups();
  assert.deepEqual(
    created.map(({ kind }) => kind),
    ['session', 'cockpit']
  );
  assert.equal(bridge.status().targets[0].chatId, 'oc_legacy');
  assert.equal(bridge.status().targets[1].chatId, 'oc_existing');
  assert.equal(bridge.status().cockpit.chatId, 'oc_cockpit');
  assert.equal(database.load(credentials.appId).targets.length, 2);
});

test('default local UI loads, unconfigured Feishu cannot subscribe, cross-origin is denied', async (t) => {
  const server = await startServer();
  t.after(server.stop);
  const get = async (path) => (await fetch(server.base + path)).json();
  assert.equal((await get('/api/auth/me')).authenticated, true);
  assert.equal((await get('/api/feishu')).configured, false);
  for (const [origin, status] of [
    ['https://example.org', 403],
    [server.base, 409],
  ]) {
    const res = await fetch(`${server.base}/api/feishu`, {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(target),
    });
    assert.equal(res.status, status);
  }
});

function groupFixture(t, overrides = {}) {
  const { database } = scratch(t);
  const created = [];
  const chats = [];
  const topics = [];
  let now = 100000000;
  const bridge = createBridge({
    credentials,
    database,
    clock: () => now,
    scan: async (_target, previous) => ({ cursor: previous || 1, title: '修复登录页 超时缺陷' }),
    createTopicGroup: async (name, uuid, groupType) => {
      created.push({ name, uuid, groupType, chatId: `oc_${created.length}` });
      return { chatId: `oc_${created.length}` };
    },
    createCockpitGroup: async () => ({ chatId: 'oc_cockpit' }),
    createTopic: async (_chatId, text) => ({ rootMessageId: `topic_${topics.push(text)}` }),
    sendToChat: async (chatId, text, uuid) => {
      chats.push({ chatId, text, uuid });
      return `om_${chats.length}`;
    },
    replyTo: async (root, text) => {
      chats.push({ chatId: root, text });
      return `om_${chats.length}`;
    },
    send: async (text) => {
      chats.push({ chatId: 'dm', text });
      return `om_${chats.length}`;
    },
    compose: { send: async () => ({ body: { accepted: true } }) },
    ...overrides,
  });
  return { bridge, database, created, chats, topics, advance: (ms) => (now += ms) };
}

test('bindings persist a sanitized title and expose it in status and the sessions card', async (t) => {
  const { bridge, database } = groupFixture(t);
  await bridge.follow({ platform: 'codex', sessionId: 'titled-session', mode: 'notify' });
  assert.equal(bridge.status().targets[0].title, '修复登录页 超时缺陷');
  assert.equal(database.load(credentials.appId).targets[0].title, '修复登录页 超时缺陷');
  const cards = [];
  const cardBridge = createBridge({
    credentials,
    database,
    scan: async (_target, previous) => ({ cursor: previous || 1 }),
    send: async () => 'dm',
    sendCard: async (_chat, card) => {
      cards.push(card);
      return 'card-receipt';
    },
  });
  await cardBridge.receive({
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
    message: {
      message_id: 'sessions-title',
      chat_id: 'dm',
      chat_type: 'p2p',
      message_type: 'text',
      create_time: String(Date.now()),
      content: JSON.stringify({ text: '/sessions' }),
    },
  });
  const content = cards[0].body.elements.find((e) => e.columns).columns[0].elements[0].content;
  assert.match(content, /修复登录页 超时缺陷/);
  assert.match(content, /-session/);
});

test('reconciliation backfills missing titles on legacy bindings', async (t) => {
  const { database } = groupFixture(t);
  database.save({
    appId: credentials.appId,
    links: [],
    seen: [],
    targets: [{ platform: 'codex', sessionId: 'legacy-title-session', reply: true, id: 'legacy-1', cursor: 1 }],
  });
  const fresh = createBridge({
    credentials,
    database,
    scan: async (_target, previous) => ({ cursor: previous || 1, title: '旧绑定的标题' }),
    send: async () => 'dm',
  });
  await fresh.reconcileGroups();
  assert.equal(fresh.status().targets[0].title, '旧绑定的标题');
});

test('unbinding archives the group and rebinding reuses it without a new group', async (t) => {
  const { bridge, created, chats, topics, database } = groupFixture(t);
  await bridge.follow({ platform: 'codex', sessionId: 'session-x', mode: 'reply' });
  const bound = bridge.status().targets[0];
  assert.equal(created.length, 1);
  assert.equal(topics.length, 1);
  await bridge.follow({ platform: 'codex', sessionId: 'session-x', mode: 'off' });
  assert.equal(bridge.status().targets.length, 0);
  assert.ok(database.load(credentials.appId).detached['codex:session-x']);
  await bridge.follow({ platform: 'codex', sessionId: 'session-x', mode: 'reply' });
  assert.equal(created.length, 1);
  assert.equal(topics.length, 1);
  const rebound = bridge.status().targets[0];
  assert.equal(rebound.chatId, bound.chatId);
  assert.ok(chats.some((item) => item.text.includes('已重新绑定')));
  assert.equal(database.load(credentials.appId).detached['codex:session-x'], undefined);
});

test('rebinding falls back to a new group when the archived group was deleted', async (t) => {
  const { bridge, created } = groupFixture(t, {
    sendToChat: async (_chatId, text) => {
      if (text.includes('已重新绑定')) throw Object.assign(new Error('chat disbanded'), { code: 232009 });
      return `om_${text.length}`;
    },
  });
  await bridge.follow({ platform: 'codex', sessionId: 'session-deleted', mode: 'reply' });
  const first = bridge.status().targets[0].chatId;
  await bridge.follow({ platform: 'codex', sessionId: 'session-deleted', mode: 'off' });
  await bridge.follow({ platform: 'codex', sessionId: 'session-deleted', mode: 'reply' });
  assert.equal(created.length, 2);
  const second = bridge.status().targets[0].chatId;
  assert.notEqual(second, first);
});

test('detached archives expire after seven days and rebinding creates a fresh group', async (t) => {
  const { bridge, created, advance } = groupFixture(t);
  await bridge.follow({ platform: 'codex', sessionId: 'session-expire', mode: 'reply' });
  await bridge.follow({ platform: 'codex', sessionId: 'session-expire', mode: 'off' });
  advance(7 * 86400000 + 1);
  await bridge.follow({ platform: 'codex', sessionId: 'session-expire', mode: 'reply' });
  assert.equal(created.length, 2);
});

test('management commands typed inside a session group get directional guidance', async (t) => {
  const { database } = scratch(t);
  const submitted = [];
  const chats = [];
  database.save({
    appId: credentials.appId,
    links: [],
    seen: [],
    targets: [
      {
        platform: 'codex',
        sessionId: 'guided-session',
        reply: true,
        id: 'guide-1',
        cursor: 1,
        chatId: 'oc_group',
        rootMessageId: 'om_root',
        groupType: 'group',
      },
    ],
  });
  const bridge = createBridge({
    credentials,
    database,
    scan: async (_target, previous) => ({ cursor: previous || 1 }),
    sendToChat: async (chatId, text) => {
      chats.push({ chatId, text });
      return `om_${chats.length}`;
    },
    replyTo: async () => 'reply',
    send: async (text) => {
      chats.push({ chatId: 'dm', text });
      return `om_${chats.length}`;
    },
    compose: {
      send: async (input) => {
        submitted.push(input);
        return { body: { accepted: true } };
      },
    },
  });
  for (const [id, text] of [
    ['g1', '/adopt'],
    ['g2', '/unbind guided-session'],
    ['g3', '/sessions'],
    ['g4', '/check'],
  ]) {
    await bridge.receive({
      sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
      message: {
        message_id: id,
        chat_id: 'oc_group',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text }),
      },
    });
  }
  assert.equal(submitted.length, 0);
  assert.match(chats.at(-4).text, /请在机器人私聊发送 \/adopt/);
  assert.match(chats.at(-3).text, /请在机器人私聊发送 \/unbind/);
  assert.match(chats.at(-2).text, /请在机器人私聊或驾驶舱发送 \/sessions/);
  assert.match(chats.at(-1).text, /请在机器人私聊发送 \/check/);
});

test('status card PATCH accepts empty Feishu success data and rejects errors or another message', async () => {
  let result;
  class Client {
    im = { message: { patch: async () => result } };
  }
  const c = transport(credentials, { Client, LoggerLevel: { fatal: 0 } });
  result = { code: 0, data: {} };
  assert.equal(await c.updateCard('test-card', {}), 'test-card');
  for (result of [{ code: 1, data: {} }, { data: {} }, { code: 0, data: { message_id: 'another' } }])
    await assert.rejects(c.updateCard('test-card', {}));
});
