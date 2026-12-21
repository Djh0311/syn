import type { ThreadContextUsageState, ThreadRecord } from "../../shared/protocol";
import { normalizeBaseModelId } from "../../shared/modelIdentity";
import { now } from "../db";
import type { EngineHost } from "./types";

export type ContextUsageInvalidateReason = "model_switched" | "compacted" | "reconnected";

const KNOWN_CONTEXT_WINDOW_PATTERNS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\bgemini(?:[-_.\s]|$)/i, 1_000_000],
  [/\b(?:claude|opus|sonnet|haiku)(?:[-_.\s]|$)/i, 200_000],
  [/\bgpt-5(?:[-_.\s]|$)/i, 400_000],
  [/\bgpt-4\.1(?:[-_.\s]|$)/i, 1_000_000],
  [/\bgpt-4o(?:[-_.\s]|$)/i, 128_000],
  [/\bo[134](?:[-_.\s]|$)/i, 200_000],
  [/\bdeepseek(?:[-_.\s]|$)/i, 128_000],
  [/\bqwen(?:[-_.\s]|$)/i, 128_000],
];

function normalizeCount(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function normalizeModelId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function baseModelId(value: string | null | undefined): string | null {
  return normalizeBaseModelId(value) || null;
}

function tryReadThread(host: EngineHost, threadId: string): ThreadRecord | undefined {
  try {
    return host.db.thread(threadId);
  } catch (err) {
    if ((err as { status?: number })?.status !== 404) {
      console.warn("[contextUsageState] thread lookup failed:", threadId, err);
    }
    return undefined;
  }
}

export function inferKnownModelContextWindow(
  host: EngineHost,
  thread: Pick<ThreadRecord, "entryId" | "modelId">,
  modelId?: string | null,
): number | null {
  const effectiveModel = normalizeModelId(modelId) ?? normalizeModelId(thread.modelId);
  if (!effectiveModel) return null;
  const effectiveBaseModel = baseModelId(effectiveModel);
  try {
    const entry = host.lookup?.(thread.entryId);
    const matched = entry?.models?.find(
      (m) => [m.modelId, m.familyId].some((id) => baseModelId(id) === effectiveBaseModel),
    );
    if (typeof matched?.contextWindow === "number" && Number.isFinite(matched.contextWindow) && matched.contextWindow > 0) {
      return Math.floor(matched.contextWindow);
    }
  } catch (err) {
    console.warn("[contextUsageState] entry model lookup failed:", thread.entryId, err);
  }
  for (const [pattern, windowSize] of KNOWN_CONTEXT_WINDOW_PATTERNS) {
    if (pattern.test(effectiveModel)) return windowSize;
  }
  return null;
}

export function buildMeasuredContextUsage(input: {
  used: number | null | undefined;
  size: number | null | undefined;
  modelId?: string | null;
  inferredWindow?: number | null;
  updatedAt?: string;
}): ThreadContextUsageState | null {
  const used = normalizeCount(input.used);
  const reportedSize = normalizeCount(input.size);
  // Size-only reports (used === null) never constitute a measured usage reading and must not
  // overwrite an active awaiting_update state (e.g., right after compact_boundary).
  if (used === null) return null;
  const modelId = normalizeModelId(input.modelId);
  const updatedAt = input.updatedAt ?? now();
  if (used !== null && reportedSize === null) {
    const estimatedSize = normalizeCount(input.inferredWindow);
    if (estimatedSize !== null && estimatedSize > 0) {
      return {
        status: "estimated",
        used,
        size: estimatedSize,
        modelId,
        updatedAt,
      };
    }
  }
  return {
    status: "measured",
    used,
    size: reportedSize,
    modelId,
    updatedAt,
  };
}

/**
 * Record real model-reported context usage (preferring `measured`; marking `estimated` only when
 * `used` is reported without `size` and a known model context window can be inferred).
 */
export function recordMeasuredContextUsage(
  host: EngineHost,
  threadId: string,
  input: { used: number | null | undefined; size: number | null | undefined; modelId?: string | null },
): ThreadContextUsageState | null {
  const thread = tryReadThread(host, threadId);
  if (!thread) return null;
  const effectiveModelId =
    normalizeModelId(input.modelId) ??
    normalizeModelId(host.sessions?.get?.(threadId)?.model) ??
    normalizeModelId(thread.modelId);
  const used = normalizeCount(input.used);
  const reportedSize = normalizeCount(input.size);
  const inferredWindow =
    used !== null && reportedSize === null
      ? inferKnownModelContextWindow(host, thread, effectiveModelId)
      : null;
  const contextUsage = buildMeasuredContextUsage({
    used,
    size: reportedSize,
    modelId: effectiveModelId,
    inferredWindow,
  });

  if (contextUsage && host.meta?.runtime) {
    const runtime = host.meta.runtime(threadId, { contextUsage });
    host.bus?.emit?.({ type: "thread-runtime-updated", threadId, runtime });
  }
  const usageUsed = used;
  const usageSize = reportedSize;
  host.update(threadId, { usageUsed, usageSize });
  host.bus?.emit?.({ type: "usage-update", threadId, usageUsed, usageSize });
  return contextUsage;
}

/**
 * Invalidate stale context usage after model switch, compaction, or session reconnect/rebuild,
 * clearing persisted usage numbers until a fresh model report arrives.
 */
export function invalidateContextUsage(
  host: EngineHost,
  threadId: string,
  reason: ContextUsageInvalidateReason,
  nextModelId?: string | null,
): ThreadContextUsageState | undefined {
  const thread = tryReadThread(host, threadId);
  if (!thread) return undefined;
  const effectiveModelId =
    nextModelId !== undefined
      ? normalizeModelId(nextModelId)
      : (normalizeModelId(host.sessions?.get?.(threadId)?.model) ?? normalizeModelId(thread.modelId));
  const contextUsage: ThreadContextUsageState = {
    status: "awaiting_update",
    used: null,
    size: null,
    modelId: effectiveModelId,
    reason,
    updatedAt: now(),
  };
  if (host.meta?.runtime) {
    const runtime = host.meta.runtime(threadId, { contextUsage });
    host.bus?.emit?.({ type: "thread-runtime-updated", threadId, runtime });
  }
  host.update(threadId, { usageUsed: null, usageSize: null });
  host.bus?.emit?.({ type: "usage-update", threadId, usageUsed: null, usageSize: null });
  return contextUsage;
}
