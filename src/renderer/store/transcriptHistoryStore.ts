import { hasUnsentDraft } from "./draftModelStore";
import { toast } from "sonner";
import { type TranscriptItem, type WsEventPayload } from "../../shared/protocol";
import { RemoteHttpError } from "../../shared/remoteClient";
import {
  bumpNavigationGeneration,
  client,
  connections,
  getNavigationGeneration,
  getState,
  patchNodeView,
  setState,
  type ConnectionCursor,
} from "./nodeConnectionStore";
import {
  clearNodePrevThreadChains,
  clearPrevThreadChain,
  fetchPredecessorThreadPage,
  isPrevThreadCursor,
  nextBotPrevThreadCursor,
  resetPrevThreadChain,
  restorePrevThreadChain,
  snapshotPrevThreadChain,
} from "./prevThreadPagination";
import {
  acceptLiveVisibleItem,
  cacheKey,
  isVisibleCountableItem,
  markTranscriptItemsKnown,
  readingPositions,
  reconcileDetachedUnread,
  threadCache,
  threadReadingPosition,
  transcriptIdBaselines,
  type ReadingPosition,
} from "./transcriptReadTracker";
import {
  abortActiveSelect,
  abortThreadFlights,
  applyBufferedFramesWithItemSeq,
  beforeCursor,
  beginSelectAbortController,
  buildBoundaryPlan,
  buildMergedPrompts,
  clearDetachedGapTail,
  clearInvalidHistory,
  clearPendingSelectRetryTimer,
  clearResolvedPageHandoffs,
  detachedGapTails,
  failedHotRebuildThreads,
  fetchThreadPage,
  getActiveSelectSignal,
  historyCursorKey,
  historyFlights,
  invalidHistoryCursors,
  isAbortError,
  MAX_BUFFERED_RECOVERY_FRAMES,
  mergeTranscriptByIdentityAndOrder,
  pendingRecoveryFrames,
  pendingRecoveryOverflow,
  pendingRecoveryOverflowIds,
  physicalPageFlights,
  prepend,
  prependWithSeq,
  readToBoundary,
  resolvedPageHandoffs,
  RETRY_BACKOFF_DELAYS_MS,
  runDetachedGapFill,
  saveBufferedRecoveryFrames,
  setPendingSelectRetryTimer,
  type BoundaryPlan,
  type HistoryCursor,
  type HistoryFrame,
  type MergeTranscriptMode,
  type MergeTranscriptResult,
  type ThreadPage,
} from "./transcriptSyncEngine";

export {
  abortActiveSelect,
  clearDetachedGapTail,
  clearResolvedPageHandoffs,
  detachedGapTails,
  failedHotRebuildThreads,
  invalidHistoryCursors,
  MAX_BUFFERED_RECOVERY_FRAMES,
  mergeTranscriptByIdentityAndOrder,
  pendingRecoveryFrames,
  pendingRecoveryOverflow,
  pendingRecoveryOverflowIds,
  physicalPageFlights,
  resolvedPageHandoffs,
  type HistoryCursor,
  type HistoryFrame,
  type MergeTranscriptMode,
  type MergeTranscriptResult,
};

type Cursor = ConnectionCursor;
type Frame = HistoryFrame;

export const transcriptState: {
  selectionVersion: number;
  detailWatermark: Cursor | null;
  reading: Frame[] | undefined;
  recoveryFrames: Frame[] | undefined;
  selectedAuthVersion: number;
  selectedTotalItems: number | undefined;
  selectedOlderPrefixDigest: string | undefined;
  selectedItemSeq: Map<string, number>;
} = {
  selectionVersion: 0,
  detailWatermark: null,
  reading: undefined,
  recoveryFrames: undefined,
  selectedAuthVersion: -1,
  selectedTotalItems: undefined,
  selectedOlderPrefixDigest: undefined,
  selectedItemSeq: new Map(),
};

const historyHooks: {
  onEvent?: (nodeId: string, event: WsEventPayload) => void;
  onInvalidateBotCache?: (nodeId: string) => void;
  onMergeOptimisticItems?: (nodeId: string, threadId: string, items: TranscriptItem[]) => TranscriptItem[];
  isPendingOptimisticItem?: (nodeId: string, threadId: string, itemId: string) => boolean;
} = {};

export function registerTranscriptHooks(hooks: typeof historyHooks) {
  Object.assign(historyHooks, hooks);
}

const nodeAuthVersions = new Map<string, number>();
const nodeAuthVersion = (nodeId: string) => nodeAuthVersions.get(nodeId) ?? 0;

export function evictThreadState(key: string, abortActive: boolean) {
  const [nodeId, threadId] = JSON.parse(key) as [string, string];
  threadCache.delete(key);
  readingPositions.delete(key);
  transcriptIdBaselines.delete(key);
  pendingRecoveryFrames.delete(key);
  pendingRecoveryOverflow.delete(key);
  pendingRecoveryOverflowIds.delete(key);
  failedHotRebuildThreads.delete(key);
  clearDetachedGapTail(key);
  clearInvalidHistory(nodeId, threadId);
  clearPrevThreadChain(key);
  clearResolvedPageHandoffs(nodeId, threadId);
  if (abortActive) abortThreadFlights(nodeId, threadId);
}

export function enforceThreadCacheBudget() {
  let size = Array.from(threadCache.values()).reduce((sum, row) => sum + row.bytes, 0);
  for (const [oldest, row] of threadCache) {
    if (threadCache.size <= 12 && size <= 32 * 1024 * 1024) break;
    const sel = getState().selected;
    if (sel && cacheKey(sel.nodeId, sel.threadId) === oldest) continue;
    evictThreadState(oldest, true);
    size -= row.bytes;
  }
}

function rememberThread(
  key: string,
  items: TranscriptItem[],
  oldestPageCursor: string | undefined,
  epoch: string,
  watermark?: Cursor,
  totalItems?: number,
  itemSeq?: Map<string, number>,
  olderPrefixDigest?: string,
  deselecting = false,
) {
  const previous = threadCache.get(key);
  threadCache.delete(key);
  const bytes = JSON.stringify(items).length * 2;
  if (bytes > 32 * 1024 * 1024) {
    const sel = getState().selected;
    if (deselecting || !sel || cacheKey(sel.nodeId, sel.threadId) !== key) {
      evictThreadState(key, true);
    }
    return;
  }
  const savedPos = readingPositions.get(key) ?? previous?.position;
  const position = previous && previous.epoch !== epoch && !savedPos?.detached ? undefined : savedPos;
  const mergedItemSeq = itemSeq
    ? new Map(itemSeq)
    : previous?.epoch === epoch && previous.itemSeq
      ? new Map(previous.itemSeq)
      : undefined;
  threadCache.set(key, {
    items,
    oldestPageCursor,
    olderPrefixDigest:
      olderPrefixDigest ??
      (previous?.epoch === epoch && previous.oldestPageCursor === oldestPageCursor
        ? previous.olderPrefixDigest
        : undefined),
    epoch,
    watermark: watermark ?? (previous?.epoch === epoch ? previous.watermark : undefined),
    itemSeq: mergedItemSeq,
    totalItems: totalItems ?? (previous?.epoch === epoch ? previous.totalItems : undefined),
    dirty: false,
    bytes,
    position,
  });
  enforceThreadCacheBudget();
}

let activeSelectFlight: Promise<void> | undefined;
let ensureLoadedSeq = 0;
let activeEnsureFlight: Promise<boolean> | undefined;
const lastWakeupCatchUpAt = new Map<string, number>();
const WAKEUP_THROTTLE_MS = 1500;

export async function waitForThreadReady(): Promise<void> {
  if (activeSelectFlight) {
    try {
      await activeSelectFlight;
    } catch (err) {
      if (!isAbortError(err)) console.warn("[transcript] waitForThreadReady observed select failure:", err);
    }
  }
}

export async function ensureThreadItemLoaded(targetItemId: string): Promise<boolean> {
  const seq = ++ensureLoadedSeq;
  const prevFlight = activeEnsureFlight;
  const run = async (): Promise<boolean> => {
    if (prevFlight) {
      try {
        await prevFlight;
      } catch (err) {
        if (!isAbortError(err)) console.warn("[transcript] previous ensureThreadItemLoaded ended:", err);
      }
    }
    if (seq !== ensureLoadedSeq) return false;
    await waitForThreadReady();
    if (seq !== ensureLoadedSeq) return false;
    const startSel = getState().selected;
    if (!startSel) return false;
    for (let step = 0; step < 30; step++) {
      if (seq !== ensureLoadedSeq) return false;
      const st = getState();
      if (st.selected?.nodeId !== startSel.nodeId || st.selected?.threadId !== startSel.threadId) return false;
      if (st.items.some((i) => i.itemId === targetItemId)) return true;
      const prevCursor = st.oldestPageCursor;
      if (!prevCursor) return false;
      if (activeSelectFlight) await waitForThreadReady();
      if (seq !== ensureLoadedSeq) return false;
      await loadEarlierMessages(() => {});
      if (seq !== ensureLoadedSeq) return false;
      const after = getState();
      if (after.items.some((i) => i.itemId === targetItemId)) return true;
      if (after.oldestPageCursor === prevCursor) break;
    }
    if (seq !== ensureLoadedSeq) return false;
    const beforeAnchor = getState();
    if (beforeAnchor.selected?.nodeId !== startSel.nodeId || beforeAnchor.selected?.threadId !== startSel.threadId) return false;
    if (beforeAnchor.items.some((i) => i.itemId === targetItemId)) return true;
    try {
      const anchored = await client(startSel.nodeId).getThreadDetail(startSel.threadId, undefined, { tail: 50, anchorItemId: targetItemId });
      if (seq !== ensureLoadedSeq) return false;
      const cur = getState();
      if (cur.selected?.nodeId !== startSel.nodeId || cur.selected?.threadId !== startSel.threadId) return false;
      if (anchored.items.some((i) => i.itemId === targetItemId)) {
        const seenIds = new Set<string>();
        const merged: TranscriptItem[] = [];
        for (const item of [...anchored.items, ...cur.items]) {
          if (seenIds.has(item.itemId)) continue;
          seenIds.add(item.itemId);
          merged.push(item);
        }
        setState({
          items: merged,
          oldestPageCursor: anchored.hasMoreBefore ? (anchored.oldestItemId ?? anchored.items[0]?.itemId) : undefined,
        });
        return true;
      }
    } catch (err) {
      console.warn("[transcriptHistoryStore] anchorItemId fallback failed:", err);
    }
    return seq === ensureLoadedSeq && getState().items.some((i) => i.itemId === targetItemId);
  };
  const flight = run().finally(() => {
    if (activeEnsureFlight === flight) activeEnsureFlight = undefined;
  });
  activeEnsureFlight = flight;
  return flight;
}

export function flushDetachedTailIfNeeded(nodeId: string, threadId: string): boolean {
  const key = cacheKey(nodeId, threadId);
  const gap = detachedGapTails.get(key);
  if (!gap) return false;
  const sel = getState().selected;
  if (!sel || sel.nodeId !== nodeId || sel.threadId !== threadId) return false;
  clearDetachedGapTail(key);
  transcriptState.detailWatermark = { epoch: gap.epoch, seq: gap.seq };
  transcriptState.selectedItemSeq = new Map(gap.itemSeq);
  transcriptState.selectedOlderPrefixDigest = gap.olderPrefixDigest;
  transcriptState.selectedTotalItems = gap.totalItems;
  markTranscriptItemsKnown(nodeId, threadId, gap.items);
  rememberThread(
    key,
    gap.items,
    gap.oldestPageCursor,
    gap.epoch,
    transcriptState.detailWatermark,
    gap.totalItems,
    transcriptState.selectedItemSeq,
    gap.olderPrefixDigest,
  );
  const displayItems = historyHooks.onMergeOptimisticItems
    ? historyHooks.onMergeOptimisticItems(nodeId, threadId, gap.items)
    : gap.items;
  setState((s) => ({
    items: displayItems,
    oldestPageCursor: gap.oldestPageCursor,
    userPrompts: buildMergedPrompts(s.userPrompts, displayItems),
  }));
  return true;
}

export function loadEarlierMessages(beforeApply: () => void, readingIds?: () => string[]) {
  const { selected, oldestPageCursor: cursor } = getState();
  const tKey = selected ? cacheKey(selected.nodeId, selected.threadId) : "";
  const forceHotRebuild = selected ? failedHotRebuildThreads.has(tKey) : false;
  const isPrevCursor = isPrevThreadCursor(cursor);
  const watermark = transcriptState.detailWatermark
    ? { ...transcriptState.detailWatermark }
    : (forceHotRebuild || isPrevCursor) && selected
      ? { epoch: threadCache.get(tKey)?.epoch ?? "", seq: 0 }
      : undefined;
  if (!selected || (!cursor && !forceHotRebuild) || transcriptState.reading || !watermark) return Promise.resolve();
  const watermarkEpoch = watermark.epoch;
  const watermarkSeq = watermark.seq;
  const version = transcriptState.selectionVersion;
  const generation = getNavigationGeneration();
  const { nodeId, threadId } = selected;
  const effectiveCursor = cursor ?? "__rebuild__";
  const key = JSON.stringify([nodeId, threadId, watermarkEpoch, effectiveCursor]);
  const existing = historyFlights.get(key);
  if (existing) return existing;
  const authVersion = nodeAuthVersion(nodeId);
  const current = () => {
    const state = getState();
    return (
      version === transcriptState.selectionVersion &&
      generation === getNavigationGeneration() &&
      state.selected?.nodeId === nodeId &&
      state.selected.threadId === threadId &&
      nodeAuthVersion(nodeId) === authVersion &&
      (forceHotRebuild || isPrevCursor || transcriptState.detailWatermark?.epoch === watermarkEpoch)
    );
  };
  const remote = client(nodeId);
  const invalidKey = historyCursorKey(nodeId, threadId, watermarkEpoch, effectiveCursor);
  const planProvider = (): BoundaryPlan => {
    const currentItems = getState().items;
    const visible = (readingIds?.() ?? []).filter(Boolean);
    if (visible.length) return buildBoundaryPlan(visible, currentItems);
    const preferred = (threadReadingPosition(nodeId, threadId)?.anchors ?? []).map((anchor) => anchor.id);
    if (preferred.length) return buildBoundaryPlan(preferred, currentItems);
    return buildBoundaryPlan([], currentItems);
  };
  const extendDetachedBaseline = (loadedItems: TranscriptItem[]) => {
    const pos = readingPositions.get(tKey) ?? threadCache.get(tKey)?.position;
    if (!pos?.detached) return;
    const base = new Set(pos.baselineIds ?? []);
    for (const item of loadedItems) if (isVisibleCountableItem(item)) base.add(item.itemId);
    const updatedPos: ReadingPosition = { ...pos, baselineIds: [...base].slice(-4096) };
    readingPositions.set(tKey, updatedPos);
    const c = threadCache.get(tKey);
    if (c) c.position = updatedPos;
  };
  async function load() {
    if (!forceHotRebuild && isPrevCursor && cursor) {
      try {
        const prevPage = await fetchPredecessorThreadPage(remote, tKey, threadId, cursor, current);
        if (!current()) return;
        beforeApply();
        markTranscriptItemsKnown(nodeId, threadId, prevPage.items);
        extendDetachedBaseline(prevPage.items);
        const items = prepend(prevPage.items, getState().items);
        transcriptState.selectedOlderPrefixDigest = undefined;
        setState({ items, oldestPageCursor: prevPage.nextCursor, rebuildError: false });
        rememberThread(
          tKey, items, prevPage.nextCursor, watermarkEpoch, transcriptState.detailWatermark ?? undefined,
          transcriptState.selectedTotalItems, transcriptState.selectedItemSeq, undefined,
        );
        return;
      } catch (error) {
        if (error instanceof RemoteHttpError && (error.status === 401 || error.status === 403)) invalidateNodeAuth(nodeId, authVersion);
        throw error;
      }
    }
    const selectSignal = getActiveSelectSignal();
    if (!forceHotRebuild && cursor && !invalidHistoryCursors.has(invalidKey)) {
      try {
        // Keep single-page physical transport decoupled from selectSignal so T2-07 A→B→A
        // can reuse the in-flight page and populate resolvedPageHandoffs without a 2nd HTTP call;
        // `!current()` below prevents stale commits while rebuild/backfill loops still cancel via selectSignal.
        const page = await fetchThreadPage(remote, nodeId, threadId, authVersion, nodeAuthVersion, watermarkEpoch, cursor);
        if (!current() || getState().oldestPageCursor !== cursor) return;
        if (page.epoch === watermarkEpoch) {
          const rawNextCursor = beforeCursor(page);
          if (rawNextCursor === cursor) throw Error("历史游标未前进，请重试");
          const nextCursor = rawNextCursor ?? nextBotPrevThreadCursor(tKey, threadId, page.thread);
          resolvedPageHandoffs.delete(invalidKey);
          beforeApply();
          markTranscriptItemsKnown(nodeId, threadId, page.items);
          extendDetachedBaseline(page.items);
          const merged = mergeTranscriptByIdentityAndOrder(
            { items: getState().items, epoch: watermarkEpoch, itemSeq: transcriptState.selectedItemSeq, totalItems: transcriptState.selectedTotalItems },
            {
              items: page.items,
              epoch: page.epoch,
              seq: page.seq,
              hasMoreBefore: Boolean(page.hasMoreBefore),
              oldestItemId: page.oldestItemId,
              prefixDigest: page.prefixDigest,
              totalItems: page.totalItems,
            },
            "prepend_older",
          );
          transcriptState.selectedItemSeq = merged.itemSeq;
          if (!transcriptState.detailWatermark || transcriptState.detailWatermark.epoch !== watermarkEpoch) {
            transcriptState.detailWatermark = { epoch: watermarkEpoch, seq: watermarkSeq };
          }
          if (page.totalItems !== undefined) transcriptState.selectedTotalItems = page.totalItems;
          transcriptState.selectedOlderPrefixDigest = page.prefixDigest;
          setState({ items: merged.items, oldestPageCursor: nextCursor, rebuildError: false });
          rememberThread(
            tKey, merged.items, nextCursor, watermarkEpoch, transcriptState.detailWatermark,
            transcriptState.selectedTotalItems, transcriptState.selectedItemSeq, transcriptState.selectedOlderPrefixDigest,
          );
          return;
        }
      } catch (error) {
        if (isAbortError(error) || selectSignal?.aborted || !current()) return;
        if (error instanceof RemoteHttpError && (error.status === 401 || error.status === 403)) {
          invalidateNodeAuth(nodeId, authVersion);
          throw error;
        }
        if (!(error instanceof RemoteHttpError && error.status === 409)) throw error;
        if (!current()) return;
      }
      invalidHistoryCursors.add(invalidKey);
      resolvedPageHandoffs.delete(invalidKey);
    }
    const frames: Frame[] = [...(pendingRecoveryFrames.get(tKey) ?? [])];
    const hadPriorOverflow = pendingRecoveryOverflow.has(tKey);
    const priorOverflowIds = new Set(pendingRecoveryOverflowIds.get(tKey) ?? []);
    transcriptState.recoveryFrames = frames;
    try {
      const initialAnchorId = planProvider().priorityIds[0];
      let tail = await remote.getThreadDetail(
        threadId,
        selectSignal,
        initialAnchorId ? { tail: 50, anchorItemId: initialAnchorId } : { tail: 50 },
      );
      if (!current()) return;
      const planWithOverflow = (extraIds: Set<string>) => () => {
        const base = planProvider();
        if (!extraIds.size) return base;
        const merged = new Set(base.requiredIds ?? []);
        for (const id of extraIds) merged.add(id);
        return { ...base, requiredIds: merged };
      };
      let rebuilt = await readToBoundary(
        remote, nodeId, threadId, authVersion, nodeAuthVersion, tail, planWithOverflow(priorOverflowIds), current, selectSignal,
      );
      if (!current()) return;
      let preReplayLen = rebuilt.items.length;
      let replayed = applyBufferedFramesWithItemSeq(nodeId, threadId, tail.epoch, tail.seq, rebuilt.items, rebuilt.itemSeq, frames);
      const accumulatedOverflowIds = new Set<string>(priorOverflowIds);
      for (const id of replayed.overflowItemIds) accumulatedOverflowIds.add(id);
      for (let catchUp = 0; catchUp < 3 && (replayed.overflowed || (catchUp === 0 && hadPriorOverflow)) && current(); catchUp++) {
        clearResolvedPageHandoffs(nodeId, threadId);
        const catchUpAnchor = planProvider().priorityIds[0];
        tail = await remote.getThreadDetail(
          threadId,
          selectSignal,
          catchUpAnchor ? { tail: 50, anchorItemId: catchUpAnchor } : { tail: 50 },
        );
        if (!current()) return;
        rebuilt = await readToBoundary(
          remote, nodeId, threadId, authVersion, nodeAuthVersion, tail, planWithOverflow(accumulatedOverflowIds), current, selectSignal,
        );
        if (!current()) return;
        preReplayLen = rebuilt.items.length;
        replayed = applyBufferedFramesWithItemSeq(nodeId, threadId, tail.epoch, tail.seq, rebuilt.items, rebuilt.itemSeq, frames);
        for (const id of replayed.overflowItemIds) accumulatedOverflowIds.add(id);
      }
      if (replayed.overflowed) throw Error("实时增量超出缓冲上限且未能完成对账，请重试");
      const items = replayed.items;
      const seq = replayed.seq;
      if (!current()) return;
      const painted = getState().items;
      if (painted.length) beforeApply();
      const ids = new Set(items.map((i) => i.itemId));
      const disjoint = Boolean(painted.length && !painted.some((i) => ids.has(i.itemId)));
      if (disjoint) toast.info("对话历史已变化，已载入新的记录");
      reconcileDetachedUnread(nodeId, threadId, items, disjoint);
      markTranscriptItemsKnown(nodeId, threadId, items);
      transcriptState.detailWatermark = { epoch: tail.epoch, seq };
      transcriptState.selectedItemSeq = rebuilt.itemSeq;
      transcriptState.selectedOlderPrefixDigest = rebuilt.olderPrefixDigest;
      transcriptState.selectedTotalItems =
        tail.totalItems !== undefined ? tail.totalItems + (items.length - preReplayLen) : undefined;
      pendingRecoveryFrames.delete(tKey);
      pendingRecoveryOverflow.delete(tKey);
      pendingRecoveryOverflowIds.delete(tKey);
      failedHotRebuildThreads.delete(tKey);
      clearDetachedGapTail(tKey);
      clearInvalidHistory(nodeId, threadId);
      resetPrevThreadChain(tKey, threadId);
      const rebuiltCursor = rebuilt.cursor ?? nextBotPrevThreadCursor(tKey, threadId, tail.thread);
      setState({ items, oldestPageCursor: rebuiltCursor, rebuildError: false, detailError: false });
      rememberThread(
        tKey, items, rebuiltCursor, tail.epoch, transcriptState.detailWatermark,
        transcriptState.selectedTotalItems, transcriptState.selectedItemSeq, transcriptState.selectedOlderPrefixDigest,
      );
    } catch (error) {
      if (error instanceof RemoteHttpError && (error.status === 401 || error.status === 403)) {
        invalidateNodeAuth(nodeId, authVersion);
        throw error;
      }
      if (current() && frames.length) saveBufferedRecoveryFrames(tKey, frames);
      throw error;
    } finally {
      if (transcriptState.recoveryFrames === frames) transcriptState.recoveryFrames = undefined;
    }
  }
  const request = load().finally(() => {
    if (historyFlights.get(key) === request) historyFlights.delete(key);
  });
  historyFlights.set(key, request);
  return request;
}

export async function selectThread(nodeId: string, threadId: string, source?: "snapshot" | "wakeup") {
  // A snapshot/wakeup refresh supersedes earlier reads without cancelling a pending startup restore.
  if (source !== "snapshot" && source !== "wakeup") bumpNavigationGeneration();
  const flight = readSelectedThread(nodeId, threadId, 0, source);
  activeSelectFlight = flight;
  try {
    return await flight;
  } finally {
    if (activeSelectFlight === flight) activeSelectFlight = undefined;
  }
}

export function refreshSelectedThreadTail(
  targetNodeId?: string,
  reason: "visibility" | "online" | "reconnect" = "visibility",
): void {
  const state = getState();
  if (state.draftChat || state.draftBotChat) return;
  const sel = state.selected;
  if (!sel) return;
  if (targetNodeId && sel.nodeId !== targetNodeId) return;
  if (!connections.has(sel.nodeId)) return;
  if (state.nodes[sel.nodeId]?.status !== "online") return;
  if (activeSelectFlight || transcriptState.reading) return;
  const key = cacheKey(sel.nodeId, sel.threadId);
  const nowMs = Date.now();
  const lastAt = lastWakeupCatchUpAt.get(key) ?? 0;
  if (reason !== "reconnect" && nowMs - lastAt < WAKEUP_THROTTLE_MS) return;
  lastWakeupCatchUpAt.set(key, nowMs);
  void selectThread(sel.nodeId, sel.threadId, "wakeup");
}

async function readSelectedThread(
  nodeId: string,
  threadId: string,
  retry: number,
  source?: "snapshot" | "wakeup",
) {
  const selectController = beginSelectAbortController();
  const signal = selectController.signal;
  historyFlights.clear();
  transcriptState.recoveryFrames = undefined;
  const previous = getState();
  const key = cacheKey(nodeId, threadId);
  const prevKey = previous.selected ? cacheKey(previous.selected.nodeId, previous.selected.threadId) : undefined;
  if (prevKey && prevKey !== key) {
    clearDetachedGapTail(prevKey);
  }
  const previousWatermark = transcriptState.detailWatermark ? { ...transcriptState.detailWatermark } : null;
  const previousItemSeq = new Map(transcriptState.selectedItemSeq);
  if (
    !transcriptState.reading &&
    transcriptState.detailWatermark &&
    !previous.detailError &&
    previous.selected &&
    transcriptState.selectedAuthVersion === nodeAuthVersion(previous.selected.nodeId)
  ) {
    rememberThread(
      prevKey!,
      previous.items,
      previous.oldestPageCursor,
      transcriptState.detailWatermark.epoch,
      transcriptState.detailWatermark,
      transcriptState.selectedTotalItems,
      transcriptState.selectedItemSeq,
      transcriptState.selectedOlderPrefixDigest,
      prevKey !== key,
    );
  }
  const authVersion = nodeAuthVersion(nodeId);
  const sameIdentity = prevKey === key && transcriptState.selectedAuthVersion === authVersion;
  const cached = threadCache.get(key);
  const version = ++transcriptState.selectionVersion;
  const priorReading = prevKey === key ? transcriptState.reading : undefined;
  const frames: Frame[] = [...(pendingRecoveryFrames.get(key) ?? []), ...(priorReading ?? [])];
  transcriptState.reading = frames;
  transcriptState.detailWatermark = null;
  transcriptState.selectedItemSeq = new Map();
  transcriptState.selectedOlderPrefixDigest = cached?.olderPrefixDigest;
  transcriptState.selectedTotalItems = cached?.totalItems;

  if (!retry) {
    const { draftChat, savedDraftChat } = getState();
    const stashed = hasUnsentDraft(draftChat) ? draftChat : savedDraftChat;
    transcriptState.selectedAuthVersion = authVersion;
    if (sameIdentity) {
      setState({
        detailError: false,
        rebuildError: false,
        draftChat: undefined,
        draftBotChat: undefined,
        savedDraftChat: stashed,
      });
    } else {
      if (cached) {
        threadCache.delete(key);
        threadCache.set(key, cached);
        markTranscriptItemsKnown(nodeId, threadId, cached.items);
      }
      const initialItems = cached?.items ?? [];
      setState({
        pendingDocRef: null,
        draftChat: undefined,
        draftBotChat: undefined,
        savedDraftChat: stashed,
        selected: { nodeId, threadId },
        items: historyHooks.onMergeOptimisticItems
          ? historyHooks.onMergeOptimisticItems(nodeId, threadId, initialItems)
          : initialItems,
        userPrompts: [],
        oldestPageCursor: cached?.oldestPageCursor,
        loading: !cached,
        detailError: false,
        rebuildError: false,
      });
    }
  }

  const selectionCurrent = () => {
    const state = getState();
    return (
      !signal.aborted &&
      version === transcriptState.selectionVersion &&
      state.selected?.nodeId === nodeId &&
      state.selected.threadId === threadId &&
      nodeAuthVersion(nodeId) === authVersion
    );
  };
  const sameThreadReload = sameIdentity && !retry;
  const anchorUserId = sameThreadReload
    ? previous.items.findLast(
        (it) => it.type === "user" && !historyHooks.isPendingOptimisticItem?.(nodeId, threadId, it.itemId),
      )?.itemId
    : undefined;

  try {
    const remote = client(nodeId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const cachedPrimaryAnchor =
        cached?.position?.anchors?.[0]?.id ?? (cached && cached.items.length > 50 ? cached.items[0]?.itemId : anchorUserId);
      let detail: ThreadPage = await remote.getThreadDetail(
        threadId,
        signal,
        cachedPrimaryAnchor ? { tail: 50, anchorItemId: cachedPrimaryAnchor } : { tail: 50 },
      );
      if (!selectionCurrent()) return;
      const epoch = getState().nodes[nodeId]?.snapshot?.epoch;
      if (epoch && detail.epoch !== epoch) continue;
      if (
        detail.runtime &&
        !frames.some((f) => f.epoch === detail.epoch && f.seq > detail.seq && f.event.type === "thread-runtime-updated")
      ) {
        historyHooks.onEvent?.(nodeId, { type: "thread-runtime-updated", threadId, runtime: detail.runtime });
      }

      const prevChainSnap = snapshotPrevThreadChain(key);
      resetPrevThreadChain(key, threadId);

      const savedPos = readingPositions.get(key) ?? cached?.position;
      const isDetached = Boolean(savedPos?.detached);
      const mergeMode: MergeTranscriptMode = isDetached ? "detached_refresh" : "tail_refresh";
      const baseCached = cached
        ? {
            items: cached.items,
            epoch: cached.epoch,
            itemSeq: cached.itemSeq,
            oldestPageCursor: cached.oldestPageCursor,
            olderPrefixDigest: cached.olderPrefixDigest,
            totalItems: cached.totalItems,
            dirty: cached.dirty,
            detached: isDetached,
          }
        : sameIdentity && previous.items.length > 0 && previousWatermark
          ? {
              items: previous.items,
              epoch: previousWatermark.epoch,
              itemSeq: previousItemSeq,
              oldestPageCursor: previous.oldestPageCursor,
              olderPrefixDigest: transcriptState.selectedOlderPrefixDigest,
              totalItems: transcriptState.selectedTotalItems,
              dirty: false,
              detached: isDetached,
            }
          : undefined;

      let merged = mergeTranscriptByIdentityAndOrder(
        baseCached,
        {
          items: detail.items,
          epoch: detail.epoch,
          seq: detail.seq,
          hasMoreBefore: Boolean(detail.hasMoreBefore),
          oldestItemId: detail.oldestItemId,
          prefixDigest: detail.prefixDigest,
          totalItems: detail.totalItems,
        },
        mergeMode,
      );

      // Detached with a gap: keep current anchored items stable, unlock live streaming immediately,
      // update unread badge, and run non-blocking background gap-fill with AbortSignal!
      if (merged.preservedDetachedView && merged.tailIncomingItems) {
        const tailItemSeq = new Map<string, number>(merged.tailIncomingItems.map((i) => [i.itemId, detail.seq]));
        const tailReplayed = applyBufferedFramesWithItemSeq(
          nodeId, threadId, detail.epoch, detail.seq, merged.tailIncomingItems, tailItemSeq, frames,
        );
        const parkedCursor = beforeCursor(detail) ?? nextBotPrevThreadCursor(key, threadId, detail.thread);
        const visibleCachedIds = new Set(merged.items.map((i) => i.itemId));
        for (const item of tailReplayed.items) {
          if (!visibleCachedIds.has(item.itemId) && isVisibleCountableItem(item)) {
            acceptLiveVisibleItem(nodeId, threadId, item.itemId);
          }
        }
        clearDetachedGapTail(key);
        detachedGapTails.set(key, {
          epoch: detail.epoch,
          seq: tailReplayed.seq,
          items: tailReplayed.items,
          oldestPageCursor: parkedCursor,
          olderPrefixDigest: detail.prefixDigest,
          totalItems: detail.totalItems,
          itemSeq: tailItemSeq,
        });
        restorePrevThreadChain(key, prevChainSnap);
        transcriptState.detailWatermark = { epoch: detail.epoch, seq: tailReplayed.seq };
        transcriptState.selectedItemSeq = merged.itemSeq;
        transcriptState.selectedOlderPrefixDigest = merged.olderPrefixDigest;
        transcriptState.selectedTotalItems = merged.totalItems;
        transcriptState.reading = undefined;
        pendingRecoveryFrames.delete(key);
        pendingRecoveryOverflow.delete(key);
        pendingRecoveryOverflowIds.delete(key);
        failedHotRebuildThreads.delete(key);
        setState((s) => ({
          loading: false,
          detailError: false,
          rebuildError: false,
          tailReadRevision: s.tailReadRevision + 1,
        }));
        const rawTailCursor = beforeCursor(detail);
        if (rawTailCursor) {
          runDetachedGapFill({
            remote,
            nodeId,
            threadId,
            key,
            authVersion,
            getNodeAuthVersion: nodeAuthVersion,
            epoch: detail.epoch,
            initialCursor: rawTailCursor,
            parentSignal: signal,
            isCurrent: selectionCurrent,
            getCurrentItems: () => getState().items,
            getSelectedItemSeq: () => transcriptState.selectedItemSeq,
            onBridgeMatched: ({ fullItems, mergedSeq, liveGap }) => {
              transcriptState.selectedItemSeq = mergedSeq;
              transcriptState.detailWatermark = {
                epoch: detail.epoch,
                seq: Math.max(liveGap.seq, transcriptState.detailWatermark?.seq ?? 0),
              };
              const preservedCursor = getState().oldestPageCursor;
              markTranscriptItemsKnown(nodeId, threadId, fullItems);
              reconcileDetachedUnread(nodeId, threadId, fullItems, false);
              rememberThread(
                key, fullItems, preservedCursor, detail.epoch, transcriptState.detailWatermark,
                liveGap.totalItems, mergedSeq, transcriptState.selectedOlderPrefixDigest,
              );
              const displayItems = historyHooks.onMergeOptimisticItems
                ? historyHooks.onMergeOptimisticItems(nodeId, threadId, fullItems)
                : fullItems;
              setState((s) => ({
                items: displayItems,
                userPrompts: buildMergedPrompts(s.userPrompts, displayItems),
              }));
            },
          });
        }
        return;
      }

      clearDetachedGapTail(key);
      if (merged.usedCachedPrefix) restorePrevThreadChain(key, prevChainSnap);
      let items = merged.items;
      let itemSeq = merged.itemSeq;
      let oldestPageCursor = merged.usedCachedPrefix
        ? merged.oldestPageCursor
        : (merged.oldestPageCursor ?? nextBotPrevThreadCursor(key, threadId, detail.thread));
      let olderPrefixDigest = merged.olderPrefixDigest;

      // Rebuild only when an already-loaded prefix was rewritten/deleted on the server.
      // When reconnecting/waking with >50 new messages (disjoint tail), display the latest tail
      // immediately and backfill the anchor user prompt asynchronously without blocking live streaming.
      let deferredAnchorBackfill = false;
      if (merged.prefixInvalidated && baseCached && detail.hasMoreBefore) {
        const anchorIds = (savedPos?.anchors ?? []).map((a) => a.id);
        const targetMinCount = Math.min(baseCached.items.length, detail.totalItems ?? baseCached.items.length);
        const rebuilt = await readToBoundary(
          remote, nodeId, threadId, authVersion, nodeAuthVersion, detail,
          () => buildBoundaryPlan(anchorIds, baseCached.items, targetMinCount, anchorUserId ? [anchorUserId] : []),
          selectionCurrent, signal,
        );
        if (!selectionCurrent()) return;
        items = rebuilt.items;
        itemSeq = rebuilt.itemSeq;
        oldestPageCursor = rebuilt.cursor ?? nextBotPrevThreadCursor(key, threadId, detail.thread);
        olderPrefixDigest = rebuilt.olderPrefixDigest;
      } else if (!merged.usedCachedPrefix && detail.hasMoreBefore && sameIdentity && anchorUserId && !items.some((i) => i.itemId === anchorUserId)) {
        deferredAnchorBackfill = true;
      }

      if (merged.disjoint && cached?.items.length && cached.epoch !== detail.epoch) {
        toast.info("对话历史已变化，已载入新的记录");
      }
      if (cached?.items.length && cached.epoch === detail.epoch) {
        const cachedIds = new Set(cached.items.map((item) => item.itemId));
        let lastCommon = -1;
        for (let i = 0; i < items.length; i++) if (cachedIds.has(items[i]!.itemId)) lastCommon = i;
        if (lastCommon >= 0) {
          for (let i = lastCommon + 1; i < items.length; i++) {
            const item = items[i]!;
            if (cachedIds.has(item.itemId)) continue;
            if (isVisibleCountableItem(item)) acceptLiveVisibleItem(nodeId, threadId, item.itemId);
          }
        }
      }

      let preHotReplayLen = items.length;
      let replayed = applyBufferedFramesWithItemSeq(nodeId, threadId, detail.epoch, detail.seq, items, itemSeq, frames);
      for (let catchUp = 0; catchUp < 2 && replayed.overflowed && selectionCurrent(); catchUp++) {
        const freshTail = await remote.getThreadDetail(threadId, signal, { tail: 50 });
        if (!selectionCurrent()) return;
        detail = freshTail;
        merged = mergeTranscriptByIdentityAndOrder(
          baseCached,
          {
            items: freshTail.items,
            epoch: freshTail.epoch,
            seq: freshTail.seq,
            hasMoreBefore: Boolean(freshTail.hasMoreBefore),
            oldestItemId: freshTail.oldestItemId,
            prefixDigest: freshTail.prefixDigest,
            totalItems: freshTail.totalItems,
          },
          mergeMode,
        );
        items = merged.items;
        itemSeq = merged.itemSeq;
        oldestPageCursor = merged.usedCachedPrefix
          ? merged.oldestPageCursor
          : (merged.oldestPageCursor ?? nextBotPrevThreadCursor(key, threadId, freshTail.thread));
        olderPrefixDigest = merged.olderPrefixDigest;
        preHotReplayLen = items.length;
        replayed = applyBufferedFramesWithItemSeq(nodeId, threadId, freshTail.epoch, freshTail.seq, items, itemSeq, frames);
      }
      if (replayed.overflowed) throw Error("实时增量超出缓冲上限且未能完成对账，请重试");

      items = replayed.items;
      transcriptState.detailWatermark = { epoch: detail.epoch, seq: replayed.seq };
      transcriptState.selectedItemSeq = itemSeq;
      transcriptState.selectedOlderPrefixDigest = olderPrefixDigest;
      transcriptState.selectedTotalItems =
        detail.totalItems !== undefined ? detail.totalItems + (items.length - preHotReplayLen) : undefined;
      reconcileDetachedUnread(nodeId, threadId, items, merged.disjoint);
      markTranscriptItemsKnown(nodeId, threadId, items);
      if (!selectionCurrent()) return;
      transcriptState.reading = undefined;
      pendingRecoveryFrames.delete(key);
      pendingRecoveryOverflow.delete(key);
      pendingRecoveryOverflowIds.delete(key);
      failedHotRebuildThreads.delete(key);
      rememberThread(
        key, items, oldestPageCursor, detail.epoch, transcriptState.detailWatermark,
        transcriptState.selectedTotalItems, transcriptState.selectedItemSeq, transcriptState.selectedOlderPrefixDigest,
      );
      const displayItems = historyHooks.onMergeOptimisticItems
        ? historyHooks.onMergeOptimisticItems(nodeId, threadId, items)
        : items;
      const mergedPrompts = buildMergedPrompts(detail.userPrompts, displayItems);
      setState((s) => ({
        items: displayItems,
        userPrompts: mergedPrompts,
        oldestPageCursor,
        loading: false,
        detailError: false,
        rebuildError: false,
        tailReadRevision: s.tailReadRevision + 1,
      }));
      if (deferredAnchorBackfill && anchorUserId) {
        const backfillDetail = detail;
        void (async () => {
          try {
            const rebuilt = await readToBoundary(
              remote, nodeId, threadId, authVersion, nodeAuthVersion, backfillDetail,
              () => buildBoundaryPlan([], previous.items, previous.items.length, [anchorUserId]),
              selectionCurrent, signal,
            );
            if (!selectionCurrent() || signal.aborted) return;
            const liveState = getState();
            if (liveState.selected?.nodeId !== nodeId || liveState.selected?.threadId !== threadId) return;
            if (liveState.oldestPageCursor !== oldestPageCursor) return;
            const existingIds = new Set(liveState.items.map((item) => item.itemId));
            const olderOnly = rebuilt.items.filter((item) => !existingIds.has(item.itemId));
            const mergedBack = mergeTranscriptByIdentityAndOrder(
              { items: liveState.items, epoch: backfillDetail.epoch, itemSeq: transcriptState.selectedItemSeq, totalItems: transcriptState.selectedTotalItems },
              {
                items: olderOnly,
                epoch: backfillDetail.epoch,
                seq: backfillDetail.seq,
                hasMoreBefore: Boolean(rebuilt.cursor),
                oldestItemId: rebuilt.cursor,
                prefixDigest: rebuilt.olderPrefixDigest,
                totalItems: backfillDetail.totalItems,
              },
              "prepend_older",
            );
            const nextCursor = rebuilt.cursor ?? nextBotPrevThreadCursor(key, threadId, backfillDetail.thread);
            transcriptState.selectedItemSeq = mergedBack.itemSeq;
            transcriptState.selectedOlderPrefixDigest = rebuilt.olderPrefixDigest;
            markTranscriptItemsKnown(nodeId, threadId, rebuilt.items);
            rememberThread(
              key, mergedBack.items, nextCursor, backfillDetail.epoch, transcriptState.detailWatermark ?? undefined,
              transcriptState.selectedTotalItems, transcriptState.selectedItemSeq, transcriptState.selectedOlderPrefixDigest,
            );
            const finalDisplay = historyHooks.onMergeOptimisticItems
              ? historyHooks.onMergeOptimisticItems(nodeId, threadId, mergedBack.items)
              : mergedBack.items;
            setState({
              items: finalDisplay,
              userPrompts: buildMergedPrompts(backfillDetail.userPrompts, finalDisplay),
              oldestPageCursor: nextCursor,
            });
          } catch {
            // Non-blocking background anchor backfill failure never discards already-displayed latest messages.
          }
        })();
      }
      return;
    }
    throw new Error("执行机已重启");
  } catch (error) {
    if (error instanceof RemoteHttpError && (error.status === 401 || error.status === 403)) {
      invalidateNodeAuth(nodeId, authVersion);
      return;
    }
    if (isAbortError(error) || !selectionCurrent()) return;
    if (frames.length) saveBufferedRecoveryFrames(key, frames);

    const hasCachedItems = Boolean(cached?.items.length);
    const delay = RETRY_BACKOFF_DELAYS_MS[retry];

    // Preserve live streaming watermark on cached-hit failure so incoming WS deltas are never permanently dropped.
    const nodeEpoch = getState().nodes[nodeId]?.snapshot?.epoch;
    if (hasCachedItems && cached?.watermark && (!nodeEpoch || nodeEpoch === cached.epoch)) {
      const restoredSeq = new Map<string, number>(cached.itemSeq ?? []);
      const liveReplayed = applyBufferedFramesWithItemSeq(
        nodeId, threadId, cached.epoch, cached.watermark.seq, [...getState().items], restoredSeq, frames,
      );
      transcriptState.detailWatermark = { epoch: cached.epoch, seq: liveReplayed.seq };
      transcriptState.selectedItemSeq = restoredSeq;
      if (liveReplayed.items.length !== getState().items.length || liveReplayed.seq > cached.watermark.seq) {
        setState({ items: liveReplayed.items });
      }
    }

    if (hasCachedItems && !sameThreadReload && delay !== undefined) {
      failedHotRebuildThreads.add(key);
      setState((s) => ({
        loading: false,
        detailError: false,
        rebuildError: true,
        tailReadRevision: s.tailReadRevision + 1,
      }));
    } else {
      if (hasCachedItems) failedHotRebuildThreads.add(key);
      setState({ loading: false, detailError: true, rebuildError: false });
    }

    if (delay !== undefined && connections.has(nodeId) && !(error instanceof RemoteHttpError && error.status === 404)) {
      const gen = getNavigationGeneration();
      const timer = setTimeout(() => {
        const selected = getState().selected;
        if (
          gen === getNavigationGeneration() &&
          version === transcriptState.selectionVersion &&
          selected?.nodeId === nodeId &&
          selected.threadId === threadId
        ) {
          void readSelectedThread(nodeId, threadId, retry + 1, source);
        }
      }, delay);
      setPendingSelectRetryTimer(timer);
    }
  } finally {
    if (transcriptState.reading === frames) transcriptState.reading = undefined;
  }
}

export function dropNodeThreadCache(id: string, loadingOnSelected = true) {
  nodeAuthVersions.set(id, nodeAuthVersion(id) + 1);
  abortThreadFlights(id);
  const allKeys = new Set<string>([
    ...threadCache.keys(),
    ...readingPositions.keys(),
    ...transcriptIdBaselines.keys(),
    ...pendingRecoveryFrames.keys(),
    ...pendingRecoveryOverflow,
    ...pendingRecoveryOverflowIds.keys(),
    ...failedHotRebuildThreads,
    ...detachedGapTails.keys(),
  ]);
  for (const key of allKeys) {
    if (JSON.parse(key)[0] === id) evictThreadState(key, false);
  }
  clearInvalidHistory(id);
  clearNodePrevThreadChains(id);
  clearResolvedPageHandoffs(id);
  if (getState().selected?.nodeId === id) {
    abortActiveSelect();
    bumpNavigationGeneration();
    transcriptState.selectionVersion++;
    transcriptState.reading = undefined;
    transcriptState.recoveryFrames = undefined;
    transcriptState.detailWatermark = null;
    transcriptState.selectedItemSeq = new Map();
    transcriptState.selectedOlderPrefixDigest = undefined;
    setState({
      items: [],
      oldestPageCursor: undefined,
      loading: loadingOnSelected,
      detailError: false,
      rebuildError: false,
    });
  }
}

export function invalidateNodeAuth(id: string, observedAuthVersion?: number) {
  if (observedAuthVersion !== undefined && nodeAuthVersion(id) !== observedAuthVersion) return;
  dropNodeThreadCache(id, false);
  historyHooks.onInvalidateBotCache?.(id);
  const curBots = getState().botItemsByThread;
  const filteredBots = Object.fromEntries(Object.entries(curBots).filter(([k]) => !k.startsWith(id + ":")));
  if (Object.keys(filteredBots).length !== Object.keys(curBots).length) {
    setState({ botItemsByThread: filteredBots });
  }
  const currentSnap = getState().nodes[id]?.snapshot;
  const scrubbedSnapshot = currentSnap
    ? {
        ...currentSnap,
        pendingApprovals: [],
        pendingGavels: [],
        touchedFilesByThread: {},
        threadRuntimeByThread: {},
      }
    : undefined;
  patchNodeView(id, {
    status: "unauthorized",
    health: undefined,
    ...(scrubbedSnapshot ? { snapshot: scrubbedSnapshot } : {}),
  });
}
