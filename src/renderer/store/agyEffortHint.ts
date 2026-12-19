import { normalizeEffortLevel, parseModelIdentity } from "../../shared/modelIdentity";

const AGY_ENTRY_IDS = new Set(["agy", "antigravity"]);

export function isAgyEntryId(entryId?: string | null): boolean {
  return Boolean(entryId && AGY_ENTRY_IDS.has(entryId.trim().toLowerCase()));
}

/** Extracts normalized effort level by delegating exclusively to L0 modelIdentity (F-038). */
export function extractEffortLevel(modelOrEffort?: string | null): string | undefined {
  if (!modelOrEffort) return undefined;
  const trimmed = modelOrEffort.trim();
  if (!trimmed) return undefined;
  const direct = normalizeEffortLevel(trimmed);
  if (direct) return direct;
  return parseModelIdentity(trimmed).effort;
}

export function isEffortConfigOptionId(id?: string, category?: string): boolean {
  return (
    category === "thought_level" ||
    category === "reasoning_effort" ||
    id === "thought_level" ||
    id === "reasoning_effort" ||
    id === "effort"
  );
}

/**
 * 5a-4: Returns true ONLY when switching AGY thinking effort mid-session (an active session or prior turns exist)
 * to a genuinely different effort level — triggers a lightweight non-blocking toast (NEVER a confirm dialog).
 */
export function shouldWarnAgyEffortCacheLoss(params: {
  entryId?: string | null;
  hasActiveSession: boolean;
  prevEffort?: string | null;
  nextEffort?: string | null;
}): boolean {
  if (!isAgyEntryId(params.entryId)) return false;
  if (!params.hasActiveSession) return false;
  const prev = extractEffortLevel(params.prevEffort);
  const next = extractEffortLevel(params.nextEffort);
  if (!next) return false;
  if (!prev) return false;
  return prev !== next;
}

export const AGY_EFFORT_CACHE_LOSS_TOAST = {
  id: "agy-effort-cache-loss",
  title: "切换 AGY 思考档会丢失提示词缓存",
  description: "已直接切换，下一轮将按新思考档重新计算缓存",
} as const;
