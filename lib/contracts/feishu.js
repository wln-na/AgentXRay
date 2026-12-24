const { named, object, number, string, boolean, optional, nullable, array } = require('./schema');

const FeishuGroupIssue = named(
  'FeishuGroupIssue',
  object({
    id: string(),
    at: string(),
    detail: string(),
    rebuild: boolean(),
    alertFailed: boolean(),
  })
);
const groupStatus = { url: optional(string()), issue: optional(FeishuGroupIssue) };
const FeishuTopic = named(
  'FeishuTopic',
  object({
    ...groupStatus,
    chatId: string(),
    rootMessageId: string(),
    threadId: optional(string()),
  })
);
const FeishuInbound = named(
  'FeishuInbound',
  object({
    at: string(),
    chatType: string(),
    messageType: string(),
    route: string(),
    status: string(),
    target: optional(string()),
    requestId: optional(string()),
    receipt: optional(string()),
  })
);
const FeishuTarget = named(
  'FeishuTarget',
  object({
    platform: string(),
    sessionId: string(),
    ...groupStatus,
    lastActivity: optional(string()),
    readiness: optional(object({ readable: boolean(), online: boolean(), detail: string() })),
    handle: string(),
    title: optional(string()),
    reply: boolean(),
    groupType: optional(string()),
    error: boolean(),
    chatId: optional(string()),
    rootMessageId: optional(string()),
    cockpitTopic: optional(FeishuTopic),
    lastInbound: optional(FeishuInbound),
  })
);
const FeishuCommand = named(
  'FeishuCommand',
  object({
    requestId: string(),
    at: string(),
    updatedAt: string(),
    route: string(),
    platform: string(),
    sessionId: string(),
    status: string(),
    label: string(),
    detail: optional(string()),
    preview: optional(string()),
    position: optional(number({ integer: true })),
    expiresAt: optional(string()),
    canRetry: boolean(),
    sessionSent: optional(boolean()),
    cockpitSent: optional(boolean()),
    noticeFailed: optional(boolean()),
  })
);
const FeishuChecks = named(
  'FeishuChecks',
  object({ at: string(), items: array(object({ name: string(), state: string(), detail: string() })) })
);
const FeishuRuntime = named(
  'FeishuRuntime',
  object({
    mode: string(),
    sleepSafe: boolean(),
    lastSeen: string(),
    heartbeat: optional(boolean()),
    online: optional(number({ integer: true })),
    detail: optional(string()),
    checkedAt: optional(string()),
    gapSeconds: optional(number({ integer: true })),
    recoveredAt: optional(string()),
    awake: optional(object({ supported: boolean(), until: optional(string()) })),
  })
);
const FeishuStatus = named(
  'FeishuStatus',
  object({
    configured: boolean(),
    commands: optional(array(FeishuCommand)),
    checks: optional(FeishuChecks),
    replies: optional(boolean()),
    targets: array(FeishuTarget),
    cockpit: optional(nullable(FeishuTopic)),
    runtime: optional(FeishuRuntime),
    listener: optional(object({ state: string(), error: optional(string()) })),
    lastInbound: optional(nullable(FeishuInbound)),
  })
);
module.exports = {
  definitions: [
    FeishuGroupIssue,
    FeishuTopic,
    FeishuInbound,
    FeishuTarget,
    FeishuCommand,
    FeishuChecks,
    FeishuRuntime,
    FeishuStatus,
  ],
  routes: { 'feishu.status': { response: FeishuStatus } },
};
