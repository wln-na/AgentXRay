const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createSessionIntelligence } = require('../lib/session-intelligence');
const { runOpenAi } = require('../lib/llm');

const message = (text, role = 'user') => ({ role, content: [{ type: 'text', text }] });
const reply = (ref, text = '检查结果待确认') => ({
  content: JSON.stringify({ items: [{ kind: 'unknown', text, refs: [ref] }] }),
  reasoning: 'NOT_PUBLIC',
});

async function fixture(t, model) {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-intelligence-'));
  t.after(() => fs.rm(cacheDir, { recursive: true, force: true }));
  const config = {
    activeProfile: 'unrelated',
    routes: { sessionTasks: 'analysis' },
    profiles: {
      analysis: { type: 'openai-compatible', baseUrl: 'https://example.test/v1', model: 'example', apiKey: 'FAKE' },
    },
  };
  const calls = [];
  const options = {
    cacheDir,
    loadConfig: async () => config,
    runModel: async (profile, prompt, timeout, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(profile, config.profiles.analysis);
      assert.ok(timeout > 0);
      const data = JSON.parse(prompt.split('\n').at(-1));
      calls.push(data);
      return model ? model(data, calls.length) : reply(data.evidence[0].ref);
    },
  };
  const service = createSessionIntelligence(options);
  const request = {
    platform: 'claude',
    sessionId: 'synthetic-id',
    sourcePath: 'SENSITIVE_SOURCE',
    messages: [message('检查项目状态')],
  };
  const call = (action, extra = {}) => service({ ...request, action, ...extra });
  request.target = (await call('read')).target;
  return { cacheDir, calls, config, call, request, options };
}

test('read never infers, missing or changed destination fails closed, no automatic CLI', async (t) => {
  const { call, calls, config, request } = await fixture(t);
  const initial = await call('read');
  assert.equal(initial.configured, true);
  assert.match(initial.model, /example.test/);
  assert.doesNotMatch(JSON.stringify(initial), /FAKE|SENSITIVE_SOURCE/);
  assert.equal(initial.analysis, null);
  assert.ok((await call('analyze', { target: undefined })).error);
  config.profiles.analysis.baseUrl = 'https://different.test/v1';
  assert.notEqual((await call('analyze')).target, request.target);
  config.routes.sessionTasks = 'claude-cli';
  assert.equal((await call('read')).configured, false);
  config.routes = {};
  config.activeProfile = '';
  assert.ok((await call('ask', { question: '项目状态？' })).error);
  assert.equal(calls.length, 0);
});

test('citation IDs derive only from local records, with stale or unsafe references rejected', async (t) => {
  const { call, calls, cacheDir } = await fixture(t, () => ({
    content: JSON.stringify({ items: [{ kind: 'fact', text: '检查', refs: [0, 1, 2], refIds: ['FORGED'] }] }),
  }));
  const messages = [{ ...message('检查'), id: 'LOCAL-ID' }, { ...message('检查'), id: 'sk-UNSAFE' }, message('检查')];
  const expected = ['LOCAL-ID', null, null];
  const result = await call('analyze', { messages });
  assert.deepEqual(result.analysis.items[0].refIds, expected);
  assert.deepEqual((await call('ask', { messages, question: '检查' })).answer.items[0].refIds, expected);
  assert.doesNotMatch(JSON.stringify(calls), /LOCAL-ID|UNSAFE/);
  const [file] = await fs.readdir(cacheDir);
  const cache = path.join(cacheDir, file);
  const data = JSON.parse(await fs.readFile(cache, 'utf8'));
  data.report.items[0].refIds[0] = 'WRONG-ID';
  await fs.writeFile(cache, JSON.stringify(data));
  const invalid = await call('read', { messages });
  assert.equal(invalid.analysis, null);
  assert.equal(invalid.stale, true);
});

test('incremental prefix, disk reuse, model/source isolation, rewriting and deletion, explicit refresh and clear', async (t) => {
  const { call, calls, config, request, cacheDir, options } = await fixture(t);
  const first = await call('analyze');
  assert.equal(first.analysis.covered, 1);
  assert.deepEqual((await call('analyze')).analysis, first.analysis);
  assert.deepEqual((await createSessionIntelligence(options)({ ...request, action: 'read' })).analysis, first.analysis);
  assert.equal(calls.length, 1);
  const messages = [...request.messages, message('完成项目检查', 'assistant')];
  assert.equal((await call('read', { messages })).stale, true);
  const updated = await call('analyze', { messages });
  assert.deepEqual(
    calls[1].evidence.map((r) => r.ref),
    [1]
  );
  assert.deepEqual(
    updated.analysis.items.flatMap((i) => i.refs),
    [0, 1]
  );
  assert.equal((await call('read')).analysis, null);
  assert.equal((await call('read', { messages: [message('改写'), messages[1]] })).analysis, null);
  assert.equal((await call('read', { messages, sourcePath: 'other' })).analysis, null);
  assert.equal((await call('read', { messages, platform: 'codex' })).analysis, null);
  config.profiles.analysis.model = 'changed';
  assert.equal((await call('read', { messages })).analysis, null);
  config.profiles.analysis.model = 'example';
  await call('refresh', { messages });
  assert.equal(calls[2].evidence.length, 2);
  const [cache] = await fs.readdir(cacheDir);
  const saved = await fs.readFile(path.join(cacheDir, cache), 'utf8');
  assert.doesNotMatch(saved, /SENSITIVE_SOURCE|FAKE|检查项目状态|NOT_PUBLIC/);
  assert.equal((await call('clear')).analysis, null);
  assert.deepEqual(await fs.readdir(cacheDir), []);
});

test('ask selects relevant evidence, scrubs both directions, does not persist questions or tool output', async (t) => {
  const { call, calls, cacheDir } = await fixture(t, () => reply(1, '等待回执 token=PRIVATE_TOKEN'));
  const messages = [
    message('UNRELATED'),
    message('WRAPPER<user_message>飞书 /Users/FAKE/notes ou_FAKE sk-FAKESAMPLE user@example.test</user_message>'),
    { ...message('飞书 INJECTION'), injected: true },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', text: '飞书 PRIVATE_THINKING' },
        { type: 'toolCall', id: 'call1', name: 'Bash', arguments: { command: 'botmux send PRIVATE_TEXT' } },
      ],
    },
    { ...message('{"success":true,"value":"RAW_OUTPUT"}', 'toolResult'), toolCallId: 'call1' },
  ];
  const result = await call('ask', { messages, question: '飞书是否送达？ password=FAKE_PASSWORD' });
  assert.equal(result.answer.partial, true);
  assert.match(JSON.stringify(calls), /飞书已提交，送达未知/);
  assert.doesNotMatch(
    JSON.stringify([calls, result]),
    /FAKE|UNRELATED|WRAPPER|PRIVATE_|INJECTION|RAW_OUTPUT|user@example/
  );
  assert.deepEqual(await fs.readdir(cacheDir), []);
  assert.ok((await call('ask', { messages, question: 'x'.repeat(2001) })).error);
  assert.ok((await call('ask', { messages, question: '完全无关' })).error);
  assert.equal(calls.length, 1);
});

test('rejects omitted/fabricated references and malformed replies, preserving prior analysis on failure', async (t) => {
  const { call, calls } = await fixture(t, (_, n) => {
    if (n === 1) return reply(0);
    if (n === 2) return reply(1);
    if (n === 3) return { content: 'not-json' };
    throw new Error('PRIVATE_FAILURE');
  });
  const messages = [message('任务'), message('敏感信息', 'reasoning')];
  const old = await call('analyze', { messages });
  for (let i = 0; i < 3; i++) {
    const result = await call('refresh', { messages });
    assert.ok(result.error);
    assert.doesNotMatch(result.error, /PRIVATE_FAILURE/);
    assert.deepEqual(result.analysis, old.analysis);
  }
  assert.equal(calls.length, 4);
});

test('deduplicates concurrent requests and prevents late writes after clear', async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { call, calls, cacheDir } = await fixture(t, () => {
    started.resolve();
    return finish.promise;
  });
  const first = call('analyze');
  const duplicate = call('analyze');
  await started.promise;
  assert.equal(calls.length, 1);
  await call('clear');
  finish.resolve(reply(0));
  for (const result of await Promise.all([first, duplicate])) assert.equal(result.analysis, null);
  assert.deepEqual(await fs.readdir(cacheDir), []);
});

test('pinned provider requests use fetch redirect error mode', async (t) => {
  const probe = t.mock.method(globalThis, 'fetch', async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: '{}' } }] }),
  }));
  await runOpenAi({ baseUrl: 'https://example.test', model: 'stub' }, 'test', 1000, { redirect: 'error' });
  assert.equal(probe.mock.calls[0].arguments[1].redirect, 'error');
});

test('system compaction boundaries are fixed labels; ambiguous commands and receipts do not prove delivery', async (t) => {
  const { call, calls } = await fixture(t);
  const messages = ['start', 'complete'].map((compactionPhase) => ({
    ...message('PRIVATE_BODY', 'system'),
    compactionPhase,
  }));
  function send(command, result) {
    const id = `c${messages.length}`;
    messages.push({ role: 'toolCall', toolName: 'Bash', toolCallId: id, details: { command } });
    messages.push({ ...message(JSON.stringify(result), 'toolResult'), toolCallId: id });
  }
  send('botmux send --dry-run test', { delivered: true });
  send('botmux send test && echo test', { delivered: true });
  send('botmux send test', { status: 'failed', delivered: true });
  send('botmux send test', { status: 'delivered', delivered: false });
  send('botmux send test', { status: 'delivered' });
  const response = await call('analyze', { messages });
  assert.equal(response.error, null);
  const text = calls[0].evidence.map((e) => e.text);
  assert.deepEqual(text.slice(0, 2), ['上下文压缩开始', '上下文压缩完成']);
  assert.doesNotMatch(text.slice(0, -1).join(' '), /已送达|PRIVATE_BODY/);
  assert.equal(text.at(-1), '飞书回执确认已送达');
});
