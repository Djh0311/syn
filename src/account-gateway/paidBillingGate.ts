import path from "node:path";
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

function freezeBillingPolicy(billing: ResolvedBillingPolicyHotConfig): ResolvedBillingPolicyHotConfig {
  Object.freeze(billing.knownMeteredHosts);
  Object.freeze(billing.extraMeteredHosts);
  Object.freeze(billing.trustedFreeWelfareHosts);
  Object.freeze(billing.blockedWelfareHosts);
  Object.freeze(billing.fakeFreePatterns);
  return Object.freeze(billing);
}

function freezePureLaborDefaults(labor: ResolvedPureLaborDefaultsHotConfig): ResolvedPureLaborDefaultsHotConfig {
  for (const item of labor.modelOrder) Object.freeze(item);
  Object.freeze(labor.modelOrder);
  Object.freeze(labor.primaryModel);
  for (const tier of labor.ownSubscriptionFallbacks) Object.freeze(tier);
  Object.freeze(labor.ownSubscriptionFallbacks);
  return Object.freeze(labor);
}

function gatewayDefaults(domains?: UnifiedConfigDomains) {
  return Object.freeze({
    billing: freezeBillingPolicy(resolveBillingPolicyHotConfig(domains?.permissions)),
    labor: freezePureLaborDefaults(resolvePureLaborDefaultsHotConfig(domains?.["roles-and-preferences"])),
  });
}

type GatewayDefaults = ReturnType<typeof gatewayDefaults>;
const safeDefaults: GatewayDefaults = gatewayDefaults();
const conservativeFallbackDefaults: GatewayDefaults = Object.freeze({
  billing: freezeBillingPolicy({ ...resolveBillingPolicyHotConfig(), allowUnpricedPureLaborAuto: false }),
  labor: freezePureLaborDefaults(resolvePureLaborDefaultsHotConfig()),
});
const MAX_CACHED_DATA_DIRS = 32;
const cacheByDataDir = new Map<string, { stamp: string; value: GatewayDefaults }>();

function rememberGatewayDefaults(key: string, stamp: string, value: GatewayDefaults) {
  if (cacheByDataDir.has(key)) cacheByDataDir.delete(key);
  cacheByDataDir.set(key, { stamp, value });
  while (cacheByDataDir.size > MAX_CACHED_DATA_DIRS) {
    const oldest = cacheByDataDir.keys().next().value;
    if (oldest !== undefined) cacheByDataDir.delete(oldest);
  }
}

function readGatewayDefaults(dataDir?: string): GatewayDefaults {
  if (!dataDir) return safeDefaults;
  const key = path.resolve(dataDir);
  try {
    const stamp = getUnifiedConfigCacheStamp(dataDir);
    const prev = cacheByDataDir.get(key);
    if (prev && prev.stamp === stamp) return prev.value;
    const value = gatewayDefaults(readCommittedUnifiedConfig(dataDir).domains);
    rememberGatewayDefaults(key, stamp, value);
    return value;
  } catch (err) {
    const prev = cacheByDataDir.get(key);
    if (prev) {
      console.warn(
        "[paidBillingGate] 读取统一配置失败，沿用上次成功缓存:",
        err instanceof Error ? err.message : String(err),
      );
      return prev.value;
    }
    console.warn(
      "[paidBillingGate] 首次读取统一配置失败且无历史缓存，回落保守默认（allowUnpricedPureLaborAuto=false）:",
      err instanceof Error ? err.message : String(err),
    );
    return conservativeFallbackDefaults;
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
