const { array, boolean, literal, named, nullable, number, object, optional, string, union } = require('./schema');

const AttentionEvidence = named(
  'AttentionEvidence',
  object({
    type: string(),
    label: string(),
    value: nullable(string()),
    message_id: nullable(string()),
    source: string(),
    inferred: boolean(),
  })
);

const AttentionSessionRef = named(
  'AttentionSessionRef',
  object({
    platform: string(),
    session_id: string(),
    agent: optional(nullable(string())),
    title: nullable(string()),
    cwd: nullable(string()),
    project_path: nullable(string()),
    lifecycle: optional(union(literal('active'), literal('archived'), literal('deleted'))),
    operable: optional(boolean()),
    archived: optional(boolean()),
    evidence: array(AttentionEvidence),
  })
);

const WorkItemTaskAnalysis = named(
  'WorkItemTaskAnalysis',
  object({
    method: optional(nullable(string())),
    model: optional(nullable(string())),
    purpose: optional(nullable(string())),
    purpose_detail: optional(nullable(string())),
    total: number({ integer: true }),
    unfinished: number({ integer: true }),
    completed: number({ integer: true }),
    trustworthy: boolean(),
    generated_at: optional(nullable(string())),
  })
);

const InterventionStatus = union(
  literal('created'),
  literal('sending'),
  literal('awaiting_agent'),
  literal('advanced'),
  literal('delivery_unknown'),
  literal('failed'),
  literal('expired')
);

const InterventionTarget = named(
  'InterventionTarget',
  object({
    platform: string(),
    agent: nullable(string()),
    session_id: string(),
    title: string(),
    cwd: nullable(string()),
    project_path: nullable(string()),
    target_fingerprint: string(),
    snapshot: object({}, { open: true }),
    activity: object({}, { open: true }),
  })
);

const AttentionIntervention = named(
  'AttentionIntervention',
  object({
    source: literal('agentxray'),
    schema_version: number({ integer: true }),
    acceptance_criteria: array(string()),
    inferred: boolean(),
    phase_evidence: optional(object({}, { open: true })),
    handoff_id: string(),
    attention_id: string(),
    platform: string(),
    agent: nullable(string()),
    session_id: string(),
    title: string(),
    cwd: nullable(string()),
    project_path: nullable(string()),
    target: InterventionTarget,
    target_fingerprint: string(),
    snapshot_version: string(),
    snapshot: object({}, { open: true }),
    activity: object({}, { open: true }),
    session_refs: array(AttentionSessionRef),
    reason: string(),
    objective: nullable(string()),
    current_state: string(),
    completed: array(string()),
    pending: array(string()),
    blockers: array(string()),
    recommended_action: string(),
    confidence: union(literal('high'), literal('medium'), literal('low')),
    work_item_id: optional(nullable(string())),
    work_item_snapshot_version: optional(nullable(string())),
    decision_id: optional(nullable(string())),
    auto_advance_depth: optional(number({ integer: true })),
    trigger_event_id: optional(nullable(string())),
    decision: optional(nullable(object({}, { open: true }))),
    approval_kind: optional(union(literal('send_prompt'), literal('review_decision'))),
    approval_required: optional(boolean()),
    approval_reasons: optional(array(string())),
    source_kind: optional(string()),
    expires_at: string(),
    user_request: string(),
    optimized_prompt: string(),
    idempotency_key: string(),
    status: InterventionStatus,
    delivery: nullable(object({}, { open: true })),
    error: nullable(string()),
    created_at: string(),
    updated_at: string(),
  })
);

const AttentionInterventionResponse = named(
  'AttentionInterventionResponse',
  object({
    ok: optional(boolean()),
    accepted: optional(boolean()),
    receipt_id: optional(string()),
    intervention: AttentionIntervention,
  })
);

const AttentionInterventionError = named(
  'AttentionInterventionError',
  object({
    ok: literal(false),
    code: string(),
    message: string(),
    details: optional(object({}, { open: true })),
  })
);

const AttentionItem = named(
  'AttentionItem',
  object({
    attention_id: string(),
    kind: union(
      literal('needs_follow_up'),
      literal('unfinished_task'),
      literal('blocked'),
      literal('attention_conflict')
    ),
    priority: union(literal('critical'), literal('high'), literal('medium'), literal('low')),
    priority_score: number({ integer: true }),
    priority_reasons: array(string()),
    title: string(),
    reason: string(),
    status: literal('open'),
    platform: string(),
    session_refs: array(AttentionSessionRef),
    project_path: nullable(string()),
    cwd: nullable(string()),
    last_activity: nullable(string()),
    recommended_action: string(),
    evidence: array(AttentionEvidence),
    confidence: union(literal('high'), literal('medium'), literal('low')),
    inferred: boolean(),
    objective: nullable(string()),
    current_state: string(),
    completed: array(string()),
    pending: array(string()),
    blockers: array(string()),
    work_item_id: optional(string()),
    work_item_lifecycle: optional(union(literal('active'), literal('archived'), literal('deleted'))),
    work_item_progress: optional(
      union(literal('running'), literal('waiting_user'), literal('blocked'), literal('completed'))
    ),
    task_refs: optional(array(object({}, { open: true }))),
    operable: optional(boolean()),
    unavailable_reason: optional(nullable(string())),
  })
);

const AttentionHandoff = named(
  'AttentionHandoff',
  object({
    source: literal('agentxray'),
    attention_id: string(),
    title: string(),
    reason: string(),
    status: literal('open'),
    objective: nullable(string()),
    current_state: string(),
    completed: array(string()),
    pending: array(string()),
    blockers: array(string()),
    recommended_action: string(),
    acceptance_criteria: array(string()),
    session_refs: array(AttentionSessionRef),
    confidence: union(literal('high'), literal('medium'), literal('low')),
  })
);

const AttentionTargetQuery = named(
  'AttentionTargetQuery',
  object({
    platform: string({ maxLength: 64, pattern: /^[A-Za-z0-9._-]+$/ }),
    session_id: string({ maxLength: 512 }),
    agent: optional(nullable(string({ maxLength: 128 }))),
  })
);

const AttentionTargetContext = named(
  'AttentionTargetContext',
  object({
    source: literal('agentxray'),
    attention_id: string(),
    target: InterventionTarget,
    title: string(),
    reason: string(),
    objective: nullable(string()),
    current_state: string(),
    completed: array(string()),
    pending: array(string()),
    blockers: array(string()),
    recommended_action: string(),
    acceptance_criteria: array(string()),
    session_refs: array(AttentionSessionRef),
    confidence: union(literal('high'), literal('medium'), literal('low')),
    inferred: boolean(),
  })
);

const AttentionQuery = named(
  'AttentionQuery',
  object({
    status: optional(literal('open')),
    kind: optional(
      union(literal('needs_follow_up'), literal('unfinished_task'), literal('blocked'), literal('attention_conflict'))
    ),
    platform: optional(string({ maxLength: 64, pattern: /^[A-Za-z0-9._-]+$/ })),
    include_low_confidence: optional(boolean({ from: 'query' })),
    include_unavailable: optional(boolean({ from: 'query' })),
  })
);

const AttentionResponse = named(
  'AttentionResponse',
  object({
    generated_at: string(),
    items: array(AttentionItem),
  })
);

const WorkItem = named(
  'WorkItem',
  object({
    work_item_id: string(),
    attention_id: string(),
    kind: union(
      literal('needs_follow_up'),
      literal('unfinished_task'),
      literal('blocked'),
      literal('attention_conflict')
    ),
    priority: union(literal('critical'), literal('high'), literal('medium'), literal('low')),
    priority_score: number({ integer: true }),
    priority_reasons: array(string()),
    title: string(),
    reason: string(),
    status: string(),
    lifecycle: union(literal('active'), literal('archived'), literal('deleted')),
    progress: union(literal('running'), literal('waiting_user'), literal('blocked'), literal('completed')),
    inferred: boolean(),
    confidence: union(literal('high'), literal('medium'), literal('low')),
    evidence: array(AttentionEvidence),
    session_refs: array(AttentionSessionRef),
    task_refs: array(object({}, { open: true })),
    operable: boolean(),
    unavailable_reason: nullable(string()),
    platform: string(),
    project_path: nullable(string()),
    cwd: nullable(string()),
    last_activity: nullable(string()),
    recommended_action: string(),
    objective: nullable(string()),
    current_state: string(),
    completed: array(string()),
    pending: array(string()),
    blockers: array(string()),
    task_analysis: optional(nullable(WorkItemTaskAnalysis)),
    source_work_item_ids: array(string()),
    confirmed: boolean(),
  })
);

const WorkItemResponse = named(
  'WorkItemResponse',
  object({
    generated_at: string(),
    snapshot_version: string(),
    items: array(WorkItem),
  })
);

const WorkItemAdvanceDecision = named(
  'WorkItemAdvanceDecision',
  object({
    status: union(
      literal('ready'),
      literal('in_progress'),
      literal('blocked'),
      literal('needs_user_decision'),
      literal('completed'),
      literal('insufficient_context')
    ),
    decision_type: string(),
    final_prompt: string(),
    recommended_next_step: object({}, { open: true }),
    recommendation_reason: string(),
    evidence: array(string()),
    missing: array(string()),
    conflicts: array(string()),
    needs_user_confirmation: array(string()),
    clarifying_questions: array(string()),
    out_of_scope_suggestions: array(string()),
    context_available: optional(boolean()),
    context_error: optional(nullable(string())),
    risk_level: union(literal('low'), literal('medium'), literal('high')),
    approval_required: boolean(),
    approval_reasons: array(string()),
  })
);

const WorkItemApproval = named(
  'WorkItemApproval',
  object({
    handoff_id: string(),
    decision_id: optional(nullable(string())),
    approval_url: string(),
    approval_required: boolean(),
    expires_at: string(),
    message: string(),
    message_required: boolean(),
    target: InterventionTarget,
    target_fingerprint: string(),
    snapshot_version: string(),
    work_item_snapshot_version: nullable(string()),
    approval_reasons: array(string()),
    required_fields: array(string()),
  })
);

const WorkItemAdvanceResponse = named(
  'WorkItemAdvanceResponse',
  object({
    ok: literal(true),
    status: union(
      literal('awaiting_approval'),
      literal('sent'),
      literal('completed'),
      literal('sending'),
      literal('delivery_unknown'),
      literal('failed')
    ),
    work_item_id: string(),
    snapshot_version: string(),
    target: InterventionTarget,
    decision_id: optional(nullable(string())),
    decision: WorkItemAdvanceDecision,
    approval: nullable(WorkItemApproval),
    intervention: optional(nullable(AttentionIntervention)),
    receipt_id: optional(string()),
    idempotent: optional(boolean()),
  })
);

const WorkItemApprovalResponse = named(
  'WorkItemApprovalResponse',
  object({
    ok: literal(true),
    status: literal('sent'),
    work_item_id: string(),
    snapshot_version: string(),
    decision_id: optional(nullable(string())),
    decision: WorkItemAdvanceDecision,
    approval: nullable(WorkItemApproval),
    receipt_id: string(),
    intervention: AttentionIntervention,
  })
);

const WorkItemDecisionApproval = named(
  'WorkItemDecisionApproval',
  object({
    handoff_id: string(),
    status: string(),
    expires_at: string(),
    error: nullable(string()),
    approval_reasons: array(string()),
    message: string(),
  })
);

const WorkItemDecisionRecord = named(
  'WorkItemDecisionRecord',
  object({
    decision_id: string(),
    decision_key: string(),
    work_item_id: string(),
    work_item_snapshot_version: string(),
    target: object({}, { open: true }),
    target_fingerprint: string(),
    snapshot_version: string(),
    decision: object({}, { open: true }),
    policy: object({}, { open: true }),
    approval_id: nullable(string()),
    status: string(),
    auto_advance_depth: number({ integer: true }),
    trigger_event_id: nullable(string()),
    created_at: string(),
    updated_at: string(),
    approval: optional(nullable(WorkItemDecisionApproval)),
  })
);

const WorkItemTurnEventRecord = named(
  'WorkItemTurnEventRecord',
  object({
    event_id: string(),
    type: literal('turn_completed'),
    handoff_id: string(),
    decision_id: nullable(string()),
    work_item_id: string(),
    evidence: object({}, { open: true }),
    status: union(literal('pending'), literal('completed'), literal('failed'), literal('stopped')),
    attempts: number({ integer: true }),
    last_error: nullable(string()),
    next_attempt_at: nullable(string()),
    result: nullable(object({}, { open: true })),
    created_at: string(),
    updated_at: string(),
  })
);

const WorkItemHistoryQuery = named(
  'WorkItemHistoryQuery',
  object({
    limit: optional(number({ integer: true, min: 1, max: 100, from: 'query' })),
    decision_offset: optional(number({ integer: true, min: 0, from: 'query' })),
    turn_offset: optional(number({ integer: true, min: 0, from: 'query' })),
    decision_status: optional(string()),
    turn_status: optional(string()),
  })
);

const WorkItemHistoryPage = named(
  'WorkItemHistoryPage',
  object({
    limit: number({ integer: true }),
    decision_offset: number({ integer: true }),
    turn_event_offset: number({ integer: true }),
    decision_total: number({ integer: true }),
    turn_event_total: number({ integer: true }),
    has_more_decisions: boolean(),
    has_more_turn_events: boolean(),
  })
);

const WorkItemQuietHours = named(
  'WorkItemQuietHours',
  object({
    enabled: boolean(),
    start: string(),
    end: string(),
    timezone: string(),
  })
);

const WorkItemNotificationSettings = named(
  'WorkItemNotificationSettings',
  object({
    enabled: boolean(),
    quiet_hours: WorkItemQuietHours,
    muted_work_item_ids: array(string()),
  })
);

const WorkItemNotificationSettingsResponse = named(
  'WorkItemNotificationSettingsResponse',
  object({
    settings: WorkItemNotificationSettings,
  })
);

const WorkItemHistoryResponse = named(
  'WorkItemHistoryResponse',
  object({
    generated_at: string(),
    work_item_id: string(),
    decisions: array(WorkItemDecisionRecord),
    turn_events: array(WorkItemTurnEventRecord),
    page: WorkItemHistoryPage,
  })
);

module.exports = {
  AttentionEvidence,
  AttentionSessionRef,
  AttentionItem,
  AttentionHandoff,
  AttentionTargetQuery,
  AttentionTargetContext,
  AttentionQuery,
  AttentionResponse,
  WorkItemTaskAnalysis,
  WorkItem,
  WorkItemResponse,
  WorkItemAdvanceDecision,
  WorkItemApproval,
  WorkItemAdvanceResponse,
  WorkItemApprovalResponse,
  WorkItemDecisionApproval,
  WorkItemDecisionRecord,
  WorkItemTurnEventRecord,
  WorkItemHistoryResponse,
  WorkItemHistoryQuery,
  WorkItemHistoryPage,
  WorkItemQuietHours,
  WorkItemNotificationSettings,
  WorkItemNotificationSettingsResponse,
  InterventionTarget,
  AttentionIntervention,
  AttentionInterventionResponse,
  AttentionInterventionError,
};
