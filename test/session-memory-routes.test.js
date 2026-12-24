const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const express = require('express');

test('HTTP workflow saves reviewed memory before native Codex archive and rejects cross-site/stale writes', async (t) => {
  const home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-memory-http-')));
  const project = path.join(home, 'target-project');
  const dir = path.join(home, '.codex', 'sessions');
  const sessionId = '01900000-0000-7000-8000-000000000099';
  await fsp.mkdir(project);
  await fsp.mkdir(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-25T08-00-00-${sessionId}.jsonl`);
  const records = [
    { type: 'session_meta', timestamp: '2026-11-25T08:00:00Z', payload: { id: sessionId, cwd: project } },
    {
      type: 'response_item',
      timestamp: '2026-11-25T08:01:00Z',
      payload: {
        type: 'message',
        role: 'user',
        id: 'm1',
        content: [{ type: 'input_text', text: '项目默认采用游标分页，每页 60 条。' }],
      },
    },
    {
      type: 'response_item',
      timestamp: '2026-11-25T08:02:00Z',
      payload: {
        type: 'message',
        role: 'assistant',
        id: 'm2',
        content: [{ type: 'output_text', text: '项目默认采用游标分页，每页 60 条。' }],
      },
    },
  ];
  const write = () => fsp.writeFile(file, `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
  await write();
  process.env.HOME = home;
  process.env.CODEX_DIR = dir;
  process.env.CODEX_ARCHIVED_DIR = path.join(home, '.codex', 'archived_sessions');
  process.env.CODEX_STATE_DB = path.join(home, '.codex', 'state_5.sqlite');
  process.env.AGENTXRAY_SESSION_LIFECYCLE_FILE = path.join(home, '.agentxray', 'lifecycle.json');
  const { createSessionMemoryService } = require('../lib/session-memory');
  const mountSessionRoutes = require('../lib/routes/sessions');
  let modelCalls = 0;
  const modelServer = http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk;
      const prompt = JSON.parse(body).messages[0].content;
      modelCalls++;
      const messages = JSON.parse(prompt.split('INPUT_JSON:\n')[1]);
      const content = JSON.stringify({
        candidates: [
          {
            title: '分页约定',
            content: '项目默认采用游标分页，每页 60 条。',
            evidence: [{ message_id: messages[0].id, quote: messages[0].text }],
          },
        ],
      });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    } catch (error) {
      res.statusCode = 500;
      res.end(error.message);
    }
  });
  await new Promise((resolve) => modelServer.listen(0, '127.0.0.1', resolve));
  await fsp.mkdir(path.join(home, '.agentxray'), { recursive: true });
  await fsp.writeFile(
    path.join(home, '.agentxray', 'llm.json'),
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
      model: 'test-memory-model',
    })
  );
  const service = createSessionMemoryService({ home });
  const app = express();
  app.use(express.json());
  mountSessionRoutes(app, { sessionMemoryService: service });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => modelServer.close(resolve));
    await fsp.rm(home, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/codex/sessions/${sessionId}`;
  const post = (suffix, body = {}, extra = {}) =>
    fetch(`${base}/${suffix}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extra },
      body: JSON.stringify(body),
    });
  assert.equal((await post('memory-preview', {}, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('memory-preview', {}, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal(modelCalls, 0);
  const response = await post('memory-preview');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const p = await response.json();
  assert.equal(p.memory_root, path.join(project, 'memory'));
  await assert.rejects(fsp.access(p.memory_root), { code: 'ENOENT' });
  const input = {
    preview_id: p.preview_id,
    confirmed: true,
    session_finished: true,
    candidates: p.candidates.map(({ id, title, content }) => ({ id, title, content })),
  };
  records.push({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '新增会话消息' }] },
  });
  await write();
  const stale = await post('memory-archive', input);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'memory_source_changed');
  await fsp.access(file);
  const fresh = await (await post('memory-preview')).json();
  const archived = await post('memory-archive', { ...input, preview_id: fresh.preview_id });
  assert.equal(archived.status, 200);
  const result = await archived.json();
  assert.equal(result.session.lifecycle, 'archived');
  assert.equal(result.memory.notes.length, 1);
  await fsp.access(path.join(project, 'memory', 'processed.json'));
  await assert.rejects(fsp.access(file), { code: 'ENOENT' });
  await fsp.access(path.join(home, '.codex', 'archived_sessions', path.basename(file)));
  const restoredPreview = await (await post('memory-preview')).json();
  assert.equal(restoredPreview.already_saved, true);
  assert.equal(modelCalls, 2);
});
