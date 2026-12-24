const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { buildSync } = require('../frontend/node_modules/esbuild');

const FRONTEND = path.join(__dirname, '..', 'frontend');
const bundle = buildSync({
  absWorkingDir: FRONTEND,
  stdin: {
    contents: `export * from './src/views/sessions/sessionPicker';`,
    resolveDir: FRONTEND,
    sourcefile: 'session-picker-test-entry.ts',
    loader: 'ts',
  },
  alias: { '@': path.join(FRONTEND, 'src') },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
}).outputFiles[0].text;

function loadPicker() {
  const filename = path.join(__dirname, 'session-picker.production.cjs');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(__dirname);
  loaded._compile(bundle, filename);
  return loaded.exports;
}

function item(platform, id, overrides = {}) {
  return {
    platform,
    agent: platform === 'openclaw' ? 'main' : null,
    session: {
      id,
      timestamp: '2026-11-18T10:00:00.000Z',
      lastActivity: '2026-11-18T10:00:00.000Z',
      messageCount: 1,
      userCount: 1,
      assistantCount: 0,
      toolCallCount: 0,
      toolResultCount: 0,
      topTools: [],
      firstUserMessage: '',
      file: `${id}.jsonl`,
      title: id,
      cwd: '/work/project',
      ...overrides,
    },
  };
}

describe('session picker filtering', () => {
  it('matches all keywords across title, path and session id', () => {
    const { filterSessionPickerItems } = loadPicker();
    const sessions = [
      item('codex', 'abc-123', { title: 'MWAA diagnosis', cwd: '/work/aws-expert-agent' }),
      item('codex', 'def-456', { title: 'Frontend cleanup', cwd: '/work/agent-xray' }),
    ];
    assert.deepEqual(
      filterSessionPickerItems(sessions, 'all', 'mwaa aws-expert'),
      [sessions[0]],
      'keywords should be ANDed across the searchable session fields'
    );
  });

  it('finds a session by its complete UUID, including an explicit id prefix', () => {
    const { filterSessionPickerItems, sessionPickerProjectKey } = loadPicker();
    const targetId = '01a1f32c-04b9-76f3-bf79-78fe7c2d7ab5';
    const target = item('codex', targetId, { title: 'Target session', cwd: '/work/target' });
    const sameTitle = item('codex', 'other-session', { title: 'Target session', cwd: '/work/other' });
    const scope = { project: sessionPickerProjectKey(target), status: null, year: 'all', month: 'all' };

    assert.deepEqual(filterSessionPickerItems([sameTitle, target], 'all', targetId.toUpperCase(), scope), [target]);
    assert.deepEqual(filterSessionPickerItems([sameTitle, target], 'all', `session id: ${targetId}`, scope), [target]);
  });

  it('filters by platform and sorts the newest session first', () => {
    const { filterSessionPickerItems, countSessionPickerItems } = loadPicker();
    const older = item('codex', 'older', { lastActivity: '2026-11-17T10:00:00.000Z' });
    const newer = item('codex', 'newer', { lastActivity: '2026-11-19T10:00:00.000Z' });
    const claude = item('claude-code', 'claude');
    assert.deepEqual(filterSessionPickerItems([older, claude, newer], 'codex', ''), [newer, older]);
    assert.deepEqual(countSessionPickerItems([older, claude, newer]), { codex: 2, 'claude-code': 1 });
  });

  it('keeps OpenClaw agents distinct when session ids are reused', () => {
    const { sessionPickerKey } = loadPicker();
    const first = item('openclaw', 'same-id');
    const second = { ...first, agent: 'reviewer' };
    assert.notEqual(sessionPickerKey(first), sessionPickerKey(second));
  });

  it('combines project, date and status filters before sorting results', () => {
    const { DEFAULT_SESSION_PICKER_SCOPE, filterSessionPickerItems, sessionPickerProjectKey } = loadPicker();
    const now = Date.parse('2026-11-19T12:00:00.000Z');
    const done = item('codex', 'done', {
      title: 'Done in target project',
      cwd: '/work/target',
      timestamp: '2026-11-05T10:00:00.000Z',
      lastActivity: '2026-11-05T10:00:00.000Z',
      archived: true,
    });
    const needsFollowUp = item('codex', 'needs-follow-up', {
      title: 'Needs follow-up in target project',
      cwd: '/work/target',
      timestamp: '2026-11-05T11:00:00.000Z',
      lastActivity: '2026-11-05T11:00:00.000Z',
      userCount: 2,
      assistantCount: 0,
    });
    const otherProject = item('codex', 'other', {
      title: 'Done in another project',
      cwd: '/work/other',
      timestamp: '2026-11-05T12:00:00.000Z',
      lastActivity: '2026-11-05T12:00:00.000Z',
      archived: true,
    });
    const scope = {
      ...DEFAULT_SESSION_PICKER_SCOPE,
      project: sessionPickerProjectKey(done),
      status: 'done',
      year: '2026',
      month: '11',
    };
    assert.deepEqual(filterSessionPickerItems([otherProject, needsFollowUp, done], 'codex', '', scope, now), [done]);
  });

  it('counts status facets from the project and search scope without applying the selected status', () => {
    const { DEFAULT_SESSION_PICKER_SCOPE, countSessionPickerStatuses } = loadPicker();
    const now = Date.parse('2026-11-19T12:00:00.000Z');
    const done = item('codex', 'done', { archived: true });
    const needsFollowUp = item('codex', 'needs', { userCount: 2, assistantCount: 0 });
    const counts = countSessionPickerStatuses(
      [done, needsFollowUp],
      'codex',
      '',
      { ...DEFAULT_SESSION_PICKER_SCOPE, status: 'done' },
      now
    );
    assert.equal(counts.done, 1);
    assert.equal(counts.needs_follow_up, 1);
    assert.equal(counts.total, 2);
  });
});
