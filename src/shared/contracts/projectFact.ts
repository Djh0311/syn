import { z } from "zod";

/**
 * Pure L0 contract for lightweight closed-loop project state facts (v0.3.20 D2).
 *
 * Stored in `<dataDir>/modules/memory/project-facts.json` (0 new SQLite tables).
 * Simple 5-state universal enum shared across main chat, project assistants,
 * and the morning report pre-issuance verifier.
 */

export const ProjectFactStatusSchema = z.enum([
  "in_progress",
  "awaiting_owner",
  "rework",
  "done",
  "paused",
]);
export type ProjectFactStatus = z.infer<typeof ProjectFactStatusSchema>;

export const PROJECT_FACT_STATUS_LABELS: Readonly<Record<ProjectFactStatus, string>> = Object.freeze({
  in_progress: "进行中",
  awaiting_owner: "待确认",
  rework: "返工中",
  done: "已完成",
  paused: "已搁置",
});

export const ProjectFactSourceKindSchema = z.enum([
  "owner_quote",
  "verified_receipt",
  "ai_inference",
]);
export type ProjectFactSourceKind = z.infer<typeof ProjectFactSourceKindSchema>;

export const ProjectFactRecordSchema = z.object({
  id: z.string().trim().min(1).max(160),
  projectId: z.string().trim().min(1).max(160),
  topicKey: z.string().trim().min(1).max(160),
  status: ProjectFactStatusSchema,
  summary: z.string().trim().min(1).max(1000),
  sourceKind: ProjectFactSourceKindSchema,
  sourceThreadId: z.string().trim().min(1).max(160).optional(),
  sourceItemId: z.string().trim().min(1).max(160).optional(),
  ownerQuoteExcerpt: z.string().max(1000).optional(),
  ownerQuoteAt: z.string().trim().min(1).max(64).optional(),
  updatedAt: z.string().trim().min(1).max(64),
  clearedDecisionIds: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  clearedNotificationIds: z.array(z.string().trim().min(1).max(160)).max(64).optional(),
  needsRecheck: z.boolean().optional(),
  needsRecheckReason: z.string().max(600).optional(),
  recheckTriggeredAt: z.string().trim().min(1).max(64).optional(),
});
export type ProjectFactRecord = z.infer<typeof ProjectFactRecordSchema>;

export const RecordProjectFactInputSchema = z.object({
  projectId: z.string().trim().min(1).max(160),
  topicKey: z.string().trim().min(1).max(160),
  status: ProjectFactStatusSchema,
  summary: z.string().trim().min(1).max(1000),
  sourceKind: ProjectFactSourceKindSchema.default("ai_inference"),
  sourceThreadId: z.string().trim().max(160).optional(),
  sourceItemId: z.string().trim().max(160).optional(),
  ownerQuoteExcerpt: z.string().max(1000).optional(),
  ownerQuoteAt: z.string().trim().min(1).max(64).optional(),
  decisionIds: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
});
export type RecordProjectFactInput = z.input<typeof RecordProjectFactInputSchema>;

export const RecordProjectFactResultSchema = z.object({
  ok: z.literal(true),
  fact: ProjectFactRecordSchema,
  clearedDecisionIds: z.array(z.string()).default([]),
  clearedNotificationIds: z.array(z.string()).default([]),
});
export type RecordProjectFactResult = z.infer<typeof RecordProjectFactResultSchema>;

export const ProjectFactsDocSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  updatedAt: z.string().min(1),
  facts: z.array(ProjectFactRecordSchema).default([]),
});
export type ProjectFactsDoc = z.infer<typeof ProjectFactsDocSchema>;
