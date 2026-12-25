const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../lib/triage'), 'utf8');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function nextTurn() {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Only triage's source is loaded; all dependencies and the clock are isolated. */
function harness({
  platforms,
  readAgents = async () => [],
  listSessionsForAgent = async () => [],
  initialTime = 1_000_000,
} = {}) {
  let now = initialTime;
  const scans = [];
  const dependencies = {
    './platforms': {
      PLATFORMS: platforms || {
        codex: {
          id: 'codex',
          defaultDir: () => '/unused/codex',
          list: () => {
            const scan = deferred();
            scans.push(scan);
            return scan.promise;
          },
        },
      },
    },
    './config': { readAgents },
    './platforms/openclaw': { listSessionsForAgent },
    './task-index': { listTaskSummaries: async () => [] },
    './session-lifecycle': { listLifecycleRecords: async () => [], keyOf: () => '' },
  };
  const module = { exports: {} };
  vm.runInNewContext(
    source,
    {
      module,
      require: (id) => {
        assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency: ${id}`);
        return dependencies[id];
      },
      Date: class extends Date {
        static now() {
          return now;
        }
      },
    },
    { filename: 'lib/triage.js' }
  );
  return { ...module.exports, scans, advance: (ms) => (now += ms) };
}

function rows(title) {
  return [{ id: 's1', title }];
}

describe('triage session metadata cache', () => {
  it('shares a single cold enumeration and the resulting map across concurrent callers', async () => {
    const cache = harness();
    const first = cache.loadSessionMeta();
    const second = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 1);

    cache.scans[0].resolve(rows('current'));
    const [a, b] = await Promise.all([first, second]);
    assert.strictEqual(a, b);
    assert.equal(a.get('codex\0s1').title, 'current');
    assert.strictEqual(await cache.loadSessionMeta(), a);
    assert.equal(cache.scans.length, 1);
  });

  it('returns the newest map to old readers when the new scan finishes before the old scan', async () => {
    const cache = harness();
    const old = cache.loadSessionMeta();
    const oldPeer = cache.loadSessionMeta();
    cache.invalidateSessionMeta();
    const current = cache.loadSessionMeta();
    const currentPeer = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2);

    cache.scans[1].resolve(rows('newest'));
    const newest = await current;
    assert.strictEqual(await currentPeer, newest);
    assert.equal(newest.get('codex\0s1').title, 'newest');
    cache.scans[0].resolve(rows('obsolete'));

    assert.strictEqual(await old, newest);
    assert.strictEqual(await oldPeer, newest);
    assert.strictEqual(await cache.loadSessionMeta(), newest);
    assert.equal(cache.scans.length, 2);
  });

  it('joins the current in-flight scan when an invalidated scan finishes first', async () => {
    const cache = harness();
    let oldSettled = false;
    const old = cache.loadSessionMeta().then((entries) => {
      oldSettled = true;
      return entries;
    });
    cache.invalidateSessionMeta();
    const current = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2);

    cache.scans[0].resolve(rows('obsolete'));
    await nextTurn();
    assert.equal(oldSettled, false);
    const peer = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2, 'old cleanup must not clear the current in-flight scan');

    cache.scans[1].resolve(rows('newest'));
    const newest = await current;
    assert.strictEqual(await old, newest);
    assert.strictEqual(await peer, newest);
    assert.equal(newest.get('codex\0s1').title, 'newest');
  });

  it('reloads after invalidation even if no new caller has started a scan', async () => {
    const cache = harness();
    const old = cache.loadSessionMeta();
    cache.invalidateSessionMeta();
    cache.scans[0].resolve(rows('obsolete'));
    await nextTurn();
    assert.equal(cache.scans.length, 2);

    cache.scans[1].resolve(rows('reloaded'));
    const entries = await old;
    assert.equal(entries.get('codex\0s1').title, 'reloaded');
    assert.strictEqual(await cache.loadSessionMeta(), entries);
  });

  it('follows repeated invalidations until readers reach the current generation', async () => {
    const cache = harness();
    const first = cache.loadSessionMeta();
    cache.invalidateSessionMeta();
    const second = cache.loadSessionMeta();
    cache.invalidateSessionMeta();
    const third = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 3);

    cache.scans[1].resolve(rows('middle'));
    cache.scans[0].resolve(rows('oldest'));
    await nextTurn();
    assert.equal(cache.scans.length, 3);
    cache.scans[2].resolve(rows('newest'));
    const newest = await third;
    assert.strictEqual(await first, newest);
    assert.strictEqual(await second, newest);
    assert.equal(newest.get('codex\0s1').title, 'newest');
  });

  it('starts the 15-second TTL at completion and shares the refresh at expiry', async () => {
    const cache = harness();
    const first = cache.loadSessionMeta();
    cache.advance(20_000);
    cache.scans[0].resolve(rows('initial'));
    const initial = await first;
    cache.advance(14_999);
    assert.strictEqual(await cache.loadSessionMeta(), initial);
    assert.equal(cache.scans.length, 1);

    cache.advance(1);
    const refresh = cache.loadSessionMeta();
    const peer = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2);
    cache.scans[1].resolve(rows('refreshed'));
    const refreshed = await refresh;
    assert.notStrictEqual(refreshed, initial);
    assert.strictEqual(await peer, refreshed);
    assert.equal(refreshed.get('codex\0s1').title, 'refreshed');
  });

  it('caches an empty result until TTL expiry and invalidates a warm cache immediately', async () => {
    const cache = harness({ initialTime: 0 });
    const first = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 1);
    cache.scans[0].resolve([]);
    const empty = await first;
    assert.equal(empty.size, 0);
    cache.advance(14_999);
    assert.strictEqual(await cache.loadSessionMeta(), empty);
    assert.equal(cache.scans.length, 1);

    cache.invalidateSessionMeta();
    const refresh = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2);
    cache.scans[1].resolve(rows('after invalidation'));
    assert.equal((await refresh).get('codex\0s1').title, 'after invalidation');
  });

  it('keeps readable metadata when directories, platform reads, or individual agents fail', async () => {
    let attempts = 0;
    const cache = harness({
      platforms: {
        codex: { id: 'codex', defaultDir: () => '/unused', list: async () => rows('readable') },
        unreadable: {
          id: 'unreadable',
          defaultDir: () => '/unused',
          list: async () => {
            attempts += 1;
            throw new Error('unreadable platform');
          },
        },
        brokenDir: {
          id: 'brokenDir',
          defaultDir: () => {
            throw new Error('unreadable directory');
          },
          list: async () => [],
        },
        openclaw: { id: 'openclaw', defaultDir: () => '/unused', needsAgent: true },
      },
      readAgents: async () => ['writer', 'broken'],
      listSessionsForAgent: async (_dir, agent) => {
        if (agent === 'broken') throw new Error('unreadable agent');
        return rows('agent metadata');
      },
    });
    const [entries, peer] = await Promise.all([cache.loadSessionMeta(), cache.loadSessionMeta()]);
    assert.strictEqual(entries, peer);
    assert.equal(entries.size, 2);
    assert.equal(entries.get('codex\0s1').title, 'readable');
    assert.equal(entries.get('openclaw\0s1').agent, 'writer');
    assert.equal(attempts, 1);
    assert.strictEqual(await cache.loadSessionMeta(), entries);
    cache.advance(15_000);
    assert.notStrictEqual(await cache.loadSessionMeta(), entries);
    assert.equal(attempts, 2);
  });

  it('clears a rejected scan so concurrent callers can retry successfully', async () => {
    const cache = harness();
    const failure = new Error('projection failed');
    const first = cache.loadSessionMeta();
    const peer = cache.loadSessionMeta();
    const rejections = [assert.rejects(first, failure), assert.rejects(peer, failure)];
    assert.equal(cache.scans.length, 1);
    cache.scans[0].resolve([
      {
        id: 's1',
        get title() {
          throw failure;
        },
      },
    ]);
    await Promise.all(rejections);

    const retry = cache.loadSessionMeta();
    const retryPeer = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2);
    cache.scans[1].resolve(rows('recovered'));
    const recovered = await retry;
    assert.strictEqual(await retryPeer, recovered);
    assert.equal(recovered.get('codex\0s1').title, 'recovered');
  });

  it('rejoins the current generation even when the invalidated scan rejects', async () => {
    const cache = harness();
    const old = cache.loadSessionMeta();
    cache.invalidateSessionMeta();
    const current = cache.loadSessionMeta();
    assert.equal(cache.scans.length, 2);
    cache.scans[1].resolve(rows('newest'));
    const newest = await current;
    cache.scans[0].resolve([
      {
        id: 's1',
        get title() {
          throw new Error('obsolete projection failed');
        },
      },
    ]);

    assert.strictEqual(await old, newest);
    assert.strictEqual(await cache.loadSessionMeta(), newest);
    assert.equal(cache.scans.length, 2);
  });
});
