const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  archiveSession,
  canSendToSession,
  deleteSession,
  getSessionLifecycle,
  restoreSession,
} = require('../lib/session-lifecycle');

async function fixture() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'agentxray-lifecycle-'));
  return { home, filePath: path.join(home, 'session-lifecycle.json') };
}

function target(overrides = {}) {
  return { platform: 'codex', sessionId: 'session-1', agent: null, ...overrides };
}

test('persists active, archived, restored and deleted lifecycle states without touching source logs', async (t) => {
  const { home, filePath } = await fixture();
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const source = path.join(home, 'session.jsonl');
  await fsp.writeFile(source, '{"role":"user"}\n');

  assert.equal((await getSessionLifecycle(target(), { filePath })).lifecycle, 'active');
  assert.equal((await archiveSession(target(), { filePath })).record.lifecycle, 'archived');
  assert.equal(canSendToSession(target(), await getSessionLifecycle(target(), { filePath })).code, 'session_archived');
  assert.equal((await restoreSession(target(), { filePath })).record.lifecycle, 'active');
  assert.equal(canSendToSession(target(), await getSessionLifecycle(target(), { filePath })).ok, true);
  assert.equal((await deleteSession(target(), { filePath })).record.lifecycle, 'deleted');
  assert.equal(canSendToSession(target(), await getSessionLifecycle(target(), { filePath })).code, 'session_deleted');
  assert.equal((await restoreSession(target(), { filePath })).code, 'session_deleted');
  assert.equal(await fsp.readFile(source, 'utf8'), '{"role":"user"}\n');
});

test('keeps platform, agent and session id distinct in lifecycle storage', async (t) => {
  const { home, filePath } = await fixture();
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  await archiveSession(target({ agent: 'alpha' }), { filePath });
  assert.equal((await getSessionLifecycle(target({ agent: 'alpha' }), { filePath })).lifecycle, 'archived');
  assert.equal((await getSessionLifecycle(target({ agent: 'beta' }), { filePath })).lifecycle, 'active');
});

test('serializes lifecycle read-modify-write across Node processes', async (t) => {
  const { home, filePath } = await fixture();
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const modulePath = path.resolve(__dirname, '..', 'lib', 'session-lifecycle.js');
  const script = `
    const { archiveSession } = require(${JSON.stringify(modulePath)});
    archiveSession(${JSON.stringify(target())}, {
      filePath: ${JSON.stringify(filePath)},
      prepare: () => new Promise((resolve) => setTimeout(() => resolve({}), 75)),
    }).then(() => process.exit(0), (error) => {
      console.error(error.stack || error.message);
      process.exit(1);
    });
  `;
  const run = () =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(stderr))));
    });
  await Promise.all([run(), run()]);
  assert.equal((await getSessionLifecycle(target(), { filePath })).lifecycle, 'archived');
  assert.equal(
    await fsp.access(`${filePath}.lock`).then(
      () => true,
      () => false
    ),
    false
  );
});
