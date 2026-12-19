import { z } from "zod";

export const MANUS_DEFAULT_BASE_URL = "https://api.manus.ai/v1";
export const MANUS_LEDGER_MAX_ITEMS = 500;
export const MANUS_LEDGER_MAX_BYTES = 512 * 1024;

export const ManusTaskStatus = z.enum([
  "queued",
  "running",
  "waiting_input",
  "completed",
  "failed",
  "cancelled",
]);
export type ManusTaskStatus = z.infer<typeof ManusTaskStatus>;

export const MANUS_TERMINAL_STATUSES: ReadonlySet<ManusTaskStatus> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

export const ManusSafeTaskId = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, "taskId 格式不合法")
  .refine((id) => !id.includes(".."), "taskId 不允许包含 '..'");

export const ManusArtifact = z.object({
  id: z.string().optional(),
  name: z.string().min(1),
  url: z.string().optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  localPath: z.string().optional(),
});
export type ManusArtifact = z.infer<typeof ManusArtifact>;

export const ManusTaskRecord = z.object({
  taskId: z.string().min(1),
  status: ManusTaskStatus,
  title: z.string().optional(),
  promptSummary: z.string(),
  taskUrl: z.string().optional(),
  model: z.string().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  completedAt: z.string().optional(),
  outputText: z.string().optional(),
  error: z.string().optional(),
  artifacts: z.array(ManusArtifact).default([]),
  downloadDir: z.string().optional(),
  downloadedPaths: z.array(z.string()).optional(),
});
export type ManusTaskRecord = z.infer<typeof ManusTaskRecord>;

export const ManusTaskLedger = z.object({
  version: z.literal(1),
  updatedAt: z.string(),
  items: z.array(ManusTaskRecord.extend({ connectionId: z.string().min(1).optional() })),
  truncatedCount: z.number().int().nonnegative().optional(),
});
export type ManusTaskLedger = z.infer<typeof ManusTaskLedger>;

export const ManusSubmitAttachment = z.object({
  filename: z.string().min(1),
  url: z.string().optional(),
  mimeType: z.string().optional(),
});
export type ManusSubmitAttachment = z.infer<typeof ManusSubmitAttachment>;

export const ManusSubmitInput = z.object({
  prompt: z.string().trim().min(1, "prompt 不能为空"),
  title: z.string().trim().min(1).max(200).optional(),
  taskMode: z.string().trim().min(1).optional(),
  agentProfile: z.string().trim().min(1).optional(),
  locale: z.string().trim().min(1).optional(),
  attachments: z.array(ManusSubmitAttachment).optional(),
});
export type ManusSubmitInput = z.infer<typeof ManusSubmitInput>;

export const ManusSubmitOutput = z.object({
  ok: z.boolean(),
  task: ManusTaskRecord,
  returnTrackingError: z.string().optional(),
});
export type ManusSubmitOutput = z.infer<typeof ManusSubmitOutput>;

export const ManusStatusInput = z.object({
  taskId: ManusSafeTaskId,
  refresh: z.boolean().optional(),
});
export type ManusStatusInput = z.infer<typeof ManusStatusInput>;

export const ManusStatusOutput = z.object({
  ok: z.boolean(),
  task: ManusTaskRecord,
  source: z.enum(["remote", "ledger"]),
});
export type ManusStatusOutput = z.infer<typeof ManusStatusOutput>;

export const ManusReplyInput = z.object({
  taskId: ManusSafeTaskId,
  message: z.string().trim().min(1, "reply message 不能为空"),
});
export type ManusReplyInput = z.infer<typeof ManusReplyInput>;

export const ManusReplyOutput = z.object({
  ok: z.boolean(),
  task: ManusTaskRecord,
});
export type ManusReplyOutput = z.infer<typeof ManusReplyOutput>;

export const ManusDownloadInput = z.object({
  taskId: ManusSafeTaskId,
  targetDir: z.string().trim().min(1).optional(),
  overwrite: z.boolean().optional(),
});
export type ManusDownloadInput = z.infer<typeof ManusDownloadInput>;

export const ManusDownloadedFile = z.object({
  name: z.string().min(1),
  path: z.string().min(1),
  sizeBytes: z.number().nonnegative(),
});
export type ManusDownloadedFile = z.infer<typeof ManusDownloadedFile>;

export const ManusDownloadOutput = z.object({
  ok: z.boolean(),
  taskId: z.string().min(1),
  targetDir: z.string().min(1),
  files: z.array(ManusDownloadedFile),
  task: ManusTaskRecord,
});
export type ManusDownloadOutput = z.infer<typeof ManusDownloadOutput>;

/** Public config status: strictly forbids plaintext apiKey exposure. */
export const ManusConfigStatus = z.object({
  configured: z.boolean(),
  keyHint: z.string().optional(),
  baseUrl: z.string().min(1),
  updatedAt: z.string().optional(),
  lastTestedAt: z.string().optional(),
  lastTestOk: z.boolean().optional(),
});
export type ManusConfigStatus = z.infer<typeof ManusConfigStatus>;

export const ManusConfigSetInput = z.object({
  apiKey: z.string().optional(),
  clearKey: z.boolean().optional(),
  baseUrl: z.string().trim().min(1).optional(),
});
export type ManusConfigSetInput = z.infer<typeof ManusConfigSetInput>;

export const ManusConfigTestOutput = z.object({
  ok: z.boolean(),
  message: z.string(),
  latencyMs: z.number().nonnegative().optional(),
  status: ManusConfigStatus,
});
export type ManusConfigTestOutput = z.infer<typeof ManusConfigTestOutput>;

export const ManusTasksListInput = z.object({
  limit: z.number().int().positive().max(MANUS_LEDGER_MAX_ITEMS).optional(),
  status: ManusTaskStatus.optional(),
});
export type ManusTasksListInput = z.infer<typeof ManusTasksListInput>;

export const ManusTasksListOutput = z.object({
  ok: z.boolean(),
  tasks: z.array(ManusTaskRecord),
  total: z.number().int().nonnegative(),
  truncatedCount: z.number().int().nonnegative(),
  updatedAt: z.string(),
});
export type ManusTasksListOutput = z.infer<typeof ManusTasksListOutput>;
