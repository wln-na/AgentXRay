const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createBridge, store } = require('../lib/feishu');

const credentials = { appId: 'cli_adopt', appSecret: 'fixture-only', owner: 'ou_owner', replies: true };

function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-feishu-adopt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const database = store(dir);
  let now = 100000000;
  const sent = [];
  const scans = [];
  const candidates = options.candidates || [{ platform: 'codex', sessionId: 'session-a', label: 'Codex · project-a' }];
  const bridge = createBridge({
    credentials,
    database,
    clock: () => now,
    discover: async () => candidates,
    scan: async (target, previous) => {
      scans.push({ target, previous });
      if (options.scan) return options.scan(target, previous);
      return { cursor: previous ? previous + 1 : 1 };
    },
    send: async (text) => {
      sent.push(text);
      return `om_${sent.length}`;
    },
    compose: { send: async () => ({ body: { accepted: true } }) },
    ...options.transport,
  });
  const event = (id, text, overrides = {}) => ({
    sender: { sender_type: 'user', sender_id: { open_id: overrides.owner || credentials.owner } },
    message: {
      message_id: id,
      create_time: String(now),
      chat_type: overrides.chatType || 'p2p',
      chat_id: overrides.chatId || 'oc_dm',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  });
  return {
    bridge,
    database,
    sent,
    scans,
    event,
    advance(ms) {
      now += ms;
    },
  };
}

function tokenFrom(text) {
  const match = text.match(/(?:^|\n)([a-f0-9]{12}) ·/);
  assert.ok(match, `candidate token missing in: ${text}`);
  return match[1];
}

function tokensFrom(text) {
  return [...text.matchAll(/(?:^|\n)([a-f0-9]{12}) ·/g)].map((match) => match[1]);
}

test('Card 2.0: distinct receipts, owner, chat, confirmation, revalidation and replay', async (t) => {
  const cards = [];
  const groups = [];
  const candidates = [
    {
      platform: 'codex',
      sessionId: 'only-last-eight-12345678',
      label: '/private/secret',
      lastActivity: '2026-01-01T03:00:00Z',
    },
  ];
  const f = fixture(t, {
    candidates,
    transport: {
      sendCard: async (chat, card) => {
        assert.equal(chat, 'oc_dm');
        cards.push(card);
        return `om_${cards.length}`;
      },
      createTopicGroup: async (name, uuid) => {
        assert.match(name, /codex · 12345678/);
        groups.push(uuid);
        return { chatId: 'oc_session' };
      },
      sendToChat: async () => 'om_root',
    },
  });
  await f.bridge.follow({ ...candidates[0], mode: 'notify' });
  for (const n of [1, 2]) await f.bridge.receive(f.event(`pick${n}`, '/adopt'));
  const [first, second] = cards.map((card) => card.body.elements[1].columns[1].elements[0]);
  assert.equal(cards[0].schema, '2.0');
  assert.ok(first.confirm.title.content);
  assert.doesNotMatch(JSON.stringify(cards), /secret|only-last-eight/);
  assert.equal(first.behaviors[0].type, 'callback');
  assert.equal(first.behaviors[0].value.groupType, 'group');
  assert.notEqual(first.behaviors[0].value.token, second.behaviors[0].value.token);
  const click = (button, root, chat = 'oc_dm', owner = 'ou_owner') =>
    f.bridge.receiveCardAction({
      operator: { open_id: owner },
      context: { open_chat_id: chat, open_message_id: root },
      action: { value: button.behaviors[0].value },
    });
  await click(first, 'om_2');
  await click(first, 'om_1', 'oc_other');
  await click(first, 'om_1', 'oc_dm', 'ou_other');
  assert.equal(groups.length, 1);
  await click(first, 'om_1');
  assert.match(f.sent.at(-1), /openChatId=oc_session/);
  assert.equal(f.bridge.status().targets[0].reply, true);
  await click(first, 'om_1');
  await click(second, 'om_2');
  assert.equal(groups.length, 1);
  await f.bridge.receive(f.event('stale', '/adopt'));
  candidates.length = 0;
  await click(cards[2].body.elements[1].columns[1].elements[0], 'om_3');
  assert.match(f.sent.at(-1), /变化/);
  await f.bridge.receive(f.event('empty', '/adopt'));
  assert.match(f.sent.at(-1), /没有找到/);
});

test('failed group creation leaves no reply target and retries with the same UUID', async (t) => {
  let button;
  const ids = [];
  const f = fixture(t, {
    transport: {
      sendCard: async (_, card) => {
        button = card.body.elements[1].columns[1].elements[0];
        return 'om_pick';
      },
      createTopicGroup: async (_, uuid) => {
        ids.push(uuid);
        throw new Error('private error');
      },
      sendToChat: async () => 'om_root',
    },
  });
  for (const id of ['one', 'two']) {
    await f.bridge.receive(f.event(id, '/adopt'));
    await f.bridge.receiveCardAction({
      operator: { open_id: 'ou_owner' },
      context: { open_chat_id: 'oc_dm', open_message_id: 'om_pick' },
      action: { value: button.behaviors[0].value },
    });
    assert.match(f.sent.at(-1), /绑定未完成/);
    assert.deepEqual(f.bridge.status().targets, []);
  }
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
});

test('failed card delivery falls back to a usable text choice', async (t) => {
  const f = fixture(t, {
    transport: {
      sendCard: async () => {
        throw new Error('offline');
      },
    },
  });
  await f.bridge.receive(f.event('one', '/adopt'));
  await f.bridge.receive(f.event('two', `/adopt ${tokenFrom(f.sent[0])}`));
  assert.equal(f.bridge.status().targets.length, 1);
});

test('candidate cards use a three-column layout with a group-type legend', async (t) => {
  const cards = [];
  const f = fixture(t, {
    candidates: [
      {
        platform: 'codex',
        sessionId: 'codex-active-1111',
        title: '修复登录认证\n并更新测试',
        lastActivity: '2026-12-18T08:00:00Z',
      },
      {
        platform: 'claude-code',
        sessionId: 'claude-active-2222',
        title: 'api_key = fixture-secret',
        lastActivity: '2026-12-18T07:00:00Z',
      },
      { platform: 'dsh', sessionId: 'dsh-active-3333', lastActivity: '2026-12-18T06:00:00Z' },
    ],
    transport: {
      sendCard: async (_chat, card) => {
        cards.push(card);
        return 'om_card';
      },
    },
  });
  await f.bridge.receive(f.event('candidate-list', '/adopt'));
  const legend = cards[0].body.elements[0];
  assert.match(legend.content, /普通群/);
  assert.match(legend.content, /话题群/);
  const rows = cards[0].body.elements.slice(1);
  assert.equal(rows.length, 3);
  const subjects = rows.map((row) => row.columns[0].elements[0].content);
  assert.match(subjects[0], /修复登录认证 并更新测试 · Codex · ive-1111/);
  assert.doesNotMatch(subjects[1], /fixture-secret/);
  assert.match(subjects[1], /已隐藏敏感行/);
  assert.match(subjects[2], /dsh · ive-3333/);
  assert.ok(subjects.every((content) => content.length <= 120));
  for (const [index, row] of rows.entries()) {
    const [groupButton, topicButton] = [row.columns[1].elements[0], row.columns[2].elements[0]];
    assert.equal(groupButton.text.content, '普通群');
    assert.equal(topicButton.text.content, '话题群');
    assert.equal(groupButton.type, 'primary_filled');
    assert.equal(topicButton.type, 'default');
    assert.equal(groupButton.behaviors[0].value.groupType, 'group');
    assert.equal(topicButton.behaviors[0].value.groupType, 'topic');
    assert.match(groupButton.confirm.title.content, /为普通群？/);
    assert.doesNotMatch(`${groupButton.confirm.title.content}${topicButton.confirm.title.content}`, /fixture-secret/);
    assert.ok(index < 2 || groupButton.confirm.text.content.includes('仅接收新通知'));
  }
});

test('permission failure attempts automatic repair before asking for manual login', async (t) => {
  let button;
  let repaired = 0;
  const f = fixture(t, {
    transport: {
      sendCard: async (_chat, card) => {
        button = card.body.elements[1].columns[1].elements[0];
        return 'om_card';
      },
      createTopicGroup: async () => {
        throw Object.assign(new Error('permission denied'), { code: 99991672 });
      },
      sendToChat: async () => 'om_root',
      repairPermissions: async () => {
        repaired += 1;
        return { ok: true };
      },
    },
  });
  await f.bridge.receive(f.event('m-list', '/adopt'));
  await f.bridge.receiveCardAction({
    operator: { open_id: credentials.owner },
    context: { open_chat_id: 'oc_dm', open_message_id: 'om_card' },
    action: { value: button.behaviors[0].value },
  });
  assert.equal(repaired, 1);
  assert.match(f.sent.at(-1), /自动补齐飞书权限/);
  assert.equal(f.bridge.status().targets.length, 0);
});

test('adopt lists a short-lived candidate and binds after confirmation rescan', async (t) => {
  const f = fixture(t);
  await f.bridge.receive(f.event('m-list', '/adopt'));
  const token = tokenFrom(f.sent[0]);
  assert.match(f.sent[0], /5 分钟/);
  await f.bridge.receive(f.event('m-adopt', `/adopt ${token}`));
  assert.match(f.sent[1], /已绑定/);
  assert.equal(f.bridge.status().targets.length, 1);
  assert.equal(f.bridge.status().targets[0].sessionId, 'session-a');
  assert.equal(f.scans.length, 1);
});

test('adopt token is scoped to owner and private chat', async (t) => {
  const f = fixture(t);
  await f.bridge.receive(f.event('m-list', '/adopt', { chatId: 'oc_owner' }));
  const token = tokenFrom(f.sent[0]);
  await f.bridge.receive(f.event('m-other-owner', `/adopt ${token}`, { owner: 'ou_other', chatId: 'oc_owner' }));
  assert.equal(f.bridge.status().targets.length, 0);
  await f.bridge.receive(f.event('m-other-chat', `/adopt ${token}`, { chatId: 'oc_other' }));
  assert.equal(f.bridge.status().targets.length, 0);
});

test('adopt rejects an expired token and does not rescan or bind', async (t) => {
  const f = fixture(t);
  await f.bridge.receive(f.event('m-list', '/adopt'));
  const token = tokenFrom(f.sent[0]);
  f.advance(5 * 60 * 1000 + 1);
  await f.bridge.receive(f.event('m-expired', `/adopt ${token}`));
  assert.match(f.sent[1], /过期或不属于当前私聊/);
  assert.equal(f.bridge.status().targets.length, 0);
  assert.equal(f.scans.length, 0);
});

test('adopt confirmation rescans the session and fails closed when it disappeared', async (t) => {
  const f = fixture(t, {
    scan: async () => {
      throw new Error('session disappeared');
    },
  });
  await f.bridge.receive(f.event('m-list', '/adopt'));
  const token = tokenFrom(f.sent[0]);
  await assert.rejects(f.bridge.receive(f.event('m-confirm', `/adopt ${token}`)), /session disappeared/);
  assert.equal(f.bridge.status().targets.length, 0);
  assert.equal(f.scans.length, 1);
  assert.equal(f.sent[1], undefined);
});

test('unbind invalidates the target generation and does not touch another target', async (t) => {
  const f = fixture(t, {
    candidates: [
      { platform: 'codex', sessionId: 'session-a', label: 'Codex · project-a' },
      { platform: 'claude-code', sessionId: 'session-b', label: 'Claude · project-b' },
    ],
  });
  await f.bridge.receive(f.event('m-list', '/adopt'));
  const first = tokenFrom(f.sent[0]);
  await f.bridge.receive(f.event('m-adopt', `/adopt ${first}`));
  await f.bridge.receive(f.event('m-list-2', '/adopt'));
  const second = tokensFrom(f.sent[2])[1];
  await f.bridge.receive(f.event('m-adopt-2', `/adopt ${second}`));
  await f.bridge.receive(f.event('m-sessions', '/sessions'));
  await f.bridge.receive(f.event('m-unbind', '/unbind codex:session-a'));
  assert.equal(f.bridge.status().targets.length, 1);
  assert.equal(f.bridge.status().targets[0].sessionId, 'session-b');
  assert.equal(f.database.load(credentials.appId).targets.length, 1);
});

test('group names and cockpit topics use validated, bounded titles without storing prompts', async (t) => {
  const names = [];
  const topics = [];
  const f = fixture(t, {
    scan: async ({ sessionId }) => ({
      cursor: 1,
      title:
        sessionId === 'test-1' ? '解决登录\n故障 /Users/example/private <at id=all></at>' : 'password=fixture-password',
    }),
    transport: {
      createTopicGroup: async (name) => ({ chatId: `chat-${names.push(name)}` }),
      sendToChat: async () => 'root',
      createCockpitGroup: async () => ({ chatId: 'cockpit' }),
      createTopic: async (_, text) => ({ rootMessageId: `topic-${topics.push(text)}` }),
    },
  });
  for (const sessionId of ['test-1', 'test-2', 'test-1']) {
    await f.bridge.follow({ platform: 'codex', sessionId, mode: 'notify', title: 'untrusted' });
  }
  assert.deepEqual(names, ['解决登录 故障 · Codex', 'AgentXRay · codex · test-2']);
  assert.equal(topics.length, 2);
  assert.ok(topics[0].startsWith(names[0]));
  assert.doesNotMatch(topics.join(''), /private|untrusted|example/);
  const stored = f.database.load(credentials.appId);
  assert.doesNotMatch(JSON.stringify(stored), /example|private|untrusted|<at/);
  assert.ok(stored.targets.some((target) => target.title === '解决登录 故障'));
});

test('adopt uses the refreshed title and keeps a short Unicode-safe group name', async (t) => {
  const candidates = [{ platform: 'claude-code', sessionId: 'code-1', title: '旧标题' }];
  const names = [];
  const f = fixture(t, {
    candidates,
    transport: {
      createTopicGroup: async (name) => {
        names.push(name);
        return { chatId: 'new' };
      },
      sendToChat: async () => 'root',
    },
  });
  await f.bridge.receive(f.event('pick-title', '/adopt text'));
  candidates[0].title = `新${'📝'.repeat(50)}`;
  await f.bridge.receive(f.event('apply-title', `/adopt ${tokenFrom(f.sent[0])}`));
  assert.deepEqual(names, [`新${'📝'.repeat(41)}… · Claude Code`]);
});

test('adopt reports reusing the archived group when rebinding after an unbind', async (t) => {
  const groups = [];
  const f = fixture(t, {
    transport: {
      createTopicGroup: async (name, uuid) => {
        groups.push({ name, uuid });
        return { chatId: 'oc_reuse' };
      },
      sendToChat: async () => 'om_root',
      createCockpitGroup: async () => ({ chatId: 'oc_cockpit' }),
      createTopic: async () => ({ rootMessageId: 'topic_1' }),
    },
  });
  await f.bridge.receive(f.event('m-list', '/adopt'));
  const token = tokenFrom(f.sent[0]);
  await f.bridge.receive(f.event('m-bind', `/adopt ${token}`));
  assert.match(f.sent.at(-1), /已绑定/);
  assert.match(f.sent.at(-1), /已创建新群/);
  await f.bridge.receive(f.event('m-unbind', '/unbind codex:session-a'));
  assert.match(f.sent.at(-1), /已解除绑定/);
  await f.bridge.receive(f.event('m-list-2', '/adopt'));
  await f.bridge.receive(f.event('m-rebind', `/adopt ${tokenFrom(f.sent.at(-1))}`));
  assert.match(f.sent.at(-1), /已绑定/);
  assert.match(f.sent.at(-1), /已复用 7 天内解绑的原群/);
  assert.equal(groups.length, 1);
});
