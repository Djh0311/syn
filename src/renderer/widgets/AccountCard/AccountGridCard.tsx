import type { ReactNode } from "react";
import { Dot, TruncatedText, cn } from "../../ui";

export interface AccountGridCardRow {
  label: string;
  value: ReactNode;
  valueTitle?: string;
  tone?: "default" | "ok" | "warn" | "danger" | "muted";
  testId?: string;
}

export interface AccountGridCardProps {
  index: number;
  icon?: ReactNode;
  dotColor?: string;
  title: string;
  titleTooltip?: string;
  headerRight?: ReactNode;
  tags?: ReactNode;
  rows?: readonly AccountGridCardRow[];
  extra?: ReactNode;
  note?: ReactNode;
  footerLeft?: ReactNode;
  footerRight?: ReactNode;
  active?: boolean;
  dimmed?: boolean;
  className?: string;
  testId?: string;
}

const ROW_TONE_CLASS: Record<NonNullable<AccountGridCardRow["tone"]>, string> = {
  default: "text-foreground",
  ok: "text-ok font-medium",
  warn: "text-warn font-medium",
  danger: "text-destructive font-medium",
  muted: "text-muted-foreground",
};

/**
 * Unified single-item card for the four standalone account/channel pools,
 * matching the visual rhythm of UsageAccountPools 3-column grid cards.
 */
export function AccountGridCard({
  index,
  icon,
  dotColor,
  title,
  titleTooltip,
  headerRight,
  tags,
  rows,
  extra,
  note,
  footerLeft,
  footerRight,
  active = false,
  dimmed = false,
  className,
  testId,
}: AccountGridCardProps) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex h-full min-w-0 flex-col gap-2 rounded-xl hairline bg-card/90 p-3 text-xs transition-colors hover:border-ring/40",
        active && "border-primary/45",
        dimmed && "opacity-75",
        className,
      )}
    >
      <div className="space-y-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "num shrink-0 rounded px-1.5 py-0.5 text-[10.5px] font-semibold",
              index === 0 ? "bg-primary text-primary-foreground" : "bg-secondary text-muted-foreground",
            )}
          >
            #{index + 1}
          </span>
          {icon && <span className="shrink-0">{icon}</span>}
          {dotColor && <Dot c={dotColor} />}
          <TruncatedText
            as="span"
            text={title}
            title={titleTooltip ?? title}
            className="min-w-0 flex-1 font-medium text-foreground"
          />
          {headerRight && <div className="shrink-0">{headerRight}</div>}
        </div>

        {tags && <div className="flex flex-wrap items-center gap-1.5 text-[11px]">{tags}</div>}
      </div>

      {rows && rows.length > 0 && (
        <div className="space-y-1 py-0.5 text-[11px]">
          {rows.map((row, idx) => (
            <div key={`${row.label}-${idx}`} className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-muted-foreground">{row.label}</span>
              <span
                data-testid={row.testId}
                title={row.valueTitle}
                className={cn("min-w-0 truncate text-right", ROW_TONE_CLASS[row.tone ?? "default"])}
              >
                {row.value}
              </span>
            </div>
          ))}
        </div>
      )}

      {extra}

      {note && <div className="text-[11px] leading-snug text-muted-foreground">{note}</div>}

      {(footerLeft || footerRight) && (
        <div className="mt-auto flex flex-wrap items-center justify-between gap-1.5 border-t pt-1.5">
          <div className="flex flex-wrap items-center gap-1">{footerLeft}</div>
          <div className="flex flex-wrap items-center gap-1">{footerRight}</div>
        </div>
      )}
    </div>
  );
}
