import { emptyCoverage, mergePriceCoverage } from "../../../shared/usageTokens";
import { useState } from "react";
import type { UsageSummaryResponse, UsageRange, UsageTotals, UsageBucket, UsageBlockData } from "../../../shared/protocol";
import { formatCompactTokens } from "../../../shared/format";
import { getBrandShortLabel, normalizeBrandId, sortByBrandOrder } from "../../../shared/brandCatalog";
import { cn } from "../../ui";

/**
 * Default channels always shown (even at zero) so the legend stays stable. They are NOT an upper bound:
 * any extra channel the backend returns (opencode / devin / warp / cursor / factory / …) is kept and
 * rendered after them, named via shared/brandCatalog. Never drop backend data here.
 */
export const DEFAULT_USAGE_PROVIDERS = ["codex", "agy", "lenny", "claude"] as const;
/** @deprecated Back-compat alias for the default (minimum) channel set — not a cap. */
export const providers = DEFAULT_USAGE_PROVIDERS;
export type UsageProviderId = string;
type ProviderShare = UsageBlockData["providers"][number];

/** Gateway "lenny" is a routing channel, not a vendor brand, so it keeps its product label. */
const CHANNEL_LABEL_OVERRIDES: Readonly<Record<string, string>> = {
  lenny: "账号网关",
  opencode: "OpenCode", omp: "OMP",
};
const CHANNEL_COLORS: Readonly<Record<string, string>> = {
  codex: "#10A37F",
  agy: "#3B82F6",
  lenny: "#8B5CF6",
  claude: "#D97757",
  devin: "#0EA5E9",
  cursor: "#64748B",
  factory: "#F59E0B",
  warp: "#EC4899",
  opencode: "#14B8A6",
  omp: "#9B71CF",
};
const FALLBACK_COLORS = ["var(--p1)", "var(--p2)", "var(--p3)", "var(--p4)", "var(--p5)"] as const;

export function providerName(provider: string): string {
  const id = normalizeBrandId(provider);
  return CHANNEL_LABEL_OVERRIDES[id] ?? getBrandShortLabel(id);
}
/** Record-style accessor kept for existing call sites; resolves any channel id dynamically. */
export const providerNames: Readonly<Record<string, string>> = new Proxy({} as Record<string, string>, {
  get: (_target, key) => (typeof key === "string" ? providerName(key) : undefined),
});
export function providerColor(provider: string): string {
  const id = normalizeBrandId(provider);
  const known = CHANNEL_COLORS[id];
  if (known) return known;
  let hash = 0;
  for (const ch of id) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return FALLBACK_COLORS[hash % FALLBACK_COLORS.length];
}
/** Back-compat color record; resolves unknown channels through providerColor(). */
export const providerColors: Readonly<Record<string, string>> = new Proxy({} as Record<string, string>, {
  get: (_target, key) => (typeof key === "string" ? providerColor(key) : undefined),
});

const BUCKET_CHANNEL_KEY_RE = /^(.+?)(Usd|Tokens)$/;
/** Channel ids present in bucket payloads (`${id}Usd` / `${id}Tokens`), excluding totals. */
export function bucketProviderIds(buckets: readonly UsageBucket[]): string[] {
  const ids = new Set<string>();
  for (const b of buckets) {
    for (const key of Object.keys(b)) {
      const m = BUCKET_CHANNEL_KEY_RE.exec(key);
      if (m && m[1] !== "total") ids.add(m[1]);
    }
  }
  return [...ids];
}
export function bucketValue(bucket: UsageBucket, provider: string, metric: Metric): number {
  const raw = (bucket as unknown as Record<string, unknown>)[`${provider}${metric === "usd" ? "Usd" : "Tokens"}`];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}
/** Default channels first, then every extra channel seen in the payload (brand-catalog order, then name). */
export function resolveUsageProviders(...sources: readonly (readonly string[])[]): string[] {
  const out: string[] = [...DEFAULT_USAGE_PROVIDERS];
  const extras = new Set<string>();
  for (const list of sources) for (const id of list) if (id && !out.includes(id)) extras.add(id);
  return [...out, ...sortByBrandOrder([...extras], (id) => id)];
}

export type Metric = "usd" | "tokens";
export const formatUsage = (n: number, metric: Metric) => (metric === "usd" ? n > 0 && n < 0.01 ? "<$0.01" : "$" + n.toFixed(2) : formatCompactTokens(n));
export const valueOf = (r: { estimatedUsd: number; totalTokens: number }, m: Metric) => (m === "usd" ? r.estimatedUsd : r.totalTokens);
const zeroTotals = (): UsageTotals => ({
  totalTokens: 0,
  cachedInputTokens: 0,
  uncachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  cacheSavingsUsd: 0,
  estimatedUsd: 0,
  conversations: 0,
});

export function sortedUsageRows(data: UsageBlockData, metric: Metric) {
  const compare = (a: UsageTotalsLike, b: UsageTotalsLike) => valueOf(b, metric) - valueOf(a, metric);
  const keys = new Map(data.series.map((b) => [b.label, b.key]));
  // A repeated hour has no unique sort key in older byDate payloads.
  const byDate =
    new Set(data.byDate.map((row) => row.label)).size === data.byDate.length
      ? [...data.byDate].sort((a, b) => (keys.get(b.label) ?? b.label).localeCompare(keys.get(a.label) ?? a.label))
      : data.byDate;
  return {
    providers: resolveUsageProviders(data.providers.map((p) => p.provider))
      .map(
        (provider): ProviderShare =>
          data.providers.find((p) => p.provider === provider) ?? {
            provider: provider as ProviderShare["provider"],
            name: providerName(provider),
            estimatedUsd: 0,
            totalTokens: 0,
            conversations: 0,
            pct: 0,
          },
      )
      .sort(compare),
    byModel: [...data.byModel].sort(compare),
    byDate,
  };
}

type UsageTotalsLike = Pick<UsageTotals, "estimatedUsd" | "totalTokens">;
export function sortedProjects(rows: UsageSummaryResponse["projects"], metric: Metric) {
  return [...rows].sort(
    (a, b) =>
      valueOf(b.detail.totals, metric) - valueOf(a.detail.totals, metric) ||
      (valueOf(a.detail.totals, metric) === 0 ? Number(!!a.unassigned) - Number(!!b.unassigned) : 0),
  );
}

export function selectUsageSummaries(rows: UsageSummaryResponse[], machineId: string) {
  return machineId === "all" ? rows : rows.filter((r) => r.machine.machineId === machineId);
}

export function mergeUsageSummaries(summaries: UsageSummaryResponse[], range: UsageRange): UsageSummaryResponse {
  const rows = summaries.filter((s) => s.range === range);
  const totals = zeroTotals();
  const coverage = emptyCoverage();
  const series = new Map<string, UsageBucket>();
  const models = new Map<string, UsageBlockData["byModel"][number]>();
  const shares: ProviderShare[] = resolveUsageProviders(
    ...rows.map((s) => (s.overview?.providers ?? []).map((p) => p.provider as string)),
  ).map((provider) => ({
    provider: provider as ProviderShare["provider"],
    name: providerName(provider),
    conversations: 0,
    estimatedUsd: 0,
    totalTokens: 0,
    pct: 0,
  }));
  const scanMeta = { filesScanned: 0, cachedFiles: 0, agySkippedConflicts: 0, elapsedMs: 0 };
  for (const s of rows) {
    if (s.overview?.totals) {
      for (const k of Object.keys(totals) as (keyof UsageTotals)[]) totals[k] += s.overview.totals[k] ?? 0;
      const c = s.overview.coverage;
      if (c) {
        for (const k of Object.keys(c) as (keyof typeof coverage)[]) coverage[k] = (coverage[k] ?? 0) + (c[k] ?? 0);
      } else if (s.overview.totals.conversations) {
        // Legacy peers provide aggregate counters but no per-turn completeness data.
        coverage.records++;
        coverage.withTotal++;
        coverage.partialRecords++;
      }
    }
    if (s.scanMeta) {
      for (const k of Object.keys(scanMeta) as (keyof typeof scanMeta)[]) scanMeta[k] += s.scanMeta[k] ?? 0;
    }
    for (const p of s.overview?.providers ?? []) {
      const t = shares.find((x) => x.provider === p.provider);
      if (t) {
        if (p.pricing || t.pricing) t.pricing = mergePriceCoverage(t.pricing ?? (t.estimatedUsd ? "known" : undefined), p.pricing ?? (p.estimatedUsd ? "known" : undefined));
        t.conversations += p.conversations;
        t.estimatedUsd += p.estimatedUsd;
        t.totalTokens += p.totalTokens;
      }
    }
    for (const b of s.overview?.series ?? []) {
      const old = series.get(b.key);
      if (!old) series.set(b.key, { ...b });
      else {
        const acc = old as unknown as Record<string, number>;
        for (const [k, v] of Object.entries(b)) if (k !== "key" && k !== "label" && typeof v === "number") acc[k] = (acc[k] ?? 0) + v;
      }
    }
    for (const r of s.overview?.byModel ?? []) {
      const key = JSON.stringify([r.provider, r.model]);
      const old = models.get(key);
      if (old) {
        if (r.pricing || old.pricing) old.pricing = mergePriceCoverage(old.pricing ?? (old.estimatedUsd ? "known" : undefined), r.pricing ?? (r.estimatedUsd ? "known" : undefined));
        old.estimatedUsd += r.estimatedUsd;
        old.totalTokens += r.totalTokens;
        if (old.buckets && r.buckets) {
          for (const [date, v] of Object.entries(r.buckets)) {
            const prev = old.buckets[date];
            old.buckets[date] = { estimatedUsd: (prev?.estimatedUsd ?? 0) + v.estimatedUsd, totalTokens: (prev?.totalTokens ?? 0) + v.totalTokens };
          }
        } else delete old.buckets;
      } else {
        models.set(key, { ...r, ...(r.buckets ? { buckets: {...r.buckets} } : {}) });
      }
    }
  }
  const pct = (n: number) => (totals.estimatedUsd ? (n / totals.estimatedUsd) * 100 : 0);
  shares.forEach((p) => (p.pct = pct(p.estimatedUsd)));
  const byModel = [...models.values()]
    .map((r) => ({ ...r, pct: pct(r.estimatedUsd) }))
    .sort((a, b) => b.estimatedUsd - a.estimatedUsd || a.model.localeCompare(b.model));
  const mergedSeries = [...series.values()].sort((a, b) => a.key.localeCompare(b.key));
  const byDate = [...mergedSeries].reverse().map((b) => ({
    label: b.label,
    estimatedUsd: b.totalUsd,
    totalTokens: b.totalTokens,
    pct: pct(b.totalUsd),
  }));
  return {
    range,
    generatedAt: rows.map((r) => r.generatedAt).filter(Boolean).sort().at(-1) ?? "",
    machine: { machineId: "all", displayName: "全部机器", hostname: "all", osKind: "linux" },
    pricingNote: "API 等值估算（非实付账单）",
    overview: { totals, coverage, providers: shares, series: mergedSeries, byModel, byDate,
      turns: rows.length && rows.every(r => r.overview?.turns != null)
        ? rows.reduce((n, r) => n + (r.overview?.turns ?? 0), 0) : undefined,
    },
    projects: rows
      .flatMap((s) =>
        (s.projects ?? []).map((p) => ({
          ...p,
          machineId: s.machine?.machineId ?? "all",
          machineLabel: s.machine?.displayName ?? "",
        })),
      )
      .sort(
        (a, b) =>
          b.detail.totals.estimatedUsd - a.detail.totals.estimatedUsd ||
          a.machineId.localeCompare(b.machineId) ||
          a.projectId.localeCompare(b.projectId),
      ),
    scanMeta: {
      ...scanMeta,
      partial: rows.some((r) => !r.overview?.totals || Boolean(r.scanMeta?.partial)),
      ...(rows.some(r => r.scanMeta?.supplemented != null) ? { supplemented: rows.reduce((n, r) => n + (r.scanMeta?.supplemented ?? 0), 0) } : {}),
      ...(rows.some(r => r.scanMeta?.corruptLines != null) ? { corruptLines: rows.reduce((n, r) => n + (r.scanMeta?.corruptLines ?? 0), 0) } : {}),
      ...(rows.some(r => r.scanMeta?.pendingLedger != null) ? { pendingLedger: rows.flatMap((r) => r.scanMeta?.pendingLedger ?? []) } : {}),
      pendingFiles: rows.reduce((n, r) => n + (r.scanMeta?.pendingFiles ?? 0), 0),
    },
  };
}

export type ChartSeries = {
  id: string;
  label: string;
  color: string;
  value: (bucket: UsageBucket) => number;
};

export function StackedUsageChart({
  data,
  metric,
  series,
  label = "各智能体用量趋势",
  heightClass = "h-[248px]",
}: {
  data: UsageBucket[];
  metric: Metric;
  series?: ChartSeries[];
  label?: string;
  heightClass?: string;
}) {
  const [hover, setHover] = useState<number>();
  const rawMax = Math.max(0, ...data.map((d) => (metric === "usd" ? d.totalUsd : d.totalTokens)));
  const maximum = Math.max(Number.EPSILON, rawMax);
  const yTicks = rawMax <= 0 ? [0] : [0, 0.5, 1];
  const width = 600;
  const base = 180;
  const height = 160;
  const maxLabel = yTicks.map((t) => formatUsage(maximum * t, metric)).reduce((a, b) => (a.length >= b.length ? a : b), "");
  const left = Math.max(48, maxLabel.length * 6.5 + 10);
  const plot = width - left - 8;
  const active = hover === undefined ? undefined : data[hover];
  const channels: ChartSeries[] = series ?? resolveUsageProviders(bucketProviderIds(data)).map(p => ({
    id: p, label: providerName(p), color: providerColor(p), value: bucket => bucketValue(bucket, p, metric),
  }));
  const alignLeft = hover !== undefined && hover >= data.length / 2;
  return (
    <div className={cn("relative", heightClass)} onMouseLeave={() => setHover(undefined)}>
      {!data.length ? (
        <div className="grid h-full place-items-center text-xs text-muted-foreground">这段时间还没有用量</div>
      ) : (
        <svg role="img" aria-label={label} viewBox="0 0 600 210" preserveAspectRatio="none" className="h-full w-full">
          {yTicks.map((t) => (
            <g key={t}>
              <line
                x1={left}
                x2={width}
                y1={base - t * height}
                y2={base - t * height}
                stroke="var(--border)"
                strokeDasharray={t === 0 ? undefined : "3 3"}
              />
              <text x={left - 5} y={base - t * height + 4} textAnchor="end" fill="var(--muted-foreground)" fontSize="10">
                {formatUsage(maximum * t, metric)}
              </text>
            </g>
          ))}
          {data.map((b, i) => {
            let y = base;
            const step = plot / data.length;
            const isHover = hover === i;
            return (
              <g key={b.key} onMouseEnter={() => setHover(i)}>
                {isHover && <rect x={left + i * step + step * 0.06} y={16} width={step * 0.88} height={base - 16} rx={3} fill="var(--accent)" opacity={0.45} />}
                {channels.map((p) => {
                  const v = p.value(b);
                  if (v <= 0) return null;
                  const h = (v / maximum) * height;
                  y -= h;
                  return (
                    <rect
                      key={p.id}
                      x={left + i * step + step * 0.16}
                      y={y}
                      width={step * 0.68}
                      height={h}
                      fill={p.color}
                      opacity={hover === undefined || isHover ? 1 : 0.72}
                    />
                  );
                })}
                <rect x={left + i * step} y={10} width={step} height={base - 10} fill="transparent" />
                {(data.length === 7 || i === 0 || i === data.length - 1 || i % Math.max(1, Math.ceil(data.length / 5)) === 0) && (
                  <text x={left + (i + 0.5) * step} y={202} textAnchor="middle" fontSize="10" fill="var(--muted-foreground)">
                    {/^\d{4}-/.test(b.label) ? b.label.slice(5).replace("-", "/") : b.label}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {active && (
        <div
          role="tooltip"
          className={`pointer-events-none absolute top-0 rounded-lg hairline bg-card/95 px-2.5 py-2 text-[11px] shadow-lg backdrop-blur-sm ${alignLeft ? "left-2" : "right-2"}`}
        >
          <div className="mb-1 font-medium text-foreground">
            {active.label} · {formatUsage(metric === "usd" ? active.totalUsd : active.totalTokens, metric)}
          </div>
          {channels
            .map((p) => ({ p, v: p.value(active) }))
            .filter((item) => item.v > 0)
            .sort((a, b) => b.v - a.v)
            .map(({ p, v }) => (
              <div key={p.id} className="flex items-center gap-1.5 text-muted-foreground">
                <span aria-hidden className="inline-block size-1.5 shrink-0 rounded-full" style={{ background: p.color }} />
                <span className="max-w-44 truncate">{p.label}</span> · {formatUsage(v, metric)}
              </div>
            ))}
        </div>
      )}
    </div>
  );
}

type UsageChannel = Pick<ProviderShare, "provider" | "name" | "estimatedUsd" | "totalTokens">;
export function rankedUsageChannels(shares: readonly UsageChannel[], metric: Metric) {
  return resolveUsageProviders(shares.map((s) => s.provider))
    .map((p) => shares.find((s) => s.provider === p))
    .filter((s): s is NonNullable<typeof s> => Boolean(s && valueOf(s, metric) > 0))
    .sort((a, b) => valueOf(b, metric) - valueOf(a, metric));
}

/** Proportional multi-channel stacked bar for project and overview cards. */
export function MultiChannelBar({
  shares,
  metric,
  heightClass = "h-1.5",
}: {
  shares: readonly UsageChannel[];
  metric: Metric;
  heightClass?: string;
}) {
  const items = rankedUsageChannels(shares, metric);
  const sum = items.reduce((acc, s) => acc + valueOf(s, metric), 0);
  if (sum <= 0) {
    return <div className={cn("w-full overflow-hidden rounded-full bg-secondary", heightClass)} aria-hidden="true" />;
  }
  return (
    <div className={cn("flex w-full gap-[1.5px] overflow-hidden rounded-full bg-secondary", heightClass)} aria-hidden="true">
      {items.map((item) => {
        const pct = (valueOf(item, metric) / sum) * 100;
        return (
          <div
            key={item.provider}
            title={`${item.name} · ${formatUsage(valueOf(item, metric), metric)} (${Math.round(pct)}%)`}
            style={{ width: `${Math.max(2, pct)}%`, background: providerColor(item.provider) }}
            className="h-full first:rounded-l-full last:rounded-r-full transition-[width]"
          />
        );
      })}
    </div>
  );
}

export function SparklineBarChart({ data, metric }: { data: { label: string; usd: number; tokens: number }[]; metric: Metric }) {
  const [hover, setHover] = useState<number>();
  const max = Math.max(Number.EPSILON, ...data.map((d) => d[metric]));
  const alignLeft = hover !== undefined && hover >= data.length / 2;
  return (
    <div className="relative h-[54px]" onMouseLeave={() => setHover(undefined)}>
      <svg role="img" aria-label="项目用量趋势" viewBox="0 0 300 54" preserveAspectRatio="none" className="h-full w-full">
        {data.map((d, i) => (
          <rect
            key={i}
            onMouseEnter={() => setHover(i)}
            x={(i * 300) / data.length}
            y={54 - (d[metric] / max) * 50}
            width={Math.max(1, 300 / data.length - 2)}
            height={Math.max(1, (d[metric] / max) * 50)}
            fill={providerColor("agy")}
            opacity={0.75}
          />
        ))}
      </svg>
      {hover !== undefined && data[hover] && (
        <div role="tooltip" className={`pointer-events-none absolute top-0 rounded border bg-card px-2 text-[10px] ${alignLeft ? "left-0" : "right-0"}`}>
          {data[hover].label} · {formatUsage(data[hover][metric], metric)}
        </div>
      )}
    </div>
  );
}

/**
 * Two side-by-side columns: what the subscription cost (实付) vs what the same usage would cost at API prices.
 * Heights share one scale; an unknown value draws no column and says so instead of pretending zero.
 */
export function PaybackBars({
  paid,
  api,
  good,
  formatValue,
}: {
  paid: number | null;
  api: number | null;
  good: boolean | null;
  formatValue: (n: number | null) => string;
}) {
  const max = Math.max(Number.EPSILON, paid ?? 0, api ?? 0);
  const col = (label: string, value: number | null, tone: string, testId: string) => (
    <div className="flex min-w-0 flex-1 flex-col items-center gap-1">
      <span className="num text-[11px] text-foreground/90">{formatValue(value)}</span>
      <div className="flex h-20 w-full max-w-14 items-end overflow-hidden rounded-md bg-accent/60">
        {value !== null && (
          <div
            data-testid={testId}
            data-pct={Math.round((value / max) * 100)}
            className={"w-full rounded-md transition-[height] " + tone}
            style={{ height: `${Math.max(value > 0 ? 4 : 0, (value / max) * 100)}%` }}
          />
        )}
      </div>
      <span className="text-[10.5px] text-muted-foreground">{label}</span>
    </div>
  );
  return (
    <div className="flex items-end gap-4" role="img" aria-label={`实付 ${formatValue(paid)}，API 等值 ${formatValue(api)}`}>
      {col("实付", paid, "bg-muted-foreground/45", "payback-bar-paid")}
      {col("API 等值", api, good === null ? "bg-muted-foreground/30" : good ? "bg-ok" : "bg-warn", "payback-bar-api")}
    </div>
  );
}
