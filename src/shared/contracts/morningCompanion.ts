import { z } from "zod";

export const MorningSourceLocator = z.object({
  nodeId: z.string().optional(),
  machineLabel: z.string().optional(),
  projectId: z.string().optional(),
  projectName: z.string(),
  projectCardPath: z.string().nullable().optional(),
  threadId: z.string().optional(),
  itemId: z.string().optional(),
  toolCallId: z.string().optional(),
  approvalId: z.string().optional(),
  artifactRelPath: z.string().optional(),
  artifactVersion: z.string().optional(),
  artifactSha256: z.string().optional(),
  artifactMtimeMs: z.number().optional(),
  artifactComparisonNote: z.string().optional(),
  quoteExcerpt: z.string().optional(),
  subsequentChangesSummary: z.string().optional(),
  disagreementSummary: z.string().optional(),
  uncertainEvidence: z.array(z.string()).optional(),
});
export type MorningSourceLocator = z.infer<typeof MorningSourceLocator>;

export const MorningDecisionOption = z.object({
  optionId: z.string(),
  label: z.string(),
  decisionText: z.string(),
  kind: z.enum(["decide", "authorize_once", "accept_artifact", "reject_artifact"]).default("decide"),
  intent: z.enum(["record", "continue", "rework"]).optional(),
  resolution: z.enum(["confirmed", "rejected", "deferred"]).optional(),
  requiresHighRiskConfirm: z.boolean().optional(),
  coveredSubQuestionIds: z.array(z.string()).optional(),
  remainingOverviewClause: z.string().optional(),
  scopeNote: z.string().optional(),
});
export type MorningDecisionOption = z.infer<typeof MorningDecisionOption>;

export const MorningPriorityTier = z.enum(["p1", "p2", "p5_shelved"]);
export type MorningPriorityTier = z.infer<typeof MorningPriorityTier>;

export const MorningExtraLink = z.union([
  z.string(),
  z.object({ label: z.string().optional(), path: z.string() }),
]);
export type MorningExtraLink = z.infer<typeof MorningExtraLink>;

export const MorningInstructionAction = z.enum([
  "proceed",
  "rework",
  "defer",
  "acknowledge",
  "authorize_once",
  "revoke",
]);
export type MorningInstructionAction = z.infer<typeof MorningInstructionAction>;

const MorningCardDetails = z.object({
  before: z.string().optional(),
  after: z.string().optional(),
  blocker: z.string().optional(),
  recommendation: z.string().optional(),
  cost: z.string().optional(),
  evidence: z.array(z.string()).optional(),
});

export const MorningCompanionDecision = MorningCardDetails.extend({
  decisionId: z.string(),
  overviewDecisionId: z.string().optional(),
  subQuestionId: z.string().optional(),
  subQuestionClause: z.string().optional(),
  category: z.enum(["direction", "authorize_once", "answer_question", "accept_artifact"]),
  priorityTier: MorningPriorityTier.optional(),
  title: z.string(),
  summary: z.string(),
  advice: z.string().optional(),
  predictedInstruction: z.string().optional(),
  extraLink: MorningExtraLink.optional(),
  inactiveDays: z.number().int().nonnegative().optional(),
  options: z.array(MorningDecisionOption).default([]),
  locator: MorningSourceLocator,
  updatedAt: z.string().optional(),
  versionTag: z.string().optional(),
  staleArchived: z.boolean().optional(),
}).superRefine((val, ctx) => {
  const hasApprovalId = Boolean(val.locator.approvalId?.trim());
  if (val.category !== "authorize_once") {
    if (hasApprovalId) {
      ctx.addIssue({
        code: "custom",
        path: ["locator", "approvalId"],
        message: "approvalId is only permitted when category is authorize_once",
      });
    }
    for (let i = 0; i < val.options.length; i += 1) {
      if (val.options[i]?.kind === "authorize_once") {
        ctx.addIssue({
          code: "custom",
          path: ["options", i, "kind"],
          message: "authorize_once option kind is only permitted when category is authorize_once",
        });
      }
    }
  }
});
export type MorningCompanionDecision = z.infer<typeof MorningCompanionDecision>;

export const MorningCompanionHighlight = MorningCardDetails.extend({
  id: z.string(),
  section: z.enum(["change", "achievement", "opportunity", "attention", "risk", "content_topic"]),
  sourceKind: z.enum(["mine", "radar", "project"]).optional(),
  targetProjects: z.array(z.string()).optional(),
  sourceUrl: z.string().optional(),
  sourceRelPath: z.string().optional(),
  title: z.string(),
  summary: z.string(),
  locator: MorningSourceLocator.optional(),
  updatedAt: z.string().optional(),
  versionTag: z.string().optional(),
  staleArchived: z.boolean().optional(),
});
export type MorningCompanionHighlight = z.infer<typeof MorningCompanionHighlight>;

export const MorningShelvedItem = z.object({
  id: z.string(),
  decisionId: z.string().optional(),
  projectName: z.string(),
  projectId: z.string().optional(),
  projectCardPath: z.string().nullable().optional(),
  title: z.string(),
  summary: z.string(),
  inactiveDays: z.number().int().nonnegative(),
  advice: z.string().optional(),
  predictedInstruction: z.string().optional(),
  locator: MorningSourceLocator.optional(),
  updatedAt: z.string().optional(),
});
export type MorningShelvedItem = z.infer<typeof MorningShelvedItem>;

export const MorningOpsBriefItem = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.string(),
  severity: z.enum(["info", "warn", "error"]).optional(),
});
export type MorningOpsBriefItem = z.infer<typeof MorningOpsBriefItem>;

export const MorningMissingSource = z.object({
  sourceKind: z.enum(["project_assistant", "remote_node", "radar", "clips", "rooms", "ops"]),
  label: z.string(),
  nodeId: z.string().optional(),
  projectId: z.string().optional(),
  reason: z.string(),
  coveredUntil: z.string().optional(),
  machineLabel: z.string().optional(),
  failureKind: z.enum(["unreachable", "unauthorized", "timeout", "partial"]).optional(),
  lastSuccessAt: z.string().nullable().optional(),
  unreadSummary: z.array(z.string()).optional(),
});
export type MorningMissingSource = z.infer<typeof MorningMissingSource>;

export const MorningCompanion = z.object({
  schemaVersion: z.literal(1).default(1),
  date: z.iso.date(),
  finalizedAt: z.string(),
  editorModel: z.string(),
  leadSummary: z.string().optional(),
  featuredDecisions: z.array(MorningCompanionDecision),
  highlights: z.array(MorningCompanionHighlight).default([]),
  shelvedItems: z.array(MorningShelvedItem).optional(),
  opsAlerts: z.array(MorningOpsBriefItem).optional(),
  missingSources: z.array(MorningMissingSource).default([]),
  projectBriefCount: z.number().int().nonnegative().default(0),
  coverageNote: z.string().optional(),
});
export type MorningCompanion = z.infer<typeof MorningCompanion>;

export const MorningThreadDeliveryReceipt = z.object({
  attempted: z.boolean(),
  delivered: z.boolean(),
  deliveryKind: z.enum(["question_answer", "approval_resolution"]).optional(),
  nodeId: z.string().optional(),
  threadId: z.string().optional(),
  skippedReason: z.enum(["archived", "not_waiting", "offline", "no_thread", "unauthorized"]).optional(),
});
export type MorningThreadDeliveryReceipt = z.infer<typeof MorningThreadDeliveryReceipt>;

export const MorningDeferredNote = z.object({
  decisionId: z.string(),
  overviewDecisionId: z.string().optional(),
  subQuestionId: z.string().optional(),
  subQuestionClause: z.string().optional(),
  decisionText: z.string(),
  userVerbatim: z.string(),
  decidedAt: z.string(),
  snoozeUntil: z.string(),
  projectName: z.string().optional(),
  sourceProjectId: z.string().optional(),
  projectCardPath: z.string().nullable().optional(),
  sourceNodeId: z.string().optional(),
  sourceThreadId: z.string().optional(),
  sourceItemId: z.string().optional(),
  sourceToolCallId: z.string().optional(),
  sourceApprovalId: z.string().optional(),
  sourceOverviewHash: z.string().optional(),
  sourceText: z.string().optional(),
  writtenTo: z.string().optional(),
  changeId: z.string().optional(),
});
export type MorningDeferredNote = z.infer<typeof MorningDeferredNote>;

export const MorningDecisionIntent = z.enum(["record", "continue", "rework"]);
export type MorningDecisionIntent = z.infer<typeof MorningDecisionIntent>;

export const MorningFollowUpQuestion = z.object({
  questionId: z.string(),
  question: z.string(),
  reason: z.string().optional(),
  suggestedOptions: z.array(z.string()).optional(),
  answer: z.string().optional(),
  answeredAt: z.string().optional(),
});
export type MorningFollowUpQuestion = z.infer<typeof MorningFollowUpQuestion>;

export const MorningDecisionFollowUp = z.object({
  intent: MorningDecisionIntent,
  phase: z.enum([
    "recorded",
    "assessing",
    "awaiting_confirmation",
    "ready",
    "dispatched",
    "blocked",
    "pending_sync",
  ]),
  assessmentSummary: z.string().optional(),
  assessedAt: z.string().optional(),
  target: z
    .object({
      mode: z.enum(["waiting_thread", "assistant_handoff", "none"]),
      nodeId: z.string().optional(),
      projectId: z.string().optional(),
      threadId: z.string().optional(),
      botId: z.string().optional(),
    })
    .optional(),
  questions: z.array(MorningFollowUpQuestion).default([]),
  dispatchId: z.string().optional(),
  runId: z.string().optional(),
  dispatchedAt: z.string().optional(),
  blockedReason: z.string().optional(),
});
export type MorningDecisionFollowUp = z.infer<typeof MorningDecisionFollowUp>;

export const MorningDecisionReceipt = z.object({
  decisionId: z.string(),
  decisionRev: z.number().int().positive().optional(),
  intent: MorningDecisionIntent.optional(),
  overviewDecisionId: z.string().optional(),
  subQuestionId: z.string().optional(),
  subQuestionClause: z.string().optional(),
  status: z.enum(["decided", "authorized_once", "artifact_accepted", "artifact_rejected", "revoked", "deferred"]),
  resolution: z.enum(["confirmed", "rejected", "deferred"]).optional(),
  optionId: z.string().optional(),
  decisionText: z.string(),
  userVerbatim: z.string().optional(),
  ownerVerbatim: z.string().optional(),
  routedAction: MorningInstructionAction.optional(),
  routedSummary: z.string().optional(),
  reason: z.string().optional(),
  scopeNote: z.string().optional(),
  coveredSubQuestionIds: z.array(z.string()).optional(),
  artifactRelPath: z.string().optional(),
  artifactVersion: z.string().optional(),
  artifactSha256: z.string().optional(),
  artifactMtimeMs: z.number().optional(),
  sourceProjectId: z.string().optional(),
  projectName: z.string().optional(),
  projectCardPath: z.string().nullable().optional(),
  sourceNodeId: z.string().optional(),
  sourceThreadId: z.string().optional(),
  sourceItemId: z.string().optional(),
  sourceToolCallId: z.string().optional(),
  sourceApprovalId: z.string().optional(),
  sourceText: z.string().optional(),
  decidedAt: z.string(),
  snoozeUntil: z.string().optional(),
  amendedAt: z.string().optional(),
  revokedAt: z.string().optional(),
  writtenTo: z.string().optional(),
  fallbackReason: z.string().optional(),
  changeId: z.string().optional(),
  threadDelivery: MorningThreadDeliveryReceipt.optional(),
  followUp: MorningDecisionFollowUp.optional(),
});
export type MorningDecisionReceipt = z.infer<typeof MorningDecisionReceipt>;

export const MorningPersistedDecisionReceipt = MorningDecisionReceipt.extend({
  status: z.enum(["decided", "authorized_once", "artifact_accepted", "artifact_rejected", "revoked"]),
  resolution: z.enum(["confirmed", "rejected"]).optional(),
});
export type MorningPersistedDecisionReceipt = z.infer<typeof MorningPersistedDecisionReceipt>;

export const MorningDecisionsDeferredDoc = z.object({
  schemaVersion: z.literal(1).default(1),
  updatedAt: z.string(),
  deferredNotes: z.record(z.string(), MorningDeferredNote).default({}),
});
export type MorningDecisionsDeferredDoc = z.infer<typeof MorningDecisionsDeferredDoc>;

export const MorningDecisionsLedgerDoc = z.object({
  schemaVersion: z.literal(1).default(1),
  updatedAt: z.string(),
  receipts: z.record(z.string(), MorningPersistedDecisionReceipt).default({}),
  deferredNotes: z.record(z.string(), MorningDeferredNote).optional(),
});
export type MorningDecisionsLedgerDoc = z.infer<typeof MorningDecisionsLedgerDoc>;
