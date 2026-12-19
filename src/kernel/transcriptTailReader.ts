import fs from "node:fs";
import { TranscriptItem } from "../shared/protocol";
import { projectRetryLineage, safeItem } from "./agent/replayProjector";
import { yieldToEventLoop } from "./eventLoopYield";

export interface ReadTranscriptTailFastOptions {
  /** Minimum file size in bytes to use reverse-chunk fast path (default 256KB). */
  minFastFileBytes?: number;
  /** Initial reverse chunk read size in bytes (default 64KB). */
  chunkBytes?: number;
  /** Maximum bytes to scan backwards before falling back to full read (default 16MB). */
  maxScanBytes?: number;
  /** Apply projectRetryLineage + safeItem (default true). */
  projectSafe?: boolean;
}

export interface ReadTranscriptTailFastResult {
  usedFastPath: boolean;
  items: TranscriptItem[];
  hasMoreBefore: boolean;
  oldestItemId?: string;
  skippedLines: number;
  precedingItem?: TranscriptItem | null;
}

const DEFAULT_MIN_FAST_FILE_BYTES = 256 * 1024;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SCAN_BYTES = 16 * 1024 * 1024;
const EXTRA_NO_USER_MARGIN = 24;

function collapseOrdered(items: readonly TranscriptItem[]): TranscriptItem[] {
  const rows: TranscriptItem[] = [];
  const indexById = new Map<string, number>();
  for (const item of items) {
    const index = indexById.get(item.itemId);
    if (index !== undefined) rows[index] = item;
    else {
      indexById.set(item.itemId, rows.length);
      rows.push(item);
    }
  }
  return rows;
}

function hasUnresolvedRetryRef(
  collapsed: readonly TranscriptItem[],
  tailItems: readonly TranscriptItem[],
): boolean {
  const retryUsers = tailItems.filter(
    (item): item is Extract<TranscriptItem, { type: "user" }> =>
      item.type === "user" && Boolean(item.retryOf),
  );
  if (!retryUsers.length) return false;
  const userIds = new Set<string>();
  const callIds = new Set<string>();
  const turnIds = new Set<string>();
  for (const item of collapsed) {
    if (item.type === "user") userIds.add(item.itemId);
    else if (item.type === "system_error" && item.errorEnvelope) {
      if (item.errorEnvelope.callId) callIds.add(item.errorEnvelope.callId);
      if (item.errorEnvelope.turnId) turnIds.add(item.errorEnvelope.turnId);
    }
  }
  for (const u of retryUsers) {
    const ref = u.retryOf;
    if (!ref) continue;
    if (ref.itemId && !userIds.has(ref.itemId)) return true;
    if (ref.callId && !callIds.has(ref.callId)) return true;
    if (ref.turnId && !turnIds.has(ref.turnId)) return true;
  }
  return false;
}

function hasUnanchoredMutableTailItem(
  chronological: readonly TranscriptItem[],
  tailSlice: readonly TranscriptItem[],
): boolean {
  const earliestWindowMs = chronological[0] ? Date.parse(chronological[0].createdAt) : Number.NaN;
  const earliestById = new Map<string, TranscriptItem>();
  for (const item of chronological) {
    if (!earliestById.has(item.itemId)) earliestById.set(item.itemId, item);
  }
  for (const item of tailSlice) {
    if (item.type !== "tool_call" && item.type !== "approval") continue;
    const itemMs = Date.parse(item.createdAt);
    if (!Number.isFinite(itemMs) || !Number.isFinite(earliestWindowMs) || itemMs <= earliestWindowMs) {
      return true;
    }
    const earliest = earliestById.get(item.itemId);
    if (item.type === "tool_call") {
      if (!earliest || earliest.type !== "tool_call" || earliest.status !== "in_progress" || earliest.rawOutput !== undefined) {
        return true;
      }
    } else if (item.type === "approval") {
      if (!earliest || earliest.type !== "approval" || earliest.optionId !== undefined || earliest.cancelled) {
        return true;
      }
    }
  }
  return false;
}

function fallbackResult(): ReadTranscriptTailFastResult {
  return { usedFastPath: false, items: [], hasMoreBefore: false, skippedLines: 0 };
}

async function readExactRange(
  fh: fs.promises.FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await fh.read(buf, filled, length - filled, position + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return filled === length ? buf : buf.subarray(0, filled);
}

/**
 * Fast reverse-chunk reader for large append-only JSONL transcripts.
 *
 * Scans backwards from EOF in 64KB chunks (doubling automatically when a single
 * JSON line exceeds the current chunk size so super-long lines are never truncated),
 * applies the exact same append-only collapse, retry-lineage projection, and
 * safeItem sanitization as full readWithMetaAsync + itemsAsync, and falls back
 * smoothly whenever a `.recovery.jsonl` sidecar exists or the file is small.
 */
export async function readTranscriptTailFastAsync(
  filePath: string,
  recoveryFilePath: string,
  tail: number,
  opts: ReadTranscriptTailFastOptions = {},
): Promise<ReadTranscriptTailFastResult> {
  if (!Number.isSafeInteger(tail) || tail <= 0) return fallbackResult();

  const minFastFileBytes = opts.minFastFileBytes ?? DEFAULT_MIN_FAST_FILE_BYTES;
  const maxScanBytes = opts.maxScanBytes ?? DEFAULT_MAX_SCAN_BYTES;
  const projectSafe = opts.projectSafe ?? true;

  try {
    const recoveryStat = await fs.promises.stat(recoveryFilePath);
    if (recoveryStat.isFile()) return fallbackResult();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") return fallbackResult();
  }

  let fh: fs.promises.FileHandle | undefined;
  try {
    fh = await fs.promises.open(filePath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return fallbackResult();
    throw err;
  }

  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size <= minFastFileBytes) {
      return fallbackResult();
    }

    let offset = st.size;
    let chunkSize = Math.max(4096, opts.chunkBytes ?? DEFAULT_CHUNK_BYTES);
    let totalBytesScanned = 0;
    let carry: Buffer = Buffer.alloc(0);
    let atEof = true;
    let skippedLines = 0;

    const rawReversed: TranscriptItem[] = [];
    const distinctIds = new Set<string>();
    const countById = new Map<string, number>();
    let sliceStart = performance.now();

    while (offset > 0) {
      const readLen = Math.min(offset, chunkSize);
      const readStart = offset - readLen;
      const chunk = await readExactRange(fh, readStart, readLen);
      offset = readStart;
      totalBytesScanned += chunk.length;

      const combined = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      let end = combined.length;
      let parsedInChunk = 0;

      if (atEof) {
        if (combined.length > 0 && combined[combined.length - 1] === 0x0a) {
          atEof = false;
          end = combined.length - 1;
        } else if (combined.length > 0) {
          const lastNl = combined.lastIndexOf(0x0a);
          if (lastNl < 0) {
            if (offset === 0) {
              skippedLines++;
              atEof = false;
              carry = Buffer.alloc(0);
              end = 0;
            } else {
              carry = Buffer.from(combined);
              chunkSize = Math.min(chunkSize * 2, MAX_CHUNK_BYTES);
              if (totalBytesScanned >= maxScanBytes) return fallbackResult();
              continue;
            }
          } else {
            skippedLines++;
            atEof = false;
            end = lastNl;
          }
        } else {
          atEof = false;
        }
      }

      carry = Buffer.alloc(0);
      while (end > 0) {
        const nl = combined.lastIndexOf(0x0a, end - 1);
        if (nl < 0) {
          if (offset === 0) {
            const lineStr = combined.subarray(0, end).toString("utf8");
            try {
              const parsed = TranscriptItem.parse(JSON.parse(lineStr));
              rawReversed.push(parsed);
              distinctIds.add(parsed.itemId);
              countById.set(parsed.itemId, (countById.get(parsed.itemId) ?? 0) + 1);
            } catch {
              skippedLines++;
            }
            parsedInChunk++;
          } else {
            carry = Buffer.from(combined.subarray(0, end));
          }
          break;
        }

        const lineStr = combined.subarray(nl + 1, end).toString("utf8");
        try {
          const parsed = TranscriptItem.parse(JSON.parse(lineStr));
          rawReversed.push(parsed);
          distinctIds.add(parsed.itemId);
          countById.set(parsed.itemId, (countById.get(parsed.itemId) ?? 0) + 1);
        } catch {
          skippedLines++;
        }
        parsedInChunk++;
        end = nl;

        if ((parsedInChunk & 7) === 0 && performance.now() - sliceStart >= 4) {
          await yieldToEventLoop();
          sliceStart = performance.now();
        }
      }

      if (parsedInChunk === 0 && offset > 0) {
        chunkSize = Math.min(chunkSize * 2, MAX_CHUNK_BYTES);
      }

      if (distinctIds.size >= tail || offset === 0) {
        const chronological = rawReversed.slice().reverse();
        const collapsed = collapseOrdered(chronological);
        const projected = projectSafe ? projectRetryLineage(collapsed) : collapsed;

        const hasEnoughCount = projected.length >= tail;
        const prefixLen = Math.max(0, projected.length - tail);
        const hasPrecedingUserTurn =
          prefixLen > 0 && projected.slice(0, prefixLen).some((item) => item.type === "user");
        const hasFallbackMargin = prefixLen >= EXTRA_NO_USER_MARGIN;
        const tailSliceRaw = collapsed.slice(-tail);
        const retryUnresolved =
          offset > 0 && projectSafe && hasUnresolvedRetryRef(collapsed, tailSliceRaw);
        const mutableUnanchored =
          offset > 0 && hasUnanchoredMutableTailItem(chronological, tailSliceRaw);

        const ready =
          offset === 0 ||
          (hasEnoughCount && (hasPrecedingUserTurn || hasFallbackMargin) && !retryUnresolved && !mutableUnanchored);

        if (ready) {
          const startIdx = Math.max(0, projected.length - tail);
          const sliced = projected.slice(startIdx);
          let items: TranscriptItem[];
          if (projectSafe) {
            items = [];
            sliceStart = performance.now();
            for (let i = 0; i < sliced.length; i++) {
              if (i > 0 && (i & 7) === 0 && performance.now() - sliceStart >= 4) {
                await yieldToEventLoop();
                sliceStart = performance.now();
              }
              items.push(safeItem(sliced[i]!));
            }
          } else {
            items = sliced;
          }
          const precedingItem = startIdx > 0 ? projected[startIdx - 1] ?? null : null;
          const hasMoreBefore = startIdx > 0 || offset > 0 || carry.length > 0;
          return {
            usedFastPath: true,
            items,
            hasMoreBefore,
            ...(items[0] ? { oldestItemId: items[0].itemId } : {}),
            skippedLines,
            precedingItem,
          };
        }
      }

      if (totalBytesScanned >= maxScanBytes && offset > 0) {
        return fallbackResult();
      }
      if (performance.now() - sliceStart >= 4) {
        await yieldToEventLoop();
        sliceStart = performance.now();
      }
    }

    return fallbackResult();
  } finally {
    await fh.close();
  }
}
