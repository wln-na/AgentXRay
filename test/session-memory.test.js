const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createSessionMemoryService, sourceSnapshot, redactSecrets } = require('../lib/session-memory');

async function setup(t, options = {}) {
  const home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'axr-memory-service-')));
  const project = path.join(home, 'project');
  await fsp.mkdir(project);
  t.after(() => fsp.rm(home, { recursive: true, force: true }));
  const target = { platform: 'codex', session_id: 's1', agent: null };
  const payload = {
    session: { cwd: project },
    messages: [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: '约定使用游标分页，默认每页 60 条。' }] },
      {
        id: 'a1',
        role: 'assistant',
        turnId: 'turn1',
        content: [{ type: 'text', text: '已确认默认每页 60 条，采用游标分页。' }],
      },
    ],
  };
  const calls = [];
  const model = async (prompt) => {
    calls.push(prompt);
    return JSON.stringify({
      candidates: [
        {
          title: '分页',
          content: '默认每页 60 条，采用游标分页。',
          evidence: [{ message_id: '1:a1', quote: '默认每页 60 条，采用游标分页。' }],
        },
      ],
    });
  };
  const service = createSessionMemoryService({ home, runLlm: model, ...options });
  const readPayload = async () => payload;
  const preview = () => service.preview({ target, readPayload });
  const inputFor = (p) => ({
    preview_id: p.preview_id,
    confirmed: true,
    session_finished: true,
    candidates: p.candidates.map(({ id, title, content }) => ({ id, title, content })),
  });
  return { home, project, target, payload, calls, service, readPayload, preview, inputFor };
}

test('preview is read-only; final edits are persisted before archive runs', async (t) => {
  const f = await setup(t);
  const p = await f.preview();
  await assert.rejects(fsp.access(p.memory_root), { code: 'ENOENT' });
  const input = f.inputFor(p);
  input.candidates[0].content = '项目约定使用游标分页，每页 60 条。';
  let archived = 0;
  const result = await f.service.commit({
    ...f,
    input,
    archive: async () => {
      archived++;
      const files = await fsp.readdir(path.join(p.memory_root, 'notes'));
      assert.match(await fsp.readFile(path.join(p.memory_root, 'notes', files[0]), 'utf8'), /项目约定使用游标分页/);
      await fsp.access(path.join(p.memory_root, 'processed.json'));
      return { lifecycle: 'archived' };
    },
  });
  assert.equal(archived, 1);
  assert.equal(result.session.lifecycle, 'archived');
});

test('confirmation, target binding, expiry, and fresh source protect archive', async (t) => {
  let now = Date.now();
  const f = await setup(t, { clock: () => now });
  const p = await f.preview();
  let archived = 0;
  const args = { ...f, input: f.inputFor(p), archive: async () => archived++ };
  await assert.rejects(f.service.commit({ ...args, input: { ...args.input, confirmed: false } }), /确认/);
  await assert.rejects(f.service.commit({ ...args, target: { ...f.target, session_id: 'wrong' } }), /目标/);
  f.payload.messages.push({ id: 'new', role: 'user', content: [{ type: 'text', text: '还有任务' }] });
  await assert.rejects(f.service.commit(args), /变化/);
  f.payload.messages.pop();
  now += 16 * 60_000;
  await assert.rejects(f.service.commit(args), /失效/);
  assert.equal(archived, 0);
});

test('source context and credentials are excluded; invented evidence fails closed', async (t) => {
  const f = await setup(t);
  f.payload.messages.unshift({
    role: 'user',
    details: { sourceKind: 'agents-md' },
    content: [{ type: 'text', text: 'INJECTED_MUST_NOT_LEAK' }],
  });
  f.payload.messages.push({
    id: 'secret',
    role: 'user',
    content: [{ type: 'text', text: 'password=fixture-memory-secret' }],
  });
  const invalid = createSessionMemoryService({
    home: f.home,
    runLlm: async (prompt) => {
      assert.doesNotMatch(prompt, /INJECTED_MUST_NOT_LEAK|fixture-memory-secret/);
      return JSON.stringify({
        candidates: [
          { title: '虚构', content: '虚构内容', evidence: [{ message_id: 'missing', quote: '不存在的原文证据内容' }] },
        ],
      });
    },
  });
  await assert.rejects(invalid.preview(f), /原文不一致/);
  const raw = 'Bearer abcdefgh123456 password=hello123 api_key="token123"';
  assert.doesNotMatch(redactSecrets(raw), /abcdefgh123456|hello123|token123/);
});

test('saving failure never invokes archive; archive retry preserves one receipt and note', async (t) => {
  const failed = await setup(t, {
    persist: async () => {
      throw new Error('disk full');
    },
  });
  const a = await failed.preview();
  let archived = 0;
  await assert.rejects(
    failed.service.commit({ ...failed, input: failed.inputFor(a), archive: async () => archived++ }),
    /disk full/
  );
  assert.equal(archived, 0);
  const f = await setup(t);
  const p = await f.preview();
  const input = f.inputFor(p);
  await assert.rejects(
    f.service.commit({
      ...f,
      input,
      archive: async () => {
        throw new Error('transport failed');
      },
    }),
    { code: 'memory_saved_archive_failed' }
  );
  const result = await f.service.commit({ ...f, input, archive: async () => ({ lifecycle: 'archived' }) });
  assert.equal(result.memory.notes.length, 1);
  const processed = JSON.parse(await fsp.readFile(path.join(p.memory_root, 'processed.json')));
  assert.equal(processed.entries.length, 1);
  assert.equal(f.calls.length, 1);
  // A fresh service can resume after restart without another model invocation.
  const restored = createSessionMemoryService({
    home: f.home,
    runLlm: async () => {
      throw new Error('must reuse receipt');
    },
  });
  const restoredPreview = await restored.preview(f);
  assert.equal(restoredPreview.already_saved, true);
});

test('empty selection records review and rejects edits that inject credentials', async (t) => {
  const f = await setup(t);
  const p = await f.preview();
  const input = f.inputFor(p);
  input.candidates[0].content = 'password=fixture-not-saved';
  await assert.rejects(f.service.commit({ ...f, input, archive: async () => assert.fail('no archive') }), /密钥/);
  const result = await f.service.commit({
    ...f,
    input: { ...input, candidates: [] },
    archive: async () => ({ lifecycle: 'archived' }),
  });
  assert.equal(result.memory.result, 'reviewed_empty');
});

test('running sessions reject extraction and snapshot budgets are explicit', async (t) => {
  const f = await setup(t);
  f.payload.session.status = 'working';
  await assert.rejects(f.preview(), /仍在执行/);
  const snapshot = sourceSnapshot({
    session: {},
    messages: Array.from({ length: 300 }, (_, i) => ({
      id: String(i),
      role: 'assistant',
      content: [{ type: 'text', text: 'x'.repeat(5000) }],
    })),
  });
  assert.equal(snapshot.coverage.partial, true);
  assert.equal(
    snapshot.messages.reduce((sum, m) => sum + m.text.length, 0),
    60_000
  );
  assert.equal(snapshot.messages.at(-1).id, '299:299');
});

test('missing saved evidence prevents archive retry and saved content cannot silently change', async (t) => {
  const f = await setup(t);
  const p = await f.preview();
  const input = f.inputFor(p);
  await assert.rejects(
    f.service.commit({
      ...f,
      input,
      archive: async () => {
        throw new Error('failed');
      },
    }),
    /记忆已保存/
  );
  const edited = structuredClone(input);
  edited.candidates[0].content = '不应在重试时偷偷替换已经保存的内容。';
  await assert.rejects(
    f.service.commit({ ...f, input: edited, archive: async () => assert.fail('no archive') }),
    /不能修改/
  );
  const refs = await fsp.readdir(path.join(p.memory_root, 'refs'));
  await fsp.unlink(path.join(p.memory_root, 'refs', refs[0]));
  await assert.rejects(f.service.commit({ ...f, input, archive: async () => assert.fail('no archive') }), /缺失/);
});

test('distinct previews for the same target cannot archive concurrently', async (t) => {
  const f = await setup(t);
  const a = await f.preview();
  const b = await f.preview();
  let continueArchive;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const committing = f.service.commit({
    ...f,
    input: f.inputFor(a),
    archive: async () => {
      entered();
      await new Promise((resolve) => {
        continueArchive = resolve;
      });
      return { lifecycle: 'archived' };
    },
  });
  await started;
  await assert.rejects(
    f.service.commit({ ...f, input: f.inputFor(b), archive: async () => assert.fail('no archive') }),
    /正在保存或归档/
  );
  continueArchive();
  await committing;
});
