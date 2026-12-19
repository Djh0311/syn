import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { cn } from "./primitives";

export interface PopoverAnchorRect {
  top: number;
  left: number;
  bottom: number;
  right: number;
  width?: number;
  height?: number;
}

export interface PopoverLayoutInput {
  anchor: PopoverAnchorRect;
  panelWidth: number;
  panelHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  placement?: "top" | "bottom" | "right" | "left";
  align?: "start" | "end" | "center";
  gap?: number;
  viewportPadding?: number;
  topSafeInset?: number;
  minLeftBound?: number;
  maxRightBound?: number;
}

export interface PopoverLayoutResult {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  maxWidth: number;
  resolvedPlacement: "top" | "bottom" | "right" | "left";
}

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.max(min, Math.min(value, max));
}

/**
 * Computes viewport-clamped fixed coordinates for a floating popover, automatically flipping
 * across the anchor when space on the preferred side is tight while respecting top titlebar
 * clearance and left sidebar boundaries.
 */
export function computeAnchoredPopoverPosition(input: PopoverLayoutInput): PopoverLayoutResult {
  const {
    anchor,
    panelWidth,
    panelHeight,
    viewportWidth,
    viewportHeight,
    placement = "bottom",
    align = "start",
    gap = 6,
    viewportPadding = 8,
    topSafeInset = 40,
    minLeftBound,
    maxRightBound,
  } = input;

  const topSafe = Math.min(Math.max(viewportPadding, topSafeInset), Math.max(viewportPadding, viewportHeight - 80));
  const bottomSafe = Math.max(topSafe + 40, viewportHeight - viewportPadding);

  let minLeft = Math.max(viewportPadding, minLeftBound ?? viewportPadding);
  let maxRight = Math.min(viewportWidth - viewportPadding, maxRightBound ?? viewportWidth - viewportPadding);
  if (maxRight - minLeft < Math.min(panelWidth, 180)) {
    minLeft = viewportPadding;
    maxRight = Math.max(minLeft + 120, viewportWidth - viewportPadding);
  }
  const maxWidth = Math.max(80, maxRight - minLeft);
  const effectiveWidth = Math.min(Math.max(panelWidth, 40), maxWidth);

  const anchorW = anchor.width ?? Math.max(0, anchor.right - anchor.left);

  if (placement === "right" || placement === "left") {
    const spaceRight = maxRight - anchor.right - gap;
    const spaceLeft = anchor.left - gap - minLeft;
    const goRight =
      placement === "right"
        ? spaceRight >= effectiveWidth || spaceRight >= spaceLeft
        : !(spaceLeft >= effectiveWidth || spaceLeft >= spaceRight);
    const resolvedPlacement = goRight ? "right" : "left";
    const rawLeft = goRight ? anchor.right + gap : anchor.left - effectiveWidth - gap;
    const left = clamp(rawLeft, minLeft, maxRight - effectiveWidth);

    const availableHeight = Math.max(80, bottomSafe - topSafe);
    const clampedHeight = Math.min(Math.max(panelHeight, 40), availableHeight);
    let rawTop =
      align === "end"
        ? anchor.bottom - clampedHeight
        : align === "center"
          ? anchor.top + (anchor.bottom - anchor.top - clampedHeight) / 2
          : anchor.top;
    if (rawTop + clampedHeight > bottomSafe) {
      rawTop = anchor.bottom - clampedHeight;
    }
    const top = clamp(rawTop, topSafe, Math.max(topSafe, bottomSafe - clampedHeight));
    return {
      left,
      top,
      maxHeight: availableHeight,
      maxWidth,
      resolvedPlacement,
    };
  }

  const spaceAbove = Math.max(0, anchor.top - gap - topSafe);
  const spaceBelow = Math.max(0, bottomSafe - (anchor.bottom + gap));
  const desiredHeight = Math.max(panelHeight, 80);
  const openAbove =
    placement === "top"
      ? spaceAbove >= Math.min(desiredHeight, 220) || spaceAbove >= spaceBelow
      : !(spaceBelow >= Math.min(desiredHeight, 220) || spaceBelow >= spaceAbove);
  const resolvedPlacement = openAbove ? "top" : "bottom";
  const maxHeight = Math.max(72, openAbove ? spaceAbove : spaceBelow);

  const rawLeft =
    align === "end"
      ? anchor.right - effectiveWidth
      : align === "center"
        ? anchor.left + anchorW / 2 - effectiveWidth / 2
        : anchor.left;
  const left = clamp(rawLeft, minLeft, maxRight - effectiveWidth);

  if (openAbove) {
    const bottom = Math.max(viewportHeight - bottomSafe, viewportHeight - anchor.top + gap);
    return {
      left,
      bottom,
      maxHeight,
      maxWidth,
      resolvedPlacement,
    };
  }
  const top = clamp(anchor.bottom + gap, topSafe, Math.max(topSafe, bottomSafe - 72));
  return {
    left,
    top,
    maxHeight,
    maxWidth,
    resolvedPlacement,
  };
}

export interface AnchoredPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef?: RefObject<HTMLElement | null>;
  anchorEl?: HTMLElement | null;
  anchorRect?: PopoverAnchorRect | null;
  anchorPoint?: { x: number; y: number } | null;
  placement?: "top" | "bottom" | "right" | "left";
  align?: "start" | "end" | "center";
  gap?: number;
  viewportPadding?: number;
  topSafeInset?: number;
  avoidSidebar?: boolean;
  avoidRightDock?: boolean;
  closeOnOutside?: boolean;
  closeOnEscape?: boolean;
  closeOnAnchorScrollOut?: boolean;
  ignoreOutsideRefs?: RefObject<HTMLElement | null>[];
  restoreFocusOnClose?: boolean;
  role?: string;
  ariaLabel?: string;
  id?: string;
  dataTestId?: string;
  className?: string;
  style?: CSSProperties;
  children: ReactNode;
}

export function AnchoredPopover({
  open,
  onClose,
  anchorRef,
  anchorEl,
  anchorRect,
  anchorPoint,
  placement = "bottom",
  align = "start",
  gap = 6,
  viewportPadding = 8,
  topSafeInset = 40,
  avoidSidebar = true,
  avoidRightDock = false,
  closeOnOutside = true,
  closeOnEscape = true,
  closeOnAnchorScrollOut = false,
  ignoreOutsideRefs,
  restoreFocusOnClose = false,
  role = "dialog",
  ariaLabel,
  id,
  dataTestId,
  className,
  style,
  children,
}: AnchoredPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [pos, setPos] = useState<CSSProperties>({
    left: viewportPadding,
    top: topSafeInset,
    maxHeight: "calc(100vh - 56px)",
  });

  useLayoutEffect(() => {
    if (!open) return;

    function resolveAnchor(): { rect: PopoverAnchorRect; element: HTMLElement | null } | null {
      const element = anchorEl ?? anchorRef?.current ?? null;
      if (anchorPoint) {
        return {
          element,
          rect: {
            top: anchorPoint.y,
            bottom: anchorPoint.y,
            left: anchorPoint.x,
            right: anchorPoint.x,
            width: 0,
            height: 0,
          },
        };
      }
      if (anchorRect) {
        return { element, rect: anchorRect };
      }
      if (element) {
        const r = element.getBoundingClientRect();
        return {
          element,
          rect: { top: r.top, left: r.left, bottom: r.bottom, right: r.right, width: r.width, height: r.height },
        };
      }
      return null;
    }

    function place() {
      const resolved = resolveAnchor();
      const panel = panelRef.current;
      if (!resolved || !panel) return;
      const vw = window.innerWidth || 1280;
      const vh = window.innerHeight || 800;
      const r = resolved.rect;
      if (
        closeOnAnchorScrollOut &&
        resolved.element &&
        (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw)
      ) {
        onCloseRef.current();
        return;
      }

      let minLeftBound = viewportPadding;
      if (avoidSidebar && !resolved.element?.closest("[data-f1-sidebar]")) {
        const sidebarEl = document.querySelector<HTMLElement>("[data-f1-sidebar]");
        if (sidebarEl) {
          const sr = sidebarEl.getBoundingClientRect();
          if (sr.width > 0 && sr.right > viewportPadding && r.left >= sr.right - 8) {
            minLeftBound = Math.max(minLeftBound, sr.right + 4);
          }
        }
      }

      let maxRightBound = vw - viewportPadding;
      if (avoidRightDock && !resolved.element?.closest('[data-testid="chat-right-dock"]')) {
        const dockEl = document.querySelector<HTMLElement>('[data-testid="chat-right-dock"]');
        if (dockEl) {
          const dr = dockEl.getBoundingClientRect();
          if (dr.width > 0 && dr.left < vw - viewportPadding && r.right <= dr.left + 8) {
            maxRightBound = Math.min(maxRightBound, dr.left - 4);
          }
        }
      }

      const panelWidth = panel.offsetWidth || 260;
      const panelHeight = panel.offsetHeight || 200;
      const layout = computeAnchoredPopoverPosition({
        anchor: r,
        panelWidth,
        panelHeight,
        viewportWidth: vw,
        viewportHeight: vh,
        placement,
        align,
        gap,
        viewportPadding,
        topSafeInset,
        minLeftBound,
        maxRightBound,
      });

      setPos({
        left: layout.left,
        top: layout.top,
        bottom: layout.bottom,
        maxHeight: layout.maxHeight,
        maxWidth: layout.maxWidth,
      });
    }

    place();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    if (panelRef.current) ro?.observe(panelRef.current);
    const el = anchorEl ?? anchorRef?.current;
    if (el) ro?.observe(el);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [
    open,
    anchorEl,
    anchorRef,
    anchorRect?.top,
    anchorRect?.left,
    anchorRect?.bottom,
    anchorRect?.right,
    anchorPoint?.x,
    anchorPoint?.y,
    placement,
    align,
    gap,
    viewportPadding,
    topSafeInset,
    avoidSidebar,
    avoidRightDock,
    closeOnAnchorScrollOut,
  ]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!closeOnEscape || e.key !== "Escape" || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (
        document.querySelector('[aria-modal="true"]') &&
        !panelRef.current?.closest('[aria-modal="true"]') &&
        !(anchorEl ?? anchorRef?.current)?.closest('[aria-modal="true"]')
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
      if (restoreFocusOnClose) (anchorEl ?? anchorRef?.current)?.focus?.();
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!closeOnOutside) return;
      const target = e.target as Node | null;
      if (!target) return;
      if (panelRef.current?.contains(target)) return;
      if ((anchorEl ?? anchorRef?.current)?.contains(target)) return;
      if (ignoreOutsideRefs?.some((r) => r.current?.contains(target))) return;
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [open, closeOnEscape, closeOnOutside, anchorEl, anchorRef, ignoreOutsideRefs, restoreFocusOnClose]);

  if (!open) return null;

  const node = (
    <div
      ref={panelRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      data-testid={dataTestId}
      style={{ ...pos, ...style }}
      className={cn("fixed z-[110] overflow-y-auto", className)}
    >
      {children}
    </div>
  );

  if (typeof document === "undefined" || !document.body) return node;
  return createPortal(node, document.body);
}
