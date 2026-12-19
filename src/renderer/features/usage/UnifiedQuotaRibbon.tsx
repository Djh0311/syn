import { memo, useMemo, type ReactNode } from "react";
import { GripVertical, KeyRound, LayoutGrid, RotateCcw, ShieldAlert } from "lucide-react";
import { getBrandShortLabel, normalizeBrandId } from "../../../shared/brandCatalog";
import type { QuotaSource } from "../../../shared/protocol";
import { buildChannelRank } from "../../store/accountDisplay";
import { AlertBanner } from "../../ui/AlertBanner";
import { ProviderBrandIcon } from "../../widgets/BrandIcons";
import { readAgeLabel, stateLabel } from "../../store/gatewayLabels";
import {
  displayQuotaWindows,
  formatRemainingPctText,
  isWeeklyWindow,
  quotaSummary,
  tierWeightingNote,
} from "../../store/quotaDisplay";
import { TruncatedText } from "../../ui/TruncatedText";
import {
  compactQuotaWindowLabel,
  LOVABLE_VENDOR_ORDER,
  normalizeUsageVendorOrder,
  PURE_LABOR_CHANNEL_ID,
  resolveRawPrimaryRemainingPct,
  type ApiKeyChannelCounts,
} from "./usageHelpers";
import { saveVisibleVendorOrder } from "./vendorOrder";
import { AppleSortable, Bar, Card, Dot, Tag, cn, formatTime } from "../../ui";

export type WorkbenchChannelId = "overview" | "all-accounts" | "opencode" | "apikey" | "pure-labor" | string;

const directLabels: Record<string, string> = {
  opencode: "OpenCode",
  omp: "OMP",
  apikey: "纯 API Key",
  "pure-labor": "纯苦力池",
};
type VendorTile = { canonical: string; source?: QuotaSource };

function healthDot(health: string, stale?: boolean) {
  if (stale && health === "unknown") return "bg-warn";
  if (health === "ok" || health === "ready") return "bg-ok";
  if (health === "partial" || health === "attention" || health === "cooldown") return "bg-warn";
  if (health === "exhausted" || health === "needsLogin" || health === "lapsed") return "bg-destructive";
  return "bg-muted-foreground/50";
}

function barColor(pct: number | null, stale?: boolean, health?: string) {
  if (stale || health === "partial") return "bg-warn";
  if (pct === null) return "bg-muted-foreground/35";
  if (pct <= 15) return "bg-destructive";
  if (pct <= 35) return "bg-warn";
  return "bg-ok";
}

export const UnifiedQuotaRibbon = memo(function UnifiedQuotaRibbon({
  sources,
  activeChannel,
  generatedAt,
  stale,
  quotaErrors,
  busy,
  hasQuotaPayload,
  channelOrder,
  onChannelOrderChange,
  hiddenChannels,
  apiKeyCounts,
  toolbarExtra,
  onSelectChannel,
}: {
  sources: QuotaSource[];
  activeChannel: WorkbenchChannelId;
  generatedAt?: string;
  stale: boolean;
  quotaErrors: string[];
  busy: boolean;
  hasQuotaPayload: boolean;
  channelOrder?: readonly string[];
  onChannelOrderChange?: (order: string[]) => void;
  hiddenChannels?: ReadonlySet<string>;
  apiKeyCounts?: ApiKeyChannelCounts;
  toolbarExtra?: ReactNode;
  onSelectChannel: (channel: WorkbenchChannelId) => void;
}) {
  const topAge = readAgeLabel(generatedAt);

  const effectiveChannelOrder = useMemo(
    () => normalizeUsageVendorOrder(channelOrder ?? [], LOVABLE_VENDOR_ORDER),
    [channelOrder],
  );

  const orderedVendors = useMemo(() => {
    const byId = new Map<string, QuotaSource>();
    for (const s of sources) {
      const canonical = normalizeBrandId(s.id);
      if (!byId.has(canonical)) byId.set(canonical, s);
    }
    const rank = buildChannelRank(effectiveChannelOrder);
    const items: Array<{ canonical: string; source?: QuotaSource }> = [];
    const seen = new Set<string>();

    for (const id of LOVABLE_VENDOR_ORDER) {
      seen.add(id);
      if (hiddenChannels?.has(id)) continue;
      items.push({ canonical: id, source: byId.get(id) });
    }
    for (const [canonical, source] of byId.entries()) {
      if (seen.has(canonical) || ["overview", "all-accounts", "unknown"].includes(canonical)) continue;
      if (hiddenChannels?.has(canonical)) continue;
      seen.add(canonical);
      items.push({ canonical, source });
    }
    return items.sort((a, b) => rank(a.canonical) - rank(b.canonical));
  }, [sources, effectiveChannelOrder, hiddenChannels]);

  return (
    <Card data-testid="usage-slim-quota-top" className="p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-xs font-medium text-foreground">AI 厂商工作台</h2>
          <Tag>{orderedVendors.length} 家厂商</Tag>
          {generatedAt && topAge && (
            <span className="text-[11px] text-muted-foreground" title={formatTime(generatedAt)}>
              更新于 {topAge}
            </span>
          )}
          {stale && <Tag className="text-warn">读数较旧</Tag>}
          {!hasQuotaPayload && busy && orderedVendors.every((v) => !v.source) && (
            <span className="text-[11px] text-muted-foreground">正在读取各订阅池额度…</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onChannelOrderChange && (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <GripVertical size={12} aria-hidden />拖动厂商排序
            </span>
          )}
          {onChannelOrderChange && Boolean(channelOrder?.length) && (
            <button type="button" className="inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
              onClick={() => onChannelOrderChange([])} title="恢复厂商默认顺序" data-testid="vendor-order-reset">
              <RotateCcw size={11} aria-hidden />恢复默认
            </button>
          )}
          {toolbarExtra}
        </div>
      </div>

      {quotaErrors.map((qe) => (
        <AlertBanner variant="warning" key={qe} className="mb-2 px-2.5 py-1.5">
          额度读取失败：{qe}
        </AlertBanner>
      ))}

      <nav aria-label="AI 厂商切换条" data-testid="unified-quota-ribbon">
        <AppleSortable<VendorTile>
          layout="grid"
          items={[{ canonical: "overview" }, ...orderedVendors]}
          getId={(v) => v.canonical}
          isItemLocked={(id) => id === "overview"}
          disabled={!onChannelOrderChange}
          dragHandleOnly
          activationDistance={6}
          className="grid-cols-2 gap-1.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 2xl:grid-cols-12"
          itemClassName="relative min-w-0"
          onReorder={(ids) => onChannelOrderChange?.(saveVisibleVendorOrder(effectiveChannelOrder, ids))}
          renderItem={({ canonical, source: s }, { handleProps, setActivatorNodeRef }) => {
            if (canonical === "overview") return (
              <button
                type="button"
                data-testid="ribbon-chip-overview"
                aria-pressed={activeChannel === "overview"}
                onClick={() => onSelectChannel("overview")}
                className={cn(
                  "flex h-full w-full min-w-0 flex-col justify-between gap-1 rounded-xl hairline px-2.5 py-2 text-left text-xs transition-colors",
                  activeChannel === "overview"
                    ? "border-primary/60 bg-accent ring-1 ring-primary/25"
                    : "bg-secondary/45 hover:border-ring/35 hover:bg-accent/65",
                )}
              >
                <div className="flex items-center gap-1.5">
                  <LayoutGrid size={13} className="shrink-0 text-foreground" aria-hidden />
                  <span className="truncate font-medium text-foreground">全部号池</span>
                </div>
                <div className="flex items-baseline justify-between gap-1">
                  <span className="num text-[13px] font-semibold leading-none text-foreground">
                    {sources.length > 0 ? `${sources.length} 池` : "全局"}
                  </span>
                  <span className="truncate text-[10px] text-muted-foreground">全部账号</span>
                </div>
                <Bar pct={100} c="bg-foreground/75" />
              </button>
            );
            const active = activeChannel === canonical;
            const direct = Object.hasOwn(directLabels, canonical);
            const name = direct ? directLabels[canonical] : s?.kind === "claude" ? "Claude" : s?.name || getBrandShortLabel(canonical);
            const isKey = canonical === "apikey";
            const isPureLabor = canonical === PURE_LABOR_CHANNEL_ID;
            const grip = onChannelOrderChange && (
              <button type="button" ref={setActivatorNodeRef} {...handleProps}
                data-testid={`vendor-handle-${canonical}`}
                aria-label={`拖动排序 ${name}`} title="拖动排序，或按空格键后用方向键移动"
                className="absolute right-0.5 top-0.5 z-10 flex size-6 touch-none cursor-grab items-center justify-center rounded-md text-muted-foreground/70 hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary active:cursor-grabbing">
                <GripVertical size={13} aria-hidden />
              </button>
            );
            const cardClass = cn(
              "flex h-full w-full min-w-0 flex-col justify-between gap-1 rounded-xl hairline px-2.5 py-2 text-left text-xs transition-colors",
              isPureLabor
                ? active
                  ? "border-warn/35 bg-warn/15 ring-1 ring-warn/45"
                  : "border-warn/35 bg-warn/5 hover:border-warn/55 hover:bg-warn/10"
                : active
                  ? "border-primary/60 bg-accent ring-1 ring-primary/25"
                  : "bg-secondary/45 hover:border-ring/35 hover:bg-accent/65",
              onChannelOrderChange && "cursor-grab active:cursor-grabbing",
            );
            const pointer = { onPointerDown: handleProps.onPointerDown } as import("react").ButtonHTMLAttributes<HTMLButtonElement>;
            if (direct) {
              const directStats = isPureLabor ? apiKeyCounts?.pure_labor : isKey ? apiKeyCounts?.standard : undefined;
              const directHeadline = isPureLabor
                ? directStats
                  ? `${directStats.usable}/${directStats.total} 可用`
                  : "高危轮换池"
                : isKey
                  ? directStats
                    ? `${directStats.usable}/${directStats.total} 可用`
                    : "通用渠道"
                  : "独立直连";
              const directSub = isPureLabor
                ? "外部高危"
                : isKey
                  ? directStats
                    ? "常规自有"
                    : "多厂商"
                  : "ACP";
              const directBarPct = directStats
                ? directStats.total > 0
                  ? Math.max(0, Math.min(100, (directStats.usable / directStats.total) * 100))
                  : 0
                : 100;
              const directBarTone = isPureLabor
                ? !directStats
                  ? "bg-warn/70"
                  : directStats.total === 0
                    ? "bg-muted-foreground/35"
                    : directStats.usable === 0
                      ? "bg-destructive"
                      : "bg-warn"
                : !directStats
                  ? "bg-foreground/55"
                  : directStats.total === 0
                    ? "bg-muted-foreground/35"
                    : directStats.usable === 0
                      ? "bg-destructive"
                      : "bg-foreground/55";
              return (
                <>
                  {grip}
                  <button type="button" {...pointer} data-testid={`ribbon-chip-${canonical}`} data-source={canonical}
                    aria-pressed={active} onClick={() => onSelectChannel(canonical)} className={cardClass}
                    title={
                      isPureLabor
                        ? "管理纯苦力池（外部高危中转 / 轮换池） · 统计口径：已启用且密钥/模型配置就绪的渠道数（不含运行时瞬时限流冷却）"
                        : isKey
                          ? "管理常规自有纯 API Key 多渠道与模型 · 统计口径：已启用且密钥/模型配置就绪的渠道数（不含运行时瞬时限流冷却）"
                          : `管理 ${name} 官方 ACP 独立直连`
                    }>
                    <div className="flex min-w-0 items-center gap-1.5 pr-3">
                      {isPureLabor ? (
                        <ShieldAlert size={13} className="shrink-0 text-warn" aria-hidden />
                      ) : isKey ? (
                        <KeyRound size={13} className="shrink-0" />
                      ) : (
                        <ProviderBrandIcon id={canonical} className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate font-medium text-foreground">{name}</span>
                    </div>
                    <div className="flex items-baseline justify-between gap-1">
                      <span className={cn("text-[12px] font-semibold leading-none text-foreground", directStats && "num")}>
                        {directHeadline}
                      </span>
                      <span className={cn("text-[10px]", isPureLabor ? "font-medium text-warn" : "text-muted-foreground")}>
                        {directSub}
                      </span>
                    </div>
                    <Bar pct={directBarPct} c={directBarTone} />
                  </button>
                </>
              );
            }
            const pct7d = s ? resolveRawPrimaryRemainingPct(s) : null;
            const headlinePctText = formatRemainingPctText(pct7d, { exhausted: s?.health === "exhausted" });
            const sAge = s ? readAgeLabel(s.readAt) : null;
            const weighting = s ? tierWeightingNote(s) : null;
            const orderedPools = s
              ? displayQuotaWindows(
                  s.id,
                  s.summaryWindows ?? quotaSummary(s.id, s.pools).summaryWindows,
                  s.pools,
                )
              : [];
            const shortMetric = orderedPools.find((w) => !isWeeklyWindow(w.id, w.label)) ?? orderedPools[0];
            const subMetric =
              (canonical !== "agy" && pct7d !== null && pct7d > 0 && shortMetric?.leftPct === 0
                ? orderedPools.find((w) => isWeeklyWindow(w.id, w.label) && (w.leftPct ?? 0) > 0)
                : undefined) ?? shortMetric;
            const statusLabel = !s
              ? "未配置"
              : s.stale
                ? sAge
                  ? `读于 ${sAge}`
                  : "读数较旧"
                : s.health !== "ok"
                  ? stateLabel(s.health)
                  : sAge && sAge !== topAge
                    ? `读于 ${sAge}`
                    : stateLabel(s.health);

            return (
              <>
                {grip}
                <button
                  {...pointer}
                  type="button"
                  data-testid="usage-slim-quota-item"
                  data-source={canonical}
                  aria-pressed={active}
                  onClick={() => onSelectChannel(canonical)}
                  title={
                    weighting
                      ? `点击进入 ${name} 号池管理 · ${weighting.label}（${weighting.title}）`
                      : `点击进入 ${name} 号池与模型管理`
                  }
                  className={cardClass}
                >
                  <div className="flex min-w-0 items-center gap-1.5 pr-3">
                    <ProviderBrandIcon id={canonical} className="size-3.5 shrink-0" />
                    <TruncatedText
                      text={name}
                      className={cn(
                        "font-medium text-foreground",
                        "min-w-0 truncate",
                      )}
                    />
                    <Dot c={s ? healthDot(s.health, s.stale) : "bg-muted-foreground/40"} className="ml-auto shrink-0" />
                  </div>

                  <div className="flex items-baseline justify-between gap-1">
                    <span className="num text-[14px] font-semibold leading-none tracking-tight text-foreground">
                      {headlinePctText ?? "—"}
                    </span>
                    <span className={cn("truncate text-[10px]", s?.stale ? "text-warn" : "text-muted-foreground")}>
                      {statusLabel}
                    </span>
                  </div>

                  <Bar
                    pct={pct7d === null ? 0 : Math.max(0, Math.min(100, pct7d))}
                    c={s ? barColor(pct7d, s.stale, s.health) : "bg-muted-foreground/25"}
                  />

                  {subMetric && (
                    <div className="flex items-center justify-between gap-1 text-[10px] text-muted-foreground">
                      <span className="truncate">
                        {compactQuotaWindowLabel(subMetric.label)}{" "}
                        <span className="num text-foreground/85">
                          {subMetric.leftPct === null ? "未读到" : formatRemainingPctText(subMetric.leftPct)}
                        </span>
                      </span>
                      {s && s.accounts.length > 1 && <span className="num shrink-0">{s.accounts.length} 号</span>}
                    </div>
                  )}
                </button>
              </>
            );
          }}
        />
      </nav>
    </Card>
  );
});
