import { z } from "zod";

export const LENNY_POOL_SOURCES = ["cursor", "factory", "devin", "warp"] as const;
export type LennyPoolSource = (typeof LENNY_POOL_SOURCES)[number];

export const LennyProtocolKindSchema = z.enum([
  "openai-completions",
  "anthropic-messages",
  "openai-responses",
  "google-generative-ai",
]);
export type LennyProtocolKind = z.infer<typeof LennyProtocolKindSchema>;

export const LennyCooldownTierSchema = z.enum([
  "quota_exhausted",
  "transient_502",
  "protocol_error",
  "auth_invalid",
]);
export type LennyCooldownTier = z.infer<typeof LennyCooldownTierSchema>;

export const LennyChannelCooldownSchema = z.object({
  key: z.string().min(1).max(240),
  source: z.string().min(1).max(64),
  accountId: z.string().max(240).optional(),
  modelId: z.string().max(240).optional(),
  errorFingerprint: z.string().max(160).optional(),
  tier: LennyCooldownTierSchema,
  reason: z.string().max(400),
  untilAt: z.string().min(1),
  consecutiveFailures: z.number().int().nonnegative().optional(),
  probeInFlight: z.boolean().optional(),
});
export type LennyChannelCooldown = z.infer<typeof LennyChannelCooldownSchema>;

export const LennyModelSourceOfferSchema = z.object({
  source: z.string().min(1).max(64),
  available: z.boolean(),
  remainingPct: z.number().nullable().optional(),
  coolingUntil: z.string().nullable().optional(),
  paused: z.boolean().optional(),
  supports1m: z.boolean().optional(),
  supportsFast: z.boolean().optional(),
  contextLength: z.number().int().positive().nullable().optional(),
  variant1mModelId: z.string().max(240).optional(),
  variantFastModelId: z.string().max(240).optional(),
  variant1mFastModelId: z.string().max(240).optional(),
  protocol: LennyProtocolKindSchema.optional(),
});
export type LennyModelSourceOffer = z.infer<typeof LennyModelSourceOfferSchema>;

export const LennyModelMetaSchema = z.object({
  baseModelId: z.string().min(1).max(240),
  supports1m: z.boolean().optional(),
  supportsFast: z.boolean().optional(),
  supports1mFast: z.boolean().optional(),
  variant1mModelId: z.string().max(240).optional(),
  variantFastModelId: z.string().max(240).optional(),
  variant1mFastModelId: z.string().max(240).optional(),
  protocol: LennyProtocolKindSchema.optional(),
  sources: z.array(LennyModelSourceOfferSchema).optional(),
});
export type LennyModelMeta = z.infer<typeof LennyModelMetaSchema>;

export const ClearLennyCooldownRequestSchema = z.object({
  source: z.string().trim().min(1).max(64).optional(),
  accountId: z.string().trim().min(1).max(240).optional(),
  modelId: z.string().trim().min(1).max(240).optional(),
});
export type ClearLennyCooldownRequest = z.infer<typeof ClearLennyCooldownRequestSchema>;

export const ReportLennyCooldownRequestSchema = z.object({
  source: z.string().trim().min(1).max(64),
  accountId: z.string().trim().min(1).max(240).optional(),
  modelId: z.string().trim().min(1).max(240).optional(),
  errorFingerprint: z.string().trim().min(1).max(160).optional(),
  tier: LennyCooldownTierSchema,
  reason: z.string().trim().min(1).max(400),
  resetAt: z.string().trim().min(1).max(64).optional(),
  durationMs: z.number().int().positive().max(86_400_000).optional(),
});
export type ReportLennyCooldownRequest = z.infer<typeof ReportLennyCooldownRequestSchema>;

export type CandidateIneligibleReason =
  | "disabled"
  | "held"
  | "removed"
  | "paused_source"
  | "locked_other"
  | "cooldown_active"
  | "auth_invalid"
  | "quota_exhausted"
  | "negative_entitlement"
  | "missing_image_capability"
  | "context_length_insufficient"
  | "fast_tier_unsupported"
  | "api_key_isolated";

export interface CandidateAvailabilityInput {
  source: string;
  accountId?: string;
  modelId?: string;
  nowMs?: number;
  enabled?: boolean;
  held?: boolean;
  removed?: boolean;
  pausedSource?: boolean;
  lockedAccountId?: string | null;
  cooldownUntilMs?: number | null;
  probeAllowed?: boolean;
  authState?: string | null;
  accountState?: string | null;
  remainingPct?: number | null;
  quotaCollectionTimedOut?: boolean;
  negativeEntitled?: boolean;
  requiresImage?: boolean;
  supportsImage?: boolean | null;
  requiresContextLength?: number | null;
  contextLength?: number | null;
  requireVerifiedCapabilities?: boolean;
  explicitRequiredContext?: boolean;
  requiresFast?: boolean;
  supportsFast?: boolean | null;
  isApiKeyPool?: boolean;
  allowApiKeyPool?: boolean;
}

export interface CandidateEligibilityResult {
  eligible: boolean;
  reasons: CandidateIneligibleReason[];
  probeOnly?: boolean;
}

/**
 * Single Candidate Arbiter (L0 pure) shared by Gateway routing, AutoResume, and UI pickers.
 * Guarantees consistent availability/cooldown/entitlement/capability decisions everywhere:
 * - Timeout during quota collection never impersonates bad credentials (#18)
 * - Active cooldown blocks candidate unless single-probe recovery explicitly permits (#19, #20)
 * - Subscription exhaustion never silently borrows pay-per-use API Keys
 * - 200K never impersonates 1M (#09), image & context checks apply on fallback (#10)
 */
export function evaluateCandidateEligibility(input: CandidateAvailabilityInput): CandidateEligibilityResult {
  const reasons: CandidateIneligibleReason[] = [];
  const nowMs = input.nowMs ?? Date.now();
  const authState = (input.authState ?? "").toLowerCase();
  const accountState = (input.accountState ?? "").toLowerCase();

  if (input.isApiKeyPool && !input.allowApiKeyPool) reasons.push("api_key_isolated");
  if (input.enabled === false || accountState === "off") reasons.push("disabled");
  if (input.held === true) reasons.push("held");
  if (input.removed === true) reasons.push("removed");
  if (input.pausedSource === true) reasons.push("paused_source");
  if (
    input.lockedAccountId &&
    input.accountId &&
    input.lockedAccountId.toLowerCase() !== input.accountId.toLowerCase()
  ) {
    reasons.push("locked_other");
  }

  let probeOnly = false;
  const hasActiveCooldownWindow = typeof input.cooldownUntilMs === "number" && input.cooldownUntilMs > nowMs;
  const hasCooldownState = accountState === "cooldown" && input.cooldownUntilMs == null;
  if (hasActiveCooldownWindow || hasCooldownState) {
    if (input.probeAllowed) {
      probeOnly = true;
    } else {
      reasons.push("cooldown_active");
    }
  }

  const isBadAuth =
    !input.quotaCollectionTimedOut &&
    (["invalid", "expired", "revoked", "logged_out", "auth_failed", "unauthorized"].includes(authState) ||
      ["invalid_auth", "auth_expired", "reauth_required", "needslogin"].includes(accountState));
  if (isBadAuth) reasons.push("auth_invalid");

  const isExhausted =
    accountState === "exhausted" ||
    accountState === "depleted" ||
    (typeof input.remainingPct === "number" && input.remainingPct <= 0);
  if (isExhausted) reasons.push("quota_exhausted");

  if (input.negativeEntitled) reasons.push("negative_entitlement");
  if (input.requiresImage && (input.requireVerifiedCapabilities ? input.supportsImage !== true : input.supportsImage === false)) {
    reasons.push("missing_image_capability");
  }
  if (typeof input.requiresContextLength === "number" && input.requiresContextLength > 0) {
    if (typeof input.contextLength === "number" && input.contextLength > 0) {
      if (input.contextLength < input.requiresContextLength) reasons.push("context_length_insufficient");
    } else if (
      input.requireVerifiedCapabilities &&
      (input.explicitRequiredContext || input.requiresContextLength > 32_000)
    ) {
      reasons.push("context_length_insufficient");
    }
  }
  if (input.requiresFast && input.supportsFast === false) reasons.push("fast_tier_unsupported");

  return {
    eligible: reasons.length === 0,
    reasons,
    ...(probeOnly && reasons.length === 0 ? { probeOnly: true } : {}),
  };
}

export interface GatewayCooldownFact {
  cooldownUntilMs: number | null;
  probeAllowed: boolean;
  reason?: string;
}

/**
 * Resolves effective cooldown state from gateway `/api/routing` `lennyCooldowns`
 * using the same source/account/model scope rules as `LennyCircuitBreaker.matchesScope`.
 */
export function resolveGatewayCooldownFact(
  cooldowns: readonly LennyChannelCooldown[] | null | undefined,
  query: { source: string; accountId?: string | null; modelId?: string | null; nowMs?: number },
): GatewayCooldownFact {
  const nowMs = query.nowMs ?? Date.now();
  const qSource = query.source.trim().toLowerCase();
  const qAccount = query.accountId?.trim().toLowerCase() || "";
  const qModelRaw = query.modelId?.trim().toLowerCase() || "";
  const qModelBare = qModelRaw ? stripLennyPrefix(qModelRaw) : "";
  if (!qSource || !cooldowns?.length) return { cooldownUntilMs: null, probeAllowed: false };

  let maxActiveUntil: number | null = null;
  let activeEntry: LennyChannelCooldown | undefined;
  let probeEntry: LennyChannelCooldown | undefined;

  for (const entry of cooldowns) {
    if (entry.source.trim().toLowerCase() !== qSource) continue;
    const eAccount = entry.accountId?.trim().toLowerCase() || "";
    if (eAccount && (!qAccount || eAccount !== qAccount)) continue;
    const eModel = entry.modelId?.trim().toLowerCase() || "";
    if (eModel) {
      if (!qModelRaw || (eModel !== qModelRaw && stripLennyPrefix(eModel) !== qModelBare)) continue;
    }
    const untilMs = Date.parse(entry.untilAt);
    if (Number.isFinite(untilMs) && untilMs > nowMs) {
      if (maxActiveUntil === null || untilMs > maxActiveUntil) {
        maxActiveUntil = untilMs;
        activeEntry = entry;
      }
    } else if (entry.probeInFlight) {
      probeEntry = probeEntry ?? entry;
    }
  }

  if (maxActiveUntil !== null && activeEntry) {
    return { cooldownUntilMs: maxActiveUntil, probeAllowed: false, reason: activeEntry.reason };
  }
  if (probeEntry) {
    return { cooldownUntilMs: nowMs + 15_000, probeAllowed: false, reason: probeEntry.reason };
  }
  return { cooldownUntilMs: null, probeAllowed: false };
}

/**
 * Checks whether 1M context + Fast tier can be combined on a model without faking a 200K model as 1M (#09, #16).
 */
export function canCombine1mAndFast(meta?: LennyModelMeta | null): boolean {
  if (!meta) return false;
  if (meta.supports1mFast === false) return false;
  if (meta.supports1mFast === true || Boolean(meta.variant1mFastModelId)) return true;
  return Boolean(
    meta.sources?.some(
      (s) =>
        s.available &&
        !s.paused &&
        Boolean(s.supports1m) &&
        Boolean(s.supportsFast) &&
        (Boolean(s.variant1mFastModelId) ||
          (typeof s.contextLength === "number" && s.contextLength >= 900_000)),
    ),
  );
}

const LENNY_PREFIX_RE = /^lenny(?::model)?\//i;

export function stripLennyPrefix(id: string): string {
  return id.trim().replace(LENNY_PREFIX_RE, "");
}

function collectLennyCandidateIds(model: { modelId: string; lennyMeta?: LennyModelMeta }): string[] {
  const meta = model.lennyMeta;
  const ids = [model.modelId];
  if (meta) {
    ids.push(
      meta.baseModelId,
      ...(meta.variant1mModelId ? [meta.variant1mModelId] : []),
      ...(meta.variantFastModelId ? [meta.variantFastModelId] : []),
      ...(meta.variant1mFastModelId ? [meta.variant1mFastModelId] : []),
      ...(meta.sources ?? []).flatMap((s) => [
        ...(s.variant1mModelId ? [s.variant1mModelId] : []),
        ...(s.variantFastModelId ? [s.variantFastModelId] : []),
        ...(s.variant1mFastModelId ? [s.variant1mFastModelId] : []),
      ]),
    );
  }
  return ids;
}

export function resolveLennyCanonicalModelId(
  model: { modelId: string; lennyMeta?: LennyModelMeta },
  candidateModelId: string,
): string | null {
  const rawCand = candidateModelId.trim();
  if (!rawCand) return null;
  const candLower = rawCand.toLowerCase();
  const candBareLower = stripLennyPrefix(rawCand).toLowerCase();
  const isLennyModel = Boolean(model.lennyMeta) || LENNY_PREFIX_RE.test(model.modelId.trim());

  for (const target of collectLennyCandidateIds(model)) {
    const trimmed = target.trim();
    if (!trimmed) continue;
    const targetLower = trimmed.toLowerCase();
    if (targetLower === candLower || (isLennyModel && stripLennyPrefix(trimmed).toLowerCase() === candBareLower)) {
      return isLennyModel ? `lenny/${stripLennyPrefix(trimmed)}` : trimmed;
    }
  }
  return null;
}

export function matchesLennyModelOrVariant(
  model: { modelId: string; lennyMeta?: LennyModelMeta },
  candidateModelId: string,
): boolean {
  return resolveLennyCanonicalModelId(model, candidateModelId) !== null;
}
