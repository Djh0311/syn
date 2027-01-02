import { randomUUID } from "node:crypto";
import { waitForBotDelivery, deliverAfterMaintenance } from "./bots/botMessageDelivery";
import fs from "node:fs";
import path from "node:path";
import { BotBindings, type BotBindingMeta } from "./bots/bindings";
export type { BotBindingMeta } from "./bots/bindings";
import { matchesBindingEpoch, type BotTurnSettledMeta } from "./bots/botBindingEpoch";
import type {
  CreateBotRequest,
  UpdateBotRequest,
  BotRecipeResponse,
  AcpEntryDescriptor,
  BotRecord,
  OpeningDocsSelection,
  ProjectRecord,
  SendBotMessageRequest,
  SendBotMessageResponse,
  TraceContext,
  ThreadRecord,
  WorktreeMeta,
} from "../shared/protocol";
import type { BotMemoryStoreApi } from "../shared/contracts/botMemory";
import type { RoomLedgerTag } from "../shared/contracts/rooms";
import { httpError, IndexDb, now } from "./db";
import { assertProjectRunnable, isProjectArchived } from "./projectLifecycle";
import type { EventBus } from "./eventBus";
import type { TranscriptStore } from "./transcriptStore";
import { safeId } from "./bots/botContextBuilder";
import {
  automationAllowed,
  cleanupDeletedBotFiles,
  createBotRecordInStore,
  createPrimaryBotThread,
  DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS,
  DEFAULT_IDLE_TOKEN_THRESHOLD,
  DEFAULT_ROLLOVER_RATIO,
  deliverBotMessageTurn,
  healSupersededErrorThreads,
  performBotRollover,
  recordBotDoneEntry,
  runIdleSweepCycle,
  settleBotPrimaryThread,
  updateBotRecordInStore,
  readBotMaintenanceConfig,
  performBotCompact,
  type BotCompactResult,
} from "./bots/botMaintenance";
import { BotMemoryStore } from "./bots/botMemoryStore";
import { BotSubchannelService } from "./bots/botSubchannel";
import { lookupBotDispatchReceipt } from "./bots/botDispatchReceipt";
import { recallBotMessageResponse } from "./bots/botRecallHelper";
import { BotCompactTracker } from "./bots/realCompactTracker";
import { SubagentWakeupCoordinator } from "./bots/subagentWakeup";
import { ExpertSubagentService } from "./bots/expertSubagent";
import { BotSideChatService } from "./bots/botSideChat";
import { createBotAuxServices } from "./bots/botAuxServices";
import { invalidateProjectAssistantCache, isDedicatedProjectAssistantBot } from "./memory/projectAssistantFleet";
import { PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE, isProtectedBuiltinOrProjectBot, reconcileLegacyBotThreads, retireBotRolloverThread } from "./bots/botLifecycleGuard";
import type { RoomSubchannelExecutor } from "./rooms/roomSubchannelTypes";

export {
  automationAllowed,
  DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS,
  DEFAULT_IDLE_TOKEN_THRESHOLD,
  DEFAULT_ROLLOVER_RATIO,
};

/** Built-in hard-locked presets have been cleared per F-092; callers create bots explicitly. */
export const BOT_RECIPE_PRESETS: readonly { id: string; name: string; mode: BotRecord["mode"]; recipe: string }[] = [];

export interface BotManagerDeps {
  getThreadMeta?: () => import("./agent/sensitiveReferenceGuard").ThreadSensitivityContext["meta"];
  machineId: string;
  getEntry(entryId: string): AcpEntryDescriptor | undefined;
  pickDefaultEntry(): { entryId: string; modelId?: string };
  isThreadBusy(threadId: string): boolean;
  isRequestInQueue?(threadId: string, requestId: string): boolean;
  cancelQueuedWakeup?(parentThreadId: string, requestId: string): void;
  hasDispatchedItem?(threadId: string, requestId: string): boolean;
  hasPendingApprovals?(threadId: string): boolean;
  hasPendingQuestion?(threadId: string): boolean;
  hasPendingAutoResume?(threadId: string): boolean;
  getLastSettledRunId?(threadId: string): string | undefined;
  defaultSubagentEntryId?(): string | undefined;
  startSideChatTurn?(opts: { thread: ThreadRecord; text: string; requestId: string }): Promise<{ runId: string; queued?: boolean }>;
  spawnSubagentForMain?(opts: {
    projectId: string;
    entryId: string;
    modelId?: string | null;
    title: string;
    task: string;
    requestId: string;
    parentThreadId?: string;
    bindingEpoch?: string | null;
    onThreadCreated?: (thread: ThreadRecord) => void;
  }): Promise<{ thread: ThreadRecord; runId: string }>;
  deliverUserThreadWakeup?(opts: {
    threadId: string;
    requestId: string;
    text: string;
    creationSource: "bot";
    createdBy: string;
    canAuthorize: false;
  }): Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  steerThreadTurn?(threadId: string, req: Pick<SendBotMessageRequest,
    "requestId" | "text" | "attachments" | "effort" | "creationSource" | "createdBy" |
    "workflowIds" | "referencedThreadIds" | "retryOf" | "entryId" | "modelId">, trace?: TraceContext): Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  startThreadTurn(opts: {
    thread: ThreadRecord;
    text: string;
    requestId?: string;
    attachments?: SendBotMessageRequest["attachments"];
    effort?: SendBotMessageRequest["effort"];
    creationSource?: SendBotMessageRequest["creationSource"];
    createdBy?: SendBotMessageRequest["createdBy"];
    workflowIds?: string[];
    referencedThreadIds?: string[];
    retryOf?: SendBotMessageRequest["retryOf"];
    entryId?: SendBotMessageRequest["entryId"];
    modelId?: SendBotMessageRequest["modelId"];
    trace?: TraceContext;
  }): Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  enqueueThreadTurn(opts: {
    threadId: string;
    text: string;
    requestId: string;
    attachments?: SendBotMessageRequest["attachments"];
    effort?: SendBotMessageRequest["effort"];
    creationSource?: SendBotMessageRequest["creationSource"];
    createdBy?: SendBotMessageRequest["createdBy"];
    workflowIds?: string[];
    referencedThreadIds?: string[];
    retryOf?: SendBotMessageRequest["retryOf"];
    entryId?: SendBotMessageRequest["entryId"];
    modelId?: SendBotMessageRequest["modelId"];
    trace?: TraceContext;
  }): Promise<{ runId: string; queued?: boolean; deduplicated?: boolean; discardedOnFailure?: boolean }>;
  archiveThread(threadId: string): Promise<void>;
  updateThreadModel?(threadId: string, modelId: string | null, effort?: string | null): void;
  setThreadPermission?(threadId: string, mode: NonNullable<SendBotMessageRequest["permissionMode"]>): void;
  setDisabledMcpNames?(threadId: string, names: string[]): void;
  setThreadEffort?(threadId: string, effort: string | null | undefined): void;
  initializeThreadOpeningDocs?(threadId: string, openingDocs?: OpeningDocsSelection): void;
  runNativeCompact(
    threadId: string,
  ): Promise<BotCompactResult>;
  summarizeHandoff?(threadId: string, prompt: string): Promise<string | null>;
  hasRuntimeCompactCommand?(threadId: string): boolean;
  botMemory?: BotMemoryStoreApi;
  getTouchedFilesCount?(threadId: string): number;
  getParentThreadId?(threadId: string): string | null | undefined;
  setupThreadWorktree?(project: ProjectRecord, threadId: string, baseBranch?: string | null): Promise<WorktreeMeta>;
  cleanupBoundThread?(threadId: string): void;
  isProjectArchived?(projectId: string): boolean;
  hydrateThread?(thread: ThreadRecord): ThreadRecord;
  getAccountOverride?(threadId: string): { account?: string | null } | undefined;
  setAccountOverride?(threadId: string, account: string | null): void;
  switchThreadAccount?(threadId: string, account: string): Promise<{ account: string | null }>;
  getThreadRuntimeAccount?(threadId: string): string | null | undefined;
  sendRoomTurn?(opts: {
    thread: ThreadRecord;
    requestId: string;
    text: string;
    entryId?: string;
    modelId?: string | null;
    effort?: string | null;
    roomLedger: RoomLedgerTag;
  }): Promise<{ thread: ThreadRecord; runId: string }>;
  cancelThread?(threadId: string): Promise<void>;
  subscribeAssistantDelta?(
    listener: (ev: { threadId: string; itemId: string; delta: string }) => void,
  ): () => void;
  subscribeThreadSettled?(
    listener: (thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => void,
  ): () => void;
}

export interface BotManagerOptions {
  idleCheckIntervalMs?: number;
  idleThresholdMs?: number;
  idleTokenThreshold?: number;
  nowFn?: () => number;
  botMemoryStore?: BotMemoryStore;
  agyBrainRoots?: readonly string[];
}

type MaintenanceQueue = { thread: ThreadRecord; deliveries: Map<string, Promise<void>> };

export class BotManager {
  private root: string;
  private bindings: BotBindings;
  private threadLocks = new Map<string, Promise<void>>();
  private botStateLocks = new Map<string, Promise<void>>();
  private resets = new Map<string, { old?: string | null; task: Promise<BotRecord> }>();
  private queues = new Map<string, MaintenanceQueue>();
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private idleSweepInFlight: Promise<void> | null = null;
  private idleCanWrite: () => boolean = () => true;
  private readonly idleCheckIntervalMs: number;
  private readonly idleThresholdMs: number;
  private readonly nowFn: () => number;
  private readonly subchannelService: BotSubchannelService;
  private readonly inFlightSends = new Map<string, Promise<SendBotMessageResponse>>();
  readonly compactTracker: BotCompactTracker;
  readonly wakeupCoordinator: SubagentWakeupCoordinator;
  readonly expertService: ExpertSubagentService;
  readonly sideChatService: BotSideChatService;
  private activeTurnRunIds = new Map<string, string>();
  readonly memoryStore: BotMemoryStore;
  readonly roomSubchannels: RoomSubchannelExecutor;

  constructor(
    private db: IndexDb,
    private bus: EventBus,
    private store: TranscriptStore,
    dataDir: string,
    private deps: BotManagerDeps,
    options: BotManagerOptions = {},
  ) {
    this.root = path.join(dataDir, "bots");
    this.bindings = new BotBindings(this.root);
    this.compactTracker = new BotCompactTracker(this.root, { agyBrainRoots: options.agyBrainRoots });
    this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? 60_000;
    this.idleThresholdMs = options.idleThresholdMs ?? DEFAULT_IDLE_ROLLOVER_THRESHOLD_MS;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.memoryStore =
      options.botMemoryStore ??
      (deps.botMemory instanceof BotMemoryStore ? deps.botMemory : new BotMemoryStore(dataDir));
    if (!this.memoryStore.hasBindingScopeResolver()) {
      this.memoryStore.setBindingScopeResolver((botId) => {
        const b = this.findBot(botId);
        return b ? { bindingEpoch: b.bindingEpoch ?? null, projectId: b.projectId ?? null } : undefined;
      });
    }
    const aux = createBotAuxServices({
      root: this.root, db: this.db, store: this.store, bus: this.bus,
      memoryStore: this.memoryStore, botMemory: this.deps.botMemory,
      recipePath: (botId) => this.recipe(botId),
      listBots: () => this.list(), findBot: (id) => this.findBot(id), findThread: (id) => this.findThread(id),
      resolveTargetProject: (b) => this.resolveTargetProject(b),
      serialBotState: (botId, fn) => this.serialBotState(botId, fn),
      hasMaintenanceQueue: (botId) => this.queues.has(botId),
      isThreadBusy: (tid) => this.deps.isThreadBusy(tid),
      hasPendingApprovals: this.deps.hasPendingApprovals,
      hasPendingQuestion: this.deps.hasPendingQuestion,
      hasPendingAutoResume: this.deps.hasPendingAutoResume,
      getLastSettledRunId: this.deps.getLastSettledRunId,
      getParentThreadId: this.deps.getParentThreadId,
      defaultSubagentEntryId: this.deps.defaultSubagentEntryId,
      getTouchedFilesCount: this.deps.getTouchedFilesCount,
      cancelThread: this.deps.cancelThread,
      startSideChatTurn: this.deps.startSideChatTurn,
      spawnSubagentForMain: this.deps.spawnSubagentForMain,
      deliverUserThreadWakeup: this.deps.deliverUserThreadWakeup,
      createExpertBot: (req, parentBotId, bindingEpoch) => this.createExpertSubagent(req, parentBotId, bindingEpoch),
      readBotRecipe: (botId) => { const f = this.recipe(botId); return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : ""; },
      isRequestInQueue: this.deps.isRequestInQueue,
      cancelQueuedWakeup: this.deps.cancelQueuedWakeup,
      ensureMainActiveThread: async (botId) => {
        const b = this.findBot(botId);
        if (!b || b.archived || b.activeThreadId) return b?.activeThreadId ? this.findThread(b.activeThreadId) : undefined;
        return this.serialBotState(botId, async () => { const l = this.get(botId); return l.activeThreadId ? this.findThread(l.activeThreadId) : this.newThread(l); });
      },
      sendBotMessage: (id, req) => this.sendMessage(id, req),
    });
    this.wakeupCoordinator = aux.wakeupCoordinator;
    this.expertService = aux.expertService;
    this.sideChatService = aux.sideChatService;
    this.subchannelService = new BotSubchannelService({
      ...this.deps,
      dir: dataDir,
      get meta() { return deps.getThreadMeta?.(); },
      get kbDir() { return deps.getThreadMeta?.()?.safeSettings?.()?.kbDir; },
      db: this.db,
      bus: this.bus,
      store: this.store,
      memoryStore: this.memoryStore,
      recipePath: (botId) => this.recipe(botId),
      findBot: (botId) => this.findBot(botId),
      assertBotEnabled: (botId) => this.assertEnabled(botId),
      findThread: (threadId) => this.findThread(threadId),
      ensureBotSystemProject: (publish) => this.ensureBotSystemProject(publish),
      serialThread: (threadId, action) => this.serialThread(threadId, action),
      startFallbackTurn: (opts) => this.deps.startThreadTurn(opts),
    });
    this.roomSubchannels = this.subchannelService;
  }

  private recipe(id: string) {
    return path.join(this.root, "recipes", safeId(id) + ".md");
  }
  private handoff(id: string, threadId: string) {
    return path.join(this.root, "handoffs", safeId(id) + "-" + safeId(threadId) + ".md");
  }

  private findProject(id?: string | null, projectsById?: ReadonlyMap<string, ProjectRecord>): ProjectRecord | undefined {
    if (!id) return undefined;
    if (projectsById) return projectsById.get(id);
    try {
      return this.db.project(id);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
      return undefined;
    }
  }

  private hydrate(
    bot: BotRecord,
    bindings = this.bindings.read(),
    projectsById?: ReadonlyMap<string, ProjectRecord>,
  ): BotRecord {
    const binding = bindings[bot.botId] ?? {};
    const base: BotRecord = {
      ...bot,
      enabled: binding.enabled ?? true,
      supportsMessagePermission: Boolean(this.deps.setThreadPermission),
      supportsMessageSteer: Boolean(this.deps.steerThreadTurn),
      ...(binding.projectId !== undefined ? { projectId: binding.projectId } : {}),
      ...(binding.useWorktree !== undefined ? { useWorktree: binding.useWorktree } : {}),
      ...(binding.worktreeBaseBranch !== undefined ? { worktreeBaseBranch: binding.worktreeBaseBranch } : {}),
      ...(binding.effort !== undefined ? { effort: binding.effort } : {}),
    };
    const boundProject = this.findProject(base.projectId, projectsById);
    const isProjectAssistant = Boolean(
      base.projectId &&
        !boundProject?.isSystem &&
        isDedicatedProjectAssistantBot({ ...base, isProjectAssistant: undefined }, boundProject),
    );
    const hydrated: BotRecord = { ...base, isProjectAssistant };
    return {
      ...hydrated,
      isProtected: isProtectedBuiltinOrProjectBot({ ...hydrated, isProtected: undefined }, this.db),
    };
  }

  restoreBinding(botId: string, binding: BotBindingMeta) {
    const bindings = this.bindings.read();
    bindings[botId] = binding;
    this.bindings.write(bindings);
  }

  ensureBotSystemProject(publish = true) {
    fs.mkdirSync(this.root, { recursive: true });
    let project!: ProjectRecord;
    let created = false;
    this.db.transaction(() => {
      const existing = this.db.projects().find((p) => p.isSystem);
      created = !existing;
      project = existing ?? this.db.createProject(this.deps.machineId, "Syn 机器人内部会话", this.root, true);
    });
    if (created && publish) this.bus.emit({ type: "project-updated", project });
    return project;
  }

  initDefaults(publish = true) {
    this.ensureBotSystemProject(publish);
    fs.mkdirSync(path.join(this.root, "recipes"), { recursive: true });
    fs.mkdirSync(path.join(this.root, "handoffs"), { recursive: true });
    healSupersededErrorThreads({
      db: this.db,
      bus: this.bus,
      isThreadBusy: (threadId) => this.deps.isThreadBusy(threadId),
      publish,
    });
    reconcileLegacyBotThreads(this.db, this, this.bus, { isThreadBusy: (tid) => this.deps.isThreadBusy(tid), publish, hydrateThread: this.deps.hydrateThread });
  }

  list() {
    const bindings = this.bindings.read();
    const projectsById = new Map(this.db.projects().map((p) => [p.projectId, p]));
    return this.db.bots().map((b) => this.hydrate(b, bindings, projectsById));
  }
  get(id: string) {
    return this.hydrate(this.db.bot(id));
  }
  private findBot(id?: string | null) {
    if (!id) return undefined;
    try {
      return this.get(id);
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
      return undefined;
    }
  }
  private checkEntry(entryId: string, mode: BotRecord["mode"], id?: string) {
    const entry = this.deps.getEntry(entryId);
    if (!entry) throw httpError(404, "Unknown entry");
    if (
      !automationAllowed(entry) &&
      (mode === "oneshot" ||
        id === "archive-distiller" ||
        id === "daily-summarizer" ||
        entry.id === "devin" ||
        entry.id === "devin-cli")
    )
      throw httpError(400, "该入口未开放后台自动化");
  }

  create(req: CreateBotRequest) {
    return this.createInternal(req);
  }
  private createExpertSubagent(req: CreateBotRequest, parentBotId: string, bindingEpoch?: string | null) {
    this.validateBotCreate?.(req, parentBotId);
    return this.createInternal(req, parentBotId, bindingEpoch);
  }
  validateBotCreate?: (req: CreateBotRequest, parentBotId?: string) => void;
  private createInternal(req: CreateBotRequest, parentBotId?: string, bindingEpoch?: string | null) {
    return createBotRecordInStore({
      db: this.db, bus: this.bus, root: this.root, recipePath: (id) => this.recipe(id),
      readBindings: () => this.bindings.read(), writeBindings: (b) => this.bindings.write(b),
      hydrate: (bot) => this.hydrate(bot), checkEntry: (entryId, mode, id) => this.checkEntry(entryId, mode, id),
      req, parentBotId, bindingEpoch,
    });
  }

  update(id: string, patch: UpdateBotRequest) {
    return updateBotRecordInStore({
      id,
      patch,
      db: this.db,
      bus: this.bus,
      getBot: (botId) => this.get(botId),
      findThread: (tid) => this.findThread(tid),
      readBindings: () => this.bindings.read(),
      writeBindings: (b) => this.bindings.write(b),
      checkEntry: (entryId, mode, botId) => this.checkEntry(entryId, mode, botId),
      hasBotStateLock: (botId) => this.botStateLocks.has(botId),
      hasThreadLock: (tid) => this.threadLocks.has(tid),
      isThreadBusy: (tid) => this.deps.isThreadBusy(tid),
      archiveSupersededThread: (tid) => this.archiveSupersededThread(tid),
      patchBot: (botId, values) => this.patch(botId, values),
      updateThreadModel: this.deps.updateThreadModel,
      setThreadEffort: this.deps.setThreadEffort,
    });
  }

  getRecipe(id: string): BotRecipeResponse {
    const bot = this.get(id);
    const handoff = bot.previousThreadId && this.handoff(id, bot.previousThreadId);
    const recipeFile = this.recipe(id);
    return {
      bot,
      content: fs.existsSync(recipeFile) ? fs.readFileSync(recipeFile, "utf8") : "",
      handoffContent: handoff && fs.existsSync(handoff) ? fs.readFileSync(handoff, "utf8") : null,
    };
  }
  saveRecipe(id: string, content: string) {
    const prev = this.get(id);
    const file = this.recipe(id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, { mode: 0o600 });
    invalidateProjectAssistantCache();
    const result = this.getRecipe(id);
    if (result.bot.isProjectAssistant !== prev.isProjectAssistant || result.bot.isProtected !== prev.isProtected) {
      this.bus.emit({ type: "bot-updated", bot: result.bot });
    }
    return result;
  }

  delete(id: string) {
    const bot = this.get(id);
    if (isProtectedBuiltinOrProjectBot(bot, this.db)) throw httpError(409, PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE);
    const boundThreads = this.db
      .threads()
      .filter((t) => t.originKind !== "room" && (t.botId === id || (t.originKind === "bot" && t.originId === id)));
    const activePrimaryThreadId =
      bot.activeThreadId &&
      boundThreads.some((t) => t.threadId === bot.activeThreadId && t.originKind === "bot" && !t.archived && !t.rolloverRetired)
        ? bot.activeThreadId
        : null;
    if (
      this.botStateLocks.has(id) ||
      bot.status === "running" ||
      bot.status === "maintaining" ||
      (bot.activeThreadId && (this.threadLocks.has(bot.activeThreadId) || this.deps.isThreadBusy(bot.activeThreadId))) ||
      boundThreads.some((t) => this.threadLocks.has(t.threadId) || this.deps.isThreadBusy(t.threadId))
    )
      throw httpError(409, "Bot busy");
    this.db.transaction(() => {
      this.db.deleteBot(id);
      this.db.sql.prepare("DELETE FROM idempotency_requests WHERE thread_id=? OR thread_id LIKE ? OR thread_id LIKE ? OR thread_id LIKE ?").run(
        "bot:" + id,
        `bot:${id}:%`,
        `bot-delegate:${id}:%`,
        `sidechat-handoff:${id}:%`,
      );
      const unboundAt = now();
      for (const thread of boundThreads) {
        this.db.sql
          .prepare("UPDATE threads SET bot_id=NULL, archived=1, rollover_retired=1, archive_batch_id=NULL, updated_at=? WHERE thread_id=?")
          .run(unboundAt, thread.threadId);
      }
    });
    for (const thread of boundThreads) {
      this.bus.emit({ type: "thread-updated", thread: this.db.thread(thread.threadId) });
    }
    const bindings = this.bindings.read();
    if (Object.hasOwn(bindings, id)) {
      delete bindings[id];
      this.bindings.write(bindings);
    }
    cleanupDeletedBotFiles(this.root, id, this.recipe(id));
    this.bus.emit({ type: "bot-deleted", botId: id });
    return { activeThreadId: activePrimaryThreadId };
  }

  markRunning(botId: string, threadId?: string, runId?: string) {
    if (threadId && runId) this.activeTurnRunIds.set(threadId, runId);
    const bot = this.findBot(botId);
    if (!bot || bot.archived || (bot.projectId && isProjectArchived(this.db, bot.projectId))) return;
    if ((threadId && bot.activeThreadId !== threadId) || bot.status === "maintaining") return;
    if (bot.status === "running" && bot.lastError == null) return;
    return this.patch(botId, { status: "running", lastError: null });
  }
  isMaintaining(botId: string) {
    return this.queues.has(botId) || this.findBot(botId)?.status === "maintaining";
  }
  async waitMaintenance(botId: string) {
    while (
      this.queues.has(botId) ||
      this.findBot(botId)?.status === "maintaining" ||
      this.botStateLocks.has(botId) ||
      Boolean(this.findBot(botId)?.activeThreadId && this.threadLocks.has(this.findBot(botId)!.activeThreadId!))
    ) {
      const tid = this.findBot(botId)?.activeThreadId;
      const lock = this.botStateLocks.get(botId) ?? (tid ? this.threadLocks.get(tid) : undefined);
      if (lock) {
        await lock.catch((error) => {
          console.warn(`[BotManager] waitMaintenance lock rejected for bot=${botId}:`, error);
        });
      } else break;
    }
  }
  syncArchivedThread(threadId: string) {
    const thread = this.findThread(threadId);
    if (!thread || thread.originKind !== "bot" || !thread.botId) return;
    const bot = this.findBot(thread.botId);
    if (!bot || bot.activeThreadId !== threadId || bot.status === "maintaining") return;
    return this.patch(bot.botId, { previousThreadId: threadId, activeThreadId: null, status: "idle", lastError: null });
  }
  syncDeletedThread(threadId: string) {
    for (const bot of this.db.bots()) {
      if (bot.activeThreadId !== threadId && bot.previousThreadId !== threadId) continue;
      this.patch(bot.botId, {
        ...(bot.activeThreadId === threadId ? { activeThreadId: null, status: "idle" } : {}),
        ...(bot.previousThreadId === threadId ? { previousThreadId: null } : {}),
      });
    }
  }
  syncActiveModel(botId: string, modelId: string | null, threadId?: string, effort?: string | null) {
    const bot = this.findBot(botId);
    if (!bot || (threadId && bot.activeThreadId !== threadId)) return;
    const effortChanged = effort !== undefined && (effort ?? null) !== (bot.effort ?? null);
    if (effortChanged) {
      const bindings = this.bindings.read();
      bindings[botId] = { ...(bindings[botId] ?? {}), effort };
      this.bindings.write(bindings);
    }
    if ((bot.modelId ?? null) === (modelId ?? null)) {
      if (!effortChanged) return;
      const updated = this.get(botId);
      this.bus.emit({ type: "bot-updated", bot: updated });
      return updated;
    }
    return this.patch(botId, { modelId });
  }
  syncHandoffThread(
    botId: string,
    nextEntryId: string,
    nextModelId: string | null | undefined,
    nextThreadId: string,
    previousThreadId?: string,
  ) {
    const bot = this.findBot(botId);
    if (!bot) return;
    return this.patch(botId, {
      entryId: nextEntryId,
      modelId: nextModelId ?? null,
      activeThreadId: nextThreadId,
      ...(previousThreadId !== undefined ? { previousThreadId } : {}),
      nativeCompactCount: 0,
      lastRatio: 0,
      lastUsed: 0,
      lastSize: null,
      status: "idle",
      lastError: null,
    });
  }

  startIdleSweep(canWrite?: () => boolean) {
    if (canWrite) this.idleCanWrite = canWrite;
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      void this.sweepIdleBots().catch((error) => {
        console.warn("[BotManager] idle sweep failed:", error);
      });
    }, this.idleCheckIntervalMs);
    this.idleTimer.unref?.();
  }
  stopIdleSweep() {
    if (!this.idleTimer) return;
    clearInterval(this.idleTimer);
    this.idleTimer = null;
  }
  async sweepIdleBots(canWrite?: () => boolean) {
    const checkWrite = canWrite ?? this.idleCanWrite;
    if (!checkWrite()) return;
    if (this.idleSweepInFlight) return this.idleSweepInFlight;
    const dir = path.dirname(this.root);
    const config = readBotMaintenanceConfig(dir);
    // 即便旧配置存在也不允许摘要覆盖人工事实。
    if (config.autoSummaryOverwriteMemory) console.warn("[BotManager] 已忽略过时的自动摘要写入设置");
    if (!config.idleRolloverEnabled) return;
    const task = runIdleSweepCycle({
      canWrite: checkWrite,
      listBots: () => this.list(),
      findBot: (id) => this.findBot(id),
      findThread: (id) => this.findThread(id),
      isProjectArchived: (projectId) => isProjectArchived(this.db, projectId),
      hasBotStateLock: (id) => this.botStateLocks.has(id),
      hasThreadLock: (id) => this.threadLocks.has(id),
      queues: this.queues,
      store: this.store,
      getEntry: (id) => this.deps.getEntry(id),
      isThreadBusy: (id) => this.deps.isThreadBusy(id),
      nowFn: this.nowFn,
      idleThresholdMs: this.idleThresholdMs,
      highWaterRatio: config.highWaterRolloverRatio,
      serialThread: (tid, fn) => this.serialThread(tid, fn),
      rollover: async (bot, thread, opts) => {
        const entry = this.deps.getEntry(bot.entryId);
        if (!entry || !automationAllowed(entry, dir) || bot.nativeCompactCount >= bot.maxNativeCompacts ||
          !(entry.capabilities.nativeCompact || this.deps.hasRuntimeCompactCommand?.(thread.threadId))) return;
        this.patch(bot.botId, { status: "maintaining" });
        const high = await performBotCompact({
          dir, bot, thread, getEntry: (id) => this.deps.getEntry(id),
          runNativeCompact: (id) => this.deps.runNativeCompact(id),
          patchBot: (id, patch) => { if (opts.canWrite()) this.patch(id, patch); },
          compactTracker: this.compactTracker,
          turnRunId: `idle-compact:${randomUUID()}`,
        });
        if (high && opts.canWrite()) await this.rollover(bot, thread, opts);
      },
      patchBot: (id, values) => this.patch(id, values),
    }).finally(() => {
      if (this.idleSweepInFlight === task) this.idleSweepInFlight = null;
    });
    this.idleSweepInFlight = task;
    return task;
  }

  async resetSession(botId: string, opts?: { clearPrevious?: boolean }): Promise<BotRecord> {
    const precheck = this.get(botId);
    if (precheck.archived) throw httpError(409, `助手「${precheck.name}」所属项目已归档，无法重置会话`);
    if (precheck.projectId) assertProjectRunnable(this.db, precheck.projectId, undefined, "重置助手会话");
    const isBusy = (b: BotRecord) =>
      b.status === "running" ||
      b.status === "maintaining" ||
      this.queues.has(b.botId) ||
      Boolean(b.activeThreadId && (this.threadLocks.has(b.activeThreadId) || this.deps.isThreadBusy(b.activeThreadId)));
    if (this.botStateLocks.has(botId) || isBusy(precheck)) {
      throw httpError(409, "请等本轮结束后再新开对话");
    }
    const clearPrevious = opts?.clearPrevious !== false;
    const task = this.serialBotState(botId, async () => {
      const bot = this.get(botId);
      if (bot.archived) throw httpError(409, "助手「" + bot.name + "」所属项目已归档，无法重置会话");
      if (bot.projectId) assertProjectRunnable(this.db, bot.projectId, undefined, "重置助手会话");
      if (isBusy(bot)) throw httpError(409, "请等本轮结束后再新开对话");
      const activeThread = bot.activeThreadId ? this.findThread(bot.activeThreadId) : undefined;
      if (activeThread && (!activeThread.archived || !activeThread.rolloverRetired)) await this.retireBotThread(activeThread.threadId);
      this.compactTracker.clearThread(activeThread?.threadId);
      return this.patch(botId, {
        previousThreadId: clearPrevious ? null : (bot.activeThreadId ?? bot.previousThreadId ?? null),
        activeThreadId: null,
        nativeCompactCount: 0,
        lastRatio: 0,
        lastUsed: 0,
        lastSize: null,
        status: "idle",
        lastError: null,
      });
    });
    this.resets.set(botId, { old: precheck.activeThreadId, task });
    try {
      return await task;
    } finally {
      this.resets.delete(botId);
    }
  }

  hasActiveWork() {
    return (
      this.botStateLocks.size > 0 ||
      this.threadLocks.size > 0 ||
      this.queues.size > 0 ||
      Boolean(this.idleSweepInFlight)
    );
  }
  async dispose() {
    this.stopIdleSweep();
    if (this.idleSweepInFlight) {
      await this.idleSweepInFlight.catch((error) => {
        console.warn("[BotManager] idle sweep during dispose failed:", error);
      });
    }
    while (this.botStateLocks.size || this.threadLocks.size) {
      await Promise.all([...this.botStateLocks.values(), ...this.threadLocks.values()]);
    }
  }

  private patch(id: string, values: Partial<BotRecord>) {
    const bot = this.hydrate(this.db.updateBot(id, values));
    this.bus.emit({ type: "bot-updated", bot });
    return bot;
  }
  private serialOnMap<T>(map: Map<string, Promise<void>>, key: string, action: () => Promise<T>): Promise<T> {
    const result = (map.get(key) ?? Promise.resolve()).then(action);
    const tail = result.then(
      () => {},
      () => {},
    );
    map.set(key, tail);
    void tail.then(() => {
      if (map.get(key) === tail) map.delete(key);
    });
    return result;
  }
  private serialThread<T>(threadId: string, action: () => Promise<T>): Promise<T> {
    return this.serialOnMap(this.threadLocks, threadId, action);
  }
  private serialBotState<T>(botId: string, action: () => Promise<T>): Promise<T> {
    return this.serialOnMap(this.botStateLocks, botId, action);
  }

  private async retireBotThread(threadId: string) {
    await this.deps.archiveThread(threadId);
    await retireBotRolloverThread({ db: this.db, bus: this.bus, hydrateThread: this.deps.hydrateThread }, threadId);
  }
  private archiveSupersededThread(threadId: string | null | undefined, publish = true) {
    const prev = threadId ? this.findThread(threadId) : undefined;
    if (prev && (!prev.archived || !prev.rolloverRetired) && !this.deps.isThreadBusy(prev.threadId)) {
      const archived = this.db.update(prev.threadId, { archived: true, rolloverRetired: true, archiveBatchId: null });
      if (publish) this.bus.emit({ type: "thread-updated", thread: archived });
    }
  }
  private findThread(id?: string | null) {
    if (!id) return;
    try {
      const raw = this.db.thread(id);
      return this.deps.hydrateThread ? this.deps.hydrateThread(raw) : raw;
    } catch (error) {
      if ((error as { status?: number }).status !== 404) throw error;
    }
  }
  private resolveTargetProject(bot: BotRecord): ProjectRecord {
    if (bot.projectId) {
      try {
        return this.db.project(bot.projectId);
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
      }
    }
    return this.ensureBotSystemProject();
  }

  observeUsageUpdate(threadId: string, used: number | null | undefined, size: number | null | undefined, turnRunId?: string | null): void {
    const thread = this.findThread(threadId);
    if (!thread || thread.originKind !== "bot" || !thread.botId || thread.archived) return;
    const bot = this.findBot(thread.botId);
    if (!bot || bot.mode !== "persistent" || bot.activeThreadId !== thread.threadId) return;
    this.compactTracker.observeUsageSample({
      thread, bot, used, size, modelId: thread.modelId,
      accountKey: this.deps.getThreadRuntimeAccount?.(thread.threadId) ?? null,
      turnRunId: turnRunId ?? this.activeTurnRunIds.get(threadId) ?? null,
    });
  }

  private async newThread(
    bot: BotRecord,
    previous?: string,
    turns?: string[],
    permission?: SendBotMessageRequest["permissionMode"],
    openingDocs?: OpeningDocsSelection,
  ) {
    if (previous) this.compactTracker.clearThread(previous);
    return createPrimaryBotThread({
      db: this.db,
      bus: this.bus,
      store: this.store,
      root: this.root,
      recipeFile: this.recipe(bot.botId),
      handoffFile: previous ? this.handoff(bot.botId, previous) : undefined,
      bot,
      previous,
      turns,
      permission,
      openingDocs,
      botMemory: this.deps.botMemory ?? this.memoryStore,
      findThread: (tid) => this.findThread(tid),
      resolveTargetProject: (b) => this.resolveTargetProject(b),
      getHydratedBot: (id) => this.get(id),
      setThreadPermission: this.deps.setThreadPermission,
      setThreadEffort: this.deps.setThreadEffort,
      initializeThreadOpeningDocs: this.deps.initializeThreadOpeningDocs,
      setupThreadWorktree: this.deps.setupThreadWorktree,
      cleanupBoundThread: this.deps.cleanupBoundThread,
    });
  }

  private recalled(id: string, requestId: string): SendBotMessageResponse | undefined {
    return recallBotMessageResponse({
      db: this.db,
      id,
      requestId,
      findBot: (botId) => this.findBot(botId),
      findThread: (tid) => this.findThread(tid),
      lookupDispatchReceipt: (botId, reqId, opts) => this.lookupDispatchReceipt(botId, reqId, opts),
    });
  }

  lookupDispatchReceipt(
    botId: string,
    requestId: string,
    opts?: { pruneDropped?: boolean },
  ) {
    return lookupBotDispatchReceipt({
      db: this.db,
      store: this.store,
      botId,
      requestId,
      findBot: (id) => this.findBot(id),
      hasDispatchedItem: this.deps.hasDispatchedItem,
      isRequestInQueue: this.deps.isRequestInQueue,
      pruneDropped: opts?.pruneDropped,
    });
  }

  assertEnabled(id: string) {
    const bot = this.findBot(id);
    if (!bot) throw httpError(404, "绑定的助手已不存在，请恢复原助手或重新选择成员");
    if (bot.archived) throw httpError(409, `助手「${bot.name}」所属项目已归档，无法执行`);
    if (bot.enabled === false) throw httpError(409, "助手已停用，无法开始新任务");
    if (bot.projectId) assertProjectRunnable(this.db, bot.projectId, undefined, "运行助手");
  }

  async sendMessage(id: string, req: SendBotMessageRequest, trace?: TraceContext): Promise<SendBotMessageResponse> {
    const inFlightKey = `${id}\0${this.findBot(id)?.bindingEpoch ?? ""}\0${req.requestId}`;
    const existing = this.inFlightSends.get(inFlightKey);
    if (existing) {
      const res = await existing;
      return { ...res, deduplicated: true };
    }
    const release = () => {
      if (this.inFlightSends.get(inFlightKey) === task) this.inFlightSends.delete(inFlightKey);
    };
    const task = this.sendMessageInner(id, req, trace).finally(() => {
      // 排队回执返回后，重试同一个 requestId 仍复用原投递。
      const receipt = this.queues.get(id)?.deliveries.get(req.requestId);
      if (receipt) void receipt.then(release, release);
      else release();
    });
    this.inFlightSends.set(inFlightKey, task);
    return task;
  }

  private async sendMessageInner(id: string, req: SendBotMessageRequest, trace?: TraceContext): Promise<SendBotMessageResponse> {
    const configured = this.get(id);
    this.checkEntry(req.entryId ?? configured.entryId, configured.mode, id);
    const saved = this.recalled(id, req.requestId);
    if (saved) return saved;
    this.assertEnabled(id);
    if (req.permissionMode && !this.deps.setThreadPermission)
      throw httpError(409, "当前后台不支持在发送时设置助手权限");
    const reset = this.resets.get(id);
    if (reset && (req.expectedThreadId === undefined || req.expectedThreadId === reset.old)) {
      return waitForBotDelivery(async (begin) => {
        await reset.task.catch((error) => {
          throw httpError(503, "助手新开会话失败，消息未发送：" + String(error));
        });
        begin();
        return this.sendMessageInner(id, { ...req, expectedThreadId: undefined }, trace);
      });
    }
    const queue = this.queues.get(id);
    if (queue) {
      const old = queue.thread.threadId;
      if (req.expectedThreadId !== old) this.checkExpectedThread(configured, req);
      return deliverAfterMaintenance({
        id, req, trace, old, dir: path.dirname(this.root), deliveries: queue.deliveries,
        latestBot: () => this.get(id),
        getThread: (tid) => this.findThread(tid) ?? queue.thread,
        onDelivered: (receipt) => this.expertService.updateDelegationReceipt(id, receipt.requestId, receipt.threadId, receipt.runId),
        onAsyncFailure: (error) => {
          this.patch(id, { lastError: "助手维护期间消息投递失败：" + (error instanceof Error ? error.message : String(error)) });
        },
        serialThread: (tid, fn) => this.serialThread(tid, fn),
        deliver: (tid, request) => this.deliverOnThread(id, tid, request, false, undefined, trace),
      });
    }
    if (configured.status === "maintaining") throw httpError(503, "助手维护尚未结束，消息未发送，请稍后重试");
    const target = await this.resolveOrCreatePrimaryThread(id, req);
    if ("early" in target) return target.early;
    // 同一个事件循环内，结算可能在解析目标会话期间才获得维护锁。
    if (this.queues.has(id) && !target.appliedPermission) return this.sendMessageInner(id, req, trace);
    const createdWorktree = (target.thread as ThreadRecord & { worktree?: WorktreeMeta }).worktree;
    return this.serialThread(target.thread.threadId, () =>
      this.deliverOnThread(id, target.thread.threadId, req, target.appliedPermission, createdWorktree, trace),
    );
  }

  private checkExpectedThread(bot: BotRecord, req: SendBotMessageRequest) {
    if (req.expectedThreadId !== undefined && req.expectedThreadId !== bot.activeThreadId)
      throw httpError(409, "助手会话已切换，请刷新并确认目标会话后再发送");
  }

  private async resolveOrCreatePrimaryThread(
    id: string,
    req: SendBotMessageRequest,
  ): Promise<{ early: SendBotMessageResponse } | { thread: ThreadRecord; appliedPermission: boolean }> {
    return this.serialBotState(id, async () => {
      const configured = this.get(id);
      this.checkEntry(req.entryId ?? configured.entryId, configured.mode, id);
      const saved = this.recalled(id, req.requestId);
      if (saved) return { early: saved };
      this.assertEnabled(id);
      const bot = this.get(id);
      this.checkExpectedThread(bot, req);
      let thread = this.findThread(bot.activeThreadId);
      if (thread && bot.mode === "oneshot") {
        const canSteerOneshot =
          req.delivery === "steer" &&
          !thread.archived &&
          thread.status !== "load_error" &&
          (this.deps.isThreadBusy(thread.threadId) ||
            thread.status === "running" ||
            thread.status === "waiting_approval" ||
            Boolean(this.deps.hasPendingApprovals?.(thread.threadId)));
        if (!canSteerOneshot) thread = undefined;
      }
      if (!thread || thread.archived || thread.status === "load_error") {
        if (thread) this.archiveSupersededThread(thread.threadId);
        const empty =
          thread &&
          this.db.getThreadBootstrapContext(thread.threadId) &&
          !this.store
            .read(thread.threadId)
            .some((item) => item.type === "assistant" && !item.text.startsWith("[子代理完工回传]"));
        const predecessor = empty ? thread?.previousThreadId : thread?.threadId;
        const candidatePrev = bot.mode === "persistent" ? predecessor ?? bot.previousThreadId ?? undefined : undefined;
        const prevRec = candidatePrev ? this.findThread(candidatePrev) : undefined;
        const previous =
          prevRec &&
          (!bot.projectId || prevRec.projectId === bot.projectId) &&
          matchesBindingEpoch(bot.bindingEpoch, prevRec.bindingEpoch)
            ? prevRec.threadId
            : undefined;
        thread = await this.newThread(bot, previous, undefined, req.permissionMode, req.openingDocs);
        return { thread, appliedPermission: true };
      }
      if (req.requireFreshSession) {
        const pendingApproval = thread.status === "waiting_approval" || Boolean(this.deps.hasPendingApprovals?.(thread.threadId));
        const busy = thread.status === "running" || pendingApproval || this.deps.isThreadBusy(thread.threadId);
        if (busy) {
          throw httpError(409, pendingApproval ? "当前对话有待审批操作，请先处理待审批项后再发送" : "助手正在运行，不能复用为新会话");
        }
      }
      return { thread, appliedPermission: false };
    });
  }

  private isUntouchedEmptyThread(thread: ThreadRecord): boolean {
    if (
      thread.status === "running" ||
      thread.status === "waiting_approval" ||
      this.deps.isThreadBusy(thread.threadId)
    ) {
      return false;
    }
    try {
      const items = this.store.read(thread.threadId);
      return !items.some(
        (item) => item.type === "user" || (item.type === "assistant" && !item.text.startsWith("[子代理完工回传]")),
      );
    } catch (err) {
      console.warn(`[BotManager] inspect transcript for openingDocs skipped for thread=${thread.threadId}:`, err);
      return false;
    }
  }

  private async deliverOnThread(
    id: string,
    threadId: string,
    req: SendBotMessageRequest,
    appliedPermission = false,
    initialWorktree?: WorktreeMeta,
    trace?: TraceContext,
  ): Promise<SendBotMessageResponse> {
    const configured = this.get(id);
    this.checkEntry(req.entryId ?? configured.entryId, configured.mode, id);
    const saved = this.recalled(id, req.requestId);
    if (saved) return saved;
    this.assertEnabled(id);
    const bot = this.get(id);
    const thread = this.findThread(threadId);
    if (!appliedPermission) this.checkExpectedThread(bot, req);
    if (!thread || thread.archived || thread.status === "load_error") {
      if (req.expectedThreadId) throw httpError(409, "助手会话已失效，请刷新后重试");
      const next = await this.resolveOrCreatePrimaryThread(id, req);
      if ("early" in next) return next.early;
      if (next.thread.threadId === threadId) throw httpError(409, "助手会话暂不可用");
      return this.serialThread(next.thread.threadId, () =>
        this.deliverOnThread(id, next.thread.threadId, req, next.appliedPermission, (next.thread as ThreadRecord & { worktree?: WorktreeMeta }).worktree, trace));
    }
    if (
      !appliedPermission &&
      req.openingDocs &&
      this.deps.initializeThreadOpeningDocs &&
      this.isUntouchedEmptyThread(thread)
    ) {
      this.deps.initializeThreadOpeningDocs(thread.threadId, req.openingDocs);
      this.bus.emit({ type: "memory-updated", reason: "thread-context", updatedAt: now() });
    }
    const hydratedWorktree = (thread as ThreadRecord & { worktree?: WorktreeMeta }).worktree;
    return deliverBotMessageTurn({
      id,
      bot,
      thread,
      req,
      appliedPermission,
      db: this.db,
      isThreadBusy: (tid) => this.deps.isThreadBusy(tid),
      hasPendingApprovals: this.deps.hasPendingApprovals,
      steerThreadTurn: this.deps.steerThreadTurn,
      trace,
      setThreadPermission: this.deps.setThreadPermission,
      startThreadTurn: (args) => this.deps.startThreadTurn(args),
      enqueueThreadTurn: (args) => this.deps.enqueueThreadTurn(args),
      patchBot: (botId, values) => this.patch(botId, values),
      worktree: hydratedWorktree ?? (!this.deps.hydrateThread ? initialWorktree : undefined),
    });
  }

  async flushDeferredWakeups(threadId: string, botId?: string | null): Promise<void> {
    const resolvedBotId = botId ?? this.findThread(threadId)?.botId ?? null;
    await this.wakeupCoordinator.flushDeferredWakeups(threadId, resolvedBotId);
  }

  async onThreadSettled(
    thread: ThreadRecord,
    outcome: "ok" | "error" | "cancelled",
    meta?: BotTurnSettledMeta,
  ) {
    if (thread.originKind === "room") {
      this.subchannelService.notifyThreadSettled(thread, outcome);
      return;
    }
    if (thread.originKind === "sidechat") {
      // Side-chat turns never trigger W2-1 subagent wakeup or bot rollover maintenance.
      return;
    }
    if (thread.originKind !== "bot" || !thread.botId) {
      await this.wakeupCoordinator.handleSubagentSettled({
        subagentThread: thread,
        outcome,
        runId: meta?.runId,
        requestId: meta?.requestId,
        summary: meta?.summary,
        userText: meta?.userText,
        createdBy: meta?.createdBy,
        startedAt: meta?.startedAt,
        finishedAt: meta?.finishedAt,
        touchedFiles: meta?.touchedFiles,
      });
      await this.wakeupCoordinator.flushDeferredWakeups(thread.threadId, null);
      return;
    }
    const effectiveRunId = meta?.runId ?? this.activeTurnRunIds.get(thread.threadId) ?? null;
    await settleBotPrimaryThread({
      dir: path.dirname(this.root),
      thread,
      outcome,
      getBot: (bid) => this.get(bid),
      findBot: (bid) => this.findBot(bid),
      patchBot: (bid, vals) => this.patch(bid, vals),
      recordDone: (bid, th, out, settled) =>
        recordBotDoneEntry({
          db: this.db,
          store: this.store,
          botMemory: this.deps.botMemory ?? this.memoryStore,
          getTouchedFilesCount: this.deps.getTouchedFilesCount,
          botId: bid,
          thread: th,
          outcome: out,
          source: "bot",
          summary: settled?.summary,
          runId: settled?.runId ?? effectiveRunId ?? undefined,
          userText: settled?.userText,
          createdBy: settled?.createdBy,
          startedAt: settled?.startedAt,
          finishedAt: settled?.finishedAt,
          touchedFiles: settled?.touchedFiles,
        }),
      retireThread: (tid) => this.retireBotThread(tid),
      isThreadBusy: (tid) => this.deps.isThreadBusy(tid),
      isProjectArchived: (projectId) => isProjectArchived(this.db, projectId),
      store: this.store,
      getEntry: (eid) => this.deps.getEntry(eid),
      hasRuntimeCompactCommand: this.deps.hasRuntimeCompactCommand,
      runNativeCompact: (tid) => this.deps.runNativeCompact(tid),
      rollover: (bot, th, opts) => this.rollover(bot, th, opts),
      queues: this.queues,
      serialThread: (tid, fn) => this.serialThread(tid, fn),
      compactTracker: this.compactTracker,
      getThreadRuntimeAccount: this.deps.getThreadRuntimeAccount,
      turnRunId: effectiveRunId,
      settledMeta: meta,
    });
    const latestBot = this.findBot(thread.botId);
    const activeTid = latestBot?.activeThreadId ?? thread.threadId;
    if (latestBot?.parentBotId) {
      await this.wakeupCoordinator.handleSubagentSettled({
        subagentThread: thread,
        outcome,
        runId: meta?.runId,
        requestId: meta?.requestId,
        summary: meta?.summary,
        userText: meta?.userText,
        createdBy: meta?.createdBy,
        startedAt: meta?.startedAt,
        finishedAt: meta?.finishedAt,
        touchedFiles: meta?.touchedFiles,
      });
    }
    await this.wakeupCoordinator.flushDeferredWakeups(activeTid, thread.botId);
    await this.sideChatService.flushDeferredHandoffs(activeTid);
  }

  flushDeferredSideChatHandoffs(threadId: string) {
    return this.sideChatService.flushDeferredHandoffs(threadId);
  }

  private async rollover(bot: BotRecord, thread: ThreadRecord, opts?: { isIdle?: boolean; canWrite?: () => boolean }) {
    const baseCanWrite = opts?.canWrite ?? this.idleCanWrite;
    const canWrite = () => {
      if (!baseCanWrite()) return false;
      const latest = this.findBot(bot.botId);
      if (!latest || latest.archived) return false;
      if (latest.projectId && isProjectArchived(this.db, latest.projectId)) return false;
      return !isProjectArchived(this.db, thread.projectId);
    };
    await performBotRollover({
      bot,
      thread,
      store: this.store,
      handoffFile: this.handoff(bot.botId, thread.threadId),
      getEntry: (eid) => this.deps.getEntry(eid),
      summarizeHandoff: this.deps.summarizeHandoff,
      dir: path.dirname(this.root),
      retireThread: (tid) => this.retireBotThread(tid),
      patchBot: (bid, vals) => this.patch(bid, vals),
      createNextThread: async (oldThreadId, turns) => {
        await this.serialBotState(bot.botId, async () => {
          await this.newThread(this.get(bot.botId), oldThreadId, turns);
        });
      },
      isIdle: opts?.isIdle,
      canWrite,
    });
  }
}
