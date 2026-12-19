import type { ConversationThreadRecord, ThreadRuntimeInfo } from "../../../shared/protocol";
import { RECENT_ACTIVITY_WINDOW_MS, type UnifiedThreadStatus } from "../../../shared/threadDisplayStatus";
import { resolveThreadUnifiedStatus, type ThreadWithActivity } from "../../store/threadActivityState";

export interface ThreadOrderCandidate {
  t: Pick<ConversationThreadRecord, "threadId" | "lastActivityAt" | "pinned" | "favorited">;
}

interface RecentSidebarCandidate {
  t: ThreadWithActivity & Pick<ConversationThreadRecord, "pinned" | "favorited">;
  nodeOnline?: boolean;
  hasPendingApproval?: boolean;
  childRunning?: boolean;
  outcome?: ThreadRuntimeInfo["lastOutcome"];
  unifiedStatus?: UnifiedThreadStatus;
}

/** Only limits Recent; project rows and archived records remain untouched. */
export function filterRecentSidebarRows<T extends RecentSidebarCandidate>(
  rows: readonly T[],
  nowMs: number,
  windowMs = RECENT_ACTIVITY_WINDOW_MS,
): T[] {
  const cutoff = nowMs - windowMs;
  return rows.filter((row) => {
    if (row.t.favorited || row.t.pinned || Date.parse(row.t.lastActivityAt) >= cutoff) return true;
    const status = row.unifiedStatus ?? resolveThreadUnifiedStatus({
      thread: row.t,
      online: row.nodeOnline,
      hasPendingApproval: row.hasPendingApproval,
      childRunning: row.childRunning,
      outcome: row.outcome,
    });
    return status === "running" || status === "background_waiting" || status === "waiting_approval";
  });
}

/** Default visible row limit for the collapsed Recent section when favorites do not exceed it. */
export const RECENT_COLLAPSED_DEFAULT_COUNT = 3;

/** Compares two sidebar thread rows by lastActivityAt descending, with threadId tie-break. */
export function compareThreadRowsByActivityDesc(a: ThreadOrderCandidate, b: ThreadOrderCandidate): number {
  if (b.t.lastActivityAt > a.t.lastActivityAt) return 1;
  if (b.t.lastActivityAt < a.t.lastActivityAt) return -1;
  if (a.t.threadId > b.t.threadId) return 1;
  if (a.t.threadId < b.t.threadId) return -1;
  return 0;
}

/** Orders threads within a workspace project: pinned threads first, then by recent activity descending. */
export function compareProjectThreadRows(a: ThreadOrderCandidate, b: ThreadOrderCandidate): number {
  const aPinned = Boolean(a.t.pinned);
  const bPinned = Boolean(b.t.pinned);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  return compareThreadRowsByActivityDesc(a, b);
}

/** Orders threads in the top Recent section: favorited threads first, then by recent activity descending. */
export function compareRecentThreadRows(a: ThreadOrderCandidate, b: ThreadOrderCandidate): number {
  const aFav = Boolean(a.t.favorited);
  const bFav = Boolean(b.t.favorited);
  if (aFav !== bFav) return aFav ? -1 : 1;
  return compareThreadRowsByActivityDesc(a, b);
}

export function sortProjectThreadRows<T extends ThreadOrderCandidate>(rows: readonly T[]): T[] {
  return [...rows].sort(compareProjectThreadRows);
}

export function sortRecentThreadRows<T extends ThreadOrderCandidate>(rows: readonly T[]): T[] {
  return [...rows].sort(compareRecentThreadRows);
}

/**
 * Slices Recent section rows while guaranteeing that all favorited threads remain visible
 * even when the section is collapsed below `defaultLimit`.
 */
export function sliceRecentSidebarRows<T extends ThreadOrderCandidate>(
  rows: readonly T[],
  expanded: boolean,
  defaultLimit = RECENT_COLLAPSED_DEFAULT_COUNT,
): { visibleRows: T[]; hiddenCount: number; canToggle: boolean } {
  let favoriteCount = 0;
  for (const row of rows) {
    if (row.t.favorited) favoriteCount += 1;
  }
  const collapsedLimit = Math.max(defaultLimit, favoriteCount);
  const visibleRows = expanded ? [...rows] : rows.slice(0, collapsedLimit);
  const hiddenCount = Math.max(0, rows.length - collapsedLimit);
  return { visibleRows, hiddenCount, canToggle: hiddenCount > 0 };
}
