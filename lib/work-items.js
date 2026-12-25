const crypto = require('node:crypto');

const CONFIDENCE_RANK = { low: 0, medium: 1, high: 2 };

function sessionKey(ref) {
  return [ref?.platform || '', ref?.agent || '', ref?.session_id || ''].join('\0');
}

function taskKey(ref) {
  return [sessionKey(ref), ref?.task_id || ref?.key || ''].join('\0');
}

function confidenceOf(value) {
  return ['high', 'medium', 'low'].includes(value) ? value : 'medium';
}

function confidenceMin(values) {
  const usable = values.filter((value) => ['high', 'medium', 'low'].includes(value));
  if (!usable.length) return 'medium';
  return usable.map(confidenceOf).sort((left, right) => CONFIDENCE_RANK[left] - CONFIDENCE_RANK[right])[0];
}

function lookupLifecycle(ref, lifecycleRecords) {
  const key = sessionKey(ref);
  if (typeof lifecycleRecords === 'function') return lifecycleRecords(ref) || null;
  if (lifecycleRecords instanceof Map)
    return lifecycleRecords.get(key) || lifecycleRecords.get(sessionKey({ ...ref, agent: null })) || null;
  if (lifecycleRecords && typeof lifecycleRecords === 'object') {
    return lifecycleRecords[key] || lifecycleRecords[sessionKey({ ...ref, agent: null })] || null;
  }
  return null;
}

function lifecycleOf(ref, lifecycleRecords) {
  const stored = lookupLifecycle(ref, lifecycleRecords);
  if (stored?.lifecycle) return stored.lifecycle;
  if (ref?.lifecycle) return ref.lifecycle;
  if (ref?.archived === true) return 'archived';
  return 'active';
}

function workItemId(item, sessionRefs, taskRefs) {
  const identity = JSON.stringify({
    kind: item.kind || null,
    sessions: sessionRefs.map(sessionKey).sort(),
    tasks: taskRefs.map(taskKey).sort(),
  });
  return `work-item-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16)}`;
}

function taskRefsFor(item, sessionRefs) {
  if (Array.isArray(item.task_refs)) return item.task_refs.map((ref) => ({ ...ref }));
  if (item.kind !== 'unfinished_task') return [];
  return sessionRefs.map((ref) => ({
    platform: ref.platform,
    agent: ref.agent || null,
    session_id: ref.session_id,
    task_id: item.task_id || item.attention_id,
    title: item.title || null,
    evidence: item.evidence || [],
  }));
}

function progressFor(item) {
  if (item.kind === 'blocked' || (Array.isArray(item.blockers) && item.blockers.length)) return 'blocked';
  if (item.kind === 'needs_follow_up') return 'waiting_user';
  if (item.progress === 'completed' || item.status === 'completed') return 'completed';
  return 'running';
}

function maxPriority(items) {
  const rank = { low: 0, medium: 1, high: 2, critical: 3 };
  return [...items].sort((left, right) => (rank[right] || 0) - (rank[left] || 0))[0] || 'low';
}

function uniqueByKey(values, keyOfValue) {
  const seen = new Set();
  return values.filter((value) => {
    const key = keyOfValue(value);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function stableAttentionId(workItemId) {
  return `attention-${crypto.createHash('sha256').update(workItemId).digest('hex').slice(0, 12)}`;
}

function deriveWorkItem(item, { lifecycleRecords, forcedWorkItemId = null } = {}) {
  const sessionRefs = Array.isArray(item.session_refs) ? item.session_refs.map((ref) => ({ ...ref })) : [];
  const taskRefs = taskRefsFor(item, sessionRefs);
  const sessionStates = sessionRefs.map((ref) => ({ ref, lifecycle: lifecycleOf(ref, lifecycleRecords) }));
  const activeRefs = sessionStates.filter(({ lifecycle }) => lifecycle === 'active');
  const archivedRefs = sessionStates.filter(({ lifecycle }) => lifecycle === 'archived');
  const deletedRefs = sessionStates.filter(({ lifecycle }) => lifecycle === 'deleted');
  const lifecycle =
    activeRefs.length > 0 ? 'active' : archivedRefs.length > 0 ? 'archived' : deletedRefs.length ? 'deleted' : 'active';
  const operable = activeRefs.length > 0;
  const unavailableReason = operable
    ? null
    : lifecycle === 'deleted'
      ? '所有关联 session 已删除，事项仅保留历史追溯信息。'
      : lifecycle === 'archived'
        ? '所有关联 session 已归档，恢复后才允许继续介入。'
        : '没有可操作的 session 引用。';
  const confidence = confidenceMin([
    item.confidence,
    ...sessionRefs.flatMap((ref) => (ref.evidence || []).map((entry) => entry.confidence)),
  ]);
  const inferred =
    item.inferred === true || sessionRefs.some((ref) => (ref.evidence || []).some((entry) => entry.inferred === true));
  const enrichedRefs = sessionStates.map(({ ref, lifecycle: state }) => ({
    ...ref,
    lifecycle: state,
    operable: state === 'active',
  }));
  const result = {
    work_item_id: forcedWorkItemId || workItemId(item, enrichedRefs, taskRefs),
    attention_id: item.attention_id || null,
    kind: item.kind || 'unfinished_task',
    priority: item.priority || 'medium',
    priority_score: Number.isInteger(item.priority_score) ? item.priority_score : 0,
    priority_reasons: Array.isArray(item.priority_reasons) ? item.priority_reasons : [],
    title: item.title || '未命名工作事项',
    reason: item.reason || '',
    status: item.status || 'open',
    platform: item.platform || (enrichedRefs.length === 1 ? enrichedRefs[0].platform : 'multi'),
    project_path: item.project_path || null,
    cwd: item.cwd || null,
    last_activity: item.last_activity || null,
    recommended_action: item.recommended_action || '',
    objective: item.objective || null,
    current_state: item.current_state || '',
    completed: Array.isArray(item.completed) ? item.completed : [],
    pending: Array.isArray(item.pending) ? item.pending : [],
    blockers: Array.isArray(item.blockers) ? item.blockers : [],
    task_analysis: item.task_analysis || null,
    lifecycle,
    progress: progressFor(item),
    inferred,
    confidence,
    evidence: Array.isArray(item.evidence) ? item.evidence : [],
    session_refs: enrichedRefs,
    task_refs: taskRefs,
    operable,
    unavailable_reason: unavailableReason,
    source_work_item_ids: Array.isArray(item.source_work_item_ids) ? item.source_work_item_ids : [],
    confirmed: item.confirmed === true,
    attention: item,
  };
  result.attention_id = result.attention_id || stableAttentionId(result.work_item_id);
  return result;
}

function combineWorkItems(items, { lifecycleRecords } = {}) {
  const sourceIds = items.map((item) => item.work_item_id);
  const sessionRefs = uniqueByKey(
    items.flatMap((item) => item.session_refs || []),
    sessionKey
  );
  const taskRefs = uniqueByKey(
    items.flatMap((item) => item.task_refs || []),
    taskKey
  );
  const kinds = [...new Set(items.map((item) => item.kind))];
  const platform = [...new Set(items.map((item) => item.platform))];
  const projectPaths = [...new Set(items.map((item) => item.project_path).filter(Boolean))];
  const cwds = [...new Set(items.map((item) => item.cwd).filter(Boolean))];
  const lastActivity =
    items
      .map((item) => item.last_activity)
      .filter(Boolean)
      .sort()
      .at(-1) || null;
  const combinedId = workItemId({ kind: kinds.length === 1 ? kinds[0] : 'attention_conflict' }, sessionRefs, taskRefs);
  const attention = {
    attention_id: stableAttentionId(combinedId),
    kind: kinds.length === 1 ? kinds[0] : 'attention_conflict',
    priority: maxPriority(items.map((item) => item.priority)),
    priority_score: Math.max(...items.map((item) => item.priority_score || 0)),
    priority_reasons: [...new Set(items.flatMap((item) => item.priority_reasons || []))],
    title: `合并工作事项：${items.map((item) => item.title).join('、')}`.slice(0, 240),
    reason: `用户确认将 ${items.length} 个工作事项合并，保留来源和 session 证据。`,
    status: items.every((item) => item.status === 'completed') ? 'completed' : 'open',
    platform: platform.length === 1 ? platform[0] : 'multi',
    session_refs: sessionRefs,
    project_path: projectPaths.length === 1 ? projectPaths[0] : null,
    cwd: cwds.length === 1 ? cwds[0] : null,
    last_activity: lastActivity,
    recommended_action: '按合并后的 session 证据确认工作范围，再选择一个目标继续处理。',
    evidence: uniqueByKey(
      items.flatMap((item) => item.evidence || []),
      (entry) => JSON.stringify(entry)
    ),
    confidence: confidenceMin(items.map((item) => item.confidence)),
    inferred: items.some((item) => item.inferred),
    objective:
      items
        .map((item) => item.objective)
        .filter(Boolean)
        .join('；') || null,
    current_state: items
      .map((item) => item.current_state)
      .filter(Boolean)
      .join('；'),
    completed: [...new Set(items.flatMap((item) => item.completed || []))],
    pending: [...new Set(items.flatMap((item) => item.pending || []))],
    blockers: [...new Set(items.flatMap((item) => item.blockers || []))],
    task_refs: taskRefs,
    source_work_item_ids: sourceIds,
    confirmed: true,
    task_analysis: items.every((item) => JSON.stringify(item.task_analysis) === JSON.stringify(items[0].task_analysis))
      ? items[0].task_analysis || null
      : null,
  };
  const result = deriveWorkItem(attention, { lifecycleRecords, forcedWorkItemId: combinedId });
  result.source_work_item_ids = sourceIds;
  result.confirmed = true;
  return result;
}

function splitWorkItem(item, groups, { lifecycleRecords } = {}) {
  return groups.map((group, index) => {
    const sessionKeys = new Set((group.session_refs || []).map(sessionKey));
    const taskKeys = new Set((group.task_refs || []).map(taskKey));
    const sessionRefs = (item.session_refs || []).filter((ref) => sessionKeys.has(sessionKey(ref)));
    const taskRefs = (item.task_refs || []).filter((ref) => taskKeys.has(taskKey(ref)));
    const splitId = workItemId({ kind: item.kind }, sessionRefs, taskRefs);
    const attention = {
      ...item.attention,
      attention_id: stableAttentionId(splitId),
      title: `${item.title}（分组 ${index + 1}）`,
      session_refs: sessionRefs,
      task_refs: taskRefs,
      evidence: item.evidence,
      pending: taskRefs.map((ref) => ref.title).filter(Boolean),
      source_work_item_ids: [item.work_item_id],
      confirmed: true,
    };
    const result = deriveWorkItem(attention, { lifecycleRecords, forcedWorkItemId: splitId });
    result.source_work_item_ids = [item.work_item_id];
    result.confirmed = true;
    return result;
  });
}

function applyWorkItemOperations(items, operations = [], { lifecycleRecords } = {}) {
  let current = [...items];
  for (const operation of Array.isArray(operations) ? operations : []) {
    if (operation?.operation === 'merge') {
      const ids = Array.isArray(operation.source_work_item_ids) ? operation.source_work_item_ids : [];
      const selected = ids.map((id) => current.find((item) => item.work_item_id === id)).filter(Boolean);
      if (selected.length !== ids.length || selected.length < 2) continue;
      const merged = combineWorkItems(selected, { lifecycleRecords });
      if (operation.result_work_item_id) merged.work_item_id = operation.result_work_item_id;
      merged.attention_id = stableAttentionId(merged.work_item_id);
      current = current.filter((item) => !ids.includes(item.work_item_id));
      current.push(merged);
    } else if (operation?.operation === 'split') {
      const source = current.find((item) => item.work_item_id === operation.source_work_item_id);
      if (!source || !Array.isArray(operation.groups) || operation.groups.length < 2) continue;
      const split = splitWorkItem(source, operation.groups, { lifecycleRecords });
      if (split.length < 2 || split.some((item) => !item.session_refs.length && !item.task_refs.length)) continue;
      current = current.filter((item) => item.work_item_id !== source.work_item_id).concat(split);
    }
  }
  return current;
}

function deriveWorkItems({ attentionItems = [], lifecycleRecords, operations = [] } = {}) {
  const derived = attentionItems.map((item) => deriveWorkItem(item, { lifecycleRecords }));
  return applyWorkItemOperations(derived, operations, { lifecycleRecords });
}

function isDefaultVisible(workItem, { includeUnavailable = false } = {}) {
  if (includeUnavailable) return true;
  if (workItem.lifecycle === 'archived') return false;
  return workItem.lifecycle !== 'deleted' || workItem.operable;
}

function filterWorkItems(workItems, options = {}) {
  return workItems.filter((item) => isDefaultVisible(item, options));
}

function projectAttentionItem(workItem) {
  const { attention, ...metadata } = workItem;
  return {
    ...attention,
    ...metadata,
    work_item_id: workItem.work_item_id,
    work_item_lifecycle: workItem.lifecycle,
    work_item_progress: workItem.progress,
  };
}

module.exports = {
  deriveWorkItem,
  deriveWorkItems,
  filterWorkItems,
  isDefaultVisible,
  projectAttentionItem,
  applyWorkItemOperations,
  combineWorkItems,
  splitWorkItem,
  sessionKey,
  taskKey,
  workItemId,
};
