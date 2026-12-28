import { projectInboxAttention } from "../../shared/inboxAttention";
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import type { InboxResponse } from "../../shared/protocol";
import {
  mergeMultiNodeInbox,
  summarizeActionableSiteAttentionMultiNode,
  summarizeP0BlockersMultiNode,
  type ActionableSiteAttentionSummary,
  type NodeEntry,
  type NodeInboxSlice,
  type P0BlockerSummary,
} from "./unifiedInbox";
import { governanceClient, useWorkbench, type NodeView } from "./workbenchStore";

export type { NodeInboxSlice };

function formatSourceError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return "请求失败";
}

function safeGovernanceClient(nodeId: string) {
  try {
    return typeof governanceClient === "function" ? governanceClient(nodeId) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fetch the unified `/api/inbox` read model for a single node (F-033 / F-087).
 * The backend projection (`items` + `counts` + `sharedScope`) is consumed as-is: there is no client-side
 * re-assembly from `/api/alerts` or from snapshot threads/approvals/gavels.
 */
export async function fetchNodeInboxSlice(nodeId: string, signal: AbortSignal): Promise<NodeInboxSlice> {
  const api = safeGovernanceClient(nodeId) as
    | (ReturnType<typeof governanceClient> & { getInbox?: (s?: AbortSignal) => Promise<InboxResponse> })
    | undefined;
  if (typeof api?.getInbox !== "function") return {};
  try {
    const inbox = await api.getInbox(signal);
    const sourceErrors: Record<string, string> = {};
    for (const err of inbox.sourceErrors ?? []) sourceErrors[err.source] = err.message;
    return { inbox, ...(Object.keys(sourceErrors).length ? { sourceErrors } : {}) };
  } catch (error) {
    return { sourceErrors: { inbox: formatSourceError(error) } };
  }
}

// Shared singleflight store so concurrent consumers (top-bar badges + UnifiedInboxPane)
// share one `/api/inbox` fetch cycle per online node with zero duplicate fetches.
interface SharedInboxStoreState {
  slicesByNode: Record<string, NodeInboxSlice>;
  loadedKey: string;
  loading: boolean;
  syncTick: number;
  optimisticDismissed: Record<string, number>;
}

const useSharedInboxStore = create<SharedInboxStoreState>(() => ({
  slicesByNode: {},
  loadedKey: "",
  loading: false,
  syncTick: 0,
  optimisticDismissed: {},
}));

const EMPTY_GAVEL_OUTCOMES: Record<string, string> = {};

function inboxItemDismissKey(item: { id: string; alertId?: string; payload?: unknown }): string {
  const payload = item.payload as { kind?: unknown; alert?: { id?: string; status?: string; reopenedAt?: string | null; fingerprint?: string; reopenCount?: number } } | undefined;
  if (payload?.kind === "unified_alert" && payload.alert) {
    const a = payload.alert;
    return `${item.id}::${a.status ?? ""}::${a.reopenedAt ?? ""}::${a.fingerprint ?? ""}::${a.reopenCount ?? 0}`;
  }
  return item.id;
}

export function dismissInboxItemsOptimistically(keys: readonly string[], untilMs: number): void {
  if (!keys.length) return;
  useSharedInboxStore.setState((prev) => {
    const next = { ...prev.optimisticDismissed };
    for (const key of keys) {
      if (key) next[key] = untilMs;
    }
    return { optimisticDismissed: next };
  });
}

export function restoreInboxItemsOptimistically(keys: readonly string[]): void {
  if (!keys.length) return;
  useSharedInboxStore.setState((prev) => {
    let changed = false;
    const next = { ...prev.optimisticDismissed };
    for (const key of keys) {
      if (key in next) {
        delete next[key];
        changed = true;
      }
    }
    return changed ? { optimisticDismissed: next } : prev;
  });
}

export function useOptimisticInboxDismissed(): Record<string, number> {
  return useSharedInboxStore((s) => s.optimisticDismissed);
}

let activeSubscribers = 0;
let currentFetchKey = "";
let fetchGeneration = 0;
let activeAbort: AbortController | null = null;
const nodeAborts = new Map<string, AbortController>();
let syncListenerAttached = false;

const handleSyncEvent = () => {
  useSharedInboxStore.setState((s) => ({ syncTick: s.syncTick + 1 }));
};

function abortActiveInboxFetches() {
  fetchGeneration++;
  if (activeAbort) {
    activeAbort.abort();
    activeAbort = null;
  }
  for (const ctrl of nodeAborts.values()) ctrl.abort();
  nodeAborts.clear();
}

function buildRetainedSlices(
  prev: Record<string, NodeInboxSlice>,
  onlineSet: ReadonlySet<string>,
  configuredSet: ReadonlySet<string>,
): Record<string, NodeInboxSlice> {
  const retained: Record<string, NodeInboxSlice> = {};
  for (const id of configuredSet) {
    const existing = prev[id];
    if (!existing) continue;
    if (onlineSet.has(id)) {
      retained[id] = existing.offline || existing.readOnly ? { ...existing, offline: false, readOnly: false } : existing;
    } else if (existing.inbox) {
      // Keep last known snapshot for offline nodes in read-only offline mode (never wipe pending items on disconnect).
      retained[id] = existing.offline && existing.readOnly ? existing : { ...existing, offline: true, readOnly: true };
    }
  }
  return retained;
}

function ensureSharedInboxFetch(fetchKey: string, rawOnlineIds: string[], rawConfiguredIds?: string[]) {
  const ids = Array.from(new Set(rawOnlineIds.filter(Boolean)));
  const configuredIds = Array.from(new Set((rawConfiguredIds ?? rawOnlineIds).filter(Boolean)));
  const onlineSet = new Set(ids);
  const configuredSet = new Set(configuredIds);
  if (!ids.length) {
    abortActiveInboxFetches();
    currentFetchKey = "";
    useSharedInboxStore.setState((prev) => ({
      slicesByNode: configuredIds.length ? buildRetainedSlices(prev.slicesByNode, onlineSet, configuredSet) : {},
      loadedKey: fetchKey,
      loading: false,
    }));
    return;
  }
  if (currentFetchKey === fetchKey) {
    useSharedInboxStore.setState((prev) => {
      const retained = buildRetainedSlices(prev.slicesByNode, onlineSet, configuredSet);
      const prevKeys = Object.keys(prev.slicesByNode);
      const nextKeys = Object.keys(retained);
      const unchanged =
        prevKeys.length === nextKeys.length &&
        nextKeys.every((k) => prev.slicesByNode[k] === retained[k]);
      return unchanged ? prev : { slicesByNode: retained };
    });
    return;
  }
  abortActiveInboxFetches();
  currentFetchKey = fetchKey;
  const gen = fetchGeneration;
  const roundAbort = new AbortController();
  activeAbort = roundAbort;
  const pending = new Set<string>(ids);

  useSharedInboxStore.setState((prev) => ({
    slicesByNode: buildRetainedSlices(prev.slicesByNode, onlineSet, configuredSet),
    loading: true,
  }));

  for (const id of ids) {
    const nodeAbort = new AbortController();
    nodeAborts.set(id, nodeAbort);
    const onRoundAbort = () => nodeAbort.abort();
    roundAbort.signal.addEventListener("abort", onRoundAbort, { once: true });

    void (async () => {
      let slice: NodeInboxSlice;
      try {
        slice = await fetchNodeInboxSlice(id, nodeAbort.signal);
      } catch (error) {
        slice = { sourceErrors: { inbox: formatSourceError(error) } };
      } finally {
        roundAbort.signal.removeEventListener("abort", onRoundAbort);
        if (nodeAborts.get(id) === nodeAbort) nodeAborts.delete(id);
      }
      if (nodeAbort.signal.aborted || roundAbort.signal.aborted || fetchGeneration !== gen || currentFetchKey !== fetchKey) {
        return;
      }
      pending.delete(id);
      const allDone = pending.size === 0;
      useSharedInboxStore.setState((prev) => {
        if (nodeAbort.signal.aborted || roundAbort.signal.aborted || fetchGeneration !== gen || currentFetchKey !== fetchKey) {
          return prev;
        }
        const prevInbox = prev.slicesByNode[id]?.inbox;
        const nextSlice: NodeInboxSlice = !slice.inbox && prevInbox
          ? { ...slice, inbox: prevInbox, offline: false, readOnly: false }
          : { ...slice, offline: false, readOnly: false };
        return {
          slicesByNode: { ...prev.slicesByNode, [id]: nextSlice },
          ...(allDone ? { loadedKey: fetchKey, loading: false } : {}),
        };
      });
    })();
  }
}

export function resetSharedInboxCacheForTest(): void {
  abortActiveInboxFetches();
  currentFetchKey = "";
  useSharedInboxStore.setState({ slicesByNode: {}, loadedKey: "", loading: false, syncTick: 0, optimisticDismissed: {} });
}

export function useNodeInboxSlices(nodes: Record<string, NodeView> | readonly NodeEntry[], primaryNodeId?: string) {
  const overviewVersion = useWorkbench((s) => s.overviewVersion ?? 0);
  const opsVersion = useWorkbench((s) => s.opsVersion ?? 0);
  const memoryVersion = useWorkbench((s) => s.memoryVersion ?? 0);
  const gatewayRevision = useWorkbench((s) => s.gatewayRevision ?? 0);
  const alertsVersion = useWorkbench((s) => s.alertsVersion ?? 0);
  const pageNodeChoice = useWorkbench((s) => s.pageNodeChoice ?? "");
  const gavelOutcomes = useWorkbench((s) => (s as { gavelOutcomes?: Record<string, string> }).gavelOutcomes ?? EMPTY_GAVEL_OUTCOMES);
  const rawSlices = useSharedInboxStore((s) => s.slicesByNode);
  const optimisticDismissed = useSharedInboxStore((s) => s.optimisticDismissed);
  // Expire retained tickets even when a peer is offline and no new events arrive.
  const [clockRevision, setClockRevision] = useState(0);

  const allNodes = useMemo(
    () => (Array.isArray(nodes) ? nodes : Object.values(nodes)).filter((node) => Boolean(node?.config?.nodeId)),
    [nodes],
  );
  const nodeById = useMemo(
    () => new Map(allNodes.map((n) => [n.config.nodeId, n] as const)),
    [allNodes],
  );

  const slicesByNode = useMemo(() => {
    const now = Date.now();
    return Object.fromEntries(Object.entries(rawSlices).map(([key, slice]) => {
      if (!slice.inbox) return [key, slice];
      const snap = nodeById.get(key)?.snapshot as {
        pendingGavels?: readonly { id: string; status: string; expiresAt: number }[];
        pendingApprovals?: readonly { approvalId: string }[];
        threads?: readonly { threadId: string; status: string }[];
      } | undefined;
      const items = slice.inbox.items.filter((item) => {
        if ((projectInboxAttention(item).validUntil ?? Infinity) <= now) return false;
        const dismissKey = inboxItemDismissKey(item);
        const optUntil = optimisticDismissed[`${key}::${dismissKey}`] ?? optimisticDismissed[dismissKey];
        if (typeof optUntil === "number" && optUntil > now) return false;
        if (item.sourceKind === "gavel") {
          const payload = item.payload as { gavel?: { id?: string } } | undefined;
          const gid = payload?.gavel?.id ?? item.alertId ?? item.id.split(":").slice(2).join(":");
          if (gid && gavelOutcomes[`${key}:${gid}`]) return false;
          if (gid && snap?.pendingGavels && !snap.pendingGavels.some((g) => g.id === gid && g.status === "pending" && g.expiresAt > now)) {
            return false;
          }
        }
        if (item.sourceKind === "approval") {
          const payload = item.payload as { approval?: { approvalId?: string } } | undefined;
          const aid = payload?.approval?.approvalId ?? item.id.split(":").slice(2).join(":");
          if (aid && snap?.pendingApprovals && !snap.pendingApprovals.some((a) => a.approvalId === aid)) {
            return false;
          }
        }
        if (item.sourceKind === "thread_error") {
          const payload = item.payload as { thread?: { threadId?: string } } | undefined;
          const tid = payload?.thread?.threadId ?? item.id.split(":").slice(2).join(":");
          const liveThread = tid ? snap?.threads?.find((t) => t.threadId === tid) : undefined;
          if (liveThread && liveThread.status !== "error" && liveThread.status !== "load_error") {
            return false;
          }
        }
        return true;
      });
      return [key, items.length === slice.inbox.items.length ? slice : { ...slice, inbox: { ...slice.inbox, items } }];
    })) as Record<string, NodeInboxSlice>;
  }, [rawSlices, clockRevision, optimisticDismissed, nodeById, gavelOutcomes]);
  useEffect(() => {
    const now = Date.now();
    let deadline = Infinity;
    for (const slice of Object.values(slicesByNode)) {
      for (const item of slice.inbox?.items ?? []) deadline = Math.min(deadline, projectInboxAttention(item).validUntil ?? Infinity);
    }
    for (const until of Object.values(optimisticDismissed)) {
      if (until > now) deadline = Math.min(deadline, until);
    }
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => setClockRevision((v) => v + 1), Math.min(2_147_483_647, Math.max(1, deadline - now)));
    return () => clearTimeout(timer);
  }, [slicesByNode, optimisticDismissed]);
  const loadedKey = useSharedInboxStore((s) => s.loadedKey);
  const storeLoading = useSharedInboxStore((s) => s.loading);
  const syncTick = useSharedInboxStore((s) => s.syncTick);
  const [, setLocalTick] = useState(0);
  const onlineNodes = useMemo(
    () => allNodes.filter((node) => !node.status || node.status === "online"),
    [allNodes],
  );
  const resolvedPrimaryId = useMemo(() => {
    if (primaryNodeId && onlineNodes.some((n) => n.config.nodeId === primaryNodeId)) {
      return primaryNodeId;
    }
    if (pageNodeChoice && onlineNodes.some((n) => n.config.nodeId === pageNodeChoice)) {
      return pageNodeChoice;
    }
    return (
      onlineNodes.find((n) => n.config.isLocal)?.config.nodeId ??
      onlineNodes[0]?.config.nodeId ??
      (primaryNodeId && allNodes.some((n) => n.config.nodeId === primaryNodeId) ? primaryNodeId : allNodes[0]?.config.nodeId ?? "")
    );
  }, [primaryNodeId, pageNodeChoice, onlineNodes, allNodes]);
  const onlineKey = useMemo(
    () =>
      onlineNodes
        .map((node) => node.config.nodeId)
        .sort()
        .join("|"),
    [onlineNodes],
  );
  const configuredKey = useMemo(
    () =>
      allNodes
        .map((node) => node.config.nodeId)
        .sort()
        .join("|"),
    [allNodes],
  );
  const diagKey = useMemo(
    () =>
      onlineNodes
        .map((n) => {
          // Invalidate the shared projection when a decision changes between polls.
          // Only the inbox response supplies the items, scope and badge counts.
          const { snapshot, healthObservedAt } = n as NodeView;
          return JSON.stringify([
            n.config.nodeId, healthObservedAt,
            snapshot?.pendingApprovals?.map(a => a.approvalId),
            snapshot?.pendingGavels?.map(g => [g.id, g.status, g.expiresAt]),
            snapshot?.threads?.filter(t => !t.archived && (t.waitingQuestion || t.status === "error" || t.status === "load_error"))
              .map(t => [t.threadId, t.status, t.waitingQuestion]),
          ]);
        })
        .sort()
        .join("|"),
    [onlineNodes],
  );

  const fetchKey = `${onlineKey}::${diagKey}::${overviewVersion}:${opsVersion}:${memoryVersion}:${gatewayRevision}:${alertsVersion}:${syncTick}`;

  useEffect(() => {
    activeSubscribers++;
    if (!syncListenerAttached && typeof window !== "undefined" && typeof window.addEventListener === "function") {
      syncListenerAttached = true;
      window.addEventListener("syn:inbox-sync", handleSyncEvent);
    }
    return () => {
      activeSubscribers = Math.max(0, activeSubscribers - 1);
      if (activeSubscribers === 0) {
        if (syncListenerAttached && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
          window.removeEventListener("syn:inbox-sync", handleSyncEvent);
          syncListenerAttached = false;
        }
        abortActiveInboxFetches();
        currentFetchKey = "";
      }
    };
  }, []);

  useEffect(() => {
    const ids = onlineKey ? onlineKey.split("|") : [];
    const configuredIds = configuredKey ? configuredKey.split("|") : [];
    ensureSharedInboxFetch(fetchKey, ids, configuredIds);
    setLocalTick((n) => (n === 0 ? 1 : n));
  }, [fetchKey, onlineKey, configuredKey]);

  const loading = Boolean(onlineKey) && (storeLoading || loadedKey !== fetchKey);
  return { resolvedPrimaryId, allNodes, onlineNodes, slicesByNode, loading };
}

export function useSiteAttentionCount(nodes: Record<string, NodeView>, primaryNodeId?: string): number {
  const { resolvedPrimaryId, allNodes, slicesByNode } = useNodeInboxSlices(nodes, primaryNodeId);
  return useMemo(
    () =>
      mergeMultiNodeInbox({
        primaryNodeId: resolvedPrimaryId,
        nodes: allNodes as NodeEntry[],
        slicesByNode,
      }).items.filter((item) => !["approval", "gavel", "thread_error"].includes(item.sourceKind)).length,
    [resolvedPrimaryId, allNodes, slicesByNode],
  );
}

export function useSiteAttentionSummary(
  nodes: Record<string, NodeView>,
  primaryNodeId?: string,
): ActionableSiteAttentionSummary {
  const { resolvedPrimaryId, allNodes, slicesByNode } = useNodeInboxSlices(nodes, primaryNodeId);
  return useMemo(
    () =>
      summarizeActionableSiteAttentionMultiNode({
        primaryNodeId: resolvedPrimaryId,
        nodes: allNodes as NodeEntry[],
        slicesByNode,
      }),
    [resolvedPrimaryId, allNodes, slicesByNode],
  );
}

export function useP0BlockerSummary(nodes: Record<string, NodeView>, primaryNodeId?: string): P0BlockerSummary {
  const { resolvedPrimaryId, allNodes, slicesByNode } = useNodeInboxSlices(nodes, primaryNodeId);
  return useMemo(
    () =>
      summarizeP0BlockersMultiNode({
        primaryNodeId: resolvedPrimaryId,
        nodes: allNodes as NodeEntry[],
        slicesByNode,
      }),
    [resolvedPrimaryId, allNodes, slicesByNode],
  );
}
