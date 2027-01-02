import { clearCancelledQueue, discardPending, markUndelivered, persistQueue, serializeQueue } from "./queueJournal";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { createBlackboxLogger } from "../../shared/blackbox";
import type { TraceContext } from "../../shared/contracts/trace";
import type { RoomLedgerTag } from "../../shared/contracts/rooms";
import { configHome } from "../../adapters/legacy-magpie/paths";
import {
  LEGACY_ATTACHMENT_COMPAT_PRODUCER,
  PendingApproval,
  assistantHasContent,
  generateSafeCorrelationId,
  type ErrorEnvelope,
  type QueueMessageRequest,
  type QueueMutation,
  type ThreadRecord,
} from "../../shared/protocol";
import { createExactStreamSanitizer } from "../../shared/redaction";
import type { Entry } from "../acpEntries";
import type { RpcData } from "../acpRpc";
import { ClaudeCliRunner, entryModelId } from "../claudeAdapter";
import { splitLegacyModelEffort } from "../../shared/modelIdentity";
import { isPureLaborThreadModel, PureLaborSession } from "./pureLaborSession";
import { assertEntryModelEnabled } from "../gateway/modelEnablementGuard";
import {
  assertTurnModelAllowedWithReferences,
  buildThreadGuardOptions,
  collectReferencedThreads,
} from "./sensitiveReferenceGuard";
import { httpError, now } from "../db";
import { assertProjectRunnable } from "../projectLifecycle";
import {
  MAX_ASSISTANT_TURN_IMAGE_BYTES,
  MAX_ASSISTANT_TURN_IMAGES,
  inspectPromptAttachments,
  saveAssistantImageAttachmentDetailed,
} from "../filePreview";
import { buildSanitizedPureLaborWorkflowPrefix, buildWorkflowPromptPrefix } from "../memory/workflows";
import { recordTurn, turnPrice } from "../usage/turnLedger";
import { applyRuntimeUpdate, ensureStrictHostControlledPermission } from "./configOptions";
import { invalidateContextUsage, recordMeasuredContextUsage } from "./contextUsageState";
import { clearThreadCommandWait, noteTurnToolLifecycle, syncThreadBackgroundWait } from "./threadStatusProjector";
import { negotiateTurnModelAndEffort, resolveManagedModelStep } from "./modelCatalog";
import { appendPromotedAssistantImage, buildToolCallItem, cleanupStagedSet, emitTurnOutput, finalizeTurnReplay, flushTurnOutput, handleTurnReplayUpdate, resetTurnStreamingOutput, safeItem, startTurnReplay, trustedRetryOf } from "./replayProjector";
import { claudeRouteAttribution, devinRouteAttribution, reconcileTurnOutcomeWithGateway, resolveTurnRouteAttribution } from "./routeAttribution";
import {
  finalizeAsyncContinuation,
  isAsyncContinuationTurn,
  maybeStartAsyncContinuation,
  noteAsyncContinuationUpdate,
} from "./asyncContinuation";
import {
  assertStickyAgyAccountActive, captureEarlyLoadingUpdate, clearApprovals, clearQueue, createSessionRpc,
  ensureSessionConnected, reclaimIdle, reportFailure, resolveApproval, resolveFailureEnvelope, retryClose,
  runWithCredentialRotationRetry, settleSessionTurnOnce, type LifecycleState,
} from "./sessionLifecycle";
import { createInitialTurnState, transitionTurnState } from "./turnStateMachine";
import { processQuestionToolUpdate, reconcileQuestionOnTurnFinalize } from "./agyQuestionExtractor";
import { buildIsolatedProjectToolsOpeningPrefix, isFirstThreadTurn, openingContext } from "./openingContext";
import { createOpeningDocsTurnTracker, notifyOpeningDocsTurnActivity, registerOpeningDocsActivityHook } from "./openingDocsState";
import { assertOfficialSelectionStable, captureOfficialAccounts } from "./officialAccounts";
import { isDuplicateDevinSubagentUsageUpdate } from "./nativeAcpAuth";
import { enableAutoResumeOnEngine, prepareAutoResumePendingRetry } from "./autoResumeOrchestrator";
import {
  isReadOnlyOrPlanMode,
  prepareTurnPermissionControl,
  resolvePermissionRequestViaGate,
  restorePreRestrictedPermissionIfReady,
} from "../harness/closeoutEvaluator";
import { beginTurnAttribution, finishTurnAttribution, handleToolCallAttribution } from "./workspaceAttribution";
import {
  MAX_PROMPT_RPC_MS, MAX_REPLAY_TEXT_BYTES, assertTurnIdentitySynced, buildSettledMetaForTurn, buildTurnCallerIdentity, captureTurnUsage,
  clipToolInput, estimateTranscriptUsed, isHarnessRestrictedCreatedBy, isSteeredCancelRpcError, isStickyAgyEntry, resolveLockedManualSelectedTarget,
  safePublicText, snapshotTurnSettledMeta, syncTurnIdentityBestEffort, toolMayHaveSideEffect,
  type EngineHost, type InternalResult, type Item, type LaunchOptions, type Session, type Turn, type TurnRequest,
} from "./types";

const usageCount = z.number().int().nonnegative().nullable();
export { claudeRouteAttribution, devinRouteAttribution, enableAutoResumeOnEngine };

function checkedEntry(host: EngineHost, thread: ThreadRecord, req: QueueMessageRequest) {
  assertProjectRunnable(host.db, thread.projectId, undefined, "继续对话");
  if ((thread.originKind === "bot" || thread.originKind === "room") && thread.botId) host.checkBotExecution?.(thread.botId);
  const entry = host.lookup(req.entryId ?? thread.entryId);
  assertOfficialSelectionStable(host, entry.id, thread.threadId);
  if ((thread.acpSessionId || host.busy(thread.threadId)) && entry.id !== thread.entryId) {
    throw httpError(409, "Existing session belongs to another entry");
  }
  if (req.attachments?.length && isPureLaborThreadModel(host.dir, { ...thread, modelId: req.modelId ?? thread.modelId }, entry)) {
    throw httpError(403, "苦力 Codex 只读取干净工作副本，无法附带宿主文件");
  }
  const referenced = collectReferencedThreads(host, thread.threadId, req);
  assertTurnModelAllowedWithReferences(host, thread, entry, req, referenced);
  return { entry, referenced };
}

export function threadSummary(host: EngineHost, thread: ThreadRecord, allItems: ReturnType<EngineHost["store"]["read"]>, untilItemId?: string) {
  const { threadId, projectId } = thread;
  const clip = (value: string, max: number) => value.slice(0, max);
  const index = untilItemId === undefined ? -1 : allItems.findIndex((i) => i.itemId === untilItemId);
  if (untilItemId !== undefined && index < 0) throw httpError(400, "Unknown untilItemId");
  const excerpts = (untilItemId === undefined ? allItems : allItems.slice(0, index + 1))
    .filter((i) => i.type === "assistant" || i.type === "user")
    .slice(-4)
    .map((i) => i.type + ": " + clip(i.text, 280));
  const files = (untilItemId === undefined ? host.db.touched(threadId) : []).slice(0, 6).map((f) => clip(f.relPath, 100));
  return [
    `引用对话 ${threadId} · ${clip(thread.title, 120)} · 项目 ${clip(host.db.project(projectId).name, 120)} (${projectId})`,
    "近期文件：" + files.join("、"),
    ...excerpts,
    `如需完整内容可调用 read_thread({ threadId: "${threadId}" }) 或 syn threads read ${threadId}`,
  ].join("\n");
}

function recordReceipt(host: EngineHost, thread: ThreadRecord, requestId: string, runId: string, queued: boolean) {
  host.db.sql
    .prepare("INSERT INTO idempotency_requests VALUES(?,?,?,?,?) ON CONFLICT(thread_id,request_id) DO UPDATE SET run_id=excluded.run_id,response_json=excluded.response_json,created_at=excluded.created_at WHERE json_extract(response_json,'$.discardedOnFailure')=1")
    .run(thread.threadId, requestId, runId, JSON.stringify({ thread, runId, queued }), now());
}

function discardQueueOnFailure(host: EngineHost, id: string, failed?: { req: TurnRequest; runId: string }) {
  discardPending(host, id, failed);
  clearQueue(host, id);
}

export function dispatchTurn(host: EngineHost, id: string, req: TurnRequest, runId: string, recordReceiptFlag = false) {
  host.preflightCwd(id);
  const { entry, referenced } = checkedEntry(host, host.db.thread(id), req);
  host.getAutoResume()?.cancel(id);
  if (finalizeAsyncContinuation(host, id, { reason: "preempted" })) clearApprovals(host, id);
  let thread!: ThreadRecord;
  const references = referenced.map((t) => host.summary(t)).join("\n");
  const attachments = req.attachments?.map((a) => a.relPath).join("\n");
  const prefix = [references, attachments].filter(Boolean).join("\n");
  const trustedRetryOfVal = req.retryOf;
  const item = safeItem<Item<"user">>({
    type: "user",
    threadId: id,
    itemId: req.requestId,
    createdAt: now(),
    ...(req.hidden ? { hidden: true } : {}),
    ...(req.workflows?.length ? { workflows: req.workflows.map(({ id: wid, title }) => ({ id: wid, title })) } : {}),
    ...(referenced.length
      ? { referencedThreads: referenced.map(({ threadId, title, projectId }) => ({ threadId, title, projectId })) }
      : {}),
    attachments: req.attachments,
    text: req.text,
    userTextAuthoritative: req.createdBy !== LEGACY_ATTACHMENT_COMPAT_PRODUCER,
    ...(trustedRetryOfVal ? { retryOf: trustedRetryOfVal } : {}),
    creationSource: req.creationSource,
    createdBy: req.createdBy,
  });
  host.db.transaction(() => {
    thread = host.db.update(id, {
      status: "running",
      entryId: entry.id,
      modelId: entryModelId(entry, req.modelId),
      queuedCount: host.queues.get(id)?.length ?? 0,
      errorMessage: null,
      ...(req.createdBy !== "harness_closeout_auto" ? { lastActivityAt: item.createdAt } : {}),
    });
    if (req.effort !== undefined) host.meta.setEffort(id, req.effort);
    const runStartedAt = host.meta.read().threads[id]?.runtime?.runStartedAt ?? item.createdAt;
    const runtime = host.meta.runtime(id, { runStartedAt }, ["lastOutcome"]);
    host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
    thread = host.meta.thread(thread);
    if (recordReceiptFlag) {
      recordReceipt(host, thread, req.requestId, runId, false);
    } else {
      host.db.sql
        .prepare("UPDATE idempotency_requests SET response_json=? WHERE thread_id=? AND request_id=?")
        .run(JSON.stringify({ thread, runId, queued: false }), id, req.requestId);
    }
    host.store.append(item);
  });
  if (host.questions.has(id)) host.expireQuestion?.(id, "superseded");
  host.bus.emit({ type: "thread-updated", thread });
  if (thread.parentThreadId) syncThreadBackgroundWait(host, thread.parentThreadId);
  host.bus.emit({ type: "transcript-item", item });
  for (const fn of host.startCallbacks) {
    try { fn(thread, { runId, requestId: req.requestId }); } catch { /* ignore start hook failures */ }
  }
  void host.launch(
    thread,
    entry,
    (isPureLaborThreadModel(host.dir, thread, entry) ? buildSanitizedPureLaborWorkflowPrefix(req.workflows ?? []) : buildWorkflowPromptPrefix(req.workflows ?? [])) + (prefix ? prefix + "\n\n---\n\n" : "") + req.text,
    false,
    { ...req, ...(trustedRetryOfVal ? { retryOf: trustedRetryOfVal } : { retryOf: undefined }), rawText: req.text, runId },
  );
  return host.meta.thread(host.db.thread(id));
}

export function sendMessage(
  host: EngineHost,
  id: string,
  input: QueueMessageRequest & { hidden?: boolean; canAuthorize?: boolean },
  allowQueue = false,
  interruptedTask?: string,
  trace?: TraceContext,
  promoting = false,
): { thread: ThreadRecord; runId: string; queued: boolean; deduplicated: boolean } {
  if (host.isDisposed()) throw httpError(503, "Kernel shutting down");
  host.preflightCwd(id);
  const old = host.db.sql
    .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
    .get(id, input.requestId);
  if (old && !promoting) {
    const receipt = JSON.parse(String(old.response_json));
    const stale = receipt.queued && !host.queues.get(id)?.some(row => row.req.requestId === input.requestId);
    if (stale && !host.store.read(id).some(item => item.itemId === input.requestId)) {
      markUndelivered(host.db, id, input.requestId);
      return { ...receipt, queued: false, discardedOnFailure: true, deduplicated: true };
    }
    return { ...receipt, queued: Boolean(receipt.queued && !stale), deduplicated: true };
  }
  let thread = host.db.thread(id);
  if (thread.archived) throw httpError(409, "Thread archived");
  checkedEntry(host, thread, input);
  const queued = host.busy(id);
  const session = host.sessions.get(id);
  if (
    thread.status === "load_error" ||
    (queued && (!allowQueue || session?.closing || session?.steering || (!session?.userTask && !host.getAutoResume()?.pending(id))))
  ) {
    throw httpError(409, "Thread unavailable");
  }
  const trustedRetry = trustedRetryOf(host, id, input.retryOf);
  if (trustedRetry && "invalidHarnessCloseout" in trustedRetry) {
    throw httpError(400, "自动收尾重试来源无效");
  }
  const acceptedRetryOf = trustedRetry?.retryOf;
  const closeoutRetry = trustedRetry?.harnessCloseoutAuto;
  if (closeoutRetry && (input.text !== closeoutRetry.text || input.attachments?.length || input.referencedThreadIds?.length || input.workflowIds?.length)) {
    throw httpError(400, "自动收尾重试不可修改原文或添加附件、引用、工作流");
  }
  const req: TurnRequest = {
    ...input,
    ...(closeoutRetry ? { text: closeoutRetry.text, creationSource: "bot", createdBy: "harness_closeout_auto" } : {}),
    retryOf: acceptedRetryOf,
    interruptedTask,
    workflows: host.getStartupContextProvider()?.resolveWorkflows?.(id, input.workflowIds),
  };
  const runId = trace?.runId ?? randomUUID();
  if (queued) {
    const queue = host.queues.get(id) ?? [];
    persistQueue(host.dir, id, [...queue, { req, runId }]);
    host.db.transaction(() => {
      thread = host.meta.thread(host.db.update(id, { queuedCount: queue.length + 1 }));
      recordReceipt(host, thread, req.requestId, runId, true);
    });
    queue.push({ req, runId });
    host.queues.set(id, queue);
    host.bus.emit({ type: "thread-updated", thread });
  } else {
    thread = dispatchTurn(host, id, req, runId, !promoting);
  }
  return { thread, runId, queued, deduplicated: false };
}

export function queuedMessages(host: EngineHost, id: string) {
  host.db.thread(id);
  return (host.queues.get(id) ?? []).map(({ req, runId }) => ({
    requestId: req.requestId,
    runId,
    text: req.text,
    attachments: req.attachments,
    userTextAuthoritative: req.createdBy !== LEGACY_ATTACHMENT_COMPAT_PRODUCER,
    ...(req.createdBy ? { createdBy: req.createdBy } : {}),
    ...(req.retryOf ? { retryOf: req.retryOf } : {}),
    workflowIds: [...(req.workflowIds ?? [])],
    referencedThreadIds: [...(req.referencedThreadIds ?? [])],
  }));
}

export async function mutateQueue(host: EngineHost, id: string, mutation: QueueMutation) {
  return serializeQueue(host, id, () => applyQueueMutation(host, id, mutation));
}

async function applyQueueMutation(host: EngineHost, id: string, mutation: QueueMutation) {
  host.db.thread(id);
  const queue = [...(host.queues.get(id) ?? [])];
  if (mutation.op === "reorder") {
    if (
      new Set(mutation.requestIds).size !== queue.length ||
      mutation.requestIds.length !== queue.length ||
      mutation.requestIds.some((key) => !queue.some((row) => row.req.requestId === key))
    ) {
      throw httpError(409, "队列已变化，请刷新");
    }
    const reordered = mutation.requestIds.map(key => queue.find(row => row.req.requestId === key)!);
    queue.splice(0, queue.length, ...reordered);
  } else {
    const index = queue.findIndex((row) => row.req.requestId === mutation.requestId);
    if (index < 0) throw httpError(404, "排队消息已出队");
    const row = queue[index];
    if (mutation.op === "edit") {
      if (row.req.creationSource === "room" || row.req.createdBy === "room_dispatch") {
        throw httpError(403, "讨论组正式拍板派发不可改写正文，请取消后重新拍板派发");
      }
      if (!mutation.text.trim() && !row.req.attachments?.length) throw httpError(400, "排队消息不能为空");
      queue[index] = { ...row, req: { ...row.req, text: mutation.text } };
    } else if (mutation.op === "steer") {
      host.preflightCwd(id);
      const session = host.sessions.get(id);
      if (session?.closing || session?.steering) throw httpError(409, "Thread unavailable");
      await steerMessage(host, id, row.req, { runId: row.runId }, true);
      const latest = host.queues.get(id) ?? [];
      const currentIdx = latest.findIndex(item => item.req.requestId === row.req.requestId);
      if (currentIdx >= 0) latest.splice(currentIdx, 1);
      host.update(id, { queuedCount: latest.length });
      persistQueue(host.dir, id, latest);
      return queuedMessages(host, id);
    } else {
      host.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? AND request_id=?").run(id, row.req.requestId);
      queue.splice(index, 1);
    }
  }
  persistQueue(host.dir, id, queue);
  host.queues.set(id, queue);
  host.update(id, { queuedCount: queue.length });
  return queuedMessages(host, id);
}

export async function steerMessage(host: EngineHost, id: string, input: QueueMessageRequest & { canAuthorize?: boolean }, trace?: TraceContext, promoting = false) {
  host.preflightCwd(id);
  const s = host.sessions.get(id);
  const hasActiveTask = Boolean(s?.task);
  const hasAsyncTurn = isAsyncContinuationTurn(s?.turn);
  if (
    (!hasActiveTask && !hasAsyncTurn) ||
    (!promoting && host.db.sql.prepare("SELECT 1 FROM idempotency_requests WHERE thread_id=? AND request_id=?").get(id, input.requestId))
  ) {
    return sendMessage(host, id, input, false, undefined, trace, promoting);
  }
  if ((!s!.userTask && !hasAsyncTurn) || s!.closing || s!.steering) throw httpError(409, "Thread unavailable");
  checkedEntry(host, host.db.thread(id), input);
  const original = s!.taskText;
  let dispatched = false;
  s!.steering = true;
  s!.steeredUserCancel = false;
  if (s!.turnStateRef) s!.turnStateRef.current = transitionTurnState(s!.turnStateRef.current, { type: "CANCEL", reason: "steer" });
  try {
    clearApprovals(host, id);
    if (hasAsyncTurn) {
      if (s!.sid && !(s!.rpc instanceof ClaudeCliRunner)) {
        s!.rpc.send({ method: "session/cancel", params: { sessionId: s!.sid } });
      }
      finalizeAsyncContinuation(host, id, { reason: "cancelled" });
    } else if (s!.turn && !(s!.rpc instanceof ClaudeCliRunner)) {
      s!.rpc.send({ method: "session/cancel", params: { sessionId: s!.sid } });
      await Promise.race([s!.task!, delay(1500)]);
    }
    if (s!.closing && !s!.steeredUserCancel) {
      await clearCancelledQueue(host, id, true);
      clearQueue(host, id);
      throw httpError(409, "Thread cancelled");
    }
    const replacing = host.busy(id) || s!.rpc instanceof ClaudeCliRunner;
    if (replacing) await host.cancel(id, true);
    else settleSessionTurnOnce(host, s!.turnStateRef, host.db.thread(id), "cancelled", s!.lastSettledMeta ? snapshotTurnSettledMeta({ ...s!.lastSettledMeta, outcome: "cancelled" }) : undefined);
    if (!s!.steering) {
      await clearCancelledQueue(host, id, true);
      clearQueue(host, id);
      throw httpError(409, "Thread cancelled");
    }
    const result = sendMessage(host, id, input, false, replacing ? original : undefined, trace, promoting);
    dispatched = true;
    return result;
  } finally {
    if (!dispatched && !host.busy(id) && host.db.thread(id).status === "running") {
      host.update(id, { status: "idle" });
    }
    s!.steering = false;
    s!.steeredUserCancel = false;
  }
}

const DEFAULT_INTERNAL_COMPACT_TIMEOUT_MS = 90_000;

async function runInternalTurn(host: EngineHost, id: string, text: string, timeoutMs = 60000) {
  const thread = host.db.thread(id);
  const result: InternalResult = { text: "", timeoutMs };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const launchPromise = Promise.resolve().then(() =>
      host.launch(thread, host.lookup(thread.entryId), text, false, {}, result),
    );
    launchPromise.catch((launchErr) => {
      if (!timedOut) console.warn("[turnRunner] internal turn launch error:", launchErr);
    });
    await Promise.race([
      launchPromise,
      new Promise<void>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(Object.assign(new Error("Internal turn timed out"), { code: "timeout" }));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    if (timedOut) {
      await host.cancel(id, true).catch((cancelErr) => {
        console.warn("[turnRunner] internal turn timeout cancel failed:", cancelErr);
      });
    }
    result.error = timedOut ? "timeout" : String((error as NodeJS.ErrnoException).code ?? "unavailable");
  } finally {
    if (timer) clearTimeout(timer);
  }
  return result;
}

export async function runInternalCompact(
  host: EngineHost,
  id: string,
  options?: number | { timeoutMs?: number },
) {
  const timeoutMs =
    typeof options === "number" ? options : (options?.timeoutMs ?? DEFAULT_INTERNAL_COMPACT_TIMEOUT_MS);
  const rawBeforeUsed = host.db.thread(id).usageUsed;
  const beforeUsed = rawBeforeUsed ?? estimateTranscriptUsed(host, id);
  invalidateContextUsage(host, id, "compacted");
  const result = await runInternalTurn(host, id, "/compact", timeoutMs);
  // Treat zero (`used <= 0`) or missing usage strictly as missing measurement, never as a valid drop or proof of compaction.
  const afterUsed = typeof result.used === "number" && Number.isFinite(result.used) && result.used > 0 ? result.used : undefined;
  const usageSize = result.size ?? host.db.thread(id).usageSize ?? undefined;
  const measured = rawBeforeUsed != null && rawBeforeUsed > 0 && afterUsed != null && afterUsed < rawBeforeUsed;
  if (afterUsed != null) recordMeasuredContextUsage(host, id, { used: afterUsed, size: result.size ?? null, modelId: host.sessions?.get?.(id)?.model });
  const turnCompleted = !result.error && result.stopReason === "end_turn";
  const ok = turnCompleted && (result.compacted === true || measured);
  return {
    ok,
    turnCompleted,
    supported: true,
    ...(!ok ? { suggestion: "handoff" as const } : {}),
    beforeUsed,
    afterUsed,
    usageSize,
    errorCode: result.error,
  };
}

export async function runInternalFlush(host: EngineHost, id: string, prompt: string) {
  const result = await runInternalTurn(host, id, prompt);
  return !result.error && result.stopReason === "end_turn" ? result.text || null : null;
}

function appendAssistantImage(host: EngineHost, turn: Turn, cwd: string, content: RpcData, emitWs: boolean) {
  const saved = saveAssistantImageAttachmentDetailed(cwd, content?.mimeType, content?.data, turn.imageBudget);
  if (!saved.ok) {
    const safeReason = safePublicText(saved.reason);
    createBlackboxLogger({ name: "kernel", dataDir: host.dir }).write("acp/image", `已拦截无效或超限的 ACP 原生图块：${safeReason}`);
    emitTurnOutput(host, turn, "assistant", `[图片未显示：${safeReason}]`);
    return false;
  }
  appendPromotedAssistantImage(host, turn, saved.attachment, emitWs);
  return true;
}

function splitTurn(host: EngineHost, turn: Turn) {
  resetTurnStreamingOutput(host, turn, true);
  flushTurnOutput(host, turn, true);
  if (turn.thought.text) host.item(turn.thought);
  if (assistantHasContent(turn.assistant)) host.item({ ...turn.assistant, status: "completed" });
  turn.thought = { ...turn.thought, itemId: randomUUID(), createdAt: now(), text: "" };
  turn.assistantBlocks = [];
  turn.hasAssistantImage = false;
  turn.assistant = { ...turn.assistant, itemId: randomUUID(), createdAt: now(), text: "", contentBlocks: undefined };
}

export function handleIncomingRpcMessage(host: EngineHost, id: string, s: Session, m: RpcData) {
  s.lastActiveAt = Date.now();
  const p = m.params ?? {};
  const u = p.update ?? {};
  const turn = s.turn;
  if (m.method === "session/cancel_permission" && p.sessionId === s.sid) {
    for (const [approvalId, row] of host.approvals) {
      if (row.approval.threadId === id && row.rpcId === p.requestId) resolveApproval(host, id, approvalId, { cancelled: true }, "system");
    }
    return;
  }
  if (m.id != null) {
    if (m.method !== "session/request_permission") {
      s.rpc.send({ id: m.id, error: { code: -32601, message: "Unsupported method" } });
      return;
    }
    if (!turn || turn.internal || s.steering || s.closing || p.sessionId !== s.sid) {
      s.rpc.send({ id: m.id, result: { outcome: { outcome: "cancelled" } } });
      return;
    }
    const tool = p.toolCall ?? {};
    const approval = PendingApproval.parse({
      approvalId: randomUUID(),
      threadId: id,
      title: safePublicText(String(tool.title ?? "请求权限")),
      kind: tool.kind ?? "other",
      rawInput: clipToolInput(tool.rawInput ?? null),
      options: Array.isArray(p.options)
        ? p.options.map((option: RpcData) => ({ ...option, name: safePublicText(String(option.name ?? "")) }))
        : p.options,
      createdAt: now(),
    });
    turn.hasActivity = true;
    notifyOpeningDocsTurnActivity(turn);
    if (resolvePermissionRequestViaGate({ host, id, s, turn, rpcId: m.id, tool, approval })) return;
    splitTurn(host, turn);
    host.approvals.set(approval.approvalId, { approval, rpcId: m.id });
    if (s.turnStateRef) s.turnStateRef.current = transitionTurnState(s.turnStateRef.current, { type: "REQUEST_APPROVAL", approvalId: approval.approvalId });
    host.item({ type: "approval", itemId: approval.approvalId, threadId: id, createdAt: approval.createdAt, approval });
    const thread = host.update(id, { status: "waiting_approval" });
    if (thread.originKind === "bot") {
      host.notify({ level: "warn", title: "机器人等待审批", message: approval.title, projectId: thread.projectId, threadId: id, dedupKey: "bot-approval:" + id });
    }
    host.bus.emit({ type: "approval-requested", approval });
    return;
  }
  if (m.method !== "session/update" || s.closing) return;
  if (!s.sid) {
    captureEarlyLoadingUpdate(id, s, p, u, m);
    return;
  }
  if (p.sessionId !== s.sid) return;
  if (turn && u.sessionUpdate === "user_message_chunk" && !turn.hasActivity && !turn.tools.size && !turn.replay) {
    if (typeof u.content?.text !== "string") return;
    turn.echo = (turn.echo ?? "") + u.content.text;
    if (turn.prompt.startsWith(turn.echo)) {
      if (turn.echo === turn.prompt && !turn.echoAmbiguous) {
        try {
          const users = host.store.read(id).filter((item): item is Item<"user"> => item.type === "user");
          const priorUsers = users.slice(0, -1);
          turn.echoAmbiguous = priorUsers.some((item) => item.text === users.at(-1)?.text || (Boolean(item.text) && turn.prompt.endsWith(item.text)));
        } catch {
          turn.echoAmbiguous = true;
        }
      }
      return;
    }
    startTurnReplay(host, id, turn, turn.echo);
    return;
  }
  if (
    turn?.echoAmbiguous &&
    !turn.replay &&
    ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(String(u.sessionUpdate))
  ) {
    startTurnReplay(host, id, turn, turn.echo || turn.prompt, true);
  }
  if (turn?.replay && handleTurnReplayUpdate(s, turn, u)) return;
  if (u.sessionUpdate === "usage_update") {
    if (isDuplicateDevinSubagentUsageUpdate(u)) return;
    const used = usageCount.safeParse(u.used ?? null);
    const size = usageCount.safeParse(u.size ?? null);
    if (!used.success || !size.success) return;
    const usageUsed = used.data;
    const usageSize = size.data;
    if (turn) captureTurnUsage(turn, u.usage, u, u._meta, p._meta);
    const effectiveUsed = usageUsed !== null && usageUsed > 0 ? usageUsed : null;
    if (turn?.internal) Object.assign(turn.internal, { used: effectiveUsed, size: usageSize });
    if (effectiveUsed !== null || !turn?.internal) recordMeasuredContextUsage(host, id, { used: effectiveUsed, size: usageSize, modelId: turn?.actualModel ?? s.model });
    if (isAsyncContinuationTurn(turn)) noteAsyncContinuationUpdate(host, id, s, u);
    return;
  }
  if (applyRuntimeUpdate(host, id, s, u)) return;
  const activeTurn =
    turn ??
    maybeStartAsyncContinuation(host, id, s, u, (h, tid, th, en, sess, t, model) =>
      resolveTurnRouteAttribution(h, tid, th, en, sess, t, model, {}),
    );
  if (!activeTurn) return;
  if (activeTurn.internal) {
    if (u.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string" && u.content.text) {
      activeTurn.hasActivity = true;
      activeTurn.internal.text += u.content.text;
    }
    return;
  }
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      if (u.sessionUpdate === "agent_message_chunk" && u.content?.type === "image") {
        activeTurn.hasActivity = true;
        notifyOpeningDocsTurnActivity(activeTurn);
        flushTurnOutput(host, activeTurn, true);
        if (!(s.rpc instanceof PureLaborSession)) appendAssistantImage(host, activeTurn, s.cwd, u.content, true);
        break;
      }
      const delta = u.content?.text;
      if (typeof delta !== "string" || !delta) return;
      activeTurn.hasActivity = true;
      notifyOpeningDocsTurnActivity(activeTurn);
      activeTurn.textBytes = (activeTurn.textBytes ?? 0) + Buffer.byteLength(delta, "utf8");
      if (activeTurn.textBytes > MAX_REPLAY_TEXT_BYTES) {
        if (!activeTurn.outputBudgetExceeded) {
          activeTurn.outputBudgetExceeded = true;
          emitTurnOutput(host, activeTurn, "assistant", "\n[输出未显示：超过本轮安全文本预算]");
        }
        break;
      }
      const type = u.sessionUpdate === "agent_thought_chunk" ? "thought" : "assistant";
      const sanitized = activeTurn.output ? activeTurn.output[type].push(delta) : safePublicText(delta);
      const out = type === "assistant" && activeTurn.questionTextFilter ? activeTurn.questionTextFilter.push(sanitized) : sanitized;
      emitTurnOutput(host, activeTurn, type, out);
      break;
    }
    case "tool_call":
    case "tool_call_update": {
      if (typeof u.toolCallId !== "string" || !u.toolCallId.trim()) return;
      if (toolMayHaveSideEffect(u.kind ?? activeTurn.tools.get(u.toolCallId)?.kind, u.title ?? activeTurn.tools.get(u.toolCallId)?.title)) {
        activeTurn.hadToolSideEffect = true;
      }
      const inTurnTool = activeTurn.tools.get(u.toolCallId);
      const priorTool =
        !inTurnTool && (u.sessionUpdate === "tool_call_update" || isAsyncContinuationTurn(activeTurn))
          ? host.store.read(id).findLast(
              (item): item is Item<"tool_call"> => item.type === "tool_call" && item.toolCallId === u.toolCallId,
            )
          : undefined;
      const old = inTurnTool ?? priorTool;
      const nextItem = buildToolCallItem(id, u, old);
      if (!nextItem) return;
      if (!inTurnTool && !priorTool) splitTurn(host, activeTurn);
      activeTurn.tools.set(nextItem.toolCallId, nextItem);
      noteTurnToolLifecycle(host, id, activeTurn, nextItem);
      notifyOpeningDocsTurnActivity(activeTurn);
      const { kind: _kind, ...publicItem } = nextItem;
      host.item(publicItem);
      processQuestionToolUpdate(host, id, activeTurn, u, old);
      handleToolCallAttribution(host, id, s, activeTurn, nextItem, u);
    }
  }
  if (isAsyncContinuationTurn(activeTurn)) noteAsyncContinuationUpdate(host, id, s, u);
}

export function launchSession(
  host: EngineHost,
  lifecycle: LifecycleState,
  probeFlights: Map<string, Promise<Entry | undefined>>,
  thread: ThreadRecord,
  entry: Entry,
  text?: string,
  fresh = false,
  opts: LaunchOptions = {},
  internal?: InternalResult,
): Promise<void> {
  const id = thread.threadId;
  if (host.isDisposed()) throw httpError(503, "Kernel shutting down");
  if (host.sessions.get(id)?.task || host.sessions.get(id)?.closing || (!opts.resume && host.getAutoResume()?.pending(id))) {
    throw httpError(409, "Thread busy");
  }
  assertOfficialSelectionStable(host, entry.id, id);
  const cwd = host.preflightCwd(id);
  // An internal operation never settles the preceding user turn on its own.
  if (finalizeAsyncContinuation(host, id, { reason: internal ? "idle" : "preempted" })) clearApprovals(host, id);
  assertStickyAgyAccountActive(host, thread, entry, internal);
  let s = host.sessions.get(id);
  const isolated = isPureLaborThreadModel(host.dir, thread, entry);
  const priorIsolated = s?.rpc instanceof PureLaborSession ? s.rpc : undefined;
  if (s && (Boolean(priorIsolated) !== isolated || (priorIsolated && !priorIsolated.matchesPermissions(host.meta.thread(thread))))) {
    return host.cancel(id, true).then(() => {
      if (text) host.update(id, { status: "running" });
      return launchSession(host, lifecycle, probeFlights, thread, entry, text, fresh, opts, internal);
    }).catch(error => {
      if (internal) internal.error = "process-exit";
      else reportFailure(host, id, false, error);
    });
  } else if (!s) {
    const rpc = createSessionRpc(host, id, thread, entry, cwd, () => session);
    const session: Session = { rpc, cwd, closing: false, lastActiveAt: Date.now(), restorable: entry.transport === "claude-cli" };
    s = session;
    host.sessions.set(id, s);
  }
  s.lastActiveAt = Date.now();
  s.userTask = !!text && !internal;
  s.taskText = opts.attachments?.length
    ? [opts.rawText, ...opts.attachments.map((a) => a.relPath)].filter(Boolean).join("\n")
    : opts.rawText ?? text;
  const launchSeed = !internal && text
    ? { ...(opts.runId ? { runId: opts.runId } : {}), ...(opts.requestId ? { requestId: opts.requestId } : {}), userText: opts.rawText ?? text, ...(opts.createdBy ? { createdBy: opts.createdBy } : {}), startedAt: now() }
    : undefined;
  const runToken = Symbol(opts.runId ?? "turn");
  const turnStateRef = !internal && text ? { current: transitionTurnState(createInitialTurnState(), { type: "START", runId: opts.runId }) } : undefined;
  s.activeRunToken = runToken;
  s.turnStateRef = turnStateRef;
  s.activeTurnSeed = launchSeed;
  s.lastSettledMeta = undefined;
  s.steeredUserCancel = false;
  s.task = executeTurn(host, lifecycle, probeFlights, thread, entry, s, runToken, text, fresh, opts, internal).finally(() => {
    if (s.activeRunToken !== runToken) return;
    s.task = undefined;
    s.lastActiveAt = Date.now();
    queueMicrotask(() => { void reclaimIdle(host, lifecycle).catch(() => {}); });
    s.userTask = false;
    if (!text || internal || s.steering || (s.stopping && s.closing)) return;
    const outcome = s.outcome ?? "error";
    const settledMeta = snapshotTurnSettledMeta(
      s.lastSettledMeta ?? buildSettledMetaForTurn({ host, threadId: id, outcome, seed: launchSeed, launchOpts: opts, fallbackText: text }),
    );
    const autoResume = host.getAutoResume();
    if (s.pendingRetry && autoResume) {
      const retry = s.pendingRetry;
      delete s.pendingRetry;
      void autoResume.exhausted(retry).catch(() => {
        discardQueueOnFailure(host, id);
        settleSessionTurnOnce(host, turnStateRef, host.update(id, { status: "error", errorMessage: "无法自动续跑，请检查同来源账号状态" }), "error", settledMeta);
      });
      return;
    }
    const next = outcome === "ok" && host.queues.get(id)?.shift();
    const settled = next ? host.db.update(id, { status: "idle" }) : host.db.thread(id);
    if (next) {
      try { dispatchTurn(host, id, next.req, next.runId); }
      catch (error) { discardQueueOnFailure(host, id, next); reportFailure(host, id, false, error); }
      persistQueue(host.dir, id, host.queues.get(id) ?? []);
    } else if (outcome === "error") discardQueueOnFailure(host, id);
    settleSessionTurnOnce(host, turnStateRef, settled, outcome, settledMeta);
  });
  return s.task;
}

async function executeTurn(
  host: EngineHost,
  lifecycle: LifecycleState,
  probeFlights: Map<string, Promise<Entry | undefined>>,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  runToken: symbol,
  text?: string,
  fresh = false,
  opts: LaunchOptions = {},
  internal?: InternalResult,
) {
  const id = thread.threadId;
  const allowFresh = fresh && !(isStickyAgyEntry(entry.id) && thread.acpSessionId);
  let loading = !s.sid && !!thread.acpSessionId && !allowFresh;
  let status: Item<"assistant">["status"] = "completed";
  let newAcpSession = false;
  let persistedNew = false;
  let combinedTask = false;
  let failure: unknown;
  let incomplete: string | undefined;
  try {
    host.failureEnvelopes.delete(id);
    await lifecycle.hibernating.get(id);
    if (host.retryCleanup.has(id)) await retryClose(host, id);
    assertStickyAgyAccountActive(host, thread, entry, internal);

    const requestedEffortRaw = opts.effort !== undefined ? opts.effort : thread.effort ?? host.meta.read().threads[id]?.effort ??
      (s.rpc instanceof PureLaborSession ? splitLegacyModelEffort(thread.modelId ?? entry.defaultModelId ?? "").effort : undefined);
    let requestedEffort = typeof requestedEffortRaw === "string" && requestedEffortRaw.trim() ? requestedEffortRaw.trim() : undefined;
    const activeModelCheck = thread.modelId ?? (s.sid ? s.model : undefined) ?? entry.defaultModelId;
    const turnGuard = buildThreadGuardOptions(host, thread, requestedEffort, undefined, {
      creationSource: opts.creationSource,
    });
    assertEntryModelEnabled(entry, activeModelCheck ?? null, turnGuard);
    const isolated = s.rpc instanceof PureLaborSession;
    if (isolated && (internal || isHarnessRestrictedCreatedBy(opts.createdBy))) {
      throw httpError(403, "此操作需要授权的常规入口");
    }
    if (thread.modelId && (!s.sid || entry.id === "lenny")) {
      const preflight = await resolveManagedModelStep(host, entry.id, thread.modelId, s.model, requestedEffort, thread.modelId, entry, turnGuard);
      requestedEffort = preflight.requestedEffort;
    }
    const lockedManualTarget = resolveLockedManualSelectedTarget(host, thread, opts, internal);
    if (s.rpc instanceof PureLaborSession) {
      s.rpc.setResolvedEffort(requestedEffort);
      s.rpc.setManualSelectedTarget(lockedManualTarget);
    }
    await runWithCredentialRotationRetry(host, id, thread, entry, s, allowFresh, async (attemptLoading) => {
      newAcpSession = false;
      persistedNew = false;
      const connected = await ensureSessionConnected(host, probeFlights, id, thread, entry, s, text, fresh, opts, internal, attemptLoading);
      loading = connected.loading;
      newAcpSession = connected.newAcpSession;
      combinedTask = connected.combinedTask;
      text = connected.text;
      if (connected.aborted) return;
      if (isolated) {
        s.model = thread.modelId ?? entry.defaultModelId;
        s.effort = requestedEffort;
      } else {
        await negotiateTurnModelAndEffort(host, probeFlights, id, thread, entry, s, requestedEffort, turnGuard);
      }
      const restrictedWriteScope = !internal && isHarnessRestrictedCreatedBy(opts.createdBy) ? ("harness_docs_only" as const) : undefined;
      const skipUncontrolledCloseout = !isolated && await prepareTurnPermissionControl({
        host, id, thread, entry, s, restrictedWriteScope, createdBy: opts.createdBy, isInternal: Boolean(internal),
      });
      if (newAcpSession && !s.closing && (!thread.acpSessionId || allowFresh || Boolean(opts.interruptedTask))) {
        host.update(id, { acpSessionId: s.sid });
        persistedNew = true;
      }
      if (text && !s.closing && !skipUncontrolledCloseout) {
        try {
          ({ status, failure, incomplete } = await runTurnPrompt(host, id, thread, entry, s, text, combinedTask, opts, internal, newAcpSession, lockedManualTarget));
        } finally {
          if (restrictedWriteScope && !s.closing && s.sid && !(s.rpc instanceof ClaudeCliRunner)) {
            await restorePreRestrictedPermissionIfReady(host, id, s, entry).catch((restoreErr) => {
              console.warn("[turnRunner] restore ACP permission after restricted turn failed:", id, restoreErr);
            });
          }
        }
      }
    });
  } catch (e) {
    if (s.activeRunToken !== runToken) return;
    if (!s.closing) {
      if (isSteeredCancelRpcError(s, e)) {
        status = "cancelled";
        s.steeredUserCancel = true;
        clearApprovals(host, id);
      } else {
        failure = e;
        if (s.turn && e instanceof Error && "turnUsage" in e) captureTurnUsage(s.turn, e.turnUsage as RpcData);
        status = "error";
        s.closing = true;
        s.steeredUserCancel = false;
        clearApprovals(host, id);
        if (internal && s.turn) {
          await s.rpc.call("session/cancel", { sessionId: s.sid }, 2000).catch((cancelErr) => {
            console.warn("[turnRunner] internal cancel error:", cancelErr);
          });
        }
        try { await s.rpc.close(); } catch { host.retryCleanup.set(id, s.rpc); }
      }
    }
  } finally {
    if (s.activeRunToken !== runToken) {
      cleanupStagedSet(s.cwd, s.turn?.replay?.stagedImages);
    } else {
      finalizeExecutedTurn(host, id, thread, entry, s, text, fresh, opts, internal, { loading, status, persistedNew, failure, incomplete });
    }
  }
}

async function runTurnPrompt(
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  text: string,
  combinedTask: boolean,
  opts: LaunchOptions,
  internal: InternalResult | undefined,
  newAcpSession: boolean,
  manualSelectedTarget?: import("../../shared/contracts/paidBillingPolicy").ManualSelectedApiKeyTarget,
): Promise<{ status: Item<"assistant">["status"]; failure?: unknown; incomplete?: string }> {
  let status: Item<"assistant">["status"] = "completed";
  let failure: unknown;
  let incomplete: string | undefined;

  const command = opts.rawText?.match(/^\/([^\s]+)/)?.[1];
  const threadMeta = host.meta.read().threads[id];
  const commands = command && threadMeta?.runtime?.availableCommands;
  const agentCommand = command && !combinedTask && (commands ? commands.some((c) => c.name.replace(/^\//, "") === command) : entry.transport === "claude-cli");
  if (agentCommand) {
    text = opts.rawText!;
    const attachmentRefs = (opts.attachments ?? []).map((a) => a.relPath).filter(Boolean);
    if (attachmentRefs.length) text += (text ? "\n\n" : "") + "附件文件引用：\n" + attachmentRefs.join("\n");
    if (!internal && command === "compact") invalidateContextUsage(host, id, "compacted");
  }
  const isolated = s.rpc instanceof PureLaborSession;
  const isFirstTurn = !isolated && !internal && !agentCommand && isFirstThreadTurn(host, id);
  const userPrompt = opts.rawText ?? text;
  const automated = opts.creationSource === "schedule" || opts.creationSource === "bot" || opts.creationSource === "room";
  const recallPrompt = isFirstTurn && !automated && !opts.resume && !/^\s*\//.test(userPrompt) && !isHarnessRestrictedCreatedBy(opts.createdBy)
    ? userPrompt : undefined;
  const { context, switchBootstrap, startup, openingSent, harnessOpening, prefixParts } = isolated
    ? { openingSent: { whoami: false, agentsMd: false }, prefixParts: buildIsolatedProjectToolsOpeningPrefix(host, thread, s.rpc, Boolean(agentCommand || internal)) }
    : await openingContext(host, thread, entry, Boolean(agentCommand || internal), recallPrompt, isFirstTurn);
  const openingTracker = createOpeningDocsTurnTracker(host, id, openingSent);
  const hasObservedTurnActivity = () =>
    Boolean(s.turn && (s.turn.hasActivity || s.turn.tools.size > 0 || assistantHasContent(s.turn.assistant)));
  const handoffCmdContext =
    Boolean(!isolated && agentCommand && !internal && command !== "compact") && Boolean(threadMeta?.handoffMeta)
      ? host.db.getThreadBootstrapContext(id) || undefined
      : undefined;
  const effectiveContext = context ?? handoffCmdContext;
  if (handoffCmdContext) {
    text += "\n\n---\n\n" + handoffCmdContext;
  }
  const officialAccounts = entry.id === "omp" || entry.id === "opencode" ? await captureOfficialAccounts(host, thread, entry) : undefined;
  if (s.closing) return { status: "cancelled" };
  if (prefixParts.length) text = prefixParts.join("\n\n---\n\n") + "\n\n---\n\n" + text;
  const base = { threadId: id, createdAt: now() };
  const turnStartMs = Date.now();
  if (!internal) {
    const runtime = host.meta.runtime(id, { runStartedAt: new Date(turnStartMs).toISOString() }, ["lastOutcome"]);
    host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
  }
  const roomLedger = (opts as { roomLedger?: RoomLedgerTag }).roomLedger;
  if (roomLedger) (s as Session & { lastRoomLedger?: RoomLedgerTag }).lastRoomLedger = roomLedger;
  else delete (s as Session & { lastRoomLedger?: RoomLedgerTag }).lastRoomLedger;
  const restrictedWriteScope = !internal && isHarnessRestrictedCreatedBy(opts.createdBy) ? ("harness_docs_only" as const) : undefined;
  const turnRunId = opts.runId ?? randomUUID();
  const turnId = randomUUID();
  const turnIdentity = buildTurnCallerIdentity(host, thread, turnId, turnRunId, opts.creationSource);
  if (!internal) { s.lastCreationSource = opts.creationSource; if (!restrictedWriteScope) delete s.lastRestrictedContext; }
  if (restrictedWriteScope) s.lastRestrictedContext = { scope: restrictedWriteScope, createdBy: opts.createdBy, runId: turnRunId };
  s.turn = {
    officialAccounts,
    ...(roomLedger ? { roomLedger } : {}),
    ...(restrictedWriteScope ? { restrictedWriteScope } : {}),
    ...(opts.createdBy ? { createdBy: opts.createdBy } : {}),
    runId: turnRunId, ...(opts.requestId ? { requestId: opts.requestId } : {}),
    turnId,
    turnIdentity,
    ...(manualSelectedTarget ? { manualSelectedTarget } : {}),
    parentCallId: opts.retryOf?.callId ?? opts.resume?.failedCallId,
    parentTurnId: opts.retryOf?.turnId ?? opts.resume?.failedTurnId,
    callIds: new Set(),
    prompt: text,
    userText: userPrompt,
    internal, agentCommand: Boolean(agentCommand),
    start: turnStartMs,
    price: turnPrice(s.model ?? thread.modelId),
    entryId: entry.id,
    tools: new Map(),
    output: !(s.rpc instanceof ClaudeCliRunner) ? { thought: createExactStreamSanitizer(), assistant: createExactStreamSanitizer() } : undefined,
    assistant: { ...base, itemId: randomUUID(), type: "assistant", text: "" },
    assistantBlocks: [],
    hasAssistantImage: false,
    imageBudget: { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES, remainingCount: MAX_ASSISTANT_TURN_IMAGES },
    thought: { ...base, itemId: randomUUID(), type: "thought", text: "" },
  } as Turn;
  registerOpeningDocsActivityHook(s.turn, openingTracker.markApplied);
  for (const other of host.sessions.values()) {
    if (other !== s && other.turn?.entryId === entry.id) {
      other.turn.concurrentRouting = true;
      s.turn.concurrentRouting = true;
    }
  }
  if (s.rpc instanceof ClaudeCliRunner) {
    s.rpc.permissionMode = host.meta.thread(thread).effectivePermissionMode;
    s.rpc.restrictedWriteScope = restrictedWriteScope;
  } else if (s.turn.restrictedWriteScope && !s.closing && s.sid) {
    const recheck = await ensureStrictHostControlledPermission(host, id, s, entry);
    if (!recheck.ok) throw httpError(409, recheck.reason || "受限回合无法确认逐次宿主审批锁定，已阻止发送");
  }
  const skipAttribution = Boolean(
    isolated || internal || isReadOnlyOrPlanMode(threadMeta?.runtime, s.configOptions, threadMeta?.permissionMode) || host.db.project(thread.projectId).isSystem,
  );
  const initAttr = beginTurnAttribution(id, s.cwd, skipAttribution);
  if (initAttr) await initAttr;
  // ACP processes can be reused across prompts; the adapter must forward
  // this prompt's metadata as x-syn-turn-id, not a process-wide env value.
  const attachmentPlan =
    !isolated && !internal && !opts.resume
      ? inspectPromptAttachments(s.cwd, opts.attachments ?? [], {
          supportsImages: !!s.supportsImages,
          allowGif: entry.id !== "agy" && entry.id !== "antigravity",
          isSlashCommand: Boolean(command),
        })
      : { imageBlocks: [], dispositions: [], noticeMessage: undefined };
  if (attachmentPlan.noticeMessage) {
    host.item({ type: "system_error", itemId: randomUUID(), createdAt: now(), threadId: id, message: attachmentPlan.noticeMessage });
  }
  const images = attachmentPlan.imageBlocks;
  const promptCallId = generateSafeCorrelationId("call");
  const buildPromptMeta = (callId: string, parentCallId?: string) => ({
    runId: s.turn!.runId,
    callId,
    turnId: s.turn!.turnId,
    ...(parentCallId ?? s.turn!.parentCallId ? { parentCallId: parentCallId ?? s.turn!.parentCallId } : {}),
    ...(s.turn!.parentTurnId ? { parentTurnId: s.turn!.parentTurnId } : {}),
  });
  const plain = { sessionId: s.sid, prompt: [{ type: "text", text }], _meta: buildPromptMeta(promptCallId) };
  let result: RpcData;
  openingTracker.markAttempted();
  const activeTurnIdentity = s.turn.turnIdentity ?? turnIdentity;
  s.turn.turnIdentity = activeTurnIdentity;
  await assertTurnIdentitySynced(host, activeTurnIdentity, thread.threadId, turnId, s.mountedManagedHubUrl);
  try {
    result = await s.rpc.call("session/prompt", { ...plain, prompt: [...plain.prompt, ...images] }, internal?.timeoutMs ?? MAX_PROMPT_RPC_MS);
  } catch (error) {
    const probeEnv = resolveFailureEnvelope(id, error, { turn: s.turn });
    const canFallbackFromImage =
      images.length > 0 &&
      !s.closing && !s.stopping && !s.steering &&
      !s.turn.hasActivity && !s.turn.tools.size && !s.turn.replay &&
      probeEnv.category === "unsupported_image" && probeEnv.source === "upstream";
    if (!canFallbackFromImage) {
      openingTracker.handlePromptError(hasObservedTurnActivity(), error, probeEnv.category);
      throw error;
    }
    s.turn.echo = undefined;
    const fallbackCallId = generateSafeCorrelationId("call");
    try {
      result = await s.rpc.call("session/prompt", { ...plain, _meta: buildPromptMeta(fallbackCallId, promptCallId) }, internal?.timeoutMs ?? MAX_PROMPT_RPC_MS);
    } catch (fallbackError) {
      const fallbackEnv = resolveFailureEnvelope(id, fallbackError, { turn: s.turn });
      openingTracker.handlePromptError(hasObservedTurnActivity(), fallbackError, fallbackEnv.category);
      if (fallbackError instanceof Error) fallbackError.message += "。可切换支持图片的模型或新开对话。";
      throw fallbackError;
    }
    host.item({ type: "system_error", itemId: randomUUID(), createdAt: now(), threadId: id, message: "所选模型不支持图片，已改为发送图片路径" });
  } finally {
    if (s.rpc instanceof ClaudeCliRunner) s.rpc.restrictedWriteScope = undefined;
  }
  if (s.turn) captureTurnUsage(s.turn, result.usage, result, result._meta);
  if (internal) internal.stopReason = result.stopReason;
  if (result.stopReason === "end_turn" || hasObservedTurnActivity()) {
    openingTracker.markApplied();
  }
  if (result.stopReason === "cancelled" || (s.steering && result.stopReason !== "end_turn")) status = "cancelled";
  else if (result.stopReason && result.stopReason !== "end_turn") {
    status = "error";
    const reason = "本轮未正常完成：" + safePublicText(String(result.stopReason));
    const stopError = Object.assign(Error(reason), { code: String(result.stopReason), source: "upstream", hasUpstreamResponse: true });
    if (newAcpSession && !s.turn.hasActivity && !s.turn.tools.size) throw stopError;
    failure = stopError;
    incomplete = reason;
    if (internal) internal.error = reason;
  } else if (({ status, failure, incomplete } = reconcileTurnOutcomeWithGateway(host, entry, s, { loading: false, status, persistedNew: false, failure, incomplete })).status === "completed" && !s.closing) {
    if (startup && (!result.stopReason || result.stopReason === "end_turn")) openingTracker.markApplied();
    if (harnessOpening) host.meta.markHarnessOpeningApplied(id);
    if (effectiveContext) host.db.clearThreadBootstrapContext(id);
    if (switchBootstrap) host.meta.consumeAccountSwitchBootstrap(id);
  }
  return { status, failure, incomplete };
}

function finalizeExecutedTurn(
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  text: string | undefined,
  fresh: boolean,
  opts: LaunchOptions,
  internal: InternalResult | undefined,
  state: { loading: boolean; status: Item<"assistant">["status"]; persistedNew: boolean; failure: unknown; incomplete: string | undefined },
) {
  const mountedHubUrl = s.mountedManagedHubUrl;
  const { loading, status, persistedNew, failure, incomplete } = reconcileTurnOutcomeWithGateway(host, entry, s, state);
  finishTurnAttribution(id, host, s, s.turn);
  if (s.loadingHistory) {
    cleanupStagedSet(s.cwd, s.loadingHistory.stagedImages);
    delete s.loadingHistory;
  }
  if (host.sessions.get(id) !== s) {
    cleanupStagedSet(s.cwd, s.turn?.replay?.stagedImages);
    if (s.turn && !host.sessions.has(id)) void syncTurnIdentityBestEffort(host, null, id, s.turn.turnId, mountedHubUrl);
    return;
  }
  const cancelling = s.turnStateRef?.current.phase === "cancelling" || s.closing;
  s.outcome = status === "error" ? "error" : cancelling || status !== "completed" ? "cancelled" : "ok";
  if (persistedNew && s.outcome !== "ok" && !s.turn?.hasActivity && !s.turn?.tools.size && !isStickyAgyEntry(entry.id)) {
    host.update(id, { acpSessionId: fresh ? null : (thread.acpSessionId ?? null) });
  }
  let prebuiltEnvelope: ErrorEnvelope | undefined;
  let capturedTurn: Turn | undefined;
  let unknownQuotaAccountNotice = false;
  if (s.turn) {
    capturedTurn = s.turn;
    resetTurnStreamingOutput(host, s.turn, false);
    clearThreadCommandWait(host, id, false);
    finalizeTurnReplay(host, s, s.turn);
    flushTurnOutput(host, s.turn);
    const elapsed = Date.now() - s.turn.start;
    const model = s.turn.actualModel ?? s.model ?? thread.modelId ?? null;
    const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
    const { route, event, receiptCallIds = [], receiptRequestIds = [] } = resolveTurnRouteAttribution(host, id, thread, entry, s, s.turn, model, opts, internal);
    try {
      if (route && !internal) {
        s.turn.assistant.routeAttribution = host.routeBinding.recordTurnRoute(id, entry.id, route, s.sid ?? thread.acpSessionId, config);
      }
      const roomLedger = (s.turn as Turn & { roomLedger?: RoomLedgerTag }).roomLedger;
      const failText = [incomplete, failure instanceof Error ? failure.message : typeof failure === "string" ? failure : ""].filter(Boolean).join(" ");
      const failCode = typeof (failure as { code?: unknown } | undefined)?.code === "string" ? String((failure as { code: string }).code) : undefined;
      const turnCancelReason =
        /idle.?timeout|timed.?out|timeout|deadline/i.test(`${failCode ?? ""} ${failText}`)
          ? "caller_timeout"
          : s.outcome === "cancelled"
            ? "user_stopped"
            : undefined;
      s.turn.assistant.turnUsage = recordTurn(
        host.dir,
        {
          id: s.turn.runId, turnId: s.turn.turnId, callIds: [...new Set([...s.turn.callIds, ...receiptCallIds])],
          synCallId: receiptCallIds[0], requestIds: receiptRequestIds, threadId: id, projectId: thread.projectId, entryId: entry.id, model,
          effort: s.effort ?? null, durationMs: elapsed, status: s.outcome, retryCount: opts.resume?.retryCount ?? 0,
          ...(turnCancelReason ? { cancelReason: turnCancelReason } : {}),
          ...(failCode ? { errorCode: failCode } : {}),
          ...(failText ? { error: safePublicText(failText).slice(0, 240) } : {}),
          ...(roomLedger
            ? {
                ...(roomLedger.roomId ? { roomId: roomLedger.roomId } : {}),
                roundId: roomLedger.roundId,
                memberId: roomLedger.memberId,
                machineId: roomLedger.machine,
                retryRelation: roomLedger.retryRelation,
                roomAccount: roomLedger.account,
              }
            : {}),
        },
        route, s.turn.usage, undefined, s.turn.price,
      );
    } catch {
      host.notify({ threadId: id, title: "用量账本保存失败", message: "请检查数据目录的剩余空间与写入权限。", level: "warn" });
    }
    if (internal) {
      s.turn = undefined;
      void syncTurnIdentityBestEffort(host, null, id, capturedTurn.turnId, mountedHubUrl);
      if (failure) { internal.error = String((failure as NodeJS.ErrnoException).code ?? "internal"); host.sessions.delete(id); }
      return;
    }
    const resolvedModel = typeof model === "string" ? model.trim() : "";
    if (
      resolvedModel &&
      !entry.managedCatalog &&
      !host.db.thread(id).modelId &&
      /^(?:[a-z0-9._~-]+(?::model)?\/){0,2}(?:gemini|claude|opus|sonnet|haiku|fable|gpt|o[134]|deepseek|glm|qwen|kimi|moonshot|minimax|mistral|codestral|gemma|orchestrator|swe-|devin|grok|llama|muse|big-pickle|flint|mimo|nemotron)/i.test(
        resolvedModel,
      )
    ) {
      host.update(id, { modelId: resolvedModel });
    }
    const statusHint = event?.status && /^\d{3}$/.test(event.status) ? Number(event.status) : undefined;
    if (status === "error" && failure) {
      prebuiltEnvelope = resolveFailureEnvelope(id, failure, {
        turn: s.turn, statusHint, loading: loading || (failure as { code?: string })?.code === "load_error",
      });
    }
    if (thread.originKind !== "room" && !(s.rpc instanceof PureLaborSession)) {
      ({ unknownQuotaAccountNotice } = prepareAutoResumePendingRetry({
        host, id, entryId: entry.id, s, turn: s.turn, status, route, event, failure, incomplete, prebuiltEnvelope, launchOpts: opts,
      }));
    }
    if (s.turn.thought.text) host.item(s.turn.thought);
    if (assistantHasContent(s.turn.assistant) || s.turn.assistant.routeAttribution) {
      host.item({ ...s.turn.assistant, status: s.closing && status !== "error" ? "cancelled" : status, durationMs: Date.now() - s.turn.start });
      if (s.turn.createdBy !== "harness_closeout_auto" && opts.createdBy !== "harness_closeout_auto") host.db.update(id, { lastActivityAt: now() });
    } else if ((s.closing && status !== "error") || status === "cancelled") {
      host.item({ type: "system_error", threadId: id, itemId: randomUUID(), createdAt: now(), message: "本轮已取消" });
    }
    s.lastSettledRunId = capturedTurn.runId;
    s.lastSettledMeta = buildSettledMetaForTurn({ host, threadId: id, outcome: s.outcome, turn: capturedTurn, seed: s.activeTurnSeed, launchOpts: opts, fallbackText: text, failure });
    host.recordSettledRunId?.(id, capturedTurn.runId);
    s.turn = undefined;
    void syncTurnIdentityBestEffort(host, null, id, capturedTurn.turnId, mountedHubUrl);
  } else {
    if (!internal && text) {
      s.lastSettledMeta = buildSettledMetaForTurn({ host, threadId: id, outcome: s.outcome, seed: s.activeTurnSeed, launchOpts: opts, fallbackText: text, failure });
      if (s.lastSettledMeta.runId) {
        s.lastSettledRunId = s.lastSettledMeta.runId;
        host.recordSettledRunId?.(id, s.lastSettledMeta.runId);
      }
    }
    if (s.closing && status !== "error" && text) {
      host.item({ type: "system_error", threadId: id, itemId: randomUUID(), createdAt: now(), message: "本轮已取消" });
    }
  }
  if (internal) {
    if (failure) { internal.error = "internal"; host.sessions.delete(id); }
    return;
  }
  if (s.userTask) reconcileQuestionOnTurnFinalize(host, id, s, capturedTurn);
  if (status === "error") {
    const isLoadErr = loading || (failure as { code?: string })?.code === "load_error";
    const errorEnvelope = prebuiltEnvelope ?? resolveFailureEnvelope(id, failure, { turn: capturedTurn, loading: isLoadErr });
    const willAutoResume = Boolean(s.pendingRetry && host.getAutoResume() && !s.steering && !s.stopping);
    if (incomplete && !s.closing) clearApprovals(host, id);
    if (!willAutoResume && !s.steering) discardQueueOnFailure(host, id);
    if (s.closing || !incomplete) host.sessions.delete(id);
    reportFailure(host, id, isLoadErr, failure, { turn: capturedTurn, prebuiltEnvelope: errorEnvelope, deferThreadErrorState: willAutoResume });
    if (unknownQuotaAccountNotice) {
      host.item({ type: "system_error", threadId: id, itemId: randomUUID(), createdAt: now(), message: "额度用尽，无法确认当前来源账号，已停止自动续跑" });
    }
    if (willAutoResume) return;
    if (!s.steering) discardQueueOnFailure(host, id);
  } else {
    if (s.outcome === "error" && !s.steering) discardQueueOnFailure(host, id);
    if (!s.closing) {
      clearApprovals(host, id);
      if (!s.steering && (!host.queues.get(id)?.length || s.outcome !== "ok")) host.update(id, { status: "idle" });
    }
  }
  syncThreadBackgroundWait(host, id);
}
