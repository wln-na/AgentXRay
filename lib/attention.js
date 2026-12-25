const crypto = require('node:crypto');
const path = require('node:path');

const { loadSessionMeta } = require('./triage');
const { listTaskSummaries } = require('./task-index');
const { listLifecycleRecords } = require('./session-lifecycle');
const { deriveWorkItems, filterWorkItems, projectAttentionItem } = require('./work-items');
const { loadWorkItemStore } = require('./work-item-store');

const CONFIDENCE_RANK = { low: 0, medium: 1, high: 2 };
const PRIORITY_RANK = { low: 0, medium: 1, high: 2, critical: 3 };
const BLOCKED_PATTERN =
  /\b(blocked|blocking|error|failed|failure|approval|approve|waiting for|needs decision|needs user)\b|阻塞|报错|错误|失败|等待.*(用户|决定|确认|批准)|需要.*(决定|确认|批准)/i;
const WAITING_STATUS_PATTERN = /waiting|blocked|error|failed|approval|需要用户|等待用户|待确认|阻塞|失败/i;

function keyOf(platform, sessionId) {
  return `${platform}\0${sessionId}`;
}

function textOf(...values) {
  return values
    .filter((value) => typeof value === 'string')
    .map((value) => value.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizePath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().replace(/[\\/]+$/, '');
  return trimmed || null;
}

function projectPathOf(row) {
  return normalizePath(row.projectPath || row.cwd);
}

function titleOf(row, task) {
  return textOf(task?.title, row.purpose, row.title) || row.sessionId;
}

function taskAnalysisOf(summary) {
  if (!summary) return null;
  const total = Number.isInteger(summary.total) ? summary.total : 0;
  const unfinished = Number.isInteger(summary.unfinished) ? summary.unfinished : 0;
  return {
    method: summary.method || (summary.source === 'llm' ? 'llm' : null),
    model: summary.llmModel || null,
    purpose: summary.purpose || null,
    purpose_detail: summary.purposeDetail || null,
    total,
    unfinished,
    completed: Math.max(0, total - unfinished),
    trustworthy: summary.trustworthy === true,
    generated_at: summary.generatedAt || null,
  };
}

function tokenise(value) {
  const text = String(value || '').toLowerCase();
  const words = text.match(/[\p{L}\p{N}]{2,}/gu) || [];
  const cjk = text.match(/[\u3400-\u9fff]/gu) || [];
  const bigrams = cjk.slice(0, -1).map((char, index) => `${char}${cjk[index + 1]}`);
  return new Set([...words, ...bigrams]);
}

function topicSimilarity(left, right) {
  const a = tokenise(left);
  const b = tokenise(right);
  if (!a.size || !b.size) return 0;
  let overlap = 0;
  for (const token of a) if (b.has(token)) overlap += 1;
  return overlap / (a.size + b.size - overlap);
}

function confidenceOf(value, fallback = 'medium') {
  return value === 'high' || value === 'medium' || value === 'low' ? value : fallback;
}

function minConfidence(values, fallback = 'medium') {
  const usable = values.map((value) => confidenceOf(value, fallback));
  if (!usable.length) return fallback;
  return usable.sort((a, b) => CONFIDENCE_RANK[a] - CONFIDENCE_RANK[b])[0];
}

function evidence({ type, label, value, messageId = null, source, inferred = false }) {
  return {
    type,
    label,
    value: value == null ? null : String(value),
    message_id: messageId || null,
    source,
    inferred: inferred === true,
  };
}

function sessionRef(row, itemEvidence = []) {
  return {
    platform: row.platform,
    session_id: row.sessionId,
    agent: row.agent || null,
    title: titleOf(row),
    cwd: row.cwd || null,
    project_path: projectPathOf(row),
    archived: row.archived === true,
    evidence: itemEvidence,
  };
}

function sessionWaiting(row) {
  if (row.lastTurnOutcome === 'interrupted') {
    return { reason: '最后一轮被中断，尚未形成闭环', confidence: 'high', inferred: false, type: 'turn_interrupted' };
  }
  if (row.lastRole === 'user') {
    return {
      reason: '最后一条对话是用户输入，尚未看到助手回复',
      confidence: 'high',
      inferred: false,
      type: 'last_role_user',
    };
  }
  if (row.lastTurnOutcome === 'empty') {
    return { reason: '最后一轮没有形成实质产出', confidence: 'high', inferred: false, type: 'turn_empty' };
  }
  if (row.lastRole == null && (row.userCount || 0) > (row.assistantCount || 0)) {
    return {
      reason: '用户消息数量多于助手消息，可能尚未闭环',
      confidence: 'medium',
      inferred: true,
      type: 'count_gap',
    };
  }
  return null;
}

function blockedSignals(row, tasks) {
  const signals = [];
  if (Number.isInteger(row.errorCount) && row.errorCount > 0) {
    signals.push({
      reason: `会话记录了 ${row.errorCount} 个错误`,
      confidence: 'high',
      inferred: false,
      evidence: evidence({
        type: 'error_count',
        label: '错误记录',
        value: row.errorCount,
        source: 'session-summary',
      }),
    });
  }
  if (typeof row.status === 'string' && WAITING_STATUS_PATTERN.test(row.status)) {
    signals.push({
      reason: `会话状态为“${row.status}”`,
      confidence: 'medium',
      inferred: true,
      evidence: evidence({
        type: 'session_status',
        label: '会话状态',
        value: row.status,
        source: 'session-summary',
        inferred: true,
      }),
    });
  }
  for (const task of tasks) {
    const taskText = textOf(task.title, task.summary, task.reason);
    if (!BLOCKED_PATTERN.test(taskText)) continue;
    const ids = Array.isArray(task.evidenceMessageIds) ? task.evidenceMessageIds : [];
    signals.push({
      reason: task.reason || task.summary || `任务“${task.title}”包含阻塞或等待信号`,
      confidence: confidenceOf(task.confidence, 'medium'),
      inferred: true,
      evidence: evidence({
        type: 'task_blocker',
        label: '任务阻塞线索',
        value: task.reason || task.summary || task.title,
        messageId: task.statusMessageId || ids[ids.length - 1],
        source: task.source || 'task-cache',
        inferred: true,
      }),
    });
  }
  return signals;
}

function priorityFor(kind, row, refs, confidence, waiting, blocked, unfinishedCount) {
  let score = kind === 'blocked' ? 72 : kind === 'needs_follow_up' ? 64 : kind === 'unfinished_task' ? 48 : 36;
  const reasons = [];
  if (waiting) {
    score += 18;
    reasons.push('等待用户或最后一轮未闭环');
  }
  if (blocked) {
    score += 18;
    reasons.push('存在错误、阻塞或等待决定的证据');
  }
  if (refs.length > 1) {
    score += Math.min(16, refs.length * 4);
    reasons.push(`关联 ${refs.length} 个 session`);
  }
  if (unfinishedCount > 0) {
    score += Math.min(16, unfinishedCount * 4);
    reasons.push(`有 ${unfinishedCount} 个未完成任务`);
  }
  if (row?.lastActivity) reasons.push('保留最近活动作为排序参考');
  if (confidence === 'high') {
    score += 6;
    reasons.push('证据置信度高');
  } else if (confidence === 'medium') {
    score += 3;
    reasons.push('证据置信度中');
  } else {
    reasons.push('低置信度或推断关联');
  }
  const priority = score >= 96 ? 'critical' : score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low';
  return { priority, priority_score: score, priority_reasons: reasons };
}

function attentionId(kind, refs, discriminator = '') {
  const identity = [kind, discriminator, ...refs.map((ref) => keyOf(ref.platform, ref.session_id)).sort()].join('|');
  return `attention-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 12)}`;
}

function directItemsForCandidate(row, includeLowConfidence) {
  const cachedTasks = Array.isArray(row.taskSummary?.tasks)
    ? row.taskSummary.tasks
    : Array.isArray(row.taskSummary?.unfinishedTasks)
      ? row.taskSummary.unfinishedTasks
      : [];
  const tasks = cachedTasks.filter((task) => task?.status !== 'completed');
  const items = [];
  const waiting = sessionWaiting(row);
  const waitingEvidence = waiting
    ? [
        evidence({
          type: waiting.type,
          label: '闭环事实',
          value: waiting.reason,
          source: 'session-summary',
          inferred: waiting.inferred,
        }),
      ]
    : [];
  const ref = sessionRef(row, waitingEvidence);

  if (waiting) {
    const ranking = priorityFor('needs_follow_up', row, [ref], waiting.confidence, true, false, tasks.length);
    items.push({
      attention_id: attentionId('needs_follow_up', [ref]),
      kind: 'needs_follow_up',
      ...ranking,
      title: `跟进：${titleOf(row)}`,
      reason: waiting.reason,
      status: 'open',
      platform: row.platform,
      session_refs: [ref],
      project_path: projectPathOf(row),
      cwd: row.cwd || null,
      last_activity: row.lastActivity || row.timestamp || null,
      recommended_action: '打开 session，确认最后一轮是否需要补充输入或重新执行。',
      evidence: waitingEvidence,
      confidence: waiting.confidence,
      inferred: waiting.inferred,
      objective: row.purpose || null,
      current_state: waiting.reason,
      completed: [],
      pending: tasks.map((task) => task.title).filter(Boolean),
      blockers: [],
      task_analysis: taskAnalysisOf(row.taskSummary),
    });
  }

  const usableTasks = includeLowConfidence || row.taskSummary?.trustworthy !== false ? cachedTasks : [];
  for (const task of usableTasks) {
    const taskConfidence = confidenceOf(task.confidence, row.taskSummary?.trustworthy === false ? 'low' : 'medium');
    const taskInferred =
      taskConfidence === 'low' || task.source === 'inferred' || row.taskSummary?.trustworthy === false;
    const taskEvidenceIds = Array.isArray(task.evidenceMessageIds) ? task.evidenceMessageIds : [];
    const taskEvidence = [
      evidence({
        type: task.status === 'completed' ? 'completed_task' : 'unfinished_task',
        label: `${task.status === 'completed' ? '已完成' : '未完成'}任务：${task.title}`,
        value: task.reason || task.summary || task.status,
        messageId: task.statusMessageId || taskEvidenceIds[taskEvidenceIds.length - 1],
        source: task.source || 'task-cache',
        inferred: taskInferred,
      }),
    ];
    const taskRef = sessionRef(row, taskEvidence);
    const ranking = priorityFor(
      'unfinished_task',
      row,
      [taskRef],
      taskConfidence,
      Boolean(waiting),
      false,
      tasks.length
    );
    items.push({
      attention_id: attentionId('unfinished_task', [taskRef], task.key),
      kind: 'unfinished_task',
      ...ranking,
      title: task.title || `未完成任务：${titleOf(row)}`,
      reason: task.reason || task.summary || `任务状态为 ${task.status}`,
      status: task.status === 'completed' ? 'completed' : 'open',
      platform: row.platform,
      session_refs: [taskRef],
      task_refs: [
        {
          platform: row.platform,
          agent: row.agent || null,
          session_id: row.sessionId,
          task_id: task.key || task.title || attentionId('unfinished_task', [taskRef], task.title),
          title: task.title || null,
          evidence: taskEvidence,
        },
      ],
      project_path: projectPathOf(row),
      cwd: row.cwd || null,
      last_activity: row.lastActivity || row.timestamp || row.taskSummary?.generatedAt || null,
      recommended_action:
        task.status === 'completed'
          ? '打开 session，查看已完成任务的证据。'
          : '打开 session，查看任务证据并继续处理未完成事项。',
      evidence: taskEvidence,
      confidence: taskConfidence,
      inferred: taskInferred,
      objective: task.title || row.purpose || null,
      current_state:
        task.status === 'completed'
          ? '任务已完成'
          : task.status === 'in_progress'
            ? '任务正在进行中但尚未完成'
            : '任务仍处于待处理状态',
      completed: task.status === 'completed' ? [task.title].filter(Boolean) : [],
      pending: task.status === 'completed' ? [] : [task.title].filter(Boolean),
      blockers: [],
      task_analysis: taskAnalysisOf(row.taskSummary),
    });
  }

  const blocked = blockedSignals(row, tasks);
  if (blocked.length && (includeLowConfidence || blocked.some((signal) => signal.confidence !== 'low'))) {
    const blockerEvidence = blocked.map((signal) => signal.evidence);
    const blockerConfidence = blocked.some((signal) => signal.inferred === false && signal.confidence === 'high')
      ? 'high'
      : minConfidence(
          blocked.map((signal) => signal.confidence),
          'medium'
        );
    const blockerInferred = blocked.some((signal) => signal.inferred);
    const blockerRef = sessionRef(row, blockerEvidence);
    const ranking = priorityFor('blocked', row, [blockerRef], blockerConfidence, Boolean(waiting), true, tasks.length);
    items.push({
      attention_id: attentionId('blocked', [blockerRef]),
      kind: 'blocked',
      ...ranking,
      title: `阻塞：${titleOf(row)}`,
      reason: blocked.map((signal) => signal.reason).join('；'),
      status: 'open',
      platform: row.platform,
      session_refs: [blockerRef],
      project_path: projectPathOf(row),
      cwd: row.cwd || null,
      last_activity: row.lastActivity || row.timestamp || null,
      recommended_action: '打开 session，先确认错误或等待用户决定，再判断是否继续推进。',
      evidence: blockerEvidence,
      confidence: blockerConfidence,
      inferred: blockerInferred,
      objective: row.purpose || null,
      current_state: '存在需要先处理的阻塞信号',
      completed: [],
      pending: tasks.map((task) => task.title).filter(Boolean),
      blockers: blocked.map((signal) => signal.reason),
      task_analysis: taskAnalysisOf(row.taskSummary),
    });
  }
  return items;
}

function conflictEvidence(refs, type, value, inferred) {
  return Array.from({ length: refs.length }, () =>
    evidence({ type, label: '关联 session', value, source: 'attention-aggregation', inferred })
  );
}

function addConflictItem(
  items,
  rows,
  { discriminator, title, reason, confidence, inferred, evidenceType, evidenceValue }
) {
  const refs = rows.map((row) => sessionRef(row));
  const itemEvidence = conflictEvidence(refs, evidenceType, evidenceValue, inferred);
  const ranking = priorityFor('attention_conflict', rows[0], refs, confidence, false, false, 0);
  items.push({
    attention_id: attentionId('attention_conflict', refs, discriminator),
    kind: 'attention_conflict',
    ...ranking,
    title,
    reason,
    status: 'open',
    platform: new Set(rows.map((row) => row.platform)).size === 1 ? rows[0].platform : 'multi',
    session_refs: refs.map((ref) => ({ ...ref, evidence: itemEvidence })),
    project_path: rows.every((row) => projectPathOf(row) === projectPathOf(rows[0])) ? projectPathOf(rows[0]) : null,
    cwd: rows.every((row) => row.cwd === rows[0].cwd) ? rows[0].cwd || null : null,
    last_activity:
      rows
        .map((row) => row.lastActivity || row.timestamp)
        .filter(Boolean)
        .sort()
        .at(-1) || null,
    recommended_action: '逐个打开关联 session，确认它们是否争用同一目标或工作目录。',
    evidence: itemEvidence,
    confidence,
    inferred,
    objective: null,
    current_state: `发现 ${rows.length} 个可能相关的并行 session`,
    completed: [],
    pending: rows.map((row) => titleOf(row)).filter(Boolean),
    blockers: [],
    task_analysis: null,
  });
}

function addConflictItems(items, rows) {
  const relevant = rows.filter((row) => directItemsForCandidate(row, true).length > 0);
  const byPath = new Map();
  for (const row of relevant) {
    const project = projectPathOf(row);
    if (!project) continue;
    const group = byPath.get(project) || [];
    group.push(row);
    byPath.set(project, group);
  }
  const used = new Set();
  for (const [project, group] of byPath) {
    if (group.length < 2) continue;
    group.forEach((row) => used.add(keyOf(row.platform, row.sessionId)));
    addConflictItem(items, group, {
      discriminator: `path:${project}`,
      title: `注意力冲突：${path.basename(project) || project}`,
      reason: `${group.length} 个 session 共享同一项目或工作目录，可能争用同一资源。`,
      confidence: 'medium',
      inferred: true,
      evidenceType: 'shared_project_path',
      evidenceValue: project,
    });
  }

  const topicRows = relevant.filter((row) => !used.has(keyOf(row.platform, row.sessionId)));
  const groups = [];
  for (const row of topicRows) {
    const topic = textOf(row.taskSummary?.purpose, row.purpose, row.title);
    if (!topic) continue;
    const group = groups.find((candidate) => topicSimilarity(topic, candidate.topic) >= 0.55);
    if (group) group.rows.push(row);
    else groups.push({ topic, rows: [row] });
  }
  for (const group of groups) {
    if (group.rows.length < 2) continue;
    addConflictItem(items, group.rows, {
      discriminator: `topic:${group.topic.toLowerCase()}`,
      title: '注意力冲突：可能属于同一目标',
      reason: `多个 session 的任务主题相似（相似度达到保守阈值），可能需要统一处理顺序。`,
      confidence: 'low',
      inferred: true,
      evidenceType: 'similar_topic',
      evidenceValue: group.topic,
    });
  }
}

function sortAttentionItems(items) {
  return [...items].sort((a, b) => {
    const priority = PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
    if (priority) return priority;
    if (b.priority_score !== a.priority_score) return b.priority_score - a.priority_score;
    const activity = (parseTime(b.last_activity) || 0) - (parseTime(a.last_activity) || 0);
    if (activity) return activity;
    return a.attention_id.localeCompare(b.attention_id);
  });
}

function deriveAttentionItems({ sessions = [], taskSummaries = [], includeLowConfidence = false } = {}) {
  const summaries = new Map(taskSummaries.map((summary) => [keyOf(summary.platform, summary.sessionId), summary]));
  const rows = new Map();
  for (const session of sessions) {
    if (!session?.platform || !session?.sessionId) continue;
    rows.set(keyOf(session.platform, session.sessionId), {
      ...session,
      taskSummary: summaries.get(keyOf(session.platform, session.sessionId)),
    });
  }
  for (const summary of taskSummaries) {
    const key = keyOf(summary.platform, summary.sessionId);
    if (!rows.has(key)) rows.set(key, { ...summary, taskSummary: summary });
  }

  const items = [...rows.values()].flatMap((row) => directItemsForCandidate(row, includeLowConfidence));
  addConflictItems(items, [...rows.values()]);
  const filtered = sortAttentionItems(items).filter((item) => includeLowConfidence || item.confidence !== 'low');
  return deriveWorkItems({ attentionItems: filtered }).map(projectAttentionItem);
}

async function listAttentionItems(options = {}) {
  const [meta, taskSummaries, lifecycleRecords, workItemStore] = await Promise.all([
    loadSessionMeta().catch(() => new Map()),
    listTaskSummaries({ includeTasks: true }),
    listLifecycleRecords(),
    loadWorkItemStore(),
  ]);
  const sessions = [...meta.entries()].map(([key, value]) => {
    const separator = key.indexOf('\0');
    return {
      ...(value || {}),
      platform: separator === -1 ? key : key.slice(0, separator),
      sessionId: separator === -1 ? key : key.slice(separator + 1),
    };
  });
  const attentionItems = deriveAttentionItems({ ...options, sessions, taskSummaries });
  const lifecycleMap = new Map(
    lifecycleRecords.map((record) => [[record.platform, record.agent || '', record.session_id].join('\0'), record])
  );
  const workItems = deriveWorkItems({
    attentionItems,
    lifecycleRecords: lifecycleMap,
    operations: workItemStore.operations,
  });
  const visible = filterWorkItems(workItems, { includeUnavailable: options.includeUnavailable === true });
  return visible
    .filter((item) => options.includeCompleted === true || item.progress !== 'completed')
    .map(projectAttentionItem);
}

function buildHandoff(item) {
  return {
    source: 'agentxray',
    attention_id: item.attention_id,
    title: item.title,
    reason: item.reason,
    status: item.status,
    objective: item.objective || null,
    current_state: item.current_state || '',
    completed: [],
    pending: item.pending || [],
    blockers: item.blockers || [],
    recommended_action: item.recommended_action,
    acceptance_criteria: [],
    session_refs: item.session_refs.map((ref) => ({
      platform: ref.platform,
      session_id: ref.session_id,
      agent: ref.agent || null,
      title: ref.title || null,
      cwd: ref.cwd || null,
      project_path: ref.project_path || null,
      evidence: ref.evidence || [],
    })),
    confidence: item.confidence,
  };
}

module.exports = {
  buildHandoff,
  deriveAttentionItems,
  listAttentionItems,
  sortAttentionItems,
  topicSimilarity,
};
