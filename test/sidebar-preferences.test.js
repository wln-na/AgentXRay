const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { buildSync } = require('../frontend/node_modules/esbuild');
const result = buildSync({
  entryPoints: ['frontend/src/lib/sidebarPreferences.ts'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
});
const loaded = new Module(__filename, module);
loaded._compile(result.outputFiles[0].text, __filename);
const { loadSidebarCollapsed, saveSidebarCollapsed } = loaded.exports;

test('sidebar settings and refresh use independent buttons', () => {
  const source = require('node:fs').readFileSync('frontend/src/components/Sidebar.tsx', 'utf8');
  const footer = source.slice(source.indexOf('app-sidebar-settings'), source.indexOf('</aside>'));
  const buttons = footer.match(/<Button\b[\s\S]*?<\/Button>/g);
  assert.equal(buttons.length, 2);
  assert.match(buttons[0], /aria-expanded=\{refreshOpen\}[\s\S]*setRefreshOpen[\s\S]*实时更新/);
  assert.match(buttons[1], /aria-haspopup="dialog"[\s\S]*setSettingsOpen\(true\)[\s\S]*<Settings/);
  assert.doesNotMatch(buttons[1], /setRefreshOpen/);
  assert.doesNotMatch(footer, /<summary/);
});

test('sidebar collapse preference survives restoration and storage failures', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const saved = new Map();
  try {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key) => saved.get(key),
        setItem: (key, value) => saved.set(key, value),
      },
    });
    assert.equal(loadSidebarCollapsed(), false);
    saveSidebarCollapsed(true);
    assert.equal(loadSidebarCollapsed(), true);
    saveSidebarCollapsed(false);
    assert.equal(loadSidebarCollapsed(), false);
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('blocked');
      },
    });
    assert.equal(loadSidebarCollapsed(), false);
    assert.doesNotThrow(() => saveSidebarCollapsed(true));
  } finally {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else delete globalThis.localStorage;
  }
});
