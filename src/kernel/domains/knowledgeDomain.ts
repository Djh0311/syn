import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { createBlackboxLogger } from "../../shared/blackbox";
import * as P from "../../shared/protocol";
import { redactSecrets } from "../../shared/redaction";
import type { AcpEngine } from "../acpEngine";
import type { Entry } from "../acpEntries";
import type { AuditStore } from "../auditStore";
import { isReadOnlyMachine, isRenewalSyncOwner, loadKernelNodes, loadRuntimeSettings } from "../config";
import { httpError, now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import type { JobQueue } from "../jobQueue";
import {
  DailySummaryService,
  DistillationPipeline,
  LedgerStore,
  MarkdownStore,
  type DistillModelRunner,
  type ReadOnlyShelf,
} from "../memory";
import { BotMemoryStore } from "../bots/botMemoryStore";
import { invalidateKbSyncStatusCache } from "../memory/kbGitSync";
import { KbMirrorCoordinator } from "../memory/kbMirror";
import { kbVersions } from "../memory/markdownStore";
import { docPath as renewalPath, hasHealthyRenewalBalance, RenewalStore } from "../memory/renewals";
import { WorkflowStore } from "../memory/workflows";
import type { ModuleHost } from "../moduleHost";
import type { ModuleRegistry } from "../moduleRegistry";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { createContextFreeAcpRunner } from "../modules/memory";
import type { ToolboxManager } from "../toolbox";
import type { ReadModelIndex } from "./readModelIndex";

export interface KnowledgeDomainDeps {
  db: IndexDb;
  dir: string;
  kbDir?: string;
  extraReadOnlyShelves?: ReadOnlyShelf[];
  machine: P.MachineDescriptor;
  nodeConfigs?: () => P.MachineNodeConfig[];
  bus: EventBus;
  host: Pick<ModuleHost<unknown>, "listModuleStates">;
  audit: AuditStore;
  commands: ModuleRegistry;
  readModelIndex?: ReadModelIndex;
  distillModelRunner?: Pick<DistillModelRunner, "resolveEntry"> & {
    runPrompt(
      input: Parameters<DistillModelRunner["runPrompt"]>[0] & { signal: AbortSignal },
    ): ReturnType<DistillModelRunner["runPrompt"]>;
  };
  memoryJobWaitMs?: number;
  shutdownSignal: AbortSignal;
  notify: (req: P.CreateNotificationRequest) => void;
  healthy: (id: string) => boolean;
  getJobs: () => JobQueue;
  getToolbox: () => ToolboxManager;
  getEngine: () => AcpEngine;
  selectBackground: (botId: string) => {
    entry: Entry | undefined;
    modelId?: string | null;
  };
  account: (id: string) => string | undefined;
  eligible: (thread: P.ThreadRecord) => boolean;
  transcript: (id: string) => { items: P.TranscriptItem[]; complete: boolean };
  isClosing: () => boolean;
}

export interface KnowledgeDomain {
  readonly memory: MarkdownStore;
  readonly kbMirror: KbMirrorCoordinator | undefined;
  readonly workflows: WorkflowStore;
  readonly renewals: RenewalStore;
  readonly ledger: LedgerStore;
  readonly refresh: Promise<P.OverviewPayload> | undefined;
  readonly pending: Map<string, Promise<P.DistillResult>>;
  readonly changes: AsyncLocalStorage<ReturnType<MarkdownStore["applyBatchChanges"]>[]>;
  readonly reversions: AsyncLocalStorage<
    Pick<ReturnType<MarkdownStore["applyBatchChanges"]>, "versionFiles">[]
  >;
  readonly memoryRequester: AsyncLocalStorage<{ caller: string; tokenId?: string }>;
  initializeMarkdown(): void;
  initializeMemory(nodeConfigs?: KnowledgeDomainDeps["nodeConfigs"]): void;
  ensureKbMirrorFresh(opts?: { waitBudgetMs?: number; force?: boolean }): Promise<unknown>;
  publishMemory(reason: string, overview?: boolean): void;
  readRenewals(): P.RenewalsPayload;
  syncRenewalNotifications(payload?: P.RenewalsPayload): void;
  getOverview(): P.OverviewPayload;
  distill(id: string, reason: string): Promise<P.DistillResult>;
  refreshOverview(): Promise<P.OverviewPayload>;
  tryReconcileMemoryJobs(): void;
  finishDistillation(jobId: string, value: P.DistillResult): unknown;
  finishOverviewJob(jobId: string, value: P.OverviewPayload): { storedOverview: true };
  enqueueMemory(
    kind: string,
    id?: string,
    reason?: string,
    slot?: string,
    requester?: { caller: string; tokenId?: string },
  ): ReturnType<JobQueue["enqueue"]>;
  queueMemory(kind: string, id?: string, reason?: string): Promise<unknown>;
  startQueuedOverview(): { jobId: string; started: boolean; running: boolean };
  runMemoryJob<T>(job: P.BackgroundJob, signal: AbortSignal, run: () => Promise<T>): Promise<T>;
  clearDeferredReply(jobId: string): void;
  dispose(): void;
}

/**
 * Knowledge domain: KB VaultRepository (`MarkdownStore`), mirror coordinator,
 * workflows, tolerant renewals ledger, distillation, and daily overview.
 */
export function createKnowledgeDomain(deps: KnowledgeDomainDeps): KnowledgeDomain {
  const { db, dir, machine, bus, audit, commands, notify, healthy, readModelIndex } = deps;
  const readOnly = () => isReadOnlyMachine(dir);

  type MemoryWrite = ReturnType<MarkdownStore["applyBatchChanges"]>;
  const changes = new AsyncLocalStorage<MemoryWrite[]>();
  const memoryRequester = new AsyncLocalStorage<{ caller: string; tokenId?: string }>();
  const reversions = new AsyncLocalStorage<Pick<MemoryWrite, "versionFiles">[]>();
  type Replies = Map<string, Awaited<ReturnType<DistillModelRunner["runPrompt"]>>>;
  const deferredReplies = new Map<string, Replies>();
  const jobRun = new AsyncLocalStorage<{
    jobId: string;
    accountKey?: string;
    signal: AbortSignal;
    failure?: Error;
    replies: Replies;
  }>();

  function checkJob() {
    const run = jobRun.getStore();
    run?.signal.throwIfAborted();
    if (run?.failure) throw run.failure;
  }

  const isMemoryJob = (job: P.BackgroundJob) =>
    job.kind === "memory.distill" || job.kind === "overview.refresh";
  const terminalJob = (job: P.BackgroundJob) =>
    ["completed", "dead", "cancelled"].includes(job.status);
  const jobRevision = (job: P.BackgroundJob) => job.status + ":" + job.updatedAt;
  const auditedJobs = new Map<string, string>();

  class TrackedMemory extends MarkdownStore {
    protected override get writingJobId() {
      return jobRun.getStore()?.jobId;
    }
    protected override get pendingWriteJobIds() {
      return new Set(
        deps
          .getJobs()
          .list()
          .filter((job) => isMemoryJob(job) && auditedJobs.get(job.id) !== jobRevision(job))
          .map((job) => job.id),
      );
    }
    override applyBatchChanges(...args: Parameters<MarkdownStore["applyBatchChanges"]>) {
      checkJob();
      return super.applyBatchChanges(...args);
    }
    protected override onRevert(versionFiles: MemoryWrite["versionFiles"]) {
      reversions.getStore()?.push({ versionFiles });
    }
    protected override onWrite(change: MemoryWrite) {
      changes.getStore()?.push(change);
      readModelIndex?.invalidate("knowledge", machine.machineId);
      readModelIndex?.invalidate("overview", machine.machineId);
    }
    protected override onKbSyncResult() {
      publishMemory("kb-sync-publish-finished", true);
    }
  }

  let memory: MarkdownStore;
  let workflows: WorkflowStore;
  let renewals: RenewalStore;
  let ledger: LedgerStore;
  let kbMirror: KbMirrorCoordinator | undefined;
  let mirrorRenewalVersion: string | undefined;
  let distiller: DistillationPipeline;
  let dailySummary: DailySummaryService;

  function publishMemory(reason: string, overview = false) {
    const updatedAt = now();
    const kbSync = memory?.lastSyncResult;
    const syncExtra =
      kbSync &&
      kbSync.status !== "skipped" &&
      !(kbSync.status === "pending" && !kbSync.queueId)
        ? { kbSync }
        : {};
    readModelIndex?.invalidate("knowledge", machine.machineId);
    if (overview) readModelIndex?.invalidate("overview", machine.machineId);
    bus.emit({ type: "memory-updated", reason, updatedAt, ...syncExtra });
    if (overview) bus.emit({ type: "overview-updated", reason, updatedAt, ...syncExtra });
  }

  function initializeMarkdown() {
    if (!memory) {
      memory = new TrackedMemory(dir, deps.kbDir, {
        snapshotDataDir: dir,
        extraReadOnlyShelves: deps.extraReadOnlyShelves,
      });
      if (memory.getStorageMode() === "primary") {
        const primaryCfg = loadRuntimeSettings(dir).kbPrimary;
        kbMirror = new KbMirrorCoordinator({
          kbDir: memory.kbDir,
          host: primaryCfg?.host,
          fallbackHost: primaryCfg?.fallbackHost,
          onChanged: () => {
            invalidateKbSyncStatusCache(memory.kbDir, dir);
            publishMemory("kb-mirror-updated");
          },
          onMirrorSynced: (mirrorHead) => {
            memory.clearCommittedOverlay(mirrorHead);
            readRenewals();
            if (mirrorRenewalVersion !== renewals.contentSignature) {
              mirrorRenewalVersion = renewals.contentSignature;
              publishMemory("renewals-mirror-updated", true);
            }
          },
          hasPendingWrites: () => memory.hasPendingWrites(),
          onReconnected: () => memory.reconcilePendingWrites(),
        });
        memory.attachMirror(kbMirror);
        if (!readOnly() && process.env.SYN_V2_DISABLE_KB_MIRROR_POLL !== "1") {
          kbMirror.start();
        }
      }
    }
    const listActiveProjects = (): P.ProjectRecord[] => {
      let archivedProjects: Record<string, unknown> = {};
      try {
        archivedProjects = deps.getEngine?.()?.meta?.read?.().archivedProjects ?? {};
      } catch (err) {
        console.warn("[workflows] 读取 conversationMeta.archivedProjects 失败，降级按 project.archived 过滤:", err);
      }
      return db.projects().filter((p) => !p.archived && !archivedProjects[p.projectId]);
    };
    workflows ??= new WorkflowStore(memory, listActiveProjects);
    renewals ??= new RenewalStore(memory);
  }

  async function ensureKbMirrorFresh(opts?: { waitBudgetMs?: number; force?: boolean }) {
    return kbMirror?.ensureFresh(opts);
  }

  const runner: DistillModelRunner = {
    async runPrompt(input) {
      checkJob();
      const run = jobRun.getStore();
      const signal = run?.signal ?? deps.shutdownSignal;
      const promptKey = createHash("sha256").update(JSON.stringify(input)).digest("hex");
      const previous = run?.replies.get(promptKey);
      if (previous) return previous;
      try {
        let result;
        if (deps.distillModelRunner) {
          const botId = input.botId ?? "archive-distiller";
          const resolved =
            deps.distillModelRunner.resolveEntry?.(botId) ?? deps.selectBackground(botId).entry;
          const resolvedId = "entryId" in resolved! ? resolved.entryId : resolved?.id;
          if (
            !resolved ||
            resolved.automationAllowed === false ||
            /^(?:devin|devin-cli)$/i.test(resolvedId ?? "")
          ) {
            throw Object.assign(Error("该入口未开放后台自动化"), { code: "automation_not_allowed" });
          }
          result = await deps.distillModelRunner.runPrompt({ ...input, signal });
        } else {
          const choice = deps.selectBackground(input.botId ?? "archive-distiller");
          const key = choice.entry && deps.account(choice.entry.id);
          if (key) {
            if (run && run.accountKey === key) run.accountKey = undefined;
            else {
              const limit = deps.getJobs().throttler.checkAndRecord(key);
              if (!limit.allowed) {
                throw Object.assign(Error("Claude 自动化受账号限频"), {
                  retryAfterMs: limit.retryAfterMs,
                });
              }
            }
          }
          result = await createContextFreeAcpRunner(dir, () => choice, signal).runPrompt(input);
        }
        signal.throwIfAborted();
        if (!result.ok) {
          throw Object.assign(Error(result.error || "Model call failed"), {
            code: "model_call_failed",
          });
        }
        run?.replies.set(promptKey, result);
        return result;
      } catch (error) {
        if (run) run.failure = error instanceof Error ? error : Error(String(error));
        throw error;
      }
    },
  };

  let nodeConfigs = deps.nodeConfigs ?? (() => loadKernelNodes(dir, true));
  function initializeMemory(getNodes?: KnowledgeDomainDeps["nodeConfigs"]) {
    if (getNodes) nodeConfigs = getNodes;
    initializeMarkdown();
    ledger ??= new LedgerStore(memory, dir);
    distiller ??= new DistillationPipeline(memory, ledger, runner, {
      workflows,
      toolbox: deps.getToolbox(),
      localMachine: machine.machineId,
    });
    dailySummary ??= new DailySummaryService(distiller, {
      dataDir: dir,
      botMemoryStore: new BotMemoryStore(dir),
      detectiveRunner: runner,
    });
  }

  let syncedRenewalVersion: string | undefined;
  let syncedRenewalDay: string | undefined;
  function syncRenewalNotifications(payload?: P.RenewalsPayload) {
    if (memory.hasStagedWrite(renewalPath) || !isRenewalSyncOwner(dir, machine)) return;
    const ledger = payload ?? renewals.list();
    const toDedupKey = (item: P.RenewalItem) => "renewal:" + item.id;
    const healthyBalances = new Set(ledger.items.filter(hasHealthyRenewalBalance).map(toDedupKey));
    const today = new Date().toDateString();
    const isLowBalanceNotice = (notice: P.NotificationRecord) => notice.message.startsWith("低余额 · ");
    const notifications: P.NotificationRecord[] = [];
    const pendingNotes = new Map<string, P.NotificationRecord>();
    const dismissedBalanceNotices = new Set<string>();
    for (const notice of db.notifications()) {
      const key = notice.dedupKey;
      if (!key?.startsWith("renewal:")) continue;
      const lowBalance = isLowBalanceNotice(notice);
      if (lowBalance && healthyBalances.has(key)) {
        const notification = db.updateNotification(notice.notificationId, { resolved: true, dedupKey: null });
        bus.emit({ type: "notification-resolved", notification });
        continue;
      }
      notifications.push(notice);
      if (!notice.resolved) pendingNotes.set(key, notice);
      else if (lowBalance) dismissedBalanceNotices.add(key);
    }
    for (const item of ledger.redAlerts) {
      const dedupKey = toDedupKey(item);
      const title = "续费提醒 · " + item.name;
      const message = item.alertReason + " · " + item.nextDueDate;
      const existing = pendingNotes.get(dedupKey);
      if (item.alertReason === "低余额") {
        if (existing && isLowBalanceNotice(existing)) {
          pendingNotes.delete(dedupKey);
          continue;
        }
        if (dismissedBalanceNotices.has(dedupKey)) continue;
      }
      if (
        !existing &&
        notifications.some(
          (n) =>
            n.resolved &&
            n.dedupKey === dedupKey &&
            n.title === title &&
            n.message === message &&
            new Date(n.updatedAt).toDateString() === today,
        )
      ) {
        continue;
      }
      if (!existing || existing.title !== title || existing.message !== message) {
        notify({ dedupKey, title, message, level: "error" });
      }
      pendingNotes.delete(dedupKey);
    }
    for (const old of pendingNotes.values()) {
      const notification = db.updateNotification(old.notificationId, { resolved: true });
      bus.emit({ type: "notification-resolved", notification });
    }
    syncedRenewalVersion = renewals.contentSignature;
    syncedRenewalDay = today;
  }

  function readRenewals() {
    const payload = renewals.list();
    if (syncedRenewalVersion !== renewals.contentSignature || syncedRenewalDay !== new Date().toDateString()) {
      syncRenewalNotifications(payload);
    }
    return payload;
  }

  let overviewCache: { key: string; at: number; value: P.OverviewPayload } | undefined;
  function fileStampForOverview(relPath: string): string {
    try {
      const target = path.join(memory.kbDir, relPath);
      const st = fs.statSync(target, { throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
    } catch {
      return "missing";
    }
  }
  function getOverview(): P.OverviewPayload {
    const localIdentity = { machineId: machine.machineId, nodeId: nodeConfigs()?.find((n) => n.isLocal)?.nodeId };
    const rev = readModelIndex?.getRevision("overview") ?? 0;
    const key = [
      String(rev),
      localIdentity.machineId,
      localIdentity.nodeId ?? "",
      healthy("workflows") ? "1" : "0",
      memory?.getSyncStatus().checkedAt ?? "",
      fileStampForOverview("续费与成本台账.md"),
      fileStampForOverview("在跑的东西.md"),
      fileStampForOverview("资产总表.md"),
      fileStampForOverview("工具/扫描摘要.md"),
    ].join("\0");
    const ts = Date.now();
    if (overviewCache && overviewCache.key === key && ts - overviewCache.at < 3000) {
      return overviewCache.value;
    }
    const computeOverview = (): P.OverviewPayload => {
      const overview = ledger.getOverviewPayload(localIdentity);
      try {
        if (!healthy("workflows")) return overview;
        const {
          initialized,
          summary,
          redAlerts,
          yellowWindow,
          greenAudit,
          anomalies,
          parseAnomalies,
          pendingConfirmItems,
        } = readRenewals();
        return {
          ...overview,
          renewals: {
            initialized,
            summary,
            redAlerts,
            yellowWindow,
            greenAudit,
            ...(anomalies ? { anomalies } : {}),
            ...(parseAnomalies?.length ? { parseAnomalies } : {}),
            ...(pendingConfirmItems ? { pendingConfirmItems } : {}),
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn("概览读取续费台账失败:", err);
        return {
          ...overview,
          health: [
            ...overview.health,
            {
              heading: "续费台账读取异常",
              entries: [`读取失败：${msg}`],
            },
          ],
        };
      }
    };
    const value = computeOverview();
    overviewCache = { key, at: ts, value };
    return value;
  }

  const pending = new Map<string, Promise<P.DistillResult>>();
  let refresh: Promise<P.OverviewPayload> | undefined;

  function distill(id: string, reason: string) {
    const thread = db.thread(id);
    if (!deps.eligible(thread)) throw httpError(400, "内部对话不能沉淀");
    const { items, complete } = deps.transcript(id);
    const input = {
      thread,
      project: db.project(thread.projectId),
      items,
      transcriptComplete: complete,
      touchedFiles: db.touched(id),
    };
    const task = Promise.allSettled([pending.get(id), refresh]).then(async () => {
      const result = await distiller.distillThread(input, thread.archived ? "archive" : "active", { readOnly: true });
      publishMemory(reason, true);
      return result;
    });
    pending.set(id, task);
    const clean = () => {
      if (pending.get(id) === task) pending.delete(id);
    };
    void task.then(clean, clean);
    return task;
  }

  function refreshOverview() {
    return (refresh ??= Promise.allSettled(pending.values())
      .then(async () => {
        const metaThreads = deps.getEngine().meta.read().threads ?? {};
        const isSubagent = (threadId: string) => Boolean(metaThreads[threadId]?.parentThreadId);
        await dailySummary.runDailySummary({
          threads: db.threads().filter((t) => deps.eligible(t) && !isSubagent(t.threadId)),
          projects: db.projects(),
          isSubagent,
          readTranscript: deps.transcript,
          readTouchedFiles: (id) => db.touched(id),
        });
        publishMemory("daily-summary", true);
        return getOverview();
      })
      .finally(() => {
        refresh = undefined;
      }));
  }

  commands.registerModule("memory-kb", [
    {
      commandId: "memory.context",
      mutating: false,
      title: "开工背景",
      description: "读取开工画像与查证提示",
      handler: () => memory.getStartupContext(),
    },
    {
      commandId: "kb.search",
      mutating: false,
      title: "搜索知识库",
      description: "按关键词搜索文档",
      handler: async (input) => {
        await ensureKbMirrorFresh({ waitBudgetMs: 2500 });
        return memory.searchKb(z.string().parse(input.query));
      },
    },
    {
      commandId: "kb.read",
      mutating: false,
      title: "读取知识库",
      description: "按相对路径读取文档",
      handler: async (input) => {
        await ensureKbMirrorFresh({ waitBudgetMs: 2500 });
        return memory.readDoc(z.string().parse(input.path));
      },
    },
    {
      commandId: "overview.list",
      mutating: false,
      title: "首页事项",
      description: "查看事项及其进展",
      handler: () => getOverview(),
    },
    {
      commandId: "overview.refresh",
      title: "刷新首页",
      description: "执行每日总结",
      handler: refreshOverview,
    },
    {
      commandId: "memory.distill",
      title: "沉淀对话",
      description: "复核单条对话并保存沉淀",
      handler: (input) => distill(z.string().parse(input.threadId), "manual-distill"),
    },
  ]);

  const memoryResults = createModuleStorage(dir, "memory");

  function completeMemoryAudit(job: P.BackgroundJob) {
    const writes = memory.jobWrites(job.id);
    const versions = writes.length ? kbVersions(writes) : undefined;
    const payload = z
      .object({
        auditCompletion: z.literal(true).optional(),
        requester: z.object({ caller: z.string(), requesterId: z.string().optional() }).optional(),
      })
      .safeParse(job.payload).data;
    if (!writes.length && !payload?.auditCompletion) return;
    const submittedBy = payload?.requester;
    const successful = job.status === "completed";
    const { record, changed } = audit.recordJobCompletion(job.id, {
      ...versions,
      capabilityId: job.kind === "memory.distill" ? "distill_thread" : "refresh_overview",
      moduleId: "memory",
      caller: submittedBy?.caller ?? "automation",
      tokenId: submittedBy?.requesterId,
      summary: successful
        ? writes.length
          ? "后台任务已完成知识库写入"
          : "后台任务已完成，未写入知识库"
        : writes.length
          ? "后台任务未完成，已提交的知识库写入可撤销"
          : "后台任务未完成，未写入知识库",
      status: successful || writes.length ? "ok" : "error",
      error: successful ? undefined : job.lastError ?? job.status,
      paramsPreview: { jobId: job.id, jobStatus: job.status },
      undoSpec: writes.length
        ? {
            kind: "kb-revert",
            changeIds: writes.map((c) => c.changeId),
            snapshotId: writes[0].snapshotId,
          }
        : undefined,
      snapshotId: writes[0]?.snapshotId,
    });
    if (changed) bus.emit({ type: "audit-recorded", record });
  }

  function reconcileMemoryJobs() {
    if (!memory || !healthy("memory")) return;
    for (const job of deps.getJobs().list()) {
      if (!isMemoryJob(job) || !terminalJob(job)) continue;
      try {
        const revision = jobRevision(job);
        if (auditedJobs.get(job.id) === revision) continue;
        const file = "completions/" + job.id + ".json";
        if (memoryResults.readJson(file, z.string()) !== revision) {
          completeMemoryAudit(job);
          memoryResults.writeJson(file, revision);
        }
        auditedJobs.set(job.id, revision);
      } catch {
        console.warn("后台记忆任务审计：跳过损坏的任务记录 " + redactSecrets(job.id));
      }
    }
  }

  function tryReconcileMemoryJobs() {
    try {
      reconcileMemoryJobs();
    } catch {
      console.warn("后台记忆任务审计：无法读取任务列表，本次跳过对账");
    }
  }

  async function runMemoryJob<T>(job: P.BackgroundJob, signal: AbortSignal, run: () => Promise<T>) {
    const replies = deferredReplies.get(job.id) ?? new Map();
    deferredReplies.delete(job.id);
    try {
      return await changes.run([], () =>
        jobRun.run(
          {
            jobId: job.id,
            replies,
            accountKey: job.accountKey,
            signal: AbortSignal.any([deps.shutdownSignal, signal]),
          },
          run,
        ),
      );
    } catch (error) {
      if (!signal.aborted && error instanceof Error && "retryAfterMs" in error && replies.size) {
        deferredReplies.set(job.id, replies);
      }
      throw error;
    }
  }

  function finishDistillation(jobId: string, value: P.DistillResult) {
    if (JSON.stringify(value).length <= 8000) return value;
    memoryResults.writeJson("results/" + jobId + ".json", value);
    return { storedDistillation: true };
  }

  function finishOverviewJob(jobId: string, value: P.OverviewPayload) {
    memoryResults.writeJson("results/" + jobId + ".json", value);
    return { storedOverview: true as const };
  }

  function enqueueMemory(
    kind: string,
    id?: string,
    reason?: string,
    slot = randomUUID() as string,
    requester = memoryRequester.getStore(),
  ) {
    const bot = kind === "memory.distill" ? "archive-distiller" : "daily-summarizer";
    const selected = deps.distillModelRunner ? undefined : deps.selectBackground(bot).entry;
    const jobs = deps.getJobs();
    const submission = jobs.enqueue({
      kind,
      dedupeKey: [kind, id, slot].filter(Boolean).join(":"),
      payload: {
        auditCompletion: true,
        ...(id && { id, reason }),
        ...(requester && { requester: { caller: requester.caller, requesterId: requester.tokenId } }),
      },
      accountKey: selected && deps.account(selected.id),
    });
    const { job } = submission;
    void Promise.resolve()
      .then(() => jobs.tick())
      .then(() => {
        const pendingJob = jobs.get(job.id);
        if (pendingJob?.status === "queued" && pendingJob.nextRunAt <= Date.now()) {
          return jobs.tick();
        }
      })
      .catch(() => {});
    return submission;
  }

  function acceptedMemoryJob(jobId: string, deduplicated: boolean) {
    return {
      jobId,
      status: "running" as const,
      deduplicated,
      receipt: { jobId, status: "accepted", summary: "后台任务已受理" },
    };
  }

  let queuedRefreshId: string | undefined;
  function startOverviewJob() {
    const jobs = deps.getJobs();
    const cached = queuedRefreshId && jobs.get(queuedRefreshId);
    const prior =
      cached && !terminalJob(cached)
        ? cached
        : jobs.list({ kind: "overview.refresh" }).find((job) => !terminalJob(job));
    if (prior && !terminalJob(prior)) {
      queuedRefreshId = prior.id;
      return { job: prior, deduplicated: true };
    }
    const submission = enqueueMemory("overview.refresh");
    queuedRefreshId = submission.job.id;
    return submission;
  }

  function startQueuedOverview() {
    const { job, deduplicated } = startOverviewJob();
    return { jobId: job.id, started: !deduplicated, running: true };
  }

  async function waitForMemoryJob(id: string) {
    const jobs = deps.getJobs();
    const deadline = Date.now() + (deps.memoryJobWaitMs ?? 150000);
    for (;;) {
      const job = jobs.get(id);
      if (!job || deps.isClosing()) throw httpError(409, "后台任务已中断");
      if (terminalJob(job)) return job;
      if (Date.now() >= deadline) return null;
      await delay(25, undefined, { signal: deps.shutdownSignal });
    }
  }

  async function queueMemory(kind: string, id?: string, reason?: string) {
    if (id && !deps.eligible(db.thread(id))) throw httpError(400, "内部对话不能沉淀");
    let { job, deduplicated } =
      kind === "overview.refresh"
        ? startOverviewJob()
        : enqueueMemory(kind, id, reason, id ? String(db.thread(id).updatedAt) : undefined);
    const savedResult = (task: typeof job) => {
      const saved = task.result;
      if (saved && typeof saved === "object") {
        if ("storedDistillation" in saved) {
          return memoryResults.readJson("results/" + task.id + ".json", P.DistillResult);
        }
        if ("storedOverview" in saved) {
          return memoryResults.readJson("results/" + task.id + ".json", P.OverviewPayload);
        }
      }
      return saved;
    };
    while (reason === "manual-distill" && deduplicated && job.status === "completed") {
      const prior = savedResult(job);
      if (
        !prior ||
        typeof prior !== "object" ||
        !("coverageStatus" in prior) ||
        prior.coverageStatus !== "UNKNOWN"
      ) {
        break;
      }
      ({ job, deduplicated } = enqueueMemory(kind, id, reason, "retry-" + job.id));
    }
    const accepted = acceptedMemoryJob(job.id, deduplicated);
    if (deduplicated && !terminalJob(job)) return accepted;
    const done = terminalJob(job) ? job : await waitForMemoryJob(job.id);
    if (!done) return accepted;
    reconcileMemoryJobs();
    if (done.status !== "completed") throw httpError(409, done.lastError ?? done.status);
    const result = savedResult(done);
    const record = audit.get(job.id);
    return result && typeof result === "object"
      ? {
          ...result,
          jobId: job.id,
          ...(deduplicated && { deduplicated }),
          ...(record && {
            receipt: {
              auditId: record.auditId,
              createdAt: record.createdAt,
              summary: record.summary,
              undoable: record.undoable,
              ...(record.undoable && { undoId: record.auditId }),
              snapshotId: record.snapshotId,
              target: record.target,
              beforeVersion: record.beforeVersion,
              afterVersion: record.afterVersion,
              jobId: job.id,
            },
          }),
        }
      : result;
  }

  return {
    get memory() {
      return memory;
    },
    get kbMirror() {
      return kbMirror;
    },
    get workflows() {
      return workflows;
    },
    get renewals() {
      return renewals;
    },
    get ledger() {
      return ledger;
    },
    get refresh() {
      return refresh;
    },
    pending,
    changes,
    reversions,
    memoryRequester,
    initializeMarkdown,
    initializeMemory,
    ensureKbMirrorFresh,
    publishMemory,
    readRenewals,
    syncRenewalNotifications,
    getOverview,
    distill,
    refreshOverview,
    tryReconcileMemoryJobs,
    finishDistillation,
    finishOverviewJob,
    enqueueMemory,
    queueMemory,
    startQueuedOverview,
    runMemoryJob,
    clearDeferredReply: (jobId) => {
      deferredReplies.delete(jobId);
    },
    dispose: () => {
      kbMirror?.dispose();
    },
  };
}
