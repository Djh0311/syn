import type { QuotaSource } from "../../shared/protocol";

/**
 * Cross-subscription switch guidance is a backend decision. The renderer no longer carries its own
 * low-quota / healthy thresholds or switch heuristics; it only relays a guidance object the backend
 * attached to the quota payload (`crossSubscriptionGuidance` on the response or on a source).
 * When the backend sends none, there is no guidance (`null`).
 */
export interface GuidanceAccountRef {
  agent: string;
  email: string;
  locked?: boolean;
  poolRemoved?: boolean;
}

export interface AlternativeSubscriptionRecommendation {
  sourceId: string;
  name: string;
  remainingPct: number | null;
  healthyAccounts: number;
  reason: string;
}

export interface CrossSubscriptionGuidance {
  triggerSourceId: string;
  triggerSourceName: string;
  severity: "exhausted" | "low";
  lockedAccountId?: string;
  headline: string;
  detail: string;
  recommendations: AlternativeSubscriptionRecommendation[];
}

export interface CrossSubscriptionGuidanceOptions {
  now?: number;
  cacheStale?: boolean;
  error?: unknown;
  /** Guidance attached by the backend at response level (preferred over per-source guidance). */
  backendGuidance?: unknown;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function parseRecommendation(raw: unknown): AlternativeSubscriptionRecommendation | null {
  if (!isObj(raw) || !str(raw.sourceId)) return null;
  return {
    sourceId: raw.sourceId,
    name: str(raw.name) ? raw.name : raw.sourceId,
    remainingPct: typeof raw.remainingPct === "number" && Number.isFinite(raw.remainingPct) ? raw.remainingPct : null,
    healthyAccounts: typeof raw.healthyAccounts === "number" && Number.isFinite(raw.healthyAccounts) ? raw.healthyAccounts : 0,
    reason: str(raw.reason) ? raw.reason : "",
  };
}

/** Validate a backend guidance object; anything malformed is dropped rather than patched up locally. */
export function parseBackendGuidance(raw: unknown): CrossSubscriptionGuidance | null {
  if (!isObj(raw) || !str(raw.triggerSourceId) || !str(raw.headline)) return null;
  if (raw.severity !== "exhausted" && raw.severity !== "low") return null;
  const recommendations = (Array.isArray(raw.recommendations) ? raw.recommendations : [])
    .map(parseRecommendation)
    .filter((r): r is AlternativeSubscriptionRecommendation => r !== null);
  return {
    triggerSourceId: raw.triggerSourceId,
    triggerSourceName: str(raw.triggerSourceName) ? raw.triggerSourceName : raw.triggerSourceId,
    severity: raw.severity,
    ...(str(raw.lockedAccountId) ? { lockedAccountId: raw.lockedAccountId } : {}),
    headline: raw.headline,
    detail: str(raw.detail) ? raw.detail : "",
    recommendations,
  };
}

/**
 * Relay backend cross-subscription guidance. Never builds recommendations from stale/errored cache (F-059),
 * and never invents one: no backend guidance -> `null`. `accounts` stays for call-site compatibility.
 */
export function buildCrossSubscriptionGuidance(
  sources: readonly QuotaSource[],
  _accounts: readonly GuidanceAccountRef[] = [],
  options?: CrossSubscriptionGuidanceOptions,
): CrossSubscriptionGuidance | null {
  if (options?.cacheStale || options?.error) return null;
  const top = parseBackendGuidance(options?.backendGuidance);
  if (top) return top;
  for (const source of sources) {
    if (source.stale === true) continue;
    const guidance = parseBackendGuidance((source as QuotaSource & { crossSubscriptionGuidance?: unknown }).crossSubscriptionGuidance);
    if (guidance) return guidance;
  }
  return null;
}
