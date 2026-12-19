import { gzip, gunzip, gzipSync, gunzipSync } from "node:zlib";
import { promisify } from "node:util";
import { yieldToEventLoop } from "../eventLoopYield";
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const yieldScanLoop = yieldToEventLoop;
import {
  lstat,
  readdir,
  realpath,
  stat,
  readFile,
} from "node:fs/promises";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { createModuleStorage } from "../../infra/gateway/moduleStorage";
import { withModuleFileLock } from "../moduleHost";
import { getParsedCorruptLines, parseTranscript, channels, type Transcript, type UsageRecord } from "./parsers";
import type { UsageProviderKey } from "../../shared/protocol";

export const USAGE_SCAN_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MAX_SCAN_CACHE_ENTRIES = 10_000;
const SCAN_BATCH_SIZE = 64;

export interface UsageScannerOptions {
  maxCacheEntries?: number;
  batchSize?: number;
  retentionMs?: number;
}

export type LogRoots = Partial<Record<UsageProviderKey, string | readonly string[]>> & {
  agyHomes?: string;
};
const home = homedir();
const defaults: LogRoots = {
  claude: join(home, ".claude/projects"),
  codex: join(home, ".codex/sessions"),
  lenny: join(home, ".pi/agent/sessions"),
  agy: join(home, ".gemini/antigravity-cli/brain"),
  agyHomes: join(home, ".local/state/lenny/agy-cli-homes"),
};
interface Candidate extends Transcript {
  mtimeMs: number;
  size: number;
  dbStamp?: string;
}
interface Entry {
  tokenSchema?: number;
  mtimeMs: number;
  size: number;
  dbStamp?: string;
  corruptLines?: number;
  records: UsageRecord[];
  packedRecords?: string;
}
// Keyed rows must retain per-event identity for cross-file reconciliation. Keep
// arrays above the small-entry threshold compressed at rest in RAM as well as on disk; snapshots
// expand them only for the duration of a summary request.
function packEntry(entry: Entry & {packedRecords?: string}): Entry {
  if (entry.packedRecords) {
    const packed = entry.packedRecords;
    return Object.defineProperty({...entry}, "records", {
      configurable: true, enumerable: false,
      get: () => JSON.parse(gunzipSync(Buffer.from(packed, "base64"), {maxOutputLength: 256 * 1024 * 1024}).toString("utf8")),
    });
  }
  if (entry.records.length <= 64) return entry;
  const packedRecords = gzipSync(JSON.stringify(entry.records)).toString("base64");
  const {records: _, ...metadata} = entry;
  return packEntry({...metadata, packedRecords} as Entry & {packedRecords: string});
}
async function packEntryAsync(entry: Entry & { packedRecords?: string }): Promise<Entry> {
  if (entry.packedRecords || entry.records.length <= 64) return packEntry(entry);
  const packedRecords = (await gzipAsync(JSON.stringify(entry.records))).toString("base64");
  const { records: _, ...metadata } = entry;
  return packEntry({ ...metadata, packedRecords } as Entry & { packedRecords: string });
}
async function dirs(path: string) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch {
    return [];
  }
}
const newestFirst = (a: Candidate, b: Candidate) =>
  b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path);
async function discover(
  provider: UsageProviderKey,
  roots: LogRoots,
  cutoff: number,
  preview: (batch: Candidate[]) => Promise<boolean>,
) {
  let previewDone = false;
  const input = roots[provider] ?? [],
    queue = typeof input === "string" ? [input] : [...input];
  if (provider === "agy" && roots.agyHomes) {
    for (const d of await dirs(roots.agyHomes))
      if (d.isDirectory() || d.isSymbolicLink())
        queue.push(join(roots.agyHomes, d.name, ".gemini/antigravity-cli/brain"));
  }
  const found: Candidate[] = [],
    seen = new Set<string>();
  async function candidate(file: Transcript) {
    try {
      const info = await lstat(file.path);
      if (!info.isFile() || info.mtimeMs < cutoff) return;
      found.push({ ...file, mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      /* Rotating or absent transcript. */
    }
  }
  while (queue.length) {
    const root = queue.pop()!;
    let dir: string;
    try {
      dir = await realpath(root);
    } catch {
      continue;
    }
    if (seen.has(dir)) continue;
    seen.add(dir);
    const entries = await dirs(dir);
    for (let start = 0; start < entries.length; start += 32) {
      const batchStart = found.length;
      await Promise.all(
        entries.slice(start, start + 32).map(async (entry) => {
          const path = join(dir, entry.name);
          if (provider === "agy") {
            if (!entry.isDirectory() || !/^[a-zA-Z0-9_-]{1,100}$/.test(entry.name)) return;
            const descriptor = {
              provider,
              sessionId: entry.name,
              database: join(dirname(root), "conversations", entry.name + ".db"),
            };
            await candidate({
              ...descriptor,
              path: join(path, ".system_generated/logs/transcript.jsonl"),
            });
            await candidate({ ...descriptor, path: join(path, "transcript.jsonl") });
          } else if (entry.isDirectory()) queue.push(path);
          else if (entry.isFile() && entry.name.endsWith(".jsonl"))
            await candidate({ provider, path });
        }),
      );
      // Very large brains stream a recent sample from the first discovered batch while the
      // remaining mtimes are enumerated. The full index pass below uses global mtime order.
      if (!previewDone && provider === "agy" && entries.length > 512 && found.length > batchStart) {
        previewDone = await preview(found.slice(batchStart).sort(newestFirst));
      }
    }
  }
  return found.sort(newestFirst);
}
async function stamp(path: string) {
  try {
    const s = await stat(path);
    return s.mtimeMs + ":" + s.size;
  } catch {
    return "";
  }
}
/** Keep recent/hourly detail and cross-file deduplication identities intact.
 * Local-day subdivision also preserves the existing local-time range boundaries.
 */
export function compactUsageRecords(records: UsageRecord[], now: number): UsageRecord[] {
  const groups = new Map<string, UsageRecord>();
  const result: UsageRecord[] = [];
  const today = new Date(now); today.setHours(0,0,0,0);
  for (const row of records) {
    if (row.key || row.coverage === "partial" || row.coverage === "missing" || row.ts > now || (row.ts >= now - 30 * 86400000 && (records.length <= 2000 || row.ts >= +today - 86400000))) {
      result.push(row); continue;
    }
    const date = new Date(row.ts);
    const key = JSON.stringify([date.toISOString().slice(0,10), date.getFullYear(), date.getMonth(), date.getDate(),
      row.provider, row.model, row.cwd, row.sessionId, row.reportedCostUsd > 0]);
    const prior = groups.get(key);
    if (!prior) { const copy = {...row}; groups.set(key, copy); result.push(copy); }
    else {
      // Complete native rows have additive breakdowns. Drop a per-row total after compaction.
      delete prior.reportedTotalTokens;
      for (const field of channels) prior[field] += row[field];
      prior.reportedCostUsd += row.reportedCostUsd;
    }
  }
  return result;
}
export class UsageScanner {
  private entries = new Map<string, Entry>();
  private live = new Map<string, Entry>();
  private active?: Promise<void>;
  private loaded = false;
  private failure?: Error;
  private finished = -Infinity;
  private large = false;
  private pendingFiles = 0;
  private scanned = 0;
  private revision = 0;
  private compactedDay?: string;
  private compactPasses = 0;
  private cacheDirty = false;
  private cacheWriteError?: string;
  private lastPersistAt = 0;
  residentStats(): Readonly<{rawEntries: number; packedEntries: number; compactPasses: number}> {
    let packedEntries = 0;
    for (const entry of this.entries.values()) if (entry.packedRecords) packedEntries++;
    return {rawEntries: this.entries.size - packedEntries, packedEntries, compactPasses: this.compactPasses};
  }
  private readonly maxCacheEntries: number;
  private readonly batchSize: number;
  private readonly retentionMs: number;
  constructor(
    private cachePath: string,
    private roots: LogRoots = defaults,
    options?: UsageScannerOptions,
  ) {
    this.roots = { ...defaults, ...roots };
    this.maxCacheEntries = Math.max(1, Math.floor(options?.maxCacheEntries ?? MAX_SCAN_CACHE_ENTRIES));
    this.batchSize = Math.max(1, Math.floor(options?.batchSize ?? SCAN_BATCH_SIZE));
    this.retentionMs = Math.max(0, options?.retentionMs ?? USAGE_SCAN_RETENTION_MS);
  }
  private async persistCache(): Promise<void> {
    if (!this.cacheDirty) return;
    await yieldScanLoop();
    const serialized = JSON.stringify({ version: 1, files: [...this.entries] });
    await yieldScanLoop();
    const compressed = await gzipAsync(serialized);
    try {
      const lockStorage = createModuleStorage(dirname(this.cachePath), "usage");
      withModuleFileLock(lockStorage, `${basename(this.cachePath)}.lock`, () => {
        mkdirSync(dirname(this.cachePath), { recursive: true });
        const temp = this.cachePath + "." + randomUUID();
        try {
          writeFileSync(
            temp,
            JSON.stringify({ version: 2, encoding: "gzip-base64", payload: compressed.toString("base64") }),
            { mode: 0o600 },
          );
          renameSync(temp, this.cachePath);
        } finally {
          rmSync(temp, { force: true });
        }
      });
      this.cacheDirty = false;
      this.cacheWriteError = undefined;
    } catch (e) {
      // Retain the in-memory entries and dirty flag. Avoid sending file paths to other machines.
      const code = (e as NodeJS.ErrnoException)?.code;
      const detail = code && /^E[A-Z0-9_]+$/.test(code) ? "（" + code + "）" : "";
      this.cacheWriteError = "用量缓存写入失败" + detail + "，已读统计仍可查看，下次读取会重试";
    }
    this.lastPersistAt = performance.now();
  }
  private async scan(
    now: number,
    opts?: {
      deferPersist?: boolean;
      discovered?: { activeCandidates: Candidate[]; activePaths: Set<string> };
    },
  ): Promise<{
    parsed: number;
    pendingFiles: number;
    discovered: { activeCandidates: Candidate[]; activePaths: Set<string> };
  }> {
    let dirty = false;
    const cutoff = now - this.retentionMs;
    if (!this.loaded) {
      try {
        let data = JSON.parse(await readFile(this.cachePath, "utf8"));
        if (data.version === 2 && typeof data.payload === "string") {
          const inflated = await gunzipAsync(Buffer.from(data.payload, "base64"), {
            maxOutputLength: 256 * 1024 * 1024,
          });
          data = JSON.parse(inflated.toString("utf8"));
        } else if (data.version === 1) dirty = true;
        if (data.version === 1 && Array.isArray(data.files)) {
          for (const [path, entry] of data.files)
            if (typeof path === "string" && (Array.isArray(entry?.records) || typeof entry?.packedRecords === "string")) {
              if (typeof entry.mtimeMs === "number" && entry.mtimeMs < cutoff) {
                dirty = true;
                continue;
              }
              this.entries.set(path, packEntry(entry));
            }
        }
      } catch {
        /* Missing or interrupted previous cache. */
      }
      this.loaded = true;
    }
    for (const [key, entry] of this.entries) {
      if (entry.mtimeMs < cutoff) {
        this.entries.delete(key);
        this.live.delete(key);
        this.revision++;
        dirty = true;
      }
    }
    const date = new Date(now);
    const localDay = [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");
    if (this.compactedDay !== localDay) {
      let compactCount = 0;
      for (const [key, entry] of this.entries) {
        const rows = entry.records;
        const compact = compactUsageRecords(rows, now);
        if (compact.length < rows.length) {
          const next = packEntry({tokenSchema: entry.tokenSchema, mtimeMs: entry.mtimeMs, size: entry.size, dbStamp: entry.dbStamp, corruptLines: entry.corruptLines, records: compact});
          this.entries.set(key, next);
          if (this.live.has(key)) this.live.set(key, next);
          dirty = true; this.revision++;
        }
        compactCount++;
        if ((compactCount & 7) === 0) await new Promise<void>((r) => setImmediate(r));
      }
      this.compactedDay = localDay;
      this.compactPasses++;
    }
    let pending = 0;
    let parseAttempts = 0;
    let indexDidWork = false;
    const parsedPaths = new Set<string>();
    const index = async (file: Candidate, mayParse: boolean): Promise<Entry | undefined> => {
      try {
        const prev = this.entries.get(file.path);
        if (!prev && !mayParse) { pending++; return; }
        if (file.database) {
          indexDidWork = true;
          file.dbStamp = (
            await Promise.all([stamp(file.database), stamp(file.database + "-wal")])
          ).join("/");
        }
        // Old caches omitted total-only or zero-token receipts. Keep an unchanged
        // file's prior aggregate available while the scanner refreshes it.
        const unchanged = prev && prev.mtimeMs === file.mtimeMs && prev.size === file.size && prev.dbStamp === file.dbStamp;
        const tokenSchema = file.provider === "codex" || file.provider === "agy" ? 3 : 2;
        const refreshTotals = unchanged && prev.tokenSchema !== tokenSchema && file.size > 0;
        if (unchanged) {
          if (!this.live.has(file.path)) {
            this.live.set(file.path, prev);
            this.revision++;
          }
          if (!refreshTotals) return prev;
        } else if (this.live.delete(file.path)) {
          this.revision++;
        }
        if (!mayParse) { pending++; return; }
        indexDidWork = true;
        parseAttempts++;
        const rawRecords = await parseTranscript(file);
        const corruptLines = getParsedCorruptLines(rawRecords);
        const records = refreshTotals && !rawRecords.length ? prev.records : compactUsageRecords(rawRecords, now);
        const entry = await packEntryAsync({
          tokenSchema,
          mtimeMs: file.mtimeMs,
          size: file.size,
          dbStamp: file.dbStamp,
          ...(corruptLines ? { corruptLines } : {}),
          records,
        });
        this.entries.set(file.path, entry);
        this.live.set(file.path, entry);
        parsedPaths.add(file.path);
        this.scanned++;
        this.revision++;
        dirty = true;
        return entry;
      } catch {
        /* Retry unreadable or concurrently rotated transcripts on the next pass. */
      }
    };
    let activeCandidates: Candidate[];
    let activePaths: Set<string>;
    if (opts?.discovered) {
      activeCandidates = opts.discovered.activeCandidates;
      activePaths = opts.discovered.activePaths;
    } else {
      let previewParsed = 0;
      const discoveredByProvider = await Promise.all(
        (["agy", "codex", "lenny", "claude"] as const).map((provider) =>
          discover(provider, this.roots, cutoff, async (batch) => {
            if (this.live.size) return true;
            for (const file of batch.slice(0, 4)) {
              const prevCount = parsedPaths.size;
              const entry = await index(file, true);
              if (parsedPaths.size > prevCount) previewParsed++;
              if (entry?.records.length) return true;
            }
            return previewParsed >= 16;
          }),
        ),
      );
      activeCandidates = [];
      activePaths = new Set<string>();
      for (const file of discoveredByProvider.flat().sort(newestFirst)) {
        if (file.mtimeMs < cutoff || activePaths.has(file.path)) continue;
        activePaths.add(file.path);
        activeCandidates.push(file);
        if (activeCandidates.length >= this.maxCacheEntries) break;
      }
    }
    const deadline = performance.now() + 750;
    const mainStartAttempts = parseAttempts;
    let batchBytes = 0;
    let workCount = 0;
    for (let i = 0; i < activeCandidates.length; i++) {
      const file = activeCandidates[i]!;
      const mainAttempts = parseAttempts - mainStartAttempts;
      indexDidWork = false;
      await index(file, mainAttempts < this.batchSize && (mainAttempts === 0 || performance.now() < deadline));
      if (indexDidWork) {
        workCount++;
        batchBytes += file.size;
        if (batchBytes >= 32 * 1024 || (workCount & 7) === 0) {
          batchBytes = 0;
          await yieldScanLoop();
        }
      } else if ((i & 255) === 255) {
        await yieldScanLoop();
      }
    }
    this.pendingFiles = pending;
    this.large = activePaths.size > 256;
    for (const [path, entry] of this.entries)
      if (!activePaths.has(path) || entry.mtimeMs < cutoff) {
        this.entries.delete(path);
        this.live.delete(path);
        this.revision++;
        dirty = true;
      }
    if (this.entries.size > this.maxCacheEntries) {
      const byOldest = [...this.entries.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
      const excess = this.entries.size - this.maxCacheEntries;
      for (let i = 0; i < excess; i++) {
        const key = byOldest[i]![0];
        this.entries.delete(key);
        this.live.delete(key);
      }
      this.revision++;
      dirty = true;
    }
    if (dirty) {
      this.cacheDirty = true;
    }
    if (
      this.cacheDirty &&
      (!opts?.deferPersist || pending === 0 || performance.now() - this.lastPersistAt >= 5000)
    ) {
      await this.persistCache();
    }
    this.finished = performance.now();
    let activeParsed = 0;
    for (const path of parsedPaths) if (activePaths.has(path)) activeParsed++;
    return { parsed: activeParsed, pendingFiles: pending, discovered: { activeCandidates, activePaths } };
  }
  async snapshot(now: number) {
    const ongoing = !!this.active;
    const before = this.scanned;
    if (!this.active && (this.pendingFiles > 0 || !this.large || performance.now() - this.finished >= 5000)) {
      this.active = (async () => {
        try {
          if (this.lastPersistAt === 0) this.lastPersistAt = performance.now();
          const maxIterations = Math.ceil(this.maxCacheEntries / this.batchSize) + 4;
          let prevPending = Infinity;
          let discovered: { activeCandidates: Candidate[]; activePaths: Set<string> } | undefined;
          for (let iter = 0; iter < maxIterations; iter++) {
            const result = await this.scan(now, { deferPersist: true, discovered });
            discovered = result.discovered;
            if (result.pendingFiles <= 0 || result.parsed <= 0 || result.pendingFiles >= prevPending) break;
            prevPending = result.pendingFiles;
          }
        } finally {
          if (this.cacheDirty && !this.cacheWriteError) {
            await this.persistCache();
          }
        }
      })()
        .catch((err: Error) => {
          this.failure = err;
        })
        .finally(() => {
          this.active = undefined;
        });
    }
    if (this.active && (!this.live.size || (!ongoing && !this.large))) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.active,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1250);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (this.failure) {
      const error = this.failure;
      this.failure = undefined;
      throw error;
    }
    const scanned = this.scanned - before;
    const liveEntries = [...this.live.values()];
    const corruptLines = liveEntries.reduce((sum, entry) => sum + (entry.corruptLines ?? 0), 0);
    return {
      revision: this.revision,
      cacheWriteError: this.cacheWriteError,
      get rows() {
        return liveEntries.map((entry) => entry.records);
      },
      async unpackRows(): Promise<UsageRecord[][]> {
        const out: UsageRecord[][] = [];
        let unpackedCount = 0;
        for (const entry of liveEntries) {
          if (entry.packedRecords) {
            const inflated = await gunzipAsync(Buffer.from(entry.packedRecords, "base64"), {
              maxOutputLength: 256 * 1024 * 1024,
            });
            out.push(JSON.parse(inflated.toString("utf8")) as UsageRecord[]);
            if ((++unpackedCount & 3) === 0) await yieldScanLoop();
          } else {
            out.push(entry.records);
          }
        }
        return out;
      },
      partial: !!this.active || this.pendingFiles > 0,
      pendingFiles: this.pendingFiles,
      filesScanned: scanned,
      cachedFiles: Math.max(0, this.live.size - scanned),
      corruptLines,
    };
  }
}
