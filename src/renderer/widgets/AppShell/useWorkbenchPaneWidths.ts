import { useEffect, useState } from "react";
import { useResizableWidth } from "../../ui";

// 56px icon rail + 232px min sidebar + 280px min right dock + 320px min center chat.
export const ULTRA_NARROW_VIEWPORT_PX = 888;

export function useViewportWidth(enabled = true) {
  const [viewport, setViewport] = useState(() => window.innerWidth);
  useEffect(() => {
    if (!enabled) return;
    const update = () => setViewport(window.innerWidth);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [enabled]);
  return viewport;
}

export function useWorkbenchPaneWidths(leftCollapsed: boolean, rightVisible: boolean, viewportOverride?: number) {
  const observedViewport = useViewportWidth(viewportOverride === undefined);
  const viewport = viewportOverride ?? observedViewport;

  // Reserve the 56px navigation rail and a third of a narrow window for chat, up to 400px.
  // Share any shortage between the two limits. Dragging one edge must not move the other.
  const available = viewport - 56 - Math.min(400, Math.floor(viewport / 3));
  const reduction = !leftCollapsed && rightVisible ? Math.max(0, Math.ceil((420 + 480 - available) / 2)) : 0;
  const rightWidth = useResizableWidth("syn-work-panel-width", 312, 280, 480, Math.min(0.42 * viewport, 480 - reduction));
  const sidebarLimit = Math.min(0.35 * viewport, 420 - reduction);
  return { rightWidth, sidebarLimit };
}
