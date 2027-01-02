import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { BotMemoryStoreApi } from "../../shared/contracts/botMemory";
import {
  PURE_LABOR_AUTO_FULL_MODEL_ID,
  PURE_LABOR_POOL_PROVIDER_ID,
  parseApiKeyModelId,
} from "../../shared/contracts/apiKeyProviders";
import { resolvePureLaborDefaultsHotConfig } from "../../shared/contracts/unifiedConfig";
import { isOfficialAccountEntry } from "../../shared/contracts/officialAccounts";
import { runPureLaborPreflightForProject } from "../agent/pureLaborPreflight";
import { isEntryAutomationAllowed } from "../../shared/contracts/synHubAuthz";
import { isUnifiedConfigInitialized, readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { createBlackboxLogger } from "../../shared/blackbox";
import * as P from "../../shared/protocol";
import type { AcpEngine } from "../acpEngine";
import { entries, type Entry } from "../acpEntries";
import { cleanupThreadSelectorOverride, type GatewayAccountPoolInput } from "../agent/accountSwitch";
import type { AuditStore } from "../auditStore";
import { BotManager, automationAllowed } from "../botManager";
import { BotMemoryStore } from "../bots/botMemoryStore";
import { registerExpertSubagentCapabilities } from "../bots/expertSubagent";
import { registerSideChatCapabilities } from "../bots/botSideChat";
import type { CapabilityDefinition } from "../capabilityRegistry";
import { entryModelId } from "../claudeAdapter";
import { isReadOnlyMachine } from "../config";
import { httpError, now, type IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { JobQueue } from "../jobQueue";
import { createWorktree } from "../gitWorktree";
import { assertEntryModelEnabled, inspectEntryModelEnablement, isEntryModelDisabled, type ModelEnablementEntry } from "../gateway/modelEnablementGuard";
import type { ModuleHost } from "../moduleHost";
import type { ModuleRegistry } from "../moduleRegistry";
import { getProjectArchiveInfo, isProjectArchived } from "../projectLifecycle";
import { buildScheduleClaimKey, buildScheduleDedupeKey } from "../scheduleClaims";
import { Scheduler } from "../scheduler";
import type { SettingsManager } from "../settingsManager";
import { ToolboxManager } from "../toolbox";
import type { TranscriptStore } from "../transcriptStore";

export interface AutomationDomainDeps {
  db: IndexDb;
  dir: string;
  bus: EventBus;
  machine: P.MachineDescriptor;
  host: Pick<ModuleHost<unknown>, "eventBus">;
  audit: AuditStore;
  settings: SettingsManager;
  commands: ModuleRegistry;
  definitions: CapabilityDefinition[];
  catalog: () => Map<string, Entry>;
  entry: (id: string) => Entry;
  customEntries?: Entry[];
  notify: (req: P.CreateNotificationRequest) => void;
  getEngine: () => AcpEngine;
  getStore: () => TranscriptStore;
  getDeleting: () => Set<string>;
  archiveThread: (id: string) => Promise<void>;
  tryReconcileMemoryJobs: () => void;
  onJobCancelled?: (jobId: string) => void;
  botMemory?: BotMemoryStoreApi;
  botMemoryStore?: BotMemoryStore;
  getQuotaSources?: () => Promise<GatewayAccountPoolInput>;
}

export interface AutomationDomain {
  readonly jobs: JobQueue;
  readonly scheduler: Scheduler;
  readonly bots: BotManager;
  readonly toolbox: ToolboxManager;
  account(id: string): string | undefined;
  automationEntries(): Entry[];
  usableAutomationEntries(): Entry[];
  selectBackground(botId: string): { entry: Entry | undefined; modelId: string | null | undefined };
  cancelJob(id: string): ReturnType<JobQueue["cancel"]>;
}

/**
 * Automation domain: JobQueue, Scheduler, BotManager, ToolboxManager,
 * and background automation entry selection.
 */
export function createAutomationDomain(deps: AutomationDomainDeps): AutomationDomain {
  const { db, dir, bus, machine, host, audit, settings, commands, definitions, entry, notify } = deps;
  const readOnly = () => isReadOnlyMachine(dir);

  class MachineJobQueue extends JobQueue {
    override async tick() {
      if (!readOnly()) {
        deps.tryReconcileMemoryJobs();
        try {
          await super.tick();
        } finally {
          deps.tryReconcileMemoryJobs();
        }
      }
    }
    override retry(id: string) {
      if (audit.get(id)?.status === "undone") {
        throw httpError(409, "此任务的写入已撤销，请提交新任务");
      }
      return super.retry(id);
    }
  }

  const jobs = new MachineJobQueue(dir, {
    tickMs: 5000,
    throttle: settings.readClaudeThrottle(),
    onError: (error) => {
      console.error("[JobQueue] 后台任务/周期任务异常:", error);
    },
    onJobDead: (job) => {
      deps.tryReconcileMemoryJobs();
      return host.eventBus.emit("job.dead", job);
    },
  });

  const clearJobsInput = z.object({
    statuses: z.array(z.enum(["dead", "completed", "cancelled"])).optional(),
  });
  definitions.push({
    id: "clear_jobs",
    moduleId: "jobs",
    title: "清理后台任务历史",
    description: "清理多次失败、已取消或已完成的后台任务历史记录",
    inputSchema: clearJobsInput,
    mutating: true,
    permission: "normal",
    handler: (input) => jobs.clearHistory(clearJobsInput.parse(input)),
  });

  const toolbox = new ToolboxManager(db, bus, dir, commands, false);

  function account(id: string) {
    const cat = deps.catalog();
    return cat.get(id)?.transport === "claude-cli" || /^(claude|claude-cli)$/.test(id)
      ? "official-claude"
      : undefined;
  }

  function automationEntries() {
    const cat = deps.catalog();
    const ids = new Set([...(deps.customEntries ?? []).map((e) => e.id), ...cat.keys()]);
    let permissions = undefined;
    if (isUnifiedConfigInitialized(dir)) {
      try {
        permissions = readCommittedUnifiedConfig(dir).domains.permissions;
      } catch (err) {
        console.warn("[automationDomain] 读取统一配置 permissions 失败，沿用入口默认值:", err);
      }
    }
    return Array.from(ids, entry).filter((e) =>
      isEntryAutomationAllowed({
        entryId: e.id,
        entryDefaultAllowed: automationAllowed(e),
        channelAutomation: permissions?.channelAutomation,
        groups: permissions?.groups,
        caller: { role: "schedule" },
      }).allowed,
    );
  }

  function usableAutomationEntries() {
    return automationEntries().filter((e) => e.authState !== "logged_out");
  }

  function configuredScheduleDefaults() {
    const raw = settings.read() as { defaultScheduleEntryId?: unknown; defaultScheduleModelId?: unknown };
    return {
      entryId:
        typeof raw.defaultScheduleEntryId === "string" && raw.defaultScheduleEntryId
          ? raw.defaultScheduleEntryId
          : null,
      modelId:
        typeof raw.defaultScheduleModelId === "string" && raw.defaultScheduleModelId
          ? raw.defaultScheduleModelId
          : null,
    };
  }

  function entryHasModel(e: ModelEnablementEntry | { models?: { modelId?: unknown; enabled?: unknown }[] }, modelId: string) {
    const matched = (e.models ?? []).some((m) => m.modelId === modelId && m.enabled !== false);
    if (!matched) return false;
    return !("id" in e && typeof e.id === "string") || !isEntryModelDisabled(e as ModelEnablementEntry, modelId, { dir });
  }

  function defaultModelForEntry(e: ModelEnablementEntry | { models?: { modelId?: unknown; enabled?: unknown }[] }) {
    const cfg = configuredScheduleDefaults();
    if (cfg.modelId && entryHasModel(e, cfg.modelId)) return cfg.modelId;
    if (entryHasModel(e, P.DEFAULT_RECOMMENDED_SCHEDULE_MODEL)) {
      return P.DEFAULT_RECOMMENDED_SCHEDULE_MODEL;
    }
    return undefined;
  }

  function projectGuardOpts(
    projectId?: string | null,
    effort?: string | null,
    caller?: { role?: "main" | "subagent" | "schedule" | "room"; botId?: string | null },
    accountName?: string | null,
  ) {
    let proj: { name: string; cwd: string } | undefined;
    if (projectId) {
      try {
        proj = db.project(projectId);
      } catch (err) {
        void err;
      }
    }
    const rawKbDir = settings.read().kbDir;
    return {
      dir,
      effort,
      projectId,
      ...(accountName ? { account: accountName } : {}),
      projectName: proj?.name,
      projectCwd: proj?.cwd,
      kbDir: typeof rawKbDir === "string" ? rawKbDir : null,
      ...(caller
        ? {
            caller: {
              ...(caller.role ? { role: caller.role } : {}),
              ...(caller.botId ? { botId: caller.botId } : {}),
              ...(projectId ? { projectId } : {}),
            },
          }
        : {}),
    };
  }

  function pickDefaultAutomation() {
    const usable = usableAutomationEntries();
    const cfg = configuredScheduleDefaults();
    const configured = cfg.entryId ? usable.find((e) => e.id === cfg.entryId && e.installed) : undefined;
    const recommended = usable.find(
      (e) => e.id === P.DEFAULT_RECOMMENDED_SCHEDULE_ENTRY && e.installed,
    );
    const chosen = configured ?? recommended ?? usable.find((e) => e.installed) ?? usable[0];
    if (!chosen) return { entryId: "" };
    return { entryId: chosen.id, modelId: defaultModelForEntry(chosen) };
  }

  const scheduler = new Scheduler(db, bus, {
    notify,
    archiveThread: deps.archiveThread,
    lookupEntry: (id) => entry(id),
    dataDir: dir,
    machineId: machine.machineId,
    defaultAutoArchive: () => settings.read().autoArchiveOnSuccess !== false,
    hasPendingJob: (dedupeKey) =>
      jobs
        .list({ kind: "schedule.run" })
        .some((j) => j.dedupeKey === dedupeKey && (j.status === "queued" || j.status === "running")),
    enqueueSlot(s, slot, ctx) {
      const projInfo = getProjectArchiveInfo(db, s.projectId);
      const machineId = ctx?.machineId ?? machine.machineId;
      const timezone =
        ctx?.timezone ??
        process.env.SYN_SCHEDULE_TZ?.trim() ??
        Intl.DateTimeFormat().resolvedOptions().timeZone ??
        "UTC";
      const archiveEpoch = ctx?.archiveEpoch ?? projInfo?.archiveEpoch ?? 0;
      const scheduleRev = ctx?.scheduleRev ?? s.scheduleRev ?? 1;
      const claimKey = ctx?.claimKey ?? buildScheduleClaimKey(machineId, s.scheduleId, timezone, slot);
      jobs.enqueue({
        kind: "schedule.run",
        dedupeKey: ctx?.dedupeKey ?? buildScheduleDedupeKey(machineId, s.scheduleId, timezone, slot),
        payload: {
          id: s.scheduleId,
          entryId: s.entryId,
          projectId: s.projectId,
          archiveEpoch,
          scheduleRev,
          slot,
          timezone,
          claimKey,
        },
        accountKey: account(s.entryId),
      });
    },
    reserveImmediate(s) {
      const key = account(s.entryId);
      if (key) {
        const limit = jobs.throttler.checkAndRecord(key);
        if (!limit.allowed) throw Object.assign(httpError(429, "Claude 自动化受账号限频"), limit);
      }
    },
    isThreadActive: (id) => deps.getEngine().busy(id),
    startScheduledThread: async (s, jobId) => {
      if (deps.getDeleting().has(s.projectId)) throw httpError(409, "Project being deleted");
      const targetEntry = entry(s.entryId);
      const resolvedModelId = s.modelId || defaultModelForEntry(targetEntry) || targetEntry.defaultModelId || null;
      if (resolvedModelId) assertEntryModelEnabled(targetEntry, resolvedModelId, projectGuardOpts(s.projectId, null, { role: "schedule" }));
      const create = () => {
        const created = db.createThread(s.projectId, s.entryId, s.name, resolvedModelId, {
          originKind: "schedule",
          originId: s.scheduleId,
        });
        deps.getEngine().meta.initializeThreadOpeningDocs(created.threadId);
        return created;
      };
      let thread: P.ThreadRecord;
      if (jobId) {
        const owner = "schedule:" + s.scheduleId;
        const prior = db.sql
          .prepare("SELECT run_id FROM idempotency_requests WHERE thread_id=? AND request_id=?")
          .get(owner, jobId);
        if (prior) thread = db.thread(String(prior.run_id));
        else
          db.transaction(() => {
            thread = create();
            db.sql
              .prepare("INSERT INTO idempotency_requests VALUES (?,?,?,?,?)")
              .run(owner, jobId, thread.threadId, "{}", now());
          });
      } else thread = create();
      return deps.getEngine().sendMessage(thread!.threadId, {
        text: s.prompt,
        requestId: jobId ?? randomUUID(),
        creationSource: "schedule",
        createdBy: s.scheduleId,
      }).thread;
    },
  });

  const sharedBotMemory =
    deps.botMemoryStore ?? (deps.botMemory instanceof BotMemoryStore ? deps.botMemory : new BotMemoryStore(dir));

  const bots = new BotManager(
    db,
    bus,
    deps.getStore(),
    dir,
    {
      machineId: machine.machineId,
      getThreadMeta: () => deps.getEngine().meta,
      archiveThread: deps.archiveThread,
      updateThreadModel: (threadId, modelId, effort) => {
        const current = db.thread(threadId);
        const normalized = modelId ? entryModelId(entry(current.entryId), modelId) : null;
        if (effort !== undefined) deps.getEngine().meta.setEffort(threadId, effort);
        deps.getEngine().update(threadId, { modelId: normalized });
      },
      setThreadPermission: (threadId, mode) => {
        try {
          deps.getEngine().meta.setThread(threadId, mode);
        } catch (err) {
          if ((err as { status?: number })?.status === 409) throw err;
          throw httpError(409, "助手权限保存失败，本次未发送，请检查存储后重试");
        }
      },
      setDisabledMcpNames: (threadId, names) => {
        deps.getEngine().meta.setDisabledMcpNames(threadId, names);
      },
      setThreadEffort: (threadId, effort) => {
        deps.getEngine().meta.setEffort(threadId, effort);
      },
      initializeThreadOpeningDocs: (threadId, openingDocs) => {
        deps.getEngine().meta.initializeThreadOpeningDocs(threadId, openingDocs);
      },
      getEntry: (id) => deps.catalog().get(id),
      pickDefaultEntry: () => pickDefaultAutomation(),
      isThreadBusy: (id) => deps.getEngine().busy(id),
      isRequestInQueue: (threadId, requestId) => {
        try {
          return deps.getEngine().queuedMessages(threadId).some((m) => m.requestId === requestId);
        } catch (err) {
          if ((err as { status?: number })?.status !== 404) {
            console.warn(`[automationDomain] isRequestInQueue(${threadId}) failed:`, err);
          }
          return false;
        }
      },
      cancelQueuedWakeup: (parentThreadId, requestId) => {
        void deps.getEngine().mutateQueue(parentThreadId, { op: "remove", requestId }).catch((err) => {
          console.warn(`[automationDomain] cancelQueuedWakeup(${parentThreadId}, ${requestId}) skipped:`, err);
        });
      },
      hasDispatchedItem: (threadId, requestId) => {
        try {
          return deps.getStore().read(threadId).some((item) => item.itemId === requestId);
        } catch (err) {
          console.warn(`[automationDomain] hasDispatchedItem(${threadId}) failed:`, err);
          return false;
        }
      },
      startThreadTurn: async ({ thread, trace, ...req }) => {
        const effectiveModel = req.modelId ?? thread.modelId;
        if (effectiveModel) assertEntryModelEnabled(
          entry(req.entryId ?? thread.entryId), effectiveModel,
          projectGuardOpts(
            thread.projectId,
            req.effort ?? deps.getEngine().meta.read().threads[thread.threadId]?.effort,
            { role: req.creationSource === "schedule" ? "schedule" : "main", botId: thread.botId },
            deps.getEngine().meta.getAccountOverride(thread.threadId)?.account,
          ),
        );
        const reqCreatedBy = (req as { createdBy?: string }).createdBy?.trim() || undefined;
        const effectiveSource = req.creationSource ?? "bot";
        const createdBy =
          reqCreatedBy ??
          (effectiveSource === "bot" || effectiveSource === "schedule" ? (thread.botId ?? undefined) : undefined);
        return deps.getEngine().sendMessage(thread.threadId, {
          ...req,
          requestId: req.requestId ?? randomUUID(),
          creationSource: effectiveSource,
          ...(createdBy ? { createdBy } : {}),
        }, false, undefined, trace);
      },
      enqueueThreadTurn: async ({ threadId, trace, ...req }) => {
        const target = db.thread(threadId);
        const effectiveModel = req.modelId ?? target.modelId;
        if (effectiveModel) assertEntryModelEnabled(
          entry(req.entryId ?? target.entryId), effectiveModel,
          projectGuardOpts(
            target.projectId,
            req.effort ?? deps.getEngine().meta.read().threads[target.threadId]?.effort,
            { role: req.creationSource === "schedule" ? "schedule" : "main", botId: target.botId },
            deps.getEngine().meta.getAccountOverride(target.threadId)?.account,
          ),
        );
        const reqCreatedBy = (req as { createdBy?: string }).createdBy?.trim() || undefined;
        const effectiveSource = req.creationSource ?? "bot";
        const createdBy =
          reqCreatedBy ??
          (effectiveSource === "bot" || effectiveSource === "schedule" ? (target.botId ?? undefined) : undefined);
        return deps.getEngine().queueMessage(threadId, {
          ...req,
          creationSource: effectiveSource,
          ...(createdBy ? { createdBy } : {}),
        }, trace);
      },
      steerThreadTurn: (threadId, req, trace) => deps.getEngine().steerMessage(threadId, req, trace),
      hasPendingApprovals: (threadId) => deps.getEngine().pending(threadId).length > 0,
      hasPendingQuestion: (threadId) => Boolean(deps.getEngine().pendingQuestion(threadId)),
      hasPendingAutoResume: (threadId) => deps.getEngine().hasPendingAutoResume(threadId),
      getLastSettledRunId: (threadId) => deps.getEngine().getLastSettledRunId(threadId),
      defaultSubagentEntryId: () => (deps.catalog().get("lenny")?.installed ? "lenny" : undefined),
      deliverUserThreadWakeup: async ({ threadId, requestId, text, creationSource, createdBy, canAuthorize }) =>
        deps.getEngine().sendMessage(
          threadId,
          { text, requestId, creationSource, createdBy, canAuthorize },
          true,
        ),
      startSideChatTurn: async ({ thread, text, requestId }) =>
        deps.getEngine().sendMessage(
          thread.threadId,
          { text, requestId, creationSource: "user", createdBy: "sidechat", canAuthorize: false },
          true,
        ),
      spawnSubagentForMain: async ({ projectId, entryId, modelId, title, task, requestId, parentThreadId, bindingEpoch, onThreadCreated }) => {
        const targetEntry = entry(entryId);
        const useLaborDefaults = entryId === "lenny" && !modelId;
        const effectiveModelId = useLaborDefaults
          ? PURE_LABOR_AUTO_FULL_MODEL_ID
          : (modelId ?? null);
        const resolvedModel = effectiveModelId || targetEntry.defaultModelId || defaultModelForEntry(targetEntry);
        const laborEffort = useLaborDefaults
          ? (() => {
              try {
                return resolvePureLaborDefaultsHotConfig(
                  readCommittedUnifiedConfig(dir).domains["roles-and-preferences"],
                ).primaryModel.effort;
              } catch {
                return resolvePureLaborDefaultsHotConfig().primaryModel.effort;
              }
            })()
          : undefined;
        if (resolvedModel) {
          assertEntryModelEnabled(targetEntry, resolvedModel, projectGuardOpts(projectId, laborEffort ?? null, { role: "subagent" }));
        }
        const isPureLabor =
          effectiveModelId === PURE_LABOR_AUTO_FULL_MODEL_ID ||
          parseApiKeyModelId(effectiveModelId ?? "")?.providerId === PURE_LABOR_POOL_PROVIDER_ID;
        if (isPureLabor) {
          if (entryId !== "lenny") throw httpError(400, "纯苦力模型仅支持 lenny 入口");
          const targetProject = db.project(projectId);
          await runPureLaborPreflightForProject({
            projectDir: targetProject.cwd,
            projectName: targetProject.name,
            dataDir: dir,
            kbDir: deps.getEngine().meta.safeSettings().kbDir,
            checkSandbox: true,
            checkProviderPool: true,
          });
        }
        const created = db.createThread(projectId, entryId, title, effectiveModelId, {
          originKind: "user",
          bindingEpoch: bindingEpoch ?? null,
        });
        if (laborEffort) deps.getEngine().meta.setEffort(created.threadId, laborEffort);
        if (parentThreadId) deps.getEngine().meta.setParentThreadId(created.threadId, parentThreadId);
        onThreadCreated?.(created);
        try {
          const sent = await deps.getEngine().sendMessage(
            created.threadId,
            { text: task, requestId, creationSource: "bot", createdBy: "sidechat_delegate", canAuthorize: false },
            false,
          );
          if ((sent as { discardedOnFailure?: boolean }).discardedOnFailure) {
            throw httpError(503, "子代理首条派工消息未能送达，请重试");
          }
          return { thread: sent.thread, runId: sent.runId };
        } catch (err) {
          try { db.update(created.threadId, { archived: true }); } catch (archiveErr) {
            console.warn("[automationDomain] cleanup orphan sidechat subagent failed:", created.threadId, archiveErr);
          }
          throw err;
        }
      },
      runNativeCompact: (id) => deps.getEngine().runInternalCompact(id),
      summarizeHandoff: (id, prompt) => deps.getEngine().runInternalFlush(id, prompt),
      hasRuntimeCompactCommand: (threadId) =>
        deps
          .getEngine()
          .meta.read()
          .threads[threadId]?.runtime?.availableCommands?.some((c) => c.name.replace(/^\//, "") === "compact") === true,
      getTouchedFilesCount: (threadId) => db.touched(threadId).length,
      getParentThreadId: (threadId) => deps.getEngine().meta.read().threads[threadId]?.parentThreadId ?? null,
      botMemory: deps.botMemory ?? sharedBotMemory,
      isProjectArchived: (projectId) => isProjectArchived(db, projectId),
      hydrateThread: (thread) => deps.getEngine().meta.thread(thread),
      getAccountOverride: (threadId) => deps.getEngine().meta.getAccountOverride(threadId),
      setAccountOverride: (threadId, account) => {
        if (!account) {
          deps.getEngine().meta.setAccountOverride(threadId, null);
          cleanupThreadSelectorOverride(dir, threadId);
        } else {
          deps.getEngine().meta.setAccountOverride(threadId, {
            provider: "manual",
            account,
            switchedAt: new Date().toISOString(),
          });
        }
      },
      switchThreadAccount: async (threadId, account) => {
        const target = db.thread(threadId);
        const sources =
          isOfficialAccountEntry(target.entryId) || !deps.getQuotaSources
            ? []
            : await deps.getQuotaSources();
        const res = await deps.getEngine().switchThreadAccount(threadId, account, sources);
        return { account: res.account ?? null };
      },
      getThreadRuntimeAccount: (threadId) => {
        try {
          return (
            deps.getEngine().meta.thread(db.thread(threadId)) as {
              lastRouteAttribution?: { account?: string | null };
            }
          ).lastRouteAttribution?.account ?? null;
        } catch (err) {
          if ((err as { status?: number })?.status !== 404) {
            console.warn("[automationDomain] getThreadRuntimeAccount failed:", err);
          }
          return null;
        }
      },
      sendRoomTurn: async ({ thread, requestId, text, entryId, modelId, effort, roomLedger }) => {
        const effectiveEntryId = entryId ?? thread.entryId;
        const effectiveModelId = modelId !== undefined ? modelId : thread.modelId;
        const effectiveEffort =
          effort !== undefined ? effort : deps.getEngine().meta.read().threads[thread.threadId]?.effort;
        if (effectiveModelId) {
          assertEntryModelEnabled(
            entry(effectiveEntryId),
            effectiveModelId,
            projectGuardOpts(
              thread.projectId,
              effectiveEffort,
              { role: "room", botId: thread.botId },
              deps.getEngine().meta.getAccountOverride(thread.threadId)?.account,
            ),
          );
        }
        return deps.getEngine().sendMessage(thread.threadId, {
          requestId,
          text,
          entryId: effectiveEntryId,
          modelId: effectiveModelId,
          effort: effectiveEffort,
          creationSource: "room",
          createdBy: thread.botId ?? undefined,
          roomLedger,
        });
      },
      cancelThread: (threadId) => deps.getEngine().cancel(threadId),
      subscribeAssistantDelta: (listener) =>
        host.eventBus.on("thread.assistant_delta", "automation-room-subchannel", (payload) => {
          listener(payload as { threadId: string; itemId: string; delta: string });
        }),
      subscribeThreadSettled: (listener) =>
        host.eventBus.on("thread.settled", "automation-room-subchannel", (payload) => {
          const p = payload as { thread: P.ThreadRecord; outcome: "ok" | "error" | "cancelled" };
          listener(p.thread, p.outcome);
        }),
      setupThreadWorktree: async (project, threadId, baseBranch) => {
        const wt = await createWorktree(dir, project.cwd, project.projectId, threadId, baseBranch ?? undefined);
        deps.getEngine().meta.setWorktree(threadId, wt);
        return wt;
      },
      cleanupBoundThread: (threadId) => {
        deps.getEngine().meta.removeAndOrphan(threadId);
        deps.getEngine().routeBinding.delete(threadId);
        try {
          deps.getStore().remove(threadId);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
            console.warn("[automationDomain] cleanupBoundThread remove transcript failed:", err);
          }
        }
      },
    },
    { botMemoryStore: sharedBotMemory },
  );

  const origScheduleCreate = scheduler.create.bind(scheduler);
  scheduler.create = ((req) => {
    if (req.modelId) assertEntryModelEnabled(entry(req.entryId), req.modelId, projectGuardOpts(req.projectId, null, { role: "schedule" }));
    return origScheduleCreate(req);
  }) as typeof scheduler.create;

  const origScheduleUpdate = scheduler.update.bind(scheduler);
  scheduler.update = ((id, patch) => {
    if (patch.projectId !== undefined || patch.modelId !== undefined || patch.entryId !== undefined) {
      const current = db.schedule(id);
      const targetEntryId = patch.entryId ?? current.entryId;
      const targetModelId = patch.modelId !== undefined ? patch.modelId : current.modelId;
      const targetEntry = entry(targetEntryId);
      const resolvedModelId = targetModelId || defaultModelForEntry(targetEntry) || targetEntry.defaultModelId;
      if (resolvedModelId) assertEntryModelEnabled(targetEntry, resolvedModelId, projectGuardOpts(patch.projectId ?? current.projectId, null, { role: "schedule" }));
    }
    return origScheduleUpdate(id, patch);
  }) as typeof scheduler.update;

  const origScheduleRunNow = scheduler.runNow.bind(scheduler);
  scheduler.runNow = ((id) => {
    const current = db.schedule(id);
    if (current.modelId) assertEntryModelEnabled(entry(current.entryId), current.modelId, projectGuardOpts(current.projectId, null, { role: "schedule" }));
    return origScheduleRunNow(id);
  }) as typeof scheduler.runNow;

  const origBotCreate = bots.create.bind(bots);
  bots.validateBotCreate = (req, parentBotId) => {
    const targetEntry = entry(req.entryId);
    const resolvedModel = req.modelId || targetEntry.defaultModelId || defaultModelForEntry(targetEntry);
    if (resolvedModel) {
      assertEntryModelEnabled(
        targetEntry,
        resolvedModel,
        projectGuardOpts(req.projectId, req.effort, { role: parentBotId ? "subagent" : "main" }),
      );
    }
  };
  bots.create = ((req) => {
    if (req.modelId) assertEntryModelEnabled(entry(req.entryId), req.modelId, projectGuardOpts(req.projectId, req.effort));
    return origBotCreate(req);
  }) as typeof bots.create;

  const origBotUpdate = bots.update.bind(bots);
  bots.update = ((id, patch) => {
    if (patch.projectId !== undefined || patch.modelId !== undefined || patch.entryId !== undefined || patch.effort !== undefined) {
      const current = bots.get(id);
      const targetEntryId = patch.entryId ?? current.entryId;
      const targetModelId = patch.modelId !== undefined ? patch.modelId : current.modelId;
      const targetEffort = patch.effort !== undefined ? patch.effort : current.effort;
      const targetProjectId = patch.projectId === undefined ? current.projectId : patch.projectId;
      const targetEntry = entry(targetEntryId);
      const resolvedModelId = targetModelId || targetEntry.defaultModelId || defaultModelForEntry(targetEntry);
      if (resolvedModelId) assertEntryModelEnabled(targetEntry, resolvedModelId, projectGuardOpts(targetProjectId, targetEffort, { role: "main", botId: id }));
    }
    return origBotUpdate(id, patch);
  }) as typeof bots.update;

  const origBotSendMessage = bots.sendMessage.bind(bots);
  bots.sendMessage = (async (id, req, trace) => {
    const current = bots.get(id);
    const target = entry(req.entryId ?? current.entryId);
    const model = req.modelId ?? current.modelId ?? target.defaultModelId ?? defaultModelForEntry(target);
    const effort = req.effort ?? current.effort;
    const additionalSources = req.referencedThreadIds?.map(tid => projectGuardOpts(db.thread(tid).projectId));
    const callerRole = req.creationSource === "schedule" ? "schedule" : current.parentBotId ? "subagent" : "main";
    const boundAccount = current.activeThreadId ? deps.getEngine().meta.getAccountOverride(current.activeThreadId)?.account : undefined;
    const guard = { ...projectGuardOpts(current.projectId, effort, { role: callerRole, botId: id }, boundAccount), additionalSources };
    assertEntryModelEnabled(target, model, guard);
    if (req.modelId && req.modelId !== current.modelId && req.modelId !== target.defaultModelId) {
      if (!target.models.length && !target.managedCatalog && guard.projectCwd)
        await deps.getEngine().probe(target, guard.projectCwd);
      const inspection = inspectEntryModelEnablement(target, req.modelId, guard);
      if (!inspection.enabled || (!inspection.matchedModel && req.modelId !== target.defaultModelId))
        throw httpError(400, inspection.reason ?? "当前入口没有该模型，请刷新模型列表");
    }
    return origBotSendMessage(id, req, trace);
  }) as typeof bots.sendMessage;

  function selectBackground(botId: string) {
    const cat = deps.catalog();
    const preferred = bots.list().find((b) => b.botId === botId);
    if (preferred?.enabled === false) throw httpError(409, "助手已停用");
    const installed = usableAutomationEntries().filter((e) => e.installed);
    const preferredId = preferred?.entryId === "claude-cli" ? "claude" : preferred?.entryId;
    const match = installed.find((e) => e.id === preferredId);
    if (!match && preferredId && cat.get(preferredId)?.installed) {
      createBlackboxLogger({ name: "kernel", dataDir: dir }).write(
        "warn",
        "后台任务无法选用已安装的首选入口 " + preferredId,
      );
    }
    return { entry: match ?? installed[0], modelId: match ? preferred?.modelId : undefined };
  }

  registerExpertSubagentCapabilities({
    definitions: deps.definitions,
    getService: () => bots.expertService,
    findThread: (tid) => {
      if (!tid) return undefined;
      try {
        return db.thread(tid);
      } catch {
        return undefined;
      }
    },
    findBot: (bid) => (bid ? bots.list().find((b) => b.botId === bid) : undefined),
  });
  registerSideChatCapabilities({
    definitions: deps.definitions,
    getService: () => bots.sideChatService,
  });

  function cancelJob(id: string) {
    const job = jobs.cancel(id);
    deps.onJobCancelled?.(id);
    deps.tryReconcileMemoryJobs();
    return job;
  }

  return {
    jobs,
    scheduler,
    bots,
    toolbox,
    account,
    automationEntries,
    usableAutomationEntries,
    selectBackground,
    cancelJob,
  };
}
