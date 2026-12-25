const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');
const { describe, it } = require('node:test');

const frontend = path.join(__dirname, '..', 'frontend');
const compiled = buildSync({
  absWorkingDir: frontend,
  stdin: {
    contents: `export { traceSpanMatches, traceTurnMatches } from './src/views/trace/TraceView';`,
    resolveDir: frontend,
    loader: 'tsx',
  },
  bundle: true,
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  define: { 'import.meta.env.VITE_DEMO': '"0"' },
  write: false,
});
const filename = path.join(frontend, 'trace-view-ui-test.cjs');
globalThis.window = { matchMedia: () => ({ matches: false }) };
const loaded = new Module(filename, module);
loaded.filename = filename;
loaded.paths = Module._nodeModulePaths(frontend);
loaded._compile(compiled.outputFiles[0].text, filename);
const { traceSpanMatches, traceTurnMatches } = loaded.exports;

const span = (kind, label, subject = '') => ({ kind, label, subject, start: 0, end: 1 });
const turn = (text, spans) => ({ text, spans, start: 0, end: 1 });

describe('trace presentation filters', () => {
  it('matches event categories and searchable tool subjects', () => {
    assert.equal(traceSpanMatches(span('tool', 'Read', 'src/App.tsx'), 'app', 'tool'), true);
    assert.equal(traceSpanMatches(span('tool-error', 'Bash', 'npm test'), '', 'error'), true);
    assert.equal(traceSpanMatches(span('chat', 'model'), '', 'tool'), false);
    assert.equal(traceSpanMatches(span('agent', 'worker-a'), 'worker', 'agent'), true);
  });

  it('keeps a turn visible when its prompt or one of its spans matches', () => {
    const value = turn('修复登录问题', [span('tool', 'Read', 'src/auth.ts')]);
    assert.equal(traceTurnMatches(value, '登录', 'all'), true);
    assert.equal(traceTurnMatches(value, 'auth.ts', 'tool'), true);
    assert.equal(traceTurnMatches(value, '登录', 'tool'), false);
    assert.equal(traceTurnMatches(value, 'missing', 'all'), false);
  });
});
