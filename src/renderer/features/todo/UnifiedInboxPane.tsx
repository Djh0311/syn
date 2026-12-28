import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Bell, CheckCircle2, Inbox, MessageSquarePlus, X } from "lucide-react";
import type { KbSyncPublishResult } from "../../../shared/protocol";
import { toast } from "sonner";
import { z } from "zod";
import type { InboxResponse, MonitoringSummary } from "../../../shared/protocol";
import { apiWrite } from "../../store/apiClient";
import * as wb from "../../store/workbenchStore";
import {
  type InboxGroup,
  type NodeEntry,
  type NodeInboxSlice,
  type UnifiedInboxItem,
  mergeMultiNodeInbox,
} from "../../store/unifiedInbox";
import {
  dismissInboxItemsOptimistically,
  restoreInboxItemsOptimistically,
  useNodeInboxSlices,
  useOptimisticInboxDismissed,
} from "../../store/useSiteAttentionCount";
import { AlertBanner } from "../../ui/AlertBanner";
import { useClock } from "../../widgets/GavelModal";
import { toastKbWriteOutcome } from "../../widgets/kbSyncToast";
import { Btn, Card, EmptyState, PageHeader, PageShell, Seg, SplitPane, Tag, cn, useUiPersistedState } from "../../ui";
import {
  firstNodeId,
  formatInboxReadErrors,
  groupMeta,
  humanizeAlertText,
  isInboxFilter,
  readPayload,
  requiresInboxDecision,
  shortInboxTitle,
  unifiedAlertDismissKey,
  validExternalUrl,
  type InboxDestinationInfo,
  type InboxFilter,
  type InboxSnoozeSpec,
  type RunDetail,
  type TodoInboxTarget,
  type UnifiedAlertLike,
  type UnifiedAlertsResponseLike,
  type UnifiedInboxDestination,
  type UnifiedInboxPaneProps,
} from "./inbox/inboxHelpers";
import { QueueRow, stripInlineMarkdown } from "./inbox/InboxQueueStrip";
import { InboxDetail } from "./inbox/InboxDetailPanels";

export {
  validExternalUrl,
  type TodoInboxTarget,
  type UnifiedAlertLike,
  type UnifiedAlertsResponseLike,
  type UnifiedInboxDestination,
  type UnifiedInboxPaneProps,
};

interface UndoEntry {
  item: UnifiedInboxItem;
  dismissKey: string;
  auditId?: string;
  undoOp?: () => Promise<unknown>;
  message: string;
}

interface FloatingToastState {
  id: number;
  message: string;
  canUndo: boolean;
}

function isTypingElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true']"));
}

function getItemDismissKey(item: UnifiedInboxItem): string {
  const payload = readPayload(item);
  if (payload.kind === "unified_alert") {
    const alertObj = (payload.alert as UnifiedAlertLike | undefined) ?? item.unifiedAlert;
    return unifiedAlertDismissKey(item.id, alertObj);
  }
  return item.id;
}

function useDetailRunner(reload: () => void | Promise<void>) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  const run = useCallback<RunDetail>(
    async (key, task, opts = {}) => {
      setBusy(key);
      setError("");
      try {
        const result = await task();
        if (opts.reload !== false) await reload();
        const note = opts.resolutionNote?.(result)?.trim();
        if (note) {
          const sync = (result as { kbSync?: KbSyncPublishResult } | undefined)?.kbSync;
          if (sync?.status === "failed" || sync?.status === "skipped" || sync?.status === "pending") {
            toastKbWriteOutcome(result as Parameters<typeof toastKbWriteOutcome>[0], opts.success ?? "");
          }
          toast.warning(note);
        } else if (opts.kbSyncToast) {
          const sync = (result as { kbSync?: KbSyncPublishResult } | undefined)?.kbSync;
          if (opts.success || sync?.status === "failed" || sync?.status === "skipped" || sync?.status === "pending") {
            toastKbWriteOutcome(result as Parameters<typeof toastKbWriteOutcome>[0], opts.success ?? "");
          }
        } else if (opts.success) {
          toast.success(opts.success);
        }
      } catch (cause) {
        setError(wb.errorLabel(cause));
      } finally {
        setBusy(undefined);
      }
    },
    [reload],
  );
  return { busy, error, run };
}

export function UnifiedInboxPane(props: UnifiedInboxPaneProps & { header?: ReactNode }) {
  const storeNodesRecord = wb.useWorkbench((state) => state.nodes);
  const storeNodes = useMemo(() => Object.values(storeNodesRecord) as NodeEntry[], [storeNodesRecord]);
  const nodes = props.nodes ?? storeNodes;
  const nodeId = props.nodeId ?? firstNodeId(nodes);
  const hasPendingGavel = useMemo(
    () => nodes.some((entry) => (entry.snapshot?.pendingGavels ?? []).some((gavel) => gavel.status === "pending")),
    [nodes],
  );
  const tickNow = useClock(hasPendingGavel);
  const [suppressionNow, setSuppressionNow] = useState(Date.now);
  const now = props.now ?? (hasPendingGavel ? Math.max(tickNow, suppressionNow) : suppressionNow);
  const [localReloadVersion, setLocalReloadVersion] = useState(0);
  const sharedOptimisticDismissed = useOptimisticInboxDismissed();
  const [optimisticDismissed, setOptimisticDismissed] = useState<Record<string, number>>({});
  const [clearingReminders, setClearingReminders] = useState(false);
  const ackInFlightRef = useRef<Set<string>>(new Set());
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const undoStackRef = useRef<UndoEntry[]>([]);
  undoStackRef.current = undoStack;
  const undoBusyRef = useRef(false);
  const reloadWaitersRef = useRef<Array<() => void>>([]);
  const awaitingSyncRef = useRef(false);
  const [floatingToast, setFloatingToast] = useState<FloatingToastState | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sharedSlices = useNodeInboxSlices(nodes, nodeId);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  const showFloatingToast = useCallback(
    (message: string, canUndo: boolean) => {
      clearToastTimer();
      setFloatingToast({ id: Date.now(), message, canUndo });
      toastTimerRef.current = setTimeout(() => {
        setFloatingToast(null);
        toastTimerRef.current = null;
      }, 6000);
    },
    [clearToastTimer],
  );

  useEffect(() => {
    if (props.now !== undefined) return;
    let nextExpiry = Number.POSITIVE_INFINITY;
    for (const until of Object.values(optimisticDismissed)) {
      if (typeof until === "number" && until > now && until < nextExpiry) {
        nextExpiry = until;
      }
    }
    if (!Number.isFinite(nextExpiry)) return;
    const delay = Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now()));
    const timer = setTimeout(() => {
      const current = Date.now();
      setSuppressionNow(current);
      setOptimisticDismissed((prev) => {
        let changed = false;
        const next: Record<string, number> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (v > current) next[k] = v;
          else changed = true;
        }
        return changed ? next : prev;
      });
    }, delay);
    return () => clearTimeout(timer);
  }, [props.now, optimisticDismissed, now]);

  useEffect(() => () => clearToastTimer(), [clearToastTimer]);

  const hasControlledSlices = Boolean(props.slicesByNode || props.inbox);
  const nodeEntry = nodes.find((entry) => entry.config.nodeId === nodeId);
  const canReadNode =
    !hasControlledSlices &&
    !!nodeId &&
    !!nodeEntry &&
    (!nodeEntry.status || nodeEntry.status === "online") &&
    (typeof nodeEntry.config.baseUrl === "string" || typeof nodeEntry.config.token === "string");
  const readKey = canReadNode ? nodeId : "";

  useEffect(
    () => () => {
      awaitingSyncRef.current = false;
      for (const resolve of reloadWaitersRef.current.splice(0)) resolve();
    },
    [],
  );

  useEffect(() => {
    if (!awaitingSyncRef.current || sharedSlices.loading) return;
    awaitingSyncRef.current = false;
    for (const resolve of reloadWaitersRef.current.splice(0)) resolve();
  }, [sharedSlices.loading, sharedSlices.slicesByNode]);

  const reload = useCallback(async () => {
    setLocalReloadVersion((version) => version + 1);
    if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
    const externalReload = props.onReload ?? props.reload;
    if (externalReload) {
      await externalReload();
      return;
    }
    if (!hasControlledSlices && canReadNode) {
      await new Promise<void>((resolve) => {
        awaitingSyncRef.current = true;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, 4000);
        reloadWaitersRef.current.push(done);
      });
    }
  }, [props.onReload, props.reload, hasControlledSlices, canReadNode]);
  const detailRunner = useDetailRunner(reload);

  const navigate = useCallback(
    (destination: UnifiedInboxDestination, targetNodeId = nodeId) => {
      props.onNavigate?.(destination, targetNodeId);
      if (destination === "memory") {
        props.onOpenMemory?.(targetNodeId);
        props.openMemory?.();
      } else if (destination === "renewals") {
        props.onOpenRenewals?.(targetNodeId);
        props.openRenewals?.();
      } else if (destination === "ops") {
        props.onOpenOps?.(targetNodeId);
        props.openOps?.();
      } else if (destination === "usage") {
        props.onOpenUsage?.(targetNodeId);
        props.openUsage?.();
      } else if (destination === "overview") {
        props.onOpenOverview?.(targetNodeId);
        props.openOverview?.();
      } else if (destination === "mcp") {
        props.onOpenMcp?.(targetNodeId);
        props.openMcp?.();
      }
    },
    [nodeId, props],
  );
  const openMemory = useCallback(() => navigate("memory"), [navigate]);
  const openRenewals = useCallback(() => navigate("renewals"), [navigate]);
  const openOps = useCallback(() => navigate("ops"), [navigate]);
  const openUsage = useCallback(() => navigate("usage"), [navigate]);
  const openOverview = useCallback(() => navigate("overview"), [navigate]);
  const openThread = useCallback(
    (targetNodeId: string, threadId: string) => {
      const handler = props.onOpenThread ?? props.openThread;
      if (handler) {
        handler(targetNodeId, threadId);
        return;
      }
      props.onNavigate?.("chat", targetNodeId);
      void wb.selectThread(targetNodeId, threadId).catch((error) => toast.error(wb.errorLabel(error)));
    },
    [props],
  );

  const readVersion =
    wb.useWorkbench((state) => state.overviewVersion + state.memoryVersion + state.opsVersion + state.gatewayRevision + state.alertsVersion) +
    localReloadVersion +
    (props.selectionSeq ?? 0);
  const safeClientFor = useCallback((targetNodeId: string) => {
    try {
      return typeof wb.governanceClient === "function" ? wb.governanceClient(targetNodeId) : undefined;
    } catch {
      return undefined;
    }
  }, []);
  const safeClient = useCallback(() => safeClientFor(nodeId), [safeClientFor, nodeId]);
  const pinnedEvolutionBriefId = props.initialSelectedId?.startsWith("evolution-brief:")
    ? props.initialSelectedId.slice("evolution-brief:".length)
    : undefined;
  const evolutionAlertsRead = wb.useNodeRead(
    !readKey || !props.initialAlertKey || props.evolutionAlerts !== undefined ? "" : readKey + ":inbox-evolution-alerts",
    readVersion,
    useCallback(
      (signal: AbortSignal) => {
        const api = safeClient();
        return typeof api?.listEvolutionAlerts === "function"
          ? api.listEvolutionAlerts(signal).then((r) => r.alerts)
          : Promise.resolve(undefined);
      },
      [safeClient],
    ),
  );

  const slicesByNode = useMemo<Record<string, NodeInboxSlice>>(() => {
    if (props.slicesByNode) return props.slicesByNode;
    if (props.inbox) {
      const targetId =
        props.nodeId ||
        (props.inbox.nodeId && nodes.some((n) => n.config.nodeId === props.inbox!.nodeId)
          ? props.inbox.nodeId
          : nodeId || props.inbox.nodeId);
      return { [targetId]: { inbox: props.inbox } };
    }
    return sharedSlices.slicesByNode;
  }, [props.slicesByNode, props.inbox, nodeId, nodes, sharedSlices.slicesByNode]);
  const inboxLoading = !hasControlledSlices && sharedSlices.loading;

  const rawProjection = useMemo(
    () =>
      mergeMultiNodeInbox({
        primaryNodeId: nodeId,
        nodes,
        slicesByNode,
        pinnedEvolutionBriefId,
        now,
      }),
    [nodeId, nodes, slicesByNode, pinnedEvolutionBriefId, now],
  );
  const projection = useMemo(() => {
    const combined = rawProjection.items.filter((item) => {
      if (item.sourceKind === "whoami_proposal" || item.sourceKind === "distill_candidate") return false;
      const dismissKey = getItemDismissKey(item);
      const optUntil = hasControlledSlices
        ? optimisticDismissed[dismissKey]
        : (optimisticDismissed[dismissKey] ??
            sharedOptimisticDismissed[`${item.nodeId}::${dismissKey}`] ??
            sharedOptimisticDismissed[dismissKey]);
      if (typeof optUntil === "number" && optUntil > now) return false;
      return true;
    });
    const grouped: Record<InboxGroup, UnifiedInboxItem[]> = { blocked: [], decisions: [], reminders: [] };
    for (const it of combined) grouped[it.group].push(it);
    return {
      items: combined,
      grouped,
      counts: {
        total: combined.length,
        blocked: grouped.blocked.length,
        decisions: grouped.decisions.length,
        reminders: grouped.reminders.length,
        urgent: combined.filter((item) => item.severity === "critical").length,
      },
    };
  }, [rawProjection, optimisticDismissed, sharedOptimisticDismissed, now]);

  const readErrors = useMemo(
    () => formatInboxReadErrors(slicesByNode, nodes, hasControlledSlices),
    [slicesByNode, nodes, hasControlledSlices],
  );

  const [filter, setFilter] = useUiPersistedState<InboxFilter>("syn-ui:inbox-filter", "all", isInboxFilter);
  const [urgentOnly, setUrgentOnly] = useUiPersistedState<boolean>(
    "syn-ui:inbox-urgent-only",
    false,
    (v): v is boolean => typeof v === "boolean",
  );
  const [selectedId, setSelectedId] = useState<string | undefined>(props.initialSelectedId);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const [dismissedAlertDeepLinkSeq, setDismissedAlertDeepLinkSeq] = useState<number>(-1);
  const deepLinkReqKey = JSON.stringify([
    props.selectionSeq ?? 0,
    props.initialSelectedId ?? "",
    props.initialAlertKey ?? "",
  ]);
  const consumedDeepLinkRef = useRef<string | undefined>(undefined);

  const selectionPool = useMemo(() => {
    const base = filter === "all" ? projection.items : projection.grouped[filter];
    return urgentOnly ? base.filter((item) => item.severity === "critical") : base;
  }, [filter, projection, urgentOnly]);

  const visibleGrouped = useMemo(() => {
    const grouped: Record<InboxGroup, UnifiedInboxItem[]> = { blocked: [], decisions: [], reminders: [] };
    for (const item of selectionPool) grouped[item.group].push(item);
    return grouped;
  }, [selectionPool]);

  const buildNotificationUndoOp = useCallback(
    (item: UnifiedInboxItem): (() => Promise<unknown>) | undefined => {
      const payload = readPayload(item);
      if (payload.kind !== "notification" || item.unifiedAlert) return undefined;
      const notificationId = payload.notification.notificationId;
      const apiAny = safeClientFor(item.nodeId) as
        | (ReturnType<typeof wb.governanceClient> & {
            request?: unknown;
            unresolveNotification?: (id: string) => Promise<unknown>;
          })
        | undefined;
      if (typeof apiAny?.request === "function") {
        return async () => {
          await apiWrite(item.nodeId, `/api/notifications/${encodeURIComponent(notificationId)}/unresolve`, z.unknown(), {});
          wb.useWorkbench.setState((s) => ({ alertsVersion: s.alertsVersion + 1, overviewVersion: s.overviewVersion + 1 }));
        };
      }
      if (typeof apiAny?.unresolveNotification === "function") {
        return () => apiAny.unresolveNotification!(notificationId);
      }
      return hasControlledSlices ? () => Promise.resolve() : undefined;
    },
    [safeClientFor, hasControlledSlices],
  );

  const buildAlertUndoOp = useCallback(
    (item: UnifiedInboxItem, targetAlertId: string): (() => Promise<unknown>) | undefined => {
      const apiAny = safeClientFor(item.nodeId) as
        | (ReturnType<typeof wb.governanceClient> & {
            request?: unknown;
            unackAlert?: (alertId: string) => Promise<unknown>;
          })
        | undefined;
      if (typeof apiAny?.request === "function") {
        return async () => {
          await apiWrite(item.nodeId, `/api/alerts/${encodeURIComponent(targetAlertId)}/unack`, z.unknown(), {});
          wb.useWorkbench.setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
        };
      }
      if (typeof apiAny?.unackAlert === "function") {
        return () => apiAny.unackAlert!(targetAlertId);
      }
      return hasControlledSlices ? () => Promise.resolve() : undefined;
    },
    [safeClientFor, hasControlledSlices],
  );

  const completeAndAdvance = useCallback(
    (
      item: UnifiedInboxItem,
      message: string,
      opts?: { undoable?: boolean; auditId?: string; undoOp?: () => Promise<unknown> },
    ) => {
      const dismissKey = getItemDismissKey(item);
      const currentSelectedId = selectedIdRef.current;
      if (currentSelectedId === item.id || !currentSelectedId) {
        const currentIdx = selectionPool.findIndex((entry) => entry.id === item.id);
        let nextId: string | undefined;
        if (currentIdx >= 0 && currentIdx + 1 < selectionPool.length) {
          nextId = selectionPool[currentIdx + 1].id;
        } else if (currentIdx > 0) {
          nextId = selectionPool[currentIdx - 1].id;
        }
        setSelectedId(nextId);
      }
      const dismissAt = props.now ?? Date.now();
      if (props.now === undefined) setSuppressionNow(dismissAt);
      setOptimisticDismissed((prev) => ({ ...prev, [dismissKey]: dismissAt + 30_000 }));
      if (!hasControlledSlices) dismissInboxItemsOptimistically([`${item.nodeId}::${dismissKey}`], dismissAt + 30_000);
      const resolvedUndoOp =
        opts?.undoOp ?? (!opts?.auditId && opts?.undoable !== false ? buildNotificationUndoOp(item) : undefined);
      const canUndo = opts?.undoable !== false && Boolean(opts?.auditId || resolvedUndoOp);
      if (canUndo) {
        setUndoStack((prev) => [...prev, { item, dismissKey, auditId: opts?.auditId, undoOp: resolvedUndoOp, message: humanizeAlertText(message) }]);
      }
      showFloatingToast(humanizeAlertText(message), canUndo);
      void reload();
    },
    [selectionPool, props.now, buildNotificationUndoOp, showFloatingToast, reload],
  );

  const undoLastAction = useCallback(async () => {
    if (undoBusyRef.current) return;
    const stack = undoStackRef.current;
    if (!stack.length) return;
    const snap = stack[stack.length - 1];
    undoBusyRef.current = true;
    try {
      if (snap.undoOp) {
        await snap.undoOp();
      } else if (snap.auditId && typeof wb.undoAudit === "function") {
        await wb.undoAudit(snap.item.nodeId, snap.auditId);
      } else {
        return;
      }
      setOptimisticDismissed((dismissed) => {
        const next = { ...dismissed };
        delete next[snap.dismissKey];
        return next;
      });
      if (!hasControlledSlices) restoreInboxItemsOptimistically([`${snap.item.nodeId}::${snap.dismissKey}`]);
      setUndoStack((prev) => {
        const idx = prev.lastIndexOf(snap);
        if (idx < 0) return prev;
        return [...prev.slice(0, idx), ...prev.slice(idx + 1)];
      });
      if (filter !== "all" && snap.item.group !== filter) {
        setFilter("all");
      }
      if (urgentOnly && snap.item.severity !== "critical") {
        setUrgentOnly(false);
      }
      await reload();
      setSelectedId(snap.item.id);
      showFloatingToast(`已撤销，恢复「${shortInboxTitle(stripInlineMarkdown(humanizeAlertText(snap.item.title)))}」`, false);
    } catch (err) {
      toast.error(wb.errorLabel(err));
    } finally {
      undoBusyRef.current = false;
    }
  }, [filter, setFilter, urgentOnly, setUrgentOnly, reload, showFloatingToast]);

  const ackSingleItemRemote = useCallback(
    async (item: UnifiedInboxItem): Promise<(() => Promise<unknown>) | undefined> => {
      const payload = readPayload(item);
      if (payload.kind === "notification" && !item.unifiedAlert) {
        await wb.resolveNotification(item.nodeId, payload.notification.notificationId);
        return buildNotificationUndoOp(item);
      }
      if (payload.kind === "evolution_brief") {
        await wb.governanceClient(item.nodeId).archiveEvolutionBrief(payload.brief.briefId);
        return undefined;
      }
      const alertObj = payload.kind === "unified_alert" ? (payload.alert as UnifiedAlertLike | undefined) : item.unifiedAlert;
      const targetAlertId = alertObj?.id ?? item.alertId ?? item.id;
      const wbAny = wb as typeof wb & {
        ackNodeAlert?: (nodeId: string, alertId: string) => Promise<unknown>;
      };
      const apiAny = safeClientFor(item.nodeId) as
        | (ReturnType<typeof wb.governanceClient> & {
            ackAlert?: (alertId: string) => Promise<unknown>;
          })
        | undefined;
      if (typeof apiAny?.ackAlert === "function") {
        await apiAny.ackAlert(targetAlertId);
        wb.useWorkbench.setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
        if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
      } else if (typeof wbAny.ackNodeAlert === "function") {
        await wbAny.ackNodeAlert(item.nodeId, targetAlertId);
      }
      return buildAlertUndoOp(item, targetAlertId);
    },
    [safeClientFor, buildNotificationUndoOp, buildAlertUndoOp],
  );

  const handleAckItem = useCallback(
    async (item: UnifiedInboxItem) => {
      if (ackInFlightRef.current.has(item.id)) return;
      ackInFlightRef.current.add(item.id);
      try {
        const undoOp = await ackSingleItemRemote(item);
        completeAndAdvance(item, `已标记知道了：${shortInboxTitle(stripInlineMarkdown(humanizeAlertText(item.title)))}`, {
          undoable: Boolean(undoOp),
          undoOp,
        });
      } finally {
        ackInFlightRef.current.delete(item.id);
      }
    },
    [ackSingleItemRemote, completeAndAdvance],
  );

  const clearableReminders = useMemo(
    () =>
      projection.grouped.reminders.filter(
        (item) =>
          !item.offline &&
          !requiresInboxDecision(item) &&
          !["approval", "gavel", "thread_error"].includes(item.sourceKind),
      ),
    [projection.grouped.reminders],
  );

  const handleClearAllReminders = useCallback(async () => {
    if (clearingReminders || !clearableReminders.length) return;
    setClearingReminders(true);
    const targets = clearableReminders;
    const dismissAt = props.now ?? Date.now();
    if (props.now === undefined) setSuppressionNow(dismissAt);
    const localPatch: Record<string, number> = {};
    const sharedKeys: string[] = [];
    for (const item of targets) {
      const dk = getItemDismissKey(item);
      localPatch[dk] = dismissAt + 30_000;
      sharedKeys.push(`${item.nodeId}::${dk}`);
    }
    setOptimisticDismissed((prev) => ({ ...prev, ...localPatch }));
    dismissInboxItemsOptimistically(sharedKeys, dismissAt + 30_000);

    try {
      const results = await Promise.allSettled(targets.map((item) => ackSingleItemRemote(item)));
      const failedKeys: string[] = [];
      const failedSharedKeys: string[] = [];
      let succeededCount = 0;
      results.forEach((res, idx) => {
        if (res.status === "fulfilled") {
          succeededCount++;
        } else {
          const item = targets[idx];
          const dk = getItemDismissKey(item);
          failedKeys.push(dk);
          failedSharedKeys.push(`${item.nodeId}::${dk}`);
        }
      });
      if (failedKeys.length) {
        setOptimisticDismissed((prev) => {
          const next = { ...prev };
          for (const dk of failedKeys) delete next[dk];
          return next;
        });
        restoreInboxItemsOptimistically(failedSharedKeys);
      }
      if (succeededCount > 0 && failedKeys.length === 0) {
        showFloatingToast(`已清空 ${succeededCount} 条普通提醒`, false);
      } else if (succeededCount > 0) {
        toast.warning(`已清空 ${succeededCount} 条提醒，另有 ${failedKeys.length} 条未能清除`);
      } else {
        toast.error("清空提醒失败，请稍后重试");
      }
      await reload();
    } finally {
      setClearingReminders(false);
    }
  }, [clearingReminders, clearableReminders, props.now, ackSingleItemRemote, showFloatingToast, reload]);

  const handleSnoozeItem = useCallback(
    async (item: UnifiedInboxItem, spec: InboxSnoozeSpec, label?: string) => {
      const payload = readPayload(item);
      const alertObj = payload.kind === "unified_alert" ? (payload.alert as UnifiedAlertLike | undefined) : item.unifiedAlert;
      const targetAlertId = alertObj?.id ?? item.alertId ?? item.id;
      const body = typeof spec === "string" ? { duration: spec } : spec;
      const wbAny = wb as typeof wb & {
        snoozeNodeAlert?: (nodeId: string, alertId: string, duration: InboxSnoozeSpec) => Promise<unknown>;
      };
      const apiAny = safeClientFor(item.nodeId) as
        | (ReturnType<typeof wb.governanceClient> & {
            snoozeAlert?: (alertId: string, body: { duration: "1d" | "7d" } | { durationMs: number }) => Promise<unknown>;
          })
        | undefined;
      if (typeof apiAny?.snoozeAlert === "function") {
        await apiAny.snoozeAlert(targetAlertId, body);
        wb.useWorkbench.setState((s) => ({ alertsVersion: s.alertsVersion + 1 }));
        if (typeof window !== "undefined") window.dispatchEvent(new Event("syn:inbox-sync"));
      } else if (typeof wbAny.snoozeNodeAlert === "function") {
        await wbAny.snoozeNodeAlert(item.nodeId, targetAlertId, spec);
      }
      const undoOp = buildAlertUndoOp(item, targetAlertId);
      completeAndAdvance(item, `已暂闭${label ? ` ${label}` : ""}：${shortInboxTitle(stripInlineMarkdown(item.title))}`, {
        undoable: Boolean(undoOp),
        undoOp,
      });
    },
    [safeClientFor, buildAlertUndoOp, completeAndAdvance],
  );

  const evolutionAlerts = props.evolutionAlerts ?? evolutionAlertsRead?.data;
  const activeAlertMatch = useMemo(() => {
    if (!props.initialAlertKey) return undefined;
    const expectedDedup = `evolution:alert:${props.initialAlertKey}`;
    return projection.items.find((item) => {
      const payload = readPayload(item);
      return (
        (payload.kind === "notification" && payload.notification.dedupKey === expectedDedup) ||
        (payload.kind === "ops_alert" && payload.opsAlert.alertKey === props.initialAlertKey)
      );
    });
  }, [props.initialAlertKey, projection.items]);

  const resolvedDeepLinkAlert = useMemo(() => {
    if (!props.initialAlertKey || activeAlertMatch) return undefined;
    if (dismissedAlertDeepLinkSeq === (props.selectionSeq ?? 0)) return undefined;
    const key = props.initialAlertKey;
    return (evolutionAlerts ?? []).find((a) => a.alertId === key || a.correlationKey === key || a.dedupeKey === key);
  }, [props.initialAlertKey, activeAlertMatch, dismissedAlertDeepLinkSeq, props.selectionSeq, evolutionAlerts]);

  useEffect(() => {
    setDismissedAlertDeepLinkSeq(-1);
  }, [props.initialAlertKey, props.selectionSeq]);

  useEffect(() => {
    if (consumedDeepLinkRef.current === deepLinkReqKey) return;
    const targetId = props.initialSelectedId;
    if (targetId && projection.items.some((item) => item.id === targetId)) {
      consumedDeepLinkRef.current = deepLinkReqKey;
      setFilter("all");
      setUrgentOnly(false);
      setSelectedId(targetId);
      return;
    }
    if (activeAlertMatch) {
      consumedDeepLinkRef.current = deepLinkReqKey;
      setFilter("all");
      setUrgentOnly(false);
      setSelectedId(activeAlertMatch.id);
      return;
    }
    if (resolvedDeepLinkAlert) {
      consumedDeepLinkRef.current = deepLinkReqKey;
      setFilter("all");
      setSelectedId(undefined);
    }
  }, [deepLinkReqKey, props.initialSelectedId, activeAlertMatch, resolvedDeepLinkAlert, projection.items, setFilter, setUrgentOnly]);

  useEffect(() => {
    if (resolvedDeepLinkAlert) return;
    if (!selectionPool.length) {
      if (selectedId) setSelectedId(undefined);
      return;
    }
    if (selectedId && selectionPool.some((item) => item.id === selectedId)) return;
    if (
      consumedDeepLinkRef.current !== deepLinkReqKey &&
      props.initialSelectedId &&
      selectionPool.some((item) => item.id === props.initialSelectedId)
    ) {
      consumedDeepLinkRef.current = deepLinkReqKey;
      setSelectedId(props.initialSelectedId);
      return;
    }
    const urgent = selectionPool.find((item) => item.severity === "critical") ?? selectionPool[0];
    setSelectedId(urgent.id);
  }, [selectionPool, selectedId, deepLinkReqKey, props.initialSelectedId, resolvedDeepLinkAlert]);

  const selected = resolvedDeepLinkAlert ? undefined : selectionPool.find((item) => item.id === selectedId);
  const visibleGroups = groupMeta.filter((group) => filter === "all" || filter === group.id);
  const handleJumpItem = useCallback(
    (item: UnifiedInboxItem, dest: InboxDestinationInfo) => {
      if (dest.threadId) openThread(item.nodeId, dest.threadId);
      else navigate(dest.destination, item.nodeId);
    },
    [navigate, openThread],
  );

  // Keyboard navigation: ↑/↓ switch, E quick ack, ⌘Z / Ctrl+Z undo
  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || ev.isComposing) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      if (isTypingElement(ev.target)) return;

      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "z") {
        if (undoStack.length > 0) {
          ev.preventDefault();
          void undoLastAction();
        }
        return;
      }

      if (!selectionPool.length) return;
      const idx = selectionPool.findIndex((item) => item.id === selectedId);

      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        const nextIdx = idx < selectionPool.length - 1 ? idx + 1 : 0;
        const nextId = selectionPool[nextIdx].id;
        consumedDeepLinkRef.current = deepLinkReqKey;
        setDismissedAlertDeepLinkSeq(props.selectionSeq ?? 0);
        setSelectedId(nextId);
        document.querySelector(`[data-inbox-row="${CSS?.escape ? CSS.escape(nextId) : nextId}"]`)?.scrollIntoView?.({ block: "nearest" });
        return;
      }

      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        const prevIdx = idx > 0 ? idx - 1 : selectionPool.length - 1;
        const prevId = selectionPool[prevIdx].id;
        consumedDeepLinkRef.current = deepLinkReqKey;
        setDismissedAlertDeepLinkSeq(props.selectionSeq ?? 0);
        setSelectedId(prevId);
        document.querySelector(`[data-inbox-row="${CSS?.escape ? CSS.escape(prevId) : prevId}"]`)?.scrollIntoView?.({ block: "nearest" });
        return;
      }

      if (ev.key === "e" || ev.key === "E") {
        if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
        const cur = selectionPool.find((item) => item.id === selectedId);
        if (!cur) return;
        ev.preventDefault();
        if (requiresInboxDecision(cur)) {
          showFloatingToast(readPayload(cur).kind === "question" ? "请在右侧回答问题" : "落槌或审批项需在右侧显式批准或拒绝", false);
          return;
        }
        if (ackInFlightRef.current.has(cur.id)) return;
        void detailRunner.run("ack", () => handleAckItem(cur), { reload: false });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectionPool, selectedId, undoStack.length, undoLastAction, deepLinkReqKey, props.selectionSeq, showFloatingToast, detailRunner, handleAckItem]);

  const actionableCount = projection.counts.blocked + projection.counts.decisions;
  const filterBar = (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b bg-background px-4 py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Seg
          value={filter}
          onChange={setFilter}
          options={[
            { v: "all", l: `全部 (${projection.counts.total})` },
            ...groupMeta.map((g) => ({ v: g.id, l: `${g.label} (${projection.counts[g.id]})` })),
          ]}
        />
        <button
          type="button"
          data-testid="todo-urgent-toggle"
          aria-pressed={urgentOnly}
          onClick={() => setUrgentOnly((v) => !v)}
          className={cn(
            "inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-colors",
            urgentOnly
              ? "border-destructive/35 bg-destructive/10 text-destructive"
              : "border-border-strong bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground",
          )}
        >
          <span className="size-1.5 rounded-full bg-destructive" aria-hidden="true" />
          <span>仅看紧急</span>
          {projection.counts.urgent > 0 && <span className="num opacity-75">({projection.counts.urgent})</span>}
        </button>
      </div>
      <div className="flex items-center gap-2">
        {projection.counts.total > 0 && (
          <span data-testid="todo-actionable-summary" className="num text-[11px] text-muted-foreground">
            需处理 {actionableCount} · 提醒 {projection.counts.reminders}
          </span>
        )}
        {clearableReminders.length > 0 && (
          <Btn
            size="xs"
            variant="outline"
            data-testid="todo-clear-reminders-btn"
            loading={clearingReminders}
            disabled={clearingReminders}
            title="批量确认当前所有普通提醒，不会影响待审批、落槌或卡住事项"
            onClick={() => void handleClearAllReminders()}
          >
            一键清空提醒 ({clearableReminders.length})
          </Btn>
        )}
      </div>
    </div>
  );

  const queueColumn = (
    <aside data-testid="unified-inbox-queue" className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      <div className="min-h-0 flex-1 overflow-y-auto py-1.5" role="listbox" aria-label="待办列表">
        {!selectionPool.length ? (
          <EmptyState
            icon={readErrors.length > 0 ? <AlertTriangle size={24} className="text-destructive" /> : <CheckCircle2 size={24} />}
            title={
              readErrors.length > 0
                ? "待办读取失败，暂无法确认是否清空"
                : inboxLoading
                  ? "正在读取待办…"
                  : projection.items.length > 0
                    ? "当前筛选下没有待办项"
                    : "当前没有异常或阻塞"
            }
            hint={
              readErrors.length > 0
                ? "请检查上方报错并点「重试」，不会把接口失败伪装成无待办。"
                : inboxLoading
                  ? "正在汇总真实异常与阻塞信号。"
                  : projection.items.length > 0
                    ? "切换全部分类或关闭「仅看紧急」查看其余条目。"
                    : "各节点运行正常，出现真异常时会自动出现在这里。"
            }
          />
        ) : (
          visibleGroups.map((group) => {
            const rows = visibleGrouped[group.id];
            // Hide empty groups completely!
            if (!rows.length) return null;
            return (
              <section key={group.id} data-inbox-group={group.id} className="mb-1">
                <header className="sticky top-0 z-10 flex items-center justify-between bg-background/95 px-4 py-1.5 text-[11px] font-semibold text-muted-foreground backdrop-blur">
                  <span>{group.label}</span>
                  <span className="num opacity-75">{rows.length}</span>
                </header>
                {rows.map((item) => (
                  <QueueRow
                    key={item.id}
                    item={item}
                    now={now}
                    selected={!resolvedDeepLinkAlert && item.id === selectedId}
                    select={() => {
                      consumedDeepLinkRef.current = deepLinkReqKey;
                      setDismissedAlertDeepLinkSeq(props.selectionSeq ?? 0);
                      setSelectedId(item.id);
                    }}
                    onQuickAck={() => {
                      if (ackInFlightRef.current.has(item.id)) return;
                      void detailRunner.run("ack", () => handleAckItem(item), { reload: false });
                    }}
                  />
                ))}
              </section>
            );
          })
        )}
      </div>
      <footer
        data-testid="todo-queue-footer"
        className="flex h-8 shrink-0 items-center justify-between border-t px-3.5 text-[11px] text-muted-foreground select-none"
      >
        <div className="flex items-center gap-2.5">
          <span>↑↓ 切换</span>
          <span>E 知道了</span>
          <span>⌘Z 撤销</span>
        </div>
        <span className="num">{selectionPool.length} 项</span>
      </footer>
    </aside>
  );

  const detailColumn = (
    <section
      data-testid="unified-inbox-detail"
      className="min-h-0 min-w-0 flex-1 overflow-y-auto px-6 py-5"
    >
      {selected ? (
        <InboxDetail
          key={selected.id}
          item={selected}
          nodes={nodes}
          now={now}
          reload={reload}
          run={detailRunner.run}
          busy={detailRunner.busy}
          error={detailRunner.error}
          openThread={openThread}
          openMemory={openMemory}
          openRenewals={openRenewals}
          openOps={openOps}
          openUsage={() => (props.onOpenUsageTab ? props.onOpenUsageTab("accounts", selected.nodeId) : openUsage())}
          openOverview={() => navigate("overview", selected.nodeId)}
          openMcp={() => navigate("mcp", selected.nodeId)}
          onJump={(dest) => handleJumpItem(selected, dest)}
          onAck={handleAckItem}
          onSnooze={handleSnoozeItem}
          onHandled={(handledItem, msg, opts) => completeAndAdvance(handledItem, msg, opts)}
          onDiscuss={props.onDiscuss}
        />
      ) : resolvedDeepLinkAlert ? (
        <Card className="mx-auto max-w-[740px] space-y-3 p-4" data-testid="resolved-alert-deeplink">
          <div className="flex flex-wrap items-center gap-2">
            <Bell size={14} className="text-warn" />
            <Tag>历史告警记录</Tag>
            <Tag>{resolvedDeepLinkAlert.day}</Tag>
          </div>
          <h2 className="text-[16px] font-medium">{stripInlineMarkdown(resolvedDeepLinkAlert.title)}</h2>
          <p className="whitespace-pre-wrap text-xs leading-5 text-muted-foreground">{stripInlineMarkdown(resolvedDeepLinkAlert.summary)}</p>
          <div className="flex flex-wrap gap-2">
            {resolvedDeepLinkAlert.discussionThreadId ? (
              <Btn
                variant="solid"
                data-testid="resolved-alert-open-thread-btn"
                onClick={() => openThread(nodeId, resolvedDeepLinkAlert.discussionThreadId!)}
              >
                <MessageSquarePlus size={13} />
                打开已建讨论对话
              </Btn>
            ) : (
              <Btn
                variant="solid"
                data-testid="resolved-alert-discuss-btn"
                onClick={() => {
                  const key = resolvedDeepLinkAlert.alertId ?? resolvedDeepLinkAlert.dedupeKey;
                  void wb
                    .governanceClient(nodeId)
                    .discussEvolutionAlert({ alertKey: key })
                    .then((res) => {
                      wb.applyWorkbenchEvent(nodeId, { type: "thread-updated", thread: res.thread });
                      openThread(nodeId, res.thread.threadId);
                    })
                    .catch((err) => toast.error(wb.errorLabel(err)));
                }}
              >
                <MessageSquarePlus size={13} />
                一键转为讨论对话
              </Btn>
            )}
          </div>
        </Card>
      ) : (
        <EmptyState
          className="h-full justify-center"
          icon={readErrors.length > 0 ? <AlertTriangle size={22} className="text-destructive" /> : <Inbox size={22} />}
          title={
            projection.items.length
              ? "选择左边一条待办处理"
              : readErrors.length > 0
                ? "待办读取失败"
                : inboxLoading
                  ? "正在读取待办…"
                  : "全部清空 · 运行正常"
          }
          hint={
            projection.items.length
              ? "支持原地拍板、标记「知道了」或「暂闭」，也可按 E 秒过。"
              : readErrors.length > 0
                ? "部分后端读取报错，请点上方「重试」后再确认。"
                : inboxLoading
                  ? "第一批结果到了以后会自动列出。"
                  : "平时没事时保持清爽空态。"
          }
        />
      )}
    </section>
  );

  return (
    <PageShell
      data-testid="unified-inbox-pane"
      scroll={false}
      header={props.header}
      subBar={filterBar}
      contentClassName="p-0"
      className="text-[13px]"
    >
      {readErrors.length > 0 && (
        <div className="shrink-0 px-4 pt-2.5">
          <AlertBanner
            variant="error"
            data-testid="inbox-read-error-banner"
            action={
              <Btn size="xs" variant="outline" onClick={() => void reload()}>
                重试
              </Btn>
            }
          >
            部分异常来源读取失败（未隐藏真实问题）：{readErrors.join("；")}
          </AlertBanner>
        </div>
      )}
      <SplitPane
        data-testid="unified-inbox-layout"
        storageKey="syn-ui:todo-split-width"
        initialWidth={360}
        minWidth={280}
        maxWidth={480}
        side="left"
        label="调整待办队列宽度"
        primary={queueColumn}
        primaryClassName="border-r"
        secondary={detailColumn}
      />
      {floatingToast && (
        <div className="pointer-events-none fixed right-5 bottom-5 z-50 flex flex-col items-end">
          <div
            role="status"
            data-testid="todo-undo-toast"
            className="pointer-events-auto flex max-w-[440px] items-center gap-2.5 rounded-xl bg-primary px-3.5 py-2 text-xs text-primary-foreground shadow-lg"
          >
            <span className="min-w-0 flex-1 truncate">{floatingToast.message}</span>
            {floatingToast.canUndo && (
              <button
                type="button"
                data-testid="todo-undo-btn"
                onClick={() => void undoLastAction()}
                className="shrink-0 rounded-md bg-primary-foreground/18 px-2.5 py-1 text-[11.5px] font-semibold text-primary-foreground transition-colors hover:bg-primary-foreground/28"
              >
                撤销
              </button>
            )}
            <button
              type="button"
              aria-label="关闭通知"
              onClick={() => {
                clearToastTimer();
                setFloatingToast(null);
              }}
              className="grid size-5 shrink-0 place-items-center rounded opacity-75 hover:bg-primary-foreground/15 hover:opacity-100"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </PageShell>
  );
}

export function TodoInboxView({
  inboxFocusSeq,
  inboxTarget,
  openMemory,
  openKbDoc,
  openOps,
  openThread,
  openRenewals,
  openView,
  openUsage,
  nodeId,
  nodes: nodesProp,
  inbox,
  slicesByNode,
  monitoring,
  now,
}: {
  inboxFocusSeq?: number;
  inboxTarget?: TodoInboxTarget;
  openMemory?: () => void;
  openKbDoc?: (nodeId: string, relPath: string) => void;
  openOps?: (nodeId?: string) => void;
  openThread?: (nodeId: string, threadId: string) => void;
  openRenewals?: () => void;
  openView?: (view: "chat" | "bots" | "usage" | "archived" | "todo" | "capabilities" | "memory" | "ops" | "settings" | "audit" | "mcp") => void;
  openUsage?: (tab?: "usage" | "quota" | "route" | "accounts") => void;
  nodeId?: string;
  nodes?: NodeEntry[];
  inbox?: InboxResponse;
  slicesByNode?: Record<string, NodeInboxSlice>;
  monitoring?: MonitoringSummary;
  now?: number;
}) {
  const storeNodes = wb.useWorkbench((s) => s.nodes);
  const initialSelectedId = inboxTarget?.itemId ?? (inboxTarget?.briefId ? `evolution-brief:${inboxTarget.briefId}` : undefined);
  return (
    <div data-testid="todo-inbox-view" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <UnifiedInboxPane
        header={<PageHeader title="待办" />}
        nodeId={nodeId}
        nodes={nodesProp ?? (Object.values(storeNodes) as NodeEntry[])}
        inbox={inbox}
        slicesByNode={slicesByNode}
        monitoring={monitoring}
        now={now}
        initialSelectedId={initialSelectedId}
        initialAlertKey={inboxTarget?.alertKey}
        selectionSeq={(inboxFocusSeq ?? 0) + (inboxTarget?.seq ?? 0)}
        onOpenThread={openThread}
        onOpenMemory={openMemory}
        onOpenOps={(nid) => openOps?.(nid)}
        onOpenRenewals={openRenewals}
        onOpenUsage={() => openUsage?.("accounts")}
        onOpenUsageTab={(tab) => openUsage?.(tab)}
        onOpenOverview={(targetNodeId) => {
          if (openKbDoc) openKbDoc(targetNodeId, "总览.md");
          else if (openMemory) openMemory();
          else openView?.("memory");
        }}
        onOpenMcp={() => openView?.("mcp")}
      />
    </div>
  );
}
