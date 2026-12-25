// Display projection only. /api/work-items owns membership, lifecycle and order.
// Keep execution/voice state separate from the Attention snapshot.
function projectBubbleItems(items) {
  return items.map(({ work_item_id, title, platform, kind, priority, reason }) => ({
    work_item_id,
    title,
    platform,
    kind,
    priority,
    reason,
  }));
}

function createWorkItemBubbles({ loadItems, onChange = () => {}, onError = () => {} }) {
  let state = { revision: 0, items: [] };
  let digest = null;
  let inflight = null;
  let dirty = false;
  let stopped = false;

  function refresh() {
    if (stopped) return Promise.resolve(state);
    dirty = true;
    if (inflight) return inflight;
    inflight = Promise.resolve()
      .then(async () => {
        do {
          dirty = false;
          try {
            const result = await loadItems();
            // An invalidation during the request requires a fresh response.
            if (stopped || dirty) continue;
            if (
              result?.ok === false ||
              !Array.isArray(result?.items) ||
              !result.items.every(
                (item) =>
                  item &&
                  ['work_item_id', 'title', 'platform', 'kind', 'priority', 'reason'].every(
                    (key) => typeof item[key] === 'string'
                  ) &&
                  item.work_item_id.length > 0
              )
            ) {
              onError(new Error(result?.error || 'Invalid Work Item snapshot'));
              continue;
            }
            const items = projectBubbleItems(result.items);
            // Server snapshot_version excludes text and ordering. Compare the
            // ordered display projection and publish our own monotonic revision.
            const nextDigest = JSON.stringify(items);
            if (nextDigest !== digest) {
              digest = nextDigest;
              state = { revision: state.revision + 1, items };
              onChange(state);
            }
          } catch (error) {
            if (!stopped) onError(error);
          }
        } while (dirty && !stopped);
        return state;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  return {
    refresh,
    invalidate: () => {
      if (inflight && !stopped) dirty = true;
    },
    snapshot: () => state,
    stop: () => {
      stopped = true;
      dirty = false;
    },
  };
}

module.exports = { createWorkItemBubbles, projectBubbleItems };
