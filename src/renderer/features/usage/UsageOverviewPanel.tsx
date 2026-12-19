import type { ReactNode } from "react";
import { usageInputSummary } from "../../../shared/usageTokens";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { PriceCoverage, UsageBlockData, UsageRange, UsageSummaryResponse, UsageTotals } from "../../../shared/protocol";
import { entryLabel, readAgeLabel } from "../../store/gatewayLabels";
import { UsageLedgerPanels } from "./UsageLedgerPanels";
import { AlertBanner, Btn, Card, Seg, Tag, formatTime, useUiPersistedState } from "../../ui";
import {
  bucketProviderIds,
  formatUsage,
  bucketValue,
  type ChartSeries,
  providerColor,
  providerName,
  resolveUsageProviders,
  sortedProjects,
  sortedUsageRows,
  StackedUsageChart,
  valueOf,
  type Metric,
} from "./UsageCharts";

type UsageSplit = "model" | "date";
type OverviewRankMode = "channel" | "project" | "model";
const isUsageSplit = (v: unknown): v is UsageSplit => v === "model" || v === "date";
const isOverviewRankMode = (v: unknown): v is OverviewRankMode =>
  v === "channel" || v === "project" || v === "model";
const isBoolean = (v: unknown): v is boolean => typeof v === "boolean";

const RANGE_LABELS: Record<UsageRange, string> = {
  "24h": "近 24 小时",
  "7d": "近 7 天",
  "30d": "近 30 天",
  "90d": "近 90 天",
};

/** Detailed breakdown block reused inside project insight panels. */
export function UsageBlock({ data, metric }: { data: UsageBlockData; metric: Metric }) {
  const [split, setSplit] = useUiPersistedState<UsageSplit>("syn-ui:usage-split", "model", isUsageSplit);
  const total = valueOf(data.totals, metric);
  const sorted = sortedUsageRows(data, metric);
  const rows =
    split === "model"
      ? sorted.byModel.map((r) => ({ ...r, label: `${r.model} · ${entryLabel(r.provider)}`, color: providerColor(r.provider) }))
      : sorted.byDate.map((r) => ({ ...r, color: undefined }));

  return (
    <div className="space-y-3">
      <Card className="hairline p-4">
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-medium text-foreground">每日用量趋势</p>
          <div className="flex flex-wrap items-center gap-2.5 text-[10.5px] text-muted-foreground">
            {resolveUsageProviders(bucketProviderIds(data.series), data.providers.map((x) => x.provider)).map((p) => (
              <span key={p} className="inline-flex items-center gap-1">
                <span className="size-1.5 rounded-full" style={{ background: providerColor(p) }} />
                {providerName(p)}
              </span>
            ))}
          </div>
        </div>
        <StackedUsageChart data={data.series} metric={metric} />
      </Card>

      <Card className="hairline p-3.5">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="text-xs font-medium text-foreground">{split === "model" ? "各模型用量" : "每天用量"}</h3>
          <Seg
            value={split}
            onChange={setSplit}
            options={[
              { v: "model", l: "按模型" },
              { v: "date", l: "按日期" },
            ]}
          />
        </div>
        {!rows.length && <p className="text-xs text-muted-foreground">这段时间还没有用量</p>}
        <div className="space-y-1">
          {rows.map((r, i) => {
            const pct = total ? (valueOf(r, metric) / total) * 100 : 0;
            return (
              <div key={r.label + i} className="grid grid-cols-[minmax(120px,1.2fr)_1.8fr_84px_42px] items-center gap-3 py-1 text-xs">
                <span className="flex min-w-0 items-center gap-1.5" title={r.label}>
                  {r.color && <span className="size-1.5 shrink-0 rounded-full" style={{ background: r.color }} />}
                  <span className="truncate">{r.label}</span>
                </span>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-secondary">
                  <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: r.color ?? "var(--foreground)" }} />
                </div>
                <span className="num text-right">{formatUsage(valueOf(r, metric), metric)}</span>
                <span className="num text-right text-muted-foreground">{pct.toFixed(0)}%</span>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}

/** Hero KPI strip matching Lovable top 4-card overview. */
export function UsagePeriodControls({range, metric, onRange, onMetric, refresh}: {
  range: UsageRange;
  metric: Metric;
  onRange: (v: UsageRange) => void;
  onMetric: (v: Metric) => void;
  refresh: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Seg
        value={range}
        onChange={onRange}
        options={(["24h", "7d", "30d", "90d"] as const).map((v) => ({
          v,
          l: { "24h": "24 小时", "7d": "7 天", "30d": "30 天", "90d": "90 天" }[v],
        }))}
      />
      <Seg
        value={metric}
        onChange={onMetric}
        options={[{ v: "usd", l: "估算费用" }, { v: "tokens", l: "Token 数" }]}
      />
      {refresh}
    </div>
  );
}

export function OverviewSummary({summary, summaries, range, metric}: {
  summary: Pick<UsageSummaryResponse, "overview" | "projects">;
  summaries: UsageSummaryResponse[];
  range: UsageRange;
  metric: Metric;
}) {
  return <>
    <UsageHeroKpis
      totals={summary.overview.totals} coverage={summary.overview.coverage}
      turns={summary.overview.turns}
      projectCount={summary.projects.filter(p => !p.unassigned && p.detail.totals.conversations > 0).length}
      range={range}
      metric={metric}
    />
  {summaries.some(s => s.scanMeta.pendingLedger?.length) && (
    <details className="text-xs text-muted-foreground" data-testid="usage-ledger-coverage">
      <summary className="cursor-pointer">部分记录待核，单列在逐请求明细</summary>
      {summaries.map(s => s.scanMeta.pendingLedger?.map(r => (
        <p key={s.machine.machineId + ":" + r.provider} className="mt-1">
          {s.machine.displayName} · {r.provider} · {r.records} 笔 · {r.tokens.toLocaleString()} Token 待核
        </p>
      )))}
    </details>
  )}
  </>;
}

export function UsageHeroKpis({
  totals, coverage, turns,
  projectCount,
  range,
}: {
  totals: UsageTotals;
  turns?: number;
  coverage?: UsageBlockData["coverage"];
  projectCount: number;
  range: UsageRange;
  metric: Metric;
}) {
  const { inputTotal, cacheHitPct, incomplete } = usageInputSummary(totals, coverage);
  const missingPrices = coverage?.missingPrices ?? 0;
  const noPrice = !!missingPrices && missingPrices === coverage?.records;
  const detail = (n: number, observed?: number) =>
    coverage?.records && !observed && n === 0 ? "未知" : formatUsage(n, "tokens");

  return (
    <div data-testid="usage-hero-kpis" className="grid grid-cols-2 gap-2.5 lg:grid-cols-4">
      <Card className="flex flex-col justify-between gap-1.5 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">估算费用</span>
          <Tag className="text-[10px]">{noPrice ? "缺少单价" : missingPrices ? "部分有价" : "API 等值"}</Tag>
        </div>
        <div className="num text-2xl font-semibold leading-none tracking-tight text-foreground">
          {noPrice ? "未知" : formatUsage(totals.estimatedUsd, "usd")}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {RANGE_LABELS[range]}{missingPrices > 0 && ` · ${missingPrices} 条未计价`}
        </p>
      </Card>

      <Card className="flex flex-col justify-between gap-1.5 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">总 Token</span>
          {incomplete && <Tag className="text-[10px] text-warn" title={`明细不全 ${coverage?.partialRecords ?? 0} 轮，未上报 ${coverage?.missingRecords ?? 0} 轮。仅汇总已知数值。`}>{coverage?.missingRecords === coverage?.records ? "未上报" : "部分上报"}</Tag>}
        </div>
        <div className="num text-2xl font-semibold leading-none tracking-tight text-foreground">
          {detail(totals.totalTokens, coverage?.withTotal)}
        </div>
        <p className="truncate text-[11px] text-muted-foreground">
          输入 {detail(inputTotal, coverage?.withInput)} · 输出 {detail(totals.outputTokens, coverage?.withOutput)}
        </p>
      </Card>

      <Card className="flex flex-col justify-between gap-1.5 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-muted-foreground">缓存省下</span>
          <Tag className="border-ok/30 bg-ok/10 text-[10px] text-ok">{cacheHitPct == null ? "命中率未知" : `${cacheHitPct}% 命中`}</Tag>
        </div>
        <div className="num text-2xl font-semibold leading-none tracking-tight text-foreground">
          {noPrice || (coverage?.records && !coverage.withCacheRead) ? "未知" : formatUsage(totals.cacheSavingsUsd, "usd")}
        </div>
        <p className="truncate text-[11px] text-muted-foreground">
          缓存读 {detail(totals.cachedInputTokens, coverage?.withCacheRead)} · 写 {detail(totals.cacheCreationTokens, coverage?.withCacheWrite)}
        </p>
      </Card>

      <Card className="flex flex-col justify-between gap-1.5 p-3.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium text-muted-foreground" title="按 Syn 对话账本统计，重试的实际用量仍分别计入">对话轮数</span>
          <Tag className="text-[10px]">Syn 账本</Tag>
        </div>
        <div className="num text-2xl font-semibold leading-none tracking-tight text-foreground">
          {turns == null ? "未知" : turns + " 轮"}
        </div>
        <p className="text-[11px] text-muted-foreground">{totals.conversations} 个会话 · {projectCount} 个活跃项目</p>
      </Card>
    </div>
  );
}

type RankRow = ChartSeries & { amount: number; pricing?: PriceCoverage; onClick?: () => void; note?: string };
const SERIES_COLORS = ["#3979df", "#169c7d", "#d68329", "#9760cf", "#269eae", "#db5b78", "#72963c", "#73829b"];

/** Share the same ordering, unit and colors between the bars and their ranking. */
export function UsageOverviewPanel({
  summary, metric, scanAt, controls, onSelectProject, onSelectChannel, onViewAllProjects,
}: {
  summary: UsageSummaryResponse;
  metric: Metric;
  scanAt?: string;
  controls?: ReactNode;
  onSelectProject: (projectKey: string) => void;
  onSelectChannel?: (channel: string) => void;
  onViewAllProjects: () => void;
}) {
  const [rankMode, setRankMode] = useUiPersistedState<OverviewRankMode>(
    "syn-ui:usage-overview-rank", "channel", isOverviewRankMode,
  );
  const [showAllRows, setShowAllRows] = useUiPersistedState<boolean>(
    "syn-ui:usage-overview-show-all", false, isBoolean,
  );
  const data = summary.overview;
  const total = valueOf(data.totals, metric);
  const sorted = sortedUsageRows(data, metric);
  const title = { channel: "渠道", project: "项目", model: "模型" }[rankMode];
  const palette = (i: number) => SERIES_COLORS[i % SERIES_COLORS.length];
  let rows: RankRow[];
  if (rankMode === "channel") {
    rows = sorted.providers.filter(p => p.conversations || p.estimatedUsd || p.totalTokens).map(p => ({
      id: p.provider, label: providerName(p.provider), pricing: p.pricing, note: p.conversations + " 个会话",
      color: providerColor(p.provider), amount: valueOf(p, metric),
      onClick: onSelectChannel && (() => onSelectChannel(p.provider)),
      value: b => bucketValue(b, p.provider, metric),
    }));
  } else if (rankMode === "project") {
    rows = sortedProjects(summary.projects, metric).filter(p => p.detail.totals.conversations || p.detail.totals.totalTokens || p.detail.totals.estimatedUsd).map((p,i) => {
      const id = JSON.stringify([p.machineId, p.projectId]);
      const points = new Map(p.detail.series.map(b => [b.key, metric === "usd" ? b.totalUsd : b.totalTokens]));
      return {
        id, label: p.name, note: p.machineLabel, color: palette(i),
        pricing: !p.detail.coverage?.missingPrices ? undefined : p.detail.coverage.missingPrices === p.detail.coverage.records ? "unknown" : "partial",
        amount: valueOf(p.detail.totals, metric), onClick: () => onSelectProject(id),
        value: b => points.get(b.key) ?? 0,
      };
    });
  } else {
    rows = sorted.byModel.map((m,i) => ({
      id: JSON.stringify([m.provider,m.model]), pricing: m.pricing, label: m.model, note: providerName(m.provider),
      color: palette(i), amount: valueOf(m, metric),
      value: b => m.buckets?.[b.key] ? valueOf(m.buckets[b.key], metric) : 0,
    }));
  }
  const incomplete = rankMode === "model" && sorted.byModel.some(m => !m.buckets);
  const series: ChartSeries[] = incomplete
    ? [{id: "total", label: "合计", color: palette(0), value: b => metric === "usd" ? b.totalUsd : b.totalTokens}]
    : rows;
  const caption = (summary.range === "24h" ? "每小时" : "每日") +
    (metric === "usd" ? "估算费用" : "Token 数") + (incomplete ? " · 旧节点缺少模型分时明细，仅显示合计" : " · 按" + title + "堆叠");
  const missingPrice = metric === "usd" && !!data.coverage?.missingPrices && data.coverage.missingPrices === data.coverage.records;
  return (
    <Card className="@container min-w-0 p-4" data-testid="usage-overview-panel">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2" data-testid="usage-chart-filters">
        <Seg<OverviewRankMode>
          value={rankMode}
          onChange={v => { setRankMode(v); setShowAllRows(false); }}
          options={[{v:"channel",l:"按渠道"},{v:"project",l:"按项目"},{v:"model",l:"按模型"}]}
        />
        {controls}
      </div>
      <div className="grid min-w-0 gap-4 @[660px]:grid-cols-[minmax(0,1fr)_minmax(188px,216px)]">
        <section className="min-w-0">
          <div className="flex flex-wrap items-baseline justify-between gap-1 text-[11px] text-muted-foreground">
            <span>{caption}</span>
            {scanAt && <span title={formatTime(scanAt)}>更新于 {readAgeLabel(scanAt)}</span>}
          </div>
          {missingPrice
            ? <div className="grid h-60 place-items-center text-xs text-muted-foreground">缺少价格，可切换到 Token 数</div>
            : <StackedUsageChart key={rankMode} data={data.series} series={series} metric={metric} label={caption} heightClass="h-[240px] @[660px]:h-[326px]" />}
        </section>
        <section className="min-w-0 border-t pt-3 @[660px]:border-l @[660px]:border-t-0 @[660px]:pl-4 @[660px]:pt-0" data-testid="usage-linked-ranking">
          <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            <h3 className="min-w-0">{title}消耗排行 · {RANGE_LABELS[summary.range]}</h3>
            <strong className="num shrink-0 text-xs text-foreground">{missingPrice ? "未知" : formatUsage(total, metric)}</strong>
          </div>
          <div data-testid={"usage-rank-" + rankMode + "s"}>
            {!rows.length && <p className="py-4 text-xs text-muted-foreground">这段时间还没有用量</p>}
            {(showAllRows ? rows : rows.slice(0, 8)).map((r, i) => {
              const pct = total ? r.amount / total * 100 : 0;
              const unknown = missingPrice || (metric === "usd" && r.pricing === "unknown");
              const partial = metric === "usd" && r.pricing === "partial";
              const Row = r.onClick ? "button" : "div";
              return (
                <Row key={r.id} type={r.onClick ? "button" : undefined} onClick={r.onClick}
                  className={"grid w-full grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-2 rounded-md py-1 text-left text-xs " + (r.onClick ? "hover:bg-accent/60" : "")}
                  title={r.note ? r.label + " · " + r.note : r.label}>
                  <span className="num text-center text-[10px] text-muted-foreground">{i+1}</span>
                  <div className="min-w-0">
                    <div className="mb-1 flex min-w-0 items-center gap-1.5">
                      <span className="size-2 shrink-0 rounded-sm" style={{background:r.color}}/>
                      <span className="truncate font-medium">{r.label}</span>
                      {rankMode !== "channel" && r.note && <span className="max-w-[38%] truncate text-[10px] text-muted-foreground">{r.note}</span>}
                    </div>
                    <div className="h-1 rounded-full bg-secondary">
                      <div className="h-full rounded-full" style={{width: Math.min(100, pct) + "%", background:r.color}}/>
                    </div>
                  </div>
                  <div className="num text-right">
                    <span>{unknown ? "未知" : formatUsage(r.amount, metric)}</span>
                    {partial && <div className="text-[10px] text-muted-foreground">部分计价</div>}
                    {!partial && !unknown && <div className="text-[10px] text-muted-foreground">{pct.toFixed(1)}%</div>}
                  </div>
                </Row>
              );
            })}
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-end gap-1">
            {rows.length > 8 && <Btn size="xs" variant="ghost" onClick={() => setShowAllRows(v => !v)}>
              {showAllRows ? "收起" : "展开全部 " + rows.length + " 项"}
            </Btn>}
            {rankMode === "project" && <Btn size="xs" variant="ghost" onClick={onViewAllProjects}>
              全部项目 ({summary.projects.length}) <ChevronRight size={12} />
            </Btn>}
          </div>
        </section>
      </div>
    </Card>
  );
}

/** Collapsible per-turn ledger and payback section rendered below the overview stage. */
export function UsageLedgerDetails({
  summaries,
  scanAt,
  unmetered,
  meteringWarnings,
  open,
  onToggle,
  openRenewals,
}: {
  summaries: UsageSummaryResponse[];
  scanAt?: string;
  unmetered: { model: string; events: number }[];
  meteringWarnings: string[];
  open: boolean;
  onToggle: (open: boolean) => void;
  openRenewals?: () => void;
}) {
  return (
    <details
      data-testid="usage-details-section"
      className="group rounded-xl hairline bg-card"
      open={open}
      onToggle={(e) => onToggle(e.currentTarget.open)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3.5 py-2.5 text-xs font-medium">
        <ChevronDown size={13} className="text-muted-foreground transition-transform group-open:rotate-180" />
        <span>账本、逐请求明细与订阅回本</span>
        {scanAt && (
          <span className="ml-auto text-[11px] font-normal text-muted-foreground">
            更新于 {readAgeLabel(scanAt)}
          </span>
        )}
      </summary>
      {open && (
        <div className="space-y-3.5 border-t p-3.5">
          {(unmetered.length > 0 || meteringWarnings.length > 0) && (
            <AlertBanner variant="warning" data-testid="unmetered-model-warning">
              <strong className="font-medium">未计量模型告警</strong>
              <span className="ml-2">
                {meteringWarnings[0] ?? unmetered.map((item) => `${item.model} ${item.events} 次`).join("、")}
              </span>
            </AlertBanner>
          )}
          {summaries.map((s) => (
            <UsageLedgerPanels key={s.machine.machineId} data={s} openRenewals={openRenewals} showMachine={summaries.length > 1} />
          ))}
        </div>
      )}
    </details>
  );
}
