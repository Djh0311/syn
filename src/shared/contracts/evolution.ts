import { z } from "zod";

/**
 * Pure L0 contract for Self-Evolution V1 & High-Bar AI Idea Box (v0.3.20 D8).
 *
 * Stored in `<dataDir>/modules/evolution/rework-evolution.json` (0 new SQLite tables).
 * Enforces:
 * - 3-tier provenance (`owner_quote`, `verified_receipt`, `ai_inference`)
 * - 3-tier temporal/retention classification (`ephemeral_state`, `temporary_patch`, `permanent_rule`)
 * - Cascade `needs_recheck` invalidation via `sourceRefs`
 * - Opportunity-count verification & permanent-rule hard non-deletion lock
 * - High-bar AI idea gating tagged with `[来源: AI高权提案]`
 */

export const EvolutionSourceKindSchema = z.enum([
  "owner_quote",
  "verified_receipt",
  "ai_inference",
]);
export type EvolutionSourceKind = z.infer<typeof EvolutionSourceKindSchema>;

export const EvolutionTemporalKindSchema = z.enum([
  "ephemeral_state",
  "temporary_patch",
  "permanent_rule",
]);
export type EvolutionTemporalKind = z.infer<typeof EvolutionTemporalKindSchema>;

export const EvolutionRiskLevelSchema = z.enum(["low", "high"]);
export type EvolutionRiskLevel = z.infer<typeof EvolutionRiskLevelSchema>;

export const EvolutionEntryStatusSchema = z.enum([
  "active",
  "candidate",
  "needs_recheck",
  "pending_retire",
  "archived",
  "retired",
  "approved",
  "expired",
]);
export type EvolutionEntryStatus = z.infer<typeof EvolutionEntryStatusSchema>;

export const HighRiskEvolutionDomainSchema = z.enum([
  "global_rule",
  "workflow",
  "core_tool_promotion",
  "spend_permission",
]);
export type HighRiskEvolutionDomain = z.infer<typeof HighRiskEvolutionDomainSchema>;

export const AI_HIGH_BAR_IDEA_TAG = "[来源: AI高权提案]" as const;

export const ReworkOccurrenceSchema = z.object({
  id: z.string().trim().min(1).max(160),
  threadId: z.string().trim().min(1).max(160),
  itemId: z.string().trim().min(1).max(160),
  ownerQuote: z.string().trim().min(1).max(1200),
  at: z.string().trim().min(1).max(64),
  projectId: z.string().trim().min(1).max(160).optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
});
export type ReworkOccurrence = z.infer<typeof ReworkOccurrenceSchema>;

export const EvolutionEntrySchema = z.object({
  id: z.string().trim().min(1).max(160),
  issueKey: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().min(1).max(1200),
  projectId: z.string().trim().min(1).max(160).optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
  sourceKind: EvolutionSourceKindSchema,
  temporalKind: EvolutionTemporalKindSchema,
  riskLevel: EvolutionRiskLevelSchema.default("low"),
  highRiskDomain: HighRiskEvolutionDomainSchema.optional(),
  requiresOwnerGavel: z.boolean().default(false),
  status: EvolutionEntryStatusSchema.default("active"),
  lastVerified: z.string().trim().min(1).max(64),
  sourceRefs: z.array(z.string().trim().min(1).max(320)).max(64).default([]),
  keptActive: z.boolean().optional(),
  retireWhen: z.string().trim().min(1).max(400).optional(),
  occurrences: z.array(ReworkOccurrenceSchema).max(64).default([]),
  opportunityCount: z.number().int().nonnegative().default(0),
  reworkFreeCount: z.number().int().nonnegative().default(0),
  requiredCleanOpportunities: z.number().int().min(1).max(50).default(3),
  needsRecheckReason: z.string().max(600).optional(),
  recheckTriggeredAt: z.string().trim().min(1).max(64).optional(),
  archivedReason: z.string().max(400).optional(),
  lastAppliedArtifactPath: z.string().min(1).optional(),
  lastAppliedReceipt: z.string().min(1).optional(),
  proposedMondayDay: z.string().trim().min(1).max(32).optional(),
  expiresAt: z.string().trim().min(1).max(64).optional(),
  createdAt: z.string().trim().min(1).max(64),
  updatedAt: z.string().trim().min(1).max(64),
});
export type EvolutionEntry = z.infer<typeof EvolutionEntrySchema>;

export const EvolutionAppliedArtifactSchema = z.object({
  schemaVersion: z.literal(1),
  appliedId: z.string().min(1),
  issueKey: EvolutionEntrySchema.shape.issueKey,
  entryId: EvolutionEntrySchema.shape.id,
  title: EvolutionEntrySchema.shape.title,
  summary: EvolutionEntrySchema.shape.summary,
  riskLevel: EvolutionRiskLevelSchema,
  highRiskDomain: HighRiskEvolutionDomainSchema.optional(),
  temporalKind: EvolutionTemporalKindSchema,
  projectId: EvolutionEntrySchema.shape.projectId,
  projectName: EvolutionEntrySchema.shape.projectName,
  decisionText: z.string().optional(),
  gavelApproved: z.boolean(),
  actionMode: z.enum(["low_risk_patch_plan", "high_risk_gavel_applied"]),
  targetScope: z.string().min(1),
  suggestedSteps: z.array(z.string().min(1)).min(1),
  artifactRelPath: z.string().regex(/^applied\/[a-zA-Z0-9_-]+\.json$/),
  markdownRelPath: z.string().regex(/^applied\/[a-zA-Z0-9_-]+\.md$/),
  receiptMessage: z.string().min(1),
  appliedAt: z.string().min(1),
  status: z.enum(["applied", "revoked"]).optional(),
  revokedAt: z.string().min(1).optional(),
  sourceQuotes: z.array(z.string()),
});
export type EvolutionAppliedArtifact = z.infer<typeof EvolutionAppliedArtifactSchema>;

export const EvolutionLedgerDocSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  updatedAt: z.string().min(1),
  entries: z.array(EvolutionEntrySchema).default([]),
});
export type EvolutionLedgerDoc = z.infer<typeof EvolutionLedgerDocSchema>;

export const RecordReworkInputSchema = z.object({
  issueKey: z.string().trim().min(1).max(160),
  title: z.string().trim().min(1).max(240),
  summary: z.string().trim().min(1).max(1200),
  threadId: z.string().trim().min(1).max(160),
  itemId: z.string().trim().min(1).max(160),
  ownerQuote: z.string().trim().min(1).max(1200),
  at: z.string().trim().min(1).max(64).optional(),
  projectId: z.string().trim().min(1).max(160).optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
  sourceKind: EvolutionSourceKindSchema.default("owner_quote"),
  temporalKind: EvolutionTemporalKindSchema.default("temporary_patch"),
  riskLevel: EvolutionRiskLevelSchema.optional(),
  highRiskDomain: HighRiskEvolutionDomainSchema.optional(),
  sourceRefs: z.array(z.string().trim().min(1).max(320)).max(64).default([]),
  retireWhen: z.string().trim().min(1).max(400).optional(),
  requiredCleanOpportunities: z.number().int().min(1).max(50).optional(),
});
export type RecordReworkInput = z.input<typeof RecordReworkInputSchema>;

export const CascadeCorrectionInputSchema = z.object({
  sourceRef: z.string().trim().min(1).max(320),
  decisionId: z.string().trim().min(1).max(320).optional(),
  correctionReason: z.string().trim().min(1).max(600),
  correctedAt: z.string().trim().min(1).max(64).optional(),
});
export type CascadeCorrectionInput = z.input<typeof CascadeCorrectionInputSchema>;

export const RecordOpportunityInputSchema = z.object({
  issueKey: z.string().trim().min(1).max(160),
  reworkOccurred: z.boolean().default(false),
  note: z.string().max(400).optional(),
  at: z.string().trim().min(1).max(64).optional(),
});
export type RecordOpportunityInput = z.input<typeof RecordOpportunityInputSchema>;

export const AiIdeaProposalInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(1200),
  projectId: z.string().trim().min(1).max(160).optional(),
  projectName: z.string().trim().min(1).max(200).optional(),
  activePriorityLink: z.string().trim().max(240).optional(),
  evidenceRefs: z.array(z.string().trim().min(1).max(320)).max(32).default([]),
  isSelfTinkering: z.boolean().default(false),
  estimatedImpactScore: z.number().min(0).max(100),
  proposedBy: z.string().trim().max(120).optional(),
});
export type AiIdeaProposalInput = z.input<typeof AiIdeaProposalInputSchema>;

export const AiIdeaGateDecisionSchema = z.object({
  accepted: z.boolean(),
  effectiveScore: z.number().min(0).max(100),
  minWeightScore: z.number().min(0).max(100),
  reasons: z.array(z.string()).default([]),
  sourceTag: z.literal(AI_HIGH_BAR_IDEA_TAG),
  formattedLine: z.string().optional(),
});
export type AiIdeaGateDecision = z.infer<typeof AiIdeaGateDecisionSchema>;
