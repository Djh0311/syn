import {
  APIKEY_PROVIDER_ID_RE,
  isApiKeyModelEnabled,
  PURE_LABOR_POOL_PROVIDER_ID,
  type ApiKeyProviderModel,
  type ApiKeyProviderPublic,
} from "./apiKeyProviders";

export const MANUAL_SELECTED_TARGET_HEADER = "x-syn-manual-target" as const;

export type CandidateBillingMode = "free" | "metered" | "unknown";
export type CandidateExecutionMode = "manual_selected" | "auto_routed";

export interface ManualSelectedApiKeyTarget {
  providerId: string;
  upstreamModelId: string;
  keyId?: string;
}

export interface CandidateBillingPolicyInput {
  provider: Pick<ApiKeyProviderPublic, "providerId" | "displayName" | "baseUrl" | "group" | "allowPaid" | "models"> & {
    hasApiKey?: boolean;
    defaultHeaders?: ApiKeyProviderPublic["defaultHeaders"];
    keys?: ApiKeyProviderPublic["keys"];
    keyCount?: number;
  };
  upstreamModelId: string;
  model?: ApiKeyProviderModel;
  apiKey?: string;
  keyId?: string;
  explicitPaidConsent?: boolean;
  manualSelectedTarget?: ManualSelectedApiKeyTarget;
  isFallbackCandidate?: boolean;
  isAutoRouted?: boolean;
}

export interface EvaluateCandidateBillingPolicyOpts {
  explicitPaidConsent?: boolean;
  manualSelectedTarget?: ManualSelectedApiKeyTarget;
  isFallbackCandidate?: boolean;
  isAutoRouted?: boolean;
}

export interface CandidateBillingPolicyResult {
  billingMode: CandidateBillingMode;
  executionMode: CandidateExecutionMode;
  allowed: boolean;
  requiresPaidConsent: boolean;
  hasPaidConsent: boolean;
  reason: string;
  host?: string;
  providerId: string;
  upstreamModelId: string;
  keyId?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const FAKE_FREE_SUPER_BALANCE_RE = /\bsuper[-_ ]?balance\b/i;
const AUTH_HEADER_NAME_RE =
  /(?:^|[-_])(?:auth|authorization|api[-_]?key|apikey|token|secret|cookie|session|credential|access[-_]?key|private[-_]?key|pass(?:word|wd)?)(?:$|[-_])|^x-key$/i;
const AUTH_HEADER_VALUE_RE =
  /^(?:Bearer\s+|Basic\s+|sk-(?:proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{12,}\.)/i;
const KNOWN_METERED_HOSTS: readonly string[] = [
  "openrouter.ai", "api.openai.com", "openai.com", "api.anthropic.com", "anthropic.com",
  "api.deepseek.com", "deepseek.com", "generativelanguage.googleapis.com", "api.x.ai",
  "api.groq.com", "api.together.xyz", "api.fireworks.ai", "api.mistral.ai", "api.cohere.com",
  "api.perplexity.ai", "api.siliconflow.cn", "dashscope.aliyuncs.com", "ark.cn-beijing.volces.com",
  "api.moonshot.cn", "api.minimax.chat", "open.bigmodel.cn", "api.stepfun.com", "api.aimlapi.com",
];

function parseNumericPrice(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseBaseUrlHostAndPort(baseUrl: string): { host?: string; port?: string } {
  try {
    const parsed = new URL(baseUrl.trim());
    return { host: parsed.hostname.toLowerCase(), port: parsed.port || undefined };
  } catch {
    return {};
  }
}

export const isLoopbackBillingHost = (host: string | undefined): boolean =>
  Boolean(host && LOOPBACK_HOSTS.has(host));

export const isKnownMeteredCommercialHost = (host: string | undefined): boolean =>
  Boolean(host && KNOWN_METERED_HOSTS.some((d) => host === d || host.endsWith("." + d)));

export function hasAuthLikeDefaultHeaders(defaultHeaders?: Readonly<Record<string, string>> | null): boolean {
  if (!defaultHeaders) return false;
  for (const [k, v] of Object.entries(defaultHeaders)) {
    const name = k.trim();
    const val = typeof v === "string" ? v.trim() : "";
    if (name && val && (AUTH_HEADER_NAME_RE.test(name) || AUTH_HEADER_VALUE_RE.test(val))) return true;
  }
  return false;
}

export function isFakeFreeSuperBalanceProvider(
  provider: Pick<ApiKeyProviderPublic, "skipReason" | "baseUrl" | "displayName">,
): boolean {
  return provider.skipReason === "fake_free_super_balance" || FAKE_FREE_SUPER_BALANCE_RE.test(`${provider.displayName} ${provider.baseUrl}`);
}

export function isEligibleAutoPureLaborProvider(provider: ApiKeyProviderPublic): boolean {
  if (
    provider.group !== "pure_labor" || !provider.enabled || provider.autoRotate !== true ||
    isFakeFreeSuperBalanceProvider(provider) || provider.skipReason === "manual_disabled"
  ) return false;
  if (provider.keys?.length && !provider.keys.some((k) => k.enabled && !k.skipReason)) return false;
  return provider.models.some((model) =>
    isApiKeyModelEnabled(model) &&
    evaluateCandidateBillingPolicy({ provider, upstreamModelId: model.id, model, isAutoRouted: true }).allowed,
  );
}

const isOpenRouterHost = (host: string | undefined): boolean =>
  Boolean(host && (host === "openrouter.ai" || host.endsWith(".openrouter.ai")));

function findMatchedModel(
  provider: CandidateBillingPolicyInput["provider"],
  upstreamModelId: string,
  explicitModel?: ApiKeyProviderModel,
): ApiKeyProviderModel | undefined {
  if (explicitModel) return explicitModel;
  const wanted = upstreamModelId.trim();
  if (!wanted || !provider.models?.length) return undefined;
  return provider.models.find((m) => m.id === wanted) ??
    provider.models.find((m) => m.id.toLowerCase() === wanted.toLowerCase());
}

export function normalizeManualSelectedTarget(
  raw: ManualSelectedApiKeyTarget | null | undefined,
): ManualSelectedApiKeyTarget | null {
  if (!raw || typeof raw !== "object") return null;
  const providerId = typeof raw.providerId === "string" ? raw.providerId.trim().toLowerCase() : "";
  const upstreamModelId = typeof raw.upstreamModelId === "string" ? raw.upstreamModelId.trim() : "";
  const keyId = typeof raw.keyId === "string" && raw.keyId.trim() ? raw.keyId.trim() : "";
  if (!providerId || !upstreamModelId || !keyId || providerId === PURE_LABOR_POOL_PROVIDER_ID) return null;
  if (!APIKEY_PROVIDER_ID_RE.test(providerId)) return null;
  if (/[\r\n\0]/.test(upstreamModelId) || /[\r\n\0]/.test(keyId)) return null;
  return { providerId, upstreamModelId, keyId };
}

export function serializeManualApiKeySelectionHeader(target: ManualSelectedApiKeyTarget): string {
  const normalized = normalizeManualSelectedTarget(target);
  if (!normalized) return "";
  return JSON.stringify(normalized).replace(/[^\x20-\x7e]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function matchesManualSelectedTarget(params: {
  manualSelectedTarget?: ManualSelectedApiKeyTarget | null;
  providerId: string;
  upstreamModelId: string;
  keyId?: string;
  providerKeyCount?: number;
  hasKey?: boolean;
  isFallbackCandidate: boolean;
  isAutoRouted: boolean;
}): boolean {
  if (params.isFallbackCandidate || params.isAutoRouted) return false;
  const target = normalizeManualSelectedTarget(params.manualSelectedTarget);
  if (!target) return false;
  const candProviderId = params.providerId.trim().toLowerCase();
  if (!candProviderId || candProviderId === PURE_LABOR_POOL_PROVIDER_ID || target.providerId !== candProviderId) return false;
  const candModelId = params.upstreamModelId.trim().toLowerCase();
  if (!candModelId || target.upstreamModelId.toLowerCase() !== candModelId) return false;
  if (target.keyId !== undefined) {
    const candKeyId = params.keyId?.trim();
    const isSingleSyntheticDefaultMatch =
      target.keyId === "default" && candKeyId === "key-1" && params.providerKeyCount === 1;
    const isKeylessMatch = target.keyId === "keyless" && !params.hasKey && (!candKeyId || candKeyId === "keyless");
    if (target.keyId !== candKeyId && !isSingleSyntheticDefaultMatch && !isKeylessMatch) return false;
  }
  return true;
}

export function evaluateCandidateBillingPolicy(
  input: CandidateBillingPolicyInput,
  opts?: EvaluateCandidateBillingPolicyOpts,
): CandidateBillingPolicyResult {
  const model = findMatchedModel(input.provider, input.upstreamModelId, input.model);
  const { host, port } = parseBaseUrlHostAndPort(input.provider.baseUrl);
  const identity = {
    providerId: input.provider.providerId,
    upstreamModelId: input.upstreamModelId,
    ...(input.keyId ? { keyId: input.keyId } : {}),
  };
  const hasPaidConsent =
    opts?.explicitPaidConsent === true || input.explicitPaidConsent === true ||
    model?.allowPaid === true || input.provider.allowPaid === true;

  const promptPrice = parseNumericPrice(model?.pricing?.prompt);
  const completionPrice = parseNumericPrice(model?.pricing?.completion);
  const hasPositivePricing =
    (promptPrice !== null && promptPrice > 0) ||
    (completionPrice !== null && completionPrice > 0) ||
    model?.pricing?.isFree === false;
  const hasVerifiedZeroPricing = !hasPositivePricing && promptPrice === 0 && completionPrice === 0;
  const hasOfficialFreeIdSuffix = /:free$/i.test(input.upstreamModelId.trim());
  const hasExplicitApiKey = typeof input.apiKey === "string" && input.apiKey.trim().length > 0;
  const hasKey =
    hasExplicitApiKey ||
    hasAuthLikeDefaultHeaders(input.provider.defaultHeaders) ||
    (input.apiKey === undefined && input.keyId !== "keyless" && input.provider.hasApiKey === true);
  // Only genuinely keyless loopback endpoints are auto-free; authenticated local proxies (even on 11434) remain unknown.
  const isVerifiedLocalFree = isLoopbackBillingHost(host) && !hasKey;

  let billingMode: CandidateBillingMode;
  let billingReason: string;
  if (hasPositivePricing) {
    billingMode = "metered";
    billingReason = "模型定价大于 0，属于按量付费模型";
  } else if (isVerifiedLocalFree) {
    billingMode = "free";
    billingReason = "本机无密钥免费推理端点";
  } else if (isKnownMeteredCommercialHost(host)) {
    if ((isOpenRouterHost(host) && hasOfficialFreeIdSuffix) || hasVerifiedZeroPricing) {
      billingMode = "free";
      billingReason = "已知商业平台上的已核实免费模型";
    } else {
      billingMode = "metered";
      billingReason = `目标主机 ${host} 属于按量付费商业 API，且模型 ${input.upstreamModelId} 未核实为免费`;
    }
  } else if (hasVerifiedZeroPricing) {
    billingMode = "free";
    billingReason = "模型已核实为免费";
  } else if (isLoopbackBillingHost(host)) {
    billingMode = "unknown";
    billingReason = `本机代理地址 ${host}${port ? `:${port}` : ""} 附带密钥或认证头且单价未知，未核实为免费`;
  } else {
    billingMode = "unknown";
    billingReason = `渠道 ${host ?? input.provider.providerId} 模型 ${input.upstreamModelId} 单价未知，未核实为免费`;
  }

  const manualSelectedTarget = opts?.manualSelectedTarget ?? input.manualSelectedTarget;
  const isFallbackCandidate = opts?.isFallbackCandidate === true || input.isFallbackCandidate === true;
  const isAutoRouted = opts?.isAutoRouted === true || input.isAutoRouted === true;
  const providerKeyCount = input.provider.keys?.length ?? input.provider.keyCount;

  if (matchesManualSelectedTarget({
    manualSelectedTarget, providerId: input.provider.providerId, upstreamModelId: input.upstreamModelId,
    keyId: input.keyId, providerKeyCount, hasKey, isFallbackCandidate, isAutoRouted,
  })) {
    return {
      ...identity, billingMode, executionMode: "manual_selected", allowed: true, requiresPaidConsent: false,
      hasPaidConsent, reason: `本人明确手选目标 ${identity.providerId}/${identity.upstreamModelId}（底层计费：${billingMode}）`, host,
    };
  }
  if (billingMode === "free") {
    return { ...identity, billingMode: "free", executionMode: "auto_routed", allowed: true, requiresPaidConsent: false, hasPaidConsent, reason: billingReason, host };
  }
  return { ...identity, billingMode, executionMode: "auto_routed", allowed: hasPaidConsent, requiresPaidConsent: true, hasPaidConsent, reason: billingReason, host };
}
