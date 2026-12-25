const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const esbuild = require('../frontend/node_modules/esbuild');
const { normalizeClaudeCodeRecord } = require('../lib/platforms/claude');

let reader;
test.before(async () => {
  const root = path.resolve(__dirname, '../frontend');
  const build = await esbuild.build({
    absWorkingDir: root,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { MessageList } from './src/views/sessions/MessageList';
        import { buildReaderTurns } from './src/views/sessions/readerTurns';
        import { botmuxMessages } from './src/views/sessions/botmuxMessages';
        export { splitUserMessageContext } from './src/views/sessions/lib';
        export { parseBotmuxSend } from './src/views/sessions/botmuxSend';
        export const cards = messages => Array.from(botmuxMessages(buildReaderTurns(messages)).values()).flatMap(t => t.items);
        export function render(messages, mode = 'conversation', revealMessageId = null) {
          return renderToStaticMarkup(createElement(MessageList, { messages, mode, revealMessageId,
            turns: buildReaderTurns(messages), platform:'claude-code', visibleUnitCount: 60,
            timing:{ timingByMessage:new Map() } }));
        }
      `,
      resolveDir: root,
    },
    bundle: true,
    platform: 'node',
    write: false,
    jsx: 'automatic',
    define: { 'import.meta.env': '{}' },
    plugins: [
      {
        name: 'mock-store',
        setup(builder) {
          builder.onResolve({ filter: /^@\/store$/ }, () => ({ path: 'store', namespace: 'mock' }));
          builder.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
            contents: 'export const useAppStore = pick => pick({})',
          }));
        },
      },
    ],
  });
  const loaded = new Module(__filename, module);
  loaded._compile(build.outputFiles[0].text, __filename);
  reader = loaded.exports;
});

const question = (input = '检查测试') => ({ id: 'question', role: 'user', content: [{ type: 'text', text: input }] });
const call = (id, command = 'botmux send --response-kind final --no-mention "重试通过"') =>
  normalizeClaudeCodeRecord({
    uuid: id,
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Bash', id, input: { command } }] },
  });
const result = (id, data) =>
  normalizeClaudeCodeRecord({
    uuid: `receipt-${id}`,
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify(data) }] },
  });

test('D1 preserves literal user examples inside the envelope and unknown boundaries', () => {
  const input = '请检查 <system-reminder>正文</system-reminder>';
  const wrapped = `<botmux_routing>replyDelivery: send</botmux_routing><user_message>${input}</user_message>`;
  const parts = reader.splitUserMessageContext(wrapped);
  assert.equal(parts.input, input);
  assert.equal(parts.contexts.length, 1);
  assert.equal(reader.splitUserMessageContext(`疑似示例：${wrapped}`).input, `疑似示例：${wrapped}`);
  assert.equal(reader.splitUserMessageContext('<user_message>未闭合').input, '<user_message>未闭合');
  assert.match(reader.render([question(wrapped)]), /附带上下文/);
  assert.match(reader.render([question(wrapped)], 'all', 'question'), /<details open=""[^>]*><summary[^>]*>附带上下文/);
});

test('literal routing examples never turn a normal answer into an automatic delivery', () => {
  const example = '说明 <botmux_routing>replyDelivery: transcript</botmux_routing> 的作用';
  assert.equal(reader.splitUserMessageContext(example).input, example);
  const reply = { role: 'assistant', id: 'answer', content: [{ type: 'text', text: '已发送' }] };
  assert.equal(reader.cards([question(example), reply]).length, 0);
});

test('D3 separate destinations never count as the final reply here; card body masks credentials', () => {
  const records = [
    question(),
    call('a', 'botmux send --into root --response-kind final "password=example123"'),
    result('a', { success: true }),
  ];
  const html = reader.render(records);
  assert.match(html, /指定话题/);
  assert.match(html, /尚未记录最终回复/);
  assert.doesNotMatch(html, /example123/);
});

test('D2–D3 genuine Bash command with paired receipt is visible outside the process', () => {
  const records = [question(), call('a'), result('a', { success: true, delivered: true })];
  for (const mode of ['conversation', 'all']) {
    const html = reader.render(records, mode);
    assert.match(html, /重试通过/);
    assert.match(html, /已送达/);
    assert.match(html, /查看发送调用/);
    assert.match(html, /查看回执/);
    assert.doesNotMatch(html, /尚未记录最终回复/);
    assert.equal(html.match(/data-reader-turn=/g).length, 1);
  }
  assert.doesNotMatch(reader.render([question('botmux send "示例"')]), /botmux-message/);
});

test('D3 literal parsing handles quoted heredocs, targets and attachments, never evaluates shell syntax', () => {
  const { parseBotmuxSend: parse } = reader;
  assert.equal(parse("botmux send --no-mention <<'EOF'\n第一行\n$literal\nEOF").body, '第一行\n$literal');
  assert.equal(parse('botmux send "正文" --into root --response-kind=progress').target, '指定话题');
  assert.equal(parse('botmux send --files ./not-read').media, '附件');
  assert.equal(parse('botmux send --card-json \'{"secret":"private-data"}\'').body, '');
  for (const source of [
    'botmux send --dry-run preview',
    'echo botmux send x',
    'botmux send $VAR',
    'botmux send "$(id)"',
    'botmux send x && echo ok',
  ])
    assert.equal(parse(source), null);
});

test('D3 no receipt, parallel receipts, failure and retry are distinct from delivery', () => {
  assert.equal(reader.cards([question(), { ...call('a'), status: 'running' }])[0].status, '发送中');
  assert.equal(
    reader.cards([
      question(),
      call('a'),
      result('a', { success: true, messageId: 'm' }),
      result('a', { success: false }),
    ])[0].status,
    '发送状态未知'
  );
  const records = [
    question(),
    call('a'),
    call('b'),
    call('c'),
    call('d'),
    call('e'),
    result('b', { success: true }),
    result('c', { success: false }),
    result('a', { status: 'delivered' }),
    result('e', { success: false, delivered: true }),
  ];
  assert.deepEqual(
    reader.cards(records).map((card) => card.status),
    ['已送达', '已提交', '发送失败', '发送状态未知', '发送状态未知']
  );
  assert.equal(reader.cards([question(), call('a'), result('a', { status: 'pending' })])[0].status, '发送中');
});

test('D3 conflicting receipt fields never confirm delivery, regardless of field priority', () => {
  const status = (data) => reader.cards([question(), call('a'), result('a', data)])[0].status;
  for (const data of [
    { deliveryStatus: 'delivered', status: 'failed' },
    { delivery_status: 'rejected', deliveryStatus: 'accepted' },
    { delivery_status: 'delivered', status: 'pending' },
    { deliveryStatus: 'failed', status: 'DELIVERED' },
    { deliveryStatus: 'unknown', delivery_status: 'failed', delivered: true },
  ])
    assert.equal(status(data), '发送状态未知');
  assert.equal(status({ deliveryStatus: 'delivered', status: 'accepted' }), '已送达');
  assert.equal(status({ deliveryStatus: 'unknown', status: 'failed' }), '发送失败');
  assert.equal(reader.cards([question(), { ...call('a'), isError: true }])[0].status, '发送失败');
});

test('D4 auto-transcript is not a receipt; explicit linkage collapses duplicate output and retains evidence', () => {
  const wrapped = question(
    '<botmux_routing>replyDelivery: "transcript"</botmux_routing><user_message>继续</user_message>'
  );
  const reply = { role: 'assistant', id: 'answer', content: [{ type: 'text', text: '重试通过' }] };
  assert.equal(reader.cards([wrapped, reply])[0].status, '发送状态未知');
  assert.equal(reader.cards([question(), reply]).length, 0);
  const records = [
    wrapped,
    call('abc'),
    result('abc', { messageId: 'm1', status: 'delivered' }),
    { ...reply, details: { botmux: { forwarded: true, status: 'delivered', messageId: 'm1' } } },
  ];
  const cards = reader.cards(records);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].evidence.length, 3);
  assert.equal(reader.render(records).match(/重试通过/g).length, 1);
  assert.match(reader.render(records, 'all', 'answer'), /message-reader-answer-assistant/);
});
