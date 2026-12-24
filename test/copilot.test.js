// GitHub Copilot agent adapter: <COPILOT_DIR>/<sessionId>/events.jsonl is the
// authoritative transcript (one event envelope per line, subagent lines carry a
// top-level agentId), workspace.yaml carries the session metadata.
//
// Fixtures: cccc3333 = happy path (user turn, text+tool assistant, tool-only
// assistant, failed tool, steering message, all four context kinds, a
// duplicated hook payload), dddd4444 = 7-line quota failure with no
// assistant.message at all.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const copilot = require(path.join(__dirname, '..', 'lib', 'platforms', 'copilot'));
const { PLATFORMS } = require(path.join(__dirname, '..', 'lib', 'platforms'));
const { scanFileForUsage } = require(path.join(__dirname, '..', 'lib', 'usage'));
const { FIXTURE_HOME } = require('./helpers.js');

const ROOT = path.join(FIXTURE_HOME, '.copilot', 'session-state');
const S1 = 'cccc3333-4444-5555-6666-777788889999';
const S2 = 'dddd4444-5555-6666-7777-88889999aaaa';
const S1_FILE = path.join(ROOT, S1, 'events.jsonl');
const S2_FILE = path.join(ROOT, S2, 'events.jsonl');

const ctx = () => ({ pendingUsage: new Map(), startTimes: new Map(), toolNames: new Map(), model: 'm' });

test('parseWorkspaceYaml reads flat keys and strips quotes and comments', () => {
  const parsed = copilot.parseWorkspaceYaml(
    ['# comment line', 'id: abc', 'name: "1"', "cwd: '/tmp/x'", 'empty:', '', 'user_named: false'].join('\n')
  );
  assert.deepEqual(parsed, { id: 'abc', name: '1', cwd: '/tmp/x', user_named: 'false' });
});

test('normalizeCopilotRecord fans assistant.message out to assistant + toolCall records', () => {
  const out = copilot.normalizeCopilotRecord({
    type: 'assistant.message',
    id: 'e1',
    timestamp: '2026-06-01T09:00:05.000Z',
    data: {
      messageId: 'asst-1',
      model: 'claude-sonnet-4.5',
      content: '我先看一下。',
      reasoningText: '需要读文件。',
      apiCallId: 'resp_1',
      toolRequests: [
        { toolCallId: 'call_1', name: 'view', arguments: { path: 'a.js' } },
        { toolCallId: 'call_2', name: 'bash', arguments: { command: 'ls' } },
      ],
    },
  });

  assert.deepEqual(
    out.map((m) => m.role),
    ['assistant', 'toolCall', 'toolCall']
  );
  assert.equal(out[0].content[0].text, '我先看一下。');
  assert.equal(out[0].reasoning, '需要读文件。');
  assert.equal(out[0].model, 'claude-sonnet-4.5');
  assert.equal(out[1].toolCallId, 'call_1');
  assert.equal(out[1].toolName, 'view');
  assert.deepEqual(out[1].details, { path: 'a.js' });
  assert.equal(out[2].toolName, 'bash');
});

test('normalizeCopilotRecord drops text-less assistant turns but keeps their tool calls', () => {
  const out = copilot.normalizeCopilotRecord({
    type: 'assistant.message',
    id: 'e2',
    timestamp: '2026-06-01T09:00:06.000Z',
    data: {
      messageId: 'asst-2',
      content: '',
      reasoningText: '',
      toolRequests: [{ toolCallId: 'call_3', name: 'bash', arguments: {} }],
    },
  });
  assert.deepEqual(
    out.map((m) => m.role),
    ['toolCall']
  );

  // No text, no tools, no reasoning → nothing at all (never an empty bubble).
  assert.deepEqual(
    copilot.normalizeCopilotRecord({ type: 'assistant.message', id: 'e3', data: { content: '', toolRequests: [] } }),
    []
  );
});

test('normalizeCopilotRecord attaches usage via apiCallId and pairs tool durations', () => {
  // session.usage_record / tool.execution_start are metadata: the parser stores
  // them in the shared context and normalizeCopilotRecord only reads it back.
  const context = ctx();
  assert.deepEqual(
    copilot.normalizeCopilotRecord({ type: 'session.usage_record', data: { usage: { apiCallId: 'resp_9' } } }, context),
    []
  );
  context.pendingUsage.set('resp_9', {
    input: 10,
    output: 2,
    cacheRead: 3,
    cacheWrite: 0,
    reasoning: 0,
    totalTokens: 15,
  });
  context.startTimes.set('call_9', '2026-06-01T09:00:06.000Z');
  context.toolNames.set('call_9', 'bash');

  const assistant = copilot.normalizeCopilotRecord(
    {
      type: 'assistant.message',
      id: 'e5',
      timestamp: '2026-06-01T09:00:05.000Z',
      data: { content: 'hi', apiCallId: 'resp_9', toolRequests: [] },
    },
    context
  );
  assert.equal(assistant[0].usage.input, 10);
  assert.equal(assistant[0].usage.cacheRead, 3);

  const result = copilot.normalizeCopilotRecord(
    {
      type: 'tool.execution_complete',
      id: 'e7',
      timestamp: '2026-06-01T09:00:09.500Z',
      data: { toolCallId: 'call_9', success: false, result: { content: 'boom' }, shellExecution: { exitCode: 2 } },
    },
    context
  );
  assert.equal(result[0].role, 'toolResult');
  assert.equal(result[0].toolName, 'bash');
  assert.equal(result[0].isError, true);
  assert.equal(result[0].content[0].text, 'boom');
  assert.equal(result[0].details.durationMs, 3500);
  assert.equal(result[0].details.exitCode, 2);
  assert.equal(result[0].details.status, 'failed');
});

test('normalizeCopilotRecord falls back to error.message when no result is present', () => {
  const out = copilot.normalizeCopilotRecord({
    type: 'tool.execution_complete',
    id: 'e8',
    data: { toolCallId: 'call_x', success: false, error: { message: 'denied', code: 'denied' } },
  });
  assert.equal(out[0].content[0].text, 'denied');
  assert.equal(out[0].isError, true);
  assert.equal(out[0].details.status, 'failed');
});

test('normalizeCopilotRecord maps session.error to an error record and skips subagent lines', () => {
  const err = copilot.normalizeCopilotRecord({
    type: 'session.error',
    id: 'e9',
    timestamp: '2026-06-02T10:00:05.000Z',
    data: { errorType: 'quota', errorCode: 'quota_exceeded', message: 'over quota', statusCode: 402 },
  });
  assert.equal(err[0].role, 'error');
  assert.equal(err[0].isError, true);
  assert.equal(err[0].content[0].text, 'over quota');
  assert.deepEqual(err[0].details, { errorType: 'quota', errorCode: 'quota_exceeded', statusCode: 402 });

  assert.deepEqual(
    copilot.normalizeCopilotRecord({
      type: 'user.message',
      agentId: 'sub-1',
      data: { content: 'subagent prompt' },
    }),
    []
  );
});

test('listCopilotSessions skips lock dirs and sessions without events', async () => {
  const sessions = await PLATFORMS.copilot.list(ROOT);
  assert.deepEqual(
    sessions.map((s) => s.id),
    [S2, S1]
  );

  const big = sessions.find((s) => s.id === S1);
  assert.equal(big.title, '重构任务划分');
  assert.equal(big.cwd, '/Users/fake/projects/demo');
  assert.equal(big.provider, 'copilot');
  assert.equal(big.model, 'claude-sonnet-4.5');
  assert.equal(big.userCount, 2);
  assert.equal(big.toolCallCount, 2);
  assert.equal(big.toolResultCount, 2);
  assert.deepEqual(big.topTools, [
    { name: 'view', count: 1 },
    { name: 'bash', count: 1 },
  ]);
  assert.equal(big.lastTurnOutcome, 'delivered');
  // Metadata counts JSONL conversation records (2 user + 4 assistant + 2 + 2).
  assert.equal(big.messageCount, 8);
  // The transcript fans the first assistant.text + toolRequests out into two
  // messages, so getSession yields one more record than the metadata count.
  const payload = await PLATFORMS.copilot.getSession(ROOT, S1);
  assert.equal(payload.messages.length, 9);
  assert.equal(payload.session.messageCount, 9);
});

test('getCopilotSession returns the normalized transcript in order', async () => {
  const payload = await PLATFORMS.copilot.getSession(ROOT, S1);
  assert.deepEqual(
    payload.messages.map((m) => m.role),
    ['user', 'assistant', 'toolCall', 'toolResult', 'toolCall', 'toolResult', 'assistant', 'user', 'assistant']
  );

  const [user, firstAssistant, toolCall, toolResult] = payload.messages;
  assert.equal(user.content[0].text, '把任务划分改对');
  assert.equal(firstAssistant.reasoning, '需要先读 session-tasks.js。');
  assert.equal(firstAssistant.usage.input, 1200);
  assert.equal(toolCall.toolName, 'view');
  assert.equal(toolResult.isError, false);
  assert.equal(toolResult.details.durationMs, 2000);
  // second tool round: the tool-only assistant produced no bubble of its own
  assert.equal(payload.messages[5].isError, true);
  assert.equal(payload.session.title, '重构任务划分');
  assert.equal(payload.session.filePath, S1_FILE);
});

test('getCopilotSession collects the four context kinds and folds duplicated hook payloads', async () => {
  const payload = await PLATFORMS.copilot.getSession(ROOT, S1);
  assert.deepEqual(
    (payload.contextMessages || []).map((m) => m.details.sourceKind),
    ['system-message', 'hook-context', 'instruction-update', 'compaction']
  );
  for (const msg of payload.contextMessages) assert.equal(msg.role, 'context');
});

test('copilot token and context usage come from session.usage_record', async () => {
  const payload = await PLATFORMS.copilot.getSession(ROOT, S1);
  assert.deepEqual(payload.tokenUsage, {
    input: 3600,
    output: 140,
    cacheRead: 1200,
    cacheWrite: 40,
    reasoning: 20,
    totalTokens: 5000,
    contextWindow: 128000,
  });
  assert.equal(payload.contextUsage.used, 2400);
  assert.equal(payload.contextUsage.limit, 128000);
  assert.equal(payload.contextUsage.source, 'native');
});

test('quota-failed session parses without assistant.message', async () => {
  const payload = await PLATFORMS.copilot.getSession(ROOT, S2);
  assert.deepEqual(
    payload.messages.map((m) => m.role),
    ['user', 'error']
  );
  assert.equal(payload.messages[1].isError, true);
  assert.equal(payload.tokenUsage, null);
  assert.equal(payload.session.title, '1');

  const meta = (await PLATFORMS.copilot.list(ROOT)).find((s) => s.id === S2);
  assert.equal(meta.lastTurnOutcome, 'interrupted');
  assert.equal(meta.assistantCount, 0);
  assert.equal(await copilot.findCopilotSessionFile(ROOT, S2), S2_FILE);
});

test('findCopilotSessionFile rejects ids that escape the session directory', async () => {
  assert.equal(await copilot.findCopilotSessionFile(ROOT, '../etc'), null);
  assert.equal(await copilot.findCopilotSessionFile(ROOT, ''), null);
  assert.equal(await copilot.findCopilotSessionFile(ROOT, 'nope'), null);
  assert.equal(await copilot.findCopilotSessionFile(ROOT, S1), S1_FILE);
});

test('collectCopilotFiles reports every session event file', async () => {
  const files = await copilot.collectCopilotFiles(ROOT);
  assert.deepEqual(files.map((f) => f.sessionId).sort(), [S1, S2].sort());
  for (const f of files) {
    assert.equal(f.path, path.join(ROOT, f.sessionId, 'events.jsonl'));
    assert.equal(f.file, 'events.jsonl');
  }
});

test('watchParseCopilotRecord normalizes a single appended line', () => {
  const user = copilot.watchParseCopilotRecord({
    type: 'user.message',
    id: 'e10',
    timestamp: '2026-06-01T09:00:30.000Z',
    data: { content: '继续', messageId: 'user-9' },
  });
  assert.equal(user.messages.length, 1);
  assert.equal(user.messages[0].role, 'user');

  assert.equal(copilot.watchParseCopilotRecord({ type: 'hook.start', data: {} }), null);
  assert.equal(copilot.watchParseCopilotRecord({ type: 'user.message', agentId: 'sub-2', data: {} }), null);
  assert.equal(copilot.watchParseCopilotRecord(null), null);
});

test('scanFileForUsage buckets copilot usage records by local day', async () => {
  const buckets = await scanFileForUsage(S1_FILE);
  const dates = [...buckets.keys()];
  assert.deepEqual(dates, ['2026-06-01']);
  const bucket = buckets.get('2026-06-01');
  assert.equal(bucket.input, 3600);
  assert.equal(bucket.output, 140);
  assert.equal(bucket.cacheRead, 1200);
  assert.equal(bucket.cacheWrite, 40);
  assert.equal(bucket.reasoning, 20);
  assert.equal(bucket.sessions, 0);
  assert.ok(Math.abs(bucket.cost - 0.0032) < 1e-9, `cost was ${bucket.cost}`);
  // usage_record token counts must not be double-counted by the estimate branch
  assert.equal(bucket.output, 140);
});
