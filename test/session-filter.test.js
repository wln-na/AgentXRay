const assert = require('node:assert/strict');
const { before, describe, it } = require('node:test');

const NOW = Date.parse('2026-11-19T12:00:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
let filterSessionList;

before(async () => {
  ({ filterSessionList } = await import('../lib/session-list-filter.mjs'));
});

function session(id, overrides = {}) {
  return {
    id,
    title: 'Alpha migration',
    cwd: '/work/team-a/app',
    timestamp: '2026-11-01T12:00:00.000Z',
    lastActivity: new Date(NOW - 60 * MINUTE).toISOString(),
    userCount: 1,
    assistantCount: 1,
    lastRole: 'assistant',
    lastTurnOutcome: 'delivered',
    ...overrides,
  };
}

function ids(result) {
  return result.sessions.map((row) => row.id);
}

function filter(sessions, query = {}, platform = 'codex', label = platform) {
  return filterSessionList(sessions, platform, query, NOW, label);
}

function emptyStatuses() {
  return { working: 0, needs_follow_up: 0, done: 0, idle: 0, total: 0 };
}

describe('session list filter project identity', () => {
  it('defaults to the complete list, preserves order and does not mutate input', () => {
    const rows = Object.freeze([Object.freeze(session('second')), Object.freeze(session('first'))]);
    const query = Object.freeze({ time_zone: 'UTC' });
    const result = filter(rows, query);
    assert.deepEqual(result.sessions, rows);
    assert.notEqual(result.sessions, rows);
    assert.equal(result.sessions[0], rows[0]);
    assert.equal(result.filters.total, 2);
    assert.equal(result.filters.projectTotal, 2);
    assert.deepEqual(result.filters.statuses, { ...emptyStatuses(), done: 2, total: 2 });
    assert.deepEqual(filter(rows, { ...query, project: 'all-projects', year: 'all', month: 'all' }), result);
    assert.deepEqual(filterSessionList(rows, 'codex').sessions, rows);
  });

  it('keeps same-name directories separate and counts normalized full-path keys', () => {
    const rows = [
      session('a'),
      session('a-slash', { cwd: '  /work/team-a/app///  ' }),
      session('b', { cwd: '/work/team-b/app' }),
    ];
    const result = filter(rows, { project: 'cwd:/work/team-a/app' });
    assert.deepEqual(ids(result), ['a', 'a-slash']);
    assert.equal(result.filters.total, 3);
    assert.equal(result.filters.projectTotal, 2);
    assert.deepEqual(result.filters.projects, [
      {
        key: 'cwd:/work/team-a/app',
        name: 'app',
        path: '/work/team-a/app',
        label: 'app',
        duplicateName: true,
        count: 2,
      },
      {
        key: 'cwd:/work/team-b/app',
        name: 'app',
        path: '/work/team-b/app',
        label: 'app',
        duplicateName: true,
        count: 1,
      },
    ]);
    assert.deepEqual(ids(filter(rows, { project: 'cwd:/work/team-b/app' })), ['b']);
  });

  it('groups absent and blank paths while retaining root and Windows projects', () => {
    const rows = [
      session('absent', { cwd: undefined }),
      session('null', { cwd: null }),
      session('blank', { cwd: '  ' }),
      session('root', { cwd: '///' }),
      session('windows', { cwd: 'C:\\work\\app\\\\' }),
    ];
    const result = filter(rows, { project: 'unassigned-project' });
    assert.deepEqual(ids(result), ['absent', 'null', 'blank']);
    assert.equal(result.filters.projectTotal, 3);
    assert.deepEqual(
      result.filters.projects.find((project) => project.key === 'unassigned-project'),
      {
        key: 'unassigned-project',
        name: '未归属项目',
        path: null,
        label: '未归属项目',
        duplicateName: false,
        count: 3,
      }
    );
    assert.deepEqual(ids(filter(rows, { project: 'cwd:/' })), ['root']);
    assert.deepEqual(ids(filter(rows, { project: 'cwd:C:\\work\\app' })), ['windows']);
  });

  it('uses Doubao IDs across renames and separates identical project names and paths', () => {
    const rows = [
      session('a', { projectId: ' a ', projectName: ' app ', projectPath: ' /doubao/app ' }),
      session('a-again', { projectId: 'a', projectName: 'app', projectPath: '/doubao/app' }),
      session('b', { projectId: 'b', projectName: 'app', projectPath: '/doubao/app' }),
      session('missing-id', { projectName: 'app', projectPath: '/doubao/app' }),
    ];
    const result = filter(rows, { project: 'doubao:a' }, 'doubao');
    assert.deepEqual(ids(result), ['a', 'a-again']);
    assert.deepEqual(
      result.filters.projects.find((project) => project.key === 'doubao:a'),
      {
        key: 'doubao:a',
        name: 'app',
        path: '/doubao/app',
        label: 'app',
        duplicateName: true,
        count: 2,
      }
    );
    assert.deepEqual(ids(filter(rows, { project: 'doubao:b' }, 'doubao')), ['b']);
    assert.deepEqual(ids(filter(rows, { project: 'unassigned-project' }, 'doubao')), ['missing-id']);
    const renamed = { ...rows[0], projectName: 'renamed', projectPath: undefined };
    const afterRename = filter([renamed], { project: 'doubao:a' }, 'doubao');
    assert.deepEqual(ids(afterRename), ['a']);
    assert.deepEqual(afterRename.filters.projects[0], {
      key: 'doubao:a',
      name: 'renamed',
      path: null,
      label: 'renamed',
      duplicateName: false,
      count: 1,
    });
  });
});

describe('session list filter periods and facets', () => {
  const rows = [
    session('working', { lastActivity: new Date(NOW - MINUTE).toISOString() }),
    session('follow', { lastRole: 'user', lastTurnOutcome: null }),
    session('done'),
    session('idle', { lastActivity: new Date(NOW - 8 * DAY).toISOString(), title: 'Beta' }),
    session('october', { timestamp: '2026-10-01T12:00:00Z' }),
    session('last-year', { timestamp: '2025-03-01T12:00:00Z' }),
    session('unknown', { timestamp: null, lastActivity: null }),
    session('other-project', { cwd: '/work/team-b/app', timestamp: '2024-01-01T12:00:00Z' }),
  ];

  it('intersects project, year, month, AND keywords and status in the specified scope', () => {
    const result = filter(rows, {
      project: 'cwd:/work/team-a/app',
      year: '2026',
      month: '11',
      q: 'ALPHA migration',
      status: 'done',
      time_zone: 'UTC',
    });
    assert.deepEqual(ids(result), ['done']);
    assert.equal(result.filters.total, 8);
    assert.equal(result.filters.projectTotal, 7);
    assert.deepEqual(result.filters.years, ['2026', '2025', 'unknown-year']);
    assert.deepEqual(result.filters.months, ['11', '10']);
    assert.deepEqual(result.filters.statuses, {
      working: 1,
      needs_follow_up: 1,
      done: 1,
      idle: 0,
      total: 3,
    });
  });

  it('keeps project/year/month facets independent of keywords, IDs and selected status', () => {
    const baseQuery = { project: 'cwd:/work/team-a/app', year: '2026', month: '11', time_zone: 'UTC' };
    const baseline = filter(rows, baseQuery).filters;
    for (const extra of [
      { q: 'no such phrase', status: 'done' },
      { ids: '[]', status: 'working' },
    ]) {
      const result = filter(rows, { ...baseQuery, ...extra });
      assert.deepEqual(result.sessions, []);
      assert.deepEqual(result.filters, { ...baseline, statuses: emptyStatuses() });
    }
    for (const status of ['working', 'needs_follow_up', 'done', 'idle']) {
      const result = filter(rows, { ...baseQuery, status });
      assert.equal(result.sessions.length, 1);
      assert.deepEqual(result.filters.statuses, {
        working: 1,
        needs_follow_up: 1,
        done: 1,
        idle: 1,
        total: 4,
      });
    }
  });

  it('sorts years and padded months descending and places unknown values last', () => {
    const result = filter(rows, { time_zone: 'UTC' });
    assert.deepEqual(result.filters.years, ['2026', '2025', '2024', 'unknown-year']);
    assert.deepEqual(result.filters.months, ['11', '10', '03', '01', 'unknown-month']);
    assert.deepEqual(filter(rows, { year: '2025', time_zone: 'UTC' }).filters.months, ['03']);
    assert.deepEqual(ids(filter(rows, { month: '03', time_zone: 'UTC' })), ['last-year']);
    assert.deepEqual(ids(filter(rows, { year: 'unknown-year', month: 'unknown-month' })), ['unknown']);
  });

  it('uses the requested IANA zone at month/year boundaries regardless of the host zone', () => {
    const boundary = [session('new-year', { timestamp: '2026-01-01T00:30:00Z' })];
    assert.deepEqual(ids(filter(boundary, { year: '2025', month: '12', time_zone: 'America/Los_Angeles' })), [
      'new-year',
    ]);
    assert.deepEqual(ids(filter(boundary, { year: '2026', month: '01', time_zone: 'UTC' })), ['new-year']);
    assert.deepEqual(filter(boundary, { time_zone: 'America/Los_Angeles' }).filters.years, ['2025']);
    const monthEnd = [session('month-end', { timestamp: '2026-01-31T16:30:00Z' })];
    assert.deepEqual(ids(filter(monthEnd, { month: '02', time_zone: 'Asia/Shanghai' })), ['month-end']);
    assert.deepEqual(ids(filter(monthEnd, { month: '01', time_zone: 'UTC' })), ['month-end']);
  });

  it('prefers start time over activity and falls back to activity when start time is absent', () => {
    const candidates = [
      session('started-october', { timestamp: '2026-10-31T12:00:00Z' }),
      session('activity-only', { timestamp: null, lastActivity: '2026-11-02T12:00:00Z' }),
      session('invalid-date', { timestamp: 'not-a-date', lastActivity: null }),
      session('no-date', { timestamp: undefined, lastActivity: undefined }),
    ];
    assert.deepEqual(ids(filter(candidates, { month: '10', time_zone: 'UTC' })), ['started-october']);
    assert.deepEqual(ids(filter(candidates, { year: '2026', month: '11', time_zone: 'UTC' })), ['activity-only']);
    assert.deepEqual(ids(filter(candidates, { year: 'unknown-year', month: 'unknown-month' })), [
      'invalid-date',
      'no-date',
    ]);
  });

  it('returns zero counts and usable facets for an unknown project or an empty input', () => {
    const result = filter(rows, { project: 'cwd:/does/not/exist' });
    assert.deepEqual(result.sessions, []);
    assert.equal(result.filters.total, rows.length);
    assert.equal(result.filters.projectTotal, 0);
    assert.equal(result.filters.projects.length, 2);
    assert.deepEqual(result.filters.years, []);
    assert.deepEqual(result.filters.months, []);
    assert.deepEqual(result.filters.statuses, emptyStatuses());
    assert.deepEqual(filter([]), {
      sessions: [],
      filters: { total: 0, projectTotal: 0, projects: [], years: [], months: [], statuses: emptyStatuses() },
    });
    const missingYear = filter(rows, { year: '2023', time_zone: 'UTC' });
    assert.deepEqual(missingYear.sessions, []);
    assert.deepEqual(missingYear.filters.months, []);
    assert.deepEqual(missingYear.filters.statuses, emptyStatuses());
  });
});

describe('session list filter text and full-text IDs', () => {
  for (const field of ['title', 'firstUserMessage', 'id', 'cwd', 'projectName', 'projectPath', 'slug', 'file']) {
    it(`matches case-insensitive keywords in ${field}`, () => {
      const match = session('match', { [field]: 'unique-Needle-value' });
      const result = filter([session('miss'), match], { q: '  UNIQUE-needle  ' });
      assert.deepEqual(result.sessions, [match]);
    });
  }

  it('ANDs words across fields and includes the supplied or default platform label', () => {
    const rows = [
      session('match', { title: 'Redshift', firstUserMessage: 'repair timeout', slug: 'warehouse' }),
      session('partial', { title: 'Redshift', firstUserMessage: 'repair' }),
    ];
    assert.deepEqual(ids(filter(rows, { q: '  REDSHIFT\nTIMEOUT\twarehouse Codex CLI ' }, 'codex', 'Codex CLI')), [
      'match',
    ]);
    assert.deepEqual(ids(filter(rows, { q: 'codex' })), ['match', 'partial']);
    assert.deepEqual(ids(filter(rows, { q: 'redshift absent' })), []);
    assert.deepEqual(ids(filter(rows, { q: ' \n\t ' })), ['match', 'partial']);
    assert.deepEqual(ids(filter([{ id: 'bare' }], { q: 'undefined' })), []);
  });

  it('uses full-text IDs instead of metadata keywords without changing list order', () => {
    const rows = [session('first'), session('second'), session('third')];
    const result = filter(rows, { ids: '["third","first","first","missing"]', q: 'not-in-metadata' });
    assert.deepEqual(ids(result), ['first', 'third']);
    assert.deepEqual(result.filters.statuses, { ...emptyStatuses(), done: 2, total: 2 });
    assert.deepEqual(filter(rows, { ids: '[]', q: 'Alpha' }).sessions, []);
    assert.deepEqual(ids(filter(rows, { ids: '["FIRST"]' })), []);
  });

  it('applies project, period and status constraints to full-text ID matches', () => {
    const rows = [
      session('done'),
      session('follow', { lastRole: 'user' }),
      session('other-project', { cwd: '/work/b' }),
      session('other-month', { timestamp: '2026-10-01T00:00:00Z' }),
      session('other-year', { timestamp: '2025-11-01T00:00:00Z' }),
      session('not-in-ids'),
    ];
    const result = filter(rows, {
      ids: JSON.stringify(rows.slice(0, 5).map((row) => row.id)),
      project: 'cwd:/work/team-a/app',
      year: '2026',
      month: '11',
      status: 'done',
      time_zone: 'UTC',
    });
    assert.deepEqual(ids(result), ['done']);
    assert.deepEqual(result.filters.statuses, { ...emptyStatuses(), done: 1, needs_follow_up: 1, total: 2 });
  });

  it('accepts exactly 100 IDs and counts sessions rather than duplicate IDs', () => {
    const rows = Array.from({ length: 101 }, (_, index) => session(`s-${index}`));
    const result = filter(rows, { ids: JSON.stringify(rows.slice(0, 100).map((row) => row.id)) });
    assert.equal(result.sessions.length, 100);
    assert.equal(result.filters.total, 101);
    assert.equal(result.filters.projectTotal, 101);
    assert.equal(result.filters.statuses.total, 100);
    assert.equal(filter(rows, { ids: JSON.stringify(Array(100).fill('s-0')) }).sessions.length, 1);
  });

  it('rejects malformed, non-array, mixed-type and over-limit IDs with HTTP error metadata', () => {
    for (const value of [
      'not-json',
      'null',
      '{}',
      '"id"',
      '[1]',
      '["id",null]',
      JSON.stringify(Array(101).fill('id')),
    ]) {
      assert.throws(
        () => filter([], { ids: value }),
        (error) => error.statusCode === 400 && /ids/i.test(error.message)
      );
    }
  });

  it('rejects an invalid IANA time zone even when the input list is empty', () => {
    assert.throws(
      () => filter([], { time_zone: 'Invalid/Zone' }),
      (error) => error.statusCode === 400 && /time_zone/.test(error.message)
    );
  });
});

describe('session list filter status precedence', () => {
  const cases = [
    [
      'recent activity beats archive and pending turn',
      { archived: true, lastRole: 'user', lastActivity: new Date(NOW - MINUTE).toISOString() },
      'working',
    ],
    [
      'archive beats pending turn and old age',
      { archived: true, lastRole: 'user', lastActivity: new Date(NOW - 8 * DAY).toISOString() },
      'done',
    ],
    [
      'old unanswered user turn beats idle',
      { lastRole: 'user', lastActivity: new Date(NOW - 8 * DAY).toISOString() },
      'needs_follow_up',
    ],
    ['interruption beats delivered assistant role', { lastTurnOutcome: 'interrupted' }, 'needs_follow_up'],
    ['empty assistant turn needs follow-up', { lastTurnOutcome: 'empty' }, 'needs_follow_up'],
    ['delivered facts beat count fallback', { userCount: 5, assistantCount: 1 }, 'done'],
    [
      'count fallback catches unanswered user',
      { lastRole: null, lastTurnOutcome: null, userCount: 2, assistantCount: 1 },
      'needs_follow_up',
    ],
    ['balanced count fallback is complete', { lastRole: null, lastTurnOutcome: null }, 'done'],
    ['one millisecond inside active window', { lastActivity: new Date(NOW - 3 * MINUTE + 1).toISOString() }, 'working'],
    ['active window boundary is complete', { lastActivity: new Date(NOW - 3 * MINUTE).toISOString() }, 'done'],
    ['one millisecond before idle boundary', { lastActivity: new Date(NOW - 7 * DAY + 1).toISOString() }, 'done'],
    ['idle boundary is idle', { lastActivity: new Date(NOW - 7 * DAY).toISOString() }, 'idle'],
    [
      'start time supplies missing activity',
      { timestamp: new Date(NOW - MINUTE).toISOString(), lastActivity: null },
      'working',
    ],
    ['missing timestamps do not invent activity', { timestamp: null, lastActivity: null }, 'done'],
    [
      'missing timestamps preserve pending turn',
      { timestamp: null, lastActivity: null, lastRole: 'user' },
      'needs_follow_up',
    ],
  ];

  for (const [name, overrides, expected] of cases) {
    it(name, () => {
      const row = session('candidate', overrides);
      for (const status of ['working', 'needs_follow_up', 'done', 'idle']) {
        const result = filter([row], { status });
        assert.deepEqual(ids(result), status === expected ? ['candidate'] : []);
        assert.deepEqual(result.filters.statuses, { ...emptyStatuses(), [expected]: 1, total: 1 });
      }
    });
  }

  it('uses the injected clock when an active session becomes done or idle', () => {
    const rows = [session('active', { lastActivity: new Date(NOW - MINUTE).toISOString() })];
    assert.deepEqual(ids(filterSessionList(rows, 'codex', { status: 'working' }, NOW)), ['active']);
    assert.deepEqual(ids(filterSessionList(rows, 'codex', { status: 'done' }, NOW + DAY)), ['active']);
    assert.deepEqual(ids(filterSessionList(rows, 'codex', { status: 'idle' }, NOW + 8 * DAY)), ['active']);
  });
});
