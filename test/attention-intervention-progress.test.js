const test = require('node:test');
const assert = require('node:assert/strict');
const esbuild = require('../frontend/node_modules/esbuild');
const Module = require('node:module');
const path = require('node:path');

let api;
test.before(async () => {
  const result = await esbuild.build({
    absWorkingDir: path.join(__dirname, '../frontend'),
    stdin: {
      contents: "export * from './src/api/client'; export * from './src/views/attention/interventionProgress';",
      resolveDir: path.join(__dirname, '../frontend'),
      loader: 'ts',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    define: { 'import.meta.env.VITE_DEMO': '"0"' },
  });
  const loaded = new Module(__filename, module);
  loaded._compile(result.outputFiles[0].text, __filename);
  api = loaded.exports;
});

test('missing intervention retains HTTP status and backend code for safe stale-record cleanup', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () =>
      new Response(JSON.stringify({ code: 'target_not_found', message: 'Intervention handoff not found' }), {
        status: 404,
      })
  );
  await assert.rejects(
    () => api.getAttentionInterventionStatus('stale/id'),
    (error) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, 'Intervention handoff not found');
      assert.equal(error.status, 404);
      assert.equal(error.code, 'target_not_found');
      assert.equal(api.isMissingIntervention(error), true);
      return true;
    }
  );
});

test('server and network failures remain distinct from missing intervention records', async (t) => {
  for (const status of [401, 403, 404, 500, 503]) {
    t.mock.method(
      globalThis,
      'fetch',
      async () => new Response(JSON.stringify({ error: '暂时不可用', code: 'unavailable' }), { status })
    );
    await assert.rejects(
      () => api.getAttentionInterventionStatus('valid'),
      (error) => {
        assert.equal(error.message, '暂时不可用');
        assert.equal(error.status, status);
        assert.equal(error.code, 'unavailable');
        assert.equal(api.isMissingIntervention(error), false);
        return true;
      }
    );
  }
  const networkError = new TypeError('Failed to fetch');
  t.mock.method(globalThis, 'fetch', async () => {
    throw networkError;
  });
  await assert.rejects(
    () => api.getAttentionInterventionStatus('valid'),
    (error) => error === networkError && !api.isMissingIntervention(error)
  );
});

test('unreadable error body uses the HTTP reason and successful status data stays unchanged', async (t) => {
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('upstream unavailable', { status: 502, statusText: 'Bad Gateway' })
  );
  await assert.rejects(
    () => api.getAttentionInterventionStatus('valid'),
    (error) => {
      assert.equal(error.message, 'Bad Gateway');
      assert.equal(error.status, 502);
      assert.equal(error.code, undefined);
      return true;
    }
  );
  const body = { intervention: { handoff_id: 'valid', status: 'awaiting_agent' } };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body)));
  assert.deepEqual(await api.getAttentionInterventionStatus('valid'), body);
});

test('only the missing-record HTTP/code pair permits automatic cleanup', async (t) => {
  for (const [status, body] of [
    [404, { message: 'not found' }],
    [404, { code: 'other_not_found' }],
    [500, { code: 'target_not_found' }],
    [401, { code: 'target_not_found' }],
    [403, { code: 'target_not_found' }],
  ]) {
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body), { status }));
    await assert.rejects(
      () => api.getAttentionInterventionStatus('valid'),
      (error) => {
        assert.equal(api.isMissingIntervention(error), false);
        return true;
      }
    );
  }
  assert.equal(api.isMissingIntervention(new Error('Intervention handoff not found')), false);
  assert.equal(api.isMissingIntervention(null), false);
  const body = { intervention: { handoff_id: 'valid', error: 'target_not_found' } };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(body)));
  assert.deepEqual(await api.getAttentionInterventionStatus('valid'), body);
});

test('stored tracking IDs filter invalid entries, deduplicate before limiting, and preserve order', () => {
  for (const value of [null, {}, 'invalid', 42]) assert.deepEqual(api.normalizeInterventionIds(value), []);
  assert.deepEqual(api.normalizeInterventionIds(['a', '', null, 0, ' ', 'a', 'b']), ['a', 'b']);
  const ids = Array.from({ length: 25 }, (_, index) => `id-${index}`);
  assert.deepEqual(api.normalizeInterventionIds([...Array(25).fill('id-0'), ...ids]), ids.slice(0, 20));
});

function progressEntry(handoffId, patch = {}) {
  return {
    handoffId,
    intervention: {
      handoff_id: handoffId,
      platform: 'codex',
      agent: null,
      session_id: 'voice-session',
      cwd: '/projects/AgentXRay',
      project_path: '/projects/AgentXRay',
      user_request: '语音配置设置界面在哪里？可以设置什么信息？',
      status: 'advanced',
      created_at: '2026-11-25T06:58:33.907Z',
      updated_at: '2026-11-25T07:08:42.402Z',
      ...patch,
    },
  };
}

test('same question in the same target merges while retaining both records and the latest send status', () => {
  const older = progressEntry('older', { updated_at: '2026-11-25T09:00:00Z' });
  const latest = progressEntry('latest', { created_at: '2026-11-25T06:58:53.846Z', status: 'awaiting_agent' });
  const groups = api.groupInterventionProgress([older, latest]);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].entries, [older, latest]);
  assert.equal(groups[0].current, latest);
  assert.equal(groups[0].current.intervention.status, 'awaiting_agent');
});

test('different questions or targets never merge even with the same reply evidence', () => {
  const original = progressEntry('original', { phase_evidence: { message_id: 'same-reply' } });
  for (const patch of [
    { user_request: '请修复语音播放' },
    { platform: 'claude-code' },
    { session_id: 'another-session' },
    { agent: 'child-agent' },
    { cwd: '/other/AgentXRay' },
    { project_path: '/other/AgentXRay' },
  ]) {
    const other = progressEntry('other', { ...patch, phase_evidence: { message_id: 'same-reply' } });
    assert.equal(api.groupInterventionProgress([original, other]).length, 2, JSON.stringify(patch));
  }
});

test('only surrounding whitespace and newline encoding normalize, preserving meaningful question text', () => {
  const original = progressEntry('original', { user_request: '检查语音\n返回结果' });
  const duplicate = progressEntry('duplicate', { user_request: '  检查语音\r\n返回结果\n' });
  assert.equal(api.groupInterventionProgress([original, duplicate]).length, 1);
  for (const user_request of ['检查语音 返回结果', '检查语音\n返回 结果', '检查语音\n返回结果！']) {
    assert.equal(api.groupInterventionProgress([original, progressEntry('other', { user_request })]).length, 2);
  }
});

test('unloaded records and records without a question stay separate and retryable', () => {
  const entries = [
    { handoffId: 'unloaded-one' },
    { handoffId: 'unloaded-two' },
    progressEntry('empty-one', { user_request: '' }),
    progressEntry('empty-two', { user_request: '  ' }),
    progressEntry('missing', { user_request: undefined }),
  ];
  const groups = api.groupInterventionProgress(entries);
  assert.equal(groups.length, entries.length);
  assert.deepEqual(
    groups.flatMap((group) => group.entries),
    entries
  );
});

test('group order follows tracked cards and equal or unavailable send dates keep the first record', () => {
  const first = progressEntry('first');
  const other = progressEntry('other-question', { user_request: '另一个问题' });
  const sameDate = progressEntry('same-date');
  const invalidDate = progressEntry('invalid-date', { created_at: 'invalid' });
  const groups = api.groupInterventionProgress([first, other, sameDate, invalidDate]);
  assert.deepEqual(
    groups.map((group) => group.current.handoffId),
    ['first', 'other-question']
  );
  assert.deepEqual(
    groups[0].entries.map((entry) => entry.handoffId),
    ['first', 'same-date', 'invalid-date']
  );
  assert.deepEqual(api.groupInterventionProgress([]), []);
});
