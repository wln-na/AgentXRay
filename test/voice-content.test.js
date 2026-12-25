const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MAX_SPEECH_CHARS,
  speechMessageId,
  cleanSpeechText,
  clipSpeechText,
  selectSpeechContent,
} = require('../lib/voice-content');

test('明确的过程预告优先过滤，即使包含结果关键词', () => {
  assert.equal(selectSpeechContent('我会先完成配置检查，再确认失败回退。'), '');
  assert.equal(selectSpeechContent('正在检查是否存在重复播报风险。'), '');
  assert.equal(selectSpeechContent('先检查一下配置，再汇报结果。'), '');
  assert.equal(selectSpeechContent('目前正在读取日志。'), '');
  assert.equal(selectSpeechContent('I will inspect the session first.'), '');
});

test('同一条消息按句和行过滤过程句，保留结论', () => {
  assert.equal(selectSpeechContent('正在读取配置。\n结论：已修复重复播报。'), '结论：已修复重复播报。');
  assert.equal(selectSpeechContent('正在检查配置。检查完成，发现回退正常。'), '检查完成，发现回退正常。');
});

test('进度消息合并后只播报一次有信息量的结果', () => {
  const text = selectSpeechContent([
    { role: 'assistant', content: [{ type: 'text', text: '正在读取项目。' }] },
    { role: 'assistant', content: [{ type: 'text', text: '正在运行测试' }] },
    { role: 'assistant', content: [{ type: 'text', text: '测试已通过，语音链路已经打通。' }] },
  ]);
  assert.equal(text, '测试已通过，语音链路已经打通。');
});

test('只有进度消息时不产生播报内容', () => {
  assert.equal(
    selectSpeechContent([
      { role: 'assistant', content: [{ type: 'text', text: '正在读取项目。' }] },
      { role: 'assistant', content: [{ type: 'text', text: '正在运行测试。' }] },
    ]),
    ''
  );
});

test('保留以过程动词开头但包含结果的句子', () => {
  assert.equal(selectSpeechContent('检查完成，发现自动朗读没有开启。'), '检查完成，发现自动朗读没有开启。');
  assert.equal(selectSpeechContent('运行结果：950 项测试全部通过。'), '运行结果：950 项测试全部通过。');
});

test('工具、日志和代码块不进入播报，链接保留标题', () => {
  assert.equal(
    cleanSpeechText('结论：已修复。\n```js\nconsole.log("noise")\n```\n[查看报告](https://example.com)\n$ npm test'),
    '结论：已修复。 查看报告'
  );
});

test('合并片段不会制造重复句号或英文句号混排', () => {
  assert.equal(selectSpeechContent(['第一句已经完成。', '第二句也完成了。']), '第一句已经完成。第二句也完成了。');
  assert.equal(
    selectSpeechContent(['First step is done.', 'Second step is ready.']),
    'First step is done. Second step is ready.'
  );
});

test('长内容在句子边界截断并保持上限', () => {
  const text = selectSpeechContent({
    role: 'assistant',
    content: [{ type: 'text', text: `${'第一句已经完成。'.repeat(40)} 第二句不应无限延长。` }],
  });
  assert.ok(text.length <= MAX_SPEECH_CHARS);
  assert.match(text, /。$/);
});

test('maxChars 对 emoji 使用完整字符计数且不会重复句号', () => {
  const emojiText = clipSpeechText('😀'.repeat(100), 80);
  assert.equal([...emojiText].length, 80);
  assert.ok(!emojiText.includes('\uFFFD'));

  const text = clipSpeechText('较长的播报内容。'.repeat(40), 80);
  assert.ok([...text].length <= 80);
  assert.doesNotMatch(text, /。{2,}$/);
});

test('长背景保留末尾结果句', () => {
  const input = `${'背景信息需要保留但不是最终结论。'.repeat(24)}结论：真正的问题是音频取消竞态。`;
  const text = selectSpeechContent(input);
  assert.ok([...text].length <= MAX_SPEECH_CHARS);
  assert.match(text, /真正的问题是音频取消竞态。$/);
});

test('structured assistant content excludes reasoning and tool parts', () => {
  assert.equal(
    selectSpeechContent({
      role: 'assistant',
      content: [
        { type: 'thinking', text: '内部推理已完成。' },
        { type: 'reasoning', text: '内部分析结论。' },
        { type: 'tool_result', text: '工具原始结果。' },
        { type: 'output_text', text: '用户结果已完成。' },
      ],
    }),
    '用户结果已完成。'
  );
});

test('browser and server selectors agree on structured content and clipping', () => {
  const path = require('node:path');
  const { buildSync } = require('../frontend/node_modules/esbuild');
  const { runInNewContext } = require('node:vm');
  const built = buildSync({
    entryPoints: [path.join(__dirname, '../frontend/src/lib/voiceContent.ts')],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const browserModule = { exports: {} };
  runInNewContext(built.outputFiles[0].text, { module: browserModule, exports: browserModule.exports });
  const cases = [
    '先检查一下配置，再汇报结果。',
    '# 错误：认证失败，请重新登录。',
    'Error: Authentication failed. Please sign in again.',
    `${'背景信息。'.repeat(100)}结论：音频取消竞态已修复。`,
    `${Array.from({ length: 80 }, (_, index) => `背景细节第${index}项。`).join('')}结论：认证失败。请重新登录后重试。`,
    { role: undefined, content: [{ type: '', text: '兼容消息已完成。' }] },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', text: '内部推理已完成。' },
        { type: 'tool_result', text: '工具原始结果。' },
        { type: 'text', text: '测试已通过。' },
        { type: 'output_text', text: '用户结果已完成。' },
      ],
    },
  ];
  for (const input of cases) {
    assert.equal(browserModule.exports.selectSpeechContent(input), selectSpeechContent(input));
    assert.equal(browserModule.exports.speechMessageId(input), speechMessageId(input));
  }
});

test('user-facing error headings and error messages remain speakable', () => {
  assert.equal(selectSpeechContent('# 错误：认证失败，请重新登录。'), '错误：认证失败，请重新登录。');
  assert.equal(
    selectSpeechContent('Error: Authentication failed. Please sign in again.'),
    'Error: Authentication failed. Please sign in again.'
  );
});

test('clipped result retains its following action instruction', () => {
  const input = `${Array.from({ length: 80 }, (_, index) => `背景细节第${index}项。`).join('')}结论：认证失败。请重新登录后重试。`;
  const output = selectSpeechContent(input);
  assert.match(output, /结论：认证失败。请重新登录后重试。$/);
  assert.ok([...output].length <= MAX_SPEECH_CHARS);
});

test('anonymous speech identity is stable across payload copies and distinguishes raw fragments', () => {
  const message = {
    role: 'assistant',
    timestamp: '2026-11-17T12:00:00Z',
    content: [{ type: 'text', text: '结果已完成。' }],
  };
  assert.equal(speechMessageId(message), speechMessageId(JSON.parse(JSON.stringify(message))));
  assert.notEqual(speechMessageId(message), speechMessageId({ ...message, timestamp: '2026-11-17T12:00:01Z' }));
  assert.notEqual(
    speechMessageId(message),
    speechMessageId({ ...message, content: [{ type: 'text', text: '另一结果。' }] })
  );
  assert.equal(speechMessageId({ ...message, id: 'source-id' }), 'source-id');
  assert.ok(speechMessageId({ ...message, content: [{ type: 'text', text: '长'.repeat(10000) }] }).length < 512);
});
