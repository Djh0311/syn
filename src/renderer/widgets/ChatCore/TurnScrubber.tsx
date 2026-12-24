import { memo, useDeferredValue, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  attachmentDisplayName,
  extractLegacyAttachmentRefs,
  foldUserAttachmentMarkers,
  isImageAttachment,
  type TranscriptItem,
  type UserPromptSummary,
} from "../../../shared/protocol";

const AUTO_CLOSEOUT_CREATED_BY = "harness_closeout_auto";

function userPromptLabel(item?: Extract<TranscriptItem, { type: "user" }>): string {
  if (!item) return "";
  const folded = foldUserAttachmentMarkers(item.text, item.attachments, {
    userTextAuthoritative: item.userTextAuthoritative,
    createdBy: item.createdBy,
  }).trim();
  if (folded) return folded;
  const structured = item.attachments ?? [];
  const legacy =
    structured.length === 0 && item.userTextAuthoritative !== true
      ? extractLegacyAttachmentRefs(item.text)
      : [];
  const atts = structured.length > 0 ? structured : legacy;
  if (!atts.length) return "";
  const images = atts.filter(isImageAttachment);
  if (images.length === atts.length) return `[图片 ×${images.length}]`;
  const firstName = attachmentDisplayName(atts[0]);
  return atts.length > 1 ? `[附件：${firstName} 等 ${atts.length} 个]` : `[附件：${firstName}]`;
}

export const TurnScrubber = memo(function TurnScrubber({
  items,
  allPrompts,
  onJumpMissing,
  onRevealItem,
  scroll,
  compact = false,
  onStickyChange,
  stickyRightClass,
}: {
  items: TranscriptItem[];
  /** Full-thread user prompt index so long paginated threads still expose every user prompt in the scrubber. */
  allPrompts?: readonly UserPromptSummary[];
  /** Loads older transcript pages until target itemId is rendered so clicking an older tick scrolls straight to it. */
  onJumpMissing?: (itemId: string) => Promise<boolean>;
  /** Expands tail windowing in ChatTranscript when a target item is already loaded in items but unmounted. */
  onRevealItem?: (itemId: string) => void;
  scroll: RefObject<HTMLDivElement | null>;
  compact?: boolean;
  onStickyChange?: (sticky: boolean) => void;
  stickyRightClass?: string;
}) {
  const deferredItems = useDeferredValue(items);
  const deferredAllPrompts = useDeferredValue(allPrompts);
  const { promptEntries, userIdsKey } = useMemo(() => {
    const byId = new Map<string, { label: string; truncated?: boolean; totalChars?: number }>();
    for (const p of deferredAllPrompts ?? []) {
      byId.set(p.itemId, {
        label: p.text,
        truncated: p.truncated,
        totalChars: p.totalChars,
      });
    }
    let idsKey = "";
    for (const i of deferredItems) {
      if (i.type !== "user") continue;
      if (i.hidden || i.createdBy === AUTO_CLOSEOUT_CREATED_BY) {
        byId.delete(i.itemId);
        continue;
      }
      const fullLabel = userPromptLabel(i);
      const prev = byId.get(i.itemId);
      const totalChars = prev?.totalChars ?? fullLabel.length;
      const truncated = prev?.truncated !== undefined ? prev.truncated : fullLabel.length > 500;
      byId.set(i.itemId, {
        label: fullLabel,
        truncated,
        totalChars,
      });
      idsKey = idsKey ? `${idsKey}|${i.itemId}` : i.itemId;
    }
    const entries: { itemId: string; label: string; truncated?: boolean; totalChars?: number }[] = [];
    for (const [itemId, entry] of byId) entries.push({ itemId, ...entry });
    return { promptEntries: entries, userIdsKey: idsKey };
  }, [deferredItems, deferredAllPrompts]);
  const [current, setCurrent] = useState("");
  const [sticky, setSticky] = useState(false);
  const [preview, setPreview] = useState<{ index: number; text: string; truncated?: boolean; totalChars?: number; top: number; left: number } | null>(null);
  const jumpSeqRef = useRef(0);
  const visibleUserNodes = () => Array.from(scroll.current?.querySelectorAll<HTMLElement>('[data-chat-role="user"]') ?? []).filter(e => !e.closest('[data-auto-closeout="true"]'));
  const node = (id: string) => visibleUserNodes().find(e => e.dataset.itemId === id);
  const dispatchJump = (name: "syn:transcript-jump" | "syn:transcript-jump-settled", detail: { itemId: string; smooth?: boolean }) => {
    scroll.current?.dispatchEvent(new CustomEvent(name, { detail }));
  };
  const jump = (id: string) => {
    if (!id) return;
    const seq = ++jumpSeqRef.current;
    const root = scroll.current;
    const existing = node(id);
    const hasTailSentinel = Boolean(root?.querySelector('[data-testid="transcript-expand-older"]'));
    const useSmooth = Boolean(existing && !hasTailSentinel);
    dispatchJump("syn:transcript-jump", { itemId: id, smooth: useSmooth });
    setCurrent(id);

    const scrollTarget = (smooth: boolean) => {
      const run = () => {
        if (jumpSeqRef.current !== seq) return;
        const target = node(id);
        if (!target) return;
        target.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
        if (!smooth) {
          dispatchJump("syn:transcript-jump-settled", { itemId: id });
        } else if (typeof setTimeout === "function") {
          setTimeout(() => {
            if (jumpSeqRef.current === seq) dispatchJump("syn:transcript-jump-settled", { itemId: id });
          }, 450);
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => requestAnimationFrame(run));
      } else {
        run();
      }
    };

    if (existing) {
      existing.scrollIntoView({ behavior: useSmooth ? "smooth" : "auto", block: "start" });
      if (!useSmooth) {
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(() => {
            if (jumpSeqRef.current === seq) dispatchJump("syn:transcript-jump-settled", { itemId: id });
          });
        } else {
          dispatchJump("syn:transcript-jump-settled", { itemId: id });
        }
      } else if (typeof setTimeout === "function") {
        setTimeout(() => {
          if (jumpSeqRef.current === seq) dispatchJump("syn:transcript-jump-settled", { itemId: id });
        }, 450);
      }
      return;
    }

    onRevealItem?.(id);
    if (!onJumpMissing) {
      scrollTarget(false);
      return;
    }
    void onJumpMissing(id)
      .then((loaded) => {
        if (!loaded || jumpSeqRef.current !== seq) return;
        setCurrent(id);
        onRevealItem?.(id);
        scrollTarget(false);
      })
      .catch(() => {});
  };
  const showPreview = (target: HTMLElement, index: number, entry: { label: string; truncated?: boolean; totalChars?: number }) => {
    const btnRect = target.getBoundingClientRect();
    const vw = typeof window !== "undefined" ? window.innerWidth || 1280 : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight || 800 : 800;
    const cardWidth = 288;
    const cardHeight = 112;
    const left = Math.max(8, Math.min(btnRect.left - cardWidth - 10, vw - cardWidth - 8));
    const top = Math.max(44, Math.min(btnRect.top - 16, vh - cardHeight - 8));
    setPreview({ index, text: entry.label, truncated: entry.truncated, totalChars: entry.totalChars, top, left });
  };
  useEffect(() => {
    const root = scroll.current;
    if (!root || compact) {
      setSticky(false);
      onStickyChange?.(false);
      return;
    }
    let rafId = 0;
    const update = () => {
      const top = root.getBoundingClientRect().top;
      const nodes = visibleUserNodes();
      const active = nodes.findLast(e => e.getBoundingClientRect().top <= top + 1) ?? nodes[0];
      const nextId = active?.dataset.itemId ?? "";
      setCurrent((prev) => (prev === nextId ? prev : nextId));
      const nextSticky = !!active && active.getBoundingClientRect().bottom < top;
      setSticky((prev) => (prev === nextSticky ? prev : nextSticky));
      onStickyChange?.(nextSticky);
    };
    const scheduleUpdate = () => {
      if (rafId) return;
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          update();
        });
      } else {
        update();
      }
    };
    const cancelJump = () => { jumpSeqRef.current++; };
    const observer = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(scheduleUpdate, { root });
    visibleUserNodes().forEach(e => observer?.observe(e));
    root.addEventListener("scroll", scheduleUpdate, { passive: true });
    root.addEventListener("syn:transcript-jump-cancel", cancelJump);
    scheduleUpdate();
    return () => {
      if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      observer?.disconnect();
      root.removeEventListener("scroll", scheduleUpdate);
      root.removeEventListener("syn:transcript-jump-cancel", cancelJump);
      onStickyChange?.(false);
    };
  }, [userIdsKey, scroll, compact, onStickyChange]);
  const MAX_SCRUBBER_TICKS = 48;
  const visibleTicks = useMemo(() => {
    if (promptEntries.length <= MAX_SCRUBBER_TICKS) {
      return promptEntries.map((entry, idx) => ({ entry, promptIndex: idx + 1 }));
    }
    const sampledIndices = new Set<number>([0, promptEntries.length - 1]);
    const step = (promptEntries.length - 1) / (MAX_SCRUBBER_TICKS - 1);
    for (let k = 0; k < MAX_SCRUBBER_TICKS; k++) {
      sampledIndices.add(Math.round(k * step));
    }
    if (current) {
      const curIdx = promptEntries.findIndex((e) => e.itemId === current);
      if (curIdx >= 0) sampledIndices.add(curIdx);
    }
    return [...sampledIndices]
      .sort((a, b) => a - b)
      .map((idx) => ({ entry: promptEntries[idx], promptIndex: idx + 1 }));
  }, [promptEntries, current]);
  if (compact) return null;
  const activeEntry = promptEntries.find(i => i.itemId === current);
  const activeText = activeEntry?.label ?? "";
  const activeTitle = activeEntry?.truncated
    ? `${activeText.slice(0, 500)}（已截断 · 共 ${activeEntry.totalChars ?? activeText.length} 字）`
    : activeText;
  return <>
    {sticky && <button type="button" data-testid="sticky-prompt" title={activeTitle} onClick={() => jump(current)} className={`absolute inset-x-0 top-0 z-20 truncate border-b bg-chat/90 py-2 pl-6 pr-6 text-left text-xs backdrop-blur ${stickyRightClass ?? ""}`}>{activeText}</button>}
    {visibleTicks.length >= 1 && <nav aria-label="用户消息刻度" data-testid="turn-scrubber" className="absolute right-3 top-1/2 z-20 flex max-h-[70%] -translate-y-1/2 flex-col overflow-y-auto py-1 [scrollbar-width:none]">
      {visibleTicks.map(({ entry, promptIndex }, i) => {
        const label = entry.label;
        const tickTitle = entry.truncated
          ? `${label.slice(0, 500)}（已截断 · 共 ${entry.totalChars ?? label.length} 字）`
          : label;
        const isCurrent = current ? current === entry.itemId : i === visibleTicks.length - 1;
        return (
          <button
            type="button"
            key={entry.itemId}
            aria-label={`跳转提问 ${promptIndex}`}
            aria-current={isCurrent ? "step" : undefined}
            data-truncated={entry.truncated ? "true" : undefined}
            title={tickTitle}
            onMouseEnter={e => showPreview(e.currentTarget, promptIndex, entry)}
            onMouseLeave={() => setPreview(null)}
            onFocus={e => showPreview(e.currentTarget, promptIndex, entry)}
            onBlur={() => setPreview(null)}
            onClick={() => jump(entry.itemId)}
            className="group relative flex h-5 min-h-3 w-6 items-center justify-end pr-0.5"
          >
            <span className={isCurrent ? "h-[3px] w-5 rounded-full bg-foreground transition-all" : "h-[3px] w-3 rounded-full bg-muted-foreground/45 transition-all group-hover:w-5 group-hover:bg-foreground/80"} />
          </button>
        );
      })}
    </nav>}
    {preview && promptEntries.length >= 1 && (
      <div
        role="tooltip"
        data-testid="turn-scrubber-preview"
        style={{ top: preview.top, left: preview.left }}
        className="pointer-events-none fixed z-[105] flex h-28 w-72 max-w-[calc(100vw-16px)] flex-col gap-1 overflow-hidden rounded-xl bg-card p-3 text-xs text-foreground shadow-xl ring-1 ring-border/70"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 text-[10.5px] font-medium text-muted-foreground">
          <span className="num">提问 #{preview.index}</span>
          {preview.truncated && (
            <span
              data-testid="turn-scrubber-truncated"
              className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-normal text-amber-600 dark:text-amber-400"
            >
              {preview.totalChars ? `已截断 · 共 ${preview.totalChars} 字` : "已截断 · 后续还有正文"}
            </span>
          )}
        </div>
        <div className="overflow-hidden break-words leading-5 text-foreground/90 line-clamp-3">
          {preview.text.slice(0, 500)}
        </div>
      </div>
    )}
  </>;
});
