const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createBridge } = require('../lib/feishu');
const credentials = { appId: 'cli_fixture', appSecret: 'fixture-key', owner: 'ou_me', replies: true };

function fixture(overrides = {}) {
  let time = Date.now();
  let busy = true;
  let stored = {
    appId: credentials.appId,
    links: [],
    seen: [],
    targets: ['one', 'two'].map((sessionId, i) => ({
      platform: 'codex',
      sessionId,
      id: `binding-${i}`,
      reply: true,
      chatId: sessionId,
      rootMessageId: `root-${i}`,
      groupType: 'group',
      cursor: { count: 1 },
      cockpitTopic: { chatId: 'deck', rootMessageId: `topic-${i}` },
    })),
    cockpit: { chatId: 'deck', rootMessageId: 'intro' },
  };
  const sent = [],
    replies = [],
    cards = [];
  const deps = {
    credentials,
    clock: () => time,
    database: {
      load: () => structuredClone(stored),
      save: (d) => {
        stored = structuredClone(d);
      },
    },
    scan: async (_, cursor) => ({ cursor: cursor || { count: 1 } }),
    compose: {
      send: async (input) => {
        sent.push(input);
        return { body: busy && input.sessionId === 'one' ? { code: 'session_busy' } : { accepted: true } };
      },
    },
    sendToChat: async (chat, text) => String(replies.push([chat, text])),
    send: async (text) => String(replies.push(['dm', text])),
    replyTo: async (root, text) => String(replies.push([root, text])),
    sendCard: async (chat, card) => String(cards.push({ chat, card })),
    createTopic: async () => assert.fail('unexpected topic'),
    ...overrides,
  };
  const f = {
    bridge: createBridge(deps),
    sent,
    replies,
    cards,
    state: () => stored,
    advance: (ms) => {
      time += ms;
    },
    ready: () => {
      busy = false;
    },
    restart: () => {
      f.bridge.stop();
      f.bridge = createBridge(deps);
    },
    send: (id, text, chat = 'one', owner = 'ou_me') =>
      f.bridge.receive({
        sender: { sender_id: { open_id: owner }, sender_type: 'user' },
        message: {
          message_id: id,
          chat_id: chat,
          chat_type: chat === 'dm' ? 'p2p' : 'group',
          create_time: String(time),
          message_type: 'text',
          content: JSON.stringify({ text }),
        },
      }),
    list: () => f.bridge.status().commands,
  };
  return f;
}

test('busy commands survive restart in order, with no plaintext, duplicate or cross-session delay', async () => {
  const f = fixture();
  const first = 'private-first with a long tail that must never reach the state file';
  const second = 'private-second with a long tail that must never reach the state file';
  await f.send('1', first);
  await f.send('2', second);
  await f.send('2', second);
  await f.send('3', 'third', 'two');
  assert.deepEqual(
    f.sent.map((i) => i.prompt),
    [first, 'third']
  );
  assert.deepEqual(
    f.list().map((i) => [i.status, i.position]),
    [
      ['accepted', undefined],
      ['queued', 2],
      ['queued', 1],
    ]
  );
  // Only a bounded, redacted preview is persisted for identification.
  assert.ok(f.list().every((i) => i.preview === undefined || Array.from(i.preview).length <= 25));
  assert.ok(f.list().some((i) => i.preview === 'private-first with a lon…'));
  assert.doesNotMatch(JSON.stringify([f.state(), f.bridge.status()]), /must never reach the state file/);
  f.restart();
  f.ready();
  await Promise.all([f.bridge.tick(), f.bridge.tick()]);
  assert.equal(f.sent.at(-1).prompt, first);
  await f.bridge.tick();
  assert.equal(f.sent.at(-1).prompt, second);
  assert.equal(f.sent.length, 4);
  assert.equal(f.list()[1].status, 'accepted');
});

test('queued status card is updated in place when the command is submitted', async () => {
  const updates = [];
  const f = fixture({
    updateCard: async (messageId, card) => {
      updates.push({ messageId, content: card.body.elements[0].content });
    },
  });
  await f.send('queued-status', 'continue with status');
  assert.equal(f.cards.length, 1);
  assert.match(f.cards[0].card.body.elements[0].content, /排队中/);
  f.ready();
  await f.bridge.tick();
  assert.ok(
    updates.some((entry) => /已提交/.test(entry.content)),
    JSON.stringify(updates)
  );
  assert.equal(new Set(updates.map((entry) => entry.messageId)).size, 1);
});

test('cancel, expiration and permission withdrawal stop execution even after restart', async () => {
  const f = fixture();
  await f.send('1', 'first');
  const id = f.list()[0].requestId;
  await f.send('wrong', `/cancel ${id}`, 'two');
  await f.send('stranger', `/cancel ${id}`, 'one', 'ou_other');
  assert.equal(f.list()[0].status, 'queued');
  await f.send('ok', `/cancel ${id}`);
  assert.equal(f.list()[0].status, 'cancelled');
  await f.send('2', 'second');
  f.advance(1800001);
  await f.bridge.tick();
  assert.equal(f.list()[0].status, 'expired');
  await f.send('3', 'third');
  await f.bridge.follow({ platform: 'codex', sessionId: 'one', mode: 'notify' });
  f.restart();
  f.ready();
  await f.bridge.tick();
  assert.equal(f.sent.length, 3);
  assert.equal(f.list()[0].status, 'cancelled');
  assert.ok(f.state().commands.every((c) => !c.payload));
});

test('commands are bounded and retired bindings never regain pending commands', async () => {
  const f = fixture();
  for (let i = 0; i < 11; i++) await f.send(`m${i}`, 'sample');
  assert.equal(f.list().filter((i) => i.position).length, 10);
  assert.equal(f.list()[0].status, 'rejected');
  await f.bridge.follow({ platform: 'codex', sessionId: 'one', mode: 'off' });
  assert.equal(f.list().filter((i) => i.status === 'cancelled').length, 10);
  assert.ok(f.replies.some(([to, msg]) => to === 'one' && msg.includes('已解除绑定')));
  assert.ok(f.replies.some(([to, msg]) => to === 'topic-0' && msg.includes('已解除绑定')));
  f.restart();
  await f.bridge.tick();
  assert.equal(f.sent.length, 1);
});

test('unknown dispatch is never retried, only definite failures allow one explicit retry', async () => {
  const attempts = [];
  const outcomes = [{ code: 'delivery_unknown' }, { code: 'session_transport_unavailable' }, { accepted: true }];
  const f = fixture({
    compose: {
      send: async (req) => {
        attempts.push(req);
        return { body: outcomes.shift() };
      },
    },
  });
  await f.send('a', 'unknown');
  const unknown = f.list()[0];
  assert.equal(unknown.status, 'unknown');
  assert.throws(() => f.bridge.control('retry', unknown.requestId));
  await f.send('b', 'retry', 'two');
  const failed = f.list()[0];
  assert.ok(failed.canRetry);
  f.restart();
  await f.bridge.tick();
  assert.equal(attempts.length, 2);
  f.bridge.control('retry', failed.requestId);
  assert.throws(() => f.bridge.control('retry', failed.requestId));
  await f.bridge.tick();
  assert.equal(attempts[2].prompt, 'retry');
  assert.notEqual(attempts[2].request_id, attempts[1].request_id);
  assert.equal(f.list()[0].requestId, failed.requestId);
  assert.equal(f.list()[0].status, 'accepted');
  assert.ok(f.state().commands.every((c) => !c.payload));
});

test('queued commands cannot survive a changed encryption key, expired retry or uncertain restart', async () => {
  const f = fixture();
  await f.send('a', 'private');
  f.state().commands[0].payload = 'invalid';
  f.restart();
  await f.bridge.tick();
  assert.equal(f.list()[0].status, 'failed');
  assert.equal(f.sent.length, 1);
  const x = fixture({ compose: { send: async () => ({ body: { code: 'session_transport_unavailable' } }) } });
  await x.send('b', 'retry');
  x.advance(1800001);
  await x.bridge.tick();
  assert.equal(x.state().commands[0].payload, undefined);
  const pending = Promise.withResolvers();
  const y = fixture({ compose: { send: async () => pending.promise } });
  const task = y.send('c', 'unknown');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(y.list()[0].status, 'sending');
  y.restart();
  assert.equal(y.list()[0].status, 'unknown');
  pending.resolve({ body: { accepted: true } });
  await task;
  assert.equal(y.list()[0].status, 'unknown');
});

test('queue card only allows the owner in the originating conversation to cancel once', async () => {
  const f = fixture();
  await f.send('a', 'password=fixture-password 请继续推进上线');
  await f.send('q', '/queue');
  const { card } = f.cards.find(({ card }) => card.header?.title?.content === '指令状态') || f.cards[0];
  const button = card.body.elements.find((e) => e.tag === 'button');
  assert.ok(button.confirm);
  // The queue card shows a redacted preview, never the secret or full prompt.
  assert.doesNotMatch(JSON.stringify(card), /fixture-password|推进上线/);
  assert.match(JSON.stringify(card), /已隐藏敏感行/);
  const queueMessageId = String(f.cards.findIndex(({ card }) => card.header?.title?.content === '指令状态') + 1);
  const click = (chat, owner) =>
    f.bridge.receiveCardAction({
      operator: { open_id: owner },
      context: { open_chat_id: chat, open_message_id: queueMessageId },
      action: { value: button.behaviors[0].value },
    });
  await click('two', 'ou_me');
  await click('one', 'other');
  assert.equal(f.list()[0].status, 'queued');
  await click('one', 'ou_me');
  const n = f.replies.length;
  await click('one', 'ou_me');
  assert.equal(f.replies.length, n);
  assert.equal(f.list()[0].status, 'cancelled');
});

test('matching transcript and both destination receipts are required for delivered status', async () => {
  const digest = require('node:crypto').createHash('sha256').update('task').digest('hex');
  let stage = 0;
  let failure = true;
  const f = fixture({
    scan: async (t, cursor) =>
      t.sessionId === 'one'
        ? {
            cursor: { count: stage + 2 },
            evidence: { position: 2, digest: stage === 0 ? 'other' : digest },
            notice: stage === 2 ? { status: 'completed', text: 'done' } : undefined,
          }
        : { cursor },
    replyTo: async () => {
      if (failure) throw new Error('offline');
      return 'cockpit';
    },
  });
  f.ready();
  await f.send('a', 'task');
  await f.bridge.tick();
  assert.equal(f.list()[0].status, 'accepted');
  stage++;
  await f.bridge.tick();
  assert.equal(f.list()[0].status, 'running');
  stage++;
  await f.bridge.tick();
  assert.equal(f.list()[0].status, 'replied');
  assert.equal(f.list()[0].sessionSent, true);
  assert.equal(f.list()[0].cockpitSent, false);
  failure = false;
  f.restart();
  await f.bridge.tick();
  assert.equal(f.list()[0].status, 'delivered');
  assert.equal(f.list()[0].cockpitSent, true);
  assert.deepEqual(f.replies, [['one', 'done']]);
});

test('busy management keeps the latest 20, supports stable platform selectors and group scope', async () => {
  const f = fixture();
  f.ready();
  for (let i = 0; i < 23; i++) await f.send(`message-${i}`, '/send codex:one example', 'dm');
  assert.equal(f.list().length, 20);
  await f.send('q', '/queue', 'two');
  assert.equal(f.cards.length, 0);
  assert.match(f.replies.at(-1)[1], /暂无/);
  await f.send('history', '/history', 'dm');
  assert.equal(f.cards[0].card.body.elements.length, 20);
  assert.equal(f.sent.length, 23);
});

test('cancellation during capability lookup prevents native execution', async () => {
  const pending = Promise.withResolvers();
  let count = 0;
  const f = fixture({
    compose: {
      send: async () => {
        count++;
        return { body: { code: 'session_busy' } };
      },
      capability: () => pending.promise,
    },
  });
  await f.send('a', 'task');
  const tick = f.bridge.tick();
  await new Promise((resolve) => setImmediate(resolve));
  f.bridge.control('cancel', f.list()[0].requestId);
  pending.resolve({ body: { supported: true, busy: false } });
  await tick;
  assert.equal(count, 1);
});

test('self check in a private chat never forwards the command to an agent', async () => {
  let checked = 0;
  const f = fixture({
    diagnostics: async () => {
      checked++;
      return { at: new Date().toISOString(), items: [{ state: 'ok', name: '监听', detail: '已连接' }] };
    },
  });
  await f.send('a', '/check', 'dm', 'ou_other');
  await f.send('b', '/check', 'dm');
  assert.equal(checked, 1);
  assert.equal(f.sent.length, 0);
  assert.match(f.replies.at(-1)[1], /配置自检/);
});

test('B08/B09 repeated writer conflicts back off and delayed status patches cannot undo cancellation', async () => {
  let finish;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const updates = [];
  const f = fixture({
    updateCard: async (_id, card) => {
      updates.push(card.header.subtitle.content);
      if (updates.length === 1) await gate;
    },
  });
  await f.send('locked', 'hold');
  await f.bridge.tick();
  await f.bridge.tick();
  assert.match(f.list()[0].detail, /占用/);
  assert.equal(f.sent.length, 3);
  await f.bridge.tick();
  assert.equal(f.sent.length, 3);
  f.advance(10001);
  await f.bridge.tick();
  assert.equal(f.sent.length, 4);
  f.bridge.control('cancel', f.list()[0].requestId);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(updates, ['排队中', '已取消']);
  f.ready();
  f.advance(60001);
  await f.bridge.tick();
  assert.equal(f.sent.length, 4);
});

test('B11 delayed status card recovery clears a failed patch after the next success', async () => {
  let count = 0;
  const f = fixture({
    updateCard: async () => {
      if (++count === 1) throw Error('temporary');
    },
  });
  await f.send('queued', 'pending');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.list()[0].noticeFailed, true);
  f.restart();
  f.ready();
  await f.bridge.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.list()[0].status, 'accepted');
  assert.ok(!f.list()[0].noticeFailed);
});

test('B10/B12 concurrent duplicate events and two sessions remain isolated across a restart', async () => {
  const f = fixture();
  f.ready();
  await Promise.all([f.send('same', 'first'), f.send('same', 'first'), f.send('second', 'other', 'two')]);
  f.restart();
  await f.send('same', 'first');
  await f.send('second', 'other', 'two');
  assert.deepEqual(f.sent.map((x) => [x.sessionId, x.prompt]).sort(), [
    ['one', 'first'],
    ['two', 'other'],
  ]);
  assert.equal(f.list().length, 2);
});
