const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const esbuild = require('../frontend/node_modules/esbuild');

const frontend = path.join(__dirname, '../frontend');
const bundle = esbuild.buildSync({
  absWorkingDir: frontend,
  entryPoints: [path.join(frontend, 'src/store.ts')],
  alias: { '@': path.join(frontend, 'src') },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  define: { 'import.meta.env.VITE_DEMO': '"0"' },
}).outputFiles[0].text;

function loadStore(t) {
  const values = new Map();
  const globals = {
    localStorage: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
    },
    window: { matchMedia: () => ({ matches: false }) },
  };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => (previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]));
  }
  const loaded = new Module(__filename, module);
  loaded._compile(bundle, __filename);
  return loaded.exports.useAppStore;
}

test('legacy page selections land in the matching hub section', (t) => {
  const store = loadStore(t);
  for (const [legacy, hub, key, tab] of [
    ['attention', 'action', 'actionTab', 'attention'],
    ['triage', 'action', 'actionTab', 'triage'],
    ['insights', 'analysis', 'analysisTab', 'insights'],
    ['usage', 'analysis', 'analysisTab', 'usage'],
    ['prompts', 'prompt', 'promptTab', 'discover'],
    ['library', 'prompt', 'promptTab', 'installed'],
  ]) {
    store.getState().setView(legacy);
    assert.equal(store.getState().view, hub, legacy);
    assert.equal(store.getState()[key], tab, legacy);
  }
});

test('hub switches remember each section without losing session and search selection', (t) => {
  const store = loadStore(t);
  store.getState().setSelectedSessionId('session-under-review');
  store.getState().setSearchTerm('timeout');
  store.getState().setActionTab('interventions');
  store.getState().setAnalysisTab('usage');
  store.getState().setPromptTab('analysis');
  for (const view of ['action', 'analysis', 'prompt', 'sessions']) {
    store.getState().setView(view);
    const state = store.getState();
    assert.equal(state.view, view);
    assert.equal(state.actionTab, 'interventions');
    assert.equal(state.analysisTab, 'usage');
    assert.equal(state.promptTab, 'analysis');
    assert.equal(state.selectedSessionId, 'session-under-review');
    assert.equal(state.searchTerm, 'timeout');
  }
});

test('reference compatibility lands on sessions and requests the secondary reference entry', (t) => {
  const store = loadStore(t);
  store.getState().setView('frameworks');
  assert.equal(store.getState().view, 'sessions');
  assert.equal(store.getState().legacyView, 'frameworks');
  store.getState().setView('sessions');
  assert.equal(store.getState().legacyView, null);
});

test('jumping to message evidence always returns to the session message view', (t) => {
  const store = loadStore(t);
  store.getState().setActionTab('interventions');
  store.getState().setSessionView('trace');
  store.getState().requestScrollToMessage('supporting-message');
  assert.equal(store.getState().view, 'sessions');
  assert.equal(store.getState().sessionView, 'messages');
  assert.equal(store.getState().pendingScrollMsgId, 'supporting-message');
});

test('Work Item context is scoped to the session Tasks tab', (t) => {
  const store = loadStore(t);
  store.getState().setSelectedWorkItemId('work-item-1');
  assert.equal(store.getState().selectedWorkItemId, 'work-item-1');
  store.getState().setSelectedSessionId('session-1');
  assert.equal(store.getState().selectedWorkItemId, null);
  store.getState().setSelectedWorkItemId('work-item-2');
  store.getState().setView('attention');
  assert.equal(store.getState().view, 'action');
  assert.equal(store.getState().actionTab, 'attention');
  assert.equal(store.getState().selectedWorkItemId, null);
});

test('navigation changes never enable voice or automatic reading', (t) => {
  const store = loadStore(t);
  for (const view of ['action', 'analysis', 'prompt', 'attention', 'triage', 'usage', 'library', 'frameworks']) {
    store.getState().setView(view);
    assert.equal(store.getState().voiceEnabled, false);
    assert.equal(store.getState().voiceAuto, false);
  }
});
