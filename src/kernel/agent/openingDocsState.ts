import type * as P from "../../shared/protocol";
import type { ConversationMeta } from "../conversationMeta";
import type { MarkdownStore } from "../memory/markdownStore";
import { isFirstTurnSentItem, type TranscriptStore } from "../transcriptStore";
import type { EngineHost, StartupContextProvider } from "./types";

export interface OpeningDocsSentSet {
  whoami: boolean;
  agentsMd: boolean;
}

export interface OpeningDocsPromptResolution {
  blocks: string[];
  sent: OpeningDocsSentSet;
}

export interface ExtendedStartupContextProvider extends StartupContextProvider {
  recallOpeningKnowledge?(params: { query: string; projectName?: string }): string | null;
  resolveOpeningDocs?(thread: P.ThreadRecord): OpeningDocsPromptResolution | null;
  markOpeningDocsAttempted?(threadId: string, sent: OpeningDocsSentSet): void;
  clearOpeningDocsAttempted?(threadId: string, sent: OpeningDocsSentSet): void;
  markOpeningDocsApplied?(threadId: string, sent: OpeningDocsSentSet): void;
}

export function readLegacyThreadContextSafe(
  memory: Pick<MarkdownStore, "getThreadContextState"> & {
    getLegacyThreadContextRecord?: (threadId: string) => P.ThreadContextState | null;
  } | undefined,
  threadId: string,
): P.ThreadContextState | undefined {
  if (!memory) return undefined;
  try {
    if (typeof memory.getLegacyThreadContextRecord === "function") {
      return memory.getLegacyThreadContextRecord(threadId) ?? undefined;
    }
    return memory.getThreadContextState(threadId);
  } catch (err) {
    console.warn("[openingDocsState] read legacy thread context skipped:", threadId, err);
    return undefined;
  }
}

export function readStartupContextSafe(
  memory: Pick<MarkdownStore, "getStartupContext"> | undefined,
): P.StartupContextPayload | undefined {
  if (!memory) return undefined;
  try {
    return memory.getStartupContext();
  } catch (err) {
    console.warn("[openingDocsState] read startup context skipped:", err);
    return undefined;
  }
}

export function isThreadFirstTurnSent(params: {
  thread: Pick<P.ThreadRecord, "threadId" | "status">;
  opening: {
    whoamiApplied: boolean;
    whoamiAttempted: boolean;
    agentsMdApplied: boolean;
    agentsMdAttempted: boolean;
  };
  store: Pick<TranscriptStore, "read"> & { hasFirstTurnSent?: (id: string) => boolean };
}): boolean {
  const { thread, opening, store } = params;
  if (
    thread.status === "running" ||
    thread.status === "waiting_approval" ||
    opening.whoamiApplied ||
    opening.whoamiAttempted ||
    opening.agentsMdApplied ||
    opening.agentsMdAttempted
  ) {
    return true;
  }
  if (typeof store.hasFirstTurnSent === "function") {
    try {
      return store.hasFirstTurnSent(thread.threadId);
    } catch (err) {
      console.warn("[openingDocsState] check first turn sent skipped:", thread.threadId, err);
      return false;
    }
  }
  let items: P.TranscriptItem[] = [];
  try {
    items = store.read(thread.threadId);
  } catch (err) {
    console.warn("[openingDocsState] read transcript skipped:", thread.threadId, err);
  }
  return items.some(isFirstTurnSentItem);
}

export function buildThreadContextStateView(params: {
  thread: Pick<P.ThreadRecord, "threadId" | "status">;
  meta: ConversationMeta;
  memory?: MarkdownStore;
  store: Pick<TranscriptStore, "read"> & { hasFirstTurnSent?: (id: string) => boolean };
}): P.ThreadContextState {
  const { thread, meta, memory, store } = params;
  const legacy = readLegacyThreadContextSafe(memory, thread.threadId);
  const opening = meta.getThreadOpeningDocs(thread.threadId, legacy);
  const startup = readStartupContextSafe(memory);
  const whoamiAvailable = startup ? (startup.available ?? startup.content.trim().length > 0) : false;
  const agentsMdAvailable = Boolean(startup?.agentsMd?.available && startup.agentsMd.promptBlock.trim().length > 0);
  const firstTurnSent = isThreadFirstTurnSent({ thread, opening, store });

  return {
    ...(legacy?.workflowIds ? { workflowIds: legacy.workflowIds } : {}),
    threadId: thread.threadId,
    enabled: opening.whoamiEnabled,
    applied: opening.whoamiApplied,
    whoami: {
      enabled: opening.whoamiEnabled,
      applied: opening.whoamiApplied,
      attempted: opening.whoamiAttempted,
      ...(opening.whoamiAppliedAt ? { appliedAt: opening.whoamiAppliedAt } : {}),
      available: whoamiAvailable,
    },
    agentsMd: {
      enabled: opening.agentsMdEnabled,
      applied: opening.agentsMdApplied,
      attempted: opening.agentsMdAttempted,
      ...(opening.agentsMdAppliedAt ? { appliedAt: opening.agentsMdAppliedAt } : {}),
      available: agentsMdAvailable,
    },
    firstTurnSent,
  };
}

export function resolveOpeningDocsPromptBlocks(params: {
  thread: P.ThreadRecord;
  meta: ConversationMeta;
  memory?: MarkdownStore;
}): OpeningDocsPromptResolution {
  const { thread, meta, memory } = params;
  const startup = readStartupContextSafe(memory);
  if (!startup) {
    return { blocks: [], sent: { whoami: false, agentsMd: false } };
  }
  const legacy = readLegacyThreadContextSafe(memory, thread.threadId);
  const opening = meta.getThreadOpeningDocs(thread.threadId, legacy);

  const whoamiAvailable = startup.available ?? startup.content.trim().length > 0;
  const sendWhoami =
    !opening.whoamiApplied &&
    !opening.whoamiAttempted &&
    opening.whoamiEnabled &&
    whoamiAvailable &&
    startup.promptBlock.trim().length > 0;

  const agentsMdPayload = startup.agentsMd;
  const agentsMdAvailable = Boolean(agentsMdPayload?.available && agentsMdPayload.promptBlock.trim().length > 0);
  const sendAgentsMd =
    !opening.agentsMdApplied &&
    !opening.agentsMdAttempted &&
    opening.agentsMdEnabled &&
    agentsMdAvailable;

  const blocks: string[] = [];
  if (sendWhoami) blocks.push(startup.promptBlock);
  if (sendAgentsMd && agentsMdPayload) blocks.push(agentsMdPayload.promptBlock);

  return {
    blocks,
    sent: { whoami: sendWhoami, agentsMd: sendAgentsMd },
  };
}

const turnActivityHooks = new WeakMap<object, () => void>();

export function registerOpeningDocsActivityHook(turn: object, onFirstActivity: () => void): void {
  turnActivityHooks.set(turn, onFirstActivity);
}

export function notifyOpeningDocsTurnActivity(turn: object | undefined): void {
  if (!turn) return;
  const hook = turnActivityHooks.get(turn);
  if (!hook) return;
  turnActivityHooks.delete(turn);
  hook();
}

const EXPLICIT_PRE_MODEL_HTTP_STATUSES = new Set([400, 401, 403, 404, 429]);
const EXPLICIT_PRE_MODEL_JSONRPC_CODES = new Set([-32000, -32600, -32601, -32602]);
const EXPLICIT_PRE_MODEL_CATEGORIES = new Set([
  // ErrorCategory values from src/shared/errorEnvelope.ts
  "login_expired",
  "quota_exhausted",
  "overloaded",
  "model_missing",
  "unsupported_effort",
  "unsupported_image",
  "upstream_refusal",
  // Explicit pre-model aliases
  "auth",
  "quota",
  "rate_limit",
  "model_unavailable",
  "validation",
  "invalid_request",
  "permission",
]);
const NON_PRE_MODEL_STRING_CODES = new Set([
  "process-exit",
  "process_exit",
  "timeout",
  "etimedout",
  "abort_err",
  "oversized-frame",
  "econnreset",
  "econnrefused",
  "epipe",
  "econnaborted",
  "enotfound",
  "bad_gateway",
  "gateway_timeout",
]);
const NON_PRE_MODEL_CATEGORIES = new Set(["process_exit", "timeout", "network", "local_error", "all_candidates_failed"]);

/**
 * Return true ONLY when the error matches a strict whitelist proving the prompt was
 * explicitly rejected before model execution (safe to clear `attempted` so retry re-injects).
 * JSON-RPC -32603, HTTP 5xx, transport drops, process exits, timeouts, and unknown errors
 * always return false and keep `attempted: true, applied: false`.
 */
export function isExplicitPreModelPromptRejection(error: unknown, probeCategory?: string): boolean {
  const err = error && typeof error === "object" ? (error as Record<string, unknown>) : undefined;
  const envelope =
    err?.errorEnvelope && typeof err.errorEnvelope === "object"
      ? (err.errorEnvelope as Record<string, unknown>)
      : undefined;
  const rawCode = err?.code ?? envelope?.code;
  const codeStr = typeof rawCode === "string" ? rawCode.trim().toLowerCase() : "";
  if (codeStr && NON_PRE_MODEL_STRING_CODES.has(codeStr)) {
    return false;
  }
  const effectiveCategory =
    typeof probeCategory === "string" && probeCategory.trim()
      ? probeCategory.trim().toLowerCase()
      : typeof err?.category === "string" && err.category.trim()
        ? err.category.trim().toLowerCase()
        : typeof envelope?.category === "string" && envelope.category.trim()
          ? envelope.category.trim().toLowerCase()
          : undefined;
  if (effectiveCategory && NON_PRE_MODEL_CATEGORIES.has(effectiveCategory)) {
    return false;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  if (
    /process[-_ ]?exit|epipe|broken pipe|err_stream_destroyed|socket hang up|premature close|timed?\s*out|\beof\b/i.test(
      msg,
    )
  ) {
    return false;
  }
  if (rawCode === -32603 || rawCode === -32800) {
    return false;
  }
  const status =
    typeof err?.status === "number" && Number.isFinite(err.status)
      ? err.status
      : typeof err?.statusHint === "number" && Number.isFinite(err.statusHint)
        ? err.statusHint
        : typeof err?.statusCode === "number" && Number.isFinite(err.statusCode)
          ? err.statusCode
          : typeof envelope?.status === "number" && Number.isFinite(envelope.status)
            ? envelope.status
            : undefined;
  if (status !== undefined) {
    return EXPLICIT_PRE_MODEL_HTTP_STATUSES.has(status);
  }
  if (typeof rawCode === "number" && Number.isFinite(rawCode)) {
    return EXPLICIT_PRE_MODEL_JSONRPC_CODES.has(rawCode) || EXPLICIT_PRE_MODEL_HTTP_STATUSES.has(rawCode);
  }
  return Boolean(effectiveCategory && EXPLICIT_PRE_MODEL_CATEGORIES.has(effectiveCategory));
}

export function createOpeningDocsTurnTracker(
  host: Pick<EngineHost, "getStartupContextProvider">,
  threadId: string,
  openingSent: OpeningDocsSentSet,
) {
  const hasAny = openingSent.whoami || openingSent.agentsMd;
  let attempted = false;
  let applied = false;
  const provider = () => host.getStartupContextProvider() as ExtendedStartupContextProvider | undefined;

  const markAttempted = () => {
    if (!hasAny || attempted || applied) return;
    attempted = true;
    provider()?.markOpeningDocsAttempted?.(threadId, openingSent);
  };

  const clearAttempted = () => {
    if (!hasAny || !attempted || applied) return;
    attempted = false;
    provider()?.clearOpeningDocsAttempted?.(threadId, openingSent);
  };

  const markApplied = () => {
    if (!hasAny || applied) return;
    attempted = true;
    applied = true;
    const p = provider();
    if (!p) return;
    if (typeof p.markOpeningDocsApplied === "function") {
      p.markOpeningDocsApplied(threadId, openingSent);
    } else {
      p.markApplied(threadId);
    }
  };

  const handlePromptError = (observedActivity: boolean, error: unknown, probeCategory?: string) => {
    if (!hasAny) return;
    if (observedActivity) {
      markApplied();
      return;
    }
    if (isExplicitPreModelPromptRejection(error, probeCategory)) {
      clearAttempted();
    }
  };

  return { markAttempted, clearAttempted, markApplied, handlePromptError };
}
