const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');

test('session reads cannot schedule inference; POST requires local consent and immutable source', async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'axr-intelligence-')));
  process.env.HOME = home;
  const { PLATFORMS } = require('../lib/platforms');
  const platform = PLATFORMS['claude-code'];
  const original = platform.getSession;
  t.after(() => {
    platform.getSession = original;
  });
  const messages = [
    { role: 'user', id: 'u', content: [{ type: 'text', text: '检查服务' }] },
    { role: 'assistant', id: 'a', timestamp: '2026-01-01T00:00:00Z', content: [{ type: 'text', text: '开始检查' }] },
  ];
  platform.getSession = async () => ({ session: { id: 'demo' }, messages });
  const model = t.mock.method(require('../lib/llm'), 'runLlmDetailed', async () => ({ content: '{}' }));
  const calls = [];
  const inference = t.mock.fn(async () => ({
    content: JSON.stringify({ items: [{ kind: 'unknown', text: '尚无验证结果', refs: [0] }] }),
  }));
  const service = require('../lib/session-intelligence').createSessionIntelligence({
    cacheDir: path.join(home, 'analysis'),
    loadConfig: async () => ({
      activeProfile: 'demo',
      profiles: { demo: { type: 'openai-compatible', model: 'example', baseUrl: 'https://example.invalid/v1' } },
    }),
    runModel: inference,
  });
  const app = express();
  app.use(express.json());
  require('../lib/routes/sessions')(app, {
    intelligenceService: async (request) => {
      calls.push(request);
      return service(request);
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await require('node:events').once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/api/claude-code/sessions/demo`;
  for (const query of ['', '?refresh=true']) {
    const response = await fetch(`${base}/tasks${query}`);
    assert.equal(response.status, 200);
    const { tasks, classificationPending } = await response.json();
    assert.equal(classificationPending, false);
    assert.notEqual(tasks[0].status, 'completed');
    assert.equal(model.mock.callCount(), 0);
  }
  const url = `${base}/intelligence`;
  const post = (body, headers = {}) =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const { target } = await (await fetch(`${url}?action=refresh`)).json();
  assert.ok(target);
  assert.equal((await post({ action: 'analyze', target: 'test' }, { origin: 'https://example.invalid' })).status, 403);
  for (const input of [
    { action: 'read' },
    { action: 'analyze' },
    { action: 'ask', target: 'test', question: '   ' },
    { action: 'ask', target: 'test', question: 'x'.repeat(2001) },
    { action: 'refresh', target: 'test', messages: [] },
  ]) {
    assert.equal((await post(input)).status, 400);
  }
  assert.equal(inference.mock.callCount(), 0);
  const answer = await (await post({ action: 'ask', target, question: '检查服务的结果？' })).json();
  assert.deepEqual(answer.answer.items[0].refs, [0]);
  assert.equal(inference.mock.callCount(), 1);
  assert.ok((await (await post({ action: 'analyze', target })).json()).analysis);
  assert.ok((await (await fetch(url)).json()).analysis);
  assert.equal(inference.mock.callCount(), 2);
  assert.equal((await post({ action: 'clear' })).status, 200);
  assert.deepEqual(
    calls.map((request) => request.action),
    ['read', 'ask', 'analyze', 'read', 'clear']
  );
  assert.equal(calls[1].messages, messages);
  assert.equal(calls[1].target, target);
  assert.equal((await (await fetch(url)).json()).analysis, null);
});
