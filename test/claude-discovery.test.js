const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startServer, getJson } = require('./helpers');

function records(id, answer = 'Answer', timestamp = '2026-02-01T10:00:01.000Z') {
  return [
    {
      type: 'user',
      uuid: `${id}-question`,
      sessionId: id,
      cwd: '/fixtures/project',
      timestamp: '2026-02-01T10:00:00.000Z',
      message: { role: 'user', content: 'Same visible title' },
    },
    {
      type: 'assistant',
      uuid: `${id}-answer`,
      timestamp,
      message: { role: 'assistant', content: [{ type: 'text', text: answer }] },
    },
  ];
}

async function writeRecords(home, project, filename, rows) {
  const file = path.join(home, '.claude', 'projects', project, filename);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function fixture(t, copies, script) {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-claude-discovery-'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  for (const [project, filename, rows] of copies) await writeRecords(home, project, filename, rows);
  const result = spawnSync(
    process.execPath,
    [
      '-e',
      `const assert = require('node:assert/strict');
       const path = require('node:path');
       const fsp = require('node:fs/promises');
       const claude = require('./lib/platforms/claude');
       const root = process.env.CLAUDE_CODE_DIR;
       (async () => { ${script} })().catch(error => { console.error(error); process.exitCode = 1; });`,
    ],
    {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, HOME: home, CLAUDE_CODE_DIR: path.join(home, '.claude', 'projects') },
      encoding: 'utf8',
      timeout: 15000,
    }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test('Claude mirrored session IDs appear once while different IDs with the same title remain distinct', async (t) => {
  await fixture(
    t,
    [
      ['a-original', 'session-a.jsonl', records('session-a')],
      ['b-mirror', 'session-a.jsonl', records('session-a')],
      ['c-other', 'session-b.jsonl', records('session-b')],
    ],
    `const sessions = await claude.listClaudeCodeSessions(root);
     assert.deepEqual(sessions.map(session => session.id), ['session-a', 'session-b']);
     assert.equal(sessions[0].title, sessions[1].title);`
  );
});

test('Claude list and detail choose the most recently active copy of a session', async (t) => {
  await fixture(
    t,
    [
      ['a-stale', 'session-a.jsonl', records('session-a', 'Old answer')],
      ['z-current', 'session-a.jsonl', records('session-a', 'Current answer', '2026-02-02T10:00:01.000Z')],
    ],
    `const sessions = await claude.listClaudeCodeSessions(root);
     assert.equal(sessions.length, 1);
     assert.equal(sessions[0].lastActivity, '2026-02-02T10:00:01.000Z');
     const file = await claude.findClaudeCodeSessionFile(root, 'session-a');
     assert.equal(path.basename(path.dirname(file)), 'z-current');
     const detail = await claude.parseClaudeCodeSessionFile(file);
     assert.equal(detail.messages.at(-1).content[0].text, 'Current answer');`
  );
});

test('Claude prefers the fuller copy at equal activity times and reselects after an append', async (t) => {
  const longer = records('session-a');
  longer.push({ ...longer[1], uuid: 'extra-answer' });
  await fixture(
    t,
    [
      ['a-short', 'session-a.jsonl', records('session-a')],
      ['z-long', 'session-a.jsonl', longer],
    ],
    `let sessions = await claude.listClaudeCodeSessions(root);
     assert.equal(sessions.length, 1);
     assert.equal(sessions[0].messageCount, 3);
     let file = await claude.findClaudeCodeSessionFile(root, 'session-a');
     assert.equal(path.basename(path.dirname(file)), 'z-long');
     const short = path.join(root, 'a-short', 'session-a.jsonl');
     await fsp.appendFile(short, JSON.stringify({type:'assistant', uuid:'new', timestamp:'2026-02-03T00:00:00Z',
       message:{role:'assistant',content:[{type:'text',text:'Newest answer'}]}}) + '\\n');
     sessions = await claude.listClaudeCodeSessions(root);
     assert.equal(sessions.length, 1);
     assert.equal(sessions[0].lastActivity, '2026-02-03T00:00:00Z');
     file = await claude.findClaudeCodeSessionFile(root, 'session-a');
     assert.equal(path.basename(path.dirname(file)), 'a-short');`
  );
});

test('Claude resolves tied copies deterministically and retains the legacy subagent lookup', async (t) => {
  await fixture(
    t,
    [
      ['z-mirror', 'session-a.jsonl', records('session-a')],
      ['a-original', 'session-a.jsonl', records('session-a')],
      ['a-original', 'subagents/agent-child.jsonl', records('child')],
    ],
    `const first = await claude.findClaudeCodeSessionFile(root, 'session-a');
     const second = await claude.findClaudeCodeSessionFile(root, 'session-a');
     assert.equal(first, second);
     assert.equal(path.basename(path.dirname(first)), 'a-original');
     assert.equal(path.basename(await claude.findClaudeCodeSessionFile(root, 'child')), 'agent-child.jsonl');
     assert.equal(await claude.findClaudeCodeSessionFile(root, 'missing'), null);`
  );
});

test('Claude session list API counts mirrors once and opens the same current copy', async (t) => {
  const server = await startServer(undefined, {
    prepareHome: async (home) => {
      await writeRecords(home, 'a-mirror', 'mirrored-session.jsonl', records('mirrored-session', 'Old answer'));
      await writeRecords(
        home,
        'z-current',
        'mirrored-session.jsonl',
        records('mirrored-session', 'Current answer', '2026-02-02T10:00:01.000Z')
      );
    },
  });
  t.after(() => server.stop());
  const ids = encodeURIComponent(JSON.stringify(['mirrored-session']));
  const list = await getJson(server.base, `/api/claude-code/sessions?limit=1&ids=${ids}`);
  assert.equal(list.sessions.length, 1);
  assert.equal(list.page.total, 1);
  assert.equal(list.page.hasMoreBefore, false);
  const detail = await getJson(server.base, '/api/claude-code/sessions/mirrored-session/full');
  assert.equal(detail.messages.at(-1).content[0].text, 'Current answer');
});
