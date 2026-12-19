import type {
  BackgroundWaitSummary,
  BackgroundWaitTask,
  ThreadRecord,
} from "../../shared/protocol";
import { ACTIVE_STREAM_WINDOW_MS, type EngineHost, type Item, type Session, type Turn } from "./types";

export const COMMAND_WAIT_DEBOUNCE_MS = 1_500;
const MAX_WAIT_LABEL_CHARS = 60;
const SHELL_BOILERPLATE_LINE_RE =
  /^(?:set\s+[-+][a-zA-Z]+(?:\s+-o\s+\S+)*|shopt\s+.*|#!.*|#.*)$/;

function truncateWaitLabel(text: string, maxChars = MAX_WAIT_LABEL_CHARS): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  const chars = Array.from(collapsed);
  if (chars.length <= maxChars) return collapsed;
  return chars.slice(0, maxChars - 1).join("").trimEnd() + "…";
}

function extractRawInputSummary(rawInput: unknown): string | undefined {
  let obj: Record<string, unknown> | undefined;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    obj = rawInput as Record<string, unknown>;
  } else if (typeof rawInput === "string" && rawInput.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawInput);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        obj = parsed as Record<string, unknown>;
      }
    } catch {
      return undefined;
    }
  }
  if (!obj) return undefined;
  for (const key of ["toolSummary", "summary", "description", "title"] as const) {
    const val = obj[key];
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

/**
 * Format a concise single-line wait label for background tool/command tasks.
 * Prefers human-readable `rawInput.toolSummary`/`description`, skips shell boilerplate
 * like `set -e` in multiline scripts, strips heredoc tails, and caps at 60 chars.
 */
export function formatBackgroundWaitLabel(
  rawTitle?: string | null,
  rawInput?: unknown,
  fallback = "命令执行中",
): string {
  const inputSummary = extractRawInputSummary(rawInput);
  if (inputSummary) {
    const cleanSummary = truncateWaitLabel(inputSummary);
    if (cleanSummary) return cleanSummary;
  }
  const source = typeof rawTitle === "string" ? rawTitle.trim() : "";
  if (!source) return fallback;

  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return fallback;

  let chosen = lines.find((line) => !SHELL_BOILERPLATE_LINE_RE.test(line)) ?? lines[0]!;
  // Strip trailing line-continuation backslash or heredoc opener for cleaner display.
  chosen = chosen
    .replace(/\s*<<[-~]?\s*['"]?[A-Za-z0-9_]+['"]?.*$/, "")
    .replace(/\s*\\$/, "")
    .trim();
  const formatted = truncateWaitLabel(chosen || lines[0]!);
  return formatted || fallback;
}

interface TrackedCommandTool {
  toolCallId: string;
  label: string;
  startedAt: string;
  startedAtMs: number;
  turnId: string;
}

interface ThreadCommandState {
  tools: Map<string, TrackedCommandTool>;
  timer?: ReturnType<typeof setTimeout>;
}

interface HostStatusTracker {
  commands: Map<string, ThreadCommandState>;
  waitedChildren: Map<string, Map<string, number>>;
  lastSignature: Map<string, string>;
}

const hostTrackers = new WeakMap<EngineHost, HostStatusTracker>();
const childrenIndexCache = new WeakMap<object, Map<string, string[]>>();

function getTracker(host: EngineHost): HostStatusTracker {
  let tracker = hostTrackers.get(host);
  if (!tracker) {
    tracker = {
      commands: new Map(),
      waitedChildren: new Map(),
      lastSignature: new Map(),
    };
    hostTrackers.set(host, tracker);
  }
  return tracker;
}

function getChildrenByParent(metaState: {
  threads: Record<string, { parentThreadId?: string }>;
}): Map<string, string[]> {
  let index = childrenIndexCache.get(metaState);
  if (!index) {
    index = new Map();
    for (const [childId, row] of Object.entries(metaState.threads)) {
      const parentId = row?.parentThreadId;
      if (!parentId || parentId === childId) continue;
      let list = index.get(parentId);
      if (!list) {
        list = [];
        index.set(parentId, list);
      }
      list.push(childId);
    }
    childrenIndexCache.set(metaState, index);
  }
  return index;
}

function safeIsoTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function isTurnAsyncContinuation(turn: Turn | undefined): boolean {
  return Boolean(turn && (turn as Turn & { asyncContinuation?: boolean }).asyncContinuation === true);
}

function isTurnStreamingNow(turn: Turn | undefined, isLive: boolean, nowMs: number): boolean {
  if (!isLive || !turn || turn.internal) return false;
  return Boolean(
    turn.streamingOutput &&
      turn.lastVisibleOutputAt &&
      nowMs - turn.lastVisibleOutputAt <= ACTIVE_STREAM_WINDOW_MS,
  );
}

function tryReadThread(host: EngineHost, threadId: string): ThreadRecord | undefined {
  if (typeof host.db?.thread !== "function") return undefined;
  try {
    return host.db.thread(threadId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) {
      console.warn("[threadStatusProjector] thread lookup failed:", threadId, err);
    }
    return undefined;
  }
}

function clearCommandTimer(state: ThreadCommandState | undefined): void {
  if (state?.timer) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
}

function summarySignature(summary: BackgroundWaitSummary): string {
  return JSON.stringify([
    summary.waiting,
    summary.count,
    summary.primaryLabel ?? "",
    summary.cancellable ?? false,
    summary.tasks.map((t) => [t.id, t.kind, t.label, t.cancellable ?? false]),
  ]);
}

function buildSummary(tasks: BackgroundWaitTask[]): BackgroundWaitSummary {
  const waiting = tasks.length > 0;
  const primaryLabel = waiting
    ? tasks.length === 1
      ? tasks[0]!.label
      : `${tasks[0]!.label} 等 ${tasks.length} 项`
    : undefined;
  const cancellable = waiting ? tasks.some((t) => t.cancellable !== false) : undefined;
  return {
    waiting,
    tasks,
    count: tasks.length,
    ...(primaryLabel ? { primaryLabel } : {}),
    ...(cancellable !== undefined ? { cancellable } : {}),
  };
}

/**
 * Pure projection of real background wait sources for a thread:
 * - command: real `in_progress` tool/command after visible model output & not streaming, debounced 1,500ms
 * - subagent: active running child threads (`parentThreadId === id`) or active `waitForThreads` targets
 * - scheduled: `autoResume.pending(id)`
 * - async_continuation: idle session receiving upstream async continuation while not streaming
 */
export function projectThreadBackgroundWait(
  host: EngineHost,
  thread: Pick<ThreadRecord, "threadId" | "status" | "archived">,
  metaState: {
    threads: Record<
      string,
      { parentThreadId?: string; runtime?: { runStartedAt?: string | null } }
    >;
  },
  streamingOutputOverride?: boolean,
): BackgroundWaitSummary {
  if (thread.archived) return buildSummary([]);
  const id = thread.threadId;
  const nowMs = Date.now();
  const tracker = getTracker(host);
  const session: Session | undefined = host.sessions?.get?.(id);
  const liveTurn = session?.turn;
  const isLive = thread.status === "running" || thread.status === "waiting_approval";
  const streamingOutput =
    streamingOutputOverride !== undefined
      ? streamingOutputOverride
      : isTurnStreamingNow(liveTurn, isLive, nowMs);

  const tasks: BackgroundWaitTask[] = [];
  const seenIds = new Set<string>();
  const pushTask = (task: BackgroundWaitTask) => {
    if (seenIds.has(task.id)) return;
    seenIds.add(task.id);
    tasks.push(task);
  };

  // (a) Real in_progress commands/tools while model is not streaming (1,500ms debounce, covers no-preamble tool calls too)
  if (
    isLive &&
    thread.status === "running" &&
    !streamingOutput &&
    liveTurn &&
    !liveTurn.internal
  ) {
    const trackedMap = tracker.commands.get(id)?.tools;
    for (const tool of liveTurn.tools.values()) {
      if (tool.status !== "in_progress") continue;
      const tracked = trackedMap?.get(tool.toolCallId);
      const parsedCreated = Date.parse(tool.createdAt);
      const startedAtMs =
        tracked?.turnId === liveTurn.turnId
          ? tracked.startedAtMs
          : Number.isFinite(parsedCreated)
            ? parsedCreated
            : nowMs;
      if (nowMs - startedAtMs < COMMAND_WAIT_DEBOUNCE_MS) continue;
      const startedAt =
        tracked?.turnId === liveTurn.turnId
          ? tracked.startedAt
          : safeIsoTimestamp(tool.createdAt) ?? new Date(startedAtMs).toISOString();
      const label =
        tracked?.label ||
        formatBackgroundWaitLabel(tool.title, tool.rawInput, "命令执行中");
      pushTask({
        id: `command:${tool.toolCallId}`,
        kind: "command",
        label,
        startedAt,
        cancellable: true,
      });
    }
  }

  // (b) Active subagents (`parentThreadId === id`) or active `waitForThreads` children (immediate, no debounce)
  const childIds = getChildrenByParent(metaState).get(id);
  const waitedMap = tracker.waitedChildren.get(id);
  const candidateChildren = new Set<string>();
  if (childIds) {
    for (const cid of childIds) candidateChildren.add(cid);
  }
  if (waitedMap) {
    for (const [cid, refs] of waitedMap) {
      if (refs > 0) candidateChildren.add(cid);
    }
  }
  for (const childId of candidateChildren) {
    const isWaited = (waitedMap?.get(childId) ?? 0) > 0;
    const isBusy = Boolean(host.busy?.(childId));
    const childThread = tryReadThread(host, childId);
    if (!childThread || childThread.archived) continue;
    const childLive = childThread.status === "running" || childThread.status === "waiting_approval";
    if (!isBusy && !childLive && !isWaited) continue;
    const startedAt =
      safeIsoTimestamp(metaState.threads[childId]?.runtime?.runStartedAt) ??
      safeIsoTimestamp(childThread.updatedAt) ??
      safeIsoTimestamp(childThread.createdAt);
    pushTask({
      id: `subagent:${childId}`,
      kind: "subagent",
      label: childThread.title.trim() || "子代理任务",
      ...(startedAt ? { startedAt } : {}),
      cancellable: true,
    });
  }

  // (c) Scheduled auto-resume waiting (`autoResume.pending(id)`)
  const autoResume = host.getAutoResume?.();
  if (autoResume?.pending?.(id)) {
    const plan = autoResume.plan?.(id);
    const startedAt = safeIsoTimestamp(plan?.resumeAt);
    pushTask({
      id: `scheduled:${id}`,
      kind: "scheduled",
      label: plan?.state === "switching" ? "自动换号续跑中" : "等待自动续跑",
      ...(startedAt ? { startedAt } : {}),
      cancellable: true,
    });
  }

  // (d) Idle session async continuation while not streaming text
  if (isLive && !streamingOutput && isTurnAsyncContinuation(liveTurn) && liveTurn) {
    pushTask({
      id: `async:${liveTurn.turnId}`,
      kind: "async_continuation",
      label: "等待后台续跑结果",
      startedAt: new Date(liveTurn.start).toISOString(),
      cancellable: true,
    });
  }

  return buildSummary(tasks);
}

/**
 * Recompute and broadcast `backgroundWait` / `backgroundWaiting` to runtime & thread subscribers
 * whenever the projected state changes.
 */
export function syncThreadBackgroundWait(host: EngineHost, threadId: string): BackgroundWaitSummary | undefined {
  if (host.isDisposed?.()) return undefined;
  const thread = tryReadThread(host, threadId);
  if (!thread) return undefined;
  const tracker = getTracker(host);
  const metaState = host.meta?.read?.() ?? { threads: {} };
  const summary = projectThreadBackgroundWait(host, thread, metaState);
  const sig = summarySignature(summary);
  const prevSig = tracker.lastSignature.get(threadId);
  const persistedRuntime = metaState.threads[threadId]?.runtime;
  const persistedMismatch =
    prevSig === undefined &&
    (Boolean(persistedRuntime?.backgroundWaiting) !== summary.waiting ||
      Boolean(persistedRuntime?.backgroundWait?.waiting) !== summary.waiting);
  if (prevSig === sig && !persistedMismatch) {
    return summary;
  }
  const shouldEmit = prevSig !== undefined || summary.waiting || persistedMismatch;
  tracker.lastSignature.set(threadId, sig);
  if (!shouldEmit) return summary;
  if (host.meta?.runtime) {
    try {
      const runtime = host.meta.runtime(threadId, {
        backgroundWaiting: summary.waiting,
        backgroundWait: summary,
      });
      host.bus?.emit?.({ type: "thread-runtime-updated", threadId, runtime });
    } catch (err) {
      console.warn("[threadStatusProjector] runtime update skipped:", threadId, err);
    }
  }
  host.emitThreadState?.(threadId);
  return summary;
}

/**
 * Schedule or clear the 1,500ms command-wait debounce timer based on live turn tools
 * and current streaming state.
 */
export function reconcileCommandWaitTimer(host: EngineHost, threadId: string): void {
  const tracker = getTracker(host);
  const state = tracker.commands.get(threadId);
  const session = host.sessions?.get?.(threadId);
  const turn = session?.turn;
  if (!turn || turn.internal || host.isDisposed?.()) {
    clearCommandTimer(state);
    if (state) tracker.commands.delete(threadId);
    return;
  }

  const nowMs = Date.now();
  const isStreaming = isTurnStreamingNow(turn, true, nowMs);
  if (isStreaming) {
    clearCommandTimer(state);
    return;
  }

  let hasMatured = false;
  let earliestRemainingMs: number | undefined;
  for (const tool of turn.tools.values()) {
    if (tool.status !== "in_progress") continue;
    const tracked = state?.tools.get(tool.toolCallId);
    const parsedCreated = Date.parse(tool.createdAt);
    const startedAtMs =
      tracked?.turnId === turn.turnId
        ? tracked.startedAtMs
        : Number.isFinite(parsedCreated)
          ? parsedCreated
          : nowMs;
    const elapsed = nowMs - startedAtMs;
    if (elapsed >= COMMAND_WAIT_DEBOUNCE_MS) {
      hasMatured = true;
      continue;
    }
    const remaining = COMMAND_WAIT_DEBOUNCE_MS - elapsed;
    if (earliestRemainingMs === undefined || remaining < earliestRemainingMs) {
      earliestRemainingMs = remaining;
    }
  }

  if (hasMatured) {
    syncThreadBackgroundWait(host, threadId);
  }

  if (earliestRemainingMs === undefined) {
    clearCommandTimer(state);
    return;
  }

  let ensured = state;
  if (!ensured) {
    ensured = { tools: new Map() };
    tracker.commands.set(threadId, ensured);
  }
  clearCommandTimer(ensured);
  ensured.timer = setTimeout(() => {
    if (ensured) ensured.timer = undefined;
    syncThreadBackgroundWait(host, threadId);
    reconcileCommandWaitTimer(host, threadId);
  }, earliestRemainingMs);
  ensured.timer.unref?.();
}

/** Record real `tool_call` / `tool_call_update` lifecycle transitions for command background wait tracking. */
export function noteTurnToolLifecycle(
  host: EngineHost,
  threadId: string,
  turn: Turn,
  item: Pick<Item<"tool_call">, "toolCallId" | "title" | "status" | "createdAt"> & {
    rawInput?: unknown;
  },
): void {
  if (turn.internal) return;
  const tracker = getTracker(host);
  let state = tracker.commands.get(threadId);
  if (item.status === "in_progress") {
    if (!state) {
      state = { tools: new Map() };
      tracker.commands.set(threadId, state);
    }
    const existing = state.tools.get(item.toolCallId);
    const nowMs = Date.now();
    const formattedLabel = formatBackgroundWaitLabel(item.title, item.rawInput, existing?.label || "命令执行中");
    if (existing && existing.turnId === turn.turnId) {
      existing.label = formattedLabel;
    } else {
      state.tools.set(item.toolCallId, {
        toolCallId: item.toolCallId,
        label: formattedLabel,
        startedAt: safeIsoTimestamp(item.createdAt) ?? new Date(nowMs).toISOString(),
        startedAtMs: nowMs,
        turnId: turn.turnId,
      });
    }
    reconcileCommandWaitTimer(host, threadId);
    return;
  }

  if (state?.tools.delete(item.toolCallId)) {
    if (state.tools.size === 0) {
      clearCommandTimer(state);
      tracker.commands.delete(threadId);
    }
    syncThreadBackgroundWait(host, threadId);
    if (state.tools.size > 0) reconcileCommandWaitTimer(host, threadId);
  }
}

/** Clear all command-wait tracking and timers for a thread (on turn end, cancel, or cleanup). */
export function clearThreadCommandWait(host: EngineHost, threadId: string, sync = true): void {
  const tracker = hostTrackers.get(host);
  if (!tracker) return;
  const state = tracker.commands.get(threadId);
  if (state) {
    clearCommandTimer(state);
    tracker.commands.delete(threadId);
  }
  if (sync) syncThreadBackgroundWait(host, threadId);
}

/** Track an active `waitForThreads(ids)` call on any parent threads of the waited children. */
export function trackWaitForThreads(host: EngineHost, childIds: readonly string[]): () => void {
  const tracker = getTracker(host);
  const metaThreads = host.meta?.read?.()?.threads ?? {};
  const registered: Array<{ parentId: string; childId: string }> = [];
  const touchedParents = new Set<string>();
  for (const childId of childIds) {
    const parentId = metaThreads[childId]?.parentThreadId;
    if (!parentId || parentId === childId) continue;
    let map = tracker.waitedChildren.get(parentId);
    if (!map) {
      map = new Map();
      tracker.waitedChildren.set(parentId, map);
    }
    map.set(childId, (map.get(childId) ?? 0) + 1);
    registered.push({ parentId, childId });
    touchedParents.add(parentId);
  }
  for (const parentId of touchedParents) syncThreadBackgroundWait(host, parentId);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const parentsToSync = new Set<string>();
    for (const { parentId, childId } of registered) {
      const map = tracker.waitedChildren.get(parentId);
      if (!map) continue;
      const next = (map.get(childId) ?? 1) - 1;
      if (next <= 0) map.delete(childId);
      else map.set(childId, next);
      if (map.size === 0) tracker.waitedChildren.delete(parentId);
      parentsToSync.add(parentId);
    }
    for (const parentId of parentsToSync) syncThreadBackgroundWait(host, parentId);
  };
}

/** Clear all timers and state for an engine host during shutdown. */
export function disposeThreadStatusTracker(host: EngineHost): void {
  const tracker = hostTrackers.get(host);
  if (!tracker) return;
  for (const state of tracker.commands.values()) clearCommandTimer(state);
  tracker.commands.clear();
  tracker.waitedChildren.clear();
  tracker.lastSignature.clear();
}
