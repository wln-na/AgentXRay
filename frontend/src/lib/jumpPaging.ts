// Backward paging loop for "jump to message": keeps fetching older transcript
// pages until the target is mounted (or cached), the caller aborts, or the
// transcript runs out. Kept free of DOM/query-client access so it can be
// unit-tested with fakes (test/jump-paging.test.js, via public/js/pure.js).

export interface JumpPagingDeps {
  msgId: string;
  /** true once a newer jump / session switch superseded this one */
  isStale: () => boolean;
  /** DOM probe: the anchor element is mounted */
  hasAnchor: () => boolean;
  /** null = transcript not in the query cache yet (still loading) */
  readCache: () => { hasMessage: (id: string) => boolean; hasMoreBefore: () => boolean } | null;
  /** fetch ONE older page, return how many messages it appended (0 = nothing more) */
  loadOlder: (limit: number) => Promise<number>;
  maxSteps?: number;
  pageSize?: number;
  waitFor?: (ms: number) => Promise<void>;
}

export type JumpPagingResult = 'anchored' | 'stale' | 'exhausted';

// Hard ceiling on the loop's iterations (page fetches + waiting for a transcript
// that is still loading), so a stale id cannot spin forever.
const DEFAULT_MAX_STEPS = 80;
// The jump pages backwards with the largest page the API allows (200): a target
// 1 200 messages back is 6 round-trips instead of 20. The manual "load earlier"
// button keeps the smaller MSG_BATCH_SIZE so one click adds one screenful.
const DEFAULT_PAGE_SIZE = 200;

const defaultWaitFor = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export async function pageUntilAnchor(deps: JumpPagingDeps): Promise<JumpPagingResult> {
  const { msgId, isStale, hasAnchor, readCache, loadOlder } = deps;
  const maxSteps = deps.maxSteps ?? DEFAULT_MAX_STEPS;
  const pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE;
  const waitFor = deps.waitFor ?? defaultWaitFor;
  for (let step = 0; step < maxSteps; step += 1) {
    if (hasAnchor()) return 'anchored';
    if (isStale()) return 'stale';
    const cache = readCache();
    if (!cache) {
      // Transcript not fetched yet: the reveal retries cover this window.
      await waitFor(64);
      continue;
    }
    if (cache.hasMessage(msgId)) return 'anchored';
    if (!cache.hasMoreBefore()) return 'exhausted';
    const appended = await loadOlder(pageSize);
    if (appended === 0) return 'exhausted';
    // Let the newly merged page commit before the next probe.
    await waitFor(0);
  }
  return hasAnchor() ? 'anchored' : 'exhausted';
}
