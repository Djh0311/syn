import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { AuditStore } from "./auditStore";
import { CURRENT_DB_SCHEMA_VERSION, type IndexDb } from "./db";
import { hasActiveProjectVerifyRuns } from "./harness/projectVerifyStore";
import type { TrashItem, TrashStore } from "./trashStore";

export const DEFAULT_LOCAL_ARTIFACT_MAX_AGE_MS = 30 * 86_400_000;

const MIN_YOUNGER_HEALTHY_DB_SNAPSHOTS = 2;
const KERNEL_DB_SNAPSHOT_RE = /^kernel-.*\.sqlite$/;
const UUID_SNAPSHOT_JSON_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/i;
const UUID_NODE_TOKENS_JSON_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.node-tokens\.json$/i;

export type CleanupDbLike =
  | Pick<IndexDb, "tools">
  | { sql: { prepare: (sql: string) => { all: () => unknown[] } } };

export interface PurgeExpiredLocalArtifactsOptions {
  dataDir: string;
  maxAgeMs?: number;
  nowMs?: number;
  dryRun?: boolean;
  audit?: Pick<AuditStore, "protectedSnapshotIds">;
  trash?: Pick<TrashStore, "list">;
  db?: CleanupDbLike;
  activeVerifyProjectIds?: ReadonlySet<string>;
}

export interface PurgeExpiredLocalArtifactsResult {
  dryRun: boolean;
  cutoffMs: number;
  deleted: string[];
  skipped: Array<{ category: string; reason: string }>;
  counts: {
    playgroundReports: number;
    toolboxLogs: number;
    harnessVerifyLogs: number;
    dbSnapshots: number;
    governanceSnapshots: number;
    settingsSnapshots: number;
    total: number;
  };
}

function isInsideRealRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/**
 * Resolve a chain of relative segments under `realRoot`, refusing symlinks at every level
 * and verifying the resolved real path remains strictly inside `realRoot`.
 */
function resolveSafeExistingPath(realRoot: string, segments: readonly string[]): { fullPath: string; stat: fs.Stats } | null {
  let cursor = realRoot;
  let lastStat: fs.Stats | undefined;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return null;
    }
    cursor = path.join(cursor, seg);
    const st = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) return null;
    lastStat = st;
  }
  if (!lastStat) return null;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(cursor);
  } catch (error) {
    console.warn("[maintenanceCleanup] 解析真实路径失败:", cursor, error);
    return null;
  }
  if (!isInsideRealRoot(realRoot, realTarget)) return null;
  return { fullPath: realTarget, stat: lastStat };
}

function isSafeRegularFile(targetPath: string, realRoot: string): fs.Stats | null {
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return null;
  try {
    const realTarget = fs.realpathSync(targetPath);
    if (!isInsideRealRoot(realRoot, realTarget)) return null;
    return st;
  } catch (error) {
    console.warn("[maintenanceCleanup] 校验普通文件失败:", targetPath, error);
    return null;
  }
}

/**
 * Recursively verify that `targetPath` (file or directory) contains zero symlinks,
 * stays inside `realRoot`, and EVERY file and subdirectory under it has `mtimeMs < cutoffMs`.
 */
function isTreeCompletelyExpired(targetPath: string, realRoot: string, cutoffMs: number, depth = 0): boolean {
  if (depth > 32) return false;
  const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return false;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(targetPath);
  } catch (error) {
    console.warn("[maintenanceCleanup] 递归路径校验失败:", targetPath, error);
    return false;
  }
  if (!isInsideRealRoot(realRoot, realTarget)) return false;

  if (st.isFile()) {
    return st.nlink === 1 && st.mtimeMs < cutoffMs;
  }
  if (!st.isDirectory()) return false;
  if (st.mtimeMs >= cutoffMs) return false;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realTarget, { withFileTypes: true });
  } catch (error) {
    console.warn("[maintenanceCleanup] 读取目录失败，已跳过:", realTarget, error);
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) return false;
    const childPath = path.join(realTarget, entry.name);
    if (!isTreeCompletelyExpired(childPath, realRoot, cutoffMs, depth + 1)) {
      return false;
    }
  }
  return true;
}

const REQUIRED_KERNEL_DB_TABLES = [
  "projects",
  "threads",
  "idempotency_requests",
  "touched_files",
  "schedules",
  "toolbox_items",
  "bots",
  "notifications",
] as const;

/** Read-only SQLite snapshot integrity check matching `dbRecovery.ts` plus required Syn core tables. */
function isValidKernelSnapshot(filePath: string, realRoot: string): boolean {
  const st = isSafeRegularFile(filePath, realRoot);
  if (!st || st.size < 100) return false;
  let reader: DatabaseSync | undefined;
  try {
    reader = new DatabaseSync(pathToFileURL(filePath).href + "?immutable=1", { readOnly: true });
    const verRow = reader.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
    const version = Number(verRow?.user_version ?? 0);
    if (!Number.isInteger(version) || version < 0 || version > CURRENT_DB_SCHEMA_VERSION) return false;
    const rows = reader.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: unknown }>;
    if (rows.length !== 1 || String(rows[0]?.quick_check ?? "").toLowerCase() !== "ok") return false;
    const tableRows = reader
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name?: unknown }>;
    const existingTables = new Set(
      tableRows.map((row) => (typeof row?.name === "string" ? row.name : "")).filter(Boolean),
    );
    return REQUIRED_KERNEL_DB_TABLES.every((tableName) => existingTables.has(tableName));
  } catch (error) {
    console.warn("[maintenanceCleanup] 跳过不可用数据库快照:", path.basename(filePath), error);
    return false;
  } finally {
    reader?.close();
  }
}

function collectLogReferencesFromJson(value: unknown, refs: Set<string>, depth = 0): void {
  if (depth > 8 || value == null) return;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return;
    if (trimmed.endsWith(".log")) {
      refs.add(path.posix.basename(trimmed.replace(/\\/g, "/")));
    }
    for (const match of trimmed.matchAll(/([a-zA-Z0-9_-]+\.log)\b/g)) {
      refs.add(match[1]!);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLogReferencesFromJson(item, refs, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if ((k === "tool_id" || k === "toolId") && typeof v === "string" && v.trim()) {
        refs.add(`${v.trim()}.log`);
      }
      collectLogReferencesFromJson(v, refs, depth + 1);
    }
  }
}

function collectProtectedToolboxLogs(
  db: CleanupDbLike | undefined,
  trash: Pick<TrashStore, "list"> | undefined,
  nowMs: number,
): { ok: true; protectedFiles: Set<string> } | { ok: false; reason: string } {
  if (!db) return { ok: false, reason: "缺少 db 实例，fail-closed 跳过 toolbox-logs" };
  if (!trash) return { ok: false, reason: "缺少 trash 实例，fail-closed 跳过 toolbox-logs" };
  const protectedFiles = new Set<string>();

  try {
    if ("tools" in db && typeof db.tools === "function") {
      for (const tool of db.tools()) {
        if (tool?.toolId) protectedFiles.add(`${tool.toolId}.log`);
      }
    } else if ("sql" in db && db.sql) {
      const rows = db.sql.prepare("SELECT tool_id FROM toolbox_items").all() as Array<{ tool_id?: unknown }>;
      for (const row of rows) {
        if (typeof row?.tool_id === "string" && row.tool_id.trim()) {
          protectedFiles.add(`${row.tool_id.trim()}.log`);
        }
      }
    } else {
      return { ok: false, reason: "db 不支持读取 toolbox_items，fail-closed 跳过 toolbox-logs" };
    }
  } catch (error) {
    console.warn("[maintenanceCleanup] 读取 toolbox_items 失败，已 fail-closed 跳过 toolbox-logs:", error);
    return { ok: false, reason: "读取 toolbox_items 异常" };
  }

  try {
    const trashItems = trash.list({ includeRestored: true, includeExpired: true }) as TrashItem[];
    for (const item of trashItems) {
      if (!item || item.restoredAt) continue;
      if (item.expiresAt) {
        const expMs = Date.parse(item.expiresAt);
        if (Number.isFinite(expMs) && expMs <= nowMs) continue;
      }
      if (item.kind === "tool" && item.resourceId) {
        protectedFiles.add(`${item.resourceId}.log`);
      }
      if (item.attachments) {
        collectLogReferencesFromJson(item.attachments, protectedFiles);
      }
      if (item.payload && typeof item.payload === "object") {
        const payload = item.payload as {
          linkedToolIds?: unknown;
          tables?: { toolbox_items?: Array<{ tool_id?: unknown }> };
        };
        if (Array.isArray(payload.linkedToolIds)) {
          for (const id of payload.linkedToolIds) {
            if (typeof id === "string" && id.trim()) protectedFiles.add(`${id.trim()}.log`);
          }
        }
        if (Array.isArray(payload.tables?.toolbox_items)) {
          for (const row of payload.tables.toolbox_items) {
            if (typeof row?.tool_id === "string" && row.tool_id.trim()) {
              protectedFiles.add(`${row.tool_id.trim()}.log`);
            }
          }
        }
      }
    }
  } catch (error) {
    console.warn("[maintenanceCleanup] 读取 trash 引用失败，已 fail-closed 跳过 toolbox-logs:", error);
    return { ok: false, reason: "读取回收站引用异常" };
  }

  return { ok: true, protectedFiles };
}

function collectProtectedHarnessVerifyLogs(
  realRoot: string,
  projectId: string,
  activeVerifyProjectIds?: ReadonlySet<string>,
): { ok: true; protectedFiles: Set<string> } | { ok: false; reason: string } {
  if (hasActiveProjectVerifyRuns(projectId) || activeVerifyProjectIds?.has(projectId)) {
    return { ok: false, reason: `项目 ${projectId} 存在运行中的验收任务，已跳过` };
  }
  const stateRawPath = path.join(realRoot, "modules", "harness-verify", `${projectId}.json`);
  const stateLstat = fs.lstatSync(stateRawPath, { throwIfNoEntry: false });
  if (!stateLstat) {
    return { ok: true, protectedFiles: new Set<string>() };
  }
  const stateTarget = resolveSafeExistingPath(realRoot, ["modules", "harness-verify", `${projectId}.json`]);
  if (!stateTarget || !isSafeRegularFile(stateTarget.fullPath, realRoot)) {
    return { ok: false, reason: `项目 ${projectId} 验收状态文件异常或为软链接，fail-closed 跳过` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(stateTarget.fullPath, "utf8"));
  } catch (error) {
    console.warn("[maintenanceCleanup] 解析验收记录失败，fail-closed 跳过:", projectId, error);
    return { ok: false, reason: `项目 ${projectId} 验收状态文件损坏不可读，fail-closed 跳过` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `项目 ${projectId} 验收状态结构无效，fail-closed 跳过` };
  }
  const doc = parsed as {
    commands?: unknown;
    runs?: unknown;
    latestRunIdByCommandId?: unknown;
    activeRuns?: unknown;
  };
  if (Array.isArray(doc.activeRuns) && doc.activeRuns.length > 0) {
    return { ok: false, reason: `项目 ${projectId} 记录存在活跃验收运行，已跳过` };
  }
  if (!Array.isArray(doc.commands) || !Array.isArray(doc.runs)) {
    return { ok: false, reason: `项目 ${projectId} 验收状态缺少 commands/runs，fail-closed 跳过` };
  }

  const protectedFiles = new Set<string>();
  const latestMap =
    doc.latestRunIdByCommandId && typeof doc.latestRunIdByCommandId === "object" && !Array.isArray(doc.latestRunIdByCommandId)
      ? (doc.latestRunIdByCommandId as Record<string, unknown>)
      : {};
  const runsById = new Map<string, { runId: string; commandId?: string; logRelPath?: string }>();
  for (const r of doc.runs) {
    if (!r || typeof r !== "object") continue;
    const rec = r as { runId?: unknown; commandId?: unknown; logRelPath?: unknown };
    if (typeof rec.runId === "string" && rec.runId.trim()) {
      runsById.set(rec.runId.trim(), {
        runId: rec.runId.trim(),
        commandId: typeof rec.commandId === "string" ? rec.commandId : undefined,
        logRelPath: typeof rec.logRelPath === "string" ? rec.logRelPath : undefined,
      });
    }
  }
  const protectRun = (run: { runId: string; logRelPath?: string } | undefined, fallbackRunId?: string) => {
    const rid = run?.runId ?? fallbackRunId;
    if (rid) protectedFiles.add(`${rid}.log`);
    if (run?.logRelPath) {
      const base = path.posix.basename(run.logRelPath.replace(/\\/g, "/"));
      if (base.endsWith(".log")) protectedFiles.add(base);
    }
  };
  for (const c of doc.commands) {
    if (!c || typeof c !== "object") continue;
    const cid = (c as { commandId?: unknown }).commandId;
    if (typeof cid !== "string" || !cid.trim()) continue;
    const mappedRunId = typeof latestMap[cid] === "string" ? String(latestMap[cid]).trim() : "";
    if (mappedRunId) {
      protectRun(runsById.get(mappedRunId), mappedRunId);
      continue;
    }
    const newestForCmd = Array.from(runsById.values()).find((r) => r.commandId === cid);
    if (newestForCmd) protectRun(newestForCmd);
  }
  return { ok: true, protectedFiles };
}

function readProtectedAuditSnapshots(
  realRoot: string,
  audit: Pick<AuditStore, "protectedSnapshotIds"> | undefined,
): { ok: true; ids: Set<string> } | { ok: false; reason: string } {
  if (!audit) return { ok: false, reason: "缺少 audit 实例，fail-closed 跳过治理与设置快照清理" };
  const auditFile = resolveSafeExistingPath(realRoot, ["modules", "governance", "audit.json"]);
  if (!auditFile || !auditFile.stat.isFile() || auditFile.stat.nlink !== 1) {
    return { ok: false, reason: "审计文件缺失或异常，fail-closed 跳过治理与设置快照清理" };
  }
  try {
    const res = audit.protectedSnapshotIds();
    if (!res || res.ok !== true) {
      return { ok: false, reason: "审计记录损坏或不可确认完整，fail-closed 跳过治理与设置快照清理" };
    }
    return { ok: true, ids: res.ids };
  } catch (error) {
    console.warn("[maintenanceCleanup] 读取审计保护快照集异常，已 fail-closed 跳过:", error);
    return { ok: false, reason: "读取审计保护快照集异常" };
  }
}

/**
 * Safely purge strictly whitelisted expired (>30d by default) local artifacts inside `dataDir`.
 * Never touches KB, user projects, `kernel.sqlite*`, `threads`, `bots`, `versions`, `upgrade`,
 * `keystore`, `secrets`, `modules/memory/results`, `modules/migrations/backups`, or `backup*`.
 */
export function purgeExpiredLocalArtifacts(
  options: PurgeExpiredLocalArtifactsOptions,
): PurgeExpiredLocalArtifactsResult {
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_LOCAL_ARTIFACT_MAX_AGE_MS;
  const cutoffMs = nowMs - maxAgeMs;
  const dryRun = options.dryRun === true;

  const result: PurgeExpiredLocalArtifactsResult = {
    dryRun,
    cutoffMs,
    deleted: [],
    skipped: [],
    counts: {
      playgroundReports: 0,
      toolboxLogs: 0,
      harnessVerifyLogs: 0,
      dbSnapshots: 0,
      governanceSnapshots: 0,
      settingsSnapshots: 0,
      total: 0,
    },
  };

  if (!Number.isFinite(cutoffMs) || maxAgeMs <= 0) {
    result.skipped.push({ category: "all", reason: "无效的清理时间窗口" });
    return result;
  }

  const absDataDir = path.resolve(options.dataDir);
  const rootStat = fs.lstatSync(absDataDir, { throwIfNoEntry: false });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    result.skipped.push({ category: "all", reason: "dataDir 不存在或为软链接" });
    return result;
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(absDataDir);
  } catch (error) {
    console.warn("[maintenanceCleanup] 解析 dataDir 真实路径失败:", error);
    result.skipped.push({ category: "all", reason: "无法解析 dataDir 真实路径" });
    return result;
  }

  // 1. playground-reports/<entry>
  const playgroundDir = resolveSafeExistingPath(realRoot, ["playground-reports"]);
  if (playgroundDir?.stat.isDirectory()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(playgroundDir.fullPath, { withFileTypes: true });
    } catch (error) {
      console.warn("[maintenanceCleanup] 读取 playground-reports 失败:", error);
      result.skipped.push({ category: "playground-reports", reason: "目录读取失败" });
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const target = resolveSafeExistingPath(realRoot, ["playground-reports", entry.name]);
      if (!target) continue;
      if (!isTreeCompletelyExpired(target.fullPath, realRoot, cutoffMs)) continue;
      // Re-verify immediately before removal.
      const recheck = resolveSafeExistingPath(realRoot, ["playground-reports", entry.name]);
      if (!recheck || !isTreeCompletelyExpired(recheck.fullPath, realRoot, cutoffMs)) continue;
      if (!dryRun) {
        if (recheck.stat.isDirectory()) {
          fs.rmSync(recheck.fullPath, { recursive: true, force: false });
        } else {
          fs.unlinkSync(recheck.fullPath);
        }
      }
      result.deleted.push(`playground-reports/${entry.name}`);
      result.counts.playgroundReports += 1;
    }
  }

  // 2. toolbox-logs/<file>.log
  const toolboxLogsDir = resolveSafeExistingPath(realRoot, ["toolbox-logs"]);
  if (toolboxLogsDir?.stat.isDirectory()) {
    const initialProtection = collectProtectedToolboxLogs(options.db, options.trash, nowMs);
    if (!initialProtection.ok) {
      result.skipped.push({ category: "toolbox-logs", reason: initialProtection.reason });
    } else {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(toolboxLogsDir.fullPath, { withFileTypes: true });
      } catch (error) {
        console.warn("[maintenanceCleanup] 读取 toolbox-logs 失败:", error);
        result.skipped.push({ category: "toolbox-logs", reason: "目录读取失败" });
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".log")) continue;
        if (initialProtection.protectedFiles.has(entry.name)) continue;
        const target = resolveSafeExistingPath(realRoot, ["toolbox-logs", entry.name]);
        if (!target) continue;
        const st = isSafeRegularFile(target.fullPath, realRoot);
        if (!st || st.mtimeMs >= cutoffMs) continue;
        // Re-verify path, mtime, and active references right before deleting.
        const recheckProtection = collectProtectedToolboxLogs(options.db, options.trash, nowMs);
        if (!recheckProtection.ok || recheckProtection.protectedFiles.has(entry.name)) continue;
        const recheckStat = isSafeRegularFile(target.fullPath, realRoot);
        if (!recheckStat || recheckStat.mtimeMs >= cutoffMs) continue;
        if (!dryRun) {
          fs.unlinkSync(target.fullPath);
        }
        result.deleted.push(`toolbox-logs/${entry.name}`);
        result.counts.toolboxLogs += 1;
      }
    }
  }

  // 3. db-snapshots/kernel-*.sqlite
  const dbSnapshotsDir = resolveSafeExistingPath(realRoot, ["db-snapshots"]);
  if (dbSnapshotsDir?.stat.isDirectory()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dbSnapshotsDir.fullPath, { withFileTypes: true });
    } catch (error) {
      console.warn("[maintenanceCleanup] 读取 db-snapshots 失败:", error);
      result.skipped.push({ category: "db-snapshots", reason: "目录读取失败" });
    }
    const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isFile() || !KERNEL_DB_SNAPSHOT_RE.test(entry.name)) continue;
      const target = resolveSafeExistingPath(realRoot, ["db-snapshots", entry.name]);
      if (!target) continue;
      const st = isSafeRegularFile(target.fullPath, realRoot);
      if (!st) continue;
      candidates.push({ name: entry.name, fullPath: target.fullPath, mtimeMs: st.mtimeMs });
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    const healthySnapshots = candidates.filter((c) => isValidKernelSnapshot(c.fullPath, realRoot));

    // Delete oldest expired candidates only when at least 2 strictly younger healthy snapshots remain.
    for (const candidate of [...candidates].reverse()) {
      if (candidate.mtimeMs >= cutoffMs) continue;
      const youngerHealthy = healthySnapshots.filter(
        (h) => h.name !== candidate.name && h.mtimeMs > candidate.mtimeMs,
      );
      if (youngerHealthy.length < MIN_YOUNGER_HEALTHY_DB_SNAPSHOTS) continue;
      // Re-verify both target and the >= 2 younger healthy snapshots still exist on disk.
      const recheckTarget = isSafeRegularFile(candidate.fullPath, realRoot);
      if (!recheckTarget || recheckTarget.mtimeMs >= cutoffMs) continue;
      let verifiedYoungerHealthy = 0;
      for (const h of youngerHealthy) {
        if (isValidKernelSnapshot(h.fullPath, realRoot)) {
          verifiedYoungerHealthy += 1;
          if (verifiedYoungerHealthy >= MIN_YOUNGER_HEALTHY_DB_SNAPSHOTS) break;
        }
      }
      if (verifiedYoungerHealthy < MIN_YOUNGER_HEALTHY_DB_SNAPSHOTS) continue;
      if (!dryRun) {
        fs.unlinkSync(candidate.fullPath);
      }
      result.deleted.push(`db-snapshots/${candidate.name}`);
      result.counts.dbSnapshots += 1;
    }
  }

  // 4. modules/governance/snapshots/<id>.json (+ paired .node-tokens.json) & modules/settings/<id>.json
  const govSnapDir = resolveSafeExistingPath(realRoot, ["modules", "governance", "snapshots"]);
  const settingsSnapDir = resolveSafeExistingPath(realRoot, ["modules", "settings"]);

  const expiredGovPrimaries: Array<{ id: string; fileName: string; fullPath: string; pairedTokenName?: string; pairedTokenPath?: string }> = [];
  const expiredGovOrphanTokens: Array<{ id: string; fileName: string; fullPath: string }> = [];
  const expiredSettingsSnaps: Array<{ id: string; fileName: string; fullPath: string }> = [];

  if (govSnapDir?.stat.isDirectory()) {
    try {
      const entries = fs.readdirSync(govSnapDir.fullPath, { withFileTypes: true });
      const primaryIds = new Set<string>();
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const primaryMatch = UUID_SNAPSHOT_JSON_RE.exec(entry.name);
        if (!primaryMatch) continue;
        const id = primaryMatch[1]!;
        primaryIds.add(id.toLowerCase());
        const target = resolveSafeExistingPath(realRoot, ["modules", "governance", "snapshots", entry.name]);
        if (!target) continue;
        const st = isSafeRegularFile(target.fullPath, realRoot);
        if (!st || st.mtimeMs >= cutoffMs) continue;

        const pairedName = `${id}.node-tokens.json`;
        const pairedRawPath = path.join(govSnapDir.fullPath, pairedName);
        const pairedRawStat = fs.lstatSync(pairedRawPath, { throwIfNoEntry: false });
        if (pairedRawStat) {
          const pairedTarget = resolveSafeExistingPath(realRoot, ["modules", "governance", "snapshots", pairedName]);
          const pairedSt = pairedTarget ? isSafeRegularFile(pairedTarget.fullPath, realRoot) : null;
          if (!pairedSt || pairedSt.mtimeMs >= cutoffMs) continue;
          expiredGovPrimaries.push({
            id,
            fileName: entry.name,
            fullPath: target.fullPath,
            pairedTokenName: pairedName,
            pairedTokenPath: pairedTarget!.fullPath,
          });
        } else {
          expiredGovPrimaries.push({ id, fileName: entry.name, fullPath: target.fullPath });
        }
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const tokenMatch = UUID_NODE_TOKENS_JSON_RE.exec(entry.name);
        if (!tokenMatch) continue;
        const id = tokenMatch[1]!;
        if (primaryIds.has(id.toLowerCase())) continue;
        const target = resolveSafeExistingPath(realRoot, ["modules", "governance", "snapshots", entry.name]);
        if (!target) continue;
        const st = isSafeRegularFile(target.fullPath, realRoot);
        if (!st || st.mtimeMs >= cutoffMs) continue;
        expiredGovOrphanTokens.push({ id, fileName: entry.name, fullPath: target.fullPath });
      }
    } catch (error) {
      console.warn("[maintenanceCleanup] 扫描治理快照目录失败:", error);
      result.skipped.push({ category: "governance-snapshots", reason: "目录读取失败" });
    }
  }

  if (settingsSnapDir?.stat.isDirectory()) {
    try {
      const entries = fs.readdirSync(settingsSnapDir.fullPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isFile()) continue;
        const match = UUID_SNAPSHOT_JSON_RE.exec(entry.name);
        if (!match) continue;
        const id = match[1]!;
        const target = resolveSafeExistingPath(realRoot, ["modules", "settings", entry.name]);
        if (!target) continue;
        const st = isSafeRegularFile(target.fullPath, realRoot);
        if (!st || st.mtimeMs >= cutoffMs) continue;
        expiredSettingsSnaps.push({ id, fileName: entry.name, fullPath: target.fullPath });
      }
    } catch (error) {
      console.warn("[maintenanceCleanup] 扫描设置快照目录失败:", error);
      result.skipped.push({ category: "settings-snapshots", reason: "目录读取失败" });
    }
  }

  const hasAuditSnapshotCandidates =
    expiredGovPrimaries.length > 0 || expiredGovOrphanTokens.length > 0 || expiredSettingsSnaps.length > 0;
  if (hasAuditSnapshotCandidates) {
    const auditGuard = readProtectedAuditSnapshots(realRoot, options.audit);
    if (!auditGuard.ok) {
      result.skipped.push({ category: "audit-snapshots", reason: auditGuard.reason });
    } else {
      for (const item of expiredGovPrimaries) {
        if (auditGuard.ids.has(item.id)) continue;
        const recheckAudit = readProtectedAuditSnapshots(realRoot, options.audit);
        if (!recheckAudit.ok || recheckAudit.ids.has(item.id)) continue;
        const recheckPrimary = isSafeRegularFile(item.fullPath, realRoot);
        if (!recheckPrimary || recheckPrimary.mtimeMs >= cutoffMs) continue;
        if (item.pairedTokenPath) {
          const recheckPaired = isSafeRegularFile(item.pairedTokenPath, realRoot);
          if (!recheckPaired || recheckPaired.mtimeMs >= cutoffMs) continue;
          if (!dryRun) fs.unlinkSync(item.pairedTokenPath);
          result.deleted.push(`modules/governance/snapshots/${item.pairedTokenName}`);
          result.counts.governanceSnapshots += 1;
        }
        if (!dryRun) fs.unlinkSync(item.fullPath);
        result.deleted.push(`modules/governance/snapshots/${item.fileName}`);
        result.counts.governanceSnapshots += 1;
      }
      for (const orphan of expiredGovOrphanTokens) {
        if (auditGuard.ids.has(orphan.id)) continue;
        const recheckAudit = readProtectedAuditSnapshots(realRoot, options.audit);
        if (!recheckAudit.ok || recheckAudit.ids.has(orphan.id)) continue;
        const recheckFile = isSafeRegularFile(orphan.fullPath, realRoot);
        if (!recheckFile || recheckFile.mtimeMs >= cutoffMs) continue;
        if (!dryRun) fs.unlinkSync(orphan.fullPath);
        result.deleted.push(`modules/governance/snapshots/${orphan.fileName}`);
        result.counts.governanceSnapshots += 1;
      }
      for (const item of expiredSettingsSnaps) {
        if (auditGuard.ids.has(item.id)) continue;
        const recheckAudit = readProtectedAuditSnapshots(realRoot, options.audit);
        if (!recheckAudit.ok || recheckAudit.ids.has(item.id)) continue;
        const recheckFile = isSafeRegularFile(item.fullPath, realRoot);
        if (!recheckFile || recheckFile.mtimeMs >= cutoffMs) continue;
        if (!dryRun) fs.unlinkSync(item.fullPath);
        result.deleted.push(`modules/settings/${item.fileName}`);
        result.counts.settingsSnapshots += 1;
      }
    }
  }

  // 5. modules/harness-verify/logs/<projectId>/<runId>.log
  const verifyLogsRoot = resolveSafeExistingPath(realRoot, ["modules", "harness-verify", "logs"]);
  if (verifyLogsRoot?.stat.isDirectory()) {
    let projectDirs: fs.Dirent[] = [];
    try {
      projectDirs = fs.readdirSync(verifyLogsRoot.fullPath, { withFileTypes: true });
    } catch (error) {
      console.warn("[maintenanceCleanup] 读取 modules/harness-verify/logs 失败:", error);
      result.skipped.push({ category: "harness-verify-logs", reason: "目录读取失败" });
    }
    for (const projDir of projectDirs) {
      if (projDir.isSymbolicLink() || !projDir.isDirectory()) continue;
      const projPath = resolveSafeExistingPath(realRoot, ["modules", "harness-verify", "logs", projDir.name]);
      if (!projPath?.stat.isDirectory()) continue;

      const initialProtection = collectProtectedHarnessVerifyLogs(
        realRoot,
        projDir.name,
        options.activeVerifyProjectIds,
      );
      if (!initialProtection.ok) {
        result.skipped.push({ category: "harness-verify-logs", reason: initialProtection.reason });
        continue;
      }

      let logEntries: fs.Dirent[] = [];
      try {
        logEntries = fs.readdirSync(projPath.fullPath, { withFileTypes: true });
      } catch (error) {
        console.warn("[maintenanceCleanup] 读取项目验收日志目录失败:", projDir.name, error);
        result.skipped.push({ category: "harness-verify-logs", reason: `读取 ${projDir.name} 日志目录失败` });
        continue;
      }

      for (const entry of logEntries) {
        if (entry.isSymbolicLink() || !entry.isFile() || !entry.name.endsWith(".log")) continue;
        if (initialProtection.protectedFiles.has(entry.name)) continue;
        const target = resolveSafeExistingPath(realRoot, [
          "modules",
          "harness-verify",
          "logs",
          projDir.name,
          entry.name,
        ]);
        if (!target) continue;
        const st = isSafeRegularFile(target.fullPath, realRoot);
        if (!st || st.mtimeMs >= cutoffMs) continue;

        const recheckProtection = collectProtectedHarnessVerifyLogs(
          realRoot,
          projDir.name,
          options.activeVerifyProjectIds,
        );
        if (!recheckProtection.ok || recheckProtection.protectedFiles.has(entry.name)) continue;
        const recheckStat = isSafeRegularFile(target.fullPath, realRoot);
        if (!recheckStat || recheckStat.mtimeMs >= cutoffMs) continue;
        if (!dryRun) {
          fs.unlinkSync(target.fullPath);
        }
        result.deleted.push(`modules/harness-verify/logs/${projDir.name}/${entry.name}`);
        result.counts.harnessVerifyLogs += 1;
      }
    }
  }

  result.counts.total =
    result.counts.playgroundReports +
    result.counts.toolboxLogs +
    result.counts.harnessVerifyLogs +
    result.counts.dbSnapshots +
    result.counts.governanceSnapshots +
    result.counts.settingsSnapshots;
  return result;
}
