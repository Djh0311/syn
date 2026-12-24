import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createBlackboxLogger } from "../shared/blackbox";
import { CURRENT_DB_SCHEMA_VERSION, DatabaseDowngradeError, IndexDb } from "./db";

const CORRUPT_MESSAGE_RE =
  /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i;
const SQLITE_CORRUPT_CODE = 11;
const SQLITE_NOTADB_CODE = 26;
const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

export interface KernelSqliteRecoveryResult {
  quarantinedPath: string | null;
  quarantinedSidecars: string[];
  restoredFromSnapshot: string | null;
  rebuiltFresh: boolean;
}

export function isSqliteCorruptError(error: unknown, depth = 0): boolean {
  if (!error || depth > 4) return false;
  if (error instanceof DatabaseDowngradeError) return false;
  if (typeof error === "string") return CORRUPT_MESSAGE_RE.test(error);
  if (typeof error !== "object") return false;
  const rec = error as Record<string, unknown>;
  if (rec.code === "DB_VERSION_TOO_NEW") return false;
  if (typeof rec.errcode === "number") {
    const primary = rec.errcode & 0xff;
    if (primary === SQLITE_CORRUPT_CODE || primary === SQLITE_NOTADB_CODE) return true;
  }
  for (const field of [rec.code, rec.errstr, rec.message]) {
    if (typeof field === "string" && CORRUPT_MESSAGE_RE.test(field)) return true;
  }
  return rec.cause !== undefined ? isSqliteCorruptError(rec.cause, depth + 1) : false;
}

function isValidKernelSnapshot(filePath: string): boolean {
  const stat = fs.statSync(filePath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size < 100) return false;
  let reader: DatabaseSync | undefined;
  try {
    reader = new DatabaseSync(pathToFileURL(filePath).href + "?immutable=1", { readOnly: true });
    const verRow = reader.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
    const version = Number(verRow?.user_version ?? 0);
    if (!Number.isInteger(version) || version < 0 || version > CURRENT_DB_SCHEMA_VERSION) return false;
    const rows = reader.prepare("PRAGMA quick_check").all() as Array<{ quick_check?: unknown }>;
    return rows.length === 1 && String(rows[0]?.quick_check ?? "").toLowerCase() === "ok";
  } catch (err) {
    console.warn(
      `[syn-db-recovery] 跳过不可用快照 ${path.basename(filePath)}:`,
      err instanceof Error ? err.message : String(err),
    );
    return false;
  } finally {
    reader?.close();
  }
}

function findLatestValidSnapshot(dir: string): string | null {
  const folder = path.join(dir, "db-snapshots");
  const folderStat = fs.statSync(folder, { throwIfNoEntry: false });
  if (!folderStat?.isDirectory()) return null;
  const candidates = fs
    .readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".sqlite"))
    .map((entry) => {
      const fullPath = path.join(folder, entry.name);
      return { name: entry.name, fullPath, modified: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.modified - a.modified || b.name.localeCompare(a.name));
  for (const candidate of candidates) {
    if (isValidKernelSnapshot(candidate.fullPath)) return candidate.fullPath;
  }
  return null;
}

const markerPath = (dir: string) => path.join(dir, "modules", "governance", "index-incomplete.json");
type IncompleteIndex = { reason: string; timestamp: string; recovery: "snapshot" | "fresh" };

export function isIndexIncomplete(dir: string) {
  return !!fs.lstatSync(markerPath(dir), { throwIfNoEntry: false });
}

export function readIndexIncomplete(dir: string): IncompleteIndex | undefined {
  return isIndexIncomplete(dir) ? JSON.parse(fs.readFileSync(markerPath(dir), "utf8")) : undefined;
}

export function markIndexIncomplete(dir: string, marker: IncompleteIndex) {
  const file = markerPath(dir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(marker), { flag: "wx", mode: 0o600, flush: true });
  fs.renameSync(tmp, file);
  if (process.platform !== "win32") {
    const fd = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
}

// Only clear after the surviving transcripts have been reconciled with the index.
export function clearIndexIncomplete(dir: string) {
  fs.rmSync(markerPath(dir), { force: true });
}

export function recoverCorruptKernelSqlite(dir: string, reason: unknown): KernelSqliteRecoveryResult {
  const dbPath = path.join(dir, "kernel.sqlite");
  const snapshot = findLatestValidSnapshot(dir);
  const reasonText = reason instanceof Error ? reason.message : String(reason);
  markIndexIncomplete(dir, { reason: reasonText, timestamp: new Date().toISOString(), recovery: snapshot ? "snapshot" : "fresh" });
  let quarantineBase = path.join(dir, `kernel.sqlite.corrupt.${Date.now()}`);
  if (fs.existsSync(quarantineBase)) quarantineBase = `${quarantineBase}-${randomUUID().slice(0, 6)}`;

  let quarantinedPath: string | null = null;
  if (fs.existsSync(dbPath)) {
    fs.renameSync(dbPath, quarantineBase);
    quarantinedPath = quarantineBase;
  }
  const quarantinedSidecars: string[] = [];
  for (const suffix of SIDECAR_SUFFIXES) {
    const src = dbPath + suffix;
    if (fs.existsSync(src)) {
      const dst = quarantineBase + suffix;
      fs.renameSync(src, dst);
      quarantinedSidecars.push(dst);
    }
  }

  let restoredFromSnapshot: string | null = null;
  if (snapshot) {
    const tmp = `${dbPath}.restore.${randomUUID().slice(0, 8)}`;
    try {
      fs.copyFileSync(snapshot, tmp);
      if (process.platform !== "win32") fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, dbPath);
      restoredFromSnapshot = snapshot;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  const action = restoredFromSnapshot
    ? `restored from snapshot ${path.basename(restoredFromSnapshot)}`
    : "no valid snapshot found; rebuilding fresh index DB";
  const msg = `kernel.sqlite corrupt (${reasonText}); quarantined=${quarantinedPath ? path.basename(quarantinedPath) : "none"}; ${action}`;
  console.warn(`[syn-db-recovery] ${msg}`);
  createBlackboxLogger({ name: "kernel", dataDir: dir }).write("db-recovery", msg);

  return {
    quarantinedPath,
    quarantinedSidecars,
    restoredFromSnapshot,
    rebuiltFresh: restoredFromSnapshot === null,
  };
}

function quickCheckExistingKernelSqlite(dir: string): string | null {
  const dbPath = path.join(dir, "kernel.sqlite");
  const stat = fs.statSync(dbPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size === 0) return null;
  let reader: DatabaseSync | undefined;
  try {
    reader = new DatabaseSync(dbPath, { readOnly: true });
    const verRow = reader.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
    const version = Number(verRow?.user_version ?? 0);
    if (Number.isInteger(version) && version > CURRENT_DB_SCHEMA_VERSION) return null;
    const rows = reader.prepare("PRAGMA quick_check(1)").all() as Array<{ quick_check?: unknown }>;
    const first = String(rows[0]?.quick_check ?? "").toLowerCase();
    return rows.length === 1 && first === "ok" ? null : `PRAGMA quick_check failed: ${first || "empty"}`;
  } catch (err) {
    if (isSqliteCorruptError(err)) return err instanceof Error ? err.message : String(err);
    return null;
  } finally {
    reader?.close();
  }
}

export function openIndexDbWithRecovery(dir: string): IndexDb {
  const preCheckFailure = quickCheckExistingKernelSqlite(dir);
  if (preCheckFailure) recoverCorruptKernelSqlite(dir, new Error(preCheckFailure));
  try {
    return new IndexDb(dir);
  } catch (err) {
    if (!isSqliteCorruptError(err)) throw err;
    recoverCorruptKernelSqlite(dir, err);
    return new IndexDb(dir);
  }
}
