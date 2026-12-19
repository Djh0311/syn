import type { UnifiedThreadStatus } from "../../../shared/threadDisplayStatus";
import { threadReadingPosition } from "../../store/transcriptReadTracker";
import { createPortal } from "react-dom";
import { assistantSelection, type QuoteItem } from "../../store/quoteSelection";
import { Component, memo, useCallback, useEffect, useLayoutEffect, useMemo, useState, useRef, type RefObject, type ReactNode } from "react";
import { sanitizeErrorText, type PendingApproval, type TranscriptItem } from "../../../shared/protocol";
import { groupTranscriptTurns, processGroupKey, type ProcessGroup } from "../../store/transcriptView";
import { cn } from "../../ui";
import {
  agyRetries,
  projectAssistantBlocksForView,
  stripThinking,
  summarizeToolOutput,
} from "./chatTranscriptHelpers";
import {
  ApprovalCard,
  AssistantMessageRow,
  ErrorEnvelopeView,
  ProcessGroupRow,
  UserMessageRow,
} from "./chatTranscriptRows";

export {
  ApprovalCard,
  ErrorEnvelopeView,
  projectAssistantBlocksForView,
  stripThinking,
  summarizeToolOutput,
};

export interface ChatTranscriptProps {
  items: TranscriptItem[];
  /** Approvals still waiting on this thread; rendered as cards you can answer in place (full view only). */
  pending?: PendingApproval[];
  online?: boolean;
  /** Machine of the thread, used when a referenced conversation chip is clicked. */
  nodeId?: string;
  projectId?: string;
  threadId?: string;
  /** Failure already shown in its own card below the transcript, so the identical error line is not repeated. */
  failure?: string;
  displayStatus?: UnifiedThreadStatus;
  compact?: boolean;
  agy?: boolean;
  onRetryInterrupted?: () => void;
  onQuote?: (quote: QuoteItem) => void;
  onFork?: (itemId: string) => void;
  onEdit?: (item: Extract<TranscriptItem, { type: "user" }>) => void;
  onOpenSubagent?: (subagentThreadId: string) => void;
  /** Optional item ID that must be revealed inside the mounted tail window (e.g., TurnScrubber / Ctrl+K jump). */
  revealItemId?: string;
  revealSeq?: number;
}

type PreserveProps = { root: RefObject<HTMLDivElement | null>; children: ReactNode };
type SavedTranscriptRange = { a: Node; i: number; f: Node; j: number; text: string };
function rangeOffsetLimit(node: Node) {
  return node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE
    ? node.textContent?.length ?? 0
    : node.childNodes.length;
}
class PreserveTranscriptRange extends Component<PreserveProps> {
  render() {
    return this.props.children;
  }
  getSnapshotBeforeUpdate(): SavedTranscriptRange | null {
    const s = window.getSelection();
    if (!s || s.isCollapsed || !this.props.root.current?.contains(s.anchorNode) || !this.props.root.current.contains(s.focusNode))
      return null;
    return { a: s.anchorNode!, i: s.anchorOffset, f: s.focusNode!, j: s.focusOffset, text: s.toString() };
  }
  componentDidUpdate(_p: Readonly<PreserveProps>, _state: unknown, p: SavedTranscriptRange | null) {
    if (!p || !p.a.isConnected || !p.f.isConnected) return;
    if (p.i > rangeOffsetLimit(p.a) || p.j > rangeOffsetLimit(p.f)) return;
    const s = window.getSelection();
    if (!s || (s.anchorNode === p.a && s.focusNode === p.f && s.anchorOffset === p.i && s.focusOffset === p.j)) return;
    const range = document.createRange();
    try {
      const backward = p.a === p.f ? p.i > p.j : !!(p.a.compareDocumentPosition(p.f) & Node.DOCUMENT_POSITION_PRECEDING);
      range.setStart(backward ? p.f : p.a, backward ? p.j : p.i);
      range.setEnd(backward ? p.a : p.f, backward ? p.i : p.j);
      if (range.toString() !== p.text) return;
      s.setBaseAndExtent(p.a, p.i, p.f, p.j);
    } catch {
      /* Stale DOM endpoints are abandoned without touching the live selection. */
    }
  }
}

function AutoCloseoutReceipt({ prompt, label, waiting, reveal, retry, children }: {
  prompt: Extract<TranscriptItem, { type: "user" }>; label: string; waiting: boolean; reveal: boolean; retry?: () => void; children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(reveal);
  useEffect(() => { if (reveal) setExpanded(true); }, [reveal]);
  const open = waiting || expanded;
  return (
    <div data-auto-closeout="true" data-transcript-item-id={prompt.itemId}
      className="min-w-0 rounded-lg border border-border/60 px-3 py-2 text-xs text-muted-foreground">
      <button className="block max-w-full truncate hover:text-foreground" type="button" aria-expanded={open}
        disabled={waiting} onClick={() => setExpanded(!open)}>
        自动收尾{prompt.retryOf ? "重试" : ""} · {label} · {open ? "记录已展开" : "查看记录 ›"}
      </button>
      {open && <div className="mt-2 space-y-3 text-foreground">
        <time dateTime={prompt.createdAt}>{new Date(prompt.createdAt).toLocaleString()}</time>
        {children}
        {retry && <button type="button" className="text-primary hover:underline" onClick={retry}>重试本次自动收尾</button>}
      </div>}
    </div>
  );
}

function ReadOnlyCloseoutReminder({ message, compact }: { message: string; compact: boolean }) {
  return (
    <details
      data-auto-closeout-readonly="true"
      className={cn(
        "min-w-0 max-w-full rounded-xl border border-warn/30 bg-warn/10",
        compact ? "px-2 py-1.5 text-[11px]" : "px-3 py-2.5 text-xs",
      )}
    >
      <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1 text-warn [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1 truncate">自动收尾已跳过 · 需手动核对</span>
        <span aria-hidden="true" className="shrink-0">›</span>
      </summary>
      <p className="mt-2 whitespace-pre-wrap break-words text-foreground [overflow-wrap:anywhere]">{message}</p>
    </details>
  );
}

export const ChatTranscript = memo(function ChatTranscript({
  items,
  pending = [],
  online = true,
  nodeId,
  projectId,
  threadId,
  failure, displayStatus,
  compact = false,
  agy = false,
  onRetryInterrupted,
  onQuote,
  onFork,
  onEdit,
  onOpenSubagent,
  revealItemId,
}: ChatTranscriptProps) {
  const root = useRef<HTMLDivElement>(null);
  const processKeys = useRef(new Map<string, string>());

  const { latestId, lastAssistantId, lastTurnFailed, duplicateError, grouped, turnFinalFlags } = useMemo(() => {
    const latestItem = items.findLast((i) => i.type === "assistant" || (i.type === "user" && !i.hidden));
    const lastAsstIndex = items.findLastIndex((i) => {
      if (i.type !== "assistant") return false;
      const blocks = i.contentBlocks;
      const projectedBlocks = blocks?.length ? projectAssistantBlocksForView(blocks, { compact, agy }) : undefined;
      const { details, body } = agy ? agyRetries(i.text) : { details: [], body: i.text };
      const text = compact ? stripThinking(body) : body;
      const hasBlocksToRender = Boolean(projectedBlocks && projectedBlocks.length > 0);
      return Boolean(text || details.length || hasBlocksToRender);
    });
    const lastAsst = lastAsstIndex >= 0 ? items[lastAsstIndex].itemId : undefined;
    const hasTrailingError =
      lastAsstIndex >= 0 && items.slice(lastAsstIndex + 1).some((i) => i.type === "system_error");
    const turnFailed = Boolean(failure) || hasTrailingError;
    const lastError = failure ? items.findLast((i) => i.type === "system_error") : undefined;
    const dupErr =
      lastError?.type === "system_error" && lastError.message.trim() === failure!.trim() ? lastError.itemId : undefined;
    const g = groupTranscriptTurns(items);
    const finals = new Array<boolean>(g.length).fill(false);
    for (let gi = 0; gi < g.length; gi++) {
      if (g[gi].type !== "assistant") continue;
      let isFinal = true;
      for (let k = gi + 1; k < g.length; k++) {
        const next = g[k];
        if (next.type === "system_error" || next.type === "subagent_notice" || (next.type === "user" && next.hidden))
          continue;
        if (next.type === "user") break;
        isFinal = false;
        break;
      }
      finals[gi] = isFinal;
    }
    return {
      latestId: latestItem?.itemId,
      lastAssistantId: lastAsst,
      lastTurnFailed: turnFailed,
      duplicateError: dupErr,
      grouped: g,
      turnFinalFlags: finals,
    };
  }, [items, compact, agy, failure]);

  const TAIL_WINDOW_THRESHOLD = 31;
  const ITEMS_WINDOW_THRESHOLD = 36;
  const INITIAL_TAIL_GROUPS = 28;
  const EXPAND_OLDER_GROUPS = 24;
  const shouldWindowTail = !compact && (grouped.length > TAIL_WINDOW_THRESHOLD || items.length > ITEMS_WINDOW_THRESHOLD);
  const firstItemId = items[0]?.itemId;
  const revealGroupIndex = useMemo(() => {
    const saved = nodeId && threadId && !compact ? threadReadingPosition(nodeId, threadId) : undefined;
    const target = revealItemId ?? (saved?.detached ? saved.anchors[0]?.id : undefined);
    if (!target) return -1;
    return grouped.findIndex((g) =>
      g.type === "process"
        ? "summary-" + processGroupKey(g) === target || g.steps.some((s) => s.itemId === target)
        : g.itemId === target,
    );
  }, [grouped, revealItemId, nodeId, threadId, compact]);
  const [windowState, setWindowState] = useState(() => {
    const baseStart = shouldWindowTail ? Math.max(0, grouped.length - INITIAL_TAIL_GROUPS) : 0;
    const initialStart = revealGroupIndex >= 0 && revealGroupIndex < baseStart ? revealGroupIndex : baseStart;
    return {
      threadId,
      initialized: items.length > 0,
      firstItemId,
      start: initialStart,
    };
  });
  let activeStart = windowState.start;
  if (windowState.threadId !== threadId) {
    const baseStart = shouldWindowTail ? Math.max(0, grouped.length - INITIAL_TAIL_GROUPS) : 0;
    const nextStart = revealGroupIndex >= 0 && revealGroupIndex < baseStart ? revealGroupIndex : baseStart;
    activeStart = nextStart;
    setWindowState({ threadId, initialized: items.length > 0, firstItemId, start: nextStart });
  } else if (!windowState.initialized && items.length > 0) {
    const baseStart = shouldWindowTail ? Math.max(0, grouped.length - INITIAL_TAIL_GROUPS) : 0;
    const nextStart = revealGroupIndex >= 0 && revealGroupIndex < baseStart ? revealGroupIndex : baseStart;
    activeStart = nextStart;
    setWindowState({ threadId, initialized: true, firstItemId, start: nextStart });
  } else if (windowState.initialized && windowState.firstItemId && firstItemId && windowState.firstItemId !== firstItemId && windowState.start > 0) {
    // History page was explicitly prepended: reveal prepended older messages immediately.
    activeStart = 0;
    setWindowState({ threadId, initialized: true, firstItemId, start: 0 });
  } else if (revealGroupIndex >= 0 && revealGroupIndex < activeStart) {
    // Reveal an already-loaded item targeted by TurnScrubber or CommandPalette jump.
    activeStart = revealGroupIndex;
    setWindowState({ threadId, initialized: true, firstItemId, start: revealGroupIndex });
  } else if (!shouldWindowTail && windowState.start !== 0) {
    activeStart = 0;
    setWindowState({ threadId, initialized: items.length > 0, firstItemId, start: 0 });
  } else if (windowState.firstItemId !== firstItemId) {
    setWindowState({ ...windowState, firstItemId });
  }

  let startIndex = shouldWindowTail ? Math.min(activeStart, grouped.length) : 0;
  const tailSentinelRef = useRef<HTMLDivElement>(null);
  const expandingRef = useRef(false);
  // Keep the initiating record mounted if the viewport boundary splits a maintenance turn.
  for (let i = startIndex - 1; i >= 0; --i) {
    const prior = grouped[i];
    if (prior.type !== "user") continue;
    if (prior.createdBy === "harness_closeout_auto") startIndex = i;
    break;
  }
  const pendingScrollCompRef = useRef<{
    scrollEl: HTMLElement;
    prevScrollHeight: number;
    prevScrollTop: number;
    targetStart: number;
  } | null>(null);
  const prevStartRef = useRef(startIndex);

  const findScrollContainer = useCallback((): HTMLElement | null => {
    const el = root.current;
    if (!el) return null;
    const chatScroll = el.closest<HTMLElement>("[data-chat-scroll]");
    if (chatScroll) return chatScroll;
    let cur: HTMLElement | null = el.parentElement;
    while (cur) {
      const style = typeof getComputedStyle === "function" ? getComputedStyle(cur) : undefined;
      const oy = style?.overflowY;
      if (oy === "auto" || oy === "scroll") return cur;
      if (cur.scrollHeight > cur.clientHeight && cur.clientHeight > 0) return cur;
      cur = cur.parentElement;
    }
    return null;
  }, []);

  const expandOlderBatch = useCallback(() => {
    if (startIndex <= 0 || expandingRef.current) return;
    const scrollEl = findScrollContainer();
    if (
      scrollEl &&
      scrollEl.clientHeight > 0 &&
      scrollEl.scrollHeight > scrollEl.clientHeight &&
      scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight <= 4
    ) {
      return;
    }
    const nextStart = Math.max(0, startIndex - EXPAND_OLDER_GROUPS);
    expandingRef.current = true;
    if (scrollEl) {
      pendingScrollCompRef.current = {
        scrollEl,
        prevScrollHeight: scrollEl.scrollHeight,
        prevScrollTop: scrollEl.scrollTop,
        targetStart: nextStart,
      };
    }
    setWindowState((prev) => (prev.start <= nextStart ? prev : { ...prev, start: nextStart }));
  }, [findScrollContainer, startIndex]);

  useEffect(() => {
    expandingRef.current = false;
    pendingScrollCompRef.current = null;
    prevStartRef.current = startIndex;
  }, [threadId]);

  useLayoutEffect(() => {
    const comp = pendingScrollCompRef.current;
    if (comp && startIndex <= comp.targetStart) {
      pendingScrollCompRef.current = null;
      expandingRef.current = false;
      const delta = comp.scrollEl.scrollHeight - comp.prevScrollHeight;
      if (delta > 0) {
        comp.scrollEl.scrollTop = comp.prevScrollTop + delta;
      }
      comp.scrollEl.dispatchEvent(new CustomEvent("syn:transcript-scroll-compensated"));
    } else if (startIndex === 0) {
      expandingRef.current = false;
      pendingScrollCompRef.current = null;
    }
    const prevStart = prevStartRef.current;
    prevStartRef.current = startIndex;
    if (prevStart > 0 && startIndex === 0) {
      findScrollContainer()?.dispatchEvent(new CustomEvent("syn:transcript-window-exhausted"));
    }
  }, [startIndex, findScrollContainer]);

  useEffect(() => {
    if (startIndex <= 0) return;
    const sentinelEl = tailSentinelRef.current;
    const scrollEl = findScrollContainer();
    if (!sentinelEl || !scrollEl) return;

    const NEAR_TOP_PX = 320;
    const onScroll = () => {
      if (scrollEl.scrollTop <= NEAR_TOP_PX) {
        expandOlderBatch();
      }
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });

    let observer: IntersectionObserver | undefined;
    if (typeof IntersectionObserver === "function") {
      observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            expandOlderBatch();
          }
        },
        { root: scrollEl, rootMargin: "320px 0px 0px 0px", threshold: 0 },
      );
      observer.observe(sentinelEl);
    }

    let rafId = 0;
    const checkNearTop = () => {
      if (scrollEl.scrollHeight > scrollEl.clientHeight && scrollEl.scrollTop <= NEAR_TOP_PX) {
        expandOlderBatch();
      }
    };
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(checkNearTop);
    } else {
      checkNearTop();
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      scrollEl.removeEventListener("scroll", onScroll);
      observer?.disconnect();
    };
  }, [startIndex, threadId, findScrollContainer, expandOlderBatch]);

  const groupKeys = new Map<ProcessGroup, string>();
  const nextStepKeys = new Map<string, string>();
  const usedKeys = new Set<string>();
  for (let gi = startIndex; gi < grouped.length; gi++) {
    const group = grouped[gi];
    if (group.type !== "process") continue;
    let key: string | undefined;
    for (let si = group.steps.length - 1; si >= 0; si--) {
      const prior = processKeys.current.get(group.steps[si].itemId);
      if (prior && !usedKeys.has(prior)) {
        key = prior;
        break;
      }
    }
    key ??= processGroupKey(group);
    if (usedKeys.has(key)) key = key + ":" + group.steps[0]?.itemId;
    usedKeys.add(key);
    groupKeys.set(group, key);
    for (const step of group.steps) nextStepKeys.set(step.itemId, key);
  }
  processKeys.current = nextStepKeys;

  const result: ReactNode[] = [];
  const seen = new Set<string>();
  const lastRawItem = items[items.length - 1];
  let closeout: { prompt: Extract<TranscriptItem, { type: "user" }>; start: number; index: number; failed: boolean; failedSteps: number; waiting: boolean } | undefined;
  const finishCloseout = (end: number) => {
    if (!closeout) return;
    const { prompt, start, failed, waiting } = closeout;
    const children = result.splice(start);
    const status = end === grouped.length ? displayStatus : undefined;
    const label = waiting || status === "waiting_approval" ? "等你确认"
      : status === "running" ? "核对中" : status === "background_waiting" ? "等待后台任务"
      : failed || status === "error" ? "未完成" : closeout.failedSteps ? "回复已结束" : children.length ? "已完成" : "暂无结果";
    result.push(
      <AutoCloseoutReceipt key={prompt.itemId} prompt={prompt} label={closeout.failedSteps ? `${label} · ${closeout.failedSteps} 步失败` : label} waiting={waiting}
        retry={end === grouped.length && (failed || status === "error") && !waiting ? onRetryInterrupted : undefined}
        reveal={revealGroupIndex >= closeout.index && revealGroupIndex < end}>
        {children}
      </AutoCloseoutReceipt>,
    );
    closeout = undefined;
  };
  for (let gi = startIndex; gi < grouped.length; gi++) {
    const item = grouped[gi];
    const isReadOnlyCloseoutReminder =
      item.type === "system_error" && !item.errorEnvelope && item.message.startsWith("[Syn 收尾提醒]");
    if (isReadOnlyCloseoutReminder) finishCloseout(gi);
    if (item.type === "user") {
      finishCloseout(gi);
      if (item.createdBy === "harness_closeout_auto") {
        closeout = { prompt: item, start: result.length, index: gi, failed: false, failedSteps: 0, waiting: false };
        continue;
      }
    }
    if (closeout) {
      if (item.type === "process") closeout.failedSteps += item.steps.filter(step => step.type === "tool_call" && step.status === "failed").length;
      if (item.type === "system_error" || (item.type === "assistant" && (item.status === "error" || item.status === "cancelled"))) closeout.failed = true;
      if (item.type === "approval" && pending.some(p => p.approvalId === item.approval.approvalId)) closeout.waiting = true;
    }
    if (item.type === "process") {
      const gKey = groupKeys.get(item)!;
      const isStreamingGroup = gi === grouped.length - 1 && (lastRawItem?.type === "thought" || (lastRawItem?.type === "assistant" && lastRawItem.status === "streaming"));
      result.push(<ProcessGroupRow key={gKey} groupKey={gKey} steps={item.steps} compact={compact} isThinkingStreaming={isStreamingGroup} />);
      continue;
    }
    if (item.type === "user") {
      result.push(
        <UserMessageRow
          key={item.itemId}
          item={item}
          compact={compact}
          online={online}
          nodeId={nodeId}
          projectId={projectId}
          threadId={threadId}
          onQuote={onQuote ? (text) => onQuote({ text, threadId: item.threadId || threadId, itemId: item.itemId }) : undefined}
          onFork={onFork}
          onEdit={onEdit}
        />,
      );
      continue;
    }
    if (item.type === "assistant") {
      const isLastAssistant = item.itemId === lastAssistantId;
      const isLatest = item.itemId === latestId;
      result.push(
        <AssistantMessageRow
          key={item.itemId}
          item={item}
          compact={compact}
          agy={agy}
          online={online}
          nodeId={nodeId}
          projectId={projectId}
          threadId={threadId}
          isLastAssistant={isLastAssistant}
          isLatest={isLatest}
          isTurnFinal={turnFinalFlags[gi]}
          hasTurnFailure={isLastAssistant && isLatest ? lastTurnFailed : false}
          onRetryInterrupted={!closeout && isLastAssistant && isLatest ? onRetryInterrupted : undefined}
          onQuote={onQuote ? (text) => onQuote({ text, threadId: item.threadId || threadId, itemId: item.itemId }) : undefined}
          onFork={onFork}
        />,
      );
      continue;
    }
    if (item.type === "subagent_notice") {
      result.push(
        <div
          key={item.itemId}
          data-transcript-item-id={item.itemId}
          data-testid="subagent-followup-notice"
          className={cn(
            "flex items-center gap-2 rounded-lg border border-border/60 bg-muted/40 text-muted-foreground",
            compact ? "px-2 py-1 text-[11px]" : "px-3 py-1.5 text-xs",
          )}
        >
          <span className="min-w-0 flex-1 truncate">
            已向子代理「{item.subagentTitle || "子代理"}」发送追问
            {item.previewText ? `：${item.previewText}` : ""}
          </span>
          <button
            type="button"
            className="shrink-0 rounded px-1 font-medium text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => {
              onOpenSubagent?.(item.subagentThreadId);
              window.dispatchEvent(
                new CustomEvent("syn:open-subagent-drawer", {
                  detail: {
                    nodeId,
                    projectId,
                    parentThreadId: threadId,
                    subagentThreadId: item.subagentThreadId,
                  },
                }),
              );
            }}
          >
            查看对话 →
          </button>
        </div>,
      );
      continue;
    }
    if (item.type === "system_error" && item.itemId !== duplicateError) {
      const safeErrMessage = sanitizeErrorText(item.message);
      result.push(
        isReadOnlyCloseoutReminder ? (
          <div key={item.itemId} data-transcript-item-id={item.itemId}>
            <ReadOnlyCloseoutReminder message={safeErrMessage} compact={compact} />
          </div>
        ) : item.errorEnvelope ? (
          <div
            key={item.itemId}
            data-transcript-item-id={item.itemId}
            className={cn(!compact && "syn-turn-card", "min-w-0 max-w-full rounded-xl border border-warn/30 bg-warn/10", compact ? "px-2 py-1.5 text-[11px]" : "px-3 py-2.5 text-xs")}
          >
            <ErrorEnvelopeView message={safeErrMessage} envelope={item.errorEnvelope} compact={compact} />
          </div>
        ) : (
          <p
            key={item.itemId}
            data-transcript-item-id={item.itemId}
            className={cn(!compact && "syn-turn-card", "min-w-0 max-w-full break-words [overflow-wrap:anywhere] rounded-xl bg-warn/10 text-warn", compact ? "px-2 py-1 text-[11px]" : "px-3 py-2 text-xs")}
          >
            {safeErrMessage}
          </p>
        ),
      );
    }
    if (item.type === "approval" && !compact) {
      seen.add(item.approval.approvalId);
      result.push(
        <ApprovalCard
          key={item.approval.approvalId}
          approval={item.approval}
          item={item}
          online={online}
          pending={pending.some((p) => p.approvalId === item.approval.approvalId)}
        />,
      );
    }
  }
  finishCloseout(grouped.length);
  if (!compact)
    for (const p of pending)
      if (!seen.has(p.approvalId)) result.push(<ApprovalCard key={p.approvalId} approval={p} online={online} pending />);
  return (
    <PreserveTranscriptRange root={root}>
      <div ref={root} className="min-w-0 max-w-full space-y-5">
        {startIndex > 0 && (
          <div
            ref={tailSentinelRef}
            data-testid="transcript-expand-older"
            data-tail-window-remaining={startIndex}
            className="h-px w-full"
            aria-hidden="true"
          />
        )}
        {result}
        {onQuote && <QuoteButton root={root} onQuote={onQuote} threadId={threadId} items={items} />}
      </div>
    </PreserveTranscriptRange>
  );
}, (prev, next) => {
  if (
    prev.items !== next.items ||
    prev.online !== next.online ||
    prev.nodeId !== next.nodeId ||
    prev.projectId !== next.projectId ||
    prev.threadId !== next.threadId ||
    prev.failure !== next.failure || prev.displayStatus !== next.displayStatus ||
    prev.compact !== next.compact ||
    prev.agy !== next.agy ||
    prev.onRetryInterrupted !== next.onRetryInterrupted ||
    prev.onQuote !== next.onQuote ||
    prev.onFork !== next.onFork ||
    prev.onEdit !== next.onEdit ||
    prev.onOpenSubagent !== next.onOpenSubagent ||
    prev.revealItemId !== next.revealItemId ||
    prev.revealSeq !== next.revealSeq
  ) {
    return false;
  }
  const pa = prev.pending ?? [];
  const pb = next.pending ?? [];
  if (pa === pb) return true;
  if (pa.length !== pb.length) return false;
  for (let i = 0; i < pa.length; i++) {
    if (pa[i] !== pb[i]) return false;
  }
  return true;
});

function QuoteButton({ root, onQuote, threadId, items }: { root: RefObject<HTMLDivElement | null>; onQuote: (quote: QuoteItem) => void; threadId?: string; items: readonly TranscriptItem[] }) {
  const [quote, setQuote] = useState<QuoteItem & { top: number; left: number }>();
  useEffect(() => {
    function update() {
      const selection = window.getSelection();
      const selected = root.current && assistantSelection(root.current, selection);
      if (!selected || !selection?.rangeCount) {
        setQuote(undefined);
        return;
      }
      const rect = selection.getRangeAt(0).getBoundingClientRect();
      setQuote({
        ...selected,
        threadId: items.find((item) => item.itemId === selected.itemId)?.threadId || threadId,
        top: Math.min(rect.bottom + 4, window.innerHeight - 36),
        left: Math.max(0, Math.min(rect.left, window.innerWidth - 92)),
      });
    }
    const dismiss = () => setQuote(undefined);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    const element = root.current;
    element?.addEventListener("mouseup", update);
    document.addEventListener("selectionchange", update);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      element?.removeEventListener("mouseup", update);
      document.removeEventListener("selectionchange", update);
    };
  }, [root, threadId, items]);
  return (
    quote &&
    createPortal(
      <button
        className="fixed z-30 rounded-full border bg-card px-3 py-1 text-xs shadow"
        style={{ top: quote.top, left: quote.left }}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onQuote({ text: quote.text, threadId: quote.threadId, itemId: quote.itemId });
          setQuote(undefined);
          window.getSelection()?.removeAllRanges();
        }}
      >
        引用追问
      </button>,
      document.body,
    )
  );
}
