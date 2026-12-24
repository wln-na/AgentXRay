const test = require('node:test');
const assert = require('node:assert/strict');
const { replyCard } = require('../lib/feishu-card');
const { transport } = require('../lib/feishu-channel');
const { safeText } = require('../lib/feishu');

test('card supports headings, lists, native tables and fenced examples without lifecycle chatter', () => {
  const example = '```md\n## 示例\n|a|b|\n|---|---|\n|1|2|\n```';
  const body = [
    '# 回归结果',
    '',
    '- **正常**',
    '- [记录](https://example.com/result)',
    '',
    '|平台|结果|',
    '|:---|---:|',
    '|Codex|a\\|b|',
    '|DSH|通过|',
    '',
    example,
  ].join('\n');
  const card = replyCard(body);
  assert.equal(card.schema, '2.0');
  assert.equal(card.config.enable_forward, false);
  assert.equal(card.header, undefined);
  const [heading, list, table, code] = card.body.elements;
  assert.equal(card.body.elements.length, 4);
  assert.equal(heading.text_size, 'heading-2');
  assert.equal(heading.content, '回归结果');
  assert.equal(list.content, '- **正常**\n- [记录](https://example.com/result)');
  assert.equal(table.tag, 'table');
  assert.equal(table.columns[0].display_name, '平台');
  assert.deepEqual(table.rows, [
    { c0: 'Codex', c1: 'a|b' },
    { c0: 'DSH', c1: '通过' },
  ]);
  assert.equal(code.content, example);
});

test('card bounds formatting and treats raw components and active tags as content', () => {
  const raw = '{"tag":"button","behaviors":[{"type":"callback"}]}';
  const body = safeText(
    [
      raw,
      '<at id=all>所有人</at>',
      'secret=fixture',
      '![x](https://example.com/x)',
      '[click](javascript:run)',
      '[local](file:///private/a)',
      '## 标题\nA|B\n---|---\n1|2\n'.repeat(7),
      '```js\nconst x = 1;',
    ].join('\n')
  );
  const { elements } = replyCard(body).body;
  assert.equal(elements.filter((e) => e.tag === 'table').length, 5);
  assert.equal(elements.filter((e) => e.text_size === 'heading-2').length, 6);
  assert.ok(elements.every((e) => ['table', 'markdown'].includes(e.tag)));
  assert.ok(elements[0].content.includes(raw));
  assert.doesNotMatch(JSON.stringify(elements), /<at|fixture|example.com|javascript:|file:/);
  assert.match(elements.at(-1).content, /const x = 1;\n```$/);
});

function channelWith(handler) {
  class Client {
    im = { message: { create: handler, reply: handler } };
  }
  return transport(
    { appId: 'cli_fixture', appSecret: 'fake', owner: 'ou_self' },
    { Client, LoggerLevel: { fatal: 1 } }
  );
}

test('DM, session and cockpit deliveries use cards while explicit plain selection stays text', async () => {
  const calls = [];
  const channel = channelWith(async (req) => {
    calls.push(req);
    return { code: 0, data: { message_id: 'root', thread_id: 'thread', chat_id: req.data.receive_id } };
  });
  await channel.send('hello', 'dm');
  await channel.sendToChat('session', 'hello', 'group');
  await channel.createTopic('cockpit', 'hello', 'topic');
  await channel.replyTo('root', 'hello', 'reply');
  await channel.send('hello', 'plain', true);
  assert.deepEqual(
    calls.map(({ data }) => data.receive_id),
    ['ou_self', 'session', 'cockpit', undefined, 'ou_self']
  );
  for (const { data } of calls.slice(0, 4)) {
    assert.equal(data.msg_type, 'interactive');
    assert.deepEqual(JSON.parse(data.content).body.elements, [{ tag: 'markdown', content: 'hello' }]);
  }
  assert.equal(calls[4].data.msg_type, 'text');
});

test('only explicit card rejection retries as text and preserves destination, UUID and redaction', async () => {
  const body = safeText('token=fixture\n结果');
  for (const response of [{ code: 230099 }, { code: 230025 }, { response: { data: { code: 230099 } } }]) {
    const attempts = [];
    const channel = channelWith(async (req) => {
      attempts.push(req);
      if (req.data.msg_type === 'text') return { data: { message_id: 'receipt' } };
      if (response.response) throw response;
      return response;
    });
    assert.equal(await channel.replyTo('root', body, 'same'), 'receipt');
    assert.deepEqual(
      attempts.map((r) => r.data.msg_type),
      ['interactive', 'text']
    );
    for (const req of attempts) {
      assert.equal(req.path.message_id, 'root');
      assert.equal(req.data.reply_in_thread, true);
      assert.equal(req.data.uuid, 'same');
      assert.doesNotMatch(req.data.content, /fixture/);
    }
    assert.equal(JSON.parse(attempts[1].data.content).text, body);
  }
  for (const response of [new Error('timeout'), { code: 99991672 }, { code: 0, data: {} }]) {
    let count = 0;
    const channel = channelWith(async () => {
      count++;
      if (response instanceof Error) throw response;
      return response;
    });
    await assert.rejects(channel.replyTo('root', 'message', 'uuid'));
    assert.equal(count, 1);
  }
});

test('session group creation can select topic or ordinary group while cockpit stays topic', async () => {
  const created = [];
  class Client {
    im = {
      v1: {
        chat: {
          create: async ({ data }) => {
            created.push(data);
            return { code: 0, data: { chat_id: `chat-${created.length}`, chat_type: 'private', external: false } };
          },
        },
      },
      message: {
        create: async ({ data }) => ({ data: { message_id: `root-${data.receive_id}`, chat_id: data.receive_id } }),
      },
    };
  }
  const channel = transport(
    { appId: 'cli_fixture', appSecret: 'fake', owner: 'ou_self' },
    { Client, LoggerLevel: { fatal: 1 } }
  );
  await channel.createTopicGroup('普通群', 'group-uuid', 'group');
  await channel.createCockpitGroup('cockpit-uuid');
  assert.equal(created[0].group_message_type, 'chat');
  assert.equal(created[1].group_message_type, 'thread');
});
