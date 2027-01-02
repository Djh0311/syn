import { cleanupOrphanPureLaborContainers } from "./agent/pureLaborReviewStore";
import type { OfficialAccountChoice, OfficialAccountQuery, OfficialAccountRemoveInput } from "../shared/contracts/officialAccounts";
import { listOfficialAccounts, pinNewOmpThread, removeOfficialAccount, withOfficialSelection } from "./agent/officialAccounts";
import path from "node:path";
import type { z } from "zod";
import { resolveSessionAccount } from "../adapters/legacy-magpie/liveFeed";
import { configHome } from "../adapters/legacy-magpie/paths";
import {
  RouteAttribution,
  assistantHasContent,
  type AnswerQuestionRequest,
  type AnswerQuestionResponse,
  type CreateNotificationRequest,
  type ErrorEnvelope,
  type PendingApproval,
  type PendingQuestionCard,
  type QueueMessageRequest,
  type QueueMutation,
  type ResolveApprovalRequest,
  type ThreadRecord,
  type TranscriptItem,
  type WorkflowItem,
} from "../shared/protocol";
import type { TraceContext } from "../shared/contracts/trace";
import { deriveTurnCallerRole, type SynHubCallerIdentity } from "../shared/contracts/synHubAuthz";
import type { NativeVaultProvider } from "./agent/nativeAcpAuth";
import type { Entry } from "./acpEntries";
import type { RpcData } from "./acpRpc";
import { ClaudeCliRunner } from "./claudeAdapter";
import { ConversationMeta } from "./conversationMeta";
import { IndexDb, httpError, now, type ThreadPatch } from "./db";
import type { EventBus } from "./eventBus";
import { yieldToEventLoop } from "./eventLoopYield";
import type { GatewayService } from "./gateway/gatewayService";
import { effectiveThreadCwd } from "./gitWorktree";
import type { LennyAutoResume } from "./lennyAutoResume";
import { SessionRouteBindingStore } from "./sessionRouteBinding";
import type { TranscriptStore } from "./transcriptStore";
import type { SwitchThreadAccountResponse } from "../shared/contracts/threadAccountSwitch";
import {
  createQuestionCardState,
  isQuestionCardTerminal,
  stepQuestionCardState,
  toWireQuestionCardStatus,
  type QuestionCardExpireReason,
  type QuestionCardState,
} from "../shared/contracts/questionCardStateMachine";
import { findPermissionConfigOption } from "../shared/permissionTranslation";
import { transitionTurnState } from "./agent/turnStateMachine";
import {
  isAgentPermissionWithinCeiling,
  setConfigOption,
  syncPermissionMode,
  syncSessionPermissionConfig,
} from "./agent/configOptions";
import { awaitPendingAttribution } from "./agent/workspaceAttribution";
import { maybeTriggerHarnessCloseout, runHarnessToolsOnChangeBackfill } from "./harness/closeoutEvaluator";
import { isAsyncContinuationTurn } from "./agent/asyncContinuation";
import { invalidateContextUsage, type ContextUsageInvalidateReason } from "./agent/contextUsageState";
import {
  projectThreadBackgroundWait,
  syncThreadBackgroundWait,
  trackWaitForThreads,
} from "./agent/threadStatusProjector";
import { executeThreadAccountSwitch, type GatewayAccountPoolInput } from "./agent/accountSwitch";
import { answerQuestionCommand } from "./agent/agyQuestionExtractor";
import { applyCodexHomeIsolationEnv } from "./agent/codexHomeIsolation";
import { buildManagedSelectorEnv, probeEntry } from "./agent/modelCatalog";
import { projectPendingQuestionFromTranscript, projectRetryLineage, safeItem } from "./agent/replayProjector";
import {
  cancelSession,
  clearQueue,
  disposeEngine,
  memoryStats,
  reclaimIdle,
  reportFailure,
  resolveApproval,
  resolveFailureEnvelope,
  type LifecycleState,
} from "./agent/sessionLifecycle";
import { resolveThreadDisplayRouteAttribution } from "./agent/routeAttribution";
import {
  claudeRouteAttribution,
  enableAutoResumeOnEngine,
  handleIncomingRpcMessage,
  launchSession,
  mutateQueue,
  queuedMessages,
  runInternalCompact,
  runInternalFlush,
  sendMessage,
  steerMessage,
  threadSummary,
} from "./agent/turnRunner";
import {
  ACTIVE_STREAM_WINDOW_MS,
  CLEANUP_FAILED_MESSAGE,
  buildSettledMetaForTurn,
  collectTurnTouchedFiles,
  isStickyAgyEntry,
  type EngineHost,
  type InternalResult,
  type LaunchOptions,
  type ManagedModelResolver,
  type Outcome,
  type Session,
  type SessionRpc,
  type StartupContextProvider,
  type TurnIdentityListener,
  type TurnRequest,
  type TurnSettledMeta,
} from "./agent/types";

export {
  CLEANUP_FAILED_MESSAGE,
} from "./agent/types";
export {
  flattenOptionChoices,
  hasAcpPrebakedEffortModelId,
  legacySetModelFallback,
  mergeConfigOptionUpdate,
  mergeConfigOptionUpdateDetailed,
  normalizeConfigOptions,
  normalizeConfigOptionsDetailed,
  projectModelsFromConfigOptions,
  sanitizeAcpModelId,
  type NormalizedConfigOptions,
} from "./agent/configOptions";

export class AcpEngine {
  private disposed = false;
  private lifecycle: LifecycleState;
  private sessions = new Map<string, Session>();
  private failureEnvelopes = new Map<string, ErrorEnvelope>();
  private retryCleanup = new Map<string, SessionRpc | ClaudeCliRunner>();
  private probes = new Set<SessionRpc>();
  private nativeAccountLabels = new Map<NativeVaultProvider, string>();
  private approvals = new Map<string, { approval: PendingApproval; rpcId: string | number }>();
  private questions = new Map<string, PendingQuestionCard>();
  private closedQuestions = new Map<string, PendingQuestionCard>();
  private closedQuestionToolCallIds = new Map<string, Set<string>>();
  private questionStates = new Map<string, QuestionCardState>();
  private probeFlights = new Map<string, Promise<Entry | undefined>>();
  readonly routeBinding: SessionRouteBindingStore;
  private routesCompatProxy?: Partial<Record<string, z.infer<typeof RouteAttribution>>>;
  private claudeAccountLabel?: string;
  private devinAccountLabel?: string;
  private devinAccountTier?: string;
  private autoResume?: LennyAutoResume;
  private routePaths?: GatewayService["routeMetadataPaths"];
  private ownGatewayUrl?: string;
  private machineId?: string;
  private turnIdentityListener?: TurnIdentityListener;
  readonly meta: ConversationMeta;
  private envProvider?: (thread: ThreadRecord) => NodeJS.ProcessEnv;
  private mcpProvider?: (thread?: ThreadRecord) => unknown[];
  private queues = new Map<string, { req: TurnRequest; runId: string }[]>();
  private listeners = new Set<() => void>();
  private callbacks = new Set<(thread: ThreadRecord, outcome: Outcome, meta?: TurnSettledMeta) => void | Promise<void>>();
  private startCallbacks = new Set<(thread: ThreadRecord, meta?: { runId?: string; requestId?: string }) => void>();
  private lastSettledRunIds = new Map<string, string>();
  private callbacksInFlight = new Set<Promise<void>>();
  private waitHooks?: { beginWait?: (c: string | undefined, ids: readonly string[]) => (t: boolean, th: readonly ThreadRecord[]) => void; recordImmediateWaitAck?: (c: string | undefined, th: readonly ThreadRecord[]) => void };
  private readonly safeItemsKey = {};
  private readonly host: EngineHost;

  constructor(
    private db: IndexDb,
    private store: TranscriptStore,
    private bus: EventBus,
    private dir: string,
    private servers: unknown[],
    private lookup: (id: string) => Entry,
    private notify: (request: CreateNotificationRequest) => void,
    private startupContextProvider?: StartupContextProvider,
    private resolveManagedModel?: ManagedModelResolver,
    memoryOptions: { pureLaborIdleTtlMs?: number; idleTimeoutMs?: number; idleLimit?: number; sweepIntervalMs?: number } = {},
  ) {
    const positive = (value: number, fallback: number) => (Number.isFinite(value) && value >= 0 ? value : fallback);
    void cleanupOrphanPureLaborContainers(this.dir);
    const idleTimeoutMs = positive(memoryOptions.idleTimeoutMs ?? Number(process.env.SYN_AGENT_IDLE_TIMEOUT_MS ?? 1800000), 1800000);
    const idleLimit = Math.floor(positive(memoryOptions.idleLimit ?? Number(process.env.SYN_AGENT_IDLE_LIMIT ?? 3), 3));
    const sweepIntervalMs = Math.max(1, positive(memoryOptions.sweepIntervalMs ?? Number(process.env.SYN_AGENT_IDLE_SWEEP_MS ?? 60000), 60000));
    const memoryTimer = setInterval(() => {
      void reclaimIdle(this.host, this.lifecycle).catch(() => {});
    }, sweepIntervalMs);
    memoryTimer.unref();
    this.lifecycle = {
      memoryTimer,
      pureLaborIdleTtlMs: memoryOptions.pureLaborIdleTtlMs,
      idleTimeoutMs,
      idleLimit,
      hibernations: new Set<Promise<void>>(),
      hibernating: new Map<string, Promise<void>>(),
    };
    const engine = this;
    this.meta = new (class extends ConversationMeta {
      override thread(...args: Parameters<ConversationMeta["thread"]>) {
        const thread = super.thread(...args);
        const config = engine.routePaths?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
        let lastRouteAttribution = isStickyAgyEntry(thread.entryId)
          ? engine.routeBinding.resolveAgyThreadRoute(thread, config)
          : engine.routeBinding.get(thread.threadId);
        if (!lastRouteAttribution?.account) {
          if (thread.entryId === "claude") lastRouteAttribution = claudeRouteAttribution(engine.claudeAccountLabel);
          else if (thread.entryId === "codex") {
            const stateDir = engine.routePaths?.stateDir ?? path.join(dir, "account-gateway");
            lastRouteAttribution = resolveSessionAccount(config, stateDir, thread.entryId, thread.acpSessionId, thread.modelId) ?? lastRouteAttribution;
          } else {
            lastRouteAttribution = resolveThreadDisplayRouteAttribution(engine.host, thread, lastRouteAttribution);
          }
        }
        const metaState = args[1] ?? this.read();
        const autoResume = engine.autoResume?.plan(thread.threadId);
        const liveTurn = engine.sessions.get(thread.threadId)?.turn;
        const isLive = thread.status === "running" || thread.status === "waiting_approval";
        const streamingOutput = isLive
          ? Boolean(
              liveTurn &&
                !liveTurn.internal &&
                liveTurn.streamingOutput &&
                liveTurn.lastVisibleOutputAt &&
                Date.now() - liveTurn.lastVisibleOutputAt <= ACTIVE_STREAM_WINDOW_MS,
            )
          : undefined;
        const backgroundWait = projectThreadBackgroundWait(engine.host, thread, metaState, streamingOutput);
        return {
          ...thread,
          ...(lastRouteAttribution && { lastRouteAttribution }),
          ...(autoResume && { autoResume }),
          ...(engine.questions.has(thread.threadId) ? { waitingQuestion: true } : {}),
          ...(isLive ? { streamingOutput } : {}),
          backgroundWaiting: backgroundWait.waiting,
          backgroundWait,
        };
      }
    })(dir);
    this.meta.setThreadProjectResolver((tid) => {
      const row = this.db.sql.prepare("SELECT project_id FROM threads WHERE thread_id=?").get(tid) as
        | { project_id?: string }
        | undefined;
      return typeof row?.project_id === "string" ? row.project_id : undefined;
    });
    this.routeBinding = new SessionRouteBindingStore(dir);
    this.host = {
      db: this.db,
      store: this.store,
      bus: this.bus,
      dir: this.dir,
      servers: this.servers,
      meta: this.meta,
      routeBinding: this.routeBinding,
      sessions: this.sessions,
      failureEnvelopes: this.failureEnvelopes,
      retryCleanup: this.retryCleanup,
      probes: this.probes,
      approvals: this.approvals,
      questions: this.questions,
      closedQuestions: this.closedQuestions,
      closedQuestionToolCallIds: this.closedQuestionToolCallIds,
      questionStates: this.questionStates,
      queues: this.queues,
      listeners: this.listeners,
      callbacks: this.callbacks,
      startCallbacks: this.startCallbacks,
      callbacksInFlight: this.callbacksInFlight,
      isDisposed: () => this.disposed,
      lookup: (id) => this.lookup(id),
      notify: (request) => this.notify(request),
      getStartupContextProvider: () => this.startupContextProvider,
      getResolveManagedModel: () => this.resolveManagedModel,
      getEnvProvider: () => (thread) => {
        const baseEnv = this.envProvider?.(thread);
        let targetEntry: Entry;
        try {
          targetEntry = this.lookup(thread.entryId);
        } catch {
          return baseEnv ?? {};
        }
        return applyCodexHomeIsolationEnv(this.dir, thread, targetEntry, baseEnv) ?? {};
      },
      getMcpProvider: () => this.mcpProvider,
      getAutoResume: () => this.autoResume,
      setAutoResume: (ar) => { this.autoResume = ar; },
      getRoutePaths: () => this.routePaths,
      setRoutePaths: (paths) => { this.routePaths = paths; },
      getOwnGatewayUrl: () => this.ownGatewayUrl,
      setOwnGatewayUrl: (url) => { this.ownGatewayUrl = url; },
      getClaudeAccountLabel: () => this.claudeAccountLabel,
      setClaudeAccountLabel: (label) => { this.claudeAccountLabel = label; },
      getDevinAccountLabel: () => this.devinAccountLabel,
      setDevinAccountLabel: (label) => { this.devinAccountLabel = label; },
      getDevinAccountTier: () => this.devinAccountTier,
      setDevinAccountTier: (tier) => { this.devinAccountTier = tier; },
      getNativeAccountLabel: (provider) => this.nativeAccountLabels.get(provider),
      setNativeAccountLabel: (provider, label) => { if (label) this.nativeAccountLabels.set(provider, label); else this.nativeAccountLabels.delete(provider); },
      getMachineId: () => this.machineId,
      notifyTurnIdentity: async (identity, threadId, turnId, mountedManagedHubUrl) => {
        if (!this.turnIdentityListener) return true;
        const url = mountedManagedHubUrl !== undefined ? mountedManagedHubUrl : this.getMountedManagedHubUrl(threadId);
        const res = await this.turnIdentityListener(identity, threadId, turnId, url);
        return typeof res === "boolean" ? res : res && typeof res === "object" && "ok" in res ? Boolean(res.ok || res.skipped) : true;
      },
      busy: (id) => this.busy(id),
      pending: (id) => this.pending(id),
      pendingQuestion: (id) => this.pendingQuestion(id),
      setQuestion: (id, card) => this.setQuestion(id, card),
      expireQuestion: (id, reason) => this.expireQuestion(id, reason),
      rememberClosedQuestionToolCallId: (id, toolCallId) => this.rememberClosedQuestionToolCallId(id, toolCallId),
      isQuestionToolCallClosed: (id, toolCallId) => this.isQuestionToolCallClosed(id, toolCallId),
      update: (id, patch) => this.update(id, patch),
      emitThreadState: (id) => this.emitThreadState(id),
      item: (item) => this.item(item),
      receive: (id, s, m) => this.receive(id, s, m),
      launch: (thread, entry, text, fresh, opts, internal) => this.launch(thread, entry, text, fresh, opts, internal),
      cancel: (id, preserveQueue) => this.cancel(id, preserveQueue),
      resolve: (id, approvalId, answer, source) => this.resolve(id, approvalId, answer, source),
      settled: (thread, outcome, meta) => this.settled(thread, outcome, meta),
      recordSettledRunId: (tid: string, rid: string) => { this.lastSettledRunIds.set(tid, rid); },
      preflightCwd: (id) => this.preflightCwd(id),
      summary: (thread, untilItemId) => this.summary(thread, untilItemId),
    };
    // Recheck only the conversations awaiting a decision. Do not scan all histories on startup.
    for (const [id, row] of Object.entries(this.meta.read().threads)) {
      if (!row.waitingQuestion) continue;
      try { this.pendingQuestion(id); }
      catch { console.warn("问答记录暂时无法恢复，打开原对话后重试"); }
    }
  }

  memoryStats() {
    return memoryStats(this.host);
  }

  hibernateIdleSessions() {
    return reclaimIdle(this.host, this.lifecycle, true);
  }

  /** Backward-compatible mutable view backed by `SessionRouteBindingStore`. */
  get routes(): Partial<Record<string, z.infer<typeof RouteAttribution>>> {
    if (!this.routesCompatProxy) {
      const binding = this.routeBinding;
      this.routesCompatProxy = new Proxy(
        {} as Partial<Record<string, z.infer<typeof RouteAttribution>>>,
        {
          get: (_target, prop) => (typeof prop === "string" ? binding.get(prop) : undefined),
          set: (_target, prop, value) => {
            if (typeof prop === "string") {
              binding.setCompatibilityRoute(prop, value as z.infer<typeof RouteAttribution> | undefined);
            }
            return true;
          },
          deleteProperty: (_target, prop) => {
            if (typeof prop === "string") binding.delete(prop);
            return true;
          },
          has: (_target, prop) => (typeof prop === "string" ? binding.get(prop) !== undefined : false),
          ownKeys: () => Object.keys(binding.snapshot()),
          getOwnPropertyDescriptor: (_target, prop) => {
            if (typeof prop !== "string") return undefined;
            const val = binding.get(prop);
            return val === undefined ? undefined : { enumerable: true, configurable: true, writable: true, value: val };
          },
        },
      );
    }
    return this.routesCompatProxy;
  }

  enableAutoResume(gateway: GatewayService) {
    enableAutoResumeOnEngine(this.host, gateway);
  }

  cancelAutoResume(id: string) {
    this.autoResume?.cancel(id);
    this.update(id, {});
    return { ok: true };
  }

  setBotExecutionCheck(check: (botId: string) => void) {
    this.host.checkBotExecution = check;
  }

  setKernelEnvProvider(fn: (thread: ThreadRecord) => NodeJS.ProcessEnv) {
    this.envProvider = fn;
  }

  onTurnStarted(fn: (thread: ThreadRecord, meta?: { runId?: string; requestId?: string }) => void) {
    this.startCallbacks.add(fn);
    return () => this.startCallbacks.delete(fn);
  }

  onTurnSettled(fn: (thread: ThreadRecord, outcome: Outcome, meta?: TurnSettledMeta) => void | Promise<void>) {
    this.callbacks.add(fn);
    return () => this.callbacks.delete(fn);
  }

  setWaitHooks(hooks: NonNullable<AcpEngine["waitHooks"]>) { this.waitHooks = hooks; }
  getLastSettledRunId(threadId: string): string | undefined { const l = this.sessions.get(threadId); return l?.lastSettledMeta?.runId ?? l?.lastSettledRunId ?? l?.turn?.runId ?? this.lastSettledRunIds.get(threadId); }
  hasPendingAutoResume(threadId: string): boolean { return Boolean(this.autoResume?.pending(threadId)); }
  private settled(thread: ThreadRecord, outcome: Outcome, directMeta?: TurnSettledMeta) {
    const nextRunning = outcome === "ok" && this.sessions.get(thread.threadId)?.userTask;
    if (!nextRunning && !this.queues.get(thread.threadId)?.length && this.meta.read().threads[thread.threadId]?.runtime?.runStartedAt) {
      this.bus.emit({ type: "thread-runtime-updated", threadId: thread.threadId, runtime: this.meta.runtime(thread.threadId, { lastOutcome: outcome }, ["runStartedAt"]) });
    }
    const parentId = this.meta.read().threads[thread.threadId]?.parentThreadId;
    if (parentId) syncThreadBackgroundWait(this.host, parentId);
    const liveSession = this.sessions.get(thread.threadId);
    const baseMeta = directMeta ?? liveSession?.lastSettledMeta;
    const settledRunId = baseMeta?.runId ?? (!nextRunning ? liveSession?.turn?.runId : undefined) ?? liveSession?.lastSettledRunId ?? this.lastSettledRunIds.get(thread.threadId);
    if (settledRunId) this.lastSettledRunIds.set(thread.threadId, settledRunId);
    const settlementTask = (async () => {
      await awaitPendingAttribution(thread.threadId);
      runHarnessToolsOnChangeBackfill(this.host, thread, outcome, settledRunId);
      const willContinueCloseout = maybeTriggerHarnessCloseout(this, this.host, thread, outcome);
      const mergedTouched = settledRunId
        ? [...new Set([...(baseMeta?.touchedFiles ?? []), ...collectTurnTouchedFiles(this.host, thread.threadId, settledRunId)])].sort()
        : baseMeta?.touchedFiles ? [...baseMeta.touchedFiles] : undefined;
      const settleMeta: TurnSettledMeta | undefined =
        baseMeta || willContinueCloseout || settledRunId || mergedTouched !== undefined
          ? { ...(baseMeta ?? {}), ...(willContinueCloseout ? { willContinueCloseout: true } : {}), ...(settledRunId ? { runId: settledRunId } : {}), ...(mergedTouched !== undefined ? { touchedFiles: mergedTouched } : {}), outcome: baseMeta?.outcome ?? outcome }
          : undefined;
      await Promise.all([...this.callbacks].map((fn) => Promise.resolve().then(() => fn(thread, outcome, settleMeta)).catch((err) => { console.error("Turn settlement failed", err); })));
    })();
    this.callbacksInFlight.add(settlementTask);
    const cleanup = () => this.callbacksInFlight.delete(settlementTask);
    void settlementTask.then(cleanup, cleanup);
  }
  waitForThreads(ids: string[], timeoutMs = 30000, callerThreadId?: string) {
    const read = (): ThreadRecord[] => ids.map((id) => this.meta.thread(this.db.thread(id)));
    const ready = (threads: ThreadRecord[]) => threads.some((t) => ["idle", "error", "load_error"].includes(t.status));
    const threads = read();
    if (ready(threads)) { this.waitHooks?.recordImmediateWaitAck?.(callerThreadId, threads); return Promise.resolve({ timedOut: false, threads }); }
    const releaseWait = trackWaitForThreads(this.host, ids);
    const finishHook = this.waitHooks?.beginWait?.(callerThreadId, ids);
    return new Promise<{ timedOut: boolean; threads: ThreadRecord[] }>((resolve, reject) => {
      const finish = (timedOut: boolean) => {
        try {
          const current = read();
          if (!timedOut && !ready(current)) return;
          finishHook?.(timedOut, current); releaseWait(); resolve({ timedOut, threads: current });
        } catch (e) { finishHook?.(true, []); releaseWait(); reject(e); }
        clearTimeout(timer); this.listeners.delete(check);
      };
      const check = () => finish(false);
      const timer = setTimeout(() => finish(true), timeoutMs);
      this.listeners.add(check);
    });
  }

  preflightCwd(id: string) {
    const thread = this.db.thread(id);
    const state = this.meta.requireReadable();
    return effectiveThreadCwd(this.db.project(thread.projectId).cwd, state.threads[id]?.worktree);
  }

  summary(thread: ThreadRecord, untilItemId?: string) {
    return threadSummary(this.host, thread, this.items(thread.threadId), untilItemId);
  }

  sendMessage(
    id: string,
    input: QueueMessageRequest & { hidden?: boolean; canAuthorize?: boolean },
    allowQueue = false,
    interruptedTask?: string,
    trace?: TraceContext,
  ) {
    return sendMessage(this.host, id, input, allowQueue, interruptedTask, trace);
  }

  async answerQuestion(id: string, input: AnswerQuestionRequest, trace?: TraceContext): Promise<AnswerQuestionResponse> {
    // A restored session can have a saved model but no verified catalog yet.
    // Keep the card until dispatch is possible. The command rechecks the ID after the await.
    if (!this.sessions.get(id)?.sid && this.resolveManagedModel && this.pendingQuestion(id)?.toolCallId === input.toolCallId) {
      const thread = this.meta.thread(this.db.thread(id));
      if (thread.modelId) {
        const check = await this.resolveManagedModel(thread.entryId, thread.modelId, undefined, thread.effort);
        if (check.error) throw httpError(check.status ?? 409, check.error);
      }
    }
    const result = answerQuestionCommand(this.host, id, input, sendMessage, trace);
    this.rememberWaitingQuestion(id);
    return result;
  }

  queuedMessages(id: string) {
    return queuedMessages(this.host, id);
  }

  mutateQueue(id: string, mutation: QueueMutation) {
    return mutateQueue(this.host, id, mutation);
  }

  queueMessage(id: string, req: QueueMessageRequest & { canAuthorize?: boolean }, trace?: TraceContext) {
    return this.sendMessage(id, req, true, undefined, trace);
  }

  steerMessage(id: string, input: QueueMessageRequest & { canAuthorize?: boolean }, trace?: TraceContext) {
    return steerMessage(this.host, id, input, trace);
  }

  runInternalCompact(id: string) {
    return runInternalCompact(this.host, id);
  }

  runInternalFlush(id: string, prompt: string) {
    return runInternalFlush(this.host, id, prompt);
  }

  pending(id?: string) {
    return [...this.approvals.values()].map((x) => x.approval).filter((a) => !id || a.threadId === id);
  }

  pendingQuestions() {
    return [...this.questions].map(([threadId, card]) => ({ threadId, card }));
  }

  private rememberWaitingQuestion(id: string) {
    try { this.meta.markWaitingQuestion(id, this.questions.has(id)); }
    catch { console.warn("问答状态索引未更新，仍可在原对话查看"); }
  }

  pendingQuestion(id: string): PendingQuestionCard | null {
    const live = this.questions.get(id);
    if (live) return live;
    const st = this.questionStates.get(id);
    if (this.closedQuestions.has(id) || (st && isQuestionCardTerminal(st))) return null;
    if (this.meta.read().threads[id]?.waitingQuestion === false) return null;
    let status: string | undefined;
    try {
      status = this.db.thread(id).status;
    } catch {
      return null;
    }
    const projected = projectPendingQuestionFromTranscript(this.items(id), status);
    if (projected) {
      if (this.isQuestionToolCallClosed(id, projected.toolCallId)) return null;
      this.questions.set(id, projected);
      this.questionStates.set(id, createQuestionCardState(projected));
    }
    return projected;
  }

  setQuestion(id: string, card: PendingQuestionCard) {
    this.questions.set(id, card);
    this.questionStates.set(id, createQuestionCardState(card));
    this.closedQuestions.delete(id);
    this.rememberWaitingQuestion(id);
    this.bus.emit({ type: "question-card-updated", threadId: id, card });
    for (const check of this.listeners) check();
  }

  private rememberClosedQuestionToolCallId(id: string, toolCallId: string) {
    const key = toolCallId.trim();
    if (!key) return;
    let set = this.closedQuestionToolCallIds.get(id);
    if (!set) {
      set = new Set();
      this.closedQuestionToolCallIds.set(id, set);
    } else if (set.has(key)) {
      set.delete(key);
    }
    set.add(key);
    while (set.size > 200) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
    if (this.closedQuestionToolCallIds.size > 500) {
      const oldestThread = this.closedQuestionToolCallIds.keys().next().value;
      if (oldestThread !== undefined && oldestThread !== id) this.closedQuestionToolCallIds.delete(oldestThread);
    }
  }

  private isQuestionToolCallClosed(id: string, toolCallId: string): boolean {
    const key = toolCallId.trim();
    return Boolean(key && this.closedQuestionToolCallIds.get(id)?.has(key));
  }

  expireQuestion(id: string, reason: QuestionCardExpireReason = "turn_finalized") {
    if (this.disposed) return; // shutdown is not a user cancelling a decision
    const live = this.questions.get(id);
    const prevState = this.questionStates.get(id) ?? (live ? createQuestionCardState(live) : undefined);
    if (!prevState || isQuestionCardTerminal(prevState)) return;
    const step = stepQuestionCardState(prevState, { type: "EXPIRE", reason });
    if (!step.transitioned) return;
    this.questionStates.set(id, step.state);
    const expired: PendingQuestionCard = { ...step.state.card, status: toWireQuestionCardStatus(step.state) };
    this.questions.delete(id);
    this.closedQuestions.set(id, expired);
    this.rememberClosedQuestionToolCallId(id, expired.toolCallId);
    this.rememberWaitingQuestion(id);
    const turnRef = this.sessions.get(id)?.turnStateRef;
    if (turnRef?.current.phase === "waiting_question") {
      turnRef.current = transitionTurnState(turnRef.current, { type: "RESOLVE_QUESTION" });
    }
    if (this.closedQuestions.size > 500) {
      const oldest = this.closedQuestions.keys().next().value;
      if (oldest) {
        this.closedQuestions.delete(oldest);
        this.questionStates.delete(oldest);
      }
    }
    this.bus.emit({ type: "question-card-updated", threadId: id, card: expired });
    for (const check of this.listeners) check();
  }

  clearQuestionState(id: string) {
    this.questions.delete(id);
    this.closedQuestions.delete(id);
    this.closedQuestionToolCallIds.delete(id);
    this.questionStates.delete(id);
  }

  items(id: string) {
    return this.itemsWithMeta(id).items;
  }

  async itemsWithCursorAsync(id: string): Promise<{ items: TranscriptItem[]; cursor: { epoch: string; seq: number } }> {
    await this.store.readWithMetaAsync(id);
    const mapSafeAsync = async (rawItems: TranscriptItem[]) => {
      const lineage = projectRetryLineage(rawItems);
      await yieldToEventLoop();
      const out: TranscriptItem[] = [];
      let sliceStart = performance.now();
      for (let i = 0; i < lineage.length; i++) {
        if (i > 0 && (i & 7) === 0 && performance.now() - sliceStart >= 4) {
          await yieldToEventLoop();
          sliceStart = performance.now();
        }
        out.push(safeItem(lineage[i]!));
      }
      return out;
    };
    const projected = await this.store.getCachedDerivationAsync(id, this.safeItemsKey, mapSafeAsync);
    // Capture the live turn snapshot from EventBus's already-redacted-and-published stream
    // alongside `bus.seq` in the same synchronous tick so redactor holdback never duplicates text.
    const items = [...projected];
    const turn = this.sessions.get(id)?.turn;
    if (!turn?.internal) {
      if (turn?.thought.text) {
        const publishedThought = this.bus.publishedStreamText?.("thought", id, turn.thought.itemId);
        const thoughtText = publishedThought !== undefined ? publishedThought : turn.thought.text;
        if (thoughtText) items.push(safeItem({ ...turn.thought, text: thoughtText }));
      }
      if (turn && assistantHasContent(turn.assistant)) {
        const publishedAssistant = this.bus.publishedStreamText?.("assistant", id, turn.assistant.itemId);
        const assistantText = publishedAssistant !== undefined ? publishedAssistant : turn.assistant.text;
        const hasImages = Boolean(turn.assistant.contentBlocks?.some((b) => b.type === "image"));
        if (assistantText || hasImages) {
          items.push(safeItem({ ...turn.assistant, text: assistantText, status: "streaming" }));
        }
      }
    }
    const cursor = { epoch: this.bus.epoch, seq: this.bus.seq };
    return { items, cursor };
  }

  async itemsAsync(id: string) {
    return (await this.itemsWithCursorAsync(id)).items;
  }

  itemsWithMeta(id: string) {
    const rawResult = this.store.readWithMeta(id);
    const projected = this.store.getCachedDerivation(id, this.safeItemsKey, (rawItems) =>
      projectRetryLineage(rawItems).map((i) => safeItem(i)),
    );
    const items = [...projected];
    const result = { ...rawResult, items };
    const turn = this.sessions.get(id)?.turn;
    if (turn?.internal) return result;
    if (turn?.thought.text) items.push(safeItem({ ...turn.thought }));
    if (turn && assistantHasContent(turn.assistant)) items.push(safeItem({ ...turn.assistant, status: "streaming" }));
    return result;
  }

  upgradeBlockers(): string[] {
    const reasons: string[] = [];
    if ([...this.sessions].some(([id,s]) => s.turn || this.busy(id)) ||
        this.db.threads().some(t => t.status === "running" || t.status === "waiting_approval" || this.autoResume?.pending?.(t.threadId)))
      reasons.push("仍有任务在执行");
    if (this.approvals.size || this.questions.size) reasons.push("有待决定事项");
    if ([...this.queues.values()].some(q => q.length)) reasons.push("有排队消息");
    return reasons;
  }

  hasOpenSession(id: string) {
    const session = this.sessions.get(id);
    return !!session?.sid && !session.closing;
  }

  isActivelyRunning(id: string) {
    const s = this.sessions.get(id);
    return Boolean(
      s?.task ||
        (s?.turn && !isAsyncContinuationTurn(s.turn)) ||
        s?.settingConfig ||
        s?.closing ||
        this.autoResume?.isActivelyAttempting?.(id),
    );
  }

  busy(id: string) {
    return Boolean(this.isActivelyRunning(id) || this.autoResume?.pending?.(id));
  }

  // An idle supervisor may still be waiting on a child or a scheduled resume.
  // Project that state before loading the full account and routing metadata.
  isActiveForProject(thread: ThreadRecord, state: ReturnType<ConversationMeta["read"]>) {
    return thread.status === "running" || thread.status === "waiting_approval" ||
      projectThreadBackgroundWait(this.host, thread, state).waiting;
  }

  emitThreadState(id: string) {
    try {
      const thread = this.meta.thread(this.db.thread(id));
      this.bus.emit({ type: "thread-updated", thread });
    } catch (err) {
      console.warn("[AcpEngine] emitThreadState skipped:", err);
    }
  }

  invalidateContextUsage(id: string, reason: ContextUsageInvalidateReason, nextModelId?: string | null) {
    return invalidateContextUsage(this.host, id, reason, nextModelId);
  }

  update(id: string, patch: ThreadPatch, opts?: { touchActivity?: boolean }) {
    const session = this.sessions.get(id);
    if (session) session.lastActiveAt = Date.now();
    const dbPatch: ThreadPatch =
      opts?.touchActivity === true && patch.lastActivityAt === undefined
        ? { ...patch, lastActivityAt: now() }
        : patch;
    const thread = this.meta.thread(this.db.update(id, dbPatch));
    this.bus.emit({ type: "thread-updated", thread });
    if (thread.parentThreadId) syncThreadBackgroundWait(this.host, thread.parentThreadId);
    for (const check of this.listeners) check();
    return thread;
  }

  item(item: TranscriptItem) {
    const safe = safeItem(item);
    this.store.append(safe);
    this.bus.emit(safe.type === "tool_call" ? { type: "tool-call-update", item: safe } : { type: "transcript-item", item: safe });
  }

  setMcpServersProvider(provider: (thread?: ThreadRecord) => unknown[]) { this.mcpProvider = provider; }
  setMachineId(machineId: string) { this.machineId = machineId; }
  setTurnIdentityListener(fn: TurnIdentityListener | undefined) { this.turnIdentityListener = fn; }
  getMountedManagedHubUrl(threadId: string): string | null { return this.sessions.get(threadId)?.mountedManagedHubUrl ?? null; }
  getLiveRunningTurnIdentity(threadId: string): SynHubCallerIdentity | null {
    const turn = this.sessions.get(threadId)?.turn;
    return turn?.turnId && turn.turnIdentity ? turn.turnIdentity : null;
  }

  getActiveTurnIdentity(threadId: string): SynHubCallerIdentity | null {
    const active = this.sessions.get(threadId)?.turn?.turnIdentity;
    if (active) return active;
    try {
      const thread = this.meta.thread(this.db.thread(threadId));
      const parentBotId = thread.botId ? this.db.bots().find((b) => b.botId === thread.botId)?.parentBotId ?? null : null;
      return {
        role: deriveTurnCallerRole({ originKind: thread.originKind, parentThreadId: thread.parentThreadId, ...(parentBotId ? { parentBotId } : {}) }),
        projectId: thread.projectId,
        threadId: thread.threadId,
        ...(thread.botId ? { botId: thread.botId } : {}),
        ...(this.machineId ? { machineId: this.machineId } : {}),
        verifiedManagedHub: true,
      };
    } catch (err) {
      console.warn("[AcpEngine] getActiveTurnIdentity fallback failed:", threadId, err);
      return null;
    }
  }

  probe(entry: Entry, cwd: string) {
    return probeEntry(this.host, this.probeFlights, entry, cwd);
  }

  // Used via prototype.call({ dir }) in v025.a1a tests.
  private managedSelectorEnv(): NodeJS.ProcessEnv {
    return buildManagedSelectorEnv(this.dir);
  }

  resolve(id: string, approvalId: string, answer: ResolveApprovalRequest, source: "user" | "system" = "user") {
    return resolveApproval(this.host, id, approvalId, answer, source);
  }

  private receive(id: string, s: Session, m: RpcData) {
    handleIncomingRpcMessage(this.host, id, s, m);
  }

  setConfigOption(id: string, configId: string, value: string) {
    return setConfigOption(this.host, id, configId, value, resolveFailureEnvelope);
  }

  async syncPermissionMode(id: string, entry: Entry, force = false): Promise<boolean> {
    if (!force) {
      await syncPermissionMode(this.host, id, entry);
      return true;
    }
    const s = this.sessions.get(id);
    if (!s || s.closing) return true;
    const thread = this.db.thread(id);
    const mode = this.meta.thread(thread).effectivePermissionMode;
    if (s.rpc instanceof ClaudeCliRunner) {
      if (!s.turn?.restrictedWriteScope) s.rpc.permissionMode = mode;
      return Boolean(s.turn?.restrictedWriteScope) || !this.busy(id);
    }
    if (s.turn?.restrictedWriteScope) return true;
    if (!s.sid || s.settingConfig) return !this.busy(id);
    try {
      await syncSessionPermissionConfig(this.host, id, s, entry, mode);
    } catch (err) {
      console.warn("[AcpEngine] syncPermissionMode failed:", id, err);
      return false;
    }
    const permOpt = findPermissionConfigOption(s.configOptions);
    if (!permOpt) return !this.busy(id);
    return isAgentPermissionWithinCeiling(permOpt.currentValue, mode);
  }

  async enforceDowngradedPermission(id: string, entry: Entry): Promise<void> {
    const confirmed = await this.syncPermissionMode(id, entry, true);
    if (!confirmed && this.busy(id)) {
      console.warn("[AcpEngine] 运行中会话无法实时确认降权，已中止旧高权限轮次:", id);
      await this.cancel(id);
    }
  }

  launch(thread: ThreadRecord, entry: Entry, text?: string, fresh = false, opts: LaunchOptions = {}, internal?: InternalResult) {
    if (this.disposed) throw httpError(503, "Kernel shutting down");
    if (!opts.resume && this.busy(thread.threadId)) throw httpError(409, "Thread busy");
    try {
      return launchSession(this.host, this.lifecycle, this.probeFlights, thread, entry, text, fresh, opts, internal);
    } catch (error) {
      const id = thread.threadId;
      if (internal) {
        internal.error = "spawn";
        return Promise.resolve();
      }
      clearQueue(this.host, id, true);
      const allowFresh = fresh && !(isStickyAgyEntry(entry.id) && thread.acpSessionId);
      reportFailure(this.host, id, !!thread.acpSessionId && !allowFresh, error);
      if (opts.runId) {
        const row = this.db.sql.prepare("SELECT response_json FROM idempotency_requests WHERE thread_id=? AND run_id=?").get(id, opts.runId);
        if (row) {
          this.db.sql
            .prepare("UPDATE idempotency_requests SET response_json=? WHERE thread_id=? AND run_id=?")
            .run(JSON.stringify({ ...JSON.parse(String(row.response_json)), thread: this.meta.thread(this.db.thread(id)), queued: false }), id, opts.runId);
        }
      }
      if (text) this.settled(this.db.thread(id), "error", buildSettledMetaForTurn({ host: this.host, threadId: id, outcome: "error", launchOpts: opts, fallbackText: text, failure: error }));
      return Promise.resolve();
    }
  }

  cancel(id: string, preserveQueue = true) {
    return cancelSession(this.host, id, preserveQueue);
  }

  bindNewThreadAccount(thread: ThreadRecord) {
    pinNewOmpThread(this.host, thread);
  }

  listOfficialAccounts(query: OfficialAccountQuery) {
    return listOfficialAccounts(this.host, query);
  }

  setOfficialAccount({ entryId, account }: OfficialAccountChoice) {
    return withOfficialSelection(this.host, entryId, account, undefined, ({ id }) => ({ entryId, account: id }));
  }

  removeOfficialAccount(input: OfficialAccountRemoveInput) {
    return removeOfficialAccount(this.host, input);
  }

  switchThreadAccount(
    threadId: string,
    targetAccount: string,
    gatewayAccounts: GatewayAccountPoolInput,
  ): Promise<SwitchThreadAccountResponse> {
    return executeThreadAccountSwitch(this.host, threadId, targetAccount, gatewayAccounts, () => this.items(threadId));
  }

  dispose() {
    return disposeEngine(this.host, this.lifecycle, () => {
      this.disposed = true;
    });
  }
}
