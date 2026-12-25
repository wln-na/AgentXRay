const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { getJson, sendJson, startServer } = require('./helpers');
const { libraryFilePath, installedFilePath, parseInstallTargets, serializeLibraryFile } = require('../lib/library');

test('prompt file helpers accept one validated name and an explicit target', () => {
  for (const name of ['..', 'a/b', 'a\\b', 'UPPER', 'a'.repeat(65), ['valid']]) {
    assert.throws(() => libraryFilePath(name));
    assert.throws(() => installedFilePath('codex', name));
  }
  for (const target of ['constructor', 'unknown', ['codex']]) {
    assert.throws(() => installedFilePath(target, 'valid'));
    assert.equal(parseInstallTargets({ targets: [target] }), null);
  }
  assert.equal(path.basename(libraryFilePath('a'.repeat(64))), `${'a'.repeat(64)}.md`);
});

test('prompt serialization keeps interior whitespace and exactly one trailing newline', () => {
  const body = `first${'\n'.repeat(256)}last  `;
  const expected = serializeLibraryFile({}, body);
  assert.ok(expected.endsWith(`${body}\n`));
  assert.equal(serializeLibraryFile({}, body + '\n'.repeat(1000)), expected);
});

test('library and analysis reads ignore linked files and preserve regular files', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const dir = path.join(srv.home, '.agentxray');
  const other = path.join(srv.home, 'unrelated.json');
  await fs.writeFile(other, '{"private":true}');
  for (const subdir of ['library', 'analysis']) await fs.mkdir(path.join(dir, subdir), { recursive: true });
  await fs.symlink(other, path.join(dir, 'library', 'linked.md'));
  await fs.link(other, path.join(dir, 'library', 'another.md'));
  await fs.writeFile(path.join(dir, 'library', 'regular.md'), 'preserved');
  await fs.symlink(other, path.join(dir, 'analysis', 'codex.json'));
  await fs.writeFile(path.join(dir, 'analysis', 'omp.json'), '{"platform":"omp"}');
  const cached = '/api/prompts/analyze?cached=1&platform=';
  assert.equal((await fetch(`${srv.base + cached}codex`)).status, 204);
  assert.equal((await getJson(srv.base, `${cached}omp`)).platform, 'omp');
  const { prompts } = await getJson(srv.base, '/api/library');
  assert.deepEqual(
    prompts.map((p) => p.name),
    ['regular']
  );
  await sendJson(srv.base, 'DELETE', '/api/library/another', undefined, 404);
  await sendJson(srv.base, 'PUT', '/api/library/linked', { content: 'change' }, 404);
  await sendJson(srv.base, 'POST', '/api/library/linked/install', { targets: ['codex'] }, 404);
  assert.equal(await fs.readFile(other, 'utf8'), '{"private":true}');
});

test('install refuses redirected destinations and rename cannot overwrite existing files', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const other = path.join(srv.home, 'other');
  const target = path.join(srv.home, '.codex', 'prompts');
  await fs.mkdir(other);
  await fs.mkdir(target, { recursive: true });
  await fs.symlink(other, path.join(srv.home, '.claude', 'commands'), 'dir');
  const outside = path.join(other, 'original.md');
  await fs.writeFile(outside, 'keep');
  await fs.symlink(outside, path.join(target, 'original.md'));
  const api = '/api/library';
  for (const name of ['original', 'taken']) await sendJson(srv.base, 'POST', api, { name, content: name }, 201);
  for (const key of ['claude', 'codex']) {
    await sendJson(srv.base, 'POST', `${api}/original/install`, { targets: [key] }, 409);
  }
  assert.equal(await fs.readFile(outside, 'utf8'), 'keep');
  await sendJson(srv.base, 'PUT', `${api}/original`, { newName: 'taken' }, 409);
  const result = await sendJson(srv.base, 'PUT', `${api}/original`, { newName: 'renamed' });
  assert.equal(result.prompt.name, 'renamed');
  assert.equal(result.prompt.content, 'original\n');
  assert.equal((await fs.lstat(path.join(target, 'original.md'))).isSymbolicLink(), true);
  assert.equal(await fs.readFile(outside, 'utf8'), 'keep');
});

test('renaming an installed prompt preserves a conflicting command and refreshes valid copies', async (t) => {
  const srv = await startServer();
  t.after(() => srv.stop());
  const target = path.join(srv.home, '.codex', 'prompts');
  const body = `first${'\n'.repeat(50000)}last  `;
  await sendJson(srv.base, 'POST', '/api/library', { name: 'one', content: body }, 201);
  await sendJson(srv.base, 'POST', '/api/library/one/install', { targets: ['codex'] });
  await fs.writeFile(path.join(target, 'taken.md'), 'existing');
  await sendJson(srv.base, 'PUT', '/api/library/one', { newName: 'taken' }, 409);
  assert.equal(await fs.readFile(path.join(target, 'taken.md'), 'utf8'), 'existing');
  assert.ok((await fs.readFile(path.join(target, 'one.md'), 'utf8')).endsWith(`${body}\n`));
  const result = await sendJson(srv.base, 'PUT', '/api/library/one', { newName: 'two', content: 'updated' });
  assert.equal(result.prompt.installed.codex, true);
  assert.deepEqual(
    (await getJson(srv.base, '/api/library')).prompts.map((p) => p.name),
    ['two']
  );
  await assert.rejects(fs.stat(path.join(target, 'one.md')), { code: 'ENOENT' });
  assert.ok((await fs.readFile(path.join(target, 'two.md'), 'utf8')).endsWith('updated\n'));
});
