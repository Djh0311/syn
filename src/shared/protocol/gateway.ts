import { z } from "zod";
import { LennyChannelCooldownSchema, LennyProtocolKindSchema } from "../contracts/lenny";
import { GatewayMcpTransportConflictSchema } from "../contracts/mcpRemoteSync";
import {
  AccountAuthStateSchema,
  EffectiveAccountStateSchema,
  FamilyPoolSummarySchema,
  QuotaErrorCodeSchema,
  RingSliceSchema,
} from "../contracts/ssot";
import {
  GatewayCutoverPhase,
  GatewayLeasesResponse,
  GatewayMigrationRequest,
  GatewayMigrationResponse,
  GatewayMigrationRollbackRequest,
  GatewayMigrationRollbackResponse,
  GatewayMigrationVerifyResponse,
  GatewayNativeIdentity,
  GatewaySyncApplyResponse,
  GatewaySyncBundle,
  GatewayVaultStatus,
} from "../gatewayVaultProtocol";
import { redactSecrets } from "../redaction";
import { SynHubServiceUsageStatsSchema } from "../contracts/synHubCodeMode";
import { isPublicMcpOAuthUrl } from "../urlPolicy";
import { count, id, MachineDescriptor, timestamp } from "./core";
import { ActionReceipt } from "./governance";

export const CapabilitySource = z.enum(["cursor", "factory", "devin", "warp"]);
export type CapabilitySource = z.infer<typeof CapabilitySource>;
export const CapabilitySlot = z.strictObject({
  source: CapabilitySource,
  accountKey: id,
});
export type CapabilitySlot = z.infer<typeof CapabilitySlot>;
export const CapabilityEvidence = z.strictObject({
  kind: z.enum(["account_probe", "source_catalog", "annotation"]),
  observedAt: timestamp,
  expiresAt: timestamp,
});
export type CapabilityEvidence = z.infer<typeof CapabilityEvidence>;
export const CapabilityOfferEffort = z.strictObject({
  id,
  nativeParams: z.record(id, z.json()),
});
export type CapabilityOfferEffort = z.infer<typeof CapabilityOfferEffort>;
export const CapabilityOffer = CapabilitySlot.extend({
  displayId: id,
  modelId: id,
  routeAliases: z.array(id),
  displayName: id,
  vendor: id.nullable(),
  inputModalities: z.array(id).nullable(),
  entitlement: z.enum(["allowed", "denied", "unknown"]),
  evidence: CapabilityEvidence,
  efforts: z.array(CapabilityOfferEffort).nullable(),
  serviceTiers: z.array(id).nullable(),
  contextLength: z.int().positive().nullable(),
  maxOutputTokens: z.int().positive().nullable(),
  protocol: LennyProtocolKindSchema.optional(),
});
export type CapabilityOffer = z.infer<typeof CapabilityOffer>;
export const CapabilitySnapshot = z.strictObject({
  schemaVersion: z.literal(1),
  snapshotVersion: id,
  generatedAt: timestamp,
  offers: z.array(CapabilityOffer),
});
export type CapabilitySnapshot = z.infer<typeof CapabilitySnapshot>;
export const RoutedAccount = CapabilitySlot.extend({
  snapshotVersion: id,
  displayId: id,
  modelId: id,
  routeAlias: id.nullable(),
  effortId: id.nullable(),
  serviceTier: id.nullable(),
  contextLength: z.int().positive().nullable(),
  callId: id,
  turnId: id.optional(),
  runId: id.optional(),
});
export type RoutedAccount = z.infer<typeof RoutedAccount>;

export const AccessMode = z.enum(["official-cli", "lenny-pool", "gateway"]);
export type AccessMode = z.infer<typeof AccessMode>;
export const RouteAttribution = z.object({
  source: id,
  account: z.string().nullable(),
  alias: z.string().nullable(),
  why: z.string().nullable(),
  failoverFrom: z.string().nullish(),
  resolvedModel: z.string().nullish(),
  cascadedFrom: z.string().nullish(),
  cascadeReason: z.string().nullish(),
  cliVersion: z.string().nullish(),
  accessMode: AccessMode.nullish(),
  decision: RoutedAccount.nullish(),
});
export const DEFAULT_RECOMMENDED_SCHEDULE_ENTRY = "agy";
export const DEFAULT_RECOMMENDED_SCHEDULE_MODEL = "gemini-pro-orchestrator-neon";
export const AutoResumePlan = z.object({
  state: z.enum(["waiting_reset", "switching"]),
  threadId: id,
  resumeAt: timestamp,
  provider: id,
  exhaustedAccount: id,
  resumeAccount: id.optional(),
  reason: id,
  retryCount: count,
  requestId: id.optional(),
  failedCallId: id.optional(),
  failedTurnId: id.optional(),
  hadToolSideEffect: z.boolean().optional(),
  toolSummary: z.string().max(4000).optional(),
});
const RequestBillingMode = z.enum(["free", "subscription", "metered", "unknown"]);
export const TurnUsageRecord = z.object({
  synCallId: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/i).optional(),
  requestId: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/i).optional(),
  requestIds: z.array(z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/i)).optional(),
  upstreamReceiptId: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/i).optional(),
  upstreamReceiptIds: z.array(z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/i)).optional(),
  meterIdentity: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  requestSource: z.enum(["gateway", "turn", "native"]).optional(),
  reconciliation: z.enum(["native-overlap", "turn-coverage", "ownership-conflict"]).optional(),
  usageEvidence: z.literal("turn").optional(),
  billingMode: RequestBillingMode.optional(),
  chargedUsd: z.number().nonnegative().nullable().optional(),
  priceKnown: z.boolean().optional(),
  priceStatus: z.enum(["known", "unknown"]).optional(),
  quotaStatus: z.enum(["reported", "stale", "unknown"]).optional(),
  requestObserved: z.boolean().optional(),
  upstreamAttempt: count.optional(),
  linkedThread: z.boolean().optional(),
  id,
  recordedAt: timestamp,
  threadId: id,
  projectId: id,
  entryId: id,
  provider: id,
  model: z.string().nullable(),
  effort: z.string().nullable(),
  account: z.string().nullable(),
  accountAlias: z.string().nullable(),
  accountWhy: z.string().nullable(),
  routeSource: z.string().nullable(),
  failoverFrom: z.string().nullable(),
  cliVersion: z.string().nullish(),
  accessMode: AccessMode.nullish(),
  usageStatus: z.enum(["measured", "estimated", "unknown"]),
  inputScope: z.literal("uncached").optional(),
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cacheReadTokens: count.nullable(),
  cacheWriteTokens: count.nullable(),
  reasoningTokens: count.nullable(),
  totalTokens: count.nullable(),
  unitPrice: z
    .object({
      inputPerM: z.number(),
      outputPerM: z.number(),
      cacheReadPerM: z.number(),
      cacheWritePerM: z.number(),
      source: id,
      capturedAt: timestamp,
    })
    .nullable(),
  estimatedUsd: z.number().nonnegative().nullable(),
  durationMs: count,
  status: id,
  retryCount: count,
  roomId: id.optional(),
  roundId: id.optional(),
  memberId: id.optional(),
  machineId: id.optional(),
  retryRelation: z.string().optional(),
});
export type TurnUsageRecord = z.infer<typeof TurnUsageRecord>;
export const LedgerTokenSummary = z.object({
  totalTokens: count.nullable(),
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cacheReadTokens: count.nullable(),
  cacheWriteTokens: count.nullable(),
  reasoningTokens: count.nullable(),
  cacheHitPct: z.number().min(0).max(100).nullable(),
  partialTurns: count,
  missingTurns: count,
});
export type LedgerTokenSummary = z.infer<typeof LedgerTokenSummary>;
const ledgerTotals = z.object({
  tokens: LedgerTokenSummary.optional(),
  totalTurns: count,
  measuredTurns: count,
  unknownTurns: count,
  estimatedUsd: z.number().nullable(),
});
export const LedgerReport = ledgerTotals.extend({
  detailCount: count.optional(),
  pendingTurns: z.array(TurnUsageRecord).optional(),
  billing: z.object({
    chargedUsd: z.number().nonnegative().nullable(),
    chargedRequests: count,
    unknownChargeRequests: count,
    missingPrices: count,
    meteredEstimatedUsd: z.number().nonnegative().nullable(),
    byMode: z.record(RequestBillingMode, count),
  }).optional(),
  work: z.array(z.object({
    threadId: id, title: id.optional(), projectId: id, parentThreadId: id.nullable(),
    own: z.object({ requests: count, totalTokens: count.nullable() }),
    inclusive: z.object({ requests: count, totalTokens: count.nullable() }),
  })).optional(),
  entryAccounts: z.array(z.object({
    entryId: id, account: id.nullable(), alias: z.string().nullable(), turns: count, tokens: LedgerTokenSummary,
  })).optional(),
  byProvider: z.record(id, ledgerTotals),
  byAccount: z.record(id, ledgerTotals),
  byModel: z.record(id, ledgerTotals),
  recentTurns: z.array(TurnUsageRecord),
});
export type LedgerReport = z.infer<typeof LedgerReport>;
export const RenewalComparison = z.object({
  ambiguous: ledgerTotals.optional(),
  monthlyEquivalentUsd: z.number().nullable(),
  monthlyFixedUsd: z.number(),
  monthlyFixedCny: z.number(),
  estimatedUsd: z.number().nullable(),
  items: z.array(
    z.object({
      periodStart: timestamp,
      periodEnd: timestamp,
      monthlyEquivalentUsd: z.number().nullable(),
      periodFixedUsd: z.number().nullable().optional(),
      valueRatio: z.number().nullable(),
      name: id,
      costRaw: z.string(),
      monthlyCostCny: z.number().nullable(),
      monthlyCostUsd: z.number().nullable(),
      estimatedUsd: z.number().nullable(),
      unknownTurns: count,
      note: id,
    }),
  ),
});
const meteredPeriod = z.object({
  method: z.enum([
    "direct-meter",
    "recent-mix-extrapolation",
    "mixed-direct+extrapolation",
    "composition-unknown",
  ]),
  estimate: z.number().nullable(),
  events: count,
  unknown: count.optional(),
  conflicts: count.optional(),
  coverageGaps: count.optional(),
});
export const AgyMetering = z.object({
  rolling7d: meteredPeriod,
  previousWeek: meteredPeriod,
  byAccount: z.record(id, meteredPeriod),
  byModel: z.record(id, meteredPeriod).optional(),
  unmeteredModels: z
    .array(z.object({ model: id, events: count, lastSeenAt: timestamp.nullable().optional() }))
    .optional(),
  warnings: z.array(z.string()).optional(),
  devices: z.array(z.object({ device: id, generatedAt: timestamp.nullable(), stale: z.boolean() })),
  note: id,
});

export const McpTransport = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("stdio"), command: id, cwd: id.optional(), args: z.string().array().optional(), env: z.record(id, z.string()).optional() }),
  z.strictObject({ type: z.enum(["http", "sse"]), url: z.url({ protocol: /^https?$/ }), headers: z.record(id, z.string()).optional() }),
]);
export const CreateMcpConnectionRequest = z.strictObject({ name: id, description: z.string().optional(), enabled: z.boolean().optional(), timeoutMs: z.int().positive().max(120000).optional(), transport: McpTransport });
export const ManagedMcpConnection = z.object({ ...CreateMcpConnectionRequest.shape, id: z.uuid(), createdAt: z.number(), updatedAt: z.number(), locked: z.boolean().optional(), managedBy: z.literal("syn").optional() });
// Locked rows retain only public identity. The editor can start a fresh, empty draft.
export const LockedMcpConnection = z.object({ id: z.uuid(), name: id, enabled: z.literal(false), locked: z.literal(true), managedBy: z.literal("syn").optional() });
export type ManagedMcpConnection = z.infer<typeof ManagedMcpConnection> | (z.infer<typeof LockedMcpConnection> & { transport: z.infer<typeof McpTransport>; description?: string });
export const ProbeMcpResult = z.object({ ok: z.boolean(), reachable: z.boolean(), latencyMs: z.number(), config: ManagedMcpConnection, statusCode: z.int().optional(), error: z.string().optional(), serverInfo: z.object({ name: id, version: z.string().optional() }).optional(), tools: z.array(z.object({ name: id, description: z.string().optional() })).optional() });
export type McpTransport = z.infer<typeof McpTransport>;
export type CreateMcpConnectionRequest = z.infer<typeof CreateMcpConnectionRequest>;
export type ProbeMcpResult = z.infer<typeof ProbeMcpResult>;

export const UsageRange = z.enum(["24h", "7d", "30d", "90d"]);
export const UsageProviderKey = id;
export const RoutingStrategyId = z.enum(["", "order", "drain", "rotate", "usage", "pace", "free", "fast", "cheap"]);
export const AffinityId = z.enum(["", "session", "turn", "off"]);
export const UpgradeCategory = z.enum(["official-cli", "acp-adapter", "subscription-plugin", "gateway-engine"]);
export const MagpieStatus = z.object({ installed: z.boolean(), running: z.boolean(), unobserved: z.boolean().optional(), version: z.string().nullish(), gatewayPort: z.number(), webPort: z.number(), binaryPath: z.string().nullish(), error: z.string().nullish(), ownership: z.enum(["external", "managed", "none"]) });
export const ClaudeStatus = z.object({ installed: z.boolean(), binaryPath: z.string().nullish(), version: z.string().nullish(), loggedIn: z.boolean(), authMethod: z.string().nullish(), subscriptionType: z.string().nullish(), email: z.string().nullish(), orgName: z.string().nullish(), error: z.string().nullish(), mode: z.enum(["structured", "terminal"]), lastRateLimits: z.record(z.string(), z.unknown()).nullish() });
export const GatewayStatusResponse = z.object({ storageId: z.uuid().optional(), vault: GatewayVaultStatus.optional(), backendMode: z.enum(["magpie", "own", "hybrid"]).optional(), ownGatewayUrl: id.optional(), ownMcpUrl: id.optional(), mcpRunning: z.boolean().optional(), mcpPort: z.number().optional(), detail: z.string().optional(), machine: MachineDescriptor, magpie: MagpieStatus, claude: ClaudeStatus, updatedAt: z.string() });
export const SetClaudeModeRequest = z.object({ mode: z.enum(["structured", "terminal"]) });
export const ClaudeLoginTerminalRequest = z.object({ projectId: z.string().optional() });
export const ClaudeTerminalResumeRequest = z.object({ threadId: z.string().optional(), projectId: z.string(), sessionId: z.string().optional() });
const PriceCoverage = z.enum(["known", "partial", "unknown"]);
export type PriceCoverage = z.infer<typeof PriceCoverage>;
export const UsageProviderShare = z.object({ pricing: PriceCoverage.optional(), provider: UsageProviderKey, name: z.string(), conversations: z.number(), estimatedUsd: z.number(), totalTokens: z.number(), pct: z.number() });
export const UsageBucket = z.object({ key: z.string(), label: z.string(), codexUsd: z.number(), agyUsd: z.number(), lennyUsd: z.number(), claudeUsd: z.number(), codexTokens: z.number(), agyTokens: z.number(), lennyTokens: z.number(), claudeTokens: z.number(), totalUsd: z.number(), totalTokens: z.number() }).catchall(z.union([z.number(), z.string()]));
export const TokenCoverage = z.object({
  records: count, partialRecords: count, missingRecords: count, missingPrices: count.optional(),
  withTotal: count, withInput: count, withOutput: count, withCacheRead: count, withCacheWrite: count,
});
export type TokenCoverage = z.infer<typeof TokenCoverage>;
export const UsageTotals = z.object({ totalTokens: z.number(), cachedInputTokens: z.number(), uncachedInputTokens: z.number(), cacheCreationTokens: z.number(), outputTokens: z.number(), reasoningTokens: z.number(), cacheSavingsUsd: z.number(), estimatedUsd: z.number(), conversations: z.number() });
export const UsageModelRow = z.object({
  model: z.string(), provider: UsageProviderKey, estimatedUsd: z.number(), totalTokens: z.number(), pct: z.number(),
  pricing: PriceCoverage.optional(),
  buckets: z.record(z.string(), z.object({estimatedUsd: z.number(), totalTokens: z.number()})).optional(),
});
export const UsageBlockData = z.object({ turns: count.optional(), coverage: TokenCoverage.optional(), totals: UsageTotals, providers: z.array(UsageProviderShare), series: z.array(UsageBucket), byModel: z.array(UsageModelRow), byDate: z.array(z.object({ label: z.string(), estimatedUsd: z.number(), totalTokens: z.number(), pct: z.number() })) });
export const UsageProjectCard = z.object({ projectId: z.string(), name: z.string(), cwd: z.string().nullish(), machineId: z.string(), machineLabel: z.string(), unassigned: z.boolean().optional(), detail: UsageBlockData, sparkline: z.array(z.object({ label: z.string(), usd: z.number(), tokens: z.number() })) });
export const UsageSummaryResponse = z.object({ ledger: LedgerReport.optional(), agyMetering: AgyMetering.optional(), renewalComparison: RenewalComparison.optional(), range: UsageRange, generatedAt: z.string(), machine: MachineDescriptor, pricingNote: z.string(), overview: UsageBlockData, projects: z.array(UsageProjectCard), scanMeta: z.object({
  rangeStart: timestamp.optional(), timeZone: z.string().optional(), supplemented: count.optional(),
  cacheWriteError: z.string().optional(),
  corruptLines: count.optional(),
  pendingLedger: z.array(z.object({ provider: z.string(), records: count, tokens: count })).optional(),
  partial: z.boolean().default(false), pendingFiles: z.int().nonnegative().optional(), filesScanned: z.number(), cachedFiles: z.number(), agySkippedConflicts: z.number(), elapsedMs: z.number() }) });
export const QuotaWindow = z.object({ id: z.string(), label: z.string(), group: z.string().optional(), period: z.string().optional(), remainingPct: z.number().nullable(), resetsAt: z.string().nullish(), resetText: z.string().nullish(), scope: z.enum(["model", "cloud"]).optional() });
const planFields = { planLabel: z.string().optional(), planTier: z.enum(["ultra", "max", "pro", "plus", "free", "unknown"]).optional(), tierRank: z.number().optional() };
const quotaSummary = {
  bottleneckPct: z.number().nullable().optional(), resetExpired: z.boolean().optional(),
  summaryWindows: z.array(z.object({ id, label: id, leftPct: z.number().nullable(), resetsAt: z.string().nullish(), resetExpired: z.boolean().optional() })).optional(),
};
const freshness = { readAt: z.string().nullish(), stale: z.boolean().optional() };
export const ResetCard = z.object({
  id: z.string().optional(),
  until: z.string().nullish(),
  window: z.string().nullish(),
});
export const ResetCardSummary = z.object({
  count: count,
  until: z.string().nullish(),
  cards: z.array(ResetCard).default([]),
});
const ssotAccountFields = {
  canonicalBrandId: z.string().optional(),
  effectiveState: EffectiveAccountStateSchema.optional(),
  primaryRemainingPct: z.number().nullable().optional(),
  servablePct: z.number().nullable().optional(),
  familyPools: z.array(FamilyPoolSummarySchema).optional(),
  ringSlices: z.array(RingSliceSchema).optional(),
  authState: AccountAuthStateSchema.optional(),
  lastErrorCode: QuotaErrorCodeSchema.optional(),
  needsReauth: z.boolean().optional(),
};
export const QuotaTierBreakdown = z.object({ planLabel: z.string(), planTier: z.string(), weight: z.number().positive(), accountCount: z.int().positive(), remainingPct: z.number().nullable() });
export const QuotaAccount = z.object({ ...planFields, ...quotaSummary, ...freshness, ...ssotAccountFields, id: z.string(), label: z.string(), plan: z.string().optional(), available: z.boolean(), poolRemoved: z.boolean().optional(), autoSwitchExcluded: z.boolean().optional(), nextResetAt: z.string().nullish(), state: z.enum(["ready", "partial", "exhausted", "cooldown", "needsLogin", "off", "unknown"]), windows: z.array(QuotaWindow), resetCards: ResetCardSummary.optional() });
export const QuotaSource = z.object({ ...quotaSummary, ...freshness, canonicalBrandId: z.string().optional(), primaryRemainingPct: z.number().nullable().optional(), servablePct: z.number().nullable().optional(), familyPools: z.array(FamilyPoolSummarySchema).optional(), ringSlices: z.array(RingSliceSchema).optional(), id: z.string(), name: z.string(), isolated: z.boolean().optional(), remainingPct: z.number().nullable(), resetText: z.string().nullish(), note: z.string().nullish(), kind: z.enum(["agent", "lenny", "claude"]), health: z.enum(["ok", "partial", "exhausted", "attention", "paused", "unknown"]), accounts: z.array(QuotaAccount), pools: z.array(QuotaWindow), aggregationMode: z.enum(["exact", "tier-weighted"]).optional(), tierBreakdown: z.array(QuotaTierBreakdown).optional() });
export const GatewayQuotasResponse = z.object({ at: z.string(), machine: MachineDescriptor, error: z.string().nullish(), sources: z.array(QuotaSource) });
export const RoutingAccountRow = z.object({
  ...planFields, ...quotaSummary,
  ...freshness,
  ...ssotAccountFields,
  pools: z.array(QuotaWindow.extend({ state: z.string(), cooldownUntil: z.string().nullish(), skipReason: z.string().nullish() })).optional(),
  exhaustedUntil: z.string().nullish(), nextFor: z.array(z.string()).optional(), nextWhy: z.string().nullish(),
  skipReasons: z.array(z.string()).optional(),
  user: z.string(), name: z.string(), plan: z.string().optional(), first: z.boolean(), pos: z.number(), state: z.string(), left: z.number().nullable(), bound: z.number(), today: z.number(), week: z.number(),
});
export const RoutingModelOffer = z.object({ source: z.string(), canonicalBrandId: z.string().optional(), enabled: z.boolean(), calls24h: z.number().optional(), calls7d: z.number().optional(), calls30d: z.number().optional() });
export const RoutingModelRow = z.object({ id: z.string(), name: z.string(), vendor: z.string().optional(), contextTokens: z.number().nullable().optional(), outputTokens: z.number().nullable().optional(), offers: z.array(RoutingModelOffer) });
export const RoutingSourceSummary = z.object({ ...quotaSummary, ...freshness, canonicalBrandId: z.string().optional(), id: z.string(), name: z.string(), revision: z.string(), enabled: z.boolean(), remainingPct: z.number().nullable(), health: z.string(), modelCount: z.number() });
const gatewayMcpDetails = {
  authType: z.enum(["none", "oauth", "headers"]).optional(),
  authenticated: z.boolean().optional(),
  url: z.string().optional(),
  lastError: z.string().optional(),
  lastCheckedAt: z.string().optional(),
  custom: z.boolean().optional(),
  hasHeaders: z.boolean().optional(),
  hasEnv: z.boolean().optional(),
  allowWrite: z.boolean().optional(),
  hadAuthHistory: z.boolean().optional(),
  authExpired: z.boolean().optional(),
  usageStats: SynHubServiceUsageStatsSchema.optional(),
  transportConflict: GatewayMcpTransportConflictSchema.optional(),
};
export const GatewayMcpConnection = z.object({
  id, name: id, description: z.string().optional(), transport: z.enum(["http", "sse", "bridge", "stdio", "custom"]),
  enabled: z.boolean(), status: z.enum(["connected", "authorized_idle", "needs_auth", "error", "disabled", "stopped", "unknown"]), toolCount: z.number().int().nonnegative().nullish(), detail: z.string().optional(),
  ...gatewayMcpDetails,
});
export const McpConnectionListItem = z.union([LockedMcpConnection, ManagedMcpConnection, GatewayMcpConnection.extend({ managedBy: z.literal("gateway") })]);
export type GatewayMcpConnection = z.infer<typeof GatewayMcpConnection>;
export function gatewayConnectionRow(raw: unknown, index: number): GatewayMcpConnection {
  const row = GatewayMcpConnection.safeParse(raw);
  if (row.success) return row.data;
  const safe = z.string().max(100).regex(/^[\p{L}\p{N}_. -]+$/u).refine(s => redactSecrets(s) === s);
  const publicFields = z.object({ id: safe.optional().catch(undefined), name: safe.optional().catch(undefined) }).safeParse(raw);
  return {
    id: publicFields.data?.id ?? "invalid-" + index, name: publicFields.data?.name ?? "无法读取的连接",
    enabled: false, transport: "custom", status: "error", detail: "网关连接配置无法读取",
  };
}
export const McpConnectionItem = z.object({ id: id.optional(), description: z.string().optional(), toolCount: z.number().nullish(), name: z.string(), transport: z.string(), enabled: z.boolean(), detail: z.string().nullish(), local: z.boolean().optional(), status: z.enum(["configured", "connected", "needs_login", "disabled", "unknown", "needs_auth", "stopped", "authorized_idle", "error"]), agents: z.array(z.string()).optional(), ...gatewayMcpDetails });

export const GatewayMcpServiceId = z.string().regex(/^[a-z\d][\w.-]{0,100}$/i);
export { isPublicMcpOAuthUrl };
export const GatewayMcpImportRequest = z.strictObject({
  dryRun: z.boolean(), overwrite: z.boolean().optional(), serviceIds: z.array(GatewayMcpServiceId).optional(),
});
const mcpImportItem = z.strictObject({
  serviceId: GatewayMcpServiceId.nullable(), matched: z.boolean(),
  status: z.enum(["would_import", "imported", "already_authorized", "unmatched_url", "missing_tokens", "missing_client_config", "dead", "spare", "expired", "resource_mismatch", "ambiguous_target", "ambiguous_source", "write_failed", "skipped"]),
  hasRefresh: z.boolean(), hasClientConfig: z.boolean(),
  expiresBucket: z.enum(["expired", "<1h", "<1d", ">1d", "unknown"]),
});
export const GatewayMcpImportResponse = z.strictObject({
  items: z.array(mcpImportItem), importedCount: z.int().nonnegative(), skippedCount: z.int().nonnegative(),
  unmatchedCount: z.int().nonnegative(), skippedReasons: z.partialRecord(mcpImportItem.shape.status, z.int().nonnegative()),
});
export const GatewayMcpProbeAllRequest = z.strictObject({ includeStdio: z.boolean().optional() });
export const GatewayMcpProbeAllResponse = z.strictObject({
  checkedCount: z.int().nonnegative(), failedCount: z.int().nonnegative(), skippedCount: z.int().nonnegative(),
  connections: z.array(GatewayMcpConnection),
});
export type GatewayMcpImportRequest = z.infer<typeof GatewayMcpImportRequest>;
export type GatewayMcpImportResponse = z.infer<typeof GatewayMcpImportResponse>;
export type GatewayMcpProbeAllRequest = z.infer<typeof GatewayMcpProbeAllRequest>;
export type GatewayMcpProbeAllResponse = z.infer<typeof GatewayMcpProbeAllResponse>;

export const GatewayMcpOAuthStartRequest = z.strictObject({ callbackUrl: z.string().url().max(240).optional() });
export const GatewayMcpOAuthStartResponse = z.object({ serviceId: GatewayMcpServiceId, authUrl: z.string().refine(isPublicMcpOAuthUrl), expiresAt: z.number(), state: z.string().optional(), redirectUri: z.string().optional() });
export const GatewayMcpOAuthCompleteRequest = z.strictObject({ code: z.string().optional(), state: z.string().min(1), error: z.string().optional(), error_description: z.string().optional(), errorDescription: z.string().optional() });
export const GatewayMcpOAuthCompleteResponse = z.object({ ok: z.boolean(), serviceId: z.string().optional(), error: z.string().optional() });
export const GatewayMcpOAuthStatusResponse = z.object({ id: GatewayMcpServiceId, authenticated: z.boolean(), expiresAt: z.number().optional(), hasHeaders: z.boolean(), hasEnv: z.boolean(), pending: z.boolean().optional(), authorizationFailed: z.boolean().optional() });
export const GatewayMcpUpdateRequest = z.strictObject({
  url: z.string().optional(), description: z.string().optional(), enabled: z.boolean().optional(),
  allowWrite: z.boolean().optional(),
  headers: z.record(z.string(), z.string()).optional(), env: z.record(z.string(), z.string()).optional(),
});
export const GatewayPluginWorkerStatus = z.object({
  source: id, pid: z.int().positive().nullable(), state: z.enum(["idle", "running", "degraded", "stopped"]),
  lastOkAt: z.number().nullable(), lastErrorAt: z.number().nullable(), lastError: z.string().nullable(),
  timeoutCount: count, crashCount: count, cooldownUntil: z.number().nullable(), lastDurationMs: z.number().nullable(),
});
export const GatewayPluginsStatusResponse = z.object({ plugins: GatewayPluginWorkerStatus.array() });
// Do not forward arbitrary plugin payloads: usage hooks can return their auth handle.
export const GatewayPluginUsageCollectResponse = z.object({
  quotaRevision: z.int().nonnegative(), results: z.object({
    source: id, accountId: GatewayNativeIdentity.shape.accountId.optional(), wrote: z.boolean(), ok: z.boolean(), timedOut: z.boolean().optional(), durationMs: z.number(), error: z.string().optional(),
    data: z.object({ pid: z.int().positive().optional(), remaining: z.number().optional(), remainingPct: z.number().optional(), total: z.number().optional(), used: z.number().optional(), limit: z.number().optional() }).optional(),
  }).array(),
});
export const GatewayMcpHubResponse = z.object({ url: z.url().nullable() });
// Keep source validation at the gateway so Claude Team aliases are rejected as 403, not a schema 400.
export const GatewayPluginCollectRequest = z.strictObject({ sources: z.string().array().optional(), accountId: GatewayNativeIdentity.shape.accountId.optional() })
  .refine(body => body.accountId === undefined || body.sources?.length === 1, { message: "指定账号时必须恰好选择一个来源", path: ["sources"] });
export type GatewayMcpOAuthStartRequest = z.infer<typeof GatewayMcpOAuthStartRequest>;
export type GatewayMcpOAuthStartResponse = z.infer<typeof GatewayMcpOAuthStartResponse>;
export type GatewayMcpOAuthCompleteRequest = z.infer<typeof GatewayMcpOAuthCompleteRequest>;
export type GatewayMcpOAuthCompleteResponse = z.infer<typeof GatewayMcpOAuthCompleteResponse>;
export type GatewayMcpOAuthStatusResponse = z.infer<typeof GatewayMcpOAuthStatusResponse>;
export type GatewayMcpUpdateRequest = z.infer<typeof GatewayMcpUpdateRequest>;
export type GatewayPluginWorkerStatus = z.infer<typeof GatewayPluginWorkerStatus>;
export type GatewayPluginsStatusResponse = z.infer<typeof GatewayPluginsStatusResponse>;
export type GatewayPluginUsageCollectResponse = z.infer<typeof GatewayPluginUsageCollectResponse>;

// One catalog for HTTP routing, capability registration, and CLI/MCP discovery.
const gatewayMcpInput = z.strictObject({ serviceId: GatewayMcpServiceId });
export const gatewayControlCapabilities = {
  gateway_mcp_oauth_start: { group: "mcp", command: "oauth-start", method: "POST", route: "/api/mcp/gateway/:id/oauth-start", input: GatewayMcpOAuthStartRequest.extend(gatewayMcpInput.shape), output: GatewayMcpOAuthStartResponse, description: "发起 MCP 网页授权", ephemeral: true },
  gateway_mcp_oauth_status: { group: "mcp", command: "oauth-status", method: "GET", route: "/api/mcp/gateway/:id/oauth-status", input: gatewayMcpInput, output: GatewayMcpOAuthStatusResponse, description: "查询 MCP 授权状态" },
  gateway_mcp_logout: { group: "mcp", command: "logout", method: "POST", route: "/api/mcp/gateway/:id/logout", input: gatewayMcpInput, output: GatewayMcpOAuthStatusResponse, description: "登出 MCP 网页授权" },
  gateway_mcp_probe: { group: "mcp", command: "gateway-probe", method: "POST", route: "/api/mcp/gateway/:id/probe", input: gatewayMcpInput, output: GatewayMcpConnection, description: "试连网关 MCP 服务" },
  gateway_mcp_reconnect: { group: "mcp", command: "reconnect", method: "POST", route: "/api/mcp/gateway/:id/reconnect", input: gatewayMcpInput, output: GatewayMcpConnection, description: "重连网关 MCP 服务" },
  gateway_mcp_update: { group: "mcp", command: "gateway-update", method: "PATCH", route: "/api/mcp/gateway/:id", input: GatewayMcpUpdateRequest.extend(gatewayMcpInput.shape), output: GatewayMcpConnection, description: "更新网关 MCP 配置或密封凭据" },
  gateway_mcp_align_remote: { group: "mcp", command: "align-remote", method: "POST", route: "/api/mcp/gateway/:id/align-remote", input: gatewayMcpInput, output: GatewayMcpConnection, description: "将存在传输冲突的 MCP 一键对齐为远端 HTTP/SSE" },
  gateway_mcp_hub: { group: "mcp", command: "hub", method: "GET", route: "/api/mcp/gateway", input: z.strictObject({}), output: GatewayMcpHubResponse, description: "读取 MCP Hub 地址" },
  gateway_vault_status: { group: "gateway", command: "vault-status", method: "GET", route: "/api/gateway/vault/status", input: z.strictObject({}), output: GatewayVaultStatus, description: "读取账号加密库状态" },
  gateway_accounts_migrate: { group: "gateway", command: "accounts-migrate", method: "POST", route: "/api/gateway/accounts/migrate", input: GatewayMigrationRequest, output: GatewayMigrationResponse, description: "需先停 Magpie 再迁移单个账号到 Syn（落槌）", gavel: true },
  gateway_accounts_migrate_verify: { group: "gateway", command: "accounts-migrate-verify", method: "POST", route: "/api/gateway/accounts/migrate/verify", input: GatewayNativeIdentity, output: GatewayMigrationVerifyResponse, description: "只读校验 Magpie 源行未变且仍停用", readOnly: true, ephemeral: true },
  gateway_accounts_migrate_rollback: { group: "gateway", command: "accounts-migrate-rollback", method: "POST", route: "/api/gateway/accounts/migrate/rollback", input: GatewayMigrationRollbackRequest, output: GatewayMigrationRollbackResponse, description: "回退单个账号迁移（落槌）", gavel: true },
  gateway_sync_export: { group: "gateway", command: "sync-export", method: "GET", route: "/api/gateway/sync/export", input: z.strictObject({}), output: GatewaySyncBundle, description: "导出非密跨机同步包" },
  gateway_sync_apply: { group: "gateway", command: "sync-apply", method: "POST", route: "/api/gateway/sync/apply", input: z.strictObject({ bundle: GatewaySyncBundle }), output: GatewaySyncApplyResponse.omit({ undoId: true }), description: "应用非密跨机同步包（可撤销）" },
  gateway_leases_list: { group: "gateway", command: "leases-list", method: "GET", route: "/api/gateway/leases", input: z.strictObject({}), output: GatewayLeasesResponse, description: "列出临时通行证元数据（不含凭据）" },
  gateway_plugins_status: { group: "gateway", command: "plugins-status", method: "GET", route: "/api/gateway/plugins/status", input: z.strictObject({}), output: GatewayPluginsStatusResponse, description: "读取订阅插件隔离进程状态" },
  gateway_plugins_collect: { group: "gateway", command: "plugins-collect", method: "POST", route: "/api/gateway/plugins/collect", input: GatewayPluginCollectRequest, output: GatewayPluginUsageCollectResponse, description: "收集订阅插件或 Codex / Antigravity 原生额度（不含凭据）" },
} as const;
const RoutingEngine = z.object({
  strategy: z.string(), accounts: z.array(RoutingAccountRow), nextSummary: z.string().nullish(), error: z.string().nullish(),
  nextPools: z.array(z.object({ pool: id, label: id, user: z.string().nullish(), name: z.string().nullish(), why: z.string().nullish() })).optional(),
});
const accountText = z
  .string()
  .trim()
  .max(240)
  .refine((v) => !/[\x00-\x1f\x7f]/.test(v) && !v.startsWith("-") && redactSecrets(v) === v);
const agentName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?:plugin:)?[a-z][a-z0-9_-]{0,60}$/);
const identity = z.object({ agent: agentName, email: accountText.nonempty() });
export const GatewayAccountInputs = {
  alias: identity.extend({ alias: accountText.optional(), clear: z.boolean().optional() }),
  preferred: identity,
  lock: identity.extend({ locked: z.boolean() }),
  pool: identity.extend({ poolRemoved: z.boolean() }),
  delete: identity,
  login: z.object({
    agent: agentName,
    email: accountText.optional(),
    method: z.string().max(40).optional(),
    host: z
      .string()
      .regex(/^[a-z0-9][a-z0-9.-]{0,252}$/i)
      .optional(),
    callbackUrl: z.string().url().max(240).optional(),
    relayCallback: z.boolean().optional(),
  }),
  import: z.object({
    agent: agentName,
    files: z.array(z.string().min(1)).min(1).max(100),
    accessOnly: z.boolean().optional(),
    source: z.string().max(60).optional(),
  }),
  refresh: z.object({ provider: agentName, account: accountText.nonempty().optional() }),
  "reset-quota": identity.extend({ cardIndex: z.number().int().min(1).max(50).optional(), cardId: accountText.optional() }),
};
export const gatewayAccountCapabilities = {
  alias: "gateway_account_alias",
  preferred: "gateway_account_set_preferred",
  lock: "gateway_account_lock",
  pool: "gateway_account_pool_toggle",
  delete: "gateway_account_delete",
  login: "gateway_account_login",
  import: "gateway_account_import",
  refresh: "gateway_quota_refresh",
  "reset-quota": "gateway_account_reset_quota",
} as const;
export type GatewayAccountAction = keyof typeof GatewayAccountInputs;
export const GatewayAccount = z.object({
  cutoverPhase: GatewayCutoverPhase.optional(),
  storage: z.enum(["vault", "magpie"]).optional(),
  agent: id,
  canonicalBrandId: z.string().optional(),
  email: id,
  alias: z.string().nullable(),
  preferred: z.boolean(),
  locked: z.boolean().optional(),
  poolRemoved: z.boolean(),
  autoSwitchEnabled: z.boolean().optional(),
  renewalOwner: z.string().nullable(),
  nativeRefresh: z.boolean().optional(),
  needsReauth: z.boolean().optional(),
  authState: AccountAuthStateSchema.optional(),
  lastErrorCode: QuotaErrorCodeSchema.optional(),
  effectiveState: EffectiveAccountStateSchema.optional(),
  primaryRemainingPct: z.number().nullable().optional(),
  servablePct: z.number().nullable().optional(),
  familyPools: z.array(FamilyPoolSummarySchema).optional(),
  ringSlices: z.array(RingSliceSchema).optional(),
  renewalNote: z.string().optional(),
  canManage: z.boolean(),
  scopeNote: z.string().optional(),
});
export const GatewayAccountsResponse = z.object({
  accounts: z.array(GatewayAccount),
  error: z.string().nullable(),
});
export const GatewayLoginCompleteRequest = z.strictObject({
  code: z.string().optional(),
  state: z.string().optional(),
  relayToken: z.string().optional(),
  error: z.string().optional(),
  errorDescription: z.string().optional(),
});
export type GatewayLoginCompleteRequest = z.infer<typeof GatewayLoginCompleteRequest>;
export const GatewayLoginSession = z.object({
  sessionId: z.uuid(),
  lennyCooldowns: z.array(LennyChannelCooldownSchema).optional(), lennyChannelOrder: z.array(z.string()).optional(), lennyPausedSources: z.array(z.string()).optional(),
  warning: z.string().optional(),
  ok: z.boolean().optional(),
  state: z.enum(["running", "completed", "cancelled", "failed"]),
  url: z.string().optional(),
  userCode: z.string().optional(),
  instructions: z.string().optional(),
  account: z.string().optional(),
  provider: z.string().optional(),
  error: z.string().optional(),
  callbackState: z.string().optional(),
  relayToken: z.string().optional(),
});
export const GatewayCliDiscoveryItem = z.object({
  provider: id,
  source: id,
  filePath: z.string().min(1),
  accountHint: z.string().nullable().optional(),
  rotatingRefresh: z.boolean().optional(),
  recommendedAccessOnly: z.boolean().optional(),
  alreadyInVault: z.boolean().optional(),
  note: z.string().optional(),
});
export type GatewayCliDiscoveryItem = z.infer<typeof GatewayCliDiscoveryItem>;
export const GatewayCliDiscoveryResponse = z.object({
  items: z.array(GatewayCliDiscoveryItem),
  warnings: z.array(z.string()).optional(),
});
export type GatewayCliDiscoveryResponse = z.infer<typeof GatewayCliDiscoveryResponse>;
export const GatewayChangeResponse = z.object({
  ok: z.boolean(),
  receipt: ActionReceipt.optional(),
  lennyCooldowns: z.array(LennyChannelCooldownSchema).optional(), lennyChannelOrder: z.array(z.string()).optional(), lennyPausedSources: z.array(z.string()).optional(),
  warning: z.string().optional(),
});
export const GatewayLiveEvent = z.object({
  callIds: z.array(z.string()).optional(),
  requestIds: z.array(z.string()).optional(),
  callId: z.string().optional(),
  synCallId: z.string().optional(),
  requestId: z.string().optional(),
  turnId: z.string().optional(),
  upstreamReceiptId: z.string().optional(),
  at: timestamp,
  entryId: id,
  provider: z.string().nullable(),
  model: z.string().nullable(),
  account: z.string().nullable(),
  status: z.string().nullable(),
  durationMs: count.nullable(),
  why: z.string().nullable(),
  failoverFrom: z.string().nullish(),
  decision: RoutedAccount.nullish(),
});
export const GatewayLiveFeed = z.object({ events: z.array(GatewayLiveEvent), corruptLines: z.number().int().nonnegative().optional() });
export const GatewayRoutingResponse = z.object({
  lennyCooldowns: z.array(LennyChannelCooldownSchema).optional(), lennyChannelOrder: z.array(z.string()).optional(), lennyPausedSources: z.array(z.string()).optional(),
  warning: z.string().optional(),
  poolExcluded: z.array(z.object({ provider: id, account: id })).optional(),
  vendorAutoSwitch: z.record(z.string(), z.boolean()).optional(),
  autoSwitchExcluded: z.array(z.object({ provider: id, account: id })).optional(),
  entriesSummary: z.array(z.object({ entryId: id, health: id, account: z.string().nullable(), modelCount: count, lastRoutedAt: timestamp.nullable(), why: z.string().nullable() })).optional(), revision: z.string().optional(), routingLabels: z.record(z.string(), z.string()).optional(), affinityLabels: z.record(z.string(), z.string()).optional(), auxiliaryAlerts: z.array(z.object({
    id, name: id, status: z.enum(["stopped", "warn"]), detail: id,
  })).optional(), at: z.string(), machine: MachineDescriptor, canChange: z.boolean(), canArrangeAccounts: z.boolean(), claudeNote: z.string(), agy: RoutingEngine, codex: RoutingEngine, lenny: z.object({ routing: z.string(), affinity: z.string(), groups: z.number(), multi: z.number(), mixed: z.boolean(), sources: z.array(RoutingSourceSummary) }), models: z.array(RoutingModelRow), mcpConnections: z.array(McpConnectionItem),
});
export const SetRoutingStrategyRequest = z.object({
  revision: z.string().optional(),
  engine: z.enum(["agy", "codex", "lenny"]),
  routing: RoutingStrategyId.optional(),
  affinity: AffinityId.optional(),
  lennyChannelOrder: z.array(z.string()).optional(),
  lennyPausedSources: z.array(z.string()).optional(),
  vendorAutoSwitch: z.record(z.string(), z.boolean()).optional(),
  accountAutoSwitch: z.object({ provider: agentName, account: accountText.nonempty(), enabled: z.boolean() }).optional(),
});
export const SetAccountOrderRequest = z.object({ revision: z.string().optional(), engine: z.enum(["agy", "codex"]), user: z.string().optional(), users: z.array(z.string()).optional() });
export const UpdateModelsRequest = z.object({ sources: z.array(z.object({ source: z.string(), revision: z.string(), changes: z.array(z.object({ id: z.string(), enabled: z.boolean() })) })) });
export const UpgradeCheckStep = z.object({ ok: z.boolean(), detail: z.string(), durationMs: z.number(), step: z.enum(["launch", "models", "tool_call"]) });
export const UpgradeVerificationResult = z.object({ ok: z.boolean(), checkedAt: z.string(), targetVersion: z.string(), autoRolledBack: z.boolean().optional(), summary: z.string(), steps: z.array(UpgradeCheckStep) });
export const UpgradeComponentRecord = z.object({ componentId: z.string(), name: z.string(), category: UpgradeCategory, currentVersion: z.string(), latestVersion: z.string(), previousVersion: z.string().nullish(), activeSlotPath: z.string().nullish(), binaryPath: z.string().nullish(), canSwitch: z.boolean(), canRollback: z.boolean(), note: z.string().nullish(), availableVersions: z.array(z.string()), lastVerification: UpgradeVerificationResult.nullish() });
export const UpgradeHistoryRecord = z.object({ at: z.string(), componentId: z.string(), fromVersion: z.string(), toVersion: z.string(), ok: z.boolean(), summary: z.string(), action: z.enum(["check", "verify_and_switch", "rollback", "auto_rollback"]) });
export const GatewayUpgradesResponse = z.object({ at: z.string(), machine: MachineDescriptor, components: z.array(UpgradeComponentRecord), history: z.array(UpgradeHistoryRecord) });
export const StageVerifyUpgradeRequest = z.object({ componentId: z.string(), targetVersion: z.string().optional(), forceFailStep: z.enum(["launch", "models", "tool_call"]).optional() });
export const RollbackUpgradeRequest = z.object({ componentId: z.string(), targetVersion: z.string().optional() });
export type UsageRange = z.infer<typeof UsageRange>;
export type UsageProviderKey = z.infer<typeof UsageProviderKey>;
export type RoutingStrategyId = z.infer<typeof RoutingStrategyId>;
export type AffinityId = z.infer<typeof AffinityId>;
export type UpgradeCategory = z.infer<typeof UpgradeCategory>;
export type MagpieStatus = z.infer<typeof MagpieStatus>;
export type ClaudeStatus = z.infer<typeof ClaudeStatus>;
export type GatewayStatusResponse = z.infer<typeof GatewayStatusResponse>;
export type SetClaudeModeRequest = z.infer<typeof SetClaudeModeRequest>;
export type ClaudeLoginTerminalRequest = z.infer<typeof ClaudeLoginTerminalRequest>;
export type ClaudeTerminalResumeRequest = z.infer<typeof ClaudeTerminalResumeRequest>;
export type UsageProviderShare = z.infer<typeof UsageProviderShare>;
export type UsageBucket = z.infer<typeof UsageBucket>;
export type UsageTotals = z.infer<typeof UsageTotals>;
export type UsageModelRow = z.infer<typeof UsageModelRow>;
export type UsageBlockData = z.infer<typeof UsageBlockData>;
export type UsageProjectCard = z.infer<typeof UsageProjectCard>;
export type UsageSummaryResponse = z.infer<typeof UsageSummaryResponse>;
export type QuotaWindow = z.infer<typeof QuotaWindow>;
export type QuotaAccount = z.infer<typeof QuotaAccount>;
export type QuotaSource = z.infer<typeof QuotaSource>;
export type GatewayQuotasResponse = z.infer<typeof GatewayQuotasResponse>;
export const GatewayQuotaRefreshResponse = GatewayQuotasResponse.extend({
  refresh: z.enum(["updated", "no-new-quota", "failed"]).optional(),
});
export const GatewayRealtimeStateQuery = z.object({
  detail: z.enum(["summary", "full"]).optional(),
  includePermissions: z.union([z.boolean(), z.enum(["true", "false", "1", "0"])]).optional(),
  entryId: z.string().trim().min(1).optional(),
  source: z.string().trim().min(1).optional(),
});
export type GatewayRealtimeStateQuery = z.infer<typeof GatewayRealtimeStateQuery>;

export const GatewayRealtimeAccountTiming = z.object({
  accountId: z.string(),
  available: z.boolean(),
  subscriptionExpiresAt: z.string().nullable(),
  subscriptionExpiryStatus: z.enum(["known", "unknown", "ambiguous"]),
  quotaResetsAt: z.string().nullable(),
  quotaResetText: z.string().nullable().optional(),
  sampledAt: z.string().optional(),
  quotaSampledAt: z.string().nullable().optional(),
  staleOver24h: z.boolean(),
  staleLabel: z.string().nullable().optional(),
});
export const GatewayRealtimeSourceSummary = z.object({
  source: z.string(),
  label: z.string(),
  health: z.string(),
  remainingPct: z.number().nullable(),
  bottleneckPct: z.number().nullable(),
  stale: z.boolean(),
  staleOver24h: z.boolean().optional(),
  staleLabel: z.string().nullable().optional(),
  sampledAt: z.string().nullable().optional(),
  quotaSampledAt: z.string().nullable().optional(),
  quotaResetsAt: z.string().nullable().optional(),
  quotaResetText: z.string().nullable().optional(),
  subscriptionExpiresAt: z.string().nullable().optional(),
  subscriptionExpiryStatus: z.enum(["known", "unknown", "ambiguous"]).optional(),
  limitReason: z.string().nullable().optional(),
  totalAccounts: z.number(),
  availableAccounts: z.number(),
  cooldownAccounts: z.number(),
  exhaustedAccounts: z.number(),
  tierBreakdown: z.array(z.object({ tier: z.string(), count: z.number(), available: z.number() })).optional(),
  accounts: z.array(GatewayRealtimeAccountTiming).optional(),
});
export const GatewayRealtimeModelPermission = z.object({
  modelId: z.string(),
  allowedSources: z.array(z.string()),
  deniedAccounts: z.number(),
  enabledOffers: z.array(z.object({ source: z.string(), enabled: z.boolean(), calls24h: z.number().optional() })),
});
export const GatewayRealtimeEntrySummary = z.object({
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  authState: z.string().optional(),
  automationAllowed: z.boolean().optional(),
  capabilitySource: z.string().optional(),
  limitReason: z.string().nullable().optional(),
  models: z.array(z.string()),
});
export const GatewayRealtimeModelTag = z.object({
  id: z.string(),
  vendor: z.string(),
  originalVendor: z.string().optional(),
  shortTag: z.string(),
  roles: z.array(z.string()).optional(),
  recommendedEffort: z.string().optional(),
  caution: z.string().optional(),
  preferPureLabor: z.boolean().optional(),
  avoidFrontend: z.boolean().optional(),
});
export const GatewayRealtimeLowCostTestTier = z.object({
  tier: z.string(),
  label: z.string(),
  modelRef: z.string(),
  recommendedEffort: z.string().optional(),
  sensitiveAllowed: z.boolean(),
  note: z.string(),
});
export const GatewayPureLaborTurnSummary = z.object({
  windowStart: z.string(),
  windowEnd: z.string(),
  windowHours: z.number().positive(),
  totalTurns: count,
  completedTurns: count,
  completionRate: z.number().min(0).max(1).nullable(),
  lastSuccessAt: z.string().nullable(),
  terminalBreakdown: z.object({
    ok: count,
    streamDisconnected: count,
    poolExhausted: count,
    secretBlocked: count,
    clientCancelled: z.object({
      total: count,
      userStopped: count,
      callerTimeout: count,
      unknown: count,
    }),
    otherError: count,
  }),
});
export type GatewayPureLaborTurnSummary = z.infer<typeof GatewayPureLaborTurnSummary>;
export const GatewayRealtimeStateResponse = z.object({
  generatedAt: z.string(),
  detail: z.enum(["summary", "full"]).optional(),
  backendMode: z.string(),
  gatewayRunning: z.boolean(),
  mcpRunning: z.boolean(),
  claude: z
    .object({
      loggedIn: z.boolean(),
      subscriptionType: z.string().nullable().optional(),
      mode: z.string().optional(),
    })
    .optional(),
  sources: z.array(GatewayRealtimeSourceSummary),
  nextPools: z.record(z.string(), z.unknown()).optional(),
  entries: z.array(GatewayRealtimeEntrySummary),
  modelPermissions: z.array(GatewayRealtimeModelPermission),
  modelTags: z.array(GatewayRealtimeModelTag).optional(),
  lowCostTestTiers: z.array(GatewayRealtimeLowCostTestTier).optional(),
  pureLaborTurnSummary: GatewayPureLaborTurnSummary.optional(),
  notes: z.array(z.string()),
});
export type GatewayRealtimeSourceSummary = z.infer<typeof GatewayRealtimeSourceSummary>;
export type GatewayRealtimeModelPermission = z.infer<typeof GatewayRealtimeModelPermission>;
export type GatewayRealtimeEntrySummary = z.infer<typeof GatewayRealtimeEntrySummary>;
export type GatewayRealtimeStateResponse = z.infer<typeof GatewayRealtimeStateResponse>;
export type RoutingAccountRow = z.infer<typeof RoutingAccountRow>;
export type RoutingModelOffer = z.infer<typeof RoutingModelOffer>;
export type RoutingModelRow = z.infer<typeof RoutingModelRow>;
export type RoutingSourceSummary = z.infer<typeof RoutingSourceSummary>;
export type McpConnectionItem = z.infer<typeof McpConnectionItem>;
export type GatewayRoutingResponse = z.infer<typeof GatewayRoutingResponse>;
export type SetRoutingStrategyRequest = z.infer<typeof SetRoutingStrategyRequest>;
export type SetAccountOrderRequest = z.infer<typeof SetAccountOrderRequest>;
export type UpdateModelsRequest = z.infer<typeof UpdateModelsRequest>;
export type UpgradeCheckStep = z.infer<typeof UpgradeCheckStep>;
export type UpgradeVerificationResult = z.infer<typeof UpgradeVerificationResult>;
export type UpgradeComponentRecord = z.infer<typeof UpgradeComponentRecord>;
export type UpgradeHistoryRecord = z.infer<typeof UpgradeHistoryRecord>;
export type GatewayUpgradesResponse = z.infer<typeof GatewayUpgradesResponse>;
export type StageVerifyUpgradeRequest = z.infer<typeof StageVerifyUpgradeRequest>;
export type RollbackUpgradeRequest = z.infer<typeof RollbackUpgradeRequest>;

export type GatewayStatus = GatewayStatusResponse;
export type GatewayQuotasPayload = GatewayQuotasResponse;
export type GatewayRoutingPayload = GatewayRoutingResponse;
export type GatewayRoutingStrategyRequest = SetRoutingStrategyRequest;
export type GatewayAccountOrderRequest = SetAccountOrderRequest;
export type GatewayUpdateModelsRequest = UpdateModelsRequest;
