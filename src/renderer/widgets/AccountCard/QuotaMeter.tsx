import { formatResetCountdown } from "../../../shared/format";
import { isWeeklyWindow } from "../../store/quotaDisplay";
import { Bar, formatTime } from "../../ui";
import { isValidResetAt, resetLabel } from "../../store/gatewayLabels";

function barTone(pct: number | null) {
  if (pct === null) return "bg-muted-foreground/40";
  if (pct <= 15) return "bg-destructive";
  if (pct <= 35) return "bg-warn";
  return "bg-ok";
}

export function QuotaMeter({
  label,
  windowId = "",
  pct,
  reset,
  resetExpired,
  observedAt,
  nowMs,
  compact = false,
  compactLabel,
  reserveResetSlot = false,
}: {
  label: string;
  windowId?: string;
  pct: number | null;
  reset?: string | null;
  resetExpired?: boolean;
  observedAt?: string | null;
  nowMs?: number;
  compact?: boolean;
  compactLabel?: string;
  /** @deprecated No longer used; QuotaMeter always displays remaining percentage. */
  showUsed?: boolean;
  /** Keep a fixed-height sub-row in compact grid cells so cards stay strictly aligned vertically and horizontally. */
  reserveResetSlot?: boolean;
}) {
  const validReset = isValidResetAt(reset) ? reset : null;
  const shortReset = validReset ? resetLabel(validReset) : null;
  const parsedReset = validReset && /^\d{4}-\d\d-\d\dT/.test(validReset) ? Date.parse(validReset) : NaN;
  const refNow = nowMs ?? (observedAt ? Date.parse(observedAt) : Date.now());
  const isPastReset = Boolean(
    validReset &&
      (resetExpired ?? (Number.isFinite(parsedReset) && Number.isFinite(refNow) ? parsedReset <= refNow : false)),
  );
  const countdown = validReset && !isPastReset ? formatResetCountdown(validReset) : null;
  const compactResetText =
    shortReset && shortReset !== "未知" && !shortReset.includes("各账号")
      ? isPastReset
        ? `上次重置 ${shortReset} · 待刷新`
        : countdown ?? `重置 ${shortReset}`
      : null;
  const absoluteResetTip =
    shortReset && shortReset !== "未知"
      ? validReset && shortReset !== validReset
        ? `${shortReset}（${validReset}）`
        : shortReset
      : validReset ?? undefined;
  const weeklyMissing = pct === null && isWeeklyWindow(windowId, label);
  const hint = weeklyMissing ? "7 天额度暂不可读" : null;
  const fallbackSubtext = !compactResetText && reserveResetSlot
    ? pct === null ? "暂无读数" : pct >= 100 ? "未消耗" : "\u00A0"
    : null;
  const clampedPct = pct === null ? null : Math.max(0, Math.min(100, pct));
  const valueText = clampedPct === null ? "未读到" : `剩 ${Math.round(clampedPct)}%`;
  if (compact) {
    return (
      <div
        data-testid="quota-meter"
        data-label={label}
        className="min-w-0 space-y-1 text-[11px]"
        title={
          [
            label,
            compactResetText ? (absoluteResetTip ?? compactResetText) : undefined,
            observedAt ? `观测于 ${formatTime(observedAt)}` : undefined,
          ].filter(Boolean).join(" · ")
        }
      >
        <div className="flex h-4 items-center justify-between gap-1.5">
          <span className="truncate text-muted-foreground">{compactLabel ?? label}</span>
          <span className={clampedPct === null ? "num shrink-0 text-muted-foreground" : "num shrink-0 text-right font-medium text-foreground/90"}>
            {valueText}
          </span>
        </div>
        <Bar pct={clampedPct ?? 0} c={barTone(clampedPct)} />
        {(hint || compactResetText || fallbackSubtext) && (
          <div
            className={`h-3.5 truncate text-[10px] leading-[14px] ${
              compactResetText
                ? isPastReset
                  ? "text-warn/85"
                  : "text-muted-foreground/75"
                : "text-muted-foreground/50"
            }`}
            title={compactResetText ? absoluteResetTip : undefined}
          >
            {hint ?? compactResetText ?? fallbackSubtext}
          </div>
        )}
      </div>
    );
  }
  return (
    <div data-testid="quota-meter" data-label={label} className="min-w-0 space-y-1.5 text-xs">
      <div className="flex items-baseline justify-between gap-2">
        <span className="truncate">{label}</span>
        <span className={clampedPct === null ? "num shrink-0 text-muted-foreground" : "num shrink-0"}>{valueText}</span>
      </div>
      {hint && <small className="text-muted-foreground">{hint}</small>}
      {clampedPct !== null && <Bar pct={clampedPct} c={barTone(clampedPct)} />}
      {shortReset && shortReset !== "未知" && (
        <p className={`text-[11px] ${isPastReset ? "text-warn" : "text-muted-foreground"}`} title={absoluteResetTip}>
          {isPastReset ? `上次预计重置 ${shortReset} · 待刷新` : countdown ?? `重置 ${shortReset}`}
        </p>
      )}
    </div>
  );
}
