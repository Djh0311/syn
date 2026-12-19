import { z } from "zod";

export const ProjectVerifyCommandKindSchema = z.enum(["check", "test"]);
export type ProjectVerifyCommandKind = z.infer<typeof ProjectVerifyCommandKindSchema>;

export const ProjectVerifyCommandScopeSchema = z.enum(["full", "partial"]);
export type ProjectVerifyCommandScope = z.infer<typeof ProjectVerifyCommandScopeSchema>;

export const ProjectVerifyCommandSchema = z.object({
  commandId: z.string().min(1),
  name: z.string().min(1).max(48),
  kind: ProjectVerifyCommandKindSchema,
  scope: ProjectVerifyCommandScopeSchema.default("partial"),
  command: z.string().min(1),
  timeoutMs: z.int().positive().max(600_000).nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectVerifyCommand = z.infer<typeof ProjectVerifyCommandSchema>;

export const UpsertProjectVerifyCommandRequestSchema = z.object({
  commandId: z.string().trim().min(1).max(64).optional(),
  name: z.string().trim().min(1).max(48),
  kind: ProjectVerifyCommandKindSchema,
  scope: ProjectVerifyCommandScopeSchema.default("partial"),
  command: z.string().trim().min(1).max(2000),
  timeoutMs: z.int().positive().max(600_000).nullable().optional(),
});
export type UpsertProjectVerifyCommandRequest = z.infer<typeof UpsertProjectVerifyCommandRequestSchema>;
export type UpsertProjectVerifyCommandInput = z.input<typeof UpsertProjectVerifyCommandRequestSchema>;

export const ProjectVerifyZeroGuardSchema = z.enum(["ok", "zero_tests_blocked", "not_applicable"]);
export type ProjectVerifyZeroGuard = z.infer<typeof ProjectVerifyZeroGuardSchema>;

export const ProjectVerifyRunStatusSchema = z.enum([
  "pass",
  "fail",
  "zero_tests_fail",
  "incomplete_evidence",
  "error",
]);
export type ProjectVerifyRunStatus = z.infer<typeof ProjectVerifyRunStatusSchema>;

export const ProjectVerifyRunRecordSchema = z.object({
  runId: z.string(),
  runRequestId: z.string().nullable().optional(),
  commandId: z.string(),
  name: z.string(),
  kind: ProjectVerifyCommandKindSchema,
  scope: ProjectVerifyCommandScopeSchema.optional(),
  command: z.string(),
  gitHead: z.string().nullable(),
  worktreeFingerprint: z.string().nullable(),
  ranAt: z.string(),
  durationMs: z.number().nonnegative(),
  exitCode: z.int(),
  testCount: z.int().nonnegative().nullable(),
  passedCount: z.int().nonnegative().nullable().optional(),
  failedCount: z.int().nonnegative().nullable().optional(),
  skippedCount: z.int().nonnegative().nullable(),
  zeroTestGuard: ProjectVerifyZeroGuardSchema,
  status: ProjectVerifyRunStatusSchema,
  staleAfterCodeEdit: z.boolean(),
  evidenceComplete: z.boolean().optional(),
  mutatedDuringRun: z.boolean().optional(),
  logRelPath: z.string().nullable().optional(),
});
export type ProjectVerifyRunRecord = z.infer<typeof ProjectVerifyRunRecordSchema>;

export const ActiveProjectVerifyRunSchema = z.object({
  runId: z.string(),
  runRequestId: z.string().nullable().optional(),
  commandId: z.string(),
  name: z.string(),
  kind: ProjectVerifyCommandKindSchema,
  commandDigest: z.string(),
  startedAt: z.string(),
});
export type ActiveProjectVerifyRun = z.infer<typeof ActiveProjectVerifyRunSchema>;

export const ProjectVerifyOverallStatusSchema = z.enum([
  "unconfigured",
  "never_run",
  "running",
  "fail",
  "zero_tests_fail",
  "incomplete_evidence",
  "partial_missing",
  "partial_scope",
  "checks_only",
  "stale",
  "pass",
]);
export type ProjectVerifyOverallStatus = z.infer<typeof ProjectVerifyOverallStatusSchema>;

export const ProjectVerifySummarySchema = z.object({
  overallStatus: ProjectVerifyOverallStatusSchema,
  statusLabel: z.string(),
  totalCommands: z.int().nonnegative(),
  fullGateCommands: z.int().nonnegative(),
  passedCommands: z.int().nonnegative(),
  failedCommands: z.int().nonnegative(),
  staleCommands: z.int().nonnegative(),
  missingCommands: z.int().nonnegative(),
  latestRanAt: z.string().nullable(),
  totalPassedTests: z.int().nonnegative().nullable(),
  totalFailedTests: z.int().nonnegative().nullable(),
  totalSkippedTests: z.int().nonnegative().nullable(),
  staleAfterCodeEdit: z.boolean(),
  gaps: z.array(z.string()),
});
export type ProjectVerifySummary = z.infer<typeof ProjectVerifySummarySchema>;

export const ProjectHarnessVerifyStateSchema = z.object({
  projectId: z.string(),
  currentGitHead: z.string().nullable(),
  currentWorktreeFingerprint: z.string().nullable(),
  fingerprintAvailable: z.boolean(),
  commands: z.array(ProjectVerifyCommandSchema),
  latestRunsByCommandId: z.record(z.string(), ProjectVerifyRunRecordSchema.nullable()),
  recentRuns: z.array(ProjectVerifyRunRecordSchema),
  activeRuns: z.array(ActiveProjectVerifyRunSchema),
  summary: ProjectVerifySummarySchema,
});
export type ProjectHarnessVerifyState = z.infer<typeof ProjectHarnessVerifyStateSchema>;

export const RunProjectVerifyRequestSchema = z.object({
  commandId: z.string().min(1),
  runRequestId: z.string().min(1).max(128).optional(),
});
export type RunProjectVerifyRequest = z.infer<typeof RunProjectVerifyRequestSchema>;

export const RunProjectVerifyResponseSchema = z.object({
  deduplicated: z.boolean(),
  inProgress: z.boolean().optional(),
  run: ProjectVerifyRunRecordSchema.nullable(),
  activeRun: ActiveProjectVerifyRunSchema.nullable().optional(),
  state: ProjectHarnessVerifyStateSchema,
});
export type RunProjectVerifyResponse = z.infer<typeof RunProjectVerifyResponseSchema>;

export const ProjectVerifyLogResponseSchema = z.object({
  runId: z.string(),
  commandId: z.string(),
  content: z.string(),
  truncated: z.boolean(),
});
export type ProjectVerifyLogResponse = z.infer<typeof ProjectVerifyLogResponseSchema>;

export const HarnessTemplateItemSchema = z.object({
  itemKey: z.string().min(1),
  relPath: z.string().min(1),
  kind: z.enum(["file", "dir"]),
  label: z.string().min(1),
  summary: z.string(),
  guidance: z.string().optional(),
  skeletonContent: z.string().optional(),
});
export type HarnessTemplateItem = z.infer<typeof HarnessTemplateItemSchema>;

export const HarnessTemplateVersionSchema = z.object({
  version: z.string().min(1),
  label: z.string().min(1),
  isLatest: z.boolean().optional(),
  items: z.array(HarnessTemplateItemSchema),
  notes: z.string().optional(),
});
export type HarnessTemplateVersion = z.infer<typeof HarnessTemplateVersionSchema>;

export const HarnessTemplateSchema = z.object({
  templateId: z.string().min(1),
  name: z.string().min(1).max(80),
  description: z.string(),
  source: z.enum(["builtin", "cloned"]),
  sourceProjectId: z.string().nullable().optional(),
  sourceProjectName: z.string().nullable().optional(),
  latestVersion: z.string().min(1),
  versions: z.array(HarnessTemplateVersionSchema).min(1),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type HarnessTemplate = z.infer<typeof HarnessTemplateSchema>;

export const CloneHarnessTemplateRequestSchema = z.object({
  sourceProjectId: z.string().trim().min(1),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(400).optional(),
});
export type CloneHarnessTemplateRequest = z.infer<typeof CloneHarnessTemplateRequestSchema>;

export const HarnessRecognitionStateSchema = z.enum([
  "bound",
  "unbound_detected",
  "partial_missing",
  "unused",
]);
export type HarnessRecognitionState = z.infer<typeof HarnessRecognitionStateSchema>;

export const ProjectHarnessTemplateAlignmentSchema = z.object({
  projectId: z.string(),
  projectName: z.string().optional(),
  templateId: z.string().nullable(),
  templateName: z.string().nullable().optional(),
  installedVersion: z.string().nullable(),
  latestVersion: z.string().nullable(),
  status: z.enum(["uninstalled", "aligned", "updatable", "missing_items"]),
  statusLabel: z.string(),
  existingRelPaths: z.array(z.string()),
  missingRelPaths: z.array(z.string()),
  appliedAt: z.string().nullable().optional(),
  recognitionState: HarnessRecognitionStateSchema.optional(),
  detectedFiles: z.array(z.string()).optional(),
  candidateTemplateIds: z.array(z.string()).optional(),
  hasReadablePlan: z.boolean().optional(),
});
export type ProjectHarnessTemplateAlignment = z.infer<typeof ProjectHarnessTemplateAlignmentSchema>;

export const PreviewHarnessTemplateDiffRequestSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  templateId: z.string().trim().min(1),
  version: z.string().trim().min(1).optional(),
});
export type PreviewHarnessTemplateDiffRequest = z.infer<typeof PreviewHarnessTemplateDiffRequestSchema>;

export const HarnessTemplateDiffPreviewSchema = z.object({
  projectId: z.string().nullable().optional(),
  templateId: z.string(),
  templateName: z.string(),
  version: z.string(),
  alreadyAligned: z.boolean(),
  add: z.array(HarnessTemplateItemSchema),
  keep: z.array(HarnessTemplateItemSchema),
  extra: z.array(HarnessTemplateItemSchema),
});
export type HarnessTemplateDiffPreview = z.infer<typeof HarnessTemplateDiffPreviewSchema>;

export const ApplyHarnessTemplateRequestSchema = z.object({
  templateId: z.string().trim().min(1),
  version: z.string().trim().min(1).optional(),
  confirmAddOnly: z.literal(true),
  expectedCreateRelPaths: z.array(z.string()),
});
export type ApplyHarnessTemplateRequest = z.infer<typeof ApplyHarnessTemplateRequestSchema>;

export const ApplyHarnessTemplateResponseSchema = z.object({
  applied: z.boolean(),
  createdRelPaths: z.array(z.string()),
  keptRelPaths: z.array(z.string()),
  alignment: ProjectHarnessTemplateAlignmentSchema,
  diff: HarnessTemplateDiffPreviewSchema,
});
export type ApplyHarnessTemplateResponse = z.infer<typeof ApplyHarnessTemplateResponseSchema>;

export const InspectHarnessDirRequestSchema = z.object({
  cwd: z.string().min(1),
  templateId: z.string().min(1).optional(),
  version: z.string().min(1).optional(),
});
export type InspectHarnessDirRequest = z.infer<typeof InspectHarnessDirRequestSchema>;

export const InspectHarnessDirResponseSchema = z.object({
  cwd: z.string(),
  recognitionState: HarnessRecognitionStateSchema,
  detectedFiles: z.array(z.string()),
  hasReadablePlan: z.boolean(),
  candidateTemplateIds: z.array(z.string()),
  existingBinding: ProjectHarnessTemplateAlignmentSchema.nullish(),
  preview: HarnessTemplateDiffPreviewSchema.nullish(),
});
export type InspectHarnessDirResponse = z.infer<typeof InspectHarnessDirResponseSchema>;

export const BindHarnessTemplateRequestSchema = z.object({
  templateId: z.string().min(1),
  version: z.string().min(1).optional(),
});
export type BindHarnessTemplateRequest = z.infer<typeof BindHarnessTemplateRequestSchema>;

export const BindHarnessTemplateResponseSchema = z.object({
  projectId: z.string(),
  alignment: ProjectHarnessTemplateAlignmentSchema,
});
export type BindHarnessTemplateResponse = z.infer<typeof BindHarnessTemplateResponseSchema>;
