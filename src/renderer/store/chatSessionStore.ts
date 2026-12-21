import { create } from "zustand";
import { toast } from "sonner";
import {
  foldUserAttachmentMarkers,
  resolveNotificationSettings,
} from "../../shared/protocol";
import type {
  KernelSnapshot,
  MachineNodeConfig,
  PendingQuestionCard,
  WsEventPayload,
} from "../../shared/protocol";
import type { RemoteKernelClient } from "../../shared/remoteClient";
import { verifyOpenTickets, settleGavelFromEvent } from "./gavelActionStore";
import {
  client,
  connections,
  errorLabel,
  getState,
  patchNodeView,
  refreshNodeConfigs,
  refreshProbeList,
  setState,
  type ConnectionCursor,
} from "./nodeConnectionStore";
import { eventThread, projectEvent, updateItems, versionField } from "./projection";

let entriesInvalidationHandler: ((nodeId: string, entryIds: readonly string[]) => void) | undefined;

export function registerEntriesInvalidationHandler(
  fn: (nodeId: string, entryIds: readonly string[]) => void,
): void {
  entriesInvalidationHandler = fn;
}
import { applyRoomWsEvent, notifyRoomsNodeReconnected } from "./roomsWsBridge";
import { clearVisibleDelta, recordVisibleDelta } from "./threadActivityState";
import {
  clearOptimisticUserItems,
  isPendingOptimisticUserItem,
  openBotThreadInMain,
  reconcileAndMergeOptimisticUserItems,
  registerActionEventDispatcher,
  registerQuestionCardClearer,
  resolveOptimisticUserItem,
  setOptimisticArchived,
} from "./chatActionsStore";
import {
  abortActiveSelect,
  clearDetachedGapTail,
  clearResolvedPageHandoffs,
  detachedGapTails,
  enforceThreadCacheBudget,
  evictThreadState,
  failedHotRebuildThreads,
  invalidHistoryCursors,
  pendingRecoveryFrames,
  pendingRecoveryOverflow,
  pendingRecoveryOverflowIds,
  physicalPageFlights,
  refreshSelectedThreadTail,
  registerTranscriptHooks,
  resolvedPageHandoffs,
  selectThread,
  transcriptState,
} from "./transcriptHistoryStore";
import { installTranscriptWakeupListeners } from "./transcriptSyncEngine";

declare module "./nodeConnectionStore" {
  interface NodeView {
    lastReconnectedAt?: string;
  }
}

const nodeLastReconnectedAtById = new Map<string, string>();
const everOnlineGenerationByNodeId = new Map<string, number | undefined>();
export function getNodeLastReconnectedAt(nodeId: string): string | undefined {
  return getState().nodes[nodeId]?.lastReconnectedAt ?? nodeLastReconnectedAtById.get(nodeId);
}
import {
  acceptLiveVisibleItem,
  cacheKey,
  eventTargetItemId,
  liveVisibleItemId,
  readingPositions,
  threadCache,
  transcriptIdBaselines,
} from "./transcriptReadTracker";
import {
  clearResourceStore,
  clearStreamSeq,
  invalidateGatewayModules,
  recordStreamSeq,
} from "./resourceStore";
import { reconcileTerminals, releaseIdleTerminals, releaseTerminal } from "./terminalCache";

type Cursor = ConnectionCursor;
type Frame = Cursor & { event: WsEventPayload };

const notifiedOnce = new Set<string>();

interface OptimisticArchiveEntry {
  inFlight: boolean;
  settledAt: number | null;
  rootThreadId?: string;
}
const optimisticArchiveEntries = new Map<string, OptimisticArchiveEntry>();
const OPTIMISTIC_ARCHIVE_SETTLED_GRACE_MS = 5_000;

export function markOptimisticArchiveInFlight(
  nodeId: string,
  rootThreadId: string,
  descendantIds: readonly string[],
  inFlight: boolean,
): void {
  const settledAt = inFlight ? null : Date.now();
  const rootKey = `${nodeId}:${rootThreadId}`;
  if (inFlight || getState().optimisticArchivedIds[rootKey]) {
    optimisticArchiveEntries.set(rootKey, { inFlight, settledAt });
  } else {
    optimisticArchiveEntries.delete(rootKey);
  }
  for (const childId of descendantIds) {
    const childKey = `${nodeId}:${childId}`;
    if (inFlight || getState().optimisticArchivedIds[childKey]) {
      optimisticArchiveEntries.set(childKey, { inFlight, settledAt, rootThreadId });
    } else {
      optimisticArchiveEntries.delete(childKey);
    }
  }
}

export function clearOptimisticArchiveTracking(nodeId: string, threadIds?: readonly string[]): void {
  if (threadIds) {
    for (const threadId of threadIds) {
      optimisticArchiveEntries.delete(`${nodeId}:${threadId}`);
    }
    return;
  }
  const prefix = `${nodeId}:`;
  for (const key of optimisticArchiveEntries.keys()) {
    if (key.startsWith(prefix)) optimisticArchiveEntries.delete(key);
  }
}

export function setThreadDraft(key: string, text: string) {
  setState((s) => ({ draftsByThread: { ...s.draftsByThread, [key]: text } }));
}

export function setThreadWorkflows(key: string, ids: string[]) {
  setState((s) => ({ selectedWorkflowIdsByKey: { ...s.selectedWorkflowIdsByKey, [key]: ids } }));
}

export function setThreadReferences(key: string, ids: string[]) {
  setState((s) => ({ referencedIdsByKey: { ...s.referencedIdsByKey, [key]: ids } }));
}

export const useQuestionCards = create<{ cards: Record<string, PendingQuestionCard | null> }>(() => ({ cards: {} }));
const questionEventSeq = new Map<string, number>();
const answeredOrDismissedToolCallIds = new Map<string, Set<string>>();

export function markThreadQuestionToolCallHandled(nodeId: string, threadId: string, toolCallId?: string) {
  const id = toolCallId?.trim();
  if (!id) return;
  const key = `${nodeId}:${threadId}`;
  let set = answeredOrDismissedToolCallIds.get(key);
  if (!set) {
    set = new Set();
    answeredOrDismissedToolCallIds.set(key, set);
  } else if (set.has(id)) {
    set.delete(id);
  }
  set.add(id);
  while (set.size > 50) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function setThreadQuestionCard(
  nodeId: string,
  threadId: string,
  card: PendingQuestionCard | null,
  fromWs = false,
  expectedToolCallId?: string,
) {
  const key = `${nodeId}:${threadId}`;
  const handled = answeredOrDismissedToolCallIds.get(key);
  const cardToolCallId = card?.toolCallId?.trim() ?? "";
  const isStaleOrAnswered = Boolean(
    card !== null && (card.status === "answered" || (cardToolCallId && handled?.has(cardToolCallId))),
  );
  if (fromWs && !isStaleOrAnswered) {
    questionEventSeq.set(key, (questionEventSeq.get(key) ?? 0) + 1);
  }
  useQuestionCards.setState((s) => {
    const prev = s.cards[key] ?? null;
    if (card !== null) {
      if (isStaleOrAnswered) {
        // Ignore stale WS/sync updates for an already-handled question unless it matches the currently displayed card.
        if (prev?.toolCallId && cardToolCallId && prev.toolCallId === cardToolCallId) {
          if (fromWs) questionEventSeq.set(key, (questionEventSeq.get(key) ?? 0) + 1);
          return { cards: { ...s.cards, [key]: null } };
        }
        return s;
      }
      return { cards: { ...s.cards, [key]: card } };
    }
    if (expectedToolCallId !== undefined && prev?.toolCallId !== expectedToolCallId) {
      return s;
    }
    if (prev === null) return s;
    return { cards: { ...s.cards, [key]: null } };
  });
}

export function clearThreadQuestionCards(nodeId: string, threadId?: string) {
  if (threadId) {
    const key = `${nodeId}:${threadId}`;
    questionEventSeq.delete(key);
    answeredOrDismissedToolCallIds.delete(key);
    setThreadQuestionCard(nodeId, threadId, null);
    return;
  }
  const prefix = `${nodeId}:`;
  for (const key of questionEventSeq.keys()) {
    if (key.startsWith(prefix)) questionEventSeq.delete(key);
  }
  for (const key of answeredOrDismissedToolCallIds.keys()) {
    if (key.startsWith(prefix)) answeredOrDismissedToolCallIds.delete(key);
  }
  useQuestionCards.setState((s) => {
    const next = Object.fromEntries(Object.entries(s.cards).filter(([k]) => !k.startsWith(prefix)));
    return Object.keys(next).length === Object.keys(s.cards).length ? s : { cards: next };
  });
}

export function useThreadQuestionCard(nodeId: string, threadId: string): PendingQuestionCard | null {
  const key = `${nodeId}:${threadId}`;
  return useQuestionCards((s) => s.cards[key] ?? null);
}

export async function syncThreadQuestionCard(nodeId: string, threadId: string, signal?: AbortSignal) {
  if (!connections.has(nodeId)) return;
  const key = `${nodeId}:${threadId}`;
  const startSeq = questionEventSeq.get(key) ?? 0;
  try {
    const detail = await client(nodeId).getThreadDetail(threadId, signal, { tail: 1 });
    if (signal?.aborted) return;
    if ((questionEventSeq.get(key) ?? 0) !== startSeq) return;
    if (detail.pendingQuestion !== undefined) {
      setThreadQuestionCard(nodeId, threadId, detail.pendingQuestion ?? null);
    }
  } catch {
    /* Ignore transient read failures; live WS events or next refresh reconcile. */
  }
}

type Listener = (text: string, cursor: Cursor, nodeId: string) => void;
function stream() {
  const listeners = new Map<string, Set<Listener>>();
  return {
    subscribe(id: string, cb: Listener) {
      const set = listeners.get(id) ?? new Set<Listener>();
      listeners.set(id, set);
      set.add(cb);
      return () => {
        set.delete(cb);
        if (!set.size) listeners.delete(id);
      };
    },
    emit(id: string, text: string, cursor: Cursor, nodeId: string) {
      listeners.get(id)?.forEach((cb) => cb(text, cursor, nodeId));
    },
  };
}
const terminals = stream();
const logs = stream();
export const subscribeTerminalOutput = terminals.subscribe;
export const subscribeToolLogs = logs.subscribe;

export class BoundedMap<K, V> extends Map<K, V> {
  constructor(
    private limit: number,
    private protectedKey: () => K | undefined = () => undefined,
    private protectedKeys: (key: K) => boolean = (key) => key === this.protectedKey(),
  ) {
    super();
  }
  override get(key: K) {
    const v = super.get(key);
    if (super.has(key)) {
      super.delete(key);
      super.set(key, v!);
    }
    return v;
  }
  override set(key: K, value: V) {
    super.delete(key);
    super.set(key, value);
    for (const k of this.keys()) {
      if (this.size <= this.limit) break;
      if (!this.protectedKeys(k)) super.delete(k);
    }
    return this;
  }
}

const currentCacheKey = () => {
  const s = getState().selected;
  return s && s.nodeId + ":" + s.threadId;
};
const visibleBots = new Map<string, number>();
export function retainBotView(key: string): () => void {
  visibleBots.set(key, (visibleBots.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const count = (visibleBots.get(key) ?? 1) - 1;
    if (count) visibleBots.set(key, count);
    else visibleBots.delete(key);
  };
}
const isProtected = (key: string) => key === currentCacheKey() || visibleBots.has(key);
const botReads = new BoundedMap<string, Frame[]>(8, currentCacheKey, isProtected);
const botCursors = new BoundedMap<string, Cursor>(8, currentCacheKey, isProtected);

function boundedRecord<T>(record: Record<string, T>, limit: number, keep: (key: string) => boolean = () => false) {
  const keys = Object.keys(record);
  if (keys.length <= limit) return record;
  const next = { ...record };
  for (const key of keys) {
    if (Object.keys(next).length <= limit) break;
    if (!keep(key)) delete next[key];
  }
  return next;
}

function touchRecord<T>(record: Record<string, T>, key: string, value: T) {
  const next = { ...record };
  delete next[key];
  next[key] = value;
  return boundedRecord(next, 8, isProtected);
}

export async function loadBotThreadDetail(nodeId: string, threadId: string, opts?: { tail?: number }) {
  const key = nodeId + ":" + threadId;
  const frames: Frame[] = [];
  botReads.set(key, frames);
  try {
    const detail = opts?.tail
      ? await client(nodeId).getThreadDetail(threadId, undefined, { tail: opts.tail })
      : await client(nodeId).getThreadDetail(threadId);
    if (botReads.get(key) !== frames || getState().nodes[nodeId]?.snapshot?.epoch !== detail.epoch) return;
    let items = detail.items;
    let seq = detail.seq;
    for (const frame of frames) {
      if (frame.epoch === detail.epoch && frame.seq > seq) {
        items = updateItems(items, frame.event);
        seq = frame.seq;
      }
    }
    botCursors.set(key, { epoch: detail.epoch, seq });
    setState((s) => ({ botItemsByThread: touchRecord(s.botItemsByThread, key, items) }));
  } finally {
    if (botReads.get(key) === frames) botReads.delete(key);
  }
}

let notificationsEnabled = true;
export function disableDesktopNotifications() {
  notificationsEnabled = false;
}
export function enableDesktopNotifications() {
  notificationsEnabled = true;
}

const seenDeliveries = new Set<string>();
function showThreadNotification(nodeId: string, threadId: string, title: string, body: string) {
  if (!notificationsEnabled) return;
  const { selected, visibleChat, draftChat } = getState();
  const focused = document.hasFocus();
  if (focused && visibleChat !== false && !draftChat && selected?.nodeId === nodeId && selected.threadId === threadId) {
    return;
  }

  const light = () =>
    toast.info(title, {
      description: body,
      action: {
        label: "打开对话",
        onClick: () => void openBotThreadInMain(nodeId, threadId).catch((e) => toast.error(errorLabel(e))),
      },
    });
  if (focused || !window.synDesktop?.notifyUser) light();
  else void window.synDesktop.notifyUser(title.slice(0, 256), body.slice(0, 4096), { nodeId, threadId }).catch(light);
}

const notificationFlags = {
  turn_completed: "onComplete",
  approval_required: "onApproval",
  turn_error: "onError",
} as const;

function handleDelivery(
  nodeId: string,
  snap: KernelSnapshot,
  delivery: Extract<WsEventPayload, { type: "notification-delivery" }>["delivery"],
) {
  if (!notificationsEnabled) return;
  const { payload, title, body, cursor } = delivery;
  // Legacy records already arrive via notification-created, including bot approvals.
  if (delivery.eventType === "notification.created" || !payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }
  const { kind, threadId } = payload;
  if (typeof threadId !== "string" || typeof kind !== "string" || (kind !== "snooze" && !Object.hasOwn(notificationFlags, kind))) {
    return;
  }
  const key =
    kind === "snooze" ? "snooze:" + nodeId + ":" + delivery.dedupeKey : JSON.stringify([nodeId, snap.epoch, cursor]);
  if (seenDeliveries.has(key)) return;
  seenDeliveries.add(key);
  if (seenDeliveries.size > 2000) seenDeliveries.delete(seenDeliveries.values().next().value!);

  const flag = notificationFlags[kind as keyof typeof notificationFlags];
  const prefs = resolveNotificationSettings(snap.settings?.notifications);
  if ((kind === "snooze" || (prefs.desktop && prefs[flag])) && localStorage.getItem("syn-muted") !== "true") {
    showThreadNotification(nodeId, threadId, title, body);
    if (kind === "snooze" && cursor) {
      void connections.get(nodeId)?.client.ackNotificationDeliveries?.("desktop-snooze", cursor).catch(() => {});
    }
  }
}

export function applyWorkbenchEvent(id: string, e: WsEventPayload, cursor?: Cursor) {
  if (e.type === "gateway-updated") {
    invalidateGatewayModules(id);
    setState((s) => ({ gatewayRevision: s.gatewayRevision + 1 }));
  }
  if (e.type === "alerts-updated" || e.type === "notification-created" || e.type === "notification-resolved") {
    setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
  }
  if (e.type === "terminal-deleted") releaseTerminal(id, e.terminalId);
  const { selected, nodes, items } = getState();
  if (e.type === "gavel-requested" && getState().gavelOutcomes[id + ":" + e.ticket.id]) return;
  if (e.type === "gavel-resolved" && e.ticket.status !== "pending") {
    settleGavelFromEvent(id, e.ticket);
  }
  const node = nodes[id];
  if (node?.status === "unauthorized") return;
  const snap = node?.snapshot;
  if (!snap) return;
  if (e.type === "mcp-updated") setState((s) => ({ mcpRevision: s.mcpRevision + 1 }));
  if ((e.type === "memory-updated" || e.type === "overview-updated") && e.kbSync?.status === "failed") {
    const key = "kb-sync-failed:" + (e.kbSync.queueId ?? e.kbSync.at);
    if (!notifiedOnce.has(key)) {
      notifiedOnce.add(key);
      const detail = e.kbSync.detail?.trim() || "请检查网络或远端知识主本连通性";
      toast.error(`未写入远端知识主本（本机没有改动）：${detail}`, {
        description: "请到「知识」页查看状态，确认连通后重试。",
      });
    }
  }
  if ((e.type === "memory-updated" || e.type === "overview-updated") && e.kbSync?.status === "pending" && Boolean(e.kbSync.queueId)) {
    const key = "kb-sync-pending:" + e.kbSync.queueId;
    if (!notifiedOnce.has(key)) {
      notifiedOnce.add(key);
      toast.warning("远端知识主本写入结果核对中，连上后将自动确认", {
        description: e.kbSync.detail?.trim() || "请勿重复提交，待恢复连通后将自动核对是否已落盘。",
      });
    }
  }
  const field = versionField(e);
  if (field) {
    setState((s) => ({ [field]: s[field] + 1 }));
    return;
  }
  const nextSnapshot = projectEvent(snap, e);
  if (e.type === "entries-updated") {
    const prevById = new Map(snap.entries.map((entry) => [entry.id, entry]));
    const staleEntryIds = e.entries
      .filter((entry) => {
        const prev = prevById.get(entry.id);
        return Boolean(prev && entry.version && prev.version && entry.version !== prev.version);
      })
      .map((entry) => entry.id);
    if (staleEntryIds.length > 0) entriesInvalidationHandler?.(id, staleEntryIds);
  }
  if (nextSnapshot !== snap) patchNodeView(id, { snapshot: nextSnapshot });
  if (e.type === "thread-deleted" && getState().optimisticArchivedIds[`${id}:${e.threadId}`]) {
    optimisticArchiveEntries.delete(`${id}:${e.threadId}`);
    setOptimisticArchived(id, e.threadId, false);
  } else if (e.type === "thread-updated" && getState().optimisticArchivedIds[`${id}:${e.thread.threadId}`]) {
    const projected = nextSnapshot.threads.find((t) => t.threadId === e.thread.threadId);
    if (!projected || projected.archived === true) {
      optimisticArchiveEntries.delete(`${id}:${e.thread.threadId}`);
      setOptimisticArchived(id, e.thread.threadId, false);
    }
  }
  if (e.type === "terminal-output" && cursor) terminals.emit(e.terminalId, e.data, cursor, id);
  if (e.type === "tool-log" && cursor) logs.emit(e.toolId, e.line, cursor, id);
  if (e.type === "open-file-preview") {
    setState((s) => ({
      pendingFilePreview: {
        nodeId: id,
        projectId: e.projectId,
        relPath: e.relPath,
        threadId: e.threadId ?? null,
        seq: (s.pendingFilePreview?.seq ?? 0) + 1,
      },
    }));
  }
  if (e.type === "notification-delivery") handleDelivery(id, snap, e.delivery);
  if (e.type === "notification-created" && notificationsEnabled) {
    const n = e.notification;
    if (n.threadId) {
      const prefs = resolveNotificationSettings(snap.settings?.notifications);
      if (prefs.desktop && (!n.dedupKey?.startsWith("bot-approval:") || prefs.onApproval) && localStorage.getItem("syn-muted") !== "true") {
        showThreadNotification(id, n.threadId, n.title, n.message);
      }
      return;
    }
    const show = { info: toast.info, warn: toast.warning, error: toast.error }[n.level];
    show(n.title, {
      description: n.message,
      action: {
        label: "已处理",
        onClick: () => {
          void client(id)
            .resolveNotification(n.notificationId)
            .catch((error) => toast.error(errorLabel(error)));
        },
      },
    });
    if (
      !document.hasFocus() &&
      resolveNotificationSettings(snap.settings?.notifications).desktop &&
      localStorage.getItem("syn-muted") !== "true"
    ) {
      void window.synDesktop?.notifyUser(n.title.slice(0, 256), n.message.slice(0, 4096)).catch(() => {});
    }
  }
  const threadId = eventThread(e);
  const key = id + ":" + threadId;
  if (
    threadId &&
    cursor &&
    (botReads.has(key) ||
      getState().botItemsByThread[key] ||
      snap.threads?.some((t) => t.threadId === threadId && t.originKind === "bot"))
  ) {
    botReads.get(key)?.push({ ...cursor, event: e });
    const last = botCursors.get(key);
    if (!last || last.epoch !== cursor.epoch || last.seq < cursor.seq) {
      botCursors.set(key, cursor);
      const cache = getState().botItemsByThread;
      const next = updateItems(cache[key] ?? [], e);
      if (next !== cache[key]) setState({ botItemsByThread: touchRecord(cache, key, next) });
    }
  }
  if (e.type === "room-updated" || e.type === "room-stream") {
    applyRoomWsEvent(id, e, cursor?.seq);
    return;
  }
  if (!threadId) return;
  if (e.type === "question-card-updated") {
    setThreadQuestionCard(id, e.threadId, e.card, true);
    return;
  }
  if (e.type === "assistant-delta" && e.delta.length > 0) {
    recordVisibleDelta(id, threadId);
  } else if (e.type === "thread-updated" && e.thread.status !== "running" && e.thread.status !== "waiting_approval") {
    clearVisibleDelta(id, threadId);
  } else if (e.type === "transcript-item") {
    resolveOptimisticUserItem(id, threadId, e.item.itemId);
  }
  if (cursor) {
    recordStreamSeq(id, threadId, cursor.seq);
  }
  const tKey = cacheKey(id, threadId);
  if (e.type === "thread-deleted") {
    clearThreadQuestionCards(id, threadId);
    clearVisibleDelta(id, threadId);
    clearOptimisticUserItems(id, threadId);
    evictThreadState(tKey, true);
    clearStreamSeq(id, threadId);
  }
  if (!selected || selected.nodeId !== id || selected.threadId !== threadId) {
    if (e.type !== "thread-deleted") {
      const cached = threadCache.get(tKey);
      if (cached) {
        if (!cursor || cursor.epoch !== cached.epoch) {
          cached.dirty = true;
          clearResolvedPageHandoffs(id, threadId);
        } else if (!cached.watermark || cursor.seq > cached.watermark.seq) {
          const targetId = eventTargetItemId(e);
          const itemFloor = targetId !== undefined ? cached.itemSeq?.get(targetId) : undefined;
          cached.watermark = cursor;
          if (itemFloor === undefined || cursor.seq > itemFloor) {
            if (targetId !== undefined) {
              cached.itemSeq ??= new Map();
              cached.itemSeq.set(targetId, cursor.seq);
            }
            const prevLen = cached.items.length;
            const nextItems = updateItems(cached.items, e);
            cached.items = nextItems;
            if (cached.totalItems !== undefined && nextItems.length !== prevLen) {
              cached.totalItems += nextItems.length - prevLen;
            }
            cached.bytes = JSON.stringify(nextItems).length * 2;
            const visibleId = liveVisibleItemId(e);
            if (visibleId) acceptLiveVisibleItem(id, threadId, visibleId);
            if (cached.bytes > 32 * 1024 * 1024) {
              evictThreadState(tKey, true);
            } else {
              enforceThreadCacheBudget();
            }
          }
        }
      }
    }
    return;
  }
  if (e.type === "thread-deleted") {
    abortActiveSelect();
    clearDetachedGapTail(tKey);
    transcriptState.selectionVersion++;
    transcriptState.reading = undefined;
    transcriptState.recoveryFrames = undefined;
    transcriptState.detailWatermark = null;
    transcriptState.selectedItemSeq = new Map();
    transcriptState.selectedOlderPrefixDigest = undefined;
    setState({
      pendingDocRef: null,
      selected: undefined,
      items: [],
      userPrompts: [],
      oldestPageCursor: undefined,
      loading: false,
      detailError: false,
      rebuildError: false,
    });
    return;
  }
  if (!cursor) return;
  if (transcriptState.recoveryFrames) {
    transcriptState.recoveryFrames.push({ ...cursor, event: e });
    return;
  }
  if (transcriptState.reading) {
    transcriptState.reading.push({ ...cursor, event: e });
    return;
  }
  if (!transcriptState.detailWatermark || cursor.epoch !== transcriptState.detailWatermark.epoch || cursor.seq <= transcriptState.detailWatermark.seq) return;
  const targetId = eventTargetItemId(e);
  const detachedGap = detachedGapTails.get(tKey);
  if (detachedGap && detachedGap.epoch === cursor.epoch) {
    const gapFloor = targetId !== undefined ? detachedGap.itemSeq.get(targetId) : undefined;
    transcriptState.detailWatermark = cursor;
    detachedGap.seq = cursor.seq;
    if (gapFloor !== undefined && cursor.seq <= gapFloor) return;
    if (targetId !== undefined) detachedGap.itemSeq.set(targetId, cursor.seq);
    const prevGapLen = detachedGap.items.length;
    detachedGap.items = updateItems(detachedGap.items, e);
    if (detachedGap.totalItems !== undefined && detachedGap.items.length !== prevGapLen) {
      detachedGap.totalItems += detachedGap.items.length - prevGapLen;
    }
    const visibleGapId = liveVisibleItemId(e);
    if (visibleGapId) acceptLiveVisibleItem(id, threadId, visibleGapId);
    return;
  }
  const itemFloor = targetId !== undefined ? transcriptState.selectedItemSeq.get(targetId) : undefined;
  transcriptState.detailWatermark = cursor;
  if (itemFloor !== undefined && cursor.seq <= itemFloor) return;
  if (targetId !== undefined) transcriptState.selectedItemSeq.set(targetId, cursor.seq);
  const visibleId = liveVisibleItemId(e);
  if (visibleId) acceptLiveVisibleItem(id, threadId, visibleId);
  const nextItems = updateItems(items, e);
  if (transcriptState.selectedTotalItems !== undefined && nextItems.length !== items.length) {
    transcriptState.selectedTotalItems += nextItems.length - items.length;
  }
  const extraPrompt =
    e.type === "transcript-item" && e.item.type === "user"
      ? {
          itemId: e.item.itemId,
          text: foldUserAttachmentMarkers(e.item.text, e.item.attachments, {
            userTextAuthoritative: e.item.userTextAuthoritative,
            createdBy: e.item.createdBy,
          })
            .trim()
            .slice(0, 500),
          createdAt: e.item.createdAt,
        }
      : undefined;
  setState((s) => ({
    items: nextItems,
    ...(extraPrompt && !s.userPrompts.some((p) => p.itemId === extraPrompt.itemId)
      ? { userPrompts: [...s.userPrompts, extraPrompt] }
      : {}),
  }));
}


const snoozeReplays = new WeakMap<RemoteKernelClient, boolean>();
export function handleNodeSnapshot(
  id: string,
  config: MachineNodeConfig,
  next: KernelSnapshot,
  remote: RemoteKernelClient,
) {
  for (const [cKey, cachedRow] of threadCache) {
    const [nId, tId] = JSON.parse(cKey) as [string, string];
    if (nId === id) {
      if (cachedRow.epoch !== next.epoch || !cachedRow.watermark || next.seq > cachedRow.watermark.seq) {
        cachedRow.dirty = true;
        clearResolvedPageHandoffs(id, tId);
      }
    }
  }
  reconcileTerminals(id, new Set(next.terminals.map((t) => t.terminalId)));
  if (config.isLocal) refreshNodeConfigs();
  const outcomes = getState().gavelOutcomes;
  if (next.pendingGavels?.some((t) => outcomes[id + ":" + t.id])) {
    next = { ...next, pendingGavels: next.pendingGavels.filter((t) => !outcomes[id + ":" + t.id]) };
  }
  patchNodeView(id, { snapshot: next, snapshotObservedAt: new Date().toISOString() });
  const optArchived = getState().optimisticArchivedIds;
  const archPrefix = `${id}:`;
  if (Object.keys(optArchived).some((k) => k.startsWith(archPrefix))) {
    const threadsById = new Map(next.threads.map((t) => [t.threadId, t]));
    const nowMs = Date.now();
    setState((s) => {
      let changed = false;
      const nextMap = { ...s.optimisticArchivedIds };
      for (const k of Object.keys(nextMap)) {
        if (!k.startsWith(archPrefix)) continue;
        const threadId = k.slice(archPrefix.length);
        const found = threadsById.get(threadId);
        const meta = optimisticArchiveEntries.get(k);
        const confirmedTerminal = !found || found.archived === true;
        const rootConfirmedInSnapshot = Boolean(
          meta?.rootThreadId && !meta.inFlight && threadsById.get(meta.rootThreadId)?.archived === true,
        );
        const authoritativePostSettle = Boolean(
          meta && !meta.inFlight && meta.settledAt !== null && nowMs - meta.settledAt > OPTIMISTIC_ARCHIVE_SETTLED_GRACE_MS,
        );
        if (confirmedTerminal || rootConfirmedInSnapshot || authoritativePostSettle) {
          delete nextMap[k];
          optimisticArchiveEntries.delete(k);
          changed = true;
        }
      }
      return changed ? { optimisticArchivedIds: nextMap } : s;
    });
  }
  verifyOpenTickets(id, next);
  if (notificationsEnabled && !snoozeReplays.get(remote)) {
    snoozeReplays.set(remote, true);
    void (async () => {
      try {
        const replay = await remote.replayNotificationDeliveries?.({
          consumerId: "desktop-snooze",
          eventTypes: ["ui-meta.snooze"],
        });
        if (!replay || !notificationsEnabled || connections.get(id)?.client !== remote) return;
        for (const delivery of replay.entries) handleDelivery(id, next, delivery);
        await remote.ackNotificationDeliveries?.("desktop-snooze", replay.nextCursor);
      } catch {
        /* A later connection retries the durable outbox. */
      } finally {
        snoozeReplays.delete(remote);
      }
    })();
  }
  setState((s) => ({
    opsVersion: s.opsVersion + 1,
    auditVersion: s.auditVersion + 1,
    trashVersion: s.trashVersion + 1,
    mcpRevision: s.mcpRevision + 1,
  }));
  void notifyRoomsNodeReconnected(id);
  const current = getState().selected;
  if (getState().draftChat || getState().draftBotChat) return;
  if (current && current.nodeId !== id) return;
  const visible = next.threads.filter(
    (t) => !next.projects.find((p) => p.projectId === t.projectId)?.archived || ["running", "waiting_approval"].includes(t.status),
  );
  const chosen =
    visible.find((t) => t.threadId === current?.threadId) ??
    visible.find((t) => !t.archived && next.projects.some((p) => p.projectId === t.projectId && !p.isSystem));
  if (chosen) void selectThread(id, chosen.threadId, "snapshot");
  else if (current) {
    transcriptState.selectionVersion++;
    setState({ pendingDocRef: null, selected: undefined, items: [], loading: false, detailError: false });
  }
}

export function dropSelectedState() {
  abortActiveSelect();
  transcriptState.selectionVersion++;
}


export function releaseFrontendIdleMemory() {
  const state = getState();
  const activeKey = state.selected ? cacheKey(state.selected.nodeId, state.selected.threadId) : undefined;
  const allThreadKeys = new Set<string>([
    ...threadCache.keys(),
    ...readingPositions.keys(),
    ...transcriptIdBaselines.keys(),
    ...pendingRecoveryFrames.keys(),
    ...pendingRecoveryOverflow,
    ...pendingRecoveryOverflowIds.keys(),
    ...failedHotRebuildThreads,
    ...detachedGapTails.keys(),
  ]);
  for (const key of allThreadKeys) {
    if (key === activeKey) {
      threadCache.delete(key);
      continue;
    }
    evictThreadState(key, true);
  }
  for (const hKey of [...invalidHistoryCursors]) {
    const [nId, tId] = JSON.parse(hKey) as [string, string, string, string];
    if (cacheKey(nId, tId) !== activeKey) invalidHistoryCursors.delete(hKey);
  }
  for (const rKey of [...resolvedPageHandoffs.keys()]) {
    const [nId, tId] = JSON.parse(rKey) as [string, string, string, string];
    if (cacheKey(nId, tId) !== activeKey) resolvedPageHandoffs.delete(rKey);
  }
  const removed = Object.keys(state.botItemsByThread).filter((k) => !isProtected(k)).length;
  for (const k of botReads.keys()) if (!isProtected(k)) botReads.delete(k);
  for (const k of botCursors.keys()) if (!isProtected(k)) botCursors.delete(k);
  setState({
    botItemsByThread: Object.fromEntries(Object.entries(state.botItemsByThread).filter(([k]) => isProtected(k))),
  });
  clearResourceStore();
  return removed + releaseIdleTerminals();
}

export function frontendMemoryStats() {
  let threadCacheBytes = 0;
  for (const row of threadCache.values()) threadCacheBytes += row.bytes;
  return {
    botItems: Object.keys(getState().botItemsByThread).length,
    botReads: botReads.size,
    botCursors: botCursors.size,
    seenDeliveries: seenDeliveries.size,
    gavelOutcomes: Object.keys(getState().gavelOutcomes).length,
    threadCache: threadCache.size,
    threadCacheBytes,
    readingPositions: readingPositions.size,
    transcriptBaselines: transcriptIdBaselines.size,
    invalidHistoryCursors: invalidHistoryCursors.size,
    pendingRecoveryFrames: pendingRecoveryFrames.size,
    pendingRecoveryOverflow: pendingRecoveryOverflow.size,
    physicalPageFlights: physicalPageFlights.size,
    resolvedPageHandoffs: resolvedPageHandoffs.size,
  };
}

const initializedSubscribes = new WeakSet<Function>();

export function initChatSessionStoreSubscriptions(
  subscribe: typeof import("./nodeConnectionStore").useWorkbench.subscribe,
) {
  for (const [nodeId, node] of Object.entries(getState().nodes)) {
    if (node.status === "online") everOnlineGenerationByNodeId.set(nodeId, node.connectionGeneration);
  }
  if (initializedSubscribes.has(subscribe)) return;
  initializedSubscribes.add(subscribe);
  installTranscriptWakeupListeners((reason) => {
    refreshSelectedThreadTail(undefined, reason);
  });
  subscribe((state, previous) => {
    if (state.nodes !== previous.nodes) {
      for (const nodeId of nodeLastReconnectedAtById.keys()) {
        if (!state.nodes[nodeId]) nodeLastReconnectedAtById.delete(nodeId);
      }
      for (const [nodeId, onlineGeneration] of everOnlineGenerationByNodeId) {
        const node = state.nodes[nodeId];
        if (!node) {
          everOnlineGenerationByNodeId.delete(nodeId);
        } else if (node.connectionGeneration !== onlineGeneration) {
          everOnlineGenerationByNodeId.delete(nodeId);
          nodeLastReconnectedAtById.delete(nodeId);
          if (node.lastReconnectedAt) patchNodeView(nodeId, { lastReconnectedAt: undefined });
        }
      }
      for (const [nodeId, node] of Object.entries(state.nodes)) {
        const prevNode = previous.nodes[nodeId];
        const wasOnlineInGeneration =
          everOnlineGenerationByNodeId.has(nodeId) &&
          everOnlineGenerationByNodeId.get(nodeId) === node.connectionGeneration;
        const returnedOnline =
          prevNode &&
          (prevNode.status === "reconnecting" || prevNode.status === "offline") &&
          node.status === "online";
        if (returnedOnline) {
          if (wasOnlineInGeneration) {
            const reconnectedAt = new Date().toISOString();
            nodeLastReconnectedAtById.set(nodeId, reconnectedAt);
            patchNodeView(nodeId, { lastReconnectedAt: reconnectedAt });
            refreshSelectedThreadTail(nodeId, "reconnect");
          } else {
            everOnlineGenerationByNodeId.set(nodeId, node.connectionGeneration);
          }
        } else if (node.status === "online" && !wasOnlineInGeneration) {
          everOnlineGenerationByNodeId.set(nodeId, node.connectionGeneration);
        }
      }
    }
    const bots = { ...state.botItemsByThread };
    for (const key of Object.keys(bots)) {
      if (bots[key] !== previous.botItemsByThread[key] || isProtected(key)) {
        const value = bots[key];
        delete bots[key];
        bots[key] = value;
      }
    }
    const limited = boundedRecord(bots, 8, isProtected);
    const gavels = boundedRecord(state.gavelOutcomes, 500);
    if (
      Object.keys(limited).length !== Object.keys(state.botItemsByThread).length ||
      gavels !== state.gavelOutcomes
    ) {
      setState({ botItemsByThread: limited, gavelOutcomes: gavels });
    }
  });
}
registerActionEventDispatcher((nodeId, event) => applyWorkbenchEvent(nodeId, event));
registerQuestionCardClearer((nodeId, threadId, expectedToolCallId) => {
  markThreadQuestionToolCallHandled(nodeId, threadId, expectedToolCallId);
  setThreadQuestionCard(nodeId, threadId, null, false, expectedToolCallId);
});
registerTranscriptHooks({
  onEvent: (nodeId, event) => applyWorkbenchEvent(nodeId, event),
  onInvalidateBotCache: (id) => {
    clearThreadQuestionCards(id);
    for (const bKey of [...botReads.keys()]) if (bKey.startsWith(id + ":")) botReads.delete(bKey);
    for (const cKey of [...botCursors.keys()]) if (cKey.startsWith(id + ":")) botCursors.delete(cKey);
  },
  onMergeOptimisticItems: reconcileAndMergeOptimisticUserItems,
  isPendingOptimisticItem: isPendingOptimisticUserItem,
});

export * from "./transcriptReadTracker";
export * from "./transcriptHistoryStore";
export * from "./chatActionsStore";
