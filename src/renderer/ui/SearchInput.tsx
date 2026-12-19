import { type KeyboardEventHandler, type Ref, useCallback, useRef } from "react";
import { Search, X } from "lucide-react";
import { cn } from "./primitives";

export interface SearchInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  shortcutHint?: string;
  size?: "xs" | "sm" | "md";
  clearLabel?: string;
  inputRef?: Ref<HTMLInputElement>;
  autoFocus?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "data-testid"?: string;
  onKeyDown?: KeyboardEventHandler<HTMLInputElement>;
}

const SIZE_CLASSES: Record<NonNullable<SearchInputProps["size"]>, string> = {
  xs: "h-6 gap-1.5 px-2 text-[11px]",
  sm: "h-7 gap-1.5 px-2.5 text-xs",
  md: "h-9 gap-2 px-3 text-sm",
};

const ICON_SIZES: Record<NonNullable<SearchInputProps["size"]>, number> = {
  xs: 12,
  sm: 13,
  md: 15,
};

/**
 * Unified 13-in-1 search input with leading search icon, one-click clear button when non-empty,
 * and optional keyboard shortcut hint capsule when empty.
 */
export function SearchInput({
  value,
  onChange,
  placeholder = "搜索…",
  shortcutHint,
  size = "sm",
  clearLabel = "清空搜索",
  inputRef,
  autoFocus,
  disabled = false,
  className,
  "aria-label": ariaLabel,
  "data-testid": dataTestId,
  onKeyDown,
}: SearchInputProps) {
  const localRef = useRef<HTMLInputElement | null>(null);

  const assignRef = useCallback(
    (node: HTMLInputElement | null) => {
      localRef.current = node;
      if (!inputRef) return;
      if (typeof inputRef === "function") {
        inputRef(node);
      } else {
        (inputRef as { current: HTMLInputElement | null }).current = node;
      }
    },
    [inputRef],
  );

  const handleClear = () => {
    if (disabled) return;
    onChange("");
    localRef.current?.focus();
  };

  const hasValue = value.length > 0;
  const iconSize = ICON_SIZES[size];

  return (
    <div
      className={cn(
        "relative flex min-w-0 items-center rounded-lg hairline bg-card/90 text-foreground transition-colors focus-within:border-ring focus-within:ring-1 focus-within:ring-ring/50",
        SIZE_CLASSES[size],
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      <Search size={iconSize} className="shrink-0 text-muted-foreground" aria-hidden="true" />
      <input
        ref={assignRef}
        type="search"
        value={value}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={placeholder}
        aria-label={ariaLabel ?? placeholder}
        data-testid={dataTestId}
        onChange={(e) => onChange(e.currentTarget.value)}
        onKeyDown={onKeyDown}
        className="min-w-0 flex-1 bg-transparent text-foreground outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:hidden"
      />
      {hasValue && !disabled && (
        <button
          type="button"
          aria-label={clearLabel}
          title={clearLabel}
          onClick={handleClear}
          className="grid size-4 shrink-0 place-items-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <X size={size === "md" ? 13 : 11} aria-hidden="true" />
        </button>
      )}
      {!hasValue && shortcutHint && (
        <kbd className="pointer-events-none shrink-0 rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
          {shortcutHint}
        </kbd>
      )}
    </div>
  );
}
