import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { BotRecord, CreateBotRequest, ProjectRecord, ThreadRecord } from "../../shared/protocol";
import { isLegacySunsetEntryId } from "../acpEntries";
import { acquireLock, isReadOnlyMachine } from "../config";
import { ConversationMeta } from "../conversationMeta";
import { IndexDb, now } from "../db";
import { EventBus } from "../eventBus";
import { isDedicatedProjectAssistantBot } from "../memory/projectAssistantFleet";
import { isProjectArchived } from "../projectLifecycle";
import { isExpertSubagentBot } from "../../shared/contracts/botLifecycle";
import { BotBindings, type BotBindingMeta } from "./bindings";
import { safeId } from "./botContextBuilder";
import {
  isProtectedBuiltinOrProjectBot,
  reconcileLegacyBotThreads,
  reconcileOrphanedProjectAssistant,
  type ReconcileOrphanedBotsLike,
} from "./botLifecycleGuard";
import { createBotRecordInStore } from "./botMaintenance";

export type EmptyBotPruneMode = "none" | "obsolete" | "all";

export interface OfflineMaintenanceRecoverOptions {
  dataDir: string;
  apply?: boolean;
  nowMs?: number;
  staleLennyDays?: number;
  pruneEmptyBots?: EmptyBotPruneMode;
  pruneBotIds?: string[];
}

export interface ArchivedProjectCloseoutItem {
  projectId: string;
  projectName: string;
  source: "legacy_meta" | "archived_residual";
  archivedThreads: number;
  archivedBots: number;
  pausedSchedules: number;
}

export interface RecoveredProjectAssistantItem {
  projectId: string;
  projectName: string;
  botId: string;
  botName: string;
  activeThreadId: string | null;
  retiredThreadCount: number;
  preservedOriginId: string | null;
}

export interface SkippedOrphanProjectItem {
  projectId: string;
  projectName: string;
  reason: "assistant_disabled" | "ambiguous_chains" | "no_assistant_identity";
  candidateChainCount: number;
}

export interface StaleErrorLennyThreadItem {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  lastActivityAt: string;
  status: string;
  parentThreadId: string;
}

export interface EmptyShellBotItem {
  botId: string;
  name: string;
  entryId: string;
  modelId: string | null;
  projectId: string | null;
  obsoleteEntry: boolean;
  action: "pruned" | "would_prune" | "suggested";
}

export interface ArchivedOrphanBotThreadItem {
  threadId: string;
  projectId: string;
  projectName: string;
  title: string;
  lastActivityAt: string;
  botId: string | null;
}

export interface OfflineMaintenanceRecoverReport {
  mode: "dry_run" | "apply";
  dataDir: string;
  backupDir: string | null;
  staleLennyDays: number;
  pruneEmptyBots: EmptyBotPruneMode;
  archivedProjectsCloseout: ArchivedProjectCloseoutItem[];
  orphanedProjectAssistants: RecoveredProjectAssistantItem[];
  skippedOrphanProjects: SkippedOrphanProjectItem[];
  archivedOrphanBotThreads: ArchivedOrphanBotThreadItem[];
  legacyBotThreads: {
    retiredHistoricalArchivedCount: number;
    retiredDuplicateActiveCount: number;
  };
  staleErrorLennyThreads: StaleErrorLennyThreadItem[];
  emptyShellBots: EmptyShellBotItem[];
  totalMutations: number;
}

function copyFileIfExists(src: string, dest: string): boolean {
  if (!fs.existsSync(src)) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
  fs.copyFileSync(src, dest);
  return true;
}

function copyDirFilesIfExists(srcDir: string, destDir: string): void {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isFile()) {
      fs.copyFileSync(path.join(srcDir, entry.name), path.join(destDir, entry.name));
    }
  }
}

function createMaintenanceBackup(dataDir: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(dataDir, "db-snapshots", `maintenance-recover-${stamp}-${randomUUID().slice(0, 8)}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupDir, 0o700);
  copyFileIfExists(path.join(dataDir, "kernel.sqlite"), path.join(backupDir, "kernel.sqlite"));
  copyFileIfExists(path.join(dataDir, "kernel.sqlite-wal"), path.join(backupDir, "kernel.sqlite-wal"));
  copyFileIfExists(path.join(dataDir, "kernel.sqlite-shm"), path.join(backupDir, "kernel.sqlite-shm"));
  copyFileIfExists(path.join(dataDir, "bots", "bindings.json"), path.join(backupDir, "bots", "bindings.json"));
  copyFileIfExists(
    path.join(dataDir, "modules", "conversations", "preferences.json"),
    path.join(backupDir, "modules", "conversations", "preferences.json"),
  );
  return backupDir;
}

function createDryRunSandbox(dataDir: string): string {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "syn-maint-dryrun-"));
  copyFileIfExists(path.join(dataDir, "kernel.sqlite"), path.join(sandbox, "kernel.sqlite"));
  copyFileIfExists(path.join(dataDir, "kernel.sqlite-wal"), path.join(sandbox, "kernel.sqlite-wal"));
  copyFileIfExists(path.join(dataDir, "kernel.sqlite-shm"), path.join(sandbox, "kernel.sqlite-shm"));
  copyFileIfExists(path.join(dataDir, "bots", "bindings.json"), path.join(sandbox, "bots", "bindings.json"));
  copyDirFilesIfExists(path.join(dataDir, "bots", "recipes"), path.join(sandbox, "bots", "recipes"));
  copyFileIfExists(
    path.join(dataDir, "modules", "conversations", "preferences.json"),
    path.join(sandbox, "modules", "conversations", "preferences.json"),
  );
  return sandbox;
}

/**
 * Verify target SQLite integrity on an isolated read-only copy BEFORE acquiring the kernel lock
 * so a corrupt database fails fast without triggering startup quarantine before backup.
 */
function assertSqliteHealthyBeforeApply(dataDir: string): void {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "syn-maint-check-"));
  try {
    const copied = path.join(sandbox, "kernel.sqlite");
    copyFileIfExists(path.join(dataDir, "kernel.sqlite"), copied);
    copyFileIfExists(path.join(dataDir, "kernel.sqlite-wal"), copied + "-wal");
    copyFileIfExists(path.join(dataDir, "kernel.sqlite-shm"), copied + "-shm");
    const target = fs.existsSync(copied + "-wal") ? copied : pathToFileURL(copied).href + "?immutable=1";
    const conn = new DatabaseSync(target, { readOnly: true });
    try {
      const row = conn.prepare("PRAGMA quick_check(1)").get() as { quick_check?: string } | undefined;
      if (row?.quick_check !== "ok") {
        throw new Error(`数据库完整性校验未通过 (${row?.quick_check ?? "unknown"})，已终止 --apply，请先排查备份`);
      }
    } finally {
      conn.close();
    }
  } catch (err) {
    throw new Error(`执行 --apply 前数据库自检失败：${err instanceof Error ? err.message : String(err)}`);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}

function createOfflineBotsAdapter(db: IndexDb, workDir: string): {
  adapter: ReconcileOrphanedBotsLike;
  bindings: BotBindings;
} {
  const botsRoot = path.join(workDir, "bots");
  const bindings = new BotBindings(botsRoot);
  const noopBus = new EventBus(() => {});
  const recipePath = (id: string) => path.join(botsRoot, "recipes", `${safeId(id)}.md`);

  const hydrate = (
    bot: BotRecord,
    allBindings = bindings.read(),
    projectsById?: ReadonlyMap<string, ProjectRecord>,
  ): BotRecord => {
    const binding: BotBindingMeta = allBindings[bot.botId] ?? {};
    const base: BotRecord = {
      ...bot,
      enabled: binding.enabled ?? true,
      ...(binding.projectId !== undefined ? { projectId: binding.projectId } : {}),
      ...(binding.useWorktree !== undefined ? { useWorktree: binding.useWorktree } : {}),
      ...(binding.worktreeBaseBranch !== undefined ? { worktreeBaseBranch: binding.worktreeBaseBranch } : {}),
      ...(binding.effort !== undefined ? { effort: binding.effort } : {}),
    };
    const boundProject = base.projectId
      ? projectsById
        ? projectsById.get(base.projectId)
        : db.projects().find((p) => p.projectId === base.projectId)
      : undefined;
    const isProjectAssistant = Boolean(
      base.projectId &&
        !boundProject?.isSystem &&
        isDedicatedProjectAssistantBot({ ...base, isProjectAssistant: undefined }, boundProject),
    );
    const hydrated: BotRecord = { ...base, isProjectAssistant };
    return {
      ...hydrated,
      isProtected: isProtectedBuiltinOrProjectBot({ ...hydrated, isProtected: undefined }, db),
    };
  };

  const adapter: ReconcileOrphanedBotsLike = {
    list() {
      const allBindings = bindings.read();
      const projectsById = new Map(db.projects().map((p) => [p.projectId, p]));
      return db.bots().map((b) => hydrate(b, allBindings, projectsById));
    },
    get(id: string) {
      return hydrate(db.bot(id));
    },
    create(req: CreateBotRequest) {
      return createBotRecordInStore({
        db,
        bus: noopBus,
        root: botsRoot,
        recipePath,
        readBindings: () => bindings.read(),
        writeBindings: (next) => bindings.write(next),
        hydrate: (bot) => hydrate(bot),
        checkEntry: () => undefined,
        req,
      });
    },
  };

  return { adapter, bindings };
}

function closeOutArchivedProjects(
  db: IndexDb,
  botsAdapter: ReconcileOrphanedBotsLike,
  archivedMetaProjects: Record<string, { archivedAt: string }>,
): ArchivedProjectCloseoutItem[] {
  const results: ArchivedProjectCloseoutItem[] = [];
  const allProjects = db.projects();
  const allBots = botsAdapter.list();

  for (const project of allProjects) {
    if (project.isSystem) continue;
    const isLegacyMetaArchived =
      project.archiveState === "active" &&
      (project.archiveEpoch ?? 0) === 0 &&
      Boolean(archivedMetaProjects[project.projectId]);
    const isAlreadyArchived = project.archiveState === "archived" || project.archiveState === "archiving";
    if (!isLegacyMetaArchived && !isAlreadyArchived) continue;

    const boundBotIds = allBots.filter((b) => b.projectId === project.projectId).map((b) => b.botId);
    const batchId = isLegacyMetaArchived
      ? `legacy-meta:${randomUUID()}`
      : project.archiveBatchId || `maintenance-archive:${randomUUID()}`;
    const at = now();

    let archivedThreads = 0;
    let archivedBots = 0;
    let pausedSchedules = 0;
    let touchedProject = false;

    db.transaction(() => {
      if (isLegacyMetaArchived) {
        const res = db.sql
          .prepare(
            "UPDATE projects SET archive_state='archived', archive_epoch=archive_epoch+1, archive_batch_id=?, updated_at=? WHERE project_id=? AND archive_state='active' AND archive_epoch=0",
          )
          .run(batchId, at, project.projectId);
        touchedProject = Number(res.changes) > 0;
        if (!touchedProject) return;
      } else if (project.archiveState === "archiving" || !project.archiveBatchId) {
        const res = db.sql
          .prepare("UPDATE projects SET archive_state='archived', archive_batch_id=?, updated_at=? WHERE project_id=?")
          .run(batchId, at, project.projectId);
        touchedProject = Number(res.changes) > 0;
      }

      const tRes = db.sql
        .prepare("UPDATE threads SET archived=1, archive_batch_id=?, updated_at=? WHERE project_id=? AND archived=0")
        .run(batchId, at, project.projectId);
      archivedThreads = Number(tRes.changes);

      const archiveBotStmt = db.sql.prepare(
        "UPDATE bots SET archived=1, archive_batch_id=?, suspended_thread_id=COALESCE(active_thread_id, suspended_thread_id), active_thread_id=NULL, status='idle', updated_at=? WHERE bot_id=? AND archived=0",
      );
      for (const botId of boundBotIds) {
        const bRes = archiveBotStmt.run(batchId, at, botId);
        archivedBots += Number(bRes.changes);
      }

      const sRes = db.sql
        .prepare(
          "UPDATE schedules SET enabled=0, paused_by_batch=?, schedule_rev=schedule_rev+1, updated_at=? WHERE project_id=? AND enabled=1",
        )
        .run(batchId, at, project.projectId);
      pausedSchedules = Number(sRes.changes);
    });

    if (touchedProject || archivedThreads > 0 || archivedBots > 0 || pausedSchedules > 0) {
      results.push({
        projectId: project.projectId,
        projectName: project.name,
        source: isLegacyMetaArchived ? "legacy_meta" : "archived_residual",
        archivedThreads,
        archivedBots,
        pausedSchedules,
      });
    }
  }

  return results;
}

function resolveOrphanChainKey(thread: ThreadRecord, byId: ReadonlyMap<string, ThreadRecord>): string {
  const direct = typeof thread.originId === "string" ? thread.originId.trim() : "";
  if (direct) return `origin:${direct}`;
  let cur = thread;
  const seen = new Set<string>([cur.threadId]);
  while (cur.previousThreadId) {
    const prev = byId.get(cur.previousThreadId);
    if (!prev || seen.has(prev.threadId)) break;
    seen.add(prev.threadId);
    const prevOrigin = typeof prev.originId === "string" ? prev.originId.trim() : "";
    if (prevOrigin) return `origin:${prevOrigin}`;
    cur = prev;
  }
  return `root:${cur.threadId}`;
}

function classifyOrphanAssistantCandidates(
  project: ProjectRecord,
  candidateThreads: readonly ThreadRecord[],
): { status: "unique_eligible" | "ambiguous" | "no_assistant_identity" | "none"; chainCount: number } {
  const byId = new Map(candidateThreads.map((t) => [t.threadId, t]));
  const chains = new Map<string, ThreadRecord[]>();
  for (const t of candidateThreads) {
    const key = resolveOrphanChainKey(t, byId);
    const list = chains.get(key);
    if (list) list.push(t);
    else chains.set(key, [t]);
  }
  const activeChains = Array.from(chains.values()).filter((list) =>
    list.some((t) => !t.archived && !t.rolloverRetired),
  );
  if (activeChains.length === 0) return { status: "none", chainCount: 0 };

  const exactPrefix = `${project.name} · 项目助手`;
  const identityChains = activeChains.filter((list) =>
    list.some((t) => {
      const title = (t.title ?? "").trim();
      return title.includes(exactPrefix) || title.includes("项目助手");
    }),
  );
  if (identityChains.length === 0) return { status: "no_assistant_identity", chainCount: activeChains.length };
  if (identityChains.length > 1) return { status: "ambiguous", chainCount: identityChains.length };
  return { status: "unique_eligible", chainCount: 1 };
}

/**
 * Only entries explicitly sunsetted in Syn (`isLegacySunsetEntryId`) are automatically classified
 * as obsolete. Active entries (including `lenny` API Key / pure-labor / warp) are never auto-pruned;
 * specific never-run shell bots can be removed explicitly via `--prune-bot-ids`.
 */
function isObsoleteShellEntry(bot: Pick<BotRecord, "entryId">): boolean {
  return isLegacySunsetEntryId(bot.entryId);
}

function executeRecoveryPass(params: {
  workDir: string;
  mode: "dry_run" | "apply";
  nowMs: number;
  staleLennyDays: number;
  pruneEmptyBots: EmptyBotPruneMode;
  pruneBotIds: ReadonlySet<string>;
}): Omit<OfflineMaintenanceRecoverReport, "dataDir" | "backupDir"> {
  const { workDir, mode, nowMs, staleLennyDays, pruneEmptyBots, pruneBotIds } = params;
  const db = new IndexDb(workDir);
  try {
    const noopBus = new EventBus(() => {});
    const { adapter: botsAdapter, bindings } = createOfflineBotsAdapter(db, workDir);
    const meta = new ConversationMeta(workDir);
    const metaSnap = meta.requireReadable();

    // 1. Cascade closeout for archived projects (legacy preferences.json + residual archived rows).
    const archivedProjectsCloseout = closeOutArchivedProjects(
      db,
      botsAdapter,
      metaSnap.archivedProjects ?? {},
    );

    // 2. Lossless recovery for active non-system projects with unambiguous orphaned project-assistant chains.
    const orphanedProjectAssistants: RecoveredProjectAssistantItem[] = [];
    const skippedOrphanProjects: SkippedOrphanProjectItem[] = [];
    for (const project of db.projects()) {
      if (project.isSystem || isProjectArchived(db, project.projectId)) continue;
      const allBots = botsAdapter.list();
      const activeAssistant = allBots.find(
        (b) => !b.archived && !isExpertSubagentBot(b) && b.projectId === project.projectId && isDedicatedProjectAssistantBot(b, project),
      );
      if (activeAssistant && activeAssistant.activeThreadId) continue;
      const otherLiveBotIds = new Set(
        allBots.filter((b) => !b.archived && b.botId !== activeAssistant?.botId).map((b) => b.botId),
      );
      const candidates = db
        .threads()
        .filter(
          (t) =>
            t.projectId === project.projectId &&
            t.originKind === "bot" &&
            !t.rolloverRetired &&
            (!t.botId || !otherLiveBotIds.has(t.botId)),
        );
      if (candidates.length === 0) continue;

      if (metaSnap.projectMeta?.[project.projectId]?.assistantDisabled === true) {
        skippedOrphanProjects.push({
          projectId: project.projectId,
          projectName: project.name,
          reason: "assistant_disabled",
          candidateChainCount: 1,
        });
        continue;
      }

      const check = classifyOrphanAssistantCandidates(project, candidates);
      if (check.status === "none") continue;
      if (check.status !== "unique_eligible") {
        skippedOrphanProjects.push({
          projectId: project.projectId,
          projectName: project.name,
          reason: check.status === "ambiguous" ? "ambiguous_chains" : "no_assistant_identity",
          candidateChainCount: check.chainCount,
        });
        continue;
      }

      const recovered = reconcileOrphanedProjectAssistant(db, botsAdapter, project.projectId, {
        publish: false,
      });
      if (recovered.reconciled && recovered.bot && recovered.botId) {
        const activeThread = recovered.activeThreadId
          ? db.threads().find((t) => t.threadId === recovered.activeThreadId)
          : undefined;
        orphanedProjectAssistants.push({
          projectId: project.projectId,
          projectName: project.name,
          botId: recovered.botId,
          botName: recovered.bot.name,
          activeThreadId: recovered.activeThreadId,
          retiredThreadCount: recovered.retiredThreadIds.length,
          preservedOriginId: activeThread?.originId ?? null,
        });
      }
    }

    // 3. Reconcile legacy archived bot rollover windows & duplicate active bot threads.
    const legacyBotThreads = reconcileLegacyBotThreads(db, botsAdapter, noopBus, { publish: false });

    // 3b. Losslessly archive residual unowned orphan bot threads in active projects that already have a live assistant.
    const projectsById = new Map(db.projects().map((p) => [p.projectId, p]));
    const liveBotsAfterReconcile = botsAdapter.list().filter((b) => !b.archived);
    const liveBotIds = new Set(liveBotsAfterReconcile.map((b) => b.botId));
    const liveActiveBotThreadIds = new Set(
      liveBotsAfterReconcile.map((b) => b.activeThreadId).filter((tid): tid is string => Boolean(tid)),
    );
    const projectsWithLiveAssistant = new Set(
      db
        .projects()
        .filter(
          (p) =>
            !p.isSystem &&
            !isProjectArchived(db, p.projectId) &&
            liveBotsAfterReconcile.some((b) => b.projectId === p.projectId && isDedicatedProjectAssistantBot(b, p)),
        )
        .map((p) => p.projectId),
    );
    const archivedOrphanBotThreads: ArchivedOrphanBotThreadItem[] = [];
    db.transaction(() => {
      for (const thread of db.threads()) {
        if (thread.archived || thread.rolloverRetired) continue;
        if (thread.originKind !== "bot") continue;
        if (!projectsWithLiveAssistant.has(thread.projectId)) continue;
        if (liveActiveBotThreadIds.has(thread.threadId)) continue;
        if (thread.botId && liveBotIds.has(thread.botId)) continue;
        db.update(thread.threadId, { archived: true, rolloverRetired: true, archiveBatchId: null });
        archivedOrphanBotThreads.push({
          threadId: thread.threadId,
          projectId: thread.projectId,
          projectName: projectsById.get(thread.projectId)?.name ?? thread.projectId,
          title: thread.title,
          lastActivityAt: thread.lastActivityAt,
          botId: thread.botId ?? null,
        });
      }
    });

    // 4. Archive stale dead error `lenny` SUBTHREADS ONLY (parentThreadId required; top-level threads preserved).
    const staleCutoffMs = nowMs - Math.max(0, staleLennyDays) * 86_400_000;
    const staleErrorLennyThreads: StaleErrorLennyThreadItem[] = [];
    db.transaction(() => {
      for (const thread of db.threads()) {
        if (thread.archived) continue;
        if (thread.entryId !== "lenny") continue;
        if (thread.status !== "error" && thread.status !== "load_error") continue;
        if (thread.originKind === "room" || thread.botId) continue;
        const parentThreadId = metaSnap.threads?.[thread.threadId]?.parentThreadId?.trim() ?? "";
        if (!parentThreadId) continue;
        const activityMs = Date.parse(thread.lastActivityAt || thread.updatedAt || thread.createdAt);
        if (!Number.isFinite(activityMs) || activityMs > staleCutoffMs) continue;
        db.update(thread.threadId, { archived: true });
        staleErrorLennyThreads.push({
          threadId: thread.threadId,
          projectId: thread.projectId,
          projectName: projectsById.get(thread.projectId)?.name ?? thread.projectId,
          title: thread.title,
          lastActivityAt: thread.lastActivityAt,
          status: thread.status,
          parentThreadId,
        });
      }
    });

    // 5. Inspect (and optionally prune) empty never-run unprotected shell bots.
    const allThreadsAfter = db.threads();
    const emptyShellBots: EmptyShellBotItem[] = [];
    const botIdsToDelete: string[] = [];
    for (const bot of botsAdapter.list()) {
      if (bot.archived) continue;
      if (bot.activeThreadId != null || bot.previousThreadId != null || bot.lastUsed != null) continue;
      if (isProtectedBuiltinOrProjectBot(bot, db)) continue;
      const hasAnyThread = allThreadsAfter.some(
        (t) => t.botId === bot.botId || (t.originKind === "bot" && t.originId === bot.botId),
      );
      if (hasAnyThread) continue;
      const obsoleteEntry = isObsoleteShellEntry(bot);
      const shouldPrune =
        pruneBotIds.has(bot.botId) ||
        pruneEmptyBots === "all" ||
        (pruneEmptyBots === "obsolete" && obsoleteEntry);
      if (shouldPrune) botIdsToDelete.push(bot.botId);
      emptyShellBots.push({
        botId: bot.botId,
        name: bot.name,
        entryId: bot.entryId,
        modelId: bot.modelId ?? null,
        projectId: bot.projectId ?? null,
        obsoleteEntry,
        action: shouldPrune ? (mode === "apply" ? "pruned" : "would_prune") : "suggested",
      });
    }

    if (botIdsToDelete.length > 0) {
      db.transaction(() => {
        for (const botId of botIdsToDelete) db.deleteBot(botId);
      });
      const nextBindings = bindings.read();
      let changedBindings = false;
      for (const botId of botIdsToDelete) {
        if (botId in nextBindings) {
          delete nextBindings[botId];
          changedBindings = true;
        }
      }
      if (changedBindings) bindings.write(nextBindings);
    }

    const prunedCount = emptyShellBots.filter((b) => b.action === "pruned" || b.action === "would_prune").length;
    const totalMutations =
      archivedProjectsCloseout.length +
      orphanedProjectAssistants.length +
      archivedOrphanBotThreads.length +
      legacyBotThreads.retiredHistoricalArchivedCount +
      legacyBotThreads.retiredDuplicateActiveCount +
      staleErrorLennyThreads.length +
      prunedCount;

    return {
      mode,
      staleLennyDays,
      pruneEmptyBots,
      archivedProjectsCloseout,
      orphanedProjectAssistants,
      skippedOrphanProjects,
      archivedOrphanBotThreads,
      legacyBotThreads,
      staleErrorLennyThreads,
      emptyShellBots,
      totalMutations,
    };
  } finally {
    db.sql.close();
  }
}

/**
 * Controlled offline maintenance & recovery entrypoint for `kernel.sqlite`.
 * - `apply: false` (default `--dry-run`): runs against an ephemeral private copy so the target dataDir is 100% untouched.
 * - `apply: true` (`--apply`): enforces read-only machine guard + pre-lock integrity check + `kernel.lock`
 *   (refusing to run while a live kernel holds the DB), creates an automatic snapshot backup under
 *   `<dataDir>/db-snapshots/`, and executes idempotent recovery.
 */
export function runOfflineMaintenanceRecover(
  options: OfflineMaintenanceRecoverOptions,
): OfflineMaintenanceRecoverReport {
  const dataDir = path.resolve(options.dataDir);
  const sqliteFile = path.join(dataDir, "kernel.sqlite");
  if (!fs.existsSync(sqliteFile)) {
    throw new Error(`未找到数据库文件：${sqliteFile}`);
  }
  const apply = Boolean(options.apply);
  const nowMs = options.nowMs ?? Date.now();
  const staleLennyDays = options.staleLennyDays ?? 2;
  const pruneEmptyBots: EmptyBotPruneMode = options.pruneEmptyBots ?? "none";
  const pruneBotIds = new Set((options.pruneBotIds ?? []).map((id) => id.trim()).filter(Boolean));

  if (!apply) {
    const sandbox = createDryRunSandbox(dataDir);
    try {
      const result = executeRecoveryPass({
        workDir: sandbox,
        mode: "dry_run",
        nowMs,
        staleLennyDays,
        pruneEmptyBots,
        pruneBotIds,
      });
      return { ...result, dataDir, backupDir: null };
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  }

  if (isReadOnlyMachine(dataDir)) {
    throw new Error("当前数据目录处于只读模式（readOnlyMode），已拒绝执行 --apply 写入；请仅使用 --dry-run 预览");
  }
  assertSqliteHealthyBeforeApply(dataDir);

  const unlock = acquireLock(dataDir);
  try {
    const backupDir = createMaintenanceBackup(dataDir);
    const result = executeRecoveryPass({
      workDir: dataDir,
      mode: "apply",
      nowMs,
      staleLennyDays,
      pruneEmptyBots,
      pruneBotIds,
    });
    return { ...result, dataDir, backupDir };
  } finally {
    unlock();
  }
}

export function formatOfflineMaintenanceRecoverSummary(report: OfflineMaintenanceRecoverReport): string {
  const lines: string[] = [];
  const tag = report.mode === "apply" ? "已执行 (--apply)" : "只读预览 (--dry-run)";
  lines.push(`=== Syn 离线维护与现网复原 [${tag}] ===`);
  lines.push(`数据目录: ${report.dataDir}`);
  if (report.backupDir) lines.push(`自动备份: ${report.backupDir}`);

  lines.push(`\n1. 已归档项目级联收口 (${report.archivedProjectsCloseout.length} 项):`);
  if (report.archivedProjectsCloseout.length === 0) {
    lines.push("   - 无需处理");
  } else {
    for (const item of report.archivedProjectsCloseout) {
      lines.push(
        `   - ${item.projectName} (${item.source}): 归档对话 ${item.archivedThreads} 条, 归档助手 ${item.archivedBots} 个, 暂停定时 ${item.pausedSchedules} 个`,
      );
    }
  }

  lines.push(`\n2. 失联/误删项目助手无损复原 (${report.orphanedProjectAssistants.length} 项):`);
  if (report.orphanedProjectAssistants.length === 0) {
    lines.push("   - 无需处理");
  } else {
    for (const item of report.orphanedProjectAssistants) {
      lines.push(
        `   - ${item.projectName} -> ${item.botName} (activeThread=${item.activeThreadId ?? "none"}, 历史换窗收口=${item.retiredThreadCount} 条, 原始身份链=${item.preservedOriginId ?? "root"})`,
      );
    }
  }
  if (report.skippedOrphanProjects.length > 0) {
    for (const skip of report.skippedOrphanProjects) {
      lines.push(`   - [跳过] ${skip.projectName} (原因: ${skip.reason}, 候选链=${skip.candidateChainCount})`);
    }
  }

  lines.push(`\n3. 历史换窗会话与重复活跃会话收敛:`);
  lines.push(`   - 历史已归档换窗转 rollover_retired: ${report.legacyBotThreads.retiredHistoricalArchivedCount} 条`);
  lines.push(`   - 重复活跃助手会话收口: ${report.legacyBotThreads.retiredDuplicateActiveCount} 条`);
  lines.push(`   - 现存助手项目残留旧孤儿会话无损归档: ${report.archivedOrphanBotThreads.length} 条`);
  for (const orphan of report.archivedOrphanBotThreads) {
    lines.push(`     · [${orphan.projectName}] ${orphan.title} (${orphan.threadId}, ${orphan.lastActivityAt})`);
  }

  lines.push(
    `\n4. 过期死报错 lenny 子对话归档收口 (阈值 >= ${report.staleLennyDays} 天, 共 ${report.staleErrorLennyThreads.length} 条):`,
  );
  if (report.staleErrorLennyThreads.length === 0) {
    lines.push("   - 无需处理");
  } else {
    for (const item of report.staleErrorLennyThreads) {
      lines.push(`   - [${item.projectName}] ${item.title} (${item.lastActivityAt})`);
    }
  }

  lines.push(`\n5. 空壳从未运行过的非受保护 Bot (${report.emptyShellBots.length} 个):`);
  if (report.emptyShellBots.length === 0) {
    lines.push("   - 无");
  } else {
    for (const bot of report.emptyShellBots) {
      const kind = bot.obsoleteEntry ? "已下线入口空壳" : "从未运行自定义助手(默认保留，可用 --prune-bot-ids 精确清理)";
      lines.push(`   - ${bot.name} (botId=${bot.botId}) [entry=${bot.entryId}, model=${bot.modelId ?? "-"}] -> ${kind} [${bot.action}]`);
    }
  }

  lines.push(`\n总计待执行/已执行变更项: ${report.totalMutations}`);
  return lines.join("\n");
}
