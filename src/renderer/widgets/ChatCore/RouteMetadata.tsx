import type { z } from "zod";
import { normalizeBrandId } from "../../../shared/brandCatalog";
import { formatCompactTokens, formatDuration, formatFooterDateTime, formatTime } from "../../../shared/format";
import type { RouteAttribution, TurnUsageRecord } from "../../../shared/protocol";
import { usdLabel } from "../../store/usageFormat";
export function accessModeLabel(mode?: string | null): string | null {
  if (!mode) return null;
  if (mode === "official-cli") return "官方 CLI 直连";
  if (mode === "lenny-pool") return "Lenny 订阅池";
  if (mode === "gateway") return "账号网关分流";
  return mode;
}

export function routeLabel(route: z.infer<typeof RouteAttribution>) {
  if (/^claude(?:[-_ ]?(?:team|cli))?$/i.test(route.source)) {
    const account = route.account?.trim();
    return account && !/^(?:claude team|claude)$/i.test(account) ? `Claude Team · ${account}` : "Claude Team · 官方直连";
  }
  if (/^devin(?:-cli)?$/i.test(route.source)) {
    if (route.accessMode === "official-cli") {
      const account = route.account?.trim();
      if (account && !/^(?:devin cli|devin)$/i.test(account)) {
        return `Devin · ${account}`;
      }
      const ver = route.cliVersion?.trim();
      return ver ? `Devin（官方 CLI） · v${ver.replace(/^v/i, "")}` : "Devin（官方 CLI）";
    }
    if (route.accessMode === "lenny-pool") {
      const account = route.alias ?? route.account;
      return account ? `Lenny · Devin 订阅池 · ${account}` : "Lenny · Devin 订阅池";
    }
  }
  const canonical = normalizeBrandId(route.source);
  const source = ({codex:"Codex", agy:"AGY", lenny:"聚合渠道"} as Record<string,string>)[canonical] ?? route.source;
  const account = route.alias ?? route.account;
  // An unknown account adds nothing to read; say only what is known.
  return account ? `${source} · ${account}` : source;
}
function compactTokensLabel(u: TurnUsageRecord): string {
  if (u.totalTokens != null) return `${formatCompactTokens(u.totalTokens)} Token`;
  if (u.inputTokens != null && u.outputTokens != null)
    return `${formatCompactTokens(u.inputTokens + u.outputTokens)} Token`;
  if (u.inputTokens != null) return `${formatCompactTokens(u.inputTokens)} Token`;
  if (u.outputTokens != null) return `${formatCompactTokens(u.outputTokens)} Token`;
  return "用量未知";
}

function hasObservedTokens(u?: TurnUsageRecord): boolean {
  if (!u) return false;
  return u.totalTokens != null || u.inputTokens != null || u.outputTokens != null;
}

function tokensDetailTooltip(u?: TurnUsageRecord): string | undefined {
  if (!u || (u.usageStatus === "unknown" && !hasObservedTokens(u))) return undefined;
  const total =
    u.totalTokens ??
    (u.inputTokens != null && u.outputTokens != null ? u.inputTokens + u.outputTokens : undefined);
  const breakdown = [
    u.inputTokens != null ? `输入 ${u.inputTokens.toLocaleString()}` : undefined,
    u.cacheReadTokens != null && u.cacheReadTokens > 0
      ? `缓存命中 ${u.cacheReadTokens.toLocaleString()}`
      : undefined,
    u.outputTokens != null ? `输出 ${u.outputTokens.toLocaleString()}` : undefined,
  ].filter(Boolean);
  if (total != null) {
    return `共 ${total.toLocaleString()} Token${breakdown.length ? `（${breakdown.join(" · ")}）` : ""}`;
  }
  return breakdown.length ? breakdown.join(" · ") : undefined;
}

/** One clean footer line aligned with Copy/Fork: `11/29 03:50 · 19m 37s · 5.4M Token`. Detailed attribution stays in tooltip. */
export function RouteMetadata({
  route,
  usage,
  createdAt,
  durationMs,
  status,
}: {
  route?: z.infer<typeof RouteAttribution>;
  usage?: TurnUsageRecord;
  createdAt?: string;
  durationMs?: number;
  status?: "streaming" | "completed" | "cancelled" | "error";
}) {
  const settled = status !== "streaming";
  const timeText = settled && createdAt ? formatFooterDateTime(createdAt) : "";
  const effectiveDurationMs =
    usage?.durationMs != null && usage.durationMs > 0
      ? usage.durationMs
      : durationMs != null && durationMs > 0
        ? durationMs
        : undefined;
  const durationText = settled && effectiveDurationMs != null ? formatDuration(effectiveDurationMs) : "";
  const tokenText = usage ? compactTokensLabel(usage) : undefined;
  const usageKnown = !!usage && usage.usageStatus !== "unknown" && hasObservedTokens(usage) && tokenText !== "用量未知";
  const priceKnown =
    !!usage && (usage.priceStatus !== undefined ? usage.priceStatus !== "unknown" : (usage.priceKnown ?? usage.estimatedUsd != null));
  const costKnown = usageKnown && priceKnown && usage!.estimatedUsd != null;
  const primary = route && routeLabel(route);
  const cliVer = (route?.cliVersion ?? usage?.cliVersion)?.trim();
  const modeText = accessModeLabel(route?.accessMode ?? usage?.accessMode);
  const decisionTier = route?.decision?.serviceTier && route.decision.serviceTier !== "standard"
    ? `服务档 ${route.decision.serviceTier}`
    : undefined;
  const resolvedModel = route?.resolvedModel?.trim() || undefined;
  const cascadedFrom = route?.cascadedFrom?.trim() || undefined;
  const cascadeReason = route?.cascadeReason?.trim() || undefined;
  const cascadeNote = cascadedFrom
    ? `顺延自 ${cascadedFrom}${cascadeReason ? `（${cascadeReason}）` : ""}`
    : undefined;
  const routeHitSummary = settled && (resolvedModel || cascadeNote)
    ? [resolvedModel, primary].filter(Boolean).join(" · ")
    : undefined;

  const parts = [
    timeText,
    durationText,
    usageKnown && tokenText,
    routeHitSummary,
    settled ? cascadeNote : undefined,
  ].filter(Boolean);
  const tip = [
    settled && createdAt ? formatTime(createdAt) : undefined,
    resolvedModel ? `实际模型 ${resolvedModel}` : undefined,
    primary,
    cascadeNote,
    decisionTier,
    route?.failoverFrom && `已从 ${route.failoverFrom} 自动切换至 ${route.alias ?? route.account ?? route.source}`,
    tokensDetailTooltip(usage),
    costKnown ? `估算 ${usdLabel(usage!.estimatedUsd!)}` : usageKnown ? "单价未知" : undefined,
    route?.why ?? usage?.accountWhy,
    route?.decision?.modelId ? `原生模型 ${route.decision.modelId}` : undefined,
    route?.decision?.snapshotVersion ? `能力快照 ${route.decision.snapshotVersion}` : undefined,
    cliVer ? `CLI 版本 ${cliVer}` : undefined,
    modeText ? `接入方式：${modeText}` : undefined,
    usage && !usageKnown ? "这一轮的用量与费用暂时无法统计" : undefined,
  ].filter(Boolean).join(" · ");
  if (!parts.length) return null;
  return (
    <p
      data-testid="reply-footer-meta"
      data-cascaded-from={cascadedFrom || undefined}
      className="truncate text-xs leading-6 text-muted-foreground tabular-nums"
      title={tip || undefined}
    >
      {parts.join(" · ")}
    </p>
  );
}
