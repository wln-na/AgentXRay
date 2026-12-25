// Read-only, versioned protocol used by each node and the local coordinator.
const { object, literal, array, string, named, boolean, number, optional, nullable, union } = require('./schema');
const { SessionSummary, SessionDetail } = require('./sessions');
const PROTOCOL_VERSION = 1;
const REQUIRED_CAPABILITIES = ['sessions', 'search', 'watch'];
const NodeCapabilities = named(
  'FederationNodeCapabilities',
  object({
    protocolVersion: literal(PROTOCOL_VERSION),
    capabilities: array(string()),
    platforms: array(string()),
  })
);
const FederationSource = named(
  'FederationSource',
  object({
    id: string(),
    name: string(),
    sshAlias: optional(string()),
    port: optional(number()),
    enabled: boolean(),
    status: string(),
    error: optional(string()),
  })
);
const FederationStatus = named(
  'FederationStatus',
  object({
    sourceId: string(),
    sourceName: string(),
    status: string(),
    error: optional(string()),
  })
);
const FederationItem = named(
  'FederationItem',
  object({
    sourceId: string(),
    sourceName: string(),
    platform: string(),
    agent: string(),
    session: SessionSummary,
  })
);
const FederationSearchMatch = named(
  'FederationSearchMatch',
  object({ snippet: string(), role: string(), messageId: optional(nullable(string())) })
);
const FederationSearchItem = named(
  'FederationSearchItem',
  object({
    sourceId: string(),
    sourceName: string(),
    platform: string(),
    agent: string(),
    sessionId: string(),
    title: string(),
    cwd: optional(string()),
    matches: array(FederationSearchMatch),
  })
);
const FederationPage = named(
  'FederationPage',
  object({
    items: array(union(FederationItem, FederationSearchItem)),
    nextCursor: nullable(string()),
    total: number({ integer: true }),
    statuses: array(FederationStatus),
    partial: boolean(),
  })
);
function assertNodeCapabilities(value) {
  const parsed = NodeCapabilities.parse(value);
  if (!REQUIRED_CAPABILITIES.every((capability) => parsed.capabilities.includes(capability))) {
    throw new Error('Remote AgentXRay is missing required read-only capabilities');
  }
  return parsed;
}
module.exports = {
  PROTOCOL_VERSION,
  REQUIRED_CAPABILITIES,
  NodeCapabilities,
  assertNodeCapabilities,
  FederationSource,
  FederationStatus,
  FederationItem,
  FederationSearchItem,
  FederationPage,
  definitions: [
    NodeCapabilities,
    FederationSource,
    FederationStatus,
    FederationItem,
    FederationSearchMatch,
    FederationSearchItem,
    FederationPage,
  ],
  routes: {
    'federation.capabilities': { response: NodeCapabilities },
    'federation.sources': { response: object({ sources: array(FederationSource) }) },
    'federation.page': { response: FederationPage },
    'federation.detail': { response: SessionDetail },
  },
};
