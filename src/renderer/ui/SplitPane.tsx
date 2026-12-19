import {
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { cn } from "./primitives";

function clampPx(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function readStoredWidth(storageKey: string, initial: number, min: number, max: number): number {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved?.trim() && Number.isFinite(Number(saved))) {
      return clampPx(Number(saved), min, max);
    }
  } catch {
    /* Storage may be unavailable. */
  }
  return clampPx(initial, min, max);
}

function writeStoredWidth(storageKey: string, value: number): void {
  try {
    localStorage.setItem(storageKey, String(value));
  } catch {
    /* Optional persistence. */
  }
}

export function useResizableWidth(storageKey: string, defaultPx: number, minPx: number, maxPx: number, availablePx = maxPx) {
  const [preferred, setWidth] = useState(() => readStoredWidth(storageKey, defaultPx, minPx, maxPx));
  const current = useRef(preferred);
  const limit = clampPx(Math.floor(availablePx), minPx, maxPx);
  // Shrinking a window only constrains the rendered size. It is not a new width preference.
  const width = Math.min(preferred, limit);

  return {
    width,
    minPx,
    maxPx: limit,
    resize(px: number) {
      const next = clampPx(px, minPx, limit);
      if (next === width && preferred > limit && current.current === preferred) return;
      current.current = next;
      setWidth(next);
    },
    persist() {
      writeStoredWidth(storageKey, current.current);
    },
  };
}

export function ResizableHandle({
  sizing,
  edge,
  label,
  controls,
}: {
  sizing: ReturnType<typeof useResizableWidth>;
  edge: "left" | "right";
  label: string;
  controls: string;
}) {
  const drag = useRef<{ id: number; x: number; width: number; moved: boolean; persist: () => void } | null>(null);
  const direction = edge === "right" ? 1 : -1;
  const actualWidth = () => document.getElementById(controls)?.getBoundingClientRect().width || sizing.width;

  const stop = useCallback(() => {
    const start = drag.current;
    drag.current = null;
    if (start?.moved) start.persist();
  }, []);

  useEffect(() => {
    window.addEventListener("blur", stop);
    return () => {
      window.removeEventListener("blur", stop);
      stop();
    };
  }, [stop]);

  function finish(e: ReactPointerEvent<HTMLDivElement>) {
    if (drag.current?.id === e.pointerId) stop();
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-controls={controls}
      aria-valuemin={sizing.minPx}
      aria-valuemax={sizing.maxPx}
      aria-valuenow={sizing.width}
      tabIndex={0}
      title={label}
      className={cn(
        "app-no-drag absolute inset-y-0 z-30 w-3 cursor-col-resize touch-none select-none focus-visible:outline-none",
        "before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-px before:bg-border hover:before:bg-primary focus-visible:before:bg-primary active:before:bg-primary",
        // Keep the full hit area in the next pane's padding. Its left neighbor
        // uses the space up to the divider for the native scrollbar thumb.
        edge === "right" ? "left-full" : "left-0",
      )}
      onPointerDown={(e) => {
        if (e.button !== 0 || drag.current) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        drag.current = { id: e.pointerId, x: e.clientX, width: actualWidth(), moved: false, persist: sizing.persist };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (!start || start.id !== e.pointerId || (!start.moved && e.clientX === start.x)) return;
        start.moved = true;
        sizing.resize(start.width + direction * (e.clientX - start.x));
      }}
      onPointerUp={(e) => {
        const start = drag.current;
        if (start?.id === e.pointerId && (start.moved || e.clientX !== start.x)) {
          start.moved = true;
          sizing.resize(start.width + direction * (e.clientX - start.x));
        }
        finish(e);
      }}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onKeyDown={(e) => {
        const width = actualWidth();
        const step = e.shiftKey ? 32 : 8;
        let next: number;
        switch (e.key) {
          case "ArrowLeft":
            next = width - step * direction;
            break;
          case "ArrowRight":
            next = width + step * direction;
            break;
          case "Home":
            next = sizing.minPx;
            break;
          case "End":
            next = sizing.maxPx;
            break;
          default:
            return;
        }
        e.preventDefault();
        sizing.resize(next);
        sizing.persist();
      }}
    />
  );
}

export interface PaneResizeOptions {
  storageKey: string;
  label?: string;
  initial: number;
  min: number;
  max: number;
  side?: "left" | "right";
  className?: string;
}

export interface PaneResizeResult {
  width: number;
  paneId: string;
  separator: ReactNode;
  resizing: boolean;
  reset: () => void;
  onMouseDown: (e: ReactMouseEvent<HTMLElement>) => void;
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
}

/**
 * Unified 2-in-1 split-pane resize hook supporting both the object signature from SettingsView/MemoryDocumentReader
 * and the positional `(storageKey, initial, min, max)` signature with mouse, pointer, and keyboard resizing.
 */
export function usePaneResize(options: PaneResizeOptions): PaneResizeResult;
export function usePaneResize(
  storageKey: string,
  initial: number,
  min: number,
  max: number,
  options?: { label?: string; side?: "left" | "right"; className?: string },
): PaneResizeResult;
export function usePaneResize(
  storageKeyOrOptions: string | PaneResizeOptions,
  initialArg?: number,
  minArg?: number,
  maxArg?: number,
  extra?: { label?: string; side?: "left" | "right"; className?: string },
): PaneResizeResult {
  const opts: Required<Pick<PaneResizeOptions, "storageKey" | "initial" | "min" | "max" | "side" | "label">> & {
    className?: string;
  } =
    typeof storageKeyOrOptions === "string"
      ? {
          storageKey: storageKeyOrOptions,
          initial: initialArg ?? 260,
          min: minArg ?? 160,
          max: maxArg ?? 520,
          side: extra?.side ?? "left",
          label: extra?.label ?? "调整分栏宽度",
          className: extra?.className,
        }
      : {
          storageKey: storageKeyOrOptions.storageKey,
          initial: storageKeyOrOptions.initial,
          min: storageKeyOrOptions.min,
          max: storageKeyOrOptions.max,
          side: storageKeyOrOptions.side ?? "left",
          label: storageKeyOrOptions.label ?? "调整分栏宽度",
          className: storageKeyOrOptions.className,
        };

  const { storageKey, initial, min, max, side, label, className } = opts;
  const [width, setWidth] = useState(() => readStoredWidth(storageKey, initial, min, max));
  const [resizing, setResizing] = useState(false);
  const paneId = useId();
  const widthRef = useRef(width);
  widthRef.current = width;
  const drag = useRef<{ pointerId: number | null; startX: number; startWidth: number; width: number } | null>(null);
  const direction = side === "left" ? 1 : -1;

  const stopDrag = useCallback(() => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    setResizing(false);
    writeStoredWidth(storageKey, current.width);
  }, [storageKey]);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: MouseEvent) => {
      const current = drag.current;
      if (!current || current.pointerId !== null) return;
      current.width = clampPx(current.startWidth + direction * (e.clientX - current.startX), min, max);
      setWidth(current.width);
    };
    const onUp = () => {
      if (drag.current?.pointerId === null) stopDrag();
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [resizing, direction, min, max, stopDrag]);

  const onMouseDown = useCallback(
    (e: ReactMouseEvent<HTMLElement>) => {
      if (e.button !== 0 || drag.current) return;
      e.preventDefault();
      e.currentTarget.focus?.();
      const startW = widthRef.current;
      drag.current = { pointerId: null, startX: e.clientX, startWidth: startW, width: startW };
      setResizing(true);
    },
    [],
  );

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || drag.current) return;
    e.preventDefault();
    e.currentTarget.focus?.();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const startW = widthRef.current;
    drag.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: startW, width: startW };
    setResizing(true);
  }, []);

  const reset = useCallback(() => {
    const next = clampPx(initial, min, max);
    widthRef.current = next;
    setWidth(next);
    writeStoredWidth(storageKey, next);
  }, [initial, min, max, storageKey]);

  const stopPointer = (pointerId: number) => {
    if (drag.current?.pointerId !== pointerId) return;
    stopDrag();
  };

  const separator = (
    <div
      role="separator"
      tabIndex={0}
      aria-label={label}
      title={label}
      aria-controls={paneId}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      aria-valuetext={`${width} 像素`}
      className={cn(
        "group relative w-1.5 shrink-0 cursor-col-resize touch-none select-none rounded-sm bg-transparent transition-colors hover:bg-border/60 focus-visible:bg-border/60",
        className,
      )}
      onPointerDown={onPointerDown}
      onPointerMove={(e) => {
        const current = drag.current;
        if (!current || current.pointerId !== e.pointerId) return;
        current.width = clampPx(current.startWidth + direction * (e.clientX - current.startX), min, max);
        setWidth(current.width);
      }}
      onPointerUp={(e) => stopPointer(e.pointerId)}
      onPointerCancel={(e) => stopPointer(e.pointerId)}
      onLostPointerCapture={(e) => stopPointer(e.pointerId)}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 32 : 8;
        const next =
          e.key === "Home"
            ? min
            : e.key === "End"
              ? max
              : e.key === "ArrowLeft"
                ? clampPx(width - direction * step, min, max)
                : e.key === "ArrowRight"
                  ? clampPx(width + direction * step, min, max)
                  : null;
        if (next === null) return;
        e.preventDefault();
        setWidth(next);
        writeStoredWidth(storageKey, next);
      }}
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-1 left-1/2 w-px -translate-x-1/2 rounded-full bg-border/40 transition-colors group-hover:bg-border/70 group-focus-visible:bg-foreground/35"
      />
    </div>
  );

  return { width, paneId, separator, resizing, reset, onMouseDown, onPointerDown };
}

export interface SplitPaneProps {
  storageKey: string;
  initialWidth?: number;
  minWidth?: number;
  maxWidth?: number;
  side?: "left" | "right";
  label?: string;
  primary: ReactNode;
  secondary: ReactNode;
  className?: string;
  primaryClassName?: string;
  secondaryClassName?: string;
  handleClassName?: string;
  "data-testid"?: string;
}

/** Declarative resizable split-pane built atop `usePaneResize`. */
export function SplitPane({
  storageKey,
  initialWidth = 260,
  minWidth = 180,
  maxWidth = 520,
  side = "left",
  label = "调整分栏宽度",
  primary,
  secondary,
  className,
  primaryClassName,
  secondaryClassName,
  handleClassName,
  "data-testid": dataTestId,
}: SplitPaneProps) {
  const pane = usePaneResize({
    storageKey,
    initial: initialWidth,
    min: minWidth,
    max: maxWidth,
    side,
    label,
    className: handleClassName,
  });

  const primaryEl = (
    <div
      id={pane.paneId}
      style={{ width: pane.width }}
      className={cn("flex min-h-0 shrink-0 flex-col overflow-hidden", primaryClassName)}
    >
      {primary}
    </div>
  );

  const secondaryEl = (
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden", secondaryClassName)}>
      {secondary}
    </div>
  );

  return (
    <div data-testid={dataTestId} className={cn("flex min-h-0 flex-1 overflow-hidden", className)}>
      {side === "left" ? (
        <>
          {primaryEl}
          {pane.separator}
          {secondaryEl}
        </>
      ) : (
        <>
          {secondaryEl}
          {pane.separator}
          {primaryEl}
        </>
      )}
    </div>
  );
}
