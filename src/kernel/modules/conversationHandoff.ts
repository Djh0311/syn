import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as P from "../../shared/protocol";
import { extractTraceHeaders } from "../../shared/contracts/trace";
import { redactExactAndInternalTokens, redactSecrets } from "../../shared/redaction";
import { isLegacySunsetEntryId, isOfficialDevinEntry } from "../acpEntries";
import { automationAllowed } from "../botManager";
import {
  buildManualPersistentBotHandoffBootstrap,
  consumePersistentBotPendingCallbacks,
  formatPendingCallbackBody,
  subagentCallbackPairKey,
} from "../bots/botContextBuilder";
import { readPendingCallbacks, type PendingCallbacksState } from "../bots/pendingCallbacksStore";
import { isBotOwnedThread, retireBotRolloverThread } from "../bots/botLifecycleGuard";
import { entryModelId, splitModelEffort } from "../claudeAdapter";
import { assertNewThreadModelAllowed } from "../agent/sensitiveReferenceGuard";
import { httpError, now } from "../db";
import { assertProjectRunnable } from "../projectLifecycle";
import { resolveTrustedInboundSource } from "../agent/userOriginPolicy";
import type { DomainRequest, KernelContext } from "./context";
import { buildHandoffContext } from "./handoffContextBuilder";

export const EMPTY_HANDOFF_AUTO_TEXT =
  "请基于以上交接上下文继续推进未完成工作；如信息不足，请先用 read_thread 回查原对话并向我确认。";

const inFlightHandoffs = new Map<string, Promise<P.ConversationThreadRecord>>();

function deterministicHandoffFirstRequestId(threadId: string): string {
  const bytes = createHash("sha256").update(`handoff-first:${threadId}`).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function findExistingHandoffChild(
  ctx: KernelContext,
  parentThreadId: string,
  handoffRequestId: string,
): P.ConversationThreadRecord | undefined {
  const metaState = ctx.engine.meta.read();
  const existing = ctx.db.threads().find(
    (candidate) =>
      candidate.previousThreadId === parentThreadId &&
      metaState.threads[candidate.threadId]?.handoffMeta?.handoffRequestId === handoffRequestId,
  );
  return existing ? ctx.engine.meta.thread(existing, metaState) : undefined;
}

type HandoffMetaRecord = NonNullable<P.ConversationThreadRecord["handoffMeta"]>;

function hasHandoffFirstPayload(meta?: HandoffMetaRecord): boolean {
  return Boolean(meta?.firstMessage?.trim() || meta?.note?.trim() || meta?.attachments?.length);
}

async function dispatchHandoffFirstMessage(params: {
  ctx: KernelContext;
  req: DomainRequest;
  childId: string;
  permissionMode: P.PermissionMode | null;
  handoffMeta: HandoffMetaRecord;
  fullFirstText: string;
  hideFirstUserMessage?: boolean;
  model?: string;
  reasoningEffort?: HandoffMetaRecord["reasoningEffort"];
  workflowIds?: HandoffMetaRecord["workflowIds"];
  referencedThreadIds?: HandoffMetaRecord["referencedThreadIds"];
  attachments?: HandoffMetaRecord["attachments"];
}): Promise<P.ConversationThreadRecord> {
  const {
    ctx,
    req,
    childId,
    permissionMode,
    handoffMeta,
    fullFirstText,
    hideFirstUserMessage,
    model,
    reasoningEffort,
    workflowIds,
    referencedThreadIds,
    attachments,
  } = params;
  const { db, bus, engine } = ctx;
  const firstReqId = deterministicHandoffFirstRequestId(childId);
  const hasCustomNote = Boolean(handoffMeta.note?.trim());
  const isSystemHandoffShell =
    /^从\s+.+\s+接手。/m.test(fullFirstText) && fullFirstText.includes("【老板全部原话");
  const hasHumanInput = Boolean(
    (hasCustomNote || handoffMeta.firstMessage?.trim() || attachments?.length) && !isSystemHandoffShell,
  );
  const shouldHide =
    Boolean(hideFirstUserMessage) ||
    (isSystemHandoffShell && !hasCustomNote && !attachments?.length);
  const trusted = resolveTrustedInboundSource({
    caller: req.auth?.caller,
    headers: req.headers,
  });
  const isTrustedDesktop = trusted.creationSource === "user" && trusted.canAuthorize;
  let creationSource: string;
  let createdBy: string | undefined;
  if (shouldHide) {
    creationSource = "bot";
    createdBy = "handoff_auto";
  } else if (!isTrustedDesktop) {
    creationSource = trusted.creationSource;
    createdBy = trusted.createdBy ?? (isSystemHandoffShell ? "handoff_preamble" : "handoff_auto");
  } else if (isSystemHandoffShell) {
    creationSource = "bot";
    createdBy = "handoff_preamble";
  } else if (hasHumanInput) {
    creationSource = "user";
    createdBy = hasCustomNote ? "handoff_user_note" : undefined;
  } else {
    creationSource = "bot";
    createdBy = "handoff_auto";
  }
  try {
    await Promise.resolve(
      engine.sendMessage(
        childId,
        {
          text: fullFirstText,
          requestId: firstReqId,
          creationSource,
          ...(shouldHide ? { hidden: true } : {}),
          ...(createdBy ? { createdBy } : {}),
          ...(model ? { modelId: model } : {}),
          ...(reasoningEffort ? { effort: reasoningEffort } : {}),
          ...(workflowIds?.length ? { workflowIds } : {}),
          ...(referencedThreadIds?.length ? { referencedThreadIds } : {}),
          ...(attachments?.length ? { attachments } : {}),
        },
        false,
        undefined,
        extractTraceHeaders(req.headers),
      ),
    );
    if (shouldHide) {
      const persisted = ctx.store.read(childId).find((item) => item.itemId === firstReqId && item.type === "user");
      if (persisted && persisted.type === "user" && !persisted.hidden) {
        const hiddenItem: P.TranscriptItem = { ...persisted, hidden: true };
        ctx.store.append(hiddenItem);
        bus.emit({ type: "transcript-item", item: hiddenItem });
      }
    }
    engine.meta.setThread(childId, permissionMode, {
      ...handoffMeta,
      firstMessageAutoSent: true,
    });
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error ?? "首条消息自动发送失败");
    const safeErrMsg =
      redactSecrets(redactExactAndInternalTokens(rawMsg)).replace(/\s+/g, " ").trim().slice(0, 300) ||
      "首条消息自动发送失败";
    engine.meta.setThread(childId, permissionMode, {
      ...handoffMeta,
      firstMessageAutoSent: false,
      firstMessageError: safeErrMsg,
    });
  }
  const result = engine.meta.thread(db.thread(childId));
  bus.emit({ type: "thread-updated", thread: result });
  return result;
}

function needsPendingCallbacksReconcile(ctx: KernelContext, existing: P.ThreadRecord): boolean {
  if (existing.originKind !== "bot" || !existing.botId) return false;
  return ctx.engine.meta.hasPendingCallbacksCleanupRetry(existing.threadId);
}

function reconcileBotPendingCallbacks(
  ctx: KernelContext,
  child: P.ThreadRecord,
  explicitPendingState?: PendingCallbacksState,
): void {
  if (child.originKind !== "bot" || !child.botId) return;
  const botRoot = path.join(ctx.dir, "bots");
  const retryBatch = ctx.engine.meta.getPendingCallbacksCleanupBatch(child.threadId);

  let pendingState: PendingCallbacksState;
  if (explicitPendingState) {
    const batchKeys = [
      ...new Set(explicitPendingState.items.map((cb) => subagentCallbackPairKey(cb.subagentThreadId, cb.settledAt))),
    ];
    const batchOverflow = Math.max(0, explicitPendingState.overflowCount);
    if (!batchKeys.length && batchOverflow <= 0) {
      if (retryBatch.retry) ctx.engine.meta.setPendingCallbacksCleanupBatch(child.threadId, null);
      return;
    }
    // Persist the exact original batch before consuming so any failed/interrupted cleanup
    // retry only consumes this batch and never swallows callbacks arriving afterwards.
    ctx.engine.meta.setPendingCallbacksCleanupBatch(child.threadId, {
      keys: batchKeys,
      overflowCount: batchOverflow,
    });
    pendingState = explicitPendingState;
  } else {
    if (!retryBatch.retry) return;
    const live = readPendingCallbacks(botRoot, child.botId);
    if (retryBatch.keys !== undefined || retryBatch.overflowCount !== undefined) {
      const allowedKeys = new Set(retryBatch.keys ?? []);
      const allowedOverflow = Math.max(0, retryBatch.overflowCount ?? 0);
      pendingState = {
        items: live.items.filter((cb) => allowedKeys.has(subagentCallbackPairKey(cb.subagentThreadId, cb.settledAt))),
        overflowCount: Math.min(live.overflowCount, allowedOverflow),
      };
    } else {
      pendingState = live;
    }
    if (!pendingState.items.length && pendingState.overflowCount <= 0) {
      ctx.engine.meta.setPendingCallbacksCleanupBatch(child.threadId, null);
      return;
    }
  }

  const targetProject = ctx.db.project(child.projectId);
  consumePersistentBotPendingCallbacks({
    root: botRoot,
    botId: child.botId,
    threadId: child.threadId,
    project: targetProject,
    pendingState,
    store: ctx.store,
    bus: ctx.bus,
  });
  ctx.engine.meta.setPendingCallbacksCleanupBatch(child.threadId, null);
}

async function reconcileExistingHandoffChild(params: {
  ctx: KernelContext;
  req: DomainRequest;
  parentThreadId: string;
  handoffRequestId: string;
  existing: P.ConversationThreadRecord;
}): Promise<P.ConversationThreadRecord> {
  const { ctx, req, parentThreadId, handoffRequestId, existing } = params;
  if (needsPendingCallbacksReconcile(ctx, existing)) {
    reconcileBotPendingCallbacks(ctx, existing);
  }
  const meta = existing.handoffMeta;
  if (!meta?.autoSendFirstMessage || meta.firstMessageAutoSent !== undefined) {
    return existing;
  }
  const metaState = ctx.engine.meta.read();
  const latestRecord = ctx.db.threads().find(
    (candidate) =>
      candidate.previousThreadId === parentThreadId &&
      metaState.threads[candidate.threadId]?.handoffMeta?.handoffRequestId === handoffRequestId,
  );
  if (!latestRecord) return existing;
  const latestMeta = metaState.threads[latestRecord.threadId]?.handoffMeta;
  const latestNote = latestMeta?.note?.trim() ?? "";
  if (!latestMeta?.autoSendFirstMessage || latestMeta.firstMessageAutoSent !== undefined) {
    return ctx.engine.meta.thread(latestRecord, metaState);
  }
  const isEmptyAuto = !hasHandoffFirstPayload(latestMeta);
  const fullFirstText = latestMeta.firstMessage?.trim() || latestNote || (isEmptyAuto ? EMPTY_HANDOFF_AUTO_TEXT : "");
  const permissionMode = metaState.threads[latestRecord.threadId]?.permissionMode ?? null;
  const firstReqId = deterministicHandoffFirstRequestId(latestRecord.threadId);
  const userItems = ctx.engine.items(latestRecord.threadId).filter((i) => i.type === "user");
  const existingAutoItem = userItems.find((i) => i.itemId === firstReqId);
  if (existingAutoItem) {
    if (isEmptyAuto && existingAutoItem.type === "user" && !existingAutoItem.hidden) {
      const hiddenItem: P.TranscriptItem = { ...existingAutoItem, hidden: true };
      ctx.store.append(hiddenItem);
      ctx.bus.emit({ type: "transcript-item", item: hiddenItem });
    }
    ctx.engine.meta.setThread(latestRecord.threadId, permissionMode, {
      ...latestMeta,
      firstMessageAutoSent: true,
    });
    const reconciled = ctx.engine.meta.thread(ctx.db.thread(latestRecord.threadId));
    ctx.bus.emit({ type: "thread-updated", thread: reconciled });
    return reconciled;
  }
  if (userItems.length > 0 || latestRecord.status === "running" || ctx.engine.busy(latestRecord.threadId)) {
    return ctx.engine.meta.thread(latestRecord, metaState);
  }
  return dispatchHandoffFirstMessage({
    ctx,
    req,
    childId: latestRecord.threadId,
    permissionMode,
    handoffMeta: latestMeta,
    fullFirstText,
    hideFirstUserMessage: isEmptyAuto,
    model: latestMeta.toModelId ?? latestRecord.modelId ?? undefined,
    reasoningEffort: latestMeta.reasoningEffort,
    workflowIds: latestMeta.workflowIds,
    referencedThreadIds: latestMeta.referencedThreadIds,
    attachments: latestMeta.attachments,
  });
}

function resolveSafeSourceLabel(ctx: KernelContext, entryId: string): string {
  try {
    return ctx.entry(entryId).label;
  } catch (error) {
    void error;
    return isLegacySunsetEntryId(entryId) ? "Hermes（已下线）" : entryId;
  }
}

export async function handleThreadHandoffPreview(params: {
  ctx: KernelContext;
  id: string;
  thread: P.ThreadRecord;
  untilItemId?: string;
}): Promise<P.HandoffPreviewResponse> {
  const { ctx, id, thread, untilItemId } = params;
  const allItems = await ctx.engine.itemsAsync(id);
  const project = ctx.db.project(thread.projectId);
  const preview = buildHandoffContext({
    thread,
    projectName: project.name,
    sourceLabel: resolveSafeSourceLabel(ctx, thread.entryId),
    allItems,
    touchedFiles: ctx.db.touched(id),
    untilItemId,
  });
  return P.HandoffPreviewResponse.parse(preview);
}

export async function handleThreadForkOrHandoff(params: {
  ctx: KernelContext;
  req: DomainRequest;
  id: string;
  thread: P.ThreadRecord;
  action: "fork" | "handoff";
  data: unknown;
  worktreeOperations: Set<string>;
}): Promise<P.ConversationThreadRecord> {
  const { ctx, req, id, thread, action, data, worktreeOperations } = params;
  const handoffRequestId =
    action === "handoff" ? req.current().options.idempotencyKey?.trim() || undefined : undefined;

  if (action === "handoff" && handoffRequestId) {
    const flightKey = `${id}:${handoffRequestId}`;
    const existingFlight = inFlightHandoffs.get(flightKey);
    if (existingFlight) return existingFlight;
    const existing = findExistingHandoffChild(ctx, id, handoffRequestId);
    if (existing) {
      const meta = existing.handoffMeta;
      if (
        (meta?.autoSendFirstMessage && meta.firstMessageAutoSent === undefined) ||
        needsPendingCallbacksReconcile(ctx, existing)
      ) {
        const pendingReconcile = reconcileExistingHandoffChild({
          ctx,
          req,
          parentThreadId: id,
          handoffRequestId,
          existing,
        }).finally(() => {
          inFlightHandoffs.delete(flightKey);
        });
        inFlightHandoffs.set(flightKey, pendingReconcile);
        return pendingReconcile;
      }
      return existing;
    }
    const pending = executeForkOrHandoff({
      ctx,
      req,
      id,
      thread,
      action,
      data,
      worktreeOperations,
      handoffRequestId,
    }).finally(() => {
      inFlightHandoffs.delete(flightKey);
    });
    inFlightHandoffs.set(flightKey, pending);
    return pending;
  }

  return executeForkOrHandoff({
    ctx,
    req,
    id,
    thread,
    action,
    data,
    worktreeOperations,
    handoffRequestId,
  });
}

async function executeForkOrHandoff(params: {
  ctx: KernelContext;
  req: DomainRequest;
  id: string;
  thread: P.ThreadRecord;
  action: "fork" | "handoff";
  data: unknown;
  worktreeOperations: Set<string>;
  handoffRequestId?: string;
}): Promise<P.ConversationThreadRecord> {
  const { ctx, req, id, thread, action, data, worktreeOperations, handoffRequestId } = params;
  const { db, bus, engine, entry } = ctx;

  if (action === "handoff" && handoffRequestId) {
    const existing = findExistingHandoffChild(ctx, id, handoffRequestId);
    if (existing) {
      return reconcileExistingHandoffChild({
        ctx,
        req,
        parentThreadId: id,
        handoffRequestId,
        existing,
      });
    }
  }

  if (engine.busy(id)) throw httpError(409, "Thread busy");
  const wt = engine.meta.requireReadable().threads[id]?.worktree;
  if (wt?.status === "handed_off") throw httpError(409, "工作副本已交给子对话，请在子对话中继续");
  if (wt?.status === "active" && thread.archived)
    throw httpError(409, "对话已归档，请先取消归档恢复后再交接工作副本");
  if (wt?.status === "active")
    assertProjectRunnable(db, thread.projectId, undefined, "交接工作副本");
  if (wt?.status === "active" && worktreeOperations.has(db.project(thread.projectId).cwd))
    throw httpError(409, "工作副本操作正在执行");
  if (wt?.status === "active" && action === "fork")
    throw httpError(409, "请先合并或丢弃工作副本，或改用交接");
  if (wt?.status === "active") engine.preflightCwd(id);

  const untilItemId = action === "fork" ? P.ForkThreadRequest.parse(data ?? {}).untilItemId : undefined;
  if (untilItemId !== undefined && !engine.items(id).some((i) => i.itemId === untilItemId))
    throw httpError(400, "Unknown untilItemId");

  const safeTitle = thread.title;
  const options = P.HandoffRequest.parse(action === "handoff" ? data : {});
  const target = options.agentId ?? thread.entryId;
  const targetEntry = entry(target);
  if (!targetEntry.installed) {
    try {
      if (!path.isAbsolute(targetEntry.command) || !fs.statSync(targetEntry.command).isFile())
        throw new Error("Target command missing");
      fs.accessSync(targetEntry.command, fs.constants.X_OK);
    } catch {
      throw httpError(400, "目标 Agent 未安装");
    }
  }

  const persistentBot =
    thread.originKind === "bot" && thread.botId
      ? (() => {
          try {
            const candidate = ctx.bots.get(thread.botId);
            return candidate.mode === "persistent" ? candidate : undefined;
          } catch (error) {
            if ((error as { status?: number }).status === 404) return undefined;
            throw error;
          }
        })()
      : undefined;
  const isActivePersistentBotHandoff =
    action === "handoff" && Boolean(persistentBot && persistentBot.activeThreadId === id);
  if (isActivePersistentBotHandoff && persistentBot) {
    if (ctx.bots.isMaintaining(persistentBot.botId)) throw httpError(409, "Bot busy");
    if (!automationAllowed(targetEntry) || isOfficialDevinEntry(targetEntry))
      throw httpError(400, "该入口未开放后台自动化");
  }

  const sourceProject = db.project(thread.projectId);
  let targetProjectId = thread.projectId;
  const requestedProjectId =
    action === "fork" && data && typeof data === "object" && typeof (data as { projectId?: unknown }).projectId === "string"
      ? (data as { projectId: string }).projectId.trim()
      : undefined;
  if (action === "fork" || (action === "handoff" && !isActivePersistentBotHandoff)) {
    if (requestedProjectId) {
      const candidate = db.project(requestedProjectId);
      if (candidate.isSystem || candidate.machineId !== sourceProject.machineId)
        throw httpError(400, "目标项目必须是同机非系统项目");
      targetProjectId = candidate.projectId;
    } else if (sourceProject.isSystem) {
      const userProjects = db
        .projects()
        .filter((p) => !p.isSystem && p.machineId === sourceProject.machineId)
        .map((p) => engine.meta.project(p));
      const fallback = userProjects.find((p) => !p.archived) ?? userProjects[0];
      if (fallback) targetProjectId = fallback.projectId;
    }
  }

  let model =
    options.modelId ??
    (target === thread.entryId
      ? (thread.modelId ?? (!targetEntry.managedCatalog ? targetEntry.defaultModelId : undefined))
      : targetEntry.defaultModelId);
  model = entryModelId(targetEntry, model);
  if (options.reasoningEffort) {
    const parsedBase = splitModelEffort(model ?? targetEntry.defaultModelId);
    const base = parsedBase.model;
    if (!base) throw httpError(400, "指定思考档位时需要模型");
    const variant = targetEntry.models?.find(
      (m) =>
        (m.familyId === base || m.modelId === base) &&
        m.variantEffort?.toLowerCase() === options.reasoningEffort!.toLowerCase(),
    );
    model = variant ? variant.modelId : base;
  }
  db.project(targetProjectId);
  assertNewThreadModelAllowed(ctx, {
    entry: targetEntry,
    modelId: model,
    projectId: targetProjectId,
    effort: options.reasoningEffort,
    botId: persistentBot?.botId ?? thread.botId,
    sourceThread: thread,
  });

  const note = options.note;
  const trimmedNote = note?.trim() ?? "";
  const fullFirstText = options.firstMessage?.trim() || trimmedNote;
  const hasFirstPayload = Boolean(fullFirstText || options.attachments?.length);
  const isEmptyAutoHandoff = action === "handoff" && Boolean(options.autoSendFirstMessage) && !hasFirstPayload;
  const shouldAutoSend = action === "handoff" && Boolean(options.autoSendFirstMessage);
  const effectiveFirstText = fullFirstText || (isEmptyAutoHandoff ? EMPTY_HANDOFF_AUTO_TEXT : "");

  const botRecipeContent =
    isActivePersistentBotHandoff && persistentBot
      ? (() => {
          try {
            return ctx.bots.getRecipe(persistentBot.botId).content.trim() || undefined;
          } catch (error) {
            if ((error as { status?: number }).status === 404) return undefined;
            console.warn("Failed to read bot recipe during handoff", error);
            return undefined;
          }
        })()
      : undefined;

  const safeSourceLabel = resolveSafeSourceLabel(ctx, thread.entryId);
  const botRoot = path.join(ctx.dir, "bots");
  let botPendingCallbacks: PendingCallbacksState | undefined;
  let bootstrapContext: string;

  if (action === "handoff") {
    const oldItems = engine.items(id);
    const botPendingSnapshot =
      isActivePersistentBotHandoff && persistentBot
        ? readPendingCallbacks(botRoot, persistentBot.botId)
        : undefined;
    const handoffContextText = buildHandoffContext({
      thread,
      projectName: sourceProject.name,
      sourceLabel: safeSourceLabel,
      allItems: oldItems,
      touchedFiles: db.touched(id),
      untilItemId,
      includeSubagentCallbacks: isActivePersistentBotHandoff,
      ...(botPendingSnapshot?.items.length
        ? {
            excludeSubagentCallbacks: botPendingSnapshot.items.map((cb) => {
              const hasIdentity = Boolean(cb.subagentThreadId?.trim() && cb.settledAt?.trim());
              return {
                subagentThreadId: cb.subagentThreadId,
                completedAt: cb.settledAt,
                ...(!hasIdentity ? { body: formatPendingCallbackBody(cb) } : {}),
              };
            }),
          }
        : {}),
    }).contextText;
    if (isActivePersistentBotHandoff && persistentBot) {
      const built = buildManualPersistentBotHandoffBootstrap({
        botId: persistentBot.botId,
        root: botRoot,
        recipeContent: botRecipeContent,
        handoffContextText,
        note: shouldAutoSend ? undefined : note,
        botMemory: ctx.bots.memoryStore,
        pendingStateOverride: botPendingSnapshot,
        previousItems: oldItems,
        parentThreadId: id,
      });
      bootstrapContext = built.context;
      botPendingCallbacks = built.pendingState;
    } else {
      bootstrapContext = [handoffContextText, shouldAutoSend ? undefined : note].filter(Boolean).join("\n\n");
    }
  } else {
    const botRecipeBlock = botRecipeContent ? "# 固定配方\n\n" + botRecipeContent : undefined;
    bootstrapContext = [
      botRecipeBlock,
      "从 " + safeSourceLabel + " / " + safeTitle + " 接手。",
      engine.summary(thread, untilItemId),
      shouldAutoSend ? undefined : note,
      "如需完整上下文细节，请调用 read_thread 读取原对话 " + id,
    ]
      .filter(Boolean)
      .join("\n");
  }

  const source = engine.meta.thread(thread);
  const effectivePermissionMode =
    options.permissionMode !== undefined ? (options.permissionMode ?? null) : source.permissionMode;
  const baseHandoffMeta =
    action === "handoff"
      ? {
          ...options,
          note,
          fromThreadId: id,
          fromTitle: safeTitle,
          fromEntryId: thread.entryId,
          fromAgentLabel: safeSourceLabel,
          fromModelId: thread.modelId ?? undefined,
          toEntryId: target,
          toAgentLabel: targetEntry.label,
          toModelId: model,
          createdAt: now(),
          ...(handoffRequestId ? { handoffRequestId } : {}),
        }
      : undefined;

  let child!: P.ThreadRecord;
  db.transaction(() => {
    child = db.createThread(
      targetProjectId,
      target,
      safeTitle + (action === "fork" ? " · 分叉" : " · 交接"),
      model,
      {
        ...(isActivePersistentBotHandoff && persistentBot
          ? { originKind: "bot" as const, originId: persistentBot.botId, botId: persistentBot.botId }
          : {}),
        previousThreadId: id,
        bootstrapContext,
      },
    );
    if (child.entryId === "omp") engine.bindNewThreadAccount(child);
    engine.meta.setThread(child.threadId, effectivePermissionMode, baseHandoffMeta);
    if (source.parentThreadId) engine.meta.setParentThreadId(child.threadId, source.parentThreadId);
    engine.meta.initializeThreadOpeningDocs(child.threadId, options.openingDocs);
    if (wt?.status === "active") engine.meta.transferWorktree(id, child.threadId, wt);
  });

  if (isActivePersistentBotHandoff && persistentBot) {
    ctx.bots.syncHandoffThread(persistentBot.botId, target, model ?? null, child.threadId, id);
    if (botPendingCallbacks) {
      reconcileBotPendingCallbacks(ctx, child, botPendingCallbacks);
    }
  }
  if (action === "handoff" && isBotOwnedThread(source) && source.originKind !== "room") {
    await retireBotRolloverThread({ db, bus, engine }, id);
  }
  if (wt?.status === "active") bus.emit({ type: "thread-updated", thread: engine.meta.thread(db.thread(id)) });
  req.setUndo({ kind: "custom", section: "conversation-child", id: child.threadId });

  if (shouldAutoSend && baseHandoffMeta) {
    return dispatchHandoffFirstMessage({
      ctx,
      req,
      childId: child.threadId,
      permissionMode: effectivePermissionMode,
      handoffMeta: baseHandoffMeta,
      fullFirstText: effectiveFirstText,
      hideFirstUserMessage: isEmptyAutoHandoff,
      model,
      reasoningEffort: options.reasoningEffort,
      workflowIds: options.workflowIds,
      referencedThreadIds: options.referencedThreadIds,
      attachments: options.attachments,
    });
  }

  const result = engine.meta.thread(db.thread(child.threadId));
  bus.emit({ type: "thread-updated", thread: result });
  return result;
}
