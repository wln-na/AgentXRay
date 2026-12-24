const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axr-topics-')));
process.env.HOME = home;
process.env.DSH_DIR = path.join(home, '.dsh', 'sessions');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const { createBridge, store } = require('../lib/feishu');
const { transport } = require('../lib/feishu-channel');
const { createDshClient } = require('../lib/dsh-session');
const { createSessionComposeService } = require('../lib/session-compose');
const credentials = { appId: 'cli_example', appSecret: 'fixture', owner: 'ou_self', replies: true };

function fixture(overrides = {}) {
  const database = store(fs.mkdtempSync(path.join(home, 'case-')));
  const topics = [],
    replies = [],
    sent = [];
  database.save({
    appId: credentials.appId,
    links: [],
    seen: [],
    cockpit: { chatId: 'cockpit', rootMessageId: 'intro' },
    targets: ['codex', 'dsh'].map((platform, index) => ({
      platform,
      sessionId: `${platform}-00000001`,
      id: index ? 'bbbbbbbb-2' : 'aaaaaaaa-1',
      reply: !index,
      cursor: 1,
      chatId: platform,
      rootMessageId: `root-${platform}`,
    })),
  });
  const deps = {
    credentials,
    database,
    scan: async (_, prev) => ({ cursor: prev ?? 1 }),
    compose: {
      send: async (input) => {
        sent.push(input);
        return { body: { accepted: true } };
      },
    },
    botIdentity: async () => 'ou_bot',
    dshAvailable: async () => true,
    sendToChat: async () => assert.fail('unexpected top-level message'),
    createTopic: async (chat, text, uuid) => {
      assert.equal(chat, 'cockpit');
      topics.push({ text, uuid });
      return { rootMessageId: `index-${topics.length}`, threadId: `thread-${topics.length}` };
    },
    replyTo: async (root, text, uuid) => {
      replies.push({ root, text, uuid });
      return `ack-${replies.length}`;
    },
    send: async () => 'dm',
    ...overrides,
  };
  function event(id, text, fields = {}) {
    return {
      app_id: credentials.appId,
      sender: { sender_type: 'user', sender_id: { open_id: credentials.owner } },
      message: {
        message_id: id,
        chat_id: 'cockpit',
        chat_type: 'group',
        message_type: 'text',
        create_time: String(Date.now()),
        content: JSON.stringify({ text }),
        ...fields,
      },
    };
  }
  return { database, topics, replies, sent, event, bridge: createBridge(deps), restart: () => createBridge(deps) };
}

test('legacy cockpit gets separate topics and cannot redirect unknown, read-only, expired or ambiguous targets', async () => {
  const reactions = [];
  const f = fixture({ react: async (id) => reactions.push(id) });
  await Promise.all([f.bridge.reconcileGroups(), f.bridge.reconcileGroups()]);
  const b = f.restart();
  await b.reconcileGroups();
  assert.equal(f.topics.length, 2);
  assert.match(f.topics[0].text, /Codex/);
  assert.match(f.topics[1].text, /DSH/);
  assert.notEqual(f.topics[0].uuid, f.topics[1].uuid);
  for (const [id, text, fields] of [
    ['wrong', 'continue', { root_id: 'intro' }],
    ['unknown', 'continue', { thread_id: 'unknown' }],
    ['read', 'continue', { root_id: 'index-2' }],
    ['conflict', 'continue', { root_id: 'index-1', thread_id: 'thread-2' }],
    ['cross', '/send aaaaaaaa continue', { root_id: 'index-2' }],
    ['read-send', '/send bbbbbbbb continue', {}],
    ['short', '/send 00000001 continue', {}],
    ['tiny', '/send a continue', {}],
    ['plain', 'continue', {}],
    ['other', 'continue', { chat_id: 'unbound', root_id: 'index-1' }],
    ['stale', 'continue', { root_id: 'index-1', create_time: '1' }],
    ['cmd', '/adopt', { root_id: 'index-1' }],
    ['check', '/status', { root_id: 'index-1' }],
  ])
    await b.receive(f.event(id, text, fields));
  assert.equal(f.sent.length, 0);
  const stranger = f.event('stranger', 'continue', { root_id: 'index-1' });
  stranger.sender.sender_id.open_id = 'ou_stranger';
  await b.receive(stranger);
  assert.equal(f.sent.length, 0);
  await b.follow({ platform: 'dsh', sessionId: 'dsh-00000001', mode: 'reply' });
  assert.equal(f.topics.length, 2);
  const event = f.event('dsh', '@_user_1 继续\n  原样保留，而这条指令的拖尾部分绝对不能进入状态文件', {
    mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    root_id: 'index-2',
    thread_id: 'thread-2',
    parent_id: 'nested',
  });
  await Promise.all([b.receive(event), b.receive(event)]);
  assert.deepEqual(reactions, ['dsh']);
  await f.restart().receive(event);
  await b.receive(f.event('codex', '再试', { thread_id: 'thread-1' }));
  await b.receive(
    f.event('group', '', {
      chat_id: 'dsh',
      message_type: 'post',
      content: JSON.stringify({
        content: [
          [
            { tag: 'at', user_id: 'ou_bot' },
            { tag: 'text', text: ' 请检查并继续执行所有剩余步骤的完整输出详情与日志尾部' },
          ],
        ],
      }),
    })
  );
  assert.deepEqual(
    f.sent.map((t) => [t.platform, t.prompt]),
    [
      ['dsh', '继续\n  原样保留，而这条指令的拖尾部分绝对不能进入状态文件'],
      ['codex', '再试'],
      ['dsh', '请检查并继续执行所有剩余步骤的完整输出详情与日志尾部'],
    ]
  );
  // Only bounded, redacted previews persist; the prompt tails never do.
  const storedCommands = f.database.load(credentials.appId).commands;
  assert.ok(storedCommands.every((c) => c.preview === undefined || Array.from(c.preview).length <= 25));
  assert.doesNotMatch(JSON.stringify(f.database.load(credentials.appId)), /状态文件|日志尾部/);
  await b.follow({ platform: 'dsh', sessionId: 'dsh-00000001', mode: 'off' });
  await b.receive(f.event('retired', 'continue', { root_id: 'index-2' }));
  assert.equal(f.sent.length, 3);
  assert.deepEqual(reactions, ['dsh', 'codex', 'group']);
});

test('topic delivery retries only the failed destination after restart, never as a new topic', async () => {
  let fail = true;
  const ids = [];
  const f = fixture({
    scan: async (t, cursor) =>
      t.platform === 'codex' && cursor === 1
        ? { cursor: 2, notice: { status: 'waiting', text: 'token=hidden\n确认？' } }
        : { cursor },
    replyTo: async (root, text, uuid) => {
      assert.doesNotMatch(text, /hidden/);
      ids.push([root, uuid]);
      if (root === 'index-1' && fail) throw new Error('offline');
      return 'om_reply';
    },
  });
  await f.bridge.reconcileGroups();
  await f.bridge.tick();
  fail = false;
  const b = f.restart();
  await b.reconcileGroups();
  await b.tick();
  await b.tick();
  assert.deepEqual(
    ids.map((i) => i[0]),
    ['root-codex', 'index-1', 'index-1']
  );
  assert.equal(ids[1][1], ids[2][1]);
  assert.equal(f.topics.length, 2);
});

test('SDK thread create and reply use distinct methods and live socket status', async () => {
  let state = 'connecting';
  class Client {
    im = {
      message: {
        create: async ({ data }) => ({ data: { chat_id: data.receive_id, message_id: 'root', thread_id: 'thread' } }),
        reply: async ({ path, data }) => {
          assert.equal(path.message_id, 'root');
          assert.equal(data.reply_in_thread, true);
          assert.equal(data.uuid, 'reply-id');
          return { data: { message_id: 'reply' } };
        },
      },
    };
  }
  class WSClient {
    start() {
      return Promise.resolve();
    }
    close() {}
    getConnectionStatus() {
      return { state };
    }
  }
  class EventDispatcher {
    register() {
      return this;
    }
  }
  const c = transport(credentials, { Client, WSClient, EventDispatcher, LoggerLevel: { fatal: 1 } });
  const close = c.listen(() => {});
  assert.deepEqual(await c.createTopic('cockpit', 'start', 'id'), { rootMessageId: 'root', threadId: 'thread' });
  assert.equal(await c.replyTo('root', 'reply', 'reply-id'), 'reply');
  assert.equal(c.listenerStatus().state, 'connecting');
  state = 'reconnecting';
  assert.equal(c.listenerStatus().state, state);
  close();
  assert.equal(c.listenerStatus().state, 'stopped');
});

test('DSH controller authentication, session receipt, busy and unknown delivery', async () => {
  const tokenFile = path.join(home, 'test-token');
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  let valid = false,
    status = 200,
    replyId = 'wrong',
    posts = 0;
  const client = createDshClient({
    tokenFile,
    request: async (url, opts) => {
      if (url.endsWith('/health')) {
        const name = '@agentxray/dsh-bridge',
          version = '1.0.1',
          profile = 'desktop';
        const nonce = opts.headers['X-AgentXRay-Nonce'];
        const proof = crypto
          .createHmac('sha256', valid ? token : 'wrong')
          .update(JSON.stringify([name, version, profile, nonce]))
          .digest('hex');
        return Response.json({ name, version, profile, proof });
      }
      posts++;
      assert.equal(opts.redirect, 'error');
      assert.equal(JSON.parse(opts.body).sessionId, 'dsh-00000001');
      return Response.json({ ok: true, accepted: true, sessionId: replyId, requestId: 'fixture-id' }, { status });
    },
  });
  const input = { session_id: 'dsh-00000001', prompt: 'hello' };
  assert.equal((await client.send(input)).code, 'session_transport_unavailable');
  assert.equal(posts, 0);
  valid = true;
  assert.equal((await client.send(input)).code, 'delivery_unknown');
  status = 409;
  assert.equal((await client.send(input)).code, 'session_busy');
  status = 200;
  replyId = input.session_id;
  assert.equal((await client.send(input)).accepted, true);
});

test('Feishu DSH topic passes exact adapter and compose checks and unlocks only after a matching turn', async () => {
  const sessionId = 'dsh-00000001';
  const dir = path.join(process.env.DSH_DIR, 'project', sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session.jsonl');
  const append = (row) => fs.appendFileSync(file, `${JSON.stringify(row)}\n`);
  append({ type: 'session', id: sessionId, version: 0, cwd: home, createdAt: 1000 });
  let available = true;
  const sent = [];
  const compose = createSessionComposeService({
    dshClient: {
      available: async () => available,
      send: async (input) => {
        sent.push(input);
        return { ok: true, accepted: true, receipt_id: 'test-ack' };
      },
    },
  });
  const f = fixture({ compose });
  await f.bridge.reconcileGroups();
  await f.bridge.follow({ platform: 'dsh', sessionId, mode: 'reply' });
  const send = (id) => f.bridge.receive(f.event(id, 'hello', { root_id: 'index-2' }));
  await send('first');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].session_id, sessionId);
  await send('busy');
  assert.equal(f.bridge.status().lastInbound.status, 'queued');
  f.bridge.control('cancel', f.bridge.status().commands[0].requestId);
  append({ type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } });
  append({ type: 'user/message', seq: 2, time: 1002, data: { content: [{ type: 'text', text: 'hello' }] } });
  append({ type: 'turn/end', seq: 3, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } });
  available = false;
  await send('offline');
  assert.equal(f.bridge.status().lastInbound.status, 'failed');
  available = true;
  await send('next');
  assert.equal(sent.length, 2);
});

test('real SDK v2 envelope records independent thread checks, not message bodies, and failed receipt delivery', async () => {
  const sdk = require('@larksuiteoapi/node-sdk');
  let dispatcher;
  class WSClient {
    async start({ eventDispatcher }) {
      dispatcher = eventDispatcher;
    }
    close() {}
  }
  const f = fixture({
    replyTo: async (root) => {
      if (root === 'index-2') throw new Error('offline');
      return 'om';
    },
  });
  await f.bridge.reconcileGroups();
  const channel = transport(credentials, { ...sdk, WSClient, Client: class {} });
  const close = channel.listen(f.bridge.receive);
  for (const n of [1, 2]) {
    const event = f.event(`check-${n}`, n === 1 ? '/status' : '@_user_1 /status', {
      root_id: `index-${n}`,
      thread_id: `thread-${n}`,
      mentions: n === 1 ? [] : [{ key: '@_user_1', id: { open_id: 'ou_bot' } }],
    });
    await dispatcher.invoke(
      { schema: '2.0', header: { event_type: 'im.message.receive_v1', app_id: credentials.appId }, event },
      { needCheck: false }
    );
  }
  close();
  const status = f.restart().status();
  assert.deepEqual(
    status.targets.map((t) => [t.lastInbound.status, t.lastInbound.receipt]),
    [
      ['checked', 'sent'],
      ['checked', 'failed'],
    ]
  );
  assert.equal(f.sent.length, 0);
  assert.doesNotMatch(JSON.stringify(status), /\/status|@_user/);
});

test('one reaction, redacted full reply in session group and actionable summary in cockpit', async () => {
  const reactions = [];
  const body = `请检查以下结果\n\n    ${'正文'.repeat(180)}\ntoken=do-not-share\n是否继续？`;
  const f = fixture({
    react: async (id) => reactions.push(id),
    scan: async (t, cursor) =>
      t.platform === 'codex' && cursor === 1 ? { cursor: 2, notice: { status: 'waiting', text: body } } : { cursor },
  });
  await f.bridge.reconcileGroups();
  const event = f.event('original', '继续', { root_id: 'index-1', parent_id: 'nested', thread_id: 'thread-1' });
  await f.bridge.receive(event);
  await f.restart().receive(event);
  assert.deepEqual(reactions, ['original']);
  assert.equal(f.sent.length, 1);
  assert.equal(f.bridge.status().lastInbound.status, 'accepted');
  assert.deepEqual(f.replies, []);
  await f.bridge.tick();
  await f.restart().tick();
  assert.deepEqual(
    f.replies.map((r) => r.root),
    ['root-codex', 'index-1']
  );
  assert.equal(f.replies[0].text, body.replace('token=do-not-share', '[已隐藏敏感行]'));
  const summary = f.replies[1].text;
  assert.match(summary, /待确认/);
  assert.match(summary, /请检查以下结果/);
  assert.match(summary, /是否继续？/);
  assert.match(summary, /打开会话群.*openChatId=codex/);
  assert.doesNotMatch(summary, /do-not-share/);
  assert.ok(summary.length < body.length);
});

test('a broken reaction never blocks the Agent, falls back to text or swallows an actionable error', async () => {
  const messages = [];
  const f = fixture({
    react: async () => {
      throw new Error('no scope');
    },
    send: async (text) => {
      messages.push(text);
      return 'dm';
    },
    compose: { send: async ({ prompt }) => ({ body: prompt === 'ok' ? { accepted: true } : { code: prompt } }) },
  });
  await f.bridge.reconcileGroups();
  const dm = { chat_id: 'private', chat_type: 'p2p' };
  await f.bridge.receive(f.event('direct', 'ok', dm));
  assert.equal(f.bridge.status().lastInbound.status, 'accepted');
  assert.deepEqual(messages, []);
  for (const [code, expected] of [
    ['delivery_unknown', /送达未知/],
    ['session_transport_unavailable', /失败/],
    ['session_busy', /忙/],
  ]) {
    const count = messages.length;
    await f.bridge.receive(f.event(code, code, dm));
    assert.equal(messages.length, count + 1);
    assert.match(messages.at(-1), expected);
  }
});

test('Feishu app writes an OK reaction without creating a chat message', async () => {
  let payload;
  class Client {
    im = {
      v1: {
        messageReaction: {
          create: async (input) => {
            payload = input;
            return { code: 0, data: { reaction_id: 'reaction' } };
          },
        },
      },
    };
  }
  const channel = transport(credentials, { Client, LoggerLevel: { fatal: 1 } });
  await channel.react('message-123');
  assert.deepEqual(payload, { path: { message_id: 'message-123' }, data: { reaction_type: { emoji_type: 'OK' } } });
});

test('slow reactions do not delay native dispatch and management commands keep their text response', async () => {
  const pending = Promise.withResolvers();
  const ids = [];
  const f = fixture({
    react: async (id) => {
      ids.push(id);
      await pending.promise;
    },
  });
  await f.bridge.reconcileGroups();
  const group = { chat_id: 'codex', root_id: 'root-codex' };
  await f.bridge.receive(f.event('info', '/status', group));
  assert.equal(f.replies.length, 1);
  assert.match(f.replies[0].text, /允许回复/);
  const task = f.bridge.receive(f.event('human', '下一步', group));
  await new Promise((resolve) => setImmediate(resolve));
  try {
    assert.deepEqual(ids, ['human']);
    assert.equal(f.sent.length, 1);
    assert.equal(f.replies.length, 1);
  } finally {
    pending.resolve();
    await task;
  }
});

test('group events persist once, fence wrong cards and verify the same chat only after owner confirmation', async () => {
  const alerts = [],
    cards = [],
    attempts = [];
  let fail = true;
  const f = fixture({
    send: async (text) => {
      alerts.push(text);
      return 'dm';
    },
    sendCard: async (_, card) => {
      cards.push(card);
      return 'management';
    },
    sendToChat: async (chat, text) => {
      attempts.push([chat, text]);
      if (fail) throw Object.assign(Error('denied'), { code: 230002 });
      return 'ok';
    },
    createTopicGroup: async () => assert.fail('must not replace a removed bot'),
  });
  await f.bridge.reconcileGroups();
  const event = { app_id: credentials.appId, chat_id: 'codex', create_time: String(Date.now() - 1) };
  const type = 'im.chat.member.bot.deleted_v1';
  await f.bridge.receiveGroupEvent(type, { ...event, app_id: 'wrong' });
  await f.bridge.receiveGroupEvent(type, { ...event, chat_id: 'other' });
  assert.equal(alerts.length, 0);
  await Promise.all([f.bridge.receiveGroupEvent(type, event), f.bridge.receiveGroupEvent(type, event)]);
  const b = f.restart();
  await b.receiveGroupEvent(type, event);
  assert.equal(alerts.length, 1);
  const issue = b.status().targets[0].issue;
  assert.equal(issue.rebuild, false);
  assert.equal(b.status().targets[1].error, false);
  await assert.rejects(b.repairGroup(issue.id));
  assert.equal(b.status().targets[0].issue.id, issue.id);
  fail = false;
  await b.receive(f.event('list', '/sessions', { chat_type: 'p2p', chat_id: 'dm' }));
  const button = cards[0].body.elements.find((e) => e.columns).columns[1].elements[0];
  assert.equal(button.text.content, '验证原群');
  const click = {
    operator: { open_id: credentials.owner },
    context: { open_chat_id: 'dm', open_message_id: 'management' },
    action: { value: button.behaviors[0].value },
  };
  await b.receiveCardAction({ ...click, operator: { open_id: 'other' } });
  await b.receiveCardAction({ ...click, context: { ...click.context, open_chat_id: 'other' } });
  await b.receiveCardAction({ ...click, action: { value: { action: 'repairGroup', issueId: 'forged' } } });
  assert.equal(attempts.length, 1);
  await Promise.all([b.receiveCardAction(click), b.receiveCardAction(click)]);
  await b.receiveGroupEvent(type, event);
  assert.equal(f.restart().status().targets[0].issue, undefined);
  assert.deepEqual(
    attempts.map((a) => a[0]),
    ['codex', 'codex']
  );
  assert.equal(f.sent.length, 0);
});

test('permission loss pauses one destination, preserves useful delivery and never reposts history', async () => {
  const alerts = [],
    out = [];
  const f = fixture({
    send: async (text) => {
      alerts.push(text);
      return 'dm';
    },
    scan: async (t, prev) =>
      prev && t.platform === 'codex'
        ? { cursor: prev + 1, notice: { status: 'completed', text: 'answer' } }
        : { cursor: 1 },
    replyTo: async (root, text) => {
      out.push([root, text]);
      if (root === 'root-codex') throw Object.assign(Error('sensitive'), { response: { data: { code: 99991672 } } });
      return 'reply';
    },
  });
  await f.bridge.reconcileGroups();
  await f.bridge.tick();
  await f.restart().tick();
  assert.deepEqual(
    out.map((a) => a[0]),
    ['root-codex', 'index-1', 'index-1']
  );
  assert.equal(alerts.length, 1);
  assert.doesNotMatch(alerts[0], /answer|sensitive/);
  assert.match(f.restart().status().targets[0].issue.detail, /权限/);
  assert.equal(f.restart().status().targets[0].error, true);
});

test('cockpit repair resumes a pending group after restart and recreates only active topics', async () => {
  let creates = 0,
    broken = true;
  const f = fixture({
    createCockpitGroup: async () => {
      creates++;
      return { chatId: 'new-cockpit' };
    },
    createTopic: async (chat, text) => ({ rootMessageId: chat + (text.includes('codex') ? 'a' : 'b') }),
    sendToChat: async () => {
      if (broken) throw Error('offline');
      return 'root';
    },
  });
  await f.bridge.reconcileGroups();
  await f.bridge.receiveGroupEvent('im.chat.disbanded_v1', { chat_id: 'cockpit' });
  const issue = f.bridge.status().cockpit.issue;
  assert.equal(issue.rebuild, true);
  await assert.rejects(f.bridge.repairGroup(issue.id));
  broken = false;
  const b = f.restart();
  await b.repairGroup(issue.id);
  await assert.rejects(b.repairGroup(issue.id));
  assert.equal(creates, 1);
  const status = b.status();
  assert.equal(status.cockpit.chatId, 'new-cockpit');
  assert.ok(status.targets.every((t) => t.cockpitTopic?.chatId === 'new-cockpit' && t.chatId === t.platform));
});

test('binding card orders by activity, links to the correct group, and expires after unbinding', async () => {
  const cards = [];
  const f = fixture({
    scan: async (t) => ({
      cursor: { activity: new Date(Date.now() - (t.platform === 'codex' ? 65000 : 0)).toISOString() },
      title: 'release',
    }),
    sendCard: async (_, card) => {
      cards.push(card);
      return 'card';
    },
  });
  await f.bridge.reconcileGroups();
  await f.bridge.receive(f.event('list', '/sessions'));
  const rows = cards[0].body.elements.filter((e) => e.columns);
  assert.match(JSON.stringify(rows[0]), /刚刚活跃/);
  assert.match(JSON.stringify(rows[0]), /openChatId=dsh/);
  assert.match(JSON.stringify(rows[1]), /1 分钟前活跃/);
  await f.bridge.follow({ platform: 'codex', sessionId: 'codex-00000001', mode: 'off' });
  await f.bridge.receiveGroupEvent('im.chat.disbanded_v1', { chat_id: 'codex' });
  assert.equal(f.bridge.status().targets.length, 1);
  assert.equal(f.bridge.status().targets[0].issue, undefined);
});

test('A07/A08 removed group keeps its issue on restart, intentional unbind suppresses late disband events', async () => {
  const alerts = [];
  let groups = 0;
  const f = fixture({
    send: async (text) => String(alerts.push(text)),
    createTopicGroup: async () => ({ chatId: `unexpected-${++groups}` }),
  });
  await f.bridge.reconcileGroups();
  const event = { app_id: credentials.appId, chat_id: 'codex' };
  await f.bridge.receiveGroupEvent('im.chat.member.bot.deleted_v1', event);
  const issue = f.bridge.status().targets[0].issue;
  f.bridge.stop();
  const b = f.restart();
  await b.reconcileGroups();
  await b.receiveGroupEvent('im.chat.member.bot.deleted_v1', event);
  assert.deepEqual(b.status().targets[0].issue, issue);
  assert.equal(alerts.length, 1);
  const t = b.status().targets[1];
  await b.follow({ ...t, mode: 'off' });
  await b.receiveGroupEvent('im.chat.disbanded_v1', { ...event, chat_id: t.chatId });
  b.stop();
  const after = f.restart();
  await after.reconcileGroups();
  assert.deepEqual(
    after.status().targets.map((t) => t.chatId),
    ['codex']
  );
  assert.equal(alerts.length, 1);
  assert.equal(groups, 0);
  assert.equal(f.topics.length, 2);
});

test('A09 isolated cockpit disband rebuilds once with only active bindings and rejects retired topics', async () => {
  const created = [],
    topics = [];
  const f = fixture({
    createCockpitGroup: async (uuid) => {
      created.push(uuid);
      return { chatId: 'replacement' };
    },
    createTopic: async (chat, text) => ({ rootMessageId: `topic-${topics.push({ chat, text })}` }),
    sendToChat: async () => 'intro',
  });
  await f.bridge.reconcileGroups();
  const old = f.bridge.status().targets;
  await f.bridge.follow({ ...old[1], mode: 'off' });
  const event = { app_id: credentials.appId, chat_id: 'cockpit' };
  await f.bridge.receiveGroupEvent('im.chat.disbanded_v1', event);
  const b = f.restart();
  await b.reconcileGroups();
  assert.equal(created.length, 0);
  const issue = b.status().cockpit.issue;
  const results = await Promise.allSettled([b.repairGroup(issue.id), b.repairGroup(issue.id)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  await b.receiveGroupEvent('im.chat.disbanded_v1', event);
  await b.receive(f.event('retired', 'must not dispatch', { root_id: old[0].cockpitTopic.rootMessageId }));
  await f.restart().reconcileGroups();
  assert.equal(created.length, 1);
  const fresh = topics.filter((t) => t.chat === 'replacement');
  assert.equal(fresh.length, 1);
  assert.match(fresh[0].text, /codex-00000001/);
  assert.equal(f.sent.length, 0);
  assert.equal(b.status().targets[0].chatId, old[0].chatId);
});

test('A10 posting denial requires a successful verification before the original chat gets new notices', async () => {
  let allowed = false,
    seq = 1;
  const attempts = [],
    alerts = [];
  const post = async (dest, text) => {
    if (dest === 'root-codex' || dest === 'codex') {
      attempts.push(text);
      if (!allowed) throw Object.assign(Error('denied'), { code: 99991672 });
    }
    return 'receipt';
  };
  const f = fixture({
    scan: async (t, prev) =>
      t.platform === 'codex' && prev && prev < seq
        ? { cursor: seq, notice: { status: 'completed', text: `result-${seq}` } }
        : { cursor: prev || 1 },
    send: async (text) => String(alerts.push(text)),
    replyTo: post,
    sendToChat: post,
  });
  await f.bridge.reconcileGroups();
  seq = 2;
  await f.bridge.tick();
  const before = f.bridge.status().targets[0];
  assert.match(before.issue.detail, /权限/);
  assert.equal(before.issue.rebuild, false);
  await assert.rejects(f.bridge.repairGroup(before.issue.id));
  seq = 3;
  await f.bridge.tick();
  assert.equal(alerts.length, 1);
  allowed = true;
  await f.bridge.repairGroup(before.issue.id);
  await f.bridge.tick();
  seq = 4;
  await f.bridge.tick();
  const after = f.bridge.status().targets[0];
  assert.equal(after.chatId, before.chatId);
  assert.deepEqual(after.cockpitTopic, before.cockpitTopic);
  assert.equal(after.error, false);
  assert.deepEqual(
    attempts.filter((x) => x.startsWith('result-')),
    ['result-2', 'result-4']
  );
});

test('B14 a dropped loopback connection retries only the unconfirmed destination with the same UUID', async (t) => {
  const calls = [];
  const server = require('node:http').createServer((req, res) => {
    calls.push([req.url, req.headers['x-uuid']]);
    if (calls.length === 2) return req.socket.destroy();
    res.end('receipt');
  });
  server.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => server.close());
  const f = fixture({
    scan: async (target, prev) =>
      target.platform === 'codex' && prev === 1
        ? { cursor: 2, notice: { status: 'completed', text: 'test' } }
        : { cursor: prev || 1 },
    replyTo: async (root, text, uuid) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/${root}`, {
        method: 'POST',
        headers: { 'x-uuid': uuid },
        body: text,
        signal: AbortSignal.timeout(3000),
      });
      return r.text();
    },
  });
  await f.bridge.reconcileGroups();
  await f.bridge.tick();
  assert.equal(f.bridge.status().targets[0].error, true);
  f.bridge.stop();
  const b = f.restart();
  await b.tick();
  await b.tick();
  assert.equal(b.status().targets[0].error, false);
  assert.deepEqual(
    calls.map((x) => x[0]),
    ['/root-codex', '/index-1', '/index-1']
  );
  assert.equal(calls[1][1], calls[2][1]);
  assert.notEqual(calls[0][1], calls[1][1]);
});
