const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');

const { startServer, getJson, sendJson } = require('./helpers');

const CODEX_ID = '01900000-0000-7000-8000-000000000001';
const CLAUDE_ID = 'aaaa1111-2222-4333-8444-555566667777';

test('Codex and Claude Code fixtures honor lifecycle send eligibility and preserve source logs', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());

  const codexPath = path.join(
    srv.home,
    '.codex',
    'sessions',
    '2026',
    '01',
    '15',
    `rollout-2026-01-15T10-00-00-${CODEX_ID}.jsonl`
  );
  const claudePath = path.join(srv.home, '.claude', 'projects', '-fixtures-project-beta', `${CLAUDE_ID}.jsonl`);
  const [codexBefore, claudeBefore] = await Promise.all([
    fsp.readFile(codexPath, 'utf8'),
    fsp.readFile(claudePath, 'utf8'),
  ]);

  const codexArchived = await sendJson(srv.base, 'POST', `/api/codex/sessions/${CODEX_ID}/archive`, {
    reason: 'fixture test',
  });
  assert.equal(codexArchived.session.lifecycle, 'archived');
  const codexRestore = await sendJson(srv.base, 'POST', `/api/codex/sessions/${CODEX_ID}/restore`, {});
  assert.equal(codexRestore.session.lifecycle, 'active');

  const claudeArchived = await sendJson(srv.base, 'POST', `/api/claude-code/sessions/${CLAUDE_ID}/archive`, {
    reason: 'fixture test',
  });
  assert.equal(claudeArchived.session.lifecycle, 'archived');
  const claudeDetail = await getJson(srv.base, `/api/claude-code/sessions/${CLAUDE_ID}`);
  assert.equal(claudeDetail.session.id, CLAUDE_ID);
  const claudeRestore = await sendJson(srv.base, 'POST', `/api/claude-code/sessions/${CLAUDE_ID}/restore`, {});
  assert.equal(claudeRestore.session.lifecycle, 'active');

  const activeCodex = await getJson(srv.base, '/api/codex/sessions?limit=100');
  const activeClaude = await getJson(srv.base, '/api/claude-code/sessions?limit=100');
  assert.equal(
    activeCodex.sessions.some((session) => session.id === CODEX_ID),
    true
  );
  assert.equal(
    activeClaude.sessions.some((session) => session.id === CLAUDE_ID),
    true
  );

  const codexDeleted = await sendJson(srv.base, 'DELETE', `/api/codex/sessions/${CODEX_ID}`, {
    reason: 'fixture test deletion',
  });
  assert.equal(codexDeleted.session.lifecycle, 'deleted');
  const claudeDeleted = await sendJson(srv.base, 'DELETE', `/api/claude-code/sessions/${CLAUDE_ID}`, {
    reason: 'fixture test deletion',
  });
  assert.equal(claudeDeleted.session.lifecycle, 'deleted');
  assert.equal((await getJson(srv.base, `/api/codex/sessions/${CODEX_ID}`, 410)).error, 'Session deleted');
  assert.equal((await getJson(srv.base, `/api/claude-code/sessions/${CLAUDE_ID}`, 410)).error, 'Session deleted');

  assert.equal(await fsp.readFile(codexPath, 'utf8'), codexBefore);
  assert.equal(await fsp.readFile(claudePath, 'utf8'), claudeBefore);
});

test('native transport integration captures Codex and Claude Code commands after lifecycle restoration', async () => {
  const { sendViaSession } = require('../lib/session-transport');
  const calls = [];
  const run = async (file, args, options) => calls.push({ file, args, options });
  let codexRead = 0;
  let codexText = '';
  const codexAppServerFactory = async () => ({
    close() {},
    async request(method, params) {
      calls.push({ file: 'codex-app-server', method, params });
      if (method === 'thread/read') {
        codexRead += 1;
        return codexRead === 1
          ? {
              thread: {
                status: { type: 'notLoaded' },
                turns: [{ id: 'old-turn', status: 'interrupted', items: [] }],
              },
            }
          : {
              thread: {
                turns: [
                  {
                    id: 'new-turn',
                    status: 'inProgress',
                    items: [{ type: 'userMessage', content: [{ type: 'text', text: codexText }] }],
                  },
                ],
              },
            };
      }
      if (method === 'thread/resume') return { thread: { status: { type: 'idle' } } };
      if (method === 'turn/start') {
        codexText = params.input[0].text;
        return { turn: { id: 'new-turn', status: 'inProgress' } };
      }
      throw new Error(`unexpected app-server method: ${method}`);
    },
  });
  const codex = await sendViaSession(
    { platform: 'codex', session_id: CODEX_ID, cwd: '/fixtures/project-alpha', prompt: 'Continue Codex fixture' },
    { codexAppServerFactory }
  );
  const claude = await sendViaSession(
    {
      platform: 'claude-code',
      session_id: CLAUDE_ID,
      cwd: '/fixtures/project-beta',
      prompt: 'Continue Claude fixture',
    },
    { run }
  );
  assert.equal(codex.ok, true);
  assert.equal(claude.ok, true);
  assert.deepEqual(
    calls.map((call) => call.method || call.file),
    ['thread/read', 'thread/resume', 'turn/start', 'claude']
  );
  assert.deepEqual(calls[2].params, {
    threadId: CODEX_ID,
    input: [{ type: 'text', text: 'Continue Codex fixture' }],
  });
  assert.deepEqual(calls[3].args, [
    '-p',
    '--resume',
    CLAUDE_ID,
    '--output-format',
    'json',
    '--',
    'Continue Claude fixture',
  ]);
});
