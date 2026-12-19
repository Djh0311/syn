import { z } from "zod";

const shortText = z.string().min(1).max(256);
const pathText = z.string().min(1).max(1024);
const longText = z.string().max(20_000);
const isoText = z.string().min(1).max(64);

export const CloudProviderKind = z.enum(["simular_box", "instabox", "g4_colab"]);
export type CloudProviderKind = z.infer<typeof CloudProviderKind>;
export const CloudTaskStatus = z.enum(["running", "completed", "failed", "cancelled", "uncertain"]);
export type CloudTaskStatus = z.infer<typeof CloudTaskStatus>;
export const CloudArtifactRole = z.enum(["latest", "previous", "review"]);
export type CloudArtifactRole = z.infer<typeof CloudArtifactRole>;
export const CloudAcceptanceState = z.enum(["pending", "accepted", "rejected"]);
export type CloudAcceptanceState = z.infer<typeof CloudAcceptanceState>;
export const CloudAdoptionState = z.enum(["pending", "adopted", "declined"]);
export type CloudAdoptionState = z.infer<typeof CloudAdoptionState>;

export const CloudArtifactEntry = z.object({
  id: shortText, role: CloudArtifactRole, path: pathText,
  sizeBytes: z.number().int().nonnegative().optional(),
  storage: z.enum(["work_machine", "local"]).default("work_machine"),
  summary: z.string().max(400).optional(), createdAt: isoText,
});
export type CloudArtifactEntry = z.infer<typeof CloudArtifactEntry>;
export const CloudTaskRecord = z.object({
  taskId: shortText, provider: CloudProviderKind, target: shortText, switchedFrom: z.string().nullable().optional(),
  remoteWorkDir: z.string().max(1024).nullable().optional(),
  projectId: shortText, threadId: shortText, status: CloudTaskStatus, remoteJobId: z.string().nullable().optional(),
  clientId: z.string().nullable().optional(), commandSummary: z.string().max(4000), pinTarget: z.boolean().default(false),
  externalTransferApproved: z.literal(true), reclaimed: z.boolean().default(false), reclaimNote: z.string().nullable().optional(),
  artifacts: CloudArtifactEntry.array().default([]), technicalAcceptance: CloudAcceptanceState.default("pending"),
  userAdoption: CloudAdoptionState.default("pending"), error: z.string().nullable().optional(),
  createdAt: isoText, updatedAt: isoText, finishedAt: z.string().nullable().optional(),
});
export type CloudTaskRecord = z.infer<typeof CloudTaskRecord>;
export const CloudComputeTasksQuery = z.object({
  projectId: shortText.optional(), threadId: shortText.optional(), provider: CloudProviderKind.optional(),
  status: CloudTaskStatus.optional(),
});
export type CloudComputeTasksQuery = z.infer<typeof CloudComputeTasksQuery>;
export const CloudComputeTasksResponse = z.object({
  tasks: CloudTaskRecord.array(), reconciledCount: z.number().int().nonnegative(), updatedAt: isoText,
});
export type CloudComputeTasksResponse = z.infer<typeof CloudComputeTasksResponse>;
export const CloudTaskDispatchRequest = z.object({
  taskId: shortText.optional(), provider: CloudProviderKind, target: shortText.optional(),
  fallbackProvider: z.enum(["simular_box", "instabox"]).optional(), fallbackTarget: shortText.optional(),
  pinTarget: z.boolean().optional(), projectId: shortText, threadId: shortText, externalTransferApproved: z.boolean(),
  command: z.string().max(4000).optional(), args: z.array(z.string().max(4000)).max(256).optional(),
  profile: shortText.optional(), prompt: longText.optional(), pool: shortText.optional(),
  pushDir: z.string().max(4096).optional(), remoteWorkDir: z.string().max(4096).optional(),
  pullRemotePath: z.string().max(4096).optional(), pullLocalDir: z.string().max(4096).optional(),
  background: z.boolean().optional(), timeoutSec: z.number().int().min(5).max(600).optional(),
});
export type CloudTaskDispatchRequest = z.infer<typeof CloudTaskDispatchRequest>;
export const CloudTaskDispatchResponse = z.object({
  ok: z.boolean(), task: CloudTaskRecord, stdout: z.string().optional(), stderr: z.string().optional(),
  exitCode: z.number().int().nullable().optional(), summary: z.string(),
});
export type CloudTaskDispatchResponse = z.infer<typeof CloudTaskDispatchResponse>;
export const CloudTaskFinishRequest = z.object({
  taskId: shortText.optional(), action: z.enum(["reconcile", "collect", "cancel", "release", "review"]),
  projectId: shortText.optional(), threadId: shortText.optional(), provider: CloudProviderKind.optional(),
  pullRemotePath: z.string().max(1024).optional(), pullLocalDir: z.string().max(1024).optional(),
  artifactRole: CloudArtifactRole.optional(), artifactSummary: z.string().max(400).optional(),
  technicalAcceptance: CloudAcceptanceState.optional(), userAdoption: CloudAdoptionState.optional(),
});
export type CloudTaskFinishRequest = z.infer<typeof CloudTaskFinishRequest>;
export const CloudTaskFinishResponse = z.object({
  ok: z.boolean(), task: CloudTaskRecord.optional(), tasks: CloudTaskRecord.array().optional(),
  reconciledCount: z.number().int().nonnegative().optional(), summary: z.string(), details: z.unknown().optional(),
});
export type CloudTaskFinishResponse = z.infer<typeof CloudTaskFinishResponse>;
