import type { ReactNode } from "react";
import { ArrowUpRight, Check } from "lucide-react";
import { formatRelativeTime, formatTime } from "../../../../shared/format";
import type { UnifiedInboxItem } from "../../../store/unifiedInbox";
import { AlertBanner } from "../../../ui/AlertBanner";
import { Tag, cn } from "../../../ui";
import {
  humanizeAlertText,
  requiresInboxDecision,
  resolveInboxDestination,
  severityColor,
  severityLabel,
  type InboxDestinationInfo,
} from "./inboxHelpers";

export function stripInlineMarkdown(raw: string): string {
  if (!raw) return "";
  return raw
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1")
    .replace(/\*\*\s*([\s\S]*?)\s*\*\*/g, "$1")
    .replace(/__\s*([\s\S]*?)\s*__/g, "$1")
    .replace(/~~\s*([\s\S]*?)\s*~~/g, "$1")
    .replace(/`+([^`]+)`+/g, "$1")
    .replace(/(?:^|\s)\*([^*\n]+)\*(?=\s|$)/g, " $1")
    .replace(/\*{2,}/g, "")
    .replace(/`/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export function normalizeInboxDestLabel(label: string): string {
  return label === "前往设备与自动化" ? "前往设备" : label;
}

export function DetailFrame({
  item,
  now,
  error,
  onJump,
  children,
}: {
  item: UnifiedInboxItem;
  now: number;
  error?: string;
  onJump?: (dest: InboxDestinationInfo) => void;
  children: ReactNode;
}) {
  const titleText = stripInlineMarkdown(humanizeAlertText(item.title));
  const summaryText = item.summary ? stripInlineMarkdown(humanizeAlertText(item.summary)) : "";
  const showSummary = Boolean(summaryText.trim()) && summaryText.trim() !== titleText.trim();
  const rawDest = resolveInboxDestination(item);
  const dest: InboxDestinationInfo = { ...rawDest, label: normalizeInboxDestLabel(rawDest.label) };

  return (
    <article className="mx-auto flex w-full max-w-[740px] flex-col gap-4" data-inbox-detail-kind={item.sourceKind}>
      <header className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Tag>{item.sourceLabel}</Tag>
            <Tag
              className={
                item.severity === "critical"
                  ? "border border-destructive/35 bg-destructive/10 text-destructive"
                  : item.severity === "warn"
                    ? "border border-warn/35 bg-warn/10 text-warn"
                    : ""
              }
            >
              {severityLabel[item.severity]}
            </Tag>
            {item.nodeLabel && <Tag>{item.nodeLabel}</Tag>}
            {item.offline && (
              <Tag data-testid="todo-offline-badge" className="border border-warn/35 bg-warn/10 text-warn">
                节点离线 · 保态展示
              </Tag>
            )}
            {item.timestamp != null && (
              <time
                className="num ml-1 text-[11px] text-muted-foreground"
                title={formatTime(item.timestamp, "—", new Date(now))}
              >
                {formatRelativeTime(item.timestamp, { now })}
              </time>
            )}
          </div>
          {onJump && (
            <button
              type="button"
              data-testid="inbox-origin-link-btn"
              onClick={() => onJump(dest)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
            >
              <span>{dest.label}</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          )}
        </div>
        <h2 className="break-words text-[18px] font-semibold leading-snug tracking-tight text-foreground">
          {titleText}
        </h2>
        {showSummary && (
          <div className="rounded-xl hairline bg-card px-4 py-3">
            <div className="mb-1 text-[11px] font-medium text-muted-foreground">背景与依据</div>
            <p className="whitespace-pre-wrap break-words text-[13px] leading-6 text-foreground/90">{summaryText}</p>
          </div>
        )}
      </header>
      {error && (
        <AlertBanner variant="error" compact>
          {error}
        </AlertBanner>
      )}
      {children}
    </article>
  );
}

export function QueueRow({
  item,
  now,
  selected,
  select,
  onQuickAck,
}: {
  item: UnifiedInboxItem;
  now: number;
  selected: boolean;
  select: () => void;
  onQuickAck?: () => void;
}) {
  const titleText = stripInlineMarkdown(humanizeAlertText(item.title));
  const summaryText = item.summary ? stripInlineMarkdown(humanizeAlertText(item.summary)) : "";
  const showSummary = Boolean(summaryText.trim()) && summaryText.trim() !== titleText.trim();
  const subtitle = showSummary ? summaryText : item.nodeLabel ?? "";
  const canQuickAck = Boolean(onQuickAck) && !requiresInboxDecision(item);

  return (
    <div
      role="option"
      aria-selected={selected}
      data-inbox-row={item.id}
      data-source-kind={item.sourceKind}
      onClick={select}
      className={cn(
        "group relative mx-2 my-0.5 flex min-h-[54px] cursor-pointer items-start gap-2 rounded-lg px-2.5 py-2 transition-colors select-none",
        selected
          ? "bg-card shadow-xs ring-1 ring-border-strong"
          : "hover:bg-accent/55 focus-within:bg-accent/55",
      )}
    >
      <div className="flex w-2 shrink-0 justify-center pt-1.5">
        {(item.severity === "critical" || item.severity === "warn") && (
          <span className={cn("size-1.5 rounded-full", severityColor[item.severity])} aria-hidden="true" />
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-2">
          <span
            title={titleText}
            className={cn(
              "min-w-0 flex-1 truncate text-[12.5px] leading-snug text-foreground",
              selected ? "font-semibold" : "font-medium",
            )}
          >
            {titleText}
          </span>
          <div className="relative flex h-5 min-w-[44px] shrink-0 items-center justify-end">
            {item.timestamp != null && (
              <span
                className={cn(
                  "num whitespace-nowrap text-[10.5px] text-muted-foreground transition-opacity",
                  canQuickAck && "group-hover:opacity-0 group-focus-within:opacity-0",
                )}
              >
                {formatRelativeTime(item.timestamp, { now, style: "short" })}
              </span>
            )}
            {canQuickAck && (
              <button
                type="button"
                data-testid="inbox-quick-ack-btn"
                data-quick-ack-item={item.id}
                title="知道了 (E)"
                aria-label="标为知道了"
                onClick={(e) => {
                  e.stopPropagation();
                  onQuickAck?.();
                }}
                className="pointer-events-none absolute right-0 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md border border-border-strong bg-card text-muted-foreground opacity-0 shadow-2xs transition-all hover:border-primary hover:bg-primary hover:text-primary-foreground group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
              >
                <Check size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        <div className="flex min-w-0 items-center gap-1.5">
          <Tag
            className={cn(
              "shrink-0 px-1.5 py-0.5 text-[10px]",
              item.severity === "critical"
                ? "bg-destructive/12 text-destructive"
                : item.severity === "warn"
                  ? "bg-warn/12 text-warn"
                  : "",
            )}
          >
            {item.sourceLabel}
          </Tag>
          {item.offline && (
            <Tag className="shrink-0 px-1 py-0.5 text-[10px] text-warn">离线</Tag>
          )}
          {subtitle && (
            <span title={subtitle} className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground">
              {subtitle}
            </span>
          )}
        </div>
      </div>
    </div>
  );
}
