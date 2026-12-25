const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, test } = require('node:test');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'axr-feishu-watch-'));
process.env.HOME = home;
const dirs = { CODEX_DIR: '.codex/sessions', CLAUDE_CODE_DIR: '.claude/projects', DSH_DIR: '.dsh/sessions' };
for (const [key, dir] of Object.entries(dirs)) process.env[key] = path.join(home, dir);
process.env.DOUBAO_DIR = path.join(home, 'doubao', '.sessions');
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { scanSession } = require('../lib/feishu-watch');

function fixture(platform, relative) {
  const file = path.join(home, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const target = { platform, sessionId: 'fixture-id' };
  let previous;
  return {
    append: (record) => fs.appendFileSync(file, `${JSON.stringify(record)}\n`),
    async scan(now = 1000) {
      const { cursor, notice } = await scanSession(target, previous, now);
      assert.doesNotMatch(JSON.stringify(cursor), /private|fixture-id/);
      previous = JSON.parse(JSON.stringify(cursor));
      return notice;
    },
  };
}

const text = (value) => ({ type: 'text', text: value });

test('Codex: baseline, ignore commentary, deduplicate final, and suppress raw failure details', async () => {
  const { append, scan } = fixture('codex', '.codex/sessions/fixture-id.jsonl');
  append({ type: 'session_meta', payload: { id: 'fixture-id' } });
  const reply = (phase, value) =>
    append({
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: value }] },
    });
  reply('final_answer', 'private history');
  assert.equal(await scan(), undefined);
  reply('commentary', 'private progress');
  assert.equal(await scan(), undefined);
  assert.equal(await scan(30000), undefined);
  reply('final_answer', 'private result');
  assert.deepEqual(await scan(), { status: 'completed', text: 'private result' });
  append({ type: 'event_msg', payload: { type: 'task_complete' } });
  assert.equal(await scan(), undefined);
  append({ type: 'event_msg', payload: { type: 'task_complete', error: { message: 'private error' } } });
  const failure = await scan();
  assert.equal(failure.status, 'failed');
  assert.doesNotMatch(failure.text, /private/);
});

test('Claude Code: ignore tools and only notify once the reply settles', async () => {
  const { append, scan } = fixture('claude-code', '.claude/projects/-fixture/fixture-id.jsonl');
  const reply = (content) => append({ sessionId: 'fixture-id', type: 'assistant', message: { content } });
  reply([text('private history')]);
  assert.equal(await scan(), undefined);
  assert.equal(await scan(30000), undefined);
  reply([text('private progress'), { type: 'tool_use', name: 'Read', input: {} }]);
  assert.equal(await scan(31000), undefined);
  assert.equal(await scan(50000), undefined);
  reply([text('请确认是否继续？')]);
  assert.equal(await scan(51000), undefined);
  assert.deepEqual(await scan(62000), { status: 'waiting', text: '请确认是否继续？' });
  assert.equal(await scan(73000), undefined);
});

test('DSH: wait for turn/end, never include reasoning', async () => {
  const { append, scan } = fixture('dsh', '.dsh/sessions/project/fixture-id/session.jsonl');
  append({ type: 'session', version: 0, id: 'fixture-id', createdAt: 1000, cwd: '/fixture' });
  append({ type: 'turn/start', seq: 1, time: 1001, data: { turn: 1 } });
  assert.equal(await scan(), undefined);
  append({
    type: 'assistant/message',
    seq: 2,
    time: 1002,
    data: { message: { content: [{ type: 'reasoning', text: 'private reasoning' }, text('done')] } },
  });
  assert.equal(await scan(), undefined);
  assert.equal(await scan(30000), undefined);
  append({ type: 'turn/end', seq: 3, time: 1003, data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(await scan(31000), { status: 'completed', text: 'done' });
  assert.equal(await scan(32000), undefined);
});

test('rejects unsafe targets and missing sessions', async () => {
  for (const [platform, sessionId] of [
    ['codex', '../outside'],
    ['dsh', 'missing'],
    ['other', 'fixture-id'],
  ]) {
    await assert.rejects(scanSession({ platform, sessionId }));
  }
});

test('baseline titles match the platform list and stay out of the saved cursor', async () => {
  const sessionId = 'title-fixture';
  const cases = [
    [
      'codex',
      '.codex/sessions/title-fixture.jsonl',
      [
        { type: 'session_meta', payload: { id: sessionId } },
        ...['<environment_context>private</environment_context>', '定位任务超时'].map((value) => ({
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: value }] },
        })),
      ],
      '定位任务超时',
    ],
    [
      'claude-code',
      '.claude/projects/-fixture/title-fixture.jsonl',
      [{ type: 'user', sessionId, message: { role: 'user', content: '修复表格' } }],
      '修复表格',
    ],
    [
      'dsh',
      '.dsh/sessions/project/title-fixture/session.v4.jsonl',
      [
        { type: 'session', version: 4, id: sessionId, createdAt: 1000, cwd: '/fixture' },
        { type: 'user/message', seq: 1, time: 1001, data: { content: [text('第一条消息')] } },
        { type: 'session/title', seq: 2, time: 1002, data: { title: '统计活跃用户', source: { kind: 'provider' } } },
      ],
      '统计活跃用户',
    ],
  ];
  for (const [platform, relative, records, expected] of cases) {
    const { append } = fixture(platform, relative);
    for (const record of records) append(record);
    const result = await scanSession({ platform, sessionId });
    assert.equal(result.title, expected, platform);
    assert.ok(!JSON.stringify(result.cursor).includes(expected));
    assert.equal((await scanSession({ platform, sessionId }, result.cursor)).title, undefined);
  }
});

test('Doubao watches the append-only trajectory and recovers from a legacy merged cursor', async () => {
  const sessionId = '98345678901234567';
  const file = path.join(home, 'doubao', '.sessions', sessionId, 'agents', 'main', 'system', 'trajectory.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const append = (record) => fs.appendFileSync(file, `${JSON.stringify(record)}\n`);
  append({ role: 'user', content: '历史问题' });
  append({ role: 'assistant', content: '历史答案' });
  const target = { platform: 'doubao', sessionId };
  const baseline = await scanSession(target, { key: 'legacy', source: 'merged', count: 999 }, 1000);
  assert.equal(baseline.notice, undefined);
  assert.equal(baseline.cursor.source, 'doubao-trajectory-v3');
  append({ role: 'user', content: '新的问题' });
  append({ role: 'assistant', content: '新的答案' });
  const pending = await scanSession(target, baseline.cursor, 1000);
  assert.equal(pending.notice, undefined);
  const settled = await scanSession(target, pending.cursor, 12000);
  assert.deepEqual(settled.notice, { status: 'completed', text: '新的答案' });
  assert.ok(settled.evidence.position > baseline.cursor.count);
});
