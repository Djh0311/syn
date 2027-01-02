import { z } from "zod";
import { AssistantContentBlock } from "../contentBlocks";
import { RunToolRequest, ToolActionSchema, ToolExecutionSummary } from "./toolboxSchema";
export {
  ToolParamType,
  ToolParamSpec,
  ToolActionSpec,
  ToolActionSchema,
  RunToolRequest,
  ToolExecutionSummary,
} from "./toolboxSchema";
import { PendingQuestionCardSchema, QuestionCardUpdatedWsEventSchema } from "../contracts/questionCard";
import { RoomLedgerTagSchema, RoomStreamWsEventSchema, RoomUpdatedWsEventSchema } from "../contracts/rooms";
import { ErrorEnvelope } from "../errorEnvelope";
import {
  AcpEntryDescriptor,
  BackgroundWaitSummary,
  count,
  creationSource,
  CreateThreadRequest,
  cursor,
  EXTERNAL_FORBIDDEN_CREATED_BY,
  HandoffMeta,
  id,
  KbSyncPublishResult,
  MachineDescriptor,
  MessageSourceOrigin,
  OpeningDocsSelection,
  originKind,
  PermissionMode,
  ProjectRecord,
  SafeSettings,
  ThreadContextUsageState,
  ThreadRuntimeInfo,
  timestamp,
  UserOriginSummary,
  WorkflowItem,
  workflowIds,
  WorktreeMeta,
} from "./core";
import { AutoResumePlan, RouteAttribution, TurnUsageRecord } from "./gateway";
import { AuditRecord, GavelTicket, ModuleState, NotificationDelivery } from "./governance";

export const KnownThreadStatus = z.enum(["idle", "running", "waiting_approval", "load_error", "error"]);
export type KnownThreadStatus = z.infer<typeof KnownThreadStatus>;
/**
 * Forward-compatible thread status parser: degrades unrecognized future status strings
 * (e.g. v0.3.9+ workflow states) to non-operable `"load_error"` rather than crashing
 * snapshot loading or silently downgrading to executable `"idle"`.
 */
export const ThreadStatus = z.preprocess(
  (val) => {
    if (typeof val !== "string") return val;
    const known = KnownThreadStatus.safeParse(val);
    if (known.success) return known.data;
    const trimmed = val.trim();
    return trimmed.length > 0 && trimmed.length <= 64 ? "load_error" : val;
  },
  KnownThreadStatus,
);

export const ThreadRecord = CreateThreadRequest.omit({ bootstrapContext: true, workflowIds: true, openingDocs: true }).extend({
  lastRouteAttribution: RouteAttribution.optional(), autoResume: AutoResumePlan.nullish(),
  effectivePermissionMode: PermissionMode.optional(),
  waitingQuestion: z.boolean().optional(),
  originKind: originKind.default("user"),
  originId: id.nullish(),
  botId: id.nullish(),
  previousThreadId: id.nullish(),
  parentThreadId: id.nullish(),
  queuedCount: count.default(0),
  threadId: id,
  title: id,
  status: ThreadStatus,
  archived: z.boolean(),
  rolloverRetired: z.boolean().optional(),
  archiveBatchId: id.nullish().optional(),
  bindingEpoch: z.string().nullish().optional(),
  acpSessionId: id.nullish(),
  loadErrorCode: z.union([z.number(), z.string()]).nullish(),
  loadErrorMessage: z.string().nullish(),
  errorMessage: z.string().nullish(),
  usageUsed: count.nullish(),
  usageSize: count.nullish(),
  lastActivityAt: timestamp,
  createdAt: timestamp,
  updatedAt: timestamp,
  runStartedAt: timestamp.nullish().optional(), streamingOutput: z.boolean().optional(), backgroundWaiting: z.boolean().optional(),
  backgroundWait: BackgroundWaitSummary.optional(),
  contextUsage: ThreadContextUsageState.optional(),
});

export const ConversationThreadRecord = ThreadRecord.extend({
  disabledMcpNames: z.array(id).optional(),
  handoffMeta: HandoffMeta.optional(),
  worktree: WorktreeMeta.optional(),
  pinned: z.boolean().optional(),
  pinnedAt: timestamp.nullish(),
  favorited: z.boolean().optional(),
  favoritedAt: timestamp.nullish(),
});
export type ConversationThreadRecord = z.infer<typeof ConversationThreadRecord>;
export const SetThreadConfigOptionResponse = z.object({
  runtime: ThreadRuntimeInfo,
  thread: ConversationThreadRecord,
});
export type SetThreadConfigOptionResponse = z.infer<typeof SetThreadConfigOptionResponse>;
export const ApprovalOption = z.object({
  optionId: id,
  name: id,
  kind: id,
});

export const PendingApproval = z.object({
  approvalId: id,
  threadId: id,
  title: id,
  kind: id,
  rawInput: z.json(),
  options: z.array(ApprovalOption),
  createdAt: timestamp,
});

const item = z.object({
  itemId: id,
  threadId: id,
  createdAt: timestamp,
});

const toolCall = item.extend({
  type: z.literal("tool_call"),
  toolCallId: id,
  title: id,
  status: id,
  rawInput: z.json().optional(),
  rawOutput: z.json().optional(),
});

export { MessageSourceOrigin, UserOriginKind, UserOriginReliability, UserOriginSummary } from "./core";
export const MessageAttachments = z.array(z.object({
  relPath: id.max(1024),
  name: id.max(255).optional(),
  mimeType: id.max(128).optional(),
  sizeBytes: count.optional(),
  sourceOrigin: MessageSourceOrigin.optional(),
})).max(20).optional();
export const RetryLineage = z.object({
  itemId: id.max(128).optional(),
  callId: id.max(128).optional(),
  turnId: id.max(128).optional(),
});
export type RetryLineage = z.infer<typeof RetryLineage>;
export const TranscriptItem = z.discriminatedUnion("type", [
  item.extend({
    type: z.literal("user"),
    attachments: MessageAttachments,
    referencedThreads: z
      .array(z.object({ threadId: id, title: z.string(), projectId: id.optional() }))
      .optional(),
    workflows: z.array(WorkflowItem.pick({ id: true, title: true })).optional(),
    text: z.string(),
    userTextAuthoritative: z.boolean().optional(),
    hidden: z.boolean().optional(),
    retryOf: RetryLineage.optional(),
    creationSource: creationSource.optional(),
    createdBy: z.string().optional(),
    sourceOrigin: MessageSourceOrigin.optional(),
    userOrigin: UserOriginSummary.optional(),
  }),
  item.extend({
    type: z.literal("assistant"), routeAttribution: RouteAttribution.optional(), turnUsage: TurnUsageRecord.optional(),
    text: z.string(),
    contentBlocks: z.array(AssistantContentBlock).optional(),
    durationMs: count.optional(),
    status: z.enum(["streaming", "completed", "cancelled", "error"]).optional(),
    sourceOrigin: MessageSourceOrigin.optional(),
  }),
  item.extend({ type: z.literal("thought"), text: z.string() }),
  toolCall,
  item.extend({
    type: z.literal("approval"),
    approval: PendingApproval,
    optionId: id.nullish(),
    cancelled: z.boolean().optional(),
    decidedBy: z.enum(["user", "mode", "system"]).optional(),
    decidedPermissionMode: PermissionMode.optional(),
    cancelledBy: z.enum(["user", "system"]).optional(),
  }),
  item.extend({ type: z.literal("system_error"), message: z.string(), errorEnvelope: ErrorEnvelope.optional() }),
  item.extend({
    type: z.literal("subagent_notice"),
    subagentThreadId: id,
    subagentTitle: z.string(),
    previewText: z.string().optional(),
  }),
]);

export const TouchedFile = z.object({
  runId: id.optional(),
  threadId: id,
  relPath: id,
  action: id,
  updatedAt: timestamp,
});

export const FilePreviewResponse = z.object({
  relPath: id,
  kind: z.enum(["markdown", "text", "image", "pdf", "video", "binary"]),
  mimeType: id,
  sizeBytes: count,
  truncated: z.boolean(),
  contentText: z.string().optional(),
  downloadUrl: id.optional(),
});

export const ProjectFileEntry = z.object({
  name: id,
  relPath: id,
  isDir: z.boolean(),
  sizeBytes: count.optional(),
  mtimeMs: z.number().optional(),
});

export const ProjectFilesResponse = z.object({
  dir: z.string(),
  entries: z.array(ProjectFileEntry),
});

export const KernelHealth = z.object({
  readOnlyMode: z.boolean().optional(),
  upgradeStateError: z.boolean().optional(),
  activeVersion: id.nullish(),
  dbSchemaVersion: count.optional(),
  pid: z.int().positive().optional(),
  entrySha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  entryPath: z.string().min(1).optional(),
  launcher: z.enum(["desktop", "service", "cli", "unknown"]).optional(),
  version: id.optional(),
  ok: z.boolean(),
  machine: MachineDescriptor,
  ...cursor,
  uptimeMs: count,
  protocolVersion: z.literal(1),
});

const terminalSize = {
  cols: z.int().min(10).max(500),
  rows: z.int().min(4).max(200),
};
export const TerminalResizeRequest = z.object(terminalSize);
export const CreateTerminalRequest = TerminalResizeRequest.partial().extend({ projectId: id, title: id.optional(), threadId: id.optional() });
export const TerminalDescriptor = z.object({
  threadId: id.optional(), worktreeBranch: id.optional(),
  terminalId: id, projectId: id, cwd: id, shell: id, title: id,
  cols: z.int().positive(), rows: z.int().positive(), status: z.enum(["running", "exited"]),
  exitCode: z.int().nullish(), createdAt: timestamp, lastActivityAt: timestamp,
});
export const TerminalInputRequest = z.object({ data: z.string().min(1).max(65536) });
export const TerminalOutputResponse = z.object({
  cursor: count.optional(), startByte: count.optional(), endByte: count.optional(), reset: z.boolean().optional(),
  seq: count.optional(), epoch: id.optional(), terminal: TerminalDescriptor, output: z.string(), totalBytes: count, truncated: z.boolean(),
});

export const CreateScheduleRequest = z.object({
  projectId: id, name: id, cron: id, prompt: id, entryId: id, modelId: id.nullish(),
  enabled: z.boolean().optional(), autoArchiveOnSuccess: z.boolean().optional(),
});
export const UpdateScheduleRequest = CreateScheduleRequest.partial();
export const ScheduleRecord = CreateScheduleRequest.extend({
  scheduleId: id, cronText: z.string().default(""), enabled: z.boolean(), autoArchiveOnSuccess: z.boolean(),
  pausedByBatch: id.nullish().optional(),
  scheduleRev: count.optional(),
  lastRunAt: timestamp.nullish(), lastRunSlot: z.string().nullish(), lastThreadId: id.nullish(),
  lastOutcome: z.enum(["ok", "error", "cancelled"]).nullish(), createdAt: timestamp, updatedAt: timestamp,
});

export const CreateToolRequest = z.object({
  name: id, purpose: z.string().optional(), kind: z.enum(["daemon", "oneshot"]), command: id,
  cwd: id, projectId: id.nullish(), originKey: z.string().min(1).max(240).nullish(),
  aliases: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
  actionSchema: ToolActionSchema.nullish(),
  sharedFactId: z.string().trim().min(1).max(64).nullish(),
});
export const UpdateToolRequest = CreateToolRequest.partial();
export const SharedToolFactSyncReceipt = z.object({
  synced: z.boolean(),
  factId: z.string().optional(),
  revision: z.number().int().optional(),
  reason: z.string().optional(),
});
export type SharedToolFactSyncReceipt = z.infer<typeof SharedToolFactSyncReceipt>;

export const ToolRecord = CreateToolRequest.extend({
  toolId: id, purpose: z.string().default(""), status: z.enum(["running", "stopped", "error"]),
  lastRunAt: timestamp.nullish(), lastDurationMs: count.nullish(), lastExitCode: z.int().nullish(),
  errorMessage: z.string().nullish(), createdAt: timestamp, updatedAt: timestamp,
  execution: ToolExecutionSummary.optional(),
  sharedFactSync: SharedToolFactSyncReceipt.optional(),
});
export const ToolLogsResponse = z.object({ seq: count.optional(), epoch: id.optional(), tool: ToolRecord, lines: z.array(z.string()), truncated: z.boolean() });

const ratio = z.number().min(0.1).max(0.95);
const botSettings = z.object({
  enabled: z.boolean().optional(),
  name: id, mode: z.enum(["persistent", "oneshot"]), entryId: id, modelId: id.nullish(),
  effort: z.string().nullable().optional(),
  allowedCommands: z.array(z.string()).default([]), maxNativeCompacts: z.int().min(0).max(2), compactTriggerRatio: ratio,
  postCompactRolloverRatio: ratio, fallbackRolloverRatio: ratio,
  projectId: id.nullish().optional(),
  useWorktree: z.boolean().optional(),
  worktreeBaseBranch: id.nullish().optional(),
});
const botPatchSettings = z.object({
  ...botSettings.shape,
  allowedCommands: z.array(z.string()).optional(),
  archived: z.boolean().optional(),
});
const botRecordSettings = z.object({
  ...botSettings.shape,
  allowedCommands: z.array(z.string()).optional().transform(value => value ?? []),
});
export const UpdateBotRequest = botPatchSettings.partial().strict().refine(
  patch => Object.values(patch).some(value => value !== undefined), "请提供要修改的助手设置",
);
export const CreateBotRequest = botSettings.partial().required({ name: true, mode: true, entryId: true })
  .extend({ recipeContent: z.string().optional() });
export const BotRecord = botRecordSettings.extend({
  supportsMessagePermission: z.boolean().optional(),
  supportsMessageSteer: z.boolean().optional(),
  isProjectAssistant: z.boolean().optional(),
  isProtected: z.boolean().optional(),
  parentBotId: id.nullish().optional(),
  bindingEpoch: z.string().nullish().optional(),
  archived: z.boolean().optional(),
  archiveBatchId: id.nullish().optional(),
  suspendedThreadId: id.nullish().optional(),
  botId: id, recipeFile: id, activeThreadId: id.nullish(), previousThreadId: id.nullish(),
  nativeCompactCount: count, lastRatio: z.number().min(0).max(2).nullish(),
  lastUsed: count.nullish(), lastSize: count.nullish(), status: z.enum(["idle", "running", "maintaining", "error"]),
  lastError: z.string().nullish(), createdAt: timestamp, updatedAt: timestamp,
});
export const BotRecipeResponse = z.object({ bot: BotRecord, content: z.string(), handoffContent: z.string().nullish() });
export const BotMessageDeliveryMode = z.enum(["auto", "queue", "steer"]);
export const SendBotMessageRequest = z.object({
  permissionMode: PermissionMode.optional(),
  requestId: z.uuid(),
  text: z.string(),
  attachments: MessageAttachments,
  effort: z.string().nullable().optional(),
  creationSource: creationSource.optional(),
  createdBy: z.string().optional(),
  workflowIds: z.array(z.string()).optional(),
  openingDocs: OpeningDocsSelection.optional(),
  referencedThreadIds: z.array(z.string()).optional(),
  docRef: z.object({ relPath: id, title: z.string().optional(), nodeId: id.optional() }).optional(),
  delivery: BotMessageDeliveryMode.optional(),
  expectedThreadId: id.optional(),
  retryOf: RetryLineage.optional(),
  entryId: id.optional(),
  modelId: id.nullable().optional(),
  requireFreshSession: z.boolean().optional(),
}).refine(req => !!req.text.length || !!req.attachments?.length, "消息需要正文或附件");
export const SendBotMessageResponse = z.object({
  bot: BotRecord,
  thread: ThreadRecord,
  runId: id,
  queued: z.boolean(),
  steered: z.boolean().optional(),
  deduplicated: z.boolean(),
  discardedOnFailure: z.boolean().optional(),
  activeThreadId: id.nullish(),
});

const notificationLevel = z.enum(["info", "warn", "error"]);
export const CreateNotificationRequest = z.object({
  title: id, message: z.string(), level: notificationLevel.optional(), dedupKey: z.string().optional(),
  projectId: id.optional(), threadId: id.optional(),
});
export const NotificationRecord = CreateNotificationRequest.extend({
  notificationId: id, level: notificationLevel, dedupKey: z.string().nullish(), projectId: id.nullish(),
  threadId: id.nullish(), resolved: z.boolean(), createdAt: timestamp, updatedAt: timestamp,
});
export const ModuleCommandDescriptor = z.object({
  moduleId: id, commandId: id, title: id, description: z.string(), inputHint: z.string().optional(),
});
export const InvokeCommandRequest = z.object({ commandId: id, input: z.record(z.string(), z.unknown()).optional() });
export const WaitThreadRequest = z.object({ threadIds: z.array(id).min(1).max(20), timeoutMs: z.int().min(100).max(120000).optional() });
export const WaitThreadResponse = z.object({ timedOut: z.boolean(), threads: z.array(ThreadRecord) });
export const OpenFilePreviewRequest = z.object({ projectId: id, relPath: id, threadId: id.optional() });

export const DiscoveredToolCandidate = z.object({
  category: id.optional(), candidateId: id, name: id, purpose: z.string(), kind: z.enum(["daemon", "oneshot"]),
  command: id, cwd: id, source: z.enum(["kb", "local_bin"]), sourceDetail: z.string(), alreadyRegistered: z.boolean(),
});
export type DiscoveredToolCandidate = z.infer<typeof DiscoveredToolCandidate>;
export const DirectoryListingResponse = z.object({
  path: id,
  parent: id.nullable(),
  home: id,
  workspace: id.nullable(),
  entries: z.array(z.object({ name: id, path: id })),
});
export type DirectoryListingResponse = z.infer<typeof DirectoryListingResponse>;

export const KernelSnapshot = z.object({
  stale: z.boolean().optional(),
  settings: SafeSettings.optional(),
  threadRuntimeByThread: z.record(id, ThreadRuntimeInfo).optional(),
  modules: ModuleState.array().optional(),
  pendingGavels: GavelTicket.array().optional(),
  version: id.optional(),
  machine: MachineDescriptor,
  ...cursor,
  entries: z.array(AcpEntryDescriptor),
  projects: z.array(ProjectRecord),
  threads: z.array(ConversationThreadRecord),
  terminals: z.array(TerminalDescriptor).default([]),
  schedules: z.array(ScheduleRecord).default([]),
  tools: z.array(ToolRecord).default([]),
  bots: z.array(BotRecord).default([]),
  workflows: z.array(WorkflowItem).optional(),
  notifications: z.array(NotificationRecord).default([]),
  commands: z.array(ModuleCommandDescriptor).default([]),
  pendingApprovals: z.array(PendingApproval),
  touchedFilesByThread: z.record(id, z.array(TouchedFile)),
});

export const UploadAttachmentRequest = z.object({
  threadId: id.optional(),
  fileName: z.string(), mimeType: z.string().optional(), contentBase64: z.base64(),
});
export type UploadAttachmentRequest = z.infer<typeof UploadAttachmentRequest>;
export const UploadAttachmentResponse = z.object({
  relPath: z.string(), sizeBytes: z.number().int().nonnegative(), mimeType: z.string(),
});
export type UploadAttachmentResponse = z.infer<typeof UploadAttachmentResponse>;
export const QueuedMessage = z.object({
  attachments: MessageAttachments,
  requestId: id,
  runId: id,
  text: z.string(),
  userTextAuthoritative: z.boolean().optional(),
  createdBy: z.string().max(128).optional(),
  workflowIds: z.array(id),
  referencedThreadIds: z.array(id),
  retryOf: RetryLineage.optional(),
});
export type QueuedMessage = z.infer<typeof QueuedMessage>;
export const QueueMutation = z.discriminatedUnion("op", [
  z.object({ op: z.literal("edit"), requestId: id, text: z.string() }),
  z.object({ op: z.literal("reorder"), requestIds: z.array(id) }),
  z.object({ op: z.literal("remove"), requestId: id }),
  z.object({ op: z.literal("steer"), requestId: id }),
]);
export type QueueMutation = z.infer<typeof QueueMutation>;
export const UserPromptSummary = z.object({
  itemId: id,
  text: z.string(),
  createdAt: timestamp,
  truncated: z.boolean().optional(),
  totalChars: z.number().int().nonnegative().optional(),
});
export type UserPromptSummary = z.infer<typeof UserPromptSummary>;
export const ThreadDetail = z.object({
  hasMoreBefore: z.boolean().optional(),
  totalItems: z.number().int().nonnegative().optional(),
  oldestItemId: id.optional(),
  prefixDigest: z.string().max(64).optional(),
  anchorPresent: z.boolean().optional(),
  userPrompts: z.array(UserPromptSummary).optional(),
  queuedMessages: QueuedMessage.array().optional(),
  runtime: ThreadRuntimeInfo.optional(),
  epoch: z.string(),
  seq: z.number().int().nonnegative(),
  thread: ConversationThreadRecord,
  items: z.array(TranscriptItem),
  relayedItems: z.array(TranscriptItem).optional(),
  pendingApprovals: z.array(PendingApproval),
  pendingQuestion: PendingQuestionCardSchema.nullable().optional(),
  touchedFiles: z.array(TouchedFile),
  fastTail: z.boolean().optional(),
});

const delta = { threadId: id, itemId: id, delta: z.string() };

export const UnknownWsEventPayload = z.object({
  type: z.literal("unknown-event"),
  originalType: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const KnownWsEventPayloadUnion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thread-runtime-updated"), threadId: id, runtime: ThreadRuntimeInfo }),
  z.object({ type: z.literal("mcp-updated"), version: z.number() }),
  z.object({ type: z.literal("settings-updated"), settings: SafeSettings }),
  z.object({ type: z.literal("notification-delivery"), delivery: NotificationDelivery }),
  z.object({ type: z.literal("gavel-requested"), ticket: GavelTicket }),
  z.object({ type: z.literal("gavel-resolved"), ticket: GavelTicket }),
  z.object({ type: z.literal("audit-recorded"), record: AuditRecord }),
  z.object({ type: z.literal("trash-updated"), trashId: z.string().optional() }),
  z.object({ type: z.literal("memory-updated"), reason: id, updatedAt: timestamp, kbSync: KbSyncPublishResult.optional() }),
  z.object({ type: z.literal("overview-updated"), reason: id, updatedAt: timestamp, kbSync: KbSyncPublishResult.optional() }),
  z.object({ type: z.literal("terminal-updated"), terminal: TerminalDescriptor }),
  z.object({ type: z.literal("terminal-deleted"), terminalId: id }),
  z.object({ type: z.literal("schedule-updated"), schedule: ScheduleRecord }),
  z.object({ type: z.literal("schedule-deleted"), scheduleId: id }),
  z.object({ type: z.literal("tool-updated"), tool: ToolRecord }),
  z.object({ type: z.literal("tool-deleted"), toolId: id }),
  z.object({ type: z.literal("bot-updated"), bot: BotRecord }),
  z.object({ type: z.literal("bot-deleted"), botId: id }),
  z.object({ type: z.literal("notification-created"), notification: NotificationRecord }),
  z.object({ type: z.literal("notification-resolved"), notification: NotificationRecord }),
  z.object({ type: z.literal("terminal-output"), terminalId: id, data: z.string() }),
  z.object({ type: z.literal("tool-log"), toolId: id, line: z.string() }),
  OpenFilePreviewRequest.extend({ type: z.literal("open-file-preview") }),
  z.object({ type: z.literal("gateway-updated"), at: timestamp }),
  z.object({ type: z.literal("alerts-updated"), at: timestamp }),
  z.object({ type: z.literal("transcript-item"), item: TranscriptItem }),
  z.object({ type: z.literal("assistant-delta"), ...delta }),
  z.object({ type: z.literal("thought-delta"), ...delta }),
  z.object({ type: z.literal("tool-call-update"), item: toolCall }),
  z.object({ type: z.literal("usage-update"), threadId: id, usageUsed: count.nullable(), usageSize: count.nullable() }),
  z.object({ type: z.literal("thread-updated"), thread: ConversationThreadRecord }),
  z.object({ type: z.literal("thread-deleted"), threadId: id }),
  z.object({ type: z.literal("project-updated"), project: ProjectRecord }),
  z.object({ type: z.literal("project-deleted"), projectId: id }),
  z.object({ type: z.literal("ops-updated") }),
  z.object({ type: z.literal("nodes-updated") }),
  z.object({ type: z.literal("entries-updated"), entries: z.array(AcpEntryDescriptor) }),
  z.object({ type: z.literal("approval-requested"), approval: PendingApproval }),
  z.object({
    type: z.literal("approval-resolved"),
    threadId: id,
    approvalId: id,
    optionId: id.nullable(),
    cancelled: z.boolean().optional(),
  }),
  z.object({ type: z.literal("touched-files-updated"), threadId: id, touchedFiles: z.array(TouchedFile) }),
  RoomUpdatedWsEventSchema,
  RoomStreamWsEventSchema,
  QuestionCardUpdatedWsEventSchema,
]);

const KNOWN_WS_EVENT_TYPES = new Set<string>(
  KnownWsEventPayloadUnion.options.map((option) => option.shape.type.value),
);

const WsEventPayloadDiscriminated = z.discriminatedUnion("type", [
  ...KnownWsEventPayloadUnion.options,
  UnknownWsEventPayload,
]);

export const WsEventPayload = Object.assign(
  z.preprocess((raw) => {
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      typeof (raw as { type?: unknown }).type === "string" &&
      (raw as { type: string }).type.trim().length > 0 &&
      !KNOWN_WS_EVENT_TYPES.has((raw as { type: string }).type) &&
      (raw as { type: string }).type !== "unknown-event"
    ) {
      const rec = raw as Record<string, unknown>;
      return {
        type: "unknown-event",
        originalType: String(rec.type),
        payload: rec,
      };
    }
    return raw;
  }, WsEventPayloadDiscriminated),
  { options: KnownWsEventPayloadUnion.options },
);

export const WsServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("event"), ...cursor, event: WsEventPayload }),
  z.object({ type: z.literal("resync-required"), ...cursor }),
  z.object({ type: z.literal("pong"), id: id.optional() }),
]);

export const WsClientMessage = z.object({
  type: z.literal("ping"),
  id,
  sentAt: count,
});

export const SendMessageRequest = z.object({
  referencedThreadIds: z.array(id).max(20).optional(),
  attachments: MessageAttachments,
  workflowIds,
  requestId: z.uuid(),
  text: z.string(),
  entryId: id.optional(),
  modelId: id.nullable().optional(),
  effort: z.string().nullable().optional(),
  retryOf: RetryLineage.optional(),
  creationSource: creationSource.optional(),
  createdBy: z
    .string()
    .refine(
      (v) => !EXTERNAL_FORBIDDEN_CREATED_BY.has(v.trim()),
      "系统保留来源不可由普通消息入口指定",
    )
    .optional(),
  fromSubagentDrawer: z.boolean().optional(),
  drawerRootThreadId: id.optional(),
  roomLedger: RoomLedgerTagSchema.optional(),
}).refine(req => !!req.text.length || !!req.attachments?.length, "消息需要正文或附件");

export const HandoffPreviewResponse = z.object({
  contextText: z.string(),
  userPromptCount: count,
  hasLastAssistantReply: z.boolean(),
  touchedFileCount: count,
  truncated: z.boolean().optional(),
});
export type HandoffPreviewResponse = z.infer<typeof HandoffPreviewResponse>;

export const QueueMessageRequest = SendMessageRequest;

export const SendMessageResponse = z.object({
  thread: ThreadRecord,
  runId: id,
  deduplicated: z.boolean(),
});

export const ResolveApprovalRequest = z
  .object({
    optionId: id.optional(),
    cancelled: z.boolean().optional(),
  })
  .refine((v) => Boolean(v.optionId) || v.cancelled === true, {
    message: "Requires optionId or cancelled: true",
  });

export const RetryLoadRequest = z.object({
  mode: z.enum(["retry", "fresh"]),
});

export const CancelThreadRequest = z.object({
  clearQueue: z.boolean().optional(),
});
export type CancelThreadRequest = z.infer<typeof CancelThreadRequest>;

export const RevokeTokenRequest = z.object({
  tokenId: id.optional(),
  token: id.optional(),
  revokeCurrent: z.boolean().optional(),
});

export const HttpProxyRequest = z.object({
  requestId: id.optional(),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  url: id,
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
  binary: z.boolean().optional(),
});

export const HttpProxyResponse = z.object({
  cancelled: z.boolean().optional(),
  status: z.int().min(100).max(599),
  headers: z.record(z.string(), z.string()),
  bodyText: z.string().optional(),
  bodyBase64: z.string().optional(),
});

const validKernelHttpUrl = id.refine(value => {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password;
  } catch { return false; }
}, "Invalid kernel URL");

export const MachineNodeConfig = z.object({
  nodeId: id,
  label: id,
  baseUrl: validKernelHttpUrl,
  alternateUrls: z.array(validKernelHttpUrl).max(6).optional(),
  token: z.string(),
  isLocal: z.boolean(),
});

export const KernelNodeStatus = MachineNodeConfig.omit({ token: true }).extend({
  online: z.boolean(),
  version: z.string().nullable(),
  machineId: id.optional(),
  osKind: MachineDescriptor.shape.osKind.optional(),
  hostname: id.optional(),
  lastProbedAt: timestamp.nullable().transform(v => v ?? undefined).optional(), failureKind: z.enum(["address_restricted", "unreachable", "auth_failed", "protocol_error"]).nullish(), failureDetail: z.string().nullish(),
  checkedAt: timestamp.optional(),
  reachable: z.boolean().optional(),
  authorized: z.boolean().nullish(),
  source: z.enum(["live", "cached", "cache"]).optional(),
  cachedAt: timestamp.optional(),
});
export const KernelNodesResponse = z.object({
  localNodeId: id, nodes: z.array(KernelNodeStatus),
  source: KernelNodeStatus.shape.source, cachedAt: KernelNodeStatus.shape.cachedAt,
});
export const SaveKernelNodesRequest = z.object({ nodes: z.array(MachineNodeConfig) });
export type KernelNodeStatus = z.infer<typeof KernelNodeStatus>;
export type KernelNodesResponse = z.infer<typeof KernelNodesResponse>;
export type SaveKernelNodesRequest = z.infer<typeof SaveKernelNodesRequest>;

// The index persists scalar columns. The hydrated wire record also carries module metadata.
export type ThreadPayload = z.infer<typeof ThreadRecord>;
export type ThreadRecord = Omit<
  ThreadPayload,
  "autoResume" | "lastRouteAttribution" | "backgroundWait" | "contextUsage"
>;
export type ApprovalOption = z.infer<typeof ApprovalOption>;
export type PendingApproval = z.infer<typeof PendingApproval>;
export const ForkThreadRequest = z.object({ untilItemId: z.string().min(1).optional() });

export type TranscriptItem = z.infer<typeof TranscriptItem>;
export type TouchedFile = z.infer<typeof TouchedFile>;
export type FilePreviewResponse = z.infer<typeof FilePreviewResponse>;
export type ProjectFileEntry = z.infer<typeof ProjectFileEntry>;
export type ProjectFilesResponse = z.infer<typeof ProjectFilesResponse>;
export type KernelHealth = z.infer<typeof KernelHealth>;
export type KernelSnapshot = z.infer<typeof KernelSnapshot>;
export type ThreadDetail = z.infer<typeof ThreadDetail>;
export type WsEventPayload = z.infer<typeof WsEventPayload>;
export type WsServerMessage = z.infer<typeof WsServerMessage>;
export type WsClientMessage = z.infer<typeof WsClientMessage>;
export type SendMessageRequest = z.infer<typeof SendMessageRequest>;
export type SendMessageResponse = z.infer<typeof SendMessageResponse>;
export type ResolveApprovalRequest = z.infer<typeof ResolveApprovalRequest>;
export type RetryLoadRequest = z.infer<typeof RetryLoadRequest>;
export type RevokeTokenRequest = z.infer<typeof RevokeTokenRequest>;
export type HttpProxyRequest = z.infer<typeof HttpProxyRequest>;
export type HttpProxyResponse = z.infer<typeof HttpProxyResponse>;
export type MachineNodeConfig = z.infer<typeof MachineNodeConfig>;
export type TerminalResizeRequest = z.infer<typeof TerminalResizeRequest>;
export type CreateTerminalRequest = z.infer<typeof CreateTerminalRequest>;
export type TerminalDescriptor = z.infer<typeof TerminalDescriptor>;
export type TerminalInputRequest = z.infer<typeof TerminalInputRequest>;
export type TerminalOutputResponse = z.infer<typeof TerminalOutputResponse>;
export type CreateScheduleRequest = z.infer<typeof CreateScheduleRequest>;
export type UpdateScheduleRequest = z.infer<typeof UpdateScheduleRequest>;
export type ScheduleRecord = z.infer<typeof ScheduleRecord>;
export type CreateToolRequest = z.infer<typeof CreateToolRequest>;
export type UpdateToolRequest = z.infer<typeof UpdateToolRequest>;
export type ToolRecord = z.infer<typeof ToolRecord>;
export type ToolLogsResponse = z.infer<typeof ToolLogsResponse>;
export type UpdateBotRequest = z.infer<typeof UpdateBotRequest>;
export type CreateBotRequest = z.infer<typeof CreateBotRequest>;
export type BotRecord = z.infer<typeof BotRecord>;
export type BotRecipeResponse = z.infer<typeof BotRecipeResponse>;
export type SendBotMessageRequest = z.infer<typeof SendBotMessageRequest>;
export type SendBotMessageResponse = z.infer<typeof SendBotMessageResponse>;
export type CreateNotificationRequest = z.infer<typeof CreateNotificationRequest>;
export type NotificationRecord = z.infer<typeof NotificationRecord>;
export type ModuleCommandDescriptor = z.infer<typeof ModuleCommandDescriptor>;
export type InvokeCommandRequest = z.infer<typeof InvokeCommandRequest>;
export type WaitThreadRequest = z.infer<typeof WaitThreadRequest>;
export type WaitThreadResponse = z.infer<typeof WaitThreadResponse>;
export type OpenFilePreviewRequest = z.infer<typeof OpenFilePreviewRequest>;
export type QueueMessageRequest = z.infer<typeof QueueMessageRequest>;
