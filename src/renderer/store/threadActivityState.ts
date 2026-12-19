import type {
  BackgroundWaitSummary,
  ThreadPayload,
  ThreadRecord,
  ThreadRuntimeInfo,
  TranscriptItem,
} from "../../shared/protocol";
import {
  resolveUnifiedThreadStatus,
  type UnifiedThreadStatus,
  type UnifiedThreadStatusInput,
} from "../../shared/threadDisplayStatus";

export { resolveUnifiedThreadStatus, type UnifiedThreadStatus, type UnifiedThreadStatusInput };
export type { BackgroundWaitSummary };

export const ACTIVE_STREAM_WINDOW_MS = 4_000;

export type ThreadAutoResumeLike =
  | (NonNullable<ThreadPayload["autoResume"]> & { pending?: boolean })
  | { pending?: boolean; state?: string; resumeAt?: string }
  | null
  | undefined;

export type ThreadWithActivity = ThreadRecord & {
  streamingOutput?: boolean;
  backgroundWaiting?: boolean;
  backgroundWait?: BackgroundWaitSummary | null;
  autoResume?: ThreadAutoResumeLike;
};

export interface ThreadDisplayActivity {
  running: boolean;
  streamingOutput: boolean;
  backgroundWaiting: boolean;
  /** 统一状态正本（运行时恒定返回；保持可选以兼容既有 ReturnType 哨兵字面量） */
  unifiedStatus?: UnifiedThreadStatus;
  backgroundWait?: BackgroundWaitSummary | null;
}

export interface ResolveThreadUnifiedStatusInput {
  thread: ThreadWithActivity;
  online?: boolean;
  hasPendingApproval?: boolean;
  childRunning?: boolean;
  outcome?: ThreadRuntimeInfo["lastOutcome"];
  isUnread?: boolean;
  streamingOutput?: boolean;
}

export type SidebarActivity = "waiting_approval" | "running" | "background" | "error" | "completed" | undefined;

const lastVisibleDeltaAtByThread = new Map<string, number>();

export function isLegacyHermesEntryId(entryId?: string | null): boolean {
  return /^(?:hermes|hermes[:-])/i.test((entryId ?? "").trim());
}

export function recordVisibleDelta(nodeId: string, threadId: string, now = Date.now()): void {
  if (!nodeId || !threadId) return;
  lastVisibleDeltaAtByThread.set(`${nodeId}:${threadId}`, now);
}

export function clearVisibleDelta(nodeId: string, threadId?: string): void {
  if (!nodeId) return;
  if (threadId) {
    lastVisibleDeltaAtByThread.delete(`${nodeId}:${threadId}`);
    return;
  }
  const prefix = `${nodeId}:`;
  for (const key of lastVisibleDeltaAtByThread.keys()) {
    if (key.startsWith(prefix)) lastVisibleDeltaAtByThread.delete(key);
  }
}

export function getLastVisibleDeltaAt(nodeId: string, threadId: string): number {
  return lastVisibleDeltaAtByThread.get(`${nodeId}:${threadId}`) ?? 0;
}

function hasPendingAutoResume(thread: ThreadWithActivity): boolean {
  const autoResume = thread.autoResume;
  if (!autoResume) return false;
  if (typeof autoResume.pending === "boolean") return autoResume.pending;
  return autoResume.state === "waiting_reset" || autoResume.state === "switching" || Boolean(autoResume.resumeAt);
}

export function resolveThreadUnifiedStatus(input: ResolveThreadUnifiedStatusInput): UnifiedThreadStatus {
  const {
    thread,
    online = true,
    hasPendingApproval = false,
    childRunning = false,
    outcome,
    isUnread,
    streamingOutput,
  } = input;
  if (!online) return "idle";

  const isStreaming =
    thread.status === "running" &&
    (streamingOutput !== undefined ? streamingOutput : Boolean(thread.streamingOutput));
  const explicitBackgroundWaiting =
    !isStreaming && Boolean(thread.backgroundWaiting || thread.backgroundWait?.waiting);
  const pendingAutoResume = hasPendingAutoResume(thread);
  const effectiveStatus =
    thread.status === "waiting_approval" || thread.status === "running"
      ? thread.status
      : outcome === "error"
        ? "error"
        : thread.status;
  const unreadCompleted = Boolean(
    (outcome === "ok" || (outcome == null && isUnread === true)) &&
      !thread.queuedCount &&
      isUnread !== false,
  );

  return resolveUnifiedThreadStatus({
    status: effectiveStatus,
    hasPendingApproval,
    waitingQuestion: thread.waitingQuestion,
    backgroundWaiting: explicitBackgroundWaiting,
    backgroundWait: isStreaming ? null : (thread.backgroundWait ?? null),
    hasRunningSubagent: childRunning,
    hasPendingAutoResume: pendingAutoResume,
    unreadCompleted,
  });
}

export function deriveThreadDisplayActivity(input: {
  nodeId: string;
  thread: ThreadWithActivity;
  /** @deprecated 仅保留签名兼容，不再按时间静默或工具名称扫描 items 猜状态 */
  items?: readonly TranscriptItem[];
  now?: number;
  online?: boolean;
  hasPendingApproval?: boolean;
  childRunning?: boolean;
  outcome?: ThreadRuntimeInfo["lastOutcome"];
  isUnread?: boolean;
}): ThreadDisplayActivity {
  const {
    nodeId,
    thread,
    now = Date.now(),
    online = true,
    hasPendingApproval = false,
    childRunning = false,
    outcome,
    isUnread,
  } = input;
  const running = online && (thread.status === "running" || thread.status === "waiting_approval");
  const lastDeltaAt = running ? getLastVisibleDeltaAt(nodeId, thread.threadId) : 0;
  const streamingOutput = running
    ? thread.streamingOutput !== undefined
      ? Boolean(thread.streamingOutput)
      : lastDeltaAt > 0 && now - lastDeltaAt <= ACTIVE_STREAM_WINDOW_MS
    : false;

  const unifiedStatus = resolveThreadUnifiedStatus({
    thread,
    online,
    hasPendingApproval,
    childRunning,
    outcome,
    isUnread,
    streamingOutput,
  });
  const backgroundWaiting = unifiedStatus === "background_waiting";
  const backgroundWait = thread.backgroundWait ?? null;

  return {
    running,
    streamingOutput,
    backgroundWaiting,
    unifiedStatus,
    backgroundWait,
  };
}

export function isThreadUnread(
  nodeId: string,
  threadId: string,
  uiMeta?: Record<string, Record<string, { unread?: boolean } | undefined> | undefined>,
  unreadKeys?: ReadonlySet<string>,
  threadKey = JSON.stringify([nodeId, threadId]),
): boolean {
  return uiMeta?.[nodeId]?.[threadId]?.unread === true || unreadKeys?.has(threadKey) === true;
}

export function sidebarActivity(
  thread: ThreadWithActivity,
  online: boolean,
  pending: boolean,
  childRunning = false,
  outcome?: ThreadRuntimeInfo["lastOutcome"],
  isUnread?: boolean,
): SidebarActivity {
  const unifiedStatus = resolveThreadUnifiedStatus({
    thread,
    online,
    hasPendingApproval: pending,
    childRunning,
    outcome,
    isUnread,
  });
  switch (unifiedStatus) {
    case "waiting_approval":
      return "waiting_approval";
    case "running":
      return "running";
    case "background_waiting":
      return "background";
    case "error":
      return "error";
    case "completed_unread":
      return "completed";
    default:
      return undefined;
  }
}
