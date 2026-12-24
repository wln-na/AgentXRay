// Pure list filtering shared by the API, React navigation and offline demo.
// Apply filters BEFORE cursor pagination; facets always describe the full scope.
export const ALL_PROJECTS = 'all-projects';
export const ALL_PERIODS = 'all';
export const UNKNOWN_YEAR = 'unknown-year';
export const UNKNOWN_MONTH = 'unknown-month';
export const ACTIVE_WINDOW_MS = 3 * 60 * 1000;
export const IDLE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export function sessionProjectInfo(session, platform) {
  if (platform === 'doubao') {
    const id = session.projectId?.trim();
    const name = session.projectName?.trim();
    return id && name
      ? { key: `doubao:${id}`, name, path: session.projectPath?.trim() || null }
      : { key: 'unassigned-project', name: '未归属项目', path: null };
  }
  const raw = (session.cwd || '').trim();
  const cwd = raw.replace(/[\\/]+$/, '') || (raw ? '/' : '');
  return cwd
    ? { key: `cwd:${cwd}`, name: cwd.split(/[\\/]/).filter(Boolean).pop() || cwd, path: cwd }
    : { key: 'unassigned-project', name: '未归属项目', path: null };
}

export function projectOptions(sessions, platform) {
  const projects = new Map();
  for (const session of sessions) {
    const project = sessionProjectInfo(session, platform);
    const previous = projects.get(project.key);
    projects.set(project.key, previous ? { ...previous, count: previous.count + 1 } : { ...project, count: 1 });
  }
  const values = [...projects.values()];
  const names = new Map();
  for (const project of values) names.set(project.name, (names.get(project.name) || 0) + 1);
  return values
    .map((project) => ({ ...project, label: project.name, duplicateName: names.get(project.name) !== 1 }))
    .sort((a, b) => {
      if (a.key === 'unassigned-project') return 1;
      if (b.key === 'unassigned-project') return -1;
      return a.label.localeCompare(b.label, 'zh-CN');
    });
}

export function sessionPeriodValue(session, timeZone) {
  const value = session.timestamp || session.lastActivity;
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return { year: UNKNOWN_YEAR, month: UNKNOWN_MONTH };
  if (!timeZone) return { year: String(date.getFullYear()), month: String(date.getMonth() + 1).padStart(2, '0') };
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit' }).formatToParts(date);
  return {
    year: parts.find((part) => part.type === 'year').value,
    month: parts.find((part) => part.type === 'month').value,
  };
}

export function statusKindOfFacts(facts, now = Date.now()) {
  const at = facts.lastActivityAt ?? facts.startedAt;
  if (at !== null && now - at < ACTIVE_WINDOW_MS) return 'working';
  if (facts.archived) return 'done';
  if (facts.lastRole !== null || facts.lastTurnOutcome !== null) {
    if (facts.lastTurnOutcome === 'interrupted' || facts.lastRole === 'user' || facts.lastTurnOutcome === 'empty') {
      return 'needs_follow_up';
    }
  } else if (facts.userCount > facts.assistantCount) return 'needs_follow_up';
  return at !== null && now - at >= IDLE_AFTER_MS ? 'idle' : 'done';
}

function timestamp(value) {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isNaN(ms) ? null : ms;
}

export function sessionStatusKind(session, now = Date.now()) {
  return statusKindOfFacts(
    {
      lastActivityAt: timestamp(session.lastActivity),
      startedAt: timestamp(session.timestamp),
      archived: session.archived === true,
      userCount: Number.isFinite(session.userCount) ? session.userCount : 0,
      assistantCount: Number.isFinite(session.assistantCount) ? session.assistantCount : 0,
      lastRole: ['user', 'assistant'].includes(session.lastRole) ? session.lastRole : null,
      lastTurnOutcome: ['delivered', 'interrupted', 'empty'].includes(session.lastTurnOutcome)
        ? session.lastTurnOutcome
        : null,
    },
    now
  );
}

export function sessionMatchesQuery(session, query, platformLabel = '') {
  const keywords = (query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const haystack = [
    session.title,
    session.firstUserMessage,
    session.id,
    session.cwd,
    session.projectName,
    session.projectPath,
    session.slug,
    session.file,
    platformLabel,
  ]
    .join(' ')
    .toLowerCase();
  return keywords.every((keyword) => haystack.includes(keyword));
}

function periods(sessions, timeZone) {
  return sessions.map((session) => sessionPeriodValue(session, timeZone));
}

function periodOptions(values) {
  return [...new Set(values)].sort((a, b) => {
    if (a.startsWith('unknown-')) return 1;
    if (b.startsWith('unknown-')) return -1;
    return Number(b) - Number(a);
  });
}

export function filterSessionList(sessions, platform, query = {}, now = Date.now(), platformLabel = platform) {
  if (query.time_zone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: query.time_zone });
    } catch {
      throw Object.assign(new Error('Invalid time_zone'), { statusCode: 400 });
    }
  }
  let ids = null;
  if (query.ids !== undefined) {
    try {
      const parsed = JSON.parse(query.ids);
      if (!Array.isArray(parsed) || parsed.length > 100 || parsed.some((id) => typeof id !== 'string'))
        throw new Error();
      ids = new Set(parsed);
    } catch {
      throw Object.assign(new Error('Invalid ids: expected a JSON array of up to 100 session IDs'), {
        statusCode: 400,
      });
    }
  }
  const project = sessions.filter(
    (session) =>
      !query.project || query.project === ALL_PROJECTS || sessionProjectInfo(session, platform).key === query.project
  );
  const period = project.filter((session) => {
    const value = sessionPeriodValue(session, query.time_zone);
    return (
      (!query.year || query.year === ALL_PERIODS || query.year === value.year) &&
      (!query.month || query.month === ALL_PERIODS || query.month === value.month)
    );
  });
  const matched = period.filter((session) =>
    ids ? ids.has(session.id) : sessionMatchesQuery(session, query.q, platformLabel)
  );
  const statuses = { working: 0, needs_follow_up: 0, done: 0, idle: 0, total: matched.length };
  for (const session of matched) statuses[sessionStatusKind(session, now)]++;
  return {
    sessions: query.status ? matched.filter((session) => sessionStatusKind(session, now) === query.status) : matched,
    filters: {
      total: sessions.length,
      projectTotal: project.length,
      projects: projectOptions(sessions, platform),
      years: periodOptions(periods(project, query.time_zone).map((value) => value.year)),
      months: periodOptions(
        periods(project, query.time_zone)
          .filter((value) => !query.year || query.year === ALL_PERIODS || query.year === value.year)
          .map((value) => value.month)
      ),
      statuses,
    },
  };
}
