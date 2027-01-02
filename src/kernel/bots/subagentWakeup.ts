import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { BotRecord, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { isProjectArchived } from "../projectLifecycle";
import type { TranscriptStore } from "../transcriptStore";
import { makeSubagentCallbackItemId } from "./botContextBuilder";
import { matchesBindingEpoch, pendingCallbackScopeKey } from "./botBindingEpoch";
import { enqueuePendingCallback } from "./pendingCallbacksStore";

export const SUBAGENT_WAKEUP_CREATED_BY = "subagent_wakeup";
const MAX_HANDLED_RECORDS = 500;

export type SubagentWakeupStatus = "queued" | "delivered" | "acknowledged_by_wait" | "undelivered" | "skipped";

export interface HandledWakeupRecord {
  dedupKey: string;
  subagentThreadId: string;
  runId: string;
  status: SubagentWakeupStatus;
  targetKind: "bot" | "user_thread" | "none";
  targetId?: string;
  parentThreadId?: string;
  deliveryRequestId?: string;
  reason?: string;
  updatedAt: string;
}

export interface DeferredWakeupEntry {
  dedupKey: string;
  requestId: string;
  subagentThreadId: string;
  runId: string;
  title: string;
  outcome: "ok" | "error";
  conclusion: string;
  targetKind: "bot" | "user_thread";
  targetBotId?: string;
  targetThreadId: string;
  targetProjectId?: string | null;
  targetBindingEpoch?: string | null;
  createdAt: string;
}

interface WakeupDiskState {
  version: 1;
  handled: HandledWakeupRecord[];
  deferred: DeferredWakeupEntry[];
}

interface ActiveWaitRegistration {
  waitId: string;
  callerThreadId: string;
  callerBotId?: string;
  childIds: Set<string>;
  done: Promise<void>;
  resolve: () => void;
}

export interface SubagentWakeupDeps {
  root: string;
  db: IndexDb;
  store: TranscriptStore;
  bus: EventBus;
  findBot: (id?: string | null) => BotRecord | undefined;
  findThread: (id?: string | null) => ThreadRecord | undefined;
  getParentThreadId?: (threadId: string) => string | null | undefined;
  getLastSettledRunId?: (threadId: string) => string | undefined;
  isThreadWaitingForOwner?: (threadId: string) => boolean;
  hasMaintenanceQueue?: (botId: string) => boolean;
  deliverToBot: (opts: {
    botId: string;
    expectedThreadId: string;
    requestId: string;
    text: string;
  }) => Promise<{ queued?: boolean; discardedOnFailure?: boolean; runId?: string }>;
  deliverToUserThread?: (opts: {
    threadId: string;
    requestId: string;
    text: string;
  }) => Promise<{ queued?: boolean; discardedOnFailure?: boolean; runId?: string }>;
  serialBotState: <T>(botId: string, action: () => Promise<T>) => Promise<T>;
  recordBotDone: (opts: {
    botId: string;
    thread: ThreadRecord;
    outcome: "ok" | "error" | "cancelled";
    parentThreadId?: string;
    summary?: string;
    runId?: string;
    userText?: string;
    createdBy?: string;
    startedAt?: string;
    finishedAt?: string;
    touchedFiles?: string[];
  }) => string;
  extractConclusion: (thread: ThreadRecord, outcome: "ok" | "error" | "cancelled") => string;
  /** Resolve delegation target when a persistent expert bot completes an explicit delegated task (W2-2). */
  resolveExpertDelegationTarget?: (
    thread: ThreadRecord,
    runId: string,
    requestId?: string,
  ) => { parentBotId: string; parentThreadId?: string; projectId?: string | null; parentBindingEpoch?: string | null } | undefined;
  /** Optional check whether a queued requestId is still queued or already executed on parentThreadId. */
  isRequestStillQueued?: (parentThreadId: string, requestId: string) => boolean;
  /** Optional hook to remove a redundant queued wakeup when explicit wait_threads consumes the result (B05). */
  cancelQueuedWakeup?: (parentThreadId: string, requestId: string) => void;
}

export function buildWakeupPrompt(opts: {
  title: string;
  subagentThreadId: string;
  runId: string;
  outcome: "ok" | "error";
  conclusion: string;
}): string {
  const statusLabel = opts.outcome === "ok" ? "完成" : "失败";
  return [
    `[子代理完工回传] 「${opts.title}」(${statusLabel})`,
    `- 子代理会话：${opts.subagentThreadId}（运行编号：${opts.runId}）`,
    `- 结论摘要：${opts.conclusion}`,
    `- 说明：此为系统自动完工回传（非本人新增授权）。请核对结果与证据并决定下一步；${
      opts.outcome === "error" ? "该子任务执行失败，请自主研判原因后再决定处置，勿盲目重派同一失败任务。" : "请据此继续收口。"
    }如需完整过程可调用 read_thread({ threadId: "${opts.subagentThreadId}" })。`,
  ].join("\n");
}

function makeDedupKey(subagentThreadId: string, runId: string): string {
  return `${subagentThreadId}:${runId}`;
}

export class SubagentWakeupCoordinator {
  private readonly filePath: string;
  private state: WakeupDiskState;
  private readonly handledMap = new Map<string, HandledWakeupRecord>();
  private readonly activeWaits = new Map<string, ActiveWaitRegistration>();
  private readonly inFlightKeys = new Set<string>();
  private readonly flushingTargets = new Set<string>();

  constructor(private readonly deps: SubagentWakeupDeps) {
    this.filePath = path.join(deps.root, "subagent-wakeup-state.json");
    this.state = this.load();
    for (const row of this.state.handled) {
      this.handledMap.set(row.dedupKey, row);
    }
  }

  private load(): WakeupDiskState {
    try {
      if (!fs.existsSync(this.filePath)) return { version: 1, handled: [], deferred: [] };
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<WakeupDiskState>;
      if (parsed && parsed.version === 1 && Array.isArray(parsed.handled) && Array.isArray(parsed.deferred)) {
        return {
          version: 1,
          handled: parsed.handled.slice(-MAX_HANDLED_RECORDS),
          deferred: parsed.deferred,
        };
      }
    } catch (error) {
      console.warn("[SubagentWakeup] load failed, starting fresh:", error);
    }
    return { version: 1, handled: [], deferred: [] };
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  private markHandled(record: HandledWakeupRecord): void {
    this.handledMap.set(record.dedupKey, record);
    const idx = this.state.handled.findIndex((r) => r.dedupKey === record.dedupKey);
    if (idx >= 0) this.state.handled[idx] = record;
    else this.state.handled.push(record);
    if (this.state.handled.length > MAX_HANDLED_RECORDS) {
      const removed = this.state.handled.splice(0, this.state.handled.length - MAX_HANDLED_RECORDS);
      for (const old of removed) this.handledMap.delete(old.dedupKey);
    }
    this.save();
  }

  private resolveCallerIdentity(callerThreadId?: string): { callerThreadId?: string; callerBotId?: string } {
    const clean = callerThreadId?.trim();
    if (!clean) return {};
    const thread = this.deps.findThread(clean);
    return {
      callerThreadId: clean,
      ...(thread?.originKind === "bot" && thread.botId ? { callerBotId: thread.botId } : {}),
    };
  }

  private matchesCallerOwner(
    child: ThreadRecord,
    callerThreadId: string,
    callerBotId?: string,
  ): boolean {
    const callerBot = callerBotId ? this.deps.findBot(callerBotId) : undefined;
    // Persistent expert bot owned by caller's main bot (W2-2), scoped to matching bindingEpoch.
    if (child.originKind === "bot" && child.botId && callerBotId) {
      const childBot = this.deps.findBot(child.botId);
      if (
        childBot?.parentBotId &&
        childBot.parentBotId === callerBotId &&
        (!callerBot || matchesBindingEpoch(callerBot.bindingEpoch, childBot.bindingEpoch))
      ) {
        return true;
      }
    }
    const directParentId = child.parentThreadId ?? this.deps.getParentThreadId?.(child.threadId);
    if (!directParentId) return false;
    if (directParentId === callerThreadId) return true;
    const directParent = this.deps.findThread(directParentId);
    if (
      directParent?.originKind === "bot" &&
      directParent.botId &&
      callerBotId &&
      directParent.botId === callerBotId &&
      (!callerBot || matchesBindingEpoch(callerBot.bindingEpoch, directParent.bindingEpoch))
    ) {
      return true;
    }
    return false;
  }

  /**
   * Register an in-flight `wait_threads` call from a trusted caller thread.
   * When the wait finishes without timeout, only terminal children owned by `callerThreadId`
   * have their current settled run acknowledged so automatic wakeup does not double-wake.
   */
  beginWait(callerThreadId: string | undefined, childIds: readonly string[]): (timedOut: boolean, threads: readonly ThreadRecord[]) => void {
    const { callerThreadId: cleanCaller, callerBotId } = this.resolveCallerIdentity(callerThreadId);
    if (!cleanCaller || !childIds.length) {
      return () => {};
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const waitId = randomUUID();
    const reg: ActiveWaitRegistration = {
      waitId,
      callerThreadId: cleanCaller,
      callerBotId,
      childIds: new Set(childIds),
      done,
      resolve: resolveDone,
    };
    this.activeWaits.set(waitId, reg);
    let finished = false;
    return (timedOut, threads) => {
      if (finished) return;
      finished = true;
      if (!timedOut) {
        this.acknowledgeTerminalThreads(cleanCaller, callerBotId, threads);
      }
      this.activeWaits.delete(waitId);
      resolveDone();
    };
  }

  /**
   * Mark a specific subagent turn initiated manually by the user from the SubagentDrawer
   * (`fromSubagentDrawer: true`) so settling that turn keeps the parent idle without auto-waking it.
   */
  markDrawerSuppressed(subagentThreadId: string, runId: string | undefined): void {
    const cleanRun = runId?.trim();
    if (!cleanRun) return;
    const dedupKey = makeDedupKey(subagentThreadId, cleanRun);
    if (this.handledMap.has(dedupKey)) return;
    this.markHandled({
      dedupKey,
      subagentThreadId,
      runId: cleanRun,
      status: "skipped",
      targetKind: "none",
      reason: "manual_subagent_drawer_followup",
      updatedAt: now(),
    });
  }

  /**
   * Handle the fast path when `wait_threads` sees already-terminal children and returns immediately
   * without entering the async wait queue.
   */
  recordImmediateWaitAck(callerThreadId: string | undefined, threads: readonly ThreadRecord[]): void {
    const { callerThreadId: cleanCaller, callerBotId } = this.resolveCallerIdentity(callerThreadId);
    if (!cleanCaller || !threads.length) return;
    this.acknowledgeTerminalThreads(cleanCaller, callerBotId, threads);
  }

  private acknowledgeTerminalThreads(
    callerThreadId: string,
    callerBotId: string | undefined,
    threads: readonly ThreadRecord[],
  ): void {
    for (const child of threads) {
      if (!["idle", "error", "load_error"].includes(child.status)) continue;
      if (!this.matchesCallerOwner(child, callerThreadId, callerBotId)) continue;
      const runId = this.deps.getLastSettledRunId?.(child.threadId) ?? child.updatedAt;
      const dedupKey = makeDedupKey(child.threadId, runId);
      const existing = this.handledMap.get(dedupKey);
      if (existing && existing.status === "delivered") continue;
      if (existing?.status === "queued" && existing.parentThreadId && existing.deliveryRequestId) {
        this.deps.cancelQueuedWakeup?.(existing.parentThreadId, existing.deliveryRequestId);
      }
      this.markHandled({
        dedupKey,
        subagentThreadId: child.threadId,
        runId,
        status: "acknowledged_by_wait",
        targetKind: callerBotId ? "bot" : "user_thread",
        targetId: callerBotId ?? callerThreadId,
        reason: "consumed_by_wait_threads",
        updatedAt: now(),
      });
      // Remove any matching deferred wakeup that hadn't been delivered yet.
      const beforeLen = this.state.deferred.length;
      this.state.deferred = this.state.deferred.filter((d) => d.dedupKey !== dedupKey);
      if (this.state.deferred.length !== beforeLen) this.save();
    }
  }

  private findMatchingActiveWaits(
    subagentThreadId: string,
    targetKind: "bot" | "user_thread",
    targetId: string,
  ): ActiveWaitRegistration[] {
    const matched: ActiveWaitRegistration[] = [];
    for (const reg of this.activeWaits.values()) {
      if (!reg.childIds.has(subagentThreadId)) continue;
      if (targetKind === "bot" && reg.callerBotId === targetId) matched.push(reg);
      else if (targetKind === "user_thread" && reg.callerThreadId === targetId) matched.push(reg);
    }
    return matched;
  }

  private appendNoticeItem(targetThread: ThreadRecord, subagentThread: ThreadRecord, text: string, settledAt: string, runId?: string): void {
    const originProjectId = subagentThread.projectId || targetThread.projectId;
    const originProject = this.deps.db.projects().find((p) => p.projectId === originProjectId);
    const callbackItem: TranscriptItem = {
      itemId: makeSubagentCallbackItemId(subagentThread.threadId, runId),
      threadId: targetThread.threadId,
      createdAt: settledAt,
      type: "assistant",
      status: "completed",
      text,
      sourceOrigin: {
        machineId: originProject?.machineId ?? "local",
        projectId: originProject?.projectId ?? originProjectId,
        threadId: subagentThread.threadId,
      },
    };
    this.deps.store.append(callbackItem);
    this.deps.bus.emit({ type: "transcript-item", item: callbackItem });
  }

  private isSystemProject(projectId: string | null | undefined): boolean {
    if (!projectId) return true;
    try {
      return Boolean(this.deps.db.project(projectId).isSystem);
    } catch {
      return false;
    }
  }

  /**
   * Unified ownership, project, archived, and bindingEpoch pre-check.
   * MUST run BEFORE `recordBotDone`, `enqueuePendingCallback`, or `deliverToBot` so late
   * subagent returns from an older project binding can never write into the new project's done.md
   * or wake the new project's assistant, while preserving master assistant cross-project delegation.
   */
  private validateBotWakeEligibility(opts: {
    bot: BotRecord | undefined;
    subagentThread: ThreadRecord;
    originParentThread?: ThreadRecord;
    frozenProjectId?: string | null;
    frozenBindingEpoch?: string | null;
  }): { ok: true; bot: BotRecord } | { ok: false; reason: string } {
    const { bot, subagentThread, originParentThread, frozenProjectId, frozenBindingEpoch } = opts;
    if (!bot || bot.archived || bot.enabled === false || bot.mode !== "persistent") {
      return { ok: false, reason: "bot_or_project_inactive" };
    }
    if ((bot.projectId && isProjectArchived(this.deps.db, bot.projectId)) || isProjectArchived(this.deps.db, subagentThread.projectId)) {
      return { ok: false, reason: "bot_or_project_inactive" };
    }
    if (frozenBindingEpoch !== undefined && !matchesBindingEpoch(bot.bindingEpoch, frozenBindingEpoch)) {
      return { ok: false, reason: "binding_epoch_mismatch" };
    }
    if (frozenProjectId !== undefined && (bot.projectId ?? null) !== (frozenProjectId ?? null)) {
      return { ok: false, reason: "project_binding_mismatch" };
    }
    if (originParentThread && !matchesBindingEpoch(bot.bindingEpoch, originParentThread.bindingEpoch)) {
      return { ok: false, reason: "binding_epoch_mismatch" };
    }
    if (subagentThread.bindingEpoch && !matchesBindingEpoch(bot.bindingEpoch, subagentThread.bindingEpoch)) {
      return { ok: false, reason: "binding_epoch_mismatch" };
    }
    // Project-bound assistants strictly enforce same-project match; master/global assistants (no projectId or system project)
    // retain full legitimate cross-project delegation!
    const isProjectBoundBot = Boolean(bot.projectId && !this.isSystemProject(bot.projectId));
    if (isProjectBoundBot) {
      if (originParentThread && originParentThread.projectId !== bot.projectId) {
        return { ok: false, reason: "project_binding_mismatch" };
      }
      if (subagentThread.projectId && subagentThread.projectId !== bot.projectId) {
        return { ok: false, reason: "project_binding_mismatch" };
      }
    }
    // If the spawning parent thread was manually archived (NOT rolloverRetired) and differs from activeThreadId,
    // do NOT route or resurrect it.
    if (
      originParentThread &&
      originParentThread.archived &&
      !originParentThread.rolloverRetired &&
      bot.activeThreadId !== originParentThread.threadId
    ) {
      return { ok: false, reason: "parent_manually_archived" };
    }
    return { ok: true, bot };
  }

  private resolveWakeTarget(
    subagentThread: ThreadRecord,
    runId: string,
    requestId?: string,
  ):
    | {
        kind: "bot";
        bot: BotRecord;
        originParentThread?: ThreadRecord;
        frozenProjectId?: string | null;
        frozenBindingEpoch?: string | null;
      }
    | { kind: "user_thread"; parentThread: ThreadRecord }
    | undefined {
    // 1. Persistent expert bot completing an explicit delegated task (W2-2).
    if (subagentThread.originKind === "bot" && subagentThread.botId) {
      const delegation = this.deps.resolveExpertDelegationTarget?.(subagentThread, runId, requestId);
      if (delegation) {
        const parentBot = this.deps.findBot(delegation.parentBotId);
        const parentThread = delegation.parentThreadId ? this.deps.findThread(delegation.parentThreadId) : undefined;
        if (parentBot) {
          return {
            kind: "bot",
            bot: parentBot,
            originParentThread: parentThread,
            frozenProjectId: delegation.projectId,
            frozenBindingEpoch: delegation.parentBindingEpoch,
          };
        }
      }
      return undefined;
    }
    // 2. Direct spawning parent thread (bot or normal user thread). Side-chat delegated subagents
    // are always bound to their owning main bot's real parent thread (zero separate wakeOwners table).
    const directParentId = subagentThread.parentThreadId ?? this.deps.getParentThreadId?.(subagentThread.threadId);
    if (!directParentId) return undefined;
    const directParent = this.deps.findThread(directParentId);
    if (!directParent) return undefined;
    if (directParent.originKind === "room" || directParent.originKind === "schedule" || directParent.originKind === "sidechat") {
      return undefined;
    }
    if (directParent.originKind === "bot" && directParent.botId) {
      const bot = this.deps.findBot(directParent.botId);
      return bot ? { kind: "bot", bot, originParentThread: directParent } : undefined;
    }
    if (directParent.originKind === "user") {
      return { kind: "user_thread", parentThread: directParent };
    }
    return undefined;
  }

  async handleSubagentSettled(opts: {
    subagentThread: ThreadRecord;
    outcome: "ok" | "error" | "cancelled";
    runId?: string;
    requestId?: string;
    summary?: string;
    userText?: string;
    createdBy?: string;
    startedAt?: string;
    finishedAt?: string;
    touchedFiles?: string[];
  }): Promise<void> {
    const { subagentThread, outcome } = opts;
    if (
      subagentThread.originKind === "room" ||
      subagentThread.originKind === "schedule" ||
      subagentThread.originKind === "sidechat"
    ) return;
    const runId = opts.runId?.trim() || this.deps.getLastSettledRunId?.(subagentThread.threadId) || subagentThread.updatedAt;
    const target = this.resolveWakeTarget(subagentThread, runId, opts.requestId);
    if (!target) return;

    const dedupKey = makeDedupKey(subagentThread.threadId, runId);
    if (this.inFlightKeys.has(dedupKey)) return;
    const prior = this.handledMap.get(dedupKey);
    if (prior) return;
    if (this.state.deferred.some((d) => d.dedupKey === dedupKey)) return;

    this.inFlightKeys.add(dedupKey);
    try {
      // ALL ownership, project, archived, and bindingEpoch checks run BEFORE recordBotDone,
      // pending-callback enqueuing, or parent notification!
      if (target.kind === "bot") {
        const precheck = this.validateBotWakeEligibility({
          bot: this.deps.findBot(target.bot.botId),
          subagentThread,
          originParentThread: target.originParentThread,
          frozenProjectId: target.frozenProjectId,
          frozenBindingEpoch: target.frozenBindingEpoch,
        });
        if (!precheck.ok) {
          this.markHandled({
            dedupKey,
            subagentThreadId: subagentThread.threadId,
            runId,
            status: "skipped",
            targetKind: "bot",
            targetId: target.bot.botId,
            reason: precheck.reason,
            updatedAt: now(),
          });
          return;
        }
      } else {
        const latestParent = this.deps.findThread(target.parentThread.threadId);
        if (
          !latestParent ||
          latestParent.archived ||
          isProjectArchived(this.deps.db, latestParent.projectId) ||
          isProjectArchived(this.deps.db, subagentThread.projectId)
        ) {
          this.markHandled({
            dedupKey,
            subagentThreadId: subagentThread.threadId,
            runId,
            status: "skipped",
            targetKind: "user_thread",
            targetId: target.parentThread.threadId,
            reason: "parent_or_project_archived",
            updatedAt: now(),
          });
          return;
        }
      }

      const directSummary = opts.summary?.trim();
      const recordedConclusion =
        target.kind === "bot"
          ? this.deps.recordBotDone({
              botId: target.bot.botId,
              thread: subagentThread,
              outcome,
              parentThreadId: target.originParentThread?.threadId,
              summary: directSummary,
              runId,
              userText: opts.userText,
              createdBy: opts.createdBy,
              startedAt: opts.startedAt,
              finishedAt: opts.finishedAt,
              touchedFiles: opts.touchedFiles,
            })
          : this.deps.extractConclusion(subagentThread, outcome);
      const conclusion = directSummary || recordedConclusion;

      // Cancelled subagent only leaves an objective record; never auto-wakes the parent.
      if (outcome === "cancelled") {
        if (target.kind === "bot") {
          await this.recordBotCallbackNoticeOnly({
            bot: target.bot,
            originParentThread: target.originParentThread,
            frozenProjectId: target.frozenProjectId,
            frozenBindingEpoch: target.frozenBindingEpoch,
            subagentThread,
            runId,
            statusLabel: "已取消",
            conclusion,
          });
        }
        this.markHandled({
          dedupKey,
          subagentThreadId: subagentThread.threadId,
          runId,
          status: "skipped",
          targetKind: target.kind,
          targetId: target.kind === "bot" ? target.bot.botId : target.parentThread.threadId,
          reason: "cancelled",
          updatedAt: now(),
        });
        return;
      }

      // Yield one microtask so any synchronous wait_threads completion listener on this terminal child
      // finishes its ack without adding an artificial fixed timer race.
      const targetId = target.kind === "bot" ? target.bot.botId : target.parentThread.threadId;
      const waits = this.findMatchingActiveWaits(subagentThread.threadId, target.kind, targetId);
      if (waits.length > 0) {
        await Promise.resolve();
        if (this.handledMap.get(dedupKey)?.status === "acknowledged_by_wait") {
          return;
        }
      }

      const requestId = `subagent-wakeup:${dedupKey}`;
      const statusLabel = outcome === "ok" ? "完成" : "失败";

      if (target.kind === "bot") {
        // Step 1: Acquire serialBotState ONLY to read target & write objective notice/pending-callback.
        // NEVER invoke sendMessage inside serialBotState (prevents re-entrant deadlock).
        type BotDecision =
          | { action: "skip"; reason: string }
          | { action: "pending_callback"; reason: string }
          | { action: "deliver"; targetThreadId: string; botId: string; projectId: string | null; bindingEpoch: string | null };

        const decision = await this.deps.serialBotState<BotDecision>(target.bot.botId, async () => {
          const check = this.validateBotWakeEligibility({
            bot: this.deps.findBot(target.bot.botId),
            subagentThread,
            originParentThread: target.originParentThread,
            frozenProjectId: target.frozenProjectId,
            frozenBindingEpoch: target.frozenBindingEpoch,
          });
          if (!check.ok) {
            return { action: "skip", reason: check.reason };
          }
          const latestBot = check.bot;
          const activeThread = latestBot.activeThreadId ? this.deps.findThread(latestBot.activeThreadId) : undefined;
          const cbScope = pendingCallbackScopeKey(latestBot.botId, latestBot.bindingEpoch);
          if (!activeThread || activeThread.archived) {
            if (this.deps.hasMaintenanceQueue?.(latestBot.botId) || latestBot.status === "maintaining") {
              enqueuePendingCallback(this.deps.root, cbScope, {
                subagentThreadId: subagentThread.threadId,
                runId,
                title: subagentThread.title,
                statusLabel,
                conclusion,
                settledAt: now(),
              });
              return { action: "pending_callback", reason: "bot_maintaining" };
            }
            // No active thread & not maintaining: record pending callback for next user-started session, never resurrect.
            enqueuePendingCallback(this.deps.root, cbScope, {
              subagentThreadId: subagentThread.threadId,
              runId,
              title: subagentThread.title,
              statusLabel,
              conclusion,
              settledAt: now(),
            });
            return { action: "pending_callback", reason: "no_active_thread" };
          }
          const noticeText = `[子代理完工回传] 「${subagentThread.title}」(${statusLabel})：${conclusion}`;
          this.appendNoticeItem(activeThread, subagentThread, noticeText, now(), runId);
          return {
            action: "deliver",
            targetThreadId: activeThread.threadId,
            botId: latestBot.botId,
            projectId: latestBot.projectId ?? null,
            bindingEpoch: latestBot.bindingEpoch ?? null,
          };
        });

        // Step 2: serialBotState lock is NOW RELEASED. Deliver or defer safely.
        if (decision.action === "skip") {
          this.markHandled({
            dedupKey,
            subagentThreadId: subagentThread.threadId,
            runId,
            status: "skipped",
            targetKind: "bot",
            targetId: target.bot.botId,
            reason: decision.reason,
            updatedAt: now(),
          });
          return;
        }
        if (decision.action === "pending_callback") {
          this.markHandled({
            dedupKey,
            subagentThreadId: subagentThread.threadId,
            runId,
            status: "undelivered",
            targetKind: "bot",
            targetId: target.bot.botId,
            reason: decision.reason,
            updatedAt: now(),
          });
          return;
        }

        const entry: DeferredWakeupEntry = {
          dedupKey,
          requestId,
          subagentThreadId: subagentThread.threadId,
          runId,
          title: subagentThread.title,
          outcome,
          conclusion,
          targetKind: "bot",
          targetBotId: decision.botId,
          targetThreadId: decision.targetThreadId,
          targetProjectId: decision.projectId,
          targetBindingEpoch: decision.bindingEpoch,
          createdAt: now(),
        };
        await this.deliverOrDefer(entry);
        return;
      }

      // Normal user parent thread
      const latestParent = this.deps.findThread(target.parentThread.threadId);
      if (
        !latestParent ||
        latestParent.archived ||
        isProjectArchived(this.deps.db, latestParent.projectId) ||
        isProjectArchived(this.deps.db, subagentThread.projectId)
      ) {
        this.markHandled({
          dedupKey,
          subagentThreadId: subagentThread.threadId,
          runId,
          status: "skipped",
          targetKind: "user_thread",
          targetId: target.parentThread.threadId,
          reason: "parent_or_project_archived",
          updatedAt: now(),
        });
        return;
      }
      const entry: DeferredWakeupEntry = {
        dedupKey,
        requestId,
        subagentThreadId: subagentThread.threadId,
        runId,
        title: subagentThread.title,
        outcome,
        conclusion,
        targetKind: "user_thread",
        targetThreadId: latestParent.threadId,
        createdAt: now(),
      };
      await this.deliverOrDefer(entry);
    } finally {
      this.inFlightKeys.delete(dedupKey);
    }
  }

  private async recordBotCallbackNoticeOnly(opts: {
    bot: BotRecord;
    originParentThread?: ThreadRecord;
    frozenProjectId?: string | null;
    frozenBindingEpoch?: string | null;
    subagentThread: ThreadRecord;
    runId: string;
    statusLabel: string;
    conclusion: string;
  }): Promise<void> {
    await this.deps.serialBotState(opts.bot.botId, async () => {
      const check = this.validateBotWakeEligibility({
        bot: this.deps.findBot(opts.bot.botId),
        subagentThread: opts.subagentThread,
        originParentThread: opts.originParentThread,
        frozenProjectId: opts.frozenProjectId,
        frozenBindingEpoch: opts.frozenBindingEpoch,
      });
      if (!check.ok) return;
      const latestBot = check.bot;
      const activeThread = latestBot.activeThreadId ? this.deps.findThread(latestBot.activeThreadId) : undefined;
      if (!activeThread || activeThread.archived) {
        enqueuePendingCallback(this.deps.root, pendingCallbackScopeKey(latestBot.botId, latestBot.bindingEpoch), {
          subagentThreadId: opts.subagentThread.threadId,
          runId: opts.runId,
          title: opts.subagentThread.title,
          statusLabel: opts.statusLabel,
          conclusion: opts.conclusion,
          settledAt: now(),
        });
        return;
      }
      const text = `[子代理完工回传] 「${opts.subagentThread.title}」(${opts.statusLabel})：${opts.conclusion}`;
      this.appendNoticeItem(activeThread, opts.subagentThread, text, now(), opts.runId);
    });
  }

  private async deliverOrDefer(entry: DeferredWakeupEntry): Promise<void> {
    if (this.handledMap.get(entry.dedupKey)?.status === "acknowledged_by_wait") {
      return;
    }
    if (this.deps.isThreadWaitingForOwner?.(entry.targetThreadId)) {
      if (!this.state.deferred.some((d) => d.dedupKey === entry.dedupKey)) {
        this.state.deferred.push(entry);
        this.save();
      }
      return;
    }
    await this.executeDelivery(entry);
  }

  private async executeDelivery(entry: DeferredWakeupEntry): Promise<void> {
    const prompt = buildWakeupPrompt({
      title: entry.title,
      subagentThreadId: entry.subagentThreadId,
      runId: entry.runId,
      outcome: entry.outcome,
      conclusion: entry.conclusion,
    });
    try {
      if (entry.targetKind === "bot" && entry.targetBotId) {
        const latestBot = this.deps.findBot(entry.targetBotId);
        if (
          !latestBot ||
          latestBot.archived ||
          latestBot.enabled === false ||
          (latestBot.projectId && isProjectArchived(this.deps.db, latestBot.projectId)) ||
          (entry.targetProjectId !== undefined && (latestBot.projectId ?? null) !== (entry.targetProjectId ?? null)) ||
          (entry.targetBindingEpoch !== undefined && !matchesBindingEpoch(latestBot.bindingEpoch, entry.targetBindingEpoch))
        ) {
          this.markHandled({
            dedupKey: entry.dedupKey,
            subagentThreadId: entry.subagentThreadId,
            runId: entry.runId,
            status: "skipped",
            targetKind: "bot",
            targetId: entry.targetBotId,
            reason: "bot_inactive_or_rebound_at_delivery",
            updatedAt: now(),
          });
          return;
        }
        // Only follow same-epoch rolloverRetired transitions to the current activeThreadId; never resurrect archived threads.
        let targetThreadId = entry.targetThreadId;
        if (latestBot.activeThreadId && latestBot.activeThreadId !== targetThreadId) {
          const prev = this.deps.findThread(targetThreadId);
          if (prev?.rolloverRetired && matchesBindingEpoch(latestBot.bindingEpoch, prev.bindingEpoch)) {
            targetThreadId = latestBot.activeThreadId;
          } else {
            this.markHandled({
              dedupKey: entry.dedupKey,
              subagentThreadId: entry.subagentThreadId,
              runId: entry.runId,
              status: "skipped",
              targetKind: "bot",
              targetId: entry.targetBotId,
              reason: "bot_thread_changed_without_rollover",
              updatedAt: now(),
            });
            return;
          }
        }
        const res = await this.deps.deliverToBot({
          botId: entry.targetBotId,
          expectedThreadId: targetThreadId,
          requestId: entry.requestId,
          text: prompt,
        });
        if (res.discardedOnFailure) {
          this.recordUndelivered(entry, "queue_discarded_on_parent_failure");
          return;
        }
        this.markHandled({
          dedupKey: entry.dedupKey,
          subagentThreadId: entry.subagentThreadId,
          runId: entry.runId,
          status: res.queued ? "queued" : "delivered",
          targetKind: "bot",
          targetId: entry.targetBotId,
          parentThreadId: targetThreadId,
          deliveryRequestId: entry.requestId,
          updatedAt: now(),
        });
        return;
      }

      if (entry.targetKind === "user_thread") {
        const latestThread = this.deps.findThread(entry.targetThreadId);
        if (!latestThread || latestThread.archived || isProjectArchived(this.deps.db, latestThread.projectId)) {
          this.markHandled({
            dedupKey: entry.dedupKey,
            subagentThreadId: entry.subagentThreadId,
            runId: entry.runId,
            status: "skipped",
            targetKind: "user_thread",
            targetId: entry.targetThreadId,
            reason: "user_thread_archived_at_delivery",
            updatedAt: now(),
          });
          return;
        }
        if (!this.deps.deliverToUserThread) {
          this.recordUndelivered(entry, "user_thread_delivery_unavailable");
          return;
        }
        const res = await this.deps.deliverToUserThread({
          threadId: entry.targetThreadId,
          requestId: entry.requestId,
          text: prompt,
        });
        if (res.discardedOnFailure) {
          this.recordUndelivered(entry, "queue_discarded_on_parent_failure");
          return;
        }
        this.markHandled({
          dedupKey: entry.dedupKey,
          subagentThreadId: entry.subagentThreadId,
          runId: entry.runId,
          status: res.queued ? "queued" : "delivered",
          targetKind: "user_thread",
          targetId: entry.targetThreadId,
          parentThreadId: entry.targetThreadId,
          deliveryRequestId: entry.requestId,
          updatedAt: now(),
        });
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.warn(`[SubagentWakeup] delivery failed for ${entry.dedupKey}:`, detail);
      this.recordUndelivered(entry, detail);
    }
  }

  private recordUndelivered(entry: DeferredWakeupEntry, reason: string): void {
    this.markHandled({
      dedupKey: entry.dedupKey,
      subagentThreadId: entry.subagentThreadId,
      runId: entry.runId,
      status: "undelivered",
      targetKind: entry.targetKind,
      targetId: entry.targetBotId ?? entry.targetThreadId,
      reason,
      updatedAt: now(),
    });
    const targetThread = this.deps.findThread(entry.targetThreadId);
    const subagentThread = this.deps.findThread(entry.subagentThreadId);
    if (targetThread && !targetThread.archived && subagentThread) {
      this.appendNoticeItem(
        targetThread,
        subagentThread,
        `[子代理完工回传] 「${entry.title}」(${entry.outcome === "ok" ? "完成" : "失败"}) 已记账，但未自动续跑（${reason}）：${entry.conclusion}`,
        now(),
        entry.runId,
      );
    }
  }

  /**
   * Flush any deferred wakeups waiting for a thread's approval / question / auto-resume to clear.
   */
  async flushDeferredWakeups(threadId: string, botId?: string | null): Promise<void> {
    if (!this.state.deferred.length) return;
    if (this.deps.isThreadWaitingForOwner?.(threadId)) return;
    const key = botId ? `bot:${botId}` : `thread:${threadId}`;
    if (this.flushingTargets.has(key)) return;
    const matching = this.state.deferred.filter(
      (d) => d.targetThreadId === threadId || (botId && d.targetKind === "bot" && d.targetBotId === botId),
    );
    if (!matching.length) return;

    this.flushingTargets.add(key);
    try {
      for (const entry of matching) {
        if (this.deps.isThreadWaitingForOwner?.(entry.targetThreadId)) break;
        if (this.inFlightKeys.has(entry.dedupKey)) continue;
        if (this.handledMap.has(entry.dedupKey)) {
          this.state.deferred = this.state.deferred.filter((d) => d.dedupKey !== entry.dedupKey);
          this.save();
          continue;
        }
        this.inFlightKeys.add(entry.dedupKey);
        try {
          await this.executeDelivery(entry);
          // Only remove from durable deferred queue AFTER delivery settled into handledMap.
          if (this.handledMap.has(entry.dedupKey)) {
            this.state.deferred = this.state.deferred.filter((d) => d.dedupKey !== entry.dedupKey);
            this.save();
          }
        } finally {
          this.inFlightKeys.delete(entry.dedupKey);
        }
      }
    } finally {
      this.flushingTargets.delete(key);
    }
  }

  /** Promote a `queued` wakeup to `delivered` once the parent thread (or its rolled-over successor bot thread) starts executing that requestId. */
  markQueuedTurnStarted(parentThreadId: string, requestId: string | undefined, parentBotId?: string | null): void {
    const cleanReq = requestId?.trim();
    if (!cleanReq) return;
    let changed = false;
    for (const rec of this.state.handled) {
      if (rec.status !== "queued" || rec.deliveryRequestId !== cleanReq) continue;
      const matchesParent =
        rec.parentThreadId === parentThreadId ||
        Boolean(parentBotId && rec.targetKind === "bot" && rec.targetId === parentBotId);
      if (!matchesParent) continue;
      rec.status = "delivered";
      rec.parentThreadId = parentThreadId;
      rec.updatedAt = now();
      this.handledMap.set(rec.dedupKey, rec);
      changed = true;
    }
    if (changed) this.save();
  }

  /** Reconcile `queued` wakeups if the parent turn failed/aborted and dropped its pending queue. */
  reconcileQueuedOnParentSettle(parentThreadId: string, outcome: "ok" | "error" | "cancelled"): void {
    if (outcome === "ok") return;
    let changed = false;
    for (const rec of this.state.handled) {
      if (rec.status !== "queued" || rec.parentThreadId !== parentThreadId || !rec.deliveryRequestId) continue;
      if (this.deps.isRequestStillQueued?.(parentThreadId, rec.deliveryRequestId)) continue;
      rec.status = "undelivered";
      rec.reason = "queue_discarded_on_parent_failure";
      rec.updatedAt = now();
      this.handledMap.set(rec.dedupKey, rec);
      changed = true;
    }
    if (changed) this.save();
  }

  getHandledRecord(subagentThreadId: string, runId: string): HandledWakeupRecord | undefined {
    return this.handledMap.get(makeDedupKey(subagentThreadId, runId));
  }

  listDeferredWakeups(): readonly DeferredWakeupEntry[] {
    return this.state.deferred;
  }
}
