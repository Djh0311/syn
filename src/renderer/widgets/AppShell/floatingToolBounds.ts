import { useLayoutEffect, useState, type RefObject } from "react";

export type ToolPosition = { x: number; y: number; rx?: number; ry?: number };
type Bounds = { left: number; right: number; top: number; bottom: number };

function measure(pill: HTMLElement, shell: HTMLElement, scroll: HTMLElement | null): Bounds {
  const rect = (selector: string) => shell.querySelector<HTMLElement>(selector)?.getBoundingClientRect();
  const card = pill.getBoundingClientRect();
  const box = (scroll ?? shell).getBoundingClientRect();
  const content = rect('[data-testid="chat-transcript-content"], [data-testid="room-scroll-area"] > div');
  const sticky = rect('[data-testid="sticky-prompt"]');
  const ruler = rect('[data-testid="turn-scrubber"]');
  const composer = rect('[data-testid="chat-composer-dock"], [data-testid="composer-layout"]');
  const rightEdge = box.left + (scroll?.clientWidth || box.width || window.innerWidth);
  const left = Math.max(box.left, content?.left ?? 0) + 8;
  const top = Math.max(40, box.top, sticky?.bottom ?? 0, scroll ? 0 : rect("header")?.bottom ?? 0) + 8;
  const right = Math.min(rightEdge - 12, (content?.right || rightEdge) - 8, (ruler?.left || rightEdge) - 8);
  const bottom = Math.min(box.bottom || window.innerHeight, composer?.top || window.innerHeight);
  return {
    left, top,
    right: Math.max(left, right - (card.width || 96)),
    bottom: Math.max(top, bottom - (card.height || 32) - 8),
  };
}

export function useFloatingToolBounds(ref: RefObject<HTMLButtonElement | null>, collapsed: boolean, threadId?: string) {
  const [bounds, setBounds] = useState<Bounds>();
  useLayoutEffect(() => {
    const pill = ref.current;
    if (!collapsed || !pill) return;
    const shell = pill.closest<HTMLElement>('[data-testid="chat-shell"]') ?? pill.parentElement;
    if (!shell) return;
    const sync = () => {
      const scroll = shell.querySelector<HTMLElement>('[data-chat-scroll], [data-testid="draft-chat-scroll"], [data-testid="room-scroll-area"]');
      const next = measure(pill, shell, scroll);
      setBounds(old => old && old.top === next.top && old.bottom === next.bottom && old.left === next.left &&
        old.right === next.right ? old : next);
    };
    const resize = typeof ResizeObserver === "function" ? new ResizeObserver(sync) : null;
    // Watch the layout and direct siblings of the scroller, never streamed message text.
    const structure = new MutationObserver(() => bind());
    const bind = () => {
      structure.disconnect();
      resize?.disconnect();
      resize?.observe(pill);
      resize?.observe(shell);
      structure.observe(shell, { childList: true });
      for (const el of shell.querySelectorAll<HTMLElement>(
        '[data-chat-scroll], [data-testid="draft-chat-scroll"], [data-testid="room-scroll-area"], [data-testid="sticky-prompt"], ' +
        '[data-testid="turn-scrubber"], [data-testid="chat-composer-dock"], [data-testid="composer-layout"]',
      )) {
        resize?.observe(el);
        if (el.parentElement) structure.observe(el.parentElement, { childList: true });
      }
      sync();
    };
    bind();
    window.addEventListener("resize", sync);
    return () => {
      resize?.disconnect();
      structure.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [collapsed, threadId, ref]);
  return bounds;
}

// x/y stay readable by older versions. New clients adapt the same position to the available message area.
export function placeTool(area: Bounds, saved?: ToolPosition | null): ToolPosition {
  const w = area.right - area.left;
  const h = area.bottom - area.top;
  const x = saved && Number.isFinite(saved.rx) ? area.left + w * saved.rx! : saved?.x ?? area.right;
  const y = saved && Number.isFinite(saved.ry) ? area.top + h * saved.ry! : saved?.y ?? area.top;
  const left = Math.max(area.left, Math.min(area.right, x));
  const top = Math.max(area.top, Math.min(area.bottom, y));
  return { x: left, y: top, rx: w ? (left - area.left) / w : 1, ry: h ? (top - area.top) / h : 0 };
}
