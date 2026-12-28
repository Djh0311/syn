import { appendTextBlock, type GavelTicket, type KernelSnapshot, type TranscriptItem, type WsEventPayload } from "../../shared/protocol";

// An HTTP acknowledgement can arrive after the websocket already delivered the result.
export function projectGavelReceipt(previous: GavelTicket | undefined, incoming: GavelTicket): GavelTicket {
  if (!previous?.execution) return incoming;
  if (!incoming.execution || previous.execution.status !== "running") return previous;
  return incoming;
}

export function upsert<T>(rows: T[], row: T, key: keyof T): T[] {
  return rows.some(x => x[key] === row[key]) ? rows.map(x => x[key] === row[key] ? row : x) : [...rows, row];
}

export function mergeThreadRecord<T extends KernelSnapshot["threads"][number]>(
  prior: T | undefined,
  incoming: T,
): T {
  if (!prior) return incoming;
  return {
    ...incoming,
    ...(incoming.worktree === undefined && prior.worktree !== undefined ? { worktree: prior.worktree } : {}),
    ...(incoming.handoffMeta === undefined && prior.handoffMeta !== undefined
      ? { handoffMeta: prior.handoffMeta }
      : {}),
    ...(incoming.disabledMcpNames === undefined && prior.disabledMcpNames !== undefined
      ? { disabledMcpNames: prior.disabledMcpNames }
      : {}),
    ...(incoming.pinned === undefined && prior.pinned !== undefined
      ? {
          pinned: prior.pinned,
          ...(incoming.pinnedAt === undefined && prior.pinnedAt !== undefined ? { pinnedAt: prior.pinnedAt } : {}),
        }
      : {}),
    ...(incoming.pinned === undefined && incoming.pinnedAt === undefined && prior.pinnedAt !== undefined
      ? { pinnedAt: prior.pinnedAt }
      : {}),
    ...(incoming.favorited === undefined && prior.favorited !== undefined
      ? {
          favorited: prior.favorited,
          ...(incoming.favoritedAt === undefined && prior.favoritedAt !== undefined
            ? { favoritedAt: prior.favoritedAt }
            : {}),
        }
      : {}),
    ...(incoming.favorited === undefined && incoming.favoritedAt === undefined && prior.favoritedAt !== undefined
      ? { favoritedAt: prior.favoritedAt }
      : {}),
  };
}

export function projectEvent(s: KernelSnapshot, e: WsEventPayload): KernelSnapshot {
  switch (e.type) {
    case "question-card-updated": {
      const waitingQuestion = !!e.card && (!e.card.status || e.card.status === "pending");
      return { ...s, threads: s.threads.map(t => t.threadId === e.threadId ? { ...t, waitingQuestion } : t) };
    }
    case "thread-runtime-updated": {
      const prior = s.threadRuntimeByThread?.[e.threadId];
      const priorRevision = prior?.revision;
      const nextRevision = e.runtime.revision;
      if (priorRevision !== undefined && (nextRevision === undefined || nextRevision < priorRevision)) return s;
      return { ...s, threadRuntimeByThread: { ...s.threadRuntimeByThread, [e.threadId]: e.runtime } };
    }
    case "settings-updated": return { ...s, settings: e.settings };
    case "gavel-requested": return { ...s, pendingGavels: upsert(s.pendingGavels ?? [], e.ticket, "id") };
    case "gavel-resolved": return { ...s, pendingGavels: (s.pendingGavels ?? []).filter(t => t.id !== e.ticket.id) };
    case "terminal-updated": return { ...s, terminals: upsert(s.terminals, e.terminal, "terminalId") };
    case "terminal-deleted": return { ...s, terminals: s.terminals.filter(row => row.terminalId !== e.terminalId) };
    case "schedule-updated": return { ...s, schedules: upsert(s.schedules, e.schedule, "scheduleId") };
    case "schedule-deleted": return { ...s, schedules: s.schedules.filter(row => row.scheduleId !== e.scheduleId) };
    case "tool-updated": return { ...s, tools: upsert(s.tools, e.tool, "toolId") };
    case "tool-deleted": return { ...s, tools: s.tools.filter(row => row.toolId !== e.toolId) };
    case "bot-updated": return { ...s, bots: upsert(s.bots, e.bot, "botId") };
    case "bot-deleted": return { ...s, bots: s.bots.filter(row => row.botId !== e.botId) };
    case "notification-created": return { ...s, notifications: upsert(s.notifications, e.notification, "notificationId") };
    case "notification-resolved": return { ...s, notifications: upsert(s.notifications, e.notification, "notificationId") };
    case "entries-updated": return { ...s, entries: e.entries };
    case "project-updated": return { ...s, projects: upsert(s.projects, e.project, "projectId") };
    case "project-deleted": return { ...s, projects: s.projects.filter(p => p.projectId !== e.projectId) };
    case "thread-updated": {
      // Lineage, worktree ownership, and pin/favorite flags survive partial updates from older nodes.
      const prior = s.threads.find(t => t.threadId === e.thread.threadId);
      return { ...s, threads: upsert(s.threads, mergeThreadRecord(prior, e.thread), "threadId") };
    }
    case "thread-deleted": return { ...s, threads: s.threads.filter(t => t.threadId !== e.threadId),
      pendingApprovals: s.pendingApprovals.filter(a => a.threadId !== e.threadId),
      touchedFilesByThread: Object.fromEntries(Object.entries(s.touchedFilesByThread).filter(([id]) => id !== e.threadId)) };
    case "approval-requested": return { ...s, pendingApprovals: upsert(s.pendingApprovals, e.approval, "approvalId") };
    case "approval-resolved": return { ...s, pendingApprovals: s.pendingApprovals.filter(a => a.approvalId !== e.approvalId) };
    case "usage-update": return { ...s, threads: s.threads.map(t => t.threadId === e.threadId ? { ...t, usageUsed: e.usageUsed, usageSize: e.usageSize } : t) };
    case "touched-files-updated": return { ...s, touchedFilesByThread: { ...s.touchedFilesByThread, [e.threadId]: e.touchedFiles } };
    default: return s;
  }
}

export function eventThread(e: WsEventPayload) {
  if ("threadId" in e) return e.threadId;
  if ("item" in e) return e.item.threadId;
  if ("approval" in e) return e.approval.threadId;
  if ("thread" in e) return e.thread.threadId;
}

export function updateItems(items: TranscriptItem[], e: WsEventPayload): TranscriptItem[] {
  switch (e.type) {
    case "transcript-item":
    case "tool-call-update": return upsert(items, e.item, "itemId");
    case "assistant-delta":
    case "thought-delta": {
      const old = items.find(x => x.itemId === e.itemId);
      const previous = old && "text" in old ? old.text : "";
      const base = { itemId: e.itemId, threadId: e.threadId,
        createdAt: old?.createdAt ?? new Date().toISOString(), text: previous + e.delta };
      if (e.type === "assistant-delta") {
        const contentBlocks = old?.type === "assistant" && old.contentBlocks
          ? appendTextBlock(old.contentBlocks, e.delta)
          : undefined;
        return upsert(items, {
          ...(old?.type === "assistant" ? old : {}),
          ...base,
          type: "assistant",
          status: "streaming",
          ...(contentBlocks ? { contentBlocks } : {}),
        }, "itemId");
      }
      const thought = { ...base, type: "thought" as const };
      const last = items.at(-1);
      if (!old && last?.type === "assistant" && last.status === "streaming")
        return [...items.slice(0, -1), thought, last];
      return upsert(items, thought, "itemId");
    }
    case "approval-resolved": return items.map(x => x.type === "approval" && x.approval.approvalId === e.approvalId
      ? { ...x, optionId: e.optionId, cancelled: e.cancelled } : x);
    default: return items;
  }
}

export function versionField(event: WsEventPayload) {
  if (event.type === "ops-updated" || event.type === "notification-delivery" && event.delivery.eventType === "ops.alerts") return "opsVersion";
  if (event.type === "audit-recorded") return "auditVersion";
  if (event.type === "trash-updated") return "trashVersion";
  if (event.type === "memory-updated") return "memoryVersion";
  if (event.type === "overview-updated") return "overviewVersion";
}
