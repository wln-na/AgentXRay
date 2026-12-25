const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { before, describe, it } = require('node:test');
const { build } = require('../frontend/node_modules/esbuild');

const frontend = path.resolve(__dirname, '../frontend');
let ui;

before(async () => {
  const compiled = await build({
    absWorkingDir: frontend,
    stdin: {
      contents: `
        import { createElement } from 'react';
        import { renderToStaticMarkup } from 'react-dom/server';
        import { WorkPageNavigation } from './src/components/WorkPageNavigation';
        export { setFixture } from 'nav-fixture';
        export const render = () => renderToStaticMarkup(createElement(WorkPageNavigation));
      `,
      resolveDir: frontend,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    jsx: 'automatic',
    plugins: [
      {
        name: 'navigation-fixture',
        setup(builder) {
          builder.onResolve({ filter: /^(nav-fixture|@\/store)$/ }, () => ({
            path: 'nav',
            namespace: 'fixture',
          }));
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
            contents: `
              let fixture = { view: 'sessions' };
              export const setFixture = next => { fixture = next; };
              export const useAppStore = select => select({ ...fixture, setView: () => {} });
            `,
            loader: 'js',
          }));
        },
      },
    ],
  });
  const filename = path.join(frontend, 'product-navigation-ui-test.cjs');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(frontend);
  loaded._compile(compiled.outputFiles[0].text, filename);
  ui = loaded.exports;
});

describe('compact product navigation', () => {
  it('keeps the current page in one compact topbar trigger', () => {
    ui.setFixture({ view: 'analysis' });
    const html = ui.render();
    assert.match(html, /data-testid="work-page-navigation"/);
    assert.match(html, /aria-label="打开产品导航"/);
    assert.match(html, />分析</);
    assert.match(html, /aria-haspopup="menu"/);
    assert.match(html, /aria-expanded="false"/);
    assert.doesNotMatch(html, /aria-label="工作页面导航"/);
  });

  it('retains all global destinations in the menu implementation', () => {
    const source = require('node:fs').readFileSync(
      path.join(frontend, 'src/components/WorkPageNavigation.tsx'),
      'utf8'
    );
    for (const label of ['会话', '待办', '分析', 'Prompt']) assert.match(source, new RegExp(label));
    assert.match(source, /document\.addEventListener\('pointerdown'/);
    assert.match(source, /event\.key === 'Escape'/);
  });
});
