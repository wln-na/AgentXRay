#!/usr/bin/env node

// Generates public/js/pure.js from frontend/src/lib/{pure,markdown}.ts so the
// pure helpers and the markdown/escape pipeline have exactly one definition
// site (the TypeScript sources). The React app imports the TS sources directly;
// the generated bundle is the test-facing artifact — `node --test` require()s it
// (see test/unit.test.js, test/context-versions.test.js). No browser UI loads it
// since the legacy vanilla UI was retired.
//
// Run automatically as part of `npm run build:ui`; run directly with
// `node scripts/build-legacy-pure.mjs` (npm run build:pure) after editing the TS sources.

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// esbuild is a transitive dependency of vite inside frontend/. Resolve it from
// there instead of hardcoding node_modules layout, which breaks when hoisting changes.
const frontendRequire = createRequire(path.join(root, 'frontend', 'package.json'));
const { buildSync } = frontendRequire('esbuild');
const entry = path.join(root, 'frontend', 'src', 'lib', 'legacy-pure.ts');
const outfile = path.join(root, 'public', 'js', 'pure.js');

const result = buildSync({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  outfile,
  // Resolve the same locked dependency as the app. Do not vendor a second
  // copy of the parser (including its unused HTML rules) into our test bundle.
  external: ['markdown-it'],
  banner: { js: '(function (require) {' },
  footer: { js: "})(require('node:module').createRequire(require.resolve('../../frontend/package.json')));" },
  target: 'es2021',
  charset: 'utf8',
  alias: { '@': path.join(root, 'frontend', 'src') },
});

const banner = `// GENERATED FILE — do not edit.
// Source of truth: frontend/src/lib/pure.ts + frontend/src/lib/markdown.ts.
// Regenerate with \`node scripts/build-legacy-pure.mjs\` (also runs in build:ui).
// Node tests load the Markdown parser from the installed frontend dependencies.
`;

writeFileSync(outfile, banner + result.outputFiles[0].text);
console.log(`wrote ${path.relative(root, outfile)}`);
