import { AiIdeaProposalInputSchema, CascadeCorrectionInputSchema } from "./contracts/evolution";
import { KbArtifactCitationEventSchema, KbProactiveRecallEventSchema } from "./contracts/kbRecall";
import { RecordProjectFactInputSchema } from "./contracts/projectFact";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  formatCapabilitySummary,
  inferCapabilityMutating,
  resolveCapabilityModuleId,
} from "./capabilitySummaries";
import { ApiKeyGroupPolicyUpdateInput } from "./contracts/apiKeyProviders";
import { BrowserActRequestSchema, BrowserInspectRequestSchema } from "./contracts/browser";
import { OfficialAccountRemoveInput } from "./contracts/officialAccounts";
import { InvokeRemoteToolRequest, QueryRemoteToolsRequest } from "./contracts/remoteTools";
import { UnifiedConfigQuerySchema, UnifiedConfigRollbackInputSchema } from "./contracts/unifiedConfig";
import * as P from "./protocol";
import { SpawnSubagentRequest } from "./protocol/core";

export interface SharedCapabilitySpec {
  id: string;
  schema: z.ZodObject;
  description: string;
  moduleId: string;
  permission: "normal" | "gavel" | "redline";
  mutating: boolean;
  workbench: boolean;
  cliOnly?: boolean;
}

const specs: SharedCapabilitySpec[] = [];

function defineSpec<S extends z.ZodRawShape>(
  id: string,
  schema: z.ZodObject<S>,
  opts: {
    description?: string;
    moduleId?: string;
    permission?: "normal" | "gavel" | "redline";
    mutating?: boolean;
    workbench?: boolean;
    cliOnly?: boolean;
  } = {},
): void {
  specs.push({
    id,
    schema,
    description: formatCapabilitySummary(opts.description, id),
    moduleId: opts.moduleId ?? resolveCapabilityModuleId(id),
    permission: opts.permission ?? "normal",
    mutating: typeof opts.mutating === "boolean" ? opts.mutating : inferCapabilityMutating(id),
    workbench: opts.workbench ?? true,
    ...(opts.cliOnly ? { cliOnly: true } : {}),
  });
}

const empty = z.object({});
const id = z.string().min(1);
const thread = z.object({ threadId: id });
const project = z.object({ projectId: id });
const schedule = z.object({ scheduleId: id });
const toolId = z.object({ toolId: id });
const toolboxTarget = z.object({ toolId: id.optional(), name: id.optional() });
const toolboxRunTarget = toolboxTarget.extend({
  action: z.string().min(1).max(64).optional(),
  args: z.record(z.string(), z.unknown()).optional(),
  targetNode: z.string().min(1).max(128).optional(),
});
const message = z
  .object(P.SendMessageRequest.shape)
  .omit({ creationSource: true })
  .partial({ requestId: true })
  .extend(thread.shape);

// Workbench tools (pre-boundary)
defineSpec("ops_devices", empty);
defineSpec("ops_device_detail", z.object({ id: z.string().min(1) }));
defineSpec("ops_scan_run", P.OpsScanRequest);
defineSpec("ops_kb_summary_write", empty);
defineSpec("ops_certs_check", empty);
defineSpec("ops_certs_sync", empty);
defineSpec("ops_monitors", empty);
defineSpec("ops_alerts", empty);
defineSpec("ops_alerts_dispatch", empty);
defineSpec("ops_config_get", empty);
defineSpec("ops_config_update", P.OpsConfigUpdate);
defineSpec("ops_remote_machines_list", empty, {
  moduleId: "machines",
  permission: "normal",
  mutating: false,
});
defineSpec("ops_remote_machine_upsert", P.OpsRemoteMachineInputSchema, {
  moduleId: "machines",
  permission: "normal",
  mutating: true,
});
defineSpec("ops_remote_machine_delete", P.OpsRemoteMachineDeleteRequest, {
  moduleId: "machines",
  permission: "normal",
  mutating: true,
});
defineSpec("ops_schedules", empty);
defineSpec("ops_backup_card", empty);
defineSpec("ops_service_logs", P.OpsLogQuery);
defineSpec("ops_dev_state", z.object({ refresh: z.union([z.boolean(), z.string()]).optional() }), {
  moduleId: "machines",
  permission: "normal",
  mutating: false,
});
defineSpec("ops_backup_run", P.OpsBackupRunRequest, { moduleId: "machines", permission: "normal", mutating: true });
defineSpec("ops_service_action", P.OpsServiceActionRequest, { moduleId: "machines", permission: "normal", mutating: true });
defineSpec("g4_call", P.G4CallRequest, { moduleId: "machines", permission: "normal", mutating: true });
defineSpec("cloud_compute_tasks", P.CloudComputeTasksQuery, { moduleId: "machines", permission: "normal", mutating: false });
defineSpec("cloud_task_dispatch", P.CloudTaskDispatchRequest, { moduleId: "machines", permission: "normal", mutating: true });
defineSpec("cloud_task_finish", P.CloudTaskFinishRequest, { moduleId: "machines", permission: "normal", mutating: true });
defineSpec("intel_radar_query", P.IntelRadarQueryRequest, { moduleId: "machines", permission: "normal", mutating: true });

defineSpec("doctor", empty);
defineSpec("get_startup_context", empty);
defineSpec("get_cross_project_overview", P.CrossProjectOverviewQuery, {
  moduleId: "core",
  permission: "normal",
  mutating: false,
  workbench: true,
});
defineSpec("kb_search", z.object({ query: id }));
defineSpec("kb_recall_status", empty, {
  moduleId: "memory", mutating: false,
  description: "查询剪藏主动召回、成品引用指标及连续 30 天零引用停推状态",
});
defineSpec("kb_recall_proactive", KbProactiveRecallEventSchema.omit({ at: true })
  .extend({ relPaths: KbProactiveRecallEventSchema.shape.relPaths.min(1) }), {
  moduleId: "memory", mutating: true,
  description: "记录晨报、对话开场或视频选题实际主动选入的剪藏，计入 30 天召回指标，手动搜索不记账",
});
defineSpec("kb_recall_cite", KbArtifactCitationEventSchema.omit({ at: true }), {
  moduleId: "memory", mutating: true,
  description: "记录成品实际引用的剪藏及成品位置，更新 30 天引用指标并恢复主动召回",
});
defineSpec("evolution_owner_correction", CascadeCorrectionInputSchema, {
  moduleId: "evolution", mutating: true,
  description: "仅限本人按来源纠偏，标记关联返工条目与项目事实待重核，恢复相关通知",
});
defineSpec("propose_ai_idea", AiIdeaProposalInputSchema.extend({ dryRun: z.boolean().optional() }), {
  moduleId: "evolution", mutating: true,
  description: "向项目想法箱提交 AI 提案，高门槛守门过滤低质或自嗨点子。写入须指定 projectId，dryRun 仅评估",
});
defineSpec("kb_read", z.object({ path: id }));
defineSpec(
  "kb_write",
  z.object({
    relPath: id,
    content: z.string(),
    summary: z.string().trim().min(1).optional(),
    expectedFileHash: z.string().optional(),
  }),
  { moduleId: "memory", permission: "normal", mutating: true },
);
defineSpec("workflows_list", empty);
defineSpec("renewals_list", empty);
defineSpec("record_project_fact", RecordProjectFactInputSchema, { moduleId: "memory", mutating: true });
defineSpec("get_morning_report", P.MorningQuery);
defineSpec("list_distill_materials", P.MaterialQuery);
defineSpec("get_distill_digest", z.object({ date: z.string().optional(), since: z.string().optional() }), {
  moduleId: "memory",
  permission: "normal",
  mutating: false,
});
defineSpec("resolve_distill_item", P.ResolveDistillItemRequest.extend({ itemId: id }), {
  moduleId: "memory",
  permission: "normal",
  mutating: true,
});
defineSpec("undo_morning_change", P.MorningUndoRequest);
defineSpec("decide_morning_item", P.MorningDecideRequest);
defineSpec("instruct_morning_item", P.MorningInstructRequest, { moduleId: "memory", mutating: true });
defineSpec("instruct_morning_batch", P.MorningInstructBatchRequest, { moduleId: "memory", mutating: true });
defineSpec("list_overview_items", empty);
defineSpec("refresh_overview", empty);
defineSpec("distill_thread", thread);

defineSpec("gateway_status", empty);
defineSpec("gateway_account_alias", P.GatewayAccountInputs.alias);
defineSpec("gateway_account_set_preferred", P.GatewayAccountInputs.preferred);
defineSpec("gateway_account_lock", P.GatewayAccountInputs.lock);
defineSpec("gateway_account_pool_toggle", P.GatewayAccountInputs.pool);
defineSpec("gateway_account_delete", P.GatewayAccountInputs.delete);
defineSpec("gateway_account_login", P.GatewayAccountInputs.login);
defineSpec("gateway_account_import", P.GatewayAccountInputs.import);
defineSpec("gateway_account_reset_quota", P.GatewayAccountInputs["reset-quota"]);
defineSpec("gateway_quota_refresh", P.GatewayAccountInputs.refresh);
defineSpec("gateway_accounts_list", z.object({ provider: z.string().optional() }));
defineSpec("gateway_live_feed", empty);
defineSpec("cancel_auto_resume", thread);
defineSpec("gateway_login_status", z.object({ sessionId: z.uuid() }));
defineSpec("gateway_login_cancel", z.object({ sessionId: z.uuid() }));
defineSpec("gateway_account_set_order", P.SetAccountOrderRequest);
defineSpec("gateway_quotas", empty);
defineSpec("gateway_routing", empty, { moduleId: "gateway", permission: "normal", mutating: false });
defineSpec("gateway_realtime_state", P.GatewayRealtimeStateQuery, {
  moduleId: "gateway",
  permission: "normal",
  mutating: false,
});
defineSpec("usage_ledger", empty);
defineSpec("usage_agy_metering", empty);
defineSpec("usage_summary", z.object({ range: P.UsageRange.optional() }));

defineSpec("list_nodes", empty);
defineSpec("query_remote_tools", QueryRemoteToolsRequest, {
  moduleId: "machines", permission: "normal", mutating: false,
});
defineSpec("invoke_remote_tool", InvokeRemoteToolRequest, {
  moduleId: "machines", permission: "normal", mutating: false,
});
defineSpec("list_entries", empty);
defineSpec("list_projects", empty);
defineSpec("get_project", project);
defineSpec("create_project", P.CreateProjectRequest);
defineSpec("update_project", P.UpdateProjectRequest.extend(project.shape));
defineSpec("get_project_git_info", project);
defineSpec("get_project_harness_plan", project, {
  description: "只读读取项目的 Harness 计划、总纲定位、待办清单与最近交接摘要（参数：projectId）",
  moduleId: "conversations",
  permission: "normal",
  mutating: false,
});
defineSpec("get_thread_worktree", thread);
defineSpec("merge_thread_worktree", thread.extend({ removeAfterMerge: z.boolean().optional() }));
defineSpec("abort_thread_worktree_merge", thread);
defineSpec("thread_worktree_cleanup", thread);
defineSpec("discard_thread_worktree", thread);
defineSpec("fork_thread", thread.extend(P.ForkThreadRequest.shape));
defineSpec("compact_thread", thread);
defineSpec("handoff_thread", P.HandoffRequest.extend(thread.shape));
defineSpec("list_threads", project.partial());
export const readThreadInputSchema = thread.extend({
    itemId: id.optional(),
    around: z.number().int().min(0).max(30).optional(),
    userOnly: z.boolean().optional(),
    tail: z.number().int().positive().optional(),
    beforeItemId: id.optional(),
    maxChars: z.number().int().positive().optional(),
});
defineSpec("read_thread", readThreadInputSchema);
export const createThreadDispatchSchema = P.CreateThreadRequest.extend({
  firstMessage: z.object(P.SendMessageRequest.shape).omit({ creationSource: true }).extend({
    requestId: z.uuid().optional().default(() => randomUUID()),
  }).optional(),
});

export function initialDispatchHint(text: string | undefined, pureLabor: boolean): { dispatchHint?: string } {
  if (!text || Array.from(text).length <= 5000) return {};
  return {
    dispatchHint: pureLabor
      ? "首条派工超过 5,000 字，已完整投递。建议主管改传工作副本内可读的相对路径 + 脱敏必要任务事实，隔离纯苦力容器没有宿主工具权限。"
      : "首条派工超过 5,000 字，已完整投递。建议改传文件路径 + 原对话编号，普通子代理可用 read_thread 按需回查。",
  };
}

defineSpec("create_thread", createThreadDispatchSchema);
defineSpec("spawn_subagent", SpawnSubagentRequest.extend({
  task: z.string().min(1).refine((text) => !!text.trim(), "派工任务不能为空"),
}), {
  moduleId: "conversations", permission: "normal", mutating: true,
});
defineSpec("send_message", message.extend({ delivery: z.enum(["auto", "queue", "steer"]).optional() }));
defineSpec("queue_message", message);
defineSpec("steer_thread", message);
defineSpec("wait_threads", P.WaitThreadRequest, {
  description: "Wait until any requested thread is idle or in error.",
});
defineSpec("cancel_thread", thread);
defineSpec("update_thread", P.UpdateThreadRequest.omit({ queuedCount: true }).extend(thread.shape));
defineSpec("list_terminals", empty);
defineSpec(
  "read_terminal",
  z.object({
    terminalId: id,
    afterByte: z.int().nonnegative().optional(),
    maxChars: z.int().nonnegative().optional(),
    stripAnsi: z.boolean().optional(),
  }),
);
defineSpec("list_schedules", empty);
defineSpec("create_schedule", P.CreateScheduleRequest);
defineSpec("update_schedule", P.UpdateScheduleRequest.extend(schedule.shape));
defineSpec("run_schedule", schedule);
defineSpec("delete_schedule", schedule);
defineSpec("list_tools", empty);
defineSpec("create_tool", P.CreateToolRequest);
defineSpec("update_tool", P.UpdateToolRequest.extend(toolId.shape));
defineSpec("start_tool", toolboxRunTarget, { mutating: true });
defineSpec("stop_tool", toolboxTarget);
defineSpec("run_tool", toolboxRunTarget, { mutating: true });
defineSpec("delete_tool", toolId);
defineSpec("read_tool_logs", toolboxTarget);
defineSpec("list_bots", empty);
defineSpec(
  "send_bot_message",
  z.object({
    botId: id,
    text: z.string(),
    attachments: P.MessageAttachments.optional(),
    requestId: z.uuid().optional().default(() => randomUUID()),
    createdBy: z.string().optional(),
    delivery: P.BotMessageDeliveryMode.optional(),
    expectedThreadId: id.optional(),
  }),
);
defineSpec("notify_user", P.CreateNotificationRequest);
defineSpec("open_file_preview", P.OpenFilePreviewRequest);
defineSpec("list_commands", empty);
defineSpec("invoke_command", P.InvokeCommandRequest);

defineSpec("list_capabilities", empty);
defineSpec("list_capability_catalog", P.CapabilityCatalogQuery, {
  moduleId: "governance",
  permission: "normal",
  mutating: false,
});
defineSpec("invoke_capability", z.object({ id, input: z.record(z.string(), z.unknown()).default({}) }));
defineSpec("list_gavel_tickets", empty);
defineSpec("reject_gavel_ticket", z.object({ id, reason: z.string().optional() }));
defineSpec("list_redlines", empty);
defineSpec("list_audit_log", empty);
defineSpec("undo_action", z.object({ id }));
defineSpec("list_trash", empty);
defineSpec("restore_trash_item", z.object({ id }));
defineSpec("list_tokens", empty);
defineSpec("issue_token", P.PublicTokenRecord.pick({ caller: true, label: true }));
defineSpec("revoke_token", P.RevokeTokenRequest);
defineSpec("delete_project", project);
defineSpec("delete_bot", z.object({ botId: id }));
defineSpec("delete_trash_item", z.object({ id }));
defineSpec("purge_expired_trash", empty);

// Post-workbench kernel/CLI tools
defineSpec("recover_module", z.object({ id }), { workbench: false });
defineSpec("list_modules", empty, { workbench: false });
defineSpec("list_jobs", empty, { workbench: false });
defineSpec("retry_job", z.object({ id }), { workbench: false });
defineSpec("cancel_job", z.object({ id }), { workbench: false });
defineSpec("get_settings", empty, { workbench: false });
defineSpec("update_settings", P.SafeSettingsPatch, { workbench: false });
defineSpec("get_unified_config", UnifiedConfigQuerySchema, {
  moduleId: "settingsMcp",
  permission: "normal",
  mutating: false,
  workbench: true,
});
defineSpec(
  "update_unified_config",
  z.object({
    baseRev: z.number().int().nonnegative().optional(),
    domains: z.record(z.string(), z.unknown()).optional(),
    globalRulesMd: z.string().max(200_000).optional(),
    summary: z.string().max(400).optional(),
    localPatch: z.record(z.string(), z.unknown()).optional(),
    machineId: z.string().trim().min(1).max(128).optional(),
  }),
  {
    moduleId: "settingsMcp",
    permission: "normal",
    mutating: true,
    workbench: true,
  },
);
defineSpec("rollback_unified_config", UnifiedConfigRollbackInputSchema, {
  moduleId: "settingsMcp",
  permission: "normal",
  mutating: true,
  workbench: true,
});
defineSpec("list_mcp_connections", empty, { workbench: false });
defineSpec("create_mcp_connection", P.CreateMcpConnectionRequest, { workbench: false });
defineSpec("update_mcp_connection", P.CreateMcpConnectionRequest.partial().extend({ id }), { workbench: false });
defineSpec("delete_mcp_connection", z.object({ id }), { workbench: false });
defineSpec("probe_mcp_connection", P.CreateMcpConnectionRequest.partial().extend({ id: id.optional() }), {
  workbench: false,
});
defineSpec("replay_notifications", P.ReplayNotificationsRequest, { workbench: false });
defineSpec("ack_notifications", P.ConsumerAck, { workbench: false });
defineSpec("dispatch_notification", P.DispatchNotificationRequest, { workbench: false });
defineSpec("get_gavel_ticket", z.object({ id }), { workbench: false });
defineSpec("create_bot", P.CreateBotRequest, { workbench: false });
defineSpec("update_bot", z.strictObject({ ...P.UpdateBotRequest.shape, botId: id }), { workbench: false });
defineSpec("create_workflow", P.CreateWorkflowRequest, { workbench: false });
defineSpec("update_workflow", P.UpdateWorkflowRequest.extend({ id }), { workbench: false });
defineSpec("delete_workflow", z.object({ id }), { workbench: false });
defineSpec("create_renewal", P.CreateRenewalRequest, { workbench: false });
defineSpec("update_renewal", P.UpdateRenewalRequest.extend({ id }), { workbench: false });
defineSpec("delete_renewal", z.object({ id }), { workbench: false });
defineSpec("mark_renewal_renewed", P.MarkRenewedRequest.extend({ id }), { workbench: false });
defineSpec("reconcile_gateway_renewals", P.ReconcileGatewayRenewalsRequest, {
  moduleId: "workflows",
  permission: "normal",
  mutating: true,
  workbench: false,
});
defineSpec("read_queue", thread, { workbench: false });
defineSpec("mutate_queue", z.object({ threadId: P.ThreadRecord.shape.threadId, mutation: P.QueueMutation }), {
  workbench: false,
});
defineSpec("set_session_mcp", P.SessionMcpRequest.extend(thread.shape), { workbench: false });
defineSpec("browser_inspect", BrowserInspectRequestSchema, {
  moduleId: "governance",
  permission: "normal",
  mutating: false,
  workbench: false,
});
defineSpec("browser_act", BrowserActRequestSchema, {
  moduleId: "governance",
  permission: "normal",
  mutating: true,
  workbench: false,
});
defineSpec("official_account_remove", OfficialAccountRemoveInput, {
  moduleId: "gateway",
  permission: "normal",
  mutating: true,
  workbench: false,
});
defineSpec("gateway_apikey_group_policy_update", ApiKeyGroupPolicyUpdateInput, {
  moduleId: "gateway",
  permission: "normal",
  mutating: true,
  workbench: false,
});

export const SHARED_CAPABILITY_SPECS: readonly SharedCapabilitySpec[] = specs;
export const SHARED_CAPABILITY_SPEC_MAP: ReadonlyMap<string, SharedCapabilitySpec> = new Map(
  specs.map((spec) => [spec.id, spec]),
);
export const SHARED_GATEWAY_CONTROL_TOOLS = Object.entries(P.gatewayControlCapabilities).map(
  ([name, spec]) => [name, { schema: spec.input, description: spec.description }] as const,
);
