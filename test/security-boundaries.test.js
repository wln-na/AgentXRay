const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { authConfig, mountAuth } = require('../lib/auth');
const { atomicWrite } = require('../lib/fs-utils');
const { cleanSpeechText } = require('../lib/voice-content');
const { startServer } = require('./helpers');

test('state writes refuse symlink parents, including when a child directory is missing', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-state-test-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const other = path.join(root, 'other');
  await fs.mkdir(other);
  await fs.symlink(other, path.join(root, 'alias'), 'dir');
  await assert.rejects(atomicWrite(path.join(root, 'alias', 'new', 'state.json'), '{}'));
  assert.deepEqual(await fs.readdir(other), []);
  const dest = path.join(root, 'new', 'state.json');
  await atomicWrite(dest, 'one');
  await atomicWrite(dest, 'two');
  assert.equal(await fs.readFile(dest, 'utf8'), 'two');
});

test('the login verifier has a distinct salt per boot and accepts only the configured secret', async (t) => {
  const express = require('express');
  const app = express();
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const host = `127.0.0.1:${server.address().port}`;
  const origin = `https://${host}`;
  const env = { AXR_HTTPS_ORIGIN: origin, AXR_AUTH_PASSWORD: 'fixture-login-verifier' };
  const config = authConfig(env);
  const next = authConfig(env);
  assert.notDeepEqual(config.salt, next.salt);
  assert.notDeepEqual(config.hash, next.hash);
  mountAuth(app, config);
  const login = (password) =>
    fetch(`http://${host}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', origin },
      body: JSON.stringify({ password }),
    });
  assert.equal((await login('wrong')).status, 401);
  const ok = await login(env.AXR_AUTH_PASSWORD);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
});

test('watch and child discovery have per-client rate budgets', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  for (const endpoint of [
    '/api/watch',
    '/api/claude-code/sessions/missing/children',
    '/api/omp/sessions/missing/children',
  ]) {
    const res = await fetch(srv.base + endpoint);
    assert.ok(res.headers.has('ratelimit-policy'), endpoint);
    assert.ok(res.status < 500);
    await res.body.cancel();
  }
});

test('Claude child metadata never follows a link to an unrelated file', async (t) => {
  const id = 'aaaa1111-2222-4333-8444-555566667777';
  const srv = await startServer(undefined, {
    prepareHome: async (home) => {
      const dir = path.join(home, '.claude', 'projects', '-fixtures-project-beta', id, 'subagents');
      const metadata = path.join(dir, 'agent-fx001.meta.json');
      const unrelated = path.join(home, 'private.json');
      await fs.writeFile(unrelated, JSON.stringify({ description: 'must stay private' }));
      await fs.unlink(metadata);
      await fs.symlink(unrelated, metadata);
    },
  });
  t.after(() => srv.stop());
  const response = await fetch(`${srv.base}/api/claude-code/sessions/${id}/children`);
  assert.equal(response.status, 200);
  const [child] = await response.json();
  assert.equal(child.description, null);
});

test('voice handles whitespace-only stack frames without discarding the next sentence', () => {
  assert.equal(cleanSpeechText(`at ${'\t'.repeat(20000)}start (fixture.js)\nDone`), 'Done');
});
