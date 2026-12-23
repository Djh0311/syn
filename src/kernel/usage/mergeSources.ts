import { mergeRecords, tokens, type UsageRecord } from "./parsers";
import { hashSession, meterIdentity } from "./turnLedger";

// Transcript keys are provider-specific. A timestamp or an amount is never a receipt.
function nativeIds(r: UsageRecord) {
  if (!r.key || !r.key.startsWith("[")) return [];
  let key: unknown;
  try { key = JSON.parse(r.key); }
  catch { return []; } // e.g. a Claude advisor sub-call with a suffix
  if (!Array.isArray(key)) return [];
  if (r.provider === "agy") return [meterIdentity({ session: r.sessionId, step: key[1] })];
  if (r.provider === "codex") return [key[1]];
  if (r.provider === "claude") return key.slice(0, 2);
  if (r.provider === "lenny") return [key[0]];
  return [];
}

export function mergeUsageSources(native: UsageRecord[], ledger: readonly UsageRecord[], start: number, end: number) {
  const inRange = (r: UsageRecord) => r.ts >= start && r.ts < end;
  const records = native.filter(inRange);
  const sessions = new Map<string, Set<string>>();
  const scannedSessionKeys = new Map<string, Set<string>>();
  const sessionKeys = new Map<string, string | undefined>();
  const sessionKey = (id: string) => {
    if (!sessionKeys.has(id)) sessionKeys.set(id, hashSession(id));
    return sessionKeys.get(id);
  };
  const providerSessionKeys = (provider: string) => {
    let keys = scannedSessionKeys.get(provider);
    if (!keys) {
      keys = new Set([...sessions.get(provider) ?? []].flatMap(id => sessionKey(id) ?? []));
      scannedSessionKeys.set(provider, keys);
    }
    return keys;
  };
  const candidates = mergeRecords([ledger.filter(inRange)]).records;
  const comparable = new Set(candidates.filter(r => r.meterIdentity || r.receiptIds?.length).flatMap(r => [r.provider, r.scanProvider ?? r.provider]));
  const matchedIds = new Map<string, Set<UsageRecord>>();
  const key = (p: string, id: string) => JSON.stringify([p, id]);
  for (const r of records) {
    let set = sessions.get(r.provider);
    if (!set) sessions.set(r.provider, set = new Set());
    set.add(r.sessionId);
  }
  // A scan may precede a late receipt across midnight. Check exact IDs across that
  // boundary without treating old sessions as coverage of the current window.
  for (const r of native) {
    if (!comparable.has(r.provider)) continue;
    for (const id of nativeIds(r)) {
      if (!id) continue;
      const k = key(r.provider, id);
      let seen = matchedIds.get(k);
      if (!seen) matchedIds.set(k, seen = new Set());
      seen.add(r);
    }
  }
  const candidateMatches = new Map<UsageRecord, Set<UsageRecord>>();
  const receiptOwners = new Map<UsageRecord, Set<UsageRecord>>();
  for (const r of candidates) {
    if (r.reconciliation) continue;
    const matches = new Set<UsageRecord>();
    const keys = new Set(r.sessionKeys ?? []);
    const sameSession = (id: string) => (r.sessionLinked && r.sessionId === id) || keys.has(sessionKey(id) ?? "");
    for (const provider of new Set([r.provider, r.scanProvider ?? r.provider])) {
      for (const id of [r.meterIdentity, ...(r.receiptIds ?? [])]) {
        if (!id) continue;
        for (const hit of matchedIds.get(key(provider, id)) ?? []) {
          if ((!r.sessionLinked && keys.size === 0) || sameSession(hit.sessionId)) matches.add(hit);
        }
      }
    }
    candidateMatches.set(r, matches);
    for (const hit of matches) {
      let owners = receiptOwners.get(hit);
      if (!owners) receiptOwners.set(hit, owners = new Set());
      owners.add(r);
    }
  }
  let supplemented = 0;
  const pending = new Map<string, { provider: string; records: number; tokens: number }>();
  const pendingRecords: UsageRecord[] = [];
  const markPending = (r: UsageRecord, reason: NonNullable<UsageRecord["reconciliation"]>) => {
    const gap = pending.get(r.provider) ?? { provider: r.provider, records: 0, tokens: 0 };
    gap.records++;
    gap.tokens += tokens(r);
    pending.set(r.provider, gap);
    if (r.ledgerRow) pendingRecords.push({ ...r, reconciliation: reason });
  };
  const replaced = new Set<UsageRecord>();
  for (const r of candidates) {
    if (r.reconciliation) {
      markPending(r, r.reconciliation);
      continue;
    }
    const providers = new Set([r.provider, r.scanProvider ?? r.provider]);
    const matches = candidateMatches.get(r) ?? new Set<UsageRecord>();
    const keys = new Set(r.sessionKeys ?? []);
    const unique = matches.size === 1 && receiptOwners.get(matches.values().next().value!)?.size === 1;
    if (unique) {
      const hit = matches.values().next().value!;
      if (r.ledgerRow && !replaced.has(hit)) {
        replaced.add(hit);
        const differentTotals = r.observed?.total !== false && hit.observed?.total !== false && tokens(r) !== tokens(hit);
        const combined = r.coverage === "complete" || differentTotals ? r : {
          ...hit, ...r, coverage: hit.coverage, observed: hit.observed,
          uncachedInputTokens: hit.uncachedInputTokens, cachedInputTokens: hit.cachedInputTokens,
          cacheCreationTokens: hit.cacheCreationTokens, outputTokens: hit.outputTokens,
          reasoningTokens: hit.reasoningTokens, reportedTotalTokens: hit.reportedTotalTokens,
          reportedCostUsd: r.reportedCostUsd || hit.reportedCostUsd,
        };
        const useNativeOwner = !r.ledgerRow.linkedThread && !r.ledgerRow.ownershipConflict;
        records.push(useNativeOwner ? { ...combined, sessionId: hit.sessionId, projectId: hit.projectId, cwd: hit.cwd } : combined);
      } else if (r.ledgerRow?.requestSource === "gateway") {
        // A second actual gateway request is still a retry even if its response reused an upstream ID.
        records.push(r);
      }
      continue;
    }
    if (matches.size && !r.ledgerRow?.nestedAttempt) {
      markPending(r, "native-overlap");
      continue;
    }
    const scanned = [...providers].some(provider => sessions.has(provider));
    const overlap = [...providers].some(provider =>
      (r.sessionLinked && sessions.get(provider)?.has(r.sessionId)) ||
      (keys.size > 0 && [...keys].some(key => providerSessionKeys(provider).has(key))));
    const gateway = r.ledgerRow?.requestSource === "gateway";
    // A prior attempt from the gateway's retry manifest was never returned to the caller.
    // A native record of the final response therefore cannot also count that attempt.
    const internalAttempt = gateway && r.ledgerRow?.nestedAttempt;
    if (matches.size <= 1 && (internalAttempt || !scanned || ((gateway || r.sessionLinked || keys.size > 0) && !overlap))) {
      records.push(r);
      supplemented++;
      continue;
    }
    markPending(r, "native-overlap");
  }
  return { records: records.filter(r => !replaced.has(r)), pendingRecords, supplemented, pending: [...pending.values()] };
}
