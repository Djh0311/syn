import { type ReactNode, useId } from "react";
import { cn } from "./primitives";

/** Health tone shared by every chart & stat tile: status colors always ship with a text label next to them. */
export type Tone = "ok" | "warn" | "bad" | "idle";
export const toneText: Record<Tone, string> = {
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-destructive",
  idle: "text-muted-foreground",
};
export const toneBg: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-destructive",
  idle: "bg-muted-foreground/40",
};
export const toneBorder: Record<Tone, string> = {
  ok: "border-ok/30",
  warn: "border-warn/40",
  bad: "border-destructive/40",
  idle: "",
};

const clamp = (n: number) => Math.min(100, Math.max(0, n));
/** Higher is better (availability): ≥99 ok, ≥90 warn, else bad. */
export const availabilityTone = (pct: number | null): Tone =>
  pct == null ? "idle" : pct >= 99 ? "ok" : pct >= 90 ? "warn" : "bad";
/** Higher is worse (usage water level): <70 ok, <90 warn, else bad. */
export const loadTone = (pct: number | null): Tone =>
  pct == null ? "idle" : pct < 70 ? "ok" : pct < 90 ? "warn" : "bad";
/** Days left before an expiry: ≤7 bad, ≤30 warn. */
export const daysTone = (days: number | null): Tone =>
  days == null ? "idle" : days <= 7 ? "bad" : days <= 30 ? "warn" : "ok";

export interface DonutProps {
  pct?: number | null;
  value?: number | null;
  label?: string;
  sub?: ReactNode;
  tone?: Tone;
  size?: number;
  className?: string;
}

/** Ring gauge for a single percentage; the number sits in the middle so the color is never the only signal. */
export function Donut({ pct, value: valueProp, label = "", sub, tone, size = 56, className }: DonutProps) {
  const raw = pct !== undefined ? pct : valueProp ?? null;
  const value = raw == null || !Number.isFinite(raw) ? null : clamp(raw);
  const t = tone ?? availabilityTone(value);
  const r = 15.5;
  const c = 2 * Math.PI * r;
  const shown = value == null ? "—" : `${Math.round(value * 10) / 10}%`;

  const svg = (
    <svg
      role="img"
      aria-label={label ? `${label} ${shown}` : shown}
      data-pct={value ?? ""}
      viewBox="0 0 36 36"
      width={size}
      height={size}
      className="shrink-0 -rotate-90"
    >
      <circle cx="18" cy="18" r={r} fill="none" strokeWidth="3.5" stroke="currentColor" className="text-accent" />
      {value != null && value > 0 && (
        <circle
          data-arc
          cx="18"
          cy="18"
          r={r}
          fill="none"
          strokeWidth="3.5"
          strokeLinecap="round"
          stroke="currentColor"
          className={toneText[t]}
          strokeDasharray={`${(value / 100) * c} ${c}`}
        />
      )}
      <text
        x="18"
        y="18"
        transform="rotate(90 18 18)"
        textAnchor="middle"
        dominantBaseline="central"
        fill="currentColor"
        className="num fill-current text-[7.5px] font-medium text-foreground"
      >
        {shown}
      </text>
    </svg>
  );

  if (!label && !sub) {
    return <div className={cn("inline-flex items-center", className)}>{svg}</div>;
  }

  return (
    <div className={cn("flex items-center gap-2.5", className)}>
      {svg}
      <div className="min-w-0">
        {label && <p className="text-xs font-medium">{label}</p>}
        {sub && <p className="text-[11px] text-muted-foreground">{sub}</p>}
      </div>
    </div>
  );
}

/** Compatibility alias for OpsCharts `DonutGauge`. */
export const DonutGauge = Donut;

/** Horizontal water-level bar with the label left and the value right. */
export function LevelBar({
  label,
  pct,
  tone,
  value,
  title,
}: {
  label: string;
  pct: number | null;
  tone?: Tone;
  value?: ReactNode;
  title?: string;
}) {
  const v = pct == null ? null : clamp(pct);
  const t = tone ?? loadTone(v);
  return (
    <div className="space-y-1" title={title}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className={cn("num", v == null ? "text-muted-foreground" : t === "ok" ? "text-foreground" : toneText[t])}>
          {value ?? (v == null ? "未知" : v.toFixed(v < 10 ? 1 : 0) + "%")}
        </span>
      </div>
      <div
        className="h-1.5 w-full overflow-hidden rounded-full bg-accent"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={v ?? undefined}
      >
        {v != null && <div className={cn("h-full rounded-full", toneBg[t])} style={{ width: `${Math.max(v, 2)}%` }} />}
      </div>
    </div>
  );
}

export interface BarRowProps {
  label: ReactNode;
  value?: ReactNode;
  pct: number | null;
  tone?: Tone;
  barColorClass?: string;
  sub?: ReactNode;
  title?: string;
  className?: string;
}

/** Compact proportional bar row for rankings, channel shares, and summary lists. */
export function BarRow({ label, value, pct, tone = "idle", barColorClass, sub, title, className }: BarRowProps) {
  const v = pct == null || !Number.isFinite(pct) ? null : clamp(pct);
  return (
    <div className={cn("space-y-1", className)} title={title}>
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="min-w-0 truncate text-foreground/90">{label}</span>
        <span className="num shrink-0 text-muted-foreground">{value ?? (v == null ? "—" : `${Math.round(v)}%`)}</span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-accent">
        {v != null && v > 0 && (
          <div
            className={cn("h-full rounded-full transition-[width]", barColorClass ?? toneBg[tone])}
            style={{ width: `${Math.max(v, 2)}%` }}
          />
        )}
      </div>
      {sub && <div className="truncate text-[10.5px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

export interface SparklineProps {
  values: readonly number[];
  width?: number;
  height?: number;
  tone?: Tone;
  label?: string;
  showArea?: boolean;
  className?: string;
}

/** Lightweight inline SVG sparkline for trend visualization with safe empty/flat handling. */
export function Sparkline({
  values,
  width = 120,
  height = 28,
  tone = "ok",
  label = "趋势",
  showArea = true,
  className,
}: SparklineProps) {
  const gradId = useId();
  const clean = values.filter((v) => Number.isFinite(v));
  if (clean.length === 0) {
    return (
      <svg
        role="img"
        aria-label={label}
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        className={cn("shrink-0 text-muted-foreground/40", className)}
      >
        <line x1={0} y1={height - 2} x2={width} y2={height - 2} stroke="currentColor" strokeWidth={1} strokeDasharray="2 2" />
      </svg>
    );
  }

  const pad = 2;
  const innerW = Math.max(1, width - pad * 2);
  const innerH = Math.max(1, height - pad * 2);
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const span = max - min;

  const points =
    clean.length === 1
      ? [
          { x: pad, y: pad + innerH / 2 },
          { x: pad + innerW, y: pad + innerH / 2 },
        ]
      : clean.map((v, idx) => ({
          x: pad + (idx / (clean.length - 1)) * innerW,
          y: span === 0 ? pad + innerH / 2 : pad + innerH - ((v - min) / span) * innerH,
        }));

  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L${points[points.length - 1].x.toFixed(1)},${height} L${points[0].x.toFixed(1)},${height} Z`;

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      className={cn("shrink-0 overflow-visible", tone === "idle" ? "text-foreground/70" : toneText[tone], className)}
    >
      {showArea && (
        <>
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={areaPath} fill={`url(#${gradId})`} />
        </>
      )}
      <path d={linePath} fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** One block per checked item (green / yellow / red / gray); hovering a block names it. */
export function StatusStrip({
  items,
  label,
}: {
  items: { key: string | number; name: string; tone: Tone; state: string }[];
  label: string;
}) {
  return (
    <div role="list" aria-label={label} className="flex flex-wrap gap-[3px]">
      {items.map((i) => (
        <span
          key={i.key}
          role="listitem"
          title={`${i.name} · ${i.state}`}
          aria-label={`${i.name} ${i.state}`}
          data-tone={i.tone}
          className={cn("h-6 w-2.5 rounded-[3px]", toneBg[i.tone])}
        />
      ))}
    </div>
  );
}

/** Countdown to an expiry: the bar shrinks as the date approaches within `span` days. */
export function CountdownBar({
  label,
  days,
  at,
  error,
  span = 90,
}: {
  label: string;
  days: number | null;
  at?: string;
  error?: string | null;
  span?: number;
}) {
  const t = daysTone(days);
  const text = days == null ? error ?? "未知" : days < 0 ? `已过期 ${-days} 天` : `还剩 ${days} 天`;
  return (
    <LevelBar
      label={label}
      pct={days == null ? null : clamp((Math.max(days, 0) / span) * 100)}
      tone={t}
      title={at ? `${label}：${at}` : undefined}
      value={
        <span className={days == null ? "text-warn" : toneText[t] === "text-ok" ? "text-foreground" : toneText[t]}>
          {text}
          {at && <span className="text-muted-foreground"> · {at}</span>}
        </span>
      }
    />
  );
}

/** Big number tile used above lists (安全中心摘要、备份状态…). */
export function StatTile({
  label,
  value,
  sub,
  tone = "idle",
  onClick,
  active,
  icon,
  className,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  tone?: Tone;
  onClick?: () => void;
  active?: boolean;
  icon?: ReactNode;
  className?: string;
}) {
  const body = (
    <>
      <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {icon}
        {label}
      </span>
      <span
        className={cn(
          "num mt-0.5 block text-lg font-semibold leading-6",
          tone === "idle" ? "text-foreground" : toneText[tone],
        )}
      >
        {value}
      </span>
      {sub && <span className="block truncate text-[10.5px] text-muted-foreground">{sub}</span>}
    </>
  );
  const cls = cn(
    "block min-w-0 rounded-lg hairline bg-card px-3 py-2 text-left",
    active && "ring-1 ring-foreground/20",
    className,
  );
  return onClick ? (
    <button
      type="button"
      data-stat={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(cls, "transition-colors hover:bg-accent/60")}
    >
      {body}
    </button>
  ) : (
    <div data-stat={label} className={cls}>
      {body}
    </div>
  );
}
