import { emptyCoverage, mergePriceCoverage } from "../../shared/usageTokens";
import { getBrandShortLabel, normalizeBrandId } from "../../shared/brandCatalog";
import type {
  UsageBlockData,
  UsageBucket,
  UsageProviderKey,
  UsageRange,
  UsageTotals,
} from "../../shared/protocol";
import { channels, tokens, type UsageRecord } from "./parsers";

export interface AssignedRecord extends UsageRecord {
  projectId: string;
  threadId?: string;
  estimatedUsd: number | null;
  priceMissing?: boolean;
  priceKnown?: boolean;
  cacheSavingsUsd: number;
}
export const duration = (range: UsageRange) => (range === "24h" ? 1 : parseInt(range)) * 86400000;
const names = { claude: "Claude", codex: "Codex", lenny: "你的账号网关", agy: "AGY" };
export function usageStart(range: UsageRange, now: number) {
  // At exactly midnight or the hour boundary, the current bucket is still empty.
  const date = new Date(now - 1);
  if (range === "24h") { date.setMinutes(0,0,0); date.setHours(date.getHours()-23); }
  else { date.setHours(0,0,0,0); date.setDate(date.getDate()-parseInt(range)+1); }
  return +date;
}
const localKey = (d: Date, hourly: boolean) => {
  const pad = (n: number) => String(n).padStart(2,"0");
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}` + (hourly ? `T${pad(d.getHours())}` : "");
};
export function buildUsageBlock(
  records: AssignedRecord[],
  range: UsageRange,
  now: number,
): UsageBlockData {
  const span = duration(range),
    start = usageStart(range, now),
    width = range === "24h" ? 3600000 : 86400000;
  const series: UsageBucket[] = Array.from({ length: span / width }, (_, i) => {
    const date = new Date(start);
    if (range === "24h") date.setHours(date.getHours()+i); else date.setDate(date.getDate()+i);
    const key = localKey(date, range === "24h");
    return {
      key,
      label: range === "24h" ? key.slice(11) + ":00" : key.slice(0, 10),
      claudeUsd: 0,
      codexUsd: 0,
      lennyUsd: 0,
      agyUsd: 0,
      claudeTokens: 0,
      codexTokens: 0,
      lennyTokens: 0,
      agyTokens: 0,
      totalUsd: 0,
      totalTokens: 0,
    };
  });
  const byBucket = new Map(series.map(b => [b.key, b]));
  const coverage = emptyCoverage();
  const totals: UsageTotals = {
    totalTokens: 0,
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    estimatedUsd: 0,
    cacheSavingsUsd: 0,
    conversations: 0,
  };
  const conv = new Map<UsageProviderKey, Set<string>>();
  const models = new Map<string, UsageBlockData["byModel"][number]>(),
    shares = new Map<UsageProviderKey, UsageBlockData["providers"][number]>();
  for (const r of records) {
    if (r.ts < start || r.ts >= now) continue;
    const p = r.provider,
      n = tokens(r),
      usd = r.estimatedUsd ?? 0;
    for (const k of channels) totals[k] += r[k];
    coverage.records++;
    const pricing = r.priceMissing || r.estimatedUsd === null ? "unknown" : "known";
    if (pricing === "unknown") coverage.missingPrices = (coverage.missingPrices ?? 0) + 1;
    if (r.coverage === "partial") coverage.partialRecords++;
    if (r.coverage === "missing") coverage.missingRecords++;
    if (r.observed?.total !== false) coverage.withTotal++;
    if (r.observed?.input !== false) coverage.withInput++;
    if (r.observed?.output !== false) coverage.withOutput++;
    if (r.observed?.read !== false) coverage.withCacheRead++;
    if (r.observed?.write !== false) coverage.withCacheWrite++;
    totals.totalTokens += n;
    totals.estimatedUsd += usd;
    totals.cacheSavingsUsd += r.cacheSavingsUsd;
    const bucket = byBucket.get(localKey(new Date(r.ts), range === "24h"));
    if (!bucket) continue;
    const bucketRec = bucket as Record<string, unknown>;
    bucketRec[`${p}Usd`] = (typeof bucketRec[`${p}Usd`] === "number" ? (bucketRec[`${p}Usd`] as number) : 0) + usd;
    bucketRec[`${p}Tokens`] = (typeof bucketRec[`${p}Tokens`] === "number" ? (bucketRec[`${p}Tokens`] as number) : 0) + n;
    bucket.totalUsd += usd;
    bucket.totalTokens += n;
    const id = JSON.stringify([p, r.model]);
    const model: UsageBlockData["byModel"][number] = models.get(id) ?? {
      provider: p,
      model: r.model,
      estimatedUsd: 0,
      totalTokens: 0,
      pct: 0,
    };
    model.pricing = mergePriceCoverage(model.pricing, pricing);
    model.estimatedUsd += usd;
    model.totalTokens += n;
    const points = model.buckets ??= {};
    const point = points[bucket.key] ??= {estimatedUsd:0, totalTokens:0};
    point.estimatedUsd += usd;
    point.totalTokens += n;
    models.set(id, model);
    const sessions = conv.get(p) ?? new Set<string>();
    sessions.add(r.sessionId);
    conv.set(p, sessions);
    const share: UsageBlockData["providers"][number] = shares.get(p) ?? {
      provider: p,
      name: names[p as keyof typeof names] ?? getBrandShortLabel(normalizeBrandId(p)),
      estimatedUsd: 0,
      totalTokens: 0,
      conversations: 0,
      pct: 0,
    };
    share.pricing = mergePriceCoverage(share.pricing, pricing);
    share.estimatedUsd += usd;
    share.totalTokens += n;
    share.conversations = sessions.size;
    shares.set(p, share);
  }
  const pct = (usd: number) => (totals.estimatedUsd ? (usd / totals.estimatedUsd) * 100 : 0);
  const order = (a: { estimatedUsd: number; totalTokens: number }, b: typeof a) =>
    b.estimatedUsd - a.estimatedUsd || b.totalTokens - a.totalTokens;
  const providers = [...shares.values()].sort(order),
    byModel = [...models.values()].sort(order);
  for (const p of providers) totals.conversations += p.conversations;
  for (const row of [...providers, ...byModel]) row.pct = pct(row.estimatedUsd);
  return {
    totals, coverage,
    providers,
    series,
    byModel,
    byDate: [...series].reverse().map((b) => ({
      label: b.label,
      estimatedUsd: b.totalUsd,
      totalTokens: b.totalTokens,
      pct: pct(b.totalUsd),
    })),
  };
}
