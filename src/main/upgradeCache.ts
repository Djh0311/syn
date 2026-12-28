import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { desktopUpgradeLockPath } from "../shared/desktopUpgrade";

export const DESKTOP_LAST_VERSION_FILE = "desktop-last-version.txt";
export const ELECTRON_CACHE_SUBDIRS = ["Code Cache", "GPUCache"] as const;

export interface UpgradeCacheLogger {
  write(level: "info" | "warn" | "error", message: string): void;
}

export interface UpgradeCacheOptions {
  dataDir: string;
  currentVersion: string;
  userDataDir?: string | null;
  clearSessionCache?: () => Promise<void>;
  removeDir?: (dirPath: string) => Promise<void>;
  logger?: UpgradeCacheLogger;
}

export interface UpgradeCacheResult {
  cleared: boolean;
  reason: "first_boot" | "version_changed" | "same_version" | "missing_version";
  previousVersion: string | null;
  currentVersion: string;
  versionFilePath: string;
  sessionCacheCleared: boolean;
  removedCacheDirs: string[];
  errors: string[];
}

async function readPreviousVersion(versionFilePath: string): Promise<string | null> {
  try {
    const raw = await readFile(versionFilePath, "utf8");
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return null;
  }
}

async function writeCurrentVersion(versionFilePath: string, dataDir: string, version: string): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tempPath = `${versionFilePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tempPath, `${version}\n`, { mode: 0o600, flag: "wx" });
    await rename(tempPath, versionFilePath);
  } finally {
    await unlink(tempPath).catch(() => {});
  }
}

/**
 * Clears Electron HTTP/code/GPU caches when the desktop app version changes (or on first boot)
 * and persists the current version marker in `<dataDir>/desktop-last-version.txt`.
 * Directory-missing or file-lock errors are logged and tolerated so startup is never blocked.
 */
export async function clearDesktopCachesOnUpgrade(
  options: UpgradeCacheOptions,
): Promise<UpgradeCacheResult> {
  const normalizedVersion = typeof options.currentVersion === "string" ? options.currentVersion.trim() : "";
  const versionFilePath = join(options.dataDir, DESKTOP_LAST_VERSION_FILE);
  if (!normalizedVersion) {
    return {
      cleared: false,
      reason: "missing_version",
      previousVersion: null,
      currentVersion: "",
      versionFilePath,
      sessionCacheCleared: false,
      removedCacheDirs: [],
      errors: [],
    };
  }

  const previousVersion = await readPreviousVersion(versionFilePath);
  if (previousVersion === normalizedVersion) {
    return {
      cleared: false,
      reason: "same_version",
      previousVersion,
      currentVersion: normalizedVersion,
      versionFilePath,
      sessionCacheCleared: false,
      removedCacheDirs: [],
      errors: [],
    };
  }

  const reason = previousVersion === null ? "first_boot" : "version_changed";
  const errors: string[] = [];
  let sessionCacheCleared = false;
  const removedCacheDirs: string[] = [];

  if (options.clearSessionCache) {
    try {
      await options.clearSessionCache();
      sessionCacheCleared = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`clearSessionCache: ${msg}`);
      options.logger?.write("warn", `Failed to clear Electron session cache on upgrade: ${msg}`);
    }
  }

  const userDataDir = typeof options.userDataDir === "string" ? options.userDataDir.trim() : "";
  if (userDataDir) {
    const removeDir = options.removeDir ?? ((dirPath: string) => rm(dirPath, { recursive: true, force: true }));
    for (const subdir of ELECTRON_CACHE_SUBDIRS) {
      const target = join(userDataDir, subdir);
      try {
        await removeDir(target);
        removedCacheDirs.push(target);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`removeDir(${subdir}): ${msg}`);
        options.logger?.write("warn", `Failed to remove Electron cache dir ${target}: ${msg}`);
      }
    }
  }

  try {
    await writeCurrentVersion(versionFilePath, options.dataDir, normalizedVersion);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`writeVersionMarker: ${msg}`);
    options.logger?.write("warn", `Failed to write desktop version marker ${versionFilePath}: ${msg}`);
  }

  return {
    cleared: true,
    reason,
    previousVersion,
    currentVersion: normalizedVersion,
    versionFilePath,
    sessionCacheCleared,
    removedCacheDirs,
    errors,
  };
}

export function isDesktopUpdaterRunning(
  lockDataDir: string,
  installDir?: string,
  asarRelPath?: string | null,
  logger?: UpgradeCacheLogger,
): boolean {
  const lockPath = desktopUpgradeLockPath(lockDataDir, installDir, asarRelPath);
  try {
    const st = lstatSync(lockPath);
    if (!st.isFile()) return false;
    const ageMs = Date.now() - st.mtimeMs;
    let existing: { pid?: unknown; ownerPlatform?: unknown; ownerHost?: unknown } | null = null;
    try {
      existing = JSON.parse(readFileSync(lockPath, "utf8")) as {
        pid?: unknown;
        ownerPlatform?: unknown;
        ownerHost?: unknown;
      };
    } catch {
      return ageMs < 5_000;
    }
    if (!existing || typeof existing !== "object") return ageMs < 5_000;
    const samePlatform =
      typeof existing.ownerPlatform === "string" && existing.ownerPlatform.toLowerCase() === process.platform;
    const sameHost =
      typeof existing.ownerHost !== "string" ||
      !existing.ownerHost.trim() ||
      existing.ownerHost.toLowerCase() === hostname().toLowerCase();
    if (samePlatform && sameHost && typeof existing.pid === "number" && Number.isSafeInteger(existing.pid) && existing.pid > 0) {
      if (existing.pid === process.pid) return false;
      try {
        process.kill(existing.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === "EPERM";
      }
    }
    return ageMs < 600_000;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      logger?.write("warn", `Failed to inspect desktop upgrade lock: ${String(err)}`);
    }
    return false;
  }
}
