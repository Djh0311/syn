import { isSafePureLaborWorkflow } from "../memory/workflows";
import { httpError } from "../db";
import fs from "node:fs";
import path from "node:path";
import type { ProjectRecord, QueueMessageRequest, ThreadRecord, TranscriptItem } from "../../shared/protocol";
import { deriveTurnCallerRole } from "../../shared/contracts/synHubAuthz";
import type { Entry } from "../acpEntries";
import {
  assertEntryModelEnabled, isPureLaborCatalogModel, evaluateResolvedProjectSensitivity,
  type ModelEnablementCheckOptions,
  type SensitiveSourceDescriptor,
} from "../gateway/modelEnablementGuard";
import type { EngineHost } from "./types";

const THREAD_REFERENCE_RE = /@thread:([a-zA-Z0-9_-]+)/g;
const MAX_REFERENCED_THREADS = 5;
const MAX_TRAVERSED_THREADS = 256;
const TRUNCATED_LINEAGE_REASON = "引用或继承谱系超过核验上限，为防敏感信息外泄保守按敏感项目保护";

export interface SensitiveLineageLock {
  reason: string;
  lockedAt: string;
}

interface ThreadMetaSensitivitySlice {
  parentThreadId?: string | null;
  sensitiveLineageLocked?: SensitiveLineageLock;
}

export interface ThreadSensitivityContext {
  workflows?: { listWorkflows(): { items: import("../../shared/protocol").WorkflowItem[] } };
  db: {
    project(id: string): ProjectRecord;
    projects?: () => ProjectRecord[];
    thread?: (id: string) => ThreadRecord;
    threads?: () => ThreadRecord[];
    bot?: (id: string) => { projectId?: string | null; name?: string | null; activeThreadId?: string | null } | undefined;
  };
  bots?: {
    get?: (botId: string) => { projectId?: string | null; name?: string | null; activeThreadId?: string | null } | undefined;
  };
  store?: { read(threadId: string): readonly TranscriptItem[] };
  readItems?: (threadId: string) => readonly TranscriptItem[];
  findBot?: (botId?: string | null) => { projectId?: string | null; name?: string | null } | undefined;
  findThread?: (threadId?: string | null) => ThreadRecord | undefined;
  dir?: string;
  kbDir?: string | null;
  meta?: {
    safeSettings?: () => { kbDir?: string | null } | undefined;
    read?: () => { threads?: Record<string, ThreadMetaSensitivitySlice> } | undefined;
    lockSensitiveLineage?: (id: string, reason: string) => void;
  };
  engine?: {
    items?: (threadId: string) => readonly TranscriptItem[];
    meta?: {
      safeSettings?: () => { kbDir?: string | null } | undefined;
      read?: () => { threads?: Record<string, ThreadMetaSensitivitySlice> } | undefined;
      lockSensitiveLineage?: (id: string, reason: string) => void;
    };
  };
}

export interface ThreadSensitivityResult {
  sensitive: boolean;
  reason: string | null;
  sources: SensitiveSourceDescriptor[];
}

function readProjectSafe(ctx: ThreadSensitivityContext, projectId: string): ProjectRecord | undefined {
  if (typeof ctx.db?.project !== "function") return undefined;
  try {
    return ctx.db.project(projectId);
  } catch (error) {
    if ((error as { status?: number })?.status === 404) return undefined;
    console.warn(
      `[SensitiveReferenceGuard] failed to read project ${projectId}:`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

function readBotBindingProjectId(dir: string | undefined, botId: string): string | undefined {
  if (!dir) return undefined;
  const bindingsFile = path.join(dir, "bots", "bindings.json");
  if (!fs.existsSync(bindingsFile)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(bindingsFile, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const entry = (parsed as Record<string, unknown>)[botId];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
    const pid = (entry as { projectId?: unknown }).projectId;
    return typeof pid === "string" && pid.trim() ? pid.trim() : undefined;
  } catch (error) {
    console.warn(
      `[SensitiveReferenceGuard] failed to read bots/bindings.json for bot ${botId}:`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

function readBotSafe(
  ctx: ThreadSensitivityContext,
  botId: string | null | undefined,
): { projectId?: string | null; name?: string | null; activeThreadId?: string | null } | undefined {
  if (!botId) return undefined;
  let bot: { projectId?: string | null; name?: string | null; activeThreadId?: string | null } | undefined;
  try {
    if (typeof ctx.findBot === "function") bot = ctx.findBot(botId);
    if (!bot && typeof ctx.bots?.get === "function") bot = ctx.bots.get(botId);
    if (!bot && typeof ctx.db?.bot === "function") bot = ctx.db.bot(botId);
  } catch (error) {
    if ((error as { status?: number })?.status !== 404) {
      console.warn(
        `[SensitiveReferenceGuard] failed to inspect bot ${botId}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const boundProjectId = bot?.projectId?.trim() || readBotBindingProjectId(ctx.dir, botId);
  if (boundProjectId) {
    return { name: bot?.name, activeThreadId: bot?.activeThreadId, projectId: boundProjectId };
  }
  return bot;
}

function readThreadSafe(
  ctx: ThreadSensitivityContext,
  threadId: string | null | undefined,
): ThreadRecord | undefined {
  if (!threadId) return undefined;
  try {
    if (typeof ctx.findThread === "function") return ctx.findThread(threadId);
    if (typeof ctx.db?.thread === "function") return ctx.db.thread(threadId);
  } catch (error) {
    if ((error as { status?: number })?.status !== 404) {
      console.warn(
        `[SensitiveReferenceGuard] failed to read thread ${threadId}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return undefined;
}

function readTranscriptItemsSafe(
  ctx: ThreadSensitivityContext,
  threadId: string,
): readonly TranscriptItem[] {
  try {
    if (ctx.store && typeof ctx.store.read === "function") return ctx.store.read(threadId);
    if (typeof ctx.readItems === "function") return ctx.readItems(threadId);
    if (ctx.engine && typeof ctx.engine.items === "function") return ctx.engine.items(threadId);
  } catch (error) {
    console.warn(
      `[SensitiveReferenceGuard] failed to read transcript for thread ${threadId}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
  return [];
}

function resolveKbDir(ctx: ThreadSensitivityContext): string | null | undefined {
  return ctx.kbDir ?? ctx.meta?.safeSettings?.()?.kbDir ?? ctx.engine?.meta?.safeSettings?.()?.kbDir;
}

function resolveParentThreadId(ctx: ThreadSensitivityContext, thread: ThreadRecord): string | undefined {
  const direct = (thread as { parentThreadId?: string | null }).parentThreadId?.trim();
  if (direct) return direct;
  const fromMeta =
    ctx.meta?.read?.()?.threads?.[thread.threadId]?.parentThreadId?.trim() ??
    ctx.engine?.meta?.read?.()?.threads?.[thread.threadId]?.parentThreadId?.trim();
  return fromMeta || undefined;
}

function resolveSensitiveLineageLock(
  ctx: ThreadSensitivityContext,
  threadId: string,
): SensitiveLineageLock | undefined {
  return (
    ctx.meta?.read?.()?.threads?.[threadId]?.sensitiveLineageLocked ??
    ctx.engine?.meta?.read?.()?.threads?.[threadId]?.sensitiveLineageLocked
  );
}

/**
 * Collects cross-thread `@thread:` references (from both `referencedThreadIds` and inline prompt text)
 * eligible to be injected into the outgoing prompt.
 */
export function collectReferencedThreads(
  host: EngineHost,
  threadId: string,
  req: Pick<QueueMessageRequest, "referencedThreadIds" | "text">,
): ThreadRecord[] {
  const refs = [
    ...new Set([
      ...(req.referencedThreadIds ?? []),
      ...Array.from(req.text.matchAll(THREAD_REFERENCE_RE), (m) => m[1]),
    ]),
  ];
  if (!refs.length) return [];

  const currentThread = host.db.thread(threadId);
  const currentProject = readProjectSafe(host, currentThread.projectId);
  if (!currentProject) return [];

  const machineId = currentProject.machineId;
  const projects = host.db.projects().filter((p) => p.machineId === machineId);
  const localProjects = new Set(projects.filter((p) => !p.isSystem).map((p) => p.projectId));
  const systemProjects = new Set(projects.filter((p) => p.isSystem).map((p) => p.projectId));
  const records = new Map(host.db.threads().map((t) => [t.threadId, t]));
  const referenced: ThreadRecord[] = [];

  for (const key of refs) {
    const candidate = records.get(key);
    if (
      key !== threadId &&
      candidate &&
      candidate.originKind !== "room" &&
      (localProjects.has(candidate.projectId) ||
        (systemProjects.has(candidate.projectId) && candidate.originKind === "bot"))
    ) {
      referenced.push(candidate);
    }
    if (referenced.length === MAX_REFERENCED_THREADS) break;
  }
  return referenced;
}

function makeSourceCollector(ctx: ThreadSensitivityContext, excludeProjectId?: string) {
  const projectById = new Map<string, ProjectRecord>(
    typeof ctx.db?.projects === "function" ? ctx.db.projects().map((p) => [p.projectId, p]) : [],
  );
  const seenProjectIds = new Set<string>(excludeProjectId ? [excludeProjectId] : []);
  const visitedThreads = new Set<string>();
  const sources: SensitiveSourceDescriptor[] = [];
  let truncated = false;
  let truncatedSourcePushed = false;
  let lockedLineage: SensitiveLineageLock | undefined;
  let lockedSourcePushed = false;

  const pushProject = (projectId: string | null | undefined, labelSuffix: string) => {
    if (!projectId || seenProjectIds.has(projectId)) return;
    seenProjectIds.add(projectId);
    const proj = projectById.get(projectId) ?? readProjectSafe(ctx, projectId);
    if (!proj) return;
    sources.push({
      projectName: proj.name,
      projectCwd: proj.cwd,
      label: proj.name ? `${proj.name} · ${labelSuffix}` : labelSuffix,
    });
  };

  const recordLockedLineage = (lock: SensitiveLineageLock | undefined) => {
    if (!lock) return;
    if (!lockedLineage) lockedLineage = lock;
    if (!lockedSourcePushed) {
      lockedSourcePushed = true;
      sources.push({
        projectName: "production",
        label: lock.reason || "已锁定敏感继承来源",
      });
    }
  };

  const recordTruncated = () => {
    truncated = true;
    if (!truncatedSourcePushed) {
      truncatedSourcePushed = true;
      sources.push({
        projectName: "production",
        label: TRUNCATED_LINEAGE_REASON,
      });
    }
  };

  type QueueNode = {
    thread: ThreadRecord;
    includeOwnProject: boolean;
    labelPrefix?: string;
  };
  const queue: QueueNode[] = [];
  let queueHead = 0;

  const enqueueThread = (
    thread: ThreadRecord | undefined,
    includeOwnProject: boolean,
    labelPrefix?: string,
  ) => {
    if (!thread || visitedThreads.has(thread.threadId)) return;
    if (visitedThreads.size >= MAX_TRAVERSED_THREADS) {
      recordTruncated();
      return;
    }
    visitedThreads.add(thread.threadId);
    queue.push({ thread, includeOwnProject, labelPrefix });
  };

  const pushBotProject = (botId: string | null | undefined, contextLabel: string) => {
    const bot = readBotSafe(ctx, botId);
    if (!bot) return;
    const botLabel = bot.name?.trim() ? `Bot「${bot.name.trim()}」` : `Bot(${botId})`;
    if (bot.projectId) {
      pushProject(bot.projectId, `${botLabel}所属项目 · ${contextLabel}`);
    }
    if (bot.activeThreadId && !visitedThreads.has(bot.activeThreadId)) {
      const botActiveThread = readThreadSafe(ctx, bot.activeThreadId);
      if (botActiveThread) {
        if (!bot.projectId && botActiveThread.projectId) {
          pushProject(botActiveThread.projectId, `${botLabel}活跃会话项目 · ${contextLabel}`);
        }
        enqueueThread(botActiveThread, true, `${botLabel}活跃会话`);
      }
    }
  };

  const drainQueue = () => {
    while (queueHead < queue.length) {
      const { thread, includeOwnProject, labelPrefix } = queue[queueHead++];
      const contextLabel = labelPrefix ? `${labelPrefix} · ${thread.title}` : thread.title;
      recordLockedLineage(resolveSensitiveLineageLock(ctx, thread.threadId));
      if (includeOwnProject) {
        pushProject(thread.projectId, contextLabel);
      }
      pushBotProject(thread.botId, contextLabel);

      // Direct inheritance edges (previousThreadId / parentThreadId) take priority over old transcript references.
      if (thread.previousThreadId && !visitedThreads.has(thread.previousThreadId)) {
        const prev = readThreadSafe(ctx, thread.previousThreadId);
        if (prev) {
          enqueueThread(prev, true);
        }
      }

      const parentId = resolveParentThreadId(ctx, thread);
      if (parentId && !visitedThreads.has(parentId)) {
        const parent = readThreadSafe(ctx, parentId);
        if (parent) {
          enqueueThread(parent, true);
        }
      }

      const items = readTranscriptItemsSafe(ctx, thread.threadId);
      for (const item of items) {
        if (item.type !== "user") continue;
        for (const workflow of item.workflows ?? []) {
          const separator = workflow.id.indexOf(":");
          if (separator > 0) pushProject(workflow.id.slice(0, separator), "历史工作流");
        }
        for (const ref of item.referencedThreads ?? []) {
          if (ref.projectId) {
            pushProject(ref.projectId, `历史引用 · ${ref.title}`);
          }
          if (ref.threadId && ref.threadId !== thread.threadId && !visitedThreads.has(ref.threadId)) {
            const refThread = readThreadSafe(ctx, ref.threadId);
            if (refThread) {
              enqueueThread(refThread, true, "历史引用");
            }
          }
        }
        if (typeof item.text === "string" && item.text.includes("@thread:")) {
          for (const match of item.text.matchAll(THREAD_REFERENCE_RE)) {
            const refId = match[1];
            if (!refId || refId === thread.threadId || visitedThreads.has(refId)) continue;
            const refThread = readThreadSafe(ctx, refId);
            if (refThread) {
              enqueueThread(refThread, true, "历史引用");
            }
          }
        }
      }
    }
  };

  const scanThreadHistoryAndLineage = (
    thread: ThreadRecord,
    includeOwnProject: boolean,
    labelPrefix?: string,
  ) => {
    enqueueThread(thread, includeOwnProject, labelPrefix);
    drainQueue();
  };

  return {
    sources,
    pushBotProject,
    enqueueThread,
    drainQueue,
    scanThreadHistoryAndLineage,
    isTruncated: () => truncated,
    getLockedLineage: () => lockedLineage,
  };
}

/**
 * Collects sensitivity descriptors from all referenced threads' owning projects, bound bot projects,
 * persisted historical references, and full ancestor/predecessor lineages via cycle-safe BFS.
 */
export function collectReferencedSensitiveSources(
  ctx: ThreadSensitivityContext,
  referenced: readonly ThreadRecord[],
): SensitiveSourceDescriptor[] {
  if (!referenced.length) return [];
  const collector = makeSourceCollector(ctx);
  for (const refThread of referenced) {
    collector.enqueueThread(refThread, true);
  }
  collector.drainQueue();
  return collector.sources;
}

function collectThreadSensitiveReport(
  ctx: ThreadSensitivityContext,
  thread: ThreadRecord,
  referenced?: readonly ThreadRecord[],
): {
  sources: SensitiveSourceDescriptor[];
  truncated: boolean;
  lockedLineage?: SensitiveLineageLock;
} {
  const collector = makeSourceCollector(ctx, thread.projectId);
  // Prioritize current-turn explicit references ahead of historical transcript references so 255+ old refs can never crowd them out.
  for (const refThread of referenced ?? []) {
    collector.enqueueThread(refThread, true, "当轮引用");
  }
  collector.enqueueThread(thread, false);
  collector.drainQueue();
  return {
    sources: collector.sources,
    truncated: collector.isTruncated(),
    lockedLineage: collector.getLockedLineage(),
  };
}

/**
 * Aggregates ALL additional sensitivity sources for a thread beyond its direct `thread.projectId`:
 * 1. Explicit cross-thread references supplied for the current turn (prioritized first in BFS).
 * 2. Persistent `sensitiveLineageLocked` records (surviving parentThreadId unbind).
 * 3. Current thread's bound Bot's own project (`bot.projectId`) and direct `previousThreadId`/`parentThreadId` lineage.
 * 4. Transitive historical persisted `@thread:` references (cycle-safe BFS up to 256 nodes; fail-closed on truncation).
 */
export function collectThreadSensitiveSources(
  ctx: ThreadSensitivityContext,
  thread: ThreadRecord,
  referenced?: readonly ThreadRecord[],
): SensitiveSourceDescriptor[] {
  return collectThreadSensitiveReport(ctx, thread, referenced).sources;
}

/**
 * Authoritative thread-level sensitivity evaluation shared by turn model guards, room subchannel
 * execution, gateway `X-Syn-Sensitive-Project: 1` header tagging, and `/btw` side-question routing.
 */
export function evaluateThreadSensitivity(
  ctx: ThreadSensitivityContext,
  threadOrId: ThreadRecord | string,
  opts?: {
    referenced?: readonly ThreadRecord[];
    text?: string;
    workflowIds?: readonly string[];
  },
): ThreadSensitivityResult {
  const thread = typeof threadOrId === "string" ? readThreadSafe(ctx, threadOrId) : threadOrId;
  if (!thread) {
    return { sensitive: false, reason: null, sources: [] };
  }
  const kbDir = resolveKbDir(ctx);
  const primaryProj = readProjectSafe(ctx, thread.projectId);
  const referenced = [...(opts?.referenced ?? [])];
  for (const match of opts?.text?.matchAll(THREAD_REFERENCE_RE) ?? []) {
    const ref = readThreadSafe(ctx, match[1]);
    if (ref) referenced.push(ref);
  }
  const report = collectThreadSensitiveReport(ctx, thread, referenced);
  const additionalSources = report.sources;
  const allSources: SensitiveSourceDescriptor[] = [
    ...(primaryProj
      ? [{ projectName: primaryProj.name, projectCwd: primaryProj.cwd, label: primaryProj.name }]
      : []),
    ...additionalSources,
  ];

  if (opts?.workflowIds?.length) {
    const items = ctx.workflows?.listWorkflows().items ?? [];
    for (const id of opts.workflowIds) {
      const item = items.find((w) => w.id === id);
      if (!item || !isSafePureLaborWorkflow(item)) {
        return { sensitive: true, reason: "纯苦力仅允许脱敏通用工作流", sources: allSources };
      }
    }
  }
  const primaryEval = evaluateResolvedProjectSensitivity({
    projectName: primaryProj?.name,
    projectCwd: primaryProj?.cwd,
    dataDir: ctx.dir,
    kbDir,
  });
  if (primaryEval.sensitive) {
    return {
      sensitive: true,
      reason: primaryEval.reason,
      sources: allSources,
    };
  }
  if (report.lockedLineage) {
    return {
      sensitive: true,
      reason: report.lockedLineage.reason || "该对话曾绑定或继承敏感上下文，已锁定敏感项目保护限制",
      sources: allSources,
    };
  }
  for (const source of additionalSources) {
    if (source.label === TRUNCATED_LINEAGE_REASON) continue;
    const srcEval = evaluateResolvedProjectSensitivity({
      projectName: source.projectName,
      projectCwd: source.projectCwd,
      dataDir: ctx.dir,
      kbDir,
    });
    if (srcEval.sensitive) {
      const baseReason = srcEval.reason ?? "敏感项目默认禁用外部高危「纯苦力」公益站模型";
      const label = source.label?.trim();
      return {
        sensitive: true,
        reason: label ? `${baseReason}（敏感来源：${label}）` : `${baseReason}（包含敏感上下文来源）`,
        sources: allSources,
      };
    }
  }
  if (report.truncated) {
    return {
      sensitive: true,
      reason: TRUNCATED_LINEAGE_REASON,
      sources: allSources,
    };
  }
  return { sensitive: false, reason: null, sources: allSources };
}

/** Convenience boolean predicate for `X-Syn-Sensitive-Project: 1` gateway header injection. */
export function isThreadSensitive(
  ctx: ThreadSensitivityContext,
  threadOrId: ThreadRecord | string,
  referenced?: readonly ThreadRecord[],
): boolean {
  return evaluateThreadSensitivity(ctx, threadOrId, { referenced }).sensitive;
}

export function buildThreadGuardOptions(
  ctx: ThreadSensitivityContext,
  thread: ThreadRecord,
  effort?: string | null,
  referenced?: readonly ThreadRecord[],
  opts?: { creationSource?: string | null; account?: string | null },
): ModelEnablementCheckOptions {
  const proj = readProjectSafe(ctx, thread.projectId);
  const additionalSources = collectThreadSensitiveSources(ctx, thread, referenced);
  const metaThread = ctx.meta?.read?.()?.threads?.[thread.threadId];
  const accountOverride = (ctx.meta as { getAccountOverride?: (id: string) => { account?: string | null } | undefined } | undefined)
    ?.getAccountOverride?.(thread.threadId)?.account;
  const resolvedAccount = opts?.account ?? accountOverride ?? undefined;
  const parentBotId = thread.botId
    ? (ctx.db as { bots?: () => { botId: string; parentBotId?: string | null }[] }).bots?.().find((b) => b.botId === thread.botId)?.parentBotId ?? null
    : null;
  return {
    dir: ctx.dir,
    effort,
    projectId: thread.projectId,
    projectName: proj?.name,
    projectCwd: proj?.cwd,
    kbDir: resolveKbDir(ctx),
    caller: {
      role: deriveTurnCallerRole({
        originKind: thread.originKind,
        parentThreadId: metaThread?.parentThreadId ?? thread.parentThreadId,
        ...(parentBotId ? { parentBotId } : {}),
        creationSource: opts?.creationSource,
      }),
      projectId: thread.projectId,
      ...(thread.botId ? { botId: thread.botId } : {}),
    },
    ...(resolvedAccount ? { account: resolvedAccount } : {}),
    ...(additionalSources.length ? { additionalSources } : {}),
  };
}

/**
 * Re-validates model enablement after merging the current thread's project, bound Bot project,
 * historical persisted references, and current-turn `@thread:` references.
 * Only external high-risk pure_labor pools are blocked by sensitivity; normal trusted models retain access.
 */
export function assertTurnModelAllowedWithReferences(
  host: EngineHost,
  thread: ThreadRecord,
  entry: Entry,
  req: Pick<QueueMessageRequest, "modelId" | "effort" | "workflowIds">,
  referenced: readonly ThreadRecord[],
): void {
  const liveSessionModel = entry.id !== "lenny" ? host.sessions.get(thread.threadId)?.model : undefined;
  const modelToCheck =
    req.modelId !== undefined
      ? (req.modelId ?? entry.defaultModelId)
      : (thread.modelId ?? liveSessionModel ?? entry.defaultModelId);
  if (!modelToCheck) return;
  const effort = req.effort ?? host.meta.read().threads[thread.threadId]?.effort;
  const guard = buildThreadGuardOptions(host, thread, effort, referenced);
  assertEntryModelEnabled(entry, modelToCheck, guard);
  if (req.workflowIds?.length && isPureLaborCatalogModel(modelToCheck, guard)) {
    const items = host.getStartupContextProvider()?.resolveWorkflows?.(thread.threadId, req.workflowIds) ?? [];
    if (req.workflowIds.some((id) => !items.some((item) => item.id === id && isSafePureLaborWorkflow(item)))) {
      throw httpError(403, "纯苦力仅允许脱敏通用工作流");
    }
  }
}

export function collectParentChainSensitiveSources(
  ctx: ThreadSensitivityContext,
  parentThreadId: string | null | undefined,
  excludeProjectId?: string,
): SensitiveSourceDescriptor[] {
  const cleanParentId = parentThreadId?.trim();
  if (!cleanParentId) return [];
  const parent = readThreadSafe(ctx, cleanParentId);
  if (!parent) return [];
  const collector = makeSourceCollector(ctx, excludeProjectId);
  collector.scanThreadHistoryAndLineage(parent, true);
  return collector.sources;
}

/**
 * Validates model enablement & sensitivity for newly created threads (including subagents with
 * `parentThreadId` and cross-project handoffs carrying `sourceThread`).
 */
export function assertNewThreadModelAllowed(
  ctx: ThreadSensitivityContext,
  params: {
    entry: Entry;
    modelId?: string | null;
    projectId: string;
    effort?: string | null;
    botId?: string | null;
    parentThreadId?: string | null;
    sourceThread?: ThreadRecord | null;
  },
): void {
  const targetProject = readProjectSafe(ctx, params.projectId);
  const collector = makeSourceCollector(ctx, params.projectId);
  if (params.botId) {
    collector.pushBotProject(params.botId, "新建会话");
  }
  if (params.parentThreadId?.trim()) {
    const parent = readThreadSafe(ctx, params.parentThreadId.trim());
    if (parent) {
      collector.scanThreadHistoryAndLineage(parent, true);
    }
  }
  if (params.sourceThread) {
    collector.scanThreadHistoryAndLineage(params.sourceThread, true);
  }
  assertEntryModelEnabled(params.entry, params.modelId ?? params.entry.defaultModelId, {
    dir: ctx.dir,
    effort: params.effort,
    projectId: params.projectId,
    projectName: targetProject?.name,
    projectCwd: targetProject?.cwd,
    kbDir: resolveKbDir(ctx),
    caller: {
      role: params.parentThreadId?.trim() ? "subagent" : "main",
      projectId: params.projectId,
      ...(params.botId ? { botId: params.botId } : {}),
    },
    ...(collector.sources.length ? { additionalSources: collector.sources } : {}),
  });
}

/**
 * Validates `PATCH /api/threads/:id` whenever model, entry, effort, or `parentThreadId` changes,
 * preventing both stale-thread sensitivity bypass and post-creation parent-link laundering.
 */
export function assertThreadNotBypassingSensitivity(
  ctx: ThreadSensitivityContext,
  params: {
    thread: ThreadRecord;
    entry: Entry;
    modelId?: string | null;
    effort?: string | null;
    nextParentThreadId?: string | null;
  },
): void {
  const modelToCheck = params.modelId ?? params.thread.modelId ?? params.entry.defaultModelId;
  if (!modelToCheck) return;
  const baseGuard = buildThreadGuardOptions(ctx, params.thread, params.effort);
  const nextParentSources = params.nextParentThreadId
    ? collectParentChainSensitiveSources(ctx, params.nextParentThreadId, params.thread.projectId)
    : [];
  const mergedAdditional = [
    ...(baseGuard.additionalSources ?? []),
    ...nextParentSources,
  ];
  assertEntryModelEnabled(params.entry, modelToCheck, {
    ...baseGuard,
    ...(mergedAdditional.length ? { additionalSources: mergedAdditional } : {}),
  });
}

/**
 * Permanently locks sensitivity metadata onto a thread before its `parentThreadId` is detached
 * or reassigned, preventing post-unbind laundering into external `pure_labor` pools.
 */
export function lockThreadSensitivityBeforeParentChange(
  ctx: ThreadSensitivityContext,
  thread: ThreadRecord,
): void {
  const currentParentId = resolveParentThreadId(ctx, thread);
  if (!currentParentId) return;
  const evalBefore = evaluateThreadSensitivity(ctx, thread);
  if (!evalBefore.sensitive) return;
  const lockReason = evalBefore.reason ?? "该对话曾绑定敏感父对话，解绑后仍保留敏感项目保护限制";
  if (typeof ctx.meta?.lockSensitiveLineage === "function") {
    ctx.meta.lockSensitiveLineage(thread.threadId, lockReason);
  } else if (typeof ctx.engine?.meta?.lockSensitiveLineage === "function") {
    ctx.engine.meta.lockSensitiveLineage(thread.threadId, lockReason);
  }
}
