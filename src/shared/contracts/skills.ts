import { z } from "zod";
import { count, id, timestamp } from "../protocol/core";

export const SkillSourceKind = z.enum([
  "agents",
  "claude",
  "codex",
  "gemini",
  "antigravity-builtin",
  "project",
]);
export type SkillSourceKind = z.infer<typeof SkillSourceKind>;

export const SkillSourceEntry = z.object({
  kind: SkillSourceKind,
  label: z.string(),
  path: z.string(),
  projectId: id.optional(),
  projectName: z.string().optional(),
});
export type SkillSourceEntry = z.infer<typeof SkillSourceEntry>;

export const SkillSummary = z.object({
  id: id,
  name: z.string(),
  description: z.string(),
  displayName: z.string().optional(),
  summaryZh: z.string().optional(),
  primarySource: SkillSourceKind,
  primarySourceLabel: z.string(),
  sources: z.array(SkillSourceEntry),
  path: z.string(),
  sizeBytes: count,
  totalDirSizeBytes: count,
  fileCount: count,
  updatedAt: timestamp,
  machineId: id,
  machineName: z.string(),
  projectId: id.optional(),
  projectName: z.string().optional(),
});
export type SkillSummary = z.infer<typeof SkillSummary>;

export const SkillDetail = SkillSummary.extend({
  content: z.string(),
});
export type SkillDetail = z.infer<typeof SkillDetail>;

export const SkillsListPayload = z.object({
  machineId: id,
  machineName: z.string(),
  scannedAt: timestamp,
  items: z.array(SkillSummary),
});
export type SkillsListPayload = z.infer<typeof SkillsListPayload>;
