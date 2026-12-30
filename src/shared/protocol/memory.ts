import { EvolutionAppliedArtifactSchema } from "../contracts/evolution";
import { KbRecallTierSchema } from "../contracts/kbRecall";
import { z } from "zod";
import { count, id, KbSyncPublishResult, KbSyncStatus, timestamp, workflowIds } from "./core";
import { ActionReceipt } from "./governance";

export const OpeningDocRuntimeState = z.object({
  enabled: z.boolean(),
  applied: z.boolean(),
  attempted: z.boolean().optional(),
  appliedAt: timestamp.optional(),
  available: z.boolean().optional(),
});
export type OpeningDocRuntimeState = z.infer<typeof OpeningDocRuntimeState>;

export const StartupAgentsMdPayload = z.object({
  docPath: z.string(),
  label: z.string(),
  available: z.boolean(),
  charCount: count,
  content: z.string(),
  fullContent: z.string(),
  promptBlock: z.string(),
  updatedAt: timestamp.nullable().optional(),
});
export type StartupAgentsMdPayload = z.infer<typeof StartupAgentsMdPayload>;

export const StartupContextPayload = z.object({
  docPath: z.literal("我是谁.md"), label: z.literal("我是谁（精简版）"), charCount: count,
  content: z.string(), fullContent: z.string(), verificationHint: id, promptBlock: id,
  includesProjectCards: z.literal(false), updatedAt: timestamp,
  available: z.boolean().optional(),
  agentsMd: StartupAgentsMdPayload.optional(),
});
export const ThreadContextState = z.object({
  workflowIds,
  threadId: id,
  enabled: z.boolean(),
  applied: z.boolean(),
  whoami: OpeningDocRuntimeState.optional(),
  agentsMd: OpeningDocRuntimeState.optional(),
  firstTurnSent: z.boolean().optional(),
});
export const UpdateThreadContextRequest = z.object({
  enabled: z.boolean().optional(),
  whoamiEnabled: z.boolean().optional(),
  agentsMdEnabled: z.boolean().optional(),
});
export const MemoryChange = z.object({
  changeId: id, by: id, summary: id, createdAt: timestamp, revertedAt: timestamp.optional(), paths: z.array(id),
  source: z.enum(["syn", "git"]).optional(), revertable: z.boolean().optional(),
  kbSync: KbSyncPublishResult.optional(),
  kind: z.string().optional(), sourceId: z.string().optional(), undoOf: z.string().optional(),
});
export const DiffLine = z.object({ type: z.enum(["ctx", "add", "del"]), text: z.string() });
export const MemoryChangeDetail = MemoryChange.extend({
  files: z.array(z.object({
    relPath: id, beforeContent: z.string().nullable(), afterContent: z.string(), deleted: z.boolean().optional(), diffLines: z.array(DiffLine),
  })),
});
export const DailyState = z.object({ date: id, updatedAt: timestamp, coverageStatus: z.enum(["full", "UNKNOWN"]), relPath: id });
export const KbEntry = z.object({ readOnly: z.boolean().optional(), relPath: id, title: id, shelf: id, updatedAt: timestamp, sizeBytes: count, deprecated: z.boolean().optional(), deprecationNotice: z.string().optional() });
export const KbDoc = KbEntry.extend({ content: z.string(), fileHash: z.string().optional() });
export const KbShelf = z.object({ name: id, docs: z.array(KbEntry) });
export const KbSearchQuery = z.object({ query: id, fresh: z.boolean().optional() });
export const KbReadQuery = z.object({ path: id, fresh: z.boolean().optional() });
export type KbSearchQuery = z.infer<typeof KbSearchQuery>;
export type KbReadQuery = z.infer<typeof KbReadQuery>;
export const KbSearchHit = KbEntry.pick({ relPath: true, title: true, shelf: true }).extend({
  line: z.int().positive(),
  snippet: z.string(),
  score: count,
  recallTier: KbRecallTierSchema.optional(),
  untrustedReference: z.boolean().optional(),
  hasOwnerAnnotation: z.boolean().optional(),
});
export const CoverageStatus = z.enum(["full", "segmented", "UNKNOWN"]);
export const LedgerAuthor = z.enum(["user", "ai", "automation", "UNKNOWN"]);
export const LedgerSourceAnchor = z.object({
  threadId: id, projectId: id.nullish(), projectName: id.nullish(), messageItemId: id.nullish(),
  role: z.enum(["user", "assistant", "overview_md"]), author: LedgerAuthor, createdAt: timestamp.nullish(),
  quote: z.string(), contextExcerpt: z.string().nullish(), coverageStatus: CoverageStatus,
});
export const DecisionStatus = z.enum(["ai_proposal", "discussing", "user_confirmed", "rejected_or_revised"]);
export const DistillMaterialKind = z.enum(["kb", "workflow", "tool_or_service"]);
export const DistillConfidence = z.enum(["high", "medium", "low"]);
export const DistillSuggestedTarget = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("kb"),
    relPath: z.string().min(1),
    section: z.string().optional(),
    mode: z.enum(["append_bullet", "upsert_section", "propose_whoami"]).default("append_bullet"),
  }),
  z.object({
    kind: z.literal("workflow"),
    docPath: z.string().default("工作流/"),
    workflowTitle: z.string().min(1),
    workflowId: z.string().optional(),
    action: z.enum(["create", "update"]).default("create"),
  }),
  z.object({
    kind: z.literal("tool_or_service"),
    subKind: z.enum(["tool", "remote_service"]),
    name: z.string().min(1),
    machine: z.string().min(1),
    command: z.string().optional(),
    cwd: z.string().optional(),
    toolKind: z.enum(["daemon", "oneshot"]).optional(),
    serviceHint: z.string().optional(),
    kbMirrorPath: z.string().optional(),
  }),
]);
export const DistillItemResolution = z.object({
  status: z.enum(["auto_applied", "pending_confirmation", "confirmed", "ignored", "legacy"]),
  updatedAt: z.string(),
  appliedTarget: DistillSuggestedTarget.optional(),
  changeId: z.string().optional(),
  proposalId: z.string().optional(),
  workflowId: z.string().optional(),
  toolId: z.string().optional(),
  note: z.string().optional(),
});
export const DistillMaterialItem = z.object({
  itemId: z.string().min(1),
  threadId: z.string().min(1),
  projectId: z.string().min(1),
  projectName: z.string().min(1),
  docRelPath: z.string().optional(),
  kind: DistillMaterialKind,
  title: z.string().min(1),
  detail: z.string().min(1),
  proposedContent: z.string().min(1),
  confidence: DistillConfidence,
  needsConfirmation: z.boolean(),
  reason: z.string().min(1),
  suggestedTarget: DistillSuggestedTarget,
  evidence: z.object({
    sourceItemIds: z.array(z.string().min(1)).min(1),
    decisionSourceItemId: z.string().optional(),
    decisionStatus: DecisionStatus.optional(),
    authorVerified: z.boolean(),
    anchors: z.array(LedgerSourceAnchor).min(1),
    touchedFiles: z.array(z.string()).default([]),
  }),
  resolution: DistillItemResolution,
});
export const DistillBacktrackThread = z.object({
  threadId: z.string().min(1),
  projectId: z.string().optional(),
  projectName: z.string().optional(),
  title: z.string(),
  lastActivityAt: z.string(),
  reasons: z.array(z.enum(["missing_receipt", "stale_receipt", "unknown_coverage", "failed_segments", "insufficient_evidence"])).min(1),
});
export const DistillDigestResponse = z.object({
  date: z.string(),
  since: z.string().optional(),
  generatedAt: z.string(),
  counts: z.object({
    total: z.number().int(),
    kb: z.number().int(),
    workflow: z.number().int(),
    tool_or_service: z.number().int(),
    autoApplied: z.number().int(),
    pendingConfirmation: z.number().int(),
    confirmed: z.number().int(),
    ignored: z.number().int(),
  }),
  items: z.array(DistillMaterialItem),
  backtrackThreads: z.array(DistillBacktrackThread),
});
export const ResolveDistillItemRequest = z.object({
  action: z.enum(["confirm", "ignore"]),
  targetOverride: DistillSuggestedTarget.optional(),
  proposedContent: z.string().trim().min(1).optional(),
  note: z.string().trim().max(240).optional(),
  gavelToken: z.string().optional(),
});
export const ResolveDistillItemResponse = z.object({
  ok: z.literal(true),
  item: DistillMaterialItem,
  alreadyResolved: z.boolean().optional(),
  changeId: z.string().optional(),
  workflowId: z.string().optional(),
  toolId: z.string().optional(),
  proposalId: z.string().optional(),
  kbSync: KbSyncPublishResult.optional(),
});
export const MemoryState = z.object({
  startupContext: StartupContextPayload, history: z.array(MemoryChange),
  gitHistory: z.array(MemoryChange).optional(),
  kbSyncStatus: KbSyncStatus.optional(),
  missingMounts: z.array(z.object({ shelf: z.string(), mountPrefix: z.string(), reason: z.string() })).optional(),
  proposals: z.array(z.record(z.string(), z.unknown())).default([]), dailyState: DailyState.nullable(),
  pendingDistillItems: z.array(DistillMaterialItem).optional(),
});
export const DeliveryStatus = z.enum(["not_started", "in_plan", "in_progress", "ai_claimed_done", "verified_done"]);
export const DecisionEvent = z.object({ at: timestamp, action: id, note: z.string(), sourceThreadId: id.nullish() });
export const LedgerItem = z.object({
  itemId: id, number: z.int().positive(), title: id, detail: z.string(), projectName: id, projectId: id.nullish(), nodeId: id.nullish(),
  category: z.enum(["idea", "decision", "unfinished", "awaiting_user"]), decisionStatus: DecisionStatus, deliveryStatus: DeliveryStatus,
  suggestedAction: z.string().optional(), awaitingDecision: z.boolean().optional(), overviewStatus: z.enum(["unhandled", "dispatched", "awaiting_acceptance", "deferred", "closed"]), originAuthor: LedgerAuthor,
  authorEvidence: z.object({ creationSource: id.nullish(), createdBy: id.nullish(), verified: z.boolean(), note: z.string() }),
  sources: z.array(LedgerSourceAnchor), decisionBasis: z.object({
    summary: z.string(), updatedAt: timestamp,
    sourceThreadId: id.nullish(), history: z.array(DecisionEvent),
  }).optional(),
  deliveryEvidence: z.object({
    dispatchedThreadId: id.nullish(), dispatchedNodeId: id.nullish(), dispatchedAt: timestamp.nullish(),
    claimedDoneAt: timestamp.nullish(), claimedSummary: z.string().nullish(), artifacts: z.array(id), verifiedByUserAt: timestamp.nullish(),
    rejectionNotes: z.array(z.object({ at: timestamp, note: id })),
  }),
  dueReminder: z.boolean().optional(), remindAt: id.nullish(), dismissReason: z.string().nullish(), createdAt: timestamp, updatedAt: timestamp,
});
export const OverviewCard = z.object({ projectName: id, status: id, current: z.string(), next: z.string(), awaiting: z.array(id) });
const overviewSection = z.object({ heading: id, entries: z.array(id) });
export const RefreshOverviewStatus = z.object({ started: z.boolean(), running: z.boolean() });
export const RenewalCategory = z.enum(["域名证书", "服务器VPS", "AI订阅额度", "SaaS与保号"]);
export const RenewalMethod = z.enum(["手动续费", "自动扣款", "限时赠金(到期停)", "按量余额", "永久免费"]);
export const RenewalRisk = z.enum(["P0", "P1", "P2"]);
export const RenewalAlertLevel = z.enum(["red", "yellow", "green", "none"]);
// Keep a calendar day throughout. Parsing as a timestamp would depend on the device's time zone.
const calendarDateError = "请填写真实有效的日期，例如 2027-9-29";
const renewalDay = z.preprocess((raw) => {
  if (typeof raw !== "string") return raw;
  const value = raw.trim();
  const parts = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(value);
  return parts ? [parts[1], parts[2].padStart(2, "0"), parts[3].padStart(2, "0")].join("-") : value;
}, z.iso.date({ error: calendarDateError }));
const renewalDate = z.union([renewalDay, z.string().trim()
  .transform(value => value === "已取消" || value === "已停用" ? "已停订" : value)
  .pipe(z.enum(["待补", "长期", "已停订", "-"]))], {
  error: calendarDateError + "。也可以填待补、长期、已停订或 -",
});
export function normalizeRenewalCycle(cycle: string): string {
  const trimmed = cycle.trim();
  return trimmed === "月度" ? "月付" : trimmed;
}
const renewalCycle = z.preprocess(
  (value) => (typeof value === "string" ? normalizeRenewalCycle(value) : value),
  z.string().trim().min(1, "请填写计费周期"),
);
export const CreateRenewalRequest = z.object({
  category: RenewalCategory, name: z.string().trim().min(1, "请填写名称"), purpose: z.string(),
  cycle: renewalCycle, costRaw: z.string(), nextDueDate: renewalDate,
  method: RenewalMethod, risk: RenewalRisk, notes: z.string(),
}).strict();
export const UpdateRenewalRequest = CreateRenewalRequest.partial();
export const MarkRenewedRequest = z.object({ expectedDueDate: CreateRenewalRequest.shape.nextDueDate.optional(), nextDueDate: renewalDay.optional(), notes: z.string().optional() }).strict();
export const RenewalAnomalyKind = z.enum([
  "free_with_due_date",
  "free_with_positive_cost",
  "duplicate_entry",
  "missing_cost",
  "unparseable_cost",
  "invalid_cycle",
  "expired_marked_normal",
]);
export const RenewalAnomaly = z.object({
  kind: RenewalAnomalyKind,
  severity: z.enum(["critical", "warn"]),
  message: z.string().min(1),
});
export const RenewalItem = CreateRenewalRequest.extend({
  id, daysUntil: z.int().nullable(), alertLevel: RenewalAlertLevel, alertReason: z.string().nullable(),
  missingDate: z.boolean(), lowBalance: z.boolean(), canQuickRenew: z.boolean(),
  monthlyCostCny: z.number().nullable(), monthlyCostUsd: z.number().nullable(),
  creditAmountCny: z.number().nullable(), creditAmountUsd: z.number().nullable(),
  anomalies: z.array(RenewalAnomaly).optional(),
  pendingConfirm: z.boolean().optional(),
  gatewayAnchor: z.string().nullable().optional(),
});
export const RenewalSummary = z.object({
  totalCount: count, redCount: count, yellowCount: count, greenCount: count, missingP0Count: count,
  monthlyFixedCny: z.number(), monthlyFixedUsd: z.number(), activeCreditCny: z.number(), activeCreditUsd: z.number(),
  anomalyCount: z.number().int().optional(),
  pendingConfirmCount: z.number().int().optional(),
  lowBalanceCount: z.number().int().optional(),
});
export const RenewalParseAnomaly = z.object({
  line: z.int().nonnegative(),
  raw: z.string(),
  reason: z.string(),
  hint: z.string().optional(),
});
export type RenewalParseAnomaly = z.infer<typeof RenewalParseAnomaly>;
const renewalOverview = z.object({
  initialized: z.boolean(), summary: RenewalSummary, redAlerts: z.array(RenewalItem),
  yellowWindow: z.array(RenewalItem), greenAudit: z.array(RenewalItem),
  anomalies: z.array(RenewalItem).optional(),
  parseAnomalies: z.array(RenewalParseAnomaly).optional(),
  pendingConfirmItems: z.array(RenewalItem).optional(),
});
export const RenewalsPayload = renewalOverview.extend({
  docPath: z.literal("续费与成本台账.md"), updatedAt: timestamp.nullable(), items: z.array(RenewalItem),
  kbSync: KbSyncPublishResult.optional(),
});
export const RenewalLedgerTolerantResponse = z.object({
  items: z.array(RenewalItem),
  anomalies: z.array(RenewalParseAnomaly).optional(),
});
export type RenewalLedgerTolerantResponse = z.infer<typeof RenewalLedgerTolerantResponse>;
export const ReconcileGatewayRenewalsRequest = z.object({
  includeFree: z.boolean().optional(),
  resyncIgnored: z.boolean().optional(),
});
export const ReconcileGatewayRenewalsSummary = z.object({
  scannedAccounts: z.number().int(),
  createdCount: z.number().int(),
  matchedCount: z.number().int(),
  skippedFree: z.number().int(),
  skippedDisabled: z.number().int(),
  skippedIgnored: z.number().int(),
  createdNames: z.array(z.string()),
  warnings: z.array(z.string()),
});
export const ReconcileGatewayRenewalsResponse = RenewalsPayload.extend({
  reconcile: ReconcileGatewayRenewalsSummary,
});
export type RenewalAnomalyKind = z.infer<typeof RenewalAnomalyKind>;
export type RenewalAnomaly = z.infer<typeof RenewalAnomaly>;
export type RenewalCategory = z.infer<typeof RenewalCategory>;
export type RenewalMethod = z.infer<typeof RenewalMethod>;
export type RenewalRisk = z.infer<typeof RenewalRisk>;
export type RenewalAlertLevel = z.infer<typeof RenewalAlertLevel>;
export type CreateRenewalRequest = z.infer<typeof CreateRenewalRequest>;
export type UpdateRenewalRequest = z.infer<typeof UpdateRenewalRequest>;
export type MarkRenewedRequest = z.infer<typeof MarkRenewedRequest>;
export type RenewalItem = z.infer<typeof RenewalItem>;
export type RenewalSummary = z.infer<typeof RenewalSummary>;
export type RenewalsPayload = z.infer<typeof RenewalsPayload>;
export type ReconcileGatewayRenewalsRequest = z.infer<typeof ReconcileGatewayRenewalsRequest>;
export type ReconcileGatewayRenewalsSummary = z.infer<typeof ReconcileGatewayRenewalsSummary>;
export type ReconcileGatewayRenewalsResponse = z.infer<typeof ReconcileGatewayRenewalsResponse>;
export const OverviewPayload = z.object({
  fleetDevices: z.array(z.object({ name: id, id: id.optional(), scannedAt: z.string().nullable().optional(), ageMs: count.nullable().optional(), freshness: z.enum(["fresh", "stale", "missing"]).optional(), unclaimedPortCount: count.optional(), diffAddedCount: count.optional(), diffRemovedCount: count.optional(), source: z.enum(["raw_scan", "running_doc", "kb_summary"]).optional(), scanDate: z.string().nullable(), runningCount: count.nullable(), issues: z.array(z.string()), status: z.enum(["ok", "warn", "unknown"]) })).optional(),
  healthMeta: z.object({ updatedAt: z.string().nullable(), itemCount: count }).optional(),
  renewals: renewalOverview.optional(),
  kbSyncStatus: KbSyncStatus.optional(),
  decisions: z.array(LedgerItem), pendingIdeas: z.array(LedgerItem), closedItems: z.array(LedgerItem),
  projects: z.array(OverviewCard), recentActivity: z.array(overviewSection), health: z.array(overviewSection),
});
export const DecideItemRequest = z.object({ decisionText: id, close: z.boolean().optional() });
export const DispatchItemRequest = z.object({ threadId: id, nodeId: id, projectId: id, draftText: id });
export const AcceptItemRequest = z.object({ note: id.optional() });
export const RejectItemRequest = z.object({ feedback: id, threadId: id.optional() });
export const DeferItemRequest = z.object({ remindAt: id.nullish(), reason: id.optional() });
export const DismissItemRequest = z.object({ reason: id });
export const TranscriptCoverage = z.object({
  totalTurns: count, segmentCount: count,
  segments: z.array(z.object({ index: count, firstTurn: count, lastTurn: count, itemIds: z.array(id) })), failedSegments: z.array(count),
});
export const PendingMemoryJob = z.object({ jobId: z.uuid(), status: z.literal("running"), deduplicated: z.boolean().optional() });
export const DistillResult = z.object({
  threadId: id, relPath: id, coverageStatus: CoverageStatus, coverage: TranscriptCoverage,
  schemaVersion: z.number().int().optional(),
  items: z.array(DistillMaterialItem).optional(),
  facts: z.object({
    projectName: id, startedAt: timestamp, endedAt: timestamp, lastActivityAt: timestamp.optional(), entryId: id, modelId: id.nullable(),
    touchedFiles: z.array(id), endedWithError: z.boolean(), linkedItemTitle: id.nullish(), linkedItemId: id.nullable(),
  }),
});
export type StartupContextPayload = z.infer<typeof StartupContextPayload>;
export type ThreadContextState = z.infer<typeof ThreadContextState>;
export type MemoryChange = z.infer<typeof MemoryChange>;
export type MemoryChangeDetail = z.infer<typeof MemoryChangeDetail>;
export type DailyState = z.infer<typeof DailyState>;
export type MemoryState = z.infer<typeof MemoryState>;
export type KbEntry = z.infer<typeof KbEntry>;
export type KbDoc = z.infer<typeof KbDoc>;
export type KbShelf = z.infer<typeof KbShelf>;
export type KbSearchHit = z.infer<typeof KbSearchHit>;
export type LedgerSourceAnchor = z.infer<typeof LedgerSourceAnchor>;
export type LedgerItem = z.infer<typeof LedgerItem>;
export type OverviewPayload = z.infer<typeof OverviewPayload>;
export type DistillResult = z.infer<typeof DistillResult>;
export type DistillMaterialKind = z.infer<typeof DistillMaterialKind>;
export type DistillConfidence = z.infer<typeof DistillConfidence>;
export type DistillSuggestedTarget = z.infer<typeof DistillSuggestedTarget>;
export type DistillItemResolution = z.infer<typeof DistillItemResolution>;
export type DistillMaterialItem = z.infer<typeof DistillMaterialItem>;
export type DistillBacktrackThread = z.infer<typeof DistillBacktrackThread>;
export type DistillDigestResponse = z.infer<typeof DistillDigestResponse>;
export type ResolveDistillItemRequest = z.infer<typeof ResolveDistillItemRequest>;
export type ResolveDistillItemResponse = z.infer<typeof ResolveDistillItemResponse>;

export const MorningQuery = z.object({ date: z.iso.date().optional() });
export const MaterialQuery = z.object({ day: z.iso.date().optional(), since: z.iso.date().optional(), limit: z.coerce.number().int().positive().optional() });
export const DistillMaterialSummary = z.object({ day: z.iso.date(), relPath: id, title: id, updatedAt: timestamp, summary: z.string(), threadId: id.optional(), projectName: id.optional(), coverageStatus: CoverageStatus.optional() });
export type DistillMaterialSummary = z.infer<typeof DistillMaterialSummary>;
export const MorningUndoRequest = MorningQuery.extend({ entryId: id, expectedFileHash: z.string().optional() });
import {
  MorningCompanion,
  MorningCompanionDecision,
  MorningCompanionHighlight,
  MorningDecisionFollowUp,
  MorningDecisionIntent,
  MorningDecisionOption,
  MorningDecisionReceipt,
  MorningDecisionsDeferredDoc,
  MorningDecisionsLedgerDoc,
  MorningDeferredNote,
  MorningExtraLink,
  MorningFollowUpQuestion,
  MorningInstructionAction,
  MorningMissingSource,
  MorningOpsBriefItem,
  MorningPersistedDecisionReceipt,
  MorningPriorityTier,
  MorningShelvedItem,
  MorningSourceLocator,
  MorningThreadDeliveryReceipt,
} from "../contracts/morningCompanion";

export {
  MorningCompanion,
  MorningCompanionDecision,
  MorningCompanionHighlight,
  MorningDecisionFollowUp,
  MorningDecisionIntent,
  MorningDecisionOption,
  MorningDecisionReceipt,
  MorningDecisionsDeferredDoc,
  MorningDecisionsLedgerDoc,
  MorningDeferredNote,
  MorningExtraLink,
  MorningFollowUpQuestion,
  MorningInstructionAction,
  MorningMissingSource,
  MorningOpsBriefItem,
  MorningPersistedDecisionReceipt,
  MorningPriorityTier,
  MorningShelvedItem,
  MorningSourceLocator,
  MorningThreadDeliveryReceipt,
};

export type MorningAcceptanceBinding = { decisionId: string; reportDate: string; artifactVersion: string };

export const MorningDecideRequest = z.object({
  retryDeliveryOf: z.string().min(1).optional(),
  decisionId: id.optional(),
  backingDecisionId: id.optional(),
  overviewDecisionId: id.optional(),
  subQuestionId: id.optional(),
  subQuestionClause: z.string().max(500).optional(),
  remainingOverviewClause: z.string().max(500).optional(),
  reportDate: z.iso.date().optional(),
  source: z.enum(["overview_md", "overview", "ledger", "companion"]).optional().default("overview_md"),
  decision: z.string().trim().min(1).max(2000),
  userVerbatim: z.string().max(2000).optional(),
  optionId: z.string().max(120).optional(),
  kind: z.enum(["decide", "authorize_once", "accept_artifact", "reject_artifact", "amend", "revoke"]).optional(),
  reason: z.string().max(2000).optional(),
  snoozeDays: z.number().int().min(1).max(60).optional(),
  scopeNote: z.string().max(500).optional(),
  coveredSubQuestionIds: z.array(z.string()).optional(),
  artifactRelPath: z.string().max(500).optional(),
  artifactVersion: z.string().max(200).optional(),
  artifactSha256: z.string().max(128).optional(),
  artifactMtimeMs: z.number().optional(),
  projectName: z.string().max(200).optional(),
  projectCardPath: z.string().nullable().optional(),
  targetNodeId: z.string().optional(),
  targetThreadId: z.string().optional(),
  targetItemId: z.string().optional(),
  targetApprovalId: z.string().optional(),
  targetToolCallId: z.string().optional(),
  requiresHighRiskConfirm: z.boolean().optional(),
  expectedFileHash: z.string().optional(),
  itemId: id.optional(),
  resolution: z.enum(["confirmed", "rejected", "deferred"]).optional(),
  intent: MorningDecisionIntent.optional(),
  confirmFollowUp: z.boolean().optional(),
  followUpAnswers: z
    .array(
      z.object({
        questionId: z.string().min(1),
        answer: z.string().min(1).max(2000),
      }),
    )
    .optional(),
  highRiskConfirmed: z.boolean().optional(),
});
export const MorningMemoryChange = z.object({
  entryId: id, relPath: id, category: z.enum(["whoami", "lesson", "workflow", "idea", "key_decision"]), categoryLabel: id,
  section: z.string(), kind: z.enum(["added", "modified", "removed"]), summary: z.string(), beforeLines: z.string().array(), afterLines: z.string().array(),
  contextBefore: z.string().array(), contextAfter: z.string().array(), sourceType: z.enum(["git", "syn"]), sourceRef: id, timestamp,
  currentFileHash: z.string(), requiresGavel: z.boolean(), reverted: z.boolean(), canUndo: z.boolean(), undoBlockedReason: id.optional(), undoAuditId: id.optional(), undoChangeId: id.optional(),
});
export type MorningMemoryChange = z.infer<typeof MorningMemoryChange>;
export const MorningDecisionItem = z.discriminatedUnion("source", [
  z.object({ source: z.literal("overview_md"), decisionId: id, projectName: id, text: id, relPath: z.literal("总览.md"), projectCardPath: id.nullable(), ledgerItemId: id.optional(), currentFileHash: id }),
  z.object({ source: z.literal("ledger"), decisionId: id, itemId: id, number: z.int(), projectName: id, title: id, detail: z.string(), suggestedAction: z.string(), text: id.optional(), relPath: z.literal("总览.md").optional(), projectCardPath: id.nullable().optional(), ledgerItemId: id.optional(), currentFileHash: id.optional() }),
]);
export type MorningDecisionItem = z.infer<typeof MorningDecisionItem>;
export type OverviewMorningDecisionItem = Extract<MorningDecisionItem, { source: "overview_md" }>;
export const isOverviewMorningDecisionItem = (item: MorningDecisionItem): item is OverviewMorningDecisionItem => item.source === "overview_md";
export const MorningArtifactVerificationStatus = z.enum(["verified", "changed", "unknown"]);
export type MorningArtifactVerificationStatus = z.infer<typeof MorningArtifactVerificationStatus>;
export const MorningArtifactMutation = z.object({
  mutated: z.boolean(),
  status: MorningArtifactVerificationStatus.optional(),
  reason: z.string().optional(),
  currentSha256: z.string().optional(),
  currentMtimeMs: z.number().optional(),
});
export type MorningArtifactMutation = z.infer<typeof MorningArtifactMutation>;
export const MorningReport = z.object({
  date: z.iso.date(),
  relPath: z.string().nullable(),
  companionRelPath: z.string().nullable().optional(),
  markdownContent: z.string().nullable().optional(),
  companion: MorningCompanion.nullable().optional(),
  decisionReceipts: z.record(z.string(), MorningDecisionReceipt).optional(),
  artifactMutations: z.record(z.string(), MorningArtifactMutation).optional(),
  summaryLines: z.string().array(),
  changes: MorningMemoryChange.array(),
  pendingDecisions: MorningDecisionItem.array(),
  pendingProposals: z.array(z.object({ proposalId: id, reason: id, createdAt: timestamp })).optional(),
  staleThresholdDays: z.number().int().min(1).optional(),
  pendingFollowUps: z
    .array(
      z.object({
        decisionId: z.string(),
        reportDate: z.string().optional(),
        projectName: z.string().optional(),
        title: z.string().optional(),
        followUp: MorningDecisionFollowUp,
      }),
    )
    .optional(),
});
export type MorningReport = z.infer<typeof MorningReport>;
export const MorningUndoResult = z.object({ entryId: id, changeId: id, auditId: id, receipt: ActionReceipt, kbSync: KbSyncPublishResult.optional() });
export const MorningDecideResult = z.object({
  evolutionApplied: EvolutionAppliedArtifactSchema.optional(),
  writtenTo: id.optional(),
  fallbackReason: z.string().optional(),
  kbSync: KbSyncPublishResult.optional(),
  decisionId: id,
  changeId: id,
  auditId: id,
  receipt: ActionReceipt,
  alreadyDecided: z.boolean().optional(),
  decisionReceipt: MorningDecisionReceipt.optional(),
  followUp: MorningDecisionFollowUp.optional(),
});
export type MorningUndoResult = z.infer<typeof MorningUndoResult>;
export type MorningDecideResult = z.infer<typeof MorningDecideResult>;

export const MorningInstructRequest = z.object({
  decisionId: id,
  instructionText: z.string().trim().max(2000).default(""),
  reportDate: z.iso.date().optional(),
  mode: z.enum(["instruct", "defer", "amend", "revoke"]).optional().default("instruct"),
  source: z.enum(["companion", "shelved", "overview_md", "ledger"]).optional().default("companion"),
  projectName: z.string().max(200).optional(),
  projectCardPath: z.string().nullable().optional(),
  title: z.string().max(500).optional(),
  highRiskConfirmed: z.boolean().optional(),
  expectedFileHash: z.string().optional(),
});
export type MorningInstructRequest = z.infer<typeof MorningInstructRequest>;

export const MorningInstructResult = MorningDecideResult.extend({
  ownerVerbatim: z.string().optional(),
  routedAction: MorningInstructionAction,
  routedSummary: z.string(),
  reworkRecorded: z.boolean().optional(),
  highRiskRequired: z.boolean().optional(),
  highRiskReason: z.string().optional(),
});
export type MorningInstructResult = z.infer<typeof MorningInstructResult>;

export const MorningInstructBatchItemRef = z.object({
  num: z.number().int().positive(),
  decisionId: id,
  projectName: z.string().max(200).optional(),
  title: z.string().max(500).optional(),
  source: z.enum(["companion", "shelved", "overview_md", "ledger"]).optional(),
});
export type MorningInstructBatchItemRef = z.infer<typeof MorningInstructBatchItemRef>;

export const MorningInstructBatchRequest = z.object({
  reportDate: z.iso.date().optional(),
  rawText: z.string().trim().min(1).max(8000),
  items: z.array(MorningInstructBatchItemRef).optional(),
  highRiskConfirmed: z.boolean().optional(),
  reportVersion: z.string().max(120).optional(),
});
export type MorningInstructBatchRequest = z.infer<typeof MorningInstructBatchRequest>;

export const MorningInstructBatchItemOutcome = z.object({
  num: z.number().int().positive().optional(),
  decisionId: id,
  projectName: z.string().optional(),
  title: z.string().optional(),
  ownerVerbatim: z.string(),
  ok: z.boolean(),
  routedAction: MorningInstructionAction.optional(),
  routedSummary: z.string().optional(),
  receipt: MorningDecisionReceipt.optional(),
  highRiskRequired: z.boolean().optional(),
  highRiskReason: z.string().optional(),
  error: z.string().optional(),
});
export type MorningInstructBatchItemOutcome = z.infer<typeof MorningInstructBatchItemOutcome>;

export const MorningInstructBatchResult = z.object({
  reportDate: z.iso.date(),
  dispatched: z.array(MorningInstructBatchItemOutcome),
  unmatchedSegments: z.array(z.string()),
  highRiskPending: z.array(MorningInstructBatchItemOutcome).default([]),
  summary: z.string(),
});
export type MorningInstructBatchResult = z.infer<typeof MorningInstructBatchResult>;
