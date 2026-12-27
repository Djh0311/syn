import { createHash } from "node:crypto";
import type { LedgerReport, TurnUsageRecord } from "../../shared/protocol";
import { turnTokenCount } from "../../shared/usageTokens";
import type { AssignedRecord } from "./aggregate";
import { tokensByEntryAccount } from "./ledgerTokens";
import { tokens } from "./parsers";
import { UNASSIGNED_USAGE, type UsageThread } from "./requestLedger";
import { ledgerReport } from "./turnLedger";

const requestRowsByLedger = new WeakMap<LedgerReport, { rows: TurnUsageRecord[]; periodRows: readonly TurnUsageRecord[] }>();

export function indexRequestLedger(ledger: LedgerReport, rows: TurnUsageRecord[], periodRows: readonly TurnUsageRecord[]) {
  requestRowsByLedger.set(ledger, { rows, periodRows });
}

export function pageRequestLedger(ledger: LedgerReport | undefined, offset: number) {
  const rows = ledger ? requestRowsByLedger.get(ledger)?.rows ?? ledger.recentTurns : [];
  return { rows: rows.slice(offset, offset + 50), total: rows.length };
}

export const billingPeriodRows = (ledger: LedgerReport | undefined) => ledger ? requestRowsByLedger.get(ledger)?.periodRows ?? [] : [];

export function requestDetails(r: AssignedRecord, index: number): TurnUsageRecord {
  const nativeId = () => createHash("sha256")
    .update(JSON.stringify([r.provider, r.sessionId, r.key ?? [r.ts, r.model, index]])).digest("hex");
  const row = r.ledgerRow;
  const inputTokens = r.observed?.input === false ? null : r.uncachedInputTokens;
  const outputTokens = r.observed?.output === false ? null : r.outputTokens;
  const totalTokens = r.observed?.total === false ? null : tokens(r);
  const hasTokens = inputTokens !== null || outputTokens !== null || totalTokens !== null;
  const priceKnown = Boolean(r.priceKnown ?? (r.estimatedUsd !== null || row?.unitPrice != null));
  const priceStatus: NonNullable<TurnUsageRecord["priceStatus"]> =
    row?.priceStatus ?? (priceKnown ? "known" : "unknown");
  const usageStatus: TurnUsageRecord["usageStatus"] = row?.usageStatus
    ? row.usageStatus
    : hasTokens
      ? "measured"
      : "unknown";
  return {
    id: row?.id ?? nativeId(), recordedAt: new Date(r.ts).toISOString(),
    threadId: r.threadId ?? UNASSIGNED_USAGE,
    requestSource: row?.requestSource ?? "native", linkedThread: !!r.threadId,
    synCallId: row?.synCallId,
    requestId: row?.requestId,
    requestIds: row?.requestIds,
    upstreamReceiptId: row?.upstreamReceiptId,
    upstreamReceiptIds: row?.upstreamReceiptIds,
    reconciliation: r.reconciliation, usageEvidence: row?.usageEvidence,
    projectId: r.projectId, entryId: row?.entryId ?? r.provider, provider: row?.provider ?? r.provider,
    model: r.model, effort: row?.effort ?? null, account: row?.account ?? null,
    accountAlias: row?.accountAlias ?? null, accountWhy: row?.accountWhy ?? null,
    routeSource: row?.routeSource ?? null, failoverFrom: row?.failoverFrom ?? null,
    status: row?.status ?? "ok", durationMs: row?.durationMs ?? 0, retryCount: row?.retryCount ?? 0,
    upstreamAttempt: row?.upstreamAttempt,
    roomId: row?.roomId, roundId: row?.roundId, memberId: row?.memberId, machineId: row?.machineId,
    retryRelation: row?.retryRelation, cliVersion: row?.cliVersion, accessMode: row?.accessMode,
    meterIdentity: row?.meterIdentity,
    inputScope: "uncached", inputTokens,
    outputTokens,
    cacheReadTokens: r.observed?.read === false ? null : r.cachedInputTokens,
    cacheWriteTokens: r.observed?.write === false ? null : r.cacheCreationTokens,
    reasoningTokens: row?.reasoningTokens ?? (r.reasoningTokens || null),
    totalTokens,
    unitPrice: row?.unitPrice ?? null, estimatedUsd: r.estimatedUsd,
    priceKnown,
    priceStatus,
    usageStatus,
    billingMode: row?.billingMode ?? "unknown",
    quotaStatus: row?.quotaStatus ?? "unknown",
    requestObserved: row?.requestObserved ?? true,
    chargedUsd: row?.chargedUsd ?? null,
  };
}

type Work = NonNullable<LedgerReport["work"]>[number];
function workTotals(rows: TurnUsageRecord[], threads: readonly UsageThread[]) {
  const index = new Map(threads.map(t => [t.threadId, t]));
  const work = new Map<string, Work>();
  const entry = (threadId: string, projectId: string) => {
    let group = work.get(threadId);
    if (!group) {
      const thread = index.get(threadId);
      const parent = thread?.parentThreadId ? index.get(thread.parentThreadId) : undefined;
      group = { threadId, projectId, title: thread?.title, parentThreadId: parent?.projectId === projectId ? parent.threadId : null,
        own: { requests: 0, totalTokens: null }, inclusive: { requests: 0, totalTokens: null } };
      work.set(threadId, group);
    }
    return group;
  };
  const add = (summary: Work["own"], n: number | null) => {
    summary.requests++;
    if (n !== null) summary.totalTokens = (summary.totalTokens ?? 0) + n;
  };
  for (const row of rows) {
    if (!row.linkedThread) continue;
    const own = entry(row.threadId, row.projectId);
    const count = turnTokenCount(row);
    add(own.own, count);
    const visited = new Set<string>();
    let group: Work | undefined = own;
    while (group && !visited.has(group.threadId)) {
      visited.add(group.threadId);
      add(group.inclusive, count);
      group = group.parentThreadId ? entry(group.parentThreadId, row.projectId) : undefined;
    }
  }
  return [...work.values()].sort((a, b) => (b.inclusive.totalTokens ?? 0) - (a.inclusive.totalTokens ?? 0));
}

export function projectRequestLedger(records: AssignedRecord[], threads: readonly UsageThread[], pending: AssignedRecord[]) {
  const order = (a: TurnUsageRecord, b: TurnUsageRecord) => b.recordedAt.localeCompare(a.recordedAt) || a.id.localeCompare(b.id);
  const rows = records.map(requestDetails).sort(order);
  const waiting = pending.map(requestDetails);
  const pendingTurns = waiting.filter(row => row.requestSource === "turn").sort(order).slice(0, 50);
  const allDetails = [...rows, ...waiting.filter(row => row.requestSource === "gateway")].sort(order);
  const { ledger } = ledgerReport(rows);
  const billing: NonNullable<LedgerReport["billing"]> = {
    chargedUsd: null, chargedRequests: 0, unknownChargeRequests: 0, missingPrices: 0, meteredEstimatedUsd: null,
    byMode: { free: 0, subscription: 0, metered: 0, unknown: 0 },
  };
  for (const row of allDetails) {
    const mode = row.billingMode ?? "unknown";
    billing.byMode[mode]++;
    if (row.chargedUsd != null) {
      billing.chargedRequests++;
      billing.chargedUsd = (billing.chargedUsd ?? 0) + row.chargedUsd;
    } else if (mode !== "free" && mode !== "subscription") billing.unknownChargeRequests++;
    if (row.estimatedUsd === null && !row.priceKnown) billing.missingPrices++;
    if (mode === "metered" && row.estimatedUsd !== null && !row.reconciliation) {
      billing.meteredEstimatedUsd = (billing.meteredEstimatedUsd ?? 0) + row.estimatedUsd;
    }
  }
  return { ledger: { ...ledger, detailCount: allDetails.length, recentTurns: allDetails.slice(0, 50), pendingTurns,
    entryAccounts: tokensByEntryAccount(rows, true), billing, work: workTotals(rows, threads) }, rows: allDetails, confirmed: rows };
}
