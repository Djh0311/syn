import { turnCoverage, turnTokenCount, uncachedTurnInput } from "../../shared/usageTokens";
import fs from "node:fs";
import path from "node:path";
import { yieldToEventLoop } from "../eventLoopYield";
import { SingleflightSwrCache } from "../../infra/singleflight";
import { usageStart } from "./aggregate";
import { agyMetering } from "./agyMetering";
import type { UsageRecord } from "./parsers";
import { ledgerReport, ledgerReceiptKey, observedRounds, billingStart, type LedgerRow } from "./turnLedger";
import { gatewayUsageFiles, readRequestLedger, requestSessionKeys } from "./requestLedger";
import { billingPeriodRows, pageRequestLedger } from "./requestProjection";
import { normalizeBrandId } from "../../shared/brandCatalog";
import type * as P from "../../shared/protocol";
import type { KernelContext } from "../modules/context";
import { httpError } from "../db";

const usageResponseCaches = new WeakMap<object, SingleflightSwrCache<string, unknown>>();
const usagePartialRefreshedAt = new WeakMap<object, number>();
const usagePageSnapshots = new WeakMap<object, Map<string, P.LedgerReport>>();
const usageStatMemo = new Map<string, { checkedAt: number; stamp: string }>();
export function clearUsageFileStamps() {
  usageStatMemo.clear();
}

export function ledgerRowsToExtraUsageRecords(rows: LedgerRow[], threads: readonly Pick<P.ThreadRecord, "threadId" | "acpSessionId">[] = []): UsageRecord[] {
  const sessions = new Map(threads.map(t => [t.threadId, t.acpSessionId]));
  const out: UsageRecord[] = [];
  for (const r of rows) {
    if (!r.requestSource && r.status !== "ok" && !(turnTokenCount(r) || r.estimatedUsd)) continue;
    const gateway = r.requestSource === "gateway";
    const entry = normalizeBrandId(r.entryId);
    const provider = gateway || r.entryId === "account-gateway"
      ? r.provider.startsWith("apikey:") ? r.provider : normalizeBrandId(r.provider)
      : entry;
    if (!r.requestSource && (provider === "unknown" || provider === "account-gateway")) continue;
    const ts = Date.parse(r.recordedAt);
    if (!Number.isFinite(ts)) continue;
    const input = uncachedTurnInput(r);
    const cachedInputTokens = Math.max(0, r.cacheReadTokens ?? 0);
    const cacheCreationTokens = Math.max(0, r.cacheWriteTokens ?? 0);
    const outputTokens = Math.max(0, r.outputTokens ?? 0);
    const reasoningTokens = Math.max(0, r.reasoningTokens ?? 0);
    const reportedCostUsd =
      typeof r.estimatedUsd === "number" && Number.isFinite(r.estimatedUsd) && r.estimatedUsd > 0 ? r.estimatedUsd : 0;
    const total = turnTokenCount(r);
    out.push({
      // The aggregate and the detail may have different completeness, especially in old ACP logs.
      reportedTotalTokens: total ?? 0,
      coverage: turnCoverage(r),
      observed: {
        total: total != null, input: input != null, output: r.outputTokens != null,
        read: r.cacheReadTokens != null, write: r.cacheWriteTokens != null,
      },
      provider,
      model: r.model?.trim() || `${provider}-unknown`,
      sessionId: sessions.get(r.threadId) || r.threadId,
      sessionLinked: !!sessions.get(r.threadId),
      meterIdentity: r.meterIdentity,
      receiptIds: [...new Set([
        r.upstreamReceiptId, ...(r.upstreamReceiptIds ?? []),
        ...(!r.nestedAttempt ? [r.synCallId, r.callId, r.requestId, ...(r.requestIds ?? []),
          ...(!gateway ? [r.id, r.turnId, ...(r.callIds ?? [])] : [])] : []),
      ].filter((v): v is string => !!v))],
      explicitFree: r.billingMode === "free" || (!r.requestSource && r.estimatedUsd === 0 && r.priceStatus !== "unknown" && r.usageStatus !== "unknown" && turnCoverage(r) === "complete"),
      ...(r.requestSource ? { ledgerRow: r, reconciliation: r.reconciliation, sessionKeys: requestSessionKeys(r),
        ...(gateway && entry !== "unknown" ? { scanProvider: entry } : {}) } : {}),
      projectId: r.projectId,
      cwd: "",
      ts,
      uncachedInputTokens: input ?? 0,
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      reportedCostUsd,
      key: `ledger:${ledgerReceiptKey(r)}`,
    });
  }
  return out;
}

export function usageFileStamp(targetPath: string): string {
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    const nowMs = Date.now();
    const memo = usageStatMemo.get(targetPath);
    if (memo && nowMs - memo.checkedAt < 200) return memo.stamp;
  }
  let stamp = "missing";
  try {
    const st = fs.statSync(targetPath, { throwIfNoEntry: false });
    stamp = st ? `${st.ino}:${st.size}:${st.mtimeMs}` : "missing";
  } catch {
    stamp = "missing";
  }
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    if (usageStatMemo.size >= 64 && !usageStatMemo.has(targetPath)) {
      const oldest = usageStatMemo.keys().next().value;
      if (oldest !== undefined) usageStatMemo.delete(oldest);
    }
    usageStatMemo.set(targetPath, { checkedAt: Date.now(), stamp });
  }
  return stamp;
}

// Page, API and command readers use the same cutoff, cache and source coverage.
type UsageContext = Pick<KernelContext, "dir" | "usage" | "control" | "renewals" | "memory" | "readModelIndex" | "db"> & Partial<Pick<KernelContext, "engine">>;
type LedgerPage = { offset: number; cutoff: number };
export function readLocalUsage(ctx: UsageContext, range: P.UsageRange): Promise<P.UsageSummaryResponse>;
export function readLocalUsage(ctx: UsageContext, range: P.UsageRange, id: string | undefined, page?: LedgerPage): Promise<unknown>;
export async function readLocalUsage(ctx: UsageContext, range: P.UsageRange, id?: string, page?: LedgerPage): Promise<unknown> {
  const { dir, usage, control } = ctx;
  const meteringConfig = control.routeMetadataPaths.config;
  const pageKey = (cutoff: number) => `${range}:${cutoff}`;
  if (id === "ledger" && page) {
    const snapshot = usagePageSnapshots.get(usage)?.get(pageKey(page.cutoff));
    if (snapshot) return pageRequestLedger(snapshot, page.offset);
  }
  if (id === "agy-metering" || id === "ledger" || !id) {
    const loadSubscriptions = (): { subscriptions: P.RenewalItem[]; warning?: string } => {
      if (id === "agy-metering") return { subscriptions: [] };
      try {
        return { subscriptions: ctx.renewals?.list().items ?? [] };
      } catch (error) {
        const warning = error instanceof Error ? error.message : String(error);
        console.warn("续费台账读取失败，用量统计已降级隔离：", warning);
        return { subscriptions: [], warning };
      }
    };
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === "test");
    const eagerSubs = isTestEnv ? loadSubscriptions() : undefined;
    let cache = usageResponseCaches.get(usage);
    if (!cache) {
      cache = new SingleflightSwrCache<string, unknown>({ ttlMs: 5000, swr: false, maxEntries: 32 });
      usageResponseCaches.set(usage, cache);
    }
    const now = page?.cutoff ?? Date.now();
    const day = 86400000;
    const start = usageStart(range, now);
    const ledgerStart = Math.min(start, now - 14 * day);
    const monthStamps = new Set([ledgerStart, now, ...Array.from({ length: Math.ceil((now - ledgerStart) / (28 * day)) }, (_, i) => ledgerStart + i * 28 * day)]
      .map(time => new Date(time).toISOString().slice(0, 7)));
    const subSig = eagerSubs
      ? `${eagerSubs.warning ?? ""}|` +
        eagerSubs.subscriptions
          .map((s) => `${s.name}|${s.cycle}|${s.nextDueDate}|${s.monthlyCostCny ?? ""}|${s.monthlyCostUsd ?? ""}`)
          .join(";")
      : `rev:${ctx.readModelIndex?.getRevision("workflows") ?? 0}|${usageFileStamp(path.join(ctx.memory?.kbDir ?? dir, "续费与成本台账.md"))}`;
    const cacheKey = [
      id === "agy-metering" ? id : "summary",
      range,
      start,
      page?.cutoff ?? "latest",
      path.resolve(dir),
      path.resolve(meteringConfig),
      ...[...monthStamps].map(month => usageFileStamp(path.join(dir, "modules", "usage", `turns-${month}.jsonl`))),
      ...gatewayUsageFiles(dir, ledgerStart, now).map(usageFileStamp),
      usageFileStamp(path.join(dir, "kernel.sqlite")),
      usageFileStamp(path.join(dir, "kernel.sqlite-wal")),
      usageFileStamp(path.join(dir, "modules", "conversations", "preferences.json")),
      usageFileStamp(path.join(meteringConfig, "agy-usage-reports", "local.json")),
      usageFileStamp(path.join(meteringConfig, "agy-usage-reports", "peer.json")),
      subSig,
    ].join("\0");
    // Only a completed summary can satisfy another read long-term; while a background scan is still
    // partial, throttle cache invalidation to 250ms so tight polling bursts don't re-scan 20x/100ms.
    if (!id) {
      const prior = cache.peek(cacheKey) as P.UsageSummaryResponse | undefined;
      const lastPartial = usagePartialRefreshedAt.get(cache) ?? 0;
      if (prior?.scanMeta?.cacheWriteError || (prior?.scanMeta?.partial && (isTestEnv || now - lastPartial >= 250))) {
        usagePartialRefreshedAt.set(cache, now);
        cache.invalidate(cacheKey);
      }
    }
    const result = await cache.getOrLoad(cacheKey, async () => {
      const yieldUsageLoop = yieldToEventLoop;
      const { subscriptions, warning: renewalsWarning } = eagerSubs ?? loadSubscriptions();
      const computeNow = now;
      const computeStart = usageStart(range, computeNow);
      if (id === "agy-metering") {
        await yieldUsageLoop();
        const { rows: meterRows } = readRequestLedger(dir, computeNow, 14);
        return agyMetering(meteringConfig, meterRows, computeNow);
      }
      await yieldUsageLoop();
      const periodStart = subscriptions.reduce(
        (acc, item) => Math.min(acc, billingStart(item, computeStart, computeNow)),
        computeStart,
      );
      const earliest = Math.min(periodStart, computeNow - 14 * day);
      const parentMetadata = ctx.engine?.meta?.read().threads;
      const threads = ctx.db.threads().map(thread => ({ ...thread, parentThreadId: parentMetadata?.[thread.threadId]?.parentThreadId ?? thread.parentThreadId }));
      const { rows, turns, corruptLines: ledgerCorruptLines } = readRequestLedger(dir, computeNow, Math.ceil((computeNow - earliest) / day), threads);
      await yieldUsageLoop();
      const inRange = turns.filter((r) => Date.parse(r.recordedAt) >= computeStart && Date.parse(r.recordedAt) < computeNow);
      const extraRecords = ledgerRowsToExtraUsageRecords(rows, threads);
      const summary = await usage.getSummary(range, extraRecords, computeNow, threads, periodStart);
      await yieldUsageLoop();
      const { renewalComparison } = ledgerReport([], subscriptions, billingPeriodRows(summary.ledger), computeStart, computeNow);
      const scanCorruptLines =
        "corruptLines" in summary.scanMeta && typeof summary.scanMeta.corruptLines === "number"
          ? summary.scanMeta.corruptLines
          : 0;
      return {
        ...summary,
        renewalComparison: { ...renewalComparison, estimatedUsd: summary.ledger?.estimatedUsd ?? null },
        overview: { ...summary.overview, turns: observedRounds(inRange) },
        scope: "local_node" as const,
        scanMeta: {
          ...summary.scanMeta,
          corruptLines: scanCorruptLines + ledgerCorruptLines,
        },
        agyMetering: agyMetering(
          meteringConfig,
          rows.filter((r) => Date.parse(r.recordedAt) >= computeNow - 14 * day),
          computeNow,
        ),
        ...(renewalsWarning ? { renewalsWarning } : {}),
      };
    });
    const summary = result as P.UsageSummaryResponse & { renewalsWarning?: string };
    if (id !== "agy-metering" && summary.ledger && summary.generatedAt) {
      let snapshots = usagePageSnapshots.get(usage);
      if (!snapshots) usagePageSnapshots.set(usage, snapshots = new Map());
      const key = pageKey(Date.parse(summary.generatedAt));
      if (!snapshots.has(key)) snapshots.set(key, summary.ledger);
      if (snapshots.size > 4) snapshots.delete(snapshots.keys().next().value!);
    }
    if (id !== "ledger") return result;
    if (page) return pageRequestLedger(summary.ledger, page.offset);
    return { ledger: summary.ledger, renewalComparison: summary.renewalComparison,
      scope: "local_node" as const, corruptLines: summary.scanMeta.corruptLines,
      ...(summary.renewalsWarning ? { renewalsWarning: summary.renewalsWarning } : {}) };
  }
  throw httpError(404, "Not found");
}
