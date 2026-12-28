import { z } from "zod";
export { parseStewardMention, type StewardMentionParseResult } from "../roomMentionPolicy";
export {
  ROOM_PLAIN_SUMMARY_CANDIDATE_MAX_CHARS,
  extractCandidatesFromPlainSummary,
  resolveRoomConclusionCandidates,
  type StewardCandidateSummaryInput,
} from "../roomSummaryCandidates";

export const ROOM_CANCELLED_MESSAGE = "本轮已取消";
export const ROOM_SEAT_STOPPED_MESSAGE = "已手动停掉这一席";
export const ROOM_STEWARD_MEMBER_ID = "__steward__";
export const ROOM_STEWARD_DEFAULT_LABEL = "AI大管家";
export const ROOM_MIN_MEMBERS = 2;
export const ROOM_MAX_MEMBERS = 6;
export const ROOM_MENTION_CONTEXT_BUDGET_CHARS = 24_000;
export const ROOM_QUOTE_TOTAL_BUDGET_CHARS = 8_000;
export const ROOM_BOT_MEMORY_BLOCK_MAX_BYTES = 1_536;
export const ROOM_IDLE_DISTILL_MS = 2 * 60 * 60 * 1000;

export const SafeRoomIdSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "讨论组 ID 仅支持字母、数字、下划线和短横线");

export const RoomModeSchema = z.enum(["blind", "mention"]);
export type RoomMode = z.infer<typeof RoomModeSchema>;

export const RoomErrorCategorySchema = z.enum([
  "network",
  "quota_rate_limit",
  "auth_expired",
  "invalid_params",
  "tool_error",
  "cancelled",
  "unknown",
]);
export type RoomErrorCategory = z.infer<typeof RoomErrorCategorySchema>;

export const ROOM_ERROR_CATEGORY_LABELS: Record<RoomErrorCategory, string> = {
  network: "网络断连",
  quota_rate_limit: "额度限流",
  auth_expired: "登录过期",
  invalid_params: "参数或模型不可用",
  tool_error: "工具执行报错",
  cancelled: "已停掉这一席",
  unknown: "执行异常",
};

export const RoomLedgerTagSchema = z.object({
  roomId: z.string().trim().min(1).optional(),
  roundId: z.string().trim().min(1),
  memberId: z.string().trim().min(1),
  account: z.string().trim().min(1).nullable().default(null),
  machine: z.string().trim().min(1),
  retryRelation: z.string().trim().min(1).default("initial"),
});
export type RoomLedgerTag = z.infer<typeof RoomLedgerTagSchema>;

export const StewardFollowUpChipSchema = z.object({
  label: z.string().trim().min(1).max(120),
  targetMemberIds: z.array(z.string().trim().min(1)).max(ROOM_MAX_MEMBERS).default([]),
  prompt: z.string().trim().min(1).max(4000),
});
export type StewardFollowUpChip = z.infer<typeof StewardFollowUpChipSchema>;

export const StewardStructuredSummarySchema = z.object({
  consensus: z.array(z.string().trim().min(1)).default([]),
  divergences: z.array(z.string().trim().min(1)).default([]),
  pendingDecisions: z.array(z.string().trim().min(1)).default([]),
  suggestions: z.array(z.string().trim().min(1)).default([]),
  suggestedFollowUps: z.array(StewardFollowUpChipSchema).max(4).default([]),
  isPartial: z.boolean().optional(),
  lateUpdatedFromSeats: z.array(z.string().trim().min(1)).optional(),
});
export type StewardStructuredSummary = z.infer<typeof StewardStructuredSummarySchema>;

export const RoomMemberSchema = z.object({
  memberId: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  entryId: z.string().trim().min(1).max(80),
  modelId: z.string().trim().min(1).max(200).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  botId: z.string().trim().min(1).max(80).optional(),
  botBoundAt: z.string().min(1).optional(),
  roleHint: z.string().trim().max(400).optional(),
  enabled: z.boolean().optional(),
  accountOverride: z.string().trim().min(1).max(160).nullable().optional(),
  lastAccount: z.string().trim().min(1).max(160).nullable().optional(),
});
export type RoomMember = z.infer<typeof RoomMemberSchema>;

export const RoomMemberInputSchema = RoomMemberSchema.extend({
  memberId: z.string().trim().min(1).max(64).optional(),
});
export type RoomMemberInput = z.infer<typeof RoomMemberInputSchema>;

export const RoomMessageKindSchema = z.enum([
  "user",
  "blind_answer",
  "judge_summary",
  "steward_summary",
  "mention_reply",
  "blind_reveal",
  "conclusion_approved",
]);
export type RoomMessageKind = z.infer<typeof RoomMessageKindSchema>;

export const RoomMessageStatusSchema = z.enum(["ok", "error"]);
export type RoomMessageStatus = z.infer<typeof RoomMessageStatusSchema>;

export const RoomMessageSchema = z.object({
  messageId: z.string().min(1),
  seq: z.number().int().nonnegative().optional(),
  kind: RoomMessageKindSchema.catch("mention_reply"),
  roundId: z.string().min(1),
  mode: RoomModeSchema.catch("blind"),
  content: z.string(),
  memberId: z.string().optional(),
  memberLabel: z.string().optional(),
  botId: z.string().trim().min(1).max(80).optional(),
  memberBotId: z.string().trim().min(1).max(80).nullable().optional(),
  entryId: z.string().optional(),
  modelId: z.string().optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  account: z.string().trim().min(1).nullable().optional(),
  targetMemberIds: z.array(z.string()).optional(),
  quotedMessageIds: z.array(z.string().trim().min(1)).max(8).optional(),
  quotedRoundId: z.string().trim().min(1).max(64).optional(),
  status: RoomMessageStatusSchema.catch("ok"),
  error: z.string().optional(),
  errorCategory: RoomErrorCategorySchema.catch("unknown").optional(),
  latencyMs: z.number().int().nonnegative().optional(),
  ledger: RoomLedgerTagSchema.optional(),
  steward: StewardStructuredSummarySchema.optional(),
  summaryHash: z.string().trim().min(1).optional(),
  revealedMessageIds: z.array(z.string().min(1)).optional(),
  approvedItems: z.array(z.string().min(1)).optional(),
  lateArrival: z.boolean().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().optional(),
});
export type RoomMessage = z.infer<typeof RoomMessageSchema>;

export const RoomSubchannelBindingSchema = z.object({
  memberId: z.string().trim().min(1).max(64),
  botId: z.string().trim().min(1).max(80).nullable().optional(),
  entryId: z.string().trim().min(1).max(80),
  modelId: z.string().trim().min(1).max(200).nullable().optional(),
  effort: z.string().trim().min(1).max(32).nullable().optional(),
  accountOverride: z.string().trim().min(1).max(160).nullable().optional(),
  activeThreadId: z.string().trim().min(1),
  previousThreadId: z.string().trim().min(1).nullable().optional(),
  lastSeenSeq: z.number().int().nonnegative().default(0),
  updatedAt: z.string().min(1),
});
export type RoomSubchannelBinding = z.infer<typeof RoomSubchannelBindingSchema>;

export const RoomDraftPayloadSchema = z.object({
  text: z.string().max(64_000).default(""),
  quotedRoundId: z.string().trim().min(1).max(64).nullable().default(null),
  quotedRoundTargetMemberId: z.string().trim().min(1).max(64).nullable().default(null),
  quotedMessageIds: z.array(z.string().trim().min(1)).max(8).default([]),
  updatedAt: z.string().optional(),
});
export type RoomDraftPayload = z.infer<typeof RoomDraftPayloadSchema>;

export const RoomConclusionSectionsSchema = z.object({
  approved: z.array(z.string().trim().min(1)).default([]),
  pending: z.array(z.string().trim().min(1)).default([]),
  suggestions: z.array(z.string().trim().min(1)).default([]),
});
export type RoomConclusionSections = z.infer<typeof RoomConclusionSectionsSchema>;

export const RoomConclusionExportModeSchema = z.enum(["dispatch_supervisor", "save_followup"]);
export type RoomConclusionExportMode = z.infer<typeof RoomConclusionExportModeSchema>;

export const RoomDispatchStatusSchema = z.enum(["not_dispatched", "queued", "accepted", "running", "completed", "failed", "unverified"]);
export type RoomDispatchStatus = z.infer<typeof RoomDispatchStatusSchema>;

export const RoomApprovalRecordSchema = z.object({
  approvalId: z.string(),
  roundId: z.string(),
  summaryMessageId: z.string(),
  summaryHash: z.string(),
  approvedItems: z.array(z.string()),
  objectedItems: z.array(z.string()).default([]),
  bossNote: z.string().optional(),
  approvedAt: z.string(),
  participantBotIds: z.array(z.string()).default([]),
  memoryWrittenBotIds: z.array(z.string()).default([]),
  memoryWritebackCount: z.number().int().nonnegative().default(0),
  memoryWritebackSkippedEval: z.boolean().optional(),
});
export type RoomApprovalRecord = z.infer<typeof RoomApprovalRecordSchema>;

export const RoomHarnessSyncReceiptSchema = z.object({
  synced: z.boolean(),
  addedTodos: z.int().nonnegative(),
  addedIdeas: z.int().nonnegative(),
  upgradedToTodos: z.int().nonnegative(),
  skippedDuplicates: z.int().nonnegative(),
  skippedReason: z.string().nullable().optional(),
});
export type RoomHarnessSyncReceipt = z.infer<typeof RoomHarnessSyncReceiptSchema>;

export const RoomConclusionExportReceiptSchema = z.object({
  exportId: z.string().min(1),
  roomId: SafeRoomIdSchema,
  roundId: z.string().optional(),
  targetProjectId: z.string().min(1),
  targetProjectName: z.string().optional(),
  fileRelPath: z.string().min(1),
  backlink: z.string().min(1),
  mode: RoomConclusionExportModeSchema,
  dispatchId: z.string().optional(),
  dispatchStatus: RoomDispatchStatusSchema.optional(),
  dispatchError: z.string().nullable().optional(),
  dispatchUpdatedAt: z.string().optional(),
  dispatchCompletedAt: z.string().optional(),
  dispatchSummary: z.string().max(2000).optional(),
  dispatchOutcome: z.enum(["ok", "error", "cancelled"]).optional(),
  approvalId: z.string().nullable().optional(),
  summaryMessageId: z.string().nullable().optional(),
  summaryHash: z.string().nullable().optional(),
  approvedSnapshot: z.array(z.string()).optional(),
  pendingSnapshot: z.array(z.string()).optional(),
  suggestionsSnapshot: z.array(z.string()).optional(),
  bossNote: z.string().optional(),
  queued: z.boolean().optional(),
  dispatchedThreadId: z.string().nullable().optional(),
  dispatchedBotId: z.string().nullable().optional(),
  memoryWritebackCount: z.number().int().nonnegative().default(0),
  memoryWritebackSkippedEval: z.boolean().optional(),
  harnessSync: RoomHarnessSyncReceiptSchema.optional(),
  exportedAt: z.string().min(1),
});
export type RoomConclusionExportReceipt = z.infer<typeof RoomConclusionExportReceiptSchema>;

export const DiscussionRoomSummarySchema = z.object({
  roomId: SafeRoomIdSchema,
  title: z.string().trim().min(1).max(120),
  topic: z.string().trim().max(2000).optional(),
  mode: RoomModeSchema.catch("blind"),
  evalMode: z.boolean().optional(),
  stewardEnabled: z.boolean().optional(),
  stewardMemberId: z.string().trim().min(1).max(64).nullable().optional(),
  targetProjectId: z.string().trim().min(1).nullable().optional(),
  members: z.array(RoomMemberSchema).min(1),
  archived: z.boolean(),
  messageCount: z.number().int().nonnegative().default(0),
  lastSeq: z.number().int().nonnegative().optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type DiscussionRoomSummary = z.infer<typeof DiscussionRoomSummarySchema>;

export const DiscussionRoomSchema = z.object({
  roomId: SafeRoomIdSchema,
  title: z.string().trim().min(1).max(120),
  topic: z.string().trim().max(2000).optional(),
  mode: RoomModeSchema.catch("blind"),
  evalMode: z.boolean().optional(),
  stewardEnabled: z.boolean().optional(),
  stewardMemberId: z.string().trim().min(1).max(64).nullable().optional(),
  targetProjectId: z.string().trim().min(1).nullable().optional(),
  members: z.array(RoomMemberSchema).min(1),
  archived: z.boolean(),
  lastSeq: z.number().int().nonnegative().optional(),
  unrevealedRoundIds: z.array(z.string().min(1)).optional(),
  draft: RoomDraftPayloadSchema.optional(),
  approvals: z.array(RoomApprovalRecordSchema).optional(),
  exports: z.array(RoomConclusionExportReceiptSchema).optional(),
  roomMemoryUpdatedAt: z.string().nullable().optional(),
  messages: z.array(RoomMessageSchema),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type DiscussionRoom = z.infer<typeof DiscussionRoomSchema>;

export const CreateRoomRequestSchema = z.object({
  title: z.string().trim().min(1, "请输入讨论组名称").max(120),
  topic: z.string().trim().max(2000).optional(),
  mode: RoomModeSchema.default("blind"),
  evalMode: z.boolean().optional(),
  stewardEnabled: z.boolean().default(false),
  stewardMemberId: z.string().trim().min(1).max(64).nullable().optional(),
  targetProjectId: z.string().trim().min(1).nullable().optional(),
  members: z
    .array(RoomMemberInputSchema)
    .min(ROOM_MIN_MEMBERS, "讨论组至少需要 2 名成员")
    .max(ROOM_MAX_MEMBERS, "讨论组最多支持 6 名成员"),
});
export type CreateRoomRequest = z.input<typeof CreateRoomRequestSchema>;

export const UpdateRoomRequestSchema = z.object({
  title: z.string().trim().min(1).max(120).optional(),
  topic: z.string().trim().max(2000).nullable().optional(),
  mode: RoomModeSchema.optional(),
  evalMode: z.boolean().optional(),
  stewardEnabled: z.boolean().optional(),
  stewardMemberId: z.string().trim().min(1).max(64).nullable().optional(),
  targetProjectId: z.string().trim().min(1).nullable().optional(),
  members: z
    .array(RoomMemberInputSchema)
    .min(ROOM_MIN_MEMBERS, "讨论组至少需要 2 名成员")
    .max(ROOM_MAX_MEMBERS, "讨论组最多支持 6 名成员")
    .optional(),
  archived: z.boolean().optional(),
});
export type UpdateRoomRequest = z.infer<typeof UpdateRoomRequestSchema>;

export const BlindRoundRequestSchema = z.object({
  prompt: z.string().trim().min(1, "请输入会诊问题").max(32_000),
  memberIds: z.array(z.string().trim().min(1)).min(1).max(ROOM_MAX_MEMBERS).optional(),
  quotedMessageIds: z.array(z.string().trim().min(1)).max(8).optional(),
  quotedRoundId: z.string().trim().min(1).max(64).optional(),
  seenSummaryMessageId: z.string().trim().min(1).optional(),
  seenSummaryHash: z.string().trim().min(1).optional(),
  async: z.boolean().optional(),
});
export type BlindRoundRequest = z.infer<typeof BlindRoundRequestSchema>;

export const JudgeRoundRequestSchema = z.object({
  roundId: z.string().trim().min(1),
  judgeMemberId: z.string().trim().min(1),
  prompt: z.string().trim().max(8000).optional(),
  async: z.boolean().optional(),
});
export type JudgeRoundRequest = z.infer<typeof JudgeRoundRequestSchema>;

export const SummarizeRoomRoundRequestSchema = z.object({
  roundId: z.string().trim().min(1).optional(),
  partial: z.boolean().optional(),
  explicit: z.boolean().optional(),
  stewardMemberId: z.string().trim().min(1).optional(),
  prompt: z.string().trim().max(8000).optional(),
  async: z.boolean().optional(),
});
export type SummarizeRoomRoundRequest = z.infer<typeof SummarizeRoomRoundRequestSchema>;

export const MentionRoundRequestSchema = z.object({
  prompt: z.string().trim().min(1, "请输入追问内容").max(32_000),
  targetMemberIds: z.array(z.string().trim().min(1)).max(ROOM_MAX_MEMBERS).optional(),
  memberIds: z.array(z.string().trim().min(1)).min(1).max(ROOM_MAX_MEMBERS).optional(),
  includeSteward: z.boolean().optional(),
  quotedMessageIds: z.array(z.string().trim().min(1)).max(8).optional(),
  quotedRoundId: z.string().trim().min(1).max(64).optional(),
  seenSummaryMessageId: z.string().trim().min(1).optional(),
  seenSummaryHash: z.string().trim().min(1).optional(),
  async: z.boolean().optional(),
});
export type MentionRoundRequest = z.infer<typeof MentionRoundRequestSchema>;

export const StopRoomSeatRequestSchema = z.object({
  roundId: z.string().trim().min(1),
  memberId: z.string().trim().min(1),
});
export type StopRoomSeatRequest = z.infer<typeof StopRoomSeatRequestSchema>;

export const RetryRoomRequestSchema = z.object({
  roundId: z.string().trim().min(1),
  memberId: z.string().trim().min(1).optional(),
  async: z.boolean().optional(),
});
export type RetryRoomRequest = z.infer<typeof RetryRoomRequestSchema>;

export const SwitchRoomMemberAccountRequestSchema = z.object({
  memberId: z.string().trim().min(1),
  account: z.string().trim().min(1).max(160).nullable(),
});
export type SwitchRoomMemberAccountRequest = z.infer<typeof SwitchRoomMemberAccountRequestSchema>;

export const ApproveRoomConclusionRequestSchema = z.object({
  roundId: z.string().trim().min(1),
  summaryMessageId: z.string().trim().min(1),
  summaryHash: z.string().trim().min(1),
  approveAll: z.boolean().optional(),
  objections: z.array(z.string().trim().min(1)).optional(),
  approvedItems: z.array(z.string().trim().min(1)).optional(),
  bossNote: z.string().trim().max(4000).optional(),
});
export type ApproveRoomConclusionRequest = z.infer<typeof ApproveRoomConclusionRequestSchema>;

export const ExportRoomConclusionRequestSchema = z.object({
  targetProjectId: z.string().trim().min(1, "请选择目标项目"),
  roundId: z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/, "轮次 ID 格式无效")
    .optional(),
  mode: RoomConclusionExportModeSchema,
  dispatchId: z.string().uuid().optional(),
  summaryMessageId: z.string().trim().min(1).optional(),
  verifyOnly: z.boolean().optional(),
  syncHarnessOnly: z.boolean().optional(),
  approveAllWithoutObjection: z.boolean().optional(),
  bossNote: z.string().trim().max(4000).optional(),
  sections: RoomConclusionSectionsSchema,
  supervisorEntryId: z.string().trim().min(1).optional(),
  supervisorModelId: z.string().trim().min(1).optional(),
});
export type ExportRoomConclusionRequest = z.infer<typeof ExportRoomConclusionRequestSchema>;

export const ExportRoomConclusionResponseSchema = z.object({
  ok: z.literal(true),
  exportReceipt: RoomConclusionExportReceiptSchema,
  room: DiscussionRoomSchema,
});
export type ExportRoomConclusionResponse = z.infer<typeof ExportRoomConclusionResponseSchema>;

export const ActiveRoomStreamingKindSchema = z.enum([
  "blind_answer",
  "mention_reply",
  "judge_summary",
  "steward_summary",
]);
export type ActiveRoomStreamingKind = z.infer<typeof ActiveRoomStreamingKindSchema>;

export const ActiveRoomMemberStreamSchema = z.object({
  attemptId: z.string().optional(),
  roundId: z.string().min(1),
  memberId: z.string().min(1),
  memberLabel: z.string().min(1),
  kind: ActiveRoomStreamingKindSchema.catch("mention_reply"),
  entryId: z.string().min(1),
  modelId: z.string().optional(),
  effort: z.string().optional(),
  account: z.string().nullable().optional(),
  phase: z.enum(["started", "delta", "done", "error"]).catch("delta"),
  content: z.string(),
  masked: z.boolean().optional(),
  seq: z.number().int().nonnegative(),
  startedAt: z.string().min(1),
  error: z.string().optional(),
  errorCategory: RoomErrorCategorySchema.catch("unknown").optional(),
  latencyMs: z.number().int().nonnegative().optional(),
});
export type ActiveRoomMemberStream = z.infer<typeof ActiveRoomMemberStreamSchema>;

export const DiscussionRoomDetailResponseSchema = DiscussionRoomSchema.extend({
  activeStreams: z.array(ActiveRoomMemberStreamSchema).optional(),
});
export type DiscussionRoomDetailResponse = z.infer<typeof DiscussionRoomDetailResponseSchema>;

export const RoomListResponseSchema = z.object({
  rooms: z.array(DiscussionRoomSummarySchema),
});
export type RoomListResponse = z.infer<typeof RoomListResponseSchema>;

export const SkippedArchivedRoomMemberSchema = z.object({
  memberId: z.string().min(1),
  label: z.string().min(1),
  reason: z.string().min(1),
});
export type SkippedArchivedRoomMember = z.infer<typeof SkippedArchivedRoomMemberSchema>;

export const RoomRoundResponseSchema = z.object({
  room: DiscussionRoomSchema,
  roundId: z.string().min(1),
  newMessages: z.array(RoomMessageSchema),
  streaming: z.boolean().optional(),
  activeMemberIds: z.array(z.string()).optional(),
  notice: z.string().optional(),
  skippedArchivedMembers: z.array(SkippedArchivedRoomMemberSchema).optional(),
});
export type RoomRoundResponse = z.infer<typeof RoomRoundResponseSchema>;

export const DeleteRoomResponseSchema = z.object({
  ok: z.literal(true),
  roomId: z.string().min(1),
});
export type DeleteRoomResponse = z.infer<typeof DeleteRoomResponseSchema>;

export const KnownRoomUpdatedActionSchema = z.enum([
  "created",
  "updated",
  "deleted",
  "restored",
  "round-started",
  "round-settled",
  "blind-revealed",
  "seat-stopped",
  "conclusion-exported",
]);

export const RoomUpdatedWsEventSchema = z.object({
  type: z.literal("room-updated"),
  roomId: SafeRoomIdSchema,
  action: z.union([KnownRoomUpdatedActionSchema, z.string().trim().min(1).max(64)]),
  summary: DiscussionRoomSummarySchema.optional(),
  roundId: z.string().optional(),
});
export type RoomUpdatedWsEvent = z.infer<typeof RoomUpdatedWsEventSchema>;

export const RoomStreamWsEventSchema = z.object({
  attemptId: z.string().optional(),
  type: z.literal("room-stream"),
  roomId: SafeRoomIdSchema,
  roundId: z.string().min(1),
  memberId: z.string().min(1),
  memberLabel: z.string().optional(),
  kind: ActiveRoomStreamingKindSchema.catch("mention_reply"),
  entryId: z.string().optional(),
  modelId: z.string().optional(),
  effort: z.string().optional(),
  account: z.string().nullable().optional(),
  phase: z.enum(["started", "delta", "done", "error"]).catch("delta"),
  delta: z.string().optional(),
  masked: z.boolean().optional(),
  message: RoomMessageSchema.optional(),
  error: z.string().optional(),
  errorCategory: RoomErrorCategorySchema.catch("unknown").optional(),
  seq: z.number().int().nonnegative(),
});
export type RoomStreamWsEvent = z.infer<typeof RoomStreamWsEventSchema>;
