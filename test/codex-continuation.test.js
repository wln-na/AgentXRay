const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { getJson, startServer } = require('./helpers.js');

const THREAD_ID = '01900000-0000-7000-8000-000000000090';
const CONTINUATION_ID = '01900000-0000-7000-8000-000000000099';

function jsonl(records) {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`;
}

function message(timestamp, role, text) {
  const contentType = role === 'user' ? 'input_text' : 'output_text';
  return {
    timestamp,
    type: 'response_item',
    payload: {
      type: 'message',
      role,
      content: [{ type: contentType, text }],
    },
  };
}

function sessionMeta(timestamp, id) {
  return {
    timestamp,
    type: 'session_meta',
    payload: {
      id,
      timestamp,
      cwd: '/fixtures/continuation-project',
      originator: 'fixture',
      cli_version: '0.1.0',
      source: 'exec',
      model_provider: 'fixture-provider',
    },
  };
}

describe('Codex continuation sessions', () => {
  let srv;

  before(async () => {
    srv = await startServer(undefined, {
      prepareHome: async (home) => {
        const sessionsDir = path.join(home, '.codex', 'sessions', '2026', '02', '01');
        await fsp.mkdir(sessionsDir, { recursive: true });
        await fsp.writeFile(
          path.join(sessionsDir, `rollout-2026-02-01T09-00-00-${THREAD_ID}.jsonl`),
          jsonl([
            sessionMeta('2026-02-01T09:00:00.000Z', THREAD_ID),
            message('2026-02-01T09:00:01.000Z', 'user', 'fixture: primary prompt'),
            message('2026-02-01T09:00:02.000Z', 'assistant', 'fixture: primary reply'),
          ])
        );
        await fsp.writeFile(
          path.join(sessionsDir, `rollout-2026-02-01T09-05-00-${THREAD_ID}_${CONTINUATION_ID}.jsonl`),
          jsonl([
            sessionMeta('2026-02-01T09:05:00.000Z', THREAD_ID),
            message('2026-02-01T09:05:01.000Z', 'user', 'fixture: continuation prompt'),
            message('2026-02-01T09:05:02.000Z', 'assistant', 'fixture: continuation reply'),
            message(undefined, 'user', 'fixture: trailing untimed prompt'),
          ])
        );
        await fsp.writeFile(
          path.join(home, '.codex', 'session_index.jsonl'),
          jsonl([
            { id: THREAD_ID, thread_name: 'Original display name' },
            { id: THREAD_ID, thread_name: 'Renamed continuation session' },
          ])
        );
      },
    });
  });

  after(async () => {
    await srv.stop();
  });

  it('uses the latest session_index title and merges continuation messages in time order', async () => {
    const sessions = await getJson(srv.base, '/api/codex/sessions');
    const listed = sessions.find((session) => session.id === THREAD_ID);
    assert.ok(listed);
    assert.equal(listed.title, 'Renamed continuation session');

    const detail = await getJson(srv.base, `/api/codex/sessions/${THREAD_ID}`);
    const texts = detail.messages.map((item) => JSON.stringify(item.content));
    const primaryIndex = texts.findIndex((text) => text.includes('fixture: primary prompt'));
    const continuationIndex = texts.findIndex((text) => text.includes('fixture: continuation prompt'));
    assert.ok(primaryIndex >= 0);
    assert.ok(continuationIndex > primaryIndex);
    assert.ok(texts.some((text) => text.includes('fixture: continuation reply')));
    assert.ok(JSON.stringify(detail.messages.at(-1).content).includes('fixture: trailing untimed prompt'));
  });
});
