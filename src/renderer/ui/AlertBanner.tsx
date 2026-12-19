import { createElement, isValidElement, type ReactNode, useState } from "react";
import { AlertCircle, AlertTriangle, Info, X } from "lucide-react";
import { cn } from "./primitives";

export type AlertBannerVariant = "error" | "warning" | "info";

export interface AlertBannerProps {
  variant?: AlertBannerVariant;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  /**
   * Whether the banner renders a dismiss `×` button. Defaults to `true` across the app;
   * pass `false` only for critical blocking safety locks.
   */
  dismissible?: boolean;
  /** Semantic ARIA role override. Defaults to "alert" for error and "status" for warning/info. */
  role?: "alert" | "status" | "note";
  as?: "div" | "p" | "section" | "main";
  compact?: boolean;
  bare?: boolean;
  showIcon?: boolean;
  className?: string;
  "data-testid"?: string;
  "data-entry-error"?: boolean;
  "data-sync-state"?: string;
  "data-transcript-item-id"?: string;
}

const VARIANT_CLASSES: Record<AlertBannerVariant, string> = {
  error:
    "border-destructive/30 bg-destructive/10 text-destructive dark:border-destructive/40 dark:bg-destructive/15",
  warning:
    "border-warn/35 bg-warn/10 text-warn dark:border-warn/40 dark:bg-warn/15",
  info:
    "border-border bg-secondary/60 text-foreground/85 dark:bg-secondary/45",
};

function VariantIcon({ variant }: { variant: AlertBannerVariant }) {
  if (variant === "error") return <AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />;
  if (variant === "warning") return <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />;
  return <Info size={14} className="mt-0.5 shrink-0" aria-hidden="true" />;
}

function extractTextSignature(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractTextSignature).join("|");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractTextSignature(node.props.children);
  }
  return "";
}

/**
 * Shared accessible alert/status banner primitive.
 * Always dismissible by default (`dismissible !== false`): invokes `onDismiss` when supplied,
 * or manages internal dismissed state that resets automatically when `variant`, `title`, or text changes.
 */
export function AlertBanner({
  variant = "info",
  title,
  children,
  action,
  onDismiss,
  dismissLabel = "关闭提示",
  dismissible = true,
  role,
  as = "div",
  compact = false,
  bare = false,
  showIcon = false,
  className,
  "data-testid": dataTestId,
  "data-entry-error": dataEntryError,
  "data-sync-state": dataSyncState,
  "data-transcript-item-id": dataTranscriptItemId,
}: AlertBannerProps) {
  const contentSignature = `${variant}::${extractTextSignature(title)}::${extractTextSignature(children)}`;
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(null);

  const canDismiss = dismissible !== false;
  if (canDismiss && !onDismiss && dismissedSignature === contentSignature) {
    return null;
  }

  const resolvedRole = role ?? (variant === "error" ? "alert" : "status");
  const handleDismiss = () => {
    if (onDismiss) {
      onDismiss();
    } else {
      setDismissedSignature(contentSignature);
    }
  };

  return createElement(
    as,
    {
      role: resolvedRole,
      ...(dataTestId ? { "data-testid": dataTestId } : {}),
      ...(dataEntryError ? { "data-entry-error": "" } : {}),
      ...(dataSyncState ? { "data-sync-state": dataSyncState } : {}),
      ...(dataTranscriptItemId ? { "data-transcript-item-id": dataTranscriptItemId } : {}),
      className: bare
        ? (action || canDismiss ? cn("flex items-start gap-2", className) : className)
        : cn(
            "flex items-start gap-2 rounded-lg border text-xs leading-5",
            compact ? "px-2.5 py-1.5" : "px-3 py-2",
            VARIANT_CLASSES[variant],
            className,
          ),
    },
    showIcon && !bare ? <VariantIcon variant={variant} /> : null,
    <span className="min-w-0 flex-1">
      {title && <strong className="mr-1.5 font-medium">{title}</strong>}
      {children}
    </span>,
    (action || canDismiss) && (
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {action}
        {canDismiss && (
          <button
            type="button"
            data-testid="alert-banner-dismiss"
            aria-label={dismissLabel}
            title={dismissLabel}
            onClick={handleDismiss}
            className="grid size-5 place-items-center rounded opacity-75 transition-opacity hover:bg-background/40 hover:opacity-100"
          >
            <X size={12} aria-hidden="true" />
          </button>
        )}
      </span>
    ),
  );
}
