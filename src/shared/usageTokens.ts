import type { TurnUsageRecord, UsageTotals, TokenCoverage, PriceCoverage } from "./protocol";

type TurnCounters = Pick<TurnUsageRecord, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "totalTokens" | "inputScope"> & { entryId?: string };

function cacheIsSeparate(row: TurnCounters) {
  // Before the scope marker, native Claude already reported cache as a separate channel.
  return row.inputScope === "uncached" || (row.totalTokens == null && row.entryId === "claude");
}

/** Split legacy inclusive input only for aggregation. Keep the source counters intact. */
export function uncachedTurnInput(row: TurnCounters) {
  const { inputTokens: input, outputTokens: output, totalTokens: total } = row;
  const cache = (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0);
  if (input == null || !cache || cacheIsSeparate(row)) return input;
  if (total != null) {
    if (output == null) return null;
    if (total === input + output + cache) return input;
    if (total !== input + output) return null;
  }
  return input >= cache ? input - cache : null;
}

/** Ledger input excludes cache reads and writes. Output includes the reasoning subset. */
export function turnTokenCount(row: TurnCounters): number | null {
  if (row.totalTokens != null) return row.totalTokens;
  if (row.inputTokens == null || row.outputTokens == null) return null;
  // Older, unlabelled transcripts may already include cached tokens in input.
  const separateCache = cacheIsSeparate(row) ? (row.cacheReadTokens ?? 0) + (row.cacheWriteTokens ?? 0) : 0;
  return row.inputTokens + row.outputTokens + separateCache;
}

export function turnCoverage(row: TurnCounters): "complete" | "partial" | "missing" {
  const { inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: write } = row;
  if (input == null && output == null && read == null && write == null && row.totalTokens == null) return "missing";
  if (input == null || output == null || read == null || write == null) return "partial";
  return turnTokenCount(row) === input + read + write + output ? "complete" : "partial";
}

export function cacheReadShare(input: number | null, read: number | null, write: number | null): number | null {
  if (input == null || read == null || write == null) return null;
  const allInput = input + read + write;
  return allInput ? Math.round(1000 * read / allInput) / 10 : null;
}

export function emptyCoverage(): TokenCoverage {
  return { records: 0, partialRecords: 0, missingRecords: 0, withTotal: 0, withInput: 0, withOutput: 0, withCacheRead: 0, withCacheWrite: 0 };
}

/** Compute one weighted percentage after merging counters, never an average of percentages. */
export function usageInputSummary(totals: UsageTotals, coverage?: TokenCoverage) {
  const incomplete = Boolean(coverage?.partialRecords || coverage?.missingRecords);
  const { uncachedInputTokens: input, cachedInputTokens: read, cacheCreationTokens: write } = totals;
  return {
    inputTotal: input + read + write, incomplete,
    cacheHitPct: incomplete ? null : cacheReadShare(input, read, write),
  };
}

/** An absent state can mean an empty group or a legacy node with no coverage metadata. */
export function mergePriceCoverage(a?: PriceCoverage, b?: PriceCoverage): PriceCoverage | undefined {
  if (!a || !b) return a ?? b;
  return a === b ? a : "partial";
}
