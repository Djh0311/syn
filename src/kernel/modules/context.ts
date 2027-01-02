import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import type { WebSocket } from "ws";
import { describe, isLegacySunsetEntryId, type Entry } from "../acpEntries";
import { applyEntryModelVisibility } from "../agent/opencodeAuth";
import type { CapabilityRegistry } from "../capabilityRegistry";
import { configure, isReadOnlyMachine, loadKernelNodes } from "../config";
import { httpError, type IndexDb } from "../db";
import { migrateArchivedProjectsFromMeta, resumePendingProjectArchives } from "../projectLifecycle";
import { clearDoctorCaches } from "../doctor";
import { EventBus } from "../eventBus";
import { stampTranscriptItemOrigin } from "../fileLinkCrossResolve";
import type { FrozenGavelInvocation, GavelCategory, GavelGate } from "../gavelGate";
import type { GatewayService } from "../gateway/gatewayService";
import type { UpgradeOptions, UpgradeService } from "../gateway/upgradeService";
import { type DistillModelRunner, type ReadOnlyShelf } from "../memory";
import { reconcileQueuedMorningFollowUps } from "../memory/decisionFollowUp";
import type { ModuleHost } from "../moduleHost";
import { ensureSynCliShim } from "../nodeRuntime";
import { readUpgradeState } from "../../shared/selfUpgrade";
import * as P from "../../shared/protocol";
import { readLocalUsage } from "../usage/readLocalUsage";
import { UsageService } from "../usage/usageService";
import { SwitchGuard } from "../upgrade/switchGuard";
import { registerFleetUpgradeCapabilities } from "../upgrade/fleetOrchestrator";
import { registerManusCapabilities } from "./manusCapabilities";
import { createManusResults } from "./manusResults";
import {
  commitOrForwardSharedUnifiedConfig,
  resolveDefaultPrimaryWriterMachineId,
  resolveUnifiedConfigWriterState,
} from "./unifiedConfigRoutes";
import { ensureUnifiedConfigMigrated } from "../../infra/config/unifiedConfigMigration";
import { readCommittedUnifiedConfig } from "../../infra/config/unifiedConfigStore";
import { registerApiKeyProviderCapabilities } from "../gateway/apiKeyProviderCapabilities";
import {
  CapabilitySpine,
  ReadModelIndex,
  createAutomationDomain,
  createGatewayDomain,
  createKnowledgeDomain,
  createMcpDomain,
  createSessionsDomain,
  createSystemDomain,
} from "../domains";
import type { OpsDeps } from "./machines";

type UpgradeApi = Pick<UpgradeService, "getUpgrades" | "stageAndVerify" | "rollback">;

export interface KernelOptions {
  manusPollIntervalMs?: number;
  opsDeps?: OpsDeps;
  faultModules?: string[];
  host?: string;
  port?: number;
  dataDir?: string;
  kbDir?: string;
  extraReadOnlyShelves?: ReadOnlyShelf[];
  distillModelRunner?: Pick<DistillModelRunner, "resolveEntry"> & {
    runPrompt(
      input: Parameters<DistillModelRunner["runPrompt"]>[0] & { signal: AbortSignal },
    ): ReturnType<DistillModelRunner["runPrompt"]>;
  };
  memoryJobWaitMs?: number;
  authToken?: string;
  eventRingSize?: number;
  entries?: Entry[];
  entriesFile?: string;
  mcpServers?: unknown[];
  disableAutoMagpie?: boolean;
  usageService?: Pick<UsageService, "getSummary">;
  gatewayService?: Pick<
    GatewayService,
    "getQuotas" | "getRouting" | "setRoutingStrategy" | "setAccountOrder" | "updateModels"
  > &
    Partial<Pick<GatewayService, "getEnabledLennyModels" | "listMcpConnections">>;
  upgradeService?: UpgradeApi | ((options: UpgradeOptions) => UpgradeApi);
}

/**
 * Thin composition root wiring the 8 fault-isolated kernel domains,
 * `CapabilitySpine`, and `ReadModelIndex` while preserving the full `KernelContext` API.
 */
export async function assemble(
  db: IndexDb,
  dir: string,
  config: ReturnType<typeof configure>,
  catalog: Map<string, Entry>,
  options: KernelOptions,
  host: Pick<ModuleHost<unknown>, "listModuleStates" | "eventBus" | "runGuarded" | "tripModule">,
  capabilities: CapabilityRegistry,
  gavel: GavelGate,
) {
  const readOnly = () => isReadOnlyMachine(dir);
  if (readOnly()) options.disableAutoMagpie = true;
  for (const file of readOnly() ? [] : fs.readdirSync(dir)) {
    if (/^claude-mcp-.*\.json$/.test(file)) fs.rmSync(path.join(dir, file), { force: true });
  }

  const machine = config.machine;
  const started = Date.now();
  const shutdown = new AbortController();
  const gavelExecutions = new Set<Promise<unknown>>();
  let closing = false;
  let baseUrl = "";

  const modules = () => host.listModuleStates();
  const healthy = (id: string) => modules().some((m) => m.id === id && m.status === "healthy");
  const entry = (id: string) => {
    const e = catalog.get(id);
    if (!e) {
      if (isLegacySunsetEntryId(id)) {
        throw httpError(
          410,
          "Hermes 入口已下线（由 OpenCode 替代）；历史对话仅支持只读查看，请使用「换智能体继续」交接至 OpenCode 或其他入口",
        );
      }
      throw httpError(404, "Unknown ACP entry");
    }
    return e;
  };
  const descriptors = () =>
    Array.from(catalog.keys(), (id) => {
      const item = entry(id);
      const models = item.models.length ? applyEntryModelVisibility(dir, item.id, item.models) : item.models;
      return describe({ ...item, models });
    });

  const readModelIndex = new ReadModelIndex();
  const capabilitySpine = new CapabilitySpine({ readModelIndex });

  const invalidateByEvent = (event: { type: string }) => {
    const t = event.type;
    if (t.startsWith("thread-") || t.startsWith("project-") || t === "touched-files-updated") {
      readModelIndex.invalidate("snapshot", machine.machineId);
      readModelIndex.invalidate("sessions", machine.machineId);
    } else if (
      t === "bot-updated" ||
      t === "bot-deleted" ||
      t === "schedule-updated" ||
      t === "schedule-deleted" ||
      t === "tool-updated" ||
      t === "tool-deleted"
    ) {
      readModelIndex.invalidate("snapshot", machine.machineId);
      readModelIndex.invalidate("automation", machine.machineId);
    } else if (
      t.startsWith("notification-") ||
      t.startsWith("gavel-") ||
      t === "audit-recorded" ||
      t === "trash-updated" ||
      t === "settings-updated" ||
      t === "nodes-updated"
    ) {
      readModelIndex.invalidate("snapshot", machine.machineId);
      readModelIndex.invalidate("system", machine.machineId);
      if (t === "settings-updated") {
        gatewayDomain.invalidateClaudeStatusCache();
        clearDoctorCaches();
      } else if (t === "nodes-updated") {
        clearDoctorCaches();
      }
    } else if (t === "entries-updated" || t === "gateway-updated") {
      readModelIndex.invalidate("snapshot", machine.machineId);
      readModelIndex.invalidate("gateway", machine.machineId);
      clearDoctorCaches();
    } else if (t === "mcp-updated") {
      readModelIndex.invalidate("snapshot", machine.machineId);
      readModelIndex.invalidate("mcp", machine.machineId);
    } else if (t === "memory-updated" || t === "overview-updated" || t === "workflows-updated" || t === "renewals-updated") {
      if (t === "workflows-updated") readModelIndex.invalidate("snapshot", machine.machineId);
      readModelIndex.invalidate("knowledge", machine.machineId);
      readModelIndex.invalidate("overview", machine.machineId);
      readModelIndex.invalidate("workflows", machine.machineId);
    }
  };

  let sessionsDomain!: ReturnType<typeof createSessionsDomain>;
  let gatewayDomain!: ReturnType<typeof createGatewayDomain>;

  const knownRoomThreadIds = new Set<string>();
  const isRoomSubchannelThread = (threadId: string | null | undefined): boolean => {
    if (!threadId) return false;
    if (knownRoomThreadIds.has(threadId)) return true;
    try {
      const isRoom = db.thread(threadId).originKind === "room";
      if (isRoom) knownRoomThreadIds.add(threadId);
      return isRoom;
    } catch (err) {
      if ((err as { status?: number })?.status !== 404) {
        console.warn("[context] isRoomSubchannelThread lookup failed:", threadId, err);
      }
      return false;
    }
  };

  const bus = new EventBus(
    (frame) => {
      invalidateByEvent(frame.event);
      for (const ws of sessionsDomain.sockets.keys()) sessionsDomain.send(ws, frame);
    },
    options.eventRingSize,
    {
      prepare(event) {
        if (event.type === "thread-updated") {
          return { ...event, thread: sessionsDomain.engine.meta.thread(event.thread) };
        }
        if (event.type === "project-updated") {
          return { ...event, project: sessionsDomain.engine.meta.project(event.project) };
        }
        if (event.type === "transcript-item") {
          return { ...event, item: stampTranscriptItemOrigin({ db, machine, engine: sessionsDomain?.engine }, event.item) };
        }
        return event;
      },
      onInternalEvent(event) {
        if (event.type === "thread-deleted") {
          void host.eventBus.emit("thread.deleted", event.threadId);
        } else if (event.type === "approval-requested") {
          void host.eventBus.emit("approval.requested", event.approval);
        } else if (event.type === "nodes-updated") {
          void host.eventBus.emit("nodes.updated", null);
        } else if (event.type === "assistant-delta") {
          void host.eventBus.emit("thread.assistant_delta", event);
        } else if (event.type === "usage-update") {
          automationDomain?.bots.observeUsageUpdate(event.threadId, event.usageUsed, event.usageSize);
        } else if (event.type === "approval-resolved") {
          void automationDomain?.bots.flushDeferredWakeups(event.threadId);
          void (automationDomain?.bots as { flushDeferredSideChatHandoffs?: (id: string) => Promise<void> } | undefined)?.flushDeferredSideChatHandoffs?.(event.threadId);
        } else if (event.type === "question-card-updated" && !event.card) {
          void automationDomain?.bots.flushDeferredWakeups(event.threadId);
          void (automationDomain?.bots as { flushDeferredSideChatHandoffs?: (id: string) => Promise<void> } | undefined)?.flushDeferredSideChatHandoffs?.(event.threadId);
        }
      },
      shouldPublishWs(event) {
        if (event.type === "thread-updated") {
          if (event.thread.originKind === "room") {
            knownRoomThreadIds.add(event.thread.threadId);
            return false;
          }
          return true;
        }
        if (event.type === "thread-deleted") {
          const isRoom = isRoomSubchannelThread(event.threadId);
          knownRoomThreadIds.delete(event.threadId);
          return !isRoom;
        }
        if (event.type === "transcript-item") return !isRoomSubchannelThread(event.item.threadId);
        if (
          event.type === "assistant-delta" ||
          event.type === "thought-delta" ||
          event.type === "question-card-updated" ||
          event.type === "touched-files-updated" ||
          event.type === "thread-runtime-updated" ||
          event.type === "usage-update" ||
          event.type === "approval-resolved"
        ) {
          return !isRoomSubchannelThread(event.threadId);
        }
        if (event.type === "approval-requested") return !isRoomSubchannelThread(event.approval.threadId);
        return true;
      },
    },
  );

  const binDir = path.join(dir, "bin");
  const synBin = path.join(binDir, process.platform === "win32" ? "syn.cmd" : "syn");
  const initialUpgradeHealth = (() => {
    try {
      return { activeVersion: readUpgradeState(dir).activeVersion };
    } catch {
      return { activeVersion: null, upgradeStateError: true };
    }
  })();
  if (!readOnly() && !initialUpgradeHealth.activeVersion) ensureSynCliShim(dir);

  const kernelEnv = () => ({
    PATH: binDir + path.delimiter + (process.env.PATH ?? ""),
    SYN_V2_URL: baseUrl,
    SYN_V2_DATA_DIR: dir,
  });
  function appendOnce(item: P.TranscriptItem) {
    const { store, engine } = sessionsDomain;
    if (store.read(item.threadId).some((row) => row.itemId === item.itemId)) return;
    const stamped = stampTranscriptItemOrigin({ db, machine, engine }, item);
    store.append(stamped);
    bus.emit({ type: "transcript-item", item: stamped });
  }
  const manusResults = createManusResults({
    dir,
    intervalMs: options.manusPollIntervalMs,
    canWrite: () => !closing && !readOnly(),
    getThread: (threadId) => {
      try {
        const thread = db.thread(threadId);
        return db.project(thread.projectId).machineId === machine.machineId ? thread : undefined;
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
        return undefined;
      }
    },
    appendOnce,
  });

  const systemDomain = createSystemDomain({
    db,
    dir,
    machine,
    bus,
    host,
    capabilities,
    getBaseUrl: () => baseUrl,
    getEngine: () => sessionsDomain.engine,
    getBots: () => automationDomain.bots,
    getMcp: () => mcpDomain.mcp,
    getCatalog: () => catalog,
  });

  if (!readOnly()) {
    const defaultPrimaryWriterMachineId = resolveDefaultPrimaryWriterMachineId(
      dir,
      machine,
      loadKernelNodes(dir, true),
      systemDomain.lastNodeStatus,
    );
    await ensureUnifiedConfigMigrated(dir, {
      machineId: machine.machineId,
      primaryWriterMachineId: defaultPrimaryWriterMachineId,
      readOnly: false,
      onlyIfLegacyPresent: true,
    }).catch((err) => {
      console.warn("[context] unified config startup migration skipped:", err);
    });
  }

  const unifiedConfigWriterCtx = {
    dir,
    machine,
    nodeConfigs: systemDomain.nodeConfigs,
    nodeStatus: systemDomain.nodeStatus,
    get lastNodeStatus() {
      return systemDomain.lastNodeStatus;
    },
  };
  systemDomain.settings.configureUnifiedConfig({
    machineId: machine.machineId,
    getPrimaryWriterState: async () => {
      const state = await resolveUnifiedConfigWriterState(
        unifiedConfigWriterCtx,
        readCommittedUnifiedConfig(dir),
        true,
      );
      return {
        primaryWriterMachineId: state.primaryWriterMachineId,
        primaryWriterOnline: state.primaryWriterOnline,
        ...(state.primaryNodeConfig ? { primaryNode: state.primaryNodeConfig } : {}),
      };
    },
    forwardSharedMutation: async (input, primaryNode, callerOpts) => {
      await commitOrForwardSharedUnifiedConfig(unifiedConfigWriterCtx, {
        callerRole: callerOpts?.callerRole ?? "main",
        ...(callerOpts?.headers ? { headers: callerOpts.headers } : {}),
        buildInput: () => input,
        ...(primaryNode ? { preResolvedPrimaryNode: primaryNode } : {}),
      });
    },
  });

  const mcpDomain = createMcpDomain({
    dir,
    bus,
    customMcpServers: options.mcpServers,
    getGateway: () => gatewayDomain.gateway,
    machineId: config.machine.machineId,
  });

  let knowledgeDomain!: ReturnType<typeof createKnowledgeDomain>;
  let automationDomain!: ReturnType<typeof createAutomationDomain>;

  sessionsDomain = createSessionsDomain({
    db,
    dir,
    bus,
    host,
    entry,
    notify: systemDomain.notify,
    kernelEnv,
    issueManusOrigin: manusResults.issue,
    healthy,
    getMemory: () => knowledgeDomain.memory,
    getWorkflows: () => knowledgeDomain.workflows,
    getBots: () => automationDomain.bots,
    resolveManagedModel: (id, requested, sessionCurrentModel, requestedEffort) =>
      gatewayDomain.resolveManagedModel(id, requested, sessionCurrentModel, requestedEffort),
    customMcpServers: options.mcpServers,
    defaultMcp: mcpDomain.defaultMcp,
  });

  mcpDomain.attachEngine(sessionsDomain.engine);
  for (const ticket of gavel.drainStartupInterruptedTickets()) {
    bus.emit({ type: "gavel-resolved", ticket });
    if (!ticket.originThreadId || !ticket.execution) continue;
    try {
      const thread = db.thread(ticket.originThreadId);
      if (ticket.originProjectId && thread.projectId !== ticket.originProjectId) throw Error("来源项目不匹配");
      appendOnce({
        type: "assistant", status: "completed", itemId: "gavel-" + ticket.id, threadId: thread.threadId,
        createdAt: ticket.execution.executedAt, text: "【系统回执】" + ticket.summary + " · 执行失败：" + ticket.execution.error,
      });
    } catch (error) {
      console.warn("[gavel] 中断回执写入失败", ticket.id, error);
    }
  }

  automationDomain = createAutomationDomain({
    db,
    dir,
    bus,
    machine,
    host,
    audit: systemDomain.audit,
    settings: systemDomain.settings,
    commands: systemDomain.commands,
    definitions: systemDomain.definitions,
    catalog: () => catalog,
    entry,
    customEntries: options.entries,
    notify: systemDomain.notify,
    getEngine: () => sessionsDomain.engine,
    getStore: () => sessionsDomain.store,
    getDeleting: () => sessionsDomain.deleting,
    archiveThread: sessionsDomain.archiveThread,
    tryReconcileMemoryJobs: () => knowledgeDomain.tryReconcileMemoryJobs(),
    onJobCancelled: (jobId) => knowledgeDomain.clearDeferredReply(jobId),
    botMemoryStore: systemDomain.botMemoryStore,
    getQuotaSources: () => gatewayDomain.gateway.getQuotas().then((q) => q.sources),
  });

  knowledgeDomain = createKnowledgeDomain({
    db,
    dir,
    kbDir: options.kbDir,
    extraReadOnlyShelves: options.extraReadOnlyShelves,
    machine,
    bus,
    host,
    audit: systemDomain.audit,
    commands: systemDomain.commands,
    readModelIndex,
    distillModelRunner: options.distillModelRunner,
    memoryJobWaitMs: options.memoryJobWaitMs,
    shutdownSignal: shutdown.signal,
    notify: systemDomain.notify,
    healthy,
    getJobs: () => automationDomain.jobs,
    getToolbox: () => automationDomain.toolbox,
    getEngine: () => sessionsDomain.engine,
    selectBackground: automationDomain.selectBackground,
    account: automationDomain.account,
    eligible: sessionsDomain.eligible,
    transcript: sessionsDomain.transcript,
    isClosing: () => closing,
  });

  sessionsDomain.engine.setBotExecutionCheck(id => automationDomain.bots.assertEnabled(id));
  sessionsDomain.engine.setWaitHooks({
    beginWait: (callerThreadId, childIds) =>
      automationDomain.bots.wakeupCoordinator.beginWait(callerThreadId, childIds),
    recordImmediateWaitAck: (callerThreadId, threads) =>
      automationDomain.bots.wakeupCoordinator.recordImmediateWaitAck(callerThreadId, threads),
  });
  if (!readOnly()) {
    const lifecycleCtx = {
      db,
      engine: sessionsDomain.engine,
      bots: automationDomain.bots,
      jobs: automationDomain.jobs,
      bus,
    };
    migrateArchivedProjectsFromMeta(lifecycleCtx);
    void resumePendingProjectArchives(lifecycleCtx).catch((err) => {
      console.warn("[context] resumePendingProjectArchives failed:", err);
    });
  }
  const reconcileMorningFollowUpsBestEffort = (filter?: {
    threadId?: string;
    requestId?: string;
    onlyPendingReady?: boolean;
  }) => {
    try {
      reconcileQueuedMorningFollowUps(
        {
          memory: knowledgeDomain.memory,
          db,
          store: sessionsDomain.store,
          machine,
        },
        filter,
      );
    } catch (err) {
      console.warn("[context] reconcileQueuedMorningFollowUps failed:", err);
    }
  };
  sessionsDomain.engine.onTurnStarted((thread, meta) => {
    automationDomain.bots.wakeupCoordinator.markQueuedTurnStarted(thread.threadId, meta?.requestId, thread.botId);
    automationDomain.bots.sideChatService.markQueuedHandoffStarted(thread.threadId, meta?.requestId);
    if (thread.originKind === "bot" && thread.botId) {
      automationDomain.bots.markRunning(thread.botId, thread.threadId, meta?.runId);
      reconcileMorningFollowUpsBestEffort({
        threadId: thread.threadId,
        ...(meta?.requestId ? { requestId: meta.requestId } : {}),
        onlyPendingReady: true,
      });
    }
  });
  sessionsDomain.engine.onTurnSettled((thread, outcome, meta) => {
    automationDomain.bots.wakeupCoordinator.reconcileQueuedOnParentSettle(thread.threadId, outcome);
    automationDomain.bots.sideChatService.reconcileQueuedHandoffsOnParentSettle(thread.threadId, outcome);
    if (thread.originKind === "bot") {
      reconcileMorningFollowUpsBestEffort({
        threadId: thread.threadId,
        onlyPendingReady: true,
      });
    }
    void (automationDomain.bots as { flushDeferredSideChatHandoffs?: (id: string) => Promise<void> }).flushDeferredSideChatHandoffs?.(thread.threadId);
    const settled = meta as (typeof meta & {
      userText?: string;
      createdBy?: string;
      startedAt?: string;
      finishedAt?: string;
      touchedFiles?: string[];
      outcome?: "ok" | "error" | "cancelled";
    }) | undefined;
    return host.eventBus.emit("thread.settled", {
      thread,
      outcome,
      ...(settled?.willContinueCloseout ? { willContinueCloseout: true } : {}),
      ...(settled?.runId ? { runId: settled.runId } : {}),
      ...(settled?.requestId ? { requestId: settled.requestId } : {}),
      ...(settled?.summary ? { summary: settled.summary } : {}),
      ...(settled?.userText !== undefined ? { userText: settled.userText } : {}),
      ...(settled?.createdBy !== undefined ? { createdBy: settled.createdBy } : {}),
      ...(settled?.startedAt !== undefined ? { startedAt: settled.startedAt } : {}),
      ...(settled?.finishedAt !== undefined ? { finishedAt: settled.finishedAt } : {}),
      ...(settled?.touchedFiles !== undefined ? { touchedFiles: settled.touchedFiles } : {}),
    });
  });

  const usage =
    options.usageService ??
    new UsageService({
      dataDir: dir,
      machine,
      logRoots: { lenny: [path.join(os.homedir(), ".pi/agent/sessions"), path.join(dir, "pi-sessions")] },
      projectsProvider: () => db.projects().filter((project) => !project.isSystem),
      threadSessionMapProvider: () => db.sessionProjects(),
    });

  gatewayDomain = createGatewayDomain({
    db,
    dir,
    machine,
    bus,
    settings: systemDomain.settings,
    commands: systemDomain.commands,
    options,
    getCatalog: () => catalog,
    setCatalog: (next) => {
      catalog = next;
    },
    entry,
    descriptors,
    getEngine: () => sessionsDomain.engine,
    getTerminals: () => sessionsDomain.terminals,
    getDeleting: () => sessionsDomain.deleting,
    getJobs: () => automationDomain.jobs,
    getRenewals: () => knowledgeDomain.renewals,
    getMemoryOptional: (relPath) => knowledgeDomain.memory?.readOptional(relPath) ?? null,
    getUsageSummary: async (range) => {
      const { ledger: _ledger, renewalComparison: _plans, agyMetering: _meter, ...summary } = await readLocalUsage({
        dir, db, usage, control: gatewayDomain.control, renewals: knowledgeDomain.renewals, memory: knowledgeDomain.memory, readModelIndex, engine: sessionsDomain.engine,
      }, range);
      return summary;
    },
    usageRange: systemDomain.usageRange,
    notify: systemDomain.notify,
    isClosing: () => closing,
  });

  sessionsDomain.engine.enableAutoResume(gatewayDomain.control);
  await gatewayDomain.syncLenny();
  if (!options.entries) {
    for (const item of catalog.values()) {
      if (item.models.length) {
        item.models = applyEntryModelVisibility(dir, item.id, item.models);
      }
    }
  }
  gatewayDomain.startBackgroundTasks();
  systemDomain.registerCapabilityCommands();
  const switchGuard = new SwitchGuard(() => {
    const reasons = sessionsDomain.engine.upgradeBlockers();
    if (sessionsDomain.terminals.list().some(t => t.status === "running")) reasons.push("终端仍在运行");
    if (automationDomain.bots.hasActiveWork()) reasons.push("助手正在处理任务");
    if (automationDomain.jobs.hasActiveWork() || automationDomain.jobs.list().some(j => j.status === "queued" || j.status === "running"))
      reasons.push("后台任务尚未完成");
    return reasons;
  }, paused => { automationDomain.jobs.pausedForUpgrade = paused; });
  registerFleetUpgradeCapabilities({
    switchGuard,
    dir, machine, definitions: systemDomain.definitions, nodeConfigs: systemDomain.nodeConfigs,
    nodeStatus: systemDomain.nodeStatus, getBaseUrl: () => baseUrl, runDoctor: systemDomain.runDoctorFast,
  });
  const manus = registerManusCapabilities({
    dir,
    definitions: systemDomain.definitions,
    results: manusResults,
    getNodes: systemDomain.nodeConfigs,
    getThreadCwd: (threadId) => sessionsDomain.engine.preflightCwd(threadId),
    getProjectRoots: () =>
      db
        .projects()
        .filter((p) => !p.isSystem && p.machineId === machine.machineId)
        .map((p) => p.cwd)
        .filter(Boolean),
  });
  registerApiKeyProviderCapabilities({
    definitions: systemDomain.definitions,
    getGatewayBaseUrl: () =>
      (gatewayDomain.gateway as { ownGatewayUrl?: string }).ownGatewayUrl ??
      gatewayDomain.control.ownGatewayUrl ??
      process.env.SYN_OWN_GATEWAY_URL ??
      "http://127.0.0.1:3460",
    onProvidersChanged: async () => {
      await gatewayDomain.syncLenny();
      bus.emit({ type: "entries-updated", entries: descriptors() });
    },
  });
  gatewayDomain.registerAgentUpdateCapabilities(systemDomain.definitions);

  const domains = {
    sessions: sessionsDomain,
    knowledge: knowledgeDomain,
    automation: automationDomain,
    mcp: mcpDomain,
    gateway: gatewayDomain,
    system: systemDomain,
  };

  return {
    domains,
    switchGuard,
    capabilitySpine,
    readModelIndex,
    invalidateClaudeStatusCache: gatewayDomain.invalidateClaudeStatusCache,
    opsDeps: options.opsDeps,
    gatewayInitError: gatewayDomain.gatewayInitError,
    publishGatewayMcp: mcpDomain.publishGatewayMcp,
    listGatewayConnections: mcpDomain.listGatewayConnections,
    listCliAuthAlerts: gatewayDomain.listCliAuthAlerts,
    refreshCliAuthAlerts: gatewayDomain.refreshCliAuthAlerts,
    reportCliAuthExpiredSignal: gatewayDomain.reportCliAuthExpiredSignal,
    definitions: systemDomain.definitions,
    events: host.eventBus,
    healthy,
    tripModule: host.tripModule.bind(host),
    guard: host.runGuarded.bind(host),
    enqueueMemory: knowledgeDomain.enqueueMemory,
    memoryRequester: knowledgeDomain.memoryRequester,
    finishDistillation: knowledgeDomain.finishDistillation,
    finishOverviewJob: knowledgeDomain.finishOverviewJob,
    runMemoryJob: knowledgeDomain.runMemoryJob,
    cancelJob: automationDomain.cancelJob,
    queueMemory: knowledgeDomain.queueMemory,
    store: sessionsDomain.store,
    ...systemDomain.recovery,
    modules,
    settings: systemDomain.settings,
    mcp: mcpDomain.mcp,
    jobs: automationDomain.jobs,
    deliver: systemDomain.deliver,
    outbox: systemDomain.outbox,
    db,
    machine,
    dir,
    config,
    gavel,
    audit: systemDomain.audit,
    trash: systemDomain.trash,
    capabilities,
    registry: systemDomain.registry,
    bus,
    control: gatewayDomain.control,
    updateThread: sessionsDomain.updateThread,
    initializeMarkdown: knowledgeDomain.initializeMarkdown,
    initializeMemory: knowledgeDomain.initializeMemory,
    get memory() {
      return knowledgeDomain.memory;
    },
    get kbMirror() {
      return knowledgeDomain.kbMirror;
    },
    ensureKbMirrorFresh: knowledgeDomain.ensureKbMirrorFresh,
    publishMemory: knowledgeDomain.publishMemory,
    bots: automationDomain.bots,
    get baseUrl() {
      return baseUrl;
    },
    descriptors,
    get lastNodeStatus() {
      return systemDomain.lastNodeStatus;
    },
    nodeConfigs: systemDomain.nodeConfigs,
    nodeStatus: systemDomain.nodeStatus,
    nodeNeedsReprobe: systemDomain.nodeNeedsReprobe,
    startQueuedOverview: knowledgeDomain.startQueuedOverview,
    gavelExecutions,
    // Raw command responses stay off the event bus and disk. Only the confirming
    // desktop can retrieve its short-lived result for the original typed request.
    gavelResults: new Map<string, { actor: string; data: unknown }>(),
    get refresh() {
      // server.dispose awaits this barrier before closing the database.
      if (closing && gavelExecutions.size) return Promise.allSettled([...gavelExecutions]).then(() => knowledgeDomain.refresh);
      return knowledgeDomain.refresh;
    },
    distill: knowledgeDomain.distill,
    refreshOverview: knowledgeDomain.refreshOverview,
    get workflows() {
      return knowledgeDomain.workflows;
    },
    readRenewals: knowledgeDomain.readRenewals,
    get renewals() {
      return knowledgeDomain.renewals;
    },
    syncRenewalNotifications: knowledgeDomain.syncRenewalNotifications,
    getOverview: knowledgeDomain.getOverview,
    get ledger() {
      return knowledgeDomain.ledger;
    },
    usage,
    usageRange: systemDomain.usageRange,
    gatewayStatus: gatewayDomain.gatewayStatus,
    gateway: gatewayDomain.gateway,
    upgrades: gatewayDomain.upgrades,
    claudeStatus: gatewayDomain.claudeStatus,
    claudeTerminal: gatewayDomain.claudeTerminal,
    engine: sessionsDomain.engine,
    validateParentThreadLink: sessionsDomain.validateParentThreadLink,
    syncLenny: gatewayDomain.syncLenny,
    probe: gatewayDomain.probe,
    terminals: sessionsDomain.terminals,
    scheduler: automationDomain.scheduler,
    toolbox: automationDomain.toolbox,
    deleting: sessionsDomain.deleting,
    tickets: sessionsDomain.tickets,
    sockets: sessionsDomain.sockets,
    entry,
    entriesFile: options.entriesFile,
    liveEntryEnvRows: () => Array.from(catalog.values()).map(({ id, env }) => ({ id, env })),
    notify: systemDomain.notify,
    synBin,
    changes: knowledgeDomain.changes,
    reversions: knowledgeDomain.reversions,
    started,
    shutdown,
    pending: knowledgeDomain.pending,
    probing: gatewayDomain.probing,
    env: mcpDomain.env,
    wss: sessionsDomain.wss,
    upgradeHealth: systemDomain.upgradeHealth,
    send: (ws: WebSocket, frame: P.WsServerMessage) => sessionsDomain.send(ws, frame),
    executeFrozenGavel: undefined as ((frozen: FrozenGavelInvocation, options: { ticketId: string; actor: string; confirmCaller?: string; confirmHeaders?: http.IncomingHttpHeaders; expectedCategory?: GavelCategory }) => Promise<unknown>) | undefined,
    setBaseUrl(url: string) {
      baseUrl = url;
      manus.start();
    },
    get closing() {
      return closing;
    },
    close() {
      closing = true;
      manus.stop();
      gatewayDomain.dispose();
      knowledgeDomain.dispose();
    },
  };
}

export type KernelContext = Awaited<ReturnType<typeof assemble>>;

export interface AuditMeta {
  summary?: string;
  target?: string;
  paramsPreview?: unknown;
  status?: "ok" | "error";
  error?: unknown;
}

export interface DomainRequest {
  morningConfirmed?: boolean;
  discardConfirmed?: boolean;
  consumedGavel?: boolean;
  auditMeta?: AuditMeta;
  setAuditMeta?: (meta: AuditMeta) => void;
  onReceipt?: (fn: (receipt: P.ActionReceipt) => Record<string, unknown> | void) => void;
  section: string;
  id: string;
  action: string;
  sub: string;
  rest: string[];
  url: URL;
  method: string;
  data: any;
  headers: http.IncomingHttpHeaders;
  res?: http.ServerResponse;
  signal?: AbortSignal;
  auth: NonNullable<ReturnType<KernelContext["config"]["authStore"]["authenticate"]>>;
  setUndo(spec: import("../auditStore").UndoSpec): void;
  versions(before: unknown, after: unknown, target: string): void;
  undoSpec?: import("../auditStore").UndoSpec;
  recoverModule(id: string): Promise<P.ModuleState>;
  recordConfigHash(): void;
  createdProject(): void;
  cursor: { epoch: string; seq: number };
  dispatch(url: URL, method: string, data: any, headers: http.IncomingHttpHeaders): Promise<any>;
  current(): {
    issued?: string;
    cutoverConfirmed?: boolean;
    options: { gavelTicketId?: string; idempotencyKey?: string };
  };
}
