import { z } from "zod";

/**
 * Pure L0 contract for `02-Topics` full FTS5 recall policy & 30-day zero-citation auto-disable (v0.3.20 D9).
 *
 * Stored in `<dataDir>/modules/memory/kb-recall-metrics.json` (0 new SQLite tables).
 */

export const KbRecallTierSchema = z.enum([
  "personal_note",
  "annotated_clip",
  "external_clip",
]);
export type KbRecallTier = z.infer<typeof KbRecallTierSchema>;

export const KbRecallTriggerSchema = z.enum([
  "morning",
  "opening",
  "video_skill",
  "manual",
]);
export type KbRecallTrigger = z.infer<typeof KbRecallTriggerSchema>;

export const KbProactiveRecallEventSchema = z.object({
  at: z.string().trim().min(1).max(64),
  trigger: z.enum(["morning", "opening", "video_skill"]),
  relPaths: z.array(z.string().trim().min(1).max(512)).max(16),
});
export type KbProactiveRecallEvent = z.infer<typeof KbProactiveRecallEventSchema>;

export const KbArtifactCitationEventSchema = z.object({
  at: z.string().trim().min(1).max(64),
  relPath: z.string().trim().min(1).max(512),
  artifactRef: z.string().trim().min(1).max(320),
});
export type KbArtifactCitationEvent = z.infer<typeof KbArtifactCitationEventSchema>;

export const KbRecallMetricsDocSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  updatedAt: z.string().trim().min(1).max(64),
  activeRecallStartedAt: z.string().trim().min(1).max(64).nullable().default(null),
  lastProactiveClipRecallAt: z.string().trim().min(1).max(64).nullable().default(null),
  lastCitedInArtifactAt: z.string().trim().min(1).max(64).nullable().default(null),
  proactiveRecallCount: z.number().int().nonnegative().default(0),
  artifactCitationCount: z.number().int().nonnegative().default(0),
  autoDisabledAt: z.string().trim().min(1).max(64).nullable().default(null),
  autoDisabledReason: z.string().max(400).nullable().default(null),
  recentRecalls: z.array(KbProactiveRecallEventSchema).max(50).default([]),
  recentCitations: z.array(KbArtifactCitationEventSchema).max(50).default([]),
});
export type KbRecallMetricsDoc = z.infer<typeof KbRecallMetricsDocSchema>;

export const KbRecallStatusViewSchema = z.object({
  proactiveEnabled: z.boolean(),
  autoDisabled: z.boolean(),
  autoDisabledAt: z.string().nullable(),
  autoDisabledReason: z.string().nullable(),
  daysSinceLastCitationOrStart: z.number().nonnegative(),
  autoDisableZeroCitationDays: z.number().int().positive(),
  proactiveRecallCount: z.number().int().nonnegative(),
  artifactCitationCount: z.number().int().nonnegative(),
  includeAllTopicClips: z.boolean(),
  minClipChars: z.number().int().nonnegative(),
  maxClipHits: z.number().int().nonnegative(),
  maxTotalHits: z.number().int().positive(),
});
export type KbRecallStatusView = z.infer<typeof KbRecallStatusViewSchema>;
