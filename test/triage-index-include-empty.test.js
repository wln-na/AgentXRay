// 「含低置信度」 toggle backend contract: the triage index hides cache rows whose
// analysis is low-confidence / inferred, and `include_empty` brings them back.
//
// Unlike triage.test.js these tests do NOT stub lib/task-index — the fixtures are
// real cache files, so the confidence filtering under test is the production one.

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const TRIAGE = require.resolve('../lib/triage');
const TASK_INDEX = require.resolve('../lib/task-index');
const PLATFORMS = require.resolve('../lib/platforms');
const CONFIG = require.resolve('../lib/config');
const OPENCLAW = require.resolve('../lib/platforms/openclaw');

const saved = new Map();
const tempDirs = [];

function stub(id, exports) {
  if (!saved.has(id)) saved.set(id, require.cache[id]);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

/** Fresh lib/triage + lib/task-index so their module-level caches never leak between tests. */
function loadTriage() {
  delete require.cache[TRIAGE];
  delete require.cache[TASK_INDEX];
  return require(TRIAGE);
}

afterEach(async () => {
  for (const [id, mod] of saved) {
    if (mod) require.cache[id] = mod;
    else delete require.cache[id];
  }
  saved.clear();
  delete require.cache[TRIAGE];
  delete require.cache[TASK_INDEX];
  for (const dir of tempDirs.splice(0)) await fsp.rm(dir, { recursive: true, force: true });
});

async function setup({ analysisDir, sessions }) {
  tempDirs.push(analysisDir);
  stub(CONFIG, { readAgents: async () => [], ANALYSIS_DIR: analysisDir });
  stub(OPENCLAW, { listSessionsForAgent: async () => [] });
  stub(PLATFORMS, {
    PLATFORMS: { codex: { id: 'codex', defaultDir: () => analysisDir, list: async () => sessions } },
  });
}

/** One persisted task-analysis cache file, shaped like lib/session-tasks.js writes it. */
async function writeRecord(analysisDir, record) {
  const name = `session-tasks-${record.platform}-${record.sessionId}.json`;
  await fsp.writeFile(path.join(analysisDir, name), JSON.stringify(record));
}

function sessionTitle(sessionId) {
  return {
    s1: '可靠会话',
    s2: '低置信会话',
    s3: '推断会话',
  }[sessionId];
}

describe('GET /api/tasks/index include_empty semantics', () => {
  it('hides low-confidence and inferred rows unless includeEmpty is set', async () => {
    const analysisDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-triage-empty-'));
    const generatedAt = '2026-01-02T00:00:00.000Z';
    await writeRecord(analysisDir, {
      platform: 'codex',
      sessionId: 's1',
      source: 'llm',
      generatedAt,
      tasks: [{ key: 'a', title: '修搜索', status: 'pending', source: 'llm', confidence: 'high' }],
    });
    await writeRecord(analysisDir, {
      platform: 'codex',
      sessionId: 's2',
      source: 'llm',
      generatedAt,
      tasks: [{ key: 'b', title: null, status: 'pending', source: 'llm', confidence: 'low' }],
    });
    await writeRecord(analysisDir, {
      platform: 'codex',
      sessionId: 's3',
      source: 'inferred',
      generatedAt,
      tasks: [{ key: 'c', title: null, status: 'pending', source: 'inferred', confidence: 'high' }],
    });
    await setup({
      analysisDir,
      sessions: ['s1', 's2', 's3'].map((id) => ({ id, title: sessionTitle(id) })),
    });

    const triage = loadTriage();

    const byDefault = await triage.listTriageRows();
    assert.deepEqual(
      byDefault.map((row) => row.sessionId),
      ['s1']
    );
    assert.equal(byDefault[0].trustworthy, true);

    const withEmpty = await triage.listTriageRows({ includeEmpty: true });
    assert.deepEqual(withEmpty.map((row) => row.sessionId).sort(), ['s1', 's2', 's3']);
    const hidden = withEmpty.filter((row) => row.sessionId !== 's1');
    assert.ok(hidden.every((row) => row.trustworthy === false));
    // Metadata still joins for the extra rows, so the UI can render them.
    assert.equal(withEmpty.find((row) => row.sessionId === 's2').title, '低置信会话');
  });

  it('treats an explicit false exactly like an absent flag', async () => {
    const analysisDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-triage-empty-'));
    await writeRecord(analysisDir, {
      platform: 'codex',
      sessionId: 's2',
      source: 'llm',
      generatedAt: '2026-01-02T00:00:00.000Z',
      tasks: [{ key: 'b', title: null, status: 'pending', source: 'llm', confidence: 'low' }],
    });
    await setup({ analysisDir, sessions: [{ id: 's2', title: '低置信会话' }] });

    const triage = loadTriage();
    assert.deepEqual(await triage.listTriageRows({ includeEmpty: false }), []);
    assert.deepEqual(
      (await triage.listTriageRows({ includeEmpty: true })).map((row) => row.sessionId),
      ['s2']
    );
  });
});
