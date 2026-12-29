import {
  normalizeBillingHost, resolveBillingPolicyHotConfig,
  type BillingPolicyHotConfigInput, type ResolvedBillingPolicyHotConfig,
} from "./unifiedConfig";
import {
  APIKEY_PROVIDER_ID_RE,
  isApiKeyModelEnabled,
  PURE_LABOR_POOL_PROVIDER_ID,
  type ApiKeyProviderModel,
  type ApiKeyProviderPublic,
} from "./apiKeyProviders";

export type BillingPolicy = BillingPolicyHotConfigInput | ResolvedBillingPolicyHotConfig;
const defaults = resolveBillingPolicyHotConfig();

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
    skipReason?: ApiKeyProviderPublic["skipReason"];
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
  billingPolicy?: BillingPolicy;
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

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0", "::", "[::]"]);
const PRIVATE_NETWORK_HOSTS = new Set(["host.docker.internal"]);
const AUTH_HEADER_NAME_RE =
  /(?:^|[-_])(?:auth|authorization|api[-_]?key|apikey|subscription[-_]?key|token|secret|cookie|session|credential|access[-_]?key|private[-_]?key|pass(?:word|wd)?)(?:$|[-_])|^x-key$/i;
const AUTH_HEADER_VALUE_RE =
  /^(?:Bearer\s+|Basic\s+|sk-(?:proj-)?[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{12,}\.)/i;

function stripHostBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function extractIpv4Octets(host: string): [number, number, number, number] | null {
  const bare = stripHostBrackets(host);
  const dotted = /^(?:(?:0{1,4}:){5}ffff:|::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(bare);
  if (dotted) {
    const octets = dotted.slice(1, 5).map(Number);
    if (octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      return octets as [number, number, number, number];
    }
    return null;
  }
  const hexMapped = /^(?:(?:0{1,4}:){5}ffff:|::ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(bare);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1]!, 16);
    const lo = parseInt(hexMapped[2]!, 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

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
    return { host: normalizeBillingHost(parsed.hostname), port: parsed.port || undefined };
  } catch {
    return {};
  }
}

export const isLoopbackBillingHost = (host: string | undefined): boolean => {
  if (!host) return false;
  const normalized = normalizeBillingHost(host);
  if (LOOPBACK_HOSTS.has(normalized) || normalized.endsWith(".localhost")) return true;
  const octets = extractIpv4Octets(normalized);
  if (!octets) return false;
  return octets[0] === 127 || (octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0);
};

export const isPrivateNetworkBillingHost = (host: string | undefined): boolean => {
  if (!host) return false;
  const normalized = normalizeBillingHost(host);
  if (PRIVATE_NETWORK_HOSTS.has(normalized) || normalized.endsWith(".host.docker.internal")) return true;
  const octets = extractIpv4Octets(normalized);
  if (!octets) return false;
  const [o0, o1] = octets;
  return (
    o0 === 10 ||
    (o0 === 172 && o1 >= 16 && o1 <= 31) ||
    (o0 === 192 && o1 === 168) ||
    (o0 === 100 && o1 >= 64 && o1 <= 127)
  );
};

function matchesHost(host: string | undefined, domains?: readonly string[]): boolean {
  if (!host || !domains?.length) return false;
  const normalized = stripHostBrackets(normalizeBillingHost(host));
  const isIpv6 = normalized.includes(":");
  return domains.some(raw => {
    const domain = stripHostBrackets(normalizeBillingHost(raw));
    if (!domain) return false;
    if (normalized === domain) return true;
    return !isIpv6 && !domain.includes(":") && normalized.endsWith("." + domain);
  });
}

export const isBlockedWelfareHost = (host: string | undefined, policy: BillingPolicy = defaults): boolean =>
  matchesHost(host, policy.blockedWelfareHosts);

export const isTrustedFreeWelfareHost = (host: string | undefined, policy: BillingPolicy = defaults): boolean =>
  matchesHost(host, policy.trustedFreeWelfareHosts);

export const isKnownMeteredCommercialHost = (host: string | undefined, policy: BillingPolicy = defaults): boolean =>
  matchesHost(host, defaults.knownMeteredHosts) ||
  matchesHost(host, policy.knownMeteredHosts) ||
  matchesHost(host, policy.extraMeteredHosts);

export function hasAuthLikeDefaultHeaders(defaultHeaders?: Readonly<Record<string, string>> | null): boolean {
  if (!defaultHeaders) return false;
  for (const [k, v] of Object.entries(defaultHeaders)) {
    const name = k.trim();
    const val = typeof v === "string" ? v.trim() : "";
    if (name && val && (AUTH_HEADER_NAME_RE.test(name) || AUTH_HEADER_VALUE_RE.test(val))) return true;
  }
  return false;
}

const compiledFakeFreePatterns = new WeakMap<readonly string[], RegExp[]>();
function compileFakeFreePatterns(patterns: readonly string[]): RegExp[] {
  const cached = compiledFakeFreePatterns.get(patterns);
  if (cached) return cached;
  const compiled: RegExp[] = [];
  for (const pattern of patterns) {
    try { compiled.push(new RegExp(pattern.trim(), "i")); } catch { /* skip malformed pattern */ }
  }
  compiledFakeFreePatterns.set(patterns, compiled);
  return compiled;
}

export function isFakeFreeSuperBalanceProvider(
  provider: Pick<ApiKeyProviderPublic, "skipReason" | "baseUrl" | "displayName"> & { providerId?: string },
  policy: BillingPolicy = defaults,
): boolean {
  if (provider.skipReason === "fake_free_super_balance") return true;
  const identity = `${provider.providerId ?? ""} ${provider.displayName} ${provider.baseUrl}`;
  if (compileFakeFreePatterns(defaults.fakeFreePatterns).some(re => re.test(identity))) return true;
  const extra = policy.fakeFreePatterns;
  if (!extra?.length || extra === defaults.fakeFreePatterns) return false;
  return compileFakeFreePatterns(extra).some(re => re.test(identity));
}

export function isBlockedWelfareProvider(provider: Pick<ApiKeyProviderPublic, "baseUrl">, policy?: BillingPolicy): boolean {
  return isBlockedWelfareHost(parseBaseUrlHostAndPort(provider.baseUrl).host, policy);
}

export function isExcludedWelfareProvider(provider: CandidateBillingPolicyInput["provider"], policy?: BillingPolicy): boolean {
  return isBlockedWelfareProvider(provider, policy) ||
    isFakeFreeSuperBalanceProvider(provider, policy) || provider.skipReason === "manual_disabled";
}

export function isEligibleAutoPureLaborModel(
  provider: ApiKeyProviderPublic, model: ApiKeyProviderModel, billingPolicy?: BillingPolicy, explicitPaidConsent?: boolean,
): boolean {
  return isApiKeyModelEnabled(model) && evaluateCandidateBillingPolicy(
    { provider, upstreamModelId: model.id, model, isAutoRouted: true }, { billingPolicy, explicitPaidConsent },
  ).allowed;
}

export function isEligibleAutoPureLaborProvider(provider: ApiKeyProviderPublic, policy?: BillingPolicy, explicitPaidConsent?: boolean): boolean {
  if (
    provider.group !== "pure_labor" || !provider.enabled || provider.autoRotate !== true ||
    isExcludedWelfareProvider(provider, policy)
  ) return false;
  if (provider.keys?.length && !provider.keys.some((k) => k.enabled && !k.skipReason)) return false;
  return provider.models.some(model => isEligibleAutoPureLaborModel(provider, model, policy, explicitPaidConsent));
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
  const policy = opts?.billingPolicy ?? defaults;
  // A block also vetoes explicit consent and manual selection, even for a priced model.
  if (isBlockedWelfareHost(host, policy)) {
    return {
      ...identity, billingMode: "metered", executionMode: "auto_routed", allowed: false,
      requiresPaidConsent: false, hasPaidConsent, host, reason: `目标主机 ${host} 已被 blockedWelfareHosts 禁止访问`,
    };
  }
  const unpricedLabor = host && input.provider.group === "pure_labor" && (policy.allowUnpricedPureLaborAuto ?? true) === true;
  const isLoopback = isLoopbackBillingHost(host);
  const isPrivateNetwork = !isLoopback && isPrivateNetworkBillingHost(host);
  const isVerifiedLocalFree = isLoopback && !hasKey;
  const isAuthenticatedLocalOrPrivateProxy = (isLoopback || isPrivateNetwork) && hasKey;

  let billingMode: CandidateBillingMode;
  let billingReason: string;
  if (hasPositivePricing) {
    billingMode = "metered";
    billingReason = "模型定价大于 0，属于按量付费模型";
  } else if (isVerifiedLocalFree) {
    billingMode = "free";
    billingReason = "本机无密钥免费推理端点";
  } else if (isFakeFreeSuperBalanceProvider(input.provider, policy)) {
    billingMode = "unknown";
    billingReason = "渠道命中假免费规则，未核实为免费";
  } else if (isAuthenticatedLocalOrPrivateProxy && !isTrustedFreeWelfareHost(host, policy)) {
    // Only genuinely keyless loopback endpoints (or explicitly whitelisted hosts) are auto-free; authenticated local/private proxies stay unknown even when self-reporting 0/0 pricing.
    billingMode = "unknown";
    billingReason = `${isLoopback ? "本机" : "内网"}代理地址 ${host}${port ? `:${port}` : ""} 附带密钥或认证头，未核实为免费`;
  } else if (isKnownMeteredCommercialHost(host, policy)) {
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
  } else if (unpricedLabor || isTrustedFreeWelfareHost(host, policy)) {
    billingMode = "free";
    billingReason = unpricedLabor ? "允许未标价纯苦力渠道自动轮换" : "已信任的免费公益渠道";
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
