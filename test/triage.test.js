const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const TRIAGE = require.resolve('../lib/triage');
const TASK_INDEX = require.resolve('../lib/task-index');
const PLATFORMS = require.resolve('../lib/platforms');
const CONFIG = require.resolve('../lib/config');
const OPENCLAW = require.resolve('../lib/platforms/openclaw');

const saved = new Map();
let taskSummaries = [];
let platformList = () => [];
let agents = [];
let agentList = () => [];

function stub(id, exports) {
  if (!saved.has(id)) saved.set(id, require.cache[id]);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

/** A fresh copy of lib/triage so its module-level TTL cache never leaks between tests. */
function loadTriage() {
  delete require.cache[TRIAGE];
  return require(TRIAGE);
}

beforeEach(() => {
  taskSummaries = [];
  platformList = () => [];
  agents = [];
  agentList = () => [];
  stub(TASK_INDEX, { listTaskSummaries: async () => taskSummaries });
  stub(CONFIG, { readAgents: async () => agents });
  stub(OPENCLAW, { listSessionsForAgent: (_dir, agent) => Promise.resolve(agentList(agent)) });
  stub(PLATFORMS, {
    PLATFORMS: {
      codex: {
        id: 'codex',
        defaultDir: () => '/tmp/codex',
        list: async () => platformList(),
      },
      broken: {
        id: 'broken',
        defaultDir: () => '/tmp/broken',
        list: async () => {
          throw new Error('unreadable');
        },
      },
      openclaw: {
        id: 'openclaw',
        defaultDir: () => '/tmp/openclaw',
        list: null,
        needsAgent: true,
      },
    },
  });
});

afterEach(() => {
  for (const [id, mod] of saved) {
    if (mod) require.cache[id] = mod;
    else delete require.cache[id];
  }
  saved.clear();
  delete require.cache[TRIAGE];
});

function summary(over = {}) {
  return {
    platform: 'codex',
    sessionId: 's1',
    analyzed: true,
    trustworthy: true,
    purpose: '修搜索',
    purposeDetail: null,
    total: 3,
    completed: 1,
    unfinished: 2,
    generatedAt: '2026-01-01T00:00:00.000Z',
    method: 'llm',
    model: 'gpt-5',
    ...over,
  };
}

describe('lib/triage listTriageRows', () => {
  it('joins session metadata onto cache rows', async () => {
    taskSummaries = [summary()];
    platformList = () => [
      { id: 's1', title: '会话标题', cwd: '/repo/app', lastActivity: '2026-01-02T00:00:00.000Z', model: 'gpt-5' },
    ];
    const rows = await loadTriage().listTriageRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, '会话标题');
    assert.equal(rows[0].cwd, '/repo/app');
    assert.equal(rows[0].lastActivity, '2026-01-02T00:00:00.000Z');
    assert.equal(rows[0].purpose, '修搜索');
  });

  it('falls back to bestTitle when title is absent', async () => {
    taskSummaries = [summary()];
    platformList = () => [{ id: 's1', bestTitle: '最佳标题' }];
    const [row] = await loadTriage().listTriageRows();
    assert.equal(row.title, '最佳标题');
  });

  it('drops untrustworthy rows unless includeEmpty is set', async () => {
    taskSummaries = [summary({ trustworthy: false }), summary({ sessionId: 's2', unfinished: 0 })];
    const triage = loadTriage();
    assert.deepEqual(
      (await triage.listTriageRows()).map((row) => row.sessionId),
      ['s2']
    );
    assert.deepEqual((await triage.listTriageRows({ includeEmpty: true })).map((row) => row.sessionId).sort(), [
      's1',
      's2',
    ]);
  });

  it('skips sessions that were never analyzed', async () => {
    taskSummaries = [summary({ analyzed: false })];
    assert.deepEqual(await loadTriage().listTriageRows(), []);
  });

  it('sorts by unfinished desc, then most recent activity', async () => {
    taskSummaries = [
      summary({ sessionId: 'old', unfinished: 1, lastActivity: '2026-01-01T00:00:00.000Z' }),
      summary({ sessionId: 'new', unfinished: 1, lastActivity: '2026-03-01T00:00:00.000Z' }),
      summary({ sessionId: 'most', unfinished: 5 }),
    ];
    platformList = () => [
      { id: 'old', lastActivity: '2026-01-01T00:00:00.000Z' },
      { id: 'new', lastActivity: '2026-03-01T00:00:00.000Z' },
    ];
    const rows = await loadTriage().listTriageRows();
    assert.deepEqual(
      rows.map((row) => row.sessionId),
      ['most', 'new', 'old']
    );
  });

  it('keeps rows from a platform that fails to list', async () => {
    taskSummaries = [summary({ platform: 'broken', sessionId: 'gone' })];
    const [row] = await loadTriage().listTriageRows();
    assert.equal(row.sessionId, 'gone');
    assert.equal(row.title, undefined);
  });

  it('flattens per-agent sessions for platforms that need an agent', async () => {
    taskSummaries = [summary({ platform: 'openclaw', sessionId: 'oc-writer' })];
    agents = ['writer', 'reviewer'];
    agentList = (agent) => [{ id: `oc-${agent}`, title: `${agent} 会话` }];
    const [row] = await loadTriage().listTriageRows();
    assert.equal(row.title, 'writer 会话');
    assert.equal(row.agent, 'writer');
  });

  it('memoises the platform scan until invalidated', async () => {
    taskSummaries = [summary()];
    let listed = 0;
    platformList = () => {
      listed += 1;
      return [{ id: 's1', title: '第一版' }];
    };
    const triage = loadTriage();
    assert.equal((await triage.listTriageRows())[0].title, '第一版');
    platformList = () => {
      listed += 1;
      return [{ id: 's1', title: '第二版' }];
    };
    assert.equal((await triage.listTriageRows())[0].title, '第一版');
    assert.equal(listed, 1);
    triage.invalidateSessionMeta();
    assert.equal((await triage.listTriageRows())[0].title, '第二版');
    assert.equal(listed, 2);
  });
});
