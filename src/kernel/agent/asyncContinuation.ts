import { randomUUID } from "node:crypto";
import type { z } from "zod";
import { configHome } from "../../adapters/legacy-magpie/paths";
import { assistantHasContent, type RouteAttribution, type ThreadRecord } from "../../shared/protocol";
import type { RoomLedgerTag } from "../../shared/contracts/rooms";
import { createExactStreamSanitizer } from "../../shared/redaction";
import type { Entry } from "../acpEntries";
import type { RpcData } from "../acpRpc";
import { ClaudeCliRunner } from "../claudeAdapter";
import { now } from "../db";
import { MAX_ASSISTANT_TURN_IMAGE_BYTES, MAX_ASSISTANT_TURN_IMAGES } from "../filePreview";
import { ensureStrictHostControlledPermission } from "./configOptions";
import { hasPendingBackgroundOrSubagentWork, restorePreRestrictedPermissionIfReady } from "../harness/closeoutEvaluator";
import { recordTurn, turnPrice } from "../usage/turnLedger";
import { flushTurnOutput, resetTurnStreamingOutput } from "./replayProjector";
import { clearThreadCommandWait, syncThreadBackgroundWait } from "./threadStatusProjector";
import {
  buildTurnCallerIdentity,
  syncTurnIdentityBestEffort,
  type EngineHost,
  type Item,
  type Session,
  type Turn,
} from "./types";

const DEFAULT_ASYNC_CONTINUATION_SETTLE_MS = 1500;
const DEFAULT_ASYNC_CONTINUATION_MAX_IDLE_MS = 30_000;
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled", "canceled", "error"]);

export interface AsyncContinuationTiming {
  settleMs: number;
  maxIdleMs: number;
}

export type AsyncRouteResolver = (
  host: EngineHost,
  id: string,
  thread: ThreadRecord,
  entry: Entry,
  s: Session,
  turn: Turn,
  model: string | null,
) => { route?: z.infer<typeof RouteAttribution>; receiptCallIds?: string[]; receiptRequestIds?: string[] };

type AsyncContinuationTurn = Turn & { asyncContinuation?: boolean; roomLedger?: RoomLedgerTag };

interface AsyncContinuationState {
  turn: AsyncContinuationTurn;
  entry: Entry;
  openToolIds: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
  resolveRoute?: AsyncRouteResolver;
  settling: boolean;
}

const activeContinuations = new WeakMap<Session, AsyncContinuationState>();
let timingOverride: Partial<AsyncContinuationTiming> | undefined;

/** Override async continuation settle/max-idle delays in tests. */
export function setAsyncContinuationTimingForTest(override?: Partial<AsyncContinuationTiming>) {
  timingOverride = override;
}

/** Resolve active async continuation debounce and fallback max-idle thresholds. */
export function resolveAsyncContinuationTiming(): AsyncContinuationTiming {
  const parsePositiveMs = (raw: string | undefined, fallback: number) => {
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(5, Math.floor(n)) : fallback;
  };
  const settleMs =
    timingOverride?.settleMs ??
    parsePositiveMs(process.env.SYN_ASYNC_CONTINUATION_SETTLE_MS, DEFAULT_ASYNC_CONTINUATION_SETTLE_MS);
  const rawMaxIdle =
    timingOverride?.maxIdleMs ??
    parsePositiveMs(process.env.SYN_ASYNC_CONTINUATION_MAX_IDLE_MS, DEFAULT_ASYNC_CONTINUATION_MAX_IDLE_MS);
  return {
    settleMs,
    maxIdleMs: Math.max(settleMs, rawMaxIdle),
  };
}

/** Return true if the given turn was opened as an idle async continuation. */
export function isAsyncContinuationTurn(turn: Turn | undefined): turn is AsyncContinuationTurn {
  return Boolean(turn && (turn as AsyncContinuationTurn).asyncContinuation === true);
}

function isMeaningfulAsyncUpdate(u: RpcData): boolean {
  switch (u.sessionUpdate) {
    case "agent_message_chunk":
      return u.content?.type === "image" || (typeof u.content?.text === "string" && u.content.text.length > 0);
    case "agent_thought_chunk":
      return typeof u.content?.text === "string" && u.content.text.length > 0;
    case "tool_call":
    case "tool_call_update":
      return typeof u.toolCallId === "string" && u.toolCallId.trim().length > 0;
    default:
      return false;
  }
}

function scheduleSettleTimer(host: EngineHost, id: string, s: Session, state: AsyncContinuationState) {
  if (state.timer) clearTimeout(state.timer);
  const { settleMs, maxIdleMs } = resolveAsyncContinuationTiming();
  const delayMs = state.openToolIds.size > 0 ? maxIdleMs : settleMs;
  state.timer = setTimeout(() => {
    state.timer = undefined;
    if (host.sessions.get(id) !== s || s.turn !== state.turn || s.closing || s.stopping || s.steering || s.task) {
      return;
    }
    if (host.pending(id).length > 0) {
      scheduleSettleTimer(host, id, s, state);
      return;
    }
    finalizeAsyncContinuation(host, id, { reason: "idle" });
  }, delayMs);
  state.timer.unref?.();
}

/**
 * Start a lightweight async continuation turn when an idle ACP session pushes
 * agent output or tool updates after an earlier turn already settled.
 */
export function maybeStartAsyncContinuation(
  host: EngineHost,
  id: string,
  s: Session,
  u: RpcData,
  resolveRoute?: AsyncRouteResolver,
): Turn | undefined {
  if (s.turn || s.task || s.closing || s.stopping || s.steering || s.loadingHistory) return undefined;
  if (host.isDisposed() || host.sessions.get(id) !== s) return undefined;
  if (!isMeaningfulAsyncUpdate(u)) return undefined;

  let thread: ThreadRecord;
  try {
    thread = host.db.thread(id);
  } catch {
    return undefined;
  }
  if (thread.archived) return undefined;

  let entry: Entry;
  try {
    entry = host.lookup(thread.entryId);
  } catch {
    entry = {
      id: thread.entryId,
      label: thread.entryId,
      command: "",
      installed: true,
      models: [],
      capabilities: { nativeCompact: false, mcp: false, loadSession: false, cancel: true },
    };
  }

  const turnStartMs = Date.now();
  const base = { threadId: id, createdAt: now() };
  const inheritedRoomLedger =
    thread.originKind === "room"
      ? (s as Session & { lastRoomLedger?: RoomLedgerTag }).lastRoomLedger
      : undefined;
  const inheritedRestricted = s.lastRestrictedContext;
  const inheritedCreationSource =
    s.lastCreationSource ?? (thread.originKind === "room" ? "room" : undefined);
  const turnRunId = inheritedRestricted?.runId ?? randomUUID();
  const turnId = randomUUID();
  const turnIdentity = buildTurnCallerIdentity(host, thread, turnId, turnRunId, inheritedCreationSource);
  const turn: AsyncContinuationTurn = {
    runId: turnRunId,
    turnId,
    turnIdentity,
    callIds: new Set(),
    prompt: "",
    asyncContinuation: true,
    ...(inheritedRoomLedger ? { roomLedger: inheritedRoomLedger } : {}),
    ...(inheritedRestricted
      ? {
          restrictedWriteScope: inheritedRestricted.scope,
          ...(inheritedRestricted.createdBy ? { createdBy: inheritedRestricted.createdBy } : {}),
        }
      : {}),
    start: turnStartMs,
    price: turnPrice(s.model ?? thread.modelId),
    entryId: entry.id,
    tools: new Map(),
    output: !(s.rpc instanceof ClaudeCliRunner)
      ? { thought: createExactStreamSanitizer(), assistant: createExactStreamSanitizer() }
      : undefined,
    assistant: { ...base, itemId: randomUUID(), type: "assistant", text: "" },
    assistantBlocks: [],
    hasAssistantImage: false,
    imageBudget: { remainingBytes: MAX_ASSISTANT_TURN_IMAGE_BYTES, remainingCount: MAX_ASSISTANT_TURN_IMAGES },
    thought: { ...base, itemId: randomUUID(), type: "thought", text: "" },
  };

  const state: AsyncContinuationState = {
    turn,
    entry,
    openToolIds: new Set(),
    resolveRoute,
    settling: false,
  };
  s.turn = turn;
  activeContinuations.set(s, state);
  const mountedHubUrl = s.mountedManagedHubUrl;
  void syncTurnIdentityBestEffort(host, turnIdentity, id, turnId, mountedHubUrl).then((identitySynced) => {
    if (identitySynced || turnIdentity.role === "main") return;
    if (host.sessions.get(id) !== s || s.turn !== turn || s.closing) return;
    console.warn(
      `[asyncContinuation] 受管 Syn Hub 轮次身份登记失败，已中止后台轮次以防越权 (thread=${id}, turn=${turnId}, role=${turnIdentity.role})`,
    );
    if (s.sid && !(s.rpc instanceof ClaudeCliRunner)) {
      s.rpc.send({ method: "session/cancel", params: { sessionId: s.sid } });
    }
    finalizeAsyncContinuation(host, id, { reason: "cancelled" });
    void host.cancel(id, false).catch((err) => {
      console.warn("[asyncContinuation] cancel after turn identity sync failure failed:", id, err);
    });
  });
  if (inheritedRestricted && !s.closing && s.sid && !(s.rpc instanceof ClaudeCliRunner)) {
    void ensureStrictHostControlledPermission(host, id, s, entry).catch((err) => {
      console.warn("[asyncContinuation] re-verify strict host control failed:", id, err);
    });
  }

  const runStartedAt = host.meta.read().threads[id]?.runtime?.runStartedAt ?? new Date(turnStartMs).toISOString();
  const runtime = host.meta.runtime(id, { runStartedAt }, ["lastOutcome"]);
  host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
  host.update(id, { status: "running", errorMessage: null });
  syncThreadBackgroundWait(host, id);

  return turn;
}

/**
 * Update active-tool tracking for an async continuation turn and reset its
 * silence debounce timer.
 */
export function noteAsyncContinuationUpdate(host: EngineHost, id: string, s: Session, u: RpcData) {
  const state = activeContinuations.get(s);
  if (!state || state.settling || s.turn !== state.turn) return;
  if (u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update") {
    const tcid = typeof u.toolCallId === "string" ? u.toolCallId.trim() : "";
    if (tcid) {
      const rawStatus = typeof u.status === "string" ? u.status.trim().toLowerCase() : undefined;
      if (rawStatus !== undefined) {
        if (TERMINAL_TOOL_STATUSES.has(rawStatus)) state.openToolIds.delete(tcid);
        else state.openToolIds.add(tcid);
      } else if (u.sessionUpdate === "tool_call") {
        state.openToolIds.add(tcid);
      }
    }
  }
  scheduleSettleTimer(host, id, s, state);
}

/**
 * Flush and finalize an active async continuation turn cleanly before settling
 * back to idle, starting a new user turn, or cancelling/disposing the session.
 */
export function finalizeAsyncContinuation(
  host: EngineHost,
  id: string,
  opts: { reason: "idle" | "preempted" | "cancelled" },
): boolean {
  const s = host.sessions.get(id);
  if (!s) return false;
  const state = activeContinuations.get(s);
  if (!state || state.settling) return false;

  state.settling = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
  activeContinuations.delete(s);

  const turn = state.turn;
  if (s.turn === turn) {
    resetTurnStreamingOutput(host, turn, false);
    clearThreadCommandWait(host, id, false);
    flushTurnOutput(host, turn, true);
    let thread: ThreadRecord | undefined;
    try {
      thread = host.db.thread(id);
    } catch {
      thread = undefined;
    }
    const finalStatus: Item<"assistant">["status"] = opts.reason === "cancelled" ? "cancelled" : "completed";
    const hasAssistant = assistantHasContent(turn.assistant);
    if (thread && (hasAssistant || turn.usage)) {
      const elapsed = Date.now() - turn.start;
      const model = turn.actualModel ?? s.model ?? thread.modelId ?? null;
      const { route, receiptCallIds = [], receiptRequestIds = [] } = state.resolveRoute?.(host, id, thread, state.entry, s, turn, model) ?? {};
      try {
        if (route && hasAssistant) {
          const config = host.getRoutePaths()?.config ?? process.env.MAGPIE_CONFIG_DIR ?? configHome;
          turn.assistant.routeAttribution = host.routeBinding.recordTurnRoute(
            id,
            state.entry.id,
            route,
            s.sid ?? thread.acpSessionId,
            config,
          );
        }
        const roomLedger = turn.roomLedger;
        turn.assistant.turnUsage = recordTurn(
          host.dir,
          {
            id: turn.runId,
            turnId: turn.turnId,
            callIds: [...new Set([...turn.callIds, ...receiptCallIds])],
            synCallId: receiptCallIds[0], requestIds: receiptRequestIds,
            threadId: id,
            projectId: thread.projectId,
            entryId: state.entry.id,
            model,
            effort: s.effort ?? null,
            durationMs: elapsed,
            status: opts.reason === "cancelled" ? "cancelled" : "ok",
            retryCount: 0,
            ...(roomLedger
              ? {
                  ...(roomLedger.roomId ? { roomId: roomLedger.roomId } : {}),
                  roundId: roomLedger.roundId,
                  memberId: roomLedger.memberId,
                  machineId: roomLedger.machine,
                  retryRelation: roomLedger.retryRelation,
                  roomAccount: roomLedger.account,
                }
              : {}),
          },
          route,
          turn.usage,
          undefined,
          turn.price,
        );
      } catch {
        host.notify({
          threadId: id,
          title: "用量账本保存失败",
          message: "请检查数据目录的剩余空间与写入权限。",
          level: "warn",
        });
      }
    }
    if (turn.thought.text) host.item(turn.thought);
    if (hasAssistant) {
      host.item({ ...turn.assistant, status: finalStatus, durationMs: Date.now() - turn.start });
      if (turn.createdBy !== "harness_closeout_auto") host.db.update(id, { lastActivityAt: now() });
    }
    if (s.turn === turn) {
      const mountedHubUrl = s.mountedManagedHubUrl;
      s.turn = undefined;
      void syncTurnIdentityBestEffort(host, null, id, turn.turnId, mountedHubUrl);
    }
  }

  if (opts.reason === "idle") {
    if (turn.restrictedWriteScope && !hasPendingBackgroundOrSubagentWork(host, id, s)) {
      void restorePreRestrictedPermissionIfReady(host, id, s, state.entry, { forceClearRestricted: true }).catch((err) => {
        console.warn("[asyncContinuation] restore permission after restricted continuation failed:", id, err);
      });
    }
    try {
      const settled = host.update(id, { status: "idle" });
      host.settled(settled, "ok");
    } catch {
      // Thread may have been deleted concurrently.
    }
  } else if (opts.reason === "cancelled") {
    try {
      if (host.meta.read().threads[id]?.runtime?.runStartedAt) {
        const runtime = host.meta.runtime(id, { lastOutcome: "cancelled" }, ["runStartedAt"]);
        host.bus.emit({ type: "thread-runtime-updated", threadId: id, runtime });
      }
    } catch (err) {
      console.warn("[asyncContinuation] runtime cleanup on cancel skipped:", id, err);
    }
  }
  syncThreadBackgroundWait(host, id);
  return true;
}
