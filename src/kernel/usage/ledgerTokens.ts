import type { LedgerTokenSummary, TurnUsageRecord } from "../../shared/protocol";
import { cacheReadShare, turnCoverage, turnTokenCount, uncachedTurnInput } from "../../shared/usageTokens";

const counters = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;

/** Null indicates that no observation was made. Never infer a missing channel from a remainder. */
export function sumTurnTokens(rows: readonly TurnUsageRecord[]): LedgerTokenSummary {
  const result: LedgerTokenSummary = {
    totalTokens: null, inputTokens: null, outputTokens: null, cacheReadTokens: null,
    cacheWriteTokens: null, reasoningTokens: null, cacheHitPct: null, partialTurns: 0, missingTurns: 0,
  };
  for (const row of rows) {
    const coverage = turnCoverage(row);
    if (coverage === "missing") { result.missingTurns++; continue; }
    if (coverage === "partial") result.partialTurns++;
    const total = turnTokenCount(row);
    if (total != null) result.totalTokens = (result.totalTokens ?? 0) + total;
    for (const k of counters) {
      const n = k === "inputTokens" ? uncachedTurnInput(row) : row[k];
      if (n != null) result[k] = (result[k] ?? 0) + n;
    }
  }
  if (!result.partialTurns && !result.missingTurns) {
    result.cacheHitPct = cacheReadShare(result.inputTokens, result.cacheReadTokens, result.cacheWriteTokens);
  }
  return result;
}

/** Group by the actual entry as well as the account, so two tools' defaults never collapse. */
export function tokensByEntryAccount(rows: readonly TurnUsageRecord[], includeAttempts = false) {
  const groups = new Map<string, TurnUsageRecord[]>();
  for (const row of rows) {
    if (!includeAttempts && row.status !== "ok") continue;
    const key = JSON.stringify([row.entryId, row.account]);
    let group = groups.get(key);
    if (!group) groups.set(key, group = []);
    group.push(row);
  }
  return [...groups.values()].map(group => ({
    entryId: group[0]!.entryId, account: group[0]!.account,
    alias: group[0]!.account ? group[0]!.accountAlias : null, turns: group.length, tokens: sumTurnTokens(group),
  })).sort((a,b) => (b.tokens.totalTokens ?? -1) - (a.tokens.totalTokens ?? -1));
}
