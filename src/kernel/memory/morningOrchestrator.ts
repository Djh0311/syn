import { postProcessCompanionPriority } from "./morningPriorityClassifier";
import { collectMorningScheduleRisks, filterPreviouslyDeliveredMorningScheduleRisks, mergeMorningScheduleRisks } from "./morningScheduleRisks";
import { isLocalNodeRef } from "../../shared/nodeIdentity";
import { readMorningDecisionsLedgerDoc } from "./decisionCoordinator";
import { isMondayInShanghai, readDailyUrgentReceiptForMorning } from "./morningPromptStore";
import { morningActivityWindow } from "./morningActivity";
import { enrichMorningMissingSources } from "./morningMissingSources";
import { reconcileQueuedMorningFollowUps } from "./decisionFollowUp";
import { morningFailureKind } from "../../shared/morningMissingSource";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { MorningCompanion, type MorningMissingSource } from "../../shared/contracts/morningCompanion";
import type {
  BotRecord, KernelSnapshot, MachineNodeConfig, ProjectRecord, ThreadRecord, TranscriptItem,
} from "../../shared/protocol";
import type { ProjectHarnessPlanResolution } from "../../shared/contracts/projectHarnessPlan";
import { DiscussionRoomSchema, DiscussionRoomSummarySchema } from "../../shared/contracts/rooms";
import { redactSecrets } from "../../shared/redaction";
import type { AcpEngine } from "../acpEngine";
import type { BotManager } from "../botManager";
import { isMorningOrchestratorOwner } from "../config";
import type { IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import { readSealedFeishuWebhook } from "../feishuEvents";
import { openProjectFile } from "../filePreview";
import { resolveArtifactWorkspaceRoots } from "./decisionHelpers";
import { collectMondayEvolutionPromptLines, markMondayEvolutionProposalsDelivered } from "../evolution/reworkEvolution";
import { auditSharedFactSyncForProjects } from "../harness/sharedFactSync";
import { wrapUntrustedReferenceBlock } from "./kbRecallPolicy";
import { sendFeishuText } from "../ops/feishuAlert";
import { getPeerBridge } from "../peerBridge";
import type { TranscriptStore } from "../transcriptStore";
import type { MarkdownStore } from "./markdownStore";
import {
  CURRENT_BOOT_ID, MORNING_EDITOR_ENTRY_ID, MORNING_EDITOR_MODEL_ID, MORNING_ORCHESTRATE_CRON,
  MORNING_ORCHESTRATE_TIMEZONE, MORNING_REPORT_DIR, MorningOrchestrateRequestSchema,
  buildCheckpointPayload, buildMorningLeaseFields, MorningOrchestrateStatusRecordSchema, ProjectBriefCheckpointSchema,
  buildFeishuMorningDigestFromFinalized, buildMorningEditorPrompt, buildProjectBriefPrompt,
  collectLongUserMessages, collectRemoteProjectBriefInputs, extractLatestAssistantReply, extractRecurringIssuesFromKb,
  foldStaleMorningInventory, formatFeishuMorningDigestText, gatherOpsAndRenewalAnomalies, gatherRadarAndClipsFromKb,
  gatherRoomsAndOrphanThreadsWithRemotes, isMorningLeaseAlive, isNonSoftwareMissingPlanOnly, morningLocalDay, morningWallClock,
  morningBriefCheckpointPath, morningBriefsDir, morningCompanionRelPath,
  morningReportRelPath, morningStatusPath, parseMorningEditorOutput, persistOrchestrateStatus,
  readAnsweredAndSnoozedSets, readCheckpointedBriefs, readFinalizedMorningBriefing,
  readJsonSafe, readRecentFinalizedCompanions, sanitizeAndBuildCompanion, sanitizeAndVerifyMorningArtifacts, writeJsonAtomic,
  type AssistantReplyAnchor, type MorningOrchestrateStatusRecord,
  type ProjectBriefCheckpoint, type RemoteNodeRoomAndThreadSource, type SilentProjectTodoSummary,
} from "./morningOrchestratorHelpers";
import {
  collectRecentPendingDecisionStreaks, gatherBusinessBotsAndScheduleSummaries,
  readProjectPlanTodosSafe,
  resolveMorningWindowCursor,
  runLocalTempBriefTurn, runRemoteTempBriefTurn,
} from "./morningWindowHelpers";
import {
  ensureActiveProjectAssistants, hasDirectUserTurnInItems, isMasterControlBot, resolveProjectAssistantDefaults,
  type EnsureProjectAssistantsOptions, type FleetClientLike,
  type FleetNodeStatus, type ProvisionedProjectAssistant,
} from "./projectAssistantFleet";
import type { RenewalStore } from "./renewals";

export {
  CURRENT_BOOT_ID, MORNING_EDITOR_ENTRY_ID, MORNING_EDITOR_MODEL_ID, MORNING_ORCHESTRATE_CRON,
  MORNING_ORCHESTRATE_TIMEZONE, MORNING_REPORT_DIR, MorningOrchestrateRequestSchema,
  MorningOrchestrateStatusRecordSchema, ProjectBriefCheckpointSchema,
  buildFeishuMorningDigestFromFinalized, foldStaleMorningInventory, isMorningLeaseAlive, morningLocalDay,
  morningBriefCheckpointPath, morningBriefsDir, morningCompanionRelPath,
  morningReportRelPath, parseMorningEditorOutput, readCheckpointedBriefs,
  readFinalizedMorningBriefing, sanitizeAndVerifyMorningArtifacts,
  type MorningOrchestrateStatusRecord, type ProjectBriefCheckpoint,
};

const REMOTE_POLL_INTERVAL_MS = 350;
const AUTO_RETRY_BACKOFF_MS = 15 * 60_000;
const MAX_AUTO_RETRIES_PER_DAY = 3;
const MAX_ARTIFACT_HASH_BYTES = 64 * 1024 * 1024;

export interface MorningOrchestratorContext {
  dir: string;
  configDataDir?: string;
  machine: { machineId: string; displayName: string; osKind?: "wsl" | "mac" | "linux" | "win" };
  db: IndexDb;
  store: TranscriptStore;
  bus: EventBus;
  bots: BotManager;
  engine: AcpEngine;
  memory: MarkdownStore;
  renewals?: RenewalStore;
  shutdown?: { signal: AbortSignal };
  publishMemory?: (reason: string, overview?: boolean) => void;
  ensureKbMirrorFresh?: (opts?: { waitBudgetMs?: number }) => Promise<unknown>;
  nodeConfigs: () => MachineNodeConfig[];
  nodeStatus: (configs: MachineNodeConfig[]) => Promise<{ localNodeId: string; nodes: FleetNodeStatus[] }>;
}

export interface ProjectAssistantBriefExecutorInput {
  day: string;
  assistant: ProvisionedProjectAssistant;
  prompt: string;
  longUserMessages: ProjectBriefCheckpoint["longUserMessages"];
}

export interface MorningEditorExecutorInput {
  day: string;
  entryId: string;
  modelId: string;
  prompt: string;
  briefs: ProjectBriefCheckpoint[];
  missingSources: MorningMissingSource[];
  answeredDecisionIds: string[];
  snoozedIds: string[];
}

export interface RemoteBriefClientLike extends FleetClientLike {
  getBotRecipe?(botId: string, signal?: AbortSignal): Promise<{ content: string }>;
  saveBotRecipe?(botId: string, content: string, signal?: AbortSignal): Promise<unknown>;
  sendBotMessage(
    botId: string,
    body: { requestId: string; text: string; creationSource?: "bot" | "schedule" | "user" | "mcp" | "cli" },
  ): Promise<{ bot: BotRecord; thread: ThreadRecord; runId: string; queued: boolean; deduplicated: boolean }>;
  getThreadDetail(
    threadId: string,
    signal?: AbortSignal,
    page?: { tail?: number; beforeItemId?: string; anchorItemId?: string; itemId?: string; around?: number; userOnly?: boolean },
  ): Promise<{
    thread: ThreadRecord & { autoResume?: unknown; waitingQuestion?: boolean };
    items: TranscriptItem[];
    pendingApprovals?: unknown[];
    pendingQuestion?: unknown;
  }>;
  getProjectHarnessPlan?(projectId: string, signal?: AbortSignal): Promise<ProjectHarnessPlanResolution>;
  createThread?(
    body: {
      projectId: string;
      entryId: string;
      title?: string;
      modelId?: string;
      originKind?: "user" | "bot" | "schedule" | "room";
      originId?: string;
      permissionMode?: "ask" | "auto" | "bypass";
      bootstrapContext?: string;
    },
    signal?: AbortSignal,
  ): Promise<ThreadRecord>;
  sendMessage?(
    threadId: string,
    body: { requestId: string; text: string; creationSource?: "bot" | "schedule" | "user" | "mcp" | "cli" },
    signal?: AbortSignal,
  ): Promise<unknown>;
  updateThread?(threadId: string, body: { archived?: boolean }, signal?: AbortSignal): Promise<ThreadRecord>;
}

export interface MorningExecutionReceipt { invocationId: string; realModel: true; entryId?: string; modelId?: string; provider?: string; }

export interface MorningOrchestrateDeps extends EnsureProjectAssistantsOptions {
  day?: string; nowMs?: number; autoRetryAttempt?: number; staleInventoryDays?: number;
  runProjectAssistantBrief?: (input: ProjectAssistantBriefExecutorInput) => Promise<{ threadId: string; text: string; status?: "ok" | "no_change" | "busy_user_fallback"; synthetic?: boolean; executionReceipt?: MorningExecutionReceipt }>;
  runMorningEditor?: (input: MorningEditorExecutorInput) => Promise<{ threadId: string; text: string; synthetic?: boolean; executionReceipt?: MorningExecutionReceipt }>;
  createRemoteBriefClient?: (node: MachineNodeConfig) => RemoteBriefClientLike;
  getAnsweredDecisionIds?: () => Promise<string[]> | string[];
  getSnoozedIds?: () => Promise<string[]> | string[];
  readExternalRadarDigest?: (day: string) => Promise<{ ok: boolean; summary: string; reason?: string }>;
  readPersonalClipsDigest?: (day: string) => Promise<{ ok: boolean; summary: string; reason?: string }>;
  sendFeishuDigest?: (input: {
    day: string;
    digestText: string;
    webhook: { webhookUrl: string; signingSecret?: string };
  }) => Promise<void>;
}

export interface MorningOrchestrationResult {
  status: "finalized" | "already_finalized";
  day: string;
  relPath: string;
  companionRelPath: string | null;
  markdown: string;
  companion: MorningCompanion | null;
  modelCalls: number;
  projectAssistantCalls: number;
  editorCalls: number;
  projectBriefsReused: number;
  projectBriefsGenerated: number;
  missingSources: MorningMissingSource[];
  excludedMasterControlBots: Array<{ nodeId: string; botId: string; name: string }>;
  reusedFinalized: boolean;
}

function hasLocalHumanWait(ctx: Pick<MorningOrchestratorContext, "engine">, thread: ThreadRecord): boolean {
  if (thread.status === "waiting_approval" || thread.waitingQuestion) return true;
  return Boolean(ctx.engine.pendingQuestion?.(thread.threadId));
}

function hasRemoteHumanWait(detail: {
  thread: ThreadRecord & { waitingQuestion?: boolean };
  pendingApprovals?: unknown[];
  pendingQuestion?: unknown;
}): boolean {
  if (detail.thread.status === "waiting_approval" || detail.thread.waitingQuestion) return true;
  if (detail.pendingQuestion) return true;
  return Array.isArray(detail.pendingApprovals) && detail.pendingApprovals.length > 0;
}

function isThreadStillRunning(ctx: Pick<MorningOrchestratorContext, "db" | "engine">, threadId: string): boolean {
  try {
    const t = ctx.db.thread(threadId);
    if (ctx.engine.busy(threadId)) return true;
    const hydrated = ctx.engine.meta.thread(t) as ThreadRecord & { autoResume?: unknown };
    if (hydrated.autoResume) return true;
    return t.status === "running" || t.status === "waiting_approval";
  } catch (err) {
    console.warn("[morningOrchestrator] inspect thread state failed:", threadId, err);
    return false;
  }
}

/**
 * Wait until a local ACP thread naturally settles into `idle`, `error`, or `load_error`
 * (and has no pending AutoResume). Never imposes an artificial hard timeout,
 * but exits immediately if `abortOnHumanWait` is set and the thread waits on human approval/question.
 */
export function waitForLocalThreadSettle(
  ctx: Pick<MorningOrchestratorContext, "db" | "engine" | "shutdown">,
  threadId: string,
  opts?: { abortOnHumanWait?: boolean },
): Promise<{ thread: ThreadRecord; outcome: "ok" | "error" | "cancelled" | "waiting_human" }> {
  const checkReady = (): { thread: ThreadRecord; outcome: "ok" | "error" | "cancelled" | "waiting_human" } | null => {
    const thread = ctx.db.thread(threadId);
    if (opts?.abortOnHumanWait && hasLocalHumanWait(ctx, thread)) return { thread, outcome: "waiting_human" };
    if (isThreadStillRunning(ctx, threadId)) return null;
    if (thread.status === "error" || thread.status === "load_error") return { thread, outcome: "error" };
    if (thread.status === "idle") return { thread, outcome: "ok" };
    return null;
  };
  const immediate = checkReady();
  if (immediate) return Promise.resolve(immediate);

  return new Promise((resolve, reject) => {
    let finished = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let unsubscribeSettled: (() => void) | undefined;
    const cleanup = () => {
      if (pollTimer) clearInterval(pollTimer);
      unsubscribeSettled?.();
      ctx.shutdown?.signal.removeEventListener("abort", onShutdown);
    };
    const tryFinish = (explicitOutcome?: "ok" | "error" | "cancelled") => {
      if (finished) return;
      try {
        const thread = ctx.db.thread(threadId);
        if (opts?.abortOnHumanWait && hasLocalHumanWait(ctx, thread)) {
          finished = true;
          cleanup();
          resolve({ thread, outcome: "waiting_human" });
          return;
        }
        if (isThreadStillRunning(ctx, threadId)) return;
        const outcome: "ok" | "error" | "cancelled" =
          thread.status === "error" || thread.status === "load_error" ? "error" : explicitOutcome ?? "ok";
        finished = true;
        cleanup();
        resolve({ thread, outcome });
      } catch (err) {
        finished = true;
        cleanup();
        reject(err);
      }
    };
    const onShutdown = () => {
      if (finished) return;
      finished = true;
      cleanup();
      reject(new Error("内核正在关闭，已停止等待晨报任务"));
    };
    if (ctx.shutdown?.signal.aborted) return onShutdown();
    ctx.shutdown?.signal.addEventListener("abort", onShutdown, { once: true });
    unsubscribeSettled = ctx.engine.onTurnSettled((settledThread, outcome) => {
      if (settledThread.threadId === threadId) tryFinish(outcome);
    });
    pollTimer = setInterval(() => tryFinish(), 150);
    pollTimer.unref?.();
    tryFinish();
  });
}

async function waitForRemoteThreadSettle(
  client: RemoteBriefClientLike,
  threadId: string,
  nodeLabel: string,
  shutdownSignal?: AbortSignal,
): Promise<{ thread: ThreadRecord; items: TranscriptItem[]; waitingHuman: boolean }> {
  let consecutiveTransportErrors = 0;
  while (true) {
    if (shutdownSignal?.aborted) throw new Error("内核正在关闭，已停止等待远程项目助手");
    try {
      const detail = await client.getThreadDetail(threadId);
      consecutiveTransportErrors = 0;
      if (hasRemoteHumanWait(detail)) return { thread: detail.thread, items: detail.items, waitingHuman: true };
      const t = detail.thread;
      if (!t.autoResume && t.status !== "running") return { thread: detail.thread, items: detail.items, waitingHuman: false };
    } catch (err) {
      consecutiveTransportErrors++;
      if (consecutiveTransportErrors >= 5) {
        throw new Error(`远程节点 ${nodeLabel} 在等待项目助手期间不可达：${err instanceof Error ? err.message : String(err)}`);
      }
    }
    await new Promise<void>((r) => {
      const timer = setTimeout(r, REMOTE_POLL_INTERVAL_MS);
      timer.unref?.();
    });
  }
}

function makeDefaultRemoteBriefClient(ctx: MorningOrchestratorContext, node: MachineNodeConfig): RemoteBriefClientLike {
  const rawClient = getPeerBridge(ctx.dir).createClient(node, { timeoutMs: 12_000 });
  return {
    snapshot: (signal) => rawClient.snapshot(signal),
    listBots: (signal) => rawClient.listBots(signal),
    createBot: (body, signal) => rawClient.createBot(body, signal),
    getBotRecipe: (botId, signal) => rawClient.getBotRecipe(botId, signal),
    saveBotRecipe: (botId, content, signal) => rawClient.saveBotRecipe(botId, content, signal),
    getProjectGitStatus: (projectId, signal) => rawClient.getProjectGitStatus(projectId, signal),
    listProjectFiles: (projectId, dir, signal) => rawClient.listProjectFiles(projectId, dir, signal),
    sendBotMessage: (botId, body) => rawClient.sendBotMessage(botId, body),
    getThreadDetail: (threadId, signal, page) => rawClient.getThreadDetail(threadId, signal, page),
    getProjectHarnessPlan: (projectId, signal) => rawClient.getProjectHarnessPlan(projectId, signal),
    createThread: (body, signal) => rawClient.createThread(body, signal),
    sendMessage: (threadId, body, signal) => rawClient.sendMessage(threadId, body, signal),
    updateThread: (threadId, body, signal) => rawClient.updateThread(threadId, body, signal),
    listRooms: async (includeArchived = true) => {
      const qs = includeArchived ? "?includeArchived=1" : "";
      const res = await rawClient.request(`/api/rooms${qs}`, z.object({ rooms: z.array(DiscussionRoomSummarySchema) }));
      return res.rooms;
    },
    getRoom: (roomId) => rawClient.request(`/api/rooms/${encodeURIComponent(roomId)}`, DiscussionRoomSchema),
  };
}

function hashWorkspaceFileSha256(cwd: string, relPath: string): { sha256: string; mtimeMs: number } | null {
  let fd: number | undefined;
  try {
    const opened = openProjectFile(cwd, relPath);
    fd = opened.fd;
    if (opened.st.size > MAX_ARTIFACT_HASH_BYTES) return null;
    const hash = createHash("sha256").update(fs.readFileSync(fd)).digest("hex");
    return { sha256: hash, mtimeMs: Math.trunc(opened.st.mtimeMs) };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        console.warn("[morningOrchestrator] close artifact fd failed:", closeErr);
      }
    }
  }
}

function buildReplyAnchor(
  preSendThreadId: string | null,
  threadId: string,
  preSendItems: readonly TranscriptItem[],
  promptText: string,
  afterCreatedAtMs?: number,
): AssistantReplyAnchor {
  if (preSendThreadId && threadId === preSendThreadId && preSendItems.length > 0) {
    return {
      afterItemId: preSendItems.at(-1)?.itemId ?? null,
      priorItemIds: new Set(preSendItems.map((i) => i.itemId)),
      promptText,
      afterCreatedAtMs,
    };
  }
  return { promptText, afterCreatedAtMs };
}

function enrichArtifactFingerprints(
  ctx: Pick<MorningOrchestratorContext, "db" | "engine" | "machine">,
  companion: MorningCompanion,
  localNodeId: string,
): void {
  const projects = ctx.db.projects();
  const byId = new Map(projects.map((p) => [p.projectId, p]));
  const threadMeta = ctx.engine?.meta?.read?.()?.threads;
  const localIdentity = { machineId: ctx.machine?.machineId, nodeId: localNodeId };
  for (const decision of companion.featuredDecisions) {
    if (decision.category !== "accept_artifact") continue;
    const relPath = decision.locator.artifactRelPath?.trim();
    if (!relPath) continue;
    if (decision.locator.nodeId && !isLocalNodeRef(decision.locator.nodeId, localIdentity)) continue;

    let project: ProjectRecord | undefined = decision.locator.projectId ? byId.get(decision.locator.projectId) : undefined;
    if (!project && decision.locator.threadId) {
      const foundThread = ctx.db.threads().find((t) => t.threadId === decision.locator.threadId);
      if (foundThread) project = byId.get(foundThread.projectId);
    }
    if (!project && decision.locator.projectName) {
      const matches = projects.filter((p) => !p.isSystem && p.name === decision.locator.projectName);
      if (matches.length === 1) project = matches[0];
    }
    if (!project) continue;
    decision.locator.nodeId ||= localNodeId;
    decision.locator.projectId ||= project.projectId;

    const worktree = decision.locator.threadId ? threadMeta?.[decision.locator.threadId]?.worktree : undefined;
    const candidateRoots = resolveArtifactWorkspaceRoots(project.cwd, worktree);

    for (const cwd of candidateRoots) {
      const fp = hashWorkspaceFileSha256(cwd, relPath);
      if (fp) {
        decision.locator.artifactSha256 = fp.sha256;
        decision.locator.artifactMtimeMs = fp.mtimeMs;
        break;
      }
    }
  }
}

const QA_SANDBOX_NAME_RE = /(?:^|[\s_-])(?:qa[\s_-]?sandbox|验收沙箱|沙箱夹具)/i;
export { extractRecurringIssuesFromKb };

const activeOrchestrations = new Map<string, Promise<MorningOrchestrationResult>>();

/**
 * Morning Briefing Orchestrator:
 * - Daily once-per-calendar-day (Asia/Shanghai) finalization idempotency lock (0 model calls if already finalized)
 * - Phase 1 (08:00): Parallel no-timeout project assistant briefing collection + immediate per-project checkpointing
 * - Phase 2: Immediately auto-triggers independent Morning Editor (`codex` / `gpt-6.3-astra[high]`)
 * - Pre-press suppression check + secret redaction & `checkSecrets()` gate + atomic dual-artifact KB write
 */
export class MorningBriefingOrchestrator {
  constructor(
    private readonly ctx: MorningOrchestratorContext,
    private readonly defaultDeps: MorningOrchestrateDeps = {},
  ) {}

  getScheduleDescriptor() {
    const assistant = resolveProjectAssistantDefaults(this.ctx.dir);
    return {
      cron: MORNING_ORCHESTRATE_CRON,
      timeZone: MORNING_ORCHESTRATE_TIMEZONE,
      label: "每日 08:00（Asia/Shanghai）双端无超时并行取材并自动触发独立晨报主编定稿",
      projectAssistantEntryId: assistant.entryId,
      projectAssistantModelId: assistant.modelId,
      editorEntryId: MORNING_EDITOR_ENTRY_ID,
      editorModelId: MORNING_EDITOR_MODEL_ID,
    };
  }

  getStatus(dayInput?: string) {
    const day = dayInput ?? morningLocalDay();
    const finalized = readFinalizedMorningBriefing(this.ctx.memory, day);
    const checkpointedBriefs = readCheckpointedBriefs(this.ctx.dir, day).map((b) => ({
      nodeId: b.nodeId,
      projectId: b.projectId,
      projectName: b.projectName,
      botId: b.botId,
      status: b.status,
      coveredUntil: b.coveredUntil,
      generatedAt: b.generatedAt,
    }));
    const lastRun = readJsonSafe(morningStatusPath(this.ctx.dir, day), MorningOrchestrateStatusRecordSchema);
    return {
      day,
      schedule: this.getScheduleDescriptor(),
      finalized: finalized.complete,
      relPath: finalized.exists ? finalized.relPath : null,
      companionRelPath: finalized.companionRelPath,
      inFlight: activeOrchestrations.has(`${this.ctx.dir}::${day}`),
      checkpointedBriefs,
      lastRun,
    };
  }

  async tickAutoSchedule(nowMs: number = Date.now()): Promise<{ triggered: boolean; day: string; reason: string }> {
    const { day, hour, minute } = morningWallClock(new Date(nowMs));
    const effectiveOsKind: "wsl" | "mac" | "linux" | "win" =
      this.ctx.machine.osKind ??
      (process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux");
    if (!isMorningOrchestratorOwner(this.ctx.dir, { machineId: this.ctx.machine.machineId, osKind: effectiveOsKind })) {
      return { triggered: false, day, reason: "not_orchestrator_owner" };
    }
    if (hour < 8) {
      return { triggered: false, day, reason: "before_0800" };
    }
    if (this.ctx.memory.getWriteMode() === "read-only") {
      return { triggered: false, day, reason: "read_only_kb" };
    }
    await this.ctx.ensureKbMirrorFresh?.({ waitBudgetMs: 3000 }).catch((err) => {
      console.warn("[morningOrchestrator] ensureKbMirrorFresh before auto-schedule skipped:", err);
    });
    if (readFinalizedMorningBriefing(this.ctx.memory, day).complete) {
      return { triggered: false, day, reason: "already_finalized" };
    }
    const flightKey = `${this.ctx.dir}::${day}`;
    if (activeOrchestrations.has(flightKey)) {
      return { triggered: false, day, reason: "in_flight" };
    }
    const existingStatus = readJsonSafe(morningStatusPath(this.ctx.dir, day), MorningOrchestrateStatusRecordSchema);
    if (existingStatus?.day === day) {
      if (existingStatus.status === "finalized" || existingStatus.status === "already_finalized") {
        return { triggered: false, day, reason: "already_finalized" };
      }
      if (existingStatus.status === "running") {
        if (isMorningLeaseAlive(existingStatus, nowMs, activeOrchestrations.has(flightKey))) {
          return { triggered: false, day, reason: "in_flight" };
        }
        console.warn("[morningOrchestrator] taking over stale running lease:", day, existingStatus.bootId ?? "legacy");
      }
      if (existingStatus.status === "failed") {
        const autoRetryCount = existingStatus.autoRetryCount ?? 0;
        if (autoRetryCount >= MAX_AUTO_RETRIES_PER_DAY) {
          return { triggered: false, day, reason: "retry_limit_reached" };
        }
        const lastFailedMs = Date.parse(existingStatus.finishedAt) || Date.parse(existingStatus.startedAt);
        if (Number.isFinite(lastFailedMs) && nowMs - lastFailedMs < AUTO_RETRY_BACKOFF_MS) {
          return { triggered: false, day, reason: "retry_backoff" };
        }
        await this.orchestrate({ day, nowMs, autoRetryAttempt: autoRetryCount + 1 });
        return { triggered: true, day, reason: "scheduled_retry" };
      }
    }
    await this.orchestrate({ day, nowMs });
    return { triggered: true, day, reason: "scheduled_0800" };
  }

  async sendFeishuDigestForDay(
    dayInput?: string,
    overrideDeps?: Pick<MorningOrchestrateDeps, "sendFeishuDigest">,
  ): Promise<{ sent: boolean; day: string; reason?: string; digestText?: string }> {
    const day = dayInput ?? morningLocalDay();
    const finalized = readFinalizedMorningBriefing(this.ctx.memory, day);
    if (!finalized.exists || !finalized.markdown) {
      return { sent: false, day, reason: "not_finalized" };
    }
    const digestText = formatFeishuMorningDigestText(day, finalized.markdown, finalized.companion);
    const webhook = readSealedFeishuWebhook(this.ctx.dir);
    if (!webhook?.webhookUrl) {
      return { sent: false, day, reason: "feishu_disabled", digestText };
    }
    const sender = overrideDeps?.sendFeishuDigest ?? this.defaultDeps.sendFeishuDigest;
    try {
      if (sender) {
        await sender({ day, digestText, webhook });
      } else {
        await sendFeishuText({ webhookUrl: webhook.webhookUrl, signingSecret: webhook.signingSecret, text: digestText });
      }
      return { sent: true, day, digestText };
    } catch (err) {
      const reason = redactSecrets(err instanceof Error ? err.message : String(err));
      console.warn("[morningOrchestrator] Feishu morning digest failed:", reason);
      return { sent: false, day, reason, digestText };
    }
  }

  async orchestrate(overrideDeps: MorningOrchestrateDeps = {}): Promise<MorningOrchestrationResult> {
    const deps: MorningOrchestrateDeps = { ...this.defaultDeps, ...overrideDeps };
    const nowMs = deps.nowMs ?? Date.now();
    const day = deps.day ?? morningLocalDay(new Date(nowMs));
    const flightKey = `${this.ctx.dir}::${day}`;
    const existingFlight = activeOrchestrations.get(flightKey);
    if (existingFlight) return existingFlight;

    const task = this.runOrchestrate(day, nowMs, deps).finally(() => {
      if (activeOrchestrations.get(flightKey) === task) activeOrchestrations.delete(flightKey);
    });
    activeOrchestrations.set(flightKey, task);
    return task;
  }

  private recordHumanWaitFallback(
    cpPath: string, day: string, assistant: ProvisionedProjectAssistant, threadId: string,
    nowIso: string, longUserMessages: ProjectBriefCheckpoint["longUserMessages"], missingSources: MorningMissingSource[],
  ): "generated" {
    const fallbackSummary = [
      `项目助手正在等待人工审批/回答（threadId=${threadId}），本次未打断现场，已改用工作区只读线索：`,
      `- 近期活动原因：${assistant.activity.reasons.join("、")}`,
      ...(assistant.activity.recentFilePaths.length ? [`- 近期变动文件：${assistant.activity.recentFilePaths.slice(0, 8).join("、")}`] : []),
    ].join("\n");
    writeJsonAtomic(cpPath, buildCheckpointPayload({
      day, assistant, threadId, status: "busy_user_fallback", briefMarkdown: fallbackSummary, nowIso, longUserMessages,
    }));
    missingSources.push({
      sourceKind: "project_assistant", label: assistant.project.name, nodeId: assistant.nodeId,
      projectId: assistant.project.projectId, reason: "项目助手正在等待人工确认/回答，本次未打断现场，已改用工作区只读线索", coveredUntil: nowIso,
    });
    return "generated";
  }

  private async collectSingleProjectBrief(params: {
    day: string;
    cutoffMs: number;
    cutoffIso: string;
    untilMs: number;
    untilIso: string;
    countCall: () => void;
    nowIso: string;
    assistant: ProvisionedProjectAssistant;
    deps: MorningOrchestrateDeps;
    getRemoteClient: (nodeId: string) => RemoteBriefClientLike;
    getRemoteSnapshot: (nodeId: string) => Promise<Pick<KernelSnapshot, "projects" | "threads" | "bots" | "machine"> | null>;
    missingSources: MorningMissingSource[];
    onReusedCheckpoint?: (coveredUntilMs: number) => void;
  }): Promise<"reused" | "generated" | "synthetic" | "missing"> {
    const { day, cutoffMs, cutoffIso, untilMs, untilIso, nowIso, assistant, deps, getRemoteClient, getRemoteSnapshot, missingSources } = params;
    if (isMasterControlBot(assistant.bot)) {
      throw new Error(`安全拦截：拒绝向总控助手 ${assistant.bot.name} 派发项目晨报任务`);
    }
    const cpPath = morningBriefCheckpointPath(this.ctx.dir, day, assistant.nodeId, assistant.project.projectId);
    const cached = readJsonSafe(cpPath, ProjectBriefCheckpointSchema);
    if (cached && cached.day === day) {
      const coveredMs = Date.parse(cached.coveredUntil);
      if (Number.isFinite(coveredMs)) params.onReusedCheckpoint?.(coveredMs);
      return "reused";
    }
    if (assistant.bot.enabled === false) {
      missingSources.push({
        sourceKind: "project_assistant", label: assistant.project.name, nodeId: assistant.nodeId,
        projectId: assistant.project.projectId, reason: `项目助手「${assistant.bot.name}」已停用`, coveredUntil: nowIso,
      });
      return "missing";
    }

    let projectThreads: ThreadRecord[] = [];
    let longUserMessages: ProjectBriefCheckpoint["longUserMessages"] = [];
    if (assistant.isLocal) {
      projectThreads = this.ctx.db.threads().filter((t) => {
        if (t.projectId !== assistant.project.projectId || t.originKind === "room") return false;
        const tBot = t.botId ?? (t.originKind === "bot" ? t.originId : undefined);
        const isBriefing = t.originKind === "schedule" || tBot === assistant.bot.botId;
        if (!isBriefing) return true;
        try {
          return hasDirectUserTurnInItems(this.ctx.store.read(t.threadId), cutoffMs, untilMs);
        } catch (err) {
          console.warn("[morningOrchestrator] read local thread skipped:", t.threadId, err);
          return false;
        }
      });
      longUserMessages = collectLongUserMessages(projectThreads, (tid) => this.ctx.store.read(tid), cutoffMs, untilMs);
    } else {
      const snap = await getRemoteSnapshot(assistant.nodeId);
      const client = getRemoteClient(assistant.nodeId);
      if (snap) {
        const collected = await collectRemoteProjectBriefInputs({
          projectId: assistant.project.projectId,
          botId: assistant.bot.botId,
          threads: snap.threads,
          cutoffMs,
          untilMs,
          getThreadDetail: (tid) => client.getThreadDetail(tid, undefined, { userOnly: true }),
        });
        projectThreads = collected.projectThreads;
        longUserMessages = collected.longUserMessages;
      }
    }
    const planRes = await readProjectPlanTodosSafe({
      isLocal: assistant.isLocal,
      nodeId: assistant.nodeId,
      projectId: assistant.project.projectId,
      projectName: assistant.project.name,
      cwd: assistant.project.cwd,
      nowIso,
      getRemoteClient,
      missingSources,
      isNonSoftwareMissingPlanOnly,
    });
    const prompt = buildProjectBriefPrompt({
      dataDir: this.ctx.configDataDir ?? this.ctx.dir,
      day, cutoffIso, nowIso: untilIso, activity: assistant.activity, threads: projectThreads, longUserMessages,
      planTodos: planRes.pendingTodos, planCurrentStage: planRes.currentStage, planReadError: planRes.ok ? null : planRes.error,
    });

    try {
      let threadId = "";
      let replyText = "";
      let briefStatus: ProjectBriefCheckpoint["status"] = "ok";
      let isSyntheticBrief = false;
      if (deps.runProjectAssistantBrief) {
        const res = await deps.runProjectAssistantBrief({ day, assistant, prompt, longUserMessages });
        isSyntheticBrief = Boolean(res.synthetic);
        if (!isSyntheticBrief) params.countCall();
        threadId = res.threadId; replyText = res.text;
        if (res.status) briefStatus = res.status;
      } else if (assistant.isLocal) {
        let activeThread: ThreadRecord | undefined;
        if (assistant.bot.activeThreadId) {
          try { activeThread = this.ctx.db.thread(assistant.bot.activeThreadId); } catch (err) {
            if ((err as { status?: number })?.status !== 404) console.warn("[morningOrchestrator] inspect active bot thread failed:", err);
          }
        }
        const isMainBusy =
          assistant.bot.status === "running" ||
          assistant.bot.status === "maintaining" ||
          Boolean(this.ctx.bots.isMaintaining?.(assistant.bot.botId)) ||
          Boolean(activeThread && !activeThread.archived && (hasLocalHumanWait(this.ctx, activeThread) || this.ctx.engine.busy(activeThread.threadId) || activeThread.status === "running"));
        if (isMainBusy) {
          params.countCall();
          const tempRes = await runLocalTempBriefTurn({
            day, project: assistant.project, bot: assistant.bot, prompt, db: this.ctx.db, store: this.ctx.store,
            bots: this.ctx.bots, engine: this.ctx.engine, bus: this.ctx.bus,
            waitSettle: (tid) => waitForLocalThreadSettle(this.ctx, tid, { abortOnHumanWait: true }),
          });
          if (tempRes.waitingHuman) {
            return this.recordHumanWaitFallback(cpPath, day, assistant, tempRes.threadId, nowIso, longUserMessages, missingSources);
          }
          threadId = tempRes.threadId;
          replyText = tempRes.text;
        } else {
          const preSendThreadId = assistant.bot.activeThreadId ?? null;
          let preSendItems: TranscriptItem[] = [];
          if (preSendThreadId) {
            try { preSendItems = this.ctx.store.read(preSendThreadId); } catch (readErr) {
              console.warn("[morningOrchestrator] pre-send transcript read skipped:", preSendThreadId, readErr);
            }
          }
          const sentAtMs = Date.now();
          params.countCall();
          const sent = await this.ctx.bots.sendMessage(assistant.bot.botId, { requestId: randomUUID(), text: prompt, creationSource: "schedule" });
          threadId = sent.thread.threadId;
          const settled = await waitForLocalThreadSettle(this.ctx, threadId, { abortOnHumanWait: true });
          if (settled.outcome === "waiting_human") {
            return this.recordHumanWaitFallback(cpPath, day, assistant, threadId, nowIso, longUserMessages, missingSources);
          }
          if (settled.outcome !== "ok") throw new Error(settled.thread.errorMessage || `项目助手执行失败（${settled.thread.status}）`);
          replyText = extractLatestAssistantReply(this.ctx.store.read(threadId), buildReplyAnchor(preSendThreadId, threadId, preSendItems, prompt, sentAtMs));
          if (!replyText) throw new Error("项目助手未返回有效简报正文");
        }
      } else {
        const client = getRemoteClient(assistant.nodeId);
        let preSendThreadId: string | null = null;
        let preSendItems: TranscriptItem[] = [];
        let isRemoteBusy = assistant.bot.status === "running" || assistant.bot.status === "maintaining";
        if (assistant.bot.activeThreadId) {
          try {
            const preDetail = await client.getThreadDetail(assistant.bot.activeThreadId, undefined, { tail: 20 });
            if (!preDetail.thread.archived) {
              if (hasRemoteHumanWait(preDetail) || preDetail.thread.autoResume || preDetail.thread.status === "running") {
                isRemoteBusy = true;
              } else {
                preSendItems = preDetail.items;
                preSendThreadId = assistant.bot.activeThreadId;
              }
            }
          } catch (err) {
            console.warn("[morningOrchestrator] remote pre-send inspect skipped:", assistant.bot.activeThreadId, err);
          }
        }
        if (isRemoteBusy && client.createThread && client.sendMessage) {
          params.countCall();
          const tempRes = await runRemoteTempBriefTurn({
            day, project: assistant.project, bot: assistant.bot, prompt,
            client: client as Parameters<typeof runRemoteTempBriefTurn>[0]["client"],
            waitSettle: (tid) => waitForRemoteThreadSettle(client, tid, assistant.machineLabel, this.ctx.shutdown?.signal),
          });
          if (tempRes.waitingHuman) {
            return this.recordHumanWaitFallback(cpPath, day, assistant, tempRes.threadId, nowIso, longUserMessages, missingSources);
          }
          threadId = tempRes.threadId;
          replyText = tempRes.text;
        } else {
          if (isRemoteBusy && assistant.bot.activeThreadId) {
            const preSettled = await waitForRemoteThreadSettle(client, assistant.bot.activeThreadId, assistant.machineLabel, this.ctx.shutdown?.signal);
            if (preSettled.waitingHuman) {
              return this.recordHumanWaitFallback(cpPath, day, assistant, assistant.bot.activeThreadId, nowIso, longUserMessages, missingSources);
            }
            preSendItems = preSettled.items;
            preSendThreadId = assistant.bot.activeThreadId;
          }
          const sentAtMs = Date.now();
          params.countCall();
          const sent = await client.sendBotMessage(assistant.bot.botId, { requestId: randomUUID(), text: prompt, creationSource: "schedule" });
          threadId = sent.thread.threadId;
          const detail = await waitForRemoteThreadSettle(client, threadId, assistant.machineLabel, this.ctx.shutdown?.signal);
          if (detail.waitingHuman) {
            return this.recordHumanWaitFallback(cpPath, day, assistant, threadId, nowIso, longUserMessages, missingSources);
          }
          if (detail.thread.status === "error" || detail.thread.status === "load_error") {
            throw new Error(detail.thread.errorMessage || `远程项目助手执行失败（${detail.thread.status}）`);
          }
          replyText = extractLatestAssistantReply(detail.items, buildReplyAnchor(preSendThreadId, threadId, preSendItems, prompt, sentAtMs));
          if (!replyText) throw new Error("远程项目助手未返回有效简报正文");
        }
      }
      if (briefStatus === "ok" && /无实质变化/.test(replyText) && replyText.split(/\r?\n/).length <= 2) briefStatus = "no_change";
      writeJsonAtomic(cpPath, buildCheckpointPayload({
        day, assistant, threadId, status: briefStatus, briefMarkdown: redactSecrets(replyText), nowIso, longUserMessages,
      }));
      return isSyntheticBrief ? "synthetic" : "generated";
    } catch (err) {
      missingSources.push({
        sourceKind: "project_assistant", label: assistant.project.name, machineLabel: assistant.machineLabel,
        nodeId: assistant.nodeId, projectId: assistant.project.projectId, failureKind: morningFailureKind(err, true),
        reason: redactSecrets(err instanceof Error ? err.message : String(err)), coveredUntil: nowIso,
      });
      return "missing";
    }
  }

  private async runOrchestrate(day: string, nowMs: number, deps: MorningOrchestrateDeps): Promise<MorningOrchestrationResult> {
    const existing = readFinalizedMorningBriefing(this.ctx.memory, day);
    if (existing.complete && existing.markdown) {
      return {
        status: "already_finalized", day, relPath: existing.relPath, companionRelPath: existing.companionRelPath,
        markdown: existing.markdown, companion: existing.companion, modelCalls: 0, projectAssistantCalls: 0,
        editorCalls: 0, projectBriefsReused: 0, projectBriefsGenerated: 0,
        missingSources: existing.companion?.missingSources ?? [], excludedMasterControlBots: [], reusedFinalized: true,
      };
    }

    const wallStartMs = Date.now();
    const startedAt = new Date(nowMs).toISOString();
    const prevStatus = readJsonSafe(morningStatusPath(this.ctx.dir, day), MorningOrchestrateStatusRecordSchema);
    const attemptCount = (prevStatus?.day === day ? (prevStatus.attemptCount ?? 1) : 0) + 1;
    const autoRetryCount = typeof deps.autoRetryAttempt === "number" ? deps.autoRetryAttempt : prevStatus?.day === day ? (prevStatus.autoRetryCount ?? 0) : 0;
    const missingSources: MorningMissingSource[] = [];
    let projectAssistantCalls = 0, editorCalls = 0, projectBriefsReused = 0, projectBriefsGenerated = 0;
    const refreshRunningLease = () => {
      const currentMs = nowMs + Math.max(0, Date.now() - wallStartMs);
      try {
        persistOrchestrateStatus(this.ctx.dir, {
          day, status: "running", startedAt, finishedAt: new Date(currentMs).toISOString(), attemptCount, autoRetryCount,
          ...buildMorningLeaseFields(currentMs),
          relPath: null, companionRelPath: null, projectBriefsGenerated, projectBriefsReused, missingSources,
        });
      } catch (statusErr) {
        console.warn("[morningOrchestrator] persist running lease failed:", statusErr);
      }
    };
    refreshRunningLease();

    const remoteSnapshots = new Map<string, Pick<KernelSnapshot, "projects" | "threads" | "bots" | "machine">>();
    const remoteConfigs = this.ctx.nodeConfigs().filter((n) => !n.isLocal);
    const remoteConfigsById = new Map(this.ctx.nodeConfigs().map((n) => [n.nodeId, n]));
    const remoteClients = new Map<string, RemoteBriefClientLike>();
    const getRemoteClient = (nodeId: string): RemoteBriefClientLike => {
      let c = remoteClients.get(nodeId);
      if (!c) {
        const cfg = remoteConfigsById.get(nodeId);
        if (!cfg) throw new Error(`未找到远程节点配置：${nodeId}`);
        c = deps.createRemoteBriefClient
          ? deps.createRemoteBriefClient(cfg)
          : deps.createRemoteClient
            ? (deps.createRemoteClient(cfg) as unknown as RemoteBriefClientLike)
            : makeDefaultRemoteBriefClient(this.ctx, cfg);
        remoteClients.set(nodeId, c);
      }
      return c;
    };
    const getRemoteSnapshot = async (nodeId: string) => {
      const cached = remoteSnapshots.get(nodeId);
      if (cached) return cached;
      try {
        const snap = await getRemoteClient(nodeId).snapshot();
        remoteSnapshots.set(nodeId, snap);
        return snap;
      } catch (err) {
        console.warn("[morningOrchestrator] remote snapshot failed:", nodeId, err);
        return null;
      }
    };
    const fleetCreateRemoteClient = (node: MachineNodeConfig): FleetClientLike => {
      const base = deps.createRemoteClient ? deps.createRemoteClient(node) : getRemoteClient(node.nodeId);
      return {
        ...base,
        snapshot: async (signal) => {
          const snap = await base.snapshot(signal);
          remoteSnapshots.set(node.nodeId, snap);
          return snap;
        },
        listBots: (signal) => base.listBots(signal),
        createBot: (body, signal) => base.createBot(body, signal),
        ...(typeof base.getBotRecipe === "function"
          ? { getBotRecipe: (botId: string, signal?: AbortSignal) => base.getBotRecipe!(botId, signal) }
          : {}),
        ...(typeof base.saveBotRecipe === "function"
          ? {
              saveBotRecipe: (botId: string, content: string, signal?: AbortSignal) =>
                base.saveBotRecipe!(botId, content, signal),
            }
          : {}),
        ...(typeof base.getProjectGitStatus === "function"
          ? { getProjectGitStatus: (projectId: string, signal?: AbortSignal) => base.getProjectGitStatus!(projectId, signal) }
          : {}),
        ...(typeof base.listProjectFiles === "function"
          ? {
              listProjectFiles: (projectId: string, dir?: string, signal?: AbortSignal) =>
                base.listProjectFiles!(projectId, dir, signal),
            }
          : {}),
        ...(typeof base.listRooms === "function"
          ? { listRooms: (includeArchived?: boolean) => base.listRooms!(includeArchived) }
          : {}),
        ...(typeof base.getRoom === "function"
          ? { getRoom: (roomId: string) => base.getRoom!(roomId) }
          : {}),
        ...(typeof base.getThreadDetail === "function"
          ? { getThreadDetail: (threadId: string, signal?: AbortSignal, page?: Parameters<NonNullable<FleetClientLike["getThreadDetail"]>>[2]) => base.getThreadDetail!(threadId, signal, page) }
          : {}),
      };
    };
    const sinceMs = resolveMorningWindowCursor(
      this.ctx.configDataDir ?? this.ctx.dir, day, nowMs, MorningOrchestrateStatusRecordSchema, readJsonSafe,
      (candDay) => readFinalizedMorningBriefing(this.ctx.memory, candDay).complete,
    );
    const window = morningActivityWindow(day, { sinceMs, untilMs: nowMs });
    const fleet = await ensureActiveProjectAssistants(this.ctx, {
      dailyScreen: { window, decisions: readMorningDecisionsLedgerDoc(this.ctx.memory), missingSources, readLocal: id => this.ctx.store.read(id), dataDir: this.ctx.dir },
      ...deps,
      nowMs,
      createRemoteClient: fleetCreateRemoteClient,
    });
    for (const off of fleet.offlineNodes) {
      missingSources.push({ sourceKind: "remote_node", label: off.machineLabel, ...off, reason: "这台机器未完整检查，" + off.reason });
    }
    const offlineNodeIds = new Set(fleet.offlineNodes.map((n) => n.nodeId));
    const cutoffMs = window.startMs;
    const reusedCoveredUntilMs: number[] = [];
    const briefOutcomes = await Promise.allSettled(
      fleet.assistants.map((assistant) =>
        this.collectSingleProjectBrief({
          day, cutoffMs, cutoffIso: window.startIso, untilMs: window.endMs, untilIso: window.endIso, nowIso: fleet.nowIso, assistant, deps,
          countCall: () => { projectAssistantCalls++; },
          getRemoteClient, getRemoteSnapshot, missingSources,
          onReusedCheckpoint: (coveredMs) => { reusedCoveredUntilMs.push(coveredMs); },
        }),
      ),
    );
    for (const outcome of briefOutcomes) {
      if (outcome.status !== "fulfilled") continue;
      if (outcome.value === "reused") projectBriefsReused++;
      else if (outcome.value === "generated") projectBriefsGenerated++;
    }
    refreshRunningLease();
    const allBriefs = readCheckpointedBriefs(this.ctx.dir, day).filter(brief =>
      fleet.assistants.some(a => a.nodeId === brief.nodeId && a.project.projectId === brief.projectId),
    );
    const localNodeId = this.ctx.nodeConfigs().find((n) => n.isLocal)?.nodeId ?? this.ctx.machine.machineId;
    const machineLabels = new Map<string, string>([
      [localNodeId, this.ctx.machine.displayName],
      ...remoteConfigs.map((c): [string, string] => [c.nodeId, c.label]),
    ]);
    const silentProjectTodos: SilentProjectTodoSummary[] = [];
    const silentCandidates = fleet.excludedProjects.filter(
      (e) => e.reason === "inactive_over_14d" && !QA_SANDBOX_NAME_RE.test(e.name) && !offlineNodeIds.has(e.nodeId),
    );
    await Promise.all(
      silentCandidates.map(async (proj) => {
        const planRes = await readProjectPlanTodosSafe({
          isLocal: proj.nodeId === localNodeId,
          isSilentProject: true,
          nodeId: proj.nodeId,
          projectId: proj.projectId,
          projectName: proj.name,
          cwd: proj.cwd,
          nowIso: fleet.nowIso,
          getRemoteClient,
          missingSources,
          isNonSoftwareMissingPlanOnly,
        });
        if (planRes.ok && planRes.pendingTodos.length > 0) {
          silentProjectTodos.push({
            nodeId: proj.nodeId,
            machineLabel: machineLabels.get(proj.nodeId) ?? proj.nodeId,
            projectId: proj.projectId,
            projectName: proj.name,
            cwd: proj.cwd,
            currentStage: planRes.currentStage,
            pendingTodos: planRes.pendingTodos,
          });
        }
      }),
    );
    silentProjectTodos.sort((a, b) => a.projectName.localeCompare(b.projectName));

    // Idle projects were screened, too. Never import their maintenance traffic as orphan work.
    const screenedIds = (node: string) => new Set([
      ...fleet.activeProjects.filter(p => p.nodeId === node).map(p => p.project.projectId),
      ...silentCandidates.filter(p => p.nodeId === node).map(p => p.projectId),
    ]);
    const localActiveProjectIds = screenedIds(localNodeId);
    const remoteSources: RemoteNodeRoomAndThreadSource[] = [];
    for (const cfg of remoteConfigs) {
      if (offlineNodeIds.has(cfg.nodeId)) continue;
      const snap = await getRemoteSnapshot(cfg.nodeId);
      if (!snap) continue;
      remoteSources.push({
        nodeId: cfg.nodeId,
        machineLabel: cfg.label,
        client: getRemoteClient(cfg.nodeId),
        snapshot: snap,
        activeProjectIds: screenedIds(cfg.nodeId),
      });
    }
    const { roomsSummary, orphanThreads } = await gatherRoomsAndOrphanThreadsWithRemotes({
      dir: this.ctx.dir,
      bus: this.ctx.bus,
      db: this.ctx.db,
      store: this.ctx.store,
      localActiveProjectIds,
      remoteNodes: remoteSources,
      cutoffMs,
      untilMs: window.endMs,
    });
    const botAndScheduleSummaries = await gatherBusinessBotsAndScheduleSummaries({
      windowStartMs: cutoffMs,
      windowEndMs: window.endMs,
      localNodeId,
      localMachineLabel: this.ctx.machine.displayName,
      localProjects: this.ctx.db.projects(),
      localBots: this.ctx.bots.list(),
      localThreads: this.ctx.db.threads(),
      localSchedules: this.ctx.db.schedules?.() ?? [],
      readLocalItems: (tid) => this.ctx.store.read(tid),
      botMemory: this.ctx.bots.memoryStore,
      remotes: remoteSources,
    });

    const kbRadarClips = gatherRadarAndClipsFromKb(this.ctx.memory, { day, nowMs });
    for (const m of kbRadarClips.missingMountSources) missingSources.push(m);
    let radarSummary = kbRadarClips.radarSummary;
    if (deps.readExternalRadarDigest) {
      try {
        const ext = await deps.readExternalRadarDigest(day);
        if (ext.ok && ext.summary.trim()) radarSummary = ext.summary.trim();
        else if (!ext.ok) missingSources.push({ sourceKind: "radar", label: "07:30 情报雷达", reason: ext.reason || "外部情报雷达不可用" });
      } catch (err) {
        missingSources.push({ sourceKind: "radar", label: "07:30 情报雷达", reason: err instanceof Error ? err.message : String(err) });
      }
    } else if (kbRadarClips.radarMissing) {
      missingSources.push({ sourceKind: "radar", label: "07:30 情报雷达", reason: "未检测到当日情报雷达文档" });
    }
    let clipsSummary = kbRadarClips.clipsSummary;
    if (deps.readPersonalClipsDigest && !kbRadarClips.clipProactiveDisabled) {
      try {
        const ext = await deps.readPersonalClipsDigest(day);
        if (ext.ok && ext.summary.trim()) clipsSummary = wrapUntrustedReferenceBlock("external-clips-digest", ext.summary.trim());
        else if (!ext.ok) missingSources.push({ sourceKind: "clips", label: "个人典藏与剪藏", reason: ext.reason || "个人剪藏暂不可用" });
      } catch (err) {
        missingSources.push({ sourceKind: "clips", label: "个人典藏与剪藏", reason: err instanceof Error ? err.message : String(err) });
      }
    }

    reconcileQueuedMorningFollowUps(this.ctx);
    const extraAnswered = deps.getAnsweredDecisionIds ? await deps.getAnsweredDecisionIds() : [];
    const extraSnoozed = deps.getSnoozedIds ? await deps.getSnoozedIds() : [];
    const { answeredIds, snoozedIds, subIdOwners, answeredArtifactVersions, decisionReceipts } =
      readAnsweredAndSnoozedSets(this.ctx, nowMs, extraAnswered, extraSnoozed);
    const opsAnomalies = gatherOpsAndRenewalAnomalies(this.ctx, nowMs, snoozedIds);
    const risks = collectMorningScheduleRisks({
      schedules: this.ctx.db.schedules?.(), notifications: this.ctx.db.notifications?.(), threads: this.ctx.db.threads(),
    }, localNodeId, this.ctx.machine.displayName, day, nowMs);
    for (const [nodeId, snapshot] of remoteSnapshots) {
      if (!offlineNodeIds.has(nodeId)) risks.push(...collectMorningScheduleRisks(snapshot, nodeId, machineLabels.get(nodeId) ?? nodeId, day, nowMs));
    }
    const recurringIssues = isMondayInShanghai(day) ? extractRecurringIssuesFromKb(this.ctx.memory) : [];
    const dailyUrgentReceipt = readDailyUrgentReceiptForMorning(this.ctx.memory, day);
    const readOnly = Boolean(deps.runMorningEditor && this.ctx.configDataDir && this.ctx.configDataDir !== this.ctx.dir);
    let evolutionPrompt: ReturnType<typeof collectMondayEvolutionPromptLines> | undefined;
    try {
      evolutionPrompt = collectMondayEvolutionPromptLines(this.ctx.configDataDir ?? this.ctx.dir, { day, nowMs, readOnly });
      for (const key of evolutionPrompt.deliveredIssueKeys) answeredIds.delete(`evo:${key}`);
      for (const line of evolutionPrompt.pendingRetireLines) {
        const match = /\[decisionId=(evo:retire:[^\]]+)\]/.exec(line);
        if (match) answeredIds.delete(match[1]);
      }
      recurringIssues.push(...evolutionPrompt.candidateLines, ...evolutionPrompt.pendingRetireLines);
    } catch {
      missingSources.push({ sourceKind: "ops", label: "自进化台账", reason: "返工候选与待重核条目读取失败" });
    }
    const sharedFactAlerts = auditSharedFactSyncForProjects({
      dataDir: this.ctx.configDataDir ?? this.ctx.dir,
      projects: this.ctx.db.projects(),
    }).map((f) => `- ${f.summaryLine}`);
    const recentActivityText = this.ctx.memory.readOptional("最近动态.md") ?? "";
    const previousCompanions = readRecentFinalizedCompanions(this.ctx.memory, day, 10);
    const pendingDecisionStreaks = collectRecentPendingDecisionStreaks(previousCompanions, answeredIds, snoozedIds);
    const projectsList = this.ctx.db.projects(), threadsList = this.ctx.db.threads(), readThreadItems = (tid: string) => this.ctx.store.read(tid);
    if (missingSources.length > 0) enrichMorningMissingSources(missingSources, this.ctx.dir, this.ctx.nodeConfigs(), nowMs);
    const editorPrompt = buildMorningEditorPrompt({
      dataDir: this.ctx.configDataDir ?? this.ctx.dir,
      day, nowMs, briefs: allBriefs, silentProjectTodos, missingSources, roomsSummary, orphanThreads, botAndScheduleSummaries,
      radarSummary, clipsSummary, opsAnomalies, recurringIssues, dailyUrgentReceipt,
      recheckAlerts: evolutionPrompt?.recheckLines, sharedFactAlerts, recentActivityText, answeredIds,
      snoozedIds, answeredArtifactVersions, overviewPendingText: this.ctx.memory.readOptional("总览.md") ?? "",
      pendingDecisionStreaks, previousCompanions, staleDays: deps.staleInventoryDays, projects: projectsList, threads: threadsList, readThreadItems,
    });

    refreshRunningLease();
    try {
      let editorRawText = "";
      if (deps.runMorningEditor) {
        const editorRes = await deps.runMorningEditor({
          day, entryId: MORNING_EDITOR_ENTRY_ID, modelId: MORNING_EDITOR_MODEL_ID, prompt: editorPrompt,
          briefs: allBriefs, missingSources, answeredDecisionIds: [...answeredIds], snoozedIds: [...snoozedIds],
        });
        if (!editorRes.synthetic) editorCalls++;
        editorRawText = editorRes.text;
      } else {
        editorCalls++;
        const systemProject = this.ctx.bots.ensureBotSystemProject(false);
        const editorThread = this.ctx.db.createThread(
          systemProject.projectId, MORNING_EDITOR_ENTRY_ID, `每日晨报主编 · ${day}`, MORNING_EDITOR_MODEL_ID,
          { originKind: "schedule", originId: `morning-editor:${day}` },
        );
        this.ctx.engine.sendMessage(editorThread.threadId, {
          requestId: randomUUID(), text: editorPrompt, modelId: MORNING_EDITOR_MODEL_ID, creationSource: "schedule",
        });
        const settled = await waitForLocalThreadSettle(this.ctx, editorThread.threadId, { abortOnHumanWait: true });
        if (settled.outcome === "waiting_human") {
          throw new Error("独立晨报主编意外进入人工等待状态，本次未打断，已中止定稿");
        }
        if (settled.outcome !== "ok") throw new Error(settled.thread.errorMessage || `独立晨报主编执行失败（${settled.thread.status}）`);
        editorRawText = extractLatestAssistantReply(this.ctx.store.read(editorThread.threadId), { promptText: editorPrompt });
        if (!editorRawText) throw new Error("独立晨报主编未返回有效定稿内容");
      }
      const parsedOutput = parseMorningEditorOutput(editorRawText);
      const builtCompanion = sanitizeAndBuildCompanion({
        rawCompanion: parsedOutput.companionRaw, day, nowIso: new Date().toISOString(),
        prepareCompanion: (companion) => enrichArtifactFingerprints(this.ctx, companion, localNodeId),
        missingSources, briefCount: allBriefs.length, answeredIds, snoozedIds, subIdOwners,
        answeredArtifactVersions, decisionReceipts,
      });
      const merged = mergeMorningScheduleRisks(parsedOutput.markdown, builtCompanion,
        filterPreviouslyDeliveredMorningScheduleRisks(risks, day, (previousDay) => readFinalizedMorningBriefing(this.ctx.memory, previousDay).companion));
      const foldedCompanion = postProcessCompanionPriority({
        companion: foldStaleMorningInventory(merged.companion, { day, staleDays: deps.staleInventoryDays, previousCompanions }),
        day, nowMs, staleDays: deps.staleInventoryDays, briefs: allBriefs, pendingDecisionStreaks, previousCompanions, opsAnomalies, dailyUrgentReceipt, markdown: merged.markdown, projects: projectsList, threads: threadsList, readThreadItems, answeredIds, snoozedIds, decisionReceipts,
      });
      const verified = sanitizeAndVerifyMorningArtifacts(merged.markdown, foldedCompanion);
      const mdRelPath = morningReportRelPath(day);
      const compRelPath = morningCompanionRelPath(day);
      const preCommitResult = await this.ctx.memory.runWriteTransaction(async (): Promise<MorningOrchestrationResult | null> => {
        await this.ctx.memory.prepareForWrite?.();
        const preCommit = readFinalizedMorningBriefing(this.ctx.memory, day);
        if (preCommit.complete && preCommit.markdown) {
          return {
            status: "already_finalized", day, relPath: preCommit.relPath, companionRelPath: preCommit.companionRelPath,
            markdown: preCommit.markdown, companion: preCommit.companion,
            modelCalls: projectAssistantCalls + editorCalls, projectAssistantCalls, editorCalls,
            projectBriefsReused, projectBriefsGenerated,
            missingSources: preCommit.companion?.missingSources ?? [],
            excludedMasterControlBots: fleet.excludedMasterControlBots, reusedFinalized: true,
          };
        }
        this.ctx.memory.applyBatchChanges(
          [{ relPath: mdRelPath, content: verified.markdown }, { relPath: compRelPath, content: verified.companionJson }],
          { by: "morning-editor", summary: `每日晨报定稿 ${day}`, kind: "morning_briefing" },
        );
        if (!readOnly && evolutionPrompt?.deliveredIssueKeys.length) {
          const deliveredInReport = evolutionPrompt.deliveredIssueKeys.filter(
            (key) =>
              verified.companion.featuredDecisions.some((d) => d.decisionId === `evo:${key}`) ||
              Boolean(verified.companion.shelvedItems?.some((s) => (s.decisionId ?? s.id) === `evo:${key}`)) ||
              verified.markdown.includes(`evo:${key}`) ||
              verified.markdown.includes(`[${key}]`),
          );
          if (deliveredInReport.length) {
            try {
              markMondayEvolutionProposalsDelivered(this.ctx.dir, deliveredInReport, day, nowMs, evolutionPrompt.crossProjectSnapshots);
            } catch {
              console.warn("[morning] 自进化台账投递时间写入失败，本次未开启过期计时");
            }
          }
        }
        await this.ctx.memory.flushPending?.();
        return null;
      });
      const finalizedCursorStartedAt =
        reusedCoveredUntilMs.length > 0 ? new Date(Math.min(nowMs, ...reusedCoveredUntilMs)).toISOString() : startedAt;
      if (preCommitResult) {
        const finishedAt = new Date(nowMs + Math.max(0, Date.now() - wallStartMs)).toISOString();
        persistOrchestrateStatus(this.ctx.dir, { day, status: "finalized", startedAt: finalizedCursorStartedAt, finishedAt, attemptCount, autoRetryCount, bootId: CURRENT_BOOT_ID, heartbeatAt: finishedAt, relPath: preCommitResult.relPath, companionRelPath: preCommitResult.companionRelPath, projectBriefsGenerated, projectBriefsReused, missingSources: preCommitResult.missingSources });
        return preCommitResult;
      }
      this.ctx.publishMemory?.("morning_briefing_finalized", true);
      const finishedAt = new Date(nowMs + Math.max(0, Date.now() - wallStartMs)).toISOString();
      persistOrchestrateStatus(this.ctx.dir, { day, status: "finalized", startedAt: finalizedCursorStartedAt, finishedAt, attemptCount, autoRetryCount, bootId: CURRENT_BOOT_ID, heartbeatAt: finishedAt, relPath: mdRelPath, companionRelPath: compRelPath, projectBriefsGenerated, projectBriefsReused, missingSources: verified.companion.missingSources });
      await this.sendFeishuDigestForDay(day, deps);
      return { status: "finalized", day, relPath: mdRelPath, companionRelPath: compRelPath, markdown: verified.markdown, companion: verified.companion, modelCalls: projectAssistantCalls + editorCalls, projectAssistantCalls, editorCalls, projectBriefsReused, projectBriefsGenerated, missingSources: verified.companion.missingSources, excludedMasterControlBots: fleet.excludedMasterControlBots, reusedFinalized: false };
    } catch (err) {
      const message = redactSecrets(err instanceof Error ? err.message : String(err));
      try {
        const finishedAt = new Date(nowMs + Math.max(0, Date.now() - wallStartMs)).toISOString();
        persistOrchestrateStatus(this.ctx.dir, {
          day, status: "failed", startedAt, finishedAt, attemptCount, autoRetryCount, bootId: CURRENT_BOOT_ID, heartbeatAt: finishedAt,
          relPath: null, companionRelPath: null, projectBriefsGenerated, projectBriefsReused, missingSources, error: message,
        });
      } catch (statusErr) {
        console.warn("[morningOrchestrator] persist failure status failed:", statusErr);
      }
      throw err;
    }
  }
}
