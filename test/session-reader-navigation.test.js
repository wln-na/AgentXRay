const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');
const source = buildSync({
  entryPoints: [path.join(__dirname, '../frontend/src/views/sessions/readerNavigation.ts')],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
}).outputFiles[0].text;
const loaded = new Module(__filename, module);
loaded._compile(source, __filename);
const { findReaderAnchor } = loaded.exports;

test('message navigation cannot mistake a partial ID for an already-loaded anchor', () => {
  const q11 = { id: 'message-q11' };
  const root = { getElementById: (id) => (id === q11.id ? q11 : null) };
  assert.equal(findReaderAnchor(root, 'q1'), null);
  assert.equal(findReaderAnchor(root, 'q11'), q11);
});

test('message navigation supports exact body, result and row aliases', () => {
  for (const prefix of ['message-', 'tool-result-', 'row-']) {
    const anchor = { id: `${prefix}source:with.special/id` };
    assert.equal(
      findReaderAnchor({ getElementById: (id) => (id === anchor.id ? anchor : null) }, 'source:with.special/id'),
      anchor
    );
  }
});
