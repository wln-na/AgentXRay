const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');

const root = path.join(__dirname, '..', 'frontend');
const source = buildSync({
  absWorkingDir: root,
  entryPoints: ['src/demo/router.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
}).outputFiles[0].text;
const loaded = new Module(__filename, module);
loaded._compile(source, __filename);
const { demoJson } = loaded.exports;

test('demo opens a nonempty session list without a paging cursor', async () => {
  const result = await demoJson('/api/claude-code/sessions?limit=60');
  assert.ok(result.sessions.length > 0);
  assert.equal(result.page.end, result.page.total);
});

test('demo message paging distinguishes absent, earlier and zero cursors', async () => {
  const base = '/api/claude-code/sessions/synthetic-feature-dark-mode/messages';
  const latest = await demoJson(`${base}?limit=2`);
  assert.equal(latest.messages.length, 2);
  assert.equal(latest.messagePage.end, latest.messagePage.total);
  const earlier = await demoJson(`${base}?limit=2&before=${latest.messagePage.nextBefore}`);
  assert.equal(earlier.messagePage.end, latest.messagePage.start);
  assert.equal(earlier.messages.length, 2);
  const empty = await demoJson(`${base}?before=0`);
  assert.equal(empty.messages.length, 0);
});
