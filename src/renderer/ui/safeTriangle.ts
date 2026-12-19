import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export interface Point { x: number; y: number }
export interface RectLike { left: number; top: number; bottom: number }

export const SAFE_TRIANGLE_DWELL_MS = 180;
const EFFORT_CORRIDOR_PADDING_PX = 6;
const MIN_X_ADVANCE_PX = -2;

function cross(a: Point, b: Point, c: Point): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/**
 * Pure geometric test for whether pointer `p` lies inside the aim corridor
 * from `anchor` toward the left edge of `targetRect` (padded by ±6px vertically).
 */
export function isPointInEffortCorridor(p: Point, anchor: Point, targetRect: RectLike): boolean {
  if (targetRect.bottom <= targetRect.top || anchor.x >= targetRect.left) return false;
  if (p.x - anchor.x < MIN_X_ADVANCE_PX) return false;
  const topCorner: Point = { x: targetRect.left, y: targetRect.top - EFFORT_CORRIDOR_PADDING_PX };
  const bottomCorner: Point = { x: targetRect.left, y: targetRect.bottom + EFFORT_CORRIDOR_PADDING_PX };
  const d1 = cross(p, anchor, topCorner);
  const d2 = cross(p, topCorner, bottomCorner);
  const d3 = cross(p, bottomCorner, anchor);
  const eps = 1e-6;
  return (d1 >= -eps && d2 >= -eps && d3 >= -eps) || (d1 <= eps && d2 <= eps && d3 <= eps);
}

export function useSafeTriangleCorridor(open: boolean, effortColRef: RefObject<HTMLDivElement | null>) {
  const anchorRef = useRef<Point | null>(null);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const navSourceRef = useRef<"pointer" | "keyboard">("keyboard");

  const clearDwellTimer = useCallback(() => {
    if (dwellTimerRef.current !== null) {
      clearTimeout(dwellTimerRef.current);
      dwellTimerRef.current = null;
    }
  }, []);

  const cancelCorridor = useCallback(() => {
    clearDwellTimer();
    anchorRef.current = null;
  }, [clearDwellTimer]);

  useEffect(() => {
    if (!open) {
      cancelCorridor();
      navSourceRef.current = "keyboard";
      return;
    }
    window.addEventListener("resize", cancelCorridor);
    return () => {
      window.removeEventListener("resize", cancelCorridor);
      cancelCorridor();
    };
  }, [open, cancelCorridor]);

  const handleRowPointer = useCallback(
    (
      rowKey: string,
      highlightedKey: string | undefined,
      hasEffortOptions: boolean,
      e: ReactPointerEvent<HTMLElement>,
      onHighlight: (nextKey: string) => void,
    ) => {
      const point: Point = { x: e.clientX, y: e.clientY };
      if (rowKey === highlightedKey) {
        clearDwellTimer();
        anchorRef.current = point;
        return;
      }
      const effortRect = hasEffortOptions ? effortColRef.current?.getBoundingClientRect() : undefined;
      const prevAnchor = anchorRef.current;
      if (effortRect && prevAnchor && isPointInEffortCorridor(point, prevAnchor, effortRect)) {
        anchorRef.current = point;
        clearDwellTimer();
        dwellTimerRef.current = setTimeout(() => {
          dwellTimerRef.current = null;
          anchorRef.current = null;
          navSourceRef.current = "pointer";
          onHighlight(rowKey);
        }, SAFE_TRIANGLE_DWELL_MS);
        return;
      }
      clearDwellTimer();
      anchorRef.current = point;
      navSourceRef.current = "pointer";
      onHighlight(rowKey);
    },
    [clearDwellTimer, effortColRef],
  );

  const onEffortPointerEnter = useCallback(() => { clearDwellTimer(); }, [clearDwellTimer]);

  const onListPointerLeave = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      const related = e.relatedTarget as Node | null;
      if (related && effortColRef.current?.contains(related)) return;
      cancelCorridor();
    },
    [cancelCorridor, effortColRef],
  );

  const markKeyboardNav = useCallback(() => {
    navSourceRef.current = "keyboard";
    cancelCorridor();
  }, [cancelCorridor]);

  return { navSourceRef, cancelCorridor, handleRowPointer, onEffortPointerEnter, onListPointerLeave, markKeyboardNav };
}
