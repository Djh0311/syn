import { randomUUID } from "node:crypto";
import path from "node:path";
import type * as P from "../shared/protocol";
import { setPureLaborWorkspaceArchived } from "./agent/pureLaborReviewStore";
import { minuteSlot } from "./cron";
import { httpError, now, type IndexDb } from "./db";

export interface ProjectArchiveInfo {
  projectId: string;
  name: string;
  archiveState: P.ProjectArchiveState;
  archiveEpoch: number;
  archiveBatchId: string | null;
  archived: boolean;
}

export interface ProjectLifecycleContext {
  dir?: string;
  db: IndexDb;
  engine: {
    cancel(id: string, preserveQueue?: boolean): Promise<void>;
    meta: {
      read(): {
        archivedProjects: Record<string, { archivedAt: string }>;
        threads: Record<string, { parentThreadId?: string | null }>;
      };
      project(p: P.ProjectRecord): P.ProjectRecord;
      thread(t: P.ThreadRecord): P.ConversationThreadRecord;
      setProject(id: string, mode: P.PermissionMode | null | undefined, archived?: boolean): void;
    };
  };
  bots: {
    list(): P.BotRecord[];
    get(id: string): P.BotRecord;
    waitMaintenance?(botId: string): Promise<void>;
  };
  jobs?: {
    list(filter?: { status?: P.BackgroundJob["status"]; kind?: string }): Array<{
      id: string;
      kind: string;
      status: string;
      payload: unknown;
    }>;
    cancel(id: string): unknown;
  };
  toolbox?: {
    list(): P.ToolRecord[];
    stop(id: string): Promise<unknown>;
    isRunning?(id: string): boolean;
    stopByProject?(projectId: string): Promise<string[]>;
  };
  bus: {
    emit(event: P.WsEventPayload): void;
  };
}

export function getProjectArchiveInfo(db: IndexDb, projectId: string): ProjectArchiveInfo | null {
  if (!db.sql) {
    try {
      const project = db.project(projectId);
      const archiveState: P.ProjectArchiveState =
        project.archiveState === "archived" || project.archiveState === "archiving"
          ? project.archiveState
          : project.archived
            ? "archived"
            : "active";
      return {
        projectId: project.projectId,
        name: project.name,
        archiveState,
        archiveEpoch: typeof project.archiveEpoch === "number" ? project.archiveEpoch : 0,
        archiveBatchId: project.archiveBatchId ?? null,
        archived: archiveState !== "active",
      };
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null;
      throw err;
    }
  }
  const row = db.sql
    .prepare("SELECT project_id, name, archive_state, archive_epoch, archive_batch_id FROM projects WHERE project_id=?")
    .get(projectId) as
    | {
        project_id: string;
        name: string;
        archive_state: string | null;
        archive_epoch: number | null;
        archive_batch_id: string | null;
      }
    | undefined;
  if (!row) return null;
  const archiveState: P.ProjectArchiveState =
    row.archive_state === "archived" || row.archive_state === "archiving"
      ? row.archive_state
      : "active";
  return {
    projectId: row.project_id,
    name: row.name,
    archiveState,
    archiveEpoch: typeof row.archive_epoch === "number" ? row.archive_epoch : 0,
    archiveBatchId: row.archive_batch_id ?? null,
    archived: archiveState !== "active",
  };
}

export function isProjectArchived(db: IndexDb, projectId: string): boolean {
  const info = getProjectArchiveInfo(db, projectId);
  return info ? info.archived : false;
}

export function isProjectRecordArchived(
  project: Pick<P.ProjectRecord, "archived" | "archiveState" | "archiveEpoch"> | null | undefined,
): boolean {
  if (!project) return false;
  if (project.archiveState && project.archiveState !== "active") return true;
  if (project.archiveState === "active" && (project.archiveEpoch ?? 0) > 0) return false;
  return project.archived === true;
}

/**
 * Unified execution gate for all project-scoped entrypoints.
 * Throws HTTP 409 if the project is archiving/archived or if expectedEpoch is stale.
 */
export function assertProjectRunnable(
  db: IndexDb,
  projectId: string,
  expectedEpoch?: number,
  actionLabel = "执行该操作",
): ProjectArchiveInfo {
  const info = getProjectArchiveInfo(db, projectId);
  if (!info) {
    throw httpError(404, "Project not found", { code: "PROJECT_NOT_FOUND" });
  }
  if (info.archiveState !== "active") {
    const stateLabel = info.archiveState === "archiving" ? "正在归档中" : "已归档";
    throw httpError(409, `项目「${info.name}」${stateLabel}，无法${actionLabel}`, {
      code: info.archiveState === "archiving" ? "PROJECT_ARCHIVING" : "PROJECT_ARCHIVED",
      projectId: info.projectId,
      archiveState: info.archiveState,
      archiveEpoch: info.archiveEpoch,
    });
  }
  if (expectedEpoch !== undefined && info.archiveEpoch !== expectedEpoch) {
    throw httpError(409, `项目「${info.name}」执行代次已变更（期望 ${expectedEpoch}，当前 ${info.archiveEpoch}），旧任务已作废`, {
      code: "PROJECT_EPOCH_MISMATCH",
      projectId: info.projectId,
      expectedEpoch,
      archiveEpoch: info.archiveEpoch,
    });
  }
  return info;
}

const projectLifecycleLocks = new Map<string, Promise<unknown>>();

function serializeProjectLifecycle<T>(projectId: string, action: () => Promise<T>): Promise<T> {
  const prev = projectLifecycleLocks.get(projectId) ?? Promise.resolve();
  const next = prev.then(action, action);
  const cleanup = next.then(
    () => {
      if (projectLifecycleLocks.get(projectId) === cleanup) projectLifecycleLocks.delete(projectId);
    },
    () => {
      if (projectLifecycleLocks.get(projectId) === cleanup) projectLifecycleLocks.delete(projectId);
    },
  );
  projectLifecycleLocks.set(projectId, cleanup);
  return next;
}

function currentScheduleMinuteSlot(nowDate = new Date()): string {
  const timeZone =
    process.env.SYN_SCHEDULE_TZ?.trim() ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(nowDate);
    const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    return minuteSlot(
      new Date(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")),
    );
  } catch (err) {
    console.warn("[projectLifecycle] resolve schedule timezone failed, using local clock:", err);
    return minuteSlot(nowDate);
  }
}

function orderThreadsByLineage(
  threadIds: readonly string[],
  metaThreads: Record<string, { parentThreadId?: string | null }>,
  direction: "child-first" | "parent-first",
): string[] {
  if (threadIds.length <= 1) return [...threadIds];
  const idSet = new Set(threadIds);
  const depthCache = new Map<string, number>();

  const depthOf = (tid: string): number => {
    const cached = depthCache.get(tid);
    if (cached !== undefined) return cached;
    let depth = 0;
    const visited = new Set<string>([tid]);
    let cur = metaThreads[tid]?.parentThreadId ?? undefined;
    while (cur && idSet.has(cur) && !visited.has(cur)) {
      visited.add(cur);
      depth++;
      cur = metaThreads[cur]?.parentThreadId ?? undefined;
    }
    depthCache.set(tid, depth);
    return depth;
  };

  return [...threadIds].sort((a, b) => {
    const diff = depthOf(a) - depthOf(b);
    return direction === "child-first" ? -diff : diff;
  });
}

function resolveLifecycleDir(ctx: ProjectLifecycleContext): string | undefined {
  if (ctx.dir) return ctx.dir;
  try {
    const file =
      ctx.db.sql?.location?.() ??
      (ctx.db.sql?.prepare("PRAGMA database_list").get() as { file?: unknown } | undefined)?.file;
    if (typeof file === "string" && file && file !== ":memory:") return path.dirname(file);
  } catch (err) {
    console.warn("[projectLifecycle] resolveLifecycleDir fallback failed:", err);
  }
  return undefined;
}

function readMetaThreadsSafe(ctx: ProjectLifecycleContext): Record<string, { parentThreadId?: string | null }> {
  try {
    return ctx.engine.meta.read().threads ?? {};
  } catch (err) {
    console.warn("[projectLifecycle] read conversationMeta threads failed:", err);
    return {};
  }
}

function syncMetaArchiveMirror(ctx: ProjectLifecycleContext, projectId: string, archived: boolean): void {
  try {
    ctx.engine.meta.setProject(projectId, undefined, archived);
  } catch (err) {
    console.warn(`[projectLifecycle] mirror conversationMeta archived=${archived} failed for ${projectId}:`, err);
  }
}

function cancelProjectScheduleJobs(ctx: ProjectLifecycleContext, projectId: string): void {
  if (!ctx.jobs) return;
  const scheduleIds = new Set(
    ctx.db
      .schedules()
      .filter((s) => s.projectId === projectId)
      .map((s) => s.scheduleId),
  );
  if (scheduleIds.size === 0) return;
  for (const job of ctx.jobs.list({ kind: "schedule.run" })) {
    if (job.status !== "queued" && job.status !== "running" && job.status !== "failed") continue;
    const payload =
      job.payload && typeof job.payload === "object"
        ? (job.payload as { id?: unknown; scheduleId?: unknown; projectId?: unknown })
        : null;
    const sid =
      typeof payload?.id === "string"
        ? payload.id
        : typeof payload?.scheduleId === "string"
          ? payload.scheduleId
          : undefined;
    const pid = typeof payload?.projectId === "string" ? payload.projectId : undefined;
    if ((sid && scheduleIds.has(sid)) || pid === projectId) {
      try {
        ctx.jobs.cancel(job.id);
      } catch (err) {
        console.warn(`[projectLifecycle] cancel schedule.run job ${job.id} skipped:`, err);
      }
    }
  }
}

/**
 * Startup migration: absorb legacy `conversationMeta.archivedProjects` into SQLite
 * and close out any remaining active threads, bound bots, and enabled schedules.
 */
export function migrateArchivedProjectsFromMeta(ctx: ProjectLifecycleContext): { migratedProjectIds: string[] } {
  let archivedMap: Record<string, { archivedAt: string }> = {};
  try {
    archivedMap = ctx.engine.meta.read().archivedProjects ?? {};
  } catch (err) {
    console.warn("[projectLifecycle] migrateArchivedProjectsFromMeta skipped (meta unreadable):", err);
    return { migratedProjectIds: [] };
  }
  const allProjects = ctx.db.projects();
  for (const p of allProjects) {
    if (!p.isSystem && p.archiveState === "active" && (p.archiveEpoch ?? 0) > 0 && archivedMap[p.projectId]) {
      syncMetaArchiveMirror(ctx, p.projectId, false);
    }
  }
  const candidates = allProjects.filter(
    (p) => !p.isSystem && p.archiveState === "active" && (p.archiveEpoch ?? 0) === 0 && Boolean(archivedMap[p.projectId]),
  );
  if (candidates.length === 0) return { migratedProjectIds: [] };

  let allBots: P.BotRecord[] = [];
  try {
    allBots = ctx.bots.list();
  } catch (err) {
    console.warn("[projectLifecycle] migrateArchivedProjectsFromMeta bot list failed, skipping migration:", err);
    return { migratedProjectIds: [] };
  }

  const migratedProjectIds: string[] = [];
  for (const project of candidates) {
    const batchId = `legacy-meta:${randomUUID()}`;
    const boundBotIds = allBots.filter((b) => b.projectId === project.projectId).map((b) => b.botId);
    const at = now();
    ctx.db.transaction(() => {
      const updated = ctx.db.sql
        .prepare(
          "UPDATE projects SET archive_state='archived', archive_epoch=archive_epoch+1, archive_batch_id=?, updated_at=? WHERE project_id=? AND archive_state='active' AND archive_epoch=0",
        )
        .run(batchId, at, project.projectId);
      if (!updated.changes) return;
      ctx.db.sql
        .prepare("UPDATE threads SET archived=1, archive_batch_id=?, updated_at=? WHERE project_id=? AND archived=0")
        .run(batchId, at, project.projectId);
      const archiveBotStmt = ctx.db.sql.prepare(
        "UPDATE bots SET archived=1, archive_batch_id=?, suspended_thread_id=COALESCE(active_thread_id, suspended_thread_id), active_thread_id=NULL, status='idle', updated_at=? WHERE bot_id=? AND archived=0",
      );
      for (const botId of boundBotIds) {
        archiveBotStmt.run(batchId, at, botId);
      }
      ctx.db.sql
        .prepare(
          "UPDATE schedules SET enabled=0, paused_by_batch=?, schedule_rev=schedule_rev+1, updated_at=? WHERE project_id=? AND enabled=1",
        )
        .run(batchId, at, project.projectId);
      migratedProjectIds.push(project.projectId);
    });
  }
  return { migratedProjectIds };
}

/**
 * Startup crash-recovery: complete any project stuck in `archive_state='archiving'`.
 */
export async function resumePendingProjectArchives(
  ctx: ProjectLifecycleContext,
): Promise<{ resumedProjectIds: string[] }> {
  const pending = ctx.db.projects().filter((p) => !p.isSystem && p.archiveState === "archiving");
  const resumedProjectIds: string[] = [];
  for (const project of pending) {
    try {
      await archiveProjectCascade(ctx, project.projectId);
      resumedProjectIds.push(project.projectId);
    } catch (err) {
      console.warn(`[projectLifecycle] resume pending archive failed for project=${project.projectId}:`, err);
    }
  }
  return { resumedProjectIds };
}

/**
 * Three-stage cascade archive:
 * 1. Short txn: mark `archive_state='archiving'`, bump `archive_epoch`, stamp `archive_batch_id` (blocks new work).
 * 2. Drain in-flight turns/queues/approvals/questions/autoResume (child-before-parent), wait bot maintenance,
 *    cancel queued/running schedule jobs. Unmerged Git worktrees & pure-labor workspaces stay frozen in place.
 * 3. `BEGIN IMMEDIATE` atomic commit: archive threads, archive bound bots (preserving bindings.json enabled),
 *    pause enabled schedules, finalize `archive_state='archived'`, mirror meta, emit refresh events.
 */
export async function archiveProjectCascade(
  ctx: ProjectLifecycleContext,
  projectId: string,
): Promise<P.ProjectRecord> {
  return serializeProjectLifecycle(projectId, async () => {
    const initial = ctx.db.project(projectId);
    if (initial.isSystem) throw httpError(403, "系统项目不支持归档");
    if (initial.archiveState === "archived") {
      syncMetaArchiveMirror(ctx, projectId, true);
      return ctx.engine.meta.project(initial);
    }

    // Verify bot bindings are readable BEFORE mutating DB so corrupt bindings abort cleanly.
    ctx.bots.list();

    // Stage 1: short transaction to seal off all new entrypoints immediately.
    let batchId = "";
    let alreadyArchived = false;
    ctx.db.transaction(() => {
      const info = getProjectArchiveInfo(ctx.db, projectId);
      if (!info) throw httpError(404, "Project not found");
      if (info.archiveState === "archived") {
        alreadyArchived = true;
        return;
      }
      batchId = info.archiveState === "archiving" && info.archiveBatchId ? info.archiveBatchId : randomUUID();
      ctx.db.sql
        .prepare(
          "UPDATE projects SET archive_state='archiving', archive_epoch=archive_epoch+1, archive_batch_id=?, updated_at=? WHERE project_id=?",
        )
        .run(batchId, now(), projectId);
    });
    if (alreadyArchived) {
      syncMetaArchiveMirror(ctx, projectId, true);
      return ctx.engine.meta.project(ctx.db.project(projectId));
    }

    // Stage 2: drain in-flight threads (child-before-parent), bots, and schedule jobs.
    // NEVER discard or guard unmerged Git worktrees or pure-labor workspaces — freeze them in place.
    const boundBotsStage2 = ctx.bots.list().filter((b) => b.projectId === projectId);
    const boundBotIdsStage2 = boundBotsStage2.map((b) => b.botId);
    const metaThreads = readMetaThreadsSafe(ctx);
    const drainThreadIds = new Set<string>(
      ctx.db
        .threads()
        .filter((t) => t.projectId === projectId)
        .map((t) => t.threadId),
    );
    for (const bot of boundBotsStage2) {
      if (bot.activeThreadId) drainThreadIds.add(bot.activeThreadId);
    }
    if (boundBotIdsStage2.length > 0) {
      const placeholders = boundBotIdsStage2.map(() => "?").join(",");
      const activeRoomSubThreads = ctx.db.sql
        .prepare(
          `SELECT thread_id FROM threads WHERE origin_kind='room' AND bot_id IN (${placeholders}) AND status IN ('running','waiting_approval')`,
        )
        .all(...boundBotIdsStage2) as Array<{ thread_id: string }>;
      for (const row of activeRoomSubThreads) {
        drainThreadIds.add(row.thread_id);
      }
    }
    const cancelOrder = orderThreadsByLineage([...drainThreadIds], metaThreads, "child-first");
    const dataDir = resolveLifecycleDir(ctx);
    if (dataDir && drainThreadIds.size > 0) {
      setPureLaborWorkspaceArchived(dataDir, [...drainThreadIds], true);
    }
    for (const tid of cancelOrder) {
      if (!ctx.db.sql.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(tid)) continue;
      await ctx.engine.cancel(tid, false);
    }
    for (const bot of boundBotsStage2) {
      if (ctx.bots.waitMaintenance) {
        await ctx.bots.waitMaintenance(bot.botId);
      }
    }
    cancelProjectScheduleJobs(ctx, projectId);
    if (ctx.toolbox) {
      if (ctx.toolbox.stopByProject) {
        await ctx.toolbox.stopByProject(projectId);
      } else {
        const runningTools = ctx.toolbox
          .list()
          .filter((t) => t.projectId === projectId && (ctx.toolbox!.isRunning?.(t.toolId) || t.status === "running"));
        await Promise.all(runningTools.map((t) => ctx.toolbox!.stop(t.toolId)));
      }
    }

    // Stage 3: BEGIN IMMEDIATE atomic commit (re-read bot bindings to guarantee completeness).
    const boundBotsStage3 = ctx.bots.list().filter((b) => b.projectId === projectId);
    const archivedThreadIds: string[] = [];
    const archivedBotIds: string[] = [];
    const pausedScheduleIds: string[] = [];
    let aborted = false;

    ctx.db.transaction(() => {
      const info = getProjectArchiveInfo(ctx.db, projectId);
      if (!info || info.archiveState !== "archiving" || info.archiveBatchId !== batchId) {
        aborted = true;
        return;
      }
      const at = now();

      const threadRows = ctx.db.sql
        .prepare("SELECT thread_id FROM threads WHERE project_id=? AND archived=0")
        .all(projectId) as Array<{ thread_id: string }>;
      for (const row of threadRows) archivedThreadIds.push(row.thread_id);
      if (archivedThreadIds.length > 0) {
        ctx.db.sql
          .prepare("UPDATE threads SET archived=1, archive_batch_id=?, updated_at=? WHERE project_id=? AND archived=0")
          .run(batchId, at, projectId);
      }

      const botCheckStmt = ctx.db.sql.prepare("SELECT archived FROM bots WHERE bot_id=?");
      const botArchiveStmt = ctx.db.sql.prepare(
        "UPDATE bots SET archived=1, archive_batch_id=?, suspended_thread_id=COALESCE(active_thread_id, suspended_thread_id), active_thread_id=NULL, status='idle', updated_at=? WHERE bot_id=? AND archived=0",
      );
      for (const bot of boundBotsStage3) {
        const row = botCheckStmt.get(bot.botId) as { archived: number } | undefined;
        if (!row || row.archived) continue;
        const res = botArchiveStmt.run(batchId, at, bot.botId);
        if (res.changes) archivedBotIds.push(bot.botId);
      }

      const scheduleRows = ctx.db.sql
        .prepare("SELECT schedule_id FROM schedules WHERE project_id=? AND enabled=1")
        .all(projectId) as Array<{ schedule_id: string }>;
      for (const row of scheduleRows) pausedScheduleIds.push(row.schedule_id);
      if (pausedScheduleIds.length > 0) {
        ctx.db.sql
          .prepare(
            "UPDATE schedules SET enabled=0, paused_by_batch=?, schedule_rev=schedule_rev+1, updated_at=? WHERE project_id=? AND enabled=1",
          )
          .run(batchId, at, projectId);
      }

      ctx.db.sql
        .prepare("UPDATE projects SET archive_state='archived', archive_batch_id=?, updated_at=? WHERE project_id=?")
        .run(batchId, at, projectId);
    });

    if (aborted) {
      return ctx.engine.meta.project(ctx.db.project(projectId));
    }

    if (dataDir && archivedThreadIds.length > 0) {
      setPureLaborWorkspaceArchived(dataDir, archivedThreadIds, true);
    }
    syncMetaArchiveMirror(ctx, projectId, true);

    const hydratedProject = ctx.engine.meta.project(ctx.db.project(projectId));
    ctx.bus.emit({ type: "project-updated", project: hydratedProject });

    const latestMetaThreads = readMetaThreadsSafe(ctx);
    for (const tid of orderThreadsByLineage(archivedThreadIds, latestMetaThreads, "child-first")) {
      try {
        ctx.bus.emit({ type: "thread-updated", thread: ctx.engine.meta.thread(ctx.db.thread(tid)) });
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn(`[projectLifecycle] emit archived thread-updated failed for ${tid}:`, err);
        }
      }
    }
    for (const botId of archivedBotIds) {
      try {
        ctx.bus.emit({ type: "bot-updated", bot: ctx.bots.get(botId) });
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn(`[projectLifecycle] emit archived bot-updated failed for ${botId}:`, err);
        }
      }
    }
    for (const scheduleId of pausedScheduleIds) {
      try {
        ctx.bus.emit({ type: "schedule-updated", schedule: ctx.db.schedule(scheduleId) });
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn(`[projectLifecycle] emit paused schedule-updated failed for ${scheduleId}:`, err);
        }
      }
    }
    return hydratedProject;
  });
}

/**
 * Batch-scoped cascade unarchive:
 * Restores ONLY threads/bots/schedules stamped with this project's `archive_batch_id`,
 * advances schedule `last_run_slot` to the current minute to prevent archive-window backfill,
 * and strictly preserves user `bindings.json` disabled flags and `assistantDisabled`.
 */
export async function unarchiveProjectCascade(
  ctx: ProjectLifecycleContext,
  projectId: string,
): Promise<P.ProjectRecord> {
  return serializeProjectLifecycle(projectId, async () => {
    const initial = ctx.db.project(projectId);
    if (initial.isSystem) throw httpError(403, "系统项目不支持归档");
    if (initial.archiveState === "active") {
      syncMetaArchiveMirror(ctx, projectId, false);
      return ctx.engine.meta.project(initial);
    }

    const restoredThreadIds: string[] = [];
    const restoredBotIds: string[] = [];
    const restoredScheduleIds: string[] = [];
    let alreadyActive = false;

    ctx.db.transaction(() => {
      const info = getProjectArchiveInfo(ctx.db, projectId);
      if (!info) throw httpError(404, "Project not found");
      if (info.archiveState === "active") {
        alreadyActive = true;
        return;
      }
      const batchId = info.archiveBatchId;
      const at = now();
      const slot = currentScheduleMinuteSlot();

      if (batchId) {
        const threadRows = ctx.db.sql
          .prepare(
            "SELECT thread_id FROM threads WHERE project_id=? AND archived=1 AND archive_batch_id=? AND COALESCE(rollover_retired, 0)=0",
          )
          .all(projectId, batchId) as Array<{ thread_id: string }>;
        for (const row of threadRows) restoredThreadIds.push(row.thread_id);
        if (restoredThreadIds.length > 0) {
          ctx.db.sql
            .prepare(
              "UPDATE threads SET archived=0, archive_batch_id=NULL, updated_at=? WHERE project_id=? AND archived=1 AND archive_batch_id=? AND COALESCE(rollover_retired, 0)=0",
            )
            .run(at, projectId, batchId);
        }

        const botRows = ctx.db.sql
          .prepare("SELECT bot_id, suspended_thread_id FROM bots WHERE archived=1 AND archive_batch_id=?")
          .all(batchId) as Array<{ bot_id: string; suspended_thread_id: string | null }>;
        const threadCheckStmt = ctx.db.sql.prepare(
          "SELECT project_id, archived, origin_kind, bot_id, COALESCE(rollover_retired, 0) AS rollover_retired FROM threads WHERE thread_id=?",
        );
        const restoreBotStmt = ctx.db.sql.prepare(
          "UPDATE bots SET archived=0, archive_batch_id=NULL, active_thread_id=?, suspended_thread_id=NULL, updated_at=? WHERE bot_id=?",
        );
        for (const botRow of botRows) {
          let nextActiveThreadId: string | null = null;
          if (botRow.suspended_thread_id) {
            const candidate = threadCheckStmt.get(botRow.suspended_thread_id) as
              | {
                  project_id: string;
                  archived: number;
                  origin_kind: string;
                  bot_id: string | null;
                  rollover_retired: number;
                }
              | undefined;
            if (
              candidate &&
              !candidate.archived &&
              !candidate.rollover_retired &&
              candidate.project_id === projectId &&
              (candidate.bot_id === botRow.bot_id || candidate.origin_kind === "bot")
            ) {
              nextActiveThreadId = botRow.suspended_thread_id;
            }
          }
          restoreBotStmt.run(nextActiveThreadId, at, botRow.bot_id);
          restoredBotIds.push(botRow.bot_id);
        }

        const scheduleRows = ctx.db.sql
          .prepare("SELECT schedule_id FROM schedules WHERE project_id=? AND paused_by_batch=?")
          .all(projectId, batchId) as Array<{ schedule_id: string }>;
        for (const row of scheduleRows) restoredScheduleIds.push(row.schedule_id);
        if (restoredScheduleIds.length > 0) {
          ctx.db.sql
            .prepare(
              "UPDATE schedules SET enabled=1, paused_by_batch=NULL, last_run_slot=?, schedule_rev=schedule_rev+1, updated_at=? WHERE project_id=? AND paused_by_batch=?",
            )
            .run(slot, at, projectId, batchId);
        }
      }

      ctx.db.sql
        .prepare(
          "UPDATE projects SET archive_state='active', archive_epoch=archive_epoch+1, archive_batch_id=NULL, updated_at=? WHERE project_id=?",
        )
        .run(at, projectId);
    });

    if (alreadyActive) {
      syncMetaArchiveMirror(ctx, projectId, false);
      return ctx.engine.meta.project(ctx.db.project(projectId));
    }

    const dataDir = resolveLifecycleDir(ctx);
    if (dataDir && restoredThreadIds.length > 0) {
      setPureLaborWorkspaceArchived(dataDir, restoredThreadIds, false);
    }
    syncMetaArchiveMirror(ctx, projectId, false);

    const hydratedProject = ctx.engine.meta.project(ctx.db.project(projectId));
    ctx.bus.emit({ type: "project-updated", project: hydratedProject });

    const latestMetaThreads = readMetaThreadsSafe(ctx);
    for (const tid of orderThreadsByLineage(restoredThreadIds, latestMetaThreads, "parent-first")) {
      try {
        ctx.bus.emit({ type: "thread-updated", thread: ctx.engine.meta.thread(ctx.db.thread(tid)) });
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn(`[projectLifecycle] emit restored thread-updated failed for ${tid}:`, err);
        }
      }
    }
    for (const botId of restoredBotIds) {
      try {
        ctx.bus.emit({ type: "bot-updated", bot: ctx.bots.get(botId) });
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn(`[projectLifecycle] emit restored bot-updated failed for ${botId}:`, err);
        }
      }
    }
    for (const scheduleId of restoredScheduleIds) {
      try {
        ctx.bus.emit({ type: "schedule-updated", schedule: ctx.db.schedule(scheduleId) });
      } catch (err) {
        if ((err as { status?: number })?.status !== 404) {
          console.warn(`[projectLifecycle] emit restored schedule-updated failed for ${scheduleId}:`, err);
        }
      }
    }
    return hydratedProject;
  });
}
