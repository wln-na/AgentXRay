const { spawn } = require('node:child_process');
const { stat } = require('node:fs/promises');
const { CodexAppServerClient } = require('./codex-app-server');
const { registeredSocket } = require('./claude-inbox');
const { createDshClient } = require('./dsh-session');

const GAP_MS = 30000;
const PROBE_MS = 60000;
const iso = (time) => new Date(time).toISOString();
const fresh = (now, at, ttl) => at != null && now >= at && now - at < ttl;

// Read-only checks. A readable file, an installed CLI or a stale socket cannot prove a live worker.
async function inspectAgents(targets, { codex = () => new CodexAppServerClient({ requestTimeoutMs: 3000 }) } = {}) {
  const results = new Map();
  const pending = targets.filter((t) => t.platform === 'codex');
  if (pending.length) {
    const client = codex();
    const timer = setTimeout(() => client.close(), 4500);
    try {
      await client.connect();
      await Promise.all(
        pending.map(async (t) => {
          try {
            const { thread } = await client.request('thread/read', { threadId: t.sessionId, includeTurns: false });
            if (thread?.id !== t.sessionId) return;
            const state = thread.status?.type;
            if (['idle', 'active'].includes(state)) results.set(t.id, state === 'active' ? 'busy' : 'online');
            else if (state === 'notLoaded') results.set(t.id, 'unloaded');
          } catch {
            /* Other sessions are independent. */
          }
        })
      );
    } catch {
      /* No live Codex control channel. */
    } finally {
      clearTimeout(timer);
      client.close();
    }
  }
  const dsh = targets.some((t) => t.platform === 'dsh') && (await createDshClient().available());
  for (const t of targets) {
    if (t.platform === 'dsh' && dsh) results.set(t.id, 'host');
    if (t.platform === 'claude-code') {
      const socket = registeredSocket(t.sessionId);
      if (socket && (await stat(socket).catch(() => null))?.isSocket()) results.set(t.id, 'registered');
    }
    if (
      t.platform === 'workbuddy' &&
      t.reply &&
      (await require('./workbuddy-session').workbuddy.available(t.sessionId))
    )
      results.set(t.id, 'online');
  }
  return results;
}

const labels = {
  online: '原会话在线',
  busy: '原会话执行中',
  unloaded: '平台在线，原会话未加载',
  registered: '收件通道已登记，在线待核实',
  host: '平台在线，原会话待核实',
  unknown: '原会话在线状态待核实',
  watching: '仅通知，原会话在线状态待核实',
};

function createRuntime({ mode, clock = Date.now, probe, identity, replies }) {
  const started = clock();
  let lastTick, checked, gap, recovered, down, pending;
  let results = new Map();
  let generation = 0;
  let bot = false;
  const reads = new WeakMap();
  function invalidate() {
    generation++;
    checked = undefined;
    bot = false;
    results.clear();
  }
  function pulse(state) {
    const now = clock();
    const interrupted = lastTick != null && !fresh(now, lastTick, GAP_MS);
    if (interrupted) {
      gap = Math.max(0, Math.round((now - lastTick) / 1000));
      down = lastTick;
      invalidate();
    }
    lastTick = now;
    if (replies && state !== 'connected') {
      if (down == null) {
        down = now;
        invalidate();
      }
    } else if (down != null && !interrupted) {
      recovered = now;
      down = undefined;
      invalidate();
    }
    return interrupted;
  }
  function observe(target, ok) {
    reads.set(target, { ok, at: clock() });
  }
  function refresh(targets, force = false) {
    if (!probe || !identity) return Promise.resolve();
    if (pending) return pending;
    if (!force && fresh(clock(), checked, PROBE_MS)) return Promise.resolve();
    const epoch = generation;
    const input = targets.map(({ platform, sessionId, id, reply }) => ({ platform, sessionId, id, reply }));
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => resolve([null, new Map()]), 6000);
    });
    pending = Promise.race([
      deadline,
      Promise.all([
        Promise.resolve()
          .then(identity)
          .catch(() => null),
        Promise.resolve()
          .then(() => probe(input))
          .catch(() => new Map()),
      ]),
    ])
      .then(([owner, map]) => {
        if (generation !== epoch) return;
        results = map;
        bot = !!owner;
        checked = clock();
      })
      .finally(() => {
        clearTimeout(timer);
        pending = null;
      });
    return pending;
  }
  function targetStatus(target) {
    const read = reads.get(target);
    const readable = read?.ok === true && fresh(clock(), read.at, GAP_MS);
    const state = fresh(clock(), checked, PROBE_MS * 2) ? results.get(target.id) : null;
    const online = readable && ['online', 'busy'].includes(state);
    const detail = !readable
      ? read?.ok === false
        ? '会话记录读取失败'
        : '等待扫描会话记录'
      : labels[state] || (target.reply ? labels.unknown : labels.watching);
    return { readable, online, detail };
  }
  function snapshot(targets, listener, broken) {
    const now = clock();
    const heartbeat = fresh(now, lastTick, GAP_MS) && down == null;
    const connected = !replies || listener.state === 'connected';
    const online = targets.filter((t) => targetStatus(t).online).length;
    const verified = bot && fresh(now, checked, 2 * PROBE_MS);
    const ready = heartbeat && connected && verified && !broken && online > 0 && online === targets.length;
    const sleepSafe = mode === 'always-on' && ready;
    const detail =
      mode === 'local'
        ? '本机睡眠会暂停收发，唤醒后自动检查连接。'
        : !heartbeat || !connected
          ? '常驻节点连接尚未恢复，请检查网络。'
          : !verified
            ? '常驻节点尚未确认飞书连接，请运行配置自检。'
            : !targets.length
              ? '常驻节点尚无绑定会话。'
              : broken
                ? '群或会话同步异常，请检查绑定。'
                : !sleepSafe
                  ? '部分原会话未确认在线，请检查对应 Agent。'
                  : '常驻节点与已绑定原会话当前在线。';
    return {
      mode,
      sleepSafe,
      lastSeen: iso(lastTick ?? started),
      heartbeat,
      detail,
      online,
      ...(checked != null ? { checkedAt: iso(checked) } : {}),
      ...(gap != null ? { gapSeconds: gap } : {}),
      ...(recovered != null ? { recoveredAt: iso(recovered) } : {}),
    };
  }
  return { pulse, observe, refresh, targetStatus, snapshot, invalidate };
}

// Use one SDK connection. Leave normal network retries to the SDK and replace only
// terminal/idle clients, stalled handshakes or a socket held across a sleep gap.
function supervise({ listen, state, clock = Date.now }) {
  let close,
    stopped = false,
    since = clock(),
    last,
    attempt = 0,
    retryAt = 0;
  function start() {
    const old = close;
    close = undefined;
    old?.();
    if (stopped) return;
    try {
      close = listen();
    } catch {
      /* A later pulse will retry. */
    }
    last = undefined;
    since = clock();
    retryAt = since + Math.min(120000, 5000 * 2 ** Math.min(attempt++, 5));
  }
  start();
  return {
    pulse(gap = false) {
      if (stopped) return;
      const now = clock();
      const current = close ? state() : 'failed';
      if (current !== last) {
        since = now;
        last = current;
      }
      if (gap) {
        start();
        return;
      }
      if (current === 'connected') {
        attempt = 0;
        retryAt = 0;
        return;
      }
      const grace = current === 'reconnecting' ? 180000 : current === 'connecting' ? 45000 : 5000;
      if (now >= retryAt && now - since >= grace) start();
    },
    stop() {
      stopped = true;
      close?.();
      close = undefined;
    },
  };
}

// Fixed durations only. The OS assertion is owned by this server and never alters system settings.
function createAwake({ platform = process.platform, clock = Date.now, launch = spawn } = {}) {
  const supported = platform === 'darwin';
  let current,
    stopped = false;
  function release() {
    const previous = current;
    current = undefined;
    previous?.child.kill();
  }
  function status() {
    if (current && clock() >= current.until) release();
    return { supported, ...(current?.ready ? { until: iso(current.until) } : {}) };
  }
  async function set(minutes) {
    if (!supported || stopped || ![0, 30, 60, 120, 240].includes(minutes)) throw Error('Unsupported duration');
    if (!minutes) {
      release();
      return;
    }
    if (current) throw Error('Already active');
    const child = launch('/usr/bin/caffeinate', ['-i', '-t', String(minutes * 60), '-w', String(process.pid)], {
      stdio: 'ignore',
    });
    const lease = { child, until: clock() + minutes * 60000 };
    current = lease;
    await new Promise((resolve, reject) => {
      const ended = () => {
        if (current === lease) current = undefined;
        reject(Error('Awake unavailable'));
      };
      child.once('exit', ended);
      child.once('error', ended);
      child.once('spawn', () => {
        if (current !== lease) return reject(Error('Cancelled'));
        lease.ready = true;
        resolve();
      });
    });
  }
  return {
    status,
    set,
    stop() {
      stopped = true;
      release();
    },
  };
}

module.exports = { createRuntime, inspectAgents, supervise, createAwake };
