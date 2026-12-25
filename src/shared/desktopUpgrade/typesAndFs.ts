import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

let cachedRawFs: typeof fs | null = null;
let rawFsOverride: typeof fs | null = null;

/**
 * Test hook to simulate Electron's `original-fs` vs `asar-fs` behavior deterministically.
 */
export function setDesktopUpgradeRawFsForTest(customFs: typeof fs | null): void {
  rawFsOverride = customFs;
  if (!customFs) cachedRawFs = null;
}

/**
 * MF-1: In a packaged Electron main process (`process.versions.electron`), Node's `node:fs`
 * intercepts `.asar` paths as virtual archive directories (making `lstatSync(app.asar).isFile()`
 * return `false` and `openSync` throw `EISDIR`). Always resolve Electron's built-in `original-fs`
 * so `.asar` integrity verification, D2 lock probes, backups, and paired swaps operate on raw bytes.
 */
export function getDesktopRawFs(): typeof fs {
  if (rawFsOverride) return rawFsOverride;
  if (cachedRawFs) return cachedRawFs;
  if (typeof process !== "undefined" && Boolean(process.versions?.electron)) {
    try {
      const modName = ["original", "fs"].join("-");
      const dynamicReq =
        typeof require === "function"
          ? require
          : createRequire(path.join(process.cwd(), "package.json"));
      const loaded = dynamicReq(modName) as typeof fs;
      if (loaded && typeof loaded.lstatSync === "function" && typeof loaded.openSync === "function") {
        cachedRawFs = loaded;
        return cachedRawFs;
      }
    } catch {
      // Fall back to node:fs in mocked Electron test harnesses without original-fs.
    }
  }
  return fs;
}

export const rawFs = () => getDesktopRawFs();

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const DesktopVersionId = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/, "版本号格式非法")
  .refine(
    (v) =>
      v.toLowerCase() !== "state.json" &&
      v.toLowerCase() !== "desktop-state.json" &&
      !/[.\s]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(v),
    "版本号与保留路径冲突",
  );

const safeRelPath = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => {
    if (/[\0\r\n]/.test(value)) return false;
    const normalized = value.replaceAll("\\", "/");
    if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) return false;
    const parts = normalized.split("/");
    return parts.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
  }, "路径必须为安全相对路径");

export const DesktopPairManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  version: DesktopVersionId,
  platform: z.enum(["win32", "darwin", "linux"]),
  arch: z.string().min(1).max(32),
  exe: z.strictObject({
    relPath: safeRelPath,
    size: z.number().int().positive(),
    sha256: sha256Hex,
  }),
  asar: z.strictObject({
    relPath: safeRelPath,
    size: z.number().int().positive(),
    sha256: sha256Hex,
  }),
  unpacked: z
    .strictObject({
      relPath: safeRelPath,
      fileCount: z.number().int().nonnegative(),
      treeSha256: sha256Hex,
    })
    .optional(),
  bootApp: z
    .strictObject({
      relPath: safeRelPath,
      fileCount: z.number().int().nonnegative(),
      treeSha256: sha256Hex,
    })
    .optional(),
  createdAt: z.iso.datetime(),
});
export type DesktopPairManifest = z.infer<typeof DesktopPairManifestSchema>;

export const DesktopBackupRecordSchema = z.strictObject({
  backupId: z.string().regex(/^[a-zA-Z0-9._-]{4,96}$/),
  version: z.string().min(1).max(64),
  installDir: z.string().min(1),
  backupDir: z.string().min(1),
  exeRelPath: safeRelPath,
  asarRelPath: safeRelPath,
  exeSha256: sha256Hex.nullable(),
  asarSha256: sha256Hex.nullable(),
  unpackedRelPath: safeRelPath.optional(),
  unpackedTreeSha256: sha256Hex.optional(),
  bootAppRelPath: safeRelPath.optional(),
  bootAppTreeSha256: sha256Hex.optional(),
  asarValid: z.boolean(),
  rollbackEligible: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type DesktopBackupRecord = z.infer<typeof DesktopBackupRecordSchema>;

export const DesktopUpgradeHistoryEntrySchema = z.strictObject({
  action: z.enum(["apply", "rollback", "adopt"]),
  version: z.string().min(1).max(64),
  fromVersion: z.string().min(1).max(64).nullable().optional(),
  backupId: z.string().optional(),
  exeSha256: sha256Hex.optional(),
  asarSha256: sha256Hex.optional(),
  ok: z.boolean(),
  rolledBack: z.boolean().optional(),
  note: z.string().optional(),
  at: z.iso.datetime(),
});
export type DesktopUpgradeHistoryEntry = z.infer<typeof DesktopUpgradeHistoryEntrySchema>;

export const DesktopUpgradeStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  activeVersion: z.string().min(1).max(64).nullable(),
  previousVersion: z.string().min(1).max(64).nullable(),
  installDir: z.string().nullable(),
  exeRelPath: safeRelPath.nullable(),
  asarRelPath: safeRelPath.nullable(),
  activeExeSha256: sha256Hex.nullable(),
  activeAsarSha256: sha256Hex.nullable(),
  lastGoodBackupId: z.string().nullable(),
  backups: z.array(DesktopBackupRecordSchema),
  history: z.array(DesktopUpgradeHistoryEntrySchema),
  updatedAt: z.iso.datetime(),
});
export type DesktopUpgradeState = z.infer<typeof DesktopUpgradeStateSchema>;

export type DesktopUpgradeStateView = DesktopUpgradeState & {
  recoveryDir: string;
  recoveryLauncherPath: string;
  recoveryPs1Path: string;
  recoveryCommand: string;
  source: "data_dir" | "install_mirror";
};

export type AsarIntegrityErrorCode =
  | "ENOENT"
  | "NOT_REGULAR_FILE"
  | "SIZE_MISMATCH"
  | "SHA256_MISMATCH"
  | "TRUNCATED_HEADER"
  | "INVALID_PICKLE"
  | "INVALID_JSON"
  | "PATH_TRAVERSAL"
  | "OUT_OF_BOUNDS"
  | "PAYLOAD_INTEGRITY_MISMATCH"
  | "EMPTY_ARCHIVE"
  | "MISSING_REQUIRED_ENTRY"
  | "READ_ERROR";

export type AsarIntegrityResult =
  | {
      ok: true;
      path: string;
      size: number;
      sha256: string;
      headerSize: number;
      headerTotal: number;
      fileCount: number;
      verifiedPayloadEntries: number;
    }
  | {
      ok: false;
      path: string;
      code: AsarIntegrityErrorCode;
      reason: string;
    };

export type DesktopLockBlocker = {
  kind: "instance_lock" | "file_busy" | "not_writable" | "symlink_forbidden";
  target: string;
  pid?: number;
  detail: string;
};

export type DesktopLockReport = {
  locked: boolean;
  blockers: DesktopLockBlocker[];
  checkedTargets: string[];
  strategy: "ready" | "close_desktop_and_retry";
};

export type DesktopFileLockProbe = (filePath: string) => boolean | { busy: boolean; detail?: string };

export class DesktopUpgradeError extends Error {
  statusCode: number;
  status: number;
  code: string;
  details?: Record<string, unknown>;

  constructor(statusCode: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "DesktopUpgradeError";
    this.statusCode = statusCode;
    this.status = statusCode;
    this.code = code;
    this.details = details;
  }
}

export const MAX_ASAR_DEPTH = 64;
export const MAX_ASAR_ENTRIES = 200_000;
export const MAX_UNPACKED_LOCK_SCAN = 5_000;
export const MAX_BACKUPS_RETAINED = 5;
export const MAX_HISTORY_ENTRIES = 50;
export const LOCK_GRACE_MS = 5_000;
export const INSTALL_RECOVERY_DIR_NAME = ".syn-recovery";

export const EXE_CANDIDATES = [
  "syn-v2.exe",
  "Syn.exe",
  "syn-v2",
  "Syn",
  "Contents/MacOS/Syn",
  "Contents/MacOS/syn-v2",
] as const;

export const ASAR_CANDIDATES = [
  "resources/app.asar",
  "Contents/Resources/app.asar",
] as const;

export const nowIso = () => new Date().toISOString();
export const sha256Buffer = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export function normalizeRelPath(rel: string): string {
  const parsed = safeRelPath.parse(rel.replaceAll("\\", "/"));
  return parsed.replaceAll("\\", "/");
}

export function lstatSafe(target: string): fs.Stats | null {
  try {
    return rawFs().lstatSync(target);
  } catch {
    return null;
  }
}

export function realpathSafe(target: string): string | null {
  try {
    return rawFs().realpathSync(target);
  } catch {
    return null;
  }
}

/**
 * MF-4: Resolves `relPath` strictly inside `rootDir` while walking every intermediate segment
 * to reject symlinks / Windows Junctions and verify realpath containment.
 */
export function resolveInside(rootDir: string, relPath: string): string {
  const rfs = rawFs();
  const root = path.resolve(rootDir);
  const rootStat = lstatSafe(root);
  if (rootStat?.isSymbolicLink()) {
    throw new DesktopUpgradeError(400, "SYMLINK_FORBIDDEN", `根目录禁止为符号链接：${root}`);
  }
  const realRoot = rootStat ? rfs.realpathSync(root) : root;
  const rel = normalizeRelPath(relPath);
  const segments = rel.split("/");
  const full = path.resolve(root, ...segments);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new DesktopUpgradeError(400, "PATH_TRAVERSAL", `禁止越界路径：${rel}`);
  }

  let cursor = root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const st = lstatSafe(cursor);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new DesktopUpgradeError(400, "SYMLINK_FORBIDDEN", `拒绝穿越符号链接路径段：${path.relative(root, cursor)}`);
    }
    const realCursor = rfs.realpathSync(cursor);
    if (realCursor !== realRoot && !realCursor.startsWith(realRoot + path.sep)) {
      throw new DesktopUpgradeError(400, "PATH_TRAVERSAL", `路径实际指向越界目录：${rel}`);
    }
  }
  return full;
}

export function readRegularFileBytes(filePath: string): Buffer {
  const rfs = rawFs();
  const st = lstatSafe(filePath);
  if (!st) throw new DesktopUpgradeError(400, "ENOENT", `文件不存在：${path.basename(filePath)}`);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new DesktopUpgradeError(400, "NOT_REGULAR_FILE", `拒绝符号链接或非普通文件：${path.basename(filePath)}`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = rfs.openSync(filePath, flags);
  try {
    const fstat = rfs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new DesktopUpgradeError(400, "NOT_REGULAR_FILE", `需要普通文件：${path.basename(filePath)}`);
    }
    return rfs.readFileSync(fd);
  } finally {
    rfs.closeSync(fd);
  }
}

export function sha256File(filePath: string): { size: number; sha256: string } {
  const bytes = readRegularFileBytes(filePath);
  return { size: bytes.length, sha256: sha256Buffer(bytes) };
}

export function atomicWriteFile(filePath: string, content: string | Buffer, mode = 0o600): void {
  const rfs = rawFs();
  rfs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    rfs.writeFileSync(temp, content, { mode, flag: "wx" });
    rfs.renameSync(temp, filePath);
  } finally {
    try {
      rfs.unlinkSync(temp);
    } catch {}
  }
}

export function upgradeRoot(dataDir: string): string {
  return path.resolve(dataDir, "upgrade");
}

export function desktopInstallRecoveryDir(installDir: string): string {
  return path.join(path.resolve(installDir), INSTALL_RECOVERY_DIR_NAME);
}

export function isMacAppBundleInstallDir(installDir: string, asarRelPath?: string | null): boolean {
  if (asarRelPath === "Contents/Resources/app.asar") return true;
  const resolved = path.resolve(installDir);
  if (!/\.app$/i.test(resolved)) return false;
  return process.platform === "darwin" || Boolean(lstatSafe(path.join(resolved, "Contents"))?.isDirectory());
}

/**
 * Single canonical lockfile path shared by desktop apply/rollback, Windows updater PS1,
 * Windows recovery PS1, and offline Node recovery launcher:
 * - Non-macOS-bundle installs (e.g. Windows desktop): `<installDir>/.syn-recovery/desktop-upgrade.lock`
 * - macOS `.app` signed bundles (must never write `.syn-recovery` inside `.app`) or unknown installDir:
 *   `<dataDir>/upgrade/desktop-upgrade.lock`
 */
export function desktopUpgradeLockPath(
  dataDir: string,
  installDir?: string | null,
  asarRelPath?: string | null,
): string {
  if (installDir?.trim() && !isMacAppBundleInstallDir(installDir, asarRelPath)) {
    return path.join(desktopInstallRecoveryDir(installDir), "desktop-upgrade.lock");
  }
  return path.join(upgradeRoot(dataDir), "desktop-upgrade.lock");
}

export function desktopStatePath(dataDir: string): string {
  return path.join(upgradeRoot(dataDir), "desktop-state.json");
}

export function desktopBackupsRoot(dataDir: string): string {
  return path.join(upgradeRoot(dataDir), "desktop-backups");
}

export function desktopInstanceLockPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "desktop-instance.lock");
}

export function desktopRecoveryLauncherPath(dataDir: string, recoveryDirOverride?: string): string {
  return path.join(recoveryDirOverride ? path.resolve(recoveryDirOverride) : upgradeRoot(dataDir), "desktop-recovery.mjs");
}

export function desktopRecoveryPs1Path(dataDir: string, recoveryDirOverride?: string): string {
  return path.join(recoveryDirOverride ? path.resolve(recoveryDirOverride) : upgradeRoot(dataDir), "desktop-recovery.ps1");
}

/**
 * N6 / B2: Formats a platform-native recovery command.
 * On Windows, returns PowerShell invocation (works in both cmd.exe & PowerShell without requiring Node installed).
 * On POSIX, returns `node '<launcher>'`.
 */
export function formatDesktopRecoveryCommand(
  dataDir: string,
  opts: { platform?: NodeJS.Platform; recoveryDir?: string } = {},
): string {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    const ps1 = desktopRecoveryPs1Path(dataDir, opts.recoveryDir).replaceAll('"', '""');
    return `powershell -NoProfile -ExecutionPolicy Bypass -File "${ps1}"`;
  }
  const launcher = desktopRecoveryLauncherPath(dataDir, opts.recoveryDir);
  const escaped = launcher.replaceAll("'", "'\\''");
  return `node '${escaped}'`;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    // Signal 0 only queries OS process existence without delivering any signal.
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function acquireDesktopInstanceLock(
  dataDir: string,
  opts: { pid?: number; installDir?: string | null } = {},
): string {
  const pid = opts.pid ?? process.pid;
  const lockPath = desktopInstanceLockPath(dataDir);
  atomicWriteFile(
    lockPath,
    JSON.stringify(
      {
        schemaVersion: 1,
        pid,
        installDir: opts.installDir ? path.resolve(opts.installDir) : null,
        startedAt: nowIso(),
      },
      null,
      2,
    ) + "\n",
    0o600,
  );
  return lockPath;
}

export function releaseDesktopInstanceLock(dataDir: string, pid = process.pid): void {
  const lockPath = desktopInstanceLockPath(dataDir);
  try {
    const raw = JSON.parse(readRegularFileBytes(lockPath).toString("utf8")) as { pid?: unknown };
    if (raw.pid === pid) rawFs().unlinkSync(lockPath);
  } catch {}
}

export function assertNotSourceDirectory(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  const st = lstatSafe(resolved);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new DesktopUpgradeError(400, "INVALID_DIRECTORY", `目标路径不是有效的普通目录：${resolved}`);
  }
  const hasGit = lstatSafe(path.join(resolved, ".git")) !== null;
  const hasSourceTree =
    lstatSafe(path.join(resolved, "src", "main", "main.ts")) !== null &&
    lstatSafe(path.join(resolved, "package.json")) !== null;
  if (hasGit || hasSourceTree) {
    throw new DesktopUpgradeError(
      400,
      "SOURCE_DIR_FORBIDDEN",
      "禁止对源码或 Git 仓库目录执行桌面自升级替换，且严禁修改源码或 push",
    );
  }
  return resolved;
}

export function assertDisjointDirectories(a: string, b: string): void {
  const left = realpathSafe(a) ?? path.resolve(a);
  const right = realpathSafe(b) ?? path.resolve(b);
  if (left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep)) {
    throw new DesktopUpgradeError(400, "OVERLAPPING_DIRECTORIES", "安装目录与升级包目录不能相同或互相包含");
  }
}

export function computeDirectoryTreeDigest(dirPath: string): { fileCount: number; treeSha256: string } {
  const rfs = rawFs();
  const root = path.resolve(dirPath);
  const st = lstatSafe(root);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    throw new DesktopUpgradeError(400, "NOT_A_DIRECTORY", `目录无效或包含符号链接：${root}`);
  }
  const files: string[] = [];
  const walk = (current: string, depth: number) => {
    if (depth > MAX_ASAR_DEPTH) throw new DesktopUpgradeError(400, "MAX_DEPTH_EXCEEDED", "目录嵌套过深");
    for (const entry of rfs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const entryStat = rfs.lstatSync(full);
      if (entryStat.isSymbolicLink()) {
        throw new DesktopUpgradeError(400, "SYMLINK_FORBIDDEN", `拒绝包含符号链接的解包目录：${entry.name}`);
      }
      if (entryStat.isDirectory()) walk(full, depth + 1);
      else if (entryStat.isFile()) files.push(path.relative(root, full).split(path.sep).join("/"));
      else throw new DesktopUpgradeError(400, "INVALID_ENTRY", `不支持的特殊文件：${entry.name}`);
    }
  };
  walk(root, 0);
  files.sort();
  const hash = createHash("sha256");
  for (const rel of files) {
    const bytes = readRegularFileBytes(path.join(root, ...rel.split("/")));
    hash.update(rel, "utf8");
    hash.update("\0");
    hash.update(bytes);
    hash.update("\0");
  }
  return { fileCount: files.length, treeSha256: hash.digest("hex") };
}

export function copyDirectoryRegular(srcDir: string, destDir: string): void {
  const rfs = rawFs();
  const src = path.resolve(srcDir);
  const dest = path.resolve(destDir);
  const srcStat = lstatSafe(src);
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new DesktopUpgradeError(400, "SYMLINK_FORBIDDEN", `源解包目录非法或为符号链接：${src}`);
  }
  rfs.mkdirSync(dest, { recursive: true, mode: 0o755 });
  const copyWalk = (currentSrc: string, currentDest: string, depth: number) => {
    if (depth > MAX_ASAR_DEPTH) throw new DesktopUpgradeError(400, "MAX_DEPTH_EXCEEDED", "目录嵌套过深");
    for (const entry of rfs.readdirSync(currentSrc, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const from = path.join(currentSrc, entry.name);
      const to = path.join(currentDest, entry.name);
      const st = rfs.lstatSync(from);
      if (st.isSymbolicLink()) {
        throw new DesktopUpgradeError(400, "SYMLINK_FORBIDDEN", `拒绝复制符号链接：${entry.name}`);
      }
      if (st.isDirectory()) {
        rfs.mkdirSync(to, { recursive: true, mode: st.mode & 0o777 || 0o755 });
        copyWalk(from, to, depth + 1);
      } else if (st.isFile()) {
        const bytes = readRegularFileBytes(from);
        rfs.writeFileSync(to, bytes, { mode: st.mode & 0o777 || 0o644 });
      }
    }
  };
  copyWalk(src, dest, 0);
}

const FOREIGN_LOCK_TTL_MS = 10 * 60 * 1000;
const RECLAIM_LOCK_TTL_MS = 30 * 1000;

function isSameLockNamespace(existing: { ownerPlatform?: unknown; ownerHost?: unknown }): boolean {
  if (typeof existing.ownerPlatform !== "string" || existing.ownerPlatform.toLowerCase() !== process.platform.toLowerCase()) {
    return false;
  }
  if (typeof existing.ownerHost === "string" && existing.ownerHost.trim()) {
    return existing.ownerHost.trim().toLowerCase() === os.hostname().trim().toLowerCase();
  }
  return true;
}

function tryReclaimStaleLock(rfs: typeof fs, lockPath: string, expectedToken: string | null): boolean {
  const reclaimPath = `${lockPath}.reclaim`;
  let reclaimFd: number | undefined;
  try {
    try {
      reclaimFd = rfs.openSync(reclaimPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        const st = rfs.lstatSync(reclaimPath, { throwIfNoEntry: false });
        if (st && Date.now() - st.mtimeMs > RECLAIM_LOCK_TTL_MS) {
          try { rfs.unlinkSync(reclaimPath); } catch {}
          reclaimFd = rfs.openSync(reclaimPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        } else {
          return false;
        }
      } else {
        return false;
      }
    }
    const curStat = rfs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!curStat) return true;
    if (expectedToken !== null) {
      try {
        const cur = JSON.parse(rfs.readFileSync(lockPath, "utf8")) as { lockToken?: unknown };
        if (cur.lockToken !== expectedToken) return false;
      } catch {
        return false;
      }
    } else if (Date.now() - curStat.mtimeMs < LOCK_GRACE_MS) {
      return false;
    }
    rfs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    if (reclaimFd !== undefined) {
      try { rfs.closeSync(reclaimFd); } catch {}
      try { rfs.unlinkSync(reclaimPath); } catch {}
    }
  }
}

/**
 * SF-1 / V-B06: Race-free exclusive lockfile via populated temp file + atomic linkSync,
 * cross-OS PID namespace fail-closed isolation (`ownerPlatform` + `ownerHost`),
 * serialized stale-lock reclamation, young-lock grace window (5s), and token-verified release.
 */
export function acquireUpgradeOperationLock(
  dataDir: string,
  installDir?: string | null,
  asarRelPath?: string | null,
): () => void {
  const rfs = rawFs();
  const lockPath = desktopUpgradeLockPath(dataDir, installDir, asarRelPath);
  const dir = path.dirname(lockPath);
  const dirStat = rfs.lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat?.isSymbolicLink()) {
    throw new DesktopUpgradeError(409, "UPGRADE_LOCK_BUSY", `拒绝在符号链接目录创建升级互斥锁：${dir}`);
  }
  rfs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lockToken = randomUUID();
  const payload = JSON.stringify({
    pid: process.pid,
    ownerPlatform: process.platform,
    ownerHost: os.hostname(),
    lockToken,
    acquiredAt: nowIso(),
  }) + "\n";

  for (let attempt = 0; attempt < 2; attempt++) {
    const tmpPath = `${lockPath}.${lockToken}.tmp`;
    let acquired = false;
    try {
      rfs.writeFileSync(tmpPath, payload, { mode: 0o600, flag: "wx" });
      try {
        rfs.linkSync(tmpPath, lockPath);
        acquired = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "ENOTSUP") {
          const fd = rfs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
          try {
            rfs.writeFileSync(fd, payload);
          } finally {
            rfs.closeSync(fd);
          }
          acquired = true;
        } else if (code !== "EEXIST") {
          throw err;
        }
      }
    } finally {
      try {
        rfs.unlinkSync(tmpPath);
      } catch {}
    }

    if (acquired) {
      return () => {
        try {
          const current = JSON.parse(rfs.readFileSync(lockPath, "utf8")) as { lockToken?: unknown };
          if (current.lockToken === lockToken) rfs.unlinkSync(lockPath);
        } catch {}
      };
    }

    let stale = false;
    let staleToken: string | null = null;
    try {
      const st = rfs.lstatSync(lockPath);
      const ageMs = Date.now() - st.mtimeMs;
      let existing: { pid?: unknown; ownerPlatform?: unknown; ownerHost?: unknown; lockToken?: unknown } | null = null;
      try {
        existing = JSON.parse(rfs.readFileSync(lockPath, "utf8")) as {
          pid?: unknown;
          ownerPlatform?: unknown;
          ownerHost?: unknown;
          lockToken?: unknown;
        };
      } catch {
        existing = null;
      }
      if (!existing) {
        stale = ageMs >= LOCK_GRACE_MS;
      } else {
        staleToken = typeof existing.lockToken === "string" ? existing.lockToken : null;
        if (isSameLockNamespace(existing) && typeof existing.pid === "number") {
          stale = existing.pid !== process.pid && !isPidAlive(existing.pid);
        } else {
          // Foreign OS PID namespace (e.g. Windows PS1 vs WSL Node) or missing ownerPlatform:
          // NEVER trust local PID liveness; fail closed until hard abandonment TTL.
          stale = ageMs >= FOREIGN_LOCK_TTL_MS;
        }
      }
    } catch {
      stale = true;
    }

    if (stale && attempt === 0 && tryReclaimStaleLock(rfs, lockPath, staleToken)) {
      continue;
    }
    throw new DesktopUpgradeError(409, "UPGRADE_LOCK_BUSY", "已有另一项桌面自升级或回退操作正在进行，请稍后重试");
  }
  throw new DesktopUpgradeError(409, "UPGRADE_LOCK_BUSY", "无法获取桌面自升级互斥锁");
}
