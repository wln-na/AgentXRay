const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const Database = require('better-sqlite3');

const { startServer, getJson } = require('./helpers');
const contracts = require('../lib/contracts');

async function exists(filePath) {
  return fsp.access(filePath).then(
    () => true,
    () => false
  );
}

test('attention API returns a contract-shaped read-only response and validates filters', async (t) => {
  const sessionId = '01900000-0000-7000-8000-000000000001';
  const srv = await startServer(
    {},
    {
      prepareHome: async (home) => {
        const analysisDir = path.join(home, '.agentxray', 'analysis');
        await fsp.mkdir(analysisDir, { recursive: true });
        await fsp.writeFile(
          path.join(analysisDir, `session-tasks-codex-${sessionId}.json`),
          JSON.stringify({
            platform: 'codex',
            sessionId,
            source: 'llm',
            generatedAt: '2026-11-17T08:00:00.000Z',
            tasks: [
              {
                key: 'task-route',
                title: '完成路由测试',
                status: 'pending',
                source: 'llm',
                confidence: 'high',
                reason: '测试尚未完成',
                statusMessageId: 'fixture-user-1',
                evidenceMessageIds: ['fixture-user-1'],
              },
            ],
          })
        );
      },
    }
  );
  t.after(() => srv.stop());

  const body = await getJson(srv.base, '/api/attention');
  contracts.schemas.AttentionResponse.parse(body);
  assert.ok(Array.isArray(body.items));
  const task = body.items.find((item) => item.kind === 'unfinished_task');
  assert.ok(task, 'fixture task should produce an attention item');
  assert.match(task.work_item_id, /^work-item-/);
  assert.equal(task.work_item_progress, 'running');
  const handoff = await getJson(srv.base, `/api/attention/${task.attention_id}/handoff`);
  contracts.schemas.AttentionHandoff.parse(handoff);
  assert.equal(handoff.source, 'agentxray');
  assert.equal(handoff.attention_id, task.attention_id);

  const target = await getJson(
    srv.base,
    `/api/attention/${task.attention_id}/target?platform=codex&session_id=${encodeURIComponent(sessionId)}`
  );
  contracts.schemas.AttentionTargetContext.parse(target);
  assert.equal(target.target.session_id, sessionId);
  assert.equal(target.target.target_fingerprint.length, 32);

  const low = await getJson(srv.base, '/api/attention?include_low_confidence=1');
  contracts.schemas.AttentionResponse.parse(low);

  const invalid = await getJson(srv.base, '/api/attention?kind=unknown', 400);
  assert.match(invalid.error, /kind/);
  const invalidId = await getJson(srv.base, '/api/attention/not-an-id/handoff', 400);
  assert.match(invalidId.error, /attention ID/);
});

test('deleted sessions leave session and Attention default queries', async (t) => {
  const sessionId = '01900000-0000-7000-8000-000000000005';
  const srv = await startServer(
    {},
    {
      prepareHome: async (home) => {
        const dir = path.join(home, '.codex', 'sessions', '2026', '01', '13');
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, `rollout-2026-01-13T08-00-00-${sessionId}.jsonl`),
          `${JSON.stringify({
            timestamp: '2026-01-13T08:00:00.000Z',
            type: 'session_meta',
            payload: { id: sessionId, timestamp: '2026-01-13T08:00:00.000Z', cwd: '/fixtures/project-active' },
          })}\n${JSON.stringify({
            timestamp: '2026-01-13T08:00:01.000Z',
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续处理活动事项' }] },
          })}\n`
        );
      },
    }
  );
  t.after(() => srv.stop());

  const beforeSessions = await getJson(srv.base, '/api/codex/sessions?limit=100');
  assert.equal(
    beforeSessions.sessions.some((session) => session.id === sessionId),
    true
  );
  const beforeAttention = await getJson(srv.base, '/api/attention');
  assert.equal(
    beforeAttention.items.some((item) => item.session_refs.some((ref) => ref.session_id === sessionId)),
    true
  );

  const deleted = await getJson(srv.base, `/api/codex/sessions/${sessionId}`, 200);
  assert.equal(deleted.session.id, sessionId);
  const response = await fetch(`${srv.base}/api/codex/sessions/${sessionId}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 200);

  const afterSessions = await getJson(srv.base, '/api/codex/sessions?limit=100');
  assert.equal(
    afterSessions.sessions.some((session) => session.id === sessionId),
    false
  );
  const afterAttention = await getJson(srv.base, '/api/attention');
  assert.equal(
    afterAttention.items.some((item) => item.session_refs.some((ref) => ref.session_id === sessionId)),
    false
  );
  const historyAttention = await getJson(srv.base, '/api/attention?include_unavailable=1');
  const historical = historyAttention.items.find((item) =>
    item.session_refs.some((ref) => ref.session_id === sessionId)
  );
  assert.equal(historical.operable, false);
  assert.equal(historical.work_item_lifecycle, 'deleted');
  assert.match(historical.unavailable_reason, /删除/);
});

test('archived sessions leave the default Attention query', async (t) => {
  const sessionId = '01900000-0000-7000-8000-000000000007';
  const fileName = `rollout-2026-01-13T08-00-00-${sessionId}.jsonl`;
  const srv = await startServer(
    {},
    {
      prepareHome: async (home) => {
        const dir = path.join(home, '.codex', 'sessions', '2026', '01', '13');
        await fsp.mkdir(dir, { recursive: true });
        await fsp.writeFile(
          path.join(dir, fileName),
          `${JSON.stringify({
            timestamp: '2026-01-13T08:00:00.000Z',
            type: 'session_meta',
            payload: { id: sessionId, timestamp: '2026-01-13T08:00:00.000Z', cwd: '/fixtures/project-archive' },
          })}\n${JSON.stringify({
            timestamp: '2026-01-13T08:00:01.000Z',
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '继续处理归档测试' }] },
          })}\n`
        );
        const db = new Database(path.join(home, '.codex', 'state_5.sqlite'));
        db.exec('create table threads (id text primary key, archived integer, archived_at integer, rollout_path text)');
        db.prepare('insert into threads (id, archived, archived_at, rollout_path) values (?, ?, ?, ?)').run(
          sessionId,
          0,
          null,
          path.join(dir, fileName)
        );
        db.close();
      },
    }
  );
  t.after(() => srv.stop());

  const beforeAttention = await getJson(srv.base, '/api/attention');
  assert.equal(
    beforeAttention.items.some((item) => item.session_refs.some((ref) => ref.session_id === sessionId)),
    true
  );

  const archived = await fetch(`${srv.base}/api/codex/sessions/${sessionId}/archive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(archived.status, 200);
  assert.equal((await archived.json()).session.lifecycle, 'archived');
  assert.equal(await exists(path.join(srv.home, '.codex', 'sessions', '2026', '01', '13', fileName)), false);
  assert.equal(await exists(path.join(srv.home, '.codex', 'archived_sessions', fileName)), true);
  {
    const db = new Database(path.join(srv.home, '.codex', 'state_5.sqlite'), { readonly: true });
    const row = db.prepare('select archived, archived_at, rollout_path from threads where id = ?').get(sessionId);
    db.close();
    assert.equal(row.archived, 1);
    assert.equal(typeof row.archived_at, 'number');
    assert.match(row.rollout_path, /archived_sessions/);
  }

  const archivedSession = await getJson(srv.base, '/api/codex/sessions?limit=100');
  assert.equal(archivedSession.sessions.find((session) => session.id === sessionId).archived, true);

  const afterAttention = await getJson(srv.base, '/api/attention');
  assert.equal(
    afterAttention.items.some((item) => item.session_refs.some((ref) => ref.session_id === sessionId)),
    false
  );

  const restored = await fetch(`${srv.base}/api/codex/sessions/${sessionId}/restore`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(restored.status, 200);
  assert.equal((await restored.json()).session.lifecycle, 'active');
  assert.equal(await exists(path.join(srv.home, '.codex', 'sessions', '2026', '01', '13', fileName)), true);
  assert.equal(await exists(path.join(srv.home, '.codex', 'archived_sessions', fileName)), false);
  {
    const db = new Database(path.join(srv.home, '.codex', 'state_5.sqlite'), { readonly: true });
    const row = db.prepare('select archived, archived_at, rollout_path from threads where id = ?').get(sessionId);
    db.close();
    assert.equal(row.archived, 0);
    assert.equal(row.archived_at, null);
    assert.match(row.rollout_path, /sessions\/2026\/01\/13/);
  }
});
