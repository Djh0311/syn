import {
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Search } from "lucide-react";

export interface SelectOption {
  value: string;
  label: string;
  description?: string;
  group?: string;
  badge?: ReactNode;
  disabled?: boolean;
  searchText?: string;
}

export interface SelectMenuProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: ReactNode;
  selectedValues?: readonly string[];
  footerAction?: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  required?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  emptyText?: string;
  name?: string;
  size?: "xs" | "sm" | "md";
  variant?: "default" | "ghost";
  headerAction?: ReactNode;
  className?: string;
  menuClassName?: string;
  side?: "bottom" | "top" | "auto";
  align?: "start" | "end";
  hideChevron?: boolean;
  title?: string;
}

export function SelectMenu({
  value,
  onChange,
  options,
  placeholder = "请选择",
  ariaLabel,
  disabled,
  required,
  searchable,
  searchPlaceholder = "搜索…",
  emptyText = "没有匹配项",
  name,
  size = "sm",
  variant = "default",
  headerAction,
  selectedValues,
  footerAction,
  className = "",
  menuClassName = "",
  side = "auto",
  align = "start",
  hideChevron = false,
  title,
}: SelectMenuProps) {
  const id = useId(),
    trigger = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null),
    search = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(""),
    [highlight, setHighlight] = useState<string>();
  const [position, setPosition] = useState<CSSProperties>({});
  const selected = options.find((o) => o.value === value);
  const groups = new Map<string, SelectOption[]>();
  const needle = query.trim().toLowerCase();
  for (const option of open ? options : []) {
    if (
      ![option.label, option.value, option.group, option.description, option.searchText].some((s) =>
        s?.toLowerCase().includes(needle),
      )
    )
      continue;
    const group = option.group ?? "";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(option);
  }
  const visible = [...groups.values()].flat(),
    enabled = visible.filter((o) => !o.disabled);
  const active = enabled.find((o) => o.value === highlight) ?? enabled[0];
  const optionIds = new Map(visible.map((o, index) => [o.value, id + "-" + index]));
  function close(restore = true) {
    setOpen(false);
    if (restore) trigger.current?.focus();
  }
  function show() {
    setQuery("");
    setHighlight(value);
    setOpen(true);
  }
  function choose(o: SelectOption) {
    if (o.disabled || trigger.current?.matches(":disabled")) return;
    onChange(o.value);
    if (!selectedValues) close();
  }
  function keys(e: KeyboardEvent) {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Escape" && open) {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.target instanceof HTMLButtonElement && panel.current?.contains(e.target)) return;
    if (!["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
    e.preventDefault();
    if (!open) {
      show();
      return;
    }
    if (e.key === "Enter") {
      if (active) choose(active);
      return;
    }
    if (active)
      setHighlight(
        enabled[(enabled.indexOf(active) + (e.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length].value,
      );
  }
  useLayoutEffect(() => {
    if (!open) return;
    function place() {
      const r = trigger.current!.getBoundingClientRect(),
        gap = 5,
        margin = 8;
      if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) {
        close(false);
        return;
      }
      const below = innerHeight - r.bottom - gap - margin,
        above = r.top - gap - margin;
      const list = panel.current!.querySelector<HTMLElement>('[role="listbox"]')!;
      const desired = Math.min(360, panel.current!.offsetHeight - list.clientHeight + list.scrollHeight);
      const top = side === "top" ? above >= desired || above >= below : below < desired && above > below;
      const maxWidth = Math.max(0, innerWidth - margin * 2),
        limit = Math.min(maxWidth, Math.max(r.width, 448)),
        width = Math.min(limit, Math.max(r.width, panel.current!.offsetWidth));
      const left = Math.max(margin, Math.min(align === "end" ? r.right - width : r.left, innerWidth - margin - width));
      setPosition({
        left,
        top: top ? undefined : r.bottom + gap,
        bottom: top ? innerHeight - r.top + gap : undefined,
        minWidth: Math.min(maxWidth, r.width),
        maxWidth: limit,
        maxHeight: Math.max(0, Math.min(360, top ? above : below)),
      });
    }
    place();
    (search.current ?? panel.current?.querySelector<HTMLElement>('[role="listbox"]'))?.focus();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(trigger.current!);
    observer?.observe(panel.current!);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, align, side]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      const t = e.target as Node;
      if (!panel.current?.contains(t) && !trigger.current?.contains(t)) close(false);
    };
    document.addEventListener("click", outside, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [open]);
  useEffect(() => {
    if (open) panel.current?.querySelector('[data-active="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [open, active?.value]);
  return (
    <>
      {name && (
        <input
          type="hidden"
          name={name}
          value={value}
          disabled={disabled}
          data-required-label={required ? ariaLabel : undefined}
        />
      )}
      <button
        ref={trigger}
        type="button"
        disabled={disabled}
        role="combobox"
        aria-required={required}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? id : undefined}
        aria-label={ariaLabel}
        title={title ?? ([ariaLabel, selected?.label].filter(Boolean).join("：") || undefined)}
        onKeyDown={keys}
        onClick={() => (open ? close() : show())}
        className={`inline-flex min-w-0 items-center rounded-lg text-left hover:bg-accent disabled:opacity-50 ${hideChevron ? "justify-center px-1.5" : "justify-between gap-1.5 px-2"} ${variant === "default" ? "bg-card shadow-[0_1px_1px_rgba(0,0,0,0.03)] dark:shadow-none" : ""} ${{ xs: "h-6 text-[11px]", sm: "h-7 text-xs", md: "h-9 text-sm" }[size]} ${className}`}
      >
        <span
          title={selected?.label}
          className={hideChevron ? "inline-flex items-center justify-center" : "truncate"}
        >
          {selected?.label ?? placeholder}
        </span>
        {!hideChevron && <ChevronDown size={13} className="shrink-0 text-muted-foreground" />}
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            tabIndex={-1}
            onKeyDown={keys}
            style={position}
            className={`fixed z-[100] flex w-max flex-col overflow-hidden rounded-lg border bg-card text-xs text-foreground shadow-xl ${menuClassName}`}
          >
            {(searchable || headerAction) && (
              <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1.5">
                {searchable && (
                  <>
                    <Search size={13} />
                    <input
                      ref={search}
                      aria-label={searchPlaceholder}
                      placeholder={searchPlaceholder}
                      aria-controls={id}
                      aria-activedescendant={active && optionIds.get(active.value)}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value);
                        setHighlight(undefined);
                      }}
                      className="min-w-0 flex-1 bg-transparent px-1 py-1"
                    />
                  </>
                )}
                {headerAction}
              </div>
            )}
            <div
              id={id}
              tabIndex={-1}
              role="listbox"
              aria-multiselectable={selectedValues ? true : undefined}
              aria-label={ariaLabel}
              aria-activedescendant={active && optionIds.get(active.value)}
              className="min-h-0 overflow-auto p-1"
            >
              {[...groups].map(([group, items]) => (
                <Fragment key={group}>
                  {group && <div className="px-2 py-1 text-[10px] text-muted-foreground">{group}</div>}
                  {items.map((o) => (
                    <div
                      role="option"
                      id={optionIds.get(o.value)}
                      key={o.value}
                      data-active={active === o}
                      aria-selected={selectedValues?.includes(o.value) ?? o.value === value}
                      aria-disabled={!!o.disabled}
                      onPointerMove={() => !o.disabled && setHighlight(o.value)}
                      onClick={() => choose(o)}
                      className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 data-[active=true]:bg-accent aria-disabled:cursor-default aria-disabled:opacity-40"
                    >
                      <span className="min-w-0 flex-1 break-words">
                        {o.label}
                        {o.description && <small className="block text-muted-foreground">{o.description}</small>}
                      </span>
                      {o.badge}
                      {(selectedValues?.includes(o.value) ?? o.value === value) && <Check size={13} />}
                    </div>
                  ))}
                </Fragment>
              ))}
              {!visible.length && <p className="p-3 text-muted-foreground">{emptyText}</p>}
            </div>
            {footerAction}
          </div>,
          document.body,
        )}
    </>
  );
}
