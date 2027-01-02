import { z } from "zod";
import { LennyModelMetaSchema, LennyProtocolKindSchema } from "../contracts/lenny";
import { SynHubCodeModeSettingsSchema } from "../contracts/synHubCodeMode";
import { EffortLevelSchema } from "../modelIdentity";

export const id = z.string().min(1);
export const count = z.int().nonnegative();
// All persisted timestamps are ISO 8601 strings with an explicit timezone.
export const timestamp = z.iso.datetime({ offset: true });
export const KnownOriginKind = z.enum(["user", "schedule", "bot", "room", "sidechat"]);
export const originKind = z.union([KnownOriginKind, z.string().trim().min(1).max(64)]);
export const KnownCreationSource = z.enum(["user", "mcp", "cli", "schedule", "bot", "room"]);
export const creationSource = z.union([KnownCreationSource, z.string().trim().min(1).max(64)]);
export const cursor = { epoch: id, seq: count };
export const workflowIds = z.array(z.string()).optional();

export const MessageSourceOrigin = z.object({
  machineId: id.optional(),
  projectId: id.optional(),
  threadId: id.nullish(),
  absolutePath: id.max(2048).optional(),
});
export type MessageSourceOrigin = z.infer<typeof MessageSourceOrigin>;

export const UserOriginKind = z.enum(["human_direct", "relayed", "automated"]);
export type UserOriginKind = z.infer<typeof UserOriginKind>;
export const UserOriginReliability = z.enum(["verified", "recovered_legacy", "relayed", "automated"]);
export type UserOriginReliability = z.infer<typeof UserOriginReliability>;
export const UserOriginSummary = z.object({
  kind: UserOriginKind,
  channel: id, // "desktop" | "cli" | "mcp" | "schedule" | "bot" | "room" | "legacy"
  sourceReliability: UserOriginReliability,
  relaySource: id.optional(),
  canAuthorize: z.boolean(),
});
export type UserOriginSummary = z.infer<typeof UserOriginSummary>;

export const MachineDescriptor = z.object({
  machineId: id,
  displayName: id,
  osKind: z.enum(["wsl", "mac", "linux", "win"]),
  hostname: id,
  wslDistro: id.optional(),
  wslUser: id.optional(),
});

export const AcpModelCapabilitySource = z.enum(["session_verified", "gateway_snapshot", "static_seed"]);
export type AcpModelCapabilitySource = z.infer<typeof AcpModelCapabilitySource>;

export const AcpEntryCapabilitySource = z.enum([
  "session_verified",
  "gateway_snapshot",
  "static_seed",
  "unprobed",
  "probe_failed",
]);
export type AcpEntryCapabilitySource = z.infer<typeof AcpEntryCapabilitySource>;

export const AcpModelDescriptor = z.object({
  vendor: id.optional(), familyId: id.optional(), familyName: id.optional(), variantEffort: id.optional(),
  group: z.string().optional(),
  modelId: id,
  name: id,
  description: z.string().optional(),
  efforts: z.array(id).optional(),
  defaultEffort: id.optional(),
  supportsImages: z.boolean().optional(),
  contextWindow: z.int().positive().nullable().optional(),
  maxOutputTokens: z.int().positive().nullable().optional(),
  inputModalities: z.array(id).nullable().optional(),
  serviceTiers: z.array(id).nullable().optional(),
  snapshotVersion: id.optional(),
  capabilitySource: AcpModelCapabilitySource.catch("gateway_snapshot").optional(),
  enabled: z.boolean().optional(), isFree: z.boolean().optional(), userToggled: z.boolean().optional(),
  lennyMeta: LennyModelMetaSchema.optional(), protocol: LennyProtocolKindSchema.optional(), isApiKeyModel: z.boolean().optional(),
  apiKeyGroup: z.enum(["standard", "pure_labor"]).catch("standard").optional(), requiresNonUsNode: z.boolean().optional(),
});

export const AcpEntryDescriptor = z.object({
  isolated: z.boolean().optional(), transport: z.enum(["acp", "claude-cli"]).optional(),
  managedCatalog: z.boolean().optional(),
  probeSucceeded: z.boolean().optional(),
  probeError: z.string().nullable().optional(),
  probeCachedAt: timestamp.nullish().optional(),
  capabilitySource: AcpEntryCapabilitySource.optional(),
  snapshotVersion: id.optional(),
  supportsTerminalFallback: z.boolean().optional(), automationAllowed: z.boolean().default(true).optional(),
  authState: z.enum(["ready", "logged_out", "unknown"]).optional(), authDetail: z.string().optional(), version: z.string().optional(),
  id,
  label: id,
  command: id,
  installed: z.boolean(),
  capabilities: z.object({
    nativeCompact: z.boolean().default(false),
    mcp: z.boolean(),
    loadSession: z.boolean(),
    cancel: z.boolean(),
  }),
  capabilityNote: z.string().optional(),
  models: z.array(AcpModelDescriptor),
  defaultModelId: id.optional(),
});

export const PermissionMode = z.enum(["ask", "auto", "bypass"]);
export type PermissionMode = z.infer<typeof PermissionMode>;
export const AgentPlanEntry = z.object({
  id: id.optional(),
  content: id,
  status: z.enum(["pending", "in_progress", "completed"]),
  priority: id.optional(),
});
export const AgentModeInfo = z.object({
  currentModeId: id.optional(),
  currentModeName: id.optional(),
  availableModes: z.array(z.object({ id, name: id, description: z.string().optional() })).optional(),
});
export const AgentSlashCommand = z.object({
  name: id,
  description: z.string().optional(),
  inputHint: z.string().optional(),
});
export const AcpConfigChoiceMeta = z.strictObject({
  supportsImages: z.boolean().optional(),
});
export const AcpConfigChoice = z.strictObject({
  value: id,
  name: z.string(),
  description: z.string().optional(),
  group: z.string().optional(),
  meta: AcpConfigChoiceMeta.optional(),
});
export const AcpConfigGroup = z.strictObject({
  group: id,
  name: z.string(),
  options: z.array(AcpConfigChoice),
});
const AcpConfigCommon = z.strictObject({
  id,
  type: id,
  name: z.string(),
  description: z.string().optional(),
  category: id.optional(),
});
export const AcpConfigOption = z.discriminatedUnion("interactive", [
  AcpConfigCommon.extend({
    type: z.literal("select"),
    interactive: z.literal(true),
    currentValue: id,
    options: z.array(z.union([AcpConfigChoice, AcpConfigGroup])),
  }),
  AcpConfigCommon.extend({
    interactive: z.literal(false),
    currentValue: z.json().optional(),
    options: z.array(z.json()).optional(),
    readOnlyReason: id,
  }),
]);
export const SetThreadConfigOptionRequest = z.strictObject({
  configId: id,
  value: id,
});
export const BackgroundWaitTask = z.object({
  id: id,
  kind: z.enum(["command", "subagent", "scheduled", "async_continuation"]),
  label: z.string(),
  startedAt: timestamp.optional(),
  cancellable: z.boolean().optional(),
});
export type BackgroundWaitTask = z.infer<typeof BackgroundWaitTask>;

export const BackgroundWaitSummary = z.object({
  waiting: z.boolean(),
  tasks: z.array(BackgroundWaitTask),
  count: count,
  primaryLabel: z.string().optional(),
  cancellable: z.boolean().optional(),
});
export type BackgroundWaitSummary = z.infer<typeof BackgroundWaitSummary>;

export const ThreadContextUsageState = z.object({
  status: z.enum(["measured", "estimated", "awaiting_update"]),
  used: count.nullish(),
  size: count.nullish(),
  modelId: id.nullish(),
  reason: z.enum(["model_switched", "compacted", "reconnected"]).optional(),
  updatedAt: timestamp.optional(),
});
export type ThreadContextUsageState = z.infer<typeof ThreadContextUsageState>;

export const ThreadRuntimeInfo = z.object({
  lastOutcome: z.enum(["ok", "error", "cancelled"]).optional(),
  plan: AgentPlanEntry.array().optional(),
  mode: AgentModeInfo.optional(),
  availableCommands: AgentSlashCommand.array().optional(),
  configOptions: AcpConfigOption.array().max(100).optional(),
  configCatalogComplete: z.boolean().optional(),
  configCatalogNote: z.string().optional(),
  cliVersion: id.optional(),
  revision: count.optional(),
  updatedAt: timestamp.optional(),
  model: id.optional(),
  compactedAt: timestamp.optional(),
  runStartedAt: timestamp.nullish().optional(), streamingOutput: z.boolean().optional(), backgroundWaiting: z.boolean().optional(),
  backgroundWait: BackgroundWaitSummary.optional(),
  contextUsage: ThreadContextUsageState.optional(),
});
export type AcpConfigChoiceMeta = z.infer<typeof AcpConfigChoiceMeta>;
export type AcpConfigChoice = z.infer<typeof AcpConfigChoice>;
export type AcpConfigGroup = z.infer<typeof AcpConfigGroup>;
export type AcpConfigOption = z.infer<typeof AcpConfigOption>;
export type SetThreadConfigOptionRequest = z.infer<typeof SetThreadConfigOptionRequest>;
export type AgentPlanEntry = z.infer<typeof AgentPlanEntry>;
export type AgentModeInfo = z.infer<typeof AgentModeInfo>;
export type AgentSlashCommand = z.infer<typeof AgentSlashCommand>;
export type ThreadRuntimeInfo = z.infer<typeof ThreadRuntimeInfo>;

export const OpeningDocsSelection = z.object({
  whoamiEnabled: z.boolean().optional(),
  agentsMdEnabled: z.boolean().optional(),
});
export type OpeningDocsSelection = z.infer<typeof OpeningDocsSelection>;

export const HandoffRequest = z.object({
  agentId: id.optional(),
  modelId: id.optional(),
  reasoningEffort: EffortLevelSchema.optional(),
  note: z.string().max(2000).optional(),
  firstMessage: z.string().optional(),
  permissionMode: PermissionMode.nullish(),
  workflowIds: z.array(id).max(32).optional(),
  openingDocs: OpeningDocsSelection.optional(),
  referencedThreadIds: z.array(id).max(20).optional(),
  attachments: z
    .array(
      z.object({
        relPath: id.max(1024),
        name: id.max(255).optional(),
        mimeType: id.max(128).optional(),
        sizeBytes: count.optional(),
        sourceOrigin: MessageSourceOrigin.optional(),
      }),
    )
    .max(20)
    .optional(),
  autoSendFirstMessage: z.boolean().optional(),
});
export const HandoffMeta = HandoffRequest.extend({
  fromThreadId: id.optional(), fromTitle: z.string().optional(),
  fromEntryId: id.optional(), fromAgentLabel: z.string().optional(), fromModelId: id.optional(),
  toEntryId: id.optional(), toAgentLabel: z.string().optional(), toModelId: id.optional(),
  createdAt: timestamp.optional(),
  firstMessageAutoSent: z.boolean().optional(),
  firstMessageError: z.string().optional(),
  handoffRequestId: z.string().optional(),
});
export const WorktreeMeta = z.object({
  path: id, branch: id, baseBranch: id, baseCommit: id,
  status: z.enum(["active", "merged", "discarded", "handed_off"]), createdAt: timestamp,
  handedOffTo: id.optional(), subdir: z.string().optional(),
  cleanupStatus: z.enum(["none", "pending", "cleaned", "failed"]).optional(), cleanupError: z.string().optional(), mergedBranchCommit: id.optional(),
  mergedAt: timestamp.optional(), mergeCommit: id.optional(), discardedAt: timestamp.optional(),
});
export type WorktreeMeta = z.infer<typeof WorktreeMeta>;
export const ProjectGitInfo = z.object({
  isGitRepo: z.boolean(), branch: z.string(), headCommit: z.string(), isDirty: z.boolean(),
  worktreeAllowed: z.boolean(), reason: z.string().optional(),
});
export const WorktreeStatus = WorktreeMeta.extend({
  exists: z.boolean(), dirtyFiles: z.array(z.string()), aheadCount: count,
  hasUnmergedChanges: z.boolean(), conflictInProgress: z.boolean(), conflictFiles: z.array(z.string()),
});
export const WorktreeMergeResult = z.object({
  ok: z.boolean(), conflicted: z.boolean().optional(), conflictFiles: z.array(z.string()).optional(),
  cleanupStatus: z.enum(["none", "pending", "cleaned", "failed"]).optional(), cleanupError: z.string().optional(), mergedBranchCommit: id.optional(), mergedAt: timestamp.optional(),
  message: z.string().optional(), mergeCommit: z.string().optional(),
});
export const CompactResult = z.object({
  ok: z.boolean(),
  supported: z.boolean(),
  suggestion: z.literal("handoff").optional(),
  beforeUsed: z.number().nullish(),
  afterUsed: z.number().nullish(),
  usageSize: z.number().nullish(),
  errorCode: z.string().optional(),
});
export type CompactResult = z.infer<typeof CompactResult>;

export const DEFAULT_LENNY_AUTO_RESUME = Object.freeze({ enabled: true, maxSwitchesPerTurn: 3, allowWaitForReset: true });
export const LennyResumeSettingsSchema = z.object({ enabled: z.boolean(), maxSwitchesPerTurn: z.int().min(0).max(20), allowWaitForReset: z.boolean() });
const lennyResumeSettings = LennyResumeSettingsSchema;
export function resolveLennyAutoResume(value?: unknown) {
  const parsed = lennyResumeSettings.partial().safeParse(value);
  const fields = parsed.success ? parsed.data : {};
  return {
    enabled: fields.enabled ?? DEFAULT_LENNY_AUTO_RESUME.enabled,
    maxSwitchesPerTurn: fields.maxSwitchesPerTurn ?? DEFAULT_LENNY_AUTO_RESUME.maxSwitchesPerTurn,
    allowWaitForReset: fields.allowWaitForReset ?? DEFAULT_LENNY_AUTO_RESUME.allowWaitForReset,
  };
}

export const KB_PRIMARY_ALLOWED_HOSTS: readonly string[] = [];
export const DEFAULT_KB_PRIMARY_HOST = "";
export const DEFAULT_KB_PRIMARY_FALLBACK_HOST = "";
export const DEFAULT_KB_PRIMARY_HELPER_COMMAND = "python3 ~/syn-kb/kb_write.py v1";

const SAFE_KB_HOST_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,127}$/;

export function isAllowedKbPrimaryHost(
  host: string,
  options?: { transport?: "ssh" | "mock"; allowTestOverride?: boolean; allowedHosts?: readonly string[] },
): boolean {
  if (typeof host !== "string") return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed !== host || /\s|\.\.|[/\\]/.test(trimmed)) return false;
  if (options?.allowTestOverride || options?.transport === "mock") {
    return trimmed.length > 0;
  }
  if (!SAFE_KB_HOST_RE.test(trimmed)) return false;
  if (options?.allowedHosts?.length) {
    return options.allowedHosts.includes(trimmed);
  }
  return true;
}

const kbPrimaryConfigBase = z.object({
  host: id,
  fallbackHost: id.optional(),
  helperCommand: id.optional(),
  enabled: z.boolean().optional(),
  transport: z.enum(["ssh", "mock"]).optional(),
  remoteRepoUrl: id.optional(),
});

export const KbPrimaryConfigSchema = kbPrimaryConfigBase.superRefine((cfg, ctx) => {
  if (!isAllowedKbPrimaryHost(cfg.host, { transport: cfg.transport })) {
    ctx.addIssue({
      code: "custom",
      path: ["host"],
      message: "kbPrimary.host 必须为合法主机名",
    });
  }
});
export type KbPrimaryConfig = z.infer<typeof KbPrimaryConfigSchema>;

export const ReleaseFeedSettingsSchema = z.object({
  host: id.optional(),
  fallbackHost: id.optional(),
  remoteDir: id.optional(),
  localFeedDir: id.optional(),
});
export type ReleaseFeedSettings = z.infer<typeof ReleaseFeedSettingsSchema>;

export function validateKbPrimaryConfig(
  input: unknown,
  options?: { allowTestOverride?: boolean },
) {
  return (options?.allowTestOverride ? kbPrimaryConfigBase : KbPrimaryConfigSchema).safeParse(input);
}

export function resolveKbPrimaryConfig(config: KbPrimaryConfig) {
  return {
    host: config.host,
    fallbackHost: config.fallbackHost ?? DEFAULT_KB_PRIMARY_FALLBACK_HOST,
    helperCommand: config.helperCommand ?? DEFAULT_KB_PRIMARY_HELPER_COMMAND,
    enabled: config.enabled ?? true,
    transport: config.transport ?? ("ssh" as const),
  };
}

export const KbWriteMode = z.enum(["sync-publish", "read-only"]);
export type KbWriteMode = z.infer<typeof KbWriteMode>;
export const KbSyncPublishResult = z.object({
  status: z.enum(["ok", "failed", "skipped", "pending"]),
  at: timestamp,
  commitSha: z.string().nullable(),
  paths: z.array(id),
  detail: z.string(),
  usedTailscale: z.boolean(),
  reason: z.enum(["unregistered_remote"]).optional(),
  queueId: id.optional(),
  includesPriorUncommitted: z.array(id).optional(),
});
export type KbSyncPublishResult = z.infer<typeof KbSyncPublishResult>;
export const KbSyncState = z.enum([
  "not_git_repo",
  "read_only",
  "up_to_date",
  "fast_forwarded",
  "ff_blocked_by_local_changes",
  "fetch_failed",
  "diverged",
  "publish_failed",
  "local_ahead_unpublished",
  "dirty_working_tree",
  "index_rebuild_failed",
  "inspect_pending",
  "inspect_failed",
  "publish_pending",
]);
export type KbSyncState = z.infer<typeof KbSyncState>;
export const KbSyncPrimaryStatusSchema = z.object({
  host: id,
  route: z.enum(["direct", "tailscale", "none"]).optional(),
  reachable: z.boolean(),
  lastContactAt: z.string().optional(),
  mirrorHead: z.string().optional(),
  mirrorAgeMs: z.number().nonnegative().optional(),
  offlineSinceAt: z.string().optional(),
  circuitOpenUntil: z.string().optional(),
  lastWriteId: z.string().optional(),
  lastWriteStatus: z.enum(["ok", "failed", "unknown", "pending"]).optional(),
});
export type KbSyncPrimaryStatus = z.infer<typeof KbSyncPrimaryStatusSchema>;
export const KbSyncStatus = z.object({
  healthy: z.boolean(),
  state: KbSyncState,
  writeMode: KbWriteMode,
  isGitRepo: z.boolean(),
  dirtyCount: count,
  aheadCount: count,
  behindCount: count,
  dirtyEssenceCount: count.optional(),
  dirtyOtherCount: count.optional(),
  pendingPublishPaths: z.array(id).optional(),
  syncScriptState: z.string().nullable(),
  lastPublish: KbSyncPublishResult.nullable(),
  summary: z.string(),
  actionHint: z.string().nullable(),
  checkedAt: timestamp,
  primary: KbSyncPrimaryStatusSchema.optional(),
});
export const KbSyncStatusSchema = KbSyncStatus;
export type KbSyncStatus = z.infer<typeof KbSyncStatus>;

export const KB_DIRECT_WRITE_PROTECTED_DOCS = ["体检.md", "想法台账.md"] as const;

export function isKbDirectWriteProtectedDoc(
  relPath: string,
  protectedDocs: readonly string[] = KB_DIRECT_WRITE_PROTECTED_DOCS,
): boolean {
  const normalized = relPath.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  const base = normalized.split("/").at(-1) ?? normalized;
  return protectedDocs.includes(normalized) || protectedDocs.includes(base);
}

export const SafeSettings = z
  .object({
    kbDir: id,
    kbWriteMode: KbWriteMode,
    kbPublishRemote: id,
    theme: z.enum(["system", "light", "dark"]),
    locale: id,
    defaultAgent: id,
    defaultModel: id,
    defaultScheduleEntryId: id.nullable(),
    defaultScheduleModelId: id.nullable(),
    defaultPermissionMode: PermissionMode,
    projectDefaultAgents: z.record(z.string(), z.string()),
    spotlightShortcut: z.string().trim().min(1).max(120),
    spotlightEnabled: z.boolean(),
    audioChimes: z.boolean(),
    preventSleepWhileWorking: z.boolean(),
    autoArchiveOnSuccess: z.boolean(),
    notifications: z
      .object({
        desktop: z.boolean(),
        onComplete: z.boolean(),
        onApproval: z.boolean(),
        onError: z.boolean(),
      })
      .partial(),
    lennyAutoResume: lennyResumeSettings.partial(),
    claudeThrottle: z
      .object({ minIntervalMs: z.number(), maxPerMinute: z.number(), maxPerHour: z.number() })
      .partial(),
    claudeOfficialStopped: z.boolean(),
    gatewayPrimaryUrl: id,
    gatewayRole: z.enum(["primary", "secondary", "standalone"]),
    gatewayFallbackTimeoutMs: z.int().min(100).max(30000),
    synHubCodeMode: SynHubCodeModeSettingsSchema.partial(),
  })
  .partial();
export type SafeSettings = z.infer<typeof SafeSettings>;
export const SafeSettingsPatch = SafeSettings.strict();
export type SafeSettingsPatch = z.infer<typeof SafeSettingsPatch>;
export function resolveNotificationSettings(value: unknown) {
  const flags = z.record(z.string(), z.unknown()).safeParse(value);
  const raw = flags.success ? flags.data : {};
  return {
    desktop: raw.desktop === true, onComplete: raw.onComplete === true,
    onApproval: raw.onApproval === true, onError: raw.onError === true,
  };
}

export const CreateProjectRequest = z.object({
  name: id,
  cwd: id,
  defaultPermissionMode: PermissionMode.nullish(),
  enableProjectAssistant: z.boolean().optional(),
  workspaceGroupId: id.nullish().optional(),
});
export const UpdateProjectRequest = CreateProjectRequest.omit({ cwd: true }).extend({ archived: z.boolean() }).partial().strict();

export type UpdateProjectRequest = z.infer<typeof UpdateProjectRequest>;
export const ProjectArchiveState = z.enum(["active", "archiving", "archived"]);
export type ProjectArchiveState = z.infer<typeof ProjectArchiveState>;
export const ProjectRecord = CreateProjectRequest.extend({
  archived: z.boolean().optional(),
  archiveState: ProjectArchiveState.optional(),
  archiveEpoch: count.optional(),
  archiveBatchId: id.nullish().optional(),
  assistantBotId: id.nullish(),
  assistantDisabled: z.boolean().optional(),
  effectivePermissionMode: PermissionMode.optional(),
  projectId: id,
  machineId: id,
  isSystem: z.boolean().default(false),
  createdAt: timestamp,
  updatedAt: timestamp,
});

const singleLine = z.string().trim().regex(/^[^\r\n]*$/, "请填写单行文本");
export const CreateWorkflowRequest = z.object({
  title: singleLine.min(1, "请填写标题"), source: singleLine.optional(), body: z.string().trim().min(1, "请填写步骤正文"),
});
export const UpdateWorkflowRequest = CreateWorkflowRequest.partial();
export const WorkflowItem = z.object({
  id,
  title: z.string(),
  source: z.string(),
  summary: z.string(),
  body: z.string(),
  scope: z.enum(["global", "project"]).optional(),
  filePath: z.string().optional(),
  projectId: id.optional(),
  projectName: z.string().optional(),
  readonly: z.boolean().optional(),
});
export const WorkflowsPayload = z.object({
  docPath: z.string(), exists: z.boolean(), updatedAt: timestamp.nullable(), items: z.array(WorkflowItem),
  kbSync: KbSyncPublishResult.optional(),
});
export type CreateWorkflowRequest = z.infer<typeof CreateWorkflowRequest>;
export type UpdateWorkflowRequest = z.infer<typeof UpdateWorkflowRequest>;
export type WorkflowItem = z.infer<typeof WorkflowItem>;
export type WorkflowsPayload = z.infer<typeof WorkflowsPayload>;

export const CreateThreadRequest = z.object({
  useWorktree: z.boolean().optional(), worktreeBaseBranch: id.optional(),
  permissionMode: PermissionMode.nullish(),
  workflowIds,
  openingDocs: OpeningDocsSelection.optional(),
  projectId: id,
  entryId: id,
  modelId: id.optional(),
  effort: z.string().nullable().optional(),
  title: id.optional(),
  originKind: originKind.optional(),
  originId: id.optional(),
  botId: id.optional(),
  previousThreadId: id.optional(),
  parentThreadId: id.optional().describe("Optional parent thread ID (e.g. from $SYN_V2_THREAD_ID) to fold this AI-spawned subagent into the right Subagent panel"),
  bootstrapContext: z.string().optional(),
});

export const EXTERNAL_FORBIDDEN_CREATED_BY: ReadonlySet<string> = new Set([
  "room_dispatch",
  "harness_closeout_auto",
  "harness_align_docs",
]);

export const SpawnSubagentRequest = z.object({
  task: z.string().trim().min(1),
  title: id.optional(),
  projectId: id.optional(),
  parentThreadId: id.optional(),
  entryId: id.default("lenny"),
  modelId: id.optional(),
  effort: id.optional(),
  permissionMode: PermissionMode.optional(),
  workflowIds: z.array(id).max(8).optional(),
  useWorktree: z.boolean().optional(),
  requestId: z.uuid().optional(),
  createdBy: z.string().refine(
    (value) => !EXTERNAL_FORBIDDEN_CREATED_BY.has(value.trim()),
    "系统保留来源不可由普通消息入口指定",
  ).optional(),
});
export type SpawnSubagentRequest = z.infer<typeof SpawnSubagentRequest>;

export const SessionMcpRequest = z.object({ disabledMcpNames: z.array(id).max(200) });
export const UpdateThreadRequest = z.object({
  permissionMode: PermissionMode.nullish(),
  parentThreadId: id.nullish(),
  title: id.optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  favorited: z.boolean().optional(),
  entryId: id.optional(),
  modelId: id.nullable().optional(),
  effort: z.string().nullable().optional(),
  queuedCount: count.optional(),
});

export type MachineDescriptor = z.infer<typeof MachineDescriptor>;
export type AcpModelDescriptor = z.infer<typeof AcpModelDescriptor>;
export type AcpEntryDescriptor = z.infer<typeof AcpEntryDescriptor>;
export type CreateProjectRequest = z.infer<typeof CreateProjectRequest>;
export type ProjectRecord = z.infer<typeof ProjectRecord>;
export type CreateThreadRequest = z.infer<typeof CreateThreadRequest>;
export type UpdateThreadRequest = z.infer<typeof UpdateThreadRequest>;
