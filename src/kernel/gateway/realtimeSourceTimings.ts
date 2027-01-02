import { redactSecrets } from "../../shared/redaction";
import type { GatewayRealtimeStateResponse, QuotaSource, RenewalItem } from "../../shared/protocol";
import { matchGatewayAccountsToRenewals, normalizeGatewayProvider } from "../memory/renewalReconcile";

export const REALTIME_STALE_LABEL_MS = 24 * 3600_000;

function earliestIso(values: ReadonlyArray<string | null | undefined>): string | null {
  let best: { ms: number; iso: string } | undefined;
  for (const v of values) {
    if (!v) continue;
    const ms = Date.parse(v);
    if (Number.isFinite(ms) && (!best || ms < best.ms)) best = { ms, iso: v };
  }
  return best?.iso ?? null;
}

/**
 * Projects gateway quota sources into `GatewayRealtimeStateResponse["sources"]`,
 * separating subscription expiry (matched strictly read-only against `续费与成本台账.md`),
 * quota window reset time, and quota sample time, with a >24h staleness label that never
 * rejects or disables available accounts.
 */
export function buildRealtimeSourceSummaries(opts: {
  allSources: readonly QuotaSource[];
  sourceFilter?: string;
  routingCooldownBySource: ReadonlyMap<string, ReadonlySet<string>>;
  renewalItems: readonly RenewalItem[];
  nowMs: number;
}): GatewayRealtimeStateResponse["sources"] {
  const { allSources, sourceFilter, routingCooldownBySource, renewalItems, nowMs } = opts;
  const renewalMatches = matchGatewayAccountsToRenewals(
    allSources.flatMap((src) =>
      src.accounts.map((acc) => ({
        provider: src.id,
        accountId: acc.id,
        alias: acc.label && acc.label !== acc.id ? acc.label : undefined,
        planLabel: acc.planLabel ?? acc.plan,
        planTier: acc.planTier,
        poolRemoved: acc.poolRemoved,
        state: acc.state,
      })),
    ),
    renewalItems,
  );
  const isOver24h = (sampledAt: string | null | undefined): boolean => {
    const ms = sampledAt ? Date.parse(sampledAt) : NaN;
    return Number.isFinite(ms) && nowMs - ms > REALTIME_STALE_LABEL_MS;
  };

  const rawSources = allSources.filter((s) => !sourceFilter || s.id.toLowerCase() === sourceFilter);
  return rawSources.map((s) => {
    const cooldownSet = routingCooldownBySource.get(s.id);
    const { canonical: canonicalSource } = normalizeGatewayProvider(s.id);
    let availableAccounts = 0;
    let cooldownAccounts = 0;
    let exhaustedAccounts = 0;
    let firstResetText: string | undefined;
    const tierBuckets = new Map<string, { count: number; available: number }>();
    const sourceResetCandidates: Array<string | null | undefined> = [];
    const accountTimings: NonNullable<GatewayRealtimeStateResponse["sources"][number]["accounts"]> = [];

    for (const acc of s.accounts) {
      if (acc.available) availableAccounts++;
      if (acc.state === "cooldown" || cooldownSet?.has(acc.id.toLowerCase())) cooldownAccounts++;
      if (acc.state === "exhausted") exhaustedAccounts++;
      const accResetText = acc.windows?.find((w) => w.resetText?.trim())?.resetText?.trim() ?? null;
      if (!firstResetText && accResetText) firstResetText = accResetText;
      const accResetAt = earliestIso([acc.nextResetAt, ...(acc.windows ?? []).map((w) => w.resetsAt)]);
      if (accResetAt) sourceResetCandidates.push(accResetAt);
      const hasNeverSampledFailure =
        Boolean(acc.lastErrorCode || acc.authState === "expired" || acc.needsReauth) &&
        !(acc.windows && acc.windows.length > 0) &&
        acc.primaryRemainingPct == null;
      // Never borrow channel-level s.readAt or sibling account sampledAt; first-time failure stays undefined.
      const accSampledAt = hasNeverSampledFailure ? undefined : (acc.readAt ?? undefined);
      const accOver24h = isOver24h(accSampledAt);
      const accStaleLabel = accOver24h ? "采样超24h已过期" : acc.stale ? "额度快照已过期" : null;
      const match = renewalMatches.get(`${canonicalSource}/${acc.id.trim().toLowerCase()}`);
      accountTimings.push({
        accountId: acc.id,
        available: Boolean(acc.available),
        subscriptionExpiresAt: match?.subscriptionExpiresAt ?? null,
        subscriptionExpiryStatus: match?.subscriptionExpiryStatus ?? "unknown",
        quotaResetsAt: accResetAt,
        quotaResetText: accResetText,
        ...(accSampledAt !== undefined ? { sampledAt: accSampledAt, quotaSampledAt: accSampledAt } : {}),
        staleOver24h: accOver24h,
        ...(accStaleLabel ? { staleLabel: accStaleLabel } : {}),
      });

      const tier = acc.planLabel ?? acc.plan ?? acc.planTier ?? "unknown";
      const bucket = tierBuckets.get(tier) ?? { count: 0, available: 0 };
      bucket.count++;
      if (acc.available) bucket.available++;
      tierBuckets.set(tier, bucket);
    }

    const tierBreakdown = tierBuckets.size
      ? [...tierBuckets.entries()].map(([tier, b]) => ({ tier, count: b.count, available: b.available }))
      : s.tierBreakdown?.map((t) => ({
          tier: t.planLabel || t.planTier,
          count: t.accountCount,
          available: 0,
        }));

    const allAccountsNeverSampled =
      s.accounts.length > 0 &&
      accountTimings.every((a) => a.sampledAt === undefined) &&
      !(s.pools && s.pools.length > 0) &&
      s.remainingPct == null;
    const sampledAt = allAccountsNeverSampled ? null : (s.readAt ?? null);
    const staleOver24h = isOver24h(sampledAt);
    const stale = Boolean(s.stale || staleOver24h);
    const staleLabel = staleOver24h ? "采样超24h已过期" : s.stale ? "额度快照已过期" : null;
    const quotaResetsAt = earliestIso([
      ...sourceResetCandidates,
      ...(s.pools ?? []).map((w) => w.resetsAt),
      ...(s.summaryWindows ?? []).map((w) => w.resetsAt),
    ]);
    const quotaResetText = firstResetText ?? s.resetText?.trim() ?? null;
    const knownSubDates = new Set(
      accountTimings.map((a) => a.subscriptionExpiresAt).filter((d): d is string => Boolean(d)),
    );
    const anyAmbiguous = accountTimings.some((a) => a.subscriptionExpiryStatus === "ambiguous");
    const subscriptionExpiryStatus: "known" | "unknown" | "ambiguous" =
      anyAmbiguous || knownSubDates.size > 1 ? "ambiguous" : knownSubDates.size === 1 ? "known" : "unknown";
    const subscriptionExpiresAt = subscriptionExpiryStatus === "known" ? [...knownSubDates][0]! : null;

    let limitReason: string | null = null;
    if (s.note?.trim()) {
      limitReason = redactSecrets(s.note.trim()).slice(0, 140);
    } else if (s.accounts.length > 0 && availableAccounts === 0) {
      const suffix = firstResetText ? `（${firstResetText}）` : "";
      if (exhaustedAccounts > 0 && cooldownAccounts > 0) {
        limitReason = `全部账号已耗尽或冷却中${suffix}`;
      } else if (exhaustedAccounts > 0) {
        limitReason = `账号额度已耗尽${suffix}`;
      } else if (cooldownAccounts > 0) {
        limitReason = `账号冷却中${suffix}`;
      } else {
        limitReason = "暂无可用账号";
      }
    } else if (staleLabel) {
      limitReason = staleLabel;
    }

    return {
      source: s.id,
      label: s.name,
      health: s.health,
      remainingPct: s.remainingPct,
      bottleneckPct: s.bottleneckPct ?? s.remainingPct ?? null,
      stale,
      staleOver24h,
      ...(staleLabel ? { staleLabel } : {}),
      sampledAt,
      quotaSampledAt: sampledAt,
      quotaResetsAt,
      ...(quotaResetText ? { quotaResetText } : {}),
      subscriptionExpiresAt,
      subscriptionExpiryStatus,
      ...(limitReason ? { limitReason } : {}),
      totalAccounts: s.accounts.length,
      availableAccounts,
      cooldownAccounts,
      exhaustedAccounts,
      ...(tierBreakdown?.length ? { tierBreakdown } : {}),
      ...(accountTimings.length ? { accounts: accountTimings } : {}),
    };
  });
}
