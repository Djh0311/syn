import { projectInboxAttention } from "../../shared/inboxAttention";
import type {
  GavelTicket, InboxGroup, InboxItem, InboxResponse, InboxSeverity, InboxSourceKind,
  MachineNodeConfig, NotificationRecord, PendingApproval, ThreadRecord, UnifiedAlertItem,
} from "../../shared/protocol";

export type { InboxGroup, InboxSeverity, InboxSourceKind };
export type InboxSourceKindWithUnified = InboxSourceKind;

export interface NodeEntry {
  config: Pick<MachineNodeConfig, "nodeId" | "label"> & Partial<Omit<MachineNodeConfig, "nodeId" | "label">>;
  status?: string;
  snapshot?: {
    pendingApprovals?: readonly PendingApproval[]; pendingGavels?: readonly GavelTicket[];
    threads?: readonly (ThreadRecord & { unread?: boolean })[]; notifications?: readonly NotificationRecord[];
    bots?: readonly { botId: string; mode?: string; activeThreadId?: string | null }[];
  };
}
export interface UnifiedInboxItem extends InboxItem { nodeLabel?: string; unifiedAlert?: UnifiedAlertItem; sharedScope?: boolean; offline?: boolean; readOnly?: boolean; }
export interface NodeInboxSlice { inbox?: InboxResponse; sourceErrors?: Record<string, string>; offline?: boolean; readOnly?: boolean; }
export interface MultiNodeUnifiedInboxInput {
  primaryNodeId?: string; nodes: NodeEntry[]; slicesByNode: Record<string, NodeInboxSlice>;
  pinnedEvolutionBriefId?: string; now?: number;
}

const SEVERITY_RANK: Record<InboxSeverity, number> = { critical: 0, warn: 1, info: 2 };
const SOURCE_KIND_LABELS: Record<InboxSourceKind, string> = {
  unified_alert: "告警", approval: "审批", gavel: "落槌", thread_error: "报错",
  notification: "通知", renewal: "续费", quota: "额度", kb_sync: "知识库",
  whoami_proposal: "画像", distill_candidate: "沉淀", evolution_brief: "演进简报",
  overview_decision: "总览", overview_acceptance: "验收", morning_decision: "晨报",
  ops_alert: "运维", missed_job: "运维", failed_schedule: "定时", health_issue: "体检",
};

function timeMs(value: string | number | null | undefined): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

function resolveOrderedNodes(nodes: NodeEntry[], slicesByNode: Record<string, NodeInboxSlice>, primaryNodeId?: string) {
  const nodeById = new Map(nodes.filter((n) => n.config.nodeId).map((n) => [n.config.nodeId, n] as const));
  const live = nodes.filter((n) => (!n.status || n.status === "online") && n.config.nodeId);
  const resolvedPrimary =
    primaryNodeId && live.some((n) => n.config.nodeId === primaryNodeId) ? primaryNodeId : live[0]?.config.nodeId ?? "";
  const orderedLive = [
    ...live.filter((n) => n.config.nodeId === resolvedPrimary),
    ...live.filter((n) => n.config.nodeId !== resolvedPrimary).sort((a, b) => a.config.nodeId.localeCompare(b.config.nodeId)),
  ];
  const ids = orderedLive.map((n) => n.config.nodeId);
  for (const id of Object.keys(slicesByNode).sort()) {
    const explicit = nodeById.get(id);
    const hasRetainedInbox = Boolean(slicesByNode[id]?.inbox);
    if (!ids.includes(id) && (hasRetainedInbox || !explicit?.status || explicit.status === "online")) ids.push(id);
  }
  return { nodeById, orderedLive, orderedIds: ids };
}

/**
 * Cross-node sharing is labelled by the backend (`sharedScope` on the item, its payload, or the wrapped alert).
 * The renderer never guesses it from source kinds or id prefixes; unlabelled items are node-scoped.
 */
function isSharedCrossNodeItem(item: InboxItem & { sharedScope?: boolean }): boolean {
  if (typeof item.sharedScope === "boolean") return item.sharedScope;
  const payload = item.payload as { alert?: UnifiedAlertItem; sharedScope?: boolean } | undefined;
  if (typeof payload?.sharedScope === "boolean") return payload.sharedScope;
  return (payload?.alert?.payload as { sharedScope?: boolean } | undefined)?.sharedScope === true;
}

function collectSuppressedSharedKeys(slicesByNode: Record<string, NodeInboxSlice>, orderedIds: readonly string[], now: number): Set<string> {
  const keys = new Set<string>();
  for (const nodeId of orderedIds) {
    for (const entry of slicesByNode[nodeId]?.inbox?.suppressedKeys ?? []) {
      if (entry.status === "acked" || (entry.status === "snoozed" && (!entry.until || Date.parse(entry.until) > now))) keys.add(entry.key);
    }
  }
  return keys;
}

export function collectNodeErrors(slicesByNode: Record<string, NodeInboxSlice>, nodeIds: readonly string[] = Object.keys(slicesByNode)) {
  const nodeErrors: Record<string, string> = {};
  for (const nodeId of nodeIds) {
    const errs = slicesByNode[nodeId]?.sourceErrors;
    if (errs && Object.keys(errs).length > 0) nodeErrors[nodeId] = Object.values(errs).join("；");
  }
  return { nodeErrors, hasNodeErrors: Object.keys(nodeErrors).length > 0 };
}

export function mergeMultiNodeInbox(opts: MultiNodeUnifiedInboxInput): {
  items: UnifiedInboxItem[];
  grouped: Record<InboxGroup, UnifiedInboxItem[]>;
  counts: { total: number; blocked: number; decisions: number; reminders: number };
} {
  const now = opts.now ?? Date.now();
  const { nodeById, orderedIds } = resolveOrderedNodes(opts.nodes ?? [], opts.slicesByNode, opts.primaryNodeId);
  const suppressedShared = collectSuppressedSharedKeys(opts.slicesByNode, orderedIds, now);
  const grouped: Record<InboxGroup, UnifiedInboxItem[]> = { blocked: [], decisions: [], reminders: [] };
  const seenKeys = new Set<string>();
  for (const nodeId of orderedIds) {
    const slice = opts.slicesByNode[nodeId];
    for (const raw of slice?.inbox?.items ?? []) {
      const signal = projectInboxAttention(raw);
      if (signal.validUntil != null && signal.validUntil <= now) continue;
      // The slice key IS the bound frontend node key; never let a backend `nodeId`/machineId override it (MISTAKES 2026-12-09).
      const targetNodeId = nodeId;
      const targetNode = nodeById.get(targetNodeId);
      const isOffline = Boolean(slice?.offline || slice?.readOnly || (targetNode?.status && targetNode.status !== "online"));
      const alertObj = raw.sourceKind === "unified_alert" ? ((raw.payload as { alert?: UnifiedAlertItem } | undefined)?.alert) : undefined;
      const sharedId = raw.sourceKind === "unified_alert" ? (raw.alertId || alertObj?.id || raw.id) : raw.id;
      const shared = isSharedCrossNodeItem(raw);
      if (shared && (suppressedShared.has(sharedId) || suppressedShared.has(raw.id) || (raw.alertId && suppressedShared.has(raw.alertId)))) continue;
      const dedupeKey = shared ? `shared:${raw.sourceKind}:${sharedId}` : `node:${targetNodeId}:${raw.id}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      grouped[raw.group].push({
        ...raw, nodeId: targetNodeId, nodeLabel: targetNode?.config.label ?? targetNodeId,
        sourceLabel: raw.sourceLabel || SOURCE_KIND_LABELS[raw.sourceKind] || "提醒",
        alertId: raw.alertId ?? alertObj?.id ?? raw.id, sharedScope: shared,
        ...(isOffline ? { offline: true, readOnly: true } : {}), ...(alertObj ? { unifiedAlert: alertObj } : {}),
      });
    }
  }
  for (const group of Object.keys(grouped) as InboxGroup[]) {
    grouped[group].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || timeMs(b.timestamp) - timeMs(a.timestamp) || a.id.localeCompare(b.id));
  }
  const items = [...grouped.blocked, ...grouped.decisions, ...grouped.reminders];
  return { items, grouped, counts: { total: items.length, blocked: grouped.blocked.length, decisions: grouped.decisions.length, reminders: grouped.reminders.length } };
}

export interface P0BlockerItem {
  id: string; kind: "thread_error" | "approval" | "gavel" | "renewal_red" | "unified_alert";
  title: string; nodeId: string; threadId?: string; alertId?: string;
}
export interface P0BlockerSummary {
  total: number; threadErrors: number; approvals: number; gavels: number; redRenewals: number; unifiedAlerts?: number;
  items: P0BlockerItem[]; nodeErrors?: Record<string, string>; hasNodeErrors?: boolean;
}

/** P0 blockers straight from the per-node `/api/inbox` projections (no client snapshot re-assembly). */
export function summarizeP0BlockersMultiNode(input: MultiNodeUnifiedInboxInput): P0BlockerSummary {
  const { orderedIds } = resolveOrderedNodes(input.nodes ?? [], input.slicesByNode, input.primaryNodeId);
  const items: P0BlockerItem[] = [];
  const seen = new Set<string>();
  const push = (item: P0BlockerItem, shared?: boolean) => {
    const key = shared ? `shared:${item.id}` : `node:${item.nodeId}:${item.id}`;
    if (!seen.has(key)) { seen.add(key); items.push(item); }
  };
  for (const item of mergeMultiNodeInbox(input).items) {
    const p = item.payload as { threadId?: string; approval?: { threadId?: string }; thread?: { threadId?: string; botId?: string | null } } | undefined;
    const tid = p?.threadId ?? p?.approval?.threadId ?? p?.thread?.threadId ?? (item.id.startsWith("thread-error:") ? item.id.split(":").slice(2).join(":") : undefined);
    const aid = item.alertId ?? item.id;
    const shared = item.sharedScope === true;
    const kind = projectInboxAttention(item).blocker;
    if (kind) push({ id: item.id, kind, title: item.title, nodeId: item.nodeId,
      ...(tid ? { threadId: tid } : {}), alertId: aid }, shared);
  }
  const { nodeErrors, hasNodeErrors } = collectNodeErrors(input.slicesByNode, orderedIds);
  return { total: items.length, threadErrors: items.filter((i) => i.kind === "thread_error").length, approvals: items.filter((i) => i.kind === "approval").length, gavels: items.filter((i) => i.kind === "gavel").length, redRenewals: items.filter((i) => i.kind === "renewal_red").length, unifiedAlerts: items.filter((i) => i.kind === "unified_alert").length, items, ...(hasNodeErrors ? { nodeErrors, hasNodeErrors } : {}) };
}

export interface ActionableSiteAttentionSummary {
  extraTotal: number; extraBlocked: number; extraDecisions: number; reminders: number; distillCount: number;
  nodeErrors?: Record<string, string>; hasNodeErrors?: boolean;
}

export function summarizeActionableSiteAttentionMultiNode(opts: MultiNodeUnifiedInboxInput): ActionableSiteAttentionSummary {
  const merged = mergeMultiNodeInbox(opts);
  let extraBlocked = 0, extraDecisions = 0, distillCount = 0;
  for (const item of merged.items) {
    if (item.sourceKind === "distill_candidate") { distillCount++; continue; }
    const signal = projectInboxAttention(item);
    if (signal.target !== "todo" || signal.blocker === "gavel") continue;
    if (item.group === "blocked") extraBlocked++;
    else if (item.group === "decisions") extraDecisions++;
  }
  const { nodeErrors, hasNodeErrors } = collectNodeErrors(opts.slicesByNode);
  return { extraTotal: extraBlocked + extraDecisions, extraBlocked, extraDecisions, reminders: merged.counts.reminders, distillCount, ...(hasNodeErrors ? { nodeErrors, hasNodeErrors } : {}) };
}
