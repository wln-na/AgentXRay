const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createConnections } = require('../lib/federation/connections');

const compatible = () => ({ protocolVersion: 1, capabilities: ['sessions', 'search', 'watch'] });
const source = (id = 'remote') => ({ id, name: `Source ${id}`, sshAlias: `host-${id}` });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function gate() {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

class FakeChild extends EventEmitter {
  constructor({ ignoreTerm = false } = {}) {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.signals = [];
    this.ignoreTerm = ignoreTerm;
    this.exited = false;
  }

  kill(signal) {
    this.signals.push(signal);
    if (signal !== 'SIGTERM' || !this.ignoreTerm) queueMicrotask(() => this.exit());
    return true;
  }

  exit(code = 0) {
    if (this.exited) return;
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }
}

async function fixture(t, overrides = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'axr-federation-connections-'));
  const directory = path.join(root, 'federation');
  const children = [];
  const calls = [];
  let port = 42000;
  const options = {
    directory,
    spawnImpl(command, args, spawnOptions) {
      const child = new FakeChild();
      children.push(child);
      calls.push({ command, args, options: spawnOptions });
      return child;
    },
    reservePort: async () => ++port,
    probe: async () => compatible(),
    maxRetries: 2,
    retryBaseMs: 5,
    retryMaxMs: 10,
    connectTimeoutMs: 80,
    probeTimeoutMs: 20,
    probeIntervalMs: 2,
    killTimeoutMs: 5,
    ...overrides,
  };
  const connections = createConnections(options);
  t.after(async () => {
    await connections.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  return { connections, root, directory, file: path.join(directory, 'sources.json'), children, calls, options };
}

async function waitFor(predicate, description = 'condition') {
  const deadline = Date.now() + 1500;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await sleep(2);
  }
}

test('persists only remote metadata with atomic private files and supports reload', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.connections.list(), []);
  await assert.rejects(fs.stat(f.file), { code: 'ENOENT' });
  const created = await f.connections.create(source());
  assert.deepEqual(created, { ...source(), port: 3800, enabled: true, status: 'offline' });
  assert.equal((await fs.stat(f.directory)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600);
  const original = JSON.parse(await fs.readFile(f.file, 'utf8'));
  assert.deepEqual(original, [{ ...source(), port: 3800, enabled: true }]);
  await fs.chmod(f.directory, 0o755);
  await fs.chmod(f.file, 0o644);
  const before = await fs.stat(f.file);
  await f.connections.update('remote', { name: 'Updated', port: 3801, enabled: false });
  assert.notEqual((await fs.stat(f.file)).ino, before.ino, 'save replaces the inode instead of truncating');
  assert.equal((await fs.stat(f.file)).mode & 0o777, 0o600, 'replacement does not retain permissive old mode');
  assert.equal((await fs.stat(f.directory)).mode & 0o777, 0o700);
  assert.deepEqual(await fs.readdir(f.directory), ['sources.json'], 'atomic temp file was removed');
  const reloaded = createConnections(f.options);
  t.after(() => reloaded.close());
  assert.deepEqual(await reloaded.list(), [
    { ...source(), name: 'Updated', port: 3801, enabled: false, status: 'disabled' },
  ]);
  assert.deepEqual(await f.connections.remove('remote'), { id: 'remote' });
  assert.deepEqual(JSON.parse(await fs.readFile(f.file, 'utf8')), []);
  assert.equal(f.children.length, 0, 'CRUD does not connect');
});

test('serializes competing writes without lost updates or duplicate source ids', async (t) => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 12 }, (_, index) => f.connections.create(source(`host-${index}`))));
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8')).length, 12);
  const duplicates = await Promise.allSettled([
    f.connections.create(source('same')),
    f.connections.create(source('same')),
  ]);
  assert.deepEqual(
    duplicates.map((result) => result.status),
    ['fulfilled', 'rejected']
  );
  assert.equal(duplicates[1].reason.code, 'source_exists');
  await Promise.all([f.connections.update('same', { name: 'New name' }), f.connections.update('same', { port: 1234 })]);
  assert.equal((await f.connections.list()).find((record) => record.id === 'same').name, 'New name');
  assert.equal((await f.connections.list()).find((record) => record.id === 'same').port, 1234);
});

test('validates ids, aliases, names, ports, enabled and rejects URL/argument/secret fields', async (t) => {
  const f = await fixture(t);
  const invalid = [
    ...['local', 'all', 'LOCAL', '', '../escape', '-option', 'a'.repeat(65)].map((id) => ({ id })),
    ...[
      '-oProxyCommand=sh',
      'host x',
      'user@host',
      'https://host',
      'host;id',
      'host\n',
      '127.0.0.1',
      '::1',
      'x'.repeat(129),
    ].map((sshAlias) => ({ sshAlias })),
    ...['', ' ', 'x'.repeat(101), 'line\nbreak'].map((name) => ({ name })),
    ...[0, -1, 65536, 3.5, '3800', NaN, null].map((port) => ({ port })),
    { enabled: 'true' },
    { enabled: 1 },
    { url: 'http://example.test' },
    { sshArgs: ['-F', 'bad'] },
    { secret: 'hidden' },
  ];
  for (const patch of invalid)
    await assert.rejects(f.connections.create({ ...source(), ...patch }), { code: 'invalid_source' });
  const generated = await f.connections.create({ name: 'Generated', sshAlias: 'safe-alias.test' });
  assert.match(generated.id, /^[\w-]+$/);
  await assert.rejects(f.connections.update(generated.id, { id: 'replacement' }), { code: 'invalid_source' });
  await assert.rejects(f.connections.update(generated.id, { status: 'online' }), { code: 'invalid_source' });
  for (const method of ['connect', 'endpoint', 'remove']) {
    await assert.rejects(f.connections[method]('local'), { code: 'invalid_source' });
    await assert.rejects(f.connections[method]('absent'), { code: 'source_not_found' });
  }
  assert.equal(f.children.length, 0);
});

test('uses fixed strict noninteractive SSH argv and verifies capabilities before online', async (t) => {
  const ready = gate();
  const probeStarted = gate();
  const f = await fixture(t, {
    probe: async (url, { signal }) => {
      assert.equal(url, 'http://127.0.0.1:42001/api/federation/node/capabilities');
      assert.equal(signal.aborted, false);
      probeStarted.resolve();
      return ready.promise;
    },
  });
  await f.connections.create({ ...source(), port: 4321 });
  const pending = f.connections.connect('remote');
  await probeStarted.promise;
  assert.equal((await f.connections.list())[0].status, 'connecting');
  const { command, args, options } = f.calls[0];
  assert.equal(command, 'ssh');
  assert.deepEqual(args.slice(0, 2), ['-N', '-T']);
  for (const option of [
    'BatchMode=yes',
    'ExitOnForwardFailure=yes',
    'StrictHostKeyChecking=yes',
    'ServerAliveInterval=15',
    'ServerAliveCountMax=3',
    'ControlPath=none',
    'ControlPersist=no',
    'ForkAfterAuthentication=no',
  ]) {
    const index = args.indexOf(option);
    assert.ok(index > 0, option);
    assert.equal(args[index - 1], '-o');
  }
  assert.deepEqual(args.slice(-3), ['-L', '127.0.0.1:42001:127.0.0.1:4321', 'host-remote']);
  assert.equal(options.shell, false);
  assert.deepEqual(options.stdio, ['ignore', 'pipe', 'pipe']);
  assert.equal(options.env.SSH_ASKPASS_REQUIRE, 'never');
  ready.resolve(compatible());
  assert.equal((await pending).status, 'online');
  assert.equal(await f.connections.endpoint('remote'), 'http://127.0.0.1:42001');
  assert.equal(JSON.parse(await fs.readFile(f.file, 'utf8'))[0].status, undefined);
});

test('coalesces concurrent connect and endpoint requests into one child', async (t) => {
  const f = await fixture(t);
  await f.connections.create(source());
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      index % 2 ? f.connections.endpoint('remote') : f.connections.connect('remote')
    )
  );
  assert.equal(f.children.length, 1);
  assert.equal(results[1], 'http://127.0.0.1:42001');
  assert.equal(results[0].status, 'online');
});

test('rejects incompatible nodes without retry and keeps the tunnel offline', async (t) => {
  for (const capabilities of [
    null,
    {},
    { protocolVersion: 2, capabilities: ['sessions', 'search', 'watch'] },
    { protocolVersion: 1, capabilities: ['sessions', 'search'] },
    { protocolVersion: 1, capabilities: { sessions: true, search: true, watch: true } },
  ]) {
    const f = await fixture(t, { probe: async () => capabilities });
    await f.connections.create(source());
    await assert.rejects(f.connections.connect('remote'), { code: 'incompatible' });
    assert.equal((await f.connections.list())[0].status, 'incompatible');
    await assert.rejects(f.connections.endpoint('remote'), { code: 'incompatible' });
    assert.equal(f.children.length, 1);
    assert.ok(f.children[0].signals.includes('SIGTERM'));
  }
});

test('retries are finite, independent, exponential and capped; endpoint does not restart an exhausted budget', async (t) => {
  const attempts = [];
  const f = await fixture(t, {
    maxRetries: 3,
    retryBaseMs: 12,
    retryMaxMs: 18,
    spawnImpl(_command, args) {
      const child = new FakeChild();
      if (args.at(-1) === 'host-bad') {
        attempts.push(Date.now());
        queueMicrotask(() => child.exit(255));
      }
      return child;
    },
  });
  await f.connections.create(source('bad'));
  await f.connections.create(source('good'));
  const failing = assert.rejects(f.connections.connect('bad'), { code: 'ssh_failed' });
  assert.equal((await f.connections.connect('good')).status, 'online');
  await failing;
  assert.equal(attempts.length, 4);
  assert.ok(attempts[1] - attempts[0] >= 10);
  assert.ok(attempts[2] - attempts[1] >= 16);
  assert.ok(attempts[3] - attempts[2] >= 16);
  for (let index = 0; index < 3; index++) await assert.rejects(f.connections.endpoint('bad'));
  assert.equal(attempts.length, 4);
  assert.equal((await f.connections.list()).find((record) => record.id === 'good').status, 'online');
  await assert.rejects(f.connections.connect('bad'));
  assert.equal(attempts.length, 8, 'explicit reconnect grants a new bounded budget');
});

test('online child exit reconnects and repeated successful handshakes cannot reset the retry budget', async (t) => {
  const f = await fixture(t, { maxRetries: 1 });
  await f.connections.create(source());
  await f.connections.connect('remote');
  f.children[0].exit(255);
  await waitFor(async () => (await f.connections.list())[0].status === 'reconnecting');
  assert.equal(await f.connections.endpoint('remote'), 'http://127.0.0.1:42002');
  f.children[1].exit(255);
  await waitFor(async () => (await f.connections.list())[0].status === 'error');
  await assert.rejects(f.connections.endpoint('remote'));
  assert.equal(f.children.length, 2);
});

test('hung reservation is bounded and a late completion cannot spawn after timeout', async (t) => {
  const reservation = gate();
  const f = await fixture(t, { reservePort: () => reservation.promise, maxRetries: 0, connectTimeoutMs: 20 });
  await f.connections.create(source());
  await assert.rejects(f.connections.connect('remote'), { code: 'connection_timeout' });
  reservation.resolve(43000);
  await sleep(15);
  assert.equal(f.children.length, 0);
  assert.equal((await f.connections.list())[0].status, 'error');
});

test('hung probes are bounded even when an injected probe ignores AbortSignal', async (t) => {
  const f = await fixture(t, {
    probe: () => new Promise(() => {}),
    maxRetries: 1,
    connectTimeoutMs: 25,
    probeTimeoutMs: 5,
  });
  await f.connections.create(source());
  await assert.rejects(f.connections.connect('remote'), { code: 'connection_timeout' });
  assert.equal(f.children.length, 2);
  assert.ok(f.children.every((child) => child.signals.includes('SIGTERM')));
});

test('update/remove/close cancel readiness and late probes never resurrect a tunnel', async (t) => {
  for (const action of ['update', 'remove', 'close']) {
    const ready = gate();
    const started = gate();
    const f = await fixture(t, {
      probe: () => {
        started.resolve();
        return ready.promise;
      },
    });
    await f.connections.create(source());
    const pending = assert.rejects(f.connections.connect('remote'), (error) =>
      ['connection_cancelled', 'connections_closed'].includes(error.code)
    );
    await started.promise;
    if (action === 'update') await f.connections.update('remote', { sshAlias: 'replacement' });
    else if (action === 'remove') await f.connections.remove('remote');
    else await f.connections.close();
    await pending;
    ready.resolve(compatible());
    await sleep(20);
    assert.equal(f.children.length, 1);
    assert.ok(f.children[0].signals.includes('SIGTERM'));
    if (action === 'update') assert.equal((await f.connections.list())[0].status, 'offline');
    if (action === 'remove') assert.deepEqual(await f.connections.list(), []);
    if (action === 'close') await assert.rejects(f.connections.connect('remote'), { code: 'connections_closed' });
  }
});

test('close aborts pending port allocation without spawning after close', async (t) => {
  const reservation = gate();
  const started = gate();
  const f = await fixture(t, {
    reservePort: () => {
      started.resolve();
      return reservation.promise;
    },
  });
  await f.connections.create(source());
  const pending = assert.rejects(f.connections.connect('remote'), { code: 'connections_closed' });
  await started.promise;
  await f.connections.close();
  reservation.resolve(43000);
  await pending;
  await sleep(5);
  assert.equal(f.children.length, 0);
});

test('disable kills online child and prevents connection; re-enable starts offline', async (t) => {
  const f = await fixture(t);
  await f.connections.create(source());
  await f.connections.connect('remote');
  assert.equal((await f.connections.update('remote', { enabled: false })).status, 'disabled');
  assert.ok(f.children[0].signals.includes('SIGTERM'));
  await assert.rejects(f.connections.connect('remote'), { code: 'source_disabled' });
  await assert.rejects(f.connections.endpoint('remote'), { code: 'source_disabled' });
  assert.equal((await f.connections.update('remote', { enabled: true })).status, 'offline');
  assert.equal(await f.connections.endpoint('remote'), 'http://127.0.0.1:42002');
});

test('close cancels retry timers and escalates children that ignore SIGTERM', async (t) => {
  const child = new FakeChild({ ignoreTerm: true });
  const f = await fixture(t, { spawnImpl: () => child });
  await f.connections.create(source());
  await f.connections.connect('remote');
  const closing = f.connections.close();
  assert.equal(f.connections.close(), closing);
  await closing;
  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);

  let spawns = 0;
  const retry = await fixture(t, {
    retryBaseMs: 150,
    spawnImpl: () => {
      spawns++;
      const dead = new FakeChild();
      queueMicrotask(() => dead.exit(255));
      return dead;
    },
  });
  await retry.connections.create(source());
  const pending = assert.rejects(retry.connections.connect('remote'), { code: 'connections_closed' });
  await waitFor(async () => (await retry.connections.list())[0].status === 'reconnecting');
  await retry.connections.close();
  await pending;
  await sleep(25);
  assert.equal(spawns, 1);
});

test('host verification errors instruct terminal trust and never leak raw diagnostics', async (t) => {
  const child = new FakeChild();
  const f = await fixture(t, {
    spawnImpl: () => {
      queueMicrotask(() => {
        child.stderr.write(`${'x'.repeat(200000)}\nsecret-key=private\nHost key verification failed.\n`);
        child.exit(255);
      });
      return child;
    },
  });
  await f.connections.create(source());
  await assert.rejects(
    f.connections.connect('remote'),
    (error) => error.code === 'ssh_host_key' && /terminal/.test(error.message)
  );
  const record = (await f.connections.list())[0];
  assert.ok(record.error.length < 300);
  assert.doesNotMatch(record.error, /secret-key|private|xxxxx/);
  assert.doesNotMatch(await fs.readFile(f.file, 'utf8'), /verification|secret-key|private/);
});

test('stdout/stderr are drained and process errors never escape or hang', async (t) => {
  let spawns = 0;
  const f = await fixture(t, {
    maxRetries: 1,
    spawnImpl: () => {
      spawns++;
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.write('output'.repeat(10000));
        child.stderr.write('diagnostic'.repeat(10000));
        child.emit('error', new Error('private spawn path'));
      });
      return child;
    },
  });
  await f.connections.create(source());
  await assert.rejects(f.connections.connect('remote'), { code: 'ssh_failed' });
  assert.equal(spawns, 2);
  assert.doesNotMatch((await f.connections.list())[0].error, /private spawn path/);
});

test('corrupt or unsafe persisted config fails closed without overwriting it', async (t) => {
  for (const raw of [
    '{broken',
    '{}',
    JSON.stringify([{ ...source('local'), port: 3800, enabled: true }]),
    JSON.stringify([{ ...source(), port: 3800, enabled: true, sshArgs: ['bad'] }]),
  ]) {
    const f = await fixture(t);
    await fs.mkdir(f.directory);
    await fs.writeFile(f.file, raw);
    await assert.rejects(f.connections.list());
    await assert.rejects(f.connections.create(source('other')));
    assert.equal(await fs.readFile(f.file, 'utf8'), raw);
    assert.equal(f.children.length, 0);
  }
});

test('failed persistence leaves previous in-memory config intact and the write queue recovers', async (t) => {
  const f = await fixture(t);
  await f.connections.create(source());
  await fs.rename(f.file, `${f.file}.saved`);
  await fs.mkdir(f.file);
  await assert.rejects(f.connections.update('remote', { name: 'Not saved' }));
  assert.equal((await f.connections.list())[0].name, 'Source remote');
  await fs.rmdir(f.file);
  await fs.rename(`${f.file}.saved`, f.file);
  await f.connections.update('remote', { name: 'Saved' });
  assert.equal((await f.connections.list())[0].name, 'Saved');
  assert.deepEqual(await fs.readdir(f.directory), ['sources.json']);
});
