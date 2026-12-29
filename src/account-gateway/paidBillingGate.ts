import { getUnifiedConfigCacheStamp, readCommittedUnifiedConfig } from "../infra/config/unifiedConfigStore";
import {
  resolveBillingPolicyHotConfig, resolvePureLaborDefaultsHotConfig,
  type ResolvedBillingPolicyHotConfig, type ResolvedPureLaborDefaultsHotConfig, type UnifiedConfigDomains,
} from "../shared/contracts/unifiedConfig";
import type { IncomingMessage } from "node:http";
import { API_KEY_PAID_CONSENT_REQUIRED, type ApiKeyProviderPublic } from "../shared/contracts/apiKeyProviders";
import {
  MANUAL_SELECTED_TARGET_HEADER, evaluateCandidateBillingPolicy, isEligibleAutoPureLaborModel, isEligibleAutoPureLaborProvider,
  isBlockedWelfareHost, isFakeFreeSuperBalanceProvider, isKnownMeteredCommercialHost, isLoopbackBillingHost,
  normalizeManualSelectedTarget, serializeManualApiKeySelectionHeader,
  type CandidateBillingMode, type CandidateBillingPolicyInput, type CandidateBillingPolicyResult,
  type CandidateExecutionMode, type EvaluateCandidateBillingPolicyOpts, type ManualSelectedApiKeyTarget,
} from "../shared/contracts/paidBillingPolicy";
import { httpErr } from "./apiKeyProviderProxyHelpers";

export {
  MANUAL_SELECTED_TARGET_HEADER, evaluateCandidateBillingPolicy, isEligibleAutoPureLaborModel, isEligibleAutoPureLaborProvider,
  isBlockedWelfareHost, isFakeFreeSuperBalanceProvider, isKnownMeteredCommercialHost, isLoopbackBillingHost, serializeManualApiKeySelectionHeader,
  type CandidateBillingMode, type CandidateBillingPolicyInput, type CandidateBillingPolicyResult,
  type CandidateExecutionMode, type EvaluateCandidateBillingPolicyOpts, type ManualSelectedApiKeyTarget,
};

function gatewayDefaults(domains?: UnifiedConfigDomains) {
  return {
    billing: resolveBillingPolicyHotConfig(domains?.permissions),
    labor: resolvePureLaborDefaultsHotConfig(domains?.["roles-and-preferences"]),
  };
}

const safeDefaults = gatewayDefaults();
let cached: { dataDir: string; stamp: string; value: ReturnType<typeof gatewayDefaults> } | undefined;

function readGatewayDefaults(dataDir?: string) {
  if (!dataDir) return safeDefaults;
  try {
    const stamp = getUnifiedConfigCacheStamp(dataDir);
    if (cached?.dataDir === dataDir && cached.stamp === stamp) return cached.value;
    const value = gatewayDefaults(readCommittedUnifiedConfig(dataDir).domains);
    cached = { dataDir, stamp, value };
    return value;
  } catch {
    return safeDefaults;
  }
}

export function readGatewayBillingPolicy(dataDir?: string): ResolvedBillingPolicyHotConfig {
  return readGatewayDefaults(dataDir).billing;
}

export function readGatewayPureLaborDefaults(dataDir?: string): ResolvedPureLaborDefaultsHotConfig {
  return readGatewayDefaults(dataDir).labor;
}

function hasTruthyHeaderFlag(headers: Record<string, string | string[] | undefined> | undefined, name: string): boolean {
  if (!headers) return false;
  const lower = name.toLowerCase();
  for (const [key, raw] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const values = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];
    if (values.some((v) => { const c = v.trim().toLowerCase(); return c === "1" || c === "true"; })) return true;
  }
  return false;
}

export function parseManualApiKeySelectionHeader(
  req?: IncomingMessage | { headers?: Record<string, string | string[] | undefined> },
): ManualSelectedApiKeyTarget | undefined {
  const headers = req?.headers;
  if (!headers || !hasDesktopOwnerConfirmHeader(headers)) return undefined;
  let rawValue: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== MANUAL_SELECTED_TARGET_HEADER) continue;
    if (Array.isArray(value)) {
      if (value.length !== 1) return undefined;
      rawValue = value[0];
    } else if (typeof value === "string") {
      if (rawValue !== undefined) return undefined;
      rawValue = value;
    }
  }
  const trimmed = rawValue?.trim();
  if (!trimmed || trimmed.length > 1024) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    if (typeof parsed.providerId !== "string" || typeof parsed.upstreamModelId !== "string") return undefined;
    if (typeof parsed.keyId !== "string" || !parsed.keyId.trim()) return undefined;
    return normalizeManualSelectedTarget({
      providerId: parsed.providerId,
      upstreamModelId: parsed.upstreamModelId,
      keyId: parsed.keyId,
    }) ?? undefined;
  } catch {
    return undefined;
  }
}

export const hasTrustedExplicitPaidConsentHeader = (_req: IncomingMessage): boolean => false;

export const hasDesktopOwnerConfirmHeader = (headers?: Record<string, string | string[] | undefined>): boolean =>
  Boolean(headers && !hasTruthyHeaderFlag(headers, "x-syn-internal-capability") && hasTruthyHeaderFlag(headers, "x-syn-desktop-ui"));

function urlOriginOrNull(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try { return new URL(raw.trim()).origin.toLowerCase(); } catch { return null; }
}

export function bodyExpandsPaidConsent(
  existingProviders: readonly Pick<ApiKeyProviderPublic, "providerId" | "baseUrl" | "allowPaid" | "models">[],
  body: Record<string, unknown>,
  targetProviderId?: string,
): boolean {
  const wantsProviderPaid = body.allowPaid === true;
  const paidModelIds = (Array.isArray(body.models) ? body.models : [])
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === "object" && (m as Record<string, unknown>).allowPaid === true))
    .map((m) => String(m.id ?? "").trim().toLowerCase())
    .filter(Boolean);
  if (!wantsProviderPaid && paidModelIds.length === 0) return false;
  const lookupId = (targetProviderId ?? (typeof body.providerId === "string" ? body.providerId : "")).trim().toLowerCase();
  const existing = lookupId ? existingProviders.find((p) => p.providerId === lookupId) : undefined;
  if (!existing) return true;
  const prevOrigin = urlOriginOrNull(existing.baseUrl);
  const nextOrigin = urlOriginOrNull(body.baseUrl);
  if (prevOrigin && nextOrigin && prevOrigin !== nextOrigin) return true;
  if (wantsProviderPaid && existing.allowPaid !== true) return true;
  if (paidModelIds.length > 0) {
    const existingPaid = new Set(existing.models.filter((m) => m.allowPaid === true).map((m) => m.id.trim().toLowerCase()));
    if (paidModelIds.some((id) => !existingPaid.has(id))) return true;
  }
  return false;
}

export function assertGatewayPaidMutationAuthorized(
  headers: Record<string, string | string[] | undefined> | undefined,
  actionLabel: string,
): void {
  if (!hasDesktopOwnerConfirmHeader(headers)) {
    throw httpErr(`${actionLabel}仅限本人在桌面端确认`, 403, API_KEY_PAID_CONSENT_REQUIRED);
  }
}

export function assertCandidatePaidAllowed(
  input: CandidateBillingPolicyInput,
  opts?: EvaluateCandidateBillingPolicyOpts,
): CandidateBillingPolicyResult {
  const decision = evaluateCandidateBillingPolicy(input, opts);
  if (!decision.allowed) {
    if (!decision.requiresPaidConsent) throw httpErr(decision.reason, 403, "blocked_host");
    const kindLabel = decision.billingMode === "unknown" ? "未知单价自动路由" : "按量付费";
    throw httpErr(
      `已拦截未授权的${kindLabel}请求：渠道「${input.provider.displayName}」模型「${input.upstreamModelId}」（${decision.reason}）。如确需自动路由调用，请在渠道或模型配置中显式开启 allowPaid`,
      403,
      API_KEY_PAID_CONSENT_REQUIRED,
    );
  }
  return decision;
}
