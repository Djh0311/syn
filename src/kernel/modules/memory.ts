import { recordCleanOpportunityIfTracked, recordReworkOccurrence } from "../evolution/reworkEvolution";
import { classifyKbDocumentTier, wrapUntrustedReferenceBlock, getKbRecallStatus, recordKbArtifactCitation, recordProactiveClipRecall } from "../memory/kbRecallPolicy";
import { KbArtifactCitationEventSchema, KbProactiveRecallEventSchema } from "../../shared/contracts/kbRecall";
import { recordProjectFact, clearedByFact, listProjectFacts } from "../memory/projectFactStore";
import { isLocalNodeRef } from "../../shared/nodeIdentity";
import { isOwnerPersonalActionAuthorized } from "../agent/userOriginPolicy";
import { MorningService, listDistillMaterials } from "../memory/morningReport";
import { handleMorningInstruct, handleMorningInstructBatch, isHighRiskInstruction, parseMorningInstructionIntent } from "../memory/morningInstructionRouter";
import { resolveArtifactWorkspaceRoots } from "../memory/decisionHelpers";
import {
  MORNING_DECISIONS_LEDGER_REL,
  buildDeliveryHints,
  findCompanionDecisionContext,
  localDay,
  readMorningDecisionReceipts,
  syncThreadBusEventToMorning,
  updateReceiptFollowUp,
} from "../memory/decisionCoordinator";
import {
  handleMorningDecisionFollowUp,
  resolveMorningDecisionIntent,
} from "../memory/decisionFollowUp";
import { runMorningRehearsal } from "../memory/morningRehearsal";
import { queryCrossProjectOverview } from "../crossProjectRead";
import { isMorningOrchestratorOwner, isReadOnlyMachine } from "../config";
import {
  MorningBriefingOrchestrator,
  MorningOrchestrateRequestSchema,
} from "../memory/morningOrchestrator";
import { buildDistillDigest, normalizeTargetRelPath, resolveDistillMaterialItem } from "../memory/distillApply";
import { hashContent } from "../memory/markdownStore";
import { RedlineBlockedError } from "../../infra/gateway/redlineGate";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { splitLegacyModelEffort } from "../../shared/modelIdentity";
import { assertEntryModelEnabled, isEntryModelDisabled } from "../gateway/modelEnablementGuard";
import { ClaudeCliRunner } from "../claudeAdapter";
import { buildThreadContextStateView, readLegacyThreadContextSafe } from "../agent/openingDocsState";
import { Rpc } from "../acpRpc";
import { automationAllowed } from "../botManager";
import type { Entry } from "../acpEntries";
import type { DistillModelRunner } from "../memory";
import fs from "node:fs";
import { defineDomain } from "./domain";
import type { KernelContext, DomainRequest } from "./context";
import { docPath as renewalPath } from "../memory/renewals";
import {
  clipInboxRelPath,
  extractHttpUrl,
  formatClipMarkdownEntry,
  type MascotClipPayload,
} from "../../shared/contracts/mascot";
import path from "node:path";
import { z } from "zod";
import * as P from "../../shared/protocol";
import { httpError } from "../db";

const clipAppendQueues = new WeakMap<object, Promise<unknown>>();
function assertKbDirectWriteAllowedForDir(dir: string | undefined, relPath: string): void {
  let protectedDocs: readonly string[] = P.KB_DIRECT_WRITE_PROTECTED_DOCS;
  if (typeof dir === "string" && dir.trim().length > 0 && isUnifiedConfigInitialized(dir)) {
    try {
      const configured = readCommittedUnifiedConfig(dir).domains.permissions.protectedKbDocs;
      if (configured !== undefined) {
        protectedDocs = configured;
      }
    } catch (err) {
      console.warn("[memory] 读取统一配置 protectedKbDocs 失败，回退默认受保护文档列表:", err);
    }
  }
  if (P.isKbDirectWriteProtectedDoc(relPath, protectedDocs)) {
    const fileName = relPath.trim().split(/[/\\]/).at(-1) ?? relPath;
    if (fileName.toLowerCase() === "想法台账.md") {
      throw new RedlineBlockedError("capability", "想法台账.md 已废止，受保护档案禁止 AI 直接改写");
    }
    throw new RedlineBlockedError("capability", `受保护档案《${fileName}》禁止 AI 直接改写`);
  }
}
function enqueueClipAppend<T>(key: object, task: () => Promise<T>): Promise<T> {
  const prev = clipAppendQueues.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  clipAppendQueues.set(
    key,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}
function createProjectWorkspaceResolver(
  db: KernelContext["db"],
  localMachineId: string,
  localNodeId?: string,
  engine?: KernelContext["engine"],
) {
  const localIdentity = { machineId: localMachineId, nodeId: localNodeId };
  const isLocal = (ref?: string | null) => !ref || isLocalNodeRef(ref, localIdentity);
  return (locator: {
    projectId?: string;
    projectName?: string;
    nodeId?: string;
    threadId?: string;
    artifactRelPath?: string;
  }): string | undefined => {
    if (locator.nodeId && !isLocalNodeRef(locator.nodeId, localIdentity)) return undefined;
    try {
      const projects = typeof db?.projects === "function" ? db.projects() : [];
      let matchedProject: { projectId: string; cwd: string; machineId?: string | null } | undefined;
      if (locator.projectId) {
        matchedProject = projects.find((p) => p.projectId === locator.projectId && isLocal(p.machineId));
        if (!matchedProject && typeof db?.project === "function") {
          const proj = db.project(locator.projectId);
          if (proj && isLocal(proj.machineId)) matchedProject = proj;
        }
      }
      if (!matchedProject && locator.threadId && typeof db?.threads === "function") {
        const foundThread = db.threads().find((t) => t.threadId === locator.threadId);
        if (foundThread) {
          matchedProject = projects.find((p) => p.projectId === foundThread.projectId && isLocal(p.machineId));
        }
      }
      const needle = locator.projectName?.trim().toLowerCase();
      if (!matchedProject && needle) {
        const matches = projects.filter(
          (p) => !p.isSystem && isLocal(p.machineId) && p.name.trim().toLowerCase() === needle,
        );
        if (matches.length === 1) matchedProject = matches[0];
      }
      if (!matchedProject) return undefined;
      const worktree = locator.threadId
        ? engine?.meta?.read?.()?.threads?.[locator.threadId]?.worktree
        : undefined;
      const candidateRoots = resolveArtifactWorkspaceRoots(matchedProject.cwd, worktree);
      const rel = locator.artifactRelPath?.trim();
      if (rel) {
        for (const root of candidateRoots) {
          const normRoot = path.resolve(root);
          const abs = path.resolve(normRoot, rel);
          if ((abs === normRoot || abs.startsWith(normRoot + path.sep)) && fs.existsSync(abs)) {
            return root;
          }
        }
      }
      return candidateRoots[0];
    } catch {
      return undefined;
    }
  };
}

export async function handle(ctx: KernelContext, req: DomainRequest): Promise<any> {
  const { store, db, memory, publishMemory, syncRenewalNotifications, getOverview, ledger } = ctx;
  const { section, id, action, sub, rest, url, method, data } = req;
  if (section === "memory" && id === "project-facts" && !action && method === "POST") {
    if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "只读节点不能更新项目事实");
    const result = recordProjectFact(ctx.dir, data, db, ctx.store);
    const { fact } = result;
    if (fact.sourceKind !== "ai_inference") {
      try {
        const issueKey = `${fact.projectId}:${fact.topicKey}`;
        if (fact.status === "rework") {
          recordReworkOccurrence(ctx.dir, {
            issueKey, title: `${fact.topicKey} 返工`, summary: fact.summary,
            threadId: fact.sourceThreadId ?? "project-fact", itemId: fact.sourceItemId ?? fact.id,
            ownerQuote: fact.ownerQuoteExcerpt?.trim() || fact.sourceItemId || fact.id, at: fact.ownerQuoteAt ?? fact.updatedAt,
            projectId: fact.projectId, sourceKind: fact.sourceKind,
            sourceRefs: fact.sourceThreadId && fact.sourceItemId
              ? [`thread:${fact.sourceThreadId}#${fact.sourceItemId}`] : [`fact:${fact.id}`],
          }, { db, store: ctx.store, decisionIds: result.clearedDecisionIds });
        } else if (fact.status === "done") {
          recordCleanOpportunityIfTracked(ctx.dir, issueKey, fact.updatedAt, fact.projectId, result.clearedDecisionIds);
        }
      } catch (error) {
        console.warn("[memory] 项目事实已保存，返工记录联动失败", error);
      }
    }
    for (const key of result.clearedNotificationIds)
      ctx.bus.emit({ type: "notification-resolved", notification: db.notification(key) });
    publishMemory("record_project_fact", true);
    return result;
  }
  if (
    section === "memory" &&
    id === "distill" &&
    action === "items" &&
    sub &&
    rest.length === 1 &&
    rest[0] === "resolve" &&
    method === "POST"
  ) {
    const body = P.ResolveDistillItemRequest.parse(data);
    const approvedByGavel = Boolean(req.consumedGavel);
    const resolved = await resolveDistillMaterialItem(
      decodeURIComponent(sub),
      approvedByGavel
        ? { ...body, gavelToken: body.gavelToken || req.current().options.gavelTicketId || "gavel-confirmed" }
        : { ...body, gavelToken: undefined },
      {
        store: memory,
        workflows: ctx.workflows,
        toolbox: ctx.toolbox,
        localMachine: ctx.machine.machineId,
      },
    );
    if (!resolved.alreadyResolved) {
      const target = resolved.item.resolution.appliedTarget;
      const touchedRenewals =
        Boolean(resolved.changeId) &&
        ((target?.kind === "kb" && normalizeTargetRelPath(target.relPath) === renewalPath) ||
          (target?.kind === "tool_or_service" &&
            Boolean(target.kbMirrorPath) &&
            normalizeTargetRelPath(target.kbMirrorPath!) === renewalPath));
      if (touchedRenewals) syncRenewalNotifications();
      publishMemory("distill-resolve", true);
    }
    return resolved;
  }
  if (rest.length) throw httpError(404, "Not found");
  if (url.pathname === "/api/memory/distill/digest" && method === "GET") {
    const query = z
      .object({ date: z.iso.date().optional(), since: z.iso.date().optional() })
      .parse(Object.fromEntries(url.searchParams));
    return buildDistillDigest({
      date: query.date,
      since: query.since,
      store: memory,
      threads: db.threads(),
      projects: db.projects(),
    });
  }
  if(url.pathname==="/api/memory/distill/materials" && method==="GET")
    return listDistillMaterials(memory,P.MaterialQuery.parse(Object.fromEntries(url.searchParams)));
  if(section==="overview" && id==="morning-report" && !sub) {
    const localNodeId = ctx.nodeConfigs?.().find((n) => n.isLocal)?.nodeId;
    const morning=new MorningService(memory,ledger,createProjectWorkspaceResolver(db, ctx.machine.machineId, localNodeId, ctx.engine));
    if(!action && method==="GET") {
      await ctx
        .ensureKbMirrorFresh?.({ waitBudgetMs: 1200 })
        .catch((err) => console.warn("晨报读取前同步降级:", err));
      const report = morning.report(P.MorningQuery.parse(Object.fromEntries(url.searchParams)).date);
      if (!report.pendingFollowUps) {
        const allReceipts = readMorningDecisionReceipts(memory);
        const pendingFollowUps = Object.values(allReceipts)
          .filter((r) => r.status !== "revoked" && r.followUp?.phase === "awaiting_confirmation")
          .map((r) => {
            const fallbackDate = r.decidedAt.slice(0, 10);
            const matchedCtx = findCompanionDecisionContext(memory, r.decisionId, fallbackDate);
            const title = (matchedCtx?.decision.title || r.subQuestionClause || r.sourceText || r.decisionText || "").trim();
            return {
              decisionId: r.decisionId,
              reportDate: matchedCtx?.companion.date ?? fallbackDate,
              ...(r.projectName ? { projectName: r.projectName } : {}),
              ...(title ? { title } : {}),
              followUp: r.followUp!,
            };
          });
        if (pendingFollowUps.length > 0) {
          return { ...report, pendingFollowUps };
        }
      }
      return report;
    }
    if (action === "rehearsal" && method === "POST") {
      const parsed = z
        .object({
          day: z.iso.date().optional(),
          nowIso: z.string().optional(),
          nowMs: z.number().finite().optional(),
          activeWindowDays: z.number().int().positive().max(90).optional(),
          rehearsalDir: z.string().min(1).optional(),
          staleInventoryDays: z.number().int().positive().max(365).optional(),
        })
        .optional()
        .parse(data && typeof data === "object" && Object.keys(data).length ? data : undefined);
      const parsedNowMs = parsed?.nowMs ?? (parsed?.nowIso ? Date.parse(parsed.nowIso) : undefined);
      if (parsed?.nowIso && !Number.isFinite(parsedNowMs)) {
        throw httpError(400, "无效的 nowIso 时间格式");
      }
      return runMorningRehearsal(ctx, {
        ...(parsed?.day ? { day: parsed.day } : {}),
        ...(parsedNowMs !== undefined ? { nowMs: parsedNowMs } : {}),
        ...(parsed?.activeWindowDays !== undefined ? { activeWindowDays: parsed.activeWindowDays } : {}),
        ...(parsed?.rehearsalDir ? { rehearsalDir: parsed.rehearsalDir } : {}),
        ...(parsed?.staleInventoryDays !== undefined ? { staleInventoryDays: parsed.staleInventoryDays } : {}),
      });
    }
    if (action === "undo" && method === "POST") {
      const parsedUndo = P.MorningUndoRequest.parse(data);
      const today = localDay(new Date());
      if (parsedUndo.date && parsedUndo.date < today) {
        throw httpError(409, "历史晨报仅支持只读查看，不可再批示或撤销");
      }
      const undoReport = morning.report(parsedUndo.date);
      const undoEntry = undoReport.changes.find((c) => c.entryId === parsedUndo.entryId);
      if (undoReport.date < today || (undoEntry?.timestamp && localDay(new Date(undoEntry.timestamp)) < today)) {
        throw httpError(409, "历史晨报仅支持只读查看，不可再批示或撤销");
      }
      const out = morning.undo(parsedUndo, !!req.morningConfirmed);
      req.onReceipt?.((receipt) => {
        memory.saveMorningAction(out.entryId, out.changeId, receipt.auditId);
        publishMemory("undo_morning_change", true);
        return { auditId: receipt.auditId };
      });
      return out;
    }
    if (action === "decide" && method === "POST") {
      const parsed = P.MorningDecideRequest.parse(data);
      const callerCanAuthorize =
        Boolean(req.consumedGavel) ||
        isOwnerPersonalActionAuthorized({
          caller: req.auth?.caller,
          headers: req.headers,
        });
      const isDeferOrRevoke =
        parsed.kind === "revoke" || parsed.resolution === "deferred" || parsed.resolution === "rejected" ||
        parsed.kind === "reject_artifact" || Boolean(parsed.retryDeliveryOf);
      if (!isDeferOrRevoke && !req.consumedGavel && !parsed.decisionId?.startsWith("evo:")) {
        const matchedDecision = parsed.decisionId
          ? findCompanionDecisionContext(memory, parsed.decisionId, parsed.reportDate)?.decision
          : undefined;
        const matchedOption = parsed.optionId && matchedDecision
          ? matchedDecision.options.find((o) => o.optionId === parsed.optionId)
          : undefined;
        if (!matchedOption || (matchedOption.resolution !== "deferred" && matchedOption.resolution !== "rejected")) {
          const combinedText = [parsed.decision, parsed.userVerbatim].filter(Boolean).join("；");
          const intentAction = parseMorningInstructionIntent(combinedText, "instruct", matchedDecision);
          const decisionForRisk = matchedOption && matchedDecision ? { ...matchedDecision, options: [matchedOption] } : matchedDecision;
          const risk = isHighRiskInstruction(combinedText, decisionForRisk, { action: intentAction });
          const highRiskOpt =
            intentAction !== "defer" && intentAction !== "revoke" && intentAction !== "acknowledge" && intentAction !== "rework" &&
            Boolean(parsed.requiresHighRiskConfirm || matchedOption?.requiresHighRiskConfirm);
          if (risk.highRisk || highRiskOpt) {
            if (!callerCanAuthorize) throw httpError(403, "仅本人可执行高危晨报拍板操作");
            throw Object.assign(httpError(428, risk.reason ?? "该操作涉及费用、权限或高风险操作，须本人落槌确认后方可执行"), {
              code: "HIGH_RISK_CONFIRM_REQUIRED", highRiskRequired: true, highRiskReason: risk.reason,
            });
          }
        }
      }
      const out = morning.decide(parsed, undefined, { callerCanAuthorize, gavelApproved: Boolean(req.consumedGavel) });
      const safeFlushPending = async (opts?: { postDispatch?: boolean }): Promise<{
        status: "ok" | "skipped" | "pending" | "failed" | "unknown";
        detail?: string;
        raw?: P.KbSyncPublishResult;
      }> => {
        if (!ctx.memory?.flushPending) return { status: "skipped" };
        try {
          const res = await ctx.memory.flushPending();
          if (!res) return { status: "skipped" };
          return {
            status: res.status as "ok" | "skipped" | "pending" | "failed" | "unknown",
            detail: res.detail,
            raw: res,
          };
        } catch (err) {
          const errStatus =
            (err as { status?: number; statusCode?: number })?.status ??
            (err as { statusCode?: number })?.statusCode;
          if (!opts?.postDispatch && errStatus === 409) throw err;
          const detail = err instanceof Error ? err.message : String(err);
          console.warn("[memory] flushPending threw during morning decide:", detail);
          return { status: opts?.postDispatch ? "failed" : "unknown", detail };
        }
      };
      const applyVersionedFollowUp = async (
        followUpReq: z.infer<typeof P.MorningDecideRequest>,
        receipt: P.MorningDecisionReceipt,
        hints: ReturnType<typeof buildDeliveryHints>,
        kbSync?: P.KbSyncPublishResult,
      ) => {
        const fu = await handleMorningDecisionFollowUp(ctx, {
          request: followUpReq,
          receipt,
          hints,
          kbSync,
          callerCanAuthorize,
        });
        const alreadyRecordedInInitialBatch =
          fu.followUp.phase === "recorded" &&
          !fu.delivery &&
          receipt.intent === "record" &&
          receipt.followUp?.phase === "recorded";
        if (!alreadyRecordedInInitialBatch) {
          const updatedReceipt = updateReceiptFollowUp(
            memory,
            receipt.decisionId,
            fu.followUp,
            out.changeId,
            receipt.decidedAt,
            fu.delivery,
            receipt.decisionRev,
          );
          out.decisionReceipt = updatedReceipt ?? {
            ...receipt,
            intent: fu.followUp.intent,
            followUp: fu.followUp,
            ...(fu.delivery ? { threadDelivery: fu.delivery } : {}),
          };
          const postSync = await safeFlushPending({ postDispatch: true });
          if (postSync.raw && postSync.status !== "skipped") {
            out.kbSync = {
              ...postSync.raw,
              paths: Array.from(new Set([...(out.kbSync?.paths ?? []), ...(postSync.raw.paths ?? [])])),
            };
          } else if (postSync.status === "failed" || postSync.status === "pending" || postSync.status === "unknown") {
            out.kbSync = {
              status: postSync.status === "pending" ? "pending" : "failed",
              at: new Date().toISOString(),
              commitSha: null,
              paths: Array.from(new Set([...(out.kbSync?.paths ?? []), MORNING_DECISIONS_LEDGER_REL])),
              detail: postSync.detail ?? "主本写入同步失败",
              usedTailscale: false,
            };
          }
        }
        out.followUp = alreadyRecordedInInitialBatch ? (out.decisionReceipt?.followUp ?? fu.followUp) : fu.followUp;
      };
      if (!out.alreadyDecided) {
        const flushed = await safeFlushPending();
        if (flushed.raw && flushed.status !== "skipped") {
          out.kbSync = flushed.raw;
        } else if (flushed.status === "unknown" || flushed.status === "failed" || flushed.status === "pending") {
          out.kbSync = {
            status: flushed.status === "unknown" ? "pending" : flushed.status,
            at: new Date().toISOString(),
            commitSha: null,
            paths: [],
            detail: flushed.detail ?? "主本写入同步结果未知或超时",
            usedTailscale: false,
          };
        }
        const effectiveSyncStatus = flushed.status !== "skipped" ? flushed.status : (out.kbSync?.status as string | undefined);
        const syncUncertain =
          effectiveSyncStatus === "failed" ||
          effectiveSyncStatus === "pending" ||
          effectiveSyncStatus === "unknown";
        if (syncUncertain) {
          if (parsed.kind !== "revoke" && out.decisionReceipt && out.decisionReceipt.status !== "deferred") {
            const intent = resolveMorningDecisionIntent(parsed, out.decisionReceipt);
            const pendingFollowUp: P.MorningDecisionFollowUp = {
              intent,
              phase: "pending_sync",
              questions: [],
              blockedReason: "主本写入同步结果未知或超时，标记为决定待同步，暂不派工",
            };
            let updated: P.MorningDecisionReceipt | undefined;
            if (memory.getStorageMode?.() !== "primary") {
              try {
                updated = updateReceiptFollowUp(
                  memory,
                  out.decisionId,
                  pendingFollowUp,
                  out.changeId,
                  out.decisionReceipt.decidedAt,
                  undefined,
                  out.decisionReceipt.decisionRev,
                );
              } catch (persistErr) {
                console.warn("[memory] persist pending_sync followUp failed:", persistErr);
              }
            }
            out.decisionReceipt = updated ?? { ...out.decisionReceipt, intent, followUp: pendingFollowUp };
            out.followUp = pendingFollowUp;
            req.onReceipt?.((receipt) => {
              memory.saveMorningAction(out.decisionId, out.changeId, receipt.auditId);
              publishMemory("decide_morning_item", true);
              return { auditId: receipt.auditId };
            });
            return { ...out, followUp: pendingFollowUp, ...(out.kbSync ? { kbSync: out.kbSync } : {}) };
          }
          return { ...out, ...(out.kbSync ? { kbSync: out.kbSync } : {}) };
        }
        if (parsed.kind !== "revoke" && out.decisionReceipt && out.decisionReceipt.status !== "deferred") {
          const hints = buildDeliveryHints(memory, parsed, out.decisionReceipt);
          await applyVersionedFollowUp(parsed, out.decisionReceipt, hints, flushed.raw ?? out.kbSync);
        } else {
          out.followUp = {
            intent: "record",
            phase: "recorded",
            assessmentSummary: "仅记档收口，不唤醒执行。",
            questions: [],
          };
        }
      } else if (
        out.decisionReceipt &&
        parsed.kind !== "amend" &&
        out.decisionReceipt.followUp?.phase !== "pending_sync" &&
        (out.decisionReceipt.intent === "record" || out.decisionReceipt.followUp?.phase === "recorded")
      ) {
        out.followUp = out.decisionReceipt.followUp ?? {
          intent: "record",
          phase: "recorded",
          assessmentSummary: "仅记档收口，不唤醒执行。",
          questions: [],
        };
      } else if (
        out.decisionReceipt &&
        out.decisionReceipt.status !== "revoked" &&
        out.decisionReceipt.status !== "deferred" &&
        parsed.kind !== "revoke" &&
        (out.decisionReceipt.followUp?.phase === "pending_sync" ||
          Boolean(parsed.confirmFollowUp) ||
          Boolean(parsed.followUpAnswers?.length) ||
          Boolean(parsed.retryDeliveryOf && !out.decisionReceipt.threadDelivery?.delivered) ||
          (!out.decisionReceipt.followUp && !out.decisionReceipt.threadDelivery))
      ) {
        const savedReceipt = out.decisionReceipt;
        let retryKbSync: P.KbSyncPublishResult | undefined = out.kbSync;
        if (savedReceipt.followUp?.phase === "pending_sync") {
          const retryFlush = await safeFlushPending();
          if (retryFlush.raw && retryFlush.status !== "skipped") {
            out.kbSync = retryFlush.raw;
            retryKbSync = retryFlush.raw;
          } else if (retryFlush.status === "failed" || retryFlush.status === "pending" || retryFlush.status === "unknown") {
            out.kbSync = {
              status: retryFlush.status === "unknown" ? "pending" : retryFlush.status,
              at: new Date().toISOString(),
              commitSha: null,
              paths: out.kbSync?.paths ?? [],
              detail: retryFlush.detail ?? "主本写入同步结果未知或超时",
              usedTailscale: false,
            };
            retryKbSync = out.kbSync;
          }
          const effectiveRetrySync =
            retryFlush.status !== "skipped" ? retryFlush.status : (out.kbSync?.status as string | undefined);
          const mustConfirmPrimary = memory.getStorageMode?.() === "primary";
          const retryBlocked = mustConfirmPrimary
            ? retryFlush.status !== "ok"
            : effectiveRetrySync === "failed" || effectiveRetrySync === "pending" || effectiveRetrySync === "unknown";
          if (retryBlocked) {
            if (!out.kbSync || out.kbSync.status === "ok" || out.kbSync.status === "skipped") {
              out.kbSync = {
                status: retryFlush.status === "failed" ? "failed" : "pending",
                at: new Date().toISOString(),
                commitSha: null,
                paths: out.kbSync?.paths ?? [],
                detail: retryFlush.detail ?? "主本写入同步尚未确认成功，暂不派工",
                usedTailscale: false,
              };
            }
            out.followUp = savedReceipt.followUp;
            return { ...out, followUp: savedReceipt.followUp, ...(out.kbSync ? { kbSync: out.kbSync } : {}) };
          }
        }
        const deliveryInput = P.MorningDecideRequest.parse({
          ...parsed,
          decisionId: savedReceipt.decisionId,
          decision: savedReceipt.decisionText,
          ...(savedReceipt.userVerbatim ? { userVerbatim: savedReceipt.userVerbatim } : {}),
          ...(savedReceipt.optionId ? { optionId: savedReceipt.optionId } : {}),
          ...(savedReceipt.resolution ? { resolution: savedReceipt.resolution } : {}),
          ...(parsed.intent || savedReceipt.intent ? { intent: parsed.intent ?? savedReceipt.intent } : {}),
        });
        const hints = buildDeliveryHints(memory, deliveryInput, savedReceipt);
        const targetNodeId =
          hints.matchedCompanion?.locator.nodeId?.trim() || savedReceipt.sourceNodeId?.trim() || deliveryInput.targetNodeId?.trim();
        const targetThreadId =
          hints.matchedCompanion?.locator.threadId?.trim() || savedReceipt.sourceThreadId?.trim() || deliveryInput.targetThreadId?.trim();
        if (
          (savedReceipt.sourceNodeId?.trim() && targetNodeId && savedReceipt.sourceNodeId.trim() !== targetNodeId) ||
          (savedReceipt.sourceThreadId?.trim() && targetThreadId && savedReceipt.sourceThreadId.trim() !== targetThreadId) ||
          (savedReceipt.sourceApprovalId?.trim() &&
            hints.targetApprovalId?.trim() &&
            savedReceipt.sourceApprovalId.trim() !== hints.targetApprovalId.trim())
        ) {
          throw httpError(409, "历史回执绑定的审批目标与当前投递目标不一致，拒绝跨目标补投");
        }
        const allowApprovalRedelivery =
          !hints.isAuthorizeOnce ||
          Boolean(
            savedReceipt.sourceApprovalId?.trim() &&
              hints.targetApprovalId?.trim() &&
              savedReceipt.sourceApprovalId.trim() === hints.targetApprovalId.trim(),
          );
        if (allowApprovalRedelivery) {
          const isApprovalRedelivery =
            hints.isAuthorizeOnce &&
            (hints.effectiveResolution === "confirmed" ||
              hints.effectiveResolution === "rejected" ||
              savedReceipt.status === "authorized_once");
          if (isApprovalRedelivery && !callerCanAuthorize) {
            throw httpError(403, "请由本人在桌面端审批");
          }
          await applyVersionedFollowUp(deliveryInput, savedReceipt, hints, retryKbSync);
          publishMemory("retry_morning_delivery", true);
        }
      } else if (out.decisionReceipt?.followUp) {
        out.followUp = out.decisionReceipt.followUp;
      }
      req.onReceipt?.((receipt) => {
        if (!out.alreadyDecided) {
          if (out.decisionReceipt?.status !== "deferred") {
            memory.saveMorningAction(out.decisionId, out.changeId, receipt.auditId);
          }
          publishMemory("decide_morning_item", true);
        }
        return { auditId: receipt.auditId };
      });
      return out;
    }
    if (action === "instruct" && method === "POST") {
      const callerCanAuthorize =
        Boolean(req.consumedGavel) ||
        isOwnerPersonalActionAuthorized({ caller: req.auth?.caller, headers: req.headers });
      return handleMorningInstruct(ctx, P.MorningInstructRequest.parse(data), {
        morning,
        callerCanAuthorize,
        gavelApproved: Boolean(req.consumedGavel),
        onReceipt: req.onReceipt,
      });
    }
    if (action === "instruct-batch" && method === "POST") {
      const callerCanAuthorize =
        Boolean(req.consumedGavel) ||
        isOwnerPersonalActionAuthorized({ caller: req.auth?.caller, headers: req.headers });
      return handleMorningInstructBatch(ctx, P.MorningInstructBatchRequest.parse(data), {
        morning,
        callerCanAuthorize,
        gavelApproved: Boolean(req.consumedGavel),
      });
    }
    if (action === "send-feishu" && method === "POST") {
      const query = P.MorningQuery.parse(data && typeof data === "object" ? data : {});
      return new MorningBriefingOrchestrator(ctx).sendFeishuDigestForDay(query.date);
    }
    if (action === "orchestrate" && method === "POST") {
      const parsed = MorningOrchestrateRequestSchema.parse(
        data && typeof data === "object" && Object.keys(data).length ? data : undefined,
      );
      const nowMs = parsed?.nowIso ? Date.parse(parsed.nowIso) : undefined;
      if (parsed?.nowIso && !Number.isFinite(nowMs)) {
        throw httpError(400, "无效的 nowIso 时间格式");
      }
      const orchestrator = new MorningBriefingOrchestrator(ctx);
      return orchestrator.orchestrate({
        ...(parsed?.day ? { day: parsed.day } : {}),
        ...(nowMs !== undefined ? { nowMs } : {}),
        ...(parsed?.activeWindowDays !== undefined ? { windowDays: parsed.activeWindowDays } : {}),
      });
    }
    if (action === "orchestrate-status" && method === "GET") {
      const query = P.MorningQuery.parse(Object.fromEntries(url.searchParams));
      return new MorningBriefingOrchestrator(ctx).getStatus(query.date);
    }
  }
  if (section === "memory") {
    if (id === "state" && !action && method === "GET") return memory.getMemoryStateAsync();
    if (id === "threads" && action && sub === "context") {
      const thread = db.thread(action);
      if (method === "GET") {
        return buildThreadContextStateView({ thread, meta: ctx.engine.meta, memory, store });
      }
      if (method === "PATCH") {
        const current = buildThreadContextStateView({ thread, meta: ctx.engine.meta, memory, store });
        const body = P.UpdateThreadContextRequest.parse(data ?? {});
        const whoamiEnabled = body.whoamiEnabled !== undefined ? body.whoamiEnabled : body.enabled;
        const agentsMdEnabled = body.agentsMdEnabled;
        if (current.firstTurnSent || ["running", "waiting_approval"].includes(thread.status)) {
          return current;
        }
        const legacyFallback = readLegacyThreadContextSafe(memory, action);
        const { updated, state } = ctx.engine.meta.updateThreadOpeningDocs(
          action,
          {
            ...(whoamiEnabled !== undefined ? { whoamiEnabled } : {}),
            ...(agentsMdEnabled !== undefined ? { agentsMdEnabled } : {}),
          },
          { firstTurnSent: current.firstTurnSent, legacyFallback },
        );
        if (updated) {
          if (whoamiEnabled !== undefined && memory.getWriteMode() !== "read-only") {
            try {
              memory.setThreadContextEnabled(action, state.whoamiEnabled);
            } catch (err) {
              console.warn("[memory] legacy setThreadContextEnabled skipped:", action, err);
            }
          }
          publishMemory("thread-context");
        }
        return buildThreadContextStateView({ thread, meta: ctx.engine.meta, memory, store });
      }
    }
    if (id === "history" && action) {
      if (!sub && method === "GET") return memory.getHistoryDetail(action);
      if (sub === "revert" && method === "POST") {
        const {record, written} = memory.revertChangeWithResult(action);
        if (written) {
          if (record.paths.includes(renewalPath)) syncRenewalNotifications();
          publishMemory("history-revert", true);
        }
        return {...record, written};
      }
    }
    if (id === "distill" && action === "thread" && sub && method === "POST") {
      // v0.2.9 B1.4: retired 12k-char blind slicing & pendingConfirmation writes; keeps safe read-only coverage check.
      return ctx.queueMemory("memory.distill", sub, "manual-distill");
    }
  }
  if (section === "memory" && id === "publish-jobs") {
    throw httpError(404, "Not found");
  }
  if (section === "kb" && !sub) {
    if (id === "recall" && action === "status" && method === "GET") return getKbRecallStatus(ctx.dir);
    if (id === "recall" && action === "cite" && method === "POST") {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const { relPath, artifactRef } = KbArtifactCitationEventSchema.omit({ at: true }).strict().parse(data);
      return recordKbArtifactCitation(ctx.dir, relPath, artifactRef);
    }
    // Manual kb_search never counts as a proactive selection. The outer skill confirms actual use separately.
    if (id === "recall" && action === "proactive" && method === "POST") {
      if (isReadOnlyMachine(ctx.dir)) throw httpError(403, "整机只读");
      const { trigger, relPaths } = KbProactiveRecallEventSchema.omit({ at: true })
        .extend({ relPaths: KbProactiveRecallEventSchema.shape.relPaths.min(1) }).strict().parse(data);
      return recordProactiveClipRecall(ctx.dir, trigger, relPaths);
    }
    if (id === "index" && action === "rebuild" && method === "POST") return memory.rebuildSearchIndex();
  }
  if (section === "kb" && id === "clip-append" && !action && method === "POST") {
    const parsed = z
      .object({
        kind: z.enum(["url", "text"]).optional(),
        title: z.string().max(500).optional(),
        url: z.string().max(4000).optional(),
        text: z.string().max(20_000).optional(),
        note: z.string().max(20_000).optional(),
        source: z.enum(["browser", "drop", "clipboard"]).optional(),
        date: z.union([z.string(), z.number()]).optional(),
      })
      .parse(data ?? {});
    const rawUrl = parsed.url?.trim() ?? "";
    const validUrl = rawUrl ? extractHttpUrl(rawUrl) : null;
    if (rawUrl && !validUrl) {
      throw httpError(400, "无效的网页链接地址");
    }
    const rawTitle = parsed.title?.trim().slice(0, 200) ?? "";
    const rawText = parsed.text?.trim() ?? "";
    const rawNote = parsed.note?.trim() ?? "";
    const combinedText =
      rawText && rawNote ? `${rawText}\n\n${rawNote}` : rawText || rawNote || rawTitle || (validUrl ?? "");
    if (!combinedText && !validUrl) {
      throw httpError(400, "剪藏内容不能为空");
    }
    const clipDate = parsed.date !== undefined ? new Date(parsed.date) : new Date();
    if (Number.isNaN(clipDate.getTime())) {
      throw httpError(400, "无效的剪藏日期");
    }
    const clipPayload: MascotClipPayload = {
      kind: parsed.kind ?? (validUrl ? "url" : "text"),
      text: combinedText.slice(0, 20_000),
      ...(validUrl ? { url: validUrl } : {}),
      ...(rawTitle ? { title: rawTitle } : {}),
      ...(parsed.source ? { source: parsed.source } : {}),
    };
    const relPath = clipInboxRelPath(clipDate);
    assertKbDirectWriteAllowedForDir(ctx.dir, relPath);
    memory.assertWritable(relPath);
    const entry = formatClipMarkdownEntry(clipPayload, clipDate);
    const monthHeading = `# 剪藏收件箱 ${clipDate.getFullYear()}-${String(clipDate.getMonth() + 1).padStart(2, "0")}\n\n`;
    const summary =
      clipPayload.kind === "url"
        ? `桌宠保存网页链接：${(clipPayload.title || clipPayload.url || "").slice(0, 60)}`
        : `桌宠保存引用摘录：${clipPayload.text.replace(/\s+/g, " ").slice(0, 60)}`;
    const writer = req.auth.caller === "mcp" || req.auth.caller === "bot" ? "ai" : "user";

    return enqueueClipAppend(memory, async () => {
      await ctx.memory?.prepareForWrite?.();
      const maxAttempts = 3;
      let lastErr: unknown;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let existingContent = "";
        let expectedFileHash: string | undefined;
        try {
          const existing = memory.readDoc(relPath);
          existingContent = existing.content;
          expectedFileHash = hashContent(existing.content);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        }
        const trimmedExisting = existingContent.trimEnd();
        const nextContent = trimmedExisting ? `${trimmedExisting}\n\n${entry}` : `${monthHeading}${entry}`;
        let stagedChange: ReturnType<typeof memory.applyBatchChanges> | undefined;
        try {
          stagedChange = memory.applyBatchChanges(
            [
              {
                relPath,
                content: nextContent,
                ...(expectedFileHash !== undefined ? { expectedFileHash } : {}),
              },
            ],
            { by: writer, summary },
            true,
          );
          const flushed = await ctx.memory?.flushPending?.();
          publishMemory("kb-clip-append", true);
          const updated = memory.readDoc(relPath);
          const kbSync = flushed && flushed.status !== "skipped" ? flushed : stagedChange.kbSync;
          return {
            ok: true,
            ...updated,
            fileHash: hashContent(updated.content),
            changeId: stagedChange.changeId,
            ...(kbSync ? { kbSync } : {}),
          };
        } catch (err) {
          const tracked = ctx.changes?.getStore?.();
          const idx = stagedChange && tracked ? tracked.indexOf(stagedChange) : -1;
          if (idx >= 0) tracked!.splice(idx, 1);
          const status =
            (err as { status?: number; statusCode?: number })?.status ??
            (err as { statusCode?: number })?.statusCode;
          const code = (err as { code?: string })?.code;
          if ((status === 409 || code === "STALE_BASELINE") && attempt + 1 < maxAttempts) {
            lastErr = err;
            continue;
          }
          throw err;
        }
      }
      throw lastErr;
    });
  }
  if (section === "kb" && id === "doc" && !action && ["POST", "PUT", "PATCH"].includes(method)) {
    const rawTarget =
      url.searchParams.get("path") ??
      (typeof data?.relPath === "string" ? data.relPath : typeof data?.path === "string" ? data.path : undefined);
    if (typeof rawTarget === "string" && rawTarget.trim()) {
      assertKbDirectWriteAllowedForDir(ctx.dir, rawTarget);
      memory.assertWritable(rawTarget);
    }
    const payload = z
      .object({
        relPath: z.string().min(1).optional(),
        path: z.string().min(1).optional(),
        content: z.string(),
        summary: z.string().trim().min(1).optional(),
        expectedFileHash: z.string().optional(),
      })
      .parse(data ?? {});
    const target = url.searchParams.get("path") ?? payload.relPath ?? payload.path;
    if (typeof target !== "string" || !target.trim()) {
      throw httpError(400, "缺少目标文档路径 relPath");
    }
    assertKbDirectWriteAllowedForDir(ctx.dir, target);
    memory.assertWritable(target);
    await ctx
      .ensureKbMirrorFresh?.({ waitBudgetMs: 2500, force: true })
      .catch((err) => console.warn("KB 直写前镜像刷新降级继续:", err));
    if (payload.expectedFileHash !== undefined) {
      let currentHash = "";
      try {
        currentHash = hashContent(memory.readDoc(target).content);
      } catch {
        currentHash = "";
      }
      if (currentHash !== payload.expectedFileHash) {
        throw Object.assign(httpError(409, "文档内容已被其他写入更新，请重新读取最新基线后重试"), {
          code: "STALE_BASELINE",
          currentFileHash: currentHash,
        });
      }
    }
    const writer = req.auth.caller === "mcp" || req.auth.caller === "bot" ? "ai" : "user";
    const change = memory.applyBatchChanges(
      [
        {
          relPath: target,
          content: payload.content,
          ...(payload.expectedFileHash !== undefined ? { expectedFileHash: payload.expectedFileHash } : {}),
        },
      ],
      { by: writer, summary: payload.summary ?? `更新 ${target}` },
      true,
    );
    if (change.paths.includes(renewalPath)) syncRenewalNotifications();
    if (memory.getStorageMode() !== "primary") publishMemory("kb-doc-write", true);
    const updated = memory.readDoc(target);
    return {
      ...updated,
      fileHash: hashContent(updated.content),
      changeId: change.changeId,
      ...(change.kbSync ? { kbSync: change.kbSync } : {}),
    };
  }
  if (section === "kb" && id === "doc" && !action && method === "DELETE") {
    const target = url.searchParams.get("path") ?? data.relPath ?? data.path;
    if (typeof target === "string" && target.trim()) {
      assertKbDirectWriteAllowedForDir(ctx.dir, target);
      memory.assertWritable(target);
    }
    throw httpError(405, "不支持删除知识库文档");
  }
  if (section === "kb" && !action && method === "GET") {
    if (id === "shelves") return memory.listShelves();
    if (id === "search" || id === "doc") {
      const freshParam = url.searchParams.get("fresh");
      const currentCall = req.current() as { capabilityId?: string } | undefined;
      const isAiToolRead = currentCall?.capabilityId === "kb_read" || currentCall?.capabilityId === "kb_search";
      let stale = false;
      let syncError: string | undefined;
      const tryRefresh = async (opts: { waitBudgetMs: number; force?: boolean }) => {
        try {
          const syncRes = (await ctx.ensureKbMirrorFresh?.(opts)) as
            | { fresh?: boolean; error?: string | null }
            | undefined;
          if (syncRes && syncRes.fresh === false) {
            stale = true;
            syncError = syncRes.error ?? undefined;
          }
        } catch (err) {
          stale = true;
          syncError = err instanceof Error ? err.message : String(err);
          console.warn("KB 读取同步降级返回本地镜像:", syncError);
        }
      };
      if (freshParam === "1" || freshParam === "true") {
        await tryRefresh({ waitBudgetMs: 1200, force: true });
      } else if (freshParam !== "0" && freshParam !== "false" && (isAiToolRead || id === "doc")) {
        await tryRefresh({ waitBudgetMs: isAiToolRead ? 2500 : 1200 });
      }
      if (id === "search") return memory.searchKb(url.searchParams.get("q") ?? "");
      const doc = memory.readDoc(z.string().min(1).parse(url.searchParams.get("path")));
      const fileHash = hashContent(doc.content);
      const tier = isAiToolRead && classifyKbDocumentTier(doc.relPath, doc.content, doc.shelf);
      return {
        ...doc,
        fileHash,
        ...(tier && tier.untrustedReference ? {
          content: wrapUntrustedReferenceBlock(doc.relPath, doc.content),
          untrustedReference: true, recallTier: tier.recallTier,
        } : {}),
        ...(stale ? { stale: true, ...(syncError ? { syncError } : {}) } : {}),
      };
    }
  }
  if (section === "overview") {
    if (!id && method === "GET") {
      const overview = getOverview();
      const facts = listProjectFacts(ctx.dir);
      return { ...overview, decisions: overview.decisions.filter(d => !clearedByFact(facts, d.projectId, [d.itemId], d.updatedAt)) };
    }
    if (id === "cross-project" && !action && !sub && method === "GET") {
      const parseBool = (raw: string | null): boolean | undefined => {
        if (raw === null) return undefined;
        const normalized = raw.trim().toLowerCase();
        if (normalized === "1" || normalized === "true") return true;
        if (normalized === "0" || normalized === "false") return false;
        return undefined;
      };
      const rawQuestions = url.searchParams
        .getAll("questions")
        .flatMap((v) => v.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
      const query = P.CrossProjectOverviewQuery.parse({
        ...(rawQuestions.length > 0 ? { questions: rawQuestions } : {}),
        ...(url.searchParams.get("depth") ? { depth: url.searchParams.get("depth") } : {}),
        ...(url.searchParams.get("projectId") ? { projectId: url.searchParams.get("projectId") } : {}),
        ...(url.searchParams.get("machineId") ? { machineId: url.searchParams.get("machineId") } : {}),
        ...(parseBool(url.searchParams.get("includeArchived")) !== undefined
          ? { includeArchived: parseBool(url.searchParams.get("includeArchived")) }
          : {}),
        ...(parseBool(url.searchParams.get("includeRemoteNodes")) !== undefined
          ? { includeRemoteNodes: parseBool(url.searchParams.get("includeRemoteNodes")) }
          : {}),
      });
      return queryCrossProjectOverview(ctx, query);
    }
    if (id === "refresh" && !action && method === "POST") {
      if (url.searchParams.get("async") !== "true" || url.searchParams.get("sync") === "true")
        return ctx.queueMemory("overview.refresh");
      const {jobId, started, running} = ctx.startQueuedOverview();
      req.res?.setHeader("X-Syn-Job-Id", jobId);
      return {started, running};
    }
  }
  throw httpError(404, "Not found");
}

export default defineDomain("memory", ["memory", "kb", "overview"], handle, init);

export function createContextFreeAcpRunner(
  dir: string,
  selectEntry: (botId: string, sensitiveProject?: boolean) => { entry?: Entry; modelId?: string | null },
  signal: AbortSignal,
) {
  return {
    async runPrompt({
      prompt, botId = "archive-distiller", maxChars = 2_000_000, sensitiveProject,
    }: Parameters<DistillModelRunner["runPrompt"]>[0] & { sensitiveProject?: boolean }) {
      const { entry, modelId } = selectEntry(botId, sensitiveProject);
      const guard = { dir, sensitiveProject };
      const entryId = entry?.id ?? "UNKNOWN";
      try {
        signal.throwIfAborted();
        if (!entry?.installed || !automationAllowed(entry, dir)) throw Error("没有可用的后台 ACP 入口");
        if (modelId) {
          assertEntryModelEnabled(entry, modelId, guard);
          if (entry.managedCatalog && !entry.models.some((m) => m.modelId === modelId || m.modelId === splitLegacyModelEffort(modelId).modelId)) {
            throw Error(`后台模型「${modelId}」当前不可用或已停用`);
          }
        }
        let text = "",
          sessionId: string | undefined,
          overflow = false;
        const cwd = path.join(dir, "distill-sandbox");
        fs.mkdirSync(cwd, { recursive: true });
        const Runner = entry.transport === "claude-cli" ? ClaudeCliRunner : Rpc;
        const rpc = new Runner(
          entry,
          cwd,
          dir,
          (message) => {
            if (message.id != null) {
              rpc.send({ id: message.id, error: { code: -32601, message: "Unsupported client request" } });
              return;
            }
            const u = message.params?.update;
            if (
              message.method === "session/update" &&
              (entry.transport === "claude-cli" || message.params?.sessionId === sessionId) &&
              u?.sessionUpdate === "agent_message_chunk" &&
              u.content?.type === "text" &&
              typeof u.content.text === "string"
            ) {
              if (text.length + u.content.text.length > maxChars) overflow = true;
              if (!overflow) text += u.content.text;
            }
          },
          () => {},
        );
        const stop = () => {
          void rpc.close().catch((error) => console.error("后台 ACP 关闭失败", error));
        };
        signal.addEventListener("abort", stop, { once: true });
        try {
          await rpc.init();
          const session = await rpc.call("session/new", { cwd, mcpServers: [] });
          sessionId = z.string().min(1).parse(session.sessionId);
          const option = session.configOptions?.find(
            (o: { id: string; category?: string; currentValue?: unknown; options?: Array<{ value: string }> }) =>
              o.category === "model" || o.id === "model",
          );
          if (modelId) {
            const parsedModel = splitLegacyModelEffort(modelId);
            const resolvedModelId = parsedModel.modelId || modelId;
            if (option)
              await rpc.call("session/set_config_option", { sessionId, configId: option.id, value: resolvedModelId });
            else await rpc.call("session/set_model", { sessionId, modelId: resolvedModelId });
            if (parsedModel.effort) {
              const effortOption = session.configOptions?.find(
                (o: { id: string; category?: string; options?: Array<{ value: string }> }) =>
                  o.category === "thought_level" || o.id === "reasoning_effort" || o.id === "effort",
              );
              const supportsEffort = effortOption?.options?.some((opt: { value: string }) => opt.value === parsedModel.effort);
              if (effortOption && supportsEffort) {
                await rpc.call("session/set_config_option", {
                  sessionId,
                  configId: effortOption.id,
                  value: parsedModel.effort,
                });
              }
            }
          } else {
            const currentModel =
              (typeof option?.currentValue === "string" ? option.currentValue : undefined) ??
              (typeof session.models?.currentModelId === "string" ? session.models.currentModelId : undefined) ??
              entry.defaultModelId;
            if (!currentModel && sensitiveProject) throw Error("敏感项目无法确认后台模型");
            if (currentModel && isEntryModelDisabled(entry, currentModel, guard)) {
              const optionList: string[] = Array.isArray(option?.options)
                ? option.options
                    .map((o: { value?: unknown }) => (typeof o?.value === "string" ? o.value : ""))
                    .filter((v: string): v is string => Boolean(v))
                : [];
              const fallbackModel =
                entry.models.find((m) => !isEntryModelDisabled(entry, m.modelId, guard))?.modelId ??
                optionList.find((id: string) => !isEntryModelDisabled(entry, id, guard));
              if (!fallbackModel) throw Error("默认模型已停用且当前入口没有可用的已启用模型");
              if (option)
                await rpc.call("session/set_config_option", { sessionId, configId: option.id, value: fallbackModel });
              else await rpc.call("session/set_model", { sessionId, modelId: fallbackModel });
            }
          }
          const result = await rpc.call(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text: prompt }] },
            120_000,
          );
          if (result.stopReason !== "end_turn" || overflow || !text.trim())
            throw Error("后台 ACP 回复不完整");
          return { ok: true, text, entryId };
        } finally {
          signal.removeEventListener("abort", stop);
          await rpc.close().catch((error) => console.error("后台 ACP 关闭失败", error));
        }
      } catch (error) {
        return { ok: false, text: "", entryId, error: String(error) };
      }
    },
  };
}

// Upgrade only the old built-in templates. Keep the user's sync command, vault
// path and unrelated schedules intact. Scheduler.update also advances scheduleRev.
function migrateBackgroundReports(ctx: KernelContext) {
  if (isReadOnlyMachine(ctx.dir) || typeof ctx.db?.schedules !== "function") return;
  for (const s of ctx.db.schedules()) {
    const daily = s.cron === "35 7 * * *" && s.name.includes("第二大脑") && s.prompt.includes("每日任务说明.md");
    const weekly = s.cron === "0 20 * * 0" && s.name.includes("第二大脑") && s.prompt.includes("每周体检说明.md");
    if (!daily && !weekly) continue;
    const prompt = daily
      ? s.prompt.replace(/并输出\s*4\s*板块《早间驾驶舱》[（(]同步推送 Syn 晨报与飞书[）)]。?$/,
        "。仅后台整理并刷新精华层，将整理收据写入工具/每日任务记录/YYYYMMDD.md。忽略说明中的前台汇报步骤，不生成早报正文，不发送通知、晨报或飞书。")
      : s.prompt.replace(/最后按里面的格式给出报告。?$/,
        "后台静默完成体检并更新体检.md，不发通知或飞书。仅发现异常时在最终回执首行写【体检异常】及原因，供周一晨报引用。");
    if (prompt === s.prompt) continue;
    try {
      ctx.scheduler.update(s.scheduleId, { prompt, name: daily ? s.name.replace(/和?早间驾驶舱/, "（后台整理）") : s.name });
    } catch (error) {
      console.warn("[memory] 后台整理调度升级失败", s.scheduleId, error);
    }
  }
}

function init(ctx: KernelContext) {
  // Before listen(), the node service cannot yet derive a local ID from the bound port.
  ctx.initializeMemory(() => ctx.baseUrl === "" ? [] : ctx.nodeConfigs());
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") ctx.memory.scheduleSearchIndexWarmup?.();
  const id = "memory";
  const { jobs, distill, refreshOverview, runMemoryJob } = ctx;
  migrateBackgroundReports(ctx);
  // v0.2.7: retired thread.archived -> memory.distill auto-distill; v0.2.9 B1.4: retired 12k-char blind pendingConfirmation extraction.
  jobs.registerHandler("memory.distill", (job, { signal }) => {
    if (!ctx.healthy(id)) throw httpError(503, "Memory module unavailable");
    return runMemoryJob(job, signal, async () => {
      const { id: threadId, reason } = z.object({ id: z.string(), reason: z.string() }).parse(job.payload);
      const value = await distill(threadId, reason);
      return ctx.finishDistillation(job.id, value);
    });
  });
  jobs.registerHandler("overview.refresh", (job, { signal }) => {
    if (!ctx.healthy(id)) throw httpError(503, "Memory module unavailable");
    return runMemoryJob(job, signal, async () => {
      const value = await refreshOverview();
      return ctx.finishOverviewJob(job.id, value);
    });
  });
  ctx.events?.on?.("thread.question_answered", id, (raw) => syncThreadBusEventToMorning(ctx, "question", raw));
  ctx.events?.on?.("thread.approval_resolved", id, (raw) => syncThreadBusEventToMorning(ctx, "approval", raw));
  jobs?.registerPeriodic?.({
    id: "morning.briefing.cron",
    intervalMs: 30_000,
    async run() {
      const isTestOrStub =
        Boolean(process.env.VITEST || process.env.NODE_ENV === "test") ||
        process.env.SYN_SMOKE_STUB_SIDE_EFFECTS === "1" ||
        process.env.SYN_DISABLE_MORNING_CRON === "1";
      if (isTestOrStub && process.env.SYN_ENABLE_MORNING_CRON_TEST !== "1") return;
      if (!isMorningOrchestratorOwner(ctx.dir, ctx.machine)) return;
      await new MorningBriefingOrchestrator(ctx).tickAutoSchedule();
    },
  });
}
