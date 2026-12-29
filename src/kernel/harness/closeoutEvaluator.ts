import { isUnifiedConfigInitialized, readCommittedUnifiedConfig, readUnifiedPromptFile } from "../../infra/config/unifiedConfigStore";
import { resolvePromptsHotConfig } from "../../shared/contracts/unifiedConfig";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  AcpConfigOption,
  PendingApproval,
  PermissionMode,
  QueueMessageRequest,
  ThreadRecord,
  ThreadRuntimeInfo,
} from "../../shared/protocol";
import { isPermissionConfigOption } from "../../shared/permissionTranslation";
import { isAttachmentDirectoryOrFile } from "../attachmentPaths";
import { hasPureLaborWorkspace } from "../agent/pureLaborReviewStore";
import { isPureLaborThreadModel, PureLaborSession } from "../agent/pureLaborSession";
import { maybeBackfillProjectToolsOnChange } from "./projectHarnessTools";
import { httpError, now } from "../db";
import type { Entry } from "../acpEntries";
import type { RpcData } from "../acpRpc";
import { ClaudeCliRunner } from "../claudeAdapter";
import { effectiveThreadCwd } from "../gitWorktree";
import {
  canConfigOptionsSupportStrictHostControl,
  ensureStrictHostControlledPermission,
  isAgentPermissionWithinCeiling,
  restoreSessionPermissionConfigValue,
  syncSessionPermissionConfig,
} from "../agent/configOptions";
import {
  inferToolKind,
  isHarnessRestrictedCreatedBy,
  isReadOnlyToolKind,
  isStructuredWriteToolKind,
  type EngineHost,
  type Outcome,
  type RestrictedWriteScope,
  type Session,
  type Turn,
} from "../agent/types";
import {
  captureBlockingPreCommandSnapshot,
  containsPatchDeleteOrMove,
  extractToolTargetPaths,
  readThreadAttribution,
  runWithPreCommandSnapshot,
} from "../agent/workspaceAttribution";
import {
  isBusinessFileForCloseout,
  isHarnessDocPath,
  isStrictHarnessDocsWriteTarget,
} from "./harnessPathClassifier";

const INTERNAL_SYSTEM_BOT_IDS = new Set(["archive-distiller", "daily-summarizer"]);
const READ_ONLY_MODE_TOKENS = new Set(["plan", "read-only", "readonly", "plan-mode", "architect"]);
const savedPreRestrictedConfig = new WeakMap<Session, { configId: string; value: string }>();

function isReadOnlyModeValue(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const norm = raw.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (!norm) return false;
  if (READ_ONLY_MODE_TOKENS.has(norm)) return true;
  return (
    norm.endsWith(":plan") ||
    norm.endsWith("/plan") ||
    norm.endsWith(":architect") ||
    norm.endsWith("/architect")
  );
}

export function isReadOnlyOrPlanMode(
  runtime?: ThreadRuntimeInfo,
  liveConfigOptions?: readonly AcpConfigOption[],
  threadPermissionMode?: unknown,
): boolean {
  if (isReadOnlyModeValue(threadPermissionMode)) return true;
  if (isReadOnlyModeValue(runtime?.mode?.currentModeId)) return true;
  for (const list of [liveConfigOptions, runtime?.configOptions]) {
    for (const opt of list ?? []) {
      const isPermOrMode =
        isPermissionConfigOption(opt) ||
        opt.category === "mode" ||
        opt.id === "mode" ||
        /permission|approval|sandbox|mode/i.test(opt.id);
      if (!isPermOrMode) continue;
      if (isReadOnlyModeValue(opt.currentValue)) return true;
    }
  }
  return false;
}

export type PermissionGateDecision =
  | { action: "allow"; optionId: string; decidedBy: "mode" }
  | { action: "deny"; optionId?: string; reason: string; decidedBy: "system" }
  | { action: "prompt" };

function pickOption(approval: PendingApproval, kinds: readonly string[]): string | undefined {
  for (const kind of kinds) {
    const hit = approval.options.find((o) => o.kind === kind);
    if (hit) return hit.optionId;
  }
  return undefined;
}

function selectRestrictedAllowOrDeny(
  approval: PendingApproval,
  effectivePermissionMode: PermissionMode,
): PermissionGateDecision {
  const allowOnce = pickOption(approval, ["allow_once"]);
  if (!allowOnce) {
    return {
      action: "deny",
      optionId: pickOption(approval, ["reject_once", "reject_always"]),
      reason: "受限文档回合仅允许单次授权（allow_once），严禁永久授权（allow_always），已拒绝执行",
      decidedBy: "system",
    };
  }
  if (effectivePermissionMode === "bypass" || effectivePermissionMode === "auto") {
    return { action: "allow", optionId: allowOnce, decidedBy: "mode" };
  }
  return { action: "prompt" };
}

/**
 * Evaluates a `session/request_permission` callback against both the thread's live
 * parent-clamped `effectivePermissionMode` and any active kernel `restrictedWriteScope`.
 * Never elevates the thread's own `effectivePermissionMode`.
 */
export function evaluateToolPermissionGate(params: {
  approval: PendingApproval;
  toolKindRaw: unknown;
  toolLocations?: unknown;
  rawInputForPaths?: unknown;
  cwd: string;
  effectivePermissionMode: PermissionMode;
  restrictedWriteScope?: RestrictedWriteScope;
}): PermissionGateDecision {
  const { approval, toolKindRaw, toolLocations, rawInputForPaths, cwd, effectivePermissionMode, restrictedWriteScope } = params;

  if (restrictedWriteScope === "harness_docs_only") {
    const inferredKind = inferToolKind(approval.kind, undefined, approval.title);
    if (inferredKind === "delete" || inferredKind === "move") {
      return {
        action: "deny",
        optionId: pickOption(approval, ["reject_once", "reject_always"]),
        reason: "受限文档回合严禁删除或移动文件",
        decidedBy: "system",
      };
    }

    if (isReadOnlyToolKind(inferredKind)) {
      return selectRestrictedAllowOrDeny(approval, effectivePermissionMode);
    }

    if (isStructuredWriteToolKind(inferredKind)) {
      if (containsPatchDeleteOrMove(rawInputForPaths ?? approval.rawInput) || containsPatchDeleteOrMove(approval.rawInput)) {
        return {
          action: "deny",
          optionId: pickOption(approval, ["reject_once", "reject_always"]),
          reason: "受限文档回合严禁通过补丁删除或移动文件",
          decidedBy: "system",
        };
      }
      const targetPaths = [
        ...new Set([
          ...extractToolTargetPaths(rawInputForPaths ?? approval.rawInput, toolLocations, approval.title),
          ...extractToolTargetPaths(approval.rawInput, toolLocations, approval.title),
        ]),
      ];
      const allValid =
        targetPaths.length > 0 && targetPaths.every((targetPath) => isStrictHarnessDocsWriteTarget(cwd, targetPath));
      if (!allValid) {
        return {
          action: "deny",
          optionId: pickOption(approval, ["reject_once", "reject_always"]),
          reason: "受限收尾回合仅允许修改 docs/harness/** 内文档，已拒绝越界写入",
          decidedBy: "system",
        };
      }
      return selectRestrictedAllowOrDeny(approval, effectivePermissionMode);
    }

    return {
      action: "deny",
      optionId: pickOption(approval, ["reject_once", "reject_always"]),
      reason: "受限收尾回合禁止执行命令行或非文档工具",
      decidedBy: "system",
    };
  }

  const kinds =
    effectivePermissionMode === "bypass"
      ? ["allow_once", "allow_always"]
      : effectivePermissionMode === "auto" &&
          (["read", "search", "edit", "think", "fetch"].includes(approval.kind) ||
            (!toolKindRaw && /^(read file|edit file|search files)$/i.test(approval.title)))
        ? ["allow_once"]
        : [];
  const selected = pickOption(approval, kinds);
  return selected ? { action: "allow", optionId: selected, decidedBy: "mode" } : { action: "prompt" };
}

/**
 * Handles the auto-allow / hard-deny / blocking pre-command snapshot path for a live
 * `session/request_permission` RPC frame. Returns `true` when already resolved without prompting.
 */
export function resolvePermissionRequestViaGate(params: {
  host: EngineHost;
  id: string;
  s: Session;
  turn: Turn;
  rpcId: string | number;
  tool: RpcData;
  approval: PendingApproval;
}): boolean {
  const { host, id, s, turn, rpcId, tool, approval } = params;
  const mode = host.meta.thread(host.db.thread(id)).effectivePermissionMode;
  const gate = evaluateToolPermissionGate({
    approval,
    toolKindRaw: tool.kind,
    toolLocations: tool.locations,
    rawInputForPaths: tool.rawInput,
    cwd: s.cwd,
    effectivePermissionMode: mode,
    restrictedWriteScope: turn.restrictedWriteScope,
  });
  const reqKind = inferToolKind(approval.kind, undefined, approval.title);
  const isUnstructuredCmd = !isReadOnlyToolKind(reqKind) && !isStructuredWriteToolKind(reqKind);
  const reqToolCallId = typeof tool.toolCallId === "string" ? tool.toolCallId : undefined;
  if (gate.action === "allow") {
    runWithPreCommandSnapshot(id, s.cwd, reqToolCallId, isUnstructuredCmd, () => {
      if (s.closing) return;
      s.rpc.send({ id: rpcId, result: { outcome: { outcome: "selected", optionId: gate.optionId } } });
    });
    host.item({
      type: "approval",
      itemId: approval.approvalId,
      threadId: id,
      createdAt: approval.createdAt,
      approval,
      decidedBy: gate.decidedBy,
      decidedPermissionMode: mode,
      optionId: gate.optionId,
    });
    return true;
  }
  if (gate.action === "deny") {
    s.rpc.send({
      id: rpcId,
      result: { outcome: gate.optionId ? { outcome: "selected", optionId: gate.optionId } : { outcome: "cancelled" } },
    });
    host.item({
      type: "approval",
      itemId: approval.approvalId,
      threadId: id,
      createdAt: approval.createdAt,
      approval,
      decidedBy: gate.decidedBy,
      ...(gate.optionId ? { optionId: gate.optionId } : { cancelled: true, cancelledBy: "system" as const }),
    });
    return true;
  }
  if (isUnstructuredCmd) void captureBlockingPreCommandSnapshot(id, s.cwd, reqToolCallId);
  return false;
}

export function hasPendingBackgroundOrSubagentWork(host: EngineHost, id: string, s: Session): boolean {
  if (host.pending(id).length > 0) return true;
  if ((s.turn as (Turn & { asyncContinuation?: boolean }) | undefined)?.asyncContinuation) return true;
  if (s.turn) {
    for (const tool of s.turn.tools.values()) {
      if (tool.status === "in_progress" || tool.status === "pending") return true;
    }
  }
  const metaThreads = host.meta.read().threads;
  for (const [childId, row] of Object.entries(metaThreads)) {
    if (row.parentThreadId === id && host.busy(childId)) return true;
  }
  return false;
}

export async function restorePreRestrictedPermissionIfReady(
  host: EngineHost,
  id: string,
  s: Session,
  entry: Entry,
  opts?: { forceClearRestricted?: boolean },
): Promise<boolean> {
  if (opts?.forceClearRestricted) delete s.lastRestrictedContext;
  if (s.lastRestrictedContext || hasPendingBackgroundOrSubagentWork(host, id, s)) {
    return false;
  }
  const saved = savedPreRestrictedConfig.get(s);
  if (!saved) return false;
  savedPreRestrictedConfig.delete(s);
  if (s.closing || !s.sid || s.rpc instanceof ClaudeCliRunner) return true;
  const thread = host.db.thread(id);
  const effectivePerm = host.meta.resolveEffectivePermissionMode(id, thread.projectId);
  if (isAgentPermissionWithinCeiling(saved.value, effectivePerm)) {
    await restoreSessionPermissionConfigValue(host, id, s, entry, saved);
    return true;
  }
  await syncSessionPermissionConfig(host, id, s, entry, effectivePerm);
  return true;
}

/**
 * Prepares turn permission control before `session/prompt`.
 * Returns `true` when a restricted automatic closeout was skipped/converted into a read-only reminder.
 */
export async function prepareTurnPermissionControl(params: {
  host: EngineHost;
  id: string;
  thread: ThreadRecord;
  entry: Entry;
  s: Session;
  restrictedWriteScope?: RestrictedWriteScope;
  createdBy?: string;
  isInternal?: boolean;
}): Promise<boolean> {
  const { host, id, thread, entry, s, restrictedWriteScope, createdBy, isInternal } = params;
  const metaThread = host.meta.read().threads[id];
  if (restrictedWriteScope) {
    if (isReadOnlyOrPlanMode(metaThread?.runtime, s.configOptions, metaThread?.permissionMode)) {
      if (createdBy === "harness_align_docs") {
        throw httpError(409, "当前对话处于只读/规划模式，不能发起写入文档对齐");
      }
      return true;
    }
    if (s.closing || !s.sid) return false;
    const ctrl = await ensureStrictHostControlledPermission(host, id, s, entry);
    if (!ctrl.ok) {
      if (createdBy === "harness_closeout_auto") {
        emitReadOnlyCloseoutReminder(host, id, [], [], ctrl.reason);
        return true;
      }
      throw httpError(409, ctrl.reason || "当前入口无法确认逐次宿主审批锁定，已拒绝执行一键对齐");
    }
    if (ctrl.previousConfig && !savedPreRestrictedConfig.has(s)) {
      savedPreRestrictedConfig.set(s, ctrl.previousConfig);
    }
    return false;
  }
  if (s.closing || !s.sid) return false;
  if (isInternal && s.lastRestrictedContext) {
    await ensureStrictHostControlledPermission(host, id, s, entry);
    return false;
  }
  delete s.lastRestrictedContext;
  const effectivePerm = host.meta.resolveEffectivePermissionMode(id, thread.projectId);
  const saved = savedPreRestrictedConfig.get(s);
  if (saved) {
    savedPreRestrictedConfig.delete(s);
    if (isAgentPermissionWithinCeiling(saved.value, effectivePerm)) {
      await restoreSessionPermissionConfigValue(host, id, s, entry, saved);
      return false;
    }
  }
  await syncSessionPermissionConfig(
    host,
    id,
    s,
    entry,
    effectivePerm,
    Boolean(thread.botId && metaThread?.permissionMode),
  );
  return false;
}

function hasRealHarnessDirectory(projectCwd: string): boolean {
  let cur = path.resolve(projectCwd);
  for (const seg of ["docs", "harness"]) {
    cur = path.join(cur, seg);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      console.warn("[closeoutEvaluator] lstat docs/harness failed:", cur, err);
      return false;
    }
  }
  return true;
}

function getThreadSafe(host: EngineHost, threadId: string): ThreadRecord | null {
  const dbAny = host.db as EngineHost["db"] & { getThread?: (id: string) => ThreadRecord | null | undefined };
  if (typeof dbAny.getThread === "function") {
    return dbAny.getThread(threadId) ?? null;
  }
  try {
    return host.db.thread(threadId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) {
      console.warn("[closeoutEvaluator] getThread failed:", threadId, err);
    }
    return null;
  }
}

export interface CloseoutEvaluation {
  shouldTrigger: boolean;
  reason: string;
  businessFiles: string[];
  ambiguousPaths: string[];
}

export interface CloseoutEngineSurface {
  busy(id: string): boolean;
  queuedMessages(id: string): readonly unknown[];
  pending(id?: string): readonly unknown[];
  pendingQuestion(id: string): unknown;
  sendMessage(
    id: string,
    input: QueueMessageRequest & { hidden?: boolean },
    allowQueue?: boolean,
  ): { thread: ThreadRecord; runId: string; queued: boolean; deduplicated: boolean };
}

export function evaluateHarnessCloseout(
  engine: Pick<CloseoutEngineSurface, "busy" | "queuedMessages" | "pending" | "pendingQuestion">,
  host: EngineHost,
  threadId: string,
  outcome: Outcome,
): CloseoutEvaluation {
  const empty = (reason: string, ambiguousPaths: string[] = []): CloseoutEvaluation => ({
    shouldTrigger: false,
    reason,
    businessFiles: [],
    ambiguousPaths,
  });

  if (host.isDisposed()) return empty("disposed");
  if (outcome !== "ok") return empty("non_ok_outcome");
  if (engine.busy(threadId)) return empty("busy");
  if (engine.queuedMessages(threadId).length > 0) return empty("queued_messages");
  if (engine.pending(threadId).length > 0) return empty("pending_approval");
  if (engine.pendingQuestion(threadId)) return empty("pending_question");

  const thread = getThreadSafe(host, threadId);
  if (!thread || thread.archived) return empty("missing_or_archived");

  if (thread.originKind !== "user" && thread.originKind !== "bot") return empty("non_top_level_origin");
  if (thread.botId && INTERNAL_SYSTEM_BOT_IDS.has(thread.botId)) return empty("internal_system_bot");

  let project: ReturnType<EngineHost["db"]["project"]>;
  try {
    project = host.db.project(thread.projectId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) {
      console.warn("[closeoutEvaluator] project lookup failed:", thread.projectId, err);
    }
    return empty("project_missing");
  }
  if (project.isSystem) return empty("system_project");

  const metaThread = host.meta.read().threads[threadId];
  if (metaThread?.parentThreadId) return empty("subagent_thread");
  if (metaThread?.closeoutReminderState === "sent" || metaThread?.closeoutReminderState === "pending") {
    return empty("already_triggered");
  }
  if (isReadOnlyOrPlanMode(metaThread?.runtime, host.sessions.get(threadId)?.configOptions, metaThread?.permissionMode)) {
    return empty("readonly_or_plan_mode");
  }

  try {
    const lastUser = host.store
      .read(threadId)
      .findLast((item) => item.type === "user");
    if (lastUser?.type === "user" && isHarnessRestrictedCreatedBy(lastUser.createdBy)) {
      return empty("already_closeout_turn");
    }
  } catch (err) {
    console.warn("[closeoutEvaluator] read transcript failed:", threadId, err);
  }

  const effectiveCwd = effectiveThreadCwd(project.cwd, metaThread?.worktree);
  if (!hasRealHarnessDirectory(effectiveCwd)) return empty("no_harness_dir");

  const touched = host.db.touched(threadId).filter((f) => !isAttachmentDirectoryOrFile(f.relPath));
  let latestConfirmedBusinessUpdatedAt = 0;
  let latestConfirmedHarnessDocUpdatedAt: number | null = null;
  const businessFiles: string[] = [];

  for (const row of touched) {
    const parsedTs = Date.parse(row.updatedAt);
    const ts = Number.isFinite(parsedTs) ? parsedTs : 0;
    if (isBusinessFileForCloseout(row.relPath, project.cwd, host.dir, project.projectId)) {
      businessFiles.push(row.relPath);
      if (ts > latestConfirmedBusinessUpdatedAt) latestConfirmedBusinessUpdatedAt = ts;
    } else if (isHarnessDocPath(row.relPath)) {
      if (latestConfirmedHarnessDocUpdatedAt === null || ts > latestConfirmedHarnessDocUpdatedAt) {
        latestConfirmedHarnessDocUpdatedAt = ts;
      }
    }
  }

  const attribution = readThreadAttribution(host.dir, threadId);
  const ambiguousPaths = attribution?.ambiguousPaths ?? [];

  if (businessFiles.length === 0 || latestConfirmedBusinessUpdatedAt <= 0) {
    return empty(ambiguousPaths.length > 0 ? "ambiguous_only_needs_check" : "no_confirmed_business_changes", ambiguousPaths);
  }

  if (latestConfirmedBusinessUpdatedAt <= (latestConfirmedHarnessDocUpdatedAt ?? 0)) {
    return empty("harness_docs_up_to_date", ambiguousPaths);
  }

  return {
    shouldTrigger: true,
    reason: "business_newer_than_harness_docs",
    businessFiles: businessFiles.sort(),
    ambiguousPaths,
  };
}

function buildCloseoutReminderPrompt(dir: string, businessFiles: readonly string[], ambiguousPaths: readonly string[]): string {
  let guidance: string | undefined;
  try {
    const domains = isUnifiedConfigInitialized(dir) ? readCommittedUnifiedConfig(dir).domains : undefined;
    const prompts = resolvePromptsHotConfig(domains?.["runtime-and-automation"]);
    guidance = prompts.closeoutPromptOverride?.trim() || readUnifiedPromptFile(dir, prompts.closeoutPromptFile ?? "closeout");
  } catch (error) {
    console.warn("[closeout] 无法读取收尾配置，使用默认提醒", error);
  }
  const shownBusiness = businessFiles.slice(0, 12).join("、") + (businessFiles.length > 12 ? ` 等 ${businessFiles.length} 个文件` : "");
  const lines = [
    "[Syn 自动收尾核对（受限单次续轮）]",
    `本对话最近修改了业务文件（${shownBusiness}），且晚于 docs/harness/ 的最近更新时间。`,
    guidance || "请仅核对并按需同步 docs/harness/ 下的项目计划、阶段进度或错题本；若本次改动无需更新文档，请简短说明原因后结束。",
    "安全限制：本轮已由内核锁定为只读核查 + 仅允许写入 docs/harness/**，严禁修改任何业务代码或执行命令行工具。",
  ];
  if (ambiguousPaths.length > 0) {
    const shownAmbiguous = ambiguousPaths.slice(0, 8).join("、");
    lines.push(`另注：以下路径因同工作区并发操作暂标为「待核对」，请勿将其直接当作本对话已确认改动：${shownAmbiguous}`);
  }
  return lines.join("\n");
}

export function emitReadOnlyCloseoutReminder(
  host: EngineHost,
  threadId: string,
  businessFiles: readonly string[],
  ambiguousPaths: readonly string[] = [],
  reason?: string,
): void {
  const shown =
    businessFiles.length > 0
      ? businessFiles.slice(0, 10).join("、") + (businessFiles.length > 10 ? ` 等 ${businessFiles.length} 个文件` : "")
      : "业务文件";
  const parts = [
    `[Syn 收尾提醒] 本对话已修改 ${shown}（晚于 docs/harness/ 最近更新时间）。`,
    reason
      ? `${reason}，已跳过自动 AI 续轮以防止非受控修改；请手动核对并同步 docs/harness/ 文档。`
      : "当前执行器无法确认逐次宿主审批锁定（仅限 docs/harness/**），已跳过自动 AI 续轮；请手动核对并同步 docs/harness/ 文档。",
  ];
  if (ambiguousPaths.length > 0) {
    parts.push(`待核对路径：${ambiguousPaths.slice(0, 8).join("、")}`);
  }
  host.item({
    type: "system_error",
    itemId: randomUUID(),
    createdAt: now(),
    threadId,
    message: parts.join(""),
  });
  host.emitThreadState?.(threadId);
}

export function maybeTriggerHarnessCloseout(
  engine: CloseoutEngineSurface,
  host: EngineHost,
  thread: ThreadRecord,
  outcome: Outcome,
): boolean {
  const threadId = thread.threadId;
  const evaluation = evaluateHarnessCloseout(engine, host, threadId, outcome);
  if (!evaluation.shouldTrigger) return false;

  const existing = host.meta.getCloseoutReminderState(threadId);
  const closeoutRequestId = existing.requestId ?? `harness-closeout:${threadId}`;
  if (!host.meta.claimCloseoutReminder(threadId, closeoutRequestId)) {
    return false;
  }

  let entry: ReturnType<EngineHost["lookup"]> | undefined;
  try {
    entry = host.lookup(thread.entryId);
  } catch (err) {
    console.warn("[closeoutEvaluator] entry lookup failed:", thread.entryId, err);
  }
  const liveSession = host.sessions.get(threadId);
  const runtimeOptions = liveSession?.configOptions ?? host.meta.read().threads[threadId]?.runtime?.configOptions;
  const knownCapabilityChecked = Boolean(
    entry && (entry.transport === "claude-cli" || liveSession?.sid || (runtimeOptions && runtimeOptions.length > 0)),
  );
  if (entry && knownCapabilityChecked && !canConfigOptionsSupportStrictHostControl(entry, runtimeOptions)) {
    host.meta.markCloseoutReminderSent(threadId, closeoutRequestId);
    emitReadOnlyCloseoutReminder(host, threadId, evaluation.businessFiles, evaluation.ambiguousPaths);
    return false;
  }

  const prompt = buildCloseoutReminderPrompt(host.dir, evaluation.businessFiles, evaluation.ambiguousPaths);
  try {
    const sent = engine.sendMessage(
      threadId,
      {
        requestId: closeoutRequestId,
        text: prompt,
        creationSource: "bot",
        createdBy: "harness_closeout_auto",
      },
      false,
    );
    host.meta.markCloseoutReminderSent(threadId, closeoutRequestId);
    return !sent.deduplicated;
  } catch (err) {
    host.meta.rollbackCloseoutReminder(threadId, closeoutRequestId);
    console.warn("[closeoutEvaluator] trigger closeout continuation failed:", threadId, err);
    return false;
  }
}

/** Triggers on-change Harness tools backfill only when the settled turn touched a declared tool root. */
export function runHarnessToolsOnChangeBackfill(
  host: EngineHost,
  thread: ThreadRecord,
  outcome: string,
  settledRunId?: string,
): void {
  try {
    const liveSession = host.sessions?.get(thread.threadId);
    const metaThread = typeof host.meta?.read === "function" ? host.meta.read().threads?.[thread.threadId] : undefined;
    const isReadOnlyOrPlan = isReadOnlyOrPlanMode(
      metaThread?.runtime,
      liveSession?.configOptions,
      metaThread?.permissionMode ?? (thread as { permissionMode?: unknown }).permissionMode,
    );
    let isPureLaborModel = false;
    if (host.dir && typeof host.lookup === "function") {
      try {
        isPureLaborModel = isPureLaborThreadModel(host.dir, thread, host.lookup(thread.entryId));
      } catch (err) {
        console.warn("[closeoutEvaluator] pure-labor check skipped during tools backfill:", thread.threadId, err);
      }
    }
    const isIsolatedOrPureLabor = Boolean(
      liveSession?.rpc instanceof PureLaborSession ||
      (host.dir && hasPureLaborWorkspace(host.dir, thread.threadId)) ||
      isPureLaborModel,
    );
    const runId = settledRunId ?? liveSession?.turn?.runId ?? liveSession?.lastRestrictedContext?.runId;
    maybeBackfillProjectToolsOnChange(host, thread, outcome, { isReadOnlyOrPlan, isIsolatedOrPureLabor, runId });
  } catch (err) {
    console.warn("[closeoutEvaluator] on-change project tools backfill failed:", thread.threadId, err);
  }
}
