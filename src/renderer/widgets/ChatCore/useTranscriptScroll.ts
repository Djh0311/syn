import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TranscriptItem } from "../../../shared/protocol";
import {
  flushDetachedTailIfNeeded,
  loadEarlierMessages,
  subscribeVisibleTranscriptItems,
  threadReadingPosition,
  useWorkbench,
} from "../../store/workbenchStore";

export type HistoryState = "idle" | "loading" | "error";
type Mode = "following" | "detached" | "returning" | "suspended";
type Anchor = {id:string; offset:number};
export type TranscriptLayoutRow = {id:string; top:number; bottom:number; height:number};

export function visibleLayoutRows(view: HTMLElement): TranscriptLayoutRow[] {
  const viewRect = view.getBoundingClientRect();
  const rows: TranscriptLayoutRow[] = [];
  for (const element of view.querySelectorAll<HTMLElement>("[data-transcript-item-id]")) {
    if (hiddenInClosedDetails(element)) continue;
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    const top = rect.top - viewRect.top - view.clientTop;
    const bottom = rect.bottom - viewRect.top - view.clientTop;
    rows.push({id:element.dataset.transcriptItemId!, top, bottom, height:bottom-top});
  }
  return rows;
}

function hiddenInClosedDetails(element: HTMLElement) {
  const closed = element.closest("details:not([open])");
  return !!closed && !element.closest("summary");
}
function lastLaidOutBottom(view: HTMLElement) {
  const viewRect = view.getBoundingClientRect();
  const elements = view.querySelectorAll<HTMLElement>("[data-transcript-item-id]");
  for (let i = elements.length - 1; i >= 0; i--) {
    const element = elements[i];
    if (hiddenInClosedDetails(element)) continue;
    const rect = element.getBoundingClientRect();
    if (!(rect.width > 0) || !(rect.height > 0)) continue;
    return rect.bottom - viewRect.top - view.clientTop;
  }
}
function viewportReadingIds(view: HTMLElement) {
  const rows = visibleLayoutRows(view);
  const ordered = anchorCandidates(rows, view);
  return ordered.filter(row => !row.id.startsWith("summary-")).map(row => row.id);
}

function anchorCandidates(rows: TranscriptLayoutRow[], view: HTMLElement) {
  // The first partially visible row has to mount too. Starting at the next
  // fully visible row can require a negative scrollTop to recover its offset.
  const i = rows.findIndex(r => r.bottom > 0 && r.top < view.clientHeight);
  const candidates = i < 0 ? [] : [...rows.slice(i), ...rows.slice(0, i).reverse()];
  return candidates.map(row => ({id:row.id, offset:row.top}));
}

function parseStepIds(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function useTranscriptScroll(
  nodeId:string,
  threadId:string,
  items:TranscriptItem[],
  oldestPageCursor:string|undefined,
  loading:boolean,
  detailError:boolean,
) {
  const rebuildError = useWorkbench(s => s.rebuildError);
  const tailReadRevision = useWorkbench(s => s.tailReadRevision);
  const unreadRevision = useWorkbench(s => s.unreadRevision);
  const scroll = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const modeRef = useRef<Mode>("following");
  const anchorsRef = useRef<Anchor[]>([]);
  const expandedRef = useRef<string[]>([]);
  const unreadRef = useRef(new Set<string>());
  const pointerDown = useRef(false);
  const pointerDownTop = useRef<number|undefined>(undefined);
  const followDespiteSelection = useRef(false);
  const editorLayoutIntent = useRef(false);
  const expectedTop = useRef<number|undefined>(undefined);
  const lastTop = useRef(0);
  const lastMaxTop = useRef(0);
  const touchY = useRef<number|undefined>(undefined);
  const inFlight = useRef<Promise<void>|undefined>(undefined);
  const pendingJumpRef = useRef<{ itemId: string; smooth?: boolean; expiresAt: number } | null>(null);
  const sessionRef = useRef("");
  const requestRef = useRef<(explicit?:boolean)=>Promise<void>>(() => Promise.resolve());
  const [detached,setDetached] = useState(false);
  const [newCount,setNewCount] = useState(0);
  const [historyState,setHistoryState] = useState<HistoryState>("idle");
  const historyStateRef = useRef<HistoryState>("idle");
  const scrollPulseTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const setMode = useCallback((mode:Mode) => {
    modeRef.current = mode;
    setDetached(mode !== "following");
    threadReadingPosition(nodeId,threadId,{
      anchors:anchorsRef.current,
      expanded:expandedRef.current,
      detached:mode === "detached",
      ...(mode === "detached" ? { unreadIds: [...unreadRef.current] } : {}),
    });
  },[nodeId,threadId]);
  const setHistory = useCallback((state:HistoryState) => {
    historyStateRef.current = state;
    setHistoryState(state);
  },[]);
  const clearUnread = useCallback(() => {
    unreadRef.current.clear();
    setNewCount(0);
  },[]);
  const selectionActive = useCallback(() => {
    const selection = window.getSelection();
    const root = content.current;
    return !!selection && !selection.isCollapsed && !!root && (root.contains(selection.anchorNode) || root.contains(selection.focusNode));
  },[]);
  const writeTop = useCallback((top:number) => {
    const view = scroll.current;
    if (!view) return;
    view.scrollTop = top;
    expectedTop.current = view.scrollTop;
    lastTop.current = view.scrollTop;
    lastMaxTop.current = Math.max(0, view.scrollHeight - view.clientHeight);
  },[]);
  const bottomTop = useCallback(() => {
    const view = scroll.current;
    return view ? view.scrollHeight : 0;
  },[]);
  const atBottom = useCallback(() => {
    const view = scroll.current;
    if (!view) return false;
    const gap = view.scrollHeight - view.scrollTop - view.clientHeight;
    if (Math.abs(gap) > 2) return false;
    const lastBottom = lastLaidOutBottom(view);
    return lastBottom === undefined || (lastBottom >= 0 && lastBottom <= view.clientHeight + 2);
  },[]);
  const captureAnchors = useCallback(() => {
    const view = scroll.current;
    if (!view) return [] as Anchor[];
    return anchorCandidates(visibleLayoutRows(view),view);
  },[]);
  const readExpanded = useCallback(() => {
    const tokens = new Set<string>();
    for (const row of content.current?.querySelectorAll<HTMLDetailsElement>("details[data-transcript-details-id]") ?? []) {
      if (!row.open) continue;
      if (row.dataset.transcriptDetailsId) tokens.add(row.dataset.transcriptDetailsId);
      for (const sId of parseStepIds(row.dataset.stepIds)) tokens.add("step:" + sId);
      for (const tId of parseStepIds(row.dataset.thoughtStepIds)) tokens.add("thought:" + tId);
    }
    return [...tokens];
  },[]);
  const restoreExpanded = useCallback(() => {
    if (!expandedRef.current.length) return;
    const wanted = new Set(expandedRef.current);
    for (const row of content.current?.querySelectorAll<HTMLDetailsElement>("details[data-transcript-details-id]") ?? []) {
      if (
        (row.dataset.transcriptDetailsId && wanted.has(row.dataset.transcriptDetailsId)) ||
        parseStepIds(row.dataset.stepIds).some(id => wanted.has("step:" + id)) ||
        parseStepIds(row.dataset.thoughtStepIds).some(id => wanted.has("thought:" + id))
      ) {
        row.open = true;
      }
    }
  },[]);
  const savePositionRafRef = useRef<number>(0);
  const savePosition = useCallback((detachedMode = modeRef.current === "detached") => {
    const anchors = captureAnchors();
    anchorsRef.current = anchors.length ? anchors : anchorsRef.current;
    if (content.current) expandedRef.current = readExpanded();
    threadReadingPosition(nodeId,threadId,{
      anchors:anchorsRef.current,
      expanded:expandedRef.current,
      detached:detachedMode,
      ...(detachedMode ? { unreadIds: [...unreadRef.current] } : {}),
    });
  },[captureAnchors,nodeId,readExpanded,threadId]);
  const scheduleSavePosition = useCallback((detachedMode?: boolean) => {
    if (savePositionRafRef.current) return;
    if (typeof requestAnimationFrame === "function") {
      savePositionRafRef.current = requestAnimationFrame(() => {
        savePositionRafRef.current = 0;
        savePosition(modeRef.current === "detached");
      });
    } else {
      savePosition(detachedMode ?? modeRef.current === "detached");
    }
  }, [savePosition]);
  const restoreAnchors = useCallback(() => {
    const view = scroll.current;
    if (!view) return false;
    const rows = visibleLayoutRows(view);
    if (!anchorsRef.current.length) {
      const fresh = anchorCandidates(rows, view);
      if (fresh.length) anchorsRef.current = fresh;
      return false;
    }
    for (const saved of anchorsRef.current) {
      const row = rows.find(r => r.id === saved.id);
      if (!row) continue;
      const delta = row.top - saved.offset;
      if (Math.abs(delta) > 0.5) writeTop(view.scrollTop + delta);
      return true;
    }
    const fallback = anchorCandidates(rows, view);
    if (fallback.length) anchorsRef.current = fallback;
    return false;
  },[writeTop]);
  const finishAtBottom = useCallback(() => {
    if (savePositionRafRef.current && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(savePositionRafRef.current);
      savePositionRafRef.current = 0;
    }
    const wasDetachedOrReturning = modeRef.current === "detached" || modeRef.current === "returning";
    pointerDownTop.current = undefined;
    clearUnread();
    setMode("following");
    setDetached(false);
    if (wasDetachedOrReturning) {
      flushDetachedTailIfNeeded(nodeId, threadId);
    }
  },[clearUnread,nodeId,setMode,threadId]);
  const detach = useCallback(() => {
    followDespiteSelection.current = false;
    editorLayoutIntent.current = false;
    pointerDownTop.current = undefined;
    const wasDetached = modeRef.current === "detached";
    if (!wasDetached) clearUnread();
    const anchors = captureAnchors();
    anchorsRef.current = anchors.length ? anchors : anchorsRef.current;
    if (content.current) expandedRef.current = readExpanded();
    modeRef.current = "detached";
    setDetached(true);
    threadReadingPosition(nodeId, threadId, {
      anchors: anchorsRef.current,
      expanded: expandedRef.current,
      detached: true,
      unreadIds: [...unreadRef.current],
    });
  },[captureAnchors,clearUnread,nodeId,readExpanded,threadId]);
  const checkPointerDragDetach = useCallback(() => {
    const view = scroll.current;
    if (view && pointerDownTop.current !== undefined && view.scrollTop < pointerDownTop.current - 0.5 && !atBottom()) {
      detach();
      return true;
    }
    return false;
  },[atBottom,detach]);
  const findJumpTarget = useCallback((view: HTMLElement, itemId: string): HTMLElement | null => {
    for (const el of view.querySelectorAll<HTMLElement>("[data-item-id]")) {
      if (el.dataset.itemId === itemId) return el;
    }
    return null;
  }, []);
  const alignViewToElement = useCallback((view: HTMLElement, el: HTMLElement) => {
    const viewRect = view.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    const delta = elRect.top - viewRect.top - view.clientTop;
    if (Math.abs(delta) > 1) {
      writeTop(Math.max(0, view.scrollTop + delta));
    }
  }, [writeTop]);
  const followContent = useCallback(() => {
    const view = scroll.current;
    if (!view) return;
    if (checkPointerDragDetach()) return;
    const activeJump = pendingJumpRef.current;
    if (activeJump) {
      if (Date.now() > activeJump.expiresAt) {
        pendingJumpRef.current = null;
      } else {
        if (!activeJump.smooth) {
          const target = findJumpTarget(view, activeJump.itemId);
          if (target) alignViewToElement(view, target);
        }
        return;
      }
    }
    if (modeRef.current === "returning") {
      if (atBottom()) finishAtBottom();
      else {
        const top = bottomTop();
        if (expectedTop.current !== top && typeof view.scrollTo === "function") {
          expectedTop.current = top;
          view.scrollTo({top,behavior:"smooth"});
        }
      }
      return;
    }
    if (modeRef.current === "detached") {
      restoreAnchors();
      return;
    }
    if (pointerDown.current || (selectionActive() && !followDespiteSelection.current)) {
      if (modeRef.current === "following") setMode("suspended");
      return;
    }
    if (modeRef.current === "suspended") setMode("following");
    writeTop(bottomTop());
    finishAtBottom();
  },[atBottom,bottomTop,checkPointerDragDetach,finishAtBottom,restoreAnchors,selectionActive,setMode,writeTop]);

  const requestHistory = useCallback((explicit = false) => {
    const canRun = Boolean(oldestPageCursor) || (explicit && rebuildError);
    const hasContentOrPrev = items.length > 0 || Boolean(oldestPageCursor?.startsWith("__prev_thread__:"));
    if (!canRun || loading || detailError || !hasContentOrPrev) return Promise.resolve();
    if (inFlight.current) return inFlight.current;
    if ((historyStateRef.current === "error" || rebuildError) && !explicit) return Promise.resolve();
    if (historyStateRef.current === "loading") return inFlight.current ?? Promise.resolve();
    setHistory("loading");
    const request = loadEarlierMessages(() => {
      savePosition();
    },() => {
      const view = scroll.current;
      return view ? viewportReadingIds(view) : [];
    });
    inFlight.current = request;
    request.then(() => {
      if (inFlight.current === request) setHistory("idle");
    },() => {
      if (inFlight.current === request) setHistory("error");
    }).finally(() => {
      if (inFlight.current === request) inFlight.current = undefined;
    });
    return request;
  },[detailError,items.length,loading,oldestPageCursor,rebuildError,savePosition,setHistory]);
  requestRef.current = requestHistory;
  const retry = useCallback(() => requestHistory(true),[requestHistory]);

  const lastLayoutInputsRef = useRef<{ session: string; items: readonly TranscriptItem[]; rebuildError: boolean; unreadRevision: number } | null>(null);
  useLayoutEffect(() => {
    const session = JSON.stringify([nodeId,threadId]);
    const prevInputs = lastLayoutInputsRef.current;
    const sameInputs = Boolean(
      prevInputs &&
      prevInputs.session === session &&
      prevInputs.items === items &&
      prevInputs.rebuildError === rebuildError &&
      prevInputs.unreadRevision === unreadRevision,
    );
    lastLayoutInputsRef.current = { session, items, rebuildError, unreadRevision };
    if (sessionRef.current !== session) {
      sessionRef.current = session;
      pendingJumpRef.current = null;
      inFlight.current = undefined;
      setHistory(rebuildError ? "error" : "idle");
      const saved = threadReadingPosition(nodeId,threadId);
      anchorsRef.current = saved?.anchors ?? [];
      expandedRef.current = saved?.expanded ?? [];
      if (saved?.detached && saved.anchors.length) {
        unreadRef.current = new Set(saved.unreadIds ?? []);
        setNewCount(unreadRef.current.size);
        modeRef.current = "detached";
        setDetached(true);
      } else {
        unreadRef.current.clear();
        setNewCount(0);
        setMode("following");
      }
    } else if (modeRef.current === "detached" || modeRef.current === "returning") {
      const saved = threadReadingPosition(nodeId, threadId);
      if (saved?.detached && saved.unreadIds) {
        unreadRef.current = new Set(saved.unreadIds);
        setNewCount(unreadRef.current.size);
      }
    }
    if (sameInputs && typeof requestAnimationFrame === "function") {
      const raf = requestAnimationFrame(() => {
        restoreExpanded();
        followContent();
      });
      return () => cancelAnimationFrame(raf);
    }
    restoreExpanded();
    followContent();
  },[followContent,items,nodeId,rebuildError,restoreExpanded,setHistory,setMode,threadId,unreadRevision]);

  useEffect(() => {
    if (rebuildError) setHistory("error");
  },[rebuildError,setHistory]);

  // Re-consume pending top-sentinel intent once an active tail read finishes (T2-07)
  useEffect(() => {
    const hasContentOrPrev = items.length > 0 || Boolean(oldestPageCursor?.startsWith("__prev_thread__:"));
    if (loading || detailError || rebuildError || !oldestPageCursor || !hasContentOrPrev) return;
    if (content.current?.querySelector('[data-testid="transcript-expand-older"]')) return;
    const view = scroll.current;
    if (!view) return;
    const target = sentinel.current;
    const viewRect = view.getBoundingClientRect();
    const nearTop =
      view.scrollTop < view.clientHeight ||
      Boolean(
        target &&
          view.clientHeight > 0 &&
          target.getBoundingClientRect().bottom >= viewRect.top - view.clientHeight &&
          target.getBoundingClientRect().top <= viewRect.bottom + view.clientHeight,
      );
    if (nearTop) void requestRef.current(false);
  },[tailReadRevision,loading,detailError,rebuildError,oldestPageCursor,items.length,nodeId,threadId]);

  // Reconcile detached unread pill count on store-level rebuild / pruning / hot-switch (T2-14)
  useEffect(() => {
    if (modeRef.current !== "detached" && modeRef.current !== "returning") return;
    const saved = threadReadingPosition(nodeId, threadId);
    if (!saved?.detached || !saved.unreadIds) return;
    unreadRef.current = new Set(saved.unreadIds);
    setNewCount(unreadRef.current.size);
  },[unreadRevision,nodeId,threadId]);

  useEffect(() => {
    const root = content.current;
    const onAssetLoad = () => followContent();
    root?.addEventListener("load", onAssetLoad, true);
    if (typeof ResizeObserver === "undefined") {
      return () => root?.removeEventListener("load", onAssetLoad, true);
    }
    const observer = new ResizeObserver(() => {
      followContent();
    });
    if (root) observer.observe(root);
    if (scroll.current) observer.observe(scroll.current);
    return () => {
      root?.removeEventListener("load", onAssetLoad, true);
      observer.disconnect();
    };
  },[followContent,restoreExpanded]);

  useEffect(() => {
    const editorKey = (event:KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      if (!target?.closest('[data-testid="chat-composer-dock"]')) return;
      if (modeRef.current === "following") editorLayoutIntent.current = true;
    };
    const readingPointer = (event:PointerEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : undefined;
      if (target?.closest('[data-chat-scroll],[data-testid="sticky-prompt"],nav[aria-label="用户消息刻度"]')) editorLayoutIntent.current = false;
    };
    document.addEventListener("keydown",editorKey,true);
    document.addEventListener("pointerdown",readingPointer,true);
    return () => {
      document.removeEventListener("keydown",editorKey,true);
      document.removeEventListener("pointerdown",readingPointer,true);
    };
  },[]);

  useEffect(() => {
    const release = () => {
      pointerDown.current = false;
      if (checkPointerDragDetach()) return;
      pointerDownTop.current = undefined;
      if (modeRef.current === "suspended" && !selectionActive()) followContent();
      else if (modeRef.current === "detached") savePosition(true);
    };
    const selection = () => {
      if (selectionActive()) {
        if (modeRef.current === "following" && !followDespiteSelection.current) setMode("suspended");
      } else if (modeRef.current === "suspended" && !pointerDown.current) followContent();
    };
    window.addEventListener("pointerup",release);
    window.addEventListener("pointercancel",release);
    window.addEventListener("blur",release);
    document.addEventListener("selectionchange",selection);
    return () => {
      window.removeEventListener("pointerup",release);
      window.removeEventListener("pointercancel",release);
      window.removeEventListener("blur",release);
      document.removeEventListener("selectionchange",selection);
    };
  },[checkPointerDragDetach,followContent,savePosition,selectionActive,setMode]);

  useEffect(() => {
    const root = content.current;
    if (!root) return;
    const toggle = (event:Event) => {
      const row = event.target instanceof HTMLDetailsElement ? event.target : undefined;
      if (!row?.dataset.transcriptDetailsId || !root.contains(row)) return;
      expandedRef.current = readExpanded();
      threadReadingPosition(nodeId,threadId,{
        anchors:anchorsRef.current,
        expanded:expandedRef.current,
        detached:modeRef.current === "detached",
        ...(modeRef.current === "detached" ? { unreadIds: [...unreadRef.current] } : {}),
      });
    };
    root.addEventListener("toggle",toggle,true);
    return () => root.removeEventListener("toggle",toggle,true);
  },[nodeId,readExpanded,threadId]);

  useEffect(() => subscribeVisibleTranscriptItems(event => {
    if (event.nodeId !== nodeId || event.threadId !== threadId) return;
    if (modeRef.current !== "detached" && modeRef.current !== "returning") return;
    const saved = threadReadingPosition(nodeId, threadId);
    if (saved?.detached && saved.baselineIds?.includes(event.itemId)) return;
    if (unreadRef.current.has(event.itemId)) return;
    unreadRef.current.add(event.itemId);
    setNewCount(unreadRef.current.size);
    threadReadingPosition(nodeId, threadId, {
      anchors: anchorsRef.current,
      expanded: expandedRef.current,
      detached: modeRef.current === "detached",
      unreadIds: [...unreadRef.current],
    });
  }),[nodeId,threadId]);

  useEffect(() => {
    const view = scroll.current;
    const target = sentinel.current;
    if (!view || !target || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(entries => {
      if (content.current?.querySelector('[data-testid="transcript-expand-older"]')) return;
      if (entries.some(entry => entry.isIntersecting)) void requestRef.current(false);
    },{root:view,rootMargin:"100% 0px 0px 0px",threshold:0});
    observer.observe(target);
    return () => observer.disconnect();
  },[nodeId,threadId]);

  useEffect(() => {
    const view = scroll.current;
    if (!view) return;
    const onCompensated = () => {
      lastTop.current = view.scrollTop;
      lastMaxTop.current = Math.max(0, view.scrollHeight - view.clientHeight);
      expectedTop.current = view.scrollTop;
      const activeJump = pendingJumpRef.current;
      if (activeJump && Date.now() <= activeJump.expiresAt && !activeJump.smooth) {
        const target = findJumpTarget(view, activeJump.itemId);
        if (target) alignViewToElement(view, target);
        return;
      }
      if (modeRef.current === "detached") {
        const anchors = captureAnchors();
        if (anchors.length) anchorsRef.current = anchors;
      }
    };
    const onManualJump = (event: Event) => {
      const detail = (event as CustomEvent<{ itemId?: string; smooth?: boolean }>).detail;
      if (!detail?.itemId) return;
      if (savePositionRafRef.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(savePositionRafRef.current);
        savePositionRafRef.current = 0;
      }
      pointerDown.current = false;
      pointerDownTop.current = undefined;
      followDespiteSelection.current = false;
      editorLayoutIntent.current = false;
      anchorsRef.current = [];
      pendingJumpRef.current = {
        itemId: detail.itemId,
        smooth: detail.smooth,
        expiresAt: Date.now() + 2500,
      };
      modeRef.current = "detached";
      setDetached(true);
      threadReadingPosition(nodeId, threadId, {
        anchors: [],
        expanded: expandedRef.current,
        detached: true,
        unreadIds: [...unreadRef.current],
      });
    };
    const onManualJumpSettled = (event: Event) => {
      const detail = (event as CustomEvent<{ itemId?: string }>).detail;
      const activeJump = pendingJumpRef.current;
      if (!activeJump || (detail?.itemId && detail.itemId !== activeJump.itemId)) return;
      if (!activeJump.smooth) {
        const target = findJumpTarget(view, activeJump.itemId);
        if (target) alignViewToElement(view, target);
      }
      pendingJumpRef.current = null;
      savePosition(true);
    };
    const onWindowExhausted = () => {
      const hasContentOrPrev = items.length > 0 || Boolean(oldestPageCursor?.startsWith("__prev_thread__:"));
      if (loading || detailError || rebuildError || !oldestPageCursor || !hasContentOrPrev) return;
      if (content.current?.querySelector('[data-testid="transcript-expand-older"]')) return;
      if (view.scrollTop <= Math.max(320, view.clientHeight)) void requestRef.current(false);
    };
    view.addEventListener("syn:transcript-scroll-compensated", onCompensated);
    view.addEventListener("syn:transcript-jump", onManualJump);
    view.addEventListener("syn:transcript-jump-settled", onManualJumpSettled);
    view.addEventListener("syn:transcript-window-exhausted", onWindowExhausted);
    return () => {
      view.removeEventListener("syn:transcript-scroll-compensated", onCompensated);
      view.removeEventListener("syn:transcript-jump", onManualJump);
      view.removeEventListener("syn:transcript-jump-settled", onManualJumpSettled);
      view.removeEventListener("syn:transcript-window-exhausted", onWindowExhausted);
    };
  },[alignViewToElement,captureAnchors,detailError,findJumpTarget,items.length,loading,nodeId,oldestPageCursor,rebuildError,savePosition,threadId]);

  useEffect(() => () => {
    if (scrollPulseTimerRef.current) {
      clearTimeout(scrollPulseTimerRef.current);
      scrollPulseTimerRef.current = undefined;
    }
    if (savePositionRafRef.current && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(savePositionRafRef.current);
      savePositionRafRef.current = 0;
    }
    savePosition(modeRef.current === "detached");
  },[savePosition]);

  const toBottom = useCallback((opts?:{smooth?:boolean}) => {
    const view = scroll.current;
    if (!view) return;
    flushDetachedTailIfNeeded(nodeId, threadId);
    pendingJumpRef.current = null;
    view.dispatchEvent(new CustomEvent("syn:transcript-jump-cancel"));
    pointerDown.current = false;
    pointerDownTop.current = undefined;
    followDespiteSelection.current = true;
    if (atBottom()) {
      finishAtBottom();
      return;
    }
    const top = bottomTop();
    if (opts?.smooth && typeof view.scrollTo === "function") {
      setMode("returning");
      expectedTop.current = top;
      view.scrollTo({top,behavior:"smooth"});
    } else {
      writeTop(top);
      finishAtBottom();
    }
  },[atBottom,bottomTop,finishAtBottom,nodeId,setMode,threadId,writeTop]);

  const scrollProps = {
    onPointerDown: () => {
      pendingJumpRef.current = null;
      followDespiteSelection.current = false;
      editorLayoutIntent.current = false;
      pointerDown.current = true;
      pointerDownTop.current = scroll.current?.scrollTop;
      if (modeRef.current === "following") setMode("suspended");
    },
    onWheel: (event:React.WheelEvent<HTMLDivElement>) => {
      pendingJumpRef.current = null;
      editorLayoutIntent.current = false;
      if (event.deltaY < 0) detach();
    },
    onTouchStart: (event:React.TouchEvent<HTMLDivElement>) => {
      pendingJumpRef.current = null;
      editorLayoutIntent.current = false;
      touchY.current = event.touches[0]?.clientY;
    },
    onTouchMove: (event:React.TouchEvent<HTMLDivElement>) => {
      pendingJumpRef.current = null;
      const y = event.touches[0]?.clientY;
      if (y !== undefined && touchY.current !== undefined && y > touchY.current + 1) detach();
      touchY.current = y;
    },
    onKeyDown: (event:React.KeyboardEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      pendingJumpRef.current = null;
      editorLayoutIntent.current = false;
      if (event.key === "ArrowUp" || event.key === "PageUp") detach();
    },
    onScroll: () => {
      const view = scroll.current;
      if (!view) return;
      const top = view.scrollTop;
      const previous = lastTop.current;
      const prevMaxTop = lastMaxTop.current;
      const expected = expectedTop.current;
      const programmatic = expected !== undefined && Math.abs(top - expected) <= 1;
      const moved = Math.abs(top - previous) > 0.5;
      const maxTop = Math.max(0, view.scrollHeight - view.clientHeight);
      const clampedLayoutMove = moved && top === Math.min(previous, maxTop);
      const editorLayoutMove = editorLayoutIntent.current && moved;
      const layoutGrowthFromBottom =
        modeRef.current === "following" &&
        !pointerDown.current &&
        prevMaxTop > 0 &&
        Math.abs(previous - prevMaxTop) <= 2 &&
        maxTop > prevMaxTop;
      if (layoutGrowthFromBottom || editorLayoutMove) {
        lastTop.current = top;
        lastMaxTop.current = maxTop;
        if (modeRef.current === "following" && !pointerDown.current) followContent();
        return;
      }
      if (
        !programmatic &&
        moved &&
        !clampedLayoutMove &&
        ((modeRef.current === "following" && !atBottom() && (top < previous - 0.5 || prevMaxTop === 0)) ||
          (top < previous - 0.5 && (modeRef.current === "suspended" || modeRef.current === "returning")))
      ) {
        detach();
      }
      lastTop.current = top;
      lastMaxTop.current = maxTop;
      if (moved) {
        view.setAttribute("data-scrolling", "true");
        if (scrollPulseTimerRef.current) clearTimeout(scrollPulseTimerRef.current);
        scrollPulseTimerRef.current = setTimeout(() => {
          view.removeAttribute("data-scrolling");
          scrollPulseTimerRef.current = undefined;
        }, 800);
      }
      const activeJump = pendingJumpRef.current;
      const jumpActive = Boolean(activeJump && Date.now() <= activeJump.expiresAt);
      if (atBottom() && !jumpActive) finishAtBottom();
      else if (modeRef.current === "following" && (pointerDown.current || (selectionActive() && !followDespiteSelection.current))) setMode("suspended");
      if (modeRef.current === "detached" && moved && !programmatic && !jumpActive) {
        const liveAnchors = captureAnchors();
        if (liveAnchors.length) anchorsRef.current = liveAnchors;
        scheduleSavePosition(true);
      }
      if ((items.length || oldestPageCursor?.startsWith("__prev_thread__:")) && top < view.clientHeight && !content.current?.querySelector('[data-testid="transcript-expand-older"]')) {
        void requestRef.current(false);
      }
    },
  };

  return {scroll,content,sentinel,detached,newCount,retry,historyState,toBottom,scrollProps};
}
