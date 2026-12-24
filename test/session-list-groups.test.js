const assert = require('node:assert/strict');
const { describe, it } = require('node:test');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');

const frontend = path.resolve(__dirname, '../frontend');
let helpers;
function loadHelpers() {
  if (helpers) return helpers;
  const built = buildSync({
    absWorkingDir: frontend,
    stdin: {
      contents: `export * from './src/views/sessions/sessionListGroups';`,
      resolveDir: frontend,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
  });
  const loaded = new Module(__filename, module);
  loaded._compile(built.outputFiles[0].text, __filename);
  helpers = loaded.exports;
  return helpers;
}
function session(id, cwd = '/work/app', extra = {}) {
  return { id, cwd, title: id, ...extra };
}
function fixture() {
  return Array.from({ length: 8 }, (_, i) => session(`s${i}`));
}

describe('workspace session grouping', () => {
  it('keeps full paths distinct, normalizes trailing separators, and groups unknown projects', () => {
    const { groupSessions } = loadHelpers();
    const groups = groupSessions(
      [
        session('a', '/work/app'),
        session('b', '/other/app'),
        session('c', '/work/app/'),
        session('d', ''),
        session('e', null),
      ],
      'codex'
    );
    assert.deepEqual(
      groups.map((g) => [g.key, g.name, g.sessions.map((s) => s.id)]),
      [
        ['cwd:/work/app', 'app', ['a', 'c']],
        ['cwd:/other/app', 'app', ['b']],
        ['unassigned-project', '未归属项目', ['d', 'e']],
      ]
    );
    assert.equal(groups[1].path, '/other/app');
  });

  it('uses platform project identity and preserves server/search ordering', () => {
    const { groupSessions } = loadHelpers();
    const groups = groupSessions(
      [
        session('b', '', { projectId: 'two', projectName: 'app' }),
        session('a', '', { projectId: 'one', projectName: 'app' }),
        session('c', '', { projectId: 'two', projectName: 'app' }),
      ],
      'doubao'
    );
    assert.deepEqual(
      groups.map((g) => g.key),
      ['doubao:two', 'doubao:one']
    );
    assert.deepEqual(
      groups[0].sessions.map((s) => s.id),
      ['b', 'c']
    );
  });

  it('defaults to five sessions with accurate remaining counts and stable flattened keys', () => {
    const { groupSessions, initialGroupState, flattenSessionGroups } = loadHelpers();
    const groups = groupSessions(fixture(), 'codex');
    const rows = flattenSessionGroups(groups, initialGroupState(), false);
    assert.deepEqual(
      rows.map((r) => r.kind),
      ['group', ...Array(5).fill('session'), 'more']
    );
    assert.equal(rows.at(-1).remaining, 3);
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
    const next = flattenSessionGroups(
      groupSessions([...fixture(), session('s8')], 'codex'),
      initialGroupState(),
      false
    );
    assert.deepEqual(
      next.slice(0, 6).map((r) => r.key),
      rows.slice(0, 6).map((r) => r.key)
    );
  });

  it('reveals an externally selected hidden session once, respecting subsequent manual collapse', () => {
    const { groupSessions, initialGroupState, syncGroupState, toggleGroup, flattenSessionGroups } = loadHelpers();
    const groups = groupSessions(fixture(), 'codex');
    let state = syncGroupState(initialGroupState(), groups, 's7', 'codex', '');
    assert.equal(flattenSessionGroups(groups, state, false).filter((r) => r.kind === 'session').length, 8);
    state = toggleGroup(state, groups[0].key);
    assert.equal(syncGroupState(state, groupSessions(fixture(), 'codex'), 's7', 'codex', ''), state);
    assert.deepEqual(
      flattenSessionGroups(groups, state, false).map((r) => r.kind),
      ['group']
    );
    state = syncGroupState(state, groups, 's6', 'codex', '');
    assert.ok(flattenSessionGroups(groups, state, false).some((r) => r.session?.id === 's6'));
  });

  it('reveals search hits beyond five, but lets users collapse results until the search changes', () => {
    const { groupSessions, initialGroupState, syncGroupState, toggleGroup, flattenSessionGroups } = loadHelpers();
    const groups = groupSessions(fixture(), 'codex');
    let state = syncGroupState(initialGroupState(), groups, '', 'codex', 'needle');
    assert.equal(flattenSessionGroups(groups, state, true).length, 9);
    state = toggleGroup(state, groups[0].key);
    assert.equal(syncGroupState(state, groups, '', 'codex', 'needle'), state);
    assert.equal(flattenSessionGroups(groups, state, true).length, 1);
    state = syncGroupState(state, groups, '', 'codex', 'different');
    assert.equal(flattenSessionGroups(groups, state, true).length, 9);
  });

  it('supports show remaining, deferred selection arrival, and resets state for another scope', () => {
    const { groupSessions, initialGroupState, syncGroupState, expandGroup, flattenSessionGroups } = loadHelpers();
    const groups = groupSessions(fixture(), 'codex');
    let state = syncGroupState(initialGroupState(), [], 's7', 'codex', '');
    state = syncGroupState(state, groups, 's7', 'codex', '');
    assert.equal(flattenSessionGroups(groups, state, false).length, 9);
    state = syncGroupState(state, groups, '', 'claude-code', '');
    assert.equal(flattenSessionGroups(groups, state, false).length, 7);
    state = expandGroup(state, groups[0].key);
    assert.equal(flattenSessionGroups(groups, state, false).length, 9);
  });

  it('navigates only visible sessions and returns flattened indexes for virtualization', () => {
    const { groupSessions, initialGroupState, flattenSessionGroups, toggleGroup, nextSessionRow } = loadHelpers();
    const groups = groupSessions([...fixture(), session('other', '/other')], 'codex');
    const rows = flattenSessionGroups(groups, initialGroupState(), false);
    assert.equal(nextSessionRow(rows, 's4', 'ArrowDown'), 8);
    assert.equal(nextSessionRow(rows, 'other', 'ArrowUp'), 5);
    assert.equal(nextSessionRow(rows, 'other', 'ArrowDown'), 8);
    const collapsed = flattenSessionGroups(groups, toggleGroup(initialGroupState(), groups[0].key), false);
    assert.equal(nextSessionRow(collapsed, 's4', 'ArrowDown'), 2);
    assert.equal(nextSessionRow([], '', 'ArrowDown'), -1);
  });

  it('keeps a selected row visible when new sessions move it past the cap', () => {
    const { groupSessions, initialGroupState, syncGroupState, flattenSessionGroups } = loadHelpers();
    let state = syncGroupState(initialGroupState(), groupSessions(fixture(), 'codex'), 's4', 'codex', '');
    const groups = groupSessions([session('new'), ...fixture()], 'codex');
    state = syncGroupState(state, groups, 's4', 'codex', '');
    assert.ok(flattenSessionGroups(groups, state, false).some((row) => row.session?.id === 's4'));
  });

  it('does not reopen a manually collapsed selection after a temporary empty response', () => {
    const { groupSessions, initialGroupState, syncGroupState, toggleGroup } = loadHelpers();
    const groups = groupSessions(fixture(), 'codex');
    const selected = syncGroupState(initialGroupState(), groups, 's7', 'codex', '');
    const collapsed = toggleGroup(selected, groups[0].key);
    const empty = syncGroupState(collapsed, [], 's7', 'codex', '');
    assert.equal(syncGroupState(empty, groups, 's7', 'codex', ''), collapsed);
  });

  it('formats compact relative ages with safe unknown and future timestamps', () => {
    const { compactSessionAge } = loadHelpers();
    const now = Date.parse('2026-11-30T12:00:00Z');
    assert.equal(compactSessionAge(null, now), '时间未知');
    assert.equal(compactSessionAge(Number.NaN, now), '时间未知');
    assert.equal(compactSessionAge(now + 60_000, now), '刚刚');
    assert.equal(compactSessionAge(now - 120_000, now), '2分钟');
    assert.equal(compactSessionAge(now - 3_600_000, now), '1小时');
    assert.equal(compactSessionAge(now - 9 * 86_400_000, now), '9天');
    assert.equal(compactSessionAge(now - 31 * 86_400_000, now), '1个月');
    assert.equal(compactSessionAge(now - 366 * 86_400_000, now), '1年');
  });
});

function selectionInput(extra = {}) {
  return {
    scopeKey: 'codex:/logs:all',
    selectedId: 'older',
    loaded: [session('new')],
    visible: [session('new')],
    ready: true,
    error: false,
    fetching: false,
    hasNextPage: true,
    nextCursor: 'page-2',
    ...extra,
  };
}

describe('selection reconciliation across cursor pages', () => {
  it('retains a new explicit ID, requests each cursor once, and stops when found', () => {
    const { reconcileSessionSelection } = loadHelpers();
    let result = reconcileSessionSelection(null, selectionInput());
    assert.equal(result.action.kind, 'load');
    assert.equal(result.state.pendingId, 'older');
    result = reconcileSessionSelection(result.state, selectionInput());
    assert.equal(result.action.kind, 'wait', 'effect replay must not request the same cursor');
    result = reconcileSessionSelection(result.state, selectionInput({ fetching: true, nextCursor: 'page-3' }));
    assert.equal(result.action.kind, 'wait');
    result = reconcileSessionSelection(result.state, selectionInput({ nextCursor: 'page-3' }));
    assert.equal(result.action.kind, 'load');
    result = reconcileSessionSelection(
      result.state,
      selectionInput({
        loaded: [session('new'), session('older')],
        visible: [session('new'), session('older')],
      })
    );
    assert.equal(result.action.kind, 'wait');
    assert.equal(result.state.pendingId, null);
    result = reconcileSessionSelection(result.state, selectionInput());
    assert.deepEqual(result.action, { kind: 'select', id: 'new' }, 'do not chase a previously found ID on polling');
  });

  it('falls back only on exhaustion and does not interpret its own fallback as another jump', () => {
    const { reconcileSessionSelection } = loadHelpers();
    const pending = reconcileSessionSelection(null, selectionInput()).state;
    const result = reconcileSessionSelection(pending, selectionInput({ hasNextPage: false, nextCursor: null }));
    assert.deepEqual(result.action, { kind: 'select', id: 'new' });
    assert.equal(result.state.selectedId, 'new');
    assert.equal(result.state.pendingId, null);
    assert.deepEqual(
      reconcileSessionSelection(
        null,
        selectionInput({
          loaded: [],
          visible: [],
          hasNextPage: false,
          nextCursor: null,
        })
      ).action,
      { kind: 'select', id: '' }
    );
  });

  it('cancels a pending jump on filter/root/archive changes without paging the carried selection', () => {
    const { reconcileSessionSelection } = loadHelpers();
    const previous = reconcileSessionSelection(null, selectionInput()).state;
    for (const scopeKey of ['project:other', 'date:2025', 'search:query', 'codex:/other', 'archived:true']) {
      const loading = reconcileSessionSelection(previous, selectionInput({ scopeKey, ready: false }));
      assert.equal(loading.action.kind, 'wait');
      assert.equal(loading.state.pendingId, null);
      const ready = reconcileSessionSelection(loading.state, selectionInput({ scopeKey }));
      assert.deepEqual(ready.action, { kind: 'select', id: 'new' });
    }
  });

  it('honors a new picker ID and scope arriving together, even before data or after errors', () => {
    const { reconcileSessionSelection } = loadHelpers();
    const previous = reconcileSessionSelection(null, selectionInput({ selectedId: 'new' })).state;
    let result = reconcileSessionSelection(previous, selectionInput({ scopeKey: 'other-root', ready: false }));
    assert.equal(result.action.kind, 'wait');
    assert.equal(result.state.pendingId, 'older');
    result = reconcileSessionSelection(result.state, selectionInput({ scopeKey: 'other-root', error: true }));
    assert.equal(result.action.kind, 'wait');
    result = reconcileSessionSelection(result.state, selectionInput({ scopeKey: 'other-root' }));
    assert.equal(result.action.kind, 'load');
  });

  it('waits during fetching and errors; permits one retry after query recovery', () => {
    const { reconcileSessionSelection } = loadHelpers();
    let result = reconcileSessionSelection(null, selectionInput({ fetching: true }));
    assert.equal(result.action.kind, 'wait');
    result = reconcileSessionSelection(result.state, selectionInput());
    assert.equal(result.action.kind, 'load');
    result = reconcileSessionSelection(result.state, selectionInput({ error: true }));
    assert.equal(result.action.kind, 'wait');
    result = reconcileSessionSelection(result.state, selectionInput());
    assert.equal(result.action.kind, 'load');
    assert.equal(reconcileSessionSelection(result.state, selectionInput()).action.kind, 'wait');
  });

  it('never pages for empty IDs or a loaded session excluded by the current filters', () => {
    const { reconcileSessionSelection } = loadHelpers();
    assert.deepEqual(reconcileSessionSelection(null, selectionInput({ selectedId: '' })).action, {
      kind: 'select',
      id: 'new',
    });
    assert.deepEqual(reconcileSessionSelection(null, selectionInput({ loaded: [session('older')] })).action, {
      kind: 'select',
      id: 'new',
    });
  });

  it('abandons an old pending target when another external selection arrives', () => {
    const { reconcileSessionSelection } = loadHelpers();
    const previous = reconcileSessionSelection(null, selectionInput()).state;
    const result = reconcileSessionSelection(previous, selectionInput({ selectedId: 'different' }));
    assert.equal(result.action.kind, 'load');
    assert.equal(result.state.pendingId, 'different');
    assert.equal(result.state.selectedId, 'different');
  });
});
