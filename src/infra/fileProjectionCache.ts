import fs from "node:fs";
import path from "node:path";

export interface FileStatFingerprint {
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
}

export interface FileProjectionCacheOptions {
  maxEntries?: number;
  freeze?: boolean;
  rejectSymlink?: boolean;
}

export interface FileProjectionGetOptions {
  subKey?: string;
}

export interface FileProjectionEntry<T> {
  readonly value: T;
  readonly observedAt: number;
  readonly fingerprint: FileStatFingerprint;
}

interface CacheRecord<T> {
  readonly absPath: string;
  readonly fingerprint: FileStatFingerprint;
  readonly value: T;
}

export function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (!value || typeof value !== "object") return value;
  const obj = value as object;
  if (seen.has(obj)) return value;
  seen.add(obj);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) deepFreeze(value[i], seen);
  } else {
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key], seen);
    }
  }
  return Object.freeze(value);
}

function sameFingerprint(a: FileStatFingerprint, st: fs.Stats): boolean {
  return a.ino === st.ino && a.size === st.size && a.mtimeMs === st.mtimeMs;
}

export class FileProjectionCache<T = unknown> {
  private readonly maxEntries: number;
  private readonly freezeResult: boolean;
  private readonly rejectSymlink: boolean;
  private readonly entries = new Map<string, CacheRecord<T>>();

  constructor(options: FileProjectionCacheOptions = {}) {
    const maxEntries = options.maxEntries ?? 32;
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError("FileProjectionCache maxEntries must be a positive integer");
    }
    this.maxEntries = maxEntries;
    this.freezeResult = options.freeze ?? true;
    this.rejectSymlink = options.rejectSymlink ?? true;
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }

  invalidate(filePath: string): void {
    const absPath = path.resolve(filePath);
    const prefix = absPath + "\0";
    for (const key of this.entries.keys()) {
      if (key === absPath || key.startsWith(prefix)) {
        this.entries.delete(key);
      }
    }
  }

  getObservedAt(filePath: string, options?: FileProjectionGetOptions): number | undefined {
    const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    const cacheKey = options?.subKey ? `${absPath}\0${options.subKey}` : absPath;
    return this.entries.get(cacheKey)?.fingerprint.mtimeMs;
  }

  getOrProject(
    filePath: string,
    projector: (bytes: Buffer, absPath: string, stat: fs.Stats) => T,
    options?: FileProjectionGetOptions,
  ): T | undefined {
    return this.getOrProjectWithMeta(filePath, projector, options)?.value;
  }

  getOrProjectWithMeta(
    filePath: string,
    projector: (bytes: Buffer, absPath: string, stat: fs.Stats) => T,
    options?: FileProjectionGetOptions,
  ): FileProjectionEntry<T> | undefined {
    const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(filePath);
    const cacheKey = options?.subKey ? `${absPath}\0${options.subKey}` : absPath;
    const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
    if (!st || (this.rejectSymlink && st.isSymbolicLink()) || !st.isFile()) {
      this.entries.delete(cacheKey);
      return undefined;
    }

    const cached = this.entries.get(cacheKey);
    if (cached && sameFingerprint(cached.fingerprint, st)) {
      if (this.entries.size > 1) {
        this.entries.delete(cacheKey);
        this.entries.set(cacheKey, cached);
      }
      return {
        value: cached.value,
        observedAt: cached.fingerprint.mtimeMs,
        fingerprint: cached.fingerprint,
      };
    }

    const flags = fs.constants.O_RDONLY | (this.rejectSymlink ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
    const fd = fs.openSync(absPath, flags);
    try {
      const fst = fs.fstatSync(fd);
      if (!fst.isFile()) {
        this.entries.delete(cacheKey);
        throw Error("Invalid projection target: not a regular file");
      }
      const bytes = fs.readFileSync(fd);
      const projected = projector(bytes, absPath, fst);
      const stored = this.freezeResult ? deepFreeze(projected) : projected;
      const record: CacheRecord<T> = {
        absPath,
        fingerprint: {
          ino: fst.ino,
          size: fst.size,
          mtimeMs: fst.mtimeMs,
        },
        value: stored,
      };
      this.entries.delete(cacheKey);
      this.entries.set(cacheKey, record);
      while (this.entries.size > this.maxEntries) {
        const oldest = this.entries.keys().next();
        if (oldest.done) break;
        this.entries.delete(oldest.value);
      }
      return {
        value: stored,
        observedAt: record.fingerprint.mtimeMs,
        fingerprint: record.fingerprint,
      };
    } finally {
      fs.closeSync(fd);
    }
  }
}

export interface ReadFileTailOptions {
  encoding?: BufferEncoding;
  skipFirstPartialLine?: boolean;
  rejectSymlink?: boolean;
}

export function readFileTail(
  filePath: string,
  maxBytes: number,
  options: ReadFileTailOptions = {},
): string | undefined {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("readFileTail maxBytes must be a non-negative integer");
  }
  const absPath = path.resolve(filePath);
  const rejectSymlink = options.rejectSymlink ?? true;
  const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
  if (!st || (rejectSymlink && st.isSymbolicLink()) || !st.isFile()) {
    return undefined;
  }
  if (maxBytes === 0 || st.size === 0) return "";

  const flags = fs.constants.O_RDONLY | (rejectSymlink ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  const fd = fs.openSync(absPath, flags);
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) return undefined;
    const total = fst.size;
    if (total === 0) return "";
    const truncated = total > maxBytes;
    const readLen = Math.min(total, maxBytes);
    const offset = total - readLen;
    const buffer = Buffer.allocUnsafe(readLen);
    let filled = 0;
    while (filled < readLen) {
      const n = fs.readSync(fd, buffer, filled, readLen - filled, offset + filled);
      if (n <= 0) break;
      filled += n;
    }
    const text = buffer.subarray(0, filled).toString(options.encoding ?? "utf8");
    if (truncated && options.skipFirstPartialLine) {
      const firstNewline = text.indexOf("\n");
      return firstNewline === -1 ? "" : text.slice(firstNewline + 1);
    }
    return text;
  } finally {
    fs.closeSync(fd);
  }
}
