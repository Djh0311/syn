import type { InboxAttention, InboxItem } from "./protocol/governance";

/** The kernel assigns each signal to one badge. The same mapping supports older peers. */
export function projectInboxAttention(item: InboxItem): InboxAttention {
  if (item.attention) return item.attention;
  const kind = item.sourceKind;
  if (kind === "approval" || kind === "thread_error") return { target: "chat", blocker: kind };
  if (kind === "gavel") {
    const ticket = item.payload?.gavel as { status?: string; expiresAt?: number } | undefined;
    const until = ticket?.status && ticket.status !== "pending" ? 0 : ticket?.expiresAt;
    return { target: "todo", blocker: kind, ...(typeof until === "number" ? { validUntil: until } : {}) };
  }
  const target = item.group === "reminders" || kind === "distill_candidate" ? "none" : "todo";
  if (item.severity === "critical") {
    if (kind === "renewal") return { target, blocker: "renewal_red" };
    if (kind === "unified_alert") {
      const alert = item.payload?.alert as { source?: string } | undefined;
      return { target, blocker: alert?.source === "renewal" ? "renewal_red" : "unified_alert" };
    }
  }
  return { target };
}

/** Chat approvals/errors and pending decisions are already part of the P0 projection.
 * Other critical items also occur in the regular inbox. Count each of these only once. */
export function inboxBadgeTotals(
  site: { extraBlocked: number; extraDecisions: number },
  blockers: { threadErrors: number; approvals: number; gavels: number },
) {
  const chat = blockers.threadErrors + blockers.approvals;
  const totalDecisionsCount = blockers.gavels + site.extraDecisions;
  const totalBlockedCount = chat + site.extraBlocked;
  return {
    totalBlockedCount, totalDecisionsCount,
    todoAlertCount: site.extraBlocked + totalDecisionsCount,
    topAttentionCount: totalBlockedCount + totalDecisionsCount,
  };
}
