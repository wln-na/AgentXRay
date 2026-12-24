const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite } = require('../fs-utils');

const CAPABILITIES_PATH = '/api/federation/node/capabilities';
const REQUIRED_CAPABILITIES = ['sessions', 'search', 'watch'];
const FIELDS = new Set(['id', 'name', 'sshAlias', 'port', 'enabled']);

/** @param {string} code @param {string} message @param {number} status */
function failure(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status, statusCode: status });
}

/** @param {unknown} id */
function validateId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) || /^(local|all)$/i.test(id)) {
    throw failure('invalid_source', 'Source id must be safe, 1–64 characters, and not local or all', 400);
  }
}

/** Validate the entire record, including records read from disk. @param {object} input */
function validateSource(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw failure('invalid_source', 'Source must be an object', 400);
  }
  if (Object.keys(input).some((key) => !FIELDS.has(key))) {
    throw failure('invalid_source', 'Only id, name, sshAlias, port and enabled are accepted', 400);
  }
  validateId(input.id);
  if (
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 100 ||
    [...input.name].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  ) {
    throw failure('invalid_source', 'Source name must be 1–100 characters without control characters', 400);
  }
  if (
    typeof input.sshAlias !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(input.sshAlias) ||
    /^\d+\.\d+\.\d+\.\d+$/.test(input.sshAlias)
  ) {
    throw failure('invalid_source', 'Use an SSH config alias, without a URL, user, address or SSH options', 400);
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw failure('invalid_source', 'Source port must be an integer from 1 to 65535', 400);
  }
  if (typeof input.enabled !== 'boolean') {
    throw failure('invalid_source', 'Source enabled must be a boolean', 400);
  }
  return { id: input.id, name: input.name.trim(), sshAlias: input.sshAlias, port: input.port, enabled: input.enabled };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // Background reconnects may have no waiting HTTP request.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

/** A finite deadline also bounds injected operations that ignore AbortSignal. */
async function bounded(operation, timeoutMs, parentSignal) {
  const controller = new AbortController();
  const abort = () => controller.abort(parentSignal.reason);
  if (parentSignal?.aborted) abort();
  else parentSignal?.addEventListener('abort', abort, { once: true });
  const timer =
    timeoutMs === null
      ? null
      : setTimeout(() => controller.abort(failure('connection_timeout', 'SSH connection timed out')), timeoutMs);
  let onAbort;
  try {
    if (controller.signal.aborted) throw controller.signal.reason;
    return await Promise.race([
      new Promise((_, reject) => {
        onAbort = () => reject(controller.signal.reason);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      }),
      Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason;
        return operation(controller.signal);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    parentSignal?.removeEventListener('abort', abort);
    controller.signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

/** @param {number} ms @param {AbortSignal} signal */
function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const finish = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(signal.reason);
    };
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** Reserve and release a loopback port immediately before SSH binds it. */
function reserveLoopbackPort({ signal }) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    const abort = () => server.close(() => reject(signal.reason));
    signal.addEventListener('abort', abort, { once: true });
    server.once('error', (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
    server.listen({ host: '127.0.0.1', port: 0, signal }, () => {
      const port = server.address().port;
      server.close(() => {
        signal.removeEventListener('abort', abort);
        resolve(port);
      });
    });
  });
}

/** Loopback-only caller; do not follow redirects or retain remote response bodies. */
function probeCapabilities(url, { signal }) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { signal, agent: false, headers: { Accept: 'application/json' } }, (response) => {
      if (response.statusCode !== 200) {
        response.destroy();
        reject(failure('probe_failed', 'Remote capability endpoint did not return HTTP 200'));
        return;
      }
      let size = 0;
      const chunks = [];
      response.on('error', reject);
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 65536) {
          response.destroy(failure('incompatible', 'Remote capability response exceeds 64 KiB'));
        } else chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(failure('incompatible', 'Remote capability response is not valid JSON'));
        }
      });
    });
    request.on('error', reject);
  });
}

/**
 * Own SSH tunnels and persist only source metadata. No connection is started by list/create/update.
 * connect(id) explicitly starts/restarts a finite retry budget and resolves to a public source record.
 * endpoint(id) connects lazily but never restarts an exhausted budget; call connect(id) to retry.
 * A successful tunnel does not replenish its budget: repeated remote exits remain bounded.
 *
 * @param {object} [options]
 * @param {string} [options.directory] Defaults to AGENTXRAY_FEDERATION_DIR or ~/.agentxray/federation.
 * @param {Function} [options.spawnImpl] child_process.spawn-compatible, invoked without a shell.
 * @param {Function} [options.reservePort] async ({signal}) => integer loopback port.
 * @param {Function} [options.probe] async (capabilitiesUrl, {signal}) => capability JSON.
 * @param {number} [options.maxRetries] Additional attempts per explicit connect; default 3, maximum 10.
 * @param {number} [options.retryBaseMs] Initial retry delay; default 250.
 * @param {number} [options.retryMaxMs] Capped exponential retry delay; default 5000.
 * @param {number} [options.connectTimeoutMs] Whole attempt deadline; default 10000.
 * @param {number} [options.probeTimeoutMs] Per-probe deadline; default 1000.
 * @param {number} [options.probeIntervalMs] Readiness poll interval; default 100.
 * @param {number} [options.killTimeoutMs] SIGTERM grace period before SIGKILL; default 500.
 * @param {number} [options.stderrLimitBytes] In-memory diagnostic tail; default 4096 (never returned or saved).
 */
function createConnections(options = {}) {
  const directory =
    options.directory ?? process.env.AGENTXRAY_FEDERATION_DIR ?? path.join(os.homedir(), '.agentxray', 'federation');
  const file = path.join(directory, 'sources.json');
  const spawnImpl = options.spawnImpl ?? spawn;
  const reservePort = options.reservePort ?? reserveLoopbackPort;
  const probe = options.probe ?? probeCapabilities;
  const defaults = {
    maxRetries: 3,
    retryBaseMs: 250,
    retryMaxMs: 5000,
    connectTimeoutMs: 10000,
    probeTimeoutMs: 1000,
    probeIntervalMs: 100,
    killTimeoutMs: 500,
    stderrLimitBytes: 4096,
  };
  const settings = {};
  for (const [key, fallback] of Object.entries(defaults)) {
    const value = options[key] ?? fallback;
    const maximum = key === 'maxRetries' ? 10 : key === 'stderrLimitBytes' ? 65536 : 300000;
    if (!Number.isInteger(value) || value < (key === 'maxRetries' ? 0 : 1) || value > maximum) {
      throw new TypeError(`Invalid ${key}`);
    }
    settings[key] = value;
  }
  const sources = new Map();
  const runtimes = new Map();
  const owned = new Set();
  const workers = new Set();
  let closed = false;
  let closePromise;
  let loaded;
  let queue = Promise.resolve();

  function assertOpen() {
    if (closed) throw failure('connections_closed', 'Federation connections are closed');
  }

  async function load() {
    if (!loaded) {
      loaded = (async () => {
        let content;
        try {
          const stat = await fs.lstat(file);
          if (!stat.isFile() || stat.size > 262144)
            throw failure('invalid_config', 'Invalid federation source file', 400);
          content = JSON.parse(await fs.readFile(file, 'utf8'));
        } catch (error) {
          if (error.code === 'ENOENT') return;
          throw error;
        }
        if (!Array.isArray(content) || content.length > 64) {
          throw failure('invalid_config', 'Federation sources must be an array with at most 64 entries', 400);
        }
        const records = content.map(validateSource);
        if (new Set(records.map((record) => record.id)).size !== records.length) {
          throw failure('invalid_config', 'Duplicate federation source ids', 400);
        }
        for (const record of records) sources.set(record.id, record);
      })();
    }
    await loaded;
  }

  function serialize(operation) {
    const result = queue.then(async () => {
      assertOpen();
      await load();
      assertOpen();
      return operation();
    });
    queue = result.catch(() => {});
    return result;
  }

  async function save(next) {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await fs.lstat(directory)).isDirectory())
      throw failure('invalid_config', 'Source directory must not be a symlink');
    await fs.chmod(directory, 0o700);
    await atomicWrite(file, `${JSON.stringify([...next.values()], null, 2)}\n`);
  }

  function runtime(id) {
    if (!runtimes.has(id)) runtimes.set(id, { status: 'offline', error: null, endpoint: null, run: null });
    return runtimes.get(id);
  }

  function record(source) {
    const state = runtime(source.id);
    return {
      ...source,
      status: source.enabled ? state.status : 'disabled',
      ...(state.error ? { error: state.error.message } : {}),
    };
  }

  function find(id) {
    validateId(id);
    const source = sources.get(id);
    if (!source) throw failure('source_not_found', 'Remote source was not found', 404);
    return source;
  }

  function childError(handle) {
    // Never return raw SSH stderr: it can contain usernames, paths and ProxyCommand secrets.
    const stderr = handle.stderr.toString('utf8');
    if (/host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|no .* host key is known/i.test(stderr)) {
      return failure(
        'ssh_host_key',
        'SSH host verification failed. Verify and trust this alias in your terminal, then reconnect.'
      );
    }
    if (/permission denied|authentication failed/i.test(stderr)) {
      return failure(
        'ssh_authentication',
        'SSH authentication failed. Configure noninteractive access in your terminal.'
      );
    }
    return failure('ssh_failed', 'SSH tunnel stopped. Check the SSH alias and terminal access, then reconnect.');
  }

  function trackChild(child) {
    const done = deferred();
    const handle = { child, done: done.promise, exited: false, stderr: Buffer.alloc(0), stop: null };
    owned.add(handle);
    const finish = () => {
      if (handle.exited) return;
      handle.exited = true;
      owned.delete(handle);
      done.resolve();
    };
    child.on('error', finish);
    child.once('exit', finish);
    child.once('close', finish);
    child.stdout?.on('error', () => {});
    child.stdout?.resume();
    child.stderr?.on('error', () => {});
    child.stderr?.on('data', (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      const tail = bytes.subarray(Math.max(0, bytes.length - settings.stderrLimitBytes));
      handle.stderr = Buffer.concat([handle.stderr, tail]).subarray(-settings.stderrLimitBytes);
    });
    return handle;
  }

  function stopChild(handle) {
    if (!handle || handle.exited) return Promise.resolve();
    if (handle.stop) return handle.stop;
    handle.stop = (async () => {
      try {
        handle.child.kill('SIGTERM');
      } catch {}
      if (!handle.exited) {
        let timer;
        await Promise.race([
          handle.done,
          new Promise((resolve) => {
            timer = setTimeout(resolve, settings.killTimeoutMs);
          }),
        ]);
        clearTimeout(timer);
      }
      if (!handle.exited) {
        try {
          handle.child.kill('SIGKILL');
        } catch {}
      }
    })();
    return handle.stop;
  }

  function stop(source, error = failure('connection_cancelled', 'Source connection was cancelled')) {
    const state = runtime(source.id);
    const run = state.run;
    state.run = null;
    state.endpoint = null;
    state.status = source.enabled ? 'offline' : 'disabled';
    state.error = null;
    if (!run) return Promise.resolve();
    run.ready.reject(error);
    run.controller.abort(error);
    return stopChild(run.child);
  }

  function sshArguments(source, port) {
    // ClearAllForwardings=yes removes our -L as well. Use a dedicated ~/.ssh/config
    // alias without inherited LocalForward/RemoteForward/DynamicForward rules.
    return [
      '-N',
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ClearAllForwardings=no',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ControlPersist=no',
      '-o',
      'ForkAfterAuthentication=no',
      '-o',
      'PermitLocalCommand=no',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ConnectionAttempts=1',
      '-L',
      `127.0.0.1:${port}:127.0.0.1:${source.port}`,
      source.sshAlias,
    ];
  }

  async function attempt(source, run) {
    return bounded(
      async (signal) => {
        const localPort = await reservePort({ signal });
        if (signal.aborted) throw signal.reason;
        if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
          throw failure('invalid_port', 'Unable to allocate a loopback port');
        }
        run.child = trackChild(
          spawnImpl('ssh', sshArguments(source, localPort), {
            shell: false,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, SSH_ASKPASS_REQUIRE: 'never' },
          })
        );
        const endpoint = `http://127.0.0.1:${localPort}`;
        const handle = run.child;
        const childStopped = handle.done.then(() => {
          throw childError(handle);
        });
        childStopped.catch(() => {});
        while (!signal.aborted) {
          if (handle.exited) throw childError(handle);
          try {
            const capabilities = await Promise.race([
              bounded(
                (probeSignal) => probe(`${endpoint}${CAPABILITIES_PATH}`, { signal: probeSignal }),
                settings.probeTimeoutMs,
                signal
              ),
              childStopped,
            ]);
            if (signal.aborted) throw signal.reason;
            if (handle.exited) throw childError(handle);
            if (
              capabilities?.protocolVersion !== 1 ||
              !Array.isArray(capabilities.capabilities) ||
              !REQUIRED_CAPABILITIES.every((name) => capabilities.capabilities.includes(name))
            ) {
              throw failure(
                'incompatible',
                'Remote AgentXRay requires protocolVersion 1 and sessions, search, watch capabilities'
              );
            }
            return endpoint;
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            if (error.code === 'incompatible') throw error;
            if (handle.exited) throw childError(handle);
          }
          await Promise.race([pause(settings.probeIntervalMs, signal), childStopped]);
        }
        throw signal.reason;
      },
      settings.connectTimeoutMs,
      run.controller.signal
    );
  }

  function start(source) {
    const state = runtime(source.id);
    if (state.run) return state.run.ready.promise;
    const run = { controller: new AbortController(), ready: deferred(), child: null };
    state.run = run;
    state.status = 'connecting';
    state.error = null;
    const current = () => !closed && state.run === run && !run.controller.signal.aborted;
    const worker = (async () => {
      let lastError = failure('connection_failed', 'Unable to connect to remote AgentXRay');
      try {
        for (let index = 0; index <= settings.maxRetries && current(); index++) {
          if (index > 0) {
            state.status = 'reconnecting';
            await pause(Math.min(settings.retryMaxMs, settings.retryBaseMs * 2 ** (index - 1)), run.controller.signal);
          }
          try {
            const endpoint = await attempt(source, run);
            if (!current()) return;
            state.endpoint = endpoint;
            state.status = 'online';
            state.error = null;
            run.ready.resolve(record(source));
            await bounded(() => run.child.done, null, run.controller.signal);
            if (!current()) return;
            state.endpoint = null;
            run.ready = deferred();
            throw childError(run.child);
          } catch (error) {
            if (!current()) return;
            // Only our own finite, sanitized errors reach callers.
            lastError = [
              'incompatible',
              'ssh_host_key',
              'ssh_authentication',
              'ssh_failed',
              'connection_timeout',
            ].includes(error.code)
              ? error
              : failure('connection_failed', 'Unable to connect to remote AgentXRay');
            state.endpoint = null;
            state.error = lastError;
            await stopChild(run.child);
            run.child = null;
            if (['incompatible', 'ssh_host_key', 'ssh_authentication'].includes(lastError.code)) break;
          }
        }
        if (current()) {
          state.status = lastError.code === 'incompatible' ? 'incompatible' : 'error';
          state.error = lastError;
          run.ready.reject(lastError);
        }
      } catch (error) {
        run.ready.reject(error);
      } finally {
        await stopChild(run.child);
        if (state.run === run) state.run = null;
      }
    })();
    workers.add(worker);
    worker.finally(() => workers.delete(worker)).catch(() => {});
    return run.ready.promise;
  }

  async function list() {
    await queue;
    assertOpen();
    await load();
    return [...sources.values()].map(record);
  }

  function create(input) {
    return serialize(async () => {
      const source = validateSource({ id: randomUUID(), port: 3800, enabled: true, ...input });
      if (sources.has(source.id)) throw failure('source_exists', 'Source id already exists', 409);
      if (sources.size >= 64) throw failure('source_limit', 'At most 64 remote sources are supported', 400);
      const next = new Map(sources).set(source.id, source);
      await save(next);
      sources.set(source.id, source);
      return record(source);
    });
  }

  function update(id, patch) {
    return serialize(async () => {
      const previous = find(id);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || ('id' in patch && patch.id !== id)) {
        throw failure('invalid_source', 'Source patch must be an object and cannot change id', 400);
      }
      const source = validateSource({ ...previous, ...patch });
      await save(new Map(sources).set(id, source));
      await stop(previous);
      sources.set(id, source);
      runtime(id).status = source.enabled ? 'offline' : 'disabled';
      return record(source);
    });
  }

  function remove(id) {
    return serialize(async () => {
      const source = find(id);
      const next = new Map(sources);
      next.delete(id);
      await save(next);
      await stop(source);
      sources.delete(id);
      runtimes.delete(id);
      return { id };
    });
  }

  async function connection(id, explicit) {
    // Serialize lookup/start with edits, without holding the queue during network work.
    const { pending } = await serialize(() => {
      const source = find(id);
      if (!source.enabled) throw failure('source_disabled', 'Remote source is disabled', 409);
      const state = runtime(id);
      if (!explicit && !state.run && state.error) throw state.error;
      return { pending: state.status === 'online' ? Promise.resolve(record(source)) : start(source) };
    });
    return pending;
  }

  /** @param {string} id @returns {Promise<object>} */
  function connect(id) {
    return connection(id, true);
  }

  /** @param {string} id @returns {Promise<string>} */
  async function endpoint(id) {
    await connection(id, false);
    assertOpen();
    const state = runtimes.get(id);
    if (!state?.endpoint || state.status !== 'online') throw failure('source_offline', 'Remote source is offline');
    return state.endpoint;
  }

  /** Stop immediately; await the returned promise for queued writes and child termination. */
  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const source of sources.values())
      stop(source, failure('connections_closed', 'Federation connections are closed'));
    closePromise = (async () => {
      await queue;
      await Promise.all([...workers]);
      await Promise.all([...owned].map(stopChild));
    })();
    return closePromise;
  }

  return { list, create, update, remove, connect, endpoint, close };
}

module.exports = { createConnections };
