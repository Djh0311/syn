import { type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode, type RefObject, useEffect, useRef } from "react";
import { Loader2 } from "lucide-react";

export const cn = (...parts: (string | false | null | undefined)[]) => parts.filter(Boolean).join(" ");

export type BtnVariant = "ghost" | "solid" | "outline" | "warn" | "danger" | "danger-solid";
export type BtnSize = "xs" | "sm" | "md";

export type BtnProps = {
  type?: "button" | "submit";
  disabled?: boolean;
  children: ReactNode;
  onClick?: () => void;
  variant?: BtnVariant;
  className?: string;
  size?: BtnSize;
  title?: string;
  /** Shows an inline spinner, sets aria-busy and blocks repeat clicks while an action is in flight. */
  loading?: boolean;
  /** Toggle buttons expose their on/off state so a second press visibly reverses the first. */
  pressed?: boolean;
} & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "disabled" | "children" | "onClick" | "className" | "title">;

const BTN_VARIANTS: Record<BtnVariant, string> = {
  ghost: "text-muted-foreground hover:text-foreground hover:bg-accent/80",
  solid: "bg-primary text-primary-foreground hover:opacity-90 font-medium",
  outline: "bg-card/90 text-foreground shadow-[0_1px_1px_rgba(0,0,0,0.03)] hover:bg-accent/80 dark:shadow-none",
  warn: "bg-warn/12 text-warn hover:bg-warn/20",
  danger: "bg-destructive/10 text-destructive hover:bg-destructive/18",
  "danger-solid": "bg-destructive text-white hover:opacity-90 font-medium",
};

const BTN_SIZES: Record<BtnSize, string> = {
  xs: "h-6 px-2 text-[11px]",
  sm: "h-7 px-2.5 text-xs",
  md: "h-8 px-3 text-xs",
};

export function Btn({
  children,
  onClick,
  disabled,
  variant = "ghost",
  className,
  size = "sm",
  title,
  type = "button",
  loading = false,
  pressed,
  ...rest
}: BtnProps) {
  return (
    <button
      {...rest}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      aria-pressed={pressed}
      aria-label={rest["aria-label"] ?? title}
      title={title}
      onClick={onClick}
      className={cn(
        "inline-flex items-center gap-1.5 rounded-md whitespace-nowrap transition-colors active:scale-[.98]",
        BTN_SIZES[size],
        BTN_VARIANTS[variant],
        pressed && variant === "ghost" && "bg-accent text-foreground",
        className,
      )}
    >
      {loading && <Loader2 aria-hidden className="size-3 animate-spin" />}
      {children}
    </button>
  );
}

/** Standard alias for Btn. */
export const Button = Btn;

/** Closes a popover/menu/tray on Escape or on a pointer press outside every given element. */
export function useDismiss(open: boolean, onClose: () => void, refs: RefObject<HTMLElement | null>[]) {
  const close = useRef(onClose);
  close.current = onClose;
  const refsRef = useRef(refs);
  refsRef.current = refs;

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
      // A modal above this popover owns Escape.
      if (
        document.querySelector('[aria-modal="true"]') &&
        !refsRef.current.some((r) => r.current?.closest('[aria-modal="true"]'))
      ) {
        return;
      }
      e.preventDefault();
      close.current();
    };
    const down = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null;
      if (target && refsRef.current.some((r) => r.current?.contains(target))) return;
      close.current();
    };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", down, true);
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", down, true);
    };
  }, [open]);
}

export function Seg<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: { v: T; l: ReactNode }[];
  onChange: (v: T) => void;
  className?: string;
}) {
  return (
    <div className={cn("inline-flex rounded-lg bg-secondary/90 p-0.5", className)}>
      {options.map((o) => (
        <button
          type="button"
          key={o.v}
          aria-pressed={value === o.v}
          onClick={() => onChange(o.v)}
          className={cn(
            "h-6 shrink-0 whitespace-nowrap rounded-md px-2.5 text-xs transition-all",
            value === o.v ? "bg-card font-medium text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {o.l}
        </button>
      ))}
    </div>
  );
}

export function Dot({ c = "bg-ok", className }: { c?: string; className?: string }) {
  return <span className={cn("inline-block size-1.5 shrink-0 rounded-full", c, className)} />;
}

export function Tag({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 [white-space:nowrap] rounded-md bg-secondary/85 px-1.5 py-0.5 text-[10.5px] text-muted-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Card({
  children,
  className,
  ...props
}: { children: ReactNode; className?: string } & HTMLAttributes<HTMLDivElement>) {
  return (
    <div {...props} className={cn("rounded-xl bg-card shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:shadow-none", className)}>
      {children}
    </div>
  );
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h3 className="text-[13px] font-medium text-foreground">{children}</h3>
      {right}
    </div>
  );
}

export function Bar({ pct, c = "bg-foreground/70" }: { pct: number; c?: string }) {
  return (
    <div className="h-1 w-full overflow-hidden rounded-full bg-accent">
      <div className={cn("h-full rounded-full", c)} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** Calm, self-explaining empty state: what this area is for and the one thing to do next. */
export function EmptyState({
  icon,
  title,
  hint,
  action,
  className,
}: {
  icon?: ReactNode;
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex flex-col items-center gap-2 px-6 py-10 text-center", className)}>
      {icon && <div className="text-muted-foreground">{icon}</div>}
      <p className="text-sm text-foreground/90">{title}</p>
      {hint && <p className="max-w-sm text-xs leading-5 text-muted-foreground">{hint}</p>}
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}
