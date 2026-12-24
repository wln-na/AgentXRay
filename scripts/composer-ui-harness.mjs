// Run: node scripts/composer-ui-harness.mjs. Synthetic data only, loopback port 5184.
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from '../frontend/node_modules/esbuild/lib/main.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = path.join(root, 'test/fixtures/session-composer');
const runtime = path.join(root, 'test/fixtures/session-reader/runtime.ts');
const bundle = await build({
  absWorkingDir: path.join(root, 'frontend'),
  entryPoints: [path.join(fixture, 'harness.tsx')],
  bundle: true,
  write: false,
  format: 'esm',
  jsx: 'automatic',
  nodePaths: [path.join(root, 'frontend/node_modules')],
  alias: { '@': path.join(root, 'frontend/src') },
  define: { 'import.meta.env.VITE_DEMO': '"0"' },
  plugins: [
    {
      name: 'reader-fixture',
      setup(builder) {
        builder.onResolve(
          {
            filter:
              /(?:queries|childAgents|useSessionSse|usePlatformProbe|SessionSummary|SessionHeader|TaskPanel|TraceView|ChildAgentsSection)$/,
          },
          (args) => {
            if (args.importer.endsWith('SessionsView.tsx')) return { path: runtime };
          }
        );
        builder.onResolve({ filter: /^@\/api\/client$/ }, (args) => {
          if (args.importer.endsWith('SessionsView.tsx')) return { path: runtime };
          if (args.importer.endsWith('SessionComposer.tsx') || args.importer.endsWith('composerState.ts'))
            return { path: path.join(fixture, 'api.ts') };
        });
      },
    },
  ],
});
const assets = await fs.readdir(path.join(root, 'frontend/dist/assets'));
const css = await fs.readFile(
  path.join(
    root,
    'frontend/dist/assets',
    assets.find((name) => name.endsWith('.css'))
  )
);
const html =
  '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script type="module" src="/harness.js"></script></body></html>';
http
  .createServer((req, res) => {
    if (req.url === '/narrow.html') {
      res.setHeader('Content-Type', 'text/html');
      res.end(
        '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><iframe title="390px 会话验证" src="/" style="width:390px;height:844px;border:0"></iframe></body></html>'
      );
    } else if (req.url === '/harness.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(bundle.outputFiles[0].text);
    } else if (req.url === '/style.css') {
      res.setHeader('Content-Type', 'text/css');
      res.end(css);
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end(html);
    }
  })
  .listen(5184, '127.0.0.1', () => console.log('Composer UI fixture: http://127.0.0.1:5184'));
