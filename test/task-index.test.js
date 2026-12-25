const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const TASK_INDEX = require.resolve('../lib/task-index');
const CONFIG = require.resolve('../lib/config');
function stub(id, exports) {
  require.cache[id] = { id, filename: id, loaded: true, exports };
}

async function withAnalysisDir(callback) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-task-index-'));
  const originalConfig = require.cache[CONFIG];
  const originalTaskIndex = require.cache[TASK_INDEX];
  try {
    stub(CONFIG, { ANALYSIS_DIR: dir });
    delete require.cache[TASK_INDEX];
    await callback(dir, require(TASK_INDEX));
  } finally {
    if (originalConfig) require.cache[CONFIG] = originalConfig;
    else delete require.cache[CONFIG];
    if (originalTaskIndex) require.cache[TASK_INDEX] = originalTaskIndex;
    else delete require.cache[TASK_INDEX];
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('task index keeps every unfinished task for the triage view', async () => {
  await withAnalysisDir(async (dir, taskIndex) => {
    const tasks = Array.from({ length: 10 }, (_, index) => ({
      key: `task-${index + 1}`,
      title: `任务 ${index + 1}`,
      status: 'pending',
      source: 'llm',
      confidence: 'high',
    }));
    await fsp.writeFile(
      path.join(dir, 'session-tasks-codex-session-1.json'),
      JSON.stringify({ platform: 'codex', sessionId: 'session-1', source: 'llm', tasks })
    );

    const [summary] = await taskIndex.listTaskSummaries();
    assert.equal(summary.unfinished, 10);
    assert.equal(summary.unfinishedTasks.length, 10);
    assert.equal(Object.hasOwn(summary, 'tasks'), false);
    const [fullSummary] = await taskIndex.listTaskSummaries({ includeTasks: true });
    assert.equal(fullSummary.tasks.length, 10);
  });
});
