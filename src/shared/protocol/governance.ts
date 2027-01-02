import { z } from "zod";
import { redactSecrets } from "../redaction";
import { count, id, timestamp } from "./core";

const category = z.enum([
  "spend_or_billing",
  "architecture_or_service_switch",
  "destructive_delete",
  "identity_or_rules",
  "archive_item",
]);
export const GavelCategory = category;
export type GavelCategory = z.infer<typeof GavelCategory>;
export const GavelExecutionReceipt = z.object({
  status: z.enum(["running", "succeeded", "failed", "skipped_legacy"]),
  summary: z.string().optional(),
  error: z.string().optional(),
  errorCode: z.string().optional(),
  auditId: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  startedAt: z.string().optional(),
  executedAt: z.string(),
});
export type GavelExecutionReceipt = z.infer<typeof GavelExecutionReceipt>;
export const GavelConfirmationStatus = z.enum(["pending", "approved", "rejected", "expired"]);
export type GavelConfirmationStatus = z.infer<typeof GavelConfirmationStatus>;
export const GavelExecutionStatus = z.enum(["running", "succeeded", "failed", "not_executed", "unknown"]);
export type GavelExecutionStatus = z.infer<typeof GavelExecutionStatus>;
export const GavelTicket = z.object({
  id: z.string(),
  capabilityId: z.string(),
  caller: z.string(),
  category,
  argsDigest: z.string(),
  summary: z.string(),
  argsPreview: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
  status: z.enum(["pending", "confirmed", "rejected", "consumed", "expired"]),
  confirmationStatus: GavelConfirmationStatus.optional(),
  executionStatus: GavelExecutionStatus.optional(),
  actor: z.string().optional(),
  reason: z.string().optional(),
  originThreadId: z.string().optional(),
  originNodeId: z.string().optional(),
  originProjectId: z.string().optional(),
  hasFrozenCommand: z.boolean().optional(),
  execution: GavelExecutionReceipt.optional(),
});
export const GavelConfirmResponse = GavelTicket.extend({
  asyncAccepted: z.boolean().optional(),
  executionData: z.unknown().optional(),
});
export type GavelConfirmResponse = z.infer<typeof GavelConfirmResponse>;
const sha256 = z.string().regex(/^[0-9a-f]{64}$/i);
const configRestore = z.object({
  kind: z.literal("config-restore"), snapshotId: z.string(), afterHash: sha256.optional(),
  afterHashes: z.record(z.string().refine(key => redactSecrets(key) === key), sha256).optional(),
});
export const UndoSpec = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("trash-restore"), trashId: z.string() }),
  z.object({ kind: z.literal("row-restore"), table: z.string(), key: z.string(), id: z.string(), row: z.record(z.string(), z.unknown()) }),
  z.object({
    kind: z.literal("kb-revert"), changeId: z.string().optional(), changeIds: z.array(z.string()).nonempty().optional(),
    snapshotId: z.string().optional(),
  }).refine(s => !!s.changeId || !!s.changeIds, "缺少知识库变更 ID"),
  configRestore,
  z.object({ kind: z.literal("thread-unarchive"), threadId: z.string(), previousArchived: z.boolean() }),
  z.looseObject({ kind: z.literal("custom") }),
]);
export const AuditRecord = z.object({
  auditId: z.uuid(), capabilityId: z.string(), moduleId: z.string(), caller: z.string(), tokenId: z.string().optional(),
  summary: z.string(), status: z.enum(["ok", "error", "undone"]), createdAt: z.iso.datetime(),
  undoneAt: z.iso.datetime().optional(), undoNote: z.string().optional(), undoable: z.boolean(), undoSpec: UndoSpec.optional(),
  trashId: z.string().optional(), snapshotId: z.string().optional(), gavelTicketId: z.string().optional(),
  target: z.string().optional(), beforeVersion: z.string().optional(), afterVersion: z.string().optional(),
  idempotencyKey: z.string().optional(), paramsPreview: z.unknown().optional(), error: z.unknown().optional(),
});
export const TrashItem = z.object({
  trashId: z.uuid(), kind: z.enum(["schedule", "tool", "bot", "project", "node", "workflow", "renewal", "generic", "thread"]),
  resourceId: z.string(), title: z.string(), deletedBy: z.string(), deletedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  restoredAt: z.iso.datetime().optional(), auditId: z.string().optional(), payload: z.json(), attachments: z.record(z.string(), z.json()).optional(),
});

export const KernelTrashItem = TrashItem.extend({ kind: z.enum([...TrashItem.shape.kind.options, "mcp"]) });
export type KernelTrashItem = z.infer<typeof KernelTrashItem>;
export const ActionReceipt = AuditRecord.pick({ beforeVersion: true, afterVersion: true, auditId: true, summary: true, undoable: true, createdAt: true, trashId: true, snapshotId: true }).extend({ undoId: z.string().optional() });
export const CapabilityDescriptor = z.object({
  id: z.string(),
  moduleId: z.string(),
  title: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  permission: z.enum(["normal", "gavel", "redline"]),
  mutating: z.boolean(),
  gavelCategory: category.optional(),
  undoKind: z.string().optional(),
  redlineReason: z.string().optional(),
  node: z.string().optional(),
  machine: z.string().optional(),
});
export const CapabilityCatalogKind = z.enum(["capability", "tool", "mcp", "remote_service", "ops_action"]);
export const CapabilityCatalogEntry = z.object({
  id: z.string(),
  invokeCapabilityId: z.string(),
  presetArgs: z.record(z.string(), z.unknown()).optional(),
  node: z.string().nullable(),
  machine: z.string(),
  machineId: z.string().optional(),
  projectId: z.string().optional(),
  toolKey: z.string().optional(),
  originKey: z.string().optional(),
  kind: CapabilityCatalogKind,
  moduleId: z.string(),
  title: z.string(),
  description: z.string(),
  mutating: z.boolean(),
  permission: z.enum(["normal", "gavel", "redline"]),
  gavelCategory: GavelCategory.optional(),
  redlineReason: z.string().optional(),
  available: z.boolean(),
  callable: z.boolean().optional(),
  unavailableReason: z.string().optional(),
  source: z.string().optional(),
  docRelPath: z.string().optional(),
  entryRelPath: z.string().optional(),
  evidenceRef: z.string().optional(),
  observedAt: z.string().optional(),
  promotedTo: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  tags: z.array(z.string()).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
});
export const CapabilityCatalogQuery = z.object({
  includeRemoteNodes: z.boolean().default(true),
  skipExternalMcp: z.boolean().optional(),
  kind: CapabilityCatalogKind.optional(),
  machine: z.string().optional(),
  machineId: z.string().optional(),
  projectId: z.string().optional(),
  callable: z.boolean().optional(),
  source: z.string().optional(),
  mutating: z.boolean().optional(),
  query: z.string().optional(),
  limit: z.number().int().min(1).max(500).optional(),
  offset: z.number().int().min(0).optional(),
});
export const CapabilityCatalogRemoteNodeStatus = z.object({
  nodeId: z.string(),
  machineId: z.string().optional(),
  complete: z.boolean(),
  degraded: z.enum(["legacy_list_tools", "offline", "timeout", "self_loop", "error"]).optional(),
  reason: z.string().optional(),
});
export const CapabilityCatalogResponse = z.object({
  generatedAt: z.string(),
  localNodeId: z.string(),
  localMachine: z.string(),
  items: z.array(CapabilityCatalogEntry),
  summary: z.object({
    total: z.number(),
    availableCount: z.number(),
    mutatingCount: z.number(),
    byKind: z.record(z.string(), z.number()),
    byMachine: z.record(z.string(), z.number()),
  }),
  incomplete: z.boolean().optional(),
  remoteNodesQueried: z.array(z.string()).optional(),
  remoteNodeStatuses: z.array(CapabilityCatalogRemoteNodeStatus).optional(),
  warnings: z.array(z.string()).optional(),
});
export type CapabilityCatalogKind = z.infer<typeof CapabilityCatalogKind>;
export type CapabilityCatalogEntry = z.infer<typeof CapabilityCatalogEntry>;
export type CapabilityCatalogQuery = z.input<typeof CapabilityCatalogQuery>;
export type CapabilityCatalogRemoteNodeStatus = z.infer<typeof CapabilityCatalogRemoteNodeStatus>;
export type CapabilityCatalogResponse = z.infer<typeof CapabilityCatalogResponse>;
export const RedlineRuleDescriptor = z.object({ ruleId: z.string(), reason: z.string() });
export const PublicTokenRecord = z.object({ id: z.string(), caller: z.enum(["desktop", "cli", "mcp", "bot", "remote", "feishu", "legacy"]), label: z.string(), prefix: z.string(), createdAt: z.string(), lastUsedAt: z.string().optional(), revokedAt: z.string().optional() });
export const IssuedTokenResponse = z.object({ record: PublicTokenRecord, token: z.string(), receipt: ActionReceipt.optional() });
export type GavelTicket = z.infer<typeof GavelTicket>;
export type CapabilityDescriptor = z.infer<typeof CapabilityDescriptor>;
export type ActionReceipt = z.infer<typeof ActionReceipt>;
export type AuditRecord = z.infer<typeof AuditRecord>;
export type TrashItem = z.infer<typeof TrashItem>;
export type PublicTokenRecord = z.infer<typeof PublicTokenRecord>;
export type IssuedTokenResponse = z.infer<typeof IssuedTokenResponse>;
export type RedlineRuleDescriptor = z.infer<typeof RedlineRuleDescriptor>;

export const ModuleState = z.object({ id, name: id, status: z.enum(["healthy", "degraded", "stopped"]), initializedAt: z.number().optional(), faultCount: z.int(), lastError: z.string().optional(), lastFaultAt: z.number().optional(), degradedReason: z.string().optional() });
export type ModuleState = z.infer<typeof ModuleState>;
export const DispatchNotificationRequest = z.object({ eventType: id, title: id, body: z.string(), level: id, source: id, dedupeKey: id.optional(), payload: z.json().optional(), threadId: id.optional(), nodeId: id.optional() });
export const NotificationDelivery = DispatchNotificationRequest.extend({ cursor: z.int(), createdAt: z.number() });
export type NotificationDelivery = z.infer<typeof NotificationDelivery>;
export const ReplayNotificationsRequest = z.object({ afterCursor: z.int().nonnegative().optional(), consumerId: id.optional(), limit: z.int().positive().optional(), eventTypes: z.array(id).optional() });
export const NotificationReplay = z.object({ entries: NotificationDelivery.array(), nextCursor: z.int(), latestCursor: z.int(), oldestCursor: z.int(), gap: z.boolean().optional(), hasMore: z.boolean() });
export const ConsumerAck = z.object({ consumerId: id, cursor: z.int().nonnegative() });
export const BackgroundJob = z.object({
  id: z.string(),
  kind: z.string(),
  dedupeKey: z.string(),
  payload: z.json(),
  status: z.enum(["queued", "running", "completed", "failed", "dead", "cancelled"]),
  attempts: z.int(),
  maxAttempts: z.int().positive(),
  nextRunAt: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
  startedAt: z.number().optional(),
  finishedAt: z.number().optional(),
  leaseExpiresAt: z.number().optional(),
  workerBootId: z.string().optional(),
  result: z.json().optional(),
  lastError: z.string().optional(),
  accountKey: z.string().optional(),
});
export type BackgroundJob = z.infer<typeof BackgroundJob>;
export type DispatchNotificationRequest = z.infer<typeof DispatchNotificationRequest>;
export type ReplayNotificationsRequest = z.infer<typeof ReplayNotificationsRequest>;
export type NotificationReplay = z.infer<typeof NotificationReplay>;
export type ConsumerAck = z.infer<typeof ConsumerAck>;

export const UnifiedAlertSeverity = z.enum(["info", "warn", "critical"]);
export const UnifiedAlertStatus = z.enum(["active", "acked", "snoozed", "resolved"]);
export const UnifiedAlertItem = z.object({
  id: id,
  nodeId: id,
  source: z.string().min(1),
  severity: UnifiedAlertSeverity,
  title: z.string(),
  summary: z.string(),
  status: UnifiedAlertStatus,
  fingerprint: z.string(),
  firstSeenAt: timestamp,
  lastSeenAt: timestamp,
  ackedAt: timestamp.nullish().optional(),
  snoozedUntil: timestamp.nullish().optional(),
  reopenedAt: timestamp.nullish().optional(),
  reopenCount: count.default(0),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export const AlertSourceError = z.object({
  source: z.string(),
  message: z.string(),
  at: timestamp,
});
export const UnifiedAlertsResponse = z.object({
  alerts: UnifiedAlertItem.array(),
  sourceErrors: AlertSourceError.array(),
  counts: z.object({
    active: count,
    acked: count,
    snoozed: count,
  }),
  observedAt: timestamp,
  generatedAt: timestamp,
});
export const SnoozeAlertRequest = z.union([
  z.object({ duration: z.enum(["1d", "7d"]) }),
  z.object({ durationMs: z.number().int().positive().max(30 * 86_400_000) }),
]);
export const UnifiedAlertMutationResponse = z.object({
  ok: z.literal(true),
  alert: UnifiedAlertItem,
});
export const InboxGroup = z.enum(["blocked", "decisions", "reminders"]);
export const InboxSeverity = z.enum(["critical", "warn", "info"]);
export const InboxSourceKind = z.enum([
  "unified_alert",
  "approval",
  "gavel",
  "thread_error",
  "notification",
  "renewal",
  "quota",
  "kb_sync",
  "whoami_proposal",
  "distill_candidate",
  "overview_decision",
  "overview_acceptance",
  "morning_decision",
  "ops_alert",
  "missed_job",
  "failed_schedule",
  "health_issue",
]);
export const InboxAttention = z.object({
  target: z.enum(["chat", "todo", "none"]),
  blocker: z.enum(["thread_error", "approval", "gavel", "renewal_red", "unified_alert"]).optional(),
  validUntil: z.number().finite().optional(),
});
export type InboxAttention = z.infer<typeof InboxAttention>;
export const InboxItem = z.object({
  attention: InboxAttention.optional(),
  id: id,
  group: InboxGroup,
  sourceKind: InboxSourceKind,
  sourceLabel: z.string(),
  severity: InboxSeverity,
  title: z.string(),
  summary: z.string(),
  nodeId: id,
  timestamp: z.union([z.string(), z.number()]).nullish().optional(),
  alertId: id.optional(),
  status: UnifiedAlertStatus.optional(),
  sharedScope: z.boolean().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export const InboxCounts = z.object({
  total: count,
  blocked: count,
  decisions: count,
  reminders: count,
  critical: count,
  warn: count,
  info: count,
});
export const InboxResponse = z.object({
  revision: z.string(),
  generatedAt: timestamp,
  nodeId: id,
  items: InboxItem.array(),
  counts: InboxCounts,
  sourceErrors: AlertSourceError.array(),
  suppressedKeys: z.array(z.object({ key: z.string(), status: z.enum(["acked", "snoozed"]), until: timestamp.optional(), updatedAt: timestamp })).optional(),
});
export type UnifiedAlertSeverity = z.infer<typeof UnifiedAlertSeverity>;
export type UnifiedAlertStatus = z.infer<typeof UnifiedAlertStatus>;
export type UnifiedAlertItem = z.infer<typeof UnifiedAlertItem>;
export type AlertSourceError = z.infer<typeof AlertSourceError>;
export type UnifiedAlertsResponse = z.infer<typeof UnifiedAlertsResponse>;
export type SnoozeAlertRequest = z.infer<typeof SnoozeAlertRequest>;
export type UnifiedAlertMutationResponse = z.infer<typeof UnifiedAlertMutationResponse>;
export type InboxGroup = z.infer<typeof InboxGroup>;
export type InboxSeverity = z.infer<typeof InboxSeverity>;
export type InboxSourceKind = z.infer<typeof InboxSourceKind>;
export type InboxItem = z.infer<typeof InboxItem>;
export type InboxCounts = z.infer<typeof InboxCounts>;
export type InboxResponse = z.infer<typeof InboxResponse>;
