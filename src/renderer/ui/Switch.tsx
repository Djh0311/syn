import { cn } from "./primitives";

export interface SwitchProps {
  /** Controlled state (new unified API). */
  checked?: boolean;
  /** Partial selection is exposed as a mixed checkbox, per ARIA. */
  mixed?: boolean;
  /** Change callback (new unified API). */
  onCheckedChange?: (next: boolean) => void;
  /** Legacy controlled state alias from components/ui.tsx. */
  on?: boolean;
  /** Legacy change callback alias from components/ui.tsx. */
  onChange?: (next: boolean) => void;
  /** Switch dimensions: sm (28x16) or md (36x20). */
  size?: "sm" | "md";
  /** Accessible label & tooltip (non-visible, matching legacy Switch/ZenSwitch). */
  label?: string;
  /** Explicit ARIA label override. */
  "aria-label"?: string;
  title?: string;
  disabled?: boolean;
  /** Set false only when nested inside another interactive control that owns semantics. */
  roleSwitch?: boolean;
  testId?: string;
  "data-testid"?: string;
  id?: string;
  className?: string;
}

/**
 * Unified 6-in-1 toggle switch replacing Switch / ZenSwitch / RowSwitch across the app.
 * Accepts both `{ checked, onCheckedChange }` and legacy `{ on, onChange }` contracts.
 */
export function Switch({
  checked,
  mixed = false,
  onCheckedChange,
  on,
  onChange,
  size = "sm",
  label,
  "aria-label": ariaLabel,
  title,
  disabled = false,
  roleSwitch = true,
  testId,
  "data-testid": dataTestId,
  id,
  className,
}: SwitchProps) {
  const isChecked = Boolean(checked ?? on ?? false);
  const resolvedLabel = ariaLabel ?? label;
  const resolvedTitle = title ?? resolvedLabel;
  const resolvedTestId = dataTestId ?? testId;

  const handleClick = () => {
    if (disabled) return;
    const next = !isChecked;
    onCheckedChange?.(next);
    onChange?.(next);
  };

  return (
    <button
      id={id}
      type="button"
      role={roleSwitch ? mixed ? "checkbox" : "switch" : undefined}
      aria-checked={roleSwitch ? mixed ? "mixed" : isChecked : undefined}
      aria-label={resolvedLabel}
      title={resolvedTitle}
      data-testid={resolvedTestId}
      data-state={mixed ? "mixed" : isChecked ? "checked" : "unchecked"}
      data-size={size}
      disabled={disabled}
      onClick={handleClick}
      className={cn(
        "relative inline-flex shrink-0 items-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45",
        size === "md" ? "h-5 w-9 p-0.5" : "h-4 w-7",
        mixed ? "bg-warn/80" : isChecked ? "bg-ok" : size === "md" ? "bg-muted-foreground/30" : "bg-accent",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "rounded-full transition-all",
          mixed ? "absolute left-1/2 h-0.5 w-3 -translate-x-1/2 bg-background" : size === "md"
            ? cn("size-4 bg-background shadow-xs", isChecked ? "translate-x-4" : "translate-x-0")
            : cn("absolute top-0.5 size-3", isChecked ? "left-3.5 bg-background" : "left-0.5 bg-muted-foreground"),
        )}
      />
    </button>
  );
}
