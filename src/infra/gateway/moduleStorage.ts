import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { z } from "zod";

const validId = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function assertValidModuleId(moduleId: string): string {
  if (typeof moduleId !== "string" || !validId.test(moduleId)) throw new Error("无效的模块名");
  return moduleId;
}

export function getModulesRoot(dataDir: string): string {
  return path.resolve(dataDir, "modules");
}

export function getModuleDir(dataDir: string, moduleId: string): string {
  return path.join(getModulesRoot(dataDir), assertValidModuleId(moduleId));
}

function checkLink(file: string) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`模块路径包含符号链接: ${file}`);
  }
}

function ensurePrivateDir(dir: string) {
  checkLink(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkLink(dir);
  fs.chmodSync(dir, 0o700);
}

export function ensureModuleDir(dataDir: string, moduleId: string): string {
  const dir = getModuleDir(dataDir, moduleId);
  checkLink(path.resolve(dataDir));
  ensurePrivateDir(getModulesRoot(dataDir));
  ensurePrivateDir(dir);
  return dir;
}

export function resolveModulePath(dataDir: string, moduleId: string, ...segments: string[]): string {
  const dir = getModuleDir(dataDir, moduleId);
  let file = dir;
  checkLink(path.resolve(dataDir));
  checkLink(getModulesRoot(dataDir));
  checkLink(dir);
  for (const segment of segments) {
    const parts = segment.split(/[/\\]/);
    if (path.win32.parse(segment).root || segment.includes("\0") || parts.includes("..")) {
      throw new Error("模块路径必须是安全的相对路径");
    }
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (process.platform === "win32" && (/[.: ]$/.test(part) || part.includes(":"))) {
        throw new Error("无效的 Windows 模块路径");
      }
      file = path.join(file, part);
      checkLink(file);
    }
  }
  if (file === dir) throw new Error("模块路径必须指向模块内的条目");
  return file;
}

export function readModuleJson<T>(dataDir: string, moduleId: string, relPath: string, schema: z.ZodType<T>): T | undefined {
  const file = resolveModulePath(dataDir, moduleId, relPath);
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return schema.parse(JSON.parse(fs.readFileSync(fd, "utf8")));
  } finally {
    fs.closeSync(fd);
  }
}

export function writeModuleJson(dataDir: string, moduleId: string, relPath: string, data: unknown): string {
  const file = resolveModulePath(dataDir, moduleId, relPath);
  const json = JSON.stringify(data, null, 2);
  if (json === undefined) throw new TypeError("模块数据必须可序列化为 JSON");
  let parent = ensureModuleDir(dataDir, moduleId);
  const relativeParent = path.relative(parent, path.dirname(file));
  if (relativeParent) {
    for (const part of relativeParent.split(path.sep)) {
      parent = path.join(parent, part);
      ensurePrivateDir(parent);
    }
  }
  const temporary = path.join(parent, `.${randomUUID()}.tmp`);
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, json + "\n");
      fs.fchmodSync(fd, 0o600);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return file;
}

export function createModuleStorage(dataDir: string, moduleId: string) {
  assertValidModuleId(moduleId);
  return {
    moduleId,
    get dir() { return getModuleDir(dataDir, moduleId); },
    ensure: () => ensureModuleDir(dataDir, moduleId),
    resolve: (...segments: string[]) => resolveModulePath(dataDir, moduleId, ...segments),
    readJson: <T>(relPath: string, schema: z.ZodType<T>) => readModuleJson(dataDir, moduleId, relPath, schema),
    writeJson: (relPath: string, data: unknown) => writeModuleJson(dataDir, moduleId, relPath, data),
  };
}

export type ModuleStorage = ReturnType<typeof createModuleStorage>;

export class BoundedFileLockBusyError extends Error {
  readonly code = "LOCK_BUSY";
  readonly status = 409;
  readonly statusCode = 409;
  constructor(readonly lockPath: string, message = `文件锁正忙: ${lockPath}`) {
    super(message);
    this.name = "BoundedFileLockBusyError";
  }
}

export class AsyncLockCallbackError extends TypeError {
  readonly code = "ASYNC_LOCK_CALLBACK_FORBIDDEN";
  constructor(message = "withModuleFileLock callback must be synchronous and must not return a Promise/thenable") {
    super(message);
    this.name = "AsyncLockCallbackError";
  }
}

export interface BoundedFileLockOptions {
  /** Maximum synchronous backoff window before throwing LOCK_BUSY (default 250ms, bounded <= 1000ms). */
  maxWaitMs?: number;
  /** Grace window for unreadable/empty lock metadata before considering stale (default 5000ms). */
  corruptGraceMs?: number;
  /** Optional custom liveness probe (defaults to process.kill(pid, 0)). */
  isPidAlive?: (pid: number) => boolean;
}

export type SyncOnlyResult<R> = R extends PromiseLike<unknown> ? never : R;
export type SyncLockCallback<R> = () => SyncOnlyResult<R>;

const DEFAULT_LOCK_WAIT_MS = 250;
const MAX_ALLOWED_LOCK_WAIT_MS = 1000;
const DEFAULT_CORRUPT_GRACE_MS = 5000;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sameStats(a: fs.Stats, b: fs.Stats | undefined): boolean {
  return !!b && a.dev === b.dev && a.ino === b.ino;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function tryCleanupStaleLock(
  lockPath: string,
  corruptGraceMs: number,
  isPidAlive: (pid: number) => boolean,
): boolean {
  const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
  if (!st) return false;
  if (st.isSymbolicLink()) {
    throw new Error(`拒绝符号链接锁文件: ${lockPath}`);
  }
  if (!st.isFile()) return false;

  let owner: { pid?: unknown; token?: unknown; createdAt?: unknown } | null = null;
  try {
    owner = JSON.parse(fs.readFileSync(lockPath, "utf8")) as {
      pid?: unknown;
      token?: unknown;
      createdAt?: unknown;
    };
  } catch {
    owner = null;
  }

  // Live PID check ALWAYS takes precedence: a live holder process must NEVER be broken as stale!
  if (owner && typeof owner.pid === "number" && Number.isSafeInteger(owner.pid) && owner.pid > 0) {
    if (isPidAlive(owner.pid)) {
      return false;
    }
    // Holder PID is dead (ESRCH) — safe to reclaim if inode hasn't changed.
  } else {
    // Empty or corrupt lock file: honor grace period in case a writer is mid-population.
    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs < corruptGraceMs) return false;
  }

  if (!sameStats(st, fs.lstatSync(lockPath, { throwIfNoEntry: false }))) return false;
  const tombstone = `${lockPath}.stale-${randomUUID()}`;
  try {
    fs.renameSync(lockPath, tombstone);
    fs.rmSync(tombstone, { force: true });
    return true;
  } catch {
    return false;
  }
}

function acquireLockToken(lockPath: string, token: string): fs.Stats {
  const dir = path.dirname(lockPath);
  ensurePrivateDir(dir);
  checkLink(lockPath);
  const payload =
    JSON.stringify({
      pid: process.pid,
      token,
      createdAt: Date.now(),
      host: os.hostname(),
    }) + "\n";
  const tmpPath = `${lockPath}.${token}.tmp`;
  try {
    fs.writeFileSync(tmpPath, payload, { mode: 0o600, flag: "wx" });
    try {
      fs.linkSync(tmpPath, lockPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EXDEV" || code === "ENOSYS" || code === "ENOTSUP") {
        const fd = fs.openSync(lockPath, "wx", 0o600);
        try {
          fs.writeFileSync(fd, payload);
        } finally {
          fs.closeSync(fd);
        }
      } else {
        throw err;
      }
    }
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
  const st = fs.lstatSync(lockPath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`锁文件状态异常: ${lockPath}`);
  }
  return st;
}

function releaseLockToken(lockPath: string, token: string, identity: fs.Stats): void {
  try {
    const current = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (!current || !sameStats(identity, current)) return;
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { token?: unknown; pid?: unknown };
    if (raw?.token === token && raw?.pid === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    /* Never delete another owner's lock. */
  }
}

/**
 * Bounded, PID-verified synchronous file lock (replaces DatabaseSync + 5s busy_timeout spin).
 * Compile-time AND runtime guarded against async/Promise callbacks.
 */
export function withBoundedFileLock<R>(
  lockPath: string,
  action: SyncLockCallback<R>,
  options?: BoundedFileLockOptions,
): R {
  const absLock = path.resolve(lockPath);
  const maxWaitMs = Math.min(
    MAX_ALLOWED_LOCK_WAIT_MS,
    Math.max(0, options?.maxWaitMs ?? DEFAULT_LOCK_WAIT_MS),
  );
  const corruptGraceMs = Math.max(0, options?.corruptGraceMs ?? DEFAULT_CORRUPT_GRACE_MS);
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;

  const token = randomUUID();
  const deadline = Date.now() + maxWaitMs;
  let stepMs = 5;
  let identity: fs.Stats;

  for (;;) {
    try {
      identity = acquireLockToken(absLock, token);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      if (tryCleanupStaleLock(absLock, corruptGraceMs, isPidAlive)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new BoundedFileLockBusyError(absLock);
      }
      Atomics.wait(sleepBuf, 0, 0, Math.min(stepMs, remaining));
      stepMs = Math.min(25, stepMs * 2);
    }
  }

  try {
    const result = (action as () => R)();
    if (isThenable(result)) {
      if (typeof (result as { catch?: unknown }).catch === "function") {
        (result as unknown as Promise<unknown>).catch(() => {});
      }
      throw new AsyncLockCallbackError();
    }
    return result;
  } finally {
    releaseLockToken(absLock, token, identity);
  }
}

export function withModuleFileLock<R>(
  storage: ModuleStorage,
  file: string,
  action: SyncLockCallback<R>,
  options?: BoundedFileLockOptions,
): R {
  storage.ensure();
  const lockPath = storage.resolve(file + ".lock");
  return withBoundedFileLock(lockPath, action, options);
}

function assertValidModuleIdSafe(name: string): boolean {
  try {
    assertValidModuleId(name);
    return true;
  } catch {
    return false;
  }
}

export function listModuleDirs(dataDir: string): string[] {
  const root = getModulesRoot(dataDir);
  if (fs.lstatSync(path.resolve(dataDir), { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`模块路径包含符号链接: ${path.resolve(dataDir)}`);
  }
  if (fs.lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`模块路径包含符号链接: ${root}`);
  }
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && assertValidModuleIdSafe(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
