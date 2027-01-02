import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import * as P from "../../shared/protocol";
import { isLocalNodeRef, resolvePeerNodeByIdentity } from "../../shared/nodeIdentity";
import { RemoteKernelClient } from "../../shared/remoteClient";
import { httpError, type IndexDb } from "../db";
import { assertProjectRunnable, isProjectRecordArchived } from "../projectLifecycle";
import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import {
  deliverDecisionToWaitingThread,
  oneLineDecisionText,
  type DecisionDeliveryContext,
  type DecisionDeliveryHints,
} from "./decisionHelpers";
import { extractAuthenticReworkNote, readMorningDecisionsLedgerDoc, updateReceiptFollowUp } from "./decisionCoordinator";
import type { MarkdownStore } from "./markdownStore";
import { isDedicatedProjectAssistantBot, isMasterControlBot, isMorningEditorBot } from "./projectAssistantFleet";

const CLAIM_SENTINEL = "__claiming__";
const STALE_CLAIM_TTL_MS = 2 * 60 * 1000;
const PROCESS_BOOT_ID = `${process.pid}-${randomUUID().slice(0, 8)}`;
const IN_FLIGHT_JSON = JSON.stringify({ status: "in_flight", pid: process.pid, bootId: PROCESS_BOOT_ID });
const ARCHIVED_MSG = "所属项目已归档，已阻止唤醒或派工。";
const DISCARDED_MSG = "项目助手消息排队后被丢弃，未实际派工，请重试";
const inProcessDispatches = new Map<string, Promise<HandleMorningFollowUpResult>>();

type DecideReq = z.infer<typeof P.MorningDecideRequest>;
type FollowUpTarget = NonNullable<P.MorningDecisionFollowUp["target"]>;
type SkippedReason = P.MorningThreadDeliveryReceipt["skippedReason"];

export function dispatchIdToRequestUuid(dispatchId: string): string {
  const b = Buffer.from(createHash("sha256").update(dispatchId).digest().subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export interface MorningFollowUpAssessmentInput {
  intent: P.MorningDecisionIntent; request: DecideReq; receipt: P.MorningDecisionReceipt;
  hints: DecisionDeliveryHints; target: FollowUpTarget; projectArchived: boolean;
}
export interface MorningFollowUpAssessmentOutput { summary: string; questions: P.MorningFollowUpQuestion[] }
export type MorningFollowUpAssessor = (input: MorningFollowUpAssessmentInput) => Promise<MorningFollowUpAssessmentOutput> | MorningFollowUpAssessmentOutput;
export interface MorningFollowUpContext extends DecisionDeliveryContext {
  db: Pick<IndexDb, "thread"> & Partial<Pick<IndexDb, "sql" | "projects" | "project" | "threads">>;
  bots?: { list(): P.BotRecord[]; sendMessage?: (botId: string, req: P.SendBotMessageRequest) => Promise<P.SendBotMessageResponse> };
  assessMorningDecisionFollowUp?: MorningFollowUpAssessor;
  createRemoteClient?: (node: P.MachineNodeConfig) => Pick<RemoteKernelClient, "snapshot" | "listBots" | "sendBotMessage">;
}
export interface HandleMorningFollowUpParams {
  request: DecideReq; receipt: P.MorningDecisionReceipt; hints: DecisionDeliveryHints;
  kbSync?: P.KbSyncPublishResult | { status: string; detail?: string }; callerCanAuthorize?: boolean; assessor?: MorningFollowUpAssessor;
}
export interface HandleMorningFollowUpResult { followUp: P.MorningDecisionFollowUp; delivery?: P.MorningThreadDeliveryReceipt; idempotentReplay?: boolean }
interface ResolvedTargetInfo { target: FollowUpTarget; isLocal: boolean; projectId?: string; projectArchived: boolean; blockedReason?: string; localSkippedReason?: SkippedReason }
interface DispatchBase {
  intent: P.MorningDecisionIntent; request: DecideReq; receipt: P.MorningDecisionReceipt; hints: DecisionDeliveryHints;
  assessmentSummary?: string; assessedAt: string; questions: P.MorningFollowUpQuestion[]; dispatchId: string; handoffReason?: SkippedReason;
}

let testAssessorOverride: MorningFollowUpAssessor | null = null;
export function setMorningFollowUpAssessorForTest(assessor: MorningFollowUpAssessor | null): void { testAssessorOverride = assessor; }

export function resolveMorningDecisionIntent(
  req: Pick<DecideReq, "intent" | "kind" | "resolution" | "targetThreadId" | "confirmFollowUp" | "followUpAnswers"> & { decisionId?: string },
  receipt?: Pick<P.MorningDecisionReceipt, "intent" | "status" | "resolution" | "sourceThreadId" | "sourceProjectId" | "followUp"> & { decisionId?: string },
  hints?: Pick<DecisionDeliveryHints, "matchedCompanion" | "decisionKind">,
): P.MorningDecisionIntent {
  if ((req.decisionId ?? receipt?.decisionId ?? "").startsWith("evo:")) return "record";
  if (
    req.kind === "revoke" || req.resolution === "deferred" || req.kind === "accept_artifact" ||
    receipt?.status === "revoked" || receipt?.status === "deferred" || receipt?.status === "artifact_accepted"
  ) return "record";
  if (req.kind === "reject_artifact" || receipt?.status === "artifact_rejected") return "rework";
  if (hints?.matchedCompanion?.category === "accept_artifact") {
    if (req.resolution === "rejected" || receipt?.resolution === "rejected" || req.intent === "rework") return "rework";
    return "record";
  }
  if (req.kind !== "amend" && (receipt?.intent === "record" || receipt?.followUp?.phase === "recorded")) return "record";
  if (req.intent === "record" || req.intent === "continue" || req.intent === "rework") return req.intent;
  if (req.resolution === "rejected" || receipt?.resolution === "rejected") return "rework";
  if (req.kind === "authorize_once" || receipt?.status === "authorized_once") return "continue";
  const hasTarget = req.targetThreadId?.trim() || receipt?.sourceThreadId?.trim() || receipt?.sourceProjectId?.trim();
  return hasTarget || req.confirmFollowUp || req.followUpAnswers?.length ? "continue" : "record";
}

export function defaultAssessMorningDecisionFollowUp(_input: MorningFollowUpAssessmentInput): MorningFollowUpAssessmentOutput {
  return { summary: "", questions: [] };
}

function isRecordLocked(req: DecideReq, receipt: P.MorningDecisionReceipt, intent: P.MorningDecisionIntent) {
  if (intent === "record") return true;
  if (req.kind === "amend" || req.kind === "reject_artifact" || receipt.status === "artifact_rejected") return false;
  return receipt.intent === "record" || receipt.followUp?.phase === "recorded";
}
const makeRecorded = (assessedAt: string): HandleMorningFollowUpResult => ({
  followUp: { intent: "record", phase: "recorded", assessmentSummary: "仅记档收口，不唤醒执行。", assessedAt, questions: [] },
});
const makeBlocked = (intent: P.MorningDecisionIntent, target: FollowUpTarget, blockedReason: string, o: { assessmentSummary?: string; assessedAt: string; questions: P.MorningFollowUpQuestion[] }): P.MorningDecisionFollowUp =>
  ({ intent, phase: "blocked", ...(o.assessmentSummary ? { assessmentSummary: o.assessmentSummary } : {}), assessedAt: o.assessedAt, target, questions: o.questions, blockedReason });
const makeDispatched = (p: DispatchBase, target: FollowUpTarget, runId?: string): P.MorningDecisionFollowUp => ({
  intent: p.intent, phase: "dispatched", ...(p.assessmentSummary ? { assessmentSummary: p.assessmentSummary } : {}), assessedAt: p.assessedAt,
  target, questions: p.questions, dispatchId: p.dispatchId, ...(runId?.trim() ? { runId: runId.trim() } : {}), dispatchedAt: new Date().toISOString(),
});
const makeQueued = (p: DispatchBase, target: FollowUpTarget, runId?: string): P.MorningDecisionFollowUp => ({
  intent: p.intent, phase: "ready",
  assessmentSummary: p.assessmentSummary ? `${p.assessmentSummary}（已排入项目助手队列，待真实开工）` : "已排入项目助手队列，待助手真实开工后确认接手。",
  assessedAt: p.assessedAt, target, questions: p.questions, dispatchId: p.dispatchId,
  ...(runId?.trim() ? { runId: runId.trim() } : {}),
});
const inFlightFollowUp = (intent: P.MorningDecisionIntent, dispatchId: string): P.MorningDecisionFollowUp =>
  ({ intent, phase: "assessing", assessmentSummary: "同版本派工正在进行中，未重复派工。", questions: [], dispatchId });

function matchProjectByName(projects: readonly P.ProjectRecord[], name: string): P.ProjectRecord | undefined {
  const norm = name.trim().toLowerCase();
  if (!norm) return undefined;
  const m = projects.filter((p) => !p.isSystem && p.name.trim().toLowerCase() === norm);
  return m.length === 1 ? m[0] : undefined;
}

function resolveProjectIdLocally(ctx: MorningFollowUpContext, req: DecideReq, receipt: P.MorningDecisionReceipt, hints: DecisionDeliveryHints, targetThreadId?: string): string | undefined {
  const direct = hints.matchedCompanion?.locator.projectId?.trim() || receipt.sourceProjectId?.trim();
  if (direct) return direct;
  if (targetThreadId) {
    try { const pid = ctx.db.thread(targetThreadId)?.projectId; if (pid) return pid; }
    catch (err) { if ((err as { status?: number })?.status !== 404) console.warn("[decisionFollowUp] 读取原线程项目失败:", targetThreadId, err); }
  }
  const name = hints.matchedCompanion?.locator.projectName ?? receipt.projectName ?? req.projectName ?? "";
  try { return ctx.db.projects ? matchProjectByName(ctx.db.projects(), name)?.projectId : undefined; }
  catch (err) { console.warn("[decisionFollowUp] 按项目名匹配失败:", name, err); return undefined; }
}

function isLocalProjectArchived(ctx: MorningFollowUpContext, projectId?: string): boolean {
  if (!projectId) return false;
  if (ctx.db.sql) {
    try { assertProjectRunnable(ctx.db as IndexDb, projectId, undefined, "唤醒原会话或派工"); return false; }
    catch (err) {
      const status = (err as { status?: number })?.status;
      if (status === 409) return true;
      if (status !== 404) console.warn("[decisionFollowUp] 检查项目归档异常:", projectId, err);
    }
  }
  try { return Boolean(ctx.db.projects?.().find((p) => p.projectId === projectId && isProjectRecordArchived(p))); }
  catch (err) { console.warn("[decisionFollowUp] 读取项目列表检查归档失败:", projectId, err); return false; }
}

function isLocalThreadWaiting(ctx: MorningFollowUpContext, threadId: string, hints: DecisionDeliveryHints, receipt: P.MorningDecisionReceipt, req: DecideReq): { waiting: boolean; threadProjectId?: string; skippedReason?: SkippedReason } {
  let thread: P.ThreadRecord;
  try { thread = ctx.db.thread(threadId); }
  catch (err) {
    if ((err as { status?: number })?.status !== 404) console.warn("[decisionFollowUp] 读取本地原对话失败:", threadId, err);
    return { waiting: false, skippedReason: "no_thread" };
  }
  if (thread.archived) return { waiting: false, threadProjectId: thread.projectId, skippedReason: "archived" };

  const sourceItemId = hints.sourceItemId?.trim() || receipt.sourceItemId?.trim() || req.targetItemId?.trim();
  let items: P.TranscriptItem[] = [];
  if (sourceItemId && ctx.store) {
    try { items = ctx.store.read(threadId); } catch (err) { console.warn("[decisionFollowUp] 读取锚点转录失败:", threadId, err); }
    if (items.length) {
      const idx = items.findIndex((it) => it.itemId === sourceItemId || (it.type === "tool_call" && it.toolCallId === sourceItemId));
      if (idx < 0 || items.slice(idx + 1).some((it) => it.type === "user" || it.type === "approval")) {
        return { waiting: false, threadProjectId: thread.projectId, skippedReason: "not_waiting" };
      }
    }
  }
  if (hints.isAuthorizeOnce) {
    const approvalId = hints.targetApprovalId?.trim() || receipt.sourceApprovalId?.trim() || req.targetApprovalId?.trim();
    const ok = Boolean(approvalId && ctx.engine.pending(threadId).filter((a) => a.approvalId === approvalId).length === 1);
    return { waiting: ok, threadProjectId: thread.projectId, ...(ok ? {} : { skippedReason: "not_waiting" as const }) };
  }
  const pq = ctx.engine.pendingQuestion(threadId);
  if (!pq || (pq.status && pq.status !== "pending") || pq.questions.length !== 1) return { waiting: false, threadProjectId: thread.projectId, skippedReason: "not_waiting" };
  const toolCallId = hints.targetToolCallId?.trim() || receipt.sourceToolCallId?.trim() || req.targetToolCallId?.trim();
  const waiting = toolCallId
    ? pq.toolCallId === toolCallId
    : Boolean(sourceItemId && (pq.toolCallId === sourceItemId || items.some((it) => (it.itemId === sourceItemId || (it.type === "tool_call" && it.toolCallId === sourceItemId)) && it.type === "tool_call" && it.toolCallId === pq.toolCallId)));
  return { waiting, threadProjectId: thread.projectId, ...(waiting ? {} : { skippedReason: "not_waiting" as const }) };
}

function selectDedicatedProjectAssistant(bots: readonly P.BotRecord[], projectId: string, project?: P.ProjectRecord): P.BotRecord | undefined {
  if (project && isProjectRecordArchived(project)) return undefined;
  const active = bots.filter((b) => !b.archived && b.enabled !== false && b.projectId === projectId && !isExpertSubagentBot(b) && !isMasterControlBot(b) && !isMorningEditorBot(b));
  return (project?.assistantBotId && active.find((b) => b.botId === project.assistantBotId)) || active.find((b) => isDedicatedProjectAssistantBot(b, project));
}

function findLocalAssistant(ctx: MorningFollowUpContext, projectId: string): P.BotRecord | undefined {
  if (!ctx.bots?.list) return undefined;
  let project: P.ProjectRecord | undefined;
  try { project = ctx.db.projects?.().find((p) => p.projectId === projectId); }
  catch (err) { console.warn("[decisionFollowUp] 读取项目记录匹配助手失败:", projectId, err); }
  return selectDedicatedProjectAssistant(ctx.bots.list(), projectId, project);
}

/** Read-only resolution of follow-up execution target (waiting thread vs project assistant handoff). */
export function resolveFollowUpTarget(ctx: MorningFollowUpContext, req: DecideReq, receipt: P.MorningDecisionReceipt, hints: DecisionDeliveryHints): ResolvedTargetInfo {
  const configs = typeof ctx.nodeConfigs === "function" ? ctx.nodeConfigs() : [];
  const localNodeId = configs.find((n) => n.isLocal)?.nodeId;
  const rawTargetNodeId = hints.matchedCompanion?.locator.nodeId?.trim() || receipt.sourceNodeId?.trim() || req.targetNodeId?.trim() || ctx.machine.machineId;
  const peerMatch = resolvePeerNodeByIdentity(configs, [], rawTargetNodeId);
  const targetNodeId = peerMatch?.node?.nodeId ?? rawTargetNodeId;
  const targetThreadId = hints.matchedCompanion?.locator.threadId?.trim() || receipt.sourceThreadId?.trim() || req.targetThreadId?.trim();
  const isLocal = isLocalNodeRef(targetNodeId, { machineId: ctx.machine.machineId, nodeId: localNodeId });
  let projectId = isLocal ? resolveProjectIdLocally(ctx, req, receipt, hints, targetThreadId) : hints.matchedCompanion?.locator.projectId?.trim() || receipt.sourceProjectId?.trim();
  const projectName = hints.matchedCompanion?.locator.projectName?.trim() || receipt.projectName?.trim() || req.projectName?.trim();
  const baseTarget = (mode: FollowUpTarget["mode"], pid?: string, botId?: string): FollowUpTarget => ({
    mode, nodeId: targetNodeId, ...(pid ? { projectId: pid } : {}), ...(botId ? { botId } : {}), ...(mode !== "assistant_handoff" && targetThreadId ? { threadId: targetThreadId } : {}),
  });
  const archived = (pid?: string, reason?: SkippedReason): ResolvedTargetInfo => ({
    target: baseTarget("none", pid), isLocal: true, projectId: pid, projectArchived: true, blockedReason: ARCHIVED_MSG, ...(reason ? { localSkippedReason: reason } : {}),
  });
  if (isLocal && isLocalProjectArchived(ctx, projectId)) return archived(projectId);

  let localSkippedReason: SkippedReason | undefined;
  if (targetThreadId) {
    if (!isLocal) return { target: baseTarget("waiting_thread", projectId), isLocal: false, projectId, projectArchived: false };
    const wait = isLocalThreadWaiting(ctx, targetThreadId, hints, receipt, req);
    localSkippedReason = wait.skippedReason;
    if (!projectId && wait.threadProjectId) {
      projectId = wait.threadProjectId;
      if (isLocalProjectArchived(ctx, projectId)) return archived(projectId, "archived");
    }
    if (wait.waiting) return { target: baseTarget("waiting_thread", projectId), isLocal: true, projectId, projectArchived: false };
  }
  if (isLocal && projectId && !hints.isAuthorizeOnce) {
    const bot = findLocalAssistant(ctx, projectId);
    if (bot) return { target: baseTarget("assistant_handoff", projectId, bot.botId), isLocal: true, projectId, projectArchived: false, localSkippedReason };
  }
  if (!isLocal && (projectId || projectName) && !hints.isAuthorizeOnce && !targetThreadId) {
    return { target: baseTarget("assistant_handoff", projectId), isLocal: false, projectId, projectArchived: false, localSkippedReason };
  }
  return { target: baseTarget("none", projectId), isLocal, projectId, projectArchived: false, localSkippedReason };
}

function buildHandoffPrompt(p: DispatchBase): string {
  const { intent, receipt, request, hints, assessmentSummary, questions, handoffReason } = p;
  const title = oneLineDecisionText(hints.matchedCompanion?.title ?? receipt.subQuestionClause ?? receipt.sourceText ?? receipt.decisionText);
  const lines = [
    `【晨报拍板承接 · ${intent === "rework" ? "驳回返工" : "确认继续推进"}】`,
    `项目：${receipt.projectName ?? hints.matchedCompanion?.locator.projectName ?? "未归类项目"}`,
    `事项：${title}`,
    `拍板编号：${receipt.decisionId} (rev ${receipt.decisionRev ?? 1})`,
    `老板决定：${receipt.decisionText}`,
  ];
  const reason = request.reason?.trim() || receipt.reason?.trim();
  if (intent === "rework") {
    const note = extractAuthenticReworkNote(reason);
    lines.push(`老板返工要求：${note || "（老板直接退回返工，未附具体文字说明，请先自查问题或给出修改方案）"}`);
  } else {
    if (receipt.userVerbatim && receipt.userVerbatim !== receipt.decisionText) lines.push(`老板原话：${receipt.userVerbatim}`);
    if (reason) lines.push(`说明/理由：${reason}`);
  }
  if (receipt.scopeNote?.trim()) lines.push(`范围约束：${receipt.scopeNote.trim()}`);
  if (receipt.sourceThreadId) {
    lines.push(
      handoffReason === "not_waiting"
        ? `原关联对话：${receipt.sourceThreadId}（原窗正在处理或等待另一件事，请在本项目助手中独立承接此项原拍板，切勿干扰原窗当前问题）`
        : `原关联对话：${receipt.sourceThreadId}（原窗已换窗/归档/空闲，请在本项目助手中独立承接此项原拍板，切勿干扰原窗）`,
    );
  }
  if (assessmentSummary) lines.push(`开工前核对：${assessmentSummary}`);
  const answered = questions.filter((q) => q.answer?.trim());
  if (answered.length) lines.push("", "【老板开工前补充确认】", ...answered.flatMap((q) => [`- 问：${q.question}`, `  答：${q.answer!.trim()}`]));
  lines.push("", "请基于以上已拍板决定与项目现状独立承接并推进执行；如遇新的阻断再向老板请示。");
  return lines.join("\n");
}

const buildBotReq = (p: DispatchBase): P.SendBotMessageRequest => ({
  requestId: dispatchIdToRequestUuid(p.dispatchId), text: buildHandoffPrompt(p), creationSource: "bot", createdBy: "morning_handoff",
});

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isStaleInFlightRow(
  lockKey: string,
  row: { run_id?: string; response_json?: string; created_at?: string },
  raw?: { status?: string; pid?: unknown; bootId?: unknown },
): boolean {
  if (inProcessDispatches.has(lockKey)) return false;
  if (row.run_id !== CLAIM_SENTINEL && raw?.status !== "in_flight") return false;
  if (typeof raw?.bootId === "string" && raw.bootId !== PROCESS_BOOT_ID) {
    if (typeof raw?.pid !== "number" || raw.pid === process.pid || !isPidAlive(raw.pid)) return true;
  }
  const createdMs = row.created_at ? Date.parse(row.created_at) : Number.NaN;
  return !Number.isFinite(createdMs) || Date.now() - createdMs >= STALE_CLAIM_TTL_MS;
}

function parseRowJson(responseJson?: string): { status?: string; pid?: unknown; bootId?: unknown } | undefined {
  if (!responseJson || responseJson === "{}") return undefined;
  try { return JSON.parse(responseJson) as { status?: string; pid?: unknown; bootId?: unknown }; }
  catch { return undefined; }
}

function parseBotReceiptStatus(
  sql: NonNullable<MorningFollowUpContext["db"]["sql"]>,
  threadOrBotKey: string,
  requestUuid: string,
): { found: boolean; queued?: boolean; discardedOnFailure?: boolean; runId?: string; threadId?: string } {
  try {
    const row = sql.prepare("SELECT run_id, response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?").get(threadOrBotKey, requestUuid) as { run_id?: string; response_json?: string } | undefined;
    if (!row) return { found: false };
    const parsed = parseRowJson(row.response_json) as { queued?: unknown; discardedOnFailure?: unknown; threadId?: unknown; thread?: { threadId?: unknown } } | undefined;
    const threadId = typeof parsed?.thread?.threadId === "string" ? parsed.thread.threadId : typeof parsed?.threadId === "string" ? parsed.threadId : undefined;
    return {
      found: true,
      ...(typeof parsed?.queued === "boolean" ? { queued: parsed.queued } : {}),
      ...(typeof parsed?.discardedOnFailure === "boolean" ? { discardedOnFailure: parsed.discardedOnFailure } : {}),
      ...(typeof row.run_id === "string" && row.run_id ? { runId: row.run_id } : {}),
      ...(threadId ? { threadId } : {}),
    };
  } catch {
    return { found: false };
  }
}

export function resolveBotHandoffLiveStatus(
  ctx: Pick<MorningFollowUpContext, "db" | "store">,
  target: FollowUpTarget | undefined,
  dispatchId: string | undefined,
): { status: "started" | "queued" | "discarded" | "unknown"; runId?: string; threadId?: string } {
  if (!ctx.db.sql || !target || target.mode !== "assistant_handoff" || !dispatchId?.trim()) return { status: "unknown" };
  const requestUuid = dispatchIdToRequestUuid(dispatchId);
  const botRec = target.botId ? parseBotReceiptStatus(ctx.db.sql, `bot:${target.botId}`, requestUuid) : { found: false };
  const resolvedThreadId = target.threadId?.trim() || botRec.threadId;
  const threadRec = resolvedThreadId ? parseBotReceiptStatus(ctx.db.sql, resolvedThreadId, requestUuid) : { found: false };
  if (threadRec.discardedOnFailure === true || botRec.discardedOnFailure === true) {
    return { status: "discarded", runId: threadRec.runId ?? botRec.runId, threadId: resolvedThreadId };
  }
  if (resolvedThreadId && ctx.store) {
    try {
      if (ctx.store.read(resolvedThreadId).some((it) => it.itemId === requestUuid)) {
        return { status: "started", runId: threadRec.runId ?? botRec.runId, threadId: resolvedThreadId };
      }
    } catch (err) {
      console.warn("[decisionFollowUp] transcript read failed while checking bot handoff:", resolvedThreadId, err);
    }
  }
  if (threadRec.found && threadRec.queued === false) {
    return { status: "started", runId: threadRec.runId ?? botRec.runId, threadId: resolvedThreadId };
  }
  if (botRec.found && botRec.queued === false && (!threadRec.found || threadRec.queued !== true)) {
    return { status: "started", runId: botRec.runId ?? threadRec.runId, threadId: resolvedThreadId };
  }
  if (threadRec.queued === true || botRec.queued === true) {
    return { status: "queued", runId: threadRec.runId ?? botRec.runId, threadId: resolvedThreadId };
  }
  return { status: "unknown", threadId: resolvedThreadId };
}

export function clearCachedMorningDispatch(
  sql: MorningFollowUpContext["db"]["sql"],
  decisionId: string,
  dispatchId?: string,
): void {
  if (!sql) return;
  const key = `morning-dispatch:${decisionId}`;
  try {
    if (dispatchId?.trim()) {
      sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?").run(key, dispatchId.trim());
    } else {
      sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=?").run(key);
    }
  } catch (err) { console.warn("[decisionFollowUp] 清除派工缓存失败:", decisionId, err); }
}

function readCachedDispatch(ctx: MorningFollowUpContext, key: string, dispatchId: string, intent: P.MorningDecisionIntent, lockKey: string): P.MorningDecisionFollowUp | null {
  if (!ctx.db.sql) return null;
  try {
    const row = ctx.db.sql.prepare("SELECT run_id, response_json, created_at FROM idempotency_requests WHERE thread_id=? AND request_id=?").get(key, dispatchId) as { run_id?: string; response_json?: string; created_at?: string } | undefined;
    if (!row) return null;
    const raw = parseRowJson(row.response_json);
    if (isStaleInFlightRow(lockKey, row, raw)) {
      ctx.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=? AND (run_id=? OR json_extract(response_json,'$.status')='in_flight') AND COALESCE(created_at,'')=?").run(key, dispatchId, CLAIM_SENTINEL, row.created_at ?? "");
      return null;
    }
    if (raw) {
      if (raw.status === "in_flight") return inFlightFollowUp(intent, dispatchId);
      const parsed = P.MorningDecisionFollowUp.safeParse(raw);
      if (parsed.success) {
        const fu = parsed.data;
        if (fu.target?.mode === "assistant_handoff" && (fu.phase === "ready" || fu.phase === "dispatched")) {
          const live = resolveBotHandoffLiveStatus(ctx, fu.target, fu.dispatchId ?? dispatchId);
          if (live.status === "discarded") {
            ctx.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?").run(key, dispatchId);
            return null;
          }
          if (live.status === "started" && fu.phase === "ready") {
            const promoted: P.MorningDecisionFollowUp = {
              ...fu,
              phase: "dispatched",
              assessmentSummary: "项目助手已真实开工接手处理。",
              dispatchedAt: new Date().toISOString(),
              ...(live.runId ? { runId: live.runId } : {}),
              target: { ...fu.target, ...(live.threadId ? { threadId: live.threadId } : {}) },
            };
            settleSlot(ctx, key, dispatchId, promoted);
            return promoted;
          }
        }
        return fu;
      }
    }
    if (row.run_id === CLAIM_SENTINEL) return inFlightFollowUp(intent, dispatchId);
    return { intent, phase: "dispatched", questions: [], dispatchId, ...(row.run_id ? { runId: row.run_id } : {}), ...(row.created_at ? { dispatchedAt: row.created_at } : {}) };
  } catch (err) { console.warn("[decisionFollowUp] 读取派工幂等表失败:", dispatchId, err); return null; }
}

function claimSlot(ctx: MorningFollowUpContext, key: string, dispatchId: string, lockKey: string): boolean {
  if (!ctx.db.sql) return true;
  try {
    const nowIso = new Date().toISOString();
    const res = ctx.db.sql.prepare("INSERT OR IGNORE INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)").run(key, dispatchId, CLAIM_SENTINEL, IN_FLIGHT_JSON, nowIso) as { changes?: number | bigint };
    if (Number(res?.changes ?? 0) > 0) return true;
    const row = ctx.db.sql.prepare("SELECT run_id, response_json, created_at FROM idempotency_requests WHERE thread_id=? AND request_id=?").get(key, dispatchId) as { run_id?: string; response_json?: string; created_at?: string } | undefined;
    if (row && isStaleInFlightRow(lockKey, row, parseRowJson(row.response_json))) {
      const reclaimed = ctx.db.sql.prepare("UPDATE idempotency_requests SET run_id=?, response_json=?, created_at=? WHERE thread_id=? AND request_id=? AND (run_id=? OR json_extract(response_json,'$.status')='in_flight') AND COALESCE(created_at,'')=?").run(CLAIM_SENTINEL, IN_FLIGHT_JSON, nowIso, key, dispatchId, CLAIM_SENTINEL, row.created_at ?? "") as { changes?: number | bigint };
      return Number(reclaimed?.changes ?? 0) > 0;
    }
    return false;
  } catch (err) { console.warn("[decisionFollowUp] 原子占槽失败:", dispatchId, err); return true; }
}

function settleSlot(ctx: MorningFollowUpContext, key: string, dispatchId: string, followUp?: P.MorningDecisionFollowUp): void {
  if (!ctx.db.sql) return;
  try {
    if (!followUp || (followUp.phase !== "dispatched" && followUp.phase !== "ready")) {
      ctx.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?").run(key, dispatchId);
      return;
    }
    const runId = followUp.runId?.trim() ?? "";
    const json = JSON.stringify(followUp);
    const info = ctx.db.sql.prepare("UPDATE idempotency_requests SET run_id=?, response_json=? WHERE thread_id=? AND request_id=?").run(runId, json, key, dispatchId) as { changes?: number | bigint };
    if (Number(info?.changes ?? 0) === 0) {
      ctx.db.sql.prepare("INSERT OR REPLACE INTO idempotency_requests(thread_id, request_id, run_id, response_json, created_at) VALUES(?,?,?,?,?)").run(key, dispatchId, runId, json, followUp.dispatchedAt ?? followUp.assessedAt ?? new Date().toISOString());
    }
  } catch (err) { console.warn("[decisionFollowUp] 更新派工幂等记录失败:", dispatchId, err); }
}

async function tryRemoteAssistantHandoff(ctx: MorningFollowUpContext, params: DispatchBase & { targetNodeId: string; projectId?: string }): Promise<{ followUp: P.MorningDecisionFollowUp } | { blockedReason: string }> {
  const configs = typeof ctx.nodeConfigs === "function" ? ctx.nodeConfigs() : [];
  let statusNodes: Array<{ nodeId: string; machineId?: string | null; online?: boolean; status?: string; authorized?: boolean | null }>;
  try { statusNodes = (await ctx.nodeStatus(configs)).nodes; }
  catch (err) { console.warn("[decisionFollowUp] 远端承接检查节点状态失败:", params.targetNodeId, err); return { blockedReason: "已记录，未送达（原对话所属远端机器状态不可达，未跨机回落）" }; }
  const matched = resolvePeerNodeByIdentity(configs, statusNodes, params.targetNodeId);
  const nodeCfg = matched?.node;
  if (!nodeCfg || nodeCfg.isLocal) return { blockedReason: "已记录，未送达（未找到对应远端机器配置，未跨机回落）" };
  if (matched?.status?.authorized === false) return { blockedReason: "已记录，未送达（原对话所属远端机器鉴权失败，未跨机回落）" };
  if (!(matched?.status?.online === true || matched?.status?.status === "online")) return { blockedReason: "已记录，未送达（原对话所属远端机器离线，未跨机回落）" };
  try {
    const client = ctx.createRemoteClient ? ctx.createRemoteClient(nodeCfg) : new RemoteKernelClient(nodeCfg.baseUrl, { token: nodeCfg.token });
    const snapshot = await client.snapshot();
    const projectName = params.hints.matchedCompanion?.locator.projectName ?? params.receipt.projectName ?? params.request.projectName ?? "";
    const remoteProject = params.projectId
      ? snapshot.projects.find((p) => p.projectId === params.projectId)
      : matchProjectByName(snapshot.projects, projectName);
    if (!remoteProject) return { blockedReason: "已记录，未送达（远端机器未找到匹配项目，未跨机回落）" };
    if (isProjectRecordArchived(remoteProject)) return { followUp: makeBlocked(params.intent, { mode: "none", nodeId: nodeCfg.nodeId, projectId: remoteProject.projectId }, ARCHIVED_MSG, params) };
    const bot = selectDedicatedProjectAssistant(snapshot.bots?.length ? snapshot.bots : await client.listBots(), remoteProject.projectId, remoteProject);
    if (!bot) return { blockedReason: "已记录，未送达（远端机器无可用项目助手，未跨机回落）" };
    const sent = await client.sendBotMessage(bot.botId, buildBotReq(params));
    if (sent?.discardedOnFailure === true) {
      return { followUp: makeBlocked(params.intent, { mode: "assistant_handoff", nodeId: nodeCfg.nodeId, projectId: remoteProject.projectId, botId: bot.botId }, DISCARDED_MSG, params) };
    }
    const threadId = sent?.thread?.threadId?.trim() || undefined;
    const remoteTarget: FollowUpTarget = { mode: "assistant_handoff", nodeId: nodeCfg.nodeId, projectId: remoteProject.projectId, botId: bot.botId, ...(threadId ? { threadId } : {}) };
    return { followUp: sent?.queued === true ? makeQueued(params, remoteTarget, sent?.runId) : makeDispatched(params, remoteTarget, sent?.runId) };
  } catch (err) { console.warn("[decisionFollowUp] 远端项目助手承接回退失败:", params.targetNodeId, err); return { blockedReason: "已记录，未送达（原对话所属远端机器的项目助手承接失败，未跨机回落）" }; }
}

async function executeLocalAssistantHandoff(ctx: MorningFollowUpContext, params: DispatchBase & { target: FollowUpTarget }): Promise<HandleMorningFollowUpResult> {
  const { intent, request, receipt, target, assessedAt } = params;
  if (isRecordLocked(request, receipt, intent)) return makeRecorded(assessedAt);
  if (!target.projectId || !target.botId) return { followUp: makeBlocked(intent, { ...target, mode: "none" }, "未找到可用的项目助手，已仅保留拍板记录。", params) };
  if (isLocalProjectArchived(ctx, target.projectId)) return { followUp: makeBlocked(intent, { ...target, mode: "none" }, ARCHIVED_MSG, params) };
  const bot = findLocalAssistant(ctx, target.projectId);
  if (!bot || bot.botId !== target.botId) return { followUp: makeBlocked(intent, { ...target, mode: "none" }, "关联项目助手已停用、归档或非专属项目助手，未派发承接消息。", params) };
  if (typeof ctx.bots?.sendMessage !== "function") return { followUp: makeBlocked(intent, target, "当前运行环境不支持项目助手承接发送，已仅保留拍板记录。", params) };
  const sent = await ctx.bots.sendMessage(bot.botId, buildBotReq(params));
  if (sent?.discardedOnFailure === true) {
    return { followUp: makeBlocked(intent, target, DISCARDED_MSG, params) };
  }
  const threadId = sent?.thread?.threadId?.trim() || undefined;
  const localTarget: FollowUpTarget = { ...target, mode: "assistant_handoff", ...(threadId ? { threadId } : {}) };
  return { followUp: sent?.queued === true ? makeQueued(params, localTarget, sent?.runId) : makeDispatched(params, localTarget, sent?.runId) };
}

const skippedReasonLabel = (r?: SkippedReason): string =>
  r === "archived" ? "已记录，未送达（原对话已归档且未找到可承接的项目助手）"
  : r === "offline" ? "已记录，未送达（原对话所在机器离线）"
  : r === "unauthorized" ? "已记录，未送达（对端拒绝审批授权，请前往桌面端确认）"
  : r === "no_thread" ? "已记录，未送达（未找到对应原对话或可承接的项目助手）"
  : "已记录，未送达（原对话已换窗或进入新问题，且未找到可承接的项目助手）";

/** Idempotently dispatch a morning decision to a waiting thread or the dedicated project assistant. */
export async function dispatchDecisionFollowUp(
  ctx: MorningFollowUpContext,
  params: Omit<DispatchBase, "dispatchId"> & { targetInfo: ResolvedTargetInfo; callerCanAuthorize?: boolean },
): Promise<HandleMorningFollowUpResult> {
  const { intent, request, receipt, hints, targetInfo, assessedAt, questions, callerCanAuthorize } = params;
  if (isRecordLocked(request, receipt, intent)) return makeRecorded(assessedAt);

  const key = `morning-dispatch:${receipt.decisionId}`;
  const dispatchId = `morning-dispatch:${receipt.decisionId}:rev${receipt.decisionRev ?? 1}`;
  const lockKey = `${key}::${dispatchId}`;
  const inFlight = inProcessDispatches.get(lockKey);
  if (inFlight) return { ...(await inFlight), idempotentReplay: true };

  const runTask = async (): Promise<HandleMorningFollowUpResult> => {
    const cached = readCachedDispatch(ctx, key, dispatchId, intent, lockKey);
    if (cached) return { followUp: cached, idempotentReplay: true };
    if (targetInfo.isLocal && isLocalProjectArchived(ctx, targetInfo.projectId)) return { followUp: makeBlocked(intent, { ...targetInfo.target, mode: "none" }, ARCHIVED_MSG, params) };
    const { target } = targetInfo;
    if (hints.isAuthorizeOnce && (hints.effectiveResolution === "confirmed" || hints.effectiveResolution === "rejected" || receipt.status === "authorized_once") && callerCanAuthorize !== true) {
      throw httpError(403, "请由本人在桌面端审批");
    }
    if (target.mode !== "waiting_thread" && target.mode !== "assistant_handoff") {
      const delivery = target.threadId ? { attempted: false, delivered: false, ...(target.nodeId ? { nodeId: target.nodeId } : {}), threadId: target.threadId, skippedReason: targetInfo.localSkippedReason ?? ("not_waiting" as const) } : undefined;
      const reason = targetInfo.blockedReason ?? (target.threadId ? skippedReasonLabel(targetInfo.localSkippedReason) : !targetInfo.isLocal ? "已记录，未送达（原对话所属远端机器当前不可用，未跨机回落到本机助手）" : "已记录，未送达（未找到处于等待态的原对话或可用的项目助手）");
      return { followUp: makeBlocked(intent, target, reason, params), ...(delivery ? { delivery } : {}) };
    }
    if (!claimSlot(ctx, key, dispatchId, lockKey)) return { followUp: readCachedDispatch(ctx, key, dispatchId, intent, lockKey) ?? inFlightFollowUp(intent, dispatchId), idempotentReplay: true };

    try {
      if (target.mode === "waiting_thread") {
        const answered = questions.filter((q) => q.answer?.trim());
        const rework = intent === "rework" && !hints.isAuthorizeOnce;
        const note = rework && extractAuthenticReworkNote(request.reason?.trim() || receipt.reason);
        const text = note || request.userVerbatim?.trim() || request.decision;
        const deliveryReq = rework ? { ...request, intent, userVerbatim: text } : { ...request };
        if (answered.length && !hints.isAuthorizeOnce) {
          deliveryReq.userVerbatim = `${text.trim()}\n\n【开工前确认】${answered.map((q) => `${q.question}：${q.answer!.trim()}`).join("；")}`;
        }
        const deliveryReceipt = rework && (request.kind === "reject_artifact" || receipt.status === "artifact_rejected")
          ? { ...receipt, intent, followUp: receipt.followUp?.phase === "recorded" ? undefined : receipt.followUp } : receipt;
        const delivery = await deliverDecisionToWaitingThread(ctx, deliveryReq, deliveryReceipt, hints, { callerCanAuthorize });
        if (delivery.delivered) {
          const runId = (delivery as P.MorningThreadDeliveryReceipt & { runId?: string }).runId;
          const followUp = makeDispatched({ ...params, dispatchId }, { ...target, ...(delivery.nodeId ? { nodeId: delivery.nodeId } : {}), ...(delivery.threadId ? { threadId: delivery.threadId } : {}) }, runId);
          settleSlot(ctx, key, dispatchId, followUp);
          return { followUp, delivery };
        }
        const canFallback = !hints.isAuthorizeOnce && (delivery.skippedReason === "archived" || delivery.skippedReason === "no_thread" || delivery.skippedReason === "not_waiting");
        if (canFallback) {
          if (!targetInfo.isLocal) {
            const remoteOut = target.nodeId ? await tryRemoteAssistantHandoff(ctx, { ...params, dispatchId, handoffReason: delivery.skippedReason, targetNodeId: target.nodeId, projectId: targetInfo.projectId }) : { blockedReason: "已记录，未送达（缺少远端机器标识，未跨机回落）" };
            if ("followUp" in remoteOut) { settleSlot(ctx, key, dispatchId, remoteOut.followUp); return { followUp: remoteOut.followUp, delivery }; }
            settleSlot(ctx, key, dispatchId);
            return { followUp: makeBlocked(intent, { ...target, mode: "none" }, remoteOut.blockedReason, params), delivery };
          }
          const pid = resolveProjectIdLocally(ctx, request, receipt, hints, target.threadId);
          const bot = pid ? findLocalAssistant(ctx, pid) : undefined;
          if (pid && bot) {
            const localOut = await executeLocalAssistantHandoff(ctx, { ...params, dispatchId, handoffReason: delivery.skippedReason, target: { mode: "assistant_handoff", nodeId: ctx.machine.machineId, projectId: pid, botId: bot.botId } });
            settleSlot(ctx, key, dispatchId, localOut.followUp);
            return { followUp: localOut.followUp, delivery };
          }
        }
        settleSlot(ctx, key, dispatchId);
        return { followUp: makeBlocked(intent, target, skippedReasonLabel(delivery.skippedReason), params), delivery };
      }
      if (!targetInfo.isLocal) {
        const remoteOut = target.nodeId ? await tryRemoteAssistantHandoff(ctx, { ...params, dispatchId, handoffReason: params.handoffReason ?? targetInfo.localSkippedReason, targetNodeId: target.nodeId, projectId: targetInfo.projectId }) : { blockedReason: "已记录，未送达（缺少远端机器标识，未跨机回落）" };
        if ("followUp" in remoteOut) { settleSlot(ctx, key, dispatchId, remoteOut.followUp); return remoteOut; }
        settleSlot(ctx, key, dispatchId);
        return { followUp: makeBlocked(intent, { ...target, mode: "none" }, remoteOut.blockedReason, params) };
      }
      const handoffOut = await executeLocalAssistantHandoff(ctx, { ...params, dispatchId, handoffReason: params.handoffReason ?? targetInfo.localSkippedReason, target });
      settleSlot(ctx, key, dispatchId, handoffOut.followUp);
      return handoffOut;
    } catch (err) {
      settleSlot(ctx, key, dispatchId);
      throw err;
    }
  };

  const task = runTask().finally(() => { if (inProcessDispatches.get(lockKey) === task) inProcessDispatches.delete(lockKey); });
  inProcessDispatches.set(lockKey, task);
  return task;
}

const mergeAnswers = (existing: readonly P.MorningFollowUpQuestion[], answers: readonly { questionId: string; answer: string }[], nowIso: string) => {
  const byId = new Map(answers.map((a) => [a.questionId, a.answer.trim()]));
  return existing.map((q) => { const ans = byId.get(q.questionId); return ans ? { ...q, answer: ans, answeredAt: nowIso } : q; });
};

/** Orchestrate pre-start assessment and idempotent follow-up dispatch after a morning decision has been persisted. */
export async function handleMorningDecisionFollowUp(ctx: MorningFollowUpContext, params: HandleMorningFollowUpParams): Promise<HandleMorningFollowUpResult> {
  const { request, receipt, hints, kbSync, callerCanAuthorize } = params;
  const intent = resolveMorningDecisionIntent(request, receipt, hints);
  const nowIso = new Date().toISOString();

  if (isRecordLocked(request, receipt, intent) || receipt.status === "revoked" || receipt.status === "deferred") return makeRecorded(nowIso);
  const syncStatus = kbSync?.status as string | undefined;
  if (syncStatus === "failed" || syncStatus === "pending" || syncStatus === "unknown") {
    return { followUp: { intent, phase: "pending_sync", questions: [], blockedReason: "主本写入同步结果未知或超时，标记为决定待同步，暂不派工" } };
  }
  const targetInfo = resolveFollowUpTarget(ctx, request, receipt, hints);
  if (targetInfo.projectArchived) return { followUp: makeBlocked(intent, targetInfo.target, targetInfo.blockedReason ?? ARCHIVED_MSG, { assessedAt: nowIso, questions: [] }) };

  const prev = receipt.followUp;
  if (prev?.phase === "awaiting_confirmation" && (request.confirmFollowUp || Boolean(request.followUpAnswers?.length))) {
    const questions = mergeAnswers(prev.questions ?? [], request.followUpAnswers ?? [], nowIso);
    if (questions.some((q) => !q.answer?.trim())) return { followUp: { ...prev, intent, phase: "awaiting_confirmation", target: targetInfo.target, questions } };
    return dispatchDecisionFollowUp(ctx, {
      intent, request, receipt, hints, targetInfo,
      assessmentSummary: prev.assessmentSummary ?? "老板已完成开工前补充确认，放行派工。", assessedAt: prev.assessedAt ?? nowIso, questions, callerCanAuthorize,
    });
  }

  const assessor = params.assessor ?? ctx.assessMorningDecisionFollowUp ?? testAssessorOverride ?? defaultAssessMorningDecisionFollowUp;
  const assessed = await assessor({ intent, request, receipt, hints, target: targetInfo.target, projectArchived: targetInfo.projectArchived });
  const questions = request.followUpAnswers?.length ? mergeAnswers(assessed.questions, request.followUpAnswers, nowIso) : assessed.questions;
  if (questions.some((q) => !q.answer?.trim())) {
    return { followUp: { intent, phase: "awaiting_confirmation", assessmentSummary: assessed.summary, assessedAt: nowIso, target: targetInfo.target, questions } };
  }
  return dispatchDecisionFollowUp(ctx, { intent, request, receipt, hints, targetInfo, assessmentSummary: assessed.summary, assessedAt: nowIso, questions, callerCanAuthorize });
}

/** Back-write real assistant takeover start or queue-discard/failure into the morning ledger and sync/clear dispatch cache. */
export function writeBackMorningFollowUpState(params: {
  memory: MarkdownStore;
  db?: Pick<IndexDb, "sql">;
  decisionId: string;
  decisionRev?: number;
  dispatchId?: string;
  outcome: "started" | "failed" | "discarded";
  runId?: string;
  threadId?: string;
  reason?: string;
  at?: string;
}): P.MorningDecisionReceipt | undefined {
  const { memory, db, decisionId, outcome } = params;
  const current = readMorningDecisionsLedgerDoc(memory).receipts[decisionId];
  if (!current || current.status === "revoked" || !current.followUp) return undefined;
  if (params.decisionRev !== undefined && current.decisionRev !== undefined && current.decisionRev !== params.decisionRev) return undefined;
  const fu = current.followUp;
  if (params.dispatchId && fu.dispatchId && fu.dispatchId !== params.dispatchId) return undefined;

  const nowIso = params.at ?? new Date().toISOString();
  const key = `morning-dispatch:${decisionId}`;
  const effectiveDispatchId = params.dispatchId ?? fu.dispatchId ?? `morning-dispatch:${decisionId}:rev${current.decisionRev ?? 1}`;
  const proj = current.projectName ? `「${current.projectName}」` : "对应项目";

  if (outcome === "started") {
    const nextFollowUp: P.MorningDecisionFollowUp = {
      ...fu,
      phase: "dispatched",
      assessmentSummary: "项目助手已真实开工接手处理。",
      dispatchedAt: fu.dispatchedAt ?? nowIso,
      blockedReason: undefined,
      ...(params.runId?.trim() ? { runId: params.runId.trim() } : {}),
      ...(fu.target ? { target: { ...fu.target, ...(params.threadId?.trim() ? { threadId: params.threadId.trim() } : {}) } } : {}),
    };
    if (db?.sql) settleSlot({ db } as MorningFollowUpContext, key, effectiveDispatchId, nextFollowUp);
    return updateReceiptFollowUp(memory, decisionId, nextFollowUp, undefined, current.decidedAt, current.threadDelivery, current.decisionRev, {
      routedSummary: `项目助手已真实开工接手${proj}事项`,
    });
  }

  const blockedReason = params.reason?.trim() || (outcome === "discarded" ? DISCARDED_MSG : "项目助手接手失败，未实际开工，请重试");
  const nextFollowUp: P.MorningDecisionFollowUp = {
    ...fu,
    phase: "blocked",
    blockedReason,
    dispatchedAt: undefined,
    ...(fu.target ? { target: { ...fu.target, ...(params.threadId?.trim() ? { threadId: params.threadId.trim() } : {}) } } : {}),
  };
  clearCachedMorningDispatch(db?.sql, decisionId, effectiveDispatchId);
  return updateReceiptFollowUp(memory, decisionId, nextFollowUp, undefined, current.decidedAt, current.threadDelivery, current.decisionRev, {
    routedSummary: `已记录，未送达（${blockedReason}）`,
  });
}

export interface ReconcileMorningFollowUpsFilter {
  threadId?: string;
  requestId?: string;
  onlyPendingReady?: boolean;
}

/** Reconcile local queued/optimistic morning assistant handoffs against queueJournal receipts and transcripts. */
export function reconcileQueuedMorningFollowUps(
  ctx: {
    memory?: MarkdownStore;
    db: Pick<IndexDb, "sql">;
    store?: Pick<NonNullable<DecisionDeliveryContext["store"]>, "read">;
    machine?: { machineId: string };
    nodeConfigs?: () => readonly P.MachineNodeConfig[];
  },
  filter?: ReconcileMorningFollowUpsFilter,
): number {
  if (!ctx.memory || !ctx.db.sql) return 0;
  const receipts = readMorningDecisionsLedgerDoc(ctx.memory).receipts;
  const localNodeId = ctx.nodeConfigs?.().find((n) => n.isLocal)?.nodeId;
  const filterThreadId = filter?.threadId?.trim() || undefined;
  const filterRequestId = filter?.requestId?.trim() || undefined;
  const onlyPendingReady = filter?.onlyPendingReady === true;
  const transcriptCache = new Map<string, P.TranscriptItem[]>();
  const cachedStore: Pick<NonNullable<DecisionDeliveryContext["store"]>, "read"> | undefined = ctx.store
    ? {
        read(tid: string) {
          let items = transcriptCache.get(tid);
          if (!items) {
            items = ctx.store!.read(tid);
            transcriptCache.set(tid, items);
          }
          return items;
        },
      }
    : undefined;
  let updatedCount = 0;
  for (const receipt of Object.values(receipts)) {
    const fu = receipt.followUp;
    if (!fu || fu.target?.mode !== "assistant_handoff" || !fu.dispatchId) continue;
    if (onlyPendingReady ? fu.phase !== "ready" : fu.phase !== "ready" && fu.phase !== "dispatched") continue;
    if (filterRequestId && dispatchIdToRequestUuid(fu.dispatchId) !== filterRequestId) continue;
    const targetThreadId = fu.target.threadId?.trim();
    if (filterThreadId && targetThreadId && targetThreadId !== filterThreadId) continue;
    if (fu.target.nodeId && ctx.machine?.machineId && !isLocalNodeRef(fu.target.nodeId, { machineId: ctx.machine.machineId, nodeId: localNodeId })) {
      continue;
    }
    const live = resolveBotHandoffLiveStatus(
      { db: ctx.db, store: fu.phase === "ready" ? cachedStore : undefined } as MorningFollowUpContext,
      fu.target,
      fu.dispatchId,
    );
    if (filterThreadId && live.threadId && live.threadId !== filterThreadId) continue;
    if (live.status === "discarded") {
      if (writeBackMorningFollowUpState({ memory: ctx.memory, db: ctx.db, decisionId: receipt.decisionId, decisionRev: receipt.decisionRev, dispatchId: fu.dispatchId, outcome: "discarded", threadId: live.threadId })) {
        updatedCount++;
      }
    } else if (live.status === "started" && fu.phase === "ready") {
      if (writeBackMorningFollowUpState({ memory: ctx.memory, db: ctx.db, decisionId: receipt.decisionId, decisionRev: receipt.decisionRev, dispatchId: fu.dispatchId, outcome: "started", runId: live.runId, threadId: live.threadId })) {
        updatedCount++;
      }
    }
  }
  return updatedCount;
}
