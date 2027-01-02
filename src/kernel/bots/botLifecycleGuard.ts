import path from "node:path";
import fs from "node:fs";
import {
  BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE,
  BOT_THREAD_DELETE_FORBIDDEN_MESSAGE,
  PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE,
  isBotOwnedThread,
  isExpertSubagentBot,
  isProjectAssistantGroupBot,
  isProtectedBotRecord,
  isRolloverRetiredThread,
  type ProtectedBotLike,
} from "../../shared/contracts/botLifecycle";
import { MASTER_ASSISTANT_BOT_ID } from "../../shared/contracts/mascot";
import type { BotRecord, CreateBotRequest, ProjectRecord, ThreadRecord } from "../../shared/protocol";
import type { IndexDb } from "../db";
import type { EventBus } from "../eventBus";
import {
  resolveProjectAssistantDefaults,
  invalidateProjectAssistantCache,
  isDedicatedProjectAssistantBot,
} from "../memory/projectAssistantFleet";
import { isProjectArchived } from "../projectLifecycle";
import { PROJECT_ASSISTANT_RECIPE_MARKER, buildProjectAssistantRecipe } from "./projectAssistantRecipe";

export {
  BOT_THREAD_ARCHIVE_FORBIDDEN_MESSAGE,
  BOT_THREAD_DELETE_FORBIDDEN_MESSAGE,
  PROTECTED_BOT_DELETE_FORBIDDEN_MESSAGE,
  isBotOwnedThread,
  isExpertSubagentBot,
  isProjectAssistantGroupBot,
  isProtectedBotRecord,
  isRolloverRetiredThread,
};

export interface RetireBotRolloverThreadDeps {
  db: IndexDb;
  bus: Pick<EventBus, "emit">;
  engine?: {
    cancel?(threadId: string, preserveQueue?: boolean): Promise<void>;
    meta?: {
      thread(thread: ThreadRecord): ThreadRecord;
    };
  };
  prepareArchiveScope?: (
    threadId: string,
    opts: { throwOnBusy: boolean; cancelBusy?: boolean },
  ) => Promise<string[] | null>;
  hydrateThread?: (thread: ThreadRecord) => ThreadRecord;
}

export interface ReconcileLegacyBotThreadsOptions {
  isThreadBusy?: (threadId: string) => boolean;
  publish?: boolean;
  hydrateThread?: (thread: ThreadRecord) => ThreadRecord;
}

export interface ReconcileLegacyBotThreadsResult {
  retiredHistoricalArchivedCount: number;
  retiredDuplicateActiveCount: number;
}

export interface ReconcileOrphanedBotsLike {
  list(): BotRecord[];
  get(id: string): BotRecord;
  create(req: CreateBotRequest): BotRecord;
  saveRecipe?(id: string, content: string): unknown;
  ensureProjectAssistant?(
    project: ProjectRecord,
    opts?: { entryId?: string; modelId?: string | null },
  ): BotRecord;
}

export interface ReconcileOrphanedProjectAssistantOptions {
  dataDir?: string;
  entryId?: string;
  modelId?: string | null;
  publish?: boolean;
  bus?: Pick<EventBus, "emit">;
  hydrateThread?: (thread: ThreadRecord) => ThreadRecord;
}

export interface ReconcileOrphanedProjectAssistantResult {
  reconciled: boolean;
  bot: BotRecord | null;
  botId: string | null;
  activeThreadId: string | null;
  retiredThreadIds: string[];
}

type BotLookupSource =
  | (Pick<ReconcileOrphanedBotsLike, "list"> & Partial<Pick<ReconcileOrphanedBotsLike, "get">>)
  | readonly BotRecord[]
  | null
  | undefined;

function parseTimestampMs(value?: string | null): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function threadRecencyMs(thread: ThreadRecord): number {
  return Math.max(
    parseTimestampMs(thread.lastActivityAt),
    parseTimestampMs(thread.updatedAt),
    parseTimestampMs(thread.createdAt),
  );
}

/**
 * Pick the most recent chain head from a list of bot threads.
 * Prefers threads that are not referenced by any other candidate's `previousThreadId`,
 * then sorts by latest activity/update/creation timestamp descending, breaking ties by DB order.
 */
function pickLatestChainHead(candidates: readonly ThreadRecord[]): ThreadRecord {
  const indexById = new Map<string, number>();
  const pointedTo = new Set<string>();
  candidates.forEach((thread, idx) => {
    indexById.set(thread.threadId, idx);
    if (thread.previousThreadId) pointedTo.add(thread.previousThreadId);
  });
  const heads = candidates.filter((t) => !pointedTo.has(t.threadId));
  const pool = heads.length > 0 ? [...heads] : [...candidates];
  pool.sort((a, b) => {
    const recencyDiff = threadRecencyMs(b) - threadRecencyMs(a);
    if (recencyDiff !== 0) return recencyDiff;
    const createdDiff = parseTimestampMs(b.createdAt) - parseTimestampMs(a.createdAt);
    if (createdDiff !== 0) return createdDiff;
    return (indexById.get(b.threadId) ?? 0) - (indexById.get(a.threadId) ?? 0);
  });
  return pool[0]!;
}

function resolveCandidateChainKey(
  thread: ThreadRecord,
  byId: ReadonlyMap<string, ThreadRecord>,
): string {
  const directOrigin = typeof thread.originId === "string" ? thread.originId.trim() : "";
  if (directOrigin) return `origin:${directOrigin}`;
  let current = thread;
  const visited = new Set<string>([current.threadId]);
  while (current.previousThreadId) {
    const prev = byId.get(current.previousThreadId);
    if (!prev || visited.has(prev.threadId)) break;
    visited.add(prev.threadId);
    const prevOrigin = typeof prev.originId === "string" ? prev.originId.trim() : "";
    if (prevOrigin) return `origin:${prevOrigin}`;
    current = prev;
  }
  return `root:${current.threadId}`;
}

function chainProjectAssistantTitleScore(
  threads: readonly ThreadRecord[],
  projectName: string,
): number {
  const exactPrefix = `${projectName} · 项目助手`;
  let score = 0;
  for (const thread of threads) {
    const title = (thread.title ?? "").trim();
    if (!title) continue;
    if (title.includes(exactPrefix)) return 2;
    if (title.includes("项目助手")) score = Math.max(score, 1);
  }
  return score;
}

/**
 * Backend SSOT guard for bots that cannot be deleted:
 * - built-in `master-assistant` (总控助理)
 * - explicit `isProjectAssistant === true`
 * - bound project exists and `boundProject.assistantBotId === bot.botId`
 * - recipe contains `PROJECT_ASSISTANT_RECIPE_MARKER`
 *
 * Ordinary custom bots merely bound to a non-system project are NOT protected.
 */
export function isProtectedBuiltinOrProjectBot(
  bot: (ProtectedBotLike & { recipeFile?: string | null }) | null | undefined,
  db: Pick<IndexDb, "projects">,
  recipeText?: string | null,
): boolean {
  if (!bot) return false;
  if (isExpertSubagentBot(bot)) return false;
  if (bot.botId === MASTER_ASSISTANT_BOT_ID) return true;
  if (bot.isProjectAssistant === true) return true;
  const projectId = typeof bot.projectId === "string" ? bot.projectId.trim() : "";
  const botId = typeof bot.botId === "string" ? bot.botId.trim() : "";
  if (projectId && botId) {
    const boundProject = db.projects().find((p) => p.projectId === projectId);
    if (boundProject && typeof boundProject.assistantBotId === "string" && boundProject.assistantBotId.trim() === botId) {
      return true;
    }
  }
  if (typeof recipeText === "string") {
    return recipeText.includes(PROJECT_ASSISTANT_RECIPE_MARKER);
  }
  if (typeof bot.recipeFile === "string" && bot.recipeFile.trim()) {
    try {
      const stat = fs.lstatSync(bot.recipeFile, { throwIfNoEntry: false });
      if (stat && !stat.isSymbolicLink() && stat.isFile()) {
        return fs.readFileSync(bot.recipeFile, "utf8").includes(PROJECT_ASSISTANT_RECIPE_MARKER);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        console.warn(`[botLifecycleGuard] recipe read skipped for ${bot.botId}:`, error);
      }
      return false;
    }
  }
  return false;
}

/**
 * Atomically retire a bot rollover/oneshot/superseded window so it never enters the user's
 * "已归档" view while preserving the on-disk `.jsonl` transcript for handoff / `read_thread`.
 */
export async function retireBotRolloverThread(
  deps: RetireBotRolloverThreadDeps,
  threadId: string,
): Promise<ThreadRecord | undefined> {
  try {
    deps.db.thread(threadId);
  } catch (error) {
    if ((error as { status?: number })?.status === 404) return undefined;
    throw error;
  }

  if (deps.prepareArchiveScope) {
    try {
      await deps.prepareArchiveScope(threadId, {
        throwOnBusy: false,
      });
    } catch (error) {
      console.warn(`[botLifecycleGuard] prepareArchiveScope skipped during retire(${threadId}):`, error);
    }
  } else if (deps.engine?.cancel) {
    try {
      await deps.engine.cancel(threadId, false);
    } catch (error) {
      console.warn(`[botLifecycleGuard] engine.cancel skipped during retire(${threadId}):`, error);
    }
  }

  let updated: ThreadRecord | undefined;
  let changed = false;
  deps.db.transaction(() => {
    let current: ThreadRecord;
    try {
      current = deps.db.thread(threadId);
    } catch (error) {
      if ((error as { status?: number })?.status === 404) return;
      throw error;
    }
    if (current.archived && current.rolloverRetired && (current.archiveBatchId ?? null) === null) {
      updated = current;
      return;
    }
    updated = deps.db.update(threadId, {
      archived: true,
      rolloverRetired: true,
      archiveBatchId: null,
    });
    changed = true;
  });

  if (!updated) return undefined;
  const hydrated = deps.hydrateThread
    ? deps.hydrateThread(updated)
    : deps.engine?.meta?.thread
      ? deps.engine.meta.thread(updated)
      : updated;
  if (changed) {
    deps.bus.emit({ type: "thread-updated", thread: hydrated });
  }
  return hydrated;
}

/**
 * Idempotent startup reconciliation for legacy bot threads:
 * - Rule 1: Historical archived bot rollover threads (`origin_kind='bot', archived=1, archive_batch_id IS NULL`)
 *   get marked `rollover_retired = 1`.
 * - Rule 2: Active bots with >1 non-room active threads keep only `activeThreadId` (or the latest non-retired
 *   thread, written back to `active_thread_id`) plus any currently busy threads; duplicates are retired.
 * - Rule 3: Orphaned active threads (`origin_kind='bot', bot_id IS NULL, archived=0`) are left intact for
 *   explicit `reconcileOrphanedProjectAssistant`; only archived threads referencing a deleted `bot_id` are retired.
 */
export function reconcileLegacyBotThreads(
  db: IndexDb,
  bots: BotLookupSource,
  bus: Pick<EventBus, "emit">,
  options: ReconcileLegacyBotThreadsOptions = {},
): ReconcileLegacyBotThreadsResult {
  const isThreadBusy = options.isThreadBusy ?? (() => false);
  const publish = options.publish !== false;
  const hydrateThread = options.hydrateThread;

  let retiredHistoricalArchivedCount = 0;
  let retiredDuplicateActiveCount = 0;
  const updatedThreads = new Map<string, ThreadRecord>();
  const updatedBotIds = new Set<string>();

  db.transaction(() => {
    const dbBots = db.bots();
    const existingBotIds = new Set(dbBots.map((b) => b.botId));
    const allThreads = db.threads();

    // Rule 1: Mark historical archived bot rollover windows (not part of a project archive batch) as retired.
    for (const thread of allThreads) {
      if (
        thread.originKind === "bot" &&
        thread.archived &&
        !thread.rolloverRetired &&
        (thread.archiveBatchId ?? null) === null
      ) {
        updatedThreads.set(thread.threadId, db.update(thread.threadId, { rolloverRetired: true }));
        retiredHistoricalArchivedCount++;
      }
    }

    // Rule 3: Mark residual archived threads whose `bot_id` points to a deleted bot as retired;
    // never delete or hide orphaned active (`bot_id IS NULL AND archived = 0`) threads here.
    for (const thread of allThreads) {
      if (updatedThreads.has(thread.threadId)) continue;
      if (
        thread.originKind !== "room" &&
        thread.archived &&
        !thread.rolloverRetired &&
        Boolean(thread.botId) &&
        !existingBotIds.has(thread.botId!)
      ) {
        updatedThreads.set(
          thread.threadId,
          db.update(thread.threadId, { rolloverRetired: true, archiveBatchId: null }),
        );
        retiredHistoricalArchivedCount++;
      }
    }

    // Rule 2: Deduplicate active non-room threads per active (non-archived) bot.
    for (const bot of dbBots) {
      if (bot.archived) continue;
      const activeCandidates = allThreads.filter(
        (t) => t.botId === bot.botId && !t.archived && t.originKind !== "room",
      );
      if (activeCandidates.length <= 1) continue;

      const currentActive = bot.activeThreadId
        ? activeCandidates.find((t) => t.threadId === bot.activeThreadId && !t.rolloverRetired)
        : undefined;
      let keepPrimaryId: string;
      if (currentActive) {
        keepPrimaryId = currentActive.threadId;
      } else {
        const nonRetired = activeCandidates.filter((t) => !t.rolloverRetired);
        const chosen = pickLatestChainHead(nonRetired.length > 0 ? nonRetired : activeCandidates);
        keepPrimaryId = chosen.threadId;
        if (bot.activeThreadId !== keepPrimaryId) {
          db.updateBot(bot.botId, { activeThreadId: keepPrimaryId });
          updatedBotIds.add(bot.botId);
        }
      }

      for (const candidate of activeCandidates) {
        if (candidate.threadId === keepPrimaryId) continue;
        if (isThreadBusy(candidate.threadId)) continue;
        updatedThreads.set(
          candidate.threadId,
          db.update(candidate.threadId, {
            archived: true,
            rolloverRetired: true,
            archiveBatchId: null,
          }),
        );
        retiredDuplicateActiveCount++;
      }
    }
  });

  if (publish) {
    for (const thread of updatedThreads.values()) {
      bus.emit({ type: "thread-updated", thread: hydrateThread ? hydrateThread(thread) : thread });
    }
    const getHydratedBot =
      bots && !Array.isArray(bots) && "get" in bots && typeof bots.get === "function"
        ? (id: string) => bots.get!(id)
        : (id: string) => db.bot(id);
    for (const botId of updatedBotIds) {
      try {
        bus.emit({ type: "bot-updated", bot: getHydratedBot(botId) });
      } catch (error) {
        if ((error as { status?: number })?.status !== 404) {
          console.warn(`[botLifecycleGuard] emit reconciled bot-updated failed for ${botId}:`, error);
        }
      }
    }
  }

  return { retiredHistoricalArchivedCount, retiredDuplicateActiveCount };
}

function createRestoredProjectAssistant(
  bots: ReconcileOrphanedBotsLike,
  project: ProjectRecord,
  preferredEntryId: string | undefined,
  preferredModelId: string | null | undefined,
  explicitEntryOverride: boolean,
  defaults: ReturnType<typeof resolveProjectAssistantDefaults>,
): BotRecord {
  const entryId = preferredEntryId ?? defaults.entryId;
  const modelId = preferredModelId !== undefined ? preferredModelId : defaults.modelId;
  if (bots.ensureProjectAssistant) {
    return bots.ensureProjectAssistant(project, { entryId, modelId });
  }
  const recipe = buildProjectAssistantRecipe(project);
  const createWith = (targetEntryId: string, targetModelId: string | null | undefined) => {
    const created = bots.create({
      name: `${project.name} · 项目助手`,
      projectId: project.projectId,
      entryId: targetEntryId,
      modelId: targetModelId,
      mode: "persistent",
      enabled: true,
      recipeContent: recipe,
    });
    bots.saveRecipe?.(created.botId, recipe);
    invalidateProjectAssistantCache();
    return created;
  };
  try {
    return createWith(entryId, modelId);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (!explicitEntryOverride && (status === 400 || status === 404) && entryId !== defaults.entryId) {
      return createWith(defaults.entryId, defaults.modelId);
    }
    throw error;
  }
}

/**
 * Explicit idempotent recovery for a non-system project whose project assistant was accidentally
 * deleted in history, leaving orphaned `origin_kind = 'bot'` thread chain(s) behind.
 */
export function reconcileOrphanedProjectAssistant(
  db: IndexDb,
  bots: ReconcileOrphanedBotsLike,
  projectId: string,
  opts: ReconcileOrphanedProjectAssistantOptions = {},
): ReconcileOrphanedProjectAssistantResult {
  const project = db.project(projectId);
  if (project.isSystem || isProjectArchived(db, projectId)) {
    return { reconciled: false, bot: null, botId: null, activeThreadId: null, retiredThreadIds: [] };
  }

  const publish = opts.publish !== false;
  const emitBus = opts.bus ?? (bots as unknown as { bus?: Pick<EventBus, "emit"> })?.bus;
  const hydrateThread = opts.hydrateThread;

  const file = db.sql?.location?.() ?? db.sql?.prepare("PRAGMA database_list").get()?.file;
  const defaults = resolveProjectAssistantDefaults(opts.dataDir ?? (typeof file === "string" && file ? path.dirname(file) : undefined));
  const allBots = bots.list();
  const existingAssistant = allBots.find(
    (b) => !b.archived && b.projectId === projectId && isDedicatedProjectAssistantBot(b, project, defaults),
  );
  const otherLiveBotIds = new Set(
    allBots.filter((b) => !b.archived && b.botId !== existingAssistant?.botId).map((b) => b.botId),
  );
  const botThreads = db.threads().filter((t) => t.projectId === projectId && t.originKind === "bot");
  const botThreadsById = new Map(botThreads.map((t) => [t.threadId, t]));

  // Idempotent path: project already has an unarchived assistant with a valid active thread.
  if (existingAssistant?.activeThreadId) {
    let activeThread: ThreadRecord | undefined;
    try {
      const candidate = db.thread(existingAssistant.activeThreadId);
      if (candidate.projectId === projectId && !candidate.archived && !candidate.rolloverRetired) {
        activeThread = candidate;
      }
    } catch (error) {
      if ((error as { status?: number })?.status !== 404) throw error;
    }
    if (activeThread) {
      const activeChainKey = resolveCandidateChainKey(activeThread, botThreadsById);
      const retiredThreadIds: string[] = [];
      const retiredThreads: ThreadRecord[] = [];
      db.transaction(() => {
        for (const thread of botThreads) {
          if (thread.threadId === activeThread!.threadId) continue;
          if (thread.botId && otherLiveBotIds.has(thread.botId)) continue;
          const belongsToActiveChain =
            resolveCandidateChainKey(thread, botThreadsById) === activeChainKey ||
            thread.botId === existingAssistant.botId ||
            thread.originId === existingAssistant.botId;
          if (!belongsToActiveChain) continue;
          if (thread.archived && thread.rolloverRetired && (thread.archiveBatchId ?? null) === null) continue;
          const updated = db.update(thread.threadId, {
            archived: true,
            rolloverRetired: true,
            archiveBatchId: null,
          });
          retiredThreadIds.push(thread.threadId);
          retiredThreads.push(updated);
        }
      });
      if (publish && emitBus) {
        for (const thread of retiredThreads) {
          emitBus.emit({ type: "thread-updated", thread: hydrateThread ? hydrateThread(thread) : thread });
        }
      }
      return {
        reconciled: false,
        bot: existingAssistant,
        botId: existingAssistant.botId,
        activeThreadId: activeThread.threadId,
        retiredThreadIds,
      };
    }
  }

  const candidateThreads = botThreads.filter((t) => !t.botId || !otherLiveBotIds.has(t.botId));
  if (candidateThreads.length === 0) {
    return {
      reconciled: false,
      bot: existingAssistant ?? null,
      botId: existingAssistant?.botId ?? null,
      activeThreadId: existingAssistant?.activeThreadId ?? null,
      retiredThreadIds: [],
    };
  }

  const candidateById = new Map(candidateThreads.map((t) => [t.threadId, t]));
  const chainsByKey = new Map<string, ThreadRecord[]>();
  for (const thread of candidateThreads) {
    const key = resolveCandidateChainKey(thread, candidateById);
    const bucket = chainsByKey.get(key);
    if (bucket) bucket.push(thread);
    else chainsByKey.set(key, [thread]);
  }

  const eligibleChains = Array.from(chainsByKey.values())
    .map((threads) => {
      const unretired = threads.filter((t) => !t.rolloverRetired);
      return {
        threads,
        unretired,
        titleScore: chainProjectAssistantTitleScore(threads, project.name),
        hasUnarchived: unretired.some((t) => !t.archived),
        head: unretired.length > 0 ? pickLatestChainHead(unretired) : null,
      };
    })
    .filter(
      (chain): chain is {
        threads: ThreadRecord[];
        unretired: ThreadRecord[];
        titleScore: number;
        hasUnarchived: boolean;
        head: ThreadRecord;
      } => chain.head !== null,
    );

  // If every historical chain has already been explicitly retired (`rolloverRetired === true`),
  // never resurrect another deleted bot's retired chain; only ensure the project assistant exists.
  if (eligibleChains.length === 0) {
    if (existingAssistant) {
      return {
        reconciled: false,
        bot: existingAssistant,
        botId: existingAssistant.botId,
        activeThreadId: existingAssistant.activeThreadId ?? null,
        retiredThreadIds: [],
      };
    }
    const createdBot = createRestoredProjectAssistant(
      bots,
      project,
      opts.entryId,
      opts.modelId,
      opts.entryId !== undefined,
      defaults,
    );
    const refreshedBot = bots.get(createdBot.botId);
    if (publish && emitBus) {
      emitBus.emit({ type: "bot-updated", bot: refreshedBot });
    }
    return {
      reconciled: true,
      bot: refreshedBot,
      botId: refreshedBot.botId,
      activeThreadId: refreshedBot.activeThreadId ?? null,
      retiredThreadIds: [],
    };
  }

  eligibleChains.sort((a, b) => {
    const titleDiff = b.titleScore - a.titleScore;
    if (titleDiff !== 0) return titleDiff;
    const activeDiff = Number(b.hasUnarchived) - Number(a.hasUnarchived);
    if (activeDiff !== 0) return activeDiff;
    const recencyDiff = threadRecencyMs(b.head) - threadRecencyMs(a.head);
    if (recencyDiff !== 0) return recencyDiff;
    return b.threads.length - a.threads.length;
  });

  const selectedChain = eligibleChains[0]!;
  const latestThread = selectedChain.head;
  const bot =
    existingAssistant ??
    createRestoredProjectAssistant(
      bots,
      project,
      opts.entryId ?? latestThread.entryId,
      opts.modelId !== undefined ? opts.modelId : latestThread.modelId,
      opts.entryId !== undefined,
      defaults,
    );

  let attachedLatest!: ThreadRecord;
  const retiredThreadIds: string[] = [];
  const retiredThreads: ThreadRecord[] = [];

  db.transaction(() => {
    attachedLatest = db.update(latestThread.threadId, {
      botId: bot.botId,
      archived: false,
      rolloverRetired: false,
      archiveBatchId: null,
    });
    db.updateBot(bot.botId, {
      activeThreadId: latestThread.threadId,
      previousThreadId: latestThread.previousThreadId ?? null,
      status: "idle",
      lastError: null,
    });
    for (const thread of selectedChain.threads) {
      if (thread.threadId === latestThread.threadId) continue;
      if (
        thread.botId === bot.botId &&
        thread.archived &&
        thread.rolloverRetired &&
        (thread.archiveBatchId ?? null) === null
      ) {
        continue;
      }
      const updated = db.update(thread.threadId, {
        botId: bot.botId,
        archived: true,
        rolloverRetired: true,
        archiveBatchId: null,
      });
      retiredThreadIds.push(thread.threadId);
      retiredThreads.push(updated);
    }
  });

  const refreshedBot = bots.get(bot.botId);
  if (publish && emitBus) {
    emitBus.emit({
      type: "thread-updated",
      thread: hydrateThread ? hydrateThread(attachedLatest) : attachedLatest,
    });
    for (const thread of retiredThreads) {
      emitBus.emit({ type: "thread-updated", thread: hydrateThread ? hydrateThread(thread) : thread });
    }
    emitBus.emit({ type: "bot-updated", bot: refreshedBot });
  }

  return {
    reconciled: true,
    bot: refreshedBot,
    botId: refreshedBot.botId,
    activeThreadId: latestThread.threadId,
    retiredThreadIds,
  };
}
