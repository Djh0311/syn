import {
  extendTranscriptDigest,
  foldUserAttachmentMarkers,
  type TranscriptItem,
  type UserPromptSummary,
  type WsEventPayload,
} from "../../shared/protocol";
import type { RemoteKernelClient } from "../../shared/remoteClient";
import type { ConnectionCursor } from "./nodeConnectionStore";
import { updateItems } from "./projection";
import { acceptLiveVisibleItem, eventTargetItemId, liveVisibleItemId } from "./transcriptReadTracker";

export type HistoryCursor = ConnectionCursor;
export type HistoryFrame = ConnectionCursor & { event: WsEventPayload };
export type ThreadPage = Awaited<ReturnType<RemoteKernelClient["getThreadDetail"]>>;

export const MAX_BOUNDARY_ITEMS = 5000;
export const MAX_BUFFERED_RECOVERY_FRAMES = 2048;
export const RETRY_BACKOFF_DELAYS_MS = [1000, 3000, 10000] as const;

export type PhysicalPageFlight = {
  promise: Promise<ThreadPage>;
  controller: AbortController;
  nodeId: string;
  threadId: string;
  authVersion: number;
};

export type DetachedGapTailState = {
  epoch: string;
  seq: number;
  items: TranscriptItem[];
  oldestPageCursor?: string;
  olderPrefixDigest?: string;
  totalItems?: number;
  itemSeq: Map<string, number>;
  gapFillController?: AbortController;
};

export const physicalPageFlights = new Map<string, PhysicalPageFlight>();
export const resolvedPageHandoffs = new Map<string, { page: ThreadPage; authVersion: number }>();
export const historyFlights = new Map<string, Promise<void>>();
export const invalidHistoryCursors = new Set<string>();
export const pendingRecoveryFrames = new Map<string, HistoryFrame[]>();
export const pendingRecoveryOverflow = new Set<string>();
export const pendingRecoveryOverflowIds = new Map<string, Set<string>>();
export const failedHotRebuildThreads = new Set<string>();
export const detachedGapTails = new Map<string, DetachedGapTailState>();

let activeSelectAbortController: AbortController | null = null;
let pendingSelectRetryTimer: ReturnType<typeof setTimeout> | undefined;

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: string; code?: string };
  return err.name === "AbortError" || err.code === "ABORT_ERR";
}

export function clearPendingSelectRetryTimer(): void {
  if (pendingSelectRetryTimer !== undefined) {
    clearTimeout(pendingSelectRetryTimer);
    pendingSelectRetryTimer = undefined;
  }
}

export function setPendingSelectRetryTimer(timer: ReturnType<typeof setTimeout>): void {
  clearPendingSelectRetryTimer();
  pendingSelectRetryTimer = timer;
}

export function beginSelectAbortController(): AbortController {
  clearPendingSelectRetryTimer();
  if (activeSelectAbortController) {
    activeSelectAbortController.abort();
  }
  const controller = new AbortController();
  activeSelectAbortController = controller;
  return controller;
}

export function abortActiveSelect(): void {
  clearPendingSelectRetryTimer();
  if (activeSelectAbortController) {
    activeSelectAbortController.abort();
    activeSelectAbortController = null;
  }
}

export function getActiveSelectSignal(): AbortSignal | undefined {
  return activeSelectAbortController?.signal;
}

export function clearDetachedGapTail(key: string): void {
  const existing = detachedGapTails.get(key);
  if (existing?.gapFillController) {
    existing.gapFillController.abort();
  }
  detachedGapTails.delete(key);
}

export const historyCursorKey = (nodeId: string, threadId: string, epoch: string, cursor: string) =>
  JSON.stringify([nodeId, threadId, epoch, cursor]);

export const beforeCursor = (page: ThreadPage) => (page.hasMoreBefore ? page.oldestItemId : undefined);

export function clearResolvedPageHandoffs(nodeId: string, threadId?: string) {
  for (const hKey of [...resolvedPageHandoffs.keys()]) {
    const parsed = JSON.parse(hKey) as [string, string, string, string];
    if (parsed[0] === nodeId && (!threadId || parsed[1] === threadId)) {
      resolvedPageHandoffs.delete(hKey);
    }
  }
}

export function clearInvalidHistory(nodeId: string, threadId?: string) {
  for (const key of [...invalidHistoryCursors]) {
    const parsed = JSON.parse(key) as [string, string, string, string];
    if (parsed[0] === nodeId && (!threadId || parsed[1] === threadId)) invalidHistoryCursors.delete(key);
  }
}

export function abortThreadFlights(nodeId: string, threadId?: string) {
  for (const [fKey, flight] of [...physicalPageFlights]) {
    if (flight.nodeId === nodeId && (!threadId || flight.threadId === threadId)) {
      flight.controller.abort();
      physicalPageFlights.delete(fKey);
    }
  }
  for (const hKey of [...historyFlights.keys()]) {
    const parsed = JSON.parse(hKey) as [string, string, string, string];
    if (parsed[0] === nodeId && (!threadId || parsed[1] === threadId)) {
      historyFlights.delete(hKey);
    }
  }
  for (const [dKey, gap] of [...detachedGapTails]) {
    const [nId, tId] = JSON.parse(dKey) as [string, string];
    if (nId === nodeId && (!threadId || tId === threadId)) {
      gap.gapFillController?.abort();
      detachedGapTails.delete(dKey);
    }
  }
  clearResolvedPageHandoffs(nodeId, threadId);
}

export function fetchThreadPage(
  remote: RemoteKernelClient,
  nodeId: string,
  threadId: string,
  authVersion: number,
  getNodeAuthVersion: (nodeId: string) => number,
  epoch: string,
  beforeItemId: string,
  parentSignal?: AbortSignal,
): Promise<ThreadPage> {
  const fKey = historyCursorKey(nodeId, threadId, epoch, beforeItemId);
  const handoff = resolvedPageHandoffs.get(fKey);
  if (handoff && handoff.authVersion === authVersion && handoff.page.epoch === epoch) {
    return Promise.resolve(handoff.page);
  }
  const existing = physicalPageFlights.get(fKey);
  if (existing && existing.authVersion === authVersion && !existing.controller.signal.aborted) {
    return existing.promise;
  }
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort();
    else parentSignal.addEventListener("abort", onParentAbort, { once: true });
  }
  const promise = remote
    .getThreadDetail(threadId, controller.signal, { tail: 50, beforeItemId })
    .then((page) => {
      if (!controller.signal.aborted && getNodeAuthVersion(nodeId) === authVersion && page.epoch === epoch) {
        resolvedPageHandoffs.delete(fKey);
        resolvedPageHandoffs.set(fKey, { page, authVersion });
        while (resolvedPageHandoffs.size > 64) {
          const oldest = resolvedPageHandoffs.keys().next().value;
          if (!oldest) break;
          resolvedPageHandoffs.delete(oldest);
        }
      }
      return page;
    })
    .finally(() => {
      if (parentSignal) parentSignal.removeEventListener("abort", onParentAbort);
      if (physicalPageFlights.get(fKey)?.promise === promise) {
        physicalPageFlights.delete(fKey);
      }
    });
  physicalPageFlights.set(fKey, { promise, controller, nodeId, threadId, authVersion });
  return promise;
}

export function prepend(older: readonly TranscriptItem[], newer: readonly TranscriptItem[]): TranscriptItem[] {
  const latest = new Map(newer.map((item) => [item.itemId, item]));
  const page = older.map((item) => {
    const value = latest.get(item.itemId) ?? item;
    latest.delete(item.itemId);
    return value;
  });
  return [...page, ...latest.values()];
}

export function prependWithSeq(
  older: readonly TranscriptItem[],
  olderSeq: number,
  newer: readonly TranscriptItem[],
  itemSeq: Map<string, number>,
): TranscriptItem[] {
  const newerById = new Map(newer.map((item) => [item.itemId, item]));
  const page = older.map((item) => {
    const existing = newerById.get(item.itemId);
    const existingSeq = itemSeq.get(item.itemId) ?? -1;
    if (existing !== undefined) {
      newerById.delete(item.itemId);
      if (olderSeq > existingSeq) {
        itemSeq.set(item.itemId, olderSeq);
        return item;
      }
      return existing;
    }
    itemSeq.set(item.itemId, olderSeq);
    return item;
  });
  return [...page, ...newerById.values()];
}

export type MergeTranscriptMode = "tail_refresh" | "prepend_older" | "detached_refresh";

export interface MergeTranscriptCachedState {
  items: readonly TranscriptItem[];
  epoch?: string;
  itemSeq?: ReadonlyMap<string, number>;
  oldestPageCursor?: string;
  olderPrefixDigest?: string;
  totalItems?: number;
  dirty?: boolean;
  detached?: boolean;
}

export interface MergeTranscriptIncomingState {
  items: readonly TranscriptItem[];
  epoch: string;
  seq: number;
  hasMoreBefore: boolean;
  oldestItemId?: string;
  prefixDigest?: string;
  totalItems?: number;
}

export interface MergeTranscriptResult {
  items: TranscriptItem[];
  itemSeq: Map<string, number>;
  oldestPageCursor: string | undefined;
  olderPrefixDigest: string | undefined;
  totalItems: number | undefined;
  disjoint: boolean;
  hasGap: boolean;
  usedCachedPrefix: boolean;
  preservedDetachedView: boolean;
  prefixInvalidated?: boolean;
  tailIncomingItems?: TranscriptItem[];
}

function mergeIncomingWithSeqProtection(
  cachedItems: readonly TranscriptItem[],
  cachedItemSeq: ReadonlyMap<string, number> | undefined,
  incomingItems: readonly TranscriptItem[],
  incomingSeq: number,
  sameEpoch: boolean,
): { items: TranscriptItem[]; itemSeq: Map<string, number> } {
  const cachedById = new Map(cachedItems.map((it) => [it.itemId, it]));
  const nextSeq = new Map<string, number>();
  const incomingIds = new Set<string>();
  const merged: TranscriptItem[] = [];

  for (const item of incomingItems) {
    if (incomingIds.has(item.itemId)) {
      // Deduplicate defensively while preserving last-seen content in order.
      const idx = merged.findIndex((x) => x.itemId === item.itemId);
      if (idx >= 0) merged[idx] = item;
      continue;
    }
    incomingIds.add(item.itemId);
    const existing = cachedById.get(item.itemId);
    const prevSeq = sameEpoch ? cachedItemSeq?.get(item.itemId) : undefined;
    if (sameEpoch && existing && prevSeq !== undefined && prevSeq > incomingSeq) {
      merged.push(existing);
      nextSeq.set(item.itemId, prevSeq);
    } else {
      merged.push(item);
      nextSeq.set(item.itemId, incomingSeq);
    }
  }

  // Preserve any strictly newer live items appended after the incoming snapshot within the same epoch.
  if (sameEpoch && cachedItemSeq && cachedItems.length > 0 && merged.length > 0) {
    const lastIncomingIdxInCached = cachedItems.reduce(
      (last, item, idx) => (incomingIds.has(item.itemId) ? idx : last),
      -1,
    );
    if (lastIncomingIdxInCached >= 0) {
      for (let i = lastIncomingIdxInCached + 1; i < cachedItems.length; i++) {
        const extra = cachedItems[i]!;
        if (incomingIds.has(extra.itemId)) continue;
        const extraSeq = cachedItemSeq.get(extra.itemId);
        if (extraSeq !== undefined && extraSeq > incomingSeq) {
          incomingIds.add(extra.itemId);
          merged.push(extra);
          nextSeq.set(extra.itemId, extraSeq);
        }
      }
    }
  }

  return { items: merged, itemSeq: nextSeq };
}

/**
 * Pure identity-and-order transcript merger (0 loss, 0 dupes, 0 reorder, stale never overwrites newer seq).
 *
 * - Identity: `itemId`
 * - Monotonic version: `(epoch, seq)`
 * - Same-epoch overlap -> atomic splice preserving older cached history + latest tail
 * - Gap (>50 new messages offline or epoch change):
 *   - `!detached` -> show latest tail immediately with `oldestPageCursor` for on-demand scroll-up
 *   - `detached` -> keep current anchored view stable (`preservedDetachedView: true`) while surfacing latest tail for unread count & background gap-fill
 */
export function mergeTranscriptByIdentityAndOrder(
  cached: MergeTranscriptCachedState | undefined,
  incoming: MergeTranscriptIncomingState,
  mode: MergeTranscriptMode,
): MergeTranscriptResult {
  const incomingCursor = incoming.hasMoreBefore ? incoming.oldestItemId : undefined;
  const cachedItems = cached?.items ?? [];
  const sameEpoch = Boolean(cached && cached.epoch === incoming.epoch);

  if (mode === "prepend_older") {
    const itemSeq = new Map<string, number>(cached?.itemSeq ?? []);
    const items = prependWithSeq(incoming.items, incoming.seq, cachedItems, itemSeq);
    return {
      items,
      itemSeq,
      oldestPageCursor: incomingCursor,
      olderPrefixDigest: incoming.prefixDigest,
      totalItems: incoming.totalItems ?? cached?.totalItems,
      disjoint: false,
      hasGap: false,
      usedCachedPrefix: false,
      preservedDetachedView: false,
    };
  }

  // Predecessor pages have their own identities and cursor. Only the active
  // thread participates in the server's totalItems and prefix digest.
  const activeId = incoming.items[0]?.threadId;
  if (cached && sameEpoch && activeId && cachedItems.length && cachedItems[0].threadId !== activeId) {
    const start = cachedItems.findIndex(item => item.threadId === activeId);
    if (start > 0 || (start < 0 && cached.totalItems === 0)) {
      const boundary = start < 0 ? cachedItems.length : start;
      const history = cachedItems.slice(0, boundary);
      const active = mergeTranscriptByIdentityAndOrder({
        ...cached, items: cachedItems.slice(boundary), oldestPageCursor: undefined, olderPrefixDigest: undefined,
      }, incoming, mode);
      if (!active.hasGap || active.preservedDetachedView) {
        return {
          ...active,
          items: prepend(history, active.items),
          oldestPageCursor: cached.oldestPageCursor,
          olderPrefixDigest: undefined,
          usedCachedPrefix: true,
        };
      }
      return active;
    }
  }

  // If the server returned the full thread (hasMoreBefore === false), the incoming snapshot is authoritative
  // (live WS frames arriving during the request with seq > incoming.seq are replayed right after).
  if (!incoming.hasMoreBefore) {
    const deduped: TranscriptItem[] = [];
    const seen = new Set<string>();
    const itemSeq = new Map<string, number>();
    for (const item of incoming.items) {
      if (seen.has(item.itemId)) {
        const idx = deduped.findIndex((x) => x.itemId === item.itemId);
        if (idx >= 0) deduped[idx] = item;
        continue;
      }
      seen.add(item.itemId);
      deduped.push(item);
      itemSeq.set(item.itemId, incoming.seq);
    }
    const hasAnyOverlap = cachedItems.some((i) => seen.has(i.itemId));
    return {
      items: deduped,
      itemSeq,
      oldestPageCursor: undefined,
      olderPrefixDigest: incoming.prefixDigest,
      totalItems: incoming.totalItems ?? deduped.length,
      disjoint: Boolean(cachedItems.length && !hasAnyOverlap),
      hasGap: false,
      usedCachedPrefix: false,
      preservedDetachedView: false,
    };
  }

  const protectedTail = mergeIncomingWithSeqProtection(
    cachedItems,
    cached?.itemSeq,
    incoming.items,
    incoming.seq,
    sameEpoch,
  );

  if (!cachedItems.length) {
    return {
      items: protectedTail.items,
      itemSeq: protectedTail.itemSeq,
      oldestPageCursor: incomingCursor,
      olderPrefixDigest: incoming.prefixDigest,
      totalItems: incoming.totalItems,
      disjoint: false,
      hasGap: false,
      usedCachedPrefix: false,
      preservedDetachedView: false,
    };
  }

  const incomingIds = new Set(protectedTail.items.map((i) => i.itemId));
  const boundary = cachedItems.findIndex((i) => incomingIds.has(i.itemId));
  const hasAnyOverlap = boundary >= 0;

  let prefixInvalidated = false;

  // Same-epoch (non-dirty) splice: retain older cached prefix + latest tail atomically only when integrity checks pass.
  if (sameEpoch && boundary >= 0) {
    const overlapSlice = cachedItems.slice(boundary);
    let lastIdx = -1;
    let overlapIntact = protectedTail.items[0]?.itemId === cachedItems[boundary]?.itemId;
    if (overlapIntact) {
      for (const ov of overlapSlice) {
        const idx = protectedTail.items.findIndex((x) => x.itemId === ov.itemId);
        if (idx < 0) {
          // Allow live strictly-newer cached items already preserved at the tail, fail if an older item vanished.
          const ovSeq = cached?.itemSeq?.get(ov.itemId);
          if (ovSeq === undefined || ovSeq <= incoming.seq) {
            overlapIntact = false;
            break;
          }
          continue;
        }
        if (idx <= lastIdx) {
          overlapIntact = false;
          break;
        }
        lastIdx = idx;
      }
    }

    const cachedBeforeBoundary =
      cached?.totalItems !== undefined
        ? cached.totalItems - cachedItems.length + boundary
        : cached?.oldestPageCursor === undefined
          ? boundary
          : undefined;
    const countMatches =
      incoming.totalItems === undefined ||
      cachedBeforeBoundary === undefined ||
      cachedBeforeBoundary === incoming.totalItems - incoming.items.length;

    const prefixItems = cachedItems.slice(0, boundary);
    const expectedPrefixDigest =
      incoming.prefixDigest !== undefined && cached?.olderPrefixDigest !== undefined
        ? extendTranscriptDigest(cached.olderPrefixDigest, prefixItems)
        : undefined;
    const prefixDigestMatches =
      expectedPrefixDigest === undefined || expectedPrefixDigest === incoming.prefixDigest;

    if (!cached?.dirty && overlapIntact && countMatches && prefixDigestMatches) {
      if (boundary > 0) {
        const itemSeq = new Map<string, number>(protectedTail.itemSeq);
        if (cached?.itemSeq) {
          for (const pi of prefixItems) {
            const prevItemSeq = cached.itemSeq.get(pi.itemId);
            if (prevItemSeq !== undefined && !itemSeq.has(pi.itemId)) {
              itemSeq.set(pi.itemId, prevItemSeq);
            }
          }
        }
        const spliced = prepend(prefixItems, protectedTail.items);
        return {
          items: spliced,
          itemSeq,
          oldestPageCursor: cached?.oldestPageCursor,
          olderPrefixDigest: cached?.olderPrefixDigest,
          totalItems: incoming.totalItems ?? cached?.totalItems,
          disjoint: false,
          hasGap: false,
          usedCachedPrefix: true,
          preservedDetachedView: false,
        };
      }
      return {
        items: protectedTail.items,
        itemSeq: protectedTail.itemSeq,
        oldestPageCursor: incomingCursor,
        olderPrefixDigest: incoming.prefixDigest,
        totalItems: incoming.totalItems,
        disjoint: false,
        hasGap: false,
        usedCachedPrefix: false,
        preservedDetachedView: false,
      };
    }
    prefixInvalidated = true;
  }

  // Gap exists (e.g. >50 new messages offline, dirty/prefix integrity mismatch, or cross-epoch jump).
  const isDetached = mode === "detached_refresh" || Boolean(cached?.detached);
  if (isDetached && !prefixInvalidated) {
    return {
      items: [...cachedItems],
      itemSeq: new Map<string, number>(sameEpoch && cached?.itemSeq ? cached.itemSeq : []),
      oldestPageCursor: cached?.oldestPageCursor,
      olderPrefixDigest: cached?.olderPrefixDigest,
      totalItems: incoming.totalItems ?? cached?.totalItems,
      disjoint: !hasAnyOverlap,
      hasGap: true,
      usedCachedPrefix: true,
      preservedDetachedView: true,
      tailIncomingItems: protectedTail.items,
    };
  }

  // Not detached (or prefix invalidated) -> show newest tail immediately (caller may rebuild prefix depth when prefixInvalidated).
  return {
    items: protectedTail.items,
    itemSeq: protectedTail.itemSeq,
    oldestPageCursor: incomingCursor,
    olderPrefixDigest: incoming.prefixDigest,
    totalItems: incoming.totalItems,
    disjoint: !hasAnyOverlap,
    hasGap: true,
    usedCachedPrefix: false,
    preservedDetachedView: false,
    prefixInvalidated,
  };
}

export type BoundaryPlan = {
  priorityIds: string[];
  immediateFallbackIds: string[];
  successorIds: Set<string>;
  predecessorIds: Set<string>;
  minDepthItems: number;
  minLoadedCount?: number;
  requiredIds?: Set<string>;
};

export function buildBoundaryPlan(
  preferred: readonly string[],
  previous: readonly TranscriptItem[],
  minLoadedCount?: number,
  requiredIds?: Iterable<string>,
): BoundaryPlan {
  const reqSet = requiredIds ? new Set(requiredIds) : undefined;
  const clean = preferred.filter(Boolean);
  if (!clean.length) {
    const first = previous[0]?.itemId;
    return {
      priorityIds: first ? [first] : [],
      immediateFallbackIds: previous.slice(1, 4).map((i) => i.itemId),
      successorIds: new Set(),
      predecessorIds: new Set(),
      minDepthItems: previous.length,
      minLoadedCount,
      requiredIds: reqSet?.size ? reqSet : undefined,
    };
  }
  const primary = clean[0]!;
  const primaryIdx = previous.findIndex((item) => item.itemId === primary);
  const successorList = primaryIdx >= 0 ? previous.slice(primaryIdx + 1).map((i) => i.itemId) : [];
  const predecessorList = primaryIdx >= 0 ? previous.slice(0, primaryIdx).reverse().map((i) => i.itemId) : [];
  const minDepthItems = primaryIdx >= 0 ? previous.length - primaryIdx : previous.length;
  const immediateFallbackIds = [
    ...new Set([...clean.slice(1, 4), ...successorList.slice(0, 3), ...predecessorList.slice(0, 2)]),
  ];
  const priorityIds = [...new Set([primary, ...clean.slice(1), ...successorList, ...predecessorList])];
  return {
    priorityIds,
    immediateFallbackIds,
    successorIds: new Set(successorList),
    predecessorIds: new Set(predecessorList),
    minDepthItems,
    minLoadedCount,
    requiredIds: reqSet?.size ? reqSet : undefined,
  };
}

export async function readToBoundary(
  remote: RemoteKernelClient,
  nodeId: string,
  threadId: string,
  authVersion: number,
  getNodeAuthVersion: (nodeId: string) => number,
  tail: ThreadPage,
  getPlan: () => BoundaryPlan,
  current: () => boolean,
  signal?: AbortSignal,
) {
  let page = tail;
  let items = tail.items;
  const tailIds = new Set(tail.items.map((i) => i.itemId));
  const itemSeq = new Map<string, number>();
  for (const item of tail.items) itemSeq.set(item.itemId, tail.seq);
  const visited = new Set<string>();
  const shouldContinue = () => {
    if (signal?.aborted) return false;
    if (items.length >= MAX_BOUNDARY_ITEMS) return false;
    const plan = getPlan();
    const loadedIds = new Set(items.map((i) => i.itemId));
    if (plan.requiredIds) {
      for (const reqId of plan.requiredIds) {
        if (!loadedIds.has(reqId)) return true;
      }
    }
    if (plan.minLoadedCount !== undefined && items.length < plan.minLoadedCount) return true;
    if (!plan.priorityIds.length) return false;
    const primary = plan.priorityIds[0]!;
    if (loadedIds.has(primary)) return false;
    if (tail.anchorPresent === true) return true;
    if (tail.anchorPresent === false) {
      if (plan.immediateFallbackIds.some((id) => loadedIds.has(id)) || items.length >= plan.minDepthItems) {
        return false;
      }
      return true;
    }
    const oldestLoadedId = items[0]?.itemId;
    const oldestIsUnmovedPredecessor =
      oldestLoadedId !== undefined &&
      !tailIds.has(oldestLoadedId) &&
      plan.predecessorIds.has(oldestLoadedId);
    if (oldestIsUnmovedPredecessor && items.length >= plan.minDepthItems) return false;
    return true;
  };
  while (current() && !signal?.aborted && beforeCursor(page) && shouldContinue()) {
    const beforeItemId = beforeCursor(page)!;
    if (visited.has(beforeItemId)) throw Error("历史游标未前进，请重试");
    visited.add(beforeItemId);
    page = await fetchThreadPage(
      remote,
      nodeId,
      threadId,
      authVersion,
      getNodeAuthVersion,
      tail.epoch,
      beforeItemId,
      signal,
    );
    if (!current() || signal?.aborted) {
      return { items, cursor: beforeCursor(page), olderPrefixDigest: page.prefixDigest, matched: false, itemSeq };
    }
    if (page.epoch !== tail.epoch) throw Error("历史版本再次变化，请重试");
    resolvedPageHandoffs.delete(historyCursorKey(nodeId, threadId, tail.epoch, beforeItemId));
    items = prependWithSeq(page.items, page.seq, items, itemSeq);
  }
  const finalPlan = getPlan();
  const finalSet = new Set(items.map((i) => i.itemId));
  return {
    items,
    cursor: beforeCursor(page),
    olderPrefixDigest: page.prefixDigest,
    matched: !finalPlan.priorityIds.length || finalPlan.priorityIds.some((id) => finalSet.has(id)),
    itemSeq,
  };
}

export function dedupeFramesWithMeta(frames: readonly HistoryFrame[]) {
  const byKey = new Map<string, HistoryFrame>();
  for (const f of frames) byKey.set(`${f.epoch}:${f.seq}`, f);
  const sorted = [...byKey.values()].sort((a, b) => a.seq - b.seq);
  const overflowed = sorted.length > MAX_BUFFERED_RECOVERY_FRAMES;
  const droppedFrames = overflowed ? sorted.slice(0, sorted.length - MAX_BUFFERED_RECOVERY_FRAMES) : [];
  const keptFrames = overflowed ? sorted.slice(-MAX_BUFFERED_RECOVERY_FRAMES) : sorted;
  const droppedItemIds = new Set<string>();
  for (const f of droppedFrames) {
    const tid = eventTargetItemId(f.event);
    if (tid) droppedItemIds.add(tid);
  }
  return { frames: keptFrames, droppedFrames, droppedItemIds, overflowed };
}

export function saveBufferedRecoveryFrames(tKey: string, frames: readonly HistoryFrame[]) {
  const { frames: bounded, overflowed, droppedItemIds } = dedupeFramesWithMeta(frames);
  if (bounded.length) pendingRecoveryFrames.set(tKey, bounded);
  if (overflowed) {
    pendingRecoveryOverflow.add(tKey);
    const ids = pendingRecoveryOverflowIds.get(tKey) ?? new Set<string>();
    for (const id of droppedItemIds) ids.add(id);
    pendingRecoveryOverflowIds.set(tKey, ids);
  }
}

export function applyBufferedFramesWithItemSeq(
  nodeId: string,
  threadId: string,
  epoch: string,
  baseSeq: number,
  initialItems: TranscriptItem[],
  itemSeq: Map<string, number>,
  frames: readonly HistoryFrame[],
) {
  let items = initialItems;
  let maxSeq = baseSeq;
  const { frames: ordered, droppedFrames } = dedupeFramesWithMeta(frames);
  const unreconciledDroppedIds = new Set<string>();
  let droppedUnreconciled = false;
  for (const df of droppedFrames) {
    if (df.epoch !== epoch) continue;
    const targetId = eventTargetItemId(df.event);
    const knownSeq = targetId !== undefined ? itemSeq.get(targetId) : undefined;
    const floorSeq = knownSeq ?? baseSeq;
    if (df.seq > floorSeq) {
      droppedUnreconciled = true;
      if (targetId !== undefined) unreconciledDroppedIds.add(targetId);
    }
  }
  for (const frame of ordered) {
    if (frame.epoch !== epoch) continue;
    if (frame.seq > maxSeq) maxSeq = frame.seq;
    const targetId = eventTargetItemId(frame.event);
    const knownSeq = targetId !== undefined ? itemSeq.get(targetId) : undefined;
    const floorSeq = knownSeq ?? baseSeq;
    if (frame.seq <= floorSeq) continue;
    items = updateItems(items, frame.event);
    if (targetId !== undefined) itemSeq.set(targetId, frame.seq);
    const visibleId = liveVisibleItemId(frame.event);
    if (visibleId) acceptLiveVisibleItem(nodeId, threadId, visibleId);
  }
  return { items, seq: maxSeq, overflowed: droppedUnreconciled, overflowItemIds: unreconciledDroppedIds };
}

export function buildMergedPrompts(
  detailPrompts: readonly UserPromptSummary[] | undefined,
  displayItems: readonly TranscriptItem[],
): UserPromptSummary[] {
  const base = detailPrompts ?? [];
  const byId = new Map(base.map((p) => [p.itemId, p]));
  for (const it of displayItems) {
    if (it.type === "user" && !byId.has(it.itemId)) {
      byId.set(it.itemId, {
        itemId: it.itemId,
        text: foldUserAttachmentMarkers(it.text, it.attachments, {
          userTextAuthoritative: it.userTextAuthoritative,
          createdBy: it.createdBy,
        })
          .trim()
          .slice(0, 500),
        createdAt: it.createdAt,
      });
    }
  }
  return [...byId.values()];
}

const MAX_DETACHED_GAP_FILL_PAGES = 20;

export function runDetachedGapFill(args: {
  remote: RemoteKernelClient;
  nodeId: string;
  threadId: string;
  key: string;
  authVersion: number;
  getNodeAuthVersion: (nodeId: string) => number;
  epoch: string;
  initialCursor: string;
  parentSignal: AbortSignal;
  isCurrent: () => boolean;
  getCurrentItems: () => readonly TranscriptItem[];
  getSelectedItemSeq: () => ReadonlyMap<string, number>;
  onBridgeMatched: (payload: {
    fullItems: TranscriptItem[];
    mergedSeq: Map<string, number>;
    liveGap: DetachedGapTailState;
  }) => void;
}): void {
  const {
    remote, nodeId, threadId, key, authVersion, getNodeAuthVersion,
    epoch, initialCursor, parentSignal, isCurrent, getCurrentItems,
    getSelectedItemSeq, onBridgeMatched,
  } = args;
  const gap = detachedGapTails.get(key);
  if (!gap) return;
  const controller = new AbortController();
  gap.gapFillController = controller;
  const onParentAbort = () => controller.abort();
  if (parentSignal.aborted) {
    controller.abort();
    return;
  }
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  void (async () => {
    try {
      let cursor: string | undefined = initialCursor;
      const visited = new Set<string>();
      let bridge: TranscriptItem[] = [];
      const bridgeSeq = new Map<string, number>();

      for (let step = 0; step < MAX_DETACHED_GAP_FILL_PAGES && cursor; step++) {
        if (controller.signal.aborted || !isCurrent()) return;
        if (visited.has(cursor)) return;
        visited.add(cursor);
        const page = await fetchThreadPage(
          remote, nodeId, threadId, authVersion, getNodeAuthVersion, epoch, cursor, controller.signal,
        );
        if (controller.signal.aborted || !isCurrent() || page.epoch !== epoch) return;
        resolvedPageHandoffs.delete(historyCursorKey(nodeId, threadId, epoch, cursor));
        bridge = prependWithSeq(page.items, page.seq, bridge, bridgeSeq);
        cursor = beforeCursor(page);

        const currentItems = getCurrentItems();
        const bridgeIds = new Set(bridge.map((i) => i.itemId));
        const boundary = currentItems.findIndex((i) => bridgeIds.has(i.itemId));
        if (boundary >= 0) {
          const liveGap = detachedGapTails.get(key);
          if (!liveGap || liveGap.epoch !== epoch || controller.signal.aborted || !isCurrent()) return;
          const prefix = currentItems.slice(0, boundary);
          const mergedBridgeAndTail = prependWithSeq(bridge, page.seq, liveGap.items, liveGap.itemSeq);
          const fullItems = prefix.length > 0 ? prepend(prefix, mergedBridgeAndTail) : mergedBridgeAndTail;
          const mergedSeq = new Map<string, number>(liveGap.itemSeq);
          const currentSeq = getSelectedItemSeq();
          for (const pi of prefix) {
            const prevSeq = currentSeq.get(pi.itemId);
            if (prevSeq !== undefined && !mergedSeq.has(pi.itemId)) mergedSeq.set(pi.itemId, prevSeq);
          }
          clearDetachedGapTail(key);
          onBridgeMatched({ fullItems, mergedSeq, liveGap });
          return;
        }
      }
    } catch (err) {
      if (!isAbortError(err)) {
        console.warn("[transcript] background detached gap-fill stopped:", err);
      }
    } finally {
      parentSignal.removeEventListener("abort", onParentAbort);
      const liveGap = detachedGapTails.get(key);
      if (liveGap?.gapFillController === controller) {
        liveGap.gapFillController = undefined;
      }
    }
  })();
}

let wakeupListenersInstalled = false;

export function installTranscriptWakeupListeners(
  onWakeup: (reason: "visibility" | "online") => void,
): void {
  if (wakeupListenersInstalled) return;
  if (typeof window === "undefined") return;
  wakeupListenersInstalled = true;
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") onWakeup("visibility");
    });
  }
  if (typeof window.addEventListener === "function") {
    window.addEventListener("online", () => onWakeup("online"));
  }
}
