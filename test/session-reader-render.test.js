const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('../frontend/node_modules/esbuild');
const { normalizeClaudeCodeRecord } = require('../lib/platforms/claude');

const root = path.join(__dirname, '..', 'frontend');
let reader;

test.before(async () => {
  // Render the real components, Markdown, tools and React hooks. Only the app
  // store is replaced so SSR can exercise both orders without a browser.
  const built = await esbuild.build({
    absWorkingDir: root,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { MessageList } from './src/views/sessions/MessageList';
        export { buildReaderTurns, readerAnchorId, searchReaderTurns } from './src/views/sessions/readerTurns';
        export { setReaderStore } from '@/store';
        export function render(props) {
          return renderToStaticMarkup(createElement(MessageList, props));
        }
      `,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    jsx: 'automatic',
    define: { 'import.meta.env': '{}' },
    plugins: [
      {
        name: 'reader-test-store',
        setup(build) {
          build.onResolve({ filter: /^@\/store$/ }, () => ({ path: 'reader-store', namespace: 'reader-store' }));
          build.onLoad({ filter: /.*/, namespace: 'reader-store' }, () => ({
            contents: `
              let state = { msgOrder: 'oldest-first', voiceEnabled: false };
              export const useAppStore = selector => selector(state);
              export const setReaderStore = patch => { state = { ...state, ...patch }; };
            `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const loaded = new Module(__filename, module);
  loaded.filename = __filename;
  loaded.paths = module.paths;
  loaded._compile(built.outputFiles[0].text, __filename);
  reader = loaded.exports;
});

test.beforeEach(() => reader.setReaderStore({ msgOrder: 'oldest-first', voiceEnabled: false }));

function msg(id, role, text, extra = {}) {
  return {
    id,
    role,
    timestamp: null,
    content: [{ type: 'text', text }],
    usage: null,
    model: null,
    provider: null,
    toolCallId: null,
    toolName: null,
    details: null,
    isError: false,
    ...extra,
  };
}

function render(messages, overrides = {}) {
  return reader.render({
    messages,
    turns: reader.buildReaderTurns(messages),
    mode: 'all',
    revealMessageId: null,
    platform: 'codex',
    sessionId: 'reader-test',
    msgFilter: null,
    timing: { visibleMessages: messages, timingByMessage: new Map() },
    visibleUnitCount: 60,
    onLoadMore: () => {},
    ...overrides,
  });
}

function fixture() {
  return [
    msg('question', 'user', 'QUESTION_BODY'),
    msg('context', 'developer', 'CONTEXT_SECRET'),
    msg('thought', 'reasoning', 'THINKING_SECRET'),
    msg('note', 'assistant', 'COMMENTARY_SECRET', { phase: 'commentary' }),
    msg('call', 'toolCall', '', { toolCallId: 'call-link', toolName: 'exec', details: { command: 'ARGUMENT_SECRET' } }),
    msg('result', 'toolResult', 'OUTPUT_SECRET', { toolCallId: 'call-link', toolName: 'exec', isError: true }),
    msg('error', 'error', 'ERROR_SECRET'),
    msg('reply', 'assistant', 'FINAL_BODY'),
  ];
}

function assertUniqueIds(html) {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, `Duplicate DOM ids: ${ids.join(', ')}`);
}

test('initial render shows live assistant phases while keeping process details closed', () => {
  const html = render(fixture());
  assert.match(html, /QUESTION_BODY/);
  assert.match(html, /FINAL_BODY/);
  assert.match(html, /COMMENTARY_SECRET/);
  assert.match(html, /执行过程 · 2 步/);
  assert.match(html, /执行过程 · 3 步/);
  assert.match(html, /2 个错误/);
  assert.doesNotMatch(html, /CONTEXT_SECRET|THINKING_SECRET|OUTPUT_SECRET|ERROR_SECRET|data-reader-step|<details open/);
  const firstProcess = html.indexOf('data-testid="reader-process"');
  const secondProcess = html.indexOf('data-testid="reader-process"', firstProcess + 1);
  assert.ok(html.indexOf('QUESTION_BODY') < firstProcess);
  assert.ok(firstProcess < html.indexOf('COMMENTARY_SECRET'));
  assert.ok(html.indexOf('COMMENTARY_SECRET') < secondProcess);
  assert.ok(secondProcess < html.indexOf('FINAL_BODY'));
  assert.match(html, /max-w-\[860px\]/);
  const [turn] = reader.buildReaderTurns(fixture());
  assert.ok(html.includes(`<section id="${turn.key}" data-reader-turn="${turn.key}"`));
  assertUniqueIds(html);
});

test('consecutive intermediate assistant phases stay consecutive before the final reply', () => {
  const html = render([
    msg('question', 'user', 'QUESTION_BODY'),
    msg('progress-one', 'assistant', 'PROGRESS_ONE', { phase: 'commentary' }),
    msg('progress-two', 'assistant', 'PROGRESS_TWO', { phase: 'analysis' }),
    msg('reply', 'assistant', 'FINAL_BODY', { phase: 'final' }),
  ]);
  assert.ok(html.indexOf('PROGRESS_ONE') < html.indexOf('PROGRESS_TWO'));
  assert.ok(html.indexOf('PROGRESS_TWO') < html.indexOf('FINAL_BODY'));
  assert.doesNotMatch(html, /执行过程|reader-process/);
});

test('interleaves phase replies with execution segments in source order', () => {
  const records = [
    msg('question', 'user', 'QUESTION_BODY'),
    msg('call-one', 'toolCall', '', {
      toolCallId: 'call-one',
      toolName: 'exec',
      details: { command: 'FIRST_ARGUMENT' },
    }),
    msg('result-one', 'toolResult', 'FIRST_OUTPUT', { toolCallId: 'call-one', toolName: 'exec' }),
    msg('phase-one', 'assistant', 'PHASE_ONE', { phase: 'commentary' }),
    msg('call-two', 'toolCall', '', {
      toolCallId: 'call-two',
      toolName: 'exec',
      details: { command: 'SECOND_ARGUMENT' },
    }),
    msg('result-two', 'toolResult', 'SECOND_OUTPUT', { toolCallId: 'call-two', toolName: 'exec' }),
    msg('phase-two', 'assistant', 'PHASE_TWO', { phase: 'analysis' }),
    msg('reply', 'assistant', 'FINAL_BODY', { phase: 'final' }),
  ];
  const html = render(records);
  const processes = [...html.matchAll(/data-testid="reader-process"/g)].map((match) => match.index);
  assert.equal(processes.length, 2);
  assert.equal((html.match(/执行过程 · 2 步/g) || []).length, 2);
  assert.ok(html.indexOf('QUESTION_BODY') < processes[0]);
  assert.ok(processes[0] < html.indexOf('PHASE_ONE'));
  assert.ok(html.indexOf('PHASE_ONE') < processes[1]);
  assert.ok(processes[1] < html.indexOf('PHASE_TWO'));
  assert.ok(html.indexOf('PHASE_TWO') < html.indexOf('FINAL_BODY'));
  assert.doesNotMatch(html, /FIRST_ARGUMENT|FIRST_OUTPUT|SECOND_ARGUMENT|SECOND_OUTPUT/);
});

test('explicit reveal opens only the process segment containing the target', () => {
  const records = [
    msg('question', 'user', 'QUESTION_BODY'),
    msg('call-one', 'toolCall', '', {
      toolCallId: 'call-one',
      toolName: 'exec',
      details: { command: 'FIRST_ARGUMENT' },
    }),
    msg('result-one', 'toolResult', 'FIRST_OUTPUT', { toolCallId: 'call-one', toolName: 'exec' }),
    msg('phase', 'assistant', 'PHASE_BODY', { phase: 'commentary' }),
    msg('target', 'toolCall', '', {
      toolCallId: 'target',
      toolName: 'exec',
      details: { command: 'TARGET_ARGUMENT' },
    }),
    msg('result-two', 'toolResult', 'SECOND_OUTPUT', { toolCallId: 'target', toolName: 'exec' }),
    msg('reply', 'assistant', 'FINAL_BODY', { phase: 'final' }),
  ];
  const html = render(records, { revealMessageId: 'target' });
  assert.match(html, /TARGET_ARGUMENT/);
  assert.doesNotMatch(html, /FIRST_ARGUMENT|FIRST_OUTPUT|SECOND_OUTPUT/);
  assert.equal((html.match(/data-reader-process-steps="true"/g) || []).length, 1);
  assertUniqueIds(html);
});

test('explicit reveal mounts one step and only compact summaries for all other steps', () => {
  const html = render(fixture(), { revealMessageId: 'call' });
  assert.match(html, /ARGUMENT_SECRET/);
  assert.match(html, /id="row-call"/);
  assert.match(html, /id="message-call"/);
  assert.match(html, /id="row-result"/);
  assert.equal((html.match(/data-reader-step-detail="true"/g) || []).length, 1);
  assert.match(html, /COMMENTARY_SECRET/);
  assert.doesNotMatch(html, /CONTEXT_SECRET|THINKING_SECRET|OUTPUT_SECRET|ERROR_SECRET/);
  assertUniqueIds(html);
});

test('explicit error/result reveals preserve full output and legacy result anchors', () => {
  const html = render(fixture(), { revealMessageId: 'result' });
  assert.match(html, /OUTPUT_SECRET/);
  assert.match(html, /id="tool-result-call-link"/);
  assert.match(html, /id="message-result"/);
  assert.doesNotMatch(html, /ERROR_SECRET|ARGUMENT_SECRET/);
  assertUniqueIds(html);
  assert.match(render(fixture(), { revealMessageId: 'error' }), /ERROR_SECRET/);
});

test('toolCallId and timestamp fallback can reveal records without stable ids', () => {
  const messages = [msg('q', 'user', 'Question'), msg('', 'toolResult', 'FULL_RESULT', { toolCallId: 'tool-target' })];
  assert.match(render(messages, { revealMessageId: 'tool-target' }), /FULL_RESULT/);
  const timed = [msg('', 'reasoning', 'TIMED_THOUGHT', { timestamp: '2026-11-25T01:00:00Z' })];
  assert.match(render(timed, { revealMessageId: `ts${Date.parse(timed[0].timestamp)}` }), /TIMED_THOUGHT/);
});

test('conversation mode hides process even when a process message is targeted', () => {
  const html = render(fixture(), { mode: 'conversation', revealMessageId: 'error' });
  assert.doesNotMatch(html, /SECRET|执行过程|reader-process/);
  assert.match(html, /QUESTION_BODY/);
  assert.match(html, /FINAL_BODY/);
});

test('a partial oldest turn says the reply is not loaded and offers to load its start', () => {
  const messages = [
    msg('call', 'toolCall', '', { toolCallId: 'call-link', toolName: 'exec' }),
    msg('note', 'assistant', 'COMMENTARY_BODY', { phase: 'commentary' }),
  ];
  const html = render(messages, {
    turns: reader.buildReaderTurns(messages, true),
    hasMoreBefore: true,
    loadingTurnStart: false,
    onLoadTurnStart: () => {},
  });
  assert.match(html, /本轮更早记录尚未加载/);
  assert.match(html, /加载到本轮起点/);
  assert.doesNotMatch(html, /尚未记录最终回复/);
});

test('a failed turn names execution failure instead of claiming no final record exists', () => {
  const html = render(fixture().filter((message) => message.id !== 'reply'));
  assert.match(html, /本轮执行失败，未生成最终回复/);
  assert.doesNotMatch(html, /尚未记录最终回复|FINAL_BODY|ERROR_SECRET|OUTPUT_SECRET/);
});

test('an unfinished turn without an error keeps the neutral missing-final placeholder', () => {
  const html = render([
    msg('question', 'user', 'QUESTION_BODY'),
    msg('note', 'assistant', 'WORKING', { phase: 'commentary' }),
  ]);
  assert.match(html, /尚未记录最终回复/);
});

test('Claude meta instructions never create missing-final placeholders around completed replies', () => {
  const raw = (id, type, text, extra = {}) => ({
    uuid: id,
    type,
    message: { role: type, content: [{ type: 'text', text }] },
    ...extra,
  });
  const messages = [
    raw('q1', 'user', 'FIRST_QUESTION'),
    raw('meta1', 'user', 'INJECTED_INSTRUCTIONS', { isMeta: true }),
    raw('meta2', 'user', 'MORE_INJECTED_INSTRUCTIONS', { isMeta: true }),
    raw('a1', 'assistant', 'FIRST_ANSWER'),
    raw('q2', 'user', 'NEXT_QUESTION', { isMeta: false }),
    raw('a2', 'assistant', 'NEXT_ANSWER'),
  ].map(normalizeClaudeCodeRecord);
  for (const order of ['oldest-first', 'newest-first']) {
    reader.setReaderStore({ msgOrder: order });
    const html = render(messages, { platform: 'claude-code', mode: 'conversation' });
    assert.equal((html.match(/data-reader-turn=/g) || []).length, 2);
    assert.match(html, /FIRST_QUESTION/);
    assert.match(html, /NEXT_QUESTION/);
    assert.match(html, /FIRST_ANSWER/);
    assert.match(html, /NEXT_ANSWER/);
    assert.doesNotMatch(html, /尚未记录最终回复|INJECTED_INSTRUCTIONS/);
  }
});

test('long user input has an expansion control and explicit reveal retains its full tail', () => {
  const text = `${'长输入'.repeat(900)}TAIL_AFTER_1400`;
  const messages = [msg('long', 'user', text)];
  const initial = render(messages);
  assert.match(initial, /展开完整输入/);
  assert.doesNotMatch(initial, /\[truncated\]/);
  const revealed = render(messages, { revealMessageId: 'long' });
  assert.ok(revealed.includes(text));
  assert.match(revealed, /收起长输入/);
});

for (const type of ['toolCall', 'tool_use', 'function_call']) {
  test(`mixed ${type} and final text have distinct anchors and retain arguments`, () => {
    const messages = [
      msg('q', 'user', 'Question'),
      msg('source', 'assistant', '', {
        content: [
          { type, id: 'embedded-tool', name: 'exec', input: { command: 'EMBEDDED_ARGUMENT' } },
          { type: 'text', text: 'MIXED_FINAL' },
        ],
      }),
    ];
    const initial = render(messages);
    assert.match(initial, /MIXED_FINAL/);
    assert.doesNotMatch(initial, /EMBEDDED_ARGUMENT/);
    assert.doesNotMatch(render(messages, { revealMessageId: 'source' }), /EMBEDDED_ARGUMENT|data-reader-step/);
    for (const revealMessageId of ['source:process', 'embedded-tool']) {
      const html = render(messages, { revealMessageId });
      assert.match(html, /EMBEDDED_ARGUMENT/);
      assert.match(html, /MIXED_FINAL/);
      assert.match(html, /id="row-source:process"/);
      assert.match(html, /id="message-source"/);
      assertUniqueIds(html);
    }
  });
}

test('reply navigation keeps reasoning closed; only an explicit thinking id reveals it', () => {
  const messages = [
    msg('q', 'user', 'Question'),
    msg('source', 'assistant', 'FINAL_TEXT', { reasoning: 'INNER_THOUGHT' }),
  ];
  assert.doesNotMatch(render(messages), /INNER_THOUGHT/);
  assert.doesNotMatch(render(messages, { revealMessageId: 'source' }), /INNER_THOUGHT|data-reader-step/);
  const html = render(messages, { revealMessageId: 'source:thinking' });
  assert.match(html, /INNER_THOUGHT/);
  assert.match(html, /id="row-source:thinking"/);
  assert.equal((html.match(/INNER_THOUGHT/g) || []).length, 1);
  assertUniqueIds(html);
});

test('shared source ids and tool call/result pairs never create duplicate DOM ids', () => {
  const records = fixture();
  const turns = reader.buildReaderTurns(records);
  turns[0].steps.push(
    msg('reply', 'assistant', '', {
      content: [{ type: 'toolCall', id: 'other-tool', name: 'exec', arguments: { command: 'SHARED_SOURCE_ARG' } }],
    })
  );
  const html = render(records, { turns, revealMessageId: 'other-tool' });
  assert.match(html, /SHARED_SOURCE_ARG/);
  assertUniqueIds(html);
});

test('oldest-first takes the last N turns and puts loading earlier at the top', () => {
  const records = [1, 2, 3].flatMap((i) => [
    msg(`q${i}`, 'user', `QUESTION_${i}`),
    msg(`a${i}`, 'assistant', `REPLY_${i}`),
  ]);
  const html = render(records, { visibleUnitCount: 2 });
  assert.doesNotMatch(html, /QUESTION_1/);
  assert.ok(html.indexOf('QUESTION_2') < html.indexOf('QUESTION_3'));
  assert.ok(html.indexOf('loadMoreBar') < html.indexOf('QUESTION_2'));
});

test('newest-first reverses only the last N turns and puts loading earlier at the bottom', () => {
  reader.setReaderStore({ msgOrder: 'newest-first' });
  const records = [1, 2, 3].flatMap((i) => [
    msg(`q${i}`, 'user', `QUESTION_${i}`),
    msg(`a${i}`, 'assistant', `REPLY_${i}`),
  ]);
  const html = render(records, { visibleUnitCount: 2 });
  assert.doesNotMatch(html, /QUESTION_1/);
  assert.ok(html.indexOf('QUESTION_3') < html.indexOf('QUESTION_2'));
  assert.ok(html.indexOf('loadMoreBar') > html.indexOf('REPLY_2'));
});

test('supplied turns are authoritative and existing voice/context controls stay available', () => {
  reader.setReaderStore({ voiceEnabled: true });
  const records = fixture();
  const turns = reader.buildReaderTurns(records);
  turns[0].key = 'custom-turn-key';
  const html = render(records, { turns, msgFilter: 'error' });
  assert.match(html, /id="custom-turn-key"/);
  assert.match(html, /QUESTION_BODY/);
  assert.match(html, /FINAL_BODY/);
  assert.match(html, /完整上下文（重建）/);
  assert.equal((html.match(/data-testid="message-speak"/g) || []).length, 3);
});

test('embedded user tool results preserve their original payload behind the step fold', () => {
  const records = [
    msg('q', 'user', 'Question'),
    msg('embedded-result', 'user', '', {
      content: [{ type: 'tool_result', tool_use_id: 'embedded-call', content: 'FULL_EMBEDDED_RESULT', is_error: true }],
    }),
  ];
  assert.doesNotMatch(render(records), /FULL_EMBEDDED_RESULT/);
  const html = render(records, { revealMessageId: 'embedded-result' });
  assert.match(html, /FULL_EMBEDDED_RESULT/);
  assert.match(html, /embedded-call/);
});

function assertSingleRevealedStep(html, anchor, text, hiddenTexts = []) {
  assert.ok(html.includes(`id="row-${anchor}"`));
  assert.ok(html.includes(`<article id="message-${anchor}"`));
  assert.ok(html.includes(text));
  for (const hidden of hiddenTexts) assert.ok(!html.includes(hidden), `${hidden} should stay unmounted`);
  assert.equal((html.match(/data-reader-step-detail="true"/g) || []).length, 1);
  assertUniqueIds(html);
}

test('exact model ids independently reveal a tool call and result sharing the same source id', () => {
  const records = [
    msg('q', 'user', 'Question'),
    msg('shared-call', 'toolCall', '', {
      toolCallId: 'shared-call',
      toolName: 'exec',
      details: { command: 'EXACT_CALL_ARGUMENT' },
    }),
    msg('shared-call', 'toolResult', 'EXACT_RESULT_OUTPUT', { toolCallId: 'shared-call', isError: true }),
  ];
  const turns = reader.buildReaderTurns(records);
  const [turn] = turns;
  const callId = reader.readerAnchorId(turn, turn.steps[0]);
  const resultId = reader.readerAnchorId(turn, turn.steps[1]);
  assert.notEqual(callId, resultId);
  assert.doesNotMatch(render(records, { turns }), /EXACT_CALL_ARGUMENT|EXACT_RESULT_OUTPUT|data-reader-step/);
  assertSingleRevealedStep(render(records, { turns, revealMessageId: callId }), callId, 'EXACT_CALL_ARGUMENT', [
    'EXACT_RESULT_OUTPUT',
  ]);
  const resultHtml = render(records, { turns, revealMessageId: resultId });
  assertSingleRevealedStep(resultHtml, resultId, 'EXACT_RESULT_OUTPUT', ['EXACT_CALL_ARGUMENT']);
  assert.ok(resultHtml.includes(`id="tool-result-${resultId}"`));
  assert.match(resultHtml, /id="tool-result-shared-call"/);
});

test('same-timestamp anonymous records can each be located by their search result', () => {
  const records = [
    msg('q', 'user', 'Question'),
    msg('', 'reasoning', 'FIRST_ANONYMOUS_THOUGHT', { timestamp: '2026-11-25T01:00:00Z' }),
    msg('', 'reasoning', 'SECOND_ANONYMOUS_THOUGHT', { timestamp: '2026-11-25T01:00:00Z' }),
  ];
  const turns = reader.buildReaderTurns(records);
  const hits = reader.searchReaderTurns(turns, 'ANONYMOUS_THOUGHT');
  assert.equal(hits.length, 2);
  assert.notEqual(hits[0].messageId, hits[1].messageId);
  assertSingleRevealedStep(
    render(records, { turns, revealMessageId: hits[0].messageId }),
    hits[0].messageId,
    'FIRST_ANONYMOUS_THOUGHT',
    ['SECOND_ANONYMOUS_THOUGHT']
  );
  assertSingleRevealedStep(
    render(records, { turns, revealMessageId: hits[1].messageId }),
    hits[1].messageId,
    'SECOND_ANONYMOUS_THOUGHT',
    ['FIRST_ANONYMOUS_THOUGHT']
  );
});

test('global exact process id wins over a legacy body alias in an earlier turn', () => {
  const records = [
    msg('later-exact-step', 'user', 'Earlier question'),
    msg('early-reply', 'assistant', 'Earlier reply'),
    msg('later-q', 'user', 'Later question'),
    msg('legacy-step', 'reasoning', 'LATER_TARGET_THOUGHT'),
  ];
  const turns = reader.buildReaderTurns(records);
  const target = turns[1].steps[0];
  turns[1].anchors.set(target, 'later-exact-step');
  const html = render(records, { turns, revealMessageId: 'later-exact-step' });
  assertSingleRevealedStep(html, 'later-exact-step', 'LATER_TARGET_THOUGHT');
  assert.ok(html.includes('<div id="row-later-exact-step" data-reader-step="true"'));
  assert.ok(html.includes('<span id="row-legacy-step"'));
});

test('global exact reply id wins over a legacy step alias in an earlier turn', () => {
  const records = [
    msg('q1', 'user', 'First question'),
    msg('later-reply-id', 'reasoning', 'EARLY_HIDDEN_THOUGHT'),
    msg('q2', 'user', 'Second question'),
    msg('a2', 'assistant', 'EXACT_REPLY_BODY'),
  ];
  const turns = reader.buildReaderTurns(records);
  turns[1].anchors.set(turns[1].reply, 'later-reply-id');
  const html = render(records, { turns, revealMessageId: 'later-reply-id' });
  assert.match(html, /EXACT_REPLY_BODY/);
  assert.doesNotMatch(html, /EARLY_HIDDEN_THOUGHT|data-reader-step/);
  assert.ok(html.includes('<article id="message-later-reply-id"'));
  assertUniqueIds(html);
});

test('exact derived thinking/process ids open only that record, while exact reply id stays closed', () => {
  for (const hasTool of [false, true]) {
    const source = msg('source', 'assistant', 'MODEL_FINAL', { reasoning: 'MODEL_THINKING' });
    if (hasTool)
      source.content.unshift({
        type: 'toolCall',
        id: 'embedded',
        name: 'exec',
        arguments: { command: 'MODEL_TOOL_ARGUMENT' },
      });
    const records = [msg('q', 'user', 'Question'), source];
    const turns = reader.buildReaderTurns(records);
    const turn = turns[0];
    const step = turn.steps[0];
    const stepId = reader.readerAnchorId(turn, step);
    const replyId = reader.readerAnchorId(turn, turn.reply);
    assert.notEqual(stepId, replyId);
    assert.doesNotMatch(
      render(records, { turns, revealMessageId: replyId }),
      /MODEL_THINKING|MODEL_TOOL_ARGUMENT|data-reader-step/
    );
    assertSingleRevealedStep(
      render(records, { turns, revealMessageId: stepId }),
      stepId,
      hasTool ? 'MODEL_TOOL_ARGUMENT' : 'MODEL_THINKING'
    );
  }
});

test('legacy turns without an anchors map remain navigable', () => {
  const records = fixture();
  const turns = reader.buildReaderTurns(records).map(({ anchors: _anchors, ...turn }) => turn);
  const html = render(records, { turns, revealMessageId: 'result' });
  assertSingleRevealedStep(html, 'result', 'OUTPUT_SECRET', ['ARGUMENT_SECRET']);
});
