const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { resolveMemoryRoot, saveMemory, findSavedMemory } = require('../lib/session-memory-store');

async function fixture(t) {
  const home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-memory-')));
  const project = path.join(home, 'project');
  await fsp.mkdir(path.join(project, '.git'), { recursive: true });
  await fsp.mkdir(path.join(project, 'src'));
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  return { home, project, memoryRoot: path.join(project, 'memory') };
}

const target = { platform: 'codex', agent: null, session_id: 'thread-1' };
const candidate = {
  title: '分页约定',
  content: '会话消息使用游标分页，默认每页 60 条。',
  evidence: [{ message_id: 'm1', turn_id: 't1', role: 'assistant', quote: '默认每页 60 条' }],
};

test('memory root follows target repository, supports worktrees, and never defaults to server cwd', async (t) => {
  const f = await fixture(t);
  assert.equal(await resolveMemoryRoot({ session: { cwd: path.join(f.project, 'src') } }, f), f.memoryRoot);
  await fsp.rm(path.join(f.project, '.git'), { recursive: true });
  await fsp.writeFile(path.join(f.project, '.git'), 'gitdir: /unused/worktree');
  assert.equal(await resolveMemoryRoot({ session: { cwd: path.join(f.project, 'src') } }, f), f.memoryRoot);
  await assert.rejects(resolveMemoryRoot({ session: {} }, f), /目录/);
  await assert.rejects(resolveMemoryRoot({ session: { cwd: f.home } }, f), /目录/);
  await assert.rejects(resolveMemoryRoot({ session: { cwd: '/etc' } }, f), /范围/);
});

test('quoted memory preserves old index and receipts; retries do not duplicate entries', async (t) => {
  const f = await fixture(t);
  await fsp.mkdir(f.memoryRoot);
  await fsp.writeFile(path.join(f.memoryRoot, 'MEMORY.md'), '# Memory Index\n\n- old entry\n');
  await fsp.writeFile(
    path.join(f.memoryRoot, 'processed.json'),
    JSON.stringify({ schema_version: 1, entries: [{ old: true }] })
  );
  const input = { ...f, target, revision: 'rev1', turnId: 't1', candidates: [candidate] };
  const saved = await saveMemory(input);
  assert.equal(saved.notes.length, 1);
  assert.equal(saved.refs.length, 1);
  const evidence = await fsp.readFile(path.join(f.memoryRoot, saved.refs[0]), 'utf8');
  assert.match(evidence, /source_thread: "thread-1"/);
  assert.match(evidence, /source_revision: "rev1"/);
  assert.match(evidence, /默认每页 60 条/);
  assert.match(await fsp.readFile(path.join(f.memoryRoot, saved.notes[0]), 'utf8'), /session_reported/);
  assert.deepEqual(await saveMemory(input), saved);
  assert.deepEqual(await findSavedMemory(f.memoryRoot, target, 'rev1'), saved);
  const processed = JSON.parse(await fsp.readFile(path.join(f.memoryRoot, 'processed.json'), 'utf8'));
  assert.equal(processed.entries.length, 2);
  assert.equal(processed.entries[0].old, true);
  assert.match(await fsp.readFile(path.join(f.memoryRoot, 'MEMORY.md'), 'utf8'), /old entry/);
});

test('same conclusion in another revision reuses note and adds bounded new evidence', async (t) => {
  const f = await fixture(t);
  const a = await saveMemory({ ...f, target, revision: 'r1', candidates: [candidate] });
  const b = await saveMemory({ ...f, target, revision: 'r2', candidates: [candidate] });
  assert.deepEqual(a.notes, b.notes);
  assert.notDeepEqual(a.refs, b.refs);
  assert.equal((await fsp.readdir(path.join(f.memoryRoot, 'notes'))).length, 1);
});

test('empty review is explicit and saved without fabricated notes', async (t) => {
  const f = await fixture(t);
  const saved = await saveMemory({ ...f, target, revision: 'empty', candidates: [] });
  assert.equal(saved.result, 'reviewed_empty');
  assert.deepEqual(saved.notes, []);
  assert.deepEqual(saved.refs, []);
});

test('symbolic links, invalid existing state, and a concurrent writer block persistence', async (t) => {
  const f = await fixture(t);
  const outside = path.join(f.home, 'other');
  await fsp.mkdir(outside);
  await fsp.symlink(outside, f.memoryRoot);
  await assert.rejects(saveMemory({ ...f, target, revision: 'r1', candidates: [candidate] }), /符号链接/);
  await fsp.unlink(f.memoryRoot);
  await fsp.mkdir(f.memoryRoot);
  await fsp.writeFile(path.join(f.memoryRoot, 'processed.json'), '{broken');
  await assert.rejects(saveMemory({ ...f, target, revision: 'r1', candidates: [candidate] }), /processed/);
  await fsp.unlink(path.join(f.memoryRoot, 'processed.json'));
  await fsp.writeFile(path.join(f.memoryRoot, '.agentxray.lock'), 'other writer');
  await assert.rejects(saveMemory({ ...f, target, revision: 'r1', candidates: [candidate] }), /锁/);
});

test('caught write failure rolls back all previously replaced memory files', async (t) => {
  const f = await fixture(t);
  await fsp.mkdir(f.memoryRoot);
  const index = path.join(f.memoryRoot, 'MEMORY.md');
  await fsp.writeFile(index, '# Existing\n');
  await assert.rejects(
    saveMemory({
      ...f,
      target,
      revision: 'r1',
      candidates: [candidate],
      beforeWrite(file) {
        if (file.endsWith('processed.json')) throw new Error('disk full');
      },
    }),
    /disk full/
  );
  assert.equal(await fsp.readFile(index, 'utf8'), '# Existing\n');
  assert.deepEqual(await fsp.readdir(path.join(f.memoryRoot, 'notes')), []);
  assert.deepEqual(await fsp.readdir(path.join(f.memoryRoot, 'refs')), []);
  await assert.rejects(fsp.access(path.join(f.memoryRoot, 'processed.json')), { code: 'ENOENT' });
});

test('existing topics participate in deduplication and index limits fail before writing', async (t) => {
  const f = await fixture(t);
  await fsp.mkdir(path.join(f.memoryRoot, 'topics'), { recursive: true });
  await fsp.writeFile(path.join(f.memoryRoot, 'topics', 'pagination.md'), `# Existing\n\n${candidate.content}\n`);
  const result = await saveMemory({ ...f, target, revision: 'existing', candidates: [candidate] });
  assert.deepEqual(result.notes, ['topics/pagination.md']);
  await assert.rejects(fsp.access(path.join(f.memoryRoot, 'notes')), { code: 'ENOENT' });
  const index = `${Array.from({ length: 200 }, (_, i) => `- entry ${i}`).join('\n')}\n`;
  await fsp.writeFile(path.join(f.memoryRoot, 'MEMORY.md'), index);
  await assert.rejects(saveMemory({ ...f, target, revision: 'over-limit', candidates: [candidate] }), /200 行/);
  assert.equal(await fsp.readFile(path.join(f.memoryRoot, 'MEMORY.md'), 'utf8'), index);
});

test('subdirectory and file symlinks cannot redirect memory writes', async (t) => {
  const f = await fixture(t);
  const other = path.join(f.home, 'other');
  await fsp.mkdir(other);
  await fsp.mkdir(f.memoryRoot);
  await fsp.symlink(other, path.join(f.memoryRoot, 'notes'));
  await assert.rejects(saveMemory({ ...f, target, revision: 'subdir', candidates: [candidate] }), /符号链接/);
  await fsp.unlink(path.join(f.memoryRoot, 'notes'));
  const sentinel = path.join(other, 'sentinel.md');
  await fsp.writeFile(sentinel, 'keep');
  await fsp.symlink(sentinel, path.join(f.memoryRoot, 'MEMORY.md'));
  await assert.rejects(saveMemory({ ...f, target, revision: 'file', candidates: [candidate] }), /符号链接/);
  assert.equal(await fsp.readFile(sentinel, 'utf8'), 'keep');
});

test('deduplication never matches a contradictory substring or overwrites an edited note', async (t) => {
  const f = await fixture(t);
  await fsp.mkdir(path.join(f.memoryRoot, 'topics'), { recursive: true });
  await fsp.writeFile(path.join(f.memoryRoot, 'topics', 'old.md'), `注意：不要采用以下约定：${candidate.content}\n`);
  const first = await saveMemory({ ...f, target, revision: 'first', candidates: [candidate] });
  assert.match(first.notes[0], /^notes\//);
  const note = path.join(f.memoryRoot, first.notes[0]);
  await fsp.writeFile(note, '# 用户修订\n\n改为每页 100 条。\n');
  await assert.rejects(saveMemory({ ...f, target, revision: 'second', candidates: [candidate] }), /冲突/);
  assert.match(await fsp.readFile(note, 'utf8'), /每页 100 条/);
});
