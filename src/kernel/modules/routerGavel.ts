import { createHash } from "node:crypto";
import type http from "node:http";
import path from "node:path";
import { hasDesktopUiHeader, isOwnerPersonalActionAuthorized } from "../agent/userOriginPolicy";
import { listReworkEvolution } from "../evolution/reworkEvolution";
import { hashContent } from "../memory/markdownStore";
import { fixedCapabilityGavelCategory } from "../../shared/capabilitySummaries";
import * as P from "../../shared/protocol";
import type { AuditStore } from "../auditStore";
import { httpError, type IndexDb } from "../db";
import { worktreeStatus } from "../gitWorktree";
import {
  resolveProjectVerifyCommandForGavel,
  type ResolvedVerifyCommandForGavel,
} from "../harness/projectVerifyStore";
import {
  assertNotKillingPoracodeHost,
  evaluateOperationalGavel,
  evaluateOpsServiceGavel,
  type FrozenGavelInvocation,
  type GavelCategory,
  type OperationalGavelMatch,
} from "../gavelGate";
import {
  findCompanionDecisionContext,
  localDay,
  readMorningDecisionsLedgerDoc,
} from "../memory/decisionCoordinator";
import { needsDistillResolveGavel } from "../memory/distillApply";
import {
  KB_ESSENCE_PREFIX,
  KB_PROFILE_DOC,
  isProtectedRuleDocPath,
} from "../memory/markdownStorePaths";
import {
  doesMorningTextApproveEvo,
  isHighRiskInstruction,
  parseMorningInstructionIntent,
} from "../memory/morningInstructionRouter";
import { MorningService } from "../memory/morningReport";
import * as O from "../ops";
import { resolveDockerContainerNameForGavel } from "../ops/serviceActions";
import { resolveUserEnvConfig } from "../userEnvConfig";
import type { KernelContext } from "./context";
import { formatThreadGavelSummary } from "./gavelSummaries";
import { resolveLocalOpsMachine } from "./machines";

export { fixedCapabilityGavelCategory };

const verifiedCommandDigests = new WeakMap<object, string>();

export function attachVerifiedCommandDigest(reqData: object, commandDigest: string): void {
  verifiedCommandDigests.set(reqData, commandDigest);
}

export function consumeVerifiedCommandDigest(reqData: object): string | undefined {
  const digest = verifiedCommandDigests.get(reqData);
  if (digest !== undefined) verifiedCommandDigests.delete(reqData);
  return digest;
}

export function resolveHarnessVerifyRunTarget(
  ctx: Pick<KernelContext, "dir" | "db">,
  projectId: string,
  data: unknown,
): ResolvedVerifyCommandForGavel | null {
  const commandId =
    data && typeof data === "object" && typeof (data as { commandId?: unknown }).commandId === "string"
      ? (data as { commandId: string }).commandId.trim()
      : "";
  if (!projectId || !commandId) return null;
  let projectCwd: string;
  try {
    projectCwd = ctx.db.project(projectId).cwd;
  } catch {
    return null;
  }
  return resolveProjectVerifyCommandForGavel(ctx.dir, projectId, projectCwd, commandId);
}

const OPERATIONAL_GAVEL_CAPABILITIES = new Set([
  "create_tool",
  "update_tool",
  "run_tool",
  "start_tool",
  "create_mcp_connection",
  "update_mcp_connection",
  "merge_thread_worktree",
  "discard_thread_worktree",
  "abort_thread_worktree_merge",
  "thread_worktree_cleanup",
]);

/** True only when a normalized KB path refers strictly to `我是谁.md` (with optional `01-精华层/` prefix). */
export function isProfileDocOnlyPath(relPath: string): boolean {
  if (typeof relPath !== "string") return false;
  const clean = relPath.normalize("NFC").replace(/\\/g, "/").trim();
  if (!clean || clean.includes("\0")) return false;
  const normalizedPosix = path.posix.normalize(clean).replace(/^\/+/, "");
  const rawParts = normalizedPosix.split("/").filter((s) => s && s !== ".");
  if (!rawParts.length || rawParts.some((s) => s === "..")) return false;
  let idx = 0;
  while (idx < rawParts.length && rawParts[idx] === KB_ESSENCE_PREFIX) idx++;
  const stripped = (idx > 0 ? rawParts.slice(idx) : rawParts).join("/");
  return stripped.toLowerCase() === KB_PROFILE_DOC.toLowerCase();
}

/** True only when every file touched by a KB history revert is strictly `我是谁.md`. */
export function isProfileOnlyMemoryRevert(
  memory: KernelContext["memory"],
  changeId: string,
): boolean {
  const detail = memory.getHistoryDetail(changeId);
  const paths = [
    ...detail.files.map((f) => f.relPath),
    ...(Array.isArray(detail.paths) ? detail.paths : []),
  ];
  return paths.length > 0 && paths.every((p) => isProfileDocOnlyPath(p));
}

export function hasProtectedMemoryRevertFile(
  memory: KernelContext["memory"],
  changeId: string,
): boolean {
  const detail = memory.getHistoryDetail(changeId);
  return detail.files.some((f) => {
    if (isProtectedRuleDocPath(f.relPath)) return true;
    const normalizedRel = f.relPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/^01-精华层\//, "");
    const lower = normalizedRel.toLowerCase();
    return (
      lower === "教训.md" &&
      ((f.beforeContent && f.beforeContent.includes("已经否决")) ||
        (f.afterContent && f.afterContent.includes("已经否决")))
    );
  });
}

export function isReadOnlyOpsCapabilityCall(
  capId: string | undefined,
  payload: unknown,
  includeServiceStatus = true,
): boolean {
  if (!payload || typeof payload !== "object") return false;
  const action = (payload as Record<string, unknown>).action;
  if (typeof action !== "string") return false;
  if (includeServiceStatus && capId === "ops_service_action") return action === "status";
  if (capId === "g4_call") return ["health", "status", "queue", "results", "history", "describe", "accounts", "instances", "ledger"].includes(action);
  if (capId === "intel_radar_query") {
    return ["status", "digest_status", "claim_status", "candidates", "timers"].includes(action);
  }
  return false;
}

export function operationalGavelFor(
  db: IndexDb,
  id: string,
  input: Record<string, unknown>,
  dataDir?: string,
): OperationalGavelMatch | undefined {
  const isThreadWorktree = id === "create_thread" && input.worktree === true;
  const isDirectOp = OPERATIONAL_GAVEL_CAPABILITIES.has(id) || isThreadWorktree || id.includes(".");
  if (!isDirectOp) return undefined;
  if (typeof input.command === "string") assertNotKillingPoracodeHost(input.command);
  if (input.transport && typeof input.transport === "object") {
    const t = input.transport as { type?: unknown; command?: unknown; args?: unknown[] };
    if (t.type === "stdio" && typeof t.command === "string") {
      assertNotKillingPoracodeHost([t.command, ...(Array.isArray(t.args) ? t.args : [])].join(" "));
    }
  }
  let cwd = typeof input.cwd === "string" ? input.cwd : undefined;
  if (!cwd && isThreadWorktree && typeof input.projectId === "string") {
    try {
      cwd = db.project(input.projectId).cwd;
    } catch {
      /* validated by handler */
    }
  }
  if (!cwd && typeof input.threadId === "string" && id.includes("worktree")) {
    try {
      cwd = db.project(db.thread(input.threadId).projectId).cwd;
    } catch {
      /* validated by handler */
    }
  }
  const userEnv = dataDir ? resolveUserEnvConfig(dataDir).ops : undefined;
  return evaluateOperationalGavel({
    capabilityId: id,
    ...input,
    mutating: true,
    ...(cwd ? { cwd } : {}),
    ...(userEnv
      ? {
          protectedServices: userEnv.protectedServices,
          protectedPaths: userEnv.protectedPaths,
          businessContainerPatterns: userEnv.businessContainerPatterns,
        }
      : {}),
  });
}

export interface RouterGavelDeps {
  ctx: KernelContext;
  db: IndexDb;
  audit: AuditStore;
  getCallState: () => {
    capabilityId?: string;
    directRoute?: boolean;
    auth: { caller: string };
    headers?: Record<string, string | string[] | undefined>;
  } | undefined;
}

export interface OriginalDesktopGavelFlags {
  originalDesktopUiAuthorized: boolean;
  originalDirectRoute: boolean;
  originalOwnerActionDenied: boolean;
}

const OWNER_ONLY_LEGACY_REMOTE_CAPABILITIES = new Set([
  "instruct_morning_item",
  "overview.instruct.post",
  "decide_morning_item",
  "overview.decide.post",
  "evolution.post",
  "issue_token",
  "revoke_token",
]);

/** Resolve original desktop-UI authorization, direct-route, and owner-denial flags when freezing a gavel ticket (zero privilege escalation). */
export function resolveOriginalDesktopGavelFlags(call?: {
  capabilityId?: string;
  directRoute?: boolean;
  auth?: { caller?: string };
  headers?: http.IncomingHttpHeaders;
}): OriginalDesktopGavelFlags {
  const caller = call?.auth?.caller ?? "";
  const isDirect = Boolean(call && (!call.capabilityId || call.directRoute === true));
  const ownerAuthorized = isOwnerPersonalActionAuthorized({
    caller,
    headers: call?.headers,
    viaCapability: !isDirect,
  });
  const originalDesktopUiAuthorized =
    isDirect &&
    ["desktop", "desktop_ui", "remote"].includes(caller) &&
    hasDesktopUiHeader(call?.headers) &&
    ownerAuthorized;
  const originalOwnerActionDenied = !ownerAuthorized;
  return {
    originalDesktopUiAuthorized,
    originalDirectRoute: isDirect,
    originalOwnerActionDenied,
  };
}

/** Enforce cross-machine confirm authority and legacy remote ticket checks across both auto-execute and confirm-only paths. */
export function assertGavelConfirmAllowedForFrozen(
  frozen: Pick<FrozenGavelInvocation, "originalCaller" | "originalDesktopUiAuthorized" | "capabilityId"> | undefined,
  confirmCaller: string | undefined,
): void {
  if (!frozen || frozen.originalCaller !== "remote") return;
  if (confirmCaller === "legacy") {
    throw Object.assign(httpError(403, "旧版访问口令不可确认跨机桌面落槌票据"), {
      code: "GAVEL_DESKTOP_ONLY",
      hint: "请前往 Syn 桌面端确认落槌票据",
    });
  }
  if (
    frozen.originalDesktopUiAuthorized === undefined &&
    frozen.capabilityId &&
    OWNER_ONLY_LEGACY_REMOTE_CAPABILITIES.has(frozen.capabilityId)
  ) {
    throw Object.assign(httpError(409, "该旧版跨机确认单缺少来源身份记录，请重新发起确认"), {
      code: "GAVEL_LEGACY_TICKET_REISSUE",
    });
  }
}

/** Build replay headers and directRoute flag for a confirmed frozen gavel command without escalating non-desktop or downgraded callers. */
export function buildFrozenGavelReplayContext(
  frozen: Pick<
    FrozenGavelInvocation,
    "kind" | "originalCaller" | "originalDesktopUiAuthorized" | "originalDirectRoute" | "originalOwnerActionDenied"
  > & { capabilityId?: string },
  confirmCtx: {
    confirmCaller?: string;
    confirmHeaders?: http.IncomingHttpHeaders;
    fallbackCall?: { auth?: { caller?: string }; headers?: http.IncomingHttpHeaders };
  },
): { forwardedHeaders: http.IncomingHttpHeaders; directRoute: boolean } {
  const confirmCaller = confirmCtx.confirmCaller ?? confirmCtx.fallbackCall?.auth?.caller;
  const confirmHeaders = confirmCtx.confirmHeaders ?? confirmCtx.fallbackCall?.headers;
  const confirmAuthorized = isOwnerPersonalActionAuthorized({
    caller: confirmCaller,
    headers: confirmHeaders,
  });
  const confirmCanRestoreRemoteDesktop = confirmAuthorized && confirmCaller !== "legacy";
  if (
    frozen.originalDesktopUiAuthorized === undefined &&
    frozen.originalCaller === "remote" &&
    frozen.capabilityId &&
    OWNER_ONLY_LEGACY_REMOTE_CAPABILITIES.has(frozen.capabilityId)
  ) {
    throw Object.assign(httpError(409, "该旧版跨机确认单缺少来源身份记录，请重新发起确认"), {
      code: "GAVEL_LEGACY_TICKET_REISSUE",
    });
  }
  const forwardedHeaders: http.IncomingHttpHeaders = {};
  if (frozen.originalOwnerActionDenied === true) {
    forwardedHeaders["x-syn-internal-capability"] = "1";
  } else {
    const allowDesktopReplay =
      frozen.originalDesktopUiAuthorized === true &&
      (frozen.originalCaller === "remote" ? confirmCanRestoreRemoteDesktop : confirmAuthorized);
    if (allowDesktopReplay) {
      forwardedHeaders["x-syn-desktop-ui"] = "1";
    }
  }
  const directRoute =
    frozen.originalDirectRoute !== undefined ? frozen.originalDirectRoute : frozen.kind === "http";
  return {
    forwardedHeaders,
    directRoute,
  };
}

/** True only for direct desktop UI HTTP edits (never capabilities, MCP, CLI, subagent, or agent turns). */
export function isDesktopDirectPersonalEdit(
  call?: {
    capabilityId?: string;
    directRoute?: boolean;
    auth: { caller: string };
    headers?: Record<string, string | string[] | undefined>;
  },
): boolean {
  // `/api/kb/doc` and `/api/memory/history/:id/revert` run via `dispatch` (where `directRoute` is unset),
  // while capability/command invocations set `capabilityId` and strip `x-syn-desktop-ui`.
  // Never trust `legacy`, `remote`, `cli`, `mcp`, `bot`, `feishu`, or subagent callers with a client-supplied header.
  if (!call || call.capabilityId) return false;
  if (call.auth.caller !== "desktop" && call.auth.caller !== "desktop_ui") return false;
  if (!isOwnerPersonalActionAuthorized({ caller: call.auth.caller, headers: call.headers, viaCapability: false })) {
    return false;
  }
  let hasDesktopUi = false;
  for (const [key, value] of Object.entries(call.headers ?? {})) {
    const lower = key.toLowerCase();
    const hit = Array.isArray(value) ? value.some((entry) => entry.trim() === "1") : typeof value === "string" && value.trim() === "1";
    if (lower === "x-syn-internal-capability" && hit) return false;
    if (lower === "x-syn-desktop-ui" && hit) hasDesktopUi = true;
  }
  return hasDesktopUi;
}

export async function resolveRouterGavelDecision(
  deps: RouterGavelDeps,
  id: string,
  input: Record<string, unknown>,
): Promise<OperationalGavelMatch | undefined> {
  const { ctx, db, audit, getCallState } = deps;

  if (id === "projects.harness-verify.run") {
    const projectId = typeof input.projectId === "string" ? input.projectId : "";
    const commandId = typeof input.commandId === "string" ? input.commandId : "";
    let resolved: ResolvedVerifyCommandForGavel | null = null;
    if (
      typeof input.command === "string" &&
      typeof input.cwd === "string" &&
      typeof input.commandDigest === "string" &&
      (input.kind === "check" || input.kind === "test")
    ) {
      resolved = {
        projectId,
        commandId,
        name: typeof input.name === "string" ? input.name : commandId,
        kind: input.kind,
        scope: input.scope === "full" ? "full" : "partial",
        command: input.command,
        cwd: input.cwd,
        commandDigest: input.commandDigest,
      };
    } else if (projectId && commandId) {
      resolved = resolveHarnessVerifyRunTarget(ctx, projectId, { commandId });
    }
    if (!resolved) {
      throw httpError(404, "未找到已登记的验收命令");
    }
    assertNotKillingPoracodeHost(resolved.command);
    const match = operationalGavelFor(
      db,
      id,
      {
        ...input,
        command: resolved.command,
        cwd: resolved.cwd,
        kind: resolved.kind,
        commandDigest: resolved.commandDigest,
      },
      ctx.dir,
    );
    return match
      ? {
          ...match,
          bind: {
            commandId: resolved.commandId,
            commandDigest: resolved.commandDigest,
            command: resolved.command,
            cwd: resolved.cwd,
            kind: resolved.kind,
          },
        }
      : undefined;
  }

  if (id === "discard_thread_worktree" && typeof input.threadId === "string") {
    let liveThread: P.ThreadRecord | undefined;
    try { liveThread = db.thread(input.threadId); } catch { /* validated by handler */ }
    if (liveThread?.archived) throw httpError(409, "对话已归档，请先取消归档恢复后再操作工作副本");
    const wt = ctx.engine.meta.requireReadable().threads[input.threadId]?.worktree;
    if (wt) {
      if (wt.status === "handed_off") throw Object.assign(Error("工作副本已交给子对话，请在子对话中继续"), { status: 409 });
      const status = await worktreeStatus(db.project(db.thread(input.threadId).projectId).cwd, wt);
      if (status.hasUnmergedChanges) {
        return {
          category: "destructive_delete",
          summary: formatThreadGavelSummary(db, "discard_worktree", input.threadId),
        };
      }
    }
  }
  if (id === "update_thread" && input.archived === true) {
    const call = getCallState();
    if (call?.directRoute && ["desktop", "remote", "legacy"].includes(call.auth.caller)) return undefined;
    return { category: "archive_item", summary: formatThreadGavelSummary(db, "archive", input.threadId) };
  }
  if (id === "threads.delete" || id === "delete_thread") {
    const call = getCallState();
    if (call && (!call.capabilityId || call.directRoute) && ["desktop", "legacy"].includes(call.auth.caller)) {
      return undefined;
    }
    return { category: "destructive_delete", summary: formatThreadGavelSummary(db, "delete", input.threadId) };
  }
  if (id === "gateway_account_reset_quota") {
    const call = getCallState();
    if (call?.directRoute && call.auth.caller === "desktop") return undefined;
    return { category: "spend_or_billing", summary: "重置账号额度计数" };
  }
  if (id === "undo_action" && typeof input.id === "string") {
    const record = audit.get(input.id);
    const kbRevertProtected = (() => {
      if (record?.undoSpec?.kind !== "kb-revert") return false;
      const changeIds = record.undoSpec.changeIds ?? (record.undoSpec.changeId ? [record.undoSpec.changeId] : []);
      for (const cid of changeIds) {
        try {
          if (hasProtectedMemoryRevertFile(ctx.memory, cid)) return true;
        } catch {
          // Let governance.ts verify if detail exists.
        }
      }
      return false;
    })();
    if (
      record &&
      record.status !== "undone" &&
      (record.capabilityId === "approve_whoami_proposal" ||
        (record.capabilityId === "undo_morning_change" && record.gavelTicketId) ||
        kbRevertProtected)
    ) {
      return { category: "identity_or_rules", summary: "撤销个人画像或规矩修改" };
    }
  }
  if (id === "kb_write" || id === "kb.post" || id === "kb.put" || id === "kb.patch") {
    const rawRelPath =
      typeof input.kbRelPath === "string"
        ? input.kbRelPath
        : typeof input.relPath === "string"
          ? input.relPath
          : typeof input.path === "string"
            ? input.path
            : "";
    if (id !== "kb_write" && isDesktopDirectPersonalEdit(getCallState()) && isProfileDocOnlyPath(rawRelPath)) {
      return undefined;
    }
    const normalized = path.posix.normalize(rawRelPath.trim().replaceAll("\\", "/")).replace(/^\/+/, "");
    const lessons = /(?:^|\/)教训\.md$/.test(normalized);
    if (lessons || isProtectedRuleDocPath(rawRelPath)) {
      let existing: string | undefined;
      try { existing = ctx.memory.readDoc(rawRelPath).content; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" && (error as { status?: number }).status !== 404) throw error;
      }
      if (lessons && !existing?.includes("已经否决") && !String(input.content ?? "").includes("已经否决")) return undefined;
      const expectedFileHash = existing === undefined ? "" : hashContent(existing);
      return {
        category: "identity_or_rules",
        bind: { expectedFileHash },
        summary: `写入受保护长期规则文档（${rawRelPath}），需人工落槌确认`,
      };
    }
  }
  if (
    id === "create_workflow" ||
    id === "update_workflow" ||
    id === "delete_workflow" ||
    id === "workflows.post" ||
    id === "workflows.patch" ||
    id === "workflows.delete"
  ) {
    if (id === "update_workflow" || id === "delete_workflow" || id === "workflows.patch" || id === "workflows.delete") {
      const wfId = typeof input.id === "string" ? input.id : "";
      const existing = wfId ? ctx.workflows?.listWorkflows().items.find((item) => item.id === wfId) : undefined;
      if (existing && (existing.readonly || existing.scope === "project")) {
        throw httpError(403, "项目工作流为只读，请在项目目录维护");
      }
      return {
        category: "identity_or_rules",
        summary:
          id === "delete_workflow" || id === "workflows.delete"
            ? `删除通用工作流${wfId ? `（${wfId}）` : ""}，需人工落槌确认`
            : `修改通用工作流${wfId ? `（${wfId}）` : ""}，需人工落槌确认`,
      };
    }
    return {
      category: "identity_or_rules",
      summary: "新建通用工作流（写入 工作流/*.md），需人工落槌确认",
    };
  }
  const isInstructMorning = id === "instruct_morning_item" || id === "overview.instruct.post";
  const isInstructMorningBatch = id === "instruct_morning_batch" || id === "overview.instruct-batch.post";
  const isDecideMorning = id === "decide_morning_item" || id === "overview.decide.post";
  if (isInstructMorningBatch) {
    const call = getCallState();
    if (!isOwnerPersonalActionAuthorized({ caller: call?.auth?.caller, headers: call?.headers })) {
      throw httpError(403, "仅本人可执行批量晨报批示操作");
    }
    return undefined;
  }
  if (isInstructMorning) {
    const call = getCallState();
    if (!isOwnerPersonalActionAuthorized({ caller: call?.auth?.caller, headers: call?.headers })) {
      throw httpError(403, "仅本人可执行晨报批示操作");
    }
    const rawMode =
      input.mode === "defer" || input.mode === "amend" || input.mode === "revoke" ? input.mode : "instruct";
    if (rawMode === "revoke" || rawMode === "defer") return undefined;
    const rawDecisionId = typeof input.decisionId === "string" ? input.decisionId.trim() : "";
    const rawReportDate = typeof input.reportDate === "string" ? input.reportDate.trim() : undefined;
    const instructionText = typeof input.instructionText === "string" ? input.instructionText.trim() : "";
    const companionCtx = rawDecisionId
      ? findCompanionDecisionContext(ctx.memory, rawDecisionId, rawReportDate)
      : null;
    const matchedDecision = companionCtx?.decision;
    const existingReceipt = rawDecisionId
      ? readMorningDecisionsLedgerDoc(ctx.memory).receipts[rawDecisionId]
      : undefined;
    const evoIssueKey =
      rawDecisionId.startsWith("evo:") && !rawDecisionId.startsWith("evo:retire:")
        ? rawDecisionId.slice(4).trim()
        : "";
    const evoEntry = evoIssueKey
      ? listReworkEvolution(ctx.dir, Date.now(), true).entries.find((item) => item.issueKey === evoIssueKey)
      : undefined;
    const isHighRiskEvoCandidate = Boolean(
      evoEntry &&
        evoEntry.status === "candidate" &&
        (evoEntry.requiresOwnerGavel || evoEntry.riskLevel === "high" || evoEntry.highRiskDomain),
    );
    const action = parseMorningInstructionIntent(instructionText, rawMode, matchedDecision);
    const matchedOption =
      matchedDecision?.category === "authorize_once" && action === "authorize_once"
        ? (matchedDecision.options.find((o) => o.kind === "authorize_once" && o.resolution === "confirmed") ??
          matchedDecision.options.find((o) => o.resolution === "confirmed"))
        : undefined;
    const risk = isHighRiskInstruction(instructionText, matchedDecision, {
      action,
      isHighRiskEvo: isHighRiskEvoCandidate,
      decisionId: rawDecisionId,
      matchedOption,
    });
    if (risk.highRisk) {
      const categoryHint = [instructionText, matchedDecision?.title ?? ""].join(" ");
      const category: GavelCategory =
        /(?:付款|发钱|打款|付钱|给钱|退款|转账|扣费|充值|付费|费用)/.test(categoryHint) ||
        evoEntry?.highRiskDomain === "spend_permission"
          ? "spend_or_billing"
          : /(?:删库|删除|删掉|删数据|删文件|删记录|清库|销毁|覆盖生产)/.test(categoryHint)
            ? "destructive_delete"
            : /(?:改全局规则|改共享规则|共享规则|修改规则|权限|规则)/.test(categoryHint) || isHighRiskEvoCandidate
              ? "identity_or_rules"
              : "architecture_or_service_switch";
      return {
        category,
        summary: risk.reason ?? `高危晨报批示（${matchedDecision?.title ?? rawDecisionId}），须本人落槌确认`,
        bind: {
          decisionId: rawDecisionId,
          reportDate: rawReportDate ?? companionCtx?.companion.date ?? localDay(new Date()),
          instructionTextHash: createHash("sha256").update(instructionText).digest("hex"),
          decisionRev: existingReceipt?.decisionRev ?? 0,
          gavelCategory: category,
          approvalId: matchedDecision?.locator.approvalId ?? (typeof input.targetApprovalId === "string" ? input.targetApprovalId : null),
          optionId: matchedOption?.optionId ?? (typeof input.optionId === "string" ? input.optionId : null),
          resolution: matchedOption?.resolution ?? (typeof input.resolution === "string" ? input.resolution : null),
          targetNodeId: matchedDecision?.locator.nodeId ?? null,
          targetThreadId: matchedDecision?.locator.threadId ?? null,
          targetItemId: matchedDecision?.locator.itemId ?? null,
          companionFinalizedAt: companionCtx?.companion.finalizedAt ?? null,
          ...(isHighRiskEvoCandidate && evoEntry
            ? { issueKey: evoEntry.issueKey, action: "approve", evoUpdatedAt: evoEntry.updatedAt }
            : {}),
        },
      };
    }
    return undefined;
  }
  const isDecideDeferOrRevoke =
    input.kind === "revoke" ||
    input.mode === "revoke" ||
    input.mode === "defer" ||
    input.resolution === "deferred" ||
    input.resolution === "rejected" ||
    input.kind === "reject_artifact" ||
    Boolean(input.retryDeliveryOf);
  if (
    isDecideMorning &&
    !isDecideDeferOrRevoke &&
    !(typeof input.decisionId === "string" && input.decisionId.startsWith("evo:"))
  ) {
    const rawDecisionId = typeof input.decisionId === "string" ? input.decisionId.trim() : "";
    const rawReportDate = typeof input.reportDate === "string" ? input.reportDate.trim() : undefined;
    const decisionText = typeof input.decision === "string" ? input.decision.trim() : "";
    const verbatimText = typeof input.userVerbatim === "string" ? input.userVerbatim.trim() : "";
    const companionCtx = rawDecisionId
      ? findCompanionDecisionContext(ctx.memory, rawDecisionId, rawReportDate)
      : null;
    const matchedDecision = companionCtx?.decision;
    const matchedOption =
      typeof input.optionId === "string" && matchedDecision
        ? matchedDecision.options.find((o) => o.optionId === input.optionId)
        : undefined;
    if (!matchedOption || (matchedOption.resolution !== "deferred" && matchedOption.resolution !== "rejected")) {
      const combinedText = [decisionText, verbatimText].filter(Boolean).join("；");
      const action = parseMorningInstructionIntent(combinedText, "instruct", matchedDecision);
      const risk = isHighRiskInstruction(combinedText, matchedDecision, {
        action,
        decisionId: rawDecisionId,
        resolution: typeof input.resolution === "string" ? input.resolution : undefined,
        matchedOption,
        explicitRequiresHighRiskConfirm: Boolean(input.requiresHighRiskConfirm),
      });
      if (risk.highRisk) {
        const call = getCallState();
        if (!isOwnerPersonalActionAuthorized({ caller: call?.auth?.caller, headers: call?.headers })) {
          throw httpError(403, "仅本人可执行高危晨报拍板操作");
        }
        const existingReceipt = rawDecisionId
          ? readMorningDecisionsLedgerDoc(ctx.memory).receipts[rawDecisionId]
          : undefined;
        const categoryHint = [combinedText, matchedDecision?.title ?? ""].join(" ");
        const category: GavelCategory =
          /(?:付款|发钱|打款|付钱|给钱|退款|转账|扣费|充值|付费|费用)/.test(categoryHint)
            ? "spend_or_billing"
            : /(?:删库|删除|删掉|删数据|删文件|删记录|清库|销毁|覆盖生产)/.test(categoryHint)
              ? "destructive_delete"
              : /(?:改全局规则|改共享规则|共享规则|修改规则|权限|规则)/.test(categoryHint)
                ? "identity_or_rules"
                : "architecture_or_service_switch";
        return {
          category,
          summary: risk.reason ?? `高危晨报拍板（${matchedDecision?.title ?? rawDecisionId}），须本人落槌确认`,
          bind: {
            decisionId: rawDecisionId,
            reportDate: rawReportDate ?? companionCtx?.companion.date ?? localDay(new Date()),
            decisionTextHash: createHash("sha256").update(combinedText).digest("hex"),
            decisionRev: existingReceipt?.decisionRev ?? 0,
            gavelCategory: category,
            approvalId: matchedDecision?.locator.approvalId ?? (typeof input.targetApprovalId === "string" ? input.targetApprovalId : null),
            optionId: matchedOption?.optionId ?? (typeof input.optionId === "string" ? input.optionId : null),
            resolution: matchedOption?.resolution ?? (typeof input.resolution === "string" ? input.resolution : null),
            targetNodeId: matchedDecision?.locator.nodeId ?? null,
            targetThreadId: matchedDecision?.locator.threadId ?? null,
            targetItemId: matchedDecision?.locator.itemId ?? null,
            companionFinalizedAt: companionCtx?.companion.finalizedAt ?? null,
          },
        };
      }
    }
  }
  const decisionId =
    isDecideMorning &&
    typeof input.decisionId === "string" && input.decisionId.startsWith("evo:") && !input.decisionId.startsWith("evo:retire:") &&
    !isDecideDeferOrRevoke
      ? input.decisionId
      : undefined;
  const issueKey = decisionId ? decisionId.slice(4).trim() :
    id === "evolution.post" && input.action === "approve" && typeof input.issueKey === "string" ? input.issueKey.trim() : undefined;
  if (issueKey) {
    const call = getCallState();
    if (!isOwnerPersonalActionAuthorized({ caller: call?.auth?.caller, headers: call?.headers })) {
      throw httpError(403, "仅本人可执行此自进化裁决/纠偏操作");
    }
    const entry = listReworkEvolution(ctx.dir, Date.now(), true).entries.find(item => item.issueKey === issueKey);
    if (entry && (entry.requiresOwnerGavel || entry.riskLevel === "high" || entry.highRiskDomain)) {
      const rawReportDate = typeof input.reportDate === "string" ? input.reportDate.trim() : undefined;
      const companionCtx = decisionId
        ? findCompanionDecisionContext(ctx.memory, decisionId, rawReportDate)
        : null;
      const matchedDecision = companionCtx?.decision;
      const matchedOption =
        typeof input.optionId === "string" && matchedDecision
          ? matchedDecision.options.find((o) => o.optionId === input.optionId)
          : undefined;
      if (decisionId) {
        if (entry.status !== "candidate") return;
        if (
          !doesMorningTextApproveEvo(
            String(input.decision ?? ""),
            decisionId,
            typeof input.resolution === "string" ? input.resolution : undefined,
            input.intent === "rework" || input.kind === "reject_artifact",
          )
        ) {
          return;
        }
      }
      const evoCategory: GavelCategory = entry.highRiskDomain === "spend_permission" ? "spend_or_billing" : "identity_or_rules";
      const existingReceipt = decisionId
        ? readMorningDecisionsLedgerDoc(ctx.memory).receipts[decisionId]
        : undefined;
      return {
        category: evoCategory,
        summary: `批准高风险自进化提案（${entry.title}），须本人落槌确认`,
        bind: {
          ...(decisionId ? { decisionId } : {}),
          issueKey: entry.issueKey,
          action: "approve",
          gavelCategory: evoCategory,
          evoUpdatedAt: entry.updatedAt,
          ...(decisionId
            ? {
                decisionRev: existingReceipt?.decisionRev ?? 0,
                approvalId: matchedDecision?.locator.approvalId ?? null,
                optionId: matchedOption?.optionId ?? (typeof input.optionId === "string" ? input.optionId : null),
                resolution: matchedOption?.resolution ?? (typeof input.resolution === "string" ? input.resolution : null),
                targetNodeId: matchedDecision?.locator.nodeId ?? null,
                targetThreadId: matchedDecision?.locator.threadId ?? null,
                targetItemId: matchedDecision?.locator.itemId ?? null,
                companionFinalizedAt: companionCtx?.companion.finalizedAt ?? null,
              }
            : {}),
        },
      };
    }
  }
  if (id === "undo_morning_change" && typeof input.entryId === "string") {
    const entry = new MorningService(ctx.memory, ctx.ledger)
      .report(P.MorningQuery.parse(input).date)
      .changes.find((e) => e.entryId === input.entryId);
    if (entry?.requiresGavel) return { category: "identity_or_rules", summary: "撤销将修改受保护个人画像、长期规则或已否决的规矩" };
  }
  if (id === "resolve_distill_item" && typeof input.itemId === "string") {
    const parsed = P.ResolveDistillItemRequest.safeParse(input);
    if (parsed.success) {
      const decision = needsDistillResolveGavel(input.itemId, parsed.data, ctx.memory);
      if (decision.requiresGavel) {
        return {
          category: "identity_or_rules",
          summary: decision.reason ?? "修改个人画像或已否决规矩，请确认",
          bind: {
            targetRelPath: decision.targetRelPath ?? decision.targetPath ?? null,
            contentHash: decision.contentHash ?? null,
            ...(decision.targetBinding ? { target: decision.targetBinding } : {}),
          },
        };
      }
    }
  }
  if (id === "ops_dev_state_clean") {
    const parsed = P.OpsDevStateCleanRequest.safeParse(input);
    return parsed.success
      ? O.resolveDevStateCleanGavelMeta(parsed.data, { runner: ctx.opsDeps?.exec })
      : { category: "destructive_delete", summary: "清理开发态资源，请确认" };
  }
  if (id === "ops_service_action") {
    const parsed = P.OpsServiceActionRequest.safeParse(input);
    if (!parsed.success) return undefined;
    let targetForGavel = parsed.data.target;
    if (
      parsed.data.source === "docker" &&
      parsed.data.action !== "status" &&
      /^[0-9a-f]{6,64}$/i.test(targetForGavel.trim())
    ) {
      const resolvedName = await resolveDockerContainerNameForGavel(parsed.data.host, targetForGavel, {
        dataDir: ctx.dir,
        runner: ctx.opsDeps?.exec,
        localMachine: resolveLocalOpsMachine(ctx.machine.osKind),
      });
      if (!resolvedName) {
        return {
          category: "architecture_or_service_switch",
          summary: `未能核实容器 ${parsed.data.target}（${parsed.data.host}）真实名称，为防止误停核心服务需人工落槌确认`,
        };
      }
      targetForGavel = resolvedName;
    }
    const userEnv = resolveUserEnvConfig(ctx.dir).ops;
    const match = evaluateOpsServiceGavel({
      ...parsed.data,
      target: targetForGavel,
      protectedServices: userEnv.protectedServices,
      businessContainerPatterns: userEnv.businessContainerPatterns,
    });
    if (!match) return undefined;
    return { category: match.category, summary: match.summary };
  }
  const operational = operationalGavelFor(db, id, input, ctx.dir);
  if (operational) return operational;
  const fixed: GavelCategory | undefined = fixedCapabilityGavelCategory(id, input);
  return fixed ? { category: fixed, summary: id } : undefined;
}
