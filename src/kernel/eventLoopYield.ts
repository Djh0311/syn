import fs from "node:fs";
import path from "node:path";

/**
 * Detect whether `setImmediate` is the real Node.js timer implementation rather
 * than a fake-timer mock (e.g. `vi.useFakeTimers()`). Note that Node's own
 * `setImmediate.toString()` contains `"new Immediate("`, NOT `"[native code]"`.
 */
export function isRealSetImmediate(): boolean {
  return (
    typeof setImmediate === "function" &&
    !("clock" in setImmediate) &&
    Function.prototype.toString.call(setImmediate).includes("new Immediate(")
  );
}

/**
 * Yield one macrotask turn to the Node.js event loop when real timers are
 * active; resolves immediately under fake timers so unit tests never stall.
 */
export function yieldToEventLoop(): Promise<void> {
  return isRealSetImmediate() ? new Promise<void>((resolve) => setImmediate(resolve)) : Promise.resolve();
}

const executablePathCache = new Map<string, { resolved: string | null; at: number }>();
const EXECUTABLE_CACHE_TTL_MS = 10_000;

/**
 * Resolve bare executable names across `PATH` asynchronously via `fs.promises.access`
 * so `uv_spawn` never blocks the EventLoop walking WSL `/mnt/c` 9P directories.
 */
export async function resolveExecutableAsync(file: string): Promise<string | null> {
  if (!file || process.platform === "win32" || file.includes("/") || file.includes("\\")) {
    return file;
  }
  const pathEnv = process.env.PATH ?? "";
  const cacheKey = `${pathEnv}\0${file}`;
  const now = Date.now();
  const cached = executablePathCache.get(cacheKey);
  if (cached && now - cached.at < EXECUTABLE_CACHE_TTL_MS) {
    return cached.resolved;
  }
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  let resolved: string | null = null;
  for (let i = 0; i < dirs.length; i++) {
    if (i > 0 && (i & 3) === 0) await yieldToEventLoop();
    const candidate = path.join(dirs[i]!, file);
    try {
      await fs.promises.access(candidate, fs.constants.X_OK);
      resolved = candidate;
      break;
    } catch {
      /* Missing or non-executable in this PATH directory. */
    }
  }
  if (executablePathCache.size >= 128) executablePathCache.clear();
  executablePathCache.set(cacheKey, { resolved, at: now });
  return resolved;
}
