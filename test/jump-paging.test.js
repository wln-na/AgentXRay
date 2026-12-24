// Backward jump paging loop (frontend/src/lib/jumpPaging.ts, via public/js/pure.js).
// All fakes: no DOM, no network, and a `waitFor` stub so no timer ever fires.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { pageUntilAnchor } = require(path.join(__dirname, '..', 'public', 'js', 'pure.js'));

const TARGET = 'msg_target';
const PAGE_SIZE = 200;

// Builds deps where the cache starts with `loadedPages` pages worth of messages
// (none of them the target) and every `loadOlder` call appends `perPage` more.
// `hasMessage` only reports the target once `pagesUntilHit` pages were loaded.
function makeDeps(opts = {}) {
  const {
    anchorMounted = false,
    cachedFromStart = null, // null = transcript not fetched yet
    hasMessageFromStart = false,
    pagesUntilHit = Number.POSITIVE_INFINITY,
    perPage = 60,
    hasMore = true,
    maxSteps,
    pageSize,
    staleAfterFirstLoad = false,
  } = opts;

  const waits = [];
  const loadCalls = [];
  let pagesLoaded = 0;
  let probes = 0;

  const state = { stale: false };

  const deps = {
    msgId: TARGET,
    isStale: () => state.stale,
    hasAnchor: () => anchorMounted,
    readCache: () => {
      probes += 1;
      if (cachedFromStart === null && pagesLoaded === 0) return null;
      return {
        hasMessage: (id) => id === TARGET && (hasMessageFromStart || pagesLoaded >= pagesUntilHit),
        hasMoreBefore: () => (typeof hasMore === 'function' ? hasMore() : hasMore),
      };
    },
    loadOlder: async (limit) => {
      loadCalls.push(limit);
      // Callers can flip `state.stale` from the outside to cancel mid-loop.
      if (loadCalls.length >= 1 && staleAfterFirstLoad) state.stale = true;
      if (!hasMore) return 0;
      pagesLoaded += 1;
      return perPage;
    },
    waitFor: async (ms) => {
      waits.push(ms);
    },
  };
  if (maxSteps !== undefined) deps.maxSteps = maxSteps;
  if (pageSize !== undefined) deps.pageSize = pageSize;
  return {
    deps,
    loadCalls,
    waits,
    state,
    get probes() {
      return probes;
    },
  };
}

test('anchor already mounted → anchored, no page fetched', async () => {
  const ctx = makeDeps({ anchorMounted: true });

  assert.equal(await pageUntilAnchor(ctx.deps), 'anchored');
  assert.equal(ctx.loadCalls.length, 0);
});

test('id already in the cache but not yet in the DOM → anchored, no page fetched', async () => {
  const ctx = makeDeps({ cachedFromStart: { size: 60 }, hasMessageFromStart: true });

  assert.equal(await pageUntilAnchor(ctx.deps), 'anchored');
  assert.equal(ctx.loadCalls.length, 0);
});

test('id appears only after 2 pages → anchored, 2 fetches at pageSize', async () => {
  const ctx = makeDeps({
    cachedFromStart: { size: 60 },
    pagesUntilHit: 2,
    pageSize: PAGE_SIZE,
  });

  assert.equal(await pageUntilAnchor(ctx.deps), 'anchored');
  assert.equal(ctx.loadCalls.length, 2);
  assert.deepEqual(ctx.loadCalls, [PAGE_SIZE, PAGE_SIZE]);
});

test('hasMoreBefore false → exhausted, no page fetched', async () => {
  const ctx = makeDeps({ cachedFromStart: { size: 60 }, hasMore: false });

  assert.equal(await pageUntilAnchor(ctx.deps), 'exhausted');
  assert.equal(ctx.loadCalls.length, 0);
});

test('loadOlder returns 0 appended → exhausted', async () => {
  const ctx = makeDeps({ cachedFromStart: { size: 60 }, perPage: 0 });

  assert.equal(await pageUntilAnchor(ctx.deps), 'exhausted');
  assert.equal(ctx.loadCalls.length, 1);
});

test('isStale mid-loop → stale, and the loop stops fetching', async () => {
  // The first page fetch succeeds, then the caller cancels (a newer jump /
  // session switch); the next staleness check must end the loop.
  const ctx = makeDeps({ cachedFromStart: { size: 60 }, staleAfterFirstLoad: true, maxSteps: 20 });

  assert.equal(await pageUntilAnchor(ctx.deps), 'stale');
  assert.equal(ctx.loadCalls.length, 1);
});

test('cache stays null → waits 64ms per step and gives up after maxSteps', async () => {
  const probeCtx = makeDeps({ cachedFromStart: null, maxSteps: 5 });

  assert.equal(await pageUntilAnchor(probeCtx.deps), 'exhausted');
  // One step per iteration: 5 probes, each of which waited 64ms and fetched nothing.
  assert.equal(probeCtx.probes, 5);
  assert.deepEqual(probeCtx.waits, [64, 64, 64, 64, 64]);
  assert.equal(probeCtx.loadCalls.length, 0);
});

test('default step budget is 80 iterations', async () => {
  const ctx = makeDeps({ cachedFromStart: null });

  assert.equal(await pageUntilAnchor(ctx.deps), 'exhausted');
  assert.equal(ctx.probes, 80);
  assert.equal(ctx.loadCalls.length, 0);
});

test('step budget: msgId never found while pages keep returning messages → exhausted after maxSteps', async () => {
  const ctx = makeDeps({ cachedFromStart: { size: 60 }, pagesUntilHit: Number.POSITIVE_INFINITY, maxSteps: 7 });

  assert.equal(await pageUntilAnchor(ctx.deps), 'exhausted');
  assert.equal(ctx.loadCalls.length, 7);
  // One frame-yield wait after each successful page.
  assert.deepEqual(ctx.waits, [0, 0, 0, 0, 0, 0, 0]);
});
