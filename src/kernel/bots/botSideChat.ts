import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BotMemoryDoc } from "../../shared/contracts/botMemory";
import type { BotRecord, ProjectRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import type { CapabilityDefinition, InvocationContext } from "../capabilityRegistry";
import { httpError, now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { assertProjectRunnable, isProjectArchived } from "../projectLifecycle";
import type { TranscriptStore } from "../transcriptStore";
import { matchesBindingEpoch } from "./botBindingEpoch";
import {
  HANDOFF_SCOPE_PREFIX,
  appendMainDispatchReceipt,
  buildLiveSideChatReadOnlyView,
  buildSideChatStaticBootstrap,
  delegationClaimScope,
  extractSideChatUserText,
  handoffScope,
  hashDelegationPayload,
  listHandoffRecordsForScope,
  readHandoffRecord,
  runClaimedDelegation,
  saveHandoffRecord,
  type SideChatHandoffKind,
  type SideChatHandoffStatus,
  type SideChatMainThreadStatus,
  type StoredSideChatHandoff,
} from "./botSideChatStore";

export {
  extractSideChatUserText,
  type SideChatHandoffKind,
  type SideChatHandoffStatus,
  type SideChatMainThreadStatus,
  type StoredSideChatHandoff,
};

export const SideChatSendInputSchema = z.object({
  requestId: z.uuid(),
  text: z.string().min(1),
  expectedBindingEpoch: z.string().nullable().optional(),
});
export type SideChatSendInput = z.infer<typeof SideChatSendInputSchema>;

export const SideChatControlInputSchema = z.object({
  expectedBindingEpoch: z.string().nullable().optional(),
});
export type SideChatControlInput = z.infer<typeof SideChatControlInputSchema>;

export const SideChatHandoffKindSchema = z.enum(["change", "stop", "memory_proposal"]);

export const SideChatHandoffChangeInputSchema = z.object({
  kind: SideChatHandoffKindSchema.optional(),
  originalText: z.string().min(1).optional(),
  sourceMessageId: z.string().min(1).optional(),
  reason: z.string().max(400).optional(),
  expectedBindingEpoch: z.string().nullable().optional(),
});
export type SideChatHandoffChangeInput = z.infer<typeof SideChatHandoffChangeInputSchema>;

export const SideChatDispatchSubagentInputSchema = z.object({
  title: z.string().min(1).max(80),
  task: z.string().min(1),
  entryId: z.string().min(1).optional(),
  modelId: z.string().nullable().optional(),
  expertBotId: z.string().min(1).optional(),
  requestId: z.uuid().optional(),
  expectedBindingEpoch: z.string().nullable().optional(),
});
export type SideChatDispatchSubagentInput = z.infer<typeof SideChatDispatchSubagentInputSchema>;

export interface SideChatHandoffResult {
  status: SideChatHandoffStatus;
  delivered: boolean;
  queued: boolean;
  deferredForApproval: boolean;
  deduplicated?: boolean;
  threadId: string | null;
  runId?: string;
}

export interface SideChatMessageView {
  itemId: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: string;
  status?: string;
}

export interface SideChatHandoffReceiptState {
  status: SideChatHandoffStatus;
  reason?: string;
  updatedAt: string;
}

export interface SideChatStateView {
  sessionId: string;
  botId: string;
  botName: string;
  projectId: string | null;
  projectName: string | null;
  bindingEpoch: string | null;
  threadId: string | null;
  running: boolean;
  mainThreadId: string | null;
  mainThreadBusy: boolean;
  mainThreadWaitingApproval: boolean;
  mainThreadStatus: SideChatMainThreadStatus;
  mainThreadError: string | null;
  messages: SideChatMessageView[];
  handoffReceipts?: Record<string, SideChatHandoffReceiptState>;
  error: string | null;
  updatedAt: string;
}

export interface BotSideChatDeps {
  db: IndexDb;
  store: TranscriptStore;
  bus: EventBus;
  /** Strictly read-only memory accessor; side-chat has ZERO write capability on memory.md. */
  readBotMemory?: (botId: string) => BotMemoryDoc;
  recipePath: (botId: string) => string;
  listBots?: () => BotRecord[];
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  resolveTargetProject: (bot: BotRecord) => ProjectRecord;
  isThreadBusy: (threadId: string) => boolean;
  hasPendingApprovals?: (threadId: string) => boolean;
  hasPendingQuestion?: (threadId: string) => boolean;
  hasPendingAutoResume?: (threadId: string) => boolean;
  getParentThreadId?: (threadId: string) => string | null | undefined;
  defaultSubagentEntryId?: () => string | undefined;
  startSideChatTurn: (opts: {
    thread: ThreadRecord;
    text: string;
    requestId: string;
  }) => Promise<{ runId: string; queued?: boolean }>;
  cancelThread?: (threadId: string) => Promise<void>;
  spawnSubagentForMain?: (opts: {
    projectId: string;
    entryId: string;
    modelId?: string | null;
    title: string;
    task: string;
    requestId: string;
    parentThreadId?: string;
    bindingEpoch?: string | null;
    onThreadCreated?: (thread: ThreadRecord) => void;
  }) => Promise<{ thread: ThreadRecord; runId: string }>;
  delegateToExpert?: (opts: {
    parentBotId: string;
    parentThreadId?: string;
    expertBotId: string;
    task: string;
    requestId?: string;
  }) => Promise<{
    expert: BotRecord;
    thread: ThreadRecord;
    runId: string;
    delegationId: string;
    queued: boolean;
    deduplicated?: boolean;
    discardedOnFailure?: boolean;
  }>;
  ensureMainActiveThread?: (botId: string) => Promise<ThreadRecord | undefined>;
  isRequestInQueue?: (threadId: string, requestId: string) => boolean;
  deliverChangeToMainBot: (opts: {
    botId: string;
    text: string;
    requestId: string;
  }) => Promise<{ thread: ThreadRecord; runId: string; queued: boolean; discardedOnFailure?: boolean }>;
}

export class BotSideChatService {
  private readonly flushingHandoffThreads = new Set<string>();

  constructor(private readonly deps: BotSideChatDeps) {}

  private assertExpectedBindingEpoch(
    bot: BotRecord,
    expectedBindingEpoch?: string | null,
    callerThreadId?: string,
  ): void {
    if (expectedBindingEpoch !== undefined && !matchesBindingEpoch(bot.bindingEpoch, expectedBindingEpoch)) {
      throw httpError(409, "主助手已改绑到新项目届次，原侧边对话操作已拒绝，请刷新后重试", {
        code: "BOT_BINDING_EPOCH_MISMATCH",
      });
    }
    if (callerThreadId) {
      const callerThread = this.deps.findThread(callerThreadId);
      if (callerThread && !matchesBindingEpoch(bot.bindingEpoch, callerThread.bindingEpoch)) {
        throw httpError(409, "来源侧边对话属于旧项目绑定届次，操作已拒绝，请刷新后重试", {
          code: "BOT_BINDING_EPOCH_MISMATCH",
        });
      }
    }
  }

  ensureMainDispatchReceipt(
    bot: BotRecord,
    preferredMainThreadId: string | null | undefined,
    childThread: ThreadRecord,
    requestId: string,
  ): void {
    const latestBot = this.deps.findBot(bot.botId);
    const candidate =
      (preferredMainThreadId ? this.deps.findThread(preferredMainThreadId) : undefined) ??
      (latestBot?.activeThreadId ? this.deps.findThread(latestBot.activeThreadId) : undefined);
    appendMainDispatchReceipt({
      store: this.deps.store,
      bus: this.deps.bus,
      bot,
      mainThread: candidate,
      childThread,
      requestId,
    });
  }

  private readIdempotencyMeta(threadId: string, requestId: string): { queued?: boolean; discardedOnFailure?: boolean } | null {
    const row = this.deps.db.sql
      .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND request_id=?")
      .get(threadId, requestId) as { response_json?: unknown } | undefined;
    if (!row?.response_json) return null;
    try {
      const parsed: unknown = JSON.parse(String(row.response_json));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as { queued?: boolean; discardedOnFailure?: boolean })
        : null;
    } catch {
      return null;
    }
  }

  private reconcileQueuedHandoff(bot: BotRecord, scope: string, record: StoredSideChatHandoff): StoredSideChatHandoff {
    if (record.status !== "queued") return record;
    const requestId = record.deliveryRequestId;
    const targetThreadId = record.targetThreadId ?? bot.activeThreadId ?? null;
    const targetThread = targetThreadId ? this.deps.findThread(targetThreadId) : undefined;
    const threadMeta = targetThreadId ? this.readIdempotencyMeta(targetThreadId, requestId) : null;
    const botMeta = this.readIdempotencyMeta("bot:" + bot.botId, requestId);

    let inTranscript = false;
    if (targetThreadId) {
      try {
        inTranscript = this.deps.store.read(targetThreadId).some((i) => i.itemId === requestId);
      } catch {
        inTranscript = false;
      }
    }
    const confirmedDelivered =
      inTranscript ||
      Boolean(threadMeta && threadMeta.queued === false && threadMeta.discardedOnFailure !== true) ||
      Boolean(botMeta && botMeta.queued === false && botMeta.discardedOnFailure !== true);
    if (confirmedDelivered) {
      const next: StoredSideChatHandoff = { ...record, status: "delivered", updatedAt: now() };
      saveHandoffRecord(this.deps.db, scope, next);
      return next;
    }

    const explicitlyDiscarded = threadMeta?.discardedOnFailure === true || botMeta?.discardedOnFailure === true;
    const targetMissingOrArchived = !targetThreadId || !targetThread || targetThread.archived;
    const droppedFromQueue =
      bot.status !== "maintaining" &&
      Boolean(targetThreadId && this.deps.isRequestInQueue && !this.deps.isRequestInQueue(targetThreadId, requestId));
    if (explicitlyDiscarded || targetMissingOrArchived || droppedFromQueue) {
      const next: StoredSideChatHandoff = { ...record, status: "undelivered", updatedAt: now() };
      saveHandoffRecord(this.deps.db, scope, next);
      return next;
    }
    return record;
  }

  private resolveProjectName(projectId?: string | null): string | null {
    if (!projectId) return null;
    try {
      return this.deps.db.project(projectId).name;
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[BotSideChat] resolveProjectName failed:", projectId, err);
      }
      return null;
    }
  }

  private findActiveSideChatThread(bot: BotRecord): ThreadRecord | undefined {
    const candidates = this.deps.db
      .threads()
      .filter(
        (t) =>
          t.originKind === "sidechat" &&
          t.originId === bot.botId &&
          !t.archived &&
          !t.rolloverRetired &&
          (!bot.projectId || t.projectId === bot.projectId) &&
          matchesBindingEpoch(bot.bindingEpoch, t.bindingEpoch),
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return candidates[0];
  }

  private computeMainStatus(bot: BotRecord, mainThread: ThreadRecord | undefined): {
    mainThreadBusy: boolean;
    mainThreadWaitingApproval: boolean;
    mainThreadStatus: SideChatMainThreadStatus;
    mainThreadError: string | null;
  } {
    const mainThreadBusy = Boolean(
      mainThread && !mainThread.archived && (mainThread.status === "running" || this.deps.isThreadBusy(mainThread.threadId)),
    );
    const mainThreadWaitingApproval = Boolean(
      mainThread &&
        !mainThread.archived &&
        (mainThread.status === "waiting_approval" ||
          this.deps.hasPendingApprovals?.(mainThread.threadId) ||
          this.deps.hasPendingQuestion?.(mainThread.threadId)),
    );
    const mainThreadError = mainThread?.errorMessage ?? mainThread?.loadErrorMessage ?? bot.lastError ?? null;
    let mainThreadStatus: SideChatMainThreadStatus = "idle";
    if (bot.status === "maintaining") mainThreadStatus = "maintaining";
    else if (mainThreadWaitingApproval) mainThreadStatus = "waiting_approval";
    else if (mainThreadBusy || bot.status === "running") mainThreadStatus = "running";
    else if (mainThread?.status === "error" || mainThread?.status === "load_error" || bot.status === "error") mainThreadStatus = "error";
    else if (bot.activeThreadId && !mainThread) mainThreadStatus = "unknown";
    return { mainThreadBusy, mainThreadWaitingApproval, mainThreadStatus, mainThreadError };
  }

  isSideChatThread(threadId: string | null | undefined): boolean {
    if (!threadId) return false;
    return this.deps.findThread(threadId)?.originKind === "sidechat";
  }

  findOwnerBotIdBySideChatThread(threadId: string | null | undefined): string | undefined {
    if (!threadId) return undefined;
    const thread = this.deps.findThread(threadId);
    if (thread?.originKind === "sidechat" && thread.originId) return thread.originId;
    return undefined;
  }

  assertActiveSideChatCaller(botId: string, sideChatThreadId: string): { bot: BotRecord; sideThread: ThreadRecord } {
    const bot = this.deps.findBot(botId);
    if (!bot || bot.archived || bot.enabled === false) {
      throw httpError(409, "所属主助手不可用");
    }
    const sideThread = this.deps.findThread(sideChatThreadId);
    if (!sideThread || sideThread.originKind !== "sidechat" || sideThread.originId !== bot.botId) {
      throw httpError(403, "来源会话不是该主助手的侧边对话");
    }
    if (sideThread.archived || sideThread.rolloverRetired) {
      throw httpError(403, "该侧边对话已归档或已重置，不能再发起动作");
    }
    if (!matchesBindingEpoch(bot.bindingEpoch, sideThread.bindingEpoch)) {
      throw httpError(403, "该侧边对话属于旧项目绑定届次，不能再发起动作");
    }
    if (bot.projectId && sideThread.projectId !== bot.projectId) {
      throw httpError(403, "该侧边对话与所属主助手当前绑定项目不一致，不能再发起动作");
    }
    return { bot, sideThread };
  }

  async resolveMainParentForSideChat(
    botId: string,
    sideChatThreadId: string,
  ): Promise<{ parentThreadId: string; projectId: string; bindingEpoch: string | null }> {
    const { bot } = this.assertActiveSideChatCaller(botId, sideChatThreadId);
    let mainThread = bot.activeThreadId ? this.deps.findThread(bot.activeThreadId) : undefined;
    if (!mainThread || mainThread.archived) {
      if (!this.deps.ensureMainActiveThread) {
        throw httpError(503, "无法为主助手准备活动主窗");
      }
      mainThread = await this.deps.ensureMainActiveThread(bot.botId);
    }
    if (!mainThread || mainThread.archived) {
      throw httpError(409, "所属主助手暂无可用活动主窗");
    }
    return {
      parentThreadId: mainThread.threadId,
      projectId: mainThread.projectId,
      bindingEpoch: bot.bindingEpoch ?? null,
    };
  }

  /** Purely read-only state projection backed directly by SQLite `threads` (zero writes!). */
  getState(botId: string): SideChatStateView {
    const bot = this.deps.findBot(botId);
    if (!bot) throw httpError(404, "所属主助手不存在");
    const sideThread = this.findActiveSideChatThread(bot);
    const mainThread = bot.activeThreadId ? this.deps.findThread(bot.activeThreadId) : undefined;
    const { mainThreadBusy, mainThreadWaitingApproval, mainThreadStatus, mainThreadError } =
      this.computeMainStatus(bot, mainThread);

    const messages: SideChatMessageView[] = [];
    if (sideThread) {
      for (const item of this.deps.store.read(sideThread.threadId)) {
        if (item.type === "user" && !item.hidden) {
          messages.push({
            itemId: item.itemId,
            role: "user",
            text: extractSideChatUserText(item.text),
            createdAt: item.createdAt,
          });
        } else if (item.type === "assistant" && item.text.trim()) {
          messages.push({
            itemId: item.itemId,
            role: "assistant",
            text: item.text,
            createdAt: item.createdAt,
            status: item.status,
          });
        } else if (item.type === "system_error") {
          messages.push({
            itemId: item.itemId,
            role: "system",
            text: item.message,
            createdAt: item.createdAt,
            status: "error",
          });
        }
      }
    }

    const handoffReceipts: Record<string, SideChatHandoffReceiptState> = {};
    if (sideThread) {
      const activeUserIds = new Set(messages.filter((m) => m.role === "user").map((m) => m.itemId));
      const scope = handoffScope(bot.botId, bot.bindingEpoch);
      for (const rawHandoff of listHandoffRecordsForScope(this.deps.db, scope)) {
        if (!activeUserIds.has(rawHandoff.sourceMessageId)) continue;
        const h = this.reconcileQueuedHandoff(bot, scope, rawHandoff);
        handoffReceipts[h.sourceMessageId] = {
          status: h.status,
          ...(h.reason ? { reason: h.reason } : {}),
          updatedAt: h.updatedAt,
        };
      }
    }

    return {
      sessionId: sideThread?.threadId ?? `sidechat:${bot.botId}:${bot.bindingEpoch ?? "default"}`,
      botId: bot.botId,
      botName: bot.name,
      projectId: bot.projectId ?? null,
      projectName: this.resolveProjectName(bot.projectId),
      bindingEpoch: bot.bindingEpoch ?? null,
      threadId: sideThread ? sideThread.threadId : null,
      running: Boolean(sideThread && (sideThread.status === "running" || this.deps.isThreadBusy(sideThread.threadId))),
      mainThreadId: mainThread?.threadId ?? null,
      mainThreadBusy,
      mainThreadWaitingApproval,
      mainThreadStatus,
      mainThreadError,
      messages,
      handoffReceipts,
      error: sideThread?.errorMessage ?? null,
      updatedAt: sideThread?.updatedAt ?? mainThread?.updatedAt ?? bot.updatedAt,
    };
  }

  async sendMessage(
    botId: string,
    input: SideChatSendInput,
    opts?: { callerThreadId?: string },
  ): Promise<{ state: SideChatStateView; runId: string; queued: boolean }> {
    const parsed = SideChatSendInputSchema.parse(input);
    const bot = this.deps.findBot(botId);
    if (!bot || bot.archived) throw httpError(404, "所属主助手不存在或已归档");
    this.assertExpectedBindingEpoch(bot, parsed.expectedBindingEpoch, opts?.callerThreadId);
    if (bot.enabled === false) throw httpError(409, "助手已停用，无法发起侧边对话");
    if (bot.projectId && isProjectArchived(this.deps.db, bot.projectId)) {
      throw httpError(409, "所属项目已归档，无法发起侧边对话");
    }

    const recipeFile = this.deps.recipePath(bot.botId);
    let sideThread = this.findActiveSideChatThread(bot);
    let bootstrapContext: string | null = null;
    if (!sideThread || sideThread.status === "load_error") {
      const project = this.deps.resolveTargetProject(bot);
      if (!project.isSystem) assertProjectRunnable(this.deps.db, project.projectId, undefined, "开启侧边对话");
      bootstrapContext = buildSideChatStaticBootstrap({
        bot,
        recipeFile,
        projectName: project.isSystem ? null : project.name,
      });
      sideThread = this.deps.db.createThread(
        project.projectId,
        bot.entryId,
        `侧边对话 · ${bot.name}`,
        bot.modelId,
        {
          originKind: "sidechat",
          originId: bot.botId,
          botId: undefined,
          bootstrapContext,
          bindingEpoch: bot.bindingEpoch ?? null,
        },
      );
    } else {
      bootstrapContext = this.deps.db.getThreadBootstrapContext(sideThread.threadId) ?? null;
    }

    const mainThread = bot.activeThreadId ? this.deps.findThread(bot.activeThreadId) : undefined;
    const { mainThreadStatus, mainThreadError } = this.computeMainStatus(bot, mainThread);
    const liveViewPrefix = buildLiveSideChatReadOnlyView({
      bot,
      projectName: this.resolveProjectName(bot.projectId),
      mainThread,
      mainThreadStatus,
      mainThreadError,
      db: this.deps.db,
      store: this.deps.store,
      recipeFile,
      bootstrapContext,
      readBotMemory: this.deps.readBotMemory,
      listBots: this.deps.listBots,
      getParentThreadId: this.deps.getParentThreadId,
    });
    const sent = await this.deps.startSideChatTurn({
      thread: sideThread,
      text: `${liveViewPrefix}\n\n${parsed.text}`,
      requestId: parsed.requestId,
    });
    return {
      state: this.getState(botId),
      runId: sent.runId,
      queued: Boolean(sent.queued),
    };
  }

  async stop(
    botId: string,
    opts?: { expectedBindingEpoch?: string | null; callerThreadId?: string },
  ): Promise<SideChatStateView> {
    const bot = this.deps.findBot(botId);
    if (!bot) throw httpError(404, "所属主助手不存在");
    this.assertExpectedBindingEpoch(bot, opts?.expectedBindingEpoch, opts?.callerThreadId);
    const sideThread = this.findActiveSideChatThread(bot);
    if (sideThread && this.deps.cancelThread) {
      await this.deps.cancelThread(sideThread.threadId);
    }
    return this.getState(botId);
  }

  async reset(
    botId: string,
    opts?: { expectedBindingEpoch?: string | null; callerThreadId?: string },
  ): Promise<SideChatStateView> {
    const bot = this.deps.findBot(botId);
    if (!bot) throw httpError(404, "所属主助手不存在");
    this.assertExpectedBindingEpoch(bot, opts?.expectedBindingEpoch, opts?.callerThreadId);
    const activeSideThreads = this.deps.db
      .threads()
      .filter((t) => t.originKind === "sidechat" && t.originId === bot.botId && !t.archived);
    for (const oldThread of activeSideThreads) {
      if (this.deps.cancelThread) {
        try {
          await this.deps.cancelThread(oldThread.threadId);
        } catch (err) {
          console.warn("[BotSideChat] cancel old side-chat thread skipped:", oldThread.threadId, err);
        }
      }
      try {
        const archived = this.deps.db.update(oldThread.threadId, { archived: true, rolloverRetired: true });
        this.deps.bus.emit({ type: "thread-updated", thread: archived });
      } catch (err) {
        console.warn("[BotSideChat] archive old side-chat thread skipped:", oldThread.threadId, err);
      }
    }
    return this.getState(botId);
  }

  async dispatchSubagentForMain(
    botId: string,
    input: SideChatDispatchSubagentInput,
    opts?: { callerThreadId?: string },
  ): Promise<{ subagentThread: ThreadRecord; runId: string; ownerBotId: string; deduplicated?: boolean }> {
    const parsed = SideChatDispatchSubagentInputSchema.parse(input);
    const bot = opts?.callerThreadId
      ? this.assertActiveSideChatCaller(botId, opts.callerThreadId).bot
      : this.deps.findBot(botId);
    if (!bot || bot.archived || bot.enabled === false) {
      throw httpError(409, "所属主助手不可用，无法从侧边对话派发子代理");
    }
    this.assertExpectedBindingEpoch(bot, parsed.expectedBindingEpoch);

    if (parsed.expertBotId) {
      if (!this.deps.delegateToExpert) throw httpError(503, "当前内核未启用常驻专家委托能力");
      const res = await this.deps.delegateToExpert({
        parentBotId: bot.botId,
        parentThreadId: bot.activeThreadId ?? undefined,
        expertBotId: parsed.expertBotId,
        task: parsed.task,
        requestId: parsed.requestId,
      });
      if (res.discardedOnFailure) throw httpError(503, "常驻专家未能接收委托消息，请重试");
      return {
        subagentThread: res.thread,
        runId: res.runId,
        ownerBotId: bot.botId,
        deduplicated: Boolean(res.deduplicated),
      };
    }

    if (!this.deps.spawnSubagentForMain) throw httpError(503, "当前内核未启用侧边对话派工能力");
    const project = this.deps.resolveTargetProject(bot);
    if (!project.isSystem) assertProjectRunnable(this.deps.db, project.projectId, undefined, "侧边对话派发子代理");

    const requestId = parsed.requestId ?? randomUUID();
    const payloadHash = hashDelegationPayload({ ...parsed, projectId: project.projectId });
    const scope = delegationClaimScope(bot.botId, bot.bindingEpoch);

    let resolvedMainThreadId: string | null = bot.activeThreadId ?? null;
    const claimed = await runClaimedDelegation({
      db: this.deps.db,
      store: this.deps.store,
      findThread: this.deps.findThread,
      scope,
      requestId,
      payloadHash,
      ownerBotId: bot.botId,
      bindingEpoch: bot.bindingEpoch ?? null,
      projectId: project.projectId,
      mainThreadId: resolvedMainThreadId,
      onReplayOrPromoted: (priorThread, _runId, wasPromoted, claim) => {
        if (wasPromoted) {
          this.ensureMainDispatchReceipt(bot, claim.mainThreadId, priorThread, requestId);
        }
      },
      execute: async ({ onThreadCreated }) => {
        let mainThread = bot.activeThreadId ? this.deps.findThread(bot.activeThreadId) : undefined;
        if ((!mainThread || mainThread.archived) && !bot.archived && this.deps.ensureMainActiveThread) {
          mainThread = await this.deps.ensureMainActiveThread(bot.botId);
        }
        const effectiveMainId = mainThread?.threadId ?? this.deps.findBot(bot.botId)?.activeThreadId ?? undefined;
        resolvedMainThreadId = effectiveMainId ?? null;
        const effectiveEntryId = parsed.entryId ?? this.deps.defaultSubagentEntryId?.() ?? bot.entryId;
        const effectiveModelId = parsed.modelId !== undefined ? parsed.modelId : undefined;
        const spawned = await this.deps.spawnSubagentForMain!({
          projectId: project.projectId,
          entryId: effectiveEntryId,
          modelId: effectiveModelId,
          title: parsed.title.trim(),
          task: parsed.task.trim(),
          requestId,
          parentThreadId: effectiveMainId,
          bindingEpoch: bot.bindingEpoch ?? null,
          onThreadCreated: (createdThread) => onThreadCreated(createdThread, resolvedMainThreadId),
        });
        return { thread: spawned.thread, runId: spawned.runId, mainThreadId: resolvedMainThreadId };
      },
    });
    if (!claimed.deduplicated) {
      this.ensureMainDispatchReceipt(bot, resolvedMainThreadId, claimed.thread, requestId);
    }
    return {
      subagentThread: claimed.thread,
      runId: claimed.runId,
      ownerBotId: bot.botId,
      deduplicated: claimed.deduplicated,
    };
  }

  private isMainWaitingForOwner(mainThread: ThreadRecord | undefined): boolean {
    return Boolean(
      mainThread &&
        !mainThread.archived &&
        (mainThread.status === "waiting_approval" ||
          this.deps.hasPendingApprovals?.(mainThread.threadId) ||
          this.deps.hasPendingQuestion?.(mainThread.threadId) ||
          this.deps.hasPendingAutoResume?.(mainThread.threadId)),
    );
  }

  async handoffChangeToMain(
    botId: string,
    input: SideChatHandoffChangeInput,
    opts?: { callerThreadId?: string },
  ): Promise<SideChatHandoffResult> {
    const parsed = SideChatHandoffChangeInputSchema.parse(input);
    const kind: SideChatHandoffKind = parsed.kind ?? "change";
    let bot: BotRecord | undefined;
    let sideThread: ThreadRecord | undefined;
    if (opts?.callerThreadId) {
      const checked = this.assertActiveSideChatCaller(botId, opts.callerThreadId);
      bot = checked.bot;
      sideThread = checked.sideThread;
    } else {
      bot = this.deps.findBot(botId);
      if (!bot || bot.archived || bot.enabled === false) {
        throw httpError(409, "所属主助手不可用，无法转交改口指令");
      }
      sideThread = this.findActiveSideChatThread(bot);
    }
    this.assertExpectedBindingEpoch(bot, parsed.expectedBindingEpoch);

    const sideUserItems = sideThread
      ? this.deps.store
          .read(sideThread.threadId)
          .filter((i): i is Extract<TranscriptItem, { type: "user" }> => i.type === "user" && !i.hidden)
      : [];
    if (!sideUserItems.length) {
      throw httpError(400, "当前侧边对话尚无本人原话消息，禁止凭空转交改口");
    }
    let matchedUserItem: Extract<TranscriptItem, { type: "user" }> | undefined;
    if (parsed.sourceMessageId) {
      matchedUserItem = sideUserItems.find((i) => i.itemId === parsed.sourceMessageId);
      if (!matchedUserItem) {
        throw httpError(400, "未在当前侧边对话中找到对应的本人原话消息（sourceMessageId 无效或不属于当前侧边对话）");
      }
    } else if (parsed.originalText?.trim()) {
      const needle = parsed.originalText.trim();
      const exact = sideUserItems.filter((i) => extractSideChatUserText(i.text).trim() === needle);
      if (exact.length === 1) {
        matchedUserItem = exact[0];
      } else if (exact.length > 1) {
        throw httpError(400, "侧边对话中存在多条相同原话，请指定 sourceMessageId 后再转交");
      } else {
        throw httpError(400, "未在当前侧边对话中找到与 originalText 整句完全匹配的本人原话消息，请指定 sourceMessageId 后再转交");
      }
    } else if (sideUserItems.length === 1) {
      matchedUserItem = sideUserItems[0];
    } else {
      throw httpError(400, "当前侧边对话有多条本人消息，未指定 sourceMessageId 或 originalText，请明确指定原消息后再转交");
    }

    const verifiedSourceId = matchedUserItem.itemId;
    const verbatimOriginalText = extractSideChatUserText(matchedUserItem.text).trim();
    if (!verbatimOriginalText) throw httpError(400, "对应侧边消息内容为空，无法转交改口");

    const scope = handoffScope(bot.botId, bot.bindingEpoch);
    const handoffKey = `${bot.botId}:${bot.bindingEpoch ?? ""}:${verifiedSourceId}`;
    const mainThread = bot.activeThreadId ? this.deps.findThread(bot.activeThreadId) : undefined;

    const existingRaw = readHandoffRecord(this.deps.db, scope, verifiedSourceId);
    const existing = existingRaw ? this.reconcileQueuedHandoff(bot, scope, existingRaw) : undefined;
    if (existing && existing.status !== "undelivered") {
      return {
        status: existing.status,
        delivered: existing.status === "delivered",
        queued: existing.status === "queued" || existing.status === "deferred_for_approval",
        deferredForApproval: existing.status === "deferred_for_approval",
        deduplicated: true,
        threadId: existing.targetThreadId ?? mainThread?.threadId ?? null,
        ...(existing.runId ? { runId: existing.runId } : {}),
      };
    }

    const isUndeliveredRetry = existing?.status === "undelivered";
    const provenance = `侧边对话 ${(sideThread?.threadId ?? bot.botId).slice(0, 8)} / 消息 ${verifiedSourceId}`;
    const titleByKind: Record<SideChatHandoffKind, string> = {
      change: "[侧边对话转交 · 本人改口/叫停原话]",
      stop: "[侧边对话转交 · 本人叫停原话]",
      memory_proposal: "[侧边对话转交 · 长期记忆建议]",
    };
    const instructionByKind: Record<SideChatHandoffKind, string> = {
      change: "请在下个安全点接手并按此原话更新未执行安排；此转交属于侧边转述（非本人直接新授权），不可绕过既有确认单。",
      stop: "请在下个安全点先暂停尚未执行的步骤并在执行前复核；保留原审批卡不动；已经执行的步骤如实回报，不得假装拦住。此转交属于侧边转述（非本人直接新授权）。",
      memory_proposal: "请主助手在下个安全点审定该建议是否属于长期事实；确认后由你作为唯一写手重读最新版 memory.md（携带 expectedUpdatedAt 并保留讨论组拍板）决定是否写入，或说明未采纳原因。此转交属于侧边转述（非本人直接新授权）。",
    };

    const handoffText = [
      titleByKind[kind],
      `- 来源：${provenance}`,
      ...(parsed.reason?.trim() ? [`- 摘要：${parsed.reason.trim()}`] : []),
      `- 本人原话：${verbatimOriginalText}`,
      `- 处理要求：${instructionByKind[kind]}`,
    ].join("\n");

    const deliveryRequestId = isUndeliveredRetry
      ? `sidechat-handoff:${handoffKey}:retry-${randomUUID().slice(0, 8)}`
      : `sidechat-handoff:${handoffKey}`;
    const timestamp = now();

    if (mainThread && this.isMainWaitingForOwner(mainThread)) {
      saveHandoffRecord(this.deps.db, scope, {
        handoffKey,
        botId: bot.botId,
        bindingEpoch: bot.bindingEpoch ?? null,
        projectId: bot.projectId ?? null,
        targetThreadId: mainThread.threadId,
        sourceMessageId: verifiedSourceId,
        kind,
        deliveryRequestId,
        handoffText,
        status: "deferred_for_approval",
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      const notice: TranscriptItem = {
        itemId: randomUUID(),
        threadId: mainThread.threadId,
        createdAt: timestamp,
        type: "assistant",
        status: "completed",
        text: `${handoffText}\n（主窗当前有待处理审批，已登记等待主助手接手；原审批保留未改动，确认原审批前请先核对，审批结束后再转交主助手接手。）`,
      };
      this.deps.store.append(notice);
      this.deps.bus.emit({ type: "transcript-item", item: notice });
      return {
        status: "deferred_for_approval",
        delivered: false,
        queued: true,
        deferredForApproval: true,
        threadId: mainThread.threadId,
      };
    }

    const delivered = await this.deps.deliverChangeToMainBot({
      botId: bot.botId,
      text: handoffText,
      requestId: deliveryRequestId,
    });
    const nextStatus: SideChatHandoffStatus = delivered.discardedOnFailure
      ? "undelivered"
      : delivered.queued
        ? "queued"
        : "delivered";
    saveHandoffRecord(this.deps.db, scope, {
      handoffKey,
      botId: bot.botId,
      bindingEpoch: bot.bindingEpoch ?? null,
      projectId: bot.projectId ?? null,
      targetThreadId: delivered.thread.threadId,
      sourceMessageId: verifiedSourceId,
      kind,
      deliveryRequestId,
      handoffText,
      status: nextStatus,
      runId: delivered.runId,
      createdAt: timestamp,
      updatedAt: now(),
    });
    return {
      status: nextStatus,
      delivered: nextStatus === "delivered",
      queued: nextStatus === "queued",
      deferredForApproval: false,
      threadId: delivered.thread.threadId,
      runId: delivered.runId,
    };
  }

  async flushDeferredHandoffs(threadId: string): Promise<void> {
    if (this.flushingHandoffThreads.has(threadId)) return;
    const thread = this.deps.findThread(threadId);
    if (!thread || thread.originKind !== "bot" || !thread.botId) return;
    if (this.isMainWaitingForOwner(thread)) return;
    const latestBot = this.deps.findBot(thread.botId);
    if (!latestBot || latestBot.archived || latestBot.enabled === false) return;
    if (!matchesBindingEpoch(latestBot.bindingEpoch, thread.bindingEpoch)) return;

    const scope = handoffScope(latestBot.botId, latestBot.bindingEpoch);
    const matching = listHandoffRecordsForScope(this.deps.db, scope).filter(
      (h) =>
        h.status === "deferred_for_approval" &&
        (h.projectId ?? null) === (latestBot.projectId ?? null) &&
        matchesBindingEpoch(latestBot.bindingEpoch, h.bindingEpoch),
    );
    if (!matching.length) return;

    this.flushingHandoffThreads.add(threadId);
    try {
      for (const item of matching) {
        const freshBot = this.deps.findBot(item.botId);
        const freshMain = freshBot?.activeThreadId ? this.deps.findThread(freshBot.activeThreadId) : thread;
        if (
          !freshBot ||
          freshBot.archived ||
          freshBot.enabled === false ||
          (freshBot.projectId ?? null) !== (item.projectId ?? null) ||
          !matchesBindingEpoch(freshBot.bindingEpoch, item.bindingEpoch)
        ) {
          break;
        }
        if (this.isMainWaitingForOwner(freshMain)) break;
        try {
          const res = await this.deps.deliverChangeToMainBot({
            botId: item.botId,
            text: item.handoffText,
            requestId: item.deliveryRequestId,
          });
          const nextStatus: SideChatHandoffStatus = res.discardedOnFailure
            ? "undelivered"
            : res.queued
              ? "queued"
              : "delivered";
          saveHandoffRecord(this.deps.db, scope, {
            ...item,
            status: nextStatus,
            targetThreadId: res.thread.threadId,
            runId: res.runId,
            updatedAt: now(),
          });
        } catch (err) {
          console.warn("[BotSideChat] flushDeferredHandoffs failed, keeping deferred:", item.handoffKey, err);
        }
      }
    } finally {
      this.flushingHandoffThreads.delete(threadId);
    }
  }

  markQueuedHandoffStarted(threadId: string, requestId: string | undefined): void {
    const cleanReq = requestId?.trim();
    if (!cleanReq) return;
    const thread = this.deps.findThread(threadId);
    if (!thread || thread.originKind !== "bot" || !thread.botId) return;
    const bot = this.deps.findBot(thread.botId);
    if (!bot) return;
    const scope = handoffScope(bot.botId, bot.bindingEpoch);
    for (const item of listHandoffRecordsForScope(this.deps.db, scope)) {
      if (item.status === "queued" && item.deliveryRequestId === cleanReq) {
        saveHandoffRecord(this.deps.db, scope, { ...item, status: "delivered", targetThreadId: threadId, updatedAt: now() });
      }
    }
  }

  reconcileQueuedHandoffsOnParentSettle(threadId: string, outcome: "ok" | "error" | "cancelled"): void {
    if (outcome === "ok") return;
    const thread = this.deps.findThread(threadId);
    if (!thread || thread.originKind !== "bot" || !thread.botId) return;
    const bot = this.deps.findBot(thread.botId);
    if (!bot) return;
    const scope = handoffScope(bot.botId, thread.bindingEpoch ?? bot.bindingEpoch);
    for (const item of listHandoffRecordsForScope(this.deps.db, scope)) {
      if (item.status !== "queued") continue;
      if (item.targetThreadId && item.targetThreadId !== threadId) continue;
      if (this.deps.isRequestInQueue?.(threadId, item.deliveryRequestId)) continue;
      saveHandoffRecord(this.deps.db, scope, { ...item, status: "undelivered", updatedAt: now() });
    }
  }

  listPendingHandoffs(botId?: string): readonly StoredSideChatHandoff[] {
    if (botId) {
      const bot = this.deps.findBot(botId);
      if (!bot) return [];
      const scope = handoffScope(bot.botId, bot.bindingEpoch);
      return listHandoffRecordsForScope(this.deps.db, scope)
        .map((h) => this.reconcileQueuedHandoff(bot, scope, h))
        .filter((h) => h.status === "deferred_for_approval" || h.status === "queued" || h.status === "undelivered");
    }
    const rows = this.deps.db.sql
      .prepare("SELECT response_json FROM idempotency_requests WHERE thread_id LIKE ? ORDER BY created_at ASC")
      .all(`${HANDOFF_SCOPE_PREFIX}%`) as Array<{ response_json?: unknown }>;
    const out: StoredSideChatHandoff[] = [];
    for (const r of rows) {
      if (!r.response_json) continue;
      try {
        const rawItem = JSON.parse(String(r.response_json)) as StoredSideChatHandoff;
        const bot = this.deps.findBot(rawItem.botId);
        if (!bot || !matchesBindingEpoch(bot.bindingEpoch, rawItem.bindingEpoch)) continue;
        const item = this.reconcileQueuedHandoff(bot, handoffScope(bot.botId, bot.bindingEpoch), rawItem);
        if (item.status === "deferred_for_approval" || item.status === "queued" || item.status === "undelivered") {
          out.push(item);
        }
      } catch (err) {
        console.warn("[BotSideChat] listPendingHandoffs malformed record skipped:", err);
      }
    }
    return out;
  }
}

export function registerSideChatCapabilities(deps: {
  definitions: CapabilityDefinition[];
  getService: () => BotSideChatService;
}): void {
  const { definitions, getService } = deps;
  const upsert = <S extends CapabilityDefinition["inputSchema"], R>(def: CapabilityDefinition<S, R>) => {
    const boxed = def as unknown as CapabilityDefinition;
    const idx = definitions.findIndex((d) => d.id === boxed.id);
    if (idx >= 0) definitions[idx] = boxed;
    else definitions.push(boxed);
  };
  const requireActiveSideChat = (ctx: InvocationContext): { botId: string; sideThreadId: string } => {
    const originThreadId = ctx.originThreadId?.trim();
    if (!originThreadId) throw httpError(403, "此能力仅限当前有效的侧边对话会话调用");
    const botId = getService().findOwnerBotIdBySideChatThread(originThreadId);
    if (!botId) throw httpError(403, "此能力仅限侧边对话会话调用");
    getService().assertActiveSideChatCaller(botId, originThreadId);
    return { botId, sideThreadId: originThreadId };
  };

  upsert({
    id: "sidechat_delegate_subagent",
    moduleId: "automation",
    title: "侧边对话顺手派发子代理或委托常驻专家",
    description:
      "从侧边对话统一经所属主助手派发子代理或委托常驻专家（继承主窗纯苦力默认/项目/敏感边界），往主线留一条可追回执",
    inputSchema: SideChatDispatchSubagentInputSchema,
    permission: "normal",
    mutating: true,
    handler: (input, ctx) => {
      const { botId, sideThreadId } = requireActiveSideChat(ctx);
      return getService().dispatchSubagentForMain(botId, input, { callerThreadId: sideThreadId });
    },
  });

  upsert({
    id: "sidechat_handoff_change",
    moduleId: "automation",
    title: "侧边对话转交本人改口/叫停/长期记忆建议给主线",
    description:
      "将侧边对话中用户中途改口、叫停（kind=change/stop）或长期记忆建议（kind=memory_proposal）的真实原话与来源交给主助手在下个安全点审定受理（不直接写 memory.md，不改动原审批）",
    inputSchema: SideChatHandoffChangeInputSchema,
    permission: "normal",
    mutating: true,
    handler: (input, ctx) => {
      const { botId, sideThreadId } = requireActiveSideChat(ctx);
      return getService().handoffChangeToMain(botId, input, { callerThreadId: sideThreadId });
    },
  });
}
