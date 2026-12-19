import { assistantHasContent, type TranscriptItem, type WsEventPayload } from "../../shared/protocol";
import { getState, setState, type ConnectionCursor } from "./nodeConnectionStore";

export type ReadingPosition = {
  anchors: { id: string; offset: number }[];
  expanded: string[];
  detached?: boolean;
  baselineIds?: string[];
  unreadIds?: string[];
};

export type HistoryCache = {
  items: TranscriptItem[];
  oldestPageCursor?: string;
  olderPrefixDigest?: string;
  epoch: string;
  watermark?: ConnectionCursor;
  itemSeq?: Map<string, number>;
  totalItems?: number;
  dirty?: boolean;
  bytes: number;
  position?: ReadingPosition;
};

export const cacheKey = (nodeId: string, threadId: string) => JSON.stringify([nodeId, threadId]);
export const threadCache = new Map<string, HistoryCache>();
export const readingPositions = new Map<string, ReadingPosition>();
export const transcriptIdBaselines = new Map<string, Set<string>>();

export type VisibleTranscriptItemEvent = { nodeId: string; threadId: string; itemId: string };
const visibleTranscriptListeners = new Set<(event: VisibleTranscriptItemEvent) => void>();

export function subscribeVisibleTranscriptItems(listener: (event: VisibleTranscriptItemEvent) => void) {
  visibleTranscriptListeners.add(listener);
  return () => {
    visibleTranscriptListeners.delete(listener);
  };
}

export function isVisibleCountableItem(item: TranscriptItem) {
  return item.type === "user" || (item.type === "assistant" && assistantHasContent(item));
}

export function eventTargetItemId(e: WsEventPayload): string | undefined {
  if (e.type === "transcript-item" || e.type === "tool-call-update") return e.item.itemId;
  if (e.type === "assistant-delta" || e.type === "thought-delta") return e.itemId;
}

export function liveVisibleItemId(e: WsEventPayload) {
  if (e.type === "transcript-item") {
    if (e.item.type === "user") return e.item.itemId;
    if (e.item.type === "assistant" && assistantHasContent(e.item)) return e.item.itemId;
  }
  if (e.type === "assistant-delta" && e.delta.length) return e.itemId;
}

export function transcriptBaseline(key: string) {
  let ids = transcriptIdBaselines.get(key);
  if (!ids) transcriptIdBaselines.set(key, (ids = new Set()));
  transcriptIdBaselines.delete(key);
  transcriptIdBaselines.set(key, ids);
  while (ids.size > 4096) {
    const first = ids.values().next().value;
    if (first === undefined) break;
    ids.delete(first);
  }
  for (const oldest of transcriptIdBaselines.keys()) {
    if (transcriptIdBaselines.size <= 32) break;
    const selected = getState().selected;
    if (selected && cacheKey(selected.nodeId, selected.threadId) === oldest) continue;
    transcriptIdBaselines.delete(oldest);
  }
  return ids;
}

export function markTranscriptItemsKnown(nodeId: string, threadId: string, items: readonly TranscriptItem[]) {
  const key = cacheKey(nodeId, threadId);
  const ids = transcriptBaseline(key);
  for (const item of items) if (isVisibleCountableItem(item)) ids.add(item.itemId);
}

export function recordDetachedUnreadLive(nodeId: string, threadId: string, itemId: string) {
  const key = cacheKey(nodeId, threadId);
  const pos = readingPositions.get(key) ?? threadCache.get(key)?.position;
  if (!pos?.detached) return;
  const baseSet = new Set(pos.baselineIds ?? []);
  if (baseSet.has(itemId)) return;
  const unreadSet = new Set(pos.unreadIds ?? []);
  if (unreadSet.has(itemId)) return;
  unreadSet.add(itemId);
  const next: ReadingPosition = { ...pos, baselineIds: [...baseSet], unreadIds: [...unreadSet] };
  readingPositions.set(key, next);
  const cached = threadCache.get(key);
  if (cached) cached.position = next;
  setState((s) => ({ unreadRevision: s.unreadRevision + 1 }));
}

export function acceptLiveVisibleItem(nodeId: string, threadId: string, itemId: string) {
  const key = cacheKey(nodeId, threadId);
  recordDetachedUnreadLive(nodeId, threadId, itemId);
  const ids = transcriptBaseline(key);
  if (ids.has(itemId)) return;
  ids.add(itemId);
  const event = { nodeId, threadId, itemId };
  for (const listener of visibleTranscriptListeners) listener(event);
}

export function reconcileDetachedUnread(nodeId: string, threadId: string, items: readonly TranscriptItem[], disjoint = false) {
  const key = cacheKey(nodeId, threadId);
  const pos = readingPositions.get(key) ?? threadCache.get(key)?.position;
  if (!pos?.detached) return;
  const visibleIds = items.filter(isVisibleCountableItem).map((i) => i.itemId);
  const visibleSet = new Set(visibleIds);
  let nextBase: string[];
  let nextUnread: string[];
  if (disjoint) {
    nextBase = visibleIds;
    nextUnread = [];
  } else {
    const baseSet = new Set(pos.baselineIds ?? []);
    const unreadSet = new Set((pos.unreadIds ?? []).filter((id) => visibleSet.has(id)));
    let lastBaseIdx = -1;
    let firstUnreadIdx = -1;
    for (let i = 0; i < items.length; i++) {
      const id = items[i].itemId;
      if (baseSet.has(id)) lastBaseIdx = i;
      if (firstUnreadIdx < 0 && unreadSet.has(id)) firstUnreadIdx = i;
    }
    if (lastBaseIdx < 0 && firstUnreadIdx < 0) {
      nextBase = visibleIds;
      nextUnread = [];
    } else {
      const boundaryIdx = lastBaseIdx >= 0 ? lastBaseIdx : firstUnreadIdx - 1;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!isVisibleCountableItem(item)) continue;
        if (i <= boundaryIdx && !unreadSet.has(item.itemId)) {
          baseSet.add(item.itemId);
        } else if (i > boundaryIdx && !baseSet.has(item.itemId)) {
          unreadSet.add(item.itemId);
          acceptLiveVisibleItem(nodeId, threadId, item.itemId);
        }
      }
      nextBase = [...baseSet].slice(-4096);
      nextUnread = [...unreadSet];
    }
  }
  const next: ReadingPosition = { ...pos, baselineIds: nextBase, unreadIds: nextUnread };
  readingPositions.set(key, next);
  const cached = threadCache.get(key);
  if (cached) cached.position = next;
  setState((s) => ({ unreadRevision: s.unreadRevision + 1 }));
}

export function threadReadingPosition(nodeId: string, threadId: string, position?: ReadingPosition | null) {
  const key = cacheKey(nodeId, threadId);
  const cached = threadCache.get(key);
  if (position !== undefined) {
    if (position === null) {
      readingPositions.delete(key);
      if (cached) cached.position = undefined;
    } else {
      const prev = readingPositions.get(key) ?? cached?.position;
      let baselineIds = position.baselineIds ?? prev?.baselineIds;
      let unreadIds = position.unreadIds ?? prev?.unreadIds;
      if (position.detached && !prev?.detached && !position.baselineIds) {
        const currentItems =
          getState().selected?.nodeId === nodeId && getState().selected?.threadId === threadId
            ? getState().items
            : (cached?.items ?? []);
        const base = new Set<string>([
          ...Array.from(transcriptBaseline(key)),
          ...currentItems.filter(isVisibleCountableItem).map((i) => i.itemId),
        ]);
        baselineIds = [...base].slice(-4096);
        unreadIds = [];
      } else if (!position.detached) {
        baselineIds = undefined;
        unreadIds = undefined;
      }
      const merged: ReadingPosition = {
        anchors: position.anchors,
        expanded: position.expanded,
        detached: position.detached,
        ...(baselineIds !== undefined ? { baselineIds } : {}),
        ...(unreadIds !== undefined ? { unreadIds } : {}),
      };
      readingPositions.set(key, merged);
      while (readingPositions.size > 32) {
        const oldest = readingPositions.keys().next().value;
        if (!oldest) break;
        const sel = getState().selected;
        if (sel && cacheKey(sel.nodeId, sel.threadId) === oldest) {
          const val = readingPositions.get(oldest)!;
          readingPositions.delete(oldest);
          readingPositions.set(oldest, val);
          continue;
        }
        readingPositions.delete(oldest);
      }
      if (cached) {
        cached.position = merged;
        threadCache.delete(key);
        threadCache.set(key, cached);
      }
    }
  }
  return readingPositions.get(key) ?? cached?.position;
}
