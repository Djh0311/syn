import { realpathSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { yieldToEventLoop } from "../eventLoopYield";
import {
  UsageSummaryResponse,
  type MachineDescriptor,
  type ProjectRecord,
  type UsageRange,
} from "../../shared/protocol";
import { buildUsageBlock, usageStart, type AssignedRecord } from "./aggregate";
import { mergeRecords, type UsageRecord } from "./parsers";
import { mergeUsageSources } from "./mergeSources";
import { loadPricing, loadRates, pricingNote } from "./pricing";
import { UsageScanner, type LogRoots } from "./scan";
import { UNASSIGNED_USAGE, type UsageThread } from "./requestLedger";
import { indexRequestLedger, projectRequestLedger, requestDetails } from "./requestProjection";

type Project = Pick<ProjectRecord, "projectId" | "cwd" | "name">;
type SessionMap = ReadonlyMap<string, string> | Record<string, string>;
type MaybePromise<T> = T | Promise<T>;
export interface UsageServiceOptions {
  dataDir: string;
  machine: MachineDescriptor;
  logRoots?: LogRoots;
  priceCachePath?: string;
  projectsProvider?: () => MaybePromise<readonly Project[]>;
  threadSessionMapProvider?: () => MaybePromise<SessionMap>;
  now?: () => number | Date;
}
export class UsageService {
  private scanner: UsageScanner;
  private price: ReturnType<typeof loadPricing>;
  private rate: ReturnType<typeof loadRates>;
  private memo = new Map<UsageRange, { key: string; now: number; summary: UsageSummaryResponse }>();
  constructor(private options: UsageServiceOptions) {
    this.scanner = new UsageScanner(join(options.dataDir, "usage-cache.json"), options.logRoots);
    this.price = loadPricing(options.priceCachePath);
    this.rate = loadRates(options.priceCachePath);
  }
  pruneExpiredCache(now = Number(this.options.now?.() ?? Date.now())) {
    for (const [key, value] of this.memo) if (now < value.now || now - value.now >= 1000) this.memo.delete(key);
  }
  async getSummary(range: UsageRange, extraRecords?: readonly UsageRecord[], cutoff?: number, threads?: readonly UsageThread[], billingStart?: number): Promise<UsageSummaryResponse> {
    const started = performance.now(),
      now = Number(this.options.now?.() ?? cutoff ?? Date.now());
    this.pruneExpiredCache(now);
    const [scan, projects, mapping] = await Promise.all([
      this.scanner.snapshot(now),
      this.options.projectsProvider?.() ?? [],
      this.options.threadSessionMapProvider?.() ?? {},
    ]);
    const sessions = mapping instanceof Map ? mapping : new Map(Object.entries(mapping));
    const extraVersion =
      extraRecords?.map((r) => [
        r.provider,
        r.model,
        r.sessionId,
        r.projectId ?? "",
        r.ts,
        r.uncachedInputTokens,
        r.cachedInputTokens,
        r.cacheCreationTokens,
        r.outputTokens,
        r.reasoningTokens,
        r.reportedCostUsd,
        r.reportedTotalTokens,
        r.coverage,
        r.observed,
        r.key ?? "", r.receiptIds, r.sessionLinked, r.meterIdentity, r.explicitFree, r.ledgerRow, r.scanProvider, r.sessionKeys, r.reconciliation,
      ]) ?? [];
    const start = usageStart(range, now);
    const key = JSON.stringify([start, billingStart, scan.revision, projects, [...sessions], extraVersion, threads?.map(t => [t.threadId, t.projectId, t.acpSessionId, t.parentThreadId, t.title])]);
    const cached = this.memo.get(range);
    const metrics = () => ({
      partial: scan.partial,
      cacheWriteError: scan.cacheWriteError,
      pendingFiles: scan.pendingFiles,
      filesScanned: scan.filesScanned,
      cachedFiles: scan.cachedFiles,
      corruptLines: scan.corruptLines,
      elapsedMs: Math.round(performance.now() - started),
    });
    if (cached?.key === key && (!threads || now === cached.now)) {
      return { ...cached.summary, scanMeta: { ...cached.summary.scanMeta, ...metrics() } };
    }
    const yieldUsageServiceLoop = yieldToEventLoop;
    const maybeUnpack = (scan as { unpackRows?: () => Promise<typeof scan.rows> }).unpackRows;
    const rawRows = typeof maybeUnpack === "function" ? await maybeUnpack.call(scan) : scan.rows;
    await yieldUsageServiceLoop();
    const { records: scannedRecords, agySkippedConflicts } = mergeRecords(rawRows);
    const period = billingStart !== undefined && billingStart < start
      ? mergeUsageSources(scannedRecords, extraRecords ?? [], billingStart, now) : undefined;
    const { records, pendingRecords, supplemented, pending } = mergeUsageSources(scannedRecords, extraRecords ?? [], start, now);
    await yieldUsageServiceLoop();
    const paths = new Map<string, string>();
    function canonical(raw: string) {
      if (!isAbsolute(raw)) return "";
      if (!paths.has(raw)) {
        let path = normalize(raw);
        try {
          path = realpathSync(path);
        } catch {
          /* Archived or remote workspace. */
        }
        paths.set(raw, path.endsWith(sep) && path.length > 1 ? path.slice(0, -1) : path);
      }
      return paths.get(raw)!;
    }
    const roots = projects
      .map((p) => ({ id: p.projectId, path: canonical(p.cwd) }))
      .filter((p) => p.path)
      .sort((a, b) => b.path.length - a.path.length);
    const groups = new Map(projects.map((p) => [p.projectId, [] as AssignedRecord[]]));
    const pendingAssigned: AssignedRecord[] = [];
    const unassigned = UNASSIGNED_USAGE;
    groups.set(unassigned, []);
    const threadBySession = new Map<string, UsageThread | null>();
    const knownRates = new Map<string, boolean>();
    for (const thread of threads ?? []) {
      const session = thread.acpSessionId;
      if (session) threadBySession.set(session, threadBySession.has(session) ? null : thread);
    }
    let hasMissingPrices = false;
    const assign = (r: UsageRecord): AssignedRecord => {
      const thread = threadBySession.get(r.sessionId);
      const trustworthyNativeOwner = !r.ledgerRow || (!r.ledgerRow.linkedThread && !r.ledgerRow.ownershipConflict && r.projectId !== unassigned);
      let id = trustworthyNativeOwner ?
        (r.projectId && groups.has(r.projectId) ? r.projectId : undefined) ?? thread?.projectId ??
          (threadBySession.has(r.sessionId) ? undefined : sessions.get(r.sessionId))
        : r.projectId ?? unassigned;
      if (!id || !groups.has(id)) {
        const path = trustworthyNativeOwner && roots.length && r.cwd ? canonical(r.cwd) : "";
        id =
          (path
            ? roots.find(
                (p) => path === p.path || path.startsWith(p.path.endsWith(sep) ? p.path : p.path + sep),
              )?.id
            : undefined) ?? unassigned;
      }
      const priced = r.explicitFree ? { estimatedUsd: 0, priceMissing: false, cacheSavingsUsd: 0 } : r.coverage && r.coverage !== "complete" && !r.reportedCostUsd
        ? { estimatedUsd: null, priceMissing: true, cacheSavingsUsd: 0 }
        : this.price(r.model, r, r.reportedCostUsd);
      const threadId = r.ledgerRow?.linkedThread ? r.ledgerRow.threadId : trustworthyNativeOwner ? thread?.threadId : undefined;
      if (threads && !knownRates.has(r.model)) knownRates.set(r.model, !!this.rate(r.model));
      return { ...r, projectId: id, threadId, ...priced, priceKnown: Boolean(r.ledgerRow?.unitPrice || knownRates.get(r.model)) };
    };
    const all = [...records, ...pendingRecords];
    for (let i = 0; i < all.length; i++) {
      if (i > 0 && i % 400 === 0) await yieldUsageServiceLoop();
      const r = assign(all[i]!);
      if (r.reconciliation) pendingAssigned.push(r);
      else {
        if (r.priceMissing) hasMissingPrices = true;
        groups.get(r.projectId)!.push(r);
      }
    }
    await yieldUsageServiceLoop();
    const machine = this.options.machine;
    const cards = [...projects, { projectId: unassigned, name: "未归属", cwd: null }]
      .map((p) => {
        const detail = buildUsageBlock(groups.get(p.projectId)!, range, now);
        const sparkline = [];
        const stride = Math.ceil(detail.series.length / 12);
        for (let i = 0; i < detail.series.length; i += stride) {
          const slice = detail.series.slice(i, i + stride);
          sparkline.push({
            label: slice[0].label,
            usd: slice.reduce((s, b) => s + b.totalUsd, 0),
            tokens: slice.reduce((s, b) => s + b.totalTokens, 0),
          });
        }
        return {
          ...p,
          machineId: machine.machineId,
          machineLabel: machine.displayName,
          unassigned: p.projectId === unassigned,
          detail,
          sparkline,
        };
      })
      .sort((a, b) => {
        const x = a.detail.totals,
          y = b.detail.totals;
        return (
          Number(!!(y.totalTokens || y.estimatedUsd)) -
            Number(!!(x.totalTokens || x.estimatedUsd)) ||
          Number(a.unassigned) - Number(b.unassigned) ||
          y.estimatedUsd - x.estimatedUsd ||
          y.totalTokens - x.totalTokens
        );
      });
    const assigned = [...groups.values()].flat();
    const overview = buildUsageBlock(assigned, range, now);
    // Add currency subtotals in display order so IEEE-754 addition agrees exactly with a card roll-up.
    for (const field of ["estimatedUsd", "cacheSavingsUsd"] as const)
      overview.totals[field] = cards.reduce((sum, card) => sum + card.detail.totals[field], 0);
    const requestLedger = threads ? projectRequestLedger(assigned, threads, pendingAssigned) : undefined;
    const summary = UsageSummaryResponse.parse({
      machine,
      range,
      generatedAt: new Date(now).toISOString(),
      pricingNote: `${hasMissingPrices ? `${pricingNote}（含部分未收录单价模型，未计入美元估算）` : pricingNote} · 统计范围：本机节点 (${machine.displayName})`,
      projects: cards,
      overview,
      ...(requestLedger ? { ledger: { ...requestLedger.ledger, estimatedUsd: assigned.some(r => r.estimatedUsd !== null) ? overview.totals.estimatedUsd : null } } : {}),
      scanMeta: {
        agySkippedConflicts, ...metrics(), supplemented, pendingLedger: pending,
        rangeStart: new Date(start).toISOString(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
    });
    if (summary.ledger && requestLedger) {
      // Subscription periods can start earlier than the selected display range.
      // Reconcile that entire period before grouping by account, including boundary receipts.
      const periodRows = period
        ? period.records.filter(r => r.ledgerRow?.account || r.ledgerRow?.accountAlias).map((r, i) => requestDetails(assign(r), i))
        : requestLedger.confirmed.filter(r => r.account || r.accountAlias);
      indexRequestLedger(summary.ledger, requestLedger.rows, periodRows);
    }
    const enrichedSummary = {
      ...summary,
      scope: "local_node" as const,
      scanMeta: { ...summary.scanMeta, corruptLines: scan.corruptLines },
    };
    this.memo.set(range, { key, now, summary: enrichedSummary });
    while (this.memo.size > 4) this.memo.delete(this.memo.keys().next().value!);
    return enrichedSummary;
  }
}
