const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'axr-compose-')));
process.env.HOME = home;
process.env.CODEX_STATE_DB = path.join(home, 'absent.sqlite');
process.env.AGENTXRAY_SESSION_LIFECYCLE_FILE = path.join(home, 'lifecycle.json');
const { ComposeStore, createSessionComposeService, nativeExecutableAvailable } = require('../lib/session-compose');
const { PLATFORMS } = require('../lib/platforms');
const { sendViaSession } = require('../lib/session-transport');
const { archiveSession, deleteSession, getStoredSessionLifecycle } = require('../lib/session-lifecycle');
const mountSessionRoutes = require('../lib/routes/sessions');

test.after(() => fsp.rm(home, { recursive: true, force: true }));

function codexRecords(id, cwd, prompt = 'Original question', complete = true) {
  return [
    { type: 'session_meta', payload: { id, cwd } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: prompt } },
    {
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Working' }],
      },
    },
    ...(complete ? [{ type: 'event_msg', payload: { type: 'task_complete', turn_id: prompt } }] : []),
  ];
}

async function fixture(t, { platform = 'codex', complete = true, run, available = true } = {}) {
  const root = await fsp.mkdtemp(path.join(home, 'case-'));
  const dir = path.join(root, 'logs');
  const cwd = path.join(root, 'project');
  const id = '01900000-0000-7000-8000-000000000099';
  await fsp.mkdir(dir);
  await fsp.mkdir(cwd);
  const file = path.join(dir, `${id}.jsonl`);
  const write = async (records) => fsp.writeFile(file, `${records.map((item) => JSON.stringify(item)).join('\n')}\n`);
  const append = async (records) => fsp.appendFile(file, `${records.map((item) => JSON.stringify(item)).join('\n')}\n`);
  const claudeRecords = (prompt, end = true) => [
    { type: 'user', sessionId: id, cwd, message: { role: 'user', content: prompt } },
    {
      type: 'assistant',
      sessionId: id,
      cwd,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Reply' }],
        stop_reason: end ? 'end_turn' : 'tool_use',
      },
    },
  ];
  await write(
    platform === 'codex'
      ? codexRecords(id, cwd, 'Original question', complete)
      : claudeRecords('Original question', complete)
  );
  const calls = [];
  const resolutions = [];
  const adapter = PLATFORMS[platform];
  const platforms = {
    ...PLATFORMS,
    [platform]: {
      ...adapter,
      defaultDir: () => dir,
      // Use the real parser while retaining a deterministic registry lookup.
      getSession: async (resolvedDir, sessionId) => {
        resolutions.push({ dir: resolvedDir, id: sessionId });
        if (sessionId !== id) return null;
        return adapter.parse(path.join(resolvedDir, `${sessionId}.jsonl`));
      },
    },
  };
  const storeFile = path.join(root, 'receipts.json');
  const lifecycleFile = path.join(root, 'lifecycle.json');
  const options = {
    platforms,
    executableAvailable: async () => available,
    codexAppServerReady: async () => available,
    readLifecycle: (target) => getStoredSessionLifecycle(target, { filePath: lifecycleFile }),
    transport: async (payload) => {
      if (payload.platform === 'codex') {
        calls.push({ payload, method: 'codex-app-server' });
        if (run) await run('codex-app-server', [payload.prompt], { cwd: payload.cwd });
        return {
          ok: true,
          accepted: true,
          started: true,
          receipt_id: `agentxray-app-server-${payload.request_id}`,
        };
      }
      return sendViaSession(payload, {
        run: async (...args) => {
          calls.push({ payload, args });
          return run?.(...args);
        },
      });
    },
  };
  let store = new ComposeStore(storeFile);
  const service = createSessionComposeService({ ...options, store });
  const app = express();
  app.use(express.json());
  mountSessionRoutes(app, { sessionComposeService: service });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = (query = {}, sessionId = id) =>
    `${base}/api/sessions/${sessionId}/compose?${new URLSearchParams({ platform, ...query })}`;
  const get = async (query = {}, headers = {}, sessionId = id) => {
    const res = await fetch(route(query, sessionId), { headers });
    return { status: res.status, body: await res.json(), headers: res.headers };
  };
  const post = async (body = {}, query = {}, headers = {}, sessionId = id) => {
    const res = await fetch(route(query, sessionId), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ platform, prompt: 'Continue', request_id: 'request-1', ...body }),
    });
    return { status: res.status, body: await res.json() };
  };
  return {
    id,
    root,
    dir,
    cwd,
    file,
    platform,
    calls,
    resolutions,
    options,
    get,
    post,
    write,
    append,
    claudeRecords,
    storeFile,
    restart: () => {
      store = new ComposeStore(storeFile);
      Object.assign(service, createSessionComposeService({ ...options, store }));
    },
    transition: (action) =>
      (action === 'archive' ? archiveSession : deleteSession)({ platform, sessionId: id }, { filePath: lifecycleFile }),
  };
}

for (const platform of ['codex', 'claude-code']) {
  test(`${platform}: capability is side-effect free; sends exact prompt and registry cwd`, async (t) => {
    const f = await fixture(t, { platform });
    const capability = await f.get();
    assert.deepEqual(capability.body, { supported: true, busy: false });
    assert.equal(capability.headers.get('cache-control'), 'no-store');
    assert.equal(f.calls.length, 0);
    const prompt = '  Exact prompt\n\n$(never execute) `literal` 中文  \n';
    const result = await f.post({ prompt, cwd: '/untrusted/client' }, { dir: f.dir });
    assert.equal(result.status, 200);
    assert.equal(result.body.accepted, true);
    assert.equal(result.body.completed, undefined);
    assert.equal(f.calls[0].payload.prompt, prompt);
    assert.equal(f.calls[0].payload.cwd, f.cwd);
    assert.equal(f.calls[0].payload.session_id, f.id);
    if (platform === 'claude-code') {
      assert.equal(f.calls[0].args[2].cwd, f.cwd);
      assert.ok(f.calls[0].args[1].includes(prompt));
    }
    assert.ok(f.resolutions.every((item) => item.dir === f.dir && item.id === f.id));
    assert.deepEqual(await f.post({ prompt }, { dir: f.dir }), result);
    assert.equal(f.calls.length, 1);
    assert.equal((await f.get()).body.busy, true);
  });

  test(`${platform}: native turn markers block existing execution, terminal evidence releases it`, async (t) => {
    const f = await fixture(t, { platform, complete: false });
    assert.equal((await f.get()).body.busy, true);
    const rejected = await f.post();
    assert.equal(rejected.status, 409);
    assert.equal(rejected.body.code, 'session_busy');
    assert.equal(f.calls.length, 0);
    await f.append(
      platform === 'codex'
        ? [{ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'Original question' } }]
        : [{ type: 'assistant', sessionId: f.id, message: { stop_reason: 'end_turn' } }]
    );
    assert.equal((await f.get()).body.busy, false);
    assert.equal((await f.post()).body.accepted, true);
  });

  test(`${platform}: accepted is not completed; only a later matching prompt turn releases the lock`, async (t) => {
    const f = await fixture(t, { platform });
    await f.post();
    assert.equal((await f.post({ request_id: 'second' })).body.code, 'session_busy');
    const records = (prompt) =>
      platform === 'codex' ? codexRecords(f.id, f.cwd, prompt).slice(1) : f.claudeRecords(prompt);
    await f.append(records('Different input'));
    assert.equal((await f.get()).body.busy, true);
    await f.append(records('Continue'));
    assert.equal((await f.get()).body.busy, false);
    assert.equal((await f.post({ request_id: 'second' })).body.accepted, true);
    assert.equal(f.calls.length, 2);
  });
}

test('Claude Code local commands and exit output do not keep an idle session busy', async (t) => {
  const f = await fixture(t, { platform: 'claude-code' });
  await f.append([
    {
      type: 'user',
      sessionId: f.id,
      isMeta: true,
      message: {
        role: 'user',
        content: 'Caveat: The messages below were generated by local commands.',
      },
    },
    {
      type: 'user',
      sessionId: f.id,
      message: { role: 'user', content: '<command-name>/exit</command-name>' },
    },
    {
      type: 'user',
      sessionId: f.id,
      message: { role: 'user', content: '<local-command-stdout>Goodbye!</local-command-stdout>' },
    },
  ]);

  assert.deepEqual((await f.get()).body, { supported: true, busy: false });
  assert.equal((await f.post({ prompt: 'Continue after exit' })).body.accepted, true);

  await f.append([
    {
      type: 'user',
      sessionId: f.id,
      message: { role: 'user', content: 'Continue after exit' },
    },
  ]);
  assert.equal((await f.get()).body.busy, true);
  await f.append([
    {
      type: 'assistant',
      sessionId: f.id,
      message: { role: 'assistant', stop_reason: 'end_turn' },
    },
  ]);
  assert.equal((await f.get()).body.busy, false);
});

for (const platform of ['codex', 'claude-code']) {
  test(`${platform}: stale unfinished turns become sendable instead of permanently busy`, async (t) => {
    const f = await fixture(t, { platform, complete: false });
    const stale = new Date(Date.now() - 31 * 60 * 1000);
    await fsp.utimes(f.file, stale, stale);

    assert.deepEqual((await f.get()).body, { supported: true, busy: false });
    assert.equal((await f.post({ prompt: 'Resume the stale session' })).body.accepted, true);
  });
}

test('an accepted Codex request that never enters an interrupted transcript releases its lock', async (t) => {
  const f = await fixture(t, { platform: 'codex', complete: false });
  const stale = new Date(Date.now() - 31 * 60 * 1000);
  await fsp.utimes(f.file, stale, stale);

  assert.equal((await f.post({ prompt: 'Queued but not started' })).body.accepted, true);
  assert.equal((await f.get()).body.busy, true);

  const stored = new ComposeStore(f.storeFile);
  const record = [...stored.records.values()][0];
  record.createdAt = Date.now() - 6 * 60 * 1000;
  record.dispatchedAt = record.createdAt;
  stored.save();
  f.restart();

  assert.deepEqual((await f.get()).body, { supported: true, busy: false });
  assert.equal((await f.post({ prompt: 'Retry after stale acceptance', request_id: 'retry-1' })).body.accepted, true);
  assert.equal(f.calls.length, 2);
});

test('unsupported platforms and unavailable commands are truthful and never dispatch', async (t) => {
  const f = await fixture(t, { available: false });
  assert.equal((await f.get()).body.code, 'session_transport_unavailable');
  assert.equal((await f.post()).body.code, 'session_transport_unavailable');
  for (const platform of ['cursor', 'gemini', 'claude-desktop']) {
    const capability = await f.get({ platform });
    assert.equal(capability.body.supported, false);
    assert.equal(capability.body.code, 'platform_send_unsupported');
    assert.equal((await f.post({ platform }, { platform })).status, 501);
  }
  assert.equal(f.calls.length, 0);
});

test('missing sessions and malformed identities fail without dispatch', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.get({}, {}, 'missing')).body.supported, false);
  assert.equal((await f.post({}, {}, {}, 'missing')).status, 404);
  assert.equal((await f.get({ platform: '__proto__' })).status, 404);
  assert.equal((await f.post({ prompt: '   ' })).status, 400);
  assert.equal((await f.post({ prompt: 'bad\0prompt' })).status, 400);
  assert.equal((await f.post({ request_id: '' })).status, 400);
  assert.equal((await f.post({ platform: 'claude-code' })).status, 400);
  assert.equal(f.calls.length, 0);
});

test('origin guards protect GET and POST, and POST requires JSON', async (t) => {
  const f = await fixture(t);
  for (const headers of [{ origin: 'https://evil.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await f.get({}, headers)).status, 403);
    assert.equal((await f.post({}, {}, headers)).status, 403);
  }
  assert.equal((await f.post({}, {}, { 'content-type': 'text/plain' })).status, 415);
  assert.equal(f.calls.length, 0);
});

for (const action of ['archive', 'delete']) {
  test(`${action}: persisted lifecycle blocks sends even with a valid log`, async (t) => {
    const f = await fixture(t);
    await f.transition(action);
    assert.equal((await f.get()).body.supported, false);
    const result = await f.post();
    assert.equal(result.status, 409);
    assert.equal(result.body.code, action === 'archive' ? 'session_archived' : 'session_deleted');
    assert.equal(f.calls.length, 0);
  });
}

test('parallel requests share an in-flight reservation and GET receipt recovery', async (t) => {
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const running = new Promise((resolve) => {
    started = resolve;
  });
  const f = await fixture(t, {
    run: async () => {
      started();
      await waiting;
    },
  });
  const first = f.post();
  await running;
  try {
    assert.equal((await f.get()).body.busy, true);
    const status = await f.get({ request_id: 'request-1' });
    assert.equal(status.body.request.state, 'pending');
    assert.equal((await f.post()).body.code, 'send_in_progress');
    assert.equal((await f.post({ request_id: 'other' })).body.code, 'send_in_progress');
    assert.equal((await f.post({ prompt: 'Changed' })).body.code, 'request_id_conflict');
    assert.equal(f.calls.length, 1);
  } finally {
    release();
    await first;
  }
  assert.equal((await f.get({ request_id: 'request-1' })).body.request.state, 'accepted');
});

test('accepted receipts survive restart and lifecycle changes without resending', async (t) => {
  const f = await fixture(t);
  const result = await f.post();
  const disk = await fsp.readFile(f.storeFile, 'utf8');
  assert.ok(!disk.includes('Continue'));
  assert.equal((await fsp.stat(f.storeFile)).mode & 0o777, 0o600);
  f.restart();
  assert.deepEqual(await f.post(), result);
  assert.equal((await f.post({ prompt: 'Continue ' })).body.code, 'request_id_conflict');
  await f.transition('delete');
  assert.deepEqual(await f.post(), result);
  const recovered = await f.get({ request_id: 'request-1' });
  assert.equal(recovered.body.supported, false);
  assert.equal(recovered.body.request.receipt_id, result.body.receipt_id);
  assert.equal(f.calls.length, 1);
});

for (const code of ['ETIMEDOUT', 'EFAIL']) {
  test(`${code}: uncertain native delivery is durable and replay never retries`, async (t) => {
    const f = await fixture(t, {
      run: async () => {
        throw Object.assign(new Error('failure'), { code });
      },
    });
    const result = await f.post();
    assert.equal(result.status, 503);
    assert.equal(result.body.code, 'delivery_unknown');
    assert.deepEqual(await f.post(), result);
    f.restart();
    assert.deepEqual(await f.post(), result);
    assert.equal((await f.get({ request_id: 'request-1' })).body.request.state, 'unknown');
    assert.equal((await f.post({ request_id: 'fresh' })).body.code, 'session_busy');
    assert.equal(f.calls.length, 1);
  });
}

test('a crash after persisted intent recovers as unknown and cannot resend', async (t) => {
  const f = await fixture(t);
  await f.post();
  const data = JSON.parse(await fsp.readFile(f.storeFile, 'utf8'));
  data.records[0][1].state = 'pending';
  await fsp.writeFile(f.storeFile, JSON.stringify(data));
  f.restart();
  assert.equal((await f.post()).body.code, 'delivery_unknown');
  assert.equal(f.calls.length, 1);
});

test('receipt IDs are scoped to resolved session directories; locks cannot be bypassed by aliases', async (t) => {
  const f = await fixture(t);
  await f.post();
  const alias = path.join(f.root, 'alias');
  await fsp.symlink(f.dir, alias);
  assert.equal((await f.post({}, { dir: alias })).body.accepted, true);
  assert.equal((await f.post({ request_id: 'other', agent: 'fake' })).body.code, 'session_busy');
  assert.equal((await f.get({ request_id: 'missing' })).body.request, null);
  assert.equal(f.calls.length, 1);
});

test('missing executable failures are retained but allow a new explicit attempt', async (t) => {
  const f = await fixture(t, {
    platform: 'claude-code',
    run: async () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
  });
  const result = await f.post();
  assert.equal(result.body.code, 'session_transport_unavailable');
  f.restart();
  assert.deepEqual(await f.post(), result);
  assert.equal((await f.get()).body.busy, false);
  await f.post({ request_id: 'new-explicit-attempt' });
  assert.equal(f.calls.length, 2);
});

test('executable capability uses filesystem permissions without invoking commands', async (t) => {
  const dir = await fsp.mkdtemp(path.join(home, 'bin-'));
  const original = process.env.PATH;
  t.after(() => {
    process.env.PATH = original;
  });
  process.env.PATH = dir;
  assert.equal(await nativeExecutableAvailable('codex'), false);
  await fsp.writeFile(path.join(dir, 'codex'), '#!/bin/sh\nexit 99\n', { mode: 0o600 });
  assert.equal(await nativeExecutableAvailable('codex'), false);
  await fsp.chmod(path.join(dir, 'codex'), 0o700);
  assert.equal(await nativeExecutableAvailable('codex'), true);
});

for (const platform of ['codex', 'claude-code']) {
  test(`${platform}: HTTP leading flags remain exact prompt text`, async (t) => {
    const f = await fixture(t, { platform });
    const prompt = '--dangerously-skip-permissions\n--help';
    assert.equal((await f.post({ prompt })).body.accepted, true);
    if (platform === 'claude-code') {
      const args = f.calls[0].args[1];
      assert.deepEqual(args.slice(-2), ['--', prompt]);
    } else {
      assert.equal(f.calls[0].payload.prompt, prompt);
    }
  });
}

test('unwritable receipt store prevents dispatch; corrupt receipt store fails closed', async (t) => {
  const f = await fixture(t);
  const store = new ComposeStore(f.storeFile);
  store.save = () => {
    throw new Error('disk full');
  };
  const service = createSessionComposeService({ ...f.options, store });
  const result = await service.send({
    platform: f.platform,
    sessionId: f.id,
    prompt: 'Continue',
    request_id: 'write-fails',
  });
  assert.equal(result.status, 503);
  assert.equal(f.calls.length, 0);
  await fsp.writeFile(f.storeFile, '{broken');
  assert.throws(() => new ComposeStore(f.storeFile));
});

test('lifecycle is checked again after native turn inspection', async (t) => {
  const f = await fixture(t);
  let reads = 0;
  const service = createSessionComposeService({
    ...f.options,
    store: new ComposeStore(f.storeFile),
    readLifecycle: async () => ({ lifecycle: ++reads >= 3 ? 'archived' : 'active' }),
  });
  const result = await service.send({ platform: f.platform, sessionId: f.id, prompt: 'Continue', request_id: 'race' });
  assert.equal(result.body.code, 'session_archived');
  assert.equal(f.calls.length, 0);
});

test('resolved identity mismatch and missing cwd never reach native transport', async (t) => {
  for (const session of [
    { id: 'other', cwd: '/tmp' },
    { id: '01900000-0000-7000-8000-000000000099', cwd: null },
  ]) {
    const f = await fixture(t);
    const platforms = {
      ...f.options.platforms,
      codex: { ...f.options.platforms.codex, getSession: async () => ({ session }) },
    };
    const service = createSessionComposeService({ ...f.options, platforms, store: new ComposeStore(f.storeFile) });
    const result = await service.send({
      platform: f.platform,
      sessionId: f.id,
      prompt: 'Continue',
      request_id: 'wrong-target',
    });
    assert.equal(result.status, 409);
    assert.equal(result.body.code, session.cwd ? 'target_mismatch' : 'session_cwd_unavailable');
    assert.equal(f.calls.length, 0);
  }
});

test('a deleted Claude worktree is reported as missing cwd, not a missing native command', async (t) => {
  const f = await fixture(t, { platform: 'claude-code' });
  await fsp.rm(f.cwd, { recursive: true, force: true });

  const capability = await f.get();
  assert.equal(capability.body.supported, false);
  assert.equal(capability.body.code, 'session_cwd_unavailable');
  assert.match(capability.body.reason, /工作目录已不存在/);

  const sent = await f.post();
  assert.equal(sent.status, 409);
  assert.equal(sent.body.code, 'session_cwd_unavailable');
  assert.equal(f.calls.length, 0);
});

test('Codex explicit started turn remains busy until its own terminal marker', async (t) => {
  const f = await fixture(t, { complete: false });
  await f.append([
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'Done' }],
      },
    },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'older-turn' } },
  ]);
  assert.equal((await f.get()).body.busy, true);
  await f.append([{ type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'Original question' } }]);
  assert.equal((await f.get()).body.busy, false);
});

test('services sharing a receipt store share reservations before asynchronous target resolution', async (t) => {
  const f = await fixture(t);
  const store = new ComposeStore(f.storeFile);
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const options = {
    ...f.options,
    store,
    readLifecycle: async () => {
      entered();
      await gate;
      return null;
    },
  };
  const firstService = createSessionComposeService(options);
  const secondService = createSessionComposeService(options);
  const input = { platform: f.platform, sessionId: f.id, prompt: 'Continue', request_id: 'shared' };
  const first = firstService.send(input);
  await started;
  try {
    assert.equal((await secondService.send(input)).body.code, 'send_in_progress');
    assert.equal((await secondService.send({ ...input, request_id: 'other' })).body.code, 'send_in_progress');
  } finally {
    release();
  }
  assert.equal((await first).body.accepted, true);
  assert.equal(f.calls.length, 1);
});

test('GET receipt recovery remains available after the session log disappears', async (t) => {
  const f = await fixture(t);
  const sent = await f.post();
  await fsp.unlink(f.file);
  const recovered = await f.get({ request_id: 'request-1' });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.supported, false);
  assert.equal(recovered.body.request.state, 'accepted');
  assert.equal(recovered.body.request.receipt_id, sent.body.receipt_id);
  assert.equal(f.calls.length, 1);
});

for (const platform of ['codex', 'claude-code']) {
  test(`${platform}: GET transcript evidence recovers unknown receipt without resend`, async (t) => {
    const f = await fixture(t, {
      platform,
      run: async () => {
        throw Object.assign(new Error('delivery uncertain'), { code: 'EFAIL' });
      },
    });
    const sent = await f.post();
    assert.equal(sent.body.code, 'delivery_unknown');
    const laterRecords =
      platform === 'codex' ? codexRecords(f.id, f.cwd, 'Continue').slice(1) : f.claudeRecords('Continue');
    await f.append(laterRecords);

    const recovered = await f.get({ request_id: 'request-1' });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.request.state, 'accepted');
    assert.equal(recovered.body.request.accepted, true);
    assert.match(recovered.body.request.receipt_id, /transcript-recovery/);
    assert.equal(recovered.body.busy, false);

    const replay = await f.post();
    assert.deepEqual(replay.body, {
      ok: recovered.body.request.ok,
      accepted: recovered.body.request.accepted,
      receipt_id: recovered.body.request.receipt_id,
    });
    assert.equal(f.calls.length, 1);
  });
}
