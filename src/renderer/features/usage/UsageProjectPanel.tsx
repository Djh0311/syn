import { usageInputSummary } from "../../../shared/usageTokens";
import { ChevronRight, Minimize2 } from "lucide-react";
import type { UsageSummaryResponse, UsageTotals } from "../../../shared/protocol";
import { TruncatedText } from "../../ui/TruncatedText";
import { UsageBlock } from "./UsageOverviewPanel";
import {
  formatUsage,
  MultiChannelBar,
  providerColor,
  rankedUsageChannels,
  sortedProjects,
  valueOf,
  type Metric,
} from "./UsageCharts";
import { Btn, Card, EmptyState, Tag, cn } from "../../ui";

export function UsageProjectPanel({
  projects,
  totalUsage,
  metric,
  selectedKey,
  onSelectKey,
}: {
  projects: UsageSummaryResponse["projects"];
  totalUsage: UsageTotals;
  metric: Metric;
  selectedKey?: string;
  onSelectKey: (key: string | undefined) => void;
}) {
  const ordered = sortedProjects(projects, metric);
  const grandTotal = valueOf(totalUsage, metric);
  const selectedProject = selectedKey
    ? ordered.find((p) => JSON.stringify([p.machineId, p.projectId]) === selectedKey)
    : undefined;

  if (ordered.length === 0) {
    return (
      <div data-testid="usage-slim-projects-summary">
        <EmptyState title="这段时间还没有按项目归集的用量" hint="可以切换更长的时间范围，或在任意项目下发起新对话。" />
      </div>
    );
  }

  return (
    <div data-testid="usage-slim-projects-summary" className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-medium text-foreground">按项目消耗</h3>
          <Tag>{ordered.length} 个项目</Tag>
        </div>
        <span className="text-[11px] text-muted-foreground">点击任意项目卡片展开趋势、模型与日期明细</span>
      </div>

      {/* StackAI-style instant master-detail insight panel */}
      {selectedProject && (() => {
        const selTotal = valueOf(selectedProject.detail.totals, metric);
        const selShare = grandTotal > 0 ? Math.round((selTotal / grandTotal) * 100) : 0;
        const t = selectedProject.detail.totals;
        const { cacheHitPct: hitPct } = usageInputSummary(t, selectedProject.detail.coverage);

        return (
          <Card
            data-testid="project-detail-panel"
            className="overflow-hidden border border-primary/30 p-0"
          >
            <div className="flex flex-wrap items-center gap-2 border-b bg-sidebar/55 px-4 py-3">
              <span className="text-sm font-semibold text-foreground">{selectedProject.name}</span>
              {selectedProject.machineLabel && <Tag>{selectedProject.machineLabel}</Tag>}
              {selectedProject.unassigned && <Tag>未归属项目</Tag>}
              <Tag className="num font-medium">占总用量 {selShare}%</Tag>
              {selectedProject.cwd && (
                <TruncatedText
                  text={selectedProject.cwd}
                  className="hidden min-w-0 max-w-md font-mono text-[11px] text-muted-foreground sm:inline"
                />
              )}
              <Btn size="xs" variant="outline" className="ml-auto" onClick={() => onSelectKey(undefined)}>
                <Minimize2 size={12} />
                收起详情
              </Btn>
            </div>

            <div className="space-y-3.5 p-4">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg hairline bg-secondary/35 px-3 py-2">
                  <span className="text-[11px] text-muted-foreground">估算费用</span>
                  <p className="num mt-0.5 text-base font-semibold">{formatUsage(t.estimatedUsd, "usd")}</p>
                </div>
                <div className="rounded-lg hairline bg-secondary/35 px-3 py-2">
                  <span className="text-[11px] text-muted-foreground">总 Token</span>
                  <p className="num mt-0.5 text-base font-semibold">{formatUsage(t.totalTokens, "tokens")}</p>
                </div>
                <div className="rounded-lg hairline bg-secondary/35 px-3 py-2">
                  <span className="text-[11px] text-muted-foreground">缓存省下 ({hitPct == null ? "命中率未知" : `${hitPct}% 命中`})</span>
                  <p className="num mt-0.5 text-base font-semibold text-ok">{formatUsage(t.cacheSavingsUsd, "usd")}</p>
                </div>
                <div className="rounded-lg hairline bg-secondary/35 px-3 py-2">
                  <span className="text-[11px] text-muted-foreground">对话轮数</span>
                  <p className="num mt-0.5 text-base font-semibold">{t.conversations}</p>
                </div>
              </div>

              <UsageBlock data={selectedProject.detail} metric={metric} />
            </div>
          </Card>
        );
      })()}

      {/* Exa-style crisp multi-column project cards with multi-channel proportional bars */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {ordered.map((p) => {
          const key = JSON.stringify([p.machineId, p.projectId]);
          const val = valueOf(p.detail.totals, metric);
          const sharePct = grandTotal > 0 ? Math.round((val / grandTotal) * 100) : 0;
          const projTotal = val;
          const isSelected = selectedKey === key;
          const channels = rankedUsageChannels(p.detail.providers, metric);

          return (
            <button
              key={key}
              type="button"
              data-testid="usage-project-card"
              aria-expanded={isSelected}
              onClick={() => onSelectKey(isSelected ? undefined : key)}
              className={cn(
                "flex flex-col justify-between gap-3 rounded-xl hairline bg-card p-3.5 text-left transition-all",
                isSelected
                  ? "border-primary/60 ring-2 ring-primary/35"
                  : "hover:border-ring/40 hover:bg-accent/35",
              )}
            >
              {/* Top row: project name + machine tag + total share badge */}
              <div className="flex w-full items-center gap-1.5">
                <TruncatedText text={p.name} className="min-w-0 flex-1 text-[13.5px] font-semibold text-foreground" />
                {p.unassigned && <Tag>未归属</Tag>}
                {p.machineLabel && <Tag className="shrink-0">{p.machineLabel}</Tag>}
                <Tag className={cn("num shrink-0 font-medium", isSelected && "bg-primary text-primary-foreground")}>
                  {sharePct}%
                </Tag>
              </div>

              {/* Middle row: Exa hero number + secondary metrics */}
              <div className="space-y-0.5">
                <div className="num text-2xl font-semibold leading-tight tracking-tight text-foreground">
                  {formatUsage(val, metric)}
                </div>
                <p className="truncate text-[11px] text-muted-foreground">
                  {p.detail.totals.conversations} 次对话
                  {" · "}
                  {metric === "usd"
                    ? formatUsage(p.detail.totals.totalTokens, "tokens")
                    : formatUsage(p.detail.totals.estimatedUsd, "usd")}
                  {p.detail.totals.cacheSavingsUsd > 0 && ` · 缓存省 ${formatUsage(p.detail.totals.cacheSavingsUsd, "usd")}`}
                </p>
              </div>

              {/* Bottom row: Multi-channel colored proportional stacked bar + matching legend */}
              <div className="w-full space-y-2">
                <MultiChannelBar shares={p.detail.providers} metric={metric} heightClass="h-2" />
                <div className="flex items-center gap-2 text-[10.5px] text-muted-foreground">
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">
                    {channels.length > 0 ? (
                      channels.map((c) => {
                        const cPct = projTotal > 0 ? Math.round((valueOf(c, metric) / projTotal) * 100) : 0;
                        return (
                          <span key={c.provider} className="inline-flex items-center gap-1 whitespace-nowrap">
                            <span className="size-1.5 shrink-0 rounded-full" style={{ background: providerColor(c.provider) }} />
                            <span className="text-foreground/85">{c.name}</span>
                            <span className="num">{cPct}%</span>
                          </span>
                        );
                      })
                    ) : (
                      <span>暂无渠道记录</span>
                    )}
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-foreground/80">
                    {isSelected ? "已展开" : "详情"}
                    <ChevronRight size={11} className={cn("transition-transform", isSelected && "rotate-90")} />
                  </span>
                </div>
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
